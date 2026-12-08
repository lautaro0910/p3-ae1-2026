/*
 * Notificaciones de pago: M6 publica un evento por destinatario cuando Mercado Pago aprueba o
 * rechaza la tarjeta, o cuando el pasajero elige transferencia. M8 arma el aviso con el monto.
 */
import { describe, expect, it } from "vitest";

import { parseM6TripEventEnvelope } from "../../../src/messaging/m6-trip-events.consumer";
import { handleTripNotificationEvent } from "../../../src/notifications/trip-notification.handler";
import { mapTripEventEnvelope } from "../../../src/notifications/trip-event-envelope.mapper";
import { createNotificationRequestedData } from "../../../src/notifications/notification-requested.mapper";

const TRIP_ID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

function envelope(eventType: string, recipientId: number, amount?: number) {
  return {
    messageId: "c0a80123-4567-489a-8abc-1234567890ab",
    eventType,
    version: 1,
    occurredAt: "2026-12-08T19:30:00.000Z",
    correlationId: TRIP_ID,
    producer: "m6-viajes",
    data: { tripId: TRIP_ID, recipientId, ...(amount !== undefined ? { amount } : {}) },
  };
}

function aviso(eventType: string, recipientId: number, amount?: number) {
  const mapped = mapTripEventEnvelope(envelope(eventType, recipientId, amount));
  if (!mapped.valid) throw new Error(JSON.stringify(mapped.details));
  const result = handleTripNotificationEvent(mapped.data);
  if (!result.valid) throw new Error(JSON.stringify(result.details));
  return result.data;
}

describe("notificaciones de pago", () => {
  it.each([
    ["payment.approved", "PaymentApproved"],
    ["payment.rejected", "PaymentRejected"],
    ["payment.received", "PaymentReceived"],
    ["payment.transfer_pending", "TransferPending"],
    ["payment.transfer_incoming", "TransferIncoming"],
  ])("acepta la routing key %s de M6", (routingKey, eventType) => {
    const parsed = parseM6TripEventEnvelope(Buffer.from(JSON.stringify(envelope(eventType, 7, 2400))), routingKey);
    expect(parsed.eventType).toBe(eventType);
  });

  it("pasajero: pago aprobado con el monto", () => {
    const data = aviso("PaymentApproved", 7, 2400);
    expect(data.title).toBe("Pago aprobado");
    expect(data.message).toMatch(/aprobó el pago de \$\s?2\.400 con tu tarjeta/);
    expect(data.recipientId).toBe(7);
    expect(data.tripId).toBe(TRIP_ID);
  });

  it("pasajero: pago rechazado sugiere otro medio", () => {
    const data = aviso("PaymentRejected", 7, 2400);
    expect(data.title).toBe("Pago rechazado");
    expect(data.message).toMatch(/para el pago de \$\s?2\.400\. Podés pagar en efectivo o por transferencia\.$/);
  });

  it("conductor: pago recibido", () => {
    const data = aviso("PaymentReceived", 9, 2400);
    expect(data.title).toBe("Pago recibido");
    expect(data.message).toMatch(/^El pasajero pagó \$\s?2\.400 con tarjeta\.$/);
  });

  it("transferencia: aviso al pasajero y al conductor", () => {
    expect(aviso("TransferPending", 7, 1680).message).toMatch(/^Transferile \$\s?1\.680 al conductor/);
    expect(aviso("TransferIncoming", 9, 1680).message).toMatch(/^El pasajero te va a transferir \$\s?1\.680 por el viaje\.$/);
    expect(aviso("TransferIncoming", 9, 1680).title).toBe("Pago por transferencia");
  });

  it("sin monto, el texto queda sin importe", () => {
    expect(aviso("PaymentApproved", 7).message).toBe("Mercado Pago aprobó el pago con tu tarjeta.");
  });

  it("rechaza un monto inválido", () => {
    const mapped = mapTripEventEnvelope(envelope("PaymentApproved", 7, -1));
    expect(mapped.valid).toBe(false);
  });

  it("se entrega como push con su tipo público", () => {
    expect(createNotificationRequestedData(aviso("PaymentApproved", 7, 2400)).eventType).toBe("PAYMENT_APPROVED");
    expect(createNotificationRequestedData(aviso("TransferIncoming", 9, 2400)).eventType).toBe("TRANSFER_INCOMING");
  });
});
