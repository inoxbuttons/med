import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RerankPort } from '../../core/ports/rerank.port';
import { TokenUsage } from '../../database/entities/token-usage.entity';

const TIMEOUT_MS = 5000;

/**
 * Реранкер cloud.ru Foundation Models: POST {base}/rerank (формат Cohere/Jina).
 *   RERANK_ENABLED=true                     — включить (каждый вызов платный);
 *   RERANK_MODEL=BAAI/bge-reranker-v2-m3    — модель;
 *   ключ и адрес — как у эмбеддингов (EMBEDDINGS_* или QWEN3_*).
 * Расход пишется в token_usage отдельной задачей (task = 'rerank', session_id = 'rerank:<модель>'),
 * с сетью клиник — отчёт /admin/token-usage показывает его отдельной строкой.
 */
@Injectable()
export class CloudRuRerankService implements RerankPort {
  private readonly logger = new Logger(CloudRuRerankService.name);
  readonly enabled: boolean;
  readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly baseURL: string;

  constructor(
    config: ConfigService,
    @InjectRepository(TokenUsage) private readonly usage: Repository<TokenUsage>,
  ) {
    this.model = config.get<string>('RERANK_MODEL', 'BAAI/bge-reranker-v2-m3');
    this.apiKey = config.get<string>('EMBEDDINGS_API_KEY') || config.get<string>('QWEN3_API_KEY');
    this.baseURL = (config.get<string>('EMBEDDINGS_BASE_URL') || config.get<string>('QWEN3_BASE_URL', 'https://foundation-models.api.cloud.ru/v1')).replace(/\/$/, '');
    this.enabled = config.get<string>('RERANK_ENABLED') === 'true' && !!this.apiKey;
  }

  async rerank(query: string, documents: string[], ctx: { clinicNetId?: number } = {}): Promise<number[]> {
    if (!this.enabled) throw new Error('Реранкер выключен (RERANK_ENABLED)');
    if (!documents.length) return [];
    const res = await fetch(`${this.baseURL}/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, query, documents }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`rerank HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { results?: Array<{ index: number; relevance_score: number }>; usage?: { total_tokens?: number } };
    const scores = new Array<number>(documents.length).fill(0);
    for (const r of body.results ?? []) scores[r.index] = r.relevance_score;
    const tokens = body.usage?.total_tokens ?? 0;
    this.usage
      .save({ clinicNetId: ctx.clinicNetId ?? null, sessionId: `rerank:${this.model}`.slice(0, 255), provider: 'cloudru', promptTokens: tokens, completionTokens: 0, totalTokens: tokens, task: 'rerank', promptHash: null })
      .catch((err) => this.logger.warn(`token_usage: ${String(err)}`));
    return scores;
  }
}
