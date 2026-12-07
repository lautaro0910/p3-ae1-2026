import express, { type Express } from "express";

import { createHealthRouter, type DependencyCheck } from "./health";
import { errorHandler } from "./http/error-handler";
import { requestContext } from "./http/request-context";
import { registerPinRoutes } from "./qr.controller";
import type { PinService } from "./qr.service";

export interface AppDeps {
  readonly pinService: PinService;
  readonly internalApiKey?: string;
  // Comprobación de disponibilidad de Redis para /health/ready.
  readonly checkRedis: DependencyCheck;
}

// Solo compone la aplicación HTTP con las dependencias recibidas. El armado de esas
// dependencias ocurre en server.ts, para que importar este módulo no tenga efectos.
export function createApp(deps: AppDeps): Express {
  const app = express();

  // Primero el contexto, para que también los errores de parseo del JSON lleven correlationId.
  app.use(requestContext);
  app.use(express.json());
  app.use(createHealthRouter(deps.checkRedis));
  registerPinRoutes(app, deps.pinService, deps.internalApiKey);
  app.use(errorHandler);

  return app;
}
