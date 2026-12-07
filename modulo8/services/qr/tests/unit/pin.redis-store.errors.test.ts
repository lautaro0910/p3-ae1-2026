/*
 * RF-8.2 — Traducción de fallas de Redis en el store de PIN.
 * Con un cliente falso: las fallas de Redis se convierten en PinStoreUnavailableError (→ 503) y
 * una respuesta inesperada de script se propaga como error propio.
 */
import { ClientClosedError, ClientOfflineError, ErrorReply } from "redis";
import { describe, expect, it, vi } from "vitest";

import { PinScriptReplyError } from "../../src/qr.redis-scripts";
import { createRedisPinStore, PinStoreTimeoutError } from "../../src/qr.redis-store";
import { PinStoreUnavailableError } from "../../src/qr.store";
import type { PinRecord } from "../../src/qr.types";
import type { PinRedisClient } from "../../src/redis-client";

const RECORD: PinRecord = {
  id: "pin-1",
  tripId: "trip-demo-001",
  pin: "042",
  createdAt: new Date("2026-09-01T12:00:00.000Z"),
  expiresAt: new Date("2026-09-01T12:05:00.000Z"),
  failedAttempts: 0,
};

function storeWithClient(implementation: () => Promise<unknown>, operationTimeoutMs?: number) {
  const client = {
    pinGetOrCreate: vi.fn(implementation),
    pinConsume: vi.fn(implementation),
    pinConsumeIdempotent: vi.fn(implementation),
  } as unknown as PinRedisClient;
  return createRedisPinStore({ client, expiredGraceSeconds: 3600, maxAttempts: 3, operationTimeoutMs });
}

describe("createRedisPinStore — fallas de Redis", () => {
  it.each([
    ["ClientClosedError", () => new ClientClosedError(), false],
    ["ClientOfflineError", () => new ClientOfflineError(), false],
    ["ErrorReply", () => new ErrorReply("LOADING Redis is loading"), false],
    ["error desconocido", () => new Error("socket cerrado"), true],
  ])("%s → PinStoreUnavailableError (outcomeUnknown=%s)", async (_name, makeError, outcomeUnknown) => {
    const store = storeWithClient(async () => {
      throw makeError();
    });

    const failure = await store.consume("trip-demo-001", "042", new Date()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PinStoreUnavailableError);
    expect(failure).toMatchObject({ operation: "consume", outcomeUnknown });
  });

  it("si Redis no responde a tiempo, falla con outcomeUnknown", async () => {
    const store = storeWithClient(() => new Promise(() => {}), 20);

    const failure = await store.getOrCreateActive(RECORD, new Date()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PinStoreUnavailableError);
    expect((failure as PinStoreUnavailableError).cause).toBeInstanceOf(PinStoreTimeoutError);
    expect(failure).toMatchObject({ operation: "get-or-create", outcomeUnknown: true });
  });

  it("una respuesta inesperada de script no se disfraza de Redis caído", async () => {
    const store = storeWithClient(async () => {
      throw new PinScriptReplyError("pinConsume");
    });

    await expect(store.consume("trip-demo-001", "042", new Date())).rejects.toBeInstanceOf(PinScriptReplyError);
  });

  it("valida las opciones del store", () => {
    const client = {} as PinRedisClient;
    expect(() => createRedisPinStore({ client, expiredGraceSeconds: 0, maxAttempts: 3 })).toThrow();
    expect(() => createRedisPinStore({ client, expiredGraceSeconds: 10, maxAttempts: 0 })).toThrow();
  });
});
