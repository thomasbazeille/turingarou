import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getRandomAIPlayerStrategy, getInspectorPromptContent, StrategyEntry } from './StrategyLoader.js';
import { addPlayerName, pickAIName } from './PlayerNamesStore.js';
import {
  GameRoomState,
  HumanPlayer,
  AIPlayerData,
  GameMessage,
  QuestionAnswer,
  AIPersonality,
  GameFormat,
  Vote,
} from '../types/game.types.js';
import { ChatProvider } from '../llm/chatClient.js';
import { modelLabel } from '../llm/providerRegistry.js';
import { drawQuestion } from './QuestionBank.js';
import {
  saveGameLog,
  updateHumanProfiles,
  getRandomHumanProfile,
  saveMessageFlag,
  saveGameFeedback,
  DuelGuessLog,
  GameLogData,
  LineInputLog,
  HumanPersona,
  PersonaQuery,
  RoundLog,
  MessageLog,
  PlayerLog,
} from './GameLogger.js';
import { drawStyleProfile } from './aiSpeech.js';
import { charCount, GameFeedback, LineInput, msPerChar, NO_CONSENT, StyleConsent, VoteReason } from './measures.js';
import { checkMessage } from './formGate.js';
import { Bot } from './Bot.js';
import { CastMember, drawCast, templatesFor } from './botCast.js';
import {
  BOT_ABSTAIN_PROB,
  BotDirector,
  REPLY_QUOTE_DIRECT_PROB,
  REPLY_QUOTE_NAMING_PROB,
  REPLY_QUOTE_OTHER_PROB,
  VOTE_DEADLINE_MS,
} from './BotDirector.js';
import { RoundRecord } from './botContext.js';
import { buildTranscript, flagResults, PlayerReview, scoreVotes, shareText, Transcript } from './gameReview.js';
import { Clock, systemClock, TimerHandle, Timers } from './clock.js';
import { VERSION } from '../version.js';
import { LIVE_DEFAULTS, liveSettings } from './liveSettings.js';

/** The part of Socket.io a room uses: broadcast to its own channel. */
export interface RoomEmitter {
  to(room: string): { emit(event: string, payload: unknown): unknown };
}

/** Everything a room touches outside itself; defaults are the production ones, the simulation swaps them. */
export interface GameRoomDeps {
  clock: Clock;
  rng: () => number;
  names: { add(name: string): void; pick(exclude: string[]): string };
  strategies: { aiPlayer(name: string): Promise<StrategyEntry>; inspector(): Promise<string> };
  persistence: {
    saveGameLog(data: GameLogData): Promise<void>;
    updateHumanProfiles(data: GameLogData): Promise<void>;
    saveMessageFlag(gameId: string, messageId: string, flaggedBy: string, round: number, reason?: string): Promise<void>;
    saveGameFeedback(gameId: string, playerName: string, feedback: GameFeedback): Promise<void>;
    getRandomHumanProfile(opts?: PersonaQuery): Promise<HumanPersona | null>;
  };
  log: (line: string) => void;
  /** No human is connected or within their grace any more: the server forgets the room. */
  onVacant: () => void;
  /** Voice of the server when the room opens: every line spoken (tts), push-to-talk offered (stt). Logged per game. */
  voice: { tts: boolean; stt: boolean };
  /** Questions of the server's recent games, avoided while others remain; the server passes one shared memory. */
  recentQuestions?: { list(): readonly string[]; note(question: string): void };
}

const defaultDeps: GameRoomDeps = {
  clock: systemClock,
  rng: Math.random,
  names: { add: addPlayerName, pick: pickAIName },
  strategies: { aiPlayer: getRandomAIPlayerStrategy, inspector: getInspectorPromptContent },
  persistence: { saveGameLog, updateHumanProfiles, saveMessageFlag, saveGameFeedback, getRandomHumanProfile },
  log: (line) => console.log(line),
  onVacant: () => {},
  voice: { tts: false, stt: false },
};

type PlayerKind = 'human' | 'ai' | 'inspector';

/** What the room knows of a real human's connection. Never part of the game state. */
interface Session {
  /** Secret handed to this player's client only, to take the seat back from a new socket. */
  token: string;
  connected: boolean;
  disconnectedAt: number;
  /** Pending while a disconnected player may still come back. */
  timer: TimerHandle | null;
  /** Grace over or left on purpose: a silent seat that never comes back. */
  gone: boolean;
}

const COLORS = [
  { name: 'Red', hex: '#ef4444' },
  { name: 'Orange', hex: '#f97316' },
  { name: 'Gold', hex: '#eab308' },
  { name: 'Silver', hex: '#94a3b8' },
  { name: 'Purple', hex: '#a855f7' },
  { name: 'Turquoise', hex: '#06b6d4' },
  { name: 'Pink', hex: '#ec4899' },
  { name: 'Lime', hex: '#84cc16' },
];

export const QUESTION_PHASE_MS = LIVE_DEFAULTS.questionSec * 1000;
/**
 * Everyone answered: the discussion starts then, never before this point of the question phase. A short question
 * is read in about 3 s and a short answer typed in about 4 s: the transition never cuts anyone, and a bot that
 * answers fast can never end the phase before humans plausibly could.
 */
export const QUESTION_MIN_MS = 8000;
export const DISCUSSION_PHASE_MS = LIVE_DEFAULTS.discussionSec * 1000;
export const VOTE_PHASE_MS = 30000;
/**
 * Round-end screen: about 5 s of staged reveal (vote count, then the name, then human or AI), then 5 s to read who
 * voted for whom and who is immune, as long as the old screen gave to read it all at once (it lasted 8 s).
 */
export const ENDROUND_MS = 10000;
/**
 * A fast private table ("Partie rapide" on the home page): 30 s to answer (Thomas 2026-12-13: « pas eu le temps de finir »), a 45 s discussion (30 s was short at 6). The question keeps the 8 s
 * early-end floor and the vote keeps its full length: a shorter vote or floor would move a tell into the fast
 * setting, and the durations stay common to every seat of the room either way.
 */
export const FAST_QUESTION_PHASE_MS = LIVE_DEFAULTS.fastQuestionSec * 1000;
export const FAST_DISCUSSION_PHASE_MS = LIVE_DEFAULTS.fastDiscussionSec * 1000;
export const FAST_ENDROUND_MS = 7000;
export const MAX_ROUNDS = 7;
/** In the lobby a dropped player keeps their seat this long, then frees it so the room can still fill. */
export const LOBBY_GRACE_MS = 10_000;
/** Mid-game a dropped human can take their seat back this long; afterwards they stay as a silent player. */
export const RECONNECT_GRACE_MS = 90_000;
/**
 * A vote waiting only on players whose grace ran out closes at this point of the phase, never earlier: every bot has
 * voted by VOTE_DEADLINE_MS, so from then on a missing vote is already known to be a human's and closing without it
 * says nothing about who is an AI. An earlier close with a vote missing would point at that player.
 */
export const LOST_VOTE_CLOSE_MS = VOTE_DEADLINE_MS + 1000;

if (VOTE_DEADLINE_MS >= VOTE_PHASE_MS) throw new Error('bot vote deadline must fall inside the vote phase');
if (QUESTION_MIN_MS >= QUESTION_PHASE_MS) throw new Error('the early end floor must fall inside the question phase');
if (QUESTION_MIN_MS >= FAST_QUESTION_PHASE_MS) throw new Error('the early end floor must fall inside the fast question phase');
if (LOST_VOTE_CLOSE_MS >= VOTE_PHASE_MS) throw new Error('the close without lost players must fall inside the vote phase');

/** Notes a human may send at the game over: each tap on a star is sent, then the clue; past this, a client is spamming. */
export const FEEDBACK_MAX_SENDS = 10;

/** A private room's host may launch from this many humans: fewer leaves nothing to deduce. */
export const MIN_LAUNCH_HUMANS = 3;

/** The longest name a human may type; the home page's input stops there too. */
export const USERNAME_MAX = 15;

/**
 * A typed name as every browser and the AIs' prompts will read it: text only, without markup, control or direction
 * characters, spaces collapsed, at most USERNAME_MAX characters. Empty once cleaned: the room draws a name instead.
 */
export function cleanUsername(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, USERNAME_MAX).join('').trim();
}

/**
 * AIs at a table of this many seats on the humans' side (an inspector sits there): close to the full game's 3 in 8,
 * never topped up to 8 seats, where 6 AIs would outvote 2 humans every round. 4 humans get 3 AIs: in simulated games
 * (scripts/simulate-game.ts --balance, 200 per table) 4 + 3 ends closest to 5 + 3 when humans vote an AI on purpose
 * 0 or 30 % of the time, 4 + 2 when they do 50 % of the time; how often real humans spot an AI is not measured yet.
 */
