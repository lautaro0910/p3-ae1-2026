import type { Request, Response } from 'express';
import type { Viaje } from '../models/viaje.model.js';
import { EstadoViaje } from '../models/viaje.model.js';
import { generarPin, M8ApiError, PIN_PATTERN, validarPin, type GenerarPinResponse } from '../services/pin.service.js';
import { obtenerTarifaFijada } from '../services/tarifa.service.js';
import * as viajeRepo from '../repositories/viaje.repository.js';
import { autorizarQr } from '../services/qr-identity.service.js';
import { randomUUID } from 'node:crypto';
import { consultarEstadoConductor } from '../services/conductor.service.js';
import { publicarEvento } from '../services/rabbitmq.service.js';
import {
    ejecutarServiciosFinalizacion,
    ErrorServicioFinalizacion,
    ErrorTarjetaRechazada,
    type CoordenadasFinalizacion,
    type DatosFinalizacion,
    type DatosPagoTarjeta,
} from '../services/finalizacion.service.js';
import { despacharEventosPendientes, eventoAvisoPago, idUsuarioM1 } from '../services/eventos-viaje.service.js';
import { logger } from '../../observabilidad/logger.js';
import { consultasHistorial, duracionFinalizacion, finalizaciones } from '../../observabilidad/metricas.js';

class ErrorValidacionFinalizacion extends Error {}
class ErrorDestinoPendiente extends Error {}

// Respuesta que recibe el pasajero con el PIN de inicio de viaje.
// El PIN no se guarda en la base de M6: vive solamente en Redis (M8) con su TTL.
function respuestaPin(pin: GenerarPinResponse) {
    return { codigo: pin.pin, expiresAt: pin.expiresAt };
}

// Mensajes para el conductor según el error de validación que informa M8.
const MENSAJES_ERROR_PIN: Record<string, string> = {
    PIN_INCORRECT: 'El PIN no es correcto.',
    PIN_TOO_MANY_ATTEMPTS: 'Se agotaron los 3 intentos. Pedile al pasajero que genere un PIN nuevo.',
    PIN_EXPIRED: 'El PIN venció. Pedile al pasajero que genere uno nuevo.',
    PIN_NOT_FOUND: 'El pasajero todavía no generó el PIN.',
    PIN_ALREADY_USED: 'El PIN ya fue utilizado.',
};

function mensajeErrorPin(error: M8ApiError): string {
    if (error.code === 'PIN_INCORRECT' && error.attemptsLeft !== undefined) {
        const restantes = error.attemptsLeft === 1 ? 'Te queda 1 intento' : `Te quedan ${error.attemptsLeft} intentos`;
        return `El PIN no es correcto. ${restantes}.`;
    }
    return MENSAJES_ERROR_PIN[error.code] ?? 'No se pudo validar el PIN.';
}

function parsePositiveInteger(value: unknown, nombre: string): number | null {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`${nombre} debe ser un entero positivo`);
    }
    return parsed;
}

