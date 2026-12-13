import { LIVE_DEFAULTS, liveSettings } from './liveSettings.js';
export type ResponseStyle = 'quick' | 'thoughtful' | 'random';

export interface DiscussionDelayInput {
  triggerAt: number;
  now: number;
  newMsgCount: number;
  newChars: number;
  replyChars: number;
  style: ResponseStyle;
  direct?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function uniform(min: number, max: number, rng: () => number): number {
  return min + rng() * (max - min);
}

/**
 * Phone typing, the game's real setting: about 5 characters a second plus a start-up second (it was 32 ms a character,
 * 30 a second, and players saw the AIs answer far too fast, 2026-12-13).
 */
export const TYPING_MS_PER_CHAR = LIVE_DEFAULTS.typingMsPerChar;
export const TYPING_MIN_MS = 1500;
export const TYPING_MAX_MS = 20000;
export function typingMs(chars: number, rng: () => number = Math.random): number {
  return clamp((800 + liveSettings().typingMsPerChar * chars) * (0.8 + 0.4 * rng()), TYPING_MIN_MS, TYPING_MAX_MS);
}

/** Longest wait between a bot's trigger and its post, LLM latency included (was 8 s, under the typing time of a line). */
export const MAX_DISCUSSION_DELAY_MS = 20000;

export function readingMs(newMsgCount: number, newChars: number): number {
  return Math.min(2500, 180 * newMsgCount + 10 * newChars);
}

export function reflectionMs(style: ResponseStyle, rng: () => number = Math.random): number {
  if (style === 'quick') return uniform(300, 900, rng);
  if (style === 'thoughtful') return uniform(1000, 2400, rng);
  return uniform(600, 2000, rng);
}

// The LLM call already consumed now - triggerAt ms: that latency is absorbed
// into the target, never added on top. If we are more than 5s past the target,
// answer immediately, like a human catching up on the tab.
export function discussionDelay(input: DiscussionDelayInput, rng: () => number = Math.random): number {
  const read = readingMs(input.newMsgCount, input.newChars);
  const typing = typingMs(input.replyChars, rng);
  let target: number;
  if (input.direct) {
    // Answering someone who named you skips the reflection and hurries the typing, never below it (was capped at 4 s).
    target = input.triggerAt + read + 500 + 0.8 * typing;
  } else {
    target = input.triggerAt + read + reflectionMs(input.style, rng) + typing;
  }
  if (input.now > target + 5000) {
    return 250 + rng() * 650;
  }
  return clamp(target - input.now, 250, MAX_DISCUSSION_DELAY_MS);
}

export function firstMessageDelay(rng: () => number = Math.random): number {
  const u1 = Math.max(rng(), 1e-12);
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return clamp(Math.exp(Math.log(9000) + 0.55 * z), 3000, 22000);
}

export function voteDelay(rng: () => number = Math.random): number {
  const branch = rng();
  if (branch < 0.15) return uniform(800, 2500, rng);
  if (branch < 0.75) return uniform(2500, 9000, rng);
  return uniform(9000, 20000, rng);
}

/**
 * When a bot's answer lands: 5 to 17 s into a 20 s question. A shorter question (Partie rapide) brings the top down
 * to 3 s before its end, so a bot never misses an answer a human would have had time to type.
 */
export function answerTarget(rng: () => number = Math.random, questionMs = 20000): number {
  const top = Math.min(17000, questionMs - 3000);
  // Reading the question and typing an answer on a phone: never before 8 s (it was 5 s).
  return uniform(Math.min(8000, top - 2000), top, rng);
}

/**
 * A bot's share of the talk against its fair share 1/n (Time to Talk, arXiv 2506.05309: an agent held to 1/n was
 * spotted at chance; unregulated AIs post 60-95 % of a group chat). Measured on the last PACE_WINDOW_LINES lines of the
 * current discussion (all of it while shorter), n = players still in the game.
 */
export type Pace = 'under' | 'balanced' | 'over';
export const PACE_WINDOW_LINES = 20;
/** Below this many lines nobody is "under": an empty chat would push every bot to open at once. */
const PACE_MIN_LINES = 5;
// Below a human's share, not at it: AIs talking as much as the humans read as talking more (2026-12-13 game). Live
// settings paceLow / paceHigh (0.55 / 0.85 by default).

export function paceOf(own: number, total: number, players: number): Pace {
  if (total === 0 || players <= 0) return 'balanced';
  const ratio = (own * players) / total;
  const { paceLow, paceHigh } = liveSettings();
  if (own >= 1 && ratio > paceHigh) return 'over';
  if (total >= PACE_MIN_LINES && ratio < paceLow) return 'under';
  return 'balanced';
}

export function skipProbability(style: ResponseStyle, pace: Pace = 'balanced'): number {
  const base = style === 'quick' ? 0.10 : style === 'thoughtful' ? 0.35 : 0.25;
  if (pace === 'under') return base * 0.3;
  if (pace === 'over') return 0.85 + 0.1 * base;
  return base;
}

export function cooldownMs(style: ResponseStyle, lastWasShort: boolean, rng: () => number = Math.random, pace: Pace = 'balanced'): number {
  const scale = pace === 'under' ? 0.6 : pace === 'over' ? 2 : 1;
  if (lastWasShort) return scale * uniform(3000, 6000, rng);
  if (style === 'quick') return scale * uniform(6000, 10000, rng);
  if (style === 'thoughtful') return scale * uniform(12000, 20000, rng);
  return scale * uniform(8000, 15000, rng);
}

export function globalGapMs(rng: () => number = Math.random): number {
  return uniform(2500, 4000, rng);
}

/** All active bots together against their seats: their share of the lines compared with seats / n. */
export function groupPaceOf(botLines: number, total: number, players: number, seats: number): Pace {
  return seats > 0 ? paceOf(botLines, total, players / seats) : 'balanced';
}

/** At most this many bot lines in any 10 s window (direct replies excepted); one more while the bots as a group are under their share. */
const MAX_BOT_LINES_PER_10S = 2;

/** Wait before a non-direct bot line: a jittered gap after any bot line (longer when the bots are over) and the 10 s ceiling. */
export function botFloorWaitMs(now: number, lastBotPostAt: number, recentBotPosts: number[], group: Pace, rng: () => number = Math.random): number {
  const jitter = rng() * 600;
  const gap = globalGapMs(rng) * (group === 'over' ? 1.5 : 1);
  const ceiling = MAX_BOT_LINES_PER_10S + (group === 'under' ? 1 : 0);
  const sinceLast = now - lastBotPostAt;
  if (sinceLast < gap) return gap - sinceLast + jitter;
  const recent = recentBotPosts.filter((t) => now - t < 10000);
  if (recent.length >= ceiling) return recent[recent.length - ceiling] + 10000 - now + jitter;
  return 0;
}

export function makeSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
