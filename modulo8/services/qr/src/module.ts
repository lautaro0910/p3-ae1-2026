import express, { Router } from 'express';

import { errorHandler } from './http/error-handler';
import { requestContext } from './http/request-context';
import { createLogger } from './observability/logger';
import { generatePin } from './qr-generator';
import { loadPinConfig } from './qr.config';
import { createRedisPinStore } from './qr.redis-store';
import { createPinRouter } from './qr.controller';
import { createPinService } from './qr.service';
import { createPinRedisClient, isRedisReady } from './redis-client';

export interface QrModule {
  name: 'qr';
  router: Router;
  readiness(): Promise<{ status: 'ok' | 'unavailable'; dependencies: { redis: string } }>;
  start(): void;
  stop(): Promise<void>;
}

export function createQrModule(): QrModule {
  const config = loadPinConfig();
  if (config.redisUrl === undefined) {
    throw new Error('REDIS_URL es obligatoria para montar el módulo de PIN.');
  }
  const internalApiKey = process.env.QR_INTERNAL_API_KEY;
  if (internalApiKey === undefined || internalApiKey.trim().length < 16 || internalApiKey.startsWith('replace-with-')) {
    throw new Error('QR_INTERNAL_API_KEY debe configurarse con al menos 16 caracteres para montar el módulo QR.');
  }

  const redis = createPinRedisClient({ url: config.redisUrl });
  const service = createPinService({
    store: createRedisPinStore({
      client: redis,
      expiredGraceSeconds: config.expiredGraceSeconds,
      maxAttempts: config.maxAttempts,
    }),
    config,
    generatePin,
    now: () => new Date(),
    log: createLogger('pin'),
  });
  const router = Router();
  router.use(requestContext, express.json(), createPinRouter(service, internalApiKey), errorHandler);

  return {
    name: 'qr',
    router,
    async readiness() {
      const available = await isRedisReady(redis);
      return { status: available ? 'ok' : 'unavailable', dependencies: { redis: available ? 'available' : 'unavailable' } };
    },
    start() {
      void redis.connect().catch(() => undefined);
    },
    async stop() {
      if (redis.isReady) await redis.close();
      else if (redis.isOpen) redis.destroy();
    },
  };
}