function obtenerHeaderIdempotency(req: Request): string | undefined {
    const raw = req.headers?.['idempotency-key'] ?? req.headers?.['Idempotency-Key'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
}

function viajeParaIntegracion(viaje: Viaje) {
    return {
        id: viaje.id,
        clienteId: viaje.clienteId,
        clientUserId: viaje.clientUserId ?? null,
        conductorId: viaje.conductorId ?? null,
        driverUserId: viaje.driverUserId ?? null,
        rideRequestId: viaje.rideRequestId ?? null,
        idempotencyKey: viaje.idempotencyKey ?? null,
        origen: viaje.origen,
        destino: viaje.destino,
        codigoVerificacion: viaje.codigoVerificacion,
        fechaCreacion: viaje.fechaCreacion,
        estado: viaje.estado,
    };
}

/**
 * Viaje para otros módulos (GET /api/viajes/:id y respuesta de cancelación).
 * - M6 RF-6.5/6.6 usa id, clienteId, conductorId y estado.
 * - M2 importa direcciones de viajes completados: necesita origen, destino y completadoAt.
 * - El evento despacho.reabrir para M5 usa rideRequestId (el id de la solicitud en M5).
 */
function viajeRespuestaLegacy(viaje: Viaje, completadoAt?: Date | null) {
    return {
        id: viaje.id,
        clienteId: viaje.clienteId,
        clientUserId: viaje.clientUserId ?? null,
        conductorId: viaje.conductorId ?? null,
        estado: viaje.estado,
        canceladoPor: viaje.canceladoPor ?? null,
        origen: viaje.origen,
        destino: viaje.destino,
        fechaCreacion: viaje.fechaCreacion,
        rideRequestId: viaje.rideRequestId ?? null,
        // RF-7.1/RF-7.4: precio fijo y vehículo, para el cargo por cancelación en M7.
        tarifaFija: viaje.tarifaFija ?? null,
        tarifaMoneda: viaje.tarifaMoneda ?? null,
        tipoVehiculo: viaje.tipoVehiculo ?? null,
        ...(completadoAt ? { completadoAt } : {}),
    };
}

//en este archivo definimos los controladores del modulo de viajes, que implementan la lógica de negocio para cada endpoint definido en las rutas. Cada controlador recibe la solicitud HTTP, valida los datos, interactúa con los servicios y repositorios necesarios, y devuelve la respuesta HTTP correspondiente.
export const solicitarViaje = async (req: Request, res: Response): Promise<any> => {
    const { clienteId, clientUserId, rideRequestId, origen, destino, estimacionTarifaId } = req.body;
    const idempotencyKey = obtenerHeaderIdempotency(req) ?? req.body?.idempotencyKey ?? req.body?.idempotency_key;

    if (typeof clienteId !== 'string' || !clienteId.trim()) {
        return res.status(400).json({ error: 'clienteId es obligatorio' });
    }

    if (origen === undefined || destino === undefined) {
        return res.status(400).json({ error: 'origen y destino son obligatorios' });
    }

    let parsedClientUserId: number | null = null;
    try {
        parsedClientUserId = parsePositiveInteger(clientUserId ?? req.body?.userId, 'clientUserId');
    } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
    }

    const normalizedRideRequestId = typeof rideRequestId === 'string' && rideRequestId.trim() ? rideRequestId.trim() : undefined;
    const normalizedIdempotencyKey = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : undefined;

    if (normalizedRideRequestId || normalizedIdempotencyKey) {
        const viajeDuplicado = await viajeRepo.buscarPorRideRequestId(normalizedRideRequestId, normalizedIdempotencyKey);
        if (viajeDuplicado) {
            return res.status(200).json(viajeParaIntegracion(viajeDuplicado));
        }
    }

    // RF-7.1: si M5 envía el id de la estimación que vio el pasajero, se lee de M7 (Redis) y ese
    // precio queda fijo en el viaje. Si no se puede (venció o M7 no responde), el viaje se crea
    // igual y al finalizar se recalcula como antes.
    const tarifa = typeof estimacionTarifaId === 'string' && estimacionTarifaId.trim()
        ? await obtenerTarifaFijada(estimacionTarifaId.trim())
        : null;

    const id = randomUUID();
    const nuevoViaje: Viaje = {
        id,
        clienteId: clienteId.trim(),
        clientUserId: parsedClientUserId,
        driverUserId: null,
        rideRequestId: normalizedRideRequestId ?? null,
        idempotencyKey: normalizedIdempotencyKey ?? null,
        estado: EstadoViaje.SOLICITADO,
        origen,
        destino,
        codigoVerificacion: null,
        qrCode: null,
        qrExpiresAt: null,
        estimacionTarifaId: tarifa?.estimacionId ?? null,
        tarifaFija: tarifa?.monto ?? null,
        tarifaMoneda: tarifa?.moneda ?? null,
        tipoVehiculo: tarifa?.tipoVehiculo ?? null,
        fechaCreacion: new Date()
    };

    try {
        await viajeRepo.crear(nuevoViaje);
    } catch (error) {
        console.error('ERROR EN viajeRepo.crear:', error);
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    return res.status(201).json(viajeParaIntegracion(nuevoViaje));
};

export const obtenerViaje = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }

    let viaje: Viaje | null;
    let completadoAt: Date | null = null;
    let iniciadoAt: Date | null = null;
    let asignadoAt: Date | null = null;
    try {
        viaje = await viajeRepo.buscarPorId(id);
        if (viaje && viaje.estado !== EstadoViaje.SOLICITADO) {
            asignadoAt = await viajeRepo.buscarAsignacionViaje(id);
        }
        if (viaje?.estado === EstadoViaje.EN_CURSO || viaje?.estado === EstadoViaje.COMPLETADO) {
            iniciadoAt = await viajeRepo.buscarInicioViaje(id);
        }
        if (viaje?.estado === EstadoViaje.COMPLETADO) {
            completadoAt = await viajeRepo.buscarHoraFin(id);
        }
    } catch (error) {
        console.error('ERROR EN viajeRepo.buscarPorId:', error);
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    if (!viaje) return res.status(404).json({ error: 'Viaje no encontrado' });
    return res.json({ ...viajeRespuestaLegacy(viaje, completadoAt), asignadoAt, iniciadoAt, destinoConfirmadoAt: viaje.destinoConfirmadoAt ?? null });
};

