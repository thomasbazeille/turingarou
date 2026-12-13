import { LLMCallEvent } from '../llm/llmCall.js';
import { GameFormat, GameMessage, GameRoomState } from '../types/game.types.js';
import { AISpeechEvent, AnswerClaims, speechGate } from './aiSpeech.js';
import { Bot } from './Bot.js';
import { BotView, RoundRecord } from './botContext.js';
import { ANSWER_REGISTERS, DecisionCue, DirectAddress, ROUND_INTENTS, RoundIntent } from './botPrompts.js';
import { Clock, TimerHandle, Timers } from './clock.js';
import { addressedTo } from './directAddress.js';
import { checkMessage, clashWithBots, isSameAnswer } from './formGate.js';
import { detectHijack } from './hijackGuard.js';
import { liveSettings } from './liveSettings.js';
import {
  botFloorWaitMs,
  cooldownMs,
  discussionDelay,
  firstMessageDelay,
  groupPaceOf,
  PACE_WINDOW_LINES,
  Pace,
  paceOf,
  skipProbability,
  voteDelay,
} from './humanTiming.js';

/** Gap between two bots starting their answer drafts, so the later prompts can name the earlier drafts. */
const ANSWER_STAGGER_MS = 3000;

/**
 * Registers of the round's bots: distinct within a round, shifted every round and per room. Drawn from the room id
 * and the round, not from the game's rng, so adding them left every other draw of a game where it was.
 */