export function aiCountFor(humanSide: number): number {
  // Two AIs whatever the humans launched with (Thomas, 2026-12-13: « 4 humains + 2 IA, ou 3 + 2 si on lance à 3 »).
  return 2;
}

/** The most seats a table holds, humans and AIs together: one colour each. */
export const TABLE_MAX = 8;

/** A private table set on the home page: the humans awaited (the game starts once they are all seated) and its AIs. */
export interface TableChoice {
  humans: number;
  ais: number;
  /** Partie rapide: the question, discussion and round end run shorter, the vote keeps its length. */
  fast?: boolean;
}

/** A choice sent by a page, or null: whole numbers, 1 human and 1 AI at least, 3 to TABLE_MAX seats (2 end at the first vote). */
export function parseTableChoice(payload: unknown): TableChoice | null {
  const p = (payload && typeof payload === 'object' ? payload : {}) as { humans?: unknown; ais?: unknown; fast?: unknown };
  const { humans, ais } = p;
  if (typeof humans !== 'number' || typeof ais !== 'number' || !Number.isInteger(humans) || !Number.isInteger(ais)) return null;
  if (humans < 1 || ais < 1 || humans + ais < 3 || humans + ais > TABLE_MAX) return null;
  // Only a boolean true is fast: any other value is the same as no checkbox, so a malformed page never speeds a room up.
  return p.fast === true ? { humans, ais, fast: true } : { humans, ais };
}

/** What kind of table a room is; the default is the public room. */
export interface TableOptions {
  /** Private room: its earliest human still seated is the host and may launch from MIN_LAUNCH_HUMANS humans. */
  hostLaunch?: boolean;
  /** Rematch: every human sits under a name drawn like the AIs', never one of these (the previous game's names). */
  freshNames?: { reserved: string[] };
  /** AIs of a launched table; aiCountFor, unless a simulation compares another scale. */
  aiCountFor?: (humanSide: number) => number;
  /** Private table set on the home page: it starts once these humans are seated, with these AIs even if launched earlier. */
  chosen?: TableChoice;
  /**
   * 1-on-1 duel (Human-or-Not style): `chosen` fixes the seats (2 humans, or 1 human + 1 AI), one round only,
   * and the vote phase becomes a guess about the other player. Whether the opponent is an AI stays unreadable
   * until the game over: the AI count is hidden and the guess phase never closes early.
   */
  duel?: boolean;
}

export type LaunchRefusal = 'not_private' | 'not_waiting' | 'not_host' | 'too_few';

/** What every browser sees of the audience: how many watch now, and the last round whose vote closed. */
export interface AudienceState {
  watching: number;
  /** null until a round's vote closes; then shown to everyone, the round's own pick never during its vote. */
  lastRound: { round: number; counts: Record<string, number>; total: number } | null;
}

/** A lobby seat as the other humans see it: taken, nothing more. */
const HIDDEN_SEAT = { id: '', username: '', color: '', colorName: '', isReady: true, isEliminated: false };

function sameSecret(a: string, b: string): boolean {
  const digest = (x: string) => createHash('sha256').update(x).digest();
  return timingSafeEqual(digest(a), digest(b));
}

const PERSONALITY_TEMPLATES: Omit<AIPersonality, 'name'>[] = [
  { traits: ['analytical', 'calm', 'logical'], systemPrompt: `You are {name}, a calm and analytical person. You tend to think before you speak and use logic. You're playing a social deduction game and must act like a human.`, responseStyle: 'thoughtful', suspicionLevel: 0.3 },
  { traits: ['friendly', 'chatty', 'enthusiastic'], systemPrompt: `You are {name}, a friendly and enthusiastic person. You like to chat and engage with others. Sometimes you type quickly and make small typos. You're playing a social deduction game.`, responseStyle: 'quick', suspicionLevel: 0.5 },
  { traits: ['quiet', 'observant', 'skeptical'], systemPrompt: `You are {name}, a quiet and observant person. You don't talk much but when you do, it's meaningful. You're naturally skeptical. You're playing a social deduction game.`, responseStyle: 'random', suspicionLevel: 0.7 },
  { traits: ['humorous', 'casual', 'witty'], systemPrompt: `You are {name}, a witty and humorous person. You like to make jokes and keep things light. You're playing a social deduction game and must act like a human.`, responseStyle: 'quick', suspicionLevel: 0.4 },
  { traits: ['strategic', 'thoughtful', 'careful'], systemPrompt: `You are {name}, a strategic and careful thinker. You analyze situations before acting. You're playing a social deduction game and must act like a human.`, responseStyle: 'thoughtful', suspicionLevel: 0.6 },
  { traits: ['emotional', 'reactive', 'passionate'], systemPrompt: `You are {name}, an emotional and passionate person. You react quickly and speak from the heart. You're playing a social deduction game and must act like a human.`, responseStyle: 'quick', suspicionLevel: 0.5 },
  { traits: ['neutral', 'balanced', 'diplomatic'], systemPrompt: `You are {name}, a balanced and diplomatic person. You try to see all sides and stay neutral. You're playing a social deduction game and must act like a human.`, responseStyle: 'random', suspicionLevel: 0.4 },
];

/**
 * One game: phase state machine, socket emits, persistence. Every bot behaviour lives in BotDirector; the room
 * only tells it when a phase starts and receives its posts, answers and votes through the same doors as humans.
 */
export class GameRoom {
  private state: GameRoomState;
  private io: RoomEmitter;
  private llmProviders: ChatProvider[];
  private deps: GameRoomDeps;
  private director: BotDirector;
  private phaseTimers: Timers;
  private phaseTimer: TimerHandle | null = null;
  private graceTimers: Timers;
  /** Real humans only (inspectors are bots), by player id. */
  private sessions = new Map<string, Session>();
  /** Each real human's answer to the home-screen consent, by player id. Persisted only, never sent. */
  private consents = new Map<string, StyleConsent>();
  /** Push-to-talk lines posted by each real human, by player id. Persisted only, never sent. */
  private pttClips = new Map<string, number>();
  /** Reason each human gave to their vote, by "round|player id". Persisted only, never sent. */
  private voteReasons = new Map<string, { round: number; voter: string; reason: VoteReason }>();
  /** Game-over notes accepted per human, by player id. */
  private feedbackSends = new Map<string, number>();
  /** How each human line was entered (voice, paste, typing time), in posting order. Persisted only, never sent. */
  private lineInputs: LineInputLog[] = [];
  private vacant = false;
  /** Kind of every player who ever joined, departed humans included (their messages stay in the log). */
  private kinds = new Map<string, PlayerKind>();
  private votesByRound = new Map<number, { voter: string; target: string }[]>();
  /** Every finished vote by player id, revealed with the game over. */
  private voteHistory: { round: number; votes: Vote[]; eliminatedId: string | null }[] = [];
  /** Duel: each human's guess about the other player, first one only, recorded at the close. */
  private duelGuesses = new Map<string, { guess: 'human' | 'ai'; ts: number }>();
  private eliminationsByRound = new Map<number, { name: string; isAI: boolean }>();
  private questionsByRound = new Map<number, string>();
  private eliminationOrder: string[] = [];
  /** Lines each human flagged, by player id: never shown to anyone before the game over, then only to its author. */
  private flagsBy = new Map<string, string[]>();
  private startedAt = 0;
  /**
   * Votes of the finished round as every browser sees them: one entry per player who could vote, in seat order (never
   * in casting order), a missing vote shown as an abstention. Bots always vote by the deadline, so a missing vote or
   * the casting order would point at humans.
   */
  private revealedVotes: Vote[] = [];
  /** Who named nobody each round: explicit = chose to abstain, otherwise no vote by the end (shown as an abstention). */
  private abstainersByRound = new Map<number, { voter: string; explicit: boolean }[]>();
  /** Votes, abstentions, chat lines and reply quotes by kind of player, for the game-telemetry line. */
  private ux: Record<PlayerKind, { votes: number; abstain: number; noVote: number; lines: number; replies: number }> = {
    human: { votes: 0, abstain: 0, noVote: 0, lines: 0, replies: 0 },
    ai: { votes: 0, abstain: 0, noVote: 0, lines: 0, replies: 0 },
    inspector: { votes: 0, abstain: 0, noVote: 0, lines: 0, replies: 0 },
  };
  /** True once all humans have left: blocks every further timer, bot call and join. */
  private aborted = false;
  /** Bots are being created for a full room: no further join. */
  private starting = false;
  /** Sockets watching read-only (watchRoom): no seat, never counted for the launch, the vacancy or the votes. */
  private spectators = new Set<string>();
  /** The audience's live pick of each round, by round then spectator socket id; the last replaces the earlier. */
  private audienceVotesByRound = new Map<number, Map<string, { target: string; ts: number }>>();
  /** The aggregate of the last round whose vote closed; every browser sees it from the close on. */
  private audienceLastRound: AudienceState['lastRound'] = null;
  private table: TableOptions;
  /**
   * The question, discussion and round-end lengths of this room: a fast chosen table shortens them, every other
   * room (public, chosen, duel) keeps the standard ones. Fixed at construction: a room never changes pace mid-game.
   */
  private durations: { question: number; discussion: number; endRound: number };

  constructor(
    roomId: string,
    io: RoomEmitter,
    llmProvider: ChatProvider | ChatProvider[],
    aiCount: number = 1,
    deps: Partial<GameRoomDeps> = {},
    table: TableOptions = {}
  ) {
    this.table = table;
    this.io = io;
    this.llmProviders = Array.isArray(llmProvider) ? llmProvider : [llmProvider];
    this.deps = { ...defaultDeps, ...deps };
    this.phaseTimers = new Timers(this.deps.clock);
    this.graceTimers = new Timers(this.deps.clock);
    this.director = new BotDirector(
      {
        state: () => this.state,
        history: () => this.history(),
        postMessage: (id, text, replyToId) => this.addMessage(id, text, replyToId),
        submitAnswer: (id, text) => this.addAnswer(id, text),
        castVote: (id, target) => this.addVote(id, target),
      },
      { clock: this.deps.clock, rng: this.deps.rng, log: this.deps.log }
    );

    this.state = {
      roomId,
      phase: 'waiting',
      currentRound: 0,
      players: [],
      messages: [],
      currentQuestion: null,
      answers: [],
      votes: [],
      protectedPlayerId: null,
      discussionEndTime: null,
      questionEndTime: null,
      voteEndTime: null,
      maxPlayers: 8,
      minPlayers: 5,
      aiCount,
      eliminatedPlayerId: null,
      gameOverReason: null,
      language: 'fr',
    };
    this.durations = this.liveDurations();
    if (table.chosen) {
      this.state.aiCount = table.chosen.ais;
      this.state.maxPlayers = table.chosen.humans + table.chosen.ais;
    }
  }

  private now(): number {
    return this.deps.clock.now();
  }

  private newId(prefix: string): string {
    return `${prefix}-${this.now()}-${this.deps.rng()}`;
  }

  /**
   * Player ids reach every browser, so they must say nothing about the player: same shape for humans, AIs and
   * inspectors, no prefix, no creation time (the AIs are all created in the same millisecond at game start).
   */
  private newPlayerId(): string {
    const hex = () => Math.floor(this.deps.rng() * 0x100000000).toString(16).padStart(8, '0');
    for (;;) {
      const id = `p-${hex()}${hex()}`;
      if (!this.state.players.some((p) => p.id === id)) return id;
    }
  }

  private pickProvider(): ChatProvider {
    return this.llmProviders[Math.floor(this.deps.rng() * this.llmProviders.length)];
  }

  private freeColor(): (typeof COLORS)[number] | undefined {
    const used = this.state.players.map((p) => p.color);
    return COLORS.find((c) => !used.includes(c.hex));
  }

  // ====== PLAYER MANAGEMENT ======

  /** A public lobby may send new players here. */
  isJoinable(): boolean {
    return this.state.phase === 'waiting' && !this.aborted && !this.starting;
  }

  async addHumanPlayer(socketId: string, username: string, language?: 'fr' | 'en', consent: StyleConsent = NO_CONSENT): Promise<boolean> {
    // Human slots full (an inspector may hold the last one while its prompt loads): a room past them never starts.
    if (!this.isJoinable() || this.state.players.length >= this.state.maxPlayers - this.state.aiCount) return false;
    if (language && !this.state.players.length) this.state.language = language;
    const color = this.freeColor();
    if (!color) return false;
    // A rematch would hand the new AIs away if the humans kept the names everyone just saw revealed.
    const typed = cleanUsername(username);
    const name = this.table.freshNames || !typed ? this.deps.names.pick(this.takenNames()) : typed;

    const player: HumanPlayer = {
      type: 'human',
      id: this.newPlayerId(),
      socketId,
      username: name,
      color: color.hex,
      colorName: color.name,
      isReady: true,
      isEliminated: false,
    };
    this.state.players.push(player);
    this.kinds.set(player.id, 'human');
    this.sessions.set(player.id, { token: randomBytes(24).toString('base64url'), connected: true, disconnectedAt: 0, timer: null, gone: false });
    this.consents.set(player.id, consent);
    this.deps.names.add(name);
    this.emitState();
    await this.start();
    return true;
  }

  /** Add an AI Inspector to fill the last human slot (4 humans waiting). */
  async addInspectorPlayer(): Promise<boolean> {
    const humanCount = this.state.players.filter((p) => p.type === 'human').length;
    if (!this.isJoinable() || humanCount !== 4 || this.state.players.length >= this.state.maxPlayers) return false;
    const color = this.freeColor();
    if (!color) return false;

    const player: HumanPlayer = {
      type: 'human',
      id: this.newPlayerId(),
      socketId: '',
      username: this.deps.names.pick(this.takenNames()),
      color: color.hex,
      colorName: color.name,
      isReady: true,
      isEliminated: false,
    };
    this.state.players.push(player);
    this.kinds.set(player.id, 'inspector');
    const prompt = await this.deps.strategies.inspector();
    const provider = this.pickProvider();
    const profile = drawStyleProfile(this.deps.rng);
    profile.caseProfile = 'lower';
    this.director.addBot(
      new Bot(
        { id: player.id, name: player.username, role: 'inspector', provider, pool: this.llmProviders, profile, responseStyle: 'random', strategy: prompt },
        { llm: this.director.llmSink, speech: this.director.speechSink, rng: this.deps.rng }
      )
    );
    this.deps.log(`[GameRoom] Inspector ${player.username} uses provider: ${provider.name}`);
    this.emitState();
    await this.start();
    return true;
  }

  /** Phase lengths of the next game: the live settings (liveSettings.ts), the end-of-round screen aside. */
  private liveDurations(): { question: number; discussion: number; endRound: number } {
    const s = liveSettings();
    return this.table.chosen?.fast
      ? { question: s.fastQuestionSec * 1000, discussion: s.fastDiscussionSec * 1000, endRound: FAST_ENDROUND_MS }
      : { question: s.questionSec * 1000, discussion: s.discussionSec * 1000, endRound: ENDROUND_MS };
  }

  private async start(): Promise<void> {
    if (this.starting || this.state.players.length !== this.state.maxPlayers - this.state.aiCount) return;
    this.starting = true;
    // Live settings, read as the game starts: a change made since the room opened applies to this game.
    this.durations = this.liveDurations();
    const forcedAIs = liveSettings().ais;
    if (forcedAIs !== null) {
      const humans = this.state.maxPlayers - this.state.aiCount;
      this.state.aiCount = Math.max(1, Math.min(forcedAIs, TABLE_MAX - humans));
      this.state.maxPlayers = humans + this.state.aiCount;
    }
    await this.addAIPlayers();
    if (this.aborted) return;
    this.shufflePlayers();
    this.starting = false;
    this.startedAt = this.now();
    this.eliminationOrder = [];
    this.beginQuestion(1);
  }

  /** Names no newly drawn player may take: everyone seated, and in a rematch every name of the previous game. */
  private takenNames(): string[] {
    return [...this.state.players.map((p) => p.username), ...(this.table.freshNames?.reserved ?? [])];
  }

  private humanSeats(): number {
    return this.state.players.filter((p) => this.kinds.get(p.id) === 'human').length;
  }

  /** The earliest human still seated in a private room's lobby. */
  private hostId(): string | null {
    if (!this.table.hostLaunch) return null;
    return this.state.players.find((p) => this.kinds.get(p.id) === 'human')?.id ?? null;
  }

  /**
   * The host of a private room starts now with the humans present; the AIs added follow the table size instead of
   * filling it to 8. Refused to anyone else, below MIN_LAUNCH_HUMANS humans, and once the room no longer waits.
   */
  async launch(socketId: string): Promise<LaunchRefusal | null> {
    if (!this.table.hostLaunch) return 'not_private';
    if (!this.isJoinable()) return 'not_waiting';
    const id = this.playerIdBySocket(socketId);
    if (!id || id !== this.hostId()) return 'not_host';
    if (this.humanSeats() < MIN_LAUNCH_HUMANS) return 'too_few';
    this.state.aiCount = this.launchAIs();
    this.state.maxPlayers = this.state.players.length + this.state.aiCount;
    await this.start();
    return null;
  }