export const cancelarViaje = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }

    const { actor, motivo } = req.body ?? {};
    if (actor !== 'cliente' && actor !== 'conductor') {
        return res.status(400).json({ error: 'El actor debe ser cliente o conductor' });
    }
    if (typeof motivo !== 'string' || !motivo.trim()) {
        return res.status(400).json({ error: 'El motivo de cancelación es obligatorio' });
    }

    let viaje: Viaje | null;
    try {
        viaje = await viajeRepo.cancelarSiCancelable(id, actor, motivo.trim());
    } catch (error) {
        console.error('ERROR EN viajeRepo.cancelarSiCancelable:', error);
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    if (!viaje) {
        let viajeExistente: Viaje | null;
        try {
            viajeExistente = await viajeRepo.buscarPorId(id);
        } catch (error) {
            console.error('ERROR EN viajeRepo.buscarPorId:', error);
            return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
        }
        if (!viajeExistente) return res.status(404).json({ error: 'Viaje no encontrado' });
        return res.status(400).json({
            error: `No se puede cancelar un viaje en estado ${viajeExistente.estado}`,
        });
    }

    // viaje.cancelado (M4) y TripCancelled (M8) quedaron en el outbox; se publican ahora o los reintenta el relay.
    void despacharEventosPendientes();
    return res.json(viajeRespuestaLegacy(viaje));
};

function validarCoordenadasFinalizacion(value: unknown, nombre: string): CoordenadasFinalizacion {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ErrorValidacionFinalizacion(`${nombre} es obligatorio y debe contener coordenadas`);
    }
    const coordinates = value as Record<string, unknown>;
    const { latitude, longitude, address } = coordinates;
    if (
        typeof latitude !== 'number' ||
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        typeof longitude !== 'number' ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
    ) {
        throw new ErrorValidacionFinalizacion(`${nombre} debe tener latitud y longitud válidas`);
    }
    if (address !== undefined && typeof address !== 'string') {
        throw new ErrorValidacionFinalizacion(`${nombre}.address debe ser texto`);
    }
    return {
        latitude,
        longitude,
        ...(typeof address === 'string' ? { address } : {}),
    };
}

function validarDatosFinalizacion(input: unknown, inicio: Date): DatosFinalizacion {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ErrorValidacionFinalizacion('El cuerpo de la solicitud debe ser un objeto JSON');
    }
    const body = input as Record<string, unknown>;
    const origen = validarCoordenadasFinalizacion(body.origen, 'origen');
    const destino = validarCoordenadasFinalizacion(body.destino, 'destino');
    if (origen.latitude === destino.latitude && origen.longitude === destino.longitude) {
        throw new ErrorValidacionFinalizacion('El origen y el destino no pueden ser iguales');
    }
    if (body.tipoVehiculo !== 'auto' && body.tipoVehiculo !== 'moto') {
        throw new ErrorValidacionFinalizacion('tipoVehiculo debe ser auto o moto');
    }
    if (
        body.metodoPago !== 'efectivo' &&
        body.metodoPago !== 'tarjeta' &&
        body.metodoPago !== 'transferencia'
    ) {
        throw new ErrorValidacionFinalizacion('metodoPago debe ser efectivo, tarjeta o transferencia');
    }
    const horaFinRecibida = new Date(String(body.horaFin));
    if (
        Number.isNaN(horaFinRecibida.getTime()) ||
        horaFinRecibida.getTime() < inicio.getTime() - MARGEN_RELOJ_MS
    ) {
        throw new ErrorValidacionFinalizacion('horaFin debe ser una fecha válida posterior al inicio del viaje');
    }
    // Un reloj del dispositivo apenas atrasado no debe impedir finalizar: se ajusta al inicio.
    const horaFin = horaFinRecibida < inicio ? new Date(inicio) : horaFinRecibida;
    if (horaFin.getTime() > Date.now() + MARGEN_RELOJ_MS) {
        throw new ErrorValidacionFinalizacion('horaFin no puede estar en el futuro');
    }
    return {
        origen,
        destino,
        tipoVehiculo: body.tipoVehiculo,
        horaFin,
        metodoPago: body.metodoPago,
    };
}

