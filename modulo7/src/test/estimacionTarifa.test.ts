import { describe, expect, it, vi } from "vitest";

vi.mock("../infraestructura/metricas", () => ({ estimacionesTarifaTotal: { inc: vi.fn() } }));
vi.mock("../infraestructura/redis", () => ({ redis: {} }));

import { calcularEstimacionTarifa, crearHandlersEstimacion } from "../Lautaro/estimacion-tarifa/estimacion-tarifa";
import {
  crearEstimacionesStore,
  EstimacionesNoDisponiblesError,
  ttlEstimacionSegundos,
  type ClienteRedisEstimaciones,
} from "../Lautaro/estimacion-tarifa/estimacion-tarifa.store";

const PEDIDO = {
  origen: { lat: -27.4692, lng: -58.8306 },
  destino: { lat: -27.48, lng: -58.84 },
  distanciaKm: 10,
  tiempoEstimadoMin: 20,
  vehicleType: "auto" as const,
};

// Redis en memoria que respeta el TTL según un reloj controlado.
function redisFalso() {
  let ahora = 0;
  const datos = new Map<string, { valor: string; vence: number }>();
  const cliente: ClienteRedisEstimaciones & { ttls: number[] } = {
    ttls: [],
    async set(clave, valor, { EX }) {
      cliente.ttls.push(EX);
      datos.set(clave, { valor, vence: ahora + EX * 1000 });
    },
    async get(clave) {
      const item = datos.get(clave);
      return item && item.vence > ahora ? item.valor : null;
    },
  };
  return { cliente, avanzar: (ms: number) => { ahora += ms; } };
}

function respuesta() {
  const res: any = { statusCode: 200, headers: {} };
  res.status = (s: number) => { res.statusCode = s; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  return res;
}

describe("RF-7.1 - Fórmula de la estimación (sin cambios)", () => {
  it("500 de base + 250 por km + 50 por minuto", () => {
    expect(calcularEstimacionTarifa(PEDIDO).estimatedFare).toBe(4000);
    expect(calcularEstimacionTarifa({ ...PEDIDO, vehicleType: "moto" }).estimatedFare).toBe(2800);
  });

  it("cada estimación tiene un id único", () => {
    const ids = new Set(Array.from({ length: 500 }, () => calcularEstimacionTarifa(PEDIDO).estimacionId));
    expect(ids.size).toBe(500);
  });
});

describe("RF-7.1 - Estimación guardada en Redis", () => {
  it("el TTL por defecto es de 30 minutos y se puede configurar", () => {
    expect(ttlEstimacionSegundos(undefined)).toBe(1800);
    expect(ttlEstimacionSegundos("600")).toBe(600);
    expect(ttlEstimacionSegundos("abc")).toBe(1800);
  });

  it("POST guarda la estimación con TTL y GET devuelve exactamente el mismo valor", async () => {
    const { cliente } = redisFalso();
    const handlers = crearHandlersEstimacion(crearEstimacionesStore(cliente), 1800);

    const creada = respuesta();
    await handlers.estimar({ body: PEDIDO } as any, creada);
    expect(creada.statusCode).toBe(200);
    expect(creada.body.estimatedFare).toBe(4000);
    expect(creada.body.vigenteHasta).toBeDefined();
    expect(cliente.ttls).toEqual([1800]);

    const leida = respuesta();
    await handlers.obtener({ params: { id: creada.body.estimacionId } } as any, leida);
    expect(leida.statusCode).toBe(200);
    expect(leida.body).toEqual(creada.body);
  });

  it("después de 30 minutos la estimación ya no está (404)", async () => {
    const { cliente, avanzar } = redisFalso();
    const handlers = crearHandlersEstimacion(crearEstimacionesStore(cliente), 1800);
    const creada = respuesta();
    await handlers.estimar({ body: PEDIDO } as any, creada);

    avanzar(1800 * 1000);
    const leida = respuesta();
    await handlers.obtener({ params: { id: creada.body.estimacionId } } as any, leida);

    expect(leida.statusCode).toBe(404);
    expect(leida.body.code).toBe("ESTIMACION_NO_ENCONTRADA");
  });

  it("si Redis falla, el pasajero igual ve el precio (sin vigenteHasta)", async () => {
    const roto: ClienteRedisEstimaciones = {
      set: async () => { throw new Error("ECONNREFUSED"); },
      get: async () => { throw new Error("ECONNREFUSED"); },
    };
    const handlers = crearHandlersEstimacion(crearEstimacionesStore(roto), 1800);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const creada = respuesta();
    await handlers.estimar({ body: PEDIDO } as any, creada);
    expect(creada.statusCode).toBe(200);
    expect(creada.body.estimatedFare).toBe(4000);
    expect(creada.body.vigenteHasta).toBeUndefined();

    const leida = respuesta();
    await handlers.obtener({ params: { id: creada.body.estimacionId } } as any, leida);
    expect(leida.statusCode).toBe(503);
    expect(leida.headers["Retry-After"]).toBe("5");
  });

  it("rechaza ids con formato inválido sin consultar Redis", async () => {
    const get = vi.fn();
    const handlers = crearHandlersEstimacion(crearEstimacionesStore({ set: vi.fn(), get }), 1800);

    const leida = respuesta();
    await handlers.obtener({ params: { id: "m7:otra-clave" } } as any, leida);

    expect(leida.statusCode).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });

  it("un pedido inválido no se guarda", async () => {
    const set = vi.fn();
    const handlers = crearHandlersEstimacion(crearEstimacionesStore({ set, get: vi.fn() }), 1800);

    const res = respuesta();
    await handlers.estimar({ body: { ...PEDIDO, distanciaKm: 0 } } as any, res);

    expect(res.statusCode).toBe(400);
    expect(set).not.toHaveBeenCalled();
  });

  it("buscar traduce las fallas de Redis a EstimacionesNoDisponiblesError", async () => {
    const store = crearEstimacionesStore({ set: vi.fn(), get: async () => { throw new Error("x"); } });
    await expect(store.buscar("est_x")).rejects.toBeInstanceOf(EstimacionesNoDisponiblesError);
  });
});
