import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { EmbeddingPort } from '../ports/embedding.port';
import { RerankPort } from '../ports/rerank.port';
import { ClinicProfileService } from '../profile/clinic-profile.service';
import { CatalogKind, EMBEDDING_PORT, toVectorLiteral } from './catalog-indexer.service';
import { expandForIndex, normalize, toTsGroups } from './text';

export const RERANK_PORT = Symbol('RERANK_PORT');

/** Сколько кандидатов берёт каждый способ поиска до слияния. */
const PER_SIGNAL = 30;
/** Порог косинусного сходства для результатов «только по смыслу» (bge-m3: мусор ≈ 0,45–0,52, близкое ≥ 0,6). */
const VEC_MIN = 0.6;
/** Константа Reciprocal Rank Fusion. */
const RRF_K = 60;
/** Порог триграммного сходства (0..1). */
const TRGM_MIN = 0.3;

export interface SearchHit {
  kind: CatalogKind;
  entityId: string;
  title: string;
  score: number;
  /** Место в выдаче каждого способа (null — не нашёл). */
  ranks: { fts: number | null; trgm: number | null; vector: number | null };
  trgm: number;
  /** Доля слов запроса, найденных в самом названии (вес A индекса, без пояснения в скобках), 0..1. */
  coverage: number;
  /** Косинусное сходство с запросом (0..1); null — векторы не использовались. */
  vecSim: number | null;
  /** Название начинается с запроса («МРТ головного мозга» → «МРТ ГОЛОВНОГО МОЗГА (…)»). */
  prefix: boolean;
  /** Оценка реранкера 0..1 (пара «запрос — название»); undefined — реранкер не вызывался. */
  rerank?: number;
  /** Текст индекса (название, пояснение, направление, синонимы) — то, что видит реранкер. */
  searchText?: string;
  meta: Record<string, any>;
}

export interface SearchOptions {
  kinds: CatalogKind[];
  clinicId?: number;
  limit?: number;
  /** Не вызывать эмбеддинги для запроса (например, в офлайн-проверках). */
  noVector?: boolean;
  /** Не вызывать реранкер. Реранкер работает только для поиска услуг. */
  noRerank?: boolean;
}

/**
 * Итог поиска для движка диалога:
 *   single — явный лидер, можно идти дальше без вопроса;
 *   choice — несколько близких вариантов, показать список;
 *   none   — ничего не найдено.
 */
export type SearchDecision =
  | { kind: 'single'; hit: SearchHit; hits: SearchHit[] }
  | { kind: 'choice'; hits: SearchHit[] }
  | { kind: 'none'; hits: [] };

/** Группа to_tsquery → только по весу A (название): «узи:*» → «узи:*A». */
export function onlyName(group: string): string {
  return group.replace(/:\*/g, ':*A');
}

/** Вклад смысла в общий балл: косинус выше «мусорного» уровня bge-m3, ×2 (0,75 → +0,5). */
const VEC_BASE = 0.5;
const VEC_WEIGHT = 2;
/** Насколько общий балл может отставать от лучшего, чтобы результат остался. */
const SCORE_GAP = 0.25;
/** Минимум покрытия названия для общего балла: хотя бы половина слов запроса. */
const COVER_MIN = 0.5;

/** Общий балл: покрытие слов запроса названием + близость по смыслу. */
export function relevance(h: SearchHit): number {
  return h.coverage + VEC_WEIGHT * Math.max(0, (h.vecSim ?? 0) - VEC_BASE);
}

/**
 * Релевантные результаты. Если название лучших покрывает ≥ ⅔ слов запроса — остаются результаты с
 * общим баллом (покрытие + смысл) не дальше SCORE_GAP от лучшего: «узи органов брюшной полости» →
 * «УЗИ брюшной полости» (3 из 4 слов, смысл 0,75), а не «КТ органов брюшной полости» (3 из 4, смысл 0,6).
 * Без векторов — только максимальное покрытие. Иначе — близкие по написанию (опечатки, части слова)
 * или по смыслу (не ниже VEC_MIN и рядом с лучшим). Одно случайно совпавшее слово
 * («лазерная эпиляция» → «лазерная коагуляция») не проходит.
 */
