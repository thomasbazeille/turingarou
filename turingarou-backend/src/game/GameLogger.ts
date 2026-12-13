/**
 * GameLogger — persistance Postgres des parties et profils humains.
 *
 * Base : DATABASE_URL (Postgres Railway en prod). Sans DATABASE_URL, rien n'est
 * persisté et le jeu tourne quand même — c'est le mode dev local par défaut.
 *
 * Tables :
 *   games           — une ligne par partie
 *   game_players    — joueurs de la partie
 *   round_questions — question posée par round
 *   round_answers   — réponses aux questions
 *   round_votes     — votes par round
 *   round_abstentions — qui n'a désigné personne : abstention choisie ou vote absent à la clôture
 *   messages        — messages de discussion
 *   human_profiles  — profil cumulé par username (seulement les humains qui ont donné leur accord)
 *   player_consents — accord de chaque humain pour que ses messages servent d'exemples de style aux IA
 *   player_voice    — voix active ou non dans la partie, et clips push-to-talk de chaque humain (A/B texte/voix)
 *   vote_reasons    — raison facultative qu'un humain donne à son vote, après l'avoir envoyé
 *   game_feedback   — note de 1 à 5 et indice libre d'un humain en fin de partie
 *   message_inputs  — comment chaque ligne humaine a été saisie : voix ou clavier, collage, temps de frappe
 *   audience_votes  — vote du public (spectateurs en lecture seule), un choix vivant par spectateur et par manche
 *   duel_guesses    — duel 1 contre 1 : réponse de chacun sur la nature de l'autre, et la vérité
 */

import { createHash } from 'node:crypto';
import pg from 'pg';
import { selectHumanPersona, type HumanPersona, type PersonaQuery } from '../history/persona.js';
import { withReadOnly } from '../history/readonly.js';
import type { GameFeedback, StyleConsent, VoteReason } from './measures.js';

export type { HumanPersona, PersonaQuery };

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RoundVote {
  voter: string;
  target: string;
}

export interface RoundLog {
  round: number;
  question: string;
  answers: { player: string; type: string; answer: string }[];
  votes: RoundVote[];
  /** Who named nobody: explicit = chose to abstain, otherwise no vote by the end (every client sees an abstention). */
  abstentions?: { voter: string; explicit: boolean }[];
  /** Reasons humans gave to their vote naming someone (round_votes holds the target). */
  reasons?: { voter: string; reason: VoteReason }[];
  eliminated?: { name: string; isAI: boolean } | null;
}

export interface PlayerLog {
  id: string;
  name: string;
  type: 'human' | 'ai' | 'inspector';
  strategy?: string;
  /** Bots only: what this AI was dealt (provider, strategy, style, role, profile, personality, persona). */
  params?: Record<string, unknown>;
  eliminated: boolean;
  eliminatedRound?: number;
  /** Real humans only: what they answered on the home screen. */
  consent?: StyleConsent;
  /** Real humans only: push-to-talk lines posted. */
  pttClips?: number;
}

export interface MessageLog {
  /** The id the players saw: message_flags.message_id and the replies point to it. */
  id?: string;
  /** The earlier line this one quotes. */
  replyToId?: string;
  round: number;
  player: string;
  type: string;
  content: string;
  timestamp: number;
}

/** How a human line was entered; joins messages on (game_id, round, player_name, ts). */
export interface LineInputLog {
  round: number;
  player: string;
  timestamp: number;
  via: 'typed' | 'voice';
  pasted: boolean;
  typingMs: number | null;
  chars: number;
  msPerChar: number | null;
}

/** Duel: what one side answered about the other, written once, at the game over. */
export interface DuelGuessLog {
  player: string;
  /** null: the guess phase closed without an answer. */
  guess: 'human' | 'ai' | null;
  /** What the opponent really was. */
  truth: 'human' | 'ai';
  /** guess === truth; null without an answer. */
  correct: boolean | null;
  ts: number;
}

/** One LLM call of an AI or inspector: the full prompt, its settings and the reply (null when every attempt failed). */
export interface LLMCallLog {
  round: number;
  phase: string;
  player: string;
  role: string;
  provider: string;
  model: string;
  ok: boolean;
  fallback: boolean;
  attempts: number;
  latencyMs: number;
  finishReason: string | null;
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  params: Record<string, unknown>;
  messages: { role: string; content: string }[];
  output: string | null;
  at: number;
}

/** One bot decision or incident (spoke, stayed silent, replied to, failed…), as logged by BotDirector. */
export interface AIEventRow {
  round: number;
  phase: string;
  player: string;
  kind: string;
  reason: string | null;
  detail: string | null;
  ts: number;
}

export interface GameLogData {
  gameId: string;
  date: string;
  language: 'fr' | 'en';
  /**
   * aborted: every human gone, or the server stopped, before the end; the analyses leave these games out.
   * duel: a 1-on-1 game, left out of the group analyses too (see src/history/reader.ts).
   */
  result: 'humans_win' | 'ai_win' | 'draw' | 'duel' | 'aborted';
  players: PlayerLog[];
  rounds: RoundLog[];
  messages: MessageLog[];
  /** Voice of the game: every line spoken (tts), push-to-talk offered (stt). */
  voice?: { tts: boolean; stt: boolean };
  /** Every human line posted, in order. */
  lineInputs?: LineInputLog[];
  /** Votes of the read-only spectators: one live pick each per round (the last replaces), target = player name. */
  audienceVotes?: { round: number; spectator: string; target: string; timestamp: number }[];
  /** Duels only: one row per player. */
  duelGuesses?: DuelGuessLog[];
  /** How the game was set up: code version, model pool, table, pace, phase lengths. */
  settings?: Record<string, unknown>;
  /** The game-telemetry line (LLM health, bot events by kind, post delays, cast). */
  telemetry?: Record<string, unknown>;
  /** Every LLM call of the bots, written after the game in its own transaction (llm_calls, llm_prompts). */
  llmCalls?: LLMCallLog[];
  /** Every bot event (ai_events). */
  aiEvents?: AIEventRow[];
}

// ─── DB pool ──────────────────────────────────────────────────────────────────

// Créé à la première utilisation, pas à l'import : les imports ESM sont évalués
// avant le dotenv.config() de server.ts, DATABASE_URL n'y est pas encore lu.
let _pool: pg.Pool | null | undefined;

function getPool(): pg.Pool | null {
  if (_pool !== undefined) return _pool;
  _pool = process.env.DATABASE_URL
    ? new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 5,
        connectionTimeoutMillis: 10000,
        idleTimeoutMillis: 30000,
      })
    : null;
  return _pool;
}

export function isDBEnabled(): boolean {
  return getPool() !== null;
}

