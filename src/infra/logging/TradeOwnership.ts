/**
 * Persisted-state compatibility: history records written before the runtime
 * became micro-only carry the retired owner literal 'AEGIS'. They remain valid
 * verified bot records when read; new records are always written with 'BOT'.
 */
const LEGACY_BOT_OWNER = 'AEGIS';

export const VERIFIED_BOT_TRADE_OWNERSHIP = {
  owner: 'BOT',
  origin: 'BOT',
  ownership_status: 'VERIFIED',
  eligible_for_bot_metrics: true,
  exclusion_reason: null,
} as const;

export function isVerifiedBotMetricRecord(record: Record<string, unknown>): boolean {
  return (
    (record.owner === 'BOT' || record.owner === LEGACY_BOT_OWNER) &&
    record.origin === 'BOT' &&
    record.ownership_status === 'VERIFIED' &&
    record.eligible_for_bot_metrics === true
  );
}
