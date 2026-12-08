import { test, expect } from "@playwright/test";

test.describe("RF-7.1 - Estimación de tarifa", () => {
  test("1. Calcular una estimación válida con auto", async ({ request }) => {
    const response = await request.post("/tarifa/estimacion", {
      data: {
        origen: { lat: -27.4692, lng: -58.8306 },
        destino: { lat: -27.48, lng: -58.84 },
        distanciaKm: 10,
        tiempoEstimadoMin: 20,
        vehicleType: "auto",
      },
    });

    expect(response.status()).toBe(200);
    const body = await response.json();

    // tarifaBase 500 + distancia (10*250=2500) + tiempo (20*50=1000) = 4000, x1.0 = 4000
    expect(body.estimatedFare).toBe(4000);
    expect(body.currency).toBe("ARS");
    expect(body.desglose.multiplicadorVehiculo).toBe(1.0);
  });

  test("2. Calcular una estimación válida con moto (multiplicador 0.7)", async ({ request }) => {
    const response = await request.post("/tarifa/estimacion", {
      data: {
        origen: { lat: -27.4692, lng: -58.8306 },
        destino: { lat: -27.48, lng: -58.84 },
        distanciaKm: 10,
        tiempoEstimadoMin: 20,
        vehicleType: "moto",
      },
    });

    expect(response.status()).toBe(200);
    const body = await response.json();

    // (500 + 2500 + 1000) * 0.7 = 2800
    expect(body.estimatedFare).toBe(2800);
    expect(body.desglose.multiplicadorVehiculo).toBe(0.7);
  });

  test("3. Rechazar cuando distanciaKm no es válida", async ({ request }) => {
    const response = await request.post("/tarifa/estimacion", {
      data: {
        distanciaKm: 0,
        tiempoEstimadoMin: 20,
        vehicleType: "auto",
      },
    });

    expect(response.status()).toBe(400);
  });
});

test.describe("RF-7.1 - Estimación guardada en Redis", () => {
  test("4. La estimación se recupera por id con el mismo precio", async ({ request }) => {
    const creada = await request.post("/tarifa/estimacion", {
      data: {
        origen: { lat: -27.4692, lng: -58.8306 },
        destino: { lat: -27.48, lng: -58.84 },
        distanciaKm: 5,
        tiempoEstimadoMin: 13,
        vehicleType: "auto",
      },
    });
    expect(creada.status()).toBe(200);
    const estimacion = await creada.json();
    expect(estimacion.estimatedFare).toBe(2400);
    expect(estimacion.vigenteHasta).toBeTruthy();

    const leida = await request.get(`/tarifa/estimacion/${estimacion.estimacionId}`);
    expect(leida.status()).toBe(200);
    expect(await leida.json()).toEqual(estimacion);
  });

  test("5. Una estimación inexistente responde 404", async ({ request }) => {
    const response = await request.get("/tarifa/estimacion/est_00000000-0000-4000-8000-000000000000");
    expect(response.status()).toBe(404);
  });
});
