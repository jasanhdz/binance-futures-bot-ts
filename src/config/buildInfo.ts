/**
 * Traceability only: which code revision is running. Never gates trading.
 */
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './secrets';

/** Placeholder recorded when git is unavailable. Kept 40-hex so persisted identities stay valid. */
export const UNKNOWN_COMMIT_SHA = '0'.repeat(40);

export interface BuildInfo {
  /** 40-hex git commit, or UNKNOWN_COMMIT_SHA when it cannot be determined. */
  readonly commit: string;
  /** True when tracked files differ from the commit (best effort). */
  readonly dirty: boolean;
  /** Human label: short commit (+"-dirty"), or "unknown". */
  readonly label: string;
}

export function readBuildInfo(cwd: string = REPO_ROOT): BuildInfo {
  const git = (args: string[]): string | undefined => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return undefined;
    }
  };
  const head = git(['rev-parse', 'HEAD']);
  if (!head || !/^[a-f0-9]{40}$/.test(head))
    return Object.freeze({ commit: UNKNOWN_COMMIT_SHA, dirty: false, label: 'unknown' });
  const dirty = (git(['status', '--porcelain', '--untracked-files=no']) ?? '') !== '';
  return Object.freeze({
    commit: head,
    dirty,
    label: `${head.slice(0, 12)}${dirty ? '-dirty' : ''}`,
  });
}
