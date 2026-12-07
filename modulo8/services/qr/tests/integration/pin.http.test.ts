/*
 * RF-8.2 — Pruebas HTTP de POST /pin y POST /pin/validate con Express real y store en memoria.
 */
import { randomUUID } from "node:crypto";

import request from "supertest";
import { describe, expect, it } from "vitest";

import { buildApp } from "../helpers/build-app";

const API_KEY = "clave-interna-de-prueba-123";

function appWithPin(pin = "042") {
  return buildApp({ generatePin: () => pin });
}

describe("POST /pin", () => {
  it("responde 201 con un PIN de 3 dígitos y expiresAt a 5 minutos", async () => {
    const before = Date.now();
    const response = await request(buildApp()).post("/pin").send({ tripId: "trip-1" });

    expect(response.status).toBe(201);
    expect(Object.keys(response.body).sort()).toEqual(["expiresAt", "pin"]);
    expect(response.body.pin).toMatch(/^[0-9]{3}$/);
    const ttlMs = Date.parse(response.body.expiresAt) - before;
    expect(ttlMs).toBeGreaterThan(299_000);
    expect(ttlMs).toBeLessThanOrEqual(301_000);
  });

  it("repetir el pedido devuelve el mismo PIN", async () => {
    const app = buildApp();
    const first = await request(app).post("/pin").send({ tripId: "trip-1" });
    const second = await request(app).post("/pin").send({ tripId: "trip-1" });

    expect(second.body).toEqual(first.body);
  });

  it("la ruta vieja /qr ya no existe", async () => {
    const response = await request(buildApp()).post("/qr").send({ tripId: "trip-1" });
    expect(response.status).toBe(404);
  });

  it("exige x-api-key cuando hay clave interna configurada", async () => {
    const app = buildApp({ internalApiKey: API_KEY });

    expect((await request(app).post("/pin").send({ tripId: "trip-1" })).status).toBe(401);
    expect((await request(app).post("/pin").set("x-api-key", "otra").send({ tripId: "trip-1" })).status).toBe(401);
    expect((await request(app).post("/pin").set("x-api-key", API_KEY).send({ tripId: "trip-1" })).status).toBe(201);
  });
});

describe("POST /pin/validate", () => {
  it("PIN correcto → 200 y el PIN queda usado", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });

    const ok = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "042" });
    const again = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "042" });

    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ valid: true });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("PIN_ALREADY_USED");
  });

  it("3 errores seguidos: 422, 422, 429 y después ni el correcto sirve", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });

    const statuses: number[] = [];
    for (const wrong of ["001", "002", "003"]) {
      statuses.push((await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: wrong })).status);
    }
    const correct = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "042" });

    expect(statuses).toEqual([422, 422, 429]);
    expect(correct.status).toBe(429);
    expect(correct.body.error.code).toBe("PIN_TOO_MANY_ATTEMPTS");
  });

  it("el 422 informa los intentos restantes en details", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });

    const response = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "000" });

    expect(response.body).toEqual({
      error: {
        code: "PIN_INCORRECT",
        message: "El PIN no es correcto. Te quedan 2 intentos.",
        details: [{ field: "attemptsLeft", reason: "2" }],
      },
    });
  });

  it("después de agotar los intentos, POST /pin entrega un PIN nuevo que sí funciona", async () => {
    const pins = ["111", "222"];
    const app = buildApp({ generatePin: () => pins.shift() ?? "999" });
    await request(app).post("/pin").send({ tripId: "trip-1" });
    for (const wrong of ["001", "002", "003"]) {
      await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: wrong });
    }

    const renewed = await request(app).post("/pin").send({ tripId: "trip-1" });
    const validated = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: renewed.body.pin });

    expect(renewed.body.pin).toBe("222");
    expect(validated.status).toBe(200);
  });

  it("un PIN con formato inválido → 400 y no descuenta intentos", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });

    for (const bad of ["12", "1234", "abc"]) {
      const response = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: bad });
      expect(response.status).toBe(400);
    }
    const wrong = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "000" });
    expect(wrong.body.error.details).toEqual([{ field: "attemptsLeft", reason: "2" }]);
  });

  it("viaje sin PIN → 404 PIN_NOT_FOUND", async () => {
    const response = await request(buildApp()).post("/pin/validate").send({ tripId: "sin-pin", pin: "123" });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("PIN_NOT_FOUND");
  });

  it("PIN vencido → 410 PIN_EXPIRED", async () => {
    let now = new Date("2026-09-01T12:00:00.000Z");
    const app = buildApp({ generatePin: () => "042", now: () => now });
    await request(app).post("/pin").send({ tripId: "trip-1" });

    now = new Date("2026-09-01T12:05:00.000Z");
    const response = await request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "042" });

    expect(response.status).toBe(410);
    expect(response.body.error.code).toBe("PIN_EXPIRED");
  });

  it("Idempotency-Key: el reintento de la misma validación recupera el 200", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });
    const key = randomUUID();

    const first = await request(app).post("/pin/validate").set("Idempotency-Key", key).send({ tripId: "trip-1", pin: "042" });
    const retry = await request(app).post("/pin/validate").set("Idempotency-Key", key).send({ tripId: "trip-1", pin: "042" });

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
  });

  it("validaciones simultáneas: una sola responde 200", async () => {
    const app = appWithPin();
    await request(app).post("/pin").send({ tripId: "trip-1" });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => request(app).post("/pin/validate").send({ tripId: "trip-1", pin: "042" })),
    );

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(7);
  });
});
