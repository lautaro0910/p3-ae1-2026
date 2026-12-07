import { describe, it, expect, beforeEach, vi } from 'vitest';
import { solicitarViaje, asignarConductor, registrarArribo, iniciarViaje } from '../../../src/rf-6.1-6.2-6.3/controllers/viajes.controller.js';
import { mockRequest, mockResponse } from '../datos-prueba/mocks.js';
import pool from '../../../src/rf-6.1-6.2-6.3/db/pool.js';

vi.mock('../../../src/rf-6.1-6.2-6.3/services/rabbitmq.service.js', () => ({
  publicarEvento: vi.fn().mockResolvedValue(true)
}));
vi.mock('../../../src/rf-6.1-6.2-6.3/services/conductor.service', () => ({
  consultarEstadoConductor: vi.fn(async () => ({
    conductorId: 'mock',
    habilitado: true,
  })),
}));

// Simula M8 (PIN de 3 dígitos en Redis con TTL y 3 intentos).
vi.mock('../../../src/rf-6.1-6.2-6.3/services/pin.service.js', async () =>
  (await import('../datos-prueba/m8-pin.mock.js')).crearMockPinM8());

async function viajeArribado() {
  const created = mockResponse();
  await solicitarViaje(mockRequest({ clienteId: 'cliente-1', origen: 'A', destino: 'B' }) as any, created as any);
  const viajeId = created.data.id;
  await asignarConductor(mockRequest({ conductorId: 'conductor-1' }, { id: viajeId }) as any, mockResponse() as any);
  const arrival = mockResponse();
  await registrarArribo(mockRequest({}, { id: viajeId }) as any, arrival as any);
  return { viajeId, pin: arrival.data.pin.codigo as string };
}

function pinIncorrecto(pin: string): string {
  return pin === '999' ? '998' : String(Number(pin) + 1).padStart(3, '0');
}

