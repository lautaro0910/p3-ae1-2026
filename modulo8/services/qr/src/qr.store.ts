import type { PinRecord } from "./qr.types";

// Resultado de validar un PIN:
// - OK: el PIN era correcto y quedó consumido (no se puede volver a usar).
// - NOT_FOUND: el viaje no tiene PIN (nunca se generó o Redis ya borró la clave).
// - WRONG_PIN: el PIN no coincide; se descontó un intento.
// - TOO_MANY_ATTEMPTS: se agotaron los intentos; el PIN quedó anulado.
// - ALREADY_USED: el PIN ya se usó para iniciar el viaje.
// - EXPIRED: pasaron los 5 minutos de vigencia.
// - IDEMPOTENCY_CONFLICT: la clave de idempotencia ya se usó con otros datos.
export type ConsumeOutcome =
  | "OK"
  | "NOT_FOUND"
  | "WRONG_PIN"
  | "TOO_MANY_ATTEMPTS"
  | "ALREADY_USED"
  | "EXPIRED"
  | "IDEMPOTENCY_CONFLICT";

export interface ConsumeResult {
  readonly outcome: ConsumeOutcome;
  // Intentos que le quedan al conductor. Solo es significativo con WRONG_PIN.
  readonly attemptsLeft: number;
}

export type PinStoreOperation = "get-or-create" | "consume";

export interface PinGetOrCreateResult {
  readonly record: PinRecord;
  readonly created: boolean;
}

// El almacenamiento no pudo completar la operación por una falla de infraestructura (sin
// conexión, demora, error informado por el almacenamiento). La causa original queda en
// `cause` sólo para diagnóstico: no se serializa en respuestas ni se registra completa.
//
// outcomeUnknown indica que la operación pudo haberse aplicado igual (por ejemplo, el comando
// se envió y la respuesta no llegó a tiempo).
export class PinStoreUnavailableError extends Error {
  constructor(
    readonly operation: PinStoreOperation,
    readonly outcomeUnknown: boolean,
    options: { cause: unknown },
  ) {
    super(`El almacenamiento de PIN no está disponible (${operation}).`, options);
    this.name = "PinStoreUnavailableError";
  }

  // Tipo del error original, para registrar la falla sin su mensaje.
  get causeName(): string {
    if (!(this.cause instanceof Error)) {
      return typeof this.cause;
    }
    return this.cause.name !== "Error" ? this.cause.name : this.cause.constructor.name;
  }
}

// Contrato de almacenamiento de PIN. Cada implementación debe garantizar que consume()
// compruebe el PIN, cuente el intento y lo marque como usado en una única operación atómica.
//
// La clave es el viaje (tripId), no el PIN: con 3 dígitos hay sólo 1000 valores posibles y dos
// viajes simultáneos pueden recibir el mismo PIN.
export interface PinStore {
  // Devuelve el PIN activo del viaje si existe (no usado, no vencido y con intentos
  // disponibles). Si no, guarda el candidato como nuevo PIN del viaje.
  getOrCreateActive(candidate: PinRecord, now: Date): Promise<PinGetOrCreateResult>;
  consume(tripId: string, pin: string, now: Date, operationId?: string): Promise<ConsumeResult>;
}

export interface InMemoryPinStoreOptions {
  readonly maxAttempts: number;
}

interface MutablePinRecord {
  id: string;
  tripId: string;
  pin: string;
  createdAt: Date;
  expiresAt: Date;
  failedAttempts: number;
  usedAt: Date | null;
}

// Implementación en memoria, para pruebas: el estado vive en el proceso, se pierde al
// reiniciar y no se comparte entre instancias. En producción se usa Redis.
export function createInMemoryPinStore(options: InMemoryPinStoreOptions): PinStore {
  const records = new Map<string, MutablePinRecord>();
  const successfulOperations = new Map<string, { tripId: string; pin: string }>();

  function isActive(record: MutablePinRecord, now: Date): boolean {
    return (
      record.usedAt === null &&
      now.getTime() < record.expiresAt.getTime() &&
      record.failedAttempts < options.maxAttempts
    );
  }

  async function getOrCreateActive(candidate: PinRecord, now: Date): Promise<PinGetOrCreateResult> {
    const existing = records.get(candidate.tripId);
    if (existing !== undefined && isActive(existing, now)) {
      return { record: { ...existing }, created: false };
    }

    records.set(candidate.tripId, { ...candidate, failedAttempts: 0, usedAt: null });
    return { record: { ...candidate, failedAttempts: 0 }, created: true };
  }

  // Sin ningún await en el cuerpo: la comprobación y la actualización ocurren en la misma
  // vuelta del event loop, así dos validaciones simultáneas no se pueden intercalar.
  async function consume(tripId: string, pin: string, now: Date, operationId?: string): Promise<ConsumeResult> {
    if (operationId !== undefined) {
      const previous = successfulOperations.get(operationId);
      if (previous !== undefined) {
        const same = previous.tripId === tripId && previous.pin === pin;
        return { outcome: same ? "OK" : "IDEMPOTENCY_CONFLICT", attemptsLeft: 0 };
      }
    }

    const record = records.get(tripId);
    if (record === undefined) return { outcome: "NOT_FOUND", attemptsLeft: 0 };
    if (record.usedAt !== null) return { outcome: "ALREADY_USED", attemptsLeft: 0 };
    if (now.getTime() >= record.expiresAt.getTime()) return { outcome: "EXPIRED", attemptsLeft: 0 };
    if (record.failedAttempts >= options.maxAttempts) return { outcome: "TOO_MANY_ATTEMPTS", attemptsLeft: 0 };

    if (record.pin !== pin) {
      record.failedAttempts += 1;
      const attemptsLeft = options.maxAttempts - record.failedAttempts;
      return { outcome: attemptsLeft > 0 ? "WRONG_PIN" : "TOO_MANY_ATTEMPTS", attemptsLeft };
    }

    record.usedAt = now;
    if (operationId !== undefined) successfulOperations.set(operationId, { tripId, pin });
    return { outcome: "OK", attemptsLeft: options.maxAttempts - record.failedAttempts };
  }

  return { getOrCreateActive, consume };
}
