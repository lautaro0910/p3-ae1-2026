// src/models/viaje.model.ts
// Este archivo define el modelo de datos para los viajes, incluyendo la interfaz Viaje y el enum EstadoViaje. La interfaz Viaje representa un viaje con sus propiedades, mientras que el enum EstadoViaje define los posibles estados de un viaje.
export enum EstadoViaje {
    SOLICITADO = 'SOLICITADO',
    ASIGNADO = 'ASIGNADO',
    CONDUCTOR_EN_CAMINO = 'CONDUCTOR_EN_CAMINO',
    ARRIBADO = 'ARRIBADO', 
    EN_CURSO = 'EN_CURSO',
    COMPLETADO = 'COMPLETADO',
    CANCELADO = 'CANCELADO'
}

export interface Viaje {
    id: string;
    clienteId: string;
    clientUserId?: number | null;
    conductorId?: string;
    driverUserId?: number | null;
    rideRequestId?: string | null;
    idempotencyKey?: string | null;
    estado: EstadoViaje;
    canceladoPor?: 'cliente' | 'conductor' | null;
    origen: string;
    destino: string;
    codigoVerificacion: string | null;
    qrCode: string | null;
    qrExpiresAt: Date | null;
    destinoConfirmadoAt?: Date | null;
    // RF-7.1: precio fijado al crear el viaje, leído de la estimación que M7 guardó en Redis.
    // Es lo que se cobra al finalizar. null si no se pudo fijar (se recalcula al finalizar).
    estimacionTarifaId?: string | null;
    tarifaFija?: number | null;
    tarifaMoneda?: string | null;
    // 'auto' o 'moto', tomado de la estimación. Lo necesita M7 para el cargo por cancelación.
    tipoVehiculo?: 'auto' | 'moto' | null;
    fechaCreacion: Date;
}