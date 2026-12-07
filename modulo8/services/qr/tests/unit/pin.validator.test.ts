/*
 * RF-8.2 — Validación de los cuerpos de POST /pin y POST /pin/validate.
 */
import { describe, expect, it } from "vitest";

import { validatePinGenerationRequest, validatePinValidationRequest } from "../../src/qr.validator";

describe("validatePinGenerationRequest", () => {
  it("acepta { tripId }", () => {
    expect(validatePinGenerationRequest({ tripId: "trip-1" })).toEqual({ ok: true, value: { tripId: "trip-1" } });
  });

  it("rechaza la falta de tripId y las propiedades no declaradas", () => {
    expect(validatePinGenerationRequest({ extra: 1 })).toEqual({
      ok: false,
      errors: [
        { field: "tripId", reason: "Es un campo requerido." },
        { field: "extra", reason: "Propiedad no permitida." },
      ],
    });
  });

  it("rechaza un cuerpo que no es objeto", () => {
    expect(validatePinGenerationRequest([])).toEqual({
      ok: false,
      errors: [{ field: "body", reason: "El cuerpo debe ser un objeto JSON." }],
    });
  });
});

describe("validatePinValidationRequest", () => {
  it("acepta { tripId, pin } con 3 dígitos", () => {
    expect(validatePinValidationRequest({ tripId: "trip-1", pin: "007" })).toEqual({
      ok: true,
      value: { tripId: "trip-1", pin: "007" },
    });
  });

  it.each(["1", "12", "1234", "abc", "1a2", " 12"])("rechaza el PIN %j por formato", (pin) => {
    expect(validatePinValidationRequest({ tripId: "trip-1", pin })).toEqual({
      ok: false,
      errors: [{ field: "pin", reason: "Debe tener exactamente 3 dígitos numéricos." }],
    });
  });

  it("rechaza un PIN numérico (no string), porque perdería los ceros a la izquierda", () => {
    expect(validatePinValidationRequest({ tripId: "trip-1", pin: 7 })).toEqual({
      ok: false,
      errors: [{ field: "pin", reason: "Debe ser un string con longitud mínima de 1." }],
    });
  });

  it("rechaza el campo token del contrato anterior", () => {
    expect(validatePinValidationRequest({ tripId: "trip-1", token: "abc" })).toEqual({
      ok: false,
      errors: [
        { field: "pin", reason: "Es un campo requerido." },
        { field: "token", reason: "Propiedad no permitida." },
      ],
    });
  });
});
