"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var CloudRuRerankService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.CloudRuRerankService = void 0;
const common_1 = require("@nestjs/common");
const config_1 = require("@nestjs/config");
const typeorm_1 = require("@nestjs/typeorm");
const typeorm_2 = require("typeorm");
const token_usage_entity_1 = require("../../database/entities/token-usage.entity");
const TIMEOUT_MS = 5000;
let CloudRuRerankService = CloudRuRerankService_1 = class CloudRuRerankService {
    constructor(config, usage) {
        this.usage = usage;
        this.logger = new common_1.Logger(CloudRuRerankService_1.name);
        this.model = config.get('RERANK_MODEL', 'BAAI/bge-reranker-v2-m3');
        this.apiKey = config.get('EMBEDDINGS_API_KEY') || config.get('QWEN3_API_KEY');
        this.baseURL = (config.get('EMBEDDINGS_BASE_URL') || config.get('QWEN3_BASE_URL', 'https://foundation-models.api.cloud.ru/v1')).replace(/\/$/, '');
        this.enabled = config.get('RERANK_ENABLED') === 'true' && !!this.apiKey;
    }
    async rerank(query, documents, ctx = {}) {
        if (!this.enabled)
            throw new Error('Реранкер выключен (RERANK_ENABLED)');
        if (!documents.length)
            return [];
        const res = await fetch(`${this.baseURL}/rerank`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
            body: JSON.stringify({ model: this.model, query, documents }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok)
            throw new Error(`rerank HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json());
        const scores = new Array(documents.length).fill(0);
        for (const r of body.results ?? [])
            scores[r.index] = r.relevance_score;
        const tokens = body.usage?.total_tokens ?? 0;
        this.usage
            .save({ clinicNetId: ctx.clinicNetId ?? null, sessionId: `rerank:${this.model}`.slice(0, 255), provider: 'cloudru', promptTokens: tokens, completionTokens: 0, totalTokens: tokens, task: 'rerank', promptHash: null })
            .catch((err) => this.logger.warn(`token_usage: ${String(err)}`));
        return scores;
    }
};
exports.CloudRuRerankService = CloudRuRerankService;
exports.CloudRuRerankService = CloudRuRerankService = CloudRuRerankService_1 = __decorate([
    (0, common_1.Injectable)(),
    __param(1, (0, typeorm_1.InjectRepository)(token_usage_entity_1.TokenUsage)),
    __metadata("design:paramtypes", [config_1.ConfigService,
        typeorm_2.Repository])
], CloudRuRerankService);
//# sourceMappingURL=cloudru-rerank.service.js.map