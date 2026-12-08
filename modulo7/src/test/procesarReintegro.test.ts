import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../infraestructura/redis", () => ({
  estaEnCache: vi.fn(),
  marcarEnCache: vi.fn(),
}));
vi.mock("../infraestructura/rabbit", () => ({ publicar: vi.fn() }));
vi.mock("../Aylen/reintegro/reintegroBD", () => ({
  existeOrden: vi.fn(),
  insertarReintegro: vi.fn(),
}));
vi.mock("../Aylen/reintegro/cargoCancelacionClient", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../Aylen/reintegro/cargoCancelacionClient")>();
  return { ...real, obtenerCargo: vi.fn() };
});

import {
  procesarReintegro,
  type EventoCancelacionM6,
} from "../Aylen/reintegro/procesarReintegro";
import { estaEnCache, marcarEnCache } from "../infraestructura/redis";
import { publicar } from "../infraestructura/rabbit";
import { existeOrden, insertarReintegro } from "../Aylen/reintegro/reintegroBD";
import {
  obtenerCargo,
  ErrorTransitorio,
} from "../Aylen/reintegro/cargoCancelacionClient";

const eventoCliente: EventoCancelacionM6 = {
  viajeId: "V-1",
  clienteId: "C-1",
  conductorId: "D-1",
  motivo: "tardó demasiado en llegar",
  evento: "cancelacion_cliente",
  timestamp: "2026-09-28T20:10:00Z",
  // Datos reales del viaje que manda M6 (RF-7.4).
  estadoAnterior: "CONDUCTOR_EN_CAMINO",
  tarifa: 2400,
  moneda: "ARS",
  tipoVehiculo: "auto",
  asignadoAt: "2026-09-28T20:00:00Z",
};

const eventoConductor: EventoCancelacionM6 = {
  ...eventoCliente,
  evento: "despacho.reabrir",
};

beforeEach(() => {
  vi.resetAllMocks();
  // Estado por defecto: Redis "vacío" (sin el dato) y base "sin registro previo"
  vi.mocked(estaEnCache).mockResolvedValue(false);
  vi.mocked(existeOrden).mockResolvedValue(false);
  vi.mocked(obtenerCargo).mockResolvedValue(1000);
  vi.mocked(insertarReintegro).mockResolvedValue(true);
});

// todo funcionando, sin caídas //

describe("procesarReintegro (RF-7.5) — contrato real de M6", () => {
  it("cancelación del cliente: calcula el 95%, guarda, cachea y publica reintegro.procesado", async () => {
    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("procesado");
    expect(insertarReintegro).toHaveBeenCalledWith({
      idOrden: "V-1", // usa viajeId como clave, no idOrden
      viajeId: "V-1",
      montoCancelacion: 1000,
      montoReintegro: 950,
    });
    expect(marcarEnCache).toHaveBeenCalledWith("V-1");
    expect(publicar).toHaveBeenCalledWith(
      "reintegro.procesado",
      { idOrden: "V-1", viajeId: "V-1", montoReintegro: 950 },
      "V-1"
    );
  });

  it("traduce el evento 'cancelacion_cliente' a requestedBy: 'cliente' al llamar a RF-7.4", async () => {
    await procesarReintegro(eventoCliente);

    expect(obtenerCargo).toHaveBeenCalledWith(
      expect.objectContaining({ tripId: "V-1", requestedBy: "cliente" })
    );
  });

  it("traduce el evento 'despacho.reabrir' a requestedBy: 'conductor' al llamar a RF-7.4", async () => {
    vi.mocked(obtenerCargo).mockResolvedValue(0); // conductor no genera cargo

    await procesarReintegro(eventoConductor);

    expect(obtenerCargo).toHaveBeenCalledWith(
      expect.objectContaining({ tripId: "V-1", requestedBy: "conductor" })
    );
  });

  it("redondea el reintegro a 2 decimales", async () => {
    vi.mocked(obtenerCargo).mockResolvedValue(333.33);

    await procesarReintegro(eventoCliente);

    expect(insertarReintegro).toHaveBeenCalledWith(
      expect.objectContaining({ montoReintegro: 316.66 })
    );
  });

  it("sin cargo (cancela el conductor): no guarda ni publica", async () => {
    vi.mocked(obtenerCargo).mockResolvedValue(0);

    const resultado = await procesarReintegro(eventoConductor);

    expect(resultado).toBe("sin_cargo");
    expect(insertarReintegro).not.toHaveBeenCalled();
    expect(publicar).not.toHaveBeenCalled();
  });

  it("propaga el error si RF-7.4 falla (transitorio) y no guarda nada", async () => {
    vi.mocked(obtenerCargo).mockRejectedValue(new ErrorTransitorio("caído"));

    await expect(procesarReintegro(eventoCliente)).rejects.toBeInstanceOf(ErrorTransitorio);
    expect(insertarReintegro).not.toHaveBeenCalled();
    expect(publicar).not.toHaveBeenCalled();
  });
});

