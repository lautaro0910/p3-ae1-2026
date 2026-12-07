import axios from 'axios';
import { createHash } from 'node:crypto';

// Cliente de M6 para el PIN de inicio de viaje que administra M8 (guardado en Redis con TTL).
const M8_URL = process.env.M8_URL || 'http://localhost:3103';
const M8_TIMEOUT_MS = Number(process.env.M8_TIMEOUT_MS) || 3000;
// Se conserva el nombre de la variable para no obligar a cambiar los .env existentes.
const M8_PIN_API_KEY = process.env.M8_QR_API_KEY;
const IDEMPOTENCY_NAMESPACE = Buffer.from('2ba7d4a0846e4e8bbc2c4c777a937d5a', 'hex');
const cliente = axios.create({ baseURL: M8_URL, timeout: M8_TIMEOUT_MS });

// Formato que debe tener el PIN que escribe el conductor.
export const PIN_PATTERN = /^[0-9]{3}$/;

export class M8ApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        readonly retryAfter?: string,
        // Intentos que le quedan al conductor (sólo cuando el PIN fue incorrecto).
        readonly attemptsLeft?: number,
    ) {
        super(code);
        this.name = 'M8ApiError';
    }
}

export interface GenerarPinResponse {
    pin: string;
    expiresAt: string;
}

export interface ValidarPinResponse {
    valid: boolean;
}

// Clave de idempotencia determinística (UUID v5) a partir del viaje y el PIN. Si la respuesta
// de M8 se pierde y M6 reintenta, M8 reconoce la misma operación y no la cuenta dos veces.
export function crearClaveIdempotenciaPin(tripId: string, pin: string): string {
    const hash = createHash('sha1')
        .update(IDEMPOTENCY_NAMESPACE)
        .update(`${tripId}\0${pin}`)
        .digest();
    const bytes = Buffer.from(hash.subarray(0, 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function serviceHeaders(idempotencyKey?: string): Record<string, string> {
    return {
        ...(M8_PIN_API_KEY ? { 'x-api-key': M8_PIN_API_KEY } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };
}

// Pide a M8 el PIN del viaje. Si ya hay uno activo, M8 devuelve el mismo.
export async function generarPin(tripId: string): Promise<GenerarPinResponse> {
    try {
        const response = await cliente.post('/pin', { tripId }, { headers: serviceHeaders() });
        if (response.status !== 201) {
            throw new M8ApiError(502, 'M8_UNEXPECTED_STATUS');
        }
        return response.data as GenerarPinResponse;
    } catch (error) {
        throw toM8ApiError(error);
    }
}

// Pide a M8 que valide y consuma el PIN. M8 cuenta los intentos fallidos.
export async function validarPin(tripId: string, pin: string): Promise<ValidarPinResponse> {
    try {
        const idempotencyKey = crearClaveIdempotenciaPin(tripId, pin);
        const response = await cliente.post('/pin/validate', { tripId, pin }, {
            headers: serviceHeaders(idempotencyKey),
        });
        if (response.status !== 200) {
            throw new M8ApiError(502, 'M8_UNEXPECTED_STATUS');
        }
        return response.data as ValidarPinResponse;
    } catch (error) {
        throw toM8ApiError(error);
    }
}

function toM8ApiError(error: unknown): M8ApiError {
    if (error instanceof M8ApiError) return error;
    if (!axios.isAxiosError(error) || !error.response) {
        return new M8ApiError(503, 'M8_UNAVAILABLE');
    }

    const responseData = asRecord(error.response.data);
    const errorData = asRecord(responseData.error);
    const code = typeof errorData.code === 'string'
        ? errorData.code
        : typeof responseData.code === 'string'
            ? responseData.code
            : `M8_HTTP_${error.response.status}`;
    const retryAfterHeader = error.response.headers['retry-after'];
    const retryAfter = Array.isArray(retryAfterHeader)
        ? retryAfterHeader[0]
        : typeof retryAfterHeader === 'string'
            ? retryAfterHeader
            : undefined;

    return new M8ApiError(error.response.status, code, retryAfter, leerIntentosRestantes(errorData));
}

// M8 informa los intentos restantes en error.details: [{ field: 'attemptsLeft', reason: '2' }].
function leerIntentosRestantes(errorData: Record<string, unknown>): number | undefined {
    if (!Array.isArray(errorData.details)) return undefined;
    const detalle = errorData.details
        .map(asRecord)
        .find((item) => item.field === 'attemptsLeft');
    const valor = Number(detalle?.reason);
    return Number.isInteger(valor) && valor >= 0 ? valor : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object'
        ? value as Record<string, unknown>
        : {};
}
