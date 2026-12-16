/**
 * ProtectionConfig Port - Application Layer Interface
 *
 * Protective bracket/guardian profile applied to positions that are not owned
 * by the micro-burst strategy (manual/external or legacy recovered positions).
 */

export interface ProtectionConfig {
  leverage: number;
  hardStopRoe: number;
  tpRoe: number;
  maxHoldMs?: number;
  beRoe?: number;
  trailingActivationRoe?: number;
  trailingCallbackRoe?: number;
}
