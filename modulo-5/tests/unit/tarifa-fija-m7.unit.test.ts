import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { RideRequestService } from '../../src/services/ride-request.service';
import { M4ClientService } from '../../src/services/m4-client.service';

/**
 * RF-7.1 / RF-5.1 — Precio fijo del viaje.
 * M5 conserva el id de la estimación que M7 guardó en Redis (fareToken) y se lo pasa a M6 al crear
 * el viaje. Si M7 no responde, el respaldo usa la misma fórmula que M7.
 */
describe('Tarifa fija: estimación de M7 guardada en Redis', () => {
  let service: RideRequestService;
  const originalFetch = global.fetch;
  const origin = { latitude: -34.6037, longitude: -58.3816, address: 'Obelisco' };
  const destination = { latitude: -34.5885, longitude: -58.3974, address: 'Recoleta' };

  beforeEach(() => {
    process.env.M4_MOCK = 'true';
    process.env.M7_URL = 'http://m7.test';
    service = new RideRequestService(undefined, undefined, new M4ClientService());
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.M7_URL;
    delete process.env.M4_MOCK;
    service.stopExpirationWorker();
  });

  const estimar = (km: number, tipo: 'AUTO' | 'MOTO' = 'AUTO') =>
    (service as any).fetchEstimatedFareFromM7(km, tipo, origin, destination);

  it('guarda como fareToken el estimacionId que M7 dejó en Redis', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({
      estimacionId: 'est_3f1c2a9e-5b7d-4e21-9a0c-1d2e3f4a5b6c',
      estimatedFare: 2400,
      currency: 'ARS',
      distanciaKm: 5,
      tiempoEstimadoMin: 13,
      vigenteHasta: new Date(Date.now() + 1_800_000).toISOString(),
    }), { status: 200 })) as any;

    const fare = await estimar(5);

    expect(fare.amount).toBe(2400);
    expect(fare.fareToken).toBe('est_3f1c2a9e-5b7d-4e21-9a0c-1d2e3f4a5b6c');
  });

  it('sin vigenteHasta (M7 no la pudo guardar) no hay fareToken', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({
      estimacionId: 'est_3f1c2a9e-5b7d-4e21-9a0c-1d2e3f4a5b6c',
      estimatedFare: 2400,
    }), { status: 200 })) as any;

    expect((await estimar(5)).fareToken).toBeUndefined();
  });

  it('si M7 no responde, el respaldo da el mismo precio que M7: 500 + 250/km + 50/min', async () => {
    global.fetch = jest.fn(async () => { throw new Error('ECONNREFUSED'); }) as any;

    // 5 km → 13 min estimados: 500 + 1250 + 650 = 2400 (igual que M7)
    const auto = await estimar(5);
    expect(auto.amount).toBe(2400);
    expect(auto.fareToken).toBeUndefined();

    // Moto: × 0.7 → 1680
    expect((await estimar(5, 'MOTO')).amount).toBe(1680);
  });

  it('envía el id de la estimación a M6 al crear el viaje', async () => {
    const llamadas: Array<{ url: string; body: any }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      llamadas.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ id: 'trip-1' }), { status: 201 });
    }) as any;

    await (service as any).notifyM6TripAssigned(
      'client_1', 'Obelisco', 'Recoleta', 'drv_101', 'req-1', 1, 2,
      'est_3f1c2a9e-5b7d-4e21-9a0c-1d2e3f4a5b6c',
    );

    const creacion = llamadas.find((llamada) => llamada.url.endsWith('/api/viajes'));
    expect(creacion?.body.estimacionTarifaId).toBe('est_3f1c2a9e-5b7d-4e21-9a0c-1d2e3f4a5b6c');
  });
});
