# Contrato del PIN de inicio entre M6 y M8

El inicio del viaje se valida con un **PIN de 3 dígitos** (antes era un QR).
M6 pide el PIN cuando el pasajero confirma el encuentro y lo valida cuando el
conductor lo ingresa, antes de decidir si el viaje pasa a `EN_CURSO`. M8 sólo
genera, valida y consume el PIN; no cambia el estado del viaje. La especificación
completa de cuerpos y errores es el [OpenAPI del PIN](../../openapi/pin.openapi.yaml).

En el Compose común, M6 llama a `http://m8-app:3000`.

| Operación | Pedido de M6 | Respuesta exitosa de M8 |
| --- | --- | --- |
| `POST /pin` | `{ "tripId": "..." }` | `201` con `{ pin, expiresAt }` |
| `POST /pin/validate` | `{ "tripId": "...", "pin": "042" }` | `200` con `{ "valid": true }` |

## Reglas

- El PIN vale **5 minutos** (`PIN_TTL_SECONDS`, 300 por defecto).
- El conductor tiene **3 intentos** (`PIN_MAX_ATTEMPTS`). Al tercer error el PIN
  queda anulado y el pasajero tiene que generar uno nuevo.
- Mientras el PIN siga activo, `POST /pin` devuelve el mismo PIN. Si venció o
  se agotaron los intentos, devuelve uno nuevo.
- El PIN se guarda en Redis con una clave por viaje y TTL. Validar, contar el
  intento y marcarlo como usado es una sola operación atómica (script Lua).

Ambas rutas requieren `x-api-key`: M8 lee `QR_INTERNAL_API_KEY` y M6 usa el
mismo valor en `M8_QR_API_KEY` (se conservan los nombres de variables para no
cambiar los `.env` existentes). Para validar, M6 envía un UUID en
`Idempotency-Key` y conserva la misma clave al reintentar la misma operación.

## Errores que M6 debe distinguir

| Código HTTP | Código | Qué significa |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | El PIN no tiene 3 dígitos. No descuenta intentos. |
| `404` | `PIN_NOT_FOUND` | El viaje no tiene PIN (el pasajero no lo generó). |
| `409` | `PIN_ALREADY_USED` | El PIN ya se usó. |
| `410` | `PIN_EXPIRED` | Pasaron los 5 minutos. |
| `422` | `PIN_INCORRECT` | PIN equivocado. `details` trae `attemptsLeft`. |
| `429` | `PIN_TOO_MANY_ATTEMPTS` | Se agotaron los 3 intentos. |
| `503` | `PIN_STORE_UNAVAILABLE` | Redis no disponible. No autoriza iniciar el viaje. |

M6 nunca le devuelve el PIN al conductor en una respuesta de error: el PIN sólo
lo ve el pasajero.
