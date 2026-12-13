import { fields, languageOf, roomIdOf, text } from './packets.js';
import express from 'express';
import { createServer } from 'http';
import { Server as SocketServer } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { GameRoom, TableChoice, TableOptions, parseTableChoice } from './game/GameRoom.js';
import { RecentQuestions } from './game/QuestionBank.js';
import { DuelQueue } from './game/duel.js';
import { systemClock } from './game/clock.js';
import { REMATCH_WINDOW_MS, RematchLink, newRoomCode, rematchTable, routeRematch } from './game/rematch.js';
import { getRecentQuestions, initDB, isDBEnabled } from './game/GameLogger.js';
import { registerHistoryRoutes } from './history/routes.js';
import fs from 'fs';
import { VERSION } from './version.js';
import { ChatProvider } from './llm/chatClient.js';
import { buildProviderPool, describePool, ProviderPool } from './llm/providerRegistry.js';
import { liveSettings, loadLiveSettingsFromEnv, patchLiveSettings } from './game/liveSettings.js';
import { registerAdminRoutes } from './adminRoutes.js';
import { registerVoiceRoutes } from './voice/routes.js';
import { NO_CONSENT, parseConsent, parseFeedback, parseTyping, parseVoteReason, StyleConsent } from './game/measures.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config();

const app = express();
const httpServer = createServer(app);
const io = new SocketServer(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    methods: ['GET', 'POST'],
  },
});

app.use(cors());
app.use(express.json());

// ====== LLM PROVIDER SETUP ======

// LLM_POOL="id[:weight],…" picks providers from src/llm/providerRegistry.ts; without it, every default provider
// whose key is set (Deepseek, Mistral, Anthropic). Each AI draws one provider per game (weighted), and a call that
// fails falls back to another provider of this pool (llmCall.ts).
let llmPool = buildProviderPool(process.env);
llmPool.warnings.forEach((w) => console.warn(`[llm] ${w}`));
// One array shared by every room and changed in place by the live setting llmPool: a room draws its AIs' models
// from it when its game starts.
const llmProviders: ChatProvider[] = [...llmPool.providers];
let llmProviderNames = llmPool.members.map((m) => m.provider.name);

/** The pool a live llmPool spec gives, or why it cannot be used ('' = the boot pool, LLM_POOL). */
function poolFor(spec: string): { pool: ProviderPool } | { error: string } {
  if (!spec) return { pool: buildProviderPool(process.env) };
  const pool = buildProviderPool({ ...process.env, LLM_POOL: spec });
  if (pool.source !== 'LLM_POOL') return { error: `llmPool "${spec}" gives no usable provider: ${pool.warnings.join('; ')}` };
  return { pool };
}
function usePool(pool: ProviderPool): void {
  llmPool = pool;
  llmProviders.splice(0, llmProviders.length, ...pool.providers);
  llmProviderNames = pool.members.map((m) => m.provider.name);
  console.log(`[settings] LLM pool now ${describePool(pool)}`);
}
loadLiveSettingsFromEnv(process.env.LIVE_SETTINGS).forEach((w) => console.warn(`[settings] ${w}`));
if (liveSettings().llmPool) {
  const p = poolFor(liveSettings().llmPool);
  if ('pool' in p) usePool(p.pool);
  else {
    console.warn(`[settings] ${p.error}; boot pool kept`);
    patchLiveSettings({ llmPool: '' });
  }
}
if (process.env.LIVE_SETTINGS) console.log(`[settings] at boot: ${JSON.stringify(liveSettings())}`);

if (llmProviders.length === 0) {
  console.error('No LLM provider available. Set LLM_POOL and the matching keys, or DEEPSEEK_API_KEY / MISTRAL_API_KEY / ANTHROPIC_API_KEY.');
  process.exit(1);
}

console.log(`LLM pool: ${describePool(llmPool)}`);


// ====== GAME ROOMS MANAGEMENT ======

const gameRooms = new Map<string, GameRoom>();
// Set once at boot, below, before any socket can open a room.
let voiceStatus = { tts: false, stt: false };

// One memory of the questions asked, shared by every room: friends playing game after game saw them come back.
const recentQuestions = new RecentQuestions();