describe('RF-6.3: Inicio validado con PIN de 3 dígitos', () => {
  beforeEach(async () => {
    await pool.query('TRUNCATE viajes RESTART IDENTITY CASCADE;');
  });

  it('el arribo devuelve un PIN de 3 dígitos al pasajero', async () => {
    const { pin } = await viajeArribado();
    expect(pin).toMatch(/^[0-9]{3}$/);
  });

  it('debe cambiar estado a EN_CURSO si el PIN es correcto', async () => {
    const { viajeId, pin } = await viajeArribado();

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, res as any);

    expect(res.statusCode).toBe(200);
    expect(res.data.viaje.estado).toBe('EN_CURSO');
  });

  it.each(['', '12', '1234', 'abc', '1a2', ' 12'])(
    'rechaza el formato "%s" sin consultar a M8 (no gasta intentos)',
    async (pin) => {
      const { viajeId } = await viajeArribado();
      const pinService = await import('../../../src/rf-6.1-6.2-6.3/services/pin.service.js');
      vi.mocked(pinService.validarPin).mockClear();

      const res = mockResponse();
      await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, res as any);

      expect(res.statusCode).toBe(400);
      expect(res.data.error.code).toBe('PIN_INVALID_FORMAT');
      expect(pinService.validarPin).not.toHaveBeenCalled();
    },
  );

  it('rechaza un PIN incorrecto e informa los intentos restantes', async () => {
    const { viajeId, pin } = await viajeArribado();

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin: pinIncorrecto(pin) }, { id: viajeId }) as any, res as any);

    expect(res.statusCode).toBe(422);
    expect(res.data.error.code).toBe('PIN_INCORRECT');
    expect(res.data.error.attemptsLeft).toBe(2);
    expect(res.data.error.message).toContain('2 intentos');
    const { rows } = await pool.query('SELECT estado FROM viajes WHERE id = $1', [viajeId]);
    expect(rows[0].estado).toBe('ARRIBADO');
  });

  it('al tercer PIN incorrecto se agotan los intentos y ni el PIN correcto sirve', async () => {
    const { viajeId, pin } = await viajeArribado();
    const malo = pinIncorrecto(pin);

    const estados: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = mockResponse();
      await iniciarViaje(mockRequest({ pin: malo }, { id: viajeId }) as any, res as any);
      estados.push(res.statusCode);
    }
    expect(estados).toEqual([422, 422, 429]);

    const conCorrecto = mockResponse();
    await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, conCorrecto as any);
    expect(conCorrecto.statusCode).toBe(429);
    expect(conCorrecto.data.error.code).toBe('PIN_TOO_MANY_ATTEMPTS');
  });

  it('el pasajero puede generar un PIN nuevo después de agotar los intentos', async () => {
    const { viajeId, pin } = await viajeArribado();
    for (let i = 0; i < 3; i++) {
      await iniciarViaje(mockRequest({ pin: pinIncorrecto(pin) }, { id: viajeId }) as any, mockResponse() as any);
    }

    const renovado = mockResponse();
    await registrarArribo(mockRequest({}, { id: viajeId }) as any, renovado as any);
    expect(renovado.statusCode).toBe(200);
    const nuevoPin = renovado.data.pin.codigo;

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin: nuevoPin }, { id: viajeId }) as any, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.data.viaje.estado).toBe('EN_CURSO');
  });

  it('el conductor nunca recibe un PIN en la respuesta de error', async () => {
    const { viajeId, pin } = await viajeArribado();
    const pinService = await import('../../../src/rf-6.1-6.2-6.3/services/pin.service.js');
    vi.mocked(pinService.validarPin).mockRejectedValueOnce(new pinService.M8ApiError(410, 'PIN_EXPIRED'));

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, res as any);

    expect(res.statusCode).toBe(410);
    expect(res.data.error.code).toBe('PIN_EXPIRED');
    expect(res.data.pin).toBeUndefined();
    expect(JSON.stringify(res.data)).not.toContain(`"${pin}"`);
  });

  it('debe rechazar si el viaje no está en estado ARRIBADO', async () => {
    const created = mockResponse();
    await solicitarViaje(mockRequest({ clienteId: 'cliente-1', origen: 'Calle 1', destino: 'Calle 2' }) as any, created as any);

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin: '123' }, { id: created.data.id }) as any, res as any);

    expect(res.statusCode).toBe(400);
    expect(res.data.error).toContain('No puedes iniciar');
  });

  it('debe retornar 404 si el viaje no existe', async () => {
    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin: '123' }, { id: 'viaje-inexistente' }) as any, res as any);

    expect(res.statusCode).toBe(404);
    expect(res.data.error).toBe('Viaje no encontrado');
  });

  it('debe retornar 503 si el servicio externo M8 está caído o tarda demasiado (RNF-14)', async () => {
    const { viajeId, pin } = await viajeArribado();
    const pinService = await import('../../../src/rf-6.1-6.2-6.3/services/pin.service.js');
    vi.mocked(pinService.validarPin).mockRejectedValueOnce(
      new pinService.M8ApiError(503, 'M8_UNAVAILABLE', '3')
    );

    const res = mockResponse();
    await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, res as any);

    expect(res.statusCode).toBe(503);
    expect(res.data.viaje).toBeUndefined();
    expect(res.headers['Retry-After']).toBe('3');
  });

  it('no inicia el viaje si M8 devuelve una validación negativa', async () => {
    const { viajeId, pin } = await viajeArribado();
    const pinService = await import('../../../src/rf-6.1-6.2-6.3/services/pin.service.js');
    vi.mocked(pinService.validarPin).mockResolvedValueOnce({ valid: false });

    const response = mockResponse();
    await iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, response as any);

    expect(response.statusCode).toBe(422);
    const { rows } = await pool.query('SELECT estado FROM viajes WHERE id = $1', [viajeId]);
    expect(rows[0].estado).toBe('ARRIBADO');
  });

  it('inicia concurrentemente una sola vez y publica un solo evento', async () => {
    const { viajeId, pin } = await viajeArribado();

    const pinService = await import('../../../src/rf-6.1-6.2-6.3/services/pin.service.js');
    const rabbitService = await import('../../../src/rf-6.1-6.2-6.3/services/rabbitmq.service.js');
    let releaseValidations!: () => void;
    const bothValidating = new Promise<void>((resolve) => { releaseValidations = resolve; });
    let validationCount = 0;
    vi.mocked(pinService.validarPin).mockImplementation(async () => {
      validationCount += 1;
      if (validationCount === 2) releaseValidations();
      await bothValidating;
      return { valid: true };
    });
    vi.mocked(rabbitService.publicarEvento).mockClear();

    const first = mockResponse();
    const second = mockResponse();
    await Promise.all([
      iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, first as any),
      iniciarViaje(mockRequest({ pin }, { id: viajeId }) as any, second as any),
    ]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 400]);
    expect(rabbitService.publicarEvento).toHaveBeenCalledTimes(1);
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS total FROM viaje_transiciones WHERE viaje_id = $1 AND estado_nuevo = $2',
      [viajeId, 'EN_CURSO'],
    );
    expect(rows[0].total).toBe(1);
  });
});