/** Tolerancia ante relojes desincronizados entre la app del conductor y el servidor. */
const MARGEN_RELOJ_MS = 2 * 60_000;

// M7 autoriza tarjetas con Mercado Pago: la app del cliente tokeniza la tarjeta y M6
// sólo reenvía el token. Estos datos no se persisten ni se registran en logs (RNF-23).
function validarDatosPagoTarjeta(value: unknown): DatosPagoTarjeta {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ErrorValidacionFinalizacion('El pago con tarjeta requiere pago.token, pago.paymentMethodId y pago.email');
    }
    const { token, paymentMethodId, email } = value as Record<string, unknown>;
    if (
        typeof token !== 'string' || !token.trim() ||
        typeof paymentMethodId !== 'string' || !paymentMethodId.trim() ||
        typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
    ) {
        throw new ErrorValidacionFinalizacion('El pago con tarjeta requiere pago.token, pago.paymentMethodId y un pago.email válido');
    }
    return { token: token.trim(), paymentMethodId: paymentMethodId.trim(), email: email.trim() };
}

export const confirmarDestino = async (req: Request, res: Response): Promise<any> => {
    try {
        const id = String(req.params.id);
        const viaje = await viajeRepo.buscarPorId(id);
        if (!viaje) return res.status(404).json({ error: 'Viaje no encontrado' });
        if (!process.env.M6_QR_IDENTITY_URL) return res.status(503).json({ error: 'Validación de participantes no disponible' });
        if (!await autorizarQr(req, res, viaje, 'CONDUCTOR')) return;
        const destinoConfirmadoAt = await viajeRepo.confirmarDestino(id, viaje.driverUserId!);
        if (!destinoConfirmadoAt) return res.status(409).json({ error: 'El viaje debe estar en curso para confirmar la llegada.' });
        return res.json({ destinoConfirmadoAt });
    } catch {
        return res.status(503).json({ error: 'No se pudo confirmar la llegada. Volvé a intentar.' });
    }
};

export const consultarSeguimiento = async (req: Request, res: Response): Promise<any> => {
    try {
        const viaje = await viajeRepo.buscarPorId(String(req.params.id));
        if (!viaje) return res.status(404).json({ error: 'Viaje no encontrado' });
        if (!process.env.M6_QR_IDENTITY_URL) return res.status(503).json({ error: 'Validación de participantes no disponible' });
        if (!await autorizarQr(req, res, viaje, 'CLIENTE')) return;
        if (viaje.estado !== EstadoViaje.EN_CURSO || viaje.destinoConfirmadoAt || !viaje.driverUserId) {
            return res.status(404).json({ error: 'No hay seguimiento activo para este viaje.' });
        }
        return res.json({ driverUserId: viaje.driverUserId });
    } catch {
        return res.status(503).json({ error: 'No se pudo consultar el viaje.' });
    }
};

