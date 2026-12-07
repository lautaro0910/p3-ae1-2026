import type { ErrorDetail } from "./http/api-error";

// PIN de inicio de viaje guardado en Redis. Hay como máximo un PIN por viaje.
export interface PinRecord {
  readonly id: string;
  readonly tripId: string;
  readonly pin: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  // Intentos fallidos acumulados. Al llegar al máximo el PIN queda anulado.
  readonly failedAttempts: number;
}

export interface PinGenerationRequest {
  readonly tripId: string;
}

export interface PinGenerationResponse {
  readonly pin: string;
  readonly expiresAt: string;
}

export interface PinValidationRequest {
  readonly tripId: string;
  readonly pin: string;
}

export interface PinValidationResponse {
  readonly valid: true;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: ErrorDetail[] };