function createRoom(roomId: string, aiCount: number, table: TableOptions = {}): GameRoom {
  const room: GameRoom = new GameRoom(roomId, io, llmProviders, aiCount, {
    recentQuestions,
    onVacant: () => {
      if (gameRooms.get(roomId) !== room) return;
      gameRooms.delete(roomId);
      console.log(`Room ${roomId} deleted (no humans left)`);
    },
    voice: voiceStatus,
  }, table);
  gameRooms.set(roomId, room);
  return room;
}

const aiCount = (): number => parseInt(process.env.AI_COUNT || '3');

function getOrCreateRoom(roomId: string, chosen: TableChoice | null = null): GameRoom {
  // Si c'est le public lobby, chercher une room disponible
  if (roomId === 'public-lobby') {
    // Chercher une room publique en attente avec de la place
    const humanSlots = 8 - aiCount(); // maxPlayers - aiCount
    for (const [id, room] of gameRooms) {
      if (id.startsWith('public-') && room.isJoinable()) {
        const humanCount = room.getState().players.filter(p => p.type === 'human').length;
        if (humanCount < humanSlots) {
          console.log(`Joining existing public room: ${id} (${humanCount}/${humanSlots} players)`);
          return room;
        }
      }
    }
    
    // Aucune room dispo, créer une nouvelle avec un ID unique
    const newRoomId = 'public-' + Date.now();
    const ais = aiCount();
    const room = createRoom(newRoomId, ais);
    console.log(`Created new public room: ${newRoomId} with ${ais} AIs`);
    return room;
  }
  
  // Room privée avec code custom
  if (!gameRooms.has(roomId)) {
    const ais = aiCount();
    // The host launches from 3 humans, with fewer AIs than a full table; a table chosen on the home page fixes both.
    // Every human of a private room gets a name drawn like the AIs' (Thomas, 2026-12-13): a typed or remembered name
    // no longer tells humans from AIs, nor sits someone under a name left on a shared phone.
    const table: TableOptions = roomId.startsWith('public-')
      ? {}
      : { hostLaunch: true, freshNames: { reserved: [] }, ...(chosen ? { chosen } : {}) };
    createRoom(roomId, ais, table);
    console.log(`Created private room: ${roomId} with ${chosen ? `${chosen.humans} humans + ${chosen.ais}` : ais} AIs`);
  }
  return gameRooms.get(roomId)!;
}

/** The rematch room opened from each finished room, kept as long as some socket still holds the finished room. */
const rematchLinks = new WeakMap<GameRoom, RematchLink>();

// ====== DUEL QUEUE ======

// Seats playing a duel, by socket. The queue's deferred match (one candidate, DUEL_MATCH_WAIT_MS) seats the
// player after their joinDuel handler already returned: the room lives here, the socket's closure reads it.
const duelSeats = new Map<string, GameRoom>();

const duelQueue = new DuelQueue({
  clock: systemClock,
  log: (line) => console.log(line),
  open: async (candidates, vsAI) => {
    // A socket that dropped while waiting opens no game: a room nobody sits in would only linger.
    const live = candidates.filter((c) => io.sockets.sockets.has(c.socketId));
    if (live.length === 0) return;
    // A partner who dropped leaves the other alone: an AI takes the seat, at the same moment the pair would have opened.
    const withAI = vsAI || live.length === 1;
    const roomId = 'duel-' + newRoomCode((code) => gameRooms.has('duel-' + code));
    const room = createRoom(roomId, withAI ? 1 : 0, { duel: true, chosen: withAI ? { humans: 1, ais: 1 } : { humans: 2, ais: 0 } });
    let seated = 0;
    for (const cand of live) {
      const socket = io.sockets.sockets.get(cand.socketId)!;
      socket.join(roomId);
      const ok = await room.addHumanPlayer(cand.socketId, cand.username, cand.language, cand.consent);
      if (!ok) continue;
      seated++;
      duelSeats.set(cand.socketId, room);
      const playerId = room.playerIdBySocket(cand.socketId);
      socket.emit('joinSuccess', { playerId, roomId, token: playerId ? room.sessionToken(playerId) : null });
      socket.emit('gameState', room.publicState(cand.socketId));
    }
    console.log(`Duel room ${roomId} opened: ${seated} human(s)${withAI ? ' + 1 AI' : ''}`);
  },
});

