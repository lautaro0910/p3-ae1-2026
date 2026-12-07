/*
 * RF-8.2 — Configuración del PIN.
 */
import { describe, expect, it } from "vitest";

import { loadPinConfig } from "../../src/qr.config";

describe("loadPinConfig", () => {
  it("por defecto el PIN dura 5 minutos y permite 3 intentos", () => {
    expect(loadPinConfig({})).toEqual({
      ttlSeconds: 300,
      expiredGraceSeconds: 3600,
      maxAttempts: 3,
      redisUrl: undefined,
    });
  });

  it("lee PIN_TTL_SECONDS, PIN_EXPIRED_GRACE_SECONDS, PIN_MAX_ATTEMPTS y REDIS_URL", () => {
    expect(
      loadPinConfig({
        PIN_TTL_SECONDS: "120",
        PIN_EXPIRED_GRACE_SECONDS: "60",
        PIN_MAX_ATTEMPTS: "5",
        REDIS_URL: "redis://redis:6379",
      }),
    ).toEqual({ ttlSeconds: 120, expiredGraceSeconds: 60, maxAttempts: 5, redisUrl: "redis://redis:6379" });
  });

  it.each(["0", "-1", "1.5", "abc", "", " 3"])("rechaza PIN_MAX_ATTEMPTS=%j", (value) => {
    expect(() => loadPinConfig({ PIN_MAX_ATTEMPTS: value })).toThrow(/PIN_MAX_ATTEMPTS/);
  });

  it.each(["0", "abc", "10s"])("rechaza PIN_TTL_SECONDS=%j", (value) => {
    expect(() => loadPinConfig({ PIN_TTL_SECONDS: value })).toThrow(/PIN_TTL_SECONDS/);
  });

  it("rechaza una REDIS_URL inválida sin repetir su valor", () => {
    expect(() => loadPinConfig({ REDIS_URL: "http://usuario:secreto@host" })).toThrow(
      "REDIS_URL debe ser una URL redis:// o rediss:// válida.",
    );
  });
});
