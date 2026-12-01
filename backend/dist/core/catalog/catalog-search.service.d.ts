import { DataSource } from 'typeorm';
import { EmbeddingPort } from '../ports/embedding.port';
import { RerankPort } from '../ports/rerank.port';
import { ClinicProfileService } from '../profile/clinic-profile.service';
import { CatalogKind } from './catalog-indexer.service';
export declare const RERANK_PORT: unique symbol;
export interface SearchHit {
    kind: CatalogKind;
    entityId: string;
    title: string;
    score: number;
    ranks: {
        fts: number | null;
        trgm: number | null;
        vector: number | null;
    };
    trgm: number;
    coverage: number;
    vecSim: number | null;
    prefix: boolean;
    rerank?: number;
    searchText?: string;
    meta: Record<string, any>;
}
export interface SearchOptions {
    kinds: CatalogKind[];
    clinicId?: number;
    limit?: number;
    noVector?: boolean;
    noRerank?: boolean;
}
export type SearchDecision = {
    kind: 'single';
    hit: SearchHit;
    hits: SearchHit[];
} | {
    kind: 'choice';
    hits: SearchHit[];
} | {
    kind: 'none';
    hits: [];
};
export declare function onlyName(group: string): string;
export declare function relevance(h: SearchHit): number;
export declare function relevantHits(hits: SearchHit[]): SearchHit[];
export declare function rerankScore(h: SearchHit): number;
export declare function rerankedHits(hits: SearchHit[]): SearchHit[] | null;
export declare function rerankDoc(h: SearchHit): string;
export declare function decide(query: string, hits: SearchHit[], maxChoice?: number): SearchDecision;
export declare class CatalogSearch {
    private readonly db;
    private readonly profiles;
    private readonly embeddings;
    private readonly reranker;
    private readonly logger;
    constructor(db: DataSource, profiles: ClinicProfileService, embeddings: EmbeddingPort, reranker: RerankPort);
    hasIndex(clinicNetId: number, kind?: CatalogKind): Promise<boolean>;
    search(clinicNetId: number, query: string, opts: SearchOptions): Promise<SearchHit[]>;
    private rerank;
    searchAndDecide(clinicNetId: number, query: string, opts: SearchOptions): Promise<SearchDecision>;
}
