#!/usr/bin/env node
// Local flake hunt (not CI): runs vitest on the given test paths `--rounds` times, each
// round as `--parallel` concurrent vitest processes with shuffled test order, so timing-
// and order-dependent tests fail here instead of intermittently in `npm test`.
//
//   npm run test:stress                                  # e2e simulator suites, 5 x 4
//   npm run test:stress -- --rounds 10 --parallel 6 src/market-data
//
// Exit code 1 if any run failed; the failing runs' output is printed.
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const [, value] = args.splice(index, 2);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--${name} must be >= 1`);
  return parsed;
}
const rounds = option('rounds', 5);
const parallel = option('parallel', 4);
const paths = args.length > 0 ? args : ['src/testing/sim'];

function runVitest() {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--sequence.shuffle', ...paths],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true' },
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => resolve({ code, output }));
  });
}

let failed = 0;
for (let round = 1; round <= rounds; round += 1) {
  const results = await Promise.all(Array.from({ length: parallel }, runVitest));
  for (const { code, output } of results) {
    if (code === 0) continue;
    failed += 1;
    process.stdout.write(`\n--- failed run (round ${round}) ---\n${output}\n`);
  }
  process.stdout.write(
    `round ${round}/${rounds}: ${results.filter((r) => r.code === 0).length}/${parallel} green\n`,
  );
}
process.stdout.write(
  `${rounds * parallel - failed}/${rounds * parallel} runs green (${paths.join(' ')})\n`,
);
process.exitCode = failed === 0 ? 0 : 1;
