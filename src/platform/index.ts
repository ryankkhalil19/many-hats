import { DarwinPlatform } from './darwin';
import { LinuxPlatform } from './linux';
import type { Platform, ProcessEnv } from './types';
import type { Runner } from '../infra/exec';

export type { Platform, ProcessEnv };

/** A platform Many Hats doesn't support yet: it lists nothing and changes nothing. */
class UnsupportedPlatform implements Platform {
  readonly supported = false;
  constructor(readonly name: string) {}
  claudeChildren(): Promise<number[]> {
    return Promise.resolve([]);
  }
  processEnv(): Promise<ProcessEnv | undefined> {
    return Promise.resolve(undefined);
  }
  forgetEnv(): void {}
  pruneEnvCache(): void {}
  processStart(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }
  processesUsing(): Promise<number> {
    return Promise.resolve(0);
  }
  deleteStoredLogin(): Promise<void> {
    return Promise.resolve();
  }
}

export function platformFor(os: NodeJS.Platform, run: Runner): Platform {
  if (os === 'darwin') return new DarwinPlatform(run);
  if (os === 'linux') return new LinuxPlatform();
  return new UnsupportedPlatform(os);
}
