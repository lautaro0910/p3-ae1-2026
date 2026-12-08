import { describe, expect, it } from 'vitest';
import {
    eventoAvisoPago,
    eventosPago,
    eventosViajeFinalizado,
    type DatosViajeFinalizado,
} from '../../src/rf-6.1-6.2-6.3/services/eventos-viaje.service.js';

// Avisos de pago para M8: un evento por destinatario (pasajero y conductor).
const base: DatosViajeFinalizado = {
    viajeId: 'viaje-1',
    clienteId: 'cliente-1',
    conductorId: 'conductor-1',
    clientUserId: 7,
    driverUserId: 9,
    finalizadoAt: new Date('2026-12-08T19:30:00.000Z'),
    total: 2400,
    paymentId: 'PAY-1',
};

const resumen = (eventos: ReturnType<typeof eventosPago>) =>
    eventos.map((e) => [e.routingKey, (e.payload.data as any).recipientId, (e.payload.data as any).amount]);

describe('Avisos de pago para M8', () => {
    it('tarjeta aprobada: "Pago aprobado" al pasajero y "Pago recibido" al conductor', () => {
        const eventos = eventosPago({ ...base, metodoPago: 'tarjeta', estadoPago: 'autorizado' });
        expect(resumen(eventos)).toEqual([
            ['payment.approved', 7, 2400],
            ['payment.received', 9, 2400],
        ]);
        expect(eventos[0].exchange).toBe('mobility.events');
        expect(eventos[0].payload).toMatchObject({
            eventType: 'PaymentApproved', version: 1, correlationId: 'viaje-1', producer: 'm6-viajes',
        });
    });

    it('transferencia: aviso al pasajero y al conductor', () => {
        expect(resumen(eventosPago({ ...base, metodoPago: 'transferencia', estadoPago: 'pendiente' }))).toEqual([
            ['payment.transfer_pending', 7, 2400],
            ['payment.transfer_incoming', 9, 2400],
        ]);
    });

    it('efectivo no genera avisos de pago', () => {
        expect(eventosPago({ ...base, metodoPago: 'efectivo', estadoPago: 'pendiente' })).toEqual([]);
    });

    it('tarjeta sin autorizar no avisa como aprobada', () => {
        expect(eventosPago({ ...base, metodoPago: 'tarjeta', estadoPago: 'pendiente' })).toEqual([]);
    });

    it('omite al destinatario sin userId de M1', () => {
        const eventos = eventosPago({
            ...base, conductorId: null, driverUserId: null, metodoPago: 'tarjeta', estadoPago: 'autorizado',
        });
        expect(resumen(eventos)).toEqual([['payment.approved', 7, 2400]]);
    });

    it('la finalización incluye los avisos junto a TripCompleted', () => {
        const claves = eventosViajeFinalizado({ ...base, metodoPago: 'tarjeta', estadoPago: 'autorizado' })
            .map((e) => e.routingKey);
        expect(claves).toContain('trip.completed');
        expect(claves).toContain('payment.approved');
        expect(claves).toContain('payment.received');
    });

    it('arma el aviso de tarjeta rechazada', () => {
        const evento = eventoAvisoPago('PaymentRejected', {
            viajeId: 'viaje-1', recipientId: 7, monto: 2400, occurredAt: new Date('2026-12-08T19:30:00.000Z'),
        });
        expect(evento.routingKey).toBe('payment.rejected');
        expect(evento.payload.data).toEqual({ tripId: 'viaje-1', recipientId: 7, amount: 2400 });
    });
});
