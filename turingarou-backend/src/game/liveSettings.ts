/**
 * Settings changed while the server runs, through POST /admin/settings, without a redeploy (Thomas, 2026-12-13: « fais
 * le nécessaire pour pouvoir changer les settings comme ça sans avoir à redeploy »). A change applies from the next
 * game; a game under way keeps what it started with.
 *
 * Held in memory: a redeploy starts again from LIVE_SETTINGS (a JSON patch in the environment, read at boot) over the
 * defaults below, so a change meant to last is also written there.
 */

export interface LiveSettings {
  /** AIs per game, whatever the invite link or the scale says; null keeps them (the link's `ia`, else 2). */
  ais: number | null;
  /** Fast table (« partie rapide »): question and discussion, in seconds. */
  fastQuestionSec: number;
  fastDiscussionSec: number;
  /** Standard table: question and discussion, in seconds. */
  questionSec: number;
  discussionSec: number;
  /** No bot gives the first answer nor writes the first chat line (2026-12-13). */
  botsNeverFirst: boolean;
  /** Typing time of a bot line, per character, in ms (170 ≈ 6 characters a second). */
  typingMsPerChar: number;
  /** A bot whose share of the chat passes this, against a human's, stays quiet ('over'). */
  paceHigh: number;
  /** Below this a bot is invited to talk more ('under'). */
  paceLow: number;
  /** LLM_POOL for the next games (`id[:weight],…`, providerRegistry.ts); empty keeps the boot pool. */
  llmPool: string;
}

export const LIVE_DEFAULTS: Readonly<LiveSettings> = Object.freeze({
  ais: null,
  fastQuestionSec: 30,
  fastDiscussionSec: 45,
  questionSec: 20,
  discussionSec: 100,
  botsNeverFirst: true,
  typingMsPerChar: 170,
  paceHigh: 0.85,
  paceLow: 0.55,
  llmPool: '',
});

type Rule = (v: unknown) => { ok: true; value: unknown } | { ok: false; why: string };

const int = (min: number, max: number): Rule => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? { ok: true, value: v } : { ok: false, why: `an integer from ${min} to ${max}` };
const num = (min: number, max: number): Rule => (v) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? { ok: true, value: v } : { ok: false, why: `a number from ${min} to ${max}` };
const bool: Rule = (v) => (typeof v === 'boolean' ? { ok: true, value: v } : { ok: false, why: 'true or false' });

// The question floor (QUESTION_MIN_MS, 8 s) must fall inside the question phase: 10 s at least.
const RULES: Record<keyof LiveSettings, Rule> = {
  ais: (v) => (v === null ? { ok: true, value: null } : int(1, 5)(v)),
  fastQuestionSec: int(10, 120),
  fastDiscussionSec: int(15, 300),
  questionSec: int(10, 120),
  discussionSec: int(15, 300),
  botsNeverFirst: bool,
  typingMsPerChar: int(40, 400),
  paceHigh: num(0.2, 2),
  paceLow: num(0.1, 1.5),
  llmPool: (v) => (typeof v === 'string' && v.length <= 300 ? { ok: true, value: v.trim() } : { ok: false, why: 'a pool spec string' }),
};

let current: LiveSettings = { ...LIVE_DEFAULTS };

export function liveSettings(): Readonly<LiveSettings> {
  return current;
}

export type PatchResult = { ok: true; settings: LiveSettings; changed: string[] } | { ok: false; errors: string[] };

/** Every key checked before any is applied: a patch with one wrong value changes nothing. */
export function patchLiveSettings(patch: unknown): PatchResult {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, errors: ['a JSON object of settings'] };
  const next: LiveSettings = { ...current };
  const errors: string[] = [];
  const changed: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const rule = RULES[key as keyof LiveSettings];
    if (!rule) {
      errors.push(`${key}: unknown setting (known: ${Object.keys(RULES).join(', ')})`);
      continue;
    }
    const r = rule(value);
    if (!r.ok) errors.push(`${key}: expected ${r.why}, got ${JSON.stringify(value)}`);
    else if (next[key as keyof LiveSettings] !== r.value) {
      (next as unknown as Record<string, unknown>)[key] = r.value;
      changed.push(key);
    }
  }
  if (next.paceLow >= next.paceHigh) errors.push(`paceLow (${next.paceLow}) must stay under paceHigh (${next.paceHigh})`);
  if (errors.length) return { ok: false, errors };
  current = next;
  return { ok: true, settings: current, changed };
}

export function resetLiveSettings(): void {
  current = { ...LIVE_DEFAULTS };
}

/** LIVE_SETTINGS at boot: a JSON patch over the defaults; a bad one is reported and ignored whole. */
export function loadLiveSettingsFromEnv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ['LIVE_SETTINGS is not JSON: ignored'];
  }
  const r = patchLiveSettings(parsed);
  return r.ok ? [] : r.errors.map((e) => `LIVE_SETTINGS ignored: ${e}`);
}