// IDEMPOTENCIA (RF7.6) — sin caídas, solo mensajes repetidos

describe("idempotencia (RF-7.6 / RNF-08)", () => {
  it("duplicado detectado en Redis: corta antes de llamar a RF-7.4", async () => {
    vi.mocked(estaEnCache).mockResolvedValue(true);

    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("duplicado");
    expect(obtenerCargo).not.toHaveBeenCalled();
    expect(insertarReintegro).not.toHaveBeenCalled();
    expect(publicar).not.toHaveBeenCalled();
  });

  it("duplicado detectado en la base (Redis vacío): repone la caché", async () => {
    vi.mocked(existeOrden).mockResolvedValue(true);

    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("duplicado");
    expect(marcarEnCache).toHaveBeenCalledWith("V-1");
    expect(publicar).not.toHaveBeenCalled();
  });

  it("si el INSERT pierde la carrera (UNIQUE), no publica el evento", async () => {
    vi.mocked(insertarReintegro).mockResolvedValue(false);

    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("duplicado");
    expect(publicar).not.toHaveBeenCalled();
  });
});

// mensajes simultáneos, sin caídas

describe("concurrencia (RNF-09)", () => {
  it("10 mensajes idénticos simultáneos generan UN reintegro y UN evento", async () => {
    const guardados = new Set<string>();
    vi.mocked(insertarReintegro).mockImplementation(async (r) => {
      await new Promise((res) => setTimeout(res, 5));
      if (guardados.has(r.idOrden)) return false;
      guardados.add(r.idOrden);
      return true;
    });

    const resultados = await Promise.all(
      Array.from({ length: 10 }, () => procesarReintegro(eventoCliente))
    );

    expect(resultados.filter((r) => r === "procesado")).toHaveLength(1);
    expect(resultados.filter((r) => r === "duplicado")).toHaveLength(9);
    expect(publicar).toHaveBeenCalledTimes(1);
  });

  it("el problema: sin restricción única cada mensaje generaría su propio reintegro", async () => {
    vi.mocked(insertarReintegro).mockResolvedValue(true); // simula una tabla sin UNIQUE

    await Promise.all(Array.from({ length: 10 }, () => procesarReintegro(eventoCliente)));

    expect(publicar).toHaveBeenCalledTimes(10); // 10 devoluciones por un mismo cobro
  });
});

// CAÍDA DE REDIS — casos 1 y 2 de la matriz de resiliencia

describe("caída de Redis", () => {
  it("caso 1: Redis caído (o vacío) + orden NUEVA → se procesa igual, usando la base", async () => {
    // estaEnCache ya devuelve false por el beforeEach (simula "Redis no responde/no tiene el dato")
    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("procesado");
    expect(existeOrden).toHaveBeenCalledWith("V-1"); // sin Redis, consulta la base
  });

  it("caso 2: Redis caído (o vacío) + orden YA procesada → detecta duplicado por la base", async () => {
    vi.mocked(existeOrden).mockResolvedValue(true); // "ya existe", según la base

    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("duplicado");
  });
});

