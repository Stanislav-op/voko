import { parseNumberList } from '@app/shared/phone';
import { existsSync, readFileSync } from 'node:fs';
import type { Config } from '../../config.ts';

export interface NumberLists {
  blocked: Set<string>;
  emergency: Set<string>;
}

/**
 * A broken file stops the boot. A gitignored `.local.txt` next to the blocked list adds numbers the
 * operator mustn't publish.
 */
export function loadNumberLists(
  config: Pick<Config, 'BLOCKED_PREFIXES_FILE' | 'EMERGENCY_NUMBERS_FILE'>,
): NumberLists {
  const read = (file: string, what: string): Set<string> => {
    try {
      return parseNumberList(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Cannot load the ${what} list from ${file}: ${(err as Error).message}`, { cause: err });
    }
  };
  const local = config.BLOCKED_PREFIXES_FILE.replace(/(\.txt)?$/, '.local.txt');
  const lists = {
    blocked: new Set([
      ...read(config.BLOCKED_PREFIXES_FILE, 'blocked prefixes'),
      ...(existsSync(local) ? read(local, 'private blocked prefixes') : []),
    ]),
    emergency: read(config.EMERGENCY_NUMBERS_FILE, 'emergency numbers'),
  };
  if (lists.emergency.size === 0) throw new Error('The emergency numbers list is empty; refusing to start.');
  return lists;
}
