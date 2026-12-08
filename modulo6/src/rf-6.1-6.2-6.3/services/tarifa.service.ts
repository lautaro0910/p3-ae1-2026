import axios from 'axios';

// RF-7.1: lectura de la estimación de tarifa que M7 guardó en Redis.
//
// Cuando M5 crea el viaje, envía el id de la estimación que se le mostró al pasajero. M6 le pide a
// M7 ese valor guardado y lo fija en el viaje: es el precio que se cobra al finalizar, sin volver a
// calcularlo con el tiempo real del recorrido.
// La URL se lee en cada llamada (no al importar), igual que el resto de las llamadas a M7 de M6.
function m7Url(): string {
    return (process.env.M7_URL || 'http://localhost:3002').replace(/\/$/, '');
}
const M7_TIMEOUT_MS = Number(process.env.M7_TARIFA_TIMEOUT_MS) || 2000;

// Mismo formato de id que genera M7 (est_<uuid>).
export const ESTIMACION_ID_PATTERN = /^est_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TarifaFijada {
    estimacionId: string;
    monto: number;
    moneda: string;
    // Tipo de vehículo con el que se estimó ('auto' o 'moto'). Lo usa el cargo por cancelación.
    tipoVehiculo: 'auto' | 'moto' | null;
}

// Devuelve la tarifa guardada o null si no se pudo obtener (venció, no existe, M7 o Redis caídos).
// Nunca lanza: si no hay tarifa fija, el viaje se crea igual y al finalizar se recalcula.
export async function obtenerTarifaFijada(estimacionId: string): Promise<TarifaFijada | null> {
    if (!ESTIMACION_ID_PATTERN.test(estimacionId)) return null;
    try {
        const { data } = await axios.get(`${m7Url()}/tarifa/estimacion/${encodeURIComponent(estimacionId)}`, {
            timeout: M7_TIMEOUT_MS,
        });
        const monto = Number(data?.estimatedFare);
        if (!Number.isFinite(monto) || monto < 0) return null;
        return {
            estimacionId,
            monto,
            moneda: typeof data?.currency === 'string' && data.currency ? data.currency : 'ARS',
            tipoVehiculo: data?.vehicleType === 'auto' || data?.vehicleType === 'moto' ? data.vehicleType : null,
        };
    } catch (error) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        console.warn(`[tarifa] No se pudo fijar la estimación ${estimacionId} (${status ?? 'sin respuesta'}); se recalculará al finalizar.`);
        return null;
    }
}
