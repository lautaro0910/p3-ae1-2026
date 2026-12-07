import { randomUUID } from "node:crypto";

import { ApiError } from "./http/api-error";
import type { Logger } from "./observability/logger";
import type { PinConfig } from "./qr.config";
import { PinStoreUnavailableError, type ConsumeOutcome, type PinStore } from "./qr.store";
import type { PinGenerationResponse, PinRecord, PinValidationResponse } from "./qr.types";

export interface PinServiceDeps {
  readonly store: PinStore;
  readonly config: Pick<PinConfig, "ttlSeconds">;
  readonly generatePin: () => string;
  readonly now: () => Date;
  readonly log: Logger;
}

export interface PinService {
  generatePin(tripId: string): Promise<PinGenerationResponse>;
  validatePin(tripId: string, pin: string, operationId?: string): Promise<PinValidationResponse>;
}

const LOGGED_TRIP_ID_MAX_LENGTH = 64;
const TRUNCATION_MARK = "…";

export function loggableTripId(tripId: string): string {
  return tripId.length > LOGGED_TRIP_ID_MAX_LENGTH
    ? `${tripId.slice(0, LOGGED_TRIP_ID_MAX_LENGTH)}${TRUNCATION_MARK}`
    : tripId;
}

export const STORE_RETRY_AFTER_SECONDS = 5;

const STORE_UNAVAILABLE_MESSAGE = "El servicio de PIN no está disponible en este momento. Intente nuevamente más tarde.";

// Los logs nunca incluyen el PIN: con sólo 1000 valores posibles, verlo en un log equivale a
// conocerlo.
export function createPinService(deps: PinServiceDeps): PinService {
  function logRejection(tripId: string, outcome: Exclude<ConsumeOutcome, "OK">, attemptsLeft: number): void {
    const warn = outcome === "TOO_MANY_ATTEMPTS" || outcome === "IDEMPOTENCY_CONFLICT";
    deps.log(warn ? "warn" : "info", "PIN rechazado", {
      event: "pin.rejected",
      tripId: loggableTripId(tripId),
      reason: outcome,
      ...(outcome === "WRONG_PIN" ? { attemptsLeft } : {}),
    });
  }

  async function withStore<T>(tripId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof PinStoreUnavailableError)) {
        throw error;
      }
      deps.log("warn", "almacenamiento de PIN no disponible", {
        event: "pin.store_unavailable",
        operation: error.operation,
        tripId: loggableTripId(tripId),
        errorName: error.causeName,
        ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}),
      });
      throw new ApiError(503, "PIN_STORE_UNAVAILABLE", STORE_UNAVAILABLE_MESSAGE, undefined, {
        "Retry-After": String(STORE_RETRY_AFTER_SECONDS),
      });
    }
  }

  async function generatePin(tripId: string): Promise<PinGenerationResponse> {
    const createdAt = deps.now();
    const candidate: PinRecord = {
      id: randomUUID(),
      tripId,
      pin: deps.generatePin(),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + deps.config.ttlSeconds * 1000),
      failedAttempts: 0,
    };

    const { record, created } = await withStore(tripId, () => deps.store.getOrCreateActive(candidate, createdAt));

    deps.log("info", created ? "PIN emitido" : "PIN activo reutilizado", {
      event: created ? "pin.issued" : "pin.reused",
      tripId: loggableTripId(tripId),
      expiresAt: record.expiresAt.toISOString(),
    });

    return { pin: record.pin, expiresAt: record.expiresAt.toISOString() };
  }

  async function validatePin(tripId: string, pin: string, operationId?: string): Promise<PinValidationResponse> {
    const { outcome, attemptsLeft } = await withStore(tripId, () =>
      deps.store.consume(tripId, pin, deps.now(), operationId),
    );

    if (outcome === "OK") {
      deps.log("info", "PIN validado y consumido", { event: "pin.validated", tripId: loggableTripId(tripId) });
      return { valid: true };
    }

    logRejection(tripId, outcome, attemptsLeft);

    switch (outcome) {
      case "NOT_FOUND":
        throw new ApiError(404, "PIN_NOT_FOUND", "El viaje no tiene un PIN activo. El pasajero debe generar uno.");
      case "WRONG_PIN":
        throw new ApiError(
          422,
          "PIN_INCORRECT",
          `El PIN no es correcto. Te ${attemptsLeft === 1 ? "queda 1 intento" : `quedan ${attemptsLeft} intentos`}.`,
          [{ field: "attemptsLeft", reason: String(attemptsLeft) }],
        );
      case "TOO_MANY_ATTEMPTS":
        throw new ApiError(
          429,
          "PIN_TOO_MANY_ATTEMPTS",
          "Se agotaron los intentos. El PIN quedó anulado y el pasajero debe generar uno nuevo.",
        );
      case "ALREADY_USED":
        throw new ApiError(409, "PIN_ALREADY_USED", "El PIN ya fue utilizado.");
      case "EXPIRED":
        throw new ApiError(410, "PIN_EXPIRED", "El PIN venció. El pasajero debe generar uno nuevo.");
      case "IDEMPOTENCY_CONFLICT":
        throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "La clave de idempotencia ya se usó con otros datos.");
    }
  }

  return { generatePin, validatePin };
}