export const finalizarViaje = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }

    // RF-6.4 observable: métricas por resultado y un log por intento (sin datos de pago).
    const metodo = ['efectivo', 'tarjeta', 'transferencia'].includes(req.body?.metodoPago)
        ? String(req.body.metodoPago)
        : 'invalido';
    const finTimer = duracionFinalizacion.startTimer();
    const registrar = (resultado: string, extra: Record<string, unknown> = {}) => {
        finTimer({ resultado });
        finalizaciones.inc({ resultado, metodo_pago: metodo });
        const nivel = resultado === 'completado' || resultado === 'repetida' ? 'info' : 'warn';
        logger[nivel]({ evento: 'viaje.finalizacion', resultado, metodoPago: metodo, ...extra }, 'Finalización de viaje');
    };

    try {
        const gestionarPago = req.body?.gestionarPago === true;
        if (gestionarPago) {
            const viaje = await viajeRepo.buscarPorId(id);
            if (!viaje) {
                registrar('no_encontrado');
                return res.status(404).json({ error: 'Viaje no encontrado' });
            }
            if (!process.env.M6_QR_IDENTITY_URL) {
                registrar('identidad_no_disponible');
                return res.status(503).json({ error: 'Validación de participantes no disponible' });
            }
            if (!await autorizarQr(req, res, viaje, 'CLIENTE')) {
                registrar('pago_no_autorizado');
                return;
            }
        }
        const result = await viajeRepo.finalizarSiEnCurso(id, async (viaje, inicio) => {
            if (process.env.M6_QR_IDENTITY_URL && !viaje.destinoConfirmadoAt) {
                throw new ErrorDestinoPendiente('Esperá a que el conductor confirme la llegada al destino.');
            }
            const body = viaje.destinoConfirmadoAt ? { ...req.body, horaFin: viaje.destinoConfirmadoAt.toISOString() } : req.body;
            const data = validarDatosFinalizacion(body, inicio);
            if (gestionarPago) {
                data.pagoAplicacion = data.metodoPago === 'tarjeta' && req.body.pago !== undefined
                    ? { tarjeta: validarDatosPagoTarjeta(req.body.pago) }
                    : {};
            }
            return ejecutarServiciosFinalizacion(viaje, data, inicio);
        });
        if (result.kind === 'not-found') {
            registrar('no_encontrado');
            return res.status(404).json({ error: 'Viaje no encontrado' });
        }
        if (result.kind === 'invalid-state') {
            registrar('estado_invalido', { estado: result.estado });
            return res.status(400).json({
                error: `No se puede finalizar un viaje en estado ${result.estado}`,
            });
        }

        const { viaje, finalizacion, repetida } = result;
        registrar(repetida ? 'repetida' : 'completado', {
            total: finalizacion.total,
            tiempoMinutos: finalizacion.tiempoMinutos,
            distanciaKm: finalizacion.distanciaKm,
            estadoPago: finalizacion.estadoPago,
        });
        if (!repetida) {
            // Publicación inmediata; si RabbitMQ falla, el relay periódico la reintenta.
            void despacharEventosPendientes();
        }
        const { paymentId, ...datosFinalizacion } = finalizacion;
        return res.json({
            viaje: {
                id: viaje.id,
                clienteId: viaje.clienteId,
                conductorId: viaje.conductorId ?? null,
                fechaCreacion: viaje.fechaCreacion,
                ...datosFinalizacion,
                estado: 'completado',
            },
            paymentId,
            estadoPago: finalizacion.estadoPago,
            metricasEstimadas: true,
            fuenteMetrica: 'M4',
            idempotente: repetida,
        });
    } catch (error) {
        if (error instanceof ErrorDestinoPendiente) {
            registrar('destino_pendiente');
            return res.status(409).json({ error: error.message });
        }
        if (error instanceof ErrorTarjetaRechazada) {
            // El viaje sigue EN_CURSO; se avisa al pasajero para que elija otro medio.
            await avisarTarjetaRechazada(id, error.monto);
        }
        if (error instanceof ErrorServicioFinalizacion) {
            registrar(error.status === 402 ? 'pago_rechazado' : 'error_dependencia', { causa: error.message });
            return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof ErrorValidacionFinalizacion) {
            registrar('datos_invalidos', { causa: error.message });
            return res.status(400).json({ error: error.message });
        }
        registrar('error_interno');
        logger.error({ err: error }, 'Error inesperado al finalizar el viaje');
        return res.status(503).json({ error: 'No se pudo finalizar el viaje' });
    }
};

// Aviso "Pago rechazado" al pasajero. Se publica directo (no por el outbox) porque el viaje no se
// finalizó y la transacción se deshizo. Si RabbitMQ falla, sólo se pierde el aviso: el pasajero
// igual ve el rechazo en la pantalla de pago.
async function avisarTarjetaRechazada(viajeId: string, monto: number): Promise<void> {
    try {
        const viaje = await viajeRepo.buscarPorId(viajeId);
        const recipientId = viaje ? idUsuarioM1(viaje.clientUserId, viaje.clienteId) : undefined;
        if (recipientId === undefined) return;
        const evento = eventoAvisoPago('PaymentRejected', { viajeId, recipientId, monto, occurredAt: new Date() });
        await publicarEvento(evento.exchange, evento.routingKey, evento.payload, 'topic');
    } catch (err) {
        logger.warn({ err, viajeId }, 'No se pudo publicar el aviso de tarjeta rechazada');
    }
}

