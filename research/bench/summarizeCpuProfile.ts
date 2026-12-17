/**
 * Summarize a V8 `.cpuprofile` (from `npm run bench:market-data:profile`) as the top
 * self-time functions: `ts-node -P research/tsconfig.json research/bench/summarizeCpuProfile.ts <file> [top]`.
 */
import * as fs from 'node:fs';

interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  hitCount?: number;
}

interface CpuProfile {
  nodes: ProfileNode[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

export interface HotspotRow {
  name: string;
  selfMs: number;
  selfPct: number;
}

export function summarizeCpuProfile(profile: CpuProfile, top = 20): HotspotRow[] {
  const selfUs = new Map<number, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  for (let index = 0; index < samples.length; index++)
    selfUs.set(samples[index], (selfUs.get(samples[index]) ?? 0) + (deltas[index] ?? 0));
  const byName = new Map<string, number>();
  let total = 0;
  for (const node of profile.nodes) {
    const us = selfUs.get(node.id) ?? 0;
    total += us;
    const file = node.callFrame.url.split('/').slice(-2).join('/');
    const name = `${node.callFrame.functionName || '(anonymous)'} ${file}:${node.callFrame.lineNumber + 1}`;
    byName.set(name, (byName.get(name) ?? 0) + us);
  }
  return [...byName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([name, us]) => ({
      name,
      selfMs: Math.round(us / 1000),
      selfPct: total > 0 ? Math.round((us / total) * 1000) / 10 : 0,
    }));
}

if (require.main === module) {
  const [file, top] = process.argv.slice(2);
  if (!file || file === '--help') {
    process.stdout.write('Usage: summarizeCpuProfile.ts <file.cpuprofile> [top=20]\n');
  } else {
    const profile = JSON.parse(fs.readFileSync(file, 'utf8')) as CpuProfile;
    for (const row of summarizeCpuProfile(profile, top ? Number(top) : 20))
      process.stdout.write(`${String(row.selfPct).padStart(5)}%  ${row.selfMs} ms  ${row.name}\n`);
  }
}
