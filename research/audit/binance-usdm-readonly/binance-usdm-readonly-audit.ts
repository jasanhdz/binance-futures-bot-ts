import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, resolve } from 'node:path';
import { loadSecrets, type BinanceCredentials } from '../../../src/config/secrets';
import { symbolStateDir } from '../../../src/persistence/StateLayout';
import { legacyDataStateFiles } from '../../../src/persistence/migrations/v2NeutralNames';
import { optionValue, printHelp, wantsHelp } from '../../shared/cli';
import {
  AUDIT_MODE,
  BinanceUsdmReadOnlyAuditClient,
  type AuditNetworkCounters,
} from './binance-usdm-readonly-audit-client';
import {
  reconcileAuditResponses,
  reconcileLocalExchangeState,
  type LocalStateSummary,
} from './binance-usdm-readonly-reconciliation';

interface CliArguments {
  targetService: string;
  outputRoot: string;
  mode: string;
  /** Local runtime data directory scanned for symbol state files. */
  dataDir?: string;
}

export const USDM_AUDIT_HELP = `
Usage: npm run research:audit:account -- --output-root <dir> [options]

Read-only Binance USD-M account audit. Fetches account, positions, position mode and
open (regular + algo) orders with signed GET requests only, reconciles them against the
local symbol state files and writes private (0600) JSON reports to --output-root.
Any order/cancel/leverage/margin request is refused by the audit client.

Options:
  --output-root <dir>          Report directory (created, mode 0700). Required.
  --data-dir <dir>             Runtime data directory with symbol state (default: data).
  --env-file <path>            Secrets file with BINANCE_API_KEY/SECRET (default: .env).
  --target-pm2-service <name>  Label recorded in the reports (default: micro-burst-bot).
  --mode <mode>                Must be READ_ONLY_RECONCILIATION (default).
  -h, --help                   Show this help.

Exit codes: 0 complete, 2 incomplete (auth/endpoint failure), 3 incomplete reconciliation.
`;

