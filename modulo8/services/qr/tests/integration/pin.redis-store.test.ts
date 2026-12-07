/*
 * RF-8.2 — Store de PIN contra un Redis real.
 * Necesita Redis (desde modulo8/: `docker compose up -d redis`, o REDIS_URL).
 * Verifica el contrato completo, el TTL de la clave y que la clave sea por viaje.
 */
import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRedisPinStore } from "../../src/qr.redis-store";
import type { PinRedisClient } from "../../src/redis-client";
import { CONTRACT_MAX_ATTEMPTS, describePinStoreContract } from "../contracts/pin-store.contract";
import { connectTestRedisClient, deleteKeysWithPrefix, redisNowMs, uniqueTestKeyPrefix } from "../helpers/redis";

let client: PinRedisClient;
const keyPrefix = uniqueTestKeyPrefix();

beforeAll(async () => {
  client = await connectTestRedisClient();
});

afterAll(async () => {
  if (client === undefined) return;
  await deleteKeysWithPrefix(client, keyPrefix);
  await client.close();
});

const store = () =>
  createRedisPinStore({ client, keyPrefix, expiredGraceSeconds: 3600, maxAttempts: CONTRACT_MAX_ATTEMPTS });

describePinStoreContract("Store en Redis", store, async () => new Date(await redisNowMs(client)));

describe("Store en Redis — claves y TTL", () => {
  const tripKey = (tripId: string) => `${keyPrefix}trip:${createHash("sha256").update(tripId).digest("hex")}`;

  it("guarda una clave por viaje con TTL = vigencia + margen", async () => {
    const now = new Date(await redisNowMs(client));
    const tripId = `trip-${randomUUID()}`;
    await store().getOrCreateActive(
      {
        id: randomUUID(),
        tripId,
        pin: "042",
        createdAt: now,
        expiresAt: new Date(now.getTime() + 300_000),
        failedAttempts: 0,
      },
      now,
    );

    const ttlMs = await client.pTTL(tripKey(tripId));
    expect(ttlMs).toBeGreaterThan(3_890_000);
    expect(ttlMs).toBeLessThanOrEqual(3_900_000);
    expect(await client.hGetAll(tripKey(tripId))).toMatchObject({ tripId, pin: "042", failedAttempts: "0" });
  });

  it("contar un intento fallido no borra ni extiende el TTL", async () => {
    const now = new Date(await redisNowMs(client));
    const tripId = `trip-${randomUUID()}`;
    const pinStore = store();
    await pinStore.getOrCreateActive(
      { id: randomUUID(), tripId, pin: "042", createdAt: now, expiresAt: new Date(now.getTime() + 300_000), failedAttempts: 0 },
      now,
    );
    const before = await client.pTTL(tripKey(tripId));

    await pinStore.consume(tripId, "000", now);

    const after = await client.pTTL(tripKey(tripId));
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThanOrEqual(before);
    expect(await client.hGet(tripKey(tripId), "failedAttempts")).toBe("1");
  });

  it("al vencer el TTL Redis borra la clave y la validación responde NOT_FOUND", async () => {
    const now = new Date(await redisNowMs(client));
    const tripId = `trip-${randomUUID()}`;
    const shortLived = createRedisPinStore({ client, keyPrefix, expiredGraceSeconds: 0.05, maxAttempts: 3 });
    await shortLived.getOrCreateActive(
      { id: randomUUID(), tripId, pin: "042", createdAt: now, expiresAt: new Date(now.getTime() + 50), failedAttempts: 0 },
      now,
    );

    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(await client.exists(tripKey(tripId))).toBe(0);
    expect((await shortLived.consume(tripId, "042", now)).outcome).toBe("NOT_FOUND");
  });
});
