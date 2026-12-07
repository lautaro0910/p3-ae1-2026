import { defineScript, type CommandParser } from "redis";

import type { ConsumeOutcome, ConsumeResult, PinGetOrCreateResult } from "./qr.store";

// Scripts Lua del almacenamiento de PIN en Redis. Redis ejecuta cada script de forma atómica:
// ningún otro comando, de ninguna instancia del servicio, se intercala mientras corre. Eso
// garantiza que dos validaciones simultáneas no puedan usar el mismo PIN ni "saltearse" el
// contador de intentos.
//
// node-redis los invoca con EVALSHA y, si Redis no los tiene cargados (NOSCRIPT, por ejemplo
// tras un reinicio), reintenta con EVAL.
//
// Cada viaje tiene una clave de tipo hash con los campos:
//   id, tripId, pin, createdAt, expiresAt (ms desde epoch), failedAttempts, usedAt (si se usó)
// La clave tiene TTL: Redis la borra sola al vencer el PIN más un margen.
//
// Los scripts toman la hora de Redis (TIME), no la del proceso Node.

const REDIS_NOW_MS = `
local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

// KEYS[1]: clave del PIN del viaje.
// ARGV: id, tripId, pin, createdAt, expiresAt, margen posterior al vencimiento (ms), máximo de
// intentos.
//
// Si el viaje ya tiene un PIN activo (no usado, no vencido y con intentos disponibles) lo
// devuelve sin cambiarlo: así, si el pasajero vuelve a abrir la pantalla, ve el mismo PIN. Si no,
// guarda el PIN nuevo con el contador de intentos en cero y fija el TTL en el mismo script, para
// que nunca quede una clave sin vencimiento.
const GET_OR_CREATE_SCRIPT = `${REDIS_NOW_MS}
local existing = redis.call('HMGET', KEYS[1], 'id', 'tripId', 'pin', 'createdAt', 'expiresAt', 'failedAttempts', 'usedAt')
local maxAttempts = tonumber(ARGV[7])
if existing[1] and existing[2] == ARGV[2] and not existing[7]
  and nowMs < tonumber(existing[5])
  and (tonumber(existing[6]) or 0) < maxAttempts then
  return {'EXISTING', existing[1], existing[2], existing[3], existing[4], existing[5], tostring(tonumber(existing[6]) or 0)}
end
local ttlMs = math.max(tonumber(ARGV[5]) - nowMs, 0) + tonumber(ARGV[6])
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1],
  'id', ARGV[1],
  'tripId', ARGV[2],
  'pin', ARGV[3],
  'createdAt', ARGV[4],
  'expiresAt', ARGV[5],
  'failedAttempts', '0')
redis.call('PEXPIRE', KEYS[1], math.max(ttlMs, 1))
return {'CREATED', ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], '0'}
`;

// Cuerpo común de la validación. Devuelve {resultado, intentosRestantes}.
// KEYS[1]: clave del PIN del viaje. ARGV[1]: tripId. ARGV[2]: PIN ingresado. ARGV[3]: máximo
// de intentos.
//
// Orden de decisión: no existe → ya usado → vencido → intentos agotados → PIN incorrecto
// (suma un intento) → correcto (marca usado). HINCRBY y HSET conservan el TTL de la clave.
// La variable ON_SUCCESS permite al script idempotente registrar la operación antes de
// devolver OK.
function consumeBody(onSuccess: string): string {
  return `
local record = redis.call('HMGET', KEYS[1], 'tripId', 'pin', 'expiresAt', 'failedAttempts', 'usedAt')
if not record[1] or record[1] ~= ARGV[1] then
  return {'NOT_FOUND', 0}
end
if record[5] then
  return {'ALREADY_USED', 0}
end
${REDIS_NOW_MS}
if nowMs >= tonumber(record[3]) then
  return {'EXPIRED', 0}
end
local maxAttempts = tonumber(ARGV[3])
local failed = tonumber(record[4]) or 0
if failed >= maxAttempts then
  return {'TOO_MANY_ATTEMPTS', 0}
end
if record[2] ~= ARGV[2] then
  failed = redis.call('HINCRBY', KEYS[1], 'failedAttempts', 1)
  local left = maxAttempts - failed
  if left > 0 then
    return {'WRONG_PIN', left}
  end
  return {'TOO_MANY_ATTEMPTS', 0}
end
redis.call('HSET', KEYS[1], 'usedAt', string.format('%d', nowMs))
${onSuccess}
return {'OK', maxAttempts - failed}
`;
}

const CONSUME_SCRIPT = consumeBody("");

// KEYS[2] identifica una solicitud de validación (Idempotency-Key). Si M6 reintenta la misma
// solicitud porque no le llegó la respuesta, recupera el OK anterior en lugar de recibir
// ALREADY_USED. Reutilizar la clave con otro viaje o PIN falla con IDEMPOTENCY_CONFLICT.
const CONSUME_IDEMPOTENT_SCRIPT = `
local previous = redis.call('HMGET', KEYS[2], 'tripId', 'pin')
if previous[1] then
  if previous[1] == ARGV[1] and previous[2] == ARGV[2] then
    return {'OK', 0}
  end
  return {'IDEMPOTENCY_CONFLICT', 0}