export const obtenerHistorialTransiciones = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }

    try {
        const result = await viajeRepo.buscarHistorialTransiciones(id);
        if (!result.exists) {
            consultasHistorial.inc({ tipo: 'viaje', resultado: 'no_encontrado' });
            return res.status(404).json({ error: 'Viaje no encontrado' });
        }
        consultasHistorial.inc({ tipo: 'viaje', resultado: 'ok' });
        return res.json({
            historial: result.historial.map((transicion) => ({
                from: viajeRepo.estadoHistorial(transicion.from),
                to: viajeRepo.estadoHistorial(transicion.to),
                timestamp: transicion.timestamp,
                ...(transicion.detalle ? { detalle: transicion.detalle } : {}),
            })),
        });
    } catch (error) {
        consultasHistorial.inc({ tipo: 'viaje', resultado: 'error' });
        logger.error({ err: error }, 'No se pudo consultar el historial de transiciones');
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }
};

function parametroTexto(value: unknown, nombre: string): string | undefined {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 50) {
        throw new ErrorValidacionFinalizacion(`${nombre} debe ser un texto de hasta 50 caracteres`);
    }
    return value.trim();
}

function parametroEntero(value: unknown, nombre: string, defecto: number, min: number, max: number): number {
    if (value === undefined || value === '') return defecto;
    const numero = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(numero) || numero < min || numero > max) {
        throw new ErrorValidacionFinalizacion(`${nombre} debe ser un entero entre ${min} y ${max}`);
    }
    return numero;
}

/** RF-6.7: GET /api/viajes?clienteId=&conductorId=&rideRequestId=&estado=&limit=&offset= */
export const listarRegistroViajes = async (req: Request, res: Response): Promise<any> => {
    let filtros: viajeRepo.FiltrosRegistroViajes;
    try {
        const estado = parametroTexto(req.query.estado, 'estado')?.toUpperCase();
        if (estado !== undefined && !Object.values(EstadoViaje).includes(estado as EstadoViaje)) {
            throw new ErrorValidacionFinalizacion(`estado debe ser uno de: ${Object.values(EstadoViaje).join(', ')}`);
        }
        filtros = {
            clienteId: parametroTexto(req.query.clienteId, 'clienteId'),
            conductorId: parametroTexto(req.query.conductorId, 'conductorId'),
            rideRequestId: parametroTexto(req.query.rideRequestId, 'rideRequestId'),
            estado: estado as EstadoViaje | undefined,
            limit: parametroEntero(req.query.limit, 'limit', 20, 1, 100),
            offset: parametroEntero(req.query.offset, 'offset', 0, 0, 1_000_000),
        };
    } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
    }

    try {
        const { total, viajes } = await viajeRepo.buscarRegistroViajes(filtros);
        consultasHistorial.inc({ tipo: 'registro', resultado: 'ok' });
        return res.json({ total, limit: filtros.limit, offset: filtros.offset, viajes });
    } catch (error) {
        consultasHistorial.inc({ tipo: 'registro', resultado: 'error' });
        logger.error({ err: error }, 'No se pudo consultar el registro de viajes');
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }
};

export const obtenerViajesDeCliente = async (req: Request, res: Response): Promise<any> => {
    const { clienteId } = req.params;
    if (typeof clienteId !== 'string' || !clienteId.trim()) {
        return res.status(400).json({ error: 'Falta el id del cliente en la URL' });
    }

    try {
        const viajes = await viajeRepo.buscarViajesPorCliente(clienteId);
        return res.json({ clienteId, viajes });
    } catch (error) {
        console.error('ERROR EN viajeRepo.buscarViajesPorCliente:', error);
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }
};

export const obtenerViajesDeConductor = async (req: Request, res: Response): Promise<any> => {
    const { conductorId } = req.params;
    if (typeof conductorId !== 'string' || !conductorId.trim()) {
        return res.status(400).json({ error: 'Falta el id del conductor en la URL' });
    }

    try {
        const viajes = await viajeRepo.buscarViajesPorConductor(conductorId);
        return res.json({ conductorId, viajes });
    } catch (error) {
        console.error('ERROR EN viajeRepo.buscarViajesPorConductor:', error);
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }
};

