import { vi } from 'vitest';

// Doble de prueba del cliente de PIN de M8 (services/pin.service.ts).
// Imita lo que hace M8 con Redis: un PIN por viaje, se reutiliza mientras esté activo,
// vence a los 5 minutos y se anula al tercer intento fallido.
//
// Uso en un test:
//   vi.mock('<ruta>/services/pin.service.js', async () =>
//     (await import('<ruta>/datos-prueba/m8-pin.mock.js')).crearMockPinM8());
export const MAX_INTENTOS = 3;

export class M8ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: string,
    readonly attemptsLeft?: number,
  ) {
    super(code);
    this.name = 'M8ApiError';
  }
}

export function crearMockPinM8() {
  const pines = new Map<string, { pin: string; expiresAt: string; fallidos: number; usado: boolean }>();
  let secuencia = 0;

  const activo = (registro: { expiresAt: string; fallidos: number; usado: boolean }) =>
    !registro.usado && Date.parse(registro.expiresAt) > Date.now() && registro.fallidos < MAX_INTENTOS;

  return {
    M8ApiError,
    PIN_PATTERN: /^[0-9]{3}$/,
    generarPin: vi.fn(async (tripId: string) => {
      const existente = pines.get(tripId);
      if (existente && activo(existente)) return { pin: existente.pin, expiresAt: existente.expiresAt };
      const pin = String(++secuencia % 1000).padStart(3, '0');
      const expiresAt = new Date(Date.now() + 300_000).toISOString();
      pines.set(tripId, { pin, expiresAt, fallidos: 0, usado: false });
      return { pin, expiresAt };
    }),
    validarPin: vi.fn(async (tripId: string, pin: string) => {
      const registro = pines.get(tripId);
      if (!registro) throw new M8ApiError(404, 'PIN_NOT_FOUND');
      if (registro.usado) throw new M8ApiError(409, 'PIN_ALREADY_USED');
      if (Date.parse(registro.expiresAt) <= Date.now()) throw new M8ApiError(410, 'PIN_EXPIRED');
      if (registro.fallidos >= MAX_INTENTOS) throw new M8ApiError(429, 'PIN_TOO_MANY_ATTEMPTS');
      if (registro.pin !== pin) {
        registro.fallidos += 1;
        const restantes = MAX_INTENTOS - registro.fallidos;
        if (restantes === 0) throw new M8ApiError(429, 'PIN_TOO_MANY_ATTEMPTS');
        throw new M8ApiError(422, 'PIN_INCORRECT', undefined, restantes);
      }
      registro.usado = true;
      return { valid: true };
    }),
  };
}
