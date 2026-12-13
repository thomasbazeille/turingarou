/**
 * Store of all player names ever used in any game (humans + AIs).
 * Persisted to a JSON file so names survive server restarts.
 * AI names are drawn from this pool (excluding names used by humans in the current room).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Ordinary first names and nicknames, the kind people type (2026-12-13: the NATO alphabet, « notanAI » and a list
// mostly in lower case made the AIs' names stand out against phone-typed, capitalised human names).
const DEFAULT_NAMES = [
  'lucas', 'manon', 'theo', 'camille', 'hugo', 'lea', 'nathan', 'chloe', 'enzo', 'ines', 'louis', 'jade', 'maxime',
  'sarah', 'tom', 'julie', 'romain', 'clara', 'kevin', 'marie', 'antoine', 'pauline', 'nico', 'margaux', 'quentin',
  'lisa', 'bastien', 'emma', 'alex', 'sam', 'jordan', 'morgan', 'riley', 'casey', 'taylor', 'tomy', 'richie', 'squirl',
  'jody', 'matt', 'ripley', 'naima', 'mouche', 'thib', 'mimi', 'loky', 'jordy', 'delfy', 'bobby', 'charlie', 'juju',
  'loulou', 'titi', 'flo', 'benji', 'max', 'lolo', 'kiki', 'popo', 'nanou',
];

const DATA_DIR = join(process.cwd(), 'data');
const FILE_PATH = join(DATA_DIR, 'used_names.json');

function loadNames(): Set<string> {
  try {
    if (existsSync(FILE_PATH)) {
      const raw = readFileSync(FILE_PATH, 'utf8');
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length > 0) {
        return new Set(arr.filter((n: unknown) => typeof n === 'string' && n.trim()));
      }
    }
  } catch {
    // ignore: use defaults
  }
  return new Set<string>(DEFAULT_NAMES);
}

function saveNames(names: Set<string>): void {
  try {
    if (!existsSync(DATA_DIR)) {
      mkdirSync(DATA_DIR, { recursive: true });
    }
    writeFileSync(FILE_PATH, JSON.stringify([...names], null, 0), 'utf8');
  } catch (err) {
    console.error('PlayerNamesStore: failed to save', err);
  }
}

const usedNames = loadNames();

export function addPlayerName(name: string): void {
  if (name && name.trim()) {
    const n = name.trim();
    if (!usedNames.has(n)) {
      usedNames.add(n);
      saveNames(usedNames);
    }
  }
}

/**
 * Pick a name for an AI from the pool, excluding names already used by humans in this room.
 */
export function pickAIName(excludeNames: string[], rng: () => number = Math.random): string {
  const exclude = new Set(excludeNames.map((n) => n.trim().toLowerCase()));
  const available = [...usedNames].filter((n) => !exclude.has(n.trim().toLowerCase()));
  if (available.length === 0) return humanCase(DEFAULT_NAMES[0], rng);
  return humanCase(available[Math.floor(rng() * available.length)], rng);
}

/**
 * The casing a phone gives a typed name, drawn anew for every seat, AI or human alike: mostly a capital first letter
 * (keyboards capitalise it), sometimes all lower case. A name with a capital inside (« Thom2 » aside) is kept as typed.
 */
export function humanCase(name: string, rng: () => number = Math.random): string {
  if (/\p{Lu}/u.test(name.slice(1))) return name;
  const lower = name.toLowerCase();
  return rng() < 0.7 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
}
