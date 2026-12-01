import { decide, relevantHits, SearchHit } from './catalog-search.service';

const hit = (title: string, over: Partial<SearchHit> = {}): SearchHit => ({
  kind: 'service', entityId: title, title, score: 0.03, ranks: { fts: 1, trgm: null, vector: 1 },
  trgm: 0.3, coverage: 1, vecSim: 0.6, prefix: false, meta: {}, ...over,
});

describe('relevantHits: реранкер', () => {
  it('оставляет близких к лидеру по смыслу, отбрасывает совпавших только по словам', () => {
    const r = relevantHits([
      hit('КТ ОРГАНОВ БРЮШНОЙ ПОЛОСТИ (… лимфатических узлов)', { rerank: 0.48 }),
      hit('Ультразвуковое исследование брюшной полости', { coverage: 0.75, rerank: 0.98 }),
      hit('УЗИ брюшной аорты', { coverage: 0.5, rerank: 0.7 }),
      hit('Пункция щитовидной железы (пункция,УЗИ,цитология)', { rerank: 0.01 }),
    ]);
    expect(r.map((h) => h.title)).toEqual(['Ультразвуковое исследование брюшной полости', 'УЗИ брюшной аорты']);
  });

  it('реранкер не уверен ни в ком — запасная логика по покрытию', () => {
    const r = relevantHits([hit('А', { coverage: 1, rerank: 0.1 }), hit('Б', { coverage: 0.4, vecSim: 0.5, rerank: 0.05 })]);
    expect(r.map((h) => h.title)).toEqual(['А']);
  });

  it('без оценок реранкера — как раньше', () => {
    const r = relevantHits([hit('А', { coverage: 1, vecSim: null }), hit('Б', { coverage: 0.5, vecSim: null })]);
    expect(r.map((h) => h.title)).toEqual(['А']);
  });
});

describe('decide: реранкер', () => {
  it('явный лидер реранкера — single', () => {
    const d = decide('узи щитовидки', [hit('Ультразвуковое исследование щитовидной железы', { rerank: 0.97 }), hit('Пункция', { rerank: 0.4, score: 0.04 })]);
    expect(d.kind).toBe('single');
  });
});
