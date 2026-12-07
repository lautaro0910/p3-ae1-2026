export interface PinConfig {
  // Tiempo de vida del PIN. Pasado ese tiempo el conductor ya no puede usarlo.
  readonly ttlSeconds: number;
  // Margen posterior al vencimiento durante el cual Redis conserva el registro, para que la
  // validación responda "vencido" (410) en lugar de "no encontrado" (404).
  readonly expiredGraceSeconds: number;
  // Intentos fallidos permitidos antes de anular el PIN.
  readonly maxAttempts: number;
  readonly redisUrl: string | undefined;
}

export interface PinConfigEnv {
  readonly PIN_TTL_SECONDS?: string;
  readonly PIN_EXPIRED_GRACE_SECONDS?: string;
  readonly PIN_MAX_ATTEMPTS?: string;
  readonly REDIS_URL?: string;
}

// 5 minutos de vigencia y 3 intentos, según lo acordado para el inicio de viaje.
const DEFAULT_TTL_SECONDS = 300;
const DEFAULT_EXPIRED_GRACE_SECONDS = 3600;
const DEFAULT_MAX_ATTEMPTS = 3;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const REDIS_URL_PROTOCOLS = new Set(["redis:", "rediss:"]);

function parsePositiveInteger(name: string, raw: string): number {
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    throw new Error(`${name} debe ser un entero positivo. Valor recibido: "${raw}".`);
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} debe ser un entero positivo. Valor recibido: "${raw}".`);
  }

  return parsed;
}

// El mensaje no repite el valor recibido: una URL de Redis puede incluir credenciales.
function parseRedisUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("REDIS_URL debe ser una URL redis:// o rediss:// válida.");
  }

  if (!REDIS_URL_PROTOCOLS.has(url.protocol) || url.hostname === "") {
    throw new Error("REDIS_URL debe ser una URL redis:// o rediss:// válida.");
  }

  return raw;
}

export function loadPinConfig(env: PinConfigEnv = process.env): PinConfig {
  return {
    ttlSeconds:
      env.PIN_TTL_SECONDS === undefined
        ? DEFAULT_TTL_SECONDS
        : parsePositiveInteger("PIN_TTL_SECONDS", env.PIN_TTL_SECONDS),
    expiredGraceSeconds:
      env.PIN_EXPIRED_GRACE_SECONDS === undefined
        ? DEFAULT_EXPIRED_GRACE_SECONDS
        : parsePositiveInteger("PIN_EXPIRED_GRACE_SECONDS", env.PIN_EXPIRED_GRACE_SECONDS),
    maxAttempts:
      env.PIN_MAX_ATTEMPTS === undefined
        ? DEFAULT_MAX_ATTEMPTS
        : parsePositiveInteger("PIN_MAX_ATTEMPTS", env.PIN_MAX_ATTEMPTS),
    redisUrl: env.REDIS_URL === undefined ? undefined : parseRedisUrl(env.REDIS_URL),
  };
}