export function parseArguments(argv: readonly string[]): CliArguments {
  const outputRoot = optionValue(argv, '--output-root');
  if (!outputRoot) throw new Error('USDM_AUDIT_ARGUMENT_REQUIRED:--output-root');
  return {
    targetService: optionValue(argv, '--target-pm2-service') ?? 'micro-burst-bot',
    outputRoot: resolve(outputRoot),
    mode: optionValue(argv, '--mode') ?? AUDIT_MODE,
    dataDir: resolve(optionValue(argv, '--data-dir') ?? 'data'),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('USDM_AUDIT_CANONICALIZATION_FAILED');
  return encoded;
}

function writePrivateJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, 'w', 0o600);
  try {
    writeFileSync(fd, `${canonicalJson(value)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function assertZeroMutationCounters(counters: AuditNetworkCounters): void {
  if (
    counters.non_get_attempts !== 0 ||
    counters.non_allowlisted_endpoint_attempts !== 0 ||
    counters.mutation_requests !== 0 ||
    counters.trade_requests !== 0 ||
    counters.order_requests !== 0 ||
    counters.cancellation_requests !== 0 ||
    counters.leverage_margin_mutation_requests !== 0 ||
    counters.money_movement_requests !== 0
  ) {
    throw new Error('USDM_LIVE_AUDIT_MUTATION_ATTEMPT');
  }
}

export function scanLocalState(stateRoot: string): LocalStateSummary {
  const summary: LocalStateSummary = {
    state_file_count: 0,
    managed_position_count: 0,
    pending_order_count: 0,
    mutation_in_flight: false,
    incomplete_state_count: 0,
    managed_position_files: [],
    pending_order_files: [],
  };
  if (!existsSync(stateRoot)) {
    summary.incomplete_state_count = 1;
    return summary;
  }
  // State written in the pre-migration layout has not been brought to the current
  // layout yet (the bot migrates it at startup): it cannot be trusted as current.
  summary.incomplete_state_count += legacyDataStateFiles(stateRoot).length;
  const symbolsDir = symbolStateDir(stateRoot);
  const entries = existsSync(symbolsDir) ? readdirSync(symbolsDir) : [];
  const names = entries.filter((name) => name.endsWith('.json'));
  summary.state_file_count = names.length;
  summary.mutation_in_flight = entries.some((name) => name.includes('.tmp'));
  for (const name of names) {
    try {
      const value = JSON.parse(readFileSync(resolve(symbolsDir, name), 'utf8')) as Record<
        string,
        unknown
      >;
      if (typeof value.mode !== 'string') {
        summary.incomplete_state_count += 1;
        continue;
      }
      if (value.mode !== 'IDLE') {
        summary.managed_position_count += 1;
        summary.managed_position_files.push(basename(name));
      }
      const bracket = String(value.lastBracketStatus ?? '').toUpperCase();
      if (['PENDING', 'SUBMITTING', 'PARTIALLY_FILLED', 'UNKNOWN'].includes(bracket)) {
        summary.pending_order_count += 1;
        summary.pending_order_files.push(basename(name));
      }
    } catch {
      summary.incomplete_state_count += 1;
    }
  }
  return summary;
}

export async function runBoundedAudit(
  args: CliArguments,
  credentials: BinanceCredentials = loadSecrets().binance.mainnet,
): Promise<number> {
  if (args.mode !== AUDIT_MODE) throw new Error('USDM_AUDIT_MODE_INVALID');
  mkdirSync(args.outputRoot, { recursive: true, mode: 0o700 });
  chmodSync(args.outputRoot, 0o700);
  const { apiKey, apiSecret } = credentials;
  const client = new BinanceUsdmReadOnlyAuditClient({ apiKey, apiSecret, mode: AUDIT_MODE });
  const responses: Partial<{
    account: Awaited<ReturnType<typeof client.getAccountInformationV3>>;
    positions: Awaited<ReturnType<typeof client.getPositionInformationV3>>;
    mode: Awaited<ReturnType<typeof client.getCurrentPositionMode>>;
    regularOrders: Awaited<ReturnType<typeof client.getAllOpenOrders>>;
    algoOrders: Awaited<ReturnType<typeof client.getAllOpenAlgoOrders>>;
  }> = {};
  let failureCode: string | null = null;
  try {
    responses.account = await client.getAccountInformationV3();
    responses.positions = await client.getPositionInformationV3();
    responses.mode = await client.getCurrentPositionMode();
    responses.regularOrders = await client.getAllOpenOrders();
    responses.algoOrders = await client.getAllOpenAlgoOrders();
  } catch (error) {
    failureCode = error instanceof Error ? error.message : 'USDM_AUDIT_ENDPOINT_FAILURE';
  }
  assertZeroMutationCounters(client.counters);
  writePrivateJson(resolve(args.outputRoot, 'readonly_audit_network_counters.json'), {
    schema_id: 'usdm-binance-usdm-readonly-network-counters-v1',
    target_service: args.targetService,
    mode: AUDIT_MODE,
    ...client.counters,
  });
  if (failureCode || Object.keys(responses).length !== 5) {
    writePrivateJson(resolve(args.outputRoot, 'unmanaged_live_read_only_account_audit.json'), {
      schema_id: 'usdm-unmanaged-live-readonly-account-audit-v1',
      audit_completeness:
        client.counters.authentication_failures > 0
          ? 'INCOMPLETE_AUTHENTICATION'
          : 'INCOMPLETE_ENDPOINT_FAILURE',
      failure_codes: [failureCode ?? 'USDM_AUDIT_ENDPOINT_FAILURE'],
      credential_status: apiKey && apiSecret ? 'PRESENT' : 'ABSENT',
      raw_responses_persisted: false,
    });
    return 2;
  }
  const result = reconcileAuditResponses(responses as Required<typeof responses>);
  const local = scanLocalState(args.dataDir ?? resolve(process.cwd(), 'data'));
  const localConsistency = reconcileLocalExchangeState(local, result);
  const base = {
    schema_id: 'usdm-unmanaged-live-readonly-account-audit-v1',
    target_service: args.targetService,
    credential_status: 'PRESENT',
    raw_responses_persisted: false,
    ...result,
  };
  writePrivateJson(resolve(args.outputRoot, 'unmanaged_live_read_only_account_audit.json'), base);
  writePrivateJson(resolve(args.outputRoot, 'unmanaged_live_position_reconciliation.json'), {
    schema_id: 'usdm-unmanaged-live-position-reconciliation-v1',
    audit_completeness: result.audit_completeness,
    account_mode: result.account_mode,
    active_positions: result.active_positions,
    active_position_count: result.counters.active_position_count,
  });
  writePrivateJson(resolve(args.outputRoot, 'unmanaged_live_order_reconciliation.json'), {
    schema_id: 'usdm-unmanaged-live-order-reconciliation-v1',
    audit_completeness: result.audit_completeness,
    regular_orders: result.regular_orders,
    algo_orders: result.algo_orders,
    ...result.counters,
  });
  writePrivateJson(resolve(args.outputRoot, 'unmanaged_live_local_exchange_consistency.json'), {
    schema_id: 'usdm-unmanaged-live-local-exchange-consistency-v1',
    audit_completeness: result.audit_completeness,
    local_state: local,
    exchange_active_position_count: result.counters.active_position_count,
    exchange_open_order_count:
      result.counters.regular_open_order_count + result.counters.algo_open_order_count,
    consistency_classification: localConsistency,
    safe_retirement_gate:
      result.safe_retirement_exchange_gate && localConsistency === 'CONSISTENT_FLAT',
  });
  return result.audit_completeness === 'COMPLETE' ? 0 : 3;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (wantsHelp(argv)) printHelp(USDM_AUDIT_HELP);
  else
    runBoundedAudit(
      parseArguments(argv),
      loadSecrets({ envFile: optionValue(argv, '--env-file') }).binance.mainnet,
    )
      .then((code) => {
        process.exitCode = code;
      })
      .catch((error) => {
        const safeMessage = error instanceof Error ? error.message : 'USDM_AUDIT_FAILED';
        process.stderr.write(`${safeMessage}\n`);
        process.exitCode = 1;
      });
}
