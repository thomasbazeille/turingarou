import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** Commit served, written by the deploy workflow next to src/ and dist/; "dev" locally. */
export const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'version.txt'), 'utf8').trim() || 'dev';
  } catch {
    return 'dev';
  }
})();