// ====== SOCKET.IO EVENTS ======

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);

  let currentRoom: GameRoom | null = null;
  // The room this socket watches read-only (watchRoom); null once it takes a seat, watching and playing never mix.
  let watchedRoom: GameRoom | null = null;
  // The home-screen answer of this socket's player, carried into a rematch they join from here.
  let consent: StyleConsent = NO_CONSENT;
  // A duel match seats its player from the queue, outside this closure: the room may live in duelSeats only.
  const roomOf = (): GameRoom | null => currentRoom ?? duelSeats.get(socket.id) ?? null;
  // Resolved on every action: once a resume moves the seat to another socket, this one plays for nobody.
  const me = (): string | null => roomOf()?.playerIdBySocket(socket.id) ?? null;
  // One bad packet must never take the server down with every game on it: a handler that throws is logged, then dropped.
  const on = (event: string, handler: (...args: any[]) => unknown) =>
    socket.on(event, (...args: unknown[]) => {
      const drop = (err: unknown) => console.error(`[socket] ${event} from ${socket.id} dropped: ${err instanceof Error ? err.message : String(err)}`);
      try {
        const out = handler(...args);
        if (out instanceof Promise) out.catch(drop);
      } catch (err) {
        drop(err);
      }
    });

  const joinInto = async (room: GameRoom, username: string, language?: 'fr' | 'en') => {
    if (watchedRoom) {
      watchedRoom.removeWatcher(socket.id);
      watchedRoom = null;
    }
    const actualRoomId = room.getState().roomId;
    const success = await room.addHumanPlayer(socket.id, username, language, consent);

    if (success) {
      socket.join(actualRoomId);  // Rejoindre la vraie room (pas "public-lobby")
      currentRoom = room;
      const playerId = room.playerIdBySocket(socket.id);
      // The token goes to this socket only: it is how this client takes its seat back after a dropped connection.
      socket.emit('joinSuccess', { playerId, roomId: actualRoomId, token: playerId ? room.sessionToken(playerId) : null });
      // The room broadcast its new state before this socket joined it: send it to the newcomer directly.
      socket.emit('gameState', room.publicState(socket.id));
      console.log(`${username} joined successfully in ${actualRoomId}`);
    } else {
      socket.emit('joinError', { message: 'Room is full or unavailable' });
    }
  };

  // Rejoindre une room
  on('joinRoom', async (payload: unknown) => {
    const p = fields(payload);
    const roomId = roomIdOf(p.roomId);
    if (!roomId) {
      socket.emit('joinError', { message: 'Room is full or unavailable' });
      return;
    }
    const username = text(p.username) ?? '';
    const language = languageOf(p.language);
    consent = parseConsent(payload);
    console.log(`${username} joining room ${roomId}`);
    await joinInto(getOrCreateRoom(roomId, parseTableChoice(p.table)), username, language);
  });

  // Duel 1 contre 1 : un autre humain en attente, sinon une IA après DUEL_MATCH_WAIT_MS ; l'écran est le même
  on('joinDuel', async (payload: unknown) => {
    if (watchedRoom) {
      watchedRoom.removeWatcher(socket.id);
      socket.leave(watchedRoom.getState().roomId);
      watchedRoom = null;
    }
    const old = roomOf();
    if (old) {
      // A duel replayed from a finished game leaves the old seat for good.
      old.leave(socket.id);
      socket.leave(old.getRoomId());
      currentRoom = null;
      duelSeats.delete(socket.id);
    }
    const p = fields(payload);
    const username = text(p.username) ?? '';
    const language = languageOf(p.language);
    consent = parseConsent(payload);
    console.log(`${username} joining the duel queue`);
    await duelQueue.join({ socketId: socket.id, username, language, consent });
    const seated = duelSeats.get(socket.id);
    if (seated) currentRoom = seated;
  });

  // Retirer sa candidature du duel (retour à l'accueil, un autre mode choisi) ; sans effet une fois assis
  on('leaveDuel', () => {
    duelQueue.leave(socket.id);
  });

  // L'hôte d'une salle privée lance la partie avec les humains présents (3 au moins)
  on('launchGame', async () => {
    const refusal = roomOf() ? await roomOf()!.launch(socket.id) : 'not_waiting';
    if (refusal) socket.emit('launchError', { reason: refusal });
  });

  // Rejouer avec le même groupe : le premier clic ouvre une salle privée liée, les suivants y entrent pendant REMATCH_WINDOW_MS
  on('rematch', async () => {
    const old = roomOf();
    if (!old || !me() || old.getState().phase !== 'gameover') {
      socket.emit('rematchError', { reason: 'not_over' });
      return;
    }
    // A duel has no group to bring back: its replay button is joinDuel.
    if (old.isDuel()) {
      socket.emit('rematchError', { reason: 'window' });
      return;
    }
    const link = rematchLinks.get(old) ?? null;
    const linked = link ? gameRooms.get(link.roomId) ?? null : null;
    const route = routeRematch(link, Date.now(), linked ? { joinable: linked.isJoinable() } : null);
    if (route.kind === 'closed') {
      socket.emit('rematchError', { reason: route.reason });
      return;
    }
    const finished = old.getState();
    let room = route.kind === 'join' ? gameRooms.get(route.roomId) : undefined;
    if (!room) {
      const roomId = newRoomCode((code) => gameRooms.has(code));
      room = createRoom(roomId, aiCount(), rematchTable(finished.players.map((p) => p.username), old.tableChoice()));
      rematchLinks.set(old, { roomId, openedAt: Date.now() });
      io.to(finished.roomId).emit('rematchOpen', { remainingMs: REMATCH_WINDOW_MS });
      console.log(`Rematch room ${roomId} opened from ${finished.roomId}`);
    }
    // The finished seat is left for good: its token opens nothing any more, and the new room hands out its own.
    old.leave(socket.id);
    socket.leave(finished.roomId);
    currentRoom = null;
    await joinInto(room, '', finished.language);
  });

  // Reprendre sa place après une coupure (veille mobile, réseau) avec le jeton reçu à joinSuccess
  on('resumeSession', (payload: { roomId?: unknown; token?: unknown } | undefined) => {
    const roomId = typeof payload?.roomId === 'string' ? payload.roomId : '';
    const room = gameRooms.get(roomId);
    const seat = room && typeof payload?.token === 'string' ? room.resume(socket.id, payload.token) : null;
    if (!room || !seat) {
      socket.emit('resumeError', {});
      return;
    }
    socket.join(roomId);
    currentRoom = room;
    consent = room.consentOf(seat.playerId);
    // A socket that never noticed its own drop (a second tab, a half-open connection) stops playing this seat.
    if (seat.previousSocketId && seat.previousSocketId !== socket.id) io.sockets.sockets.get(seat.previousSocketId)?.disconnect(true);
    socket.emit('resumeSuccess', { playerId: seat.playerId, roomId });
    socket.emit('gameState', room.publicState(socket.id));
    socket.emit('myVote', room.voteOf(seat.playerId));
    socket.emit('myAnswer', room.answerOf(seat.playerId));
    socket.emit('myReview', room.reviewOf(seat.playerId));
    socket.emit('myDuelGuess', room.duelGuessOf(seat.playerId));
    console.log(`${seat.playerId} resumed in ${roomId}`);
  });

  // Retour à l'accueil volontaire
  on('leaveRoom', () => {
    const room = roomOf();
    if (!room) return;
    room.leave(socket.id);
    socket.leave(room.getRoomId());
    currentRoom = null;
    duelSeats.delete(socket.id);
  });

  // Spectateur en lecture seule d'une salle privée : même état que les joueurs, jamais un siège
  on('watchRoom', (payload: unknown) => {
    const roomId = roomIdOf(fields(payload).roomId);
    const refuse = (reason: string) => socket.emit('watchError', { reason });
    if (!roomId) return refuse('not_found');
    if (roomId.startsWith('public-')) return refuse('public_room');
    // A duel has no audience: a watcher count or an audience vote would be one more clue about the partner.
    if (roomId.startsWith('duel-')) return refuse('not_found');
    // A seated player never doubles as the audience of a room, theirs or another.
    if (roomOf()) return refuse('seated');
    const room = gameRooms.get(roomId);
    if (!room) return refuse('not_found');
    if (watchedRoom && watchedRoom !== room) {
      watchedRoom.removeWatcher(socket.id);
      socket.leave(watchedRoom.getState().roomId);
    }
    socket.join(roomId);
    watchedRoom = room;
    room.addWatcher(socket.id);
    console.log(`Spectator ${socket.id} watching ${roomId}`);
  });

  // Vote du public : la salle ne l'accepte que pendant la phase de vote, d'un spectateur, sur un joueur en jeu
  on('audienceVote', (payload: { targetId?: unknown } | undefined) => {
    const targetId = typeof payload?.targetId === 'string' ? payload.targetId : '';
    if (watchedRoom && targetId) watchedRoom.addAudienceVote(socket.id, targetId);
  });

  // Envoyer un message ; collage et temps de frappe (input) sont gardés pour l'analyse, jamais renvoyés ni sanctionnés
  on('sendMessage', (payload: unknown) => {
    const { replyToId, input } = fields(payload);
    const message = text(fields(payload).message);
    const room = roomOf();
    const playerId = me();
    if (!room || !playerId || message === null) return;

    console.log(`Message from ${playerId}: ${message}`);
    room.addMessage(playerId, message, replyToId, parseTyping(input));
  });

  // Répondre à la question ; la réponse n'est renvoyée qu'à son auteur, les autres la voient à la fin de la question
  on('answerQuestion', (payload: unknown) => {
    const answer = text(fields(payload).answer);
    const room = roomOf();
    const playerId = me();
    if (!room || !playerId || answer === null) return;

    console.log(`Answer from ${playerId}: ${answer}`);
    room.addAnswer(playerId, answer);
    socket.emit('myAnswer', room.answerOf(playerId));
  });

  // Voter (ou s'abstenir) ; le vote n'est renvoyé qu'à son auteur, les autres ne voient qu'un compteur anonyme
  on('vote', (payload: { targetId?: unknown; abstain?: unknown } | undefined) => {
    const room = roomOf();
    const playerId = me();
    if (!room || !playerId) return;
    const targetId = payload?.abstain === true ? null : typeof payload?.targetId === 'string' ? payload.targetId : undefined;
    if (targetId === undefined) return;

    console.log(`Vote from ${playerId} for ${targetId ?? '(abstention)'}`);
    room.addVote(playerId, targetId);
    socket.emit('myVote', room.voteOf(playerId));
  });

  // Duel : deviner si l'adversaire est humain ou IA ; la réponse n'est renvoyée qu'à son auteur, l'autre ne voit rien
  on('duelGuess', (payload: unknown) => {
    const guess = fields(payload).guess;
    const room = roomOf();
    const playerId = me();
    if (!room || !playerId || (guess !== 'human' && guess !== 'ai')) return;

    console.log(`Duel guess from ${playerId}: ${guess}`);
    room.addDuelGuess(playerId, guess);
    socket.emit('myDuelGuess', room.duelGuessOf(playerId));
  });

  // Raison facultative de son propre vote, choisie après l'avoir envoyé : rien n'est renvoyé, personne ne la voit
  on('voteReason', (payload: { reason?: unknown } | undefined) => {
    const playerId = me();
    const reason = parseVoteReason(payload?.reason);
    const room = roomOf();
    if (!room || !playerId || !reason) return;
    room.setVoteReason(playerId, reason);
  });

  // Note de fin de partie (1 à 5) et indice libre facultatif : stockés, jamais renvoyés ni journalisés en clair
  on('gameFeedback', (payload: unknown) => {
    const playerId = me();
    const feedback = parseFeedback(payload);
    const room = roomOf();
    if (!room || !playerId || !feedback) return;
    room.setGameFeedback(playerId, feedback);
  });

  // Flaguer un message comme suspicious
  on('flagMessage', (payload: unknown) => {
    const p = fields(payload);
    const messageId = text(p.messageId);
    const room = roomOf();
    const playerId = me();
    if (!room || !playerId || messageId === null) return;
    room.flagMessage(playerId, messageId, text(p.reason)?.slice(0, 200) ?? undefined);
  });

  // Ajouter un AI Inspector pour remplir le dernier slot humain (2 humains en attente)
  on('addInspector', async () => {
    const room = roomOf();
    if (!room) {
      socket.emit('joinError', { message: 'Not in a room' });
      return;
    }
    const success = await room.addInspectorPlayer();
    if (success) {
      socket.emit('inspectorAdded', {});
    } else {
      socket.emit('joinError', { message: 'Cannot add inspector (room full or not 2 humans)' });
    }
  });

  // Déconnexion : la place reste (grâce), la room se supprime d'elle-même quand plus aucun humain n'y est (onVacant)
  on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);
    watchedRoom?.removeWatcher(socket.id);
    roomOf()?.disconnect(socket.id);
    duelSeats.delete(socket.id);
    duelQueue.leave(socket.id);
  });
});

