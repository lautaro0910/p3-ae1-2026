import { createApp } from "./app";
import { createLogger } from "./observability/logger";
import { generatePin } from "./qr-generator";
import { loadPinConfig, type PinConfig } from "./qr.config";
import { createRedisPinStore } from "./qr.redis-store";
import { createPinService } from "./qr.service";
import { createPinRedisClient, isRedisReady } from "./redis-client";
import { createGracefulShutdown } from "./shutdown";

// Punto de arranque del servicio de PIN de inicio de viaje: arma las dependencias, atiende HTTP y cierra en orden.
//
// El servicio exige REDIS_URL. No hay respaldo en memoria: un estado por proceso rompería
// el uso único entre instancias, por eso el store en memoria queda sólo para las pruebas.
//
// El servidor HTTP arranca sin esperar a Redis. Mientras Redis no esté disponible, los
// comandos fallan en el momento (disableOfflineQueue) y el cliente se reconecta solo.

const defaultPort = 3000;
const configuredPort = Number(process.env.PORT);
const port =
  Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65_535
    ? configuredPort
    : defaultPort;

// Menor que los 10 s que Docker espera tras SIGTERM antes de enviar SIGKILL, para que el
// cierre de Redis ocurra aunque haya solicitudes que no terminan.
const SHUTDOWN_TIMEOUT_MS = 8_000;

const log = createLogger("server");

function loadConfigOrExit(): PinConfig & { readonly redisUrl: string } {
  let config: PinConfig;
  try {
    config = loadPinConfig();
  } catch (error) {
    log("error", "configuración inválida", { reason: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }

  if (config.redisUrl === undefined) {
    log("error", "configuración inválida", {
      reason: "REDIS_URL es obligatoria: el servicio guarda los PIN en Redis.",
    });
    process.exit(1);
  }

  return { ...config, redisUrl: config.redisUrl };
}

const config = loadConfigOrExit();
const internalApiKey = process.env.QR_INTERNAL_API_KEY;
if (internalApiKey === undefined || internalApiKey.trim().length < 16 || internalApiKey.startsWith("replace-with-")) {
  log("error", "configuración inválida", { reason: "QR_INTERNAL_API_KEY debe configurarse con al menos 16 caracteres." });
  process.exit(1);
}

const redisClient = createPinRedisClient({ url: config.redisUrl });

const pinService = createPinService({
  store: createRedisPinStore({
    client: redisClient,
    expiredGraceSeconds: config.expiredGraceSeconds,
    maxAttempts: config.maxAttempts,
  }),
  config,
  generatePin,
  now: () => new Date(),
  log: createLogger("pin"),
});

const server = createApp({ pinService, internalApiKey, checkRedis: () => isRedisReady(redisClient) }).listen(port, () => {
  log("info", "servicio de PIN escuchando", { port });
});

server.on("error", (error) => {
  log("error", "no fue posible iniciar el servidor HTTP", { reason: error.message });
  process.exit(1);
});

// Sin await: el HTTP no espera a Redis. La promesa sólo se rechaza si el cliente se cierra
// mientras conecta; los intentos fallidos los informa el propio cliente.
redisClient.connect().catch((error: unknown) => {
  log("warn", "se abandonó la conexión inicial con Redis", {
    reason: error instanceof Error ? error.message : String(error),
  });
});

const shutdown = createGracefulShutdown({
  server,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  log,
  exit: (code) => process.exit(code),
  closeResources: async () => {
    if (redisClient.isReady) {
      await redisClient.close();
    } else if (redisClient.isOpen) {
      // Conectando o reconectando: no hay comandos pendientes que esperar.
      redisClient.destroy();
    }
  },
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
