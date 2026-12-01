import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { RerankPort } from '../../core/ports/rerank.port';
import { TokenUsage } from '../../database/entities/token-usage.entity';
export declare class CloudRuRerankService implements RerankPort {
    private readonly usage;
    private readonly logger;
    readonly enabled: boolean;
    readonly model: string;
    private readonly apiKey;
    private readonly baseURL;
    constructor(config: ConfigService, usage: Repository<TokenUsage>);
    rerank(query: string, documents: string[], ctx?: {
        clinicNetId?: number;
    }): Promise<number[]>;
}
