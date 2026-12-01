export interface RerankPort {
    readonly enabled: boolean;
    readonly model: string;
    rerank(query: string, documents: string[], ctx?: {
        clinicNetId?: number;
    }): Promise<number[]>;
}
