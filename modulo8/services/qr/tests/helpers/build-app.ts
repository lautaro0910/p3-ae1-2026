import type { Express } from "express";

import { createApp } from "../../src/app";
import type { DependencyCheck } from "../../src/health";
import type { Logger } from "../../src/observability/logger";
import { generatePin } from "../../src/qr-generator";
import { loadPinConfig } from "../../src/qr.config";
import { createPinService } from "../../src/qr.service";
import { createInMemoryPinStore, type PinStore } from "../../src/qr.store";

export interface BuildAppOptions {
  readonly store?: PinStore;
  readonly checkRedis?: DependencyCheck;
  readonly log?: Logger;
  readonly now?: () => Date;
  readonly generatePin?: () => string;
  readonly internalApiKey?: string;
}

// Arma la aplicación con las mismas dependencias reales que server.ts. Por defecto usa un
// store en memoria nuevo (3 intentos), así cada prueba parte de un estado vacío, una
// comprobación de Redis que siempre responde disponible y un logger que no escribe.
export function buildApp(options: BuildAppOptions = {}): Express {
  const config = loadPinConfig({});
  const pinService = createPinService({
    store: options.store ?? createInMemoryPinStore({ maxAttempts: config.maxAttempts }),
    config,
    generatePin: options.generatePin ?? generatePin,
    now: options.now ?? (() => new Date()),
    log: options.log ?? (() => {}),
  });

  return createApp({
    pinService,
    internalApiKey: options.internalApiKey,
    checkRedis: options.checkRedis ?? (async () => true),
  });
}