  /** AIs a launch adds now: the chosen table's, or the scale's for the humans seated. */
  private launchAIs(): number {
    return this.table.chosen?.ais ?? (this.table.aiCountFor ?? aiCountFor)(this.state.players.length);
  }

  /** The table set on the home page, carried into the rematch. */
  tableChoice(): TableChoice | null {
    return this.table.chosen ?? null;
  }

  /** A human's home-screen answer, for a rematch joined from a socket that took the seat back (never sent). */
  consentOf(playerId: string): StyleConsent {
    return this.consents.get(playerId) ?? NO_CONSENT;
  }

  /** Secret of a human's seat, for their own client only (joinSuccess); never in the game state. */
  sessionToken(playerId: string): string | null {
    return this.sessions.get(playerId)?.token ?? null;
  }

  /** The seat a socket plays for. A socket replaced by a resume, or of a player who left, plays for nobody. */
  playerIdBySocket(socketId: string): string | null {
    if (!socketId) return null;
    const player = this.state.players.find((p) => p.type === 'human' && p.socketId === socketId);
    const session = player ? this.sessions.get(player.id) : undefined;
    return player && session && !session.gone ? player.id : null;
  }

  /**
   * A human's socket dropped. Nothing public changes: an AI never disconnects, so the seat stays exactly as it was
   * while the player may come back (LOBBY_GRACE_MS in the lobby, RECONNECT_GRACE_MS mid-game).
   */
  disconnect(socketId: string): void {
    const id = this.playerIdBySocket(socketId);
    const session = id ? this.sessions.get(id) : undefined;
    if (!id || !session || !session.connected) return;
    session.connected = false;
    session.disconnectedAt = this.now();
    // Nothing waits for anyone once the game is over or aborted; after the game over the player may still resume.
    if (this.state.phase === 'gameover' || this.aborted) {
      this.notifyIfVacant();
      return;
    }
    const inLobby = this.state.phase === 'waiting' && !this.starting;
    session.timer = this.graceTimers.after(inLobby ? LOBBY_GRACE_MS : RECONNECT_GRACE_MS, () => this.graceCheck(id));
  }

  /** Back to home on purpose: the lobby frees the seat now, a game keeps it as a silent one. */
  leave(socketId: string): void {
    const id = this.playerIdBySocket(socketId);
    if (!id) return;
    if (this.state.phase === 'waiting' && !this.starting) this.removeFromLobby(id);
    else this.markGone(id);
    this.notifyIfVacant();
  }

  /**
   * A client back with its token takes its seat on a new socket and plays on. Refused for a token of another room,
   * once the grace is over, after the player left, or in an aborted room. Nothing is broadcast.
   */
  resume(socketId: string, token: string): { playerId: string; previousSocketId: string } | null {
    if (!socketId || typeof token !== 'string' || !token || this.aborted) return null;
    for (const [id, session] of this.sessions) {
      if (session.gone || !sameSecret(session.token, token)) continue;
      const player = this.state.players.find((p): p is HumanPlayer => p.id === id && p.type === 'human');
      if (!player) return null;
      const previousSocketId = player.socketId;
      player.socketId = socketId;
      this.graceTimers.cancel(session.timer);
      session.timer = null;
      session.connected = true;
      return { playerId: id, previousSocketId };
    }
    return null;
  }

  /** Connected, or disconnected and still within their grace. */
  private present(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session && (session.connected || session.timer !== null);
  }

  /** Some human is connected or may still come back; once false the server can forget the room. */
  hasLiveHuman(): boolean {
    return [...this.sessions.keys()].some((id) => this.present(id));
  }

