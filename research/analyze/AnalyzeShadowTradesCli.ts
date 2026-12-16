/** Reports the shadow (paper) trades the bot executed in shadow mode. */
import * as path from 'path';
import { defaultRuntimePaths } from '../../src/config/paths';
import { FileShadowTradeJournal } from '../../src/execution/shadow/ShadowTradeJournal';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { analyzeShadow } from './ShadowTradeAnalyzer';
import { classifyEvidence } from './EvidenceEligibility';

const HELP = `
Usage: npm run research:analyze:trades -- [options]

Summarises the shadow-mode (paper) trades journaled by the bot: win rate, net PnL
after modelled costs, holding times, per-symbol breakdown and journal health. Only
research-eligible evidence counts towards durations. Prints JSON. Offline, read-only.

Options:
  --logs-dir <dir>     Bot logs directory (default: logs).
  --trades-dir <dir>   Trade journal (default: <logs-dir>/micro-burst/shadow/trades).
  --events-dir <dir>   Trade events (default: <logs-dir>/micro-burst/shadow/trade-events).
  --strategy <id>      Strategy id (default: MICRO_BURST).
  --symbol <symbol>    Restrict to one symbol.
  -h, --help           Show this help.
`;

const argv = process.argv.slice(2);
if (wantsHelp(argv)) {
  printHelp(HELP);
  process.exit(0);
}
const argument = (name: string): string | undefined => optionValue(argv, name);
const logsDir = argument('--logs-dir') ?? defaultRuntimePaths().logsDir;
const strategyId = argument('--strategy') ?? 'MICRO_BURST';
const symbol = argument('--symbol');
const tradesDir = argument('--trades-dir') ?? path.join(logsDir, 'micro-burst/shadow/trades');
const eventsDir =
  argument('--events-dir') ?? path.join(logsDir, 'micro-burst/shadow/trade-events');
const journal = new FileShadowTradeJournal(tradesDir, eventsDir);
const positions = journal.loadAllPositions();
const events = journal.loadAllEvents();
const report = analyzeShadow(positions, events, { strategyId, symbol });
const selected = positions.filter(
  (position) => position.strategyId === strategyId && (!symbol || position.symbol === symbol),
);
const durations = selected
  .filter(
    (position) =>
      position.closedReceivedAtMs !== undefined && classifyEvidence(position).researchEligible,
  )
  .map((position) => position.closedReceivedAtMs! - position.openedReceivedAtMs);
const bySymbol = Object.fromEntries(
  [...new Set(selected.map((position) => position.symbol))].map((currentSymbol) => [
    currentSymbol,
    analyzeShadow(positions, events, { strategyId, symbol: currentSymbol }),
  ]),
);

console.log(
  JSON.stringify(
    {
      strategyId,
      symbol: symbol ?? null,
      tradesDir,
      eventsDir,
      journal: journal.getHealth(),
      report,
      durationMs: durations,
      bySymbol,
    },
    null,
    2,
  ),
);
