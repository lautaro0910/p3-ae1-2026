import type { TripNotificationEventType } from "./notification.types";

export interface TripNotificationContent {
  title: string;
  message: string;
}

const contentByEventType: Record<TripNotificationEventType, TripNotificationContent> = {
  TripRequested: {
    title: "Solicitud de viaje recibida",
    message: "Tu solicitud de viaje fue recibida.",
  },
  TripAssigned: {
    title: "Conductor asignado",
    message: "Se asignó un conductor a tu viaje.",
  },
  DriverArrived: {
    title: "Tu conductor llegó",
    message: "Tu conductor ha llegado al punto de encuentro.",
  },
  TripStarted: {
    title: "Tu viaje comenzó",
    message: "Tu viaje ha comenzado.",
  },
  TripCancelled: {
    title: "Viaje cancelado",
    message: "Tu viaje fue cancelado.",
  },
  TripCompleted: {
    title: "Viaje finalizado",
    message: "Tu viaje ha finalizado.",
  },
  // Pagos: el texto con monto se arma en getTripNotificationContent; este es el texto sin monto.
  PaymentApproved: {
    title: "Pago aprobado",
    message: "Mercado Pago aprobó el pago con tu tarjeta.",
  },
  PaymentRejected: {
    title: "Pago rechazado",
    message: "Mercado Pago no aceptó tu tarjeta. Podés pagar en efectivo o por transferencia.",
  },
  PaymentReceived: {
    title: "Pago recibido",
    message: "El pasajero pagó el viaje con tarjeta.",
  },
  TransferPending: {
    title: "Pagá por transferencia",
    message: "Transferile el importe del viaje al conductor para completar el pago.",
  },
  TransferIncoming: {
    title: "Pago por transferencia",
    message: "El pasajero te va a transferir el importe del viaje.",
  },
};

const formatoPesos = new Intl.NumberFormat("es-AR", {
  style: "currency",
  currency: "ARS",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

// Textos de pago con el importe ya formateado (por ejemplo "$ 2.400").
const paymentMessageWithAmount: Partial<Record<TripNotificationEventType, (monto: string) => string>> = {
  PaymentApproved: (monto) => `Mercado Pago aprobó el pago de ${monto} con tu tarjeta.`,
  PaymentRejected: (monto) => `Mercado Pago no aceptó tu tarjeta para el pago de ${monto}. Podés pagar en efectivo o por transferencia.`,
  PaymentReceived: (monto) => `El pasajero pagó ${monto} con tarjeta.`,
  TransferPending: (monto) => `Transferile ${monto} al conductor para completar el pago del viaje.`,
  TransferIncoming: (monto) => `El pasajero te va a transferir ${monto} por el viaje.`,
};

export function getTripNotificationContent(
  eventType: TripNotificationEventType,
  amount?: number,
): TripNotificationContent {
  const content = contentByEventType[eventType];
  const withAmount = paymentMessageWithAmount[eventType];
  if (amount === undefined || withAmount === undefined) return content;
  return { title: content.title, message: withAmount(formatoPesos.format(amount)) };
}