export function relevantHits(hits: SearchHit[]): SearchHit[] {
  const reranked = rerankedHits(hits);
  if (reranked) return reranked;
  const best = Math.max(0, ...hits.map((h) => h.coverage));
  if (best >= 0.66) {
    if (!hits.some((h) => h.vecSim !== null)) return hits.filter((h) => h.coverage === best);
    const pool = hits.filter((h) => h.coverage >= COVER_MIN);
    const top = Math.max(...pool.map(relevance));
    return pool.filter((h) => relevance(h) >= top - SCORE_GAP).sort((a, b) => relevance(b) - relevance(a));
  }
  const bestVec = Math.max(0, ...hits.map((h) => h.vecSim ?? 0));
  const vecFloor = Math.max(VEC_MIN, bestVec - 0.05);
  return hits.filter((h) => h.trgm >= 0.6 || (h.vecSim !== null && h.vecSim >= vecFloor));
}

/** Реранкер уверен в лидере не ниже этого — решает он; ниже — запасная логика (покрытие + векторы). */
const RR_TRUST = 0.3;
/** Оставить результат, если оценка не дальше RR_GAP от лидера и не ниже RR_SHARE его оценки. */
const RR_GAP = 0.4;
const RR_SHARE = 0.6;
/**
 * Бонус за слова запроса в самом названии: «маммография» → «Маммография (…)», а не близкий по
 * смыслу «Приём врача-маммолога»; «экг» → «Электрокардиография», а не «Приём кардиолога».
 */
const RR_COVER_BONUS = 0.3;

/** Итоговая оценка услуги: смысл (реранкер) + бонус за совпадение названия. */
export function rerankScore(h: SearchHit): number {
  return (h.rerank ?? 0) + RR_COVER_BONUS * h.coverage;
}

/**
 * Отбор по реранкеру: он оценивает смысл пары «запрос — полное название» и отличает
 * «УЗИ брюшной полости» (0,98) от «КТ органов брюшной полости (… узлов)» (0,48) и
 * «Пункции щитовидной железы (…УЗИ…)» (0,01). null — реранкер не вызывался или не уверен.
 */
export function rerankedHits(hits: SearchHit[]): SearchHit[] | null {
  const scored = hits.filter((h) => h.rerank !== undefined);
  if (!scored.length) return null;
  if (Math.max(...scored.map((h) => h.rerank!)) < RR_TRUST) return null;
  const top = Math.max(...scored.map(rerankScore));
  const floor = Math.max(top - RR_GAP, top * RR_SHARE);
  return scored.filter((h) => rerankScore(h) >= floor).sort((a, b) => rerankScore(b) - rerankScore(a));
}

/**
 * Что видит реранкер: название и направление, без синонимов индекса. Синонимы из пояснения в скобках
 * («Пункция щитовидной железы (…УЗИ…)» → «+ ультразвуковое исследование») выдают пункцию за УЗИ.
 */
export function rerankDoc(h: SearchHit): string {
  const direction = typeof h.meta?.direction === 'string' && h.meta.direction ? ` · ${h.meta.direction}` : '';
  return `${h.title}${direction}`;
}

