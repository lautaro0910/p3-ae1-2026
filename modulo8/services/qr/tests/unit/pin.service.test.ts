/*
 * RF-8.2 — Servicio de PIN: generación, validación y traducción de resultados a errores HTTP.
 */
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../src/http/api-error";
import { createPinService, STORE_RETRY_AFTER_SECONDS } from "../../src/qr.service";
import {
  createInMemoryPinStore,
  PinStoreUnavailableError,
  type ConsumeOutcome,
  type PinStore,
} from "../../src/qr.store";

const TRIP_ID = "trip-demo-001";
const NOW = new Date("2026-09-01T12:00:00.000Z");

function serviceWith(store: PinStore, pins: string[] = ["042"]) {
  const log = vi.fn();
  const queue = [...pins];
  const service = createPinService({
    store,
    config: { ttlSeconds: 300 },
    generatePin: () => queue.shift() ?? "999",
    now: () => NOW,
    log,
  });
  return { service, log };
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("Se esperaba un error");
}

describe("generatePin", () => {
  it("devuelve el PIN y su vencimiento a los 5 minutos", async () => {
    const { service } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }));

    await expect(service.generatePin(TRIP_ID)).resolves.toEqual({
      pin: "042",
      expiresAt: "2026-09-01T12:05:00.000Z",
    });
  });

  it("reutiliza el PIN activo del viaje", async () => {
    const { service } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }), ["111", "222"]);

    const first = await service.generatePin(TRIP_ID);
    const second = await service.generatePin(TRIP_ID);

    expect(second).toEqual(first);
  });

  it("nunca escribe el PIN en los logs", async () => {
    const { service, log } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }), ["731"]);

    await service.generatePin(TRIP_ID);
    await service.validatePin(TRIP_ID, "100").catch(() => undefined);
    await service.validatePin(TRIP_ID, "731");

    expect(JSON.stringify(log.mock.calls)).not.toContain("731");
    expect(JSON.stringify(log.mock.calls)).not.toContain('"100"');
  });
});

describe("validatePin", () => {
  it("responde { valid: true } con el PIN correcto", async () => {
    const { service } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }));
    await service.generatePin(TRIP_ID);

    await expect(service.validatePin(TRIP_ID, "042")).resolves.toEqual({ valid: true });
  });

  it("PIN incorrecto → 422 PIN_INCORRECT con los intentos restantes en details", async () => {
    const { service } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }));
    await service.generatePin(TRIP_ID);

    const first = await rejection(service.validatePin(TRIP_ID, "000"));
    expect(first).toMatchObject({ status: 422, code: "PIN_INCORRECT" });
    expect(first.message).toBe("El PIN no es correcto. Te quedan 2 intentos.");
    expect(first.details).toEqual([{ field: "attemptsLeft", reason: "2" }]);

    const second = await rejection(service.validatePin(TRIP_ID, "000"));
    expect(second.message).toBe("El PIN no es correcto. Te queda 1 intento.");
  });

  it("tercer error → 429 PIN_TOO_MANY_ATTEMPTS", async () => {
    const { service } = serviceWith(createInMemoryPinStore({ maxAttempts: 3 }));
    await service.generatePin(TRIP_ID);
    await rejection(service.validatePin(TRIP_ID, "000"));
    await rejection(service.validatePin(TRIP_ID, "000"));

    const third = await rejection(service.validatePin(TRIP_ID, "000"));

    expect(third).toMatchObject({ status: 429, code: "PIN_TOO_MANY_ATTEMPTS" });
  });

  it.each<[ConsumeOutcome, number, string]>([
    ["NOT_FOUND", 404, "PIN_NOT_FOUND"],
    ["ALREADY_USED", 409, "PIN_ALREADY_USED"],
    ["EXPIRED", 410, "PIN_EXPIRED"],
    ["TOO_MANY_ATTEMPTS", 429, "PIN_TOO_MANY_ATTEMPTS"],
    ["IDEMPOTENCY_CONFLICT", 409, "IDEMPOTENCY_CONFLICT"],
  ])("%s → %i %s", async (outcome, status, code) => {
    const store: PinStore = {
      getOrCreateActive: vi.fn(),
      consume: vi.fn().mockResolvedValue({ outcome, attemptsLeft: 0 }),
    };
    const { service } = serviceWith(store);

    expect(await rejection(service.validatePin(TRIP_ID, "042"))).toMatchObject({ status, code });
  });

  it("pasa la Idempotency-Key al store", async () => {
    const consume = vi.fn().mockResolvedValue({ outcome: "OK", attemptsLeft: 3 });
    const { service } = serviceWith({ getOrCreateActive: vi.fn(), consume });

    await service.validatePin(TRIP_ID, "042", "op-1");

    expect(consume).toHaveBeenCalledWith(TRIP_ID, "042", NOW, "op-1");
  });

  it("Redis no disponible → 503 PIN_STORE_UNAVAILABLE con Retry-After", async () => {
    const failure = new PinStoreUnavailableError("consume", true, { cause: new Error("timeout") });
    const { service } = serviceWith({ getOrCreateActive: vi.fn(), consume: vi.fn().mockRejectedValue(failure) });

    const error = await rejection(service.validatePin(TRIP_ID, "042"));

    expect(error).toMatchObject({ status: 503, code: "PIN_STORE_UNAVAILABLE" });
    expect(error.headers).toEqual({ "Retry-After": String(STORE_RETRY_AFTER_SECONDS) });
  });
});
