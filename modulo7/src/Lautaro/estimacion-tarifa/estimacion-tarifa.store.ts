import { redis } from "../../infraestructura/redis";
import type { EstimacionTarifaResponse } from "./estimacion-tarifa";

// Almacenamiento de las estimaciones de tarifa en Redis.
//
// Cada estimación se guarda con su id y un TTL (30 minutos por defecto). Así, el precio que vio el
// pasajero queda registrado y M6 puede leer exactamente ese valor al crear el viaje, en lugar de
// volver a calcularlo con otros datos. Pasado el TTL, Redis borra la clave solo.

const PREFIJO = "m7:tarifa:estimacion:";
const TIMEOUT_MS = 1500;

export const TTL_ESTIMACION_SEGUNDOS_DEFECTO = 1800;

export function ttlEstimacionSegundos(valor = process.env.TARIFA_ESTIMACION_TTL_SEGUNDOS): number {
  const numero = Number(valor);
  return Number.isInteger(numero) && numero > 0 ? numero : TTL_ESTIMACION_SEGUNDOS_DEFECTO;
}

// Contrato mínimo del cliente Redis que usa este módulo (permite probarlo con un doble).
export interface ClienteRedisEstimaciones {
  set(clave: string, valor: string, opciones: { EX: number }): Promise<unknown>;
  get(clave: string): Promise<string | null>;
}

export interface EstimacionesStore {
  guardar(estimacion: EstimacionTarifaResponse, ttlSegundos: number): Promise<void>;
  // null si no existe o ya venció.
  buscar(estimacionId: string): Promise<EstimacionTarifaResponse | null>;
}

// Redis no respondió o devolvió un error.
export class EstimacionesNoDisponiblesError extends Error {
  constructor(cause: unknown) {
    super("El almacenamiento de estimaciones (Redis) no está disponible", { cause });
    this.name = "EstimacionesNoDisponiblesError";
  }
}

function conLimite<T>(promesa: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promesa,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error("redis timeout")), TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function crearEstimacionesStore(cliente: ClienteRedisEstimaciones): EstimacionesStore {
  return {
    async guardar(estimacion, ttlSegundos) {
      try {
        await conLimite(cliente.set(PREFIJO + estimacion.estimacionId, JSON.stringify(estimacion), { EX: ttlSegundos }));
      } catch (error) {
        throw new EstimacionesNoDisponiblesError(error);
      }
    },
    async buscar(estimacionId) {
      let valor: string | null;
      try {
        valor = await conLimite(cliente.get(PREFIJO + estimacionId));
      } catch (error) {
        throw new EstimacionesNoDisponiblesError(error);
      }
      return valor === null ? null : (JSON.parse(valor) as EstimacionTarifaResponse);
    },
  };
}

export const estimacionesStore = crearEstimacionesStore(redis as unknown as ClienteRedisEstimaciones);
