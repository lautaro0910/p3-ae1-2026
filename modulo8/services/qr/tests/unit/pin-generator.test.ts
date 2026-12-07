/*
 * RF-8.2 — Generador del PIN de inicio de viaje.
 */
import { describe, expect, it } from "vitest";

import { generatePin, PIN_LENGTH, PIN_PATTERN } from "../../src/qr-generator";

describe("generatePin", () => {
  it("genera siempre exactamente 3 dígitos", () => {
    for (let i = 0; i < 2000; i++) {
      expect(generatePin()).toMatch(/^[0-9]{3}$/);
    }
  });

  it("completa con ceros a la izquierda y cubre todo el rango 000-999", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) seen.add(generatePin());

    // Con 20.000 sorteos uniformes la chance de no ver algún valor es despreciable.
    expect(seen.size).toBe(1000);
    expect(seen.has("000")).toBe(true);
    expect(seen.has("007")).toBe(true);
    expect(seen.has("999")).toBe(true);
  });

  it("PIN_PATTERN acepta solo 3 dígitos", () => {
    expect(PIN_LENGTH).toBe(3);
    for (const ok of ["000", "042", "999"]) expect(PIN_PATTERN.test(ok)).toBe(true);
    for (const bad of ["", "1", "12", "1234", "abc", "1a2", " 12", "12 "]) expect(PIN_PATTERN.test(bad)).toBe(false);
  });
});