// CAÍDA DE LA SUPABASE — casos 11, 12 y 13
//  se simula mockeando reintegroBD para que rechace, como si la conexión fallara.

describe("caída de la base de datos (Supabase)", () => {
  it("caso 11: base caída + orden YA cacheada en Redis → responde duplicado sin tocar la base", async () => {
    vi.mocked(estaEnCache).mockResolvedValue(true);
    vi.mocked(existeOrden).mockRejectedValue(new Error("Postgres: connection refused"));

    const resultado = await procesarReintegro(eventoCliente);

    expect(resultado).toBe("duplicado");
    expect(existeOrden).not.toHaveBeenCalled(); // ni se llegó a preguntar: Redis alcanzó
  });

  it("caso 12: base caída + orden NUEVA (no en caché) → no puede garantizar idempotencia, propaga el error", async () => {
    vi.mocked(estaEnCache).mockResolvedValue(false);
    vi.mocked(existeOrden).mockRejectedValue(new Error("Postgres: connection refused"));

    await expect(procesarReintegro(eventoCliente)).rejects.toThrow("connection refused");
    expect(insertarReintegro).not.toHaveBeenCalled(); // nunca llega a intentar guardar
    expect(obtenerCargo).not.toHaveBeenCalled(); // falla antes de llamar a RF7.4
  });

  it("caso 13: el INSERT falla por caída de la base (después de consultar el cargo con éxito)", async () => {
    vi.mocked(existeOrden).mockResolvedValue(false); // pasó el chequeo de duplicado
    vi.mocked(insertarReintegro).mockRejectedValue(new Error("Postgres: connection refused"));

    await expect(procesarReintegro(eventoCliente)).rejects.toThrow("connection refused");
    expect(publicar).not.toHaveBeenCalled(); // no avisa un reintegro que no llegó a guardarse
  });
});

// DATOS REALES DEL VIAJE (RF-7.4) — antes se usaban $5.000, auto y "asignado" para todos

describe("cargo con los datos reales del viaje", () => {
  it("manda a RF-7.4 la tarifa, el vehículo, el estado y la hora de asignación reales", async () => {
    await procesarReintegro({ ...eventoCliente, tipoVehiculo: "moto", tarifa: 1680, estadoAnterior: "ARRIBADO" });

    expect(obtenerCargo).toHaveBeenCalledWith({
      tripId: "V-1",
      requestedBy: "cliente",
      vehicleType: "moto",
      tripStatus: "arribado",
      estimatedFare: 1680,
      assignedAt: "2026-09-28T20:00:00Z",
      cancelledAt: "2026-09-28T20:10:00Z",
    });
  });

  it("traduce los estados de M6 al formato de RF-7.4", async () => {
    const casos: Array<[string, string]> = [
      ["SOLICITADO", "solicitado"],
      ["ASIGNADO", "asignado"],
      ["CONDUCTOR_EN_CAMINO", "conductor_en_camino"],
      ["ARRIBADO", "arribado"],
      ["EN_CURSO", "arribado"],
    ];
    for (const [m6, rf74] of casos) {
      vi.mocked(obtenerCargo).mockClear();
      await procesarReintegro({ ...eventoCliente, estadoAnterior: m6 });
      expect(obtenerCargo).toHaveBeenCalledWith(expect.objectContaining({ tripStatus: rf74 }));
    }
  });

  it("sin tarifa fija no se cobra un monto inventado: sin_cargo y queda en el log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const resultado = await procesarReintegro({ ...eventoCliente, tarifa: null });

    expect(resultado).toBe("sin_cargo");
    expect(obtenerCargo).not.toHaveBeenCalled();
    expect(insertarReintegro).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("un evento viejo (sin datos del viaje) tampoco cobra los $5.000 de antes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { estadoAnterior, tarifa, moneda, tipoVehiculo, asignadoAt, ...eventoViejo } = eventoCliente;

    const resultado = await procesarReintegro(eventoViejo);

    expect(resultado).toBe("sin_cargo");
    expect(obtenerCargo).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
