import { randomUUID } from "node:crypto";
import { Router, Request, Response } from "express";
import { estimacionesTarifaTotal } from "../../infraestructura/metricas";
import {
  estimacionesStore,
  EstimacionesNoDisponiblesError,
  ttlEstimacionSegundos,
  type EstimacionesStore,
} from "./estimacion-tarifa.store";

export interface EstimacionTarifaRequest {
  origen: { lat: number; lng: number; direccion?: string };
  destino: { lat: number; lng: number; direccion?: string };
  distanciaKm: number;
  tiempoEstimadoMin: number;
  vehicleType: "auto" | "moto";
}

export interface EstimacionTarifaResponse {
  estimacionId: string;
  distanciaKm: number;
  tiempoEstimadoMin: number;
  vehicleType: string;
  estimatedFare: number;
  currency: string;
  desglose: {
    tarifaBase: number;
    costoDistancia: number;
    costoTiempo: number;
    multiplicadorVehiculo: number;
  };
  calculadoEn: string;
  // Hasta cuándo se puede recuperar el valor con GET /tarifa/estimacion/:id.
  vigenteHasta?: string;
}

const TARIFA_BASE = 500;
const PRECIO_POR_KM = 250;
const PRECIO_POR_MINUTO = 50;

const VEHICLE_MULTIPLIER = {
  auto: 1.0,
  moto: 0.7,
};

export function calcularEstimacionTarifa(
  req: EstimacionTarifaRequest
): EstimacionTarifaResponse {
  const { distanciaKm, tiempoEstimadoMin, vehicleType } = req;

  if (typeof distanciaKm !== "number" || distanciaKm <= 0) {
    throw new Error("distanciaKm debe ser un número mayor a 0");
  }
  if (typeof tiempoEstimadoMin !== "number" || tiempoEstimadoMin <= 0) {
    throw new Error("tiempoEstimadoMin debe ser un número mayor a 0");
  }
  if (!VEHICLE_MULTIPLIER[vehicleType]) {
    throw new Error("vehicleType debe ser 'auto' o 'moto'");
  }

  const multiplicador = VEHICLE_MULTIPLIER[vehicleType];
  const costoDistancia = distanciaKm * PRECIO_POR_KM;
  const costoTiempo = tiempoEstimadoMin * PRECIO_POR_MINUTO;

  const subtotal = TARIFA_BASE + costoDistancia + costoTiempo;
  const estimatedFare = Math.round(subtotal * multiplicador * 100) / 100;

  return {
    // UUID: antes era `est_${Date.now()}`, que se repetía si dos pedidos llegaban en el mismo
    // milisegundo. Ahora el id identifica la estimación guardada en Redis.
    estimacionId: `est_${randomUUID()}`,
    distanciaKm,
    tiempoEstimadoMin,
    vehicleType,
    estimatedFare,
    currency: "ARS",
    desglose: {
      tarifaBase: TARIFA_BASE,
      costoDistancia,
      costoTiempo,
      multiplicadorVehiculo: multiplicador,
    },
    calculadoEn: new Date().toISOString(),
  };
}

// Formato de los ids que genera calcularEstimacionTarifa.
const ESTIMACION_ID = /^est_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function crearHandlersEstimacion(store: EstimacionesStore, ttlSegundos = ttlEstimacionSegundos()) {
  // POST /tarifa/estimacion: calcula la tarifa y la guarda en Redis con TTL.
  // Si Redis no está disponible, la estimación se devuelve igual (el pasajero ve el precio), pero
  // sin vigenteHasta: M6 no podrá fijarla al viaje y cobrará recalculando.
  const estimar = async (req: Request, res: Response) => {
    let resultado: EstimacionTarifaResponse;
    try {
      resultado = calcularEstimacionTarifa(req.body);
    } catch (error: any) {
      return res.status(400).json({ error: error.message || "Error al calcular estimación" });
    }
    estimacionesTarifaTotal.inc();

    const vigenteHasta = new Date(Date.parse(resultado.calculadoEn) + ttlSegundos * 1000).toISOString();
    try {
      await store.guardar({ ...resultado, vigenteHasta }, ttlSegundos);
      return res.status(200).json({ ...resultado, vigenteHasta });
    } catch (error) {
      console.warn("[estimacion-tarifa] no se pudo guardar en Redis:", (error as Error).message);
      return res.status(200).json(resultado);
    }
  };

  // GET /tarifa/estimacion/:id: devuelve la estimación tal como se le mostró al pasajero.
  const obtener = async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ESTIMACION_ID.test(id)) {
      return res.status(400).json({ error: "estimacionId inválido" });
    }
    try {
      const estimacion = await store.buscar(id);
      if (!estimacion) {
        return res.status(404).json({ error: "La estimación no existe o ya venció", code: "ESTIMACION_NO_ENCONTRADA" });
      }
      return res.status(200).json(estimacion);
    } catch (error) {
      if (error instanceof EstimacionesNoDisponiblesError) {
        res.setHeader("Retry-After", "5");
        return res.status(503).json({ error: "Estimaciones no disponibles", code: "ESTIMACIONES_NO_DISPONIBLES" });
      }
      throw error;
    }
  };

  return { estimar, obtener };
}

const handlers = crearHandlersEstimacion(estimacionesStore);
export const estimarTarifaHandler = handlers.estimar;
export const obtenerEstimacionHandler = handlers.obtener;

const router = Router();
router.post("/tarifa/estimacion", estimarTarifaHandler);
router.post("/tarifas/estimacion", estimarTarifaHandler);
router.get("/tarifa/estimacion/:id", obtenerEstimacionHandler);
router.get("/tarifas/estimacion/:id", obtenerEstimacionHandler);

export default router;