/** Решение по выдаче. Вынесено отдельно — настраивается по золотому набору. */
export function decide(query: string, hits: SearchHit[], maxChoice = 8): SearchDecision {
  if (hits.length === 0) return { kind: 'none', hits: [] };
  const [top, second] = hits;
  const q = normalize(query);
  const exact = hits.find((h) => normalize(h.title) === q);
  if (exact) return { kind: 'single', hit: exact, hits };
  if (!second) return { kind: 'single', hit: top, hits };
  // Реранкер отработал — порядок уже по смыслу; лидер — только при высокой оценке и большом отрыве.
  // Правила по написанию и RRF здесь не нужны: «узи органов брюшной полости» похоже по буквам на
  // «Обзорный снимок брюшной полости», а реранкер видит, что это другое.
  if (top.rerank !== undefined && second.rerank !== undefined) {
    const lead = top.rerank >= 0.9 && rerankScore(top) - rerankScore(second) >= 0.3;
    return lead ? { kind: 'single', hit: top, hits } : { kind: 'choice', hits: hits.slice(0, maxChoice) };
  }
  // Явный лидер по написанию: «колоноскопия» → «Видеоколоноскопия» (0,85), а не «Кольпоскопия» (0,53).
  const byTrgm = [...hits].sort((a, b) => b.trgm - a.trgm);
  if (byTrgm[0].trgm >= 0.75 && byTrgm[0].trgm - byTrgm[1].trgm >= 0.2) return { kind: 'single', hit: byTrgm[0], hits };
  const signals = (h: SearchHit) => Object.values(h.ranks).filter((r) => r !== null).length;
  // Лидер: заметный отрыв по сумме RRF и совпадение хотя бы двумя способами.
  if (top.score >= second.score * 1.35 && signals(top) >= 2) return { kind: 'single', hit: top, hits };
  return { kind: 'choice', hits: hits.slice(0, maxChoice) };
}

@Injectable()
export class CatalogSearch {
  private readonly logger = new Logger(CatalogSearch.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly profiles: ClinicProfileService,
    @Inject(EMBEDDING_PORT) private readonly embeddings: EmbeddingPort,
    @Inject(RERANK_PORT) private readonly reranker: RerankPort,
  ) {}

