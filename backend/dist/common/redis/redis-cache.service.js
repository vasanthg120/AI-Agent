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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
var RedisCacheService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.RedisCacheService = void 0;
const common_1 = require("@nestjs/common");
const config_1 = require("@nestjs/config");
const ioredis_1 = __importDefault(require("ioredis"));
const failure_reporter_1 = require("../../agent-monitoring/ingest/failure-reporter");
const QUIT_TIMEOUT_MS = 2000;
let RedisCacheService = RedisCacheService_1 = class RedisCacheService {
    constructor(config) {
        this.logger = new common_1.Logger(RedisCacheService_1.name);
        this.closed = false;
        this.client = new ioredis_1.default(config.get('redisUrl'), {
            maxRetriesPerRequest: 2,
        });
        this.client.on('error', (err) => {
            this.report(err);
            this.logger.warn(`Redis cache connection issue: ${err.message}`);
        });
    }
    report(err) {
        if (!this.closed)
            (0, failure_reporter_1.reportFailure)(err, { source: 'redis', category: 'redis', forceCategory: true });
    }
    async onModuleDestroy() {
        this.closed = true;
        if (this.client.status === 'end')
            return;
        if (this.client.status === 'ready') {
            let timer;
            try {
                await Promise.race([
                    this.client.quit(),
                    new Promise((resolve) => {
                        timer = setTimeout(resolve, QUIT_TIMEOUT_MS);
                    }),
                ]);
            }
            catch {
            }
            finally {
                clearTimeout(timer);
            }
        }
        this.client.disconnect();
    }
    async get(key) {
        if (this.closed)
            return null;
        try {
            const raw = await this.client.get(key);
            return raw ? JSON.parse(raw) : null;
        }
        catch (err) {
            this.report(err);
            return null;
        }
    }
    async set(key, value, ttlSeconds) {
        if (this.closed)
            return;
        try {
            await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
        }
        catch (err) {
            this.report(err);
        }
    }
    async del(...keys) {
        if (this.closed)
            return;
        try {
            if (keys.length)
                await this.client.del(keys);
        }
        catch (err) {
            this.report(err);
        }
    }
};
exports.RedisCacheService = RedisCacheService;
exports.RedisCacheService = RedisCacheService = RedisCacheService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [config_1.ConfigService])
], RedisCacheService);
//# sourceMappingURL=redis-cache.service.js.map