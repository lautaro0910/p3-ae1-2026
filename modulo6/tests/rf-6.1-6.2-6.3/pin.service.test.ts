import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

interface CapturedRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let server: Server;
let capturedRequest: CapturedRequest | undefined;
let responseStatus = 201;
let responseBody: unknown;
let responseHeaders: Record<string, string> = {};
let previousUrl: string | undefined;
let previousKey: string | undefined;
let pinService: typeof import('../../src/rf-6.1-6.2-6.3/services/pin.service.js');

beforeAll(async () => {
  previousUrl = process.env.M8_URL;
  previousKey = process.env.M8_QR_API_KEY;
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    capturedRequest = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    response.writeHead(responseStatus, { 'content-type': 'application/json', ...responseHeaders });
    response.end(JSON.stringify(responseBody));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.M8_URL = `http://127.0.0.1:${port}`;
  process.env.M8_QR_API_KEY = 'test-only-key';
  pinService = await import('../../src/rf-6.1-6.2-6.3/services/pin.service.js');
});

beforeEach(() => {
  capturedRequest = undefined;
  responseStatus = 201;
  responseBody = {
    pin: '042',
    expiresAt: '2026-11-15T20:00:00.000Z',
  };
  responseHeaders = {};
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (previousUrl === undefined) delete process.env.M8_URL;
  else process.env.M8_URL = previousUrl;
  if (previousKey === undefined) delete process.env.M8_QR_API_KEY;
  else process.env.M8_QR_API_KEY = previousKey;
});

describe('Cliente HTTP de PIN M8', () => {
  it('genera el PIN con tripId y x-api-key y exige HTTP 201', async () => {
    await expect(pinService.generarPin('trip-demo-001')).resolves.toEqual({ pin: '042', expiresAt: '2026-11-15T20:00:00.000Z' });

    expect(capturedRequest?.method).toBe('POST');
    expect(capturedRequest?.url).toBe('/pin');
    expect(JSON.parse(capturedRequest!.body)).toEqual({ tripId: 'trip-demo-001' });
    expect(capturedRequest?.headers['x-api-key']).toBe('test-only-key');
  });

  it('valida con tripId/pin, x-api-key e Idempotency-Key UUID estable', async () => {
    const tripId = 'trip-demo-001';
    const pin = '042';
    const firstKey = pinService.crearClaveIdempotenciaPin(tripId, pin);
    const retryKey = pinService.crearClaveIdempotenciaPin(tripId, pin);

    responseStatus = 200;
    responseBody = { valid: true };
    await expect(pinService.validarPin(tripId, pin)).resolves.toEqual({ valid: true });

    expect(firstKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(retryKey).toBe(firstKey);
    expect(capturedRequest?.method).toBe('POST');
    expect(capturedRequest?.url).toBe('/pin/validate');
    expect(JSON.parse(capturedRequest!.body)).toEqual({ tripId, pin });
    expect(capturedRequest?.headers['x-api-key']).toBe('test-only-key');
    expect(capturedRequest?.headers['idempotency-key']).toBe(firstKey);
  });

  it('preserva el código de error y Retry-After de M8', async () => {
    responseStatus = 503;
    responseBody = { error: { code: 'PIN_STORE_UNAVAILABLE' } };
    responseHeaders = { 'retry-after': '5' };

    await expect(pinService.validarPin('trip-demo-001', '042')).rejects.toMatchObject({
      status: 503,
      code: 'PIN_STORE_UNAVAILABLE',
      retryAfter: '5',
    });
  });

  it('lee los intentos restantes cuando el PIN es incorrecto', async () => {
    responseStatus = 422;
    responseBody = {
      error: {
        code: 'PIN_INCORRECT',
        message: 'El PIN no es correcto. Te quedan 2 intentos.',
        details: [{ field: 'attemptsLeft', reason: '2' }],
      },
    };

    await expect(pinService.validarPin('trip-demo-001', '111')).rejects.toMatchObject({
      status: 422,
      code: 'PIN_INCORRECT',
      attemptsLeft: 2,
    });
  });

  it('acepta solo PIN de exactamente 3 dígitos', () => {
    expect(pinService.PIN_PATTERN.test('007')).toBe(true);
    for (const malo of ['', '7', '07', '0071', 'abc', '1 2']) {
      expect(pinService.PIN_PATTERN.test(malo)).toBe(false);
    }
  });
});