import { calculoReintegro } from "./calculoReintegro";
import { obtenerCargo, type CargoRequest } from "./cargoCancelacionClient";
import { existeOrden, insertarReintegro } from "./reintegroBD";
import { estaEnCache, marcarEnCache } from "../../infraestructura/redis";
import { publicar } from "../../infraestructura/rabbit";
import { reintegrosProcesadosTotal, reintegroDuracionSegundos } from "../../infraestructura/metricas";

export interface EventoCancelacionM6 {
  viajeId: string;
  clienteId: string;
  conductorId?: string;
  motivo: string;
  evento: "cancelacion_cliente" | "despacho.reabrir";
  timestamp: string;
  // RF-7.4: datos reales del viaje que manda M6 desde el cambio de tarifa fija.
  // Pueden faltar en eventos viejos o si el viaje no tiene tarifa fija.
  estadoAnterior?: string | null;
  tarifa?: number | null;
  moneda?: string | null;
  tipoVehiculo?: "auto" | "moto" | null;
  asignadoAt?: string | null;
}

export type Resultado = "procesado" | "duplicado" | "sin_cargo";

const redondear = (n: number) => Math.round(n * 100) / 100;

// Si M6 no informa el vehículo se usa auto (multiplicador 1.0, el de la tarifa base).
const VEHICLE_TYPE_DEFAULT = "auto" as const;

// Estado del viaje en M6 (mayúsculas) → estado que entiende el cargo por cancelación.
// EN_CURSO se cobra como "arribado": el conductor ya estaba con el pasajero.
const ESTADO_CARGO: Record<string, string> = {
  SOLICITADO: "solicitado",
  ASIGNADO: "asignado",
  CONDUCTOR_EN_CAMINO: "conductor_en_camino",
  ARRIBADO: "arribado",
  EN_CURSO: "arribado",
};

function tarifaValida(tarifa: unknown): tarifa is number {
  return typeof tarifa === "number" && Number.isFinite(tarifa) && tarifa > 0;
}

export async function procesarReintegro(ev: EventoCancelacionM6): Promise<Resultado> {
  const idOrden = ev.viajeId;
  const requestedBy = ev.evento === "cancelacion_cliente" ? "cliente" : "conductor";

  // Verificación de idempotencia (primero Redis, si no PostgreSQL)
  if ((await estaEnCache(idOrden)) || (await existeOrden(idOrden))) {
    await marcarEnCache(idOrden);
    return "duplicado";
  }

  // Antes se usaban valores fijos ($5.000, auto, "asignado") para todos los viajes. Ahora el cargo
  // se calcula con la tarifa fija del viaje, su vehículo, su estado y la hora de asignación.
  // Sin tarifa real no se cobra: es preferible no cobrar a cobrar un monto inventado.
  if (!tarifaValida(ev.tarifa)) {
    console.warn(JSON.stringify({
      evento: "reintegro.sin_tarifa",
      viajeId: ev.viajeId,
      mensaje: "El viaje no tiene tarifa fija: no se cobra cargo por cancelación",
    }));
    return "sin_cargo";
  }
  const tripStatus = ESTADO_CARGO[String(ev.estadoAnterior ?? "").toUpperCase()];
  if (!tripStatus) {
    console.warn(JSON.stringify({
      evento: "reintegro.sin_estado",
      viajeId: ev.viajeId,
      estadoAnterior: ev.estadoAnterior ?? null,
      mensaje: "Estado previo desconocido: no se cobra cargo por cancelación",
    }));
    return "sin_cargo";
  }

  const request: CargoRequest = {
    tripId: ev.viajeId,
    requestedBy,
    vehicleType: ev.tipoVehiculo === "moto" ? "moto" : VEHICLE_TYPE_DEFAULT,
    tripStatus,
    estimatedFare: ev.tarifa,
    assignedAt: ev.asignadoAt ?? undefined,
    cancelledAt: ev.timestamp,
  };

  const cargo = await obtenerCargo(request);
  if (cargo <= 0) return "sin_cargo";

  const montoReintegro = redondear(calculoReintegro(cargo));

  const finTimer = reintegroDuracionSegundos.startTimer();
  const insertado = await insertarReintegro({
    idOrden,
    viajeId: ev.viajeId,
    montoCancelacion: cargo,
    montoReintegro,
  });
  finTimer();

  await marcarEnCache(idOrden);
  if (!insertado) return "duplicado";

  reintegrosProcesadosTotal.inc();
  publicar(
    "reintegro.procesado",
    { idOrden, viajeId: ev.viajeId, montoReintegro },
    idOrden
  );
  return "procesado";
}