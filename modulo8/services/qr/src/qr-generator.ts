import { randomInt } from "node:crypto";

// Cantidad de dígitos del PIN de inicio de viaje.
export const PIN_LENGTH = 3;

// Patrón que debe cumplir un PIN: exactamente PIN_LENGTH dígitos (admite ceros a la izquierda).
export const PIN_PATTERN = /^[0-9]{3}$/;

// Genera un PIN aleatorio de 3 dígitos, entre "000" y "999".
//
// Se usa crypto.randomInt y no Math.random: Math.random no es criptográficamente seguro y su
// secuencia se puede predecir. El número se completa con ceros a la izquierda, así 7 → "007".
export function generatePin(): string {
  return randomInt(0, 10 ** PIN_LENGTH).toString().padStart(PIN_LENGTH, "0");
}
