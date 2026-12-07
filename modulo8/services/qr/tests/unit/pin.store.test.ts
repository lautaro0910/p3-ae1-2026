/*
 * RF-8.2 — El store en memoria cumple el mismo contrato que el de Redis.
 */
import { createInMemoryPinStore } from "../../src/qr.store";
import { CONTRACT_MAX_ATTEMPTS, describePinStoreContract } from "../contracts/pin-store.contract";

describePinStoreContract("Store en memoria", () => createInMemoryPinStore({ maxAttempts: CONTRACT_MAX_ATTEMPTS }));