export const asignarConductor = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }
    const { conductorId, driverUserId } = req.body;

    let viaje;
    try {
        viaje = await viajeRepo.buscarPorId(id);
    } catch (error) {
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    if (!viaje) return res.status(404).json({ error: 'Viaje no encontrado' });
    if (viaje.estado !== EstadoViaje.SOLICITADO) {
        return res.status(400).json({ error: `No puedes asignar un conductor en este momento. Estado actual: ${viaje.estado}` });
    }

    let parsedDriverUserId: number | null = null;
    try {
        parsedDriverUserId = parsePositiveInteger(driverUserId ?? req.body?.userId, 'driverUserId');
    } catch (error) {
        return res.status(400).json({ error: (error as Error).message });
    }

    try {
        await viajeRepo.actualizarEstado(id, EstadoViaje.CONDUCTOR_EN_CAMINO, conductorId, parsedDriverUserId);
    } catch (error) {
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    viaje.conductorId = conductorId;
    viaje.driverUserId = parsedDriverUserId;
    viaje.estado = EstadoViaje.CONDUCTOR_EN_CAMINO;
    return res.json({ mensaje: 'Conductor asignado. Su conductor está en camino a su dirección', viaje: viajeParaIntegracion(viaje) });
};

export const registrarArribo = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    
    if (typeof id !== 'string') {
        return res.status(400).json({
            error: 'Falta el id del viaje en la URL'
        });
    }

    let viaje;

    try {
        viaje = await viajeRepo.buscarPorId(id);
    } catch (error) {
        console.error('ERROR EN viajeRepo.buscarPorId:', error);
        return res.status(503).json({
            error: 'Base de datos no disponible, intente más tarde'
        });
    }

    if (!viaje) {
        return res.status(404).json({
            error: 'Viaje no encontrado'
        });
    }
    if (!await autorizarQr(req, res, viaje, 'CLIENTE')) return;

    // Si el viaje ya está ARRIBADO, el pasajero está pidiendo de nuevo (o renovando) el PIN.
    const reintentoPin = viaje.estado === EstadoViaje.ARRIBADO;
    if (!reintentoPin && viaje.estado !== EstadoViaje.CONDUCTOR_EN_CAMINO) {
        return res.status(400).json({
            error: `Transición inválida. El estado actual es ${viaje.estado}`
        });
    }

    if (!reintentoPin && !viaje.conductorId) {
        return res.status(400).json({
            error: 'El viaje no tiene conductor asignado'
        });
    }

    if (!reintentoPin) {
        try {
            const estadoConductor = await Promise.race([
                consultarEstadoConductor(viaje.conductorId!),
                new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT_M3')), 2000))
            ]) as any;

            if (estadoConductor && estadoConductor.habilitado === false) {
                return res.status(403).json({ error: 'El conductor no está habilitado' });
            }
        } catch (error) {
            console.warn('Advertencia: Servicio M3 no disponible o lento, permitiendo arribo en E2E por resiliencia:', error);
        }

        let arriboActualizado: boolean;
        try {
            arriboActualizado = await viajeRepo.marcarArribado(id);
        } catch (error) {
            console.error('ERROR EN viajeRepo.marcarArribado:', error);
            return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
        }

        if (!arriboActualizado) {
            try {
                const viajeActual = await viajeRepo.buscarPorId(id);
                if (!viajeActual || viajeActual.estado !== EstadoViaje.ARRIBADO) {
                    return res.status(400).json({ error: 'El viaje ya no está disponible para registrar el arribo' });
                }
                viaje = viajeActual;
            } catch {
                return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
            }
        } else {
            viaje.estado = EstadoViaje.ARRIBADO;

            try {
                const occurredAt = new Date().toISOString();
                await publicarEvento('viajes_exchange', 'viaje.arribado', {
                    viajeId: id,
                    conductorId: viaje.conductorId,
                    fecha: occurredAt,
                });
                if (viaje.clientUserId) {
                    await publicarEvento('mobility.events', 'driver.arrived', {
                        messageId: randomUUID(),
                        eventType: 'DriverArrived',
                        version: 1,
                        occurredAt,
                        correlationId: id,
                        producer: 'm6',
                        data: { tripId: id, recipientId: viaje.clientUserId },
                    }, 'topic');
                }
            } catch (err) {
                console.error('Advertencia: No se pudo publicar evento de arribo', err);
            }
        }
    }

    // M8 devuelve el PIN activo del viaje o, si venció o se agotaron los intentos, uno nuevo.
    // Por eso el pasajero puede volver a llamar a este endpoint para renovar el PIN.
    let pin: GenerarPinResponse;
    try {
        pin = await generarPin(viaje.id);
    } catch (error) {
        if (error instanceof M8ApiError) {
            if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
            return res.status(error.status >= 500 ? 503 : error.status)
                .json({ error: { code: error.code } });
        }
        console.error('ERROR EN generar PIN:', error);
        return res.status(503).json({ error: 'No se pudo preparar el PIN del viaje' });
    }

    return res.json({
        mensaje: 'El conductor ha arribado',
        viaje,
        pin: respuestaPin(pin),
    });
};

