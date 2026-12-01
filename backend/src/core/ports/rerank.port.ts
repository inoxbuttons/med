/** Переранжирование кандидатов поиска моделью-кросс-энкодером (понимает смысл пары «запрос — название»). */
export interface RerankPort {
  /** false — реранкер выключен: релевантность по покрытию слов и векторам. */
  readonly enabled: boolean;
  readonly model: string;
  /** Оценки 0..1 в порядке documents. clinicNetId — для учёта расхода по сети. */
  rerank(query: string, documents: string[], ctx?: { clinicNetId?: number }): Promise<number[]>;
}