  /** Есть ли индекс у сети (иначе — использовать поиск МИС). */
  async hasIndex(clinicNetId: number, kind?: CatalogKind): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM catalog_index WHERE clinic_net_id = $1 AND ($2::text IS NULL OR kind = $2) LIMIT 1`,
      [clinicNetId, kind ?? null],
    );
    return rows.length > 0;
  }

  async search(clinicNetId: number, query: string, opts: SearchOptions): Promise<SearchHit[]> {
    const q = normalize(query);
    if (!q) return [];
    const synonyms = this.profiles.forNet(clinicNetId).synonyms;
    const groups = toTsGroups(query, synonyms);
    const tsq = groups.join(' | ');

    let vector: string | null = null;
    if (!opts.noVector && this.embeddings.enabled) {
      try {
        const [v] = await this.embeddings.embed([query], 'query');
        vector = toVectorLiteral(v);
      } catch (err) {
        this.logger.warn(`Эмбеддинг запроса не получен, поиск без векторов: ${String(err)}`);
      }
    }

    const rows: Array<{
      kind: CatalogKind; entity_id: string; title: string; search_text: string; meta: Record<string, any>;
      score: string; fts_rank: string | null; trg_rank: string | null; vec_rank: string | null; trg: string | null; matched: string; total_groups: string; vec_sim: string | null; prefix: boolean;
    }> = await this.db.query(
      `WITH base AS (
         SELECT id, kind, entity_id, title, search_text, meta, tsv, embedding,
                GREATEST(word_similarity($5, lower(title)), similarity($5, lower(title))) AS trg,
                (SELECT count(*) FROM unnest($9::text[]) g WHERE tsv @@ to_tsquery('russian', g)) AS matched,
                lower(title) LIKE $5 || '%' AS pre
           FROM catalog_index
          WHERE clinic_net_id = $1 AND kind = ANY($2)
            AND ($3::int IS NULL OR meta->'clinicIds' @> to_jsonb($3::int))
       ),
       fts AS (
         SELECT id, row_number() OVER (ORDER BY matched DESC, pre DESC, ts_rank(tsv, q, 1) DESC, trg DESC) AS r
           FROM base, to_tsquery('russian', $4) q
          WHERE $4 <> '' AND tsv @@ q
          ORDER BY r LIMIT ${PER_SIGNAL}
       ),
       trg AS (
         SELECT id, row_number() OVER (ORDER BY trg DESC) AS r
           FROM base WHERE trg >= ${TRGM_MIN}
          ORDER BY r LIMIT ${PER_SIGNAL}
       ),
       vec AS (
         SELECT id, row_number() OVER (ORDER BY embedding <=> $6::vector) AS r
           FROM base WHERE $6::text IS NOT NULL AND embedding IS NOT NULL
          ORDER BY r LIMIT ${PER_SIGNAL}
       )
       SELECT b.kind, b.entity_id, b.title, b.search_text, b.meta, b.trg, b.matched,
              (SELECT count(*) FROM unnest($8::text[]) g WHERE numnode(to_tsquery('russian', g)) > 0) AS total_groups,
              CASE WHEN $6::text IS NOT NULL AND b.embedding IS NOT NULL THEN 1 - (b.embedding <=> $6::vector) END AS vec_sim,
              b.pre AS prefix,
              COALESCE(1.0 / (${RRF_K} + f.r), 0) + COALESCE(1.0 / (${RRF_K} + t.r), 0) + COALESCE(1.0 / (${RRF_K} + v.r), 0) AS score,
              f.r AS fts_rank, t.r AS trg_rank, v.r AS vec_rank
         FROM base b
         LEFT JOIN fts f ON f.id = b.id
         LEFT JOIN trg t ON t.id = b.id
         LEFT JOIN vec v ON v.id = b.id
        WHERE f.id IS NOT NULL OR t.id IS NOT NULL OR v.id IS NOT NULL
        ORDER BY b.matched DESC, b.pre DESC, score DESC, b.trg DESC
        LIMIT $7`,
      [clinicNetId, opts.kinds, opts.clinicId ?? null, tsq, q, vector, opts.limit ?? 10, groups, groups.map(onlyName)],
    );

    const num = (v: string | null) => (v === null ? null : Number(v));
    const hits: SearchHit[] = rows.map((r) => ({
      kind: r.kind,
      entityId: r.entity_id,
      title: r.title,
      searchText: r.search_text,
      score: Number(r.score),
      ranks: { fts: num(r.fts_rank), trgm: num(r.trg_rank), vector: num(r.vec_rank) },
      trgm: Number(r.trg ?? 0),
      coverage: Number(r.total_groups) ? Number(r.matched) / Number(r.total_groups) : 0,
      vecSim: r.vec_sim === null ? null : Number(r.vec_sim),
      prefix: !!r.prefix,
      meta: r.meta,
    }));
    return this.rerank(clinicNetId, expandForIndex(query, synonyms), hits, opts);
  }

  /**
   * Последний шаг поиска услуг: реранкер оценивает всех кандидатов и сортирует по смыслу.
   * Запрос — с синонимами профиля («фгдс» → «фгдс эзофагогастродуоденоскопия гастроскопия»),
   * кандидат — текст индекса: сокращений и жаргона реранкер сам не знает.
   * Ошибка или таймаут — выдача как есть (relevantHits отберёт по покрытию и векторам).
   */
  private async rerank(clinicNetId: number, query: string, hits: SearchHit[], opts: SearchOptions): Promise<SearchHit[]> {
    const services = opts.kinds.length === 1 && opts.kinds[0] === 'service';
    if (!services || opts.noRerank || !this.reranker.enabled || hits.length < 2) return hits;
    try {
      const scores = await this.reranker.rerank(query, hits.map(rerankDoc), { clinicNetId });
      hits.forEach((h, i) => (h.rerank = scores[i]));
      return [...hits].sort((a, b) => rerankScore(b) - rerankScore(a));
    } catch (err) {
      this.logger.warn(`Реранкер недоступен, выдача без него: ${String(err)}`);
      return hits;
    }
  }

  async searchAndDecide(clinicNetId: number, query: string, opts: SearchOptions): Promise<SearchDecision> {
    return decide(query, await this.search(clinicNetId, query, opts));
  }
}
