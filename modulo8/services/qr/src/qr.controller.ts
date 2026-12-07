import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type Express, type NextFunction, type Request, type Response } from "express";

import { ApiError } from "./http/api-error";
import type { PinService } from "./qr.service";
import { validatePinGenerationRequest, validatePinValidationRequest } from "./qr.validator";

const VALIDATION_ERROR_MESSAGE = "La solicitud contiene datos inválidos.";
const UNSUPPORTED_MEDIA_TYPE_MESSAGE = "El tipo de contenido debe ser application/json.";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireJsonContentType(req: Request): void {
  if (!req.is("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", UNSUPPORTED_MEDIA_TYPE_MESSAGE);
  }
}

export interface PinHandlers {
  generatePin(req: Request, res: Response, next: NextFunction): Promise<void>;
  validatePin(req: Request, res: Response, next: NextFunction): Promise<void>;
}

export function createPinHandlers(service: PinService): PinHandlers {
  async function generatePin(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      requireJsonContentType(req);

      const validation = validatePinGenerationRequest(req.body);
      if (!validation.ok) {
        throw new ApiError(400, "VALIDATION_ERROR", VALIDATION_ERROR_MESSAGE, validation.errors);
      }

      const result = await service.generatePin(validation.value.tripId);
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  }

  async function validatePin(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      requireJsonContentType(req);

      const validation = validatePinValidationRequest(req.body);
      if (!validation.ok) {
        throw new ApiError(400, "VALIDATION_ERROR", VALIDATION_ERROR_MESSAGE, validation.errors);
      }

      const operationId = req.header?.("Idempotency-Key");
      if (operationId !== undefined && !UUID_PATTERN.test(operationId)) {
        throw new ApiError(400, "VALIDATION_ERROR", VALIDATION_ERROR_MESSAGE, [
          { field: "Idempotency-Key", reason: "Debe ser un UUID válido." },
        ]);
      }
      const result = operationId === undefined
        ? await service.validatePin(validation.value.tripId, validation.value.pin)
        : await service.validatePin(validation.value.tripId, validation.value.pin, operationId);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }

  return { generatePin, validatePin };
}

export function createPinRouter(service: PinService, internalApiKey?: string): Router {
  const handlers = createPinHandlers(service);

  const router = Router();
  const guards: Array<(req: Request, res: Response, next: NextFunction) => void> = [];
  if (internalApiKey !== undefined) {
    const expected = createHash("sha256").update(internalApiKey).digest();
    guards.push((req, _res, next) => {
      const supplied = req.header("x-api-key");
      const actual = createHash("sha256").update(supplied ?? "").digest();
      if (!supplied || !timingSafeEqual(actual, expected)) {
        next(new ApiError(401, "UNAUTHORIZED", "Clave de servicio ausente o inválida."));
        return;
      }
      next();
    });
  }
  // Rutas del PIN de inicio de viaje (antes /qr y /qr/validate).
  router.post("/pin", ...guards, handlers.generatePin);
  router.post("/pin/validate", ...guards, handlers.validatePin);

  return router;
}

// Recibe el servicio ya armado: este módulo no crea store, config ni generador.
export function registerPinRoutes(app: Express, service: PinService, internalApiKey?: string): void {
  app.use(createPinRouter(service, internalApiKey));
}
