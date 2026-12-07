import { createHash } from "node:crypto";

import { ClientClosedError, ClientOfflineError, ErrorReply } from "redis";

import { PinScriptReplyError } from "./qr.redis-scripts";
import {
  PinStoreUnavailableError,
  type ConsumeResult,
  type PinGetOrCreateResult,
  type PinStore,
  type PinStoreOperation,
} from "./qr.store";
import type { PinRecord } from "./qr.types";
import type { PinRedisClient } from "./redis-client";

export const DEFAULT_PIN_KEY_PREFIX = "m8:pin:";

// Tope de cada operación contra Redis, incluida la espera de la respuesta.
export const DEFAULT_OPERATION_TIMEOUT_MS = 2000;

// Redis no respondió dentro del tope. El comando pudo haberse ejecutado igual.
export class PinStoreTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Redis no respondió dentro de ${timeoutMs} ms.`);
    this.name = "PinStoreTimeoutError";
  }
}

export interface RedisPinStoreOptions {
  readonly client: PinRedisClient;
  readonly keyPrefix?: string;
  // Margen posterior al vencimiento durante el cual el registro se conserva para responder
  // EXPIRED; después Redis borra la clave y la validación responde NOT_FOUND.
  readonly expiredGraceSeconds: number;
  readonly maxAttempts: number;
  readonly operationTimeoutMs?: number;
}

// Errores en los que se sabe que el comando no se aplicó: el cliente no lo envió (cerrado o
// sin conexión) o Redis lo rechazó con un error.
function commandWasNotApplied(error: unknown): boolean {
  return error instanceof ClientClosedError || error instanceof ClientOfflineError || error instanceof ErrorReply;
}

// Ejecuta una operación con tope de tiempo y traduce cualquier falla del cliente Redis (o el
// vencimiento del tope) a PinStoreUnavailableError. Una respuesta inesperada de un script es un
// defecto del servicio y se propaga sin traducir.
async function runWithTimeout<T>(
  operation: PinStoreOperation,
  timeoutMs: number,
  call: () => Promise<T>,
): Promise<T> {
  const pending = call();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PinStoreTimeoutError(timeoutMs)), timeoutMs);
  });

  try {
    return await Promise.race([pending, timeout]);
  } catch (error) {
    if (error instanceof PinScriptReplyError) {
      throw error;
    }
    throw new PinStoreUnavailableError(operation, !commandWasNotApplied(error), { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

// Almacenamiento de PIN en Redis, compartido por todas las instancias del servicio.
//
// Una clave por viaje: `${keyPrefix}trip:${sha256(tripId)}`. Se usa el hash del tripId para que
// la clave tenga siempre el mismo largo, sin importar el formato del id que mande M6.
// La clave NO se arma con el PIN: con 3 dígitos dos viajes pueden tener el mismo PIN.
//
// El vencimiento se decide con la hora de Redis, por eso se ignora el parámetro `now`.
export function createRedisPinStore(options: RedisPinStoreOptions): PinStore {
  if (!(options.expiredGraceSeconds > 0)) {
    throw new Error("expiredGraceSeconds debe ser mayor que cero.");
  }
  if (!(Number.isInteger(options.maxAttempts) && options.maxAttempts > 0)) {
    throw new Error("maxAttempts debe ser un entero mayor que cero.");
  }

  const { client, maxAttempts } = options;
  const keyPrefix = options.keyPrefix ?? DEFAULT_PIN_KEY_PREFIX;
  const graceMs = Math.ceil(options.expiredGraceSeconds * 1000);
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;

  const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
  const tripKeyFor = (tripId: string): string => `${keyPrefix}trip:${sha256(tripId)}`;
  const operationKeyFor = (operationId: string): string => `${keyPrefix}validation:${sha256(operationId)}`;

  async function getOrCreateActive(candidate: PinRecord, _now: Date): Promise<PinGetOrCreateResult> {
    return runWithTimeout("get-or-create", operationTimeoutMs, () =>
      client.pinGetOrCreate({
        key: tripKeyFor(candidate.tripId),
        id: candidate.id,
        tripId: candidate.tripId,
        pin: candidate.pin,
        createdAtMs: candidate.createdAt.getTime(),
        expiresAtMs: candidate.expiresAt.getTime(),
        graceMs,
        maxAttempts,
      }),
    );
  }

  async function consume(tripId: string, pin: string, _now: Date, operationId?: string): Promise<ConsumeResult> {
    const args = { key: tripKeyFor(tripId), tripId, pin, maxAttempts };
    return runWithTimeout("consume", operationTimeoutMs, () =>
      operationId === undefined
        ? client.pinConsume(args)
        : client.pinConsumeIdempotent(args, operationKeyFor(operationId)),
    );
  }

  return { getOrCreateActive, consume };
}