async function inTransaction(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function initDB(): Promise<void> {
  const pool = getPool();
  if (!pool) {
    console.log('[GameLogger] No DATABASE_URL — games will not be persisted');
    return;
  }

  // Les unicités sur du texte libre passent par md5() : un index btree sur le
  // texte brut refuse les lignes de plus de ~2,7 Ko, et l'erreur annulerait
  // toute la transaction de la partie.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games (
      game_id     TEXT PRIMARY KEY,
      date        TEXT NOT NULL,
      language    TEXT NOT NULL,
      result      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS game_players (
      id               SERIAL PRIMARY KEY,
      game_id          TEXT NOT NULL REFERENCES games(game_id),
      player_name      TEXT NOT NULL,
      player_type      TEXT NOT NULL,
      strategy         TEXT,
      eliminated       INTEGER NOT NULL DEFAULT 0,
      eliminated_round INTEGER
    );

    CREATE TABLE IF NOT EXISTS round_questions (
      id        SERIAL PRIMARY KEY,
      game_id   TEXT NOT NULL REFERENCES games(game_id),
      round     INTEGER NOT NULL,
      question  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS round_answers (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      round       INTEGER NOT NULL,
      player_name TEXT NOT NULL,
      player_type TEXT NOT NULL,
      answer      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS round_votes (
      id        SERIAL PRIMARY KEY,
      game_id   TEXT NOT NULL REFERENCES games(game_id),
      round     INTEGER NOT NULL,
      voter     TEXT NOT NULL,
      target    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS round_eliminations (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      round       INTEGER NOT NULL,
      player_name TEXT NOT NULL,
      is_ai       INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      round       INTEGER NOT NULL,
      player_name TEXT NOT NULL,
      player_type TEXT NOT NULL,
      content     TEXT NOT NULL,
      ts          BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS human_profiles (
      username     TEXT PRIMARY KEY,
      games_played INTEGER NOT NULL DEFAULT 0,
      wins         INTEGER NOT NULL DEFAULT 0,
      last_seen    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS human_messages (
      id        SERIAL PRIMARY KEY,
      username  TEXT NOT NULL REFERENCES human_profiles(username),
      content   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS human_answers (
      id        SERIAL PRIMARY KEY,
      username  TEXT NOT NULL REFERENCES human_profiles(username),
      question  TEXT NOT NULL,
      answer    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS message_flags (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      flagged_by  TEXT NOT NULL,
      round       INTEGER NOT NULL,
      ts          BIGINT NOT NULL,
      reason      TEXT,
      UNIQUE(game_id, message_id, flagged_by)
    );

    CREATE TABLE IF NOT EXISTS player_consents (
      id             SERIAL PRIMARY KEY,
      game_id        TEXT NOT NULL REFERENCES games(game_id),
      player_name    TEXT NOT NULL,
      style_examples INTEGER NOT NULL,
      notice_version TEXT
    );

    CREATE TABLE IF NOT EXISTS player_voice (
      id            SERIAL PRIMARY KEY,
      game_id       TEXT NOT NULL REFERENCES games(game_id),
      player_name   TEXT NOT NULL,
      voice_enabled INTEGER NOT NULL,
      ptt_enabled   INTEGER NOT NULL,
      used_ptt      INTEGER NOT NULL,
      ptt_clips     INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS round_abstentions (
      id        SERIAL PRIMARY KEY,
      game_id   TEXT NOT NULL REFERENCES games(game_id),
      round     INTEGER NOT NULL,
      voter     TEXT NOT NULL,
      explicit  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vote_reasons (
      id        SERIAL PRIMARY KEY,
      game_id   TEXT NOT NULL REFERENCES games(game_id),
      round     INTEGER NOT NULL,
      voter     TEXT NOT NULL,
      reason    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS game_feedback (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL,
      player_name TEXT NOT NULL,
      rating      INTEGER NOT NULL,
      clue        TEXT,
      ts          BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS message_inputs (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      round       INTEGER NOT NULL,
      player_name TEXT NOT NULL,
      ts          BIGINT NOT NULL,
      via         TEXT NOT NULL,
      pasted      INTEGER NOT NULL,
      typing_ms   INTEGER,
      chars       INTEGER NOT NULL,
      ms_per_char REAL
    );

    CREATE TABLE IF NOT EXISTS audience_votes (
      game_id   TEXT NOT NULL,
      round     INTEGER NOT NULL,
      spectator TEXT NOT NULL,
      target    TEXT NOT NULL,
      ts        BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS duel_guesses (
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      player_name TEXT NOT NULL,
      guess       TEXT,
      truth       TEXT NOT NULL,
      ts          BIGINT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_game_players_unique
      ON game_players(game_id, player_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_round_questions_unique
      ON round_questions(game_id, round);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_round_answers_unique
      ON round_answers(game_id, round, player_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_round_votes_unique
      ON round_votes(game_id, round, voter);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_round_eliminations_unique
      ON round_eliminations(game_id, round);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_unique
      ON messages(game_id, round, player_name, ts);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_human_messages_unique
      ON human_messages(username, md5(content));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_human_answers_unique
      ON human_answers(username, md5(question), md5(answer));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_player_consents_unique
      ON player_consents(game_id, player_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_player_voice_unique
      ON player_voice(game_id, player_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_round_abstentions_unique
      ON round_abstentions(game_id, round, voter);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vote_reasons_unique
      ON vote_reasons(game_id, round, voter);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_game_feedback_unique
      ON game_feedback(game_id, player_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_inputs_unique
      ON message_inputs(game_id, round, player_name, ts);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_audience_votes_unique
      ON audience_votes(game_id, round, spectator);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_duel_guesses_unique
      ON duel_guesses(game_id, player_name);

    -- Added 2026-12-13: the whole AI side of a game (every LLM call with its prompt and reply, every bot event,
    -- each AI's dealt parameters, the game settings), to replay and improve the AIs. System prompts once, by md5.
    CREATE TABLE IF NOT EXISTS llm_prompts (
      md5     TEXT PRIMARY KEY,
      content TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS llm_calls (
      id            SERIAL PRIMARY KEY,
      game_id       TEXT NOT NULL REFERENCES games(game_id),
      round         INTEGER NOT NULL,
      phase         TEXT NOT NULL,
      player_name   TEXT NOT NULL,
      call_role     TEXT NOT NULL,
      provider      TEXT NOT NULL,
      model         TEXT NOT NULL,
      ok            INTEGER NOT NULL,
      fallback      INTEGER NOT NULL,
      attempts      INTEGER NOT NULL,
      latency_ms    INTEGER NOT NULL,
      finish_reason TEXT,
      error         TEXT,
      input_tokens  INTEGER,
      output_tokens INTEGER,
      params        JSONB NOT NULL,
      system_md5    TEXT REFERENCES llm_prompts(md5),
      prompt        JSONB NOT NULL,
      output        TEXT,
      ts            BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_llm_calls_game ON llm_calls(game_id);
    CREATE TABLE IF NOT EXISTS ai_events (
      id          SERIAL PRIMARY KEY,
      game_id     TEXT NOT NULL REFERENCES games(game_id),
      round       INTEGER NOT NULL,
      phase       TEXT NOT NULL,
      player_name TEXT NOT NULL,
      kind        TEXT NOT NULL,
      reason      TEXT,
      detail      TEXT,
      ts          BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_events_game ON ai_events(game_id);
    ALTER TABLE games ADD COLUMN IF NOT EXISTS settings JSONB;
    ALTER TABLE games ADD COLUMN IF NOT EXISTS telemetry JSONB;
    ALTER TABLE game_players ADD COLUMN IF NOT EXISTS params JSONB;
    -- Added 2026-11-24, idempotent on every boot: a flag or a reply joins the line it names; older rows stay NULL.
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_id TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to TEXT;

    CREATE INDEX IF NOT EXISTS idx_messages_game_id      ON messages(game_id);
    CREATE INDEX IF NOT EXISTS idx_round_answers_game_id ON round_answers(game_id);
    CREATE INDEX IF NOT EXISTS idx_round_votes_game_id   ON round_votes(game_id);
    CREATE INDEX IF NOT EXISTS idx_game_players_game_id  ON game_players(game_id);
  `);
  console.log('[GameLogger] Postgres DB ready');
}

/** One row, columns named by its keys, values in the same order; an existing row is left as it is. */
function insertRow(db: Queryable, table: string, row: Record<string, unknown>): Promise<unknown> {
  const cols = Object.keys(row);
  return db.query(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT DO NOTHING`,
    Object.values(row)
  );
}

// ─── Persona ──────────────────────────────────────────────────────────────────

/**
 * A real human player's messages and answers, used as a writing-style reference for an AI.
 * Without options: any language (previous behaviour). Pass { language, exclude } to get a persona of
 * the game's language not already used in the room. Selection rules: src/history/persona.ts.
 * Read-only transaction; null when the base is empty, absent or unreachable.
 */
/** Questions of the last games, oldest first: read at boot, so a restart does not bring them back (2026-12-13). */
export async function getRecentQuestions(limit = 150): Promise<string[]> {
  const pool = getPool();
  if (!pool) return [];
  try {
    const r = await withReadOnly(pool, (client) =>
      client.query<{ question: string }>('SELECT question FROM round_questions ORDER BY id DESC LIMIT $1', [limit])
    );
    return r.rows.map((x) => x.question).reverse();
  } catch (err) {
    console.error('[GameLogger] getRecentQuestions error:', err);
    return [];
  }
}

export async function getRandomHumanProfile(opts: PersonaQuery = {}): Promise<HumanPersona | null> {
  const pool = getPool();
  if (!pool) return null;
  try {
    return await withReadOnly(pool, (client) => selectHumanPersona(client, opts));
  } catch (err) {
    console.error('[GameLogger] getRandomHumanProfile error:', err);
    return null;
  }
}

// ─── Flagging ─────────────────────────────────────────────────────────────────

/**
 * Enregistre le flag d'un message par un joueur humain.
 * Appelé en cours de partie — game_id peut ne pas encore exister dans games.
 * UNIQUE(game_id, message_id, flagged_by) : un joueur ne peut flaguer qu'une fois le même message.
 */
export async function saveMessageFlag(
  gameId: string,
  messageId: string,
  flaggedBy: string,
  round: number,
  reason?: string
): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO message_flags (game_id, message_id, flagged_by, round, ts, reason)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [gameId, messageId, flaggedBy, round, Date.now(), reason ?? null]
    );
  } catch (err) {
    console.error('[GameLogger] saveMessageFlag error:', err);
  }
}

// ─── Game feedback ────────────────────────────────────────────────────────────

/**
 * A human's note on a finished game. Written at the game over, possibly before saveGameLog commits the game row:
 * no foreign key, like message_flags. A later note of the same player replaces the earlier one.
 */
export async function saveGameFeedback(gameId: string, playerName: string, feedback: GameFeedback): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO game_feedback (game_id, player_name, rating, clue, ts)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (game_id, player_name) DO UPDATE SET
         rating = EXCLUDED.rating,
         clue   = EXCLUDED.clue,
         ts     = EXCLUDED.ts`,
      [gameId, playerName, feedback.rating, feedback.clue, Date.now()]
    );
  } catch (err) {
    console.error('[GameLogger] saveGameFeedback error:', err);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Sauvegarde le log complet d'une partie.
 */
export async function saveGameLog(data: GameLogData): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    await inTransaction(pool, async (db) => {
      // games
      await db.query(
        `INSERT INTO games (game_id, date, language, result, settings, telemetry)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (game_id) DO UPDATE SET
           date      = EXCLUDED.date,
           language  = EXCLUDED.language,
           result    = EXCLUDED.result,
           settings  = EXCLUDED.settings,
           telemetry = EXCLUDED.telemetry`,
        [data.gameId, data.date, data.language, data.result, jsonb(data.settings), jsonb(data.telemetry)]
      );

      // players
      for (const p of data.players) {
        await insertRow(db, 'game_players', {
          game_id: data.gameId,
          player_name: p.name,
          player_type: p.type,
          strategy: p.strategy ?? null,
          eliminated: p.eliminated ? 1 : 0,
          eliminated_round: p.eliminatedRound ?? null,
          params: jsonb(p.params),
        });
      }

      for (const p of data.players) {
        if (!p.consent) continue;
        await db.query(
          `INSERT INTO player_consents (game_id, player_name, style_examples, notice_version) VALUES ($1, $2, $3, $4)
           ON CONFLICT (game_id, player_name) DO UPDATE SET style_examples = LEAST(player_consents.style_examples, EXCLUDED.style_examples)`,
          [data.gameId, p.name, p.consent.styleExamples ? 1 : 0, p.consent.notice]
        );
      }

      const voice = data.voice;
      for (const p of voice ? data.players.filter((pl) => pl.type === 'human') : []) {
        const clips = p.pttClips ?? 0;
        await insertRow(db, 'player_voice', {
          game_id: data.gameId,
          player_name: p.name,
          voice_enabled: voice?.tts ? 1 : 0,
          ptt_enabled: voice?.stt ? 1 : 0,
          used_ptt: clips > 0 ? 1 : 0,
          ptt_clips: clips,
        });
      }

      // rounds
      for (const r of data.rounds) {
        if (r.question) {
          await insertRow(db, 'round_questions', { game_id: data.gameId, round: r.round, question: r.question });
        }
        for (const a of r.answers) {
          await insertRow(db, 'round_answers', {
            game_id: data.gameId,
            round: r.round,
            player_name: a.player,
            player_type: a.type,
            answer: a.answer,
          });
        }
        for (const v of r.votes) {
          await insertRow(db, 'round_votes', { game_id: data.gameId, round: r.round, voter: v.voter, target: v.target });
        }
        for (const a of r.abstentions ?? []) {
          await insertRow(db, 'round_abstentions', {
            game_id: data.gameId,
            round: r.round,
            voter: a.voter,
            explicit: a.explicit ? 1 : 0,
          });
        }
        for (const v of r.reasons ?? []) {
          await insertRow(db, 'vote_reasons', { game_id: data.gameId, round: r.round, voter: v.voter, reason: v.reason });
        }
        if (r.eliminated) {
          await insertRow(db, 'round_eliminations', {
            game_id: data.gameId,
            round: r.round,
            player_name: r.eliminated.name,
            is_ai: r.eliminated.isAI ? 1 : 0,
          });
        }
      }

      // messages
      for (const m of data.messages) {
        await insertRow(db, 'messages', {
          game_id: data.gameId,
          round: m.round,
          player_name: m.player,
          player_type: m.type,
          content: m.content,
          ts: m.timestamp,
          message_id: m.id ?? null,
          reply_to: m.replyToId ?? null,
        });
      }

      for (const i of data.lineInputs ?? []) {
        await insertRow(db, 'message_inputs', {
          game_id: data.gameId,
          round: i.round,
          player_name: i.player,
          ts: i.timestamp,
          via: i.via,
          pasted: i.pasted ? 1 : 0,
          typing_ms: i.typingMs,
          chars: i.chars,
          ms_per_char: i.msPerChar,
        });
      }

      for (const v of data.audienceVotes ?? []) {
        await insertRow(db, 'audience_votes', {
          game_id: data.gameId,
          round: v.round,
          spectator: v.spectator,
          target: v.target,
          ts: v.timestamp,
        });
      }

      // Duels only, one row per duelist; `correct` (guess = truth) is derived by the readers.
      for (const g of data.duelGuesses ?? []) {
        await insertRow(db, 'duel_guesses', {
          game_id: data.gameId,
          player_name: g.player,
          guess: g.guess,
          truth: g.truth,
          ts: g.ts,
        });
      }
    });
    console.log(`[GameLogger] Game ${data.gameId} saved to DB`);
  } catch (err) {
    console.error('[GameLogger] saveGameLog error:', err);
    return;
  }
  // Apart from the game's own transaction: a trace that fails to write never costs the game log.
  try {
    await inTransaction(pool, (db) => writeAITrace(db, data));
    console.log(`[GameLogger] Game ${data.gameId} AI trace saved: ${data.llmCalls?.length ?? 0} LLM calls, ${data.aiEvents?.length ?? 0} events`);
  } catch (err) {
    console.error('[GameLogger] AI trace error:', err);
  }
}

/** Postgres refuses NUL in text and jsonb: dropped from everything the trace writes. */
const noNul = (v: string): string => v.replace(/\u0000/g, '');

/** A JSONB parameter: serialised here, since pg would turn a JS array into a Postgres array. */
function jsonb(v: unknown): string | null {
  return v === undefined || v === null ? null : noNul(JSON.stringify(v));
}

/** Many rows in a few statements (pg caps a statement at 65535 parameters); existing rows are left as they are. */
async function insertMany(db: Queryable, table: string, cols: string[], rows: unknown[][], chunk = 200): Promise<void> {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const values = part.map((_, r) => `(${cols.map((__, c) => `$${r * cols.length + c + 1}`).join(', ')})`).join(', ');
    await db.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${values} ON CONFLICT DO NOTHING`, part.flat());
  }
}

/** Every LLM call and bot event of the game; each distinct system prompt is stored once (llm_prompts, by md5). */
export async function writeAITrace(db: Queryable, data: GameLogData): Promise<void> {
  const prompts = new Map<string, string>();
  const calls = (data.llmCalls ?? []).map((c) => {
    const system = noNul(c.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n'));
    const md5 = system ? createHash('md5').update(system).digest('hex') : null;
    if (md5) prompts.set(md5, system);
    const text = (v: string | null) => (v === null ? null : noNul(v));
    return [
      data.gameId, c.round, c.phase, c.player, c.role, c.provider, c.model, c.ok ? 1 : 0, c.fallback ? 1 : 0, c.attempts,
      Math.round(c.latencyMs), text(c.finishReason), text(c.error), c.inputTokens, c.outputTokens, jsonb(c.params), md5,
      jsonb(c.messages.filter((m) => m.role !== 'system')), text(c.output), c.at,
    ];
  });
  await insertMany(db, 'llm_prompts', ['md5', 'content'], [...prompts].map(([md5, content]) => [md5, content]), 50);
  await insertMany(db, 'llm_calls', [
    'game_id', 'round', 'phase', 'player_name', 'call_role', 'provider', 'model', 'ok', 'fallback', 'attempts',
    'latency_ms', 'finish_reason', 'error', 'input_tokens', 'output_tokens', 'params', 'system_md5', 'prompt', 'output', 'ts',
  ], calls, 100);
  await insertMany(db, 'ai_events', ['game_id', 'round', 'phase', 'player_name', 'kind', 'reason', 'detail', 'ts'],
    (data.aiEvents ?? []).map((e) => [data.gameId, e.round, e.phase, e.player, e.kind, e.reason === null ? null : noNul(e.reason), e.detail === null ? null : noNul(e.detail), e.ts]), 500);
}

/** The slice of a pg client the profile writes use, small enough to fake in a test. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

/** Humans whose lines may become style references for the AIs: those who ticked the box, nobody else. */
export function styleReferencePlayers(data: GameLogData): PlayerLog[] {
  return data.players.filter((p) => p.type === 'human' && p.consent?.styleExamples === true);
}

/** Cumulated profile, messages and answers of each consenting human; nothing at all for the others. */
export async function writeHumanProfiles(db: Queryable, data: GameLogData): Promise<void> {
  const humanWon = data.result === 'humans_win';
  for (const p of styleReferencePlayers(data)) {
    await db.query(
      `INSERT INTO human_profiles (username, games_played, wins, last_seen)
       VALUES ($1, 1, $2, $3)
       ON CONFLICT (username) DO UPDATE SET
         games_played = human_profiles.games_played + 1,
         wins         = human_profiles.wins + EXCLUDED.wins,
         last_seen    = EXCLUDED.last_seen`,
      [p.name, humanWon ? 1 : 0, data.date]
    );

    for (const m of data.messages.filter((msg) => msg.player === p.name)) {
      const trimmed = m.content.trim();
      if (trimmed) {
        await insertRow(db, 'human_messages', { username: p.name, content: trimmed });
      }
    }

    for (const r of data.rounds) {
      const ans = r.answers.find((a) => a.player === p.name);
      if (ans?.answer.trim()) {
        await insertRow(db, 'human_answers', { username: p.name, question: r.question, answer: ans.answer.trim() });
      }
    }
  }
}

/**
 * Met à jour les profils humains cumulés, pour les seuls humains qui ont accepté de servir d'exemple de style.
 */
export async function updateHumanProfiles(data: GameLogData): Promise<void> {
  const pool = getPool();
  if (!pool || styleReferencePlayers(data).length === 0) return;
  try {
    await inTransaction(pool, (db) => writeHumanProfiles(db, data));
    console.log(`[GameLogger] Human profiles updated`);
  } catch (err) {
    console.error('[GameLogger] updateHumanProfiles error:', err);
  }
}
