/**
 * Testnet-only fault injection (YAML `testnet_faults`, docs/TESTNET_VALIDATION.md).
 *
 * `skewedLocalClock` is the local clock handed to ServerClock: the real clock sync must
 * measure and cancel the skew (no -1021 on signed requests). The composition root wires
 * it only when the fault is active, and the schema rejects any active fault on mainnet.
 */

/** Local wall clock shifted by `skewMs` (what ServerClock must measure and correct). */
export function skewedLocalClock(skewMs: number, now: () => number = Date.now): () => number {
  return () => now() + skewMs;
}