function hashOf(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** A draw in [0, 1) fixed by its key: the game's rng stays untouched, so no other draw of a game moves. */
function unitOf(key: string): number {
  return (hashOf(key) % 10007) / 10007;
}

/** Latest a bot answer may land before the question closes. */
const ANSWER_DEADLINE_MARGIN_MS = 3000;
/** Earliest a bot answer may land after its rank's humans answered: reading the question takes a phone user that long. */
const ANSWER_FLOOR_MS = 6000;
/** Time left before the deadline for a repeated answer to be redrafted rather than dropped. */
const ANSWER_REDO_MIN_MS = 5000;

function registersFor(roomId: string, round: number, count: number): (typeof ANSWER_REGISTERS)[number][] {
  const start = hashOf(roomId) + round * 5;
  return Array.from({ length: count }, (_, i) => ANSWER_REGISTERS[(start + i) % ANSWER_REGISTERS.length]);
}

/** No bot line in the last 10 s of a discussion: a message landing while the vote opens reads as scripted. */
export const DISCUSSION_LOCK_MS = 10000;
/** Every bot vote is cast by then (the vote phase lasts 30 s), with a logged fallback when the model gave nothing usable. */
export const VOTE_DEADLINE_MS = 25000;
/** Share of direct addresses a bot answers for sure; humans ignore some too, but never twice in a row here. */
const DIRECT_REPLY_PROB = 0.85;
/** A named or accused bot that still has no usable model answer by then posts a short canned reply instead. */
const DIRECT_BUDGET_MS = 6500;
const SILENCE_MS = 12000;
/** SILENCE_MS was set for a full table of 8; fewer players pause longer between lines (tableScale). */
export function silenceMs(players: number): number {
  return SILENCE_MS * tableScale(players);
}

/** How much longer a person's pauses get at a table smaller than the full 8: 8/n, between 1 and 2. */
export function tableScale(players: number): number {
  return Math.min(2, Math.max(1, 8 / Math.max(1, players)));
}
const TICK_MIN_MS = 3000;
const TICK_SPREAD_MS = 3000;
const REACTION_MIN_MS = 2000;
const REACTION_SPREAD_MS = 4000;
const BURST_PROB = 0.15;
/**
 * Share of bot votes that are abstentions, drawn per bot and per vote. Humans can abstain, so bots must too, at a
 * low rate until real games say otherwise: the game-telemetry line logs both sides (roundUx) to recalibrate it.
 */
export const BOT_ABSTAIN_PROB = 0.06;
/**
 * A bot line quotes a message (reply-to) at these rates, logged as `reply_quote` events and compared with the
 * humans' rate in the game-telemetry line (roundUx): answering someone who named or accused it, naming another
 * player (quotes that player's last line), any other line (quotes the line it reacts to).
 */
export const REPLY_QUOTE_DIRECT_PROB = 0.4;
export const REPLY_QUOTE_NAMING_PROB = 0.25;
export const REPLY_QUOTE_OTHER_PROB = 0.04;

export const CANNED: Record<'fr' | 'en', { accusation: string[]; named: string[]; trap: string[] }> = {
  fr: {
    accusation: ['quoi ?', 'mdr non', 'pourquoi moi', "n'importe quoi", 't serieux la ?', 'euh non', 'ah bon pourquoi', 'c toi qui dis ca', 'hein ? non'],
    named: ['oui ?', 'hein ?', 'quoi ?', 'jsp', 'attends quoi', 'bah jsp'],
    trap: ['mdr non', 'hein ?', "t'as cru que j'etais siri", 'fais le toi meme', "c'est quoi ce delire", 'nan merci', 'ptdr quoi', 'jsuis pas ton larbin'],
  },
  en: {
    accusation: ['what?', 'lol no', 'why me', 'nope', 'seriously?', 'huh no', 'says you', 'wait what? no'],
    named: ['yeah?', 'huh?', 'what?', 'idk', 'wait what', 'hmm idk'],
    trap: ['lol no', 'huh?', "i'm not your siri", 'do it yourself', 'what is this lol', 'nah', 'nice try', 'why would i do that'],
  },
};

export interface DirectorRoom {
  state(): Readonly<GameRoomState>;
  history(): RoundRecord[];
  postMessage(botId: string, text: string, replyToId?: string): boolean;
  submitAnswer(botId: string, text: string): void;
  /** null: abstain. */
  castVote(botId: string, targetId: string | null): void;
}

export interface DirectorDeps {
  clock: Clock;
  rng: () => number;
  log: (line: string) => void;
}

/** Bot-side event (gate, parse, fallback vote, direct reply, dropped post). Logged as JSON lines, no DB table. */
export interface AIEventLog {
  round: number;
  phase: string;
  player: string;
  kind: string;
  reason: string | null;
  detail: string | null;
  ts: number;
}

interface Job {
  direct: DirectAddress | null;
  /** What the line reacts to: the direct message, else the last line of another player when the bot started deciding. */
  triggerAt: number;
  /** thinking = waiting for the model; scheduled = text ready, waiting for its posting time. */
  stage: 'thinking' | 'scheduled';
  timer: TimerHandle | null;
  /** The message the line answers (the direct address, else the trigger line), a candidate for a reply quote. */
  quote: GameMessage | null;
  /** The line once written, until it is posted or dropped: the other bots see it while they decide. */
  draft?: string;
}

interface Slot {
  bot: Bot;
  job: Job | null;
  /** The bot's secret plan and the situation it was drawn for: drawn again when the situation changes. */
  plan?: { key: string; intent: RoundIntent };
  nextAllowedAt: number;
  ignoredDirect: number;
}

/**
 * Every bot behaviour of a room: answers, discussion ticks, direct replies, posting times, votes.
 * Each phase start bumps an epoch and clears every timer; any model result that comes back under an older epoch,
 * or for a superseded job, is dropped. The room only calls the phase hooks and receives posts, answers and votes.
 */
export class BotDirector {
  private slots = new Map<string, Slot>();
  private timers: Timers;
  private epoch = 0;
  private disposed = false;
  private format: GameFormat | null = null;
  private discussionStartedAt = 0;
  private lastBotPostAt = Number.NEGATIVE_INFINITY;
  private recentBotPosts: number[] = [];
  private reactionTick: TimerHandle | null = null;
  private llmEvents: (LLMCallEvent & { round: number; phase: string })[] = [];
  /** Trigger-to-chat delay of every posted bot line (analysis C, T12), summarised in the telemetry line. */
  private postDelays: { direct: boolean; ms: number }[] = [];
  private events: AIEventLog[] = [];
  /** Regular decisions started per pace, for the telemetry line. */
  private paceLaunches: Record<Pace, number> = { under: 0, balanced: 0, over: 0 };

  constructor(private readonly room: DirectorRoom, private readonly deps: DirectorDeps) {
    this.timers = new Timers(deps.clock);
  }

  readonly llmSink = (e: LLMCallEvent): void => {
    const s = this.room.state();
    this.llmEvents.push({ ...e, round: s.currentRound, phase: s.phase });
  };

  readonly speechSink = (e: AISpeechEvent): void => {
    this.logEvent(e.player, e.kind, e.reason, e.detail);
  };

  addBot(bot: Bot): void {
    this.slots.set(bot.id, { bot, job: null, nextAllowedAt: 0, ignoredDirect: 0 });
  }

  bots(): Bot[] {
    return [...this.slots.values()].map((s) => s.bot);
  }

  isBot(id: string): boolean {
    return this.slots.has(id);
  }

  roleOf(id: string): 'ai' | 'inspector' | null {
    return this.slots.get(id)?.bot.role ?? null;
  }

  pendingTimers(): number {
    return this.timers.size;
  }

  logEvent(player: string, kind: string, reason?: string, detail?: string): void {
    const s = this.room.state();
    const event: AIEventLog = { round: s.currentRound, phase: s.phase, player, kind, reason: reason ?? null, detail: detail ?? null, ts: this.now() };
    this.events.push(event);
    this.deps.log(`[ai-event] ${JSON.stringify({ room: s.roomId, ...event })}`);
  }

  // ====== PHASE HOOKS ======

  /** The format arrives with the first question: no prompt can be built before the language is known. */
  startQuestion(format: GameFormat): void {
    this.format = format;
    const epoch = this.beginPhase();
    const startedAt = this.now();
    const alive = () => this.isLive(epoch, 'question');
    // Answers accepted but not landed yet: with the answers already submitted (humans' too), what a bot may not repeat.
    const drafted: string[] = [];
    const claims: AnswerClaims = {
      taken: () => [...this.room.state().answers.map((a) => a.answer), ...drafted],
      claim: (text) => drafted.push(text),
    };
    // A different register per bot this round, and the drafts started a few seconds apart so each prompt names the
    // answers already given or drafted: the same model otherwise lands on the same idea for every bot.
    const st = this.room.state();
    const registers = registersFor(st.roomId, st.currentRound, ANSWER_REGISTERS.length);
    const staggerMs = Math.min(ANSWER_STAGGER_MS, (format.questionSec * 1000) / 8);
    // Each answer lands at its own target time as soon as ITS model returns: no barrier on the slowest provider,
    // no shared gate that made every bot answer in the same burst.
    this.activeSlots().forEach((slot, i) => {
      const register = registers[i % registers.length];
      const draft = (): void => {
        if (!alive()) return;
        slot.bot
          .answer(this.view(), alive, claims, register)
          .then((text) => {
            if (!text || !alive()) return;
            this.landAfterHumans(slot.bot.id, slot.bot.name, text, alive, {
              key: `${st.roomId}:${st.currentRound}:${i}`,
              floor: startedAt + ANSWER_FLOOR_MS,
              deadline: startedAt + format.questionSec * 1000 - ANSWER_DEADLINE_MARGIN_MS,
              redo: () => slot.bot.answer(this.view(), alive, claims, register),
            });
          })
          .catch((err) => this.logEvent(slot.bot.name, 'answer_error', String(err).slice(0, 160)));
      };
      const delay = Math.min(i * staggerMs, format.questionSec * 1000 * 0.4);
      if (delay === 0) draft();
      else this.timers.after(delay, draft);
    });
  }

  /**
   * A bot answer waits for its rank among the humans: drawn in 0..humans, it lands once that many humans answered (a
   * moment after the last of them, never before the floor), at its own target time for rank 0, or at the deadline. An
   * AI gave the first answer nearly every round (Thomas, 2026-12-13: « faire toujours la première réponse c'est
   * bizarre »); now a bot is first about as often as a human.
   */
  private landAfterHumans(
    botId: string,
    botName: string,
    text: string,
    alive: () => boolean,
    o: { key: string; floor: number; deadline: number; redo?: () => Promise<string | null> }
  ): void {
    const humans = () => {
      const s = this.room.state();
      const ids = new Set(s.players.filter((p) => p.type === 'human' && !p.isEliminated).map((p) => p.id));
      return { seated: ids.size, answered: s.answers.filter((a) => ids.has(a.playerId)).length };
    };
    // Never the first answer, whatever happens (Thomas, 2026-12-13: « quand l'IA ouvre la réponse c'est terrible,
    // laisse-la faire silence quoi qu'il arrive »): the bot lands after its rank among the humans, 1 at least, and
    // gives no answer if no human answered by the deadline.
    // Live setting botsNeverFirst off: rank 0 is drawn too, and answers early, within 4 s of the floor.
    const neverFirst = liveSettings().botsNeverFirst;
    const rank = neverFirst
      ? 1 + Math.floor(unitOf(`${o.key}:rank`) * Math.max(1, humans().seated))
      : Math.floor(unitOf(`${o.key}:rank`) * (humans().seated + 1));
    const early = o.floor + unitOf(`${o.key}:early`) * 4000;
    // An answer given while this one waits may say the same: it is redrafted at once, while time is left, rather than
    // found at the deadline (2026-12-13: a bot waiting for a human who never answered dropped its twin of « bleu ? »
    // 3 s before the end and gave no answer).
    let current = text;
    let redo = o.redo;
    let redrafting = false;
    const repeats = () => this.room.state().answers.some((a) => a.playerId !== botId && isSameAnswer(current, a.answer));
    const land = () => this.submitUnlessRepeat(botId, botName, current, alive, { deadline: o.deadline, redo });
    const check = (): void => {
      if (!alive()) return;
      const now = this.now();
      if (!redrafting && redo && o.deadline - now >= ANSWER_REDO_MIN_MS && repeats()) {
        const again = redo;
        redo = undefined;
        redrafting = true;
        this.logEvent(botName, 'gate_regen', 'repeat_while_waiting', current.slice(0, 160));
        again()
          .then((next) => {
            redrafting = false;
            if (next) current = next;
          })
          .catch((err) => {
            redrafting = false;
            this.logEvent(botName, 'answer_error', String(err).slice(0, 160));
          });
      }
      if (redrafting && now < o.deadline) {
        this.timers.after(Math.min(400, o.deadline - now), check);
        return;
      }
      const h = humans();
      if (neverFirst && h.answered === 0 && now >= o.deadline) {
        this.logEvent(botName, 'answer_drop', 'no_human_first', current.slice(0, 160));
        return;
      }
      const ready = rank === 0 ? now >= early : h.answered >= Math.min(rank, h.seated);
      if (ready || now >= o.deadline) {
        const gap = rank === 0 ? 0 : 800 + unitOf(`${o.key}:gap:${h.answered}`) * 2700;
        const at = Math.min(o.deadline, Math.max(o.floor, now + gap));
        if (at <= now) land();
        else this.timers.after(at - now, land);
        return;
      }
      this.timers.after(Math.min(400, o.deadline - now), check);
    };
    check();
  }

  /**
   * Checked again when it lands: a bot holds its answer while it waits for its rank, and an answer given meanwhile may
   * say the same (2026-12-13: two « maillot de bain rouge » at once, unmasked at once). A repeat is redrafted if time
   * is left, otherwise dropped: a missing answer happens to humans too, a twin answer only to bots.
   */
  private submitUnlessRepeat(
    botId: string,
    botName: string,
    text: string,
    alive: () => boolean,
    o: { deadline: number; redo?: () => Promise<string | null> }
  ): void {
    if (!alive()) return;
    const repeats = this.room.state().answers.some((a) => a.playerId !== botId && isSameAnswer(text, a.answer));
    if (!repeats) {
      this.room.submitAnswer(botId, text);
      return;
    }
    if (!o.redo || o.deadline - this.now() < ANSWER_REDO_MIN_MS) {
      this.logEvent(botName, 'answer_drop', 'repeat_at_landing', text.slice(0, 160));
      return;
    }
    this.logEvent(botName, 'gate_regen', 'repeat_at_landing', text.slice(0, 160));
    o.redo()
      .then((next) => {
        if (next) this.submitUnlessRepeat(botId, botName, next, alive, { deadline: o.deadline });
      })
      .catch((err) => this.logEvent(botName, 'answer_error', String(err).slice(0, 160)));
  }

  startDiscussion(): void {
    const epoch = this.beginPhase();
    this.discussionStartedAt = this.now();
    this.lastBotPostAt = Number.NEGATIVE_INFINITY;
    this.recentBotPosts = [];
    for (const slot of this.slots.values()) slot.nextAllowedAt = 0;
    const loop = () => {
      if (!this.isLive(epoch, 'discussion') || this.remaining() <= DISCUSSION_LOCK_MS) return;
      this.tick(epoch);
      this.timers.after(TICK_MIN_MS + this.deps.rng() * TICK_SPREAD_MS, loop);
    };
    this.timers.after(TICK_MIN_MS + this.deps.rng() * TICK_SPREAD_MS, loop);
  }

  /**
   * Bots vote on a FRESH context, the model is asked right away, the vote lands at a human-plausible time, and a
   * deadline casts a logged fallback vote instead of a silent abstention.
   */
  startVoting(): void {
    const epoch = this.beginPhase();
    const voteStart = this.now();
    const alive = () => this.isLive(epoch, 'voting');
    const s = this.room.state();
    const eligible = s.players.filter((p) => !p.isEliminated && p.id !== s.protectedPlayerId);
    for (const slot of this.activeSlots()) {
      const candidates = eligible.filter((p) => p.id !== slot.bot.id).map((p) => ({ id: p.id, username: p.username }));
      if (candidates.length === 0) continue;
      if (this.deps.rng() < BOT_ABSTAIN_PROB) {
        this.abstainLater(slot, voteStart, alive);
        continue;
      }
      let cast = false;
      const castVote = (targetId: string | null, reason: string | null) => {
        if (cast || !alive()) return;
        cast = true;
        let target = targetId;
        if (!target) {
          target = this.fallbackTarget(slot.bot, candidates);
          this.logEvent(slot.bot.name, 'vote_fallback', reason ?? 'unknown', this.nameOf(target));
        }
        this.room.castVote(slot.bot.id, target);
      };
      const deadline = this.timers.after(Math.max(1000, voteStart + VOTE_DEADLINE_MS - this.now()), () => castVote(null, 'deadline'));
      const landAt = voteStart + voteDelay(this.deps.rng);
      slot.bot
        .vote(this.view(), candidates, alive)
        .catch((err) => {
          this.logEvent(slot.bot.name, 'vote_error', String(err).slice(0, 160));
          return { targetId: null, reason: 'llm_failed' as const };
        })
        .then((r) => {
          if (cast || !alive()) return;
          this.timers.after(Math.max(0, landAt - this.now()), () => {
            this.timers.cancel(deadline);
            castVote(r.targetId, r.reason);
          });
        });
    }
  }

  /** Any phase without bot activity (endround). In-flight model calls finish, their results are dropped. */
  stop(): void {
    this.beginPhase();
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
  }

  /**
   * A player (human, or inspector posing as one) posted. A named or accused bot starts deciding within a second,
   * superseding whatever it was about to say: silence after "lucas t'es un bot ?" is the loudest tell there is.
   * Real human lines also schedule one coalesced reaction tick.
   */
  onPlayerMessage(message: GameMessage, fromRealHuman: boolean): void {
    const epoch = this.epoch;
    if (!this.isLive(epoch, 'discussion') || this.remaining() <= DISCUSSION_LOCK_MS) return;
    const discussion = this.discussionMessages();
    const idx = discussion.findIndex((m) => m.id === message.id);
    const previous = idx > 0 ? discussion[idx - 1] : undefined;
    const quotedAuthor = this.quotedAuthorOf(message);
    for (const slot of this.activeSlots()) {
      if (slot.bot.id === message.playerId || slot.job?.direct) continue;
      // Quoting a bot's line is talking to it, like naming it.
      const quoted = quotedAuthor === slot.bot.id;
      const verdict = addressedTo(message.content, slot.bot.name, { repliesToPlayer: previous?.playerId === slot.bot.id || quoted });
      if (!verdict.direct && !quoted) continue;
      if (slot.ignoredDirect === 0 && this.deps.rng() >= DIRECT_REPLY_PROB) {
        slot.ignoredDirect++;
        this.logEvent(slot.bot.name, 'direct_ignored', verdict.accusation ? 'accusation' : 'named', message.content.slice(0, 120));
        continue;
      }
      slot.ignoredDirect = 0;
      if (slot.job) {
        this.timers.cancel(slot.job.timer);
        this.logEvent(slot.bot.name, 'superseded', slot.job.stage);
      }
      const direct: DirectAddress = { from: message.playerName, content: message.content, accusation: verdict.accusation, at: message.timestamp, trap: detectHijack(message.content) };
      const job: Job = { direct, triggerAt: direct.at, stage: 'thinking', timer: null, quote: message };
      slot.job = job;
      job.timer = this.timers.after(Math.floor(this.deps.rng() * 1000), () => {
        if (!this.isLive(epoch, 'discussion') || slot.job !== job) return;
        job.timer = this.timers.after(direct.at + DIRECT_BUDGET_MS - this.now(), () => this.directFallback(slot, job, epoch, 'budget'));
        void this.runDecision(slot, job, epoch, { direct });
      });
    }
    if (fromRealHuman && !this.reactionTick) {
      this.reactionTick = this.timers.after(REACTION_MIN_MS + this.deps.rng() * REACTION_SPREAD_MS, () => {
        this.reactionTick = null;
        if (this.isLive(epoch, 'discussion')) this.tick(epoch);
      });
    }
  }

  // ====== DISCUSSION ======

  /** One selection pass: synchronous, so two ticks never pick the same bot; each chosen bot then decides on its own. */
  private tick(epoch: number): void {
    if (this.remaining() <= DISCUSSION_LOCK_MS) return;
    const now = this.now();
    const discussion = this.discussionMessages();
    const lastAt = discussion.length > 0 ? discussion[discussion.length - 1].timestamp : this.discussionStartedAt;
    const anyBusy = [...this.slots.values()].some((s) => s.job);
    // The opening rule is applied before a line is written: a line held back once written grows stale.
    if (this.openingHoldMs(now) > 0) return;
    const free = this.shuffle(this.activeSlots().filter((s) => !s.job && s.nextAllowedAt <= now));
    // Nobody has said anything for a while: one bot breaks the silence instead of everyone waiting for everyone, the
    // one that spoke least, a quick one on a tie. Never once the bots together are past their 1/n share: at a small
    // table the humans' own pauses would otherwise be filled by bots, a volume every player sees.
    const willing = this.groupPace() === 'over' ? [] : free;
    if (!anyBusy && willing.length > 0 && now - lastAt > silenceMs(this.room.state().players.filter((p) => !p.isEliminated).length) && now - this.discussionStartedAt > 8000) {
      const lines = discussion.slice(-PACE_WINDOW_LINES);
      const own = (s: Slot) => lines.filter((m) => m.playerId === s.bot.id).length * 2 + (s.bot.responseStyle === 'quick' ? 0 : 1);
      const speaker = willing.reduce((a, b) => (own(b) < own(a) ? b : a));
      this.logEvent(speaker.bot.name, 'watchdog');
      this.launch(speaker, epoch, { quiet: true });
    }
    for (const slot of free) {
      const pace = this.paceFor(slot);
      if (slot.job || this.deps.rng() < skipProbability(slot.bot.responseStyle, pace)) continue;
      this.paceLaunches[pace]++;
      this.launch(slot, epoch, { pace });
    }
  }

  private launch(slot: Slot, epoch: number, cue: DecisionCue): void {
    const others = this.discussionMessages().filter((m) => m.playerId !== slot.bot.id);
    const triggerAt = others.length > 0 ? others[others.length - 1].timestamp : this.discussionStartedAt;
    const job: Job = { direct: null, triggerAt, stage: 'thinking', timer: null, quote: others[others.length - 1] ?? null };
    slot.job = job;
    void this.runDecision(slot, job, epoch, cue);
  }

  private async runDecision(slot: Slot, job: Job, epoch: number, cue: DecisionCue): Promise<void> {
    const alive = () => this.isLive(epoch, 'discussion') && slot.job === job && job.stage === 'thinking';
    try {
      const outcome = await slot.bot.decide(this.view(), { ...cue, intent: this.intentFor(slot) }, alive);
      if (!alive()) {
        if (outcome.kind === 'message') this.logEvent(slot.bot.name, 'result_dropped', !this.isLive(epoch, 'discussion') ? 'phase' : slot.job !== job ? 'superseded' : 'budget');
        if (slot.job === job && job.stage === 'thinking') this.release(slot, job);
        return;
      }
      if (outcome.kind !== 'message') {
        if (job.direct) this.directFallback(slot, job, epoch, outcome.kind);
        else this.release(slot, job);
        return;
      }
      if (job.direct) this.logEvent(slot.bot.name, 'direct_reply', job.direct.accusation ? 'accusation' : 'named', job.direct.content.slice(0, 120));
      this.schedulePost(slot, job, epoch, outcome.message, this.delayFor(slot, outcome.message, job.direct));
    } catch (err) {
      this.logEvent(slot.bot.name, 'decision_error', String(err).slice(0, 160));
      if (slot.job === job) this.release(slot, job);
    }
  }

  /** The model failed, stayed silent or ran out of budget on a direct address: a short canned reply, never silence. */
  private directFallback(slot: Slot, job: Job, epoch: number, why: string): void {
    if (!this.isLive(epoch, 'discussion') || slot.job !== job || job.stage !== 'thinking' || !job.direct) return;
    const direct = job.direct;
    const text = this.cannedReply(slot, direct);
    if (!text) {
      this.logEvent(slot.bot.name, 'direct_unanswered', why);
      this.release(slot, job);
      return;
    }
    this.logEvent(slot.bot.name, 'direct_fallback', why, text);
    this.schedulePost(slot, job, epoch, text, this.delayFor(slot, text, direct));
  }

  private cannedReply(slot: Slot, direct: DirectAddress): string | null {
    const lang = this.format?.language === 'en' ? 'en' : 'fr';
    const pool = this.shuffle([...CANNED[lang][direct.trap ? 'trap' : direct.accusation ? 'accusation' : 'named']]);
    const lines = this.room.state().messages;
    const own = lines.filter((m) => m.playerId === slot.bot.id).slice(-5).map((m) => m.content);
    // Other bots draw from the same list: an exact repeat of theirs would be dropped by the room's last net.
    const others = lines.filter((m) => m.playerId !== slot.bot.id && this.isBot(m.playerId)).slice(-20).map((m) => m.content);
    const p = slot.bot.spec.profile;
    for (const candidate of pool) {
      const v = checkMessage(candidate, {
        channel: 'discussion',
        ...speechGate(p, slot.bot.name, this.deps.rng),
        ownRecent: own,
        otherAIRecent: others,
      });
      if (v.ok) return v.text;
    }
    return null;
  }

  private delayFor(slot: Slot, text: string, direct: DirectAddress | null): number {
    const now = this.now();
    const discussion = this.discussionMessages();
    const others = discussion.filter((m) => m.playerId !== slot.bot.id);
    let myLast: GameMessage | undefined;
    for (const m of discussion) if (m.playerId === slot.bot.id) myLast = m;
    if (discussion.length === 0 && !direct) return Math.max(250, this.discussionStartedAt + firstMessageDelay(this.deps.rng) - now);
    const unseen = others.filter((m) => !myLast || m.timestamp > myLast.timestamp);
    return discussionDelay(
      {
        triggerAt: direct ? direct.at : others.length > 0 ? others[others.length - 1].timestamp : this.discussionStartedAt,
        now,
        newMsgCount: unseen.length,
        newChars: unseen.reduce((n, m) => n + m.content.length, 0),
        replyChars: text.length,
        style: slot.bot.responseStyle,
        direct: direct !== null,
      },
      this.deps.rng
    );
  }

  /** Posts at the scheduled time; non-direct lines keep a jittered gap after any bot line and a 2-per-10 s ceiling. */
  private schedulePost(slot: Slot, job: Job, epoch: number, text: string, delay: number): void {
    this.timers.cancel(job.timer);
    job.stage = 'scheduled';
    job.draft = text;
    const attempt = () => {
      job.timer = null;
      if (!this.isLive(epoch, 'discussion') || slot.job !== job) return;
      if (this.remaining() <= DISCUSSION_LOCK_MS) {
        this.logEvent(slot.bot.name, 'post_late', job.direct ? 'direct' : undefined);
        this.release(slot, job);
        return;
      }
      const now = this.now();
      if (!job.direct) {
        const hold = this.openingHoldMs(now);
        if (hold > 0) {
          job.timer = this.timers.after(hold, attempt);
          return;
        }
        const wait = botFloorWaitMs(now, this.lastBotPostAt, this.recentBotPosts, this.groupPace(), this.deps.rng);
        if (wait > 0) {
          job.timer = this.timers.after(wait, attempt);
          return;
        }
      }
      // Checked again at posting time, against the bot lines posted while this one was typed (2026-12-13: two bots
      // copied the same line at once).
      const botLines = this.discussionMessages().filter((m) => m.playerId !== slot.bot.id && this.isBot(m.playerId)).slice(-6).map((m) => m.content);
      const clash = clashWithBots(text, botLines);
      if (clash) {
        this.logEvent(slot.bot.name, 'post_drop', clash, text.slice(0, 160));
        this.release(slot, job);
        return;
      }
      const posted = this.room.postMessage(slot.bot.id, text, this.quoteFor(slot, job, text));
      this.release(slot, job);
      if (!posted) return;
      this.postDelays.push({ direct: job.direct !== null, ms: now - job.triggerAt });
      this.lastBotPostAt = now;
      this.recentBotPosts = [...this.recentBotPosts.filter((t) => now - t < 10000), now];
      const short = text.length < 50;
      const pace = this.paceFor(slot);
      // The cooldowns were set for a full table: fewer players leave longer gaps between one person's lines, unless
      // this bot is behind its 1/n share (chatty humans), where the regulator must be free to catch up.
      const scale = pace === 'under' ? 1 : tableScale(this.room.state().players.filter((p) => !p.isEliminated).length);
      slot.nextAllowedAt = now + cooldownMs(slot.bot.responseStyle, short, this.deps.rng, pace) * scale;
      // ~15 % of short lines get a follow-up, like humans sending 2-3 lines in a row; never from a bot already over its share.
      if (short && pace !== 'over' && this.deps.rng() < BURST_PROB) this.scheduleBurst(slot, epoch);
    };
    job.timer = this.timers.after(delay, attempt);
  }

  private scheduleBurst(slot: Slot, epoch: number): void {
    this.timers.after(4000 + this.deps.rng() * 5000, () => {
      if (!this.isLive(epoch, 'discussion') || slot.job || this.remaining() <= DISCUSSION_LOCK_MS) return;
      if (!this.activeSlots().includes(slot)) return;
      this.launch(slot, epoch, {});
    });
  }

  /**
   * No bot line before a human one, whatever happens: a bot opening the chat gave it away every time (Thomas,
   * 2026-12-13: « les IAs qui réagissent en premier », then « laisse-la faire silence quoi qu'il arrive »).
   */
  private openingHoldMs(_now: number): number {
    if (!liveSettings().botsNeverFirst) return 0;
    return this.discussionMessages().some((m) => !this.isBot(m.playerId)) ? 0 : 600;
  }

  /**
   * The slot's secret plan, read from the game as it goes (Thomas, 2026-12-13: « il faut que le plan soit adaptatif
   * dans la partie »): kept while the situation holds, drawn again when it changes (accused, the other AI accused, a
   * human piled on, the chat's pace, the bot's own share, the endgame), never the plan another bot holds. A draw
   * keyed on room, round, seat and situation: the game rng is untouched.
   */
  private intentFor(slot: Slot): RoundIntent {
    const sit = this.situationOf(slot);
    const s = this.room.state();
    const key = `${s.currentRound}|${sit.selfHot}|${sit.partnerHot}|${sit.humanHot}|${sit.pace}|${sit.chat}|${sit.endgame}`;
    if (slot.plan?.key === key) return slot.plan.intent;
    const w: Record<RoundIntent, number> = { suspect: 2, defend: 1, offtopic: 1, follow: 2, ask: 1, quiet: 1, deflect: 0 };
    if (s.currentRound === 1) { w.suspect = 1; w.offtopic = 2; }
    if (sit.selfHot) Object.assign(w, { deflect: 5, quiet: 0, offtopic: 0, follow: 0, defend: 0 });
    // Two AIs standing up for each other give both away: never defend while the other AI is the one accused.
    if (sit.partnerHot) { w.defend = 0; w.suspect += 2; }
    if (sit.humanHot && !sit.selfHot) { w.follow += 2; w.defend += 1; }
    if (sit.pace === 'over') { w.quiet += 4; w.ask = 0; }
    if (sit.pace === 'under') { w.quiet = 0; w.ask += 1; }
    if (sit.chat === 'quiet') { w.ask += 2; w.offtopic += 1; w.follow = 0; }
    if (sit.chat === 'busy') { w.follow += 1; w.quiet += 1; }
    if (sit.endgame) { w.suspect += 2; w.quiet = 0; w.offtopic = 0; }
    const held = new Set([...this.slots.values()].filter((o) => o !== slot && o.plan?.key.startsWith(`${s.currentRound}|`)).map((o) => o.plan!.intent));
    const open = ROUND_INTENTS.filter((i) => w[i] > 0 && !held.has(i));
    const pool = open.length > 0 ? open : ROUND_INTENTS.filter((i) => w[i] > 0);
    const total = pool.reduce((n, i) => n + w[i], 0);
    let r = unitOf(`${s.roomId}:${key}:${[...this.slots.values()].indexOf(slot)}:plan`) * total;
    const intent = pool.find((i) => (r -= w[i]) < 0) ?? pool[pool.length - 1];
    slot.plan = { key, intent };
    this.logEvent(slot.bot.name, 'plan', intent, key);
    return intent;
  }

  /** What the bot's plan depends on, from this round's chat and the last round's votes. */
  private situationOf(slot: Slot): { selfHot: boolean; partnerHot: boolean; humanHot: boolean; pace: Pace; chat: 'quiet' | 'normal' | 'busy'; endgame: boolean } {
    const s = this.room.state();
    const active = s.players.filter((p) => !p.isEliminated);
    const lines = this.discussionMessages();
    const heat = (name: string, id: string): number => {
      const accused = lines.filter((m) => m.playerId !== id && addressedTo(m.content, name).accusation).length;
      const last = this.room.history().at(-1);
      const voted = last && last.round === s.currentRound - 1 ? last.votes.filter((v) => v.target === name).length : 0;
      return accused + voted;
    };
    const now = this.now();
    const recentHuman = lines.filter((m) => !this.isBot(m.playerId) && now - m.timestamp <= 20000).length;
    return {
      selfHot: heat(slot.bot.name, slot.bot.id) >= 1,
      partnerHot: active.some((p) => p.id !== slot.bot.id && this.isBot(p.id) && heat(p.username, p.id) >= 1),
      humanHot: active.some((p) => !this.isBot(p.id) && heat(p.username, p.id) >= 2),
      pace: this.paceFor(slot),
      chat: recentHuman === 0 ? 'quiet' : recentHuman >= 4 ? 'busy' : 'normal',
      endgame: active.length <= 4,
    };
  }

  private release(slot: Slot, job: Job): void {
    job.draft = undefined;
    if (slot.job === job) slot.job = null;
  }

  // ====== REPLIES AND ABSTENTIONS ======

  private quotedAuthorOf(message: GameMessage): string | null {
    if (!message.replyToId) return null;
    return this.room.state().messages.find((m) => m.id === message.replyToId)?.playerId ?? null;
  }

  /**
   * Whether this line quotes a message, decided at posting time like a human tapping "reply": the line that
   * addressed the bot, else the last line of a player the bot names, else (rarely) the line it reacts to.
   */
  private quoteFor(slot: Slot, job: Job, text: string): string | undefined {
    let target: GameMessage | null = null;
    let prob = 0;
    let kind = '';
    if (job.direct && job.quote) {
      [target, prob, kind] = [job.quote, REPLY_QUOTE_DIRECT_PROB, 'direct'];
    } else {
      const lines = this.discussionMessages();
      const named = this.room
        .state()
        .players.filter((p) => !p.isEliminated && p.id !== slot.bot.id && addressedTo(text, p.username).direct)
        .map((p) => [...lines].reverse().find((m) => m.playerId === p.id))
        .find((m): m is GameMessage => !!m);
      if (named) [target, prob, kind] = [named, REPLY_QUOTE_NAMING_PROB, 'named'];
      else if (job.quote) [target, prob, kind] = [job.quote, REPLY_QUOTE_OTHER_PROB, 'other'];
    }
    if (!target || target.playerId === slot.bot.id || target.playerId === 'system' || this.deps.rng() >= prob) return undefined;
    this.logEvent(slot.bot.name, 'reply_quote', kind, target.content.slice(0, 80));
    return target.id;
  }

  /** An abstention lands at a vote's human-plausible time, before the bots' deadline; no model call. */
  private abstainLater(slot: Slot, voteStart: number, alive: () => boolean): void {
    const at = Math.min(voteStart + voteDelay(this.deps.rng), voteStart + VOTE_DEADLINE_MS);
    this.timers.after(Math.max(0, at - this.now()), () => {
      if (!alive()) return;
      this.logEvent(slot.bot.name, 'vote_abstain');
      this.room.castVote(slot.bot.id, null);
    });
  }

  // ====== VOTES ======

  /**
   * Fallback target, never an abstention: weighted towards players who already gather votes. An AI never falls back
   * on another AI while a non-AI candidate exists.
   */
  private fallbackTarget(bot: Bot, candidates: { id: string }[]): string {
    let pool = candidates;
    if (bot.role === 'ai') {
      const nonAI = candidates.filter((c) => this.roleOf(c.id) !== 'ai');
      if (nonAI.length > 0) pool = nonAI;
    }
    const votes = this.room.state().votes;
    const weights = pool.map((c) => 1 + votes.filter((v) => v.targetId === c.id).length);
    let r = this.deps.rng() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r < 0) return pool[i].id;
    }
    return pool[pool.length - 1].id;
  }

  // ====== HELPERS ======

  private now(): number {
    return this.deps.clock.now();
  }

  private beginPhase(): number {
    this.epoch++;
    this.timers.clearAll();
    this.reactionTick = null;
    for (const slot of this.slots.values()) slot.job = null;
    return this.epoch;
  }

  private isLive(epoch: number, phase: GameRoomState['phase']): boolean {
    return !this.disposed && this.epoch === epoch && this.room.state().phase === phase;
  }

  private remaining(): number {
    const s = this.room.state();
    return s.phase === 'discussion' && s.discussionEndTime != null ? s.discussionEndTime - this.now() : Number.NEGATIVE_INFINITY;
  }

  private activeSlots(): Slot[] {
    const active = new Set(this.room.state().players.filter((p) => !p.isEliminated).map((p) => p.id));
    return [...this.slots.values()].filter((s) => active.has(s.bot.id));
  }

  private groupPace(): Pace {
    const ids = new Set(this.activeSlots().map((s) => s.bot.id));
    const lines = this.discussionMessages().slice(-PACE_WINDOW_LINES);
    const players = this.room.state().players.filter((p) => !p.isEliminated).length;
    return groupPaceOf(lines.filter((m) => ids.has(m.playerId)).length, lines.length, players, ids.size);
  }

  /** This bot's share of the current discussion against 1/n players still in the game. */
  private paceFor(slot: Slot): Pace {
    const lines = this.discussionMessages().slice(-PACE_WINDOW_LINES);
    const own = lines.filter((m) => m.playerId === slot.bot.id).length;
    const players = this.room.state().players.filter((p) => !p.isEliminated).length;
    return paceOf(own, lines.length, players);
  }

  private discussionMessages(): GameMessage[] {
    const s = this.room.state();
    return s.messages.filter((m) => m.phase === 'discussion' && m.round === s.currentRound && m.playerId !== 'system');
  }

  private nameOf(id: string): string {
    return this.room.state().players.find((p) => p.id === id)?.username ?? id;
  }

  private shuffle<T>(items: T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.deps.rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  private view(): BotView {
    if (!this.format) throw new Error('game format not set before the first bot call');
    const s = this.room.state();
    const active = s.players.filter((p) => !p.isEliminated);
    return {
      now: this.now(),
      format: this.format,
      round: s.currentRound,
      phase: s.phase,
      question: s.currentQuestion,
      answers: [...s.answers],
      messages: s.messages,
      activePlayerIds: new Set(active.map((p) => p.id)),
      botIds: new Set(this.slots.keys()),
      // The bots see each other's next line before it is posted (Thomas, 2026-12-13: « que les IAs voient secrètement
      // ce qu'elles vont faire »): two of them copied the same answer into the chat at once.
      pendingDrafts: () => [...this.slots.values()].flatMap((s) => (s.job?.draft ? [{ botId: s.bot.id, text: s.job.draft }] : [])),
      eliminatedNames: s.players.filter((p) => p.isEliminated).map((p) => p.username),
      aiRemaining: active.filter((p) => p.type === 'ai').length,
      history: this.room.history(),
    };
  }

  // ====== TELEMETRY ======

  /** Every LLM call (prompt, settings, reply) and every bot event of the game, in order, for persistence. */
  trace(): { llmCalls: (LLMCallEvent & { round: number; phase: string })[]; aiEvents: AIEventLog[] } {
    return { llmCalls: [...this.llmEvents], aiEvents: [...this.events] };
  }

  /** What each AI was dealt for this game: provider, strategy, style, role, case, word cap, personality. */
  castParams(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const { bot } of this.slots.values()) {
      out[bot.id] = {
        role: bot.role,
        provider: bot.providerName,
        strategy: bot.spec.strategyName ?? null,
        style: bot.responseStyle,
        conversationRole: bot.spec.conversationRole ?? null,
        profile: bot.spec.profile,
        personality: bot.spec.personality ?? null,
        persona: bot.spec.persona?.username ?? null,
      };
    }
    return out;
  }

  /** LLM health per provider and bot events by kind, for the one-line game telemetry. */
  telemetry(): {
    providers: Record<string, string>;
    llm: Record<string, unknown>;
    events: Record<string, number>;
    postDelayMs: Record<string, unknown>;
    paceLaunches: Record<Pace, number>;
    cast: Record<string, { style: string; role: string | null; case: string; maxWords: number | null }>;
  } {
    const pct = (xs: number[], q: number) => {
      if (xs.length === 0) return null;
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    };
    const groups = new Map<string, LLMCallEvent[]>();
    for (const e of this.llmEvents) {
      const list = groups.get(e.provider) ?? [];
      list.push(e);
      groups.set(e.provider, list);
    }
    const llm: Record<string, unknown> = {};
    for (const [provider, list] of groups) {
      const ok = list.filter((e) => e.ok).map((e) => e.latencyMs);
      llm[provider] = {
        calls: list.length,
        failed: list.filter((e) => !e.ok).length,
        fallback: list.filter((e) => e.fallback).length,
        retried: list.filter((e) => e.attempts > 1).length,
        p50: pct(ok, 0.5),
        p90: pct(ok, 0.9),
      };
    }
    const events: Record<string, number> = {};
    for (const e of this.events) {
      const key = e.reason ? `${e.kind}:${e.reason}` : e.kind;
      events[key] = (events[key] ?? 0) + 1;
    }
    const providers: Record<string, string> = {};
    for (const slot of this.slots.values()) providers[slot.bot.name] = slot.bot.providerName;
    const cast: Record<string, { style: string; role: string | null; case: string; maxWords: number | null }> = {};
    for (const { bot } of this.slots.values()) {
      if (bot.role !== 'ai') continue;
      cast[bot.name] = { style: bot.responseStyle, role: bot.spec.conversationRole ?? null, case: bot.spec.profile.caseProfile, maxWords: bot.spec.profile.maxWords ?? null };
    }
    const delays = (direct: boolean) => {
      const xs = this.postDelays.filter((d) => d.direct === direct).map((d) => Math.round(d.ms));
      return { n: xs.length, p50: pct(xs, 0.5), p90: pct(xs, 0.9) };
    };
    return { providers, llm, events, postDelayMs: { direct: delays(true), regular: delays(false) }, paceLaunches: { ...this.paceLaunches }, cast };
  }
}
