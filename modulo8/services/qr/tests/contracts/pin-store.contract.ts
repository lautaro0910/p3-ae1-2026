/*
 * RF-8.2 — Contrato de comportamiento de PinStore.
 * Cualquier implementación (en memoria, Redis) debe cumplir estas pruebas: un PIN por viaje,
 * reutilización mientras está activo, vencimiento, 3 intentos y consumo único.
 *
 * Las fechas se calculan con el reloj que decide el vencimiento en cada implementación (el del
 * proceso en memoria, el de Redis en Redis). Cada prueba usa un tripId propio para poder correr
 * contra un Redis compartido.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { PinStore } from "../../src/qr.store";
import type { PinRecord } from "../../src/qr.types";

const MINUTE_MS = 60_000;
export const CONTRACT_MAX_ATTEMPTS = 3;

export type PinStoreFactory = () => PinStore | Promise<PinStore>;
export type ContractClock = () => Date | Promise<Date>;

function uniqueTripId(): string {
  return `trip-${randomBytes(8).toString("hex")}`;
}

function candidate(now: Date, overrides: Partial<PinRecord> = {}): PinRecord {
  return {
    id: randomUUID(),
    tripId: uniqueTripId(),
    pin: "042",
    createdAt: now,
    expiresAt: new Date(now.getTime() + 5 * MINUTE_MS),
    failedAttempts: 0,
    ...overrides,
  };
}

export function describePinStoreContract(
  name: string,
  createStore: PinStoreFactory,
  clock: ContractClock = () => new Date(),
): void {
  describe(`${name} — contrato de PinStore`, () => {
    it("guarda el PIN del viaje y lo consume con el PIN correcto", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);

      const created = await store.getOrCreateActive(record, now);
      expect(created.created).toBe(true);
      expect(created.record.pin).toBe("042");
      expect(created.record.failedAttempts).toBe(0);

      expect(await store.consume(record.tripId, "042", now)).toEqual({
        outcome: "OK",
        attemptsLeft: CONTRACT_MAX_ATTEMPTS,
      });
    });

    it("conserva los ceros a la izquierda del PIN", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now, { pin: "007" });

      const created = await store.getOrCreateActive(record, now);

      expect(created.record.pin).toBe("007");
      expect((await store.consume(record.tripId, "7", now)).outcome).toBe("WRONG_PIN");
      expect((await store.consume(record.tripId, "007", now)).outcome).toBe("OK");
    });

    it("devuelve el mismo PIN si el viaje ya tiene uno activo", async () => {
      const store = await createStore();
      const now = await clock();
      const first = candidate(now, { pin: "111" });
      await store.getOrCreateActive(first, now);

      const again = await store.getOrCreateActive({ ...first, id: randomUUID(), pin: "222" }, now);

      expect(again.created).toBe(false);
      expect(again.record.pin).toBe("111");
      expect(again.record.expiresAt.getTime()).toBe(first.expiresAt.getTime());
    });

    it("dos viajes pueden tener el mismo PIN sin pisarse", async () => {
      const store = await createStore();
      const now = await clock();
      const a = candidate(now, { pin: "555" });
      const b = candidate(now, { pin: "555" });
      await store.getOrCreateActive(a, now);
      await store.getOrCreateActive(b, now);

      expect((await store.consume(a.tripId, "555", now)).outcome).toBe("OK");
      expect((await store.consume(b.tripId, "555", now)).outcome).toBe("OK");
    });

    it("un PIN incorrecto descuenta un intento e informa los restantes", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      await store.getOrCreateActive(record, now);

      expect(await store.consume(record.tripId, "999", now)).toEqual({ outcome: "WRONG_PIN", attemptsLeft: 2 });
      expect(await store.consume(record.tripId, "998", now)).toEqual({ outcome: "WRONG_PIN", attemptsLeft: 1 });
      // Todavía puede acertar en el tercer intento.
      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("OK");
    });

    it("al tercer error anula el PIN: ni el correcto sirve después", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      await store.getOrCreateActive(record, now);

      await store.consume(record.tripId, "001", now);
      await store.consume(record.tripId, "002", now);
      expect(await store.consume(record.tripId, "003", now)).toEqual({ outcome: "TOO_MANY_ATTEMPTS", attemptsLeft: 0 });
      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("TOO_MANY_ATTEMPTS");
    });

    it("con los intentos agotados, pedir el PIN genera uno nuevo con el contador en cero", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now, { pin: "123" });
      await store.getOrCreateActive(record, now);
      for (const wrong of ["001", "002", "003"]) await store.consume(record.tripId, wrong, now);

      const renewed = await store.getOrCreateActive({ ...record, id: randomUUID(), pin: "456" }, now);

      expect(renewed.created).toBe(true);
      expect(renewed.record.pin).toBe("456");
      expect((await store.consume(record.tripId, "456", now)).outcome).toBe("OK");
    });

    it("no permite usar el PIN dos veces", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      await store.getOrCreateActive(record, now);

      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("OK");
      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("ALREADY_USED");
    });

    it("rechaza un PIN vencido sin consumirlo", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now, {
        createdAt: new Date(now.getTime() - 6 * MINUTE_MS),
        expiresAt: new Date(now.getTime() - MINUTE_MS),
      });
      await store.getOrCreateActive(record, now);

      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("EXPIRED");
    });

    it("responde NOT_FOUND si el viaje no tiene PIN", async () => {
      const store = await createStore();
      const now = await clock();

      expect((await store.consume(uniqueTripId(), "042", now)).outcome).toBe("NOT_FOUND");
    });

    it("con Idempotency-Key, el reintento de la misma validación recupera el OK", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      const operationId = randomUUID();
      await store.getOrCreateActive(record, now);

      expect((await store.consume(record.tripId, "042", now, operationId)).outcome).toBe("OK");
      expect((await store.consume(record.tripId, "042", now, operationId)).outcome).toBe("OK");
      expect((await store.consume(record.tripId, "042", now, randomUUID())).outcome).toBe("ALREADY_USED");
      expect((await store.consume(record.tripId, "043", now, operationId)).outcome).toBe("IDEMPOTENCY_CONFLICT");
    });

    it("validaciones simultáneas del mismo PIN: exactamente una gana", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      await store.getOrCreateActive(record, now);

      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.consume(record.tripId, "042", now)),
      );

      expect(results.filter((result) => result.outcome === "OK")).toHaveLength(1);
      expect(results.filter((result) => result.outcome === "ALREADY_USED")).toHaveLength(9);
    });

    it("intentos simultáneos con PIN incorrecto no superan el máximo", async () => {
      const store = await createStore();
      const now = await clock();
      const record = candidate(now);
      await store.getOrCreateActive(record, now);

      const results = await Promise.all(
        Array.from({ length: 10 }, (_value, index) => store.consume(record.tripId, String(100 + index), now)),
      );

      expect(results.filter((result) => result.outcome === "WRONG_PIN")).toHaveLength(CONTRACT_MAX_ATTEMPTS - 1);
      expect(results.filter((result) => result.outcome === "TOO_MANY_ATTEMPTS")).toHaveLength(
        10 - (CONTRACT_MAX_ATTEMPTS - 1),
      );
      expect((await store.consume(record.tripId, "042", now)).outcome).toBe("TOO_MANY_ATTEMPTS");
    });
  });
}