export const iniciarViaje = async (req: Request, res: Response): Promise<any> => {
    const { id } = req.params;
    if (typeof id !== 'string') {
        return res.status(400).json({ error: 'Falta el id del viaje en la URL' });
    }
    const pin = req.body?.pin;

    let viaje;
    try {
        viaje = await viajeRepo.buscarPorId(id);
    } catch (error) {
        console.error('ERROR EN viajeRepo.buscarPorId:', error);
        return res.status(503).json({
            error: 'Base de datos no disponible, intente más tarde'
        });
    }

    if (!viaje) return res.status(404).json({ error: 'Viaje no encontrado' });
    if (!await autorizarQr(req, res, viaje, 'CONDUCTOR')) return;
    if (viaje.estado !== EstadoViaje.ARRIBADO) {
        return res.status(400).json({ error: `No puedes iniciar el viaje en este momento. Estado actual: ${viaje.estado}` });
    }

    // El formato se controla antes de llamar a M8: un PIN mal escrito (letras, 2 o 4 dígitos)
    // no gasta intentos.
    if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) {
        return res.status(400).json({
            error: { code: 'PIN_INVALID_FORMAT', message: 'El PIN debe tener exactamente 3 números.' },
        });
    }

    // Toda la validación (PIN correcto, vencimiento e intentos) la hace M8 contra Redis en una
    // sola operación atómica. M6 no compara el PIN por su cuenta: si lo hiciera, los intentos
    // rechazados acá no se contarían y se podría probar los 1000 PIN sin límite.
    try {
        const resultado = await validarPin(id, pin);
        if (resultado.valid !== true) {
            return res.status(422).json({ error: { code: 'PIN_INCORRECT', message: 'El PIN no es correcto.' } });
        }
    } catch (error) {
        if (error instanceof M8ApiError) {
            if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
            if (error.status >= 500) {
                return res.status(503).json({ error: { code: error.code, message: 'No se pudo validar el PIN. Volvé a intentar.' } });
            }
            return res.status(error.status).json({
                error: {
                    code: error.code,
                    message: mensajeErrorPin(error),
                    ...(error.attemptsLeft !== undefined ? { attemptsLeft: error.attemptsLeft } : {}),
                },
            });
        }
        return res.status(503).json({ error: { code: 'M8_UNAVAILABLE', message: 'No se pudo validar el PIN. Volvé a intentar.' } });
    }

    try {
        const iniciado = await viajeRepo.iniciarSiArribado(id);
        if (!iniciado) {
            const estadoActual = await viajeRepo.buscarPorId(id);
            if (!estadoActual) return res.status(404).json({ error: 'Viaje no encontrado' });
            return res.status(400).json({
                error: `No puedes iniciar el viaje en este momento. Estado actual: ${estadoActual.estado}`,
            });
        }
        viaje = iniciado;
        // viaje.iniciado (trip.events) quedó en el outbox; se publica ahora o lo reintenta el relay.
        void despacharEventosPendientes();
    } catch (error) {
        return res.status(503).json({ error: 'Base de datos no disponible, intente más tarde' });
    }

    try {
        const occurredAt = new Date().toISOString();
        await publicarEvento('viajes_exchange', 'viaje.iniciado', {
            viajeId: id,
            fecha: occurredAt,
        });
        if (viaje.clientUserId) {
            await publicarEvento('mobility.events', 'trip.started', {
                messageId: randomUUID(),
                eventType: 'TripStarted',
                version: 1,
                occurredAt,
                correlationId: id,
                producer: 'm6',
                data: { tripId: id, recipientId: viaje.clientUserId },
            }, 'topic');
        }
    } catch (err) {
        console.error('Advertencia: No se pudo publicar evento de inicio', err);
    }

    return res.json({ mensaje: 'Viaje iniciado', viaje });
};