end
${consumeBody(`
local ttlMs = redis.call('PTTL', KEYS[1])
redis.call('HSET', KEYS[2], 'tripId', ARGV[1], 'pin', ARGV[2])
redis.call('PEXPIRE', KEYS[2], math.max(ttlMs, 1))
`)}`;

export class PinScriptReplyError extends Error {
  constructor(script: "pinGetOrCreate" | "pinConsume" | "pinConsumeIdempotent") {
    super(`Respuesta inesperada del script ${script}.`);
    this.name = "PinScriptReplyError";
  }
}

const CONSUME_OUTCOMES: ReadonlySet<string> = new Set<ConsumeOutcome>([
  "OK",
  "NOT_FOUND",
  "WRONG_PIN",
  "TOO_MANY_ATTEMPTS",
  "ALREADY_USED",
  "EXPIRED",
  "IDEMPOTENCY_CONFLICT",
]);

export interface GetOrCreateScriptArgs {
  readonly key: string;
  readonly id: string;
  readonly tripId: string;
  readonly pin: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly graceMs: number;
  readonly maxAttempts: number;
}

export interface ConsumeScriptArgs {
  readonly key: string;
  readonly tripId: string;
  readonly pin: string;
  readonly maxAttempts: number;
}

function parseGetOrCreateReply(reply: unknown): PinGetOrCreateResult {
  if (!Array.isArray(reply) || reply.length !== 7) {
    throw new PinScriptReplyError("pinGetOrCreate");
  }
  const [outcome, id, tripId, pin, createdAtMs, expiresAtMs, failedAttempts] = reply.map(String);
  if (outcome !== "CREATED" && outcome !== "EXISTING") {
    throw new PinScriptReplyError("pinGetOrCreate");
  }
  return {
    created: outcome === "CREATED",
    record: {
      id,
      tripId,
      pin,
      createdAt: new Date(Number(createdAtMs)),
      expiresAt: new Date(Number(expiresAtMs)),
      failedAttempts: Number(failedAttempts),
    },
  };
}

function parseConsumeReply(script: "pinConsume" | "pinConsumeIdempotent") {
  return (reply: unknown): ConsumeResult => {
    if (!Array.isArray(reply) || reply.length !== 2) {
      throw new PinScriptReplyError(script);
    }
    const outcome = String(reply[0]);
    const attemptsLeft = Number(reply[1]);
    if (!CONSUME_OUTCOMES.has(outcome) || !Number.isInteger(attemptsLeft)) {
      throw new PinScriptReplyError(script);
    }
    return { outcome: outcome as ConsumeOutcome, attemptsLeft };
  };
}

export const pinRedisScripts = {
  pinGetOrCreate: defineScript({
    SCRIPT: GET_OR_CREATE_SCRIPT,
    NUMBER_OF_KEYS: 1,
    parseCommand(parser: CommandParser, args: GetOrCreateScriptArgs) {
      parser.pushKey(args.key);
      parser.push(
        args.id,
        args.tripId,
        args.pin,
        String(args.createdAtMs),
        String(args.expiresAtMs),
        String(args.graceMs),
        String(args.maxAttempts),
      );
    },
    transformReply: parseGetOrCreateReply,
  }),
  pinConsume: defineScript({
    SCRIPT: CONSUME_SCRIPT,
    NUMBER_OF_KEYS: 1,
    parseCommand(parser: CommandParser, args: ConsumeScriptArgs) {
      parser.pushKey(args.key);
      parser.push(args.tripId, args.pin, String(args.maxAttempts));
    },
    transformReply: parseConsumeReply("pinConsume"),
  }),
  pinConsumeIdempotent: defineScript({
    SCRIPT: CONSUME_IDEMPOTENT_SCRIPT,
    NUMBER_OF_KEYS: 2,
    parseCommand(parser: CommandParser, args: ConsumeScriptArgs, operationKey: string) {
      parser.pushKey(args.key);
      parser.pushKey(operationKey);
      parser.push(args.tripId, args.pin, String(args.maxAttempts));
    },
    transformReply: parseConsumeReply("pinConsumeIdempotent"),
  }),
};

// Texto de los scripts, exportado para probarlos directamente contra Redis.
export const pinLuaScripts = {
  getOrCreate: GET_OR_CREATE_SCRIPT,
  consume: CONSUME_SCRIPT,
  consumeIdempotent: CONSUME_IDEMPOTENT_SCRIPT,
};