  private graceCheck(id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.connected) return;
    session.timer = null;
    if (this.state.phase === 'waiting' && !this.starting && !this.aborted) {
      this.removeFromLobby(id);
      this.notifyIfVacant();
      return;
    }
    // Dropped in the lobby, but the game started meanwhile: the mid-game grace applies.
    const left = session.disconnectedAt + RECONNECT_GRACE_MS - this.now();
    if (left > 0 && !this.aborted) {
      session.timer = this.graceTimers.after(left, () => this.graceCheck(id));
      return;
    }
    this.markGone(id);
    this.notifyIfVacant();
  }

  private removeFromLobby(id: string): void {
    this.graceTimers.cancel(this.sessions.get(id)?.timer);
    this.sessions.delete(id);
    this.state.players = this.state.players.filter((p) => p.id !== id);
    this.emitState();
  }

  /** The seat stays, silent like a taciturn AI: still a vote target, no longer awaited, never resumed. */
  private markGone(id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.gone) return;
    this.graceTimers.cancel(session.timer);
    session.timer = null;
    session.connected = false;
    session.gone = true;
    if (this.abortIfNoLiveHuman()) return;
    this.tryEndVotingEarly();
  }

  /** A game where no real human still plays (connected or in grace; inspectors are bots) stops instead of burning model calls. */
  private abortIfNoLiveHuman(): boolean {
    const inProgress = this.starting || !['waiting', 'gameover'].includes(this.state.phase);
    if (!inProgress || this.aborted) return false;
    if (this.state.players.some((p) => !p.isEliminated && this.present(p.id))) return false;
    void this.abortGame();
    return true;
  }

  private notifyIfVacant(): void {
    if (this.vacant || this.hasLiveHuman()) return;
    this.vacant = true;
    this.deps.onVacant();
  }

  /** The server is stopping (a redeploy): a game in play ends as aborted, written before the process exits. */
  shutdown(): Promise<void> {
    if (this.state.phase === 'waiting' || this.state.phase === 'gameover') return Promise.resolve();
    return this.abortGame();
  }

  private abortGame(): Promise<void> {
    if (this.aborted) return Promise.resolve();
    this.aborted = true;
    this.deps.log(`[GameRoom ${this.state.roomId}] No human connected or in grace — aborting game.`);
    this.stopTimersAndBots();
    // A game that reached its first question is kept, marked aborted: its lines are what the logs are for.
    const saved = this.state.currentRound >= 1 ? this.persistGameLog('aborted') : Promise.resolve();
    this.logTelemetry('aborted');
    // Back to waiting so the frontend shows the waiting screen.
    this.state.phase = 'waiting';
    this.emitState();
    this.notifyIfVacant();
    return saved;
  }

  private async addAIPlayers(): Promise<void> {
    const usedPersonaNames = new Set<string>();
    const cast = drawCast(this.state.aiCount, this.deps.rng);
    for (const [i, personality] of this.generateAIPersonalities(cast).entries()) {
      const color = this.freeColor();
      if (!color) return;
      const player: AIPlayerData = {
        type: 'ai',
        id: this.newPlayerId(),
        username: personality.name,
        color: color.hex,
        colorName: color.name,
        isReady: true,
        isEliminated: false,
        personality,
      };
      this.state.players.push(player);
      this.kinds.set(player.id, 'ai');

      const strategy = await this.deps.strategies.aiPlayer(personality.name);
      // Style reference: a real player of the game's language, never the same one for two AIs.
      const persona = await this.deps.persistence.getRandomHumanProfile({ language: this.state.language ?? 'fr', exclude: [...usedPersonaNames] });
      if (persona) usedPersonaNames.add(persona.username);

      const provider = this.pickProvider();
      const profile = cast[i].profile;
      this.director.addBot(
        new Bot(
          {
            id: player.id,
            name: player.username,
            role: 'ai',
            provider,
            pool: this.llmProviders,
            profile,
            responseStyle: personality.responseStyle,
            strategy: strategy.content,
            strategyName: strategy.name,
            personality: personality.systemPrompt,
            persona: persona ?? null,
            conversationRole: cast[i].conversationRole,
          },
          { llm: this.director.llmSink, speech: this.director.speechSink, rng: this.deps.rng }
        )
      );
      this.deps.log(
        `[GameRoom] AI ${personality.name} uses provider: ${provider.name}, style ${personality.responseStyle}, role ${cast[i].conversationRole}, case ${profile.caseProfile}` +
          (persona ? `, persona ${persona.username}` : '')
      );
    }
  }

  private shuffle<T>(items: T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.deps.rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /** The AIs are not always in the same seats nor the same colors. */
  private shufflePlayers(): void {
    this.state.players = this.shuffle(this.state.players);
    const colors = this.shuffle(COLORS);
    this.state.players.forEach((p, idx) => {
      const c = colors[idx % colors.length];
      p.color = c.hex;
      p.colorName = c.name;
    });
  }

  private generateAIPersonalities(cast: CastMember[]): AIPersonality[] {
    const used = this.takenNames();
    const templates = templatesFor(PERSONALITY_TEMPLATES, cast, this.deps.rng);
    const result: AIPersonality[] = [];
    for (let i = 0; i < cast.length; i++) {
      const name = this.deps.names.pick(used);
      used.push(name);
      this.deps.names.add(name);
      const t = templates[i];
      result.push({ name, traits: t.traits, systemPrompt: t.systemPrompt.replace(/\{name\}/g, name), responseStyle: t.responseStyle, suspicionLevel: t.suspicionLevel });
    }
    return result;
  }

  // ====== GAME FLOW ======

  private schedulePhase(ms: number, next: () => void): void {
    this.phaseTimers.cancel(this.phaseTimer);
    this.phaseTimer = this.phaseTimers.after(ms, () => {
      this.phaseTimer = null;
      next();
    });
  }

  private beginQuestion(round: number): void {
    this.state.phase = 'question';
    this.state.currentRound = round;
    this.state.currentQuestion = this.getRandomQuestion();
    this.questionsByRound.set(round, this.state.currentQuestion ?? '');
    this.state.answers = [];
    this.state.votes = [];
    this.revealedVotes = [];
    this.state.endRoundEndTime = null;
    this.state.questionEndTime = this.now() + this.durations.question;
    this.emitState();
    // The format (language, timings) reaches the bots with the question: round 1 of an English game used to be
    // prompted in French because the format was set after the first answers were requested.
    this.director.startQuestion(this.getGameFormat());
    this.schedulePhase(this.durations.question, () => this.startDiscussion());
  }

  getGameFormat(): GameFormat {
    return {
      maxPlayers: this.state.maxPlayers,
      humanCount: this.state.maxPlayers - this.state.aiCount,
      aiCount: this.state.aiCount,
      questionSec: this.durations.question / 1000,
      discussionSec: this.durations.discussion / 1000,
      voteSec: VOTE_PHASE_MS / 1000,
      maxRounds: MAX_ROUNDS,
      language: this.state.language ?? 'fr',
    };
  }

  private startDiscussion(): void {
    if (this.aborted || this.state.phase !== 'question') return;
    this.state.phase = 'discussion';
    this.state.discussionEndTime = this.now() + this.durations.discussion;
    this.emitState();
    this.director.startDiscussion();
    this.schedulePhase(this.durations.discussion, () => this.startVoting());
  }

  private startVoting(): void {
    if (this.aborted || this.state.phase !== 'discussion') return;
    this.state.phase = 'voting';
    this.state.voteEndTime = this.now() + VOTE_PHASE_MS;
    // Votes cast during the discussion are kept.
    this.emitState();
    // In a duel nobody is voted out: humans send a guess (duelGuess) about the other, and the AI guesses nothing.
    if (!this.table.duel) this.director.startVoting();
    this.schedulePhase(VOTE_PHASE_MS, () => this.processVotes());
  }

  private processVotes(): void {
    if (this.aborted || this.state.phase !== 'voting') return;
    if (this.table.duel) {
      this.closeDuel();
      return;
    }
    this.director.stop();
    this.revealedVotes = this.revealVotes();
    const voteCounts = new Map<string, number>();
    for (const vote of this.state.votes) if (vote.targetId) voteCounts.set(vote.targetId, (voteCounts.get(vote.targetId) ?? 0) + 1);

    // Most votes is eliminated; a tie eliminates nobody.
    let eliminatedId = '';
    if (voteCounts.size > 0) {
      const maxVotes = Math.max(...voteCounts.values());
      const top = [...voteCounts.entries()].filter(([, c]) => c === maxVotes).map(([id]) => id);
      if (top.length === 1) eliminatedId = top[0];
    }

    // A random survivor (not the eliminated) is protected next round, only while more than 4 players remain.
    const survivors = this.state.players.filter((p) => !p.isEliminated && p.id !== eliminatedId);
    this.state.protectedPlayerId = survivors.length > 4 ? survivors[Math.floor(this.deps.rng() * survivors.length)].id : null;

    const eliminated = this.state.players.find((p) => p.id === eliminatedId);
    if (eliminated) eliminated.isEliminated = true;
    this.state.eliminatedPlayerId = eliminatedId || null;
    this.state.eliminatedPlayerIsAI = eliminated ? eliminated.type !== 'human' : null;

    this.votesByRound.set(
      this.state.currentRound,
      this.state.votes.flatMap((v) => (v.targetId ? [{ voter: this.nameOf(v.voterId), target: this.nameOf(v.targetId) }] : []))
    );
    const cast = new Set(this.state.votes.map((v) => v.voterId));
    this.abstainersByRound.set(
      this.state.currentRound,
      this.revealedVotes.filter((v) => !v.targetId).map((v) => ({ voter: this.nameOf(v.voterId), explicit: cast.has(v.voterId) }))
    );
    this.voteHistory.push({ round: this.state.currentRound, votes: [...this.revealedVotes], eliminatedId: eliminatedId || null });
    if (eliminated) {
      this.eliminationsByRound.set(this.state.currentRound, { name: eliminated.username, isAI: eliminated.type !== 'human' });
      this.eliminationOrder.push(eliminated.id);
    }

    // The audience's opinion becomes public with the round's close: never during the vote it belongs to.
    const audienceVotes = this.audienceVotesByRound.get(this.state.currentRound);
    if (audienceVotes && audienceVotes.size > 0) {
      const counts: Record<string, number> = {};
      for (const p of this.state.players) {
        let n = 0;
        for (const vote of audienceVotes.values()) if (vote.target === p.id) n++;
        if (n > 0) counts[p.id] = n;
      }
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      this.audienceLastRound = { round: this.state.currentRound, counts, total };
    }

    this.state.phase = 'endround';
    this.state.voteEndTime = null;
    this.state.endRoundEndTime = this.now() + this.durations.endRound;
    this.emitState();
    this.schedulePhase(this.durations.endRound, () => this.nextRound());
  }

  /**
   * End of the one duel round: straight to the game over, where each side sees what the other really was and
   * whether the guess matched. No elimination, no round end, no next round, no review score (no votes).
   */
  private closeDuel(): void {
    this.director.stop();
    this.state.gameOverReason = 'duel';
    this.state.phase = 'gameover';
    this.state.voteEndTime = null;
    this.stopTimersAndBots();
    this.emitState();
    this.persistGameLog('duel');
    this.logTelemetry('duel');
  }

  private nextRound(): void {
    if (this.aborted || this.state.phase !== 'endround') return;
    const active = this.state.players.filter((p) => !p.isEliminated);
    const remainingAI = active.filter((p) => p.type === 'ai').length;
    // Inspectors are bots: they do not keep the game alive once they are the only "humans" left.
    const remainingHumans = active.filter((p) => this.kinds.get(p.id) === 'human').length;

    if (remainingAI === 0 || remainingHumans === 0 || active.length <= 2 || this.state.currentRound >= MAX_ROUNDS) {
      this.endGame(remainingAI, remainingHumans);
      return;
    }
    // The vote may have just eliminated the last human still playing.
    if (this.abortIfNoLiveHuman()) return;

    this.state.eliminatedPlayerId = null;
    if (!this.state.answersByRound) this.state.answersByRound = {};
    this.state.answersByRound[this.state.currentRound] = [...this.state.answers];
    // protectedPlayerId persists through the next vote: the immunity drawn in processVotes() is honoured there.
    this.beginQuestion(this.state.currentRound + 1);
  }

  private stopTimersAndBots(): void {
    this.phaseTimers.clearAll();
    this.phaseTimer = null;
    this.graceTimers.clearAll();
    for (const session of this.sessions.values()) session.timer = null;
    this.director.dispose();
  }

  private endGame(remainingAI: number, remainingHumans: number): void {
    this.state.gameOverReason = remainingAI === 0 ? 'humans_win' : remainingHumans === 0 ? 'ai_win' : 'draw';
    this.state.phase = 'gameover';
    this.state.eliminatedPlayerId = null;
    this.state.endRoundEndTime = null;
    // The game is over: a player still away may come back to see the end, but nothing waits for anyone any more.
    this.stopTimersAndBots();
    this.emitState();
    this.emitReviews();
    this.persistGameLog();
    this.logTelemetry(this.state.gameOverReason);
  }

  /** Finished rounds as humans saw them between rounds (the current round is not included). */
  private history(): RoundRecord[] {
    const out: RoundRecord[] = [];
    for (let rd = 1; rd < this.state.currentRound; rd++) {
      out.push({
        round: rd,
        question: this.questionsByRound.get(rd) ?? '',
        answers: this.state.answersByRound?.[rd] ?? [],
        votes: [...(this.votesByRound.get(rd) ?? []), ...(this.abstainersByRound.get(rd) ?? []).map((a) => ({ voter: a.voter, target: 'nobody (abstained)' }))],
        eliminated: this.eliminationsByRound.get(rd) ?? null,
      });
    }
    return out;
  }

  private persistGameLog(result: GameLogData['result'] = this.state.gameOverReason ?? 'draw'): Promise<void> {
    try {
      const kindOf = (id: string): PlayerKind => this.kinds.get(id) ?? 'human';
      // Inspectors were persisted as humans, so their lines fed the human style profiles that AIs imitate.
      const cast = this.director.castParams();
      const players: PlayerLog[] = this.state.players.map((p) => {
        let eliminatedRound: number | undefined;
        for (const [round, info] of this.eliminationsByRound) {
          if (info.name === p.username) {
            eliminatedRound = round;
            break;
          }
        }
        const entry: PlayerLog = { id: p.id, name: p.username, type: kindOf(p.id), eliminated: p.isEliminated };
        if (eliminatedRound !== undefined) entry.eliminatedRound = eliminatedRound;
        if (entry.type === 'human') {
          entry.consent = this.consents.get(p.id) ?? NO_CONSENT;
          entry.pttClips = this.pttClips.get(p.id) ?? 0;
        }
        // "strategy@Provider" in the existing column: per-provider elimination rates without a schema change
        // (read back by src/history/reader.ts readStrategy).
        const bot = this.director.bots().find((b) => b.id === p.id);
        if (bot) entry.strategy = `${bot.spec.strategyName ?? kindOf(p.id)}@${bot.providerName}`;
        if (bot) entry.params = cast[p.id];
        return entry;
      });

      const answersByRound: Record<number, QuestionAnswer[]> = { ...(this.state.answersByRound ?? {}), [this.state.currentRound]: this.state.answers };
      const rounds: RoundLog[] = [];
      for (let rd = 1; rd <= this.state.currentRound; rd++) {
        rounds.push({
          round: rd,
          question: this.questionsByRound.get(rd) ?? '',
          answers: (answersByRound[rd] ?? []).map((a) => ({ player: a.playerName, type: kindOf(a.playerId), answer: a.answer })),
          votes: this.votesByRound.get(rd) ?? [],
          abstentions: this.abstainersByRound.get(rd) ?? [],
          reasons: [...this.voteReasons.values()].filter((v) => v.round === rd).map(({ voter, reason }) => ({ voter, reason })),
          eliminated: this.eliminationsByRound.get(rd) ?? null,
        });
      }

      // A human who left mid-game is no longer in players: their lines used to be logged as 'ai'.
      const messages: MessageLog[] = this.state.messages
        .filter((m) => m.playerId !== 'system')
        .map((m) => ({ id: m.id, round: m.round, player: m.playerName, type: kindOf(m.playerId), content: m.content, timestamp: m.timestamp, ...(m.replyToId ? { replyToId: m.replyToId } : {}) }));

      const audienceVotes: NonNullable<GameLogData['audienceVotes']> = [];
      for (const [round, votes] of this.audienceVotesByRound) {
        for (const [spectator, vote] of votes) {
          audienceVotes.push({ round, spectator, target: this.nameOf(vote.target), timestamp: vote.ts });
        }
      }

      const data: GameLogData = {
        gameId: this.gameId(),
        date: new Date(this.now()).toISOString(),
        language: this.state.language ?? 'fr',
        result,
        players,
        rounds,
        messages,
        voice: { ...this.deps.voice },
        lineInputs: [...this.lineInputs],
        audienceVotes,
        ...(this.table.duel ? { duelGuesses: this.duelGuessLog() } : {}),
        settings: {
          version: VERSION,
          llmPool: this.llmProviders.map((p) => p.name),
          aiCount: this.state.aiCount,
          maxPlayers: this.state.maxPlayers,
          table: this.table.chosen ?? null,
          hostLaunch: !!this.table.hostLaunch,
          duel: !!this.table.duel,
          rematch: !!this.table.freshNames?.reserved.length,
          durationsMs: { ...this.durations },
          rounds: this.state.currentRound,
        },
        telemetry: { ...this.director.telemetry(), roundUx: this.roundUxTelemetry() },
        ...this.director.trace(),
      };
      const saved = this.deps.persistence.saveGameLog(data);
      // An aborted game says nothing of who won: the human profiles stay as they were.
      if (result !== 'aborted') void this.deps.persistence.updateHumanProfiles(data);
      return saved;
    } catch (err) {
      console.error('[GameRoom] persistGameLog error:', err);
      return Promise.resolve();
    }
  }

  /** One JSON line per game: LLM health per provider and bot events by kind (`railway logs | grep game-telemetry`). */
  private logTelemetry(result: string): void {
    this.deps.log(`[game-telemetry] ${JSON.stringify({ room: this.state.roomId, result, rounds: this.state.currentRound, ...this.director.telemetry(), roundUx: this.roundUxTelemetry() })}`);
  }

  // ====== ACTIONS ======

  /**
   * Returns true when the message was posted. Single exit to the chat for humans and bots alike. A reply-to that
   * names no earlier message of this room is dropped, the line itself is still posted. `input` (humans only) is kept
   * for analysis and changes nothing in what is posted.
   */
  addMessage(playerId: string, content: string, replyToId?: unknown, input?: LineInput): boolean {
    if (this.aborted || this.state.phase !== 'discussion' || typeof content !== 'string') return false;
    const player = this.state.players.find((p) => p.id === playerId);
    if (!player || player.isEliminated) return false;

    if (this.director.isBot(playerId)) {
      // Last net before the chat: whatever path produced the text, a list, a JSON fragment or an AI admission never
      // reaches the players.
      const net = checkMessage(content, { channel: 'discussion', caseProfile: 'raw', dropFinalPeriodProb: 0, ownRecent: [], otherAIRecent: [] });
      if (!net.ok && (net.reason === 'structure' || net.reason === 'json_leak' || net.reason === 'ai_admission' || net.reason === 'empty')) {
        this.director.logEvent(player.username, 'post_drop', net.reason, content.slice(0, 160));
        return false;
      }
      const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
      const norm = normalize(content);
      const recentOwn = this.state.messages.filter((m) => m.playerId === playerId).slice(-5);
      const otherBots = this.state.messages.filter((m) => m.playerId !== playerId && this.director.isBot(m.playerId)).slice(-20);
      if (recentOwn.some((m) => normalize(m.content) === norm) || otherBots.some((m) => normalize(m.content) === norm)) {
        this.director.logEvent(player.username, 'post_drop', 'exact_duplicate', content.slice(0, 160));
        return false;
      }
    }

    const quoted = this.quotableMessage(replyToId);
    const message: GameMessage = {
      id: this.newId('msg'),
      playerId,
      playerName: player.username,
      content,
      timestamp: this.now(),
      phase: this.state.phase,
      round: this.state.currentRound,
      ...(quoted ? { replyToId: quoted.id } : {}),
    };
    this.state.messages.push(message);
    this.emitState();

    const kind = this.kinds.get(playerId);
    if (kind) {
      this.ux[kind].lines++;
      if (quoted) this.ux[kind].replies++;
    }
    if (kind === 'human' && input) {
      if (input.via === 'voice') this.pttClips.set(playerId, (this.pttClips.get(playerId) ?? 0) + 1);
      const typingMs = input.via === 'typed' ? input.typingMs ?? null : null;
      this.lineInputs.push({
        round: message.round,
        player: message.playerName,
        timestamp: message.timestamp,
        via: input.via,
        pasted: input.via === 'typed' && input.pasted === true,
        typingMs,
        chars: charCount(content),
        msPerChar: msPerChar(typingMs, content),
      });
    }
    if (kind !== 'ai') this.director.onPlayerMessage(message, kind === 'human');
    return true;
  }

  addAnswer(playerId: string, answer: string): void {
    if (this.aborted || this.state.phase !== 'question' || typeof answer !== 'string') return;
    const player = this.state.players.find((p) => p.id === playerId);
    if (!player || player.isEliminated) return;
    this.state.answers = this.state.answers.filter((a) => a.playerId !== playerId);
    this.state.answers.push({ playerId, playerName: player.username, answer, timestamp: this.now() });
    // No broadcast: a state sent now would say that someone answered at this instant. The author gets answerOf.

    // Everyone answered: discussion starts now, or at QUESTION_MIN_MS if that is later. A bot that skips keeps the
    // phase open like a silent human would, otherwise an early close with one missing answer would point at a bot.
    const answered = new Set(this.state.answers.map((a) => a.playerId));
    if (this.state.players.filter((p) => !p.isEliminated).every((p) => answered.has(p.id))) {
      const questionStart = (this.state.questionEndTime ?? this.now()) - this.durations.question;
      this.schedulePhase(Math.max(0, questionStart + QUESTION_MIN_MS - this.now()), () => this.startDiscussion());
    }
  }

  /**
   * targetId null: an abstention, which counts as a vote rendered (the vote may close early) and eliminates nobody.
   * Nothing says who voted before the round end: no system line, only an anonymous count in the state.
   */
  addVote(voterId: string, targetId: string | null): void {
    if (this.aborted || this.state.phase !== 'voting') return;
    // A duel has no vote on a player: only duelGuess exists, or a vote count would show on every screen.
    if (this.table.duel) return;
    if (voterId === targetId || this.state.votes.some((v) => v.voterId === voterId)) return;
    if (targetId !== null) {
      const target = this.state.players.find((p) => p.id === targetId && !p.isEliminated);
      if (!target || targetId === this.state.protectedPlayerId) return;
    }
    const voter = this.state.players.find((p) => p.id === voterId);
    if (!voter || voter.isEliminated) return;

    this.state.votes.push({ voterId, targetId });
    this.emitState();
    this.tryEndVotingEarly();
  }

  /**
   * Why a human voted for someone, picked after sending the vote: their own vote of this round only, while the vote
   * is open or its result on screen. Nothing is emitted and nobody sees it; the last pick counts.
   */
  setVoteReason(playerId: string, reason: VoteReason): boolean {
    if (this.aborted || (this.state.phase !== 'voting' && this.state.phase !== 'endround')) return false;
    if (this.table.duel) return false;
    if (this.kinds.get(playerId) !== 'human') return false;
    if (!this.state.votes.find((v) => v.voterId === playerId)?.targetId) return false;
    const round = this.state.currentRound;
    this.voteReasons.set(`${round}|${playerId}`, { round, voter: this.nameOf(playerId), reason });
    return true;
  }

  /** A human's note on the game, at the game over only: written at once, never emitted, at most FEEDBACK_MAX_SENDS. */
  setGameFeedback(playerId: string, feedback: GameFeedback): boolean {
    if (this.state.phase !== 'gameover' || this.kinds.get(playerId) !== 'human') return false;
    const sends = this.feedbackSends.get(playerId) ?? 0;
    if (sends >= FEEDBACK_MAX_SENDS) return false;
    this.feedbackSends.set(playerId, sends + 1);
    void this.deps.persistence.saveGameFeedback(this.gameId(), this.nameOf(playerId), feedback);
    return true;
  }

  /** This player's own answer of the round, for their client only (never broadcast before the question ends). */
  answerOf(playerId: string): { round: number; answer: string } | null {
    const own = this.state.answers.find((a) => a.playerId === playerId);
    return own ? { round: this.state.currentRound, answer: own.answer } : null;
  }

  /** Answers as browsers see them once the question is over: in seat order, without the time each one came in. */
  private shownAnswers(answers: QuestionAnswer[]): Omit<QuestionAnswer, 'timestamp'>[] {
    const byPlayer = new Map(answers.map((a) => [a.playerId, a]));
    return this.state.players.flatMap((p) => {
      const a = byPlayer.get(p.id);
      return a ? [{ playerId: a.playerId, playerName: a.playerName, answer: a.answer }] : [];
    });
  }

  /** This player's own vote of the round, for their client only (never broadcast before the round end). */
  voteOf(playerId: string): { round: number; targetId: string | null } | null {
    const vote = this.state.votes.find((v) => v.voterId === playerId);
    return vote ? { round: this.state.currentRound, targetId: vote.targetId } : null;
  }

  /**
   * A duel human's guess about the other player, while the guess phase is open. One guess: the phase never
   * closes on both having answered, so a later change would tell the opponent nothing — but the first one is
   * the recorded one, like a vote. Returns false outside the phase, outside a duel, or for a bot.
   */
  addDuelGuess(playerId: string, guess: 'human' | 'ai'): boolean {
    if (this.aborted || !this.table.duel || this.state.phase !== 'voting') return false;
    if (this.kinds.get(playerId) !== 'human') return false;
    if (this.duelGuesses.has(playerId)) return false;
    if (!this.state.players.some((p) => p.id === playerId)) return false;
    this.duelGuesses.set(playerId, { guess, ts: this.now() });
    return true;
  }

  /** This player's own duel guess, for their client only; nobody ever sees the other's before the game over. */
  duelGuessOf(playerId: string): { guess: 'human' | 'ai' } | null {
    const own = this.duelGuesses.get(playerId);
    return own ? { guess: own.guess } : null;
  }

  /** True while a duel table: the queue, the server and the client branch on it. */
  isDuel(): boolean {
    return !!this.table.duel;
  }

  /** Each player's guess, the truth about their opponent and whether it matched, written at the close only. */
  private duelGuessLog(): DuelGuessLog[] {
    const truthOf = (id: string): 'human' | 'ai' => {
      const other = this.state.players.find((p) => p.id !== id);
      return other && other.type !== 'human' ? 'ai' : 'human';
    };
    return this.state.players.map((p) => {
      const guess = this.duelGuesses.get(p.id);
      const truth = truthOf(p.id);
      return {
        player: p.username,
        guess: guess?.guess ?? null,
        truth,
        correct: guess ? guess.guess === truth : null,
        ts: guess?.ts ?? this.now(),
      };
    });
  }

  private revealVotes(): Vote[] {
    const cast = new Map(this.state.votes.map((v) => [v.voterId, v.targetId]));
    const out: Vote[] = [];
    for (const p of this.state.players) {
      if (p.isEliminated) continue;
      const kind = this.kinds.get(p.id);
      const targetId = cast.has(p.id) ? cast.get(p.id)! : null;
      if (kind) this.ux[kind][!cast.has(p.id) ? 'noVote' : targetId ? 'votes' : 'abstain']++;
      out.push({ voterId: p.id, targetId });
    }
    return out;
  }

  /** A message of this room a new line may quote: an existing player line, never a system line. */
  private quotableMessage(id: unknown): GameMessage | null {
    if (typeof id !== 'string' || !id) return null;
    return this.state.messages.find((m) => m.id === id && m.playerId !== 'system') ?? null;
  }

  /** Observed rates on both sides and the bots' target rates, to recalibrate the bots on real games. */
  private roundUxTelemetry(): Record<string, unknown> {
    return {
      ...this.ux,
      botTargets: { abstain: BOT_ABSTAIN_PROB, replyDirect: REPLY_QUOTE_DIRECT_PROB, replyNaming: REPLY_QUOTE_NAMING_PROB, replyOther: REPLY_QUOTE_OTHER_PROB },
    };
  }

  private tryEndVotingEarly(): void {
    if (this.state.phase !== 'voting') return;
    // A duel's guess phase always runs its full length: closing once both guessed would prove the opponent
    // is human, since an AI never guesses.
    if (this.table.duel) return;
    const active = this.state.players.filter((p) => !p.isEliminated);
    const voted = new Set(this.state.votes.map((v) => v.voterId));
    const missing = active.filter((p) => !voted.has(p.id));
    if (active.length > 0 && missing.length === 0) {
      this.schedulePhase(0, () => this.processVotes());
    } else if (missing.length > 0 && missing.every((p) => this.sessions.get(p.id)?.gone === true)) {
      const voteStart = (this.state.voteEndTime ?? this.now()) - VOTE_PHASE_MS;
      this.schedulePhase(voteStart + LOST_VOTE_CLOSE_MS - this.now(), () => this.processVotes());
    }
  }

  flagMessage(playerId: string, messageId: string, reason?: string): void {
    const player = this.state.players.find((p) => p.id === playerId);
    if (!player || player.type !== 'human' || player.isEliminated) return;
    const message = this.state.messages.find((m) => m.id === messageId);
    if (!message || message.playerId === playerId || message.playerId === 'system') return;
    const own = this.flagsBy.get(playerId) ?? [];
    if (own.includes(messageId)) return;
    this.flagsBy.set(playerId, [...own, messageId]);
    void this.deps.persistence.saveMessageFlag(this.gameId(), messageId, player.username, message.round, reason);
  }

  // ====== AUDIENCE (read-only spectators) ======

  /**
   * A socket joins the room channel as a spectator: counted for everyone (audience.watching), handed the current
   * state. No seat, no session: the room stays vacant without a human no matter how many watch.
   */
  addWatcher(socketId: string): void {
    if (!socketId || this.spectators.has(socketId)) return;
    this.spectators.add(socketId);
    this.emitState();
  }

  /** Gone (socket closed): the count falls back for every browser. */
  removeWatcher(socketId: string): void {
    if (!this.spectators.delete(socketId)) return;
    this.emitState();
  }

  watcherCount(): number {
    return this.spectators.size;
  }

  /**
   * A spectator's pick of the round: voting phase only, from a watcher, on a player still in; the last replaces.
   * It never touches the players' vote — the aggregate is built when the round's vote closes, shown only from then.
   */
  addAudienceVote(socketId: string, targetId: string): boolean {
    if (this.aborted || this.state.phase !== 'voting' || !this.spectators.has(socketId)) return false;
    if (!this.state.players.some((p) => p.id === targetId && !p.isEliminated)) return false;
    let votes = this.audienceVotesByRound.get(this.state.currentRound);
    if (!votes) {
      votes = new Map();
      this.audienceVotesByRound.set(this.state.currentRound, votes);
    }
    votes.set(socketId, { target: targetId, ts: this.now() });
    return true;
  }

  /** The audience field of every state, lobby ones included. */
  private audienceField(): AudienceState {
    return { watching: this.spectators.size, lastRound: this.audienceLastRound };
  }

  /** The waiting room as a spectator sees it: every seat hidden, the same as publicState() without a socket. */
  private watcherState(): Record<string, unknown> {
    return this.lobbyState(null);
  }

  // ====== UTILS ======

  private nameOf(id: string): string {
    return this.state.players.find((p) => p.id === id)?.username ?? id;
  }

  private getRandomQuestion(): string {
    const asked = [...this.questionsByRound.values()];
    const q = drawQuestion(this.state.language === 'en' ? 'en' : 'fr', asked, this.deps.rng, this.deps.recentQuestions?.list() ?? []);
    this.deps.recentQuestions?.note(q);
    return q;
  }

  private emitState(): void {
    if (this.inLobby()) {
      for (const p of this.state.players) {
        if (p.type === 'human' && p.socketId) this.io.to(p.socketId).emit('gameState', this.lobbyState(p.id));
      }
      // The lobby state is per-socket: a spectator gets the same waiting state with every seat hidden.
      for (const s of this.spectators) this.io.to(s).emit('gameState', this.watcherState());
      return;
    }
    this.io.to(this.state.roomId).emit('gameState', this.sanitizeState());
  }

  /**
   * What the browser of this socket was last sent, for a client that just joined or took its seat back. Mid-game every
   * browser gets the same state; in the lobby each one gets its own.
   */
  publicState(socketId?: string): Record<string, unknown> {
    if (this.inLobby()) return this.lobbyState(socketId ? this.playerIdBySocket(socketId) : null);
    return this.sanitizeState();
  }

  /** Before the game starts only humans sit here: anyone listed now would be known human once the AIs join. */
  private inLobby(): boolean {
    return this.state.phase === 'waiting' && !this.aborted;
  }

  /** The lobby as one human sees it: their own seat, how many other seats are taken, whether they may launch. */
  private lobbyState(viewerId: string | null): Record<string, unknown> {
    const out = this.sanitizeState();
    out.players = (out.players as { id: string }[]).map((p) => (p.id === viewerId ? p : { ...HIDDEN_SEAT }));
    const host = viewerId !== null && viewerId === this.hostId();
    out.lobby = {
      private: !!this.table.hostLaunch,
      host,
      launchFrom: this.table.hostLaunch ? MIN_LAUNCH_HUMANS : null,
      launchAIs: this.table.hostLaunch ? this.launchAIs() : null,
      // A duel's seats would tell how many AIs it holds: the client only learns that it is a duel.
      table: this.table.duel ? null : this.table.chosen ?? null,
      duel: !!this.table.duel,
      canLaunch: host && this.isJoinable() && this.humanSeats() >= MIN_LAUNCH_HUMANS,
      freshName: !!this.table.freshNames,
      rematch: !!this.table.freshNames?.reserved.length,
    };
    return out;
  }

  /** Who each player was, and the model behind each bot (inspectors are bots on the humans' side). Game over only. */
  private revealOf(id: string): { isAI: boolean; model?: string } {
    const bot = this.director.bots().find((b) => b.id === id);
    return bot ? { isAI: true, model: modelLabel(bot.providerName) } : { isAI: false };
  }

  /**
   * The id a game is stored under: its room and its start, since a private code is typed again by the same group and
   * would otherwise merge their games (and keep the first answer of a player who later refused to be an example).
   */
  private gameId(): string {
    return `${this.state.roomId}-${this.startedAt}`;
  }

  /** What this human gets at the game over, for their client only; null before it, and for any other seat. */
  reviewOf(playerId: string): PlayerReview | null {
    if (this.state.phase !== 'gameover' || !this.sessions.has(playerId)) return null;
    const isAI = (id: string) => this.revealOf(id).isAI;
    const score = scoreVotes(playerId, this.voteHistory, isAI);
    return {
      gameKey: this.gameId(),
      score,
      share: shareText(score, this.state.language ?? 'fr'),
      flags: flagResults(this.flagsBy.get(playerId) ?? [], this.state.messages, isAI),
    };
  }

  /** Each connected human gets their own review on their own socket; one away gets it when they resume. */
  private emitReviews(): void {
    for (const p of this.state.players) {
      if (p.type !== 'human' || !p.socketId || !this.sessions.get(p.id)?.connected) continue;
      this.io.to(p.socketId).emit('myReview', this.reviewOf(p.id));
    }
  }

  /** Every round of a finished game with each author revealed, for the replay (game over only). */
  private transcript(): Transcript {
    return buildTranscript({
      players: this.state.players.map((p) => ({ id: p.id, name: p.username, color: p.color, ...this.revealOf(p.id) })),
      rounds: this.state.currentRound,
      question: (rd) => this.questionsByRound.get(rd) ?? '',
      answers: (rd) => (rd === this.state.currentRound ? this.state.answers : this.state.answersByRound?.[rd] ?? []),
      messages: this.state.messages,
      eliminatedId: (rd) => this.voteHistory.find((r) => r.round === rd)?.eliminatedId ?? null,
    });
  }

  /** Never reveals who is an AI to the clients before the game is over. */
  private sanitizeState(): Record<string, unknown> {
    const over = this.state.phase === 'gameover';
    const out: Record<string, unknown> = {
      ...this.state,
      players: this.state.players.map((p) => ({
        id: p.id,
        username: p.username,
        color: p.color,
        colorName: p.colorName,
        isReady: p.isReady,
        isEliminated: p.isEliminated,
        ...(over ? this.revealOf(p.id) : {}),
      })),
      eliminationOrder: [...this.eliminationOrder],
    };
    if (this.table.duel) {
      out.duel = true;
      // The AI count would answer the only question of a duel: hidden until the reveal says it.
      if (!over) out.aiCount = null;
    }
    // Answers stay hidden until the question ends (each author gets their own through answerOf), then show in seat
    // order without their time: who answered, when or in what order would point at the bots.
    const answered = ['discussion', 'voting', 'endround', 'gameover'].includes(this.state.phase);
    out.answers = answered ? this.shownAnswers(this.state.answers) : [];
    if (this.state.answersByRound) {
      out.answersByRound = Object.fromEntries(Object.entries(this.state.answersByRound).map(([rd, list]) => [rd, this.shownAnswers(list)]));
    }
    // Votes stay hidden until the round end: each player gets their own through voteOf, everyone an anonymous count.
    out.votes = this.state.phase === 'endround' || over ? [...this.revealedVotes] : [];
    if (this.state.phase === 'voting') out.voteCount = this.state.votes.length;
    if (this.state.phase === 'endround') {
      out.eliminatedPlayerId = this.state.eliminatedPlayerId ?? null;
      out.eliminatedPlayerIsAI = this.state.eliminatedPlayerIsAI ?? null;
      out.eliminatedAiCount = this.state.players.filter((p) => p.isEliminated && p.type === 'ai').length;
    }
    if (over) {
      out.gameOverReason = this.state.gameOverReason ?? null;
      out.voteHistory = this.voteHistory.map((r) => ({ ...r, votes: [...r.votes] }));
      out.transcript = this.transcript();
    }
    out.language = this.state.language ?? 'fr';
    out.audience = this.audienceField();
    return out;
  }

  /** Timers still pending for this room (phases, graces and bots); 0 after game over or abort. */
  pendingTimers(): number {
    return this.phaseTimers.size + this.graceTimers.size + this.director.pendingTimers();
  }

  getState(): GameRoomState {
    return this.state;
  }

  getRoomId(): string {
    return this.state.roomId;
  }
}