// ====== ROOM CLEANUP ======
// Periodic cleanup of finished/empty rooms every 5 minutes
setInterval(() => {
  for (const [id, room] of gameRooms) {
    const state = room.getState();
    if (!room.hasLiveHuman() || state.phase === 'gameover') {
      gameRooms.delete(id);
      console.log(`[Cleanup] Room ${id} removed (phase=${state.phase}, live humans=${room.hasLiveHuman()})`);
    }
  }
}, 5 * 60 * 1000);

// ====== HTTP ROUTES ======

// Le front est servi par le même service (comme la démo Présence) : même origine, pas de CORS.
// src/ (tsx) et dist/ (build) sont tous deux à deux niveaux de la racine du repo.
const FRONTEND_FILE = path.join(__dirname, '..', '..', 'turingarou-online.html');

app.get('/', (_req, res) => {
  res.sendFile(FRONTEND_FILE);
});

// ====== LIVE SETTINGS (no redeploy) ======
registerAdminRoutes(app, {
  token: () => process.env.ADMIN_TOKEN,
  poolFor,
  usePool,
  describePool: () => describePool(llmPool),
  log: (line) => console.log(line),
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    version: VERSION,
    rooms: gameRooms.size,
    llmProviders: llmProviderNames,
    settings: liveSettings(),
    aiCount: aiCount(),
    maxPlayers: 8,
    db: isDBEnabled() ? 'postgres' : 'none',
  });
});

