import { runPairedReplayRequestFile } from './MicroBurstPairedReplayOrchestrator';
import { printHelp, wantsHelp } from '../shared/cli';

/** Local-file-only entry point. Its imports do not include exchange or runtime adapters. */
export async function runMicroBurstPairedReplayCli(args: readonly string[]): Promise<void> {
  if (args.length !== 1)
    throw new Error('USAGE: MicroBurstPairedReplayCli <paired-archive-replay-request-v1.json>');
  const result = await runPairedReplayRequestFile(args[0]);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

export const PAIRED_REPLAY_HELP = `
Usage: npm run research:replay:paired -- <paired-archive-replay-request-v1.json>

Paired execution replay over a verified capture session (see research:record:*):
replays the baseline and candidate entry/exit paths on the same causal archive and
prints a JSON report. The request file names the capture root, output directory and
expected producer identity. Local files only; no exchange or runtime adapters.

Options:
  -h, --help  Show this help.
`;

if (require.main === module && wantsHelp(process.argv.slice(2))) printHelp(PAIRED_REPLAY_HELP);
else if (require.main === module) {
  runMicroBurstPairedReplayCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'MICRO_PAIRED_REPLAY_FAILED'}\n`,
    );
    process.exitCode = 1;
  });
}
