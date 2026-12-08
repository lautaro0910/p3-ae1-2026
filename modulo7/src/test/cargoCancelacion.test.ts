import { describe, expect, it } from "vitest";

import { calcularCargoCancelacion } from "../Lautaro/cargo-cancelacion/cargo-cancelacion";

// RF-7.4 — Cargo por cancelación con los datos reales del viaje.
const ASIGNADO_A = "2026-09-28T20:00:00Z";
const segundosDespues = (s: number) => new Date(Date.parse(ASIGNADO_A) + s * 1000).toISOString();

const base = {
  tripId: "V-1",
  requestedBy: "cliente" as const,
  vehicleType: "auto" as const,
  estimatedFare: 2400,
  assignedAt: ASIGNADO_A,
};

describe("período de gracia de 2 minutos", () => {
  it("con el conductor en camino, cancelar dentro de los 120 s no tiene cargo", () => {
    const r = calcularCargoCancelacion({ ...base, tripStatus: "conductor_en_camino", cancelledAt: segundosDespues(90) });

    expect(r.charge).toBe(0);
    expect(r.breakdown.ruleApplied).toBe("dentro_de_periodo_de_gracia");
    expect(r.breakdown.elapsedSecondsSinceAssignment).toBe(90);
  });

  it("justo a los 120 s todavía es gratis; a los 121 s ya se cobra", () => {
    expect(calcularCargoCancelacion({ ...base, tripStatus: "conductor_en_camino", cancelledAt: segundosDespues(120) }).charge).toBe(0);
    expect(calcularCargoCancelacion({ ...base, tripStatus: "conductor_en_camino", cancelledAt: segundosDespues(121) }).charge).toBe(1200);
  });

  it("también aplica en estado asignado", () => {
    expect(calcularCargoCancelacion({ ...base, tripStatus: "asignado", cancelledAt: segundosDespues(30) }).charge).toBe(0);
  });

  it("con el conductor ya en el lugar (arribado) no hay gracia", () => {
    const r = calcularCargoCancelacion({ ...base, tripStatus: "arribado", cancelledAt: segundosDespues(30) });
    expect(r.charge).toBe(1200);
  });

  it("sin hora de asignación no se puede aplicar la gracia", () => {
    const { assignedAt, ...sinHora } = base;
    expect(calcularCargoCancelacion({ ...sinHora, tripStatus: "conductor_en_camino" }).charge).toBe(1200);
  });
});

describe("monto del cargo con la tarifa real", () => {
  it("conductor en camino: 50% de la tarifa ($2.400 → $1.200)", () => {
    expect(calcularCargoCancelacion({ ...base, tripStatus: "conductor_en_camino", cancelledAt: segundosDespues(600) }).charge).toBe(1200);
  });

  it("asignado: 20% de la tarifa, con mínimo de $300", () => {
    expect(calcularCargoCancelacion({ ...base, tripStatus: "asignado", cancelledAt: segundosDespues(600) }).charge).toBe(480);
    expect(calcularCargoCancelacion({ ...base, estimatedFare: 1000, tripStatus: "asignado", cancelledAt: segundosDespues(600) }).charge).toBe(300);
  });

  it("moto: la tarifa ya trae el 0,7, no se aplica otra vez", () => {
    // Moto de 5 km: tarifa $1.680 (= 2400 × 0,7). 50% = $840. Antes daba 1680 × 0,5 × 0,7 = $588.
    const r = calcularCargoCancelacion({
      ...base,
      vehicleType: "moto",
      estimatedFare: 1680,
      tripStatus: "conductor_en_camino",
      cancelledAt: segundosDespues(600),
    });
    expect(r.charge).toBe(840);
  });

  it("respeta el tope máximo de $3.000", () => {
    expect(calcularCargoCancelacion({ ...base, estimatedFare: 10000, tripStatus: "arribado" }).charge).toBe(3000);
  });

  it("si cancela el conductor, el pasajero no paga", () => {
    expect(calcularCargoCancelacion({ ...base, requestedBy: "conductor", tripStatus: "arribado" }).charge).toBe(0);
  });
});