voiceStatus = registerVoiceRoutes(app, gameRooms);

// Private rooms are counted, never named: their code is the only key to them.
app.get('/rooms', (_req, res) => {
  const all = Array.from(gameRooms.values());
  const rooms = all.filter((room) => room.getRoomId().startsWith('public-')).map((room) => ({
    roomId: room.getRoomId(),
    players: room.getState().players.length,
    phase: room.getState().phase,
    round: room.getState().currentRound,
  }));

  res.json({ rooms, private: all.length - rooms.length });
});

registerHistoryRoutes(app);

// ====== START SERVER ======

const PORT = process.env.PORT || 3001;

// Init DB non bloquante : le serveur démarre même si Postgres est injoignable.
initDB()
  .then(async () => {
    const asked = await getRecentQuestions();
    for (const q of asked) recentQuestions.note(q);
    if (asked.length) console.log(`[QuestionBank] ${asked.length} questions of recent games avoided first`);
  })
  .catch((err) => { console.warn('[GameLogger] Init failed (non-fatal):', err.message); });

httpServer.listen(PORT, () => {
  console.log(`
🎮 Turingarou Backend Server Started
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📡 Port: ${PORT}
🤖 LLM: ${llmProviderNames.join(' + ')}
🎯 AI Count: ${process.env.AI_COUNT || 2}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  `);
});

// A redeploy stops this process with SIGTERM: every game in play is written as aborted before it exits.
process.once('SIGTERM', () => {
  const rooms = [...gameRooms.values()];
  console.log(`SIGTERM: closing ${rooms.length} room(s)`);
  const exit = () => process.exit(0);
  void Promise.allSettled(rooms.map((room) => room.shutdown())).then(exit);
  setTimeout(exit, 5000).unref();
});
