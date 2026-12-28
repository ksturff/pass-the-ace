const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
// perMessageDeflate gzips big JSON messages on the wire (Render bills outbound bytes, and most of ours is WebSocket traffic)
const io = new Server(server, { maxHttpBufferSize: 1e5, perMessageDeflate: { threshold: 1024 } });

// Lobby lists only go out when they actually change (they used to be re-sent to every connected client every 5-10 seconds).
// Countdowns run on the client from startTime, so unchanged data needs no repeat.
let _lastSasJson = '', _lastTlJson = '';
function emitSasQueues(force) {
  const data = getPublicSasQueues(), j = JSON.stringify(data);
  if (!force && j === _lastSasJson) return;
  _lastSasJson = j; io.emit('sasQueues', data);
}
function emitTournamentList(force) {
  const data = getPublicTournaments(), j = JSON.stringify(data);
  if (!force && j === _lastTlJson) return;
  _lastTlJson = j; io.emit('tournamentList', data);
}

// Cut outbound bandwidth (Render bills it): gzip text responses and let browsers cache images/audio.
try { app.use(require('compression')()); } catch (e) { console.warn('compression not installed - run: npm install compression'); }
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(res, filePath) {
    if (/\.(png|webp|jpe?g|gif|svg|mp3|ogg|wav|mp4|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000');   // 30 days for images, audio and fonts
    } else {
      res.setHeader('Cache-Control', 'no-cache');                   // html/js: always check, but 304 if unchanged
    }
  }
}));
app.get('/', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'index.html')); });
app.get('/health', (req, res) => res.send('ok'));
// Public policy pages (required by Google Play): /privacy, /terms, /delete-account
['privacy', 'terms', 'delete-account'].forEach(p =>
  app.get('/' + p, (req, res) => res.sendFile(path.join(__dirname, 'public', p + '.html'))));

// ─────────────────────────────────────────
//  CONSTANTS
// ─────────────────────────────────────────
const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = [2,3,4,5,6,7,8,9,10,'J','Q','K','A'];
const RANK_VALUE = {2:2,3:3,4:4,5:5,6:6,7:7,8:8,9:9,10:10,J:11,Q:12,K:13,A:1};
const CHIPS_START = 3;
const BOT_DELAY_MS = 1200;
const MAX_PLAYERS_MICRO    = 8;
const MAX_PLAYERS_DAILY    = 500; // unlimited registrations — split into tables of 8 (TABLE_SIZE)
const MAX_PLAYERS_SATURDAY = 500;
const TOURNAMENT_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
const FINAL_TABLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 min max wait for final table
const TABLE_SIZE = 8;
const BOT_NAMES = ['Alex','Sam','Jordan','Taylor','Morgan','Casey','Riley','Quinn','Avery','Blake'];
const BOT_AVATARS = ['🐺','🦁','🐯','🦅','🐉','🦈','👾','🤖','💀','🦂'];

// ─────────────────────────────────────────
//  SELF-PING — keeps Render free tier alive
// ─────────────────────────────────────────
const RENDER_URL = process.env.RENDER_EXTERNAL_URL || null;
if (RENDER_URL) {
  setInterval(() => {
    https.get(`${RENDER_URL}/health`, (res) => {
      // ping ok
    }).on('error', (e) => {
      console.warn('[ping error]', e.message);
    });
  }, 10 * 60 * 1000); // ping every 10 minutes
  console.log(`Self-ping active → ${RENDER_URL}/health`);
}

// ─────────────────────────────────────────
//  SAFETY NETS + INPUT CLEANING
// ─────────────────────────────────────────
// One bad packet or timer must never take every game down
process.on('uncaughtException', e => console.error('[uncaughtException]', e));
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));

// Names/avatars come from clients: keep them short, plain text
function clean(v, max = 20) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f<>&"'`\\]/g, '').trim().slice(0, max) : '';
}
function humansIn(list) { return list.some(p => !p.isBot); }

// Every human gets a secret token. Only the holder of the token can reclaim the seat after a drop.
function makeHuman(socket, name, avatar, seatIndex) {
  const player = {
    id: socket.id, name: clean(name) || 'Player', avatar: clean(avatar, 40) || '🎭',
    chips: CHIPS_START, eliminated: false, card: null, seatIndex, isBot: false,
    token: crypto.randomBytes(16).toString('hex'),
  };
  socket.emit('sessionToken', { token: player.token });
  return player;
}

//  RECONNECTION GRACE PERIOD
const RECONNECT_GRACE_MS = 30000; // 30 seconds to reconnect before converting to bot

// token -> { player, contextId, type, contextObj, timer }
const reconnectMap = new Map();

function ghostOut(player) {
  if (player.isGhost) return;
  player.isBot = true;
  player.isGhost = true;  // was a real player who left — no payouts
  player.name = player.name + ' (left)';
}
function dropReconnect(player) {
  const e = player.token && reconnectMap.get(player.token);
  if (e) { clearTimeout(e.timer); reconnectMap.delete(player.token); }
}
// If it is a departed player's turn, let the bot logic take it
function wakeIfTurn(type, ctx, player) {
  if (type === 'tournament') {
    const t = ctx;
    if (t.gameState && t.allPlayers[t.gameState.currentIndex]?.id === player.id) {
      clearBotTimer(t.gameState);
      setTimeout(() => tournamentBotAct(t), BOT_DELAY_MS);
    }
  } else {
    const room = ctx;
    if (room.gameState && room.players[room.gameState.currentIndex]?.id === player.id) {
      clearBotTimer(room.gameState);
      setTimeout(() => botAct(room), BOT_DELAY_MS);
    }
  }
}
function closeRoom(room) {
  if (room.gameState) clearBotTimer(room.gameState);
  room.gameState = null;
  rooms.delete(room.code);
}

// Copy of a player list that is safe to send to other players: never includes the secret reconnect token.
// (Each player gets their own token privately via the 'sessionToken' event.)
function publicPlayers(list) {
  return list.map(p => { const { token, ...safe } = p; return safe; });
}

// Called when a player disconnects mid-game — hold their spot for 30s
function holdSpotForReconnect(player, contextId, type, contextObj) {
  dropReconnect(player);
  const timer = setTimeout(() => {
    reconnectMap.delete(player.token);
    ghostOut(player);
    console.log('[Reconnect] Grace expired for ' + player.name + ' — converted to bot');
    if (type === 'room' && !humansIn(contextObj.players)) { closeRoom(contextObj); io.emit('lobbyUpdate', getLobbyRooms()); return; }
    wakeIfTurn(type, contextObj, player);
  }, RECONNECT_GRACE_MS);
  reconnectMap.set(player.token, { player, contextId, type, contextObj, timer });
}

// ─────────────────────────────────────────
//  ROOMS (private multiplayer)
// ─────────────────────────────────────────
const rooms = new Map();

function makeRoom(code, options = {}) {
  return { code, players: [], gameState: null, options, type: 'room' };
}
function getRoom(code) { return rooms.get(code); }

// ─────────────────────────────────────────
//  TOURNAMENTS
// ─────────────────────────────────────────
const tournaments = new Map(); // id -> tournament

// Toronto wall-clock helpers (the server runs in UTC, players are on Toronto time)
const TZ = 'America/Toronto';
function tzParts(ts) {
  const o = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ts)).forEach(x => { o[x.type] = x.value; });
  return o;
}
function tzOffsetMs(ts) { const o = tzParts(ts); return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second) - Math.floor(ts / 1000) * 1000; }
function torontoToday() {
  const o = tzParts(Date.now());
  return { y: +o.year, m: +o.month, d: +o.day, dow: new Date(Date.UTC(o.year, o.month - 1, o.day)).getUTCDay() };
}
// Epoch ms for hh:00 Toronto time, dayOffset days from today (DST-safe)
function torontoWallToEpoch(dayOffset, hour) {
  const t = torontoToday();
  const guess = Date.UTC(t.y, t.m - 1, t.d + dayOffset, hour, 0, 0);
  let r = guess - tzOffsetMs(guess);
  r = guess - tzOffsetMs(r);
  return r;
}

// Returns array of { startTime, type } for all upcoming slots
function getAllTournamentSlots(count = 60) {
  const slots = [];
  const now = Date.now();
  const startOfDay = new Date(); startOfDay.setHours(0,0,0,0);

  // ── MICRO: every 3 minutes, starting from the next upcoming slot ──
  // Always start from NOW (not midnight) to avoid generating hundreds of past slots on startup
  const firstMicro = Math.ceil(now / TOURNAMENT_INTERVAL_MS) * TOURNAMENT_INTERVAL_MS;
  for (let i = 0; i < count; i++) {
    slots.push({ startTime: firstMicro + i * TOURNAMENT_INTERVAL_MS, type: 'micro' });
  }

  // ── DAILY satellites: every 3 hours on the Toronto clock (matches the lobby list) — next 14 days ──
  for (let d = 0; d < 14; d++) {
    [0, 3, 6, 9, 12, 15, 18, 21].forEach(hr => {
      slots.push({ startTime: torontoWallToEpoch(d, hr), type: 'daily' });
    });
  }

  // ── SATURDAY: 12pm, 3pm, 6pm, 9pm Toronto — next 8 Saturdays ──
  const dow = torontoToday().dow;
  for (let w = 0; w < 8; w++) {
    const daysUntilSat = (6 - dow + 7) % 7 + w * 7;
    [12, 15, 18, 21].forEach(hr => {
      slots.push({ startTime: torontoWallToEpoch(daysUntilSat, hr), type: 'saturday' });
    });
  }

  return slots;
}

function getTournamentId(startTime, type) {
  return `${type}_${startTime}`;
}

function maxPlayersForType(type) {
  if (type === 'daily')    return MAX_PLAYERS_DAILY;
  if (type === 'saturday') return MAX_PLAYERS_SATURDAY;
  return MAX_PLAYERS_MICRO;
}

function ensureTournamentsExist() {
  const slots = getAllTournamentSlots(60);
  slots.forEach(({ startTime, type }) => {
    const id = getTournamentId(startTime, type);
    if (!tournaments.has(id)) {
      tournaments.set(id, {
        id,
        startTime,
        type,                  // 'micro' | 'daily' | 'saturday'
        players: [],
        gameState: null,
        status: 'registering',
        winners: [],
        placements: {}         // socketId -> placement number
      });
    }
  });
  // Clean up tournaments older than 24 hours
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, t] of tournaments.entries()) {
    // Top-level tournaments: clean by startTime
    if (t.startTime && t.startTime < cutoff) { tournaments.delete(id); continue; }
    // Sub-tables (daily_table, daily_final): clean if finished and parent is gone or also finished
    if ((t.type === 'daily_table' || t.type === 'daily_final') && t.status === 'finished') {
      const parent = t.parentId && tournaments.get(t.parentId);
      if (!parent || parent.status === 'finished') tournaments.delete(id);
    }
  }
}

function getPublicTournaments() {
  ensureTournamentsExist();
  ensureSasQueues();
  const now = Date.now();

  // Non-micro tournaments (daily, saturday)
  const regularTournaments = Array.from(tournaments.values())
    .filter(t => t.startTime >= now - 60 * 60 * 1000 && t.startTime <= now + (t.type === 'saturday' ? 8 * 24 : 36) * 60 * 60 * 1000 && t.type !== 'micro' && t.type !== 'sas')
    .map(t => ({
      id: t.id,
      startTime: t.startTime,
      type: t.type,
      playerCount: t.players.length,
      maxPlayers: maxPlayersForType(t.type),
      status: t.status,
      winners: t.winners,
      isSas: false,
    }));

  // SAS queues — show upcoming + recently started
  const sasEntries = Array.from(sasQueues.values())
    .filter(q => q.startTime >= now - 10 * 60 * 1000 && q.startTime <= now + 3 * 60 * 60 * 1000)
    .map(q => ({
      id: q.id,
      startTime: q.startTime,
      type: 'sas',
      tier: q.tier,
      label: q.label,
      buyIn: q.buyIn,
      botFill: q.botFill,
      playerCount: q.players.length,
      maxPlayers: 8,
      status: q.status,
      winners: [],
      isSas: true,
    }));

  return [...regularTournaments, ...sasEntries]
    .sort((a, b) => a.startTime - b.startTime);
}

// Check every 10s if any tournament should start
setInterval(() => {
  ensureTournamentsExist();
  const now = Date.now();
  for (const t of tournaments.values()) {
    if (t.status === 'registering' && now >= t.startTime) {
      // Skip micro tournaments with no human players (silently)
      if (t.type === 'micro' && t.players.length === 0) {
        t.status = 'finished';
        continue;
      }
      startTournament(t);
    }
  }
  emitTournamentList();
}, 10000);

function startTournament(t) {
  // ── DAILY + SATURDAY: multi-table bracket ──
  if (t.type === 'daily' || t.type === 'saturday') {
    startDailySatellite(t);
    return;
  }

  // ── MICRO: single table ──
  t.status = 'inProgress';
  t.placements = {};
  t.eliminationOrder = [];

  const maxPlayers = maxPlayersForType(t.type);
  const seats = [...t.players];
  if (t.type === 'micro') {
    let botIdx = 0;
    while (seats.length < maxPlayers) {
      seats.push({
        id: `bot_${t.id}_${botIdx}`,
        name: BOT_NAMES[botIdx % BOT_NAMES.length],
        avatar: BOT_AVATARS[botIdx % BOT_AVATARS.length],
        chips: CHIPS_START, eliminated: false, card: null,
        seatIndex: seats.length, isBot: true
      });
      botIdx++;
    }
  }

  seats.forEach(p => { p.chips = CHIPS_START; p.eliminated = false; p.card = null; });
  t.players.forEach(p => {
    io.to(p.id).emit('tournamentStarting', { tournamentId: t.id, tournamentType: t.type });
  });
  t.allPlayers = seats;
  t.gameState = null;
  startTournamentGame(t);
}

// ─────────────────────────────────────────
//  DAILY SATELLITE — MULTI-TABLE BRACKET
// ─────────────────────────────────────────
function makeBotPlayer(tableId, botIdx) {
  return {
    id: `bot_${tableId}_${botIdx}`,
    name: BOT_NAMES[botIdx % BOT_NAMES.length],
    avatar: BOT_AVATARS[botIdx % BOT_AVATARS.length],
    chips: CHIPS_START, eliminated: false, card: null,
    seatIndex: botIdx, isBot: true
  };
}

// How many players advance from each table per round
const ADVANCE_PER_TABLE = 2;
// Final table size — must be all real players
const FINAL_TABLE_SIZE = 8;
// Chip counts by tournament type
const CHIPS_BY_TYPE = { micro: 3, sas: 3, room: 3, daily: 2, daily_table: 2, daily_final: 2, saturday: 2, saturday_table: 2, saturday_final: 2 };
function chipsForType(type) { return CHIPS_BY_TYPE[type] || CHIPS_START; }

function startDailySatellite(t) {
  t.status = 'inProgress';
  t.phase = 'qualifying';
  t.finalTableStarted = false;
  t.finalTableTimer = null;
  t.roundNumber = 1;

  const players = [...t.players];
  if (players.length === 0) { t.status = 'finished'; return; }

  console.log(`[Satellite ${t.id}] Starting with ${players.length} players`);
  launchRound(t, players, t.roundNumber);
}

// Launch a round of tables for the given pool of real players
function launchRound(parentT, players, roundNum) {
  // Shuffle
  for (let i = players.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [players[i], players[j]] = [players[j], players[i]];
  }

  // Split into tables of TABLE_SIZE
  const tables = [];
  for (let i = 0; i < players.length; i += TABLE_SIZE) {
    tables.push(players.slice(i, i + TABLE_SIZE));
  }

  const numTables = tables.length;

  // If this round would naturally produce <= FINAL_TABLE_SIZE advancers with
  // ADVANCE_PER_TABLE, use that. Otherwise calculate how many to advance per
  // table so we land on exactly FINAL_TABLE_SIZE for the Final Table.
  const naturalOutput = numTables * ADVANCE_PER_TABLE;
  const advanceCount = naturalOutput <= FINAL_TABLE_SIZE
    ? Math.ceil(FINAL_TABLE_SIZE / numTables)  // last collapse round — hit exactly 8
    : ADVANCE_PER_TABLE;                        // normal round — advance 2 per table

  console.log(`[Satellite ${parentT.id}] Round ${roundNum}: ${players.length} players → ${numTables} tables, advancing ${advanceCount} per table (target output: ${numTables * advanceCount})`);

  parentT.qualifyingTables = [];
  parentT.roundAdvancers = [];
  parentT.tablesFinished = 0;
  parentT.currentRound = roundNum;

  tables.forEach((tablePlayers, tableIdx) => {
    const tableId = `${parentT.id}_r${roundNum}_t${tableIdx}`;
    const seats = [...tablePlayers];

    // Fill with bots so every table has TABLE_SIZE seats
    let botIdx = 0;
    while (seats.length < TABLE_SIZE) {
      seats.push(makeBotPlayer(tableId, botIdx++));
    }
    const chipCount = chipsForType(parentT.type === 'saturday' ? 'saturday' : 'daily');
    seats.forEach((p, i) => { p.chips = chipCount; p.eliminated = false; p.card = null; p.seatIndex = i; });

    const tableT = {
      id: tableId,
      type: parentT.type === 'saturday' ? 'saturday_table' : 'daily_table',
      parentId: parentT.id,
      tableIdx,
      roundNum,
      advanceCount,
      allPlayers: seats,
      players: tablePlayers,
      gameState: null,
      status: 'inProgress',
      winners: [],
      eliminationOrder: [],
      placements: {},
      isSas: false,
    };

    tournaments.set(tableId, tableT);
    parentT.qualifyingTables.push(tableT);

    tablePlayers.forEach(p => {
      io.to(p.id).emit('tournamentStarting', {
        tournamentId: tableId,
        tournamentType: 'daily_table',
        tableNumber: tableIdx + 1,
        totalTables: numTables,
        roundNumber: roundNum,
        advanceCount,
      });
    });

    startTournamentGame(tableT);
  });

  // Safety timeout per round
  if (parentT.finalTableTimer) clearTimeout(parentT.finalTableTimer);
  parentT.finalTableTimer = setTimeout(() => {
    if (parentT.finalTableStarted) return;
    console.log(`[Satellite ${parentT.id}] Round ${roundNum} timeout — force-closing remaining tables`);

    // Force-close any tables that haven't finished yet
    parentT.qualifyingTables.forEach(tableT => {
      if (tableT.status === 'inProgress') {
        forceCloseTable(parentT, tableT);
      }
    });

    // Now collapse with whoever advanced so far
    collapseOrLaunchFinal(parentT);
  }, FINAL_TABLE_TIMEOUT_MS);
}

// Force-close a still-running table when the round timeout fires.
// Takes the top advanceCount alive real players as advancers, eliminates the rest.
function forceCloseTable(parentT, tableT) {
  if (tableT.forceClosed) return; // already handled
  tableT.forceClosed = true;
  tableT.status = 'finished';
  if (tableT.gameState) clearBotTimer(tableT.gameState);

  const advanceCount = tableT.advanceCount || ADVANCE_PER_TABLE;
  const alive = alivePlayers(tableT.allPlayers).filter(p => !p.isBot);
  const allReal = tableT.allPlayers.filter(p => !p.isBot);

  // Top advanceCount by chips remaining (most chips = best surviving position)
  const sorted = alive.slice().sort((a, b) => b.chips - a.chips);
  const advancers = sorted.slice(0, advanceCount);
  const advancerIds = new Set(advancers.map(p => p.id));

  console.log(`[ForceClose] Table ${tableT.id} — ${advancers.length} advance from ${alive.length} still alive`);

  // Send gameOver to all real non-advancers
  allReal.forEach(p => {
    if (!advancerIds.has(p.id)) {
      io.to(p.id).emit('gameOver', {
        winner: { name: advancers[0]?.name || 'Unknown' },
        isTournament: true,
        tournamentType: 'daily_table',
        placements: {},
        eliminated: true,
        message: "Time's up — the round has moved on. You didn't advance.",
      });
    }
  });

  // Register advancers with the parent (skip onQualifyingTableFinished to avoid double-count)
  advancers.forEach(p => {
    if (!p.isBot) parentT.roundAdvancers.push(p);
  });
  parentT.tablesFinished++;
}

function onQualifyingTableFinished(parentT, tableT, advancers) {
  // If the round already collapsed via timeout, this table finished too late — ignore it safely
  if (parentT.finalTableStarted) {
    console.log(`[Satellite ${parentT.id}] Late finish from table ${tableT.id} — round already collapsed, ignoring`);
    return;
  }
  // If this table was already force-closed by the timeout, don't double-count it
  if (tableT.forceClosed) return;

  parentT.tablesFinished++;

  // advancers is an array of real players (up to ADVANCE_PER_TABLE) who survived
  const realAdvancers = (advancers || []).filter(p => !p.isBot);
  realAdvancers.forEach(p => parentT.roundAdvancers.push(p));

  console.log(`[Satellite ${parentT.id}] Round ${tableT.roundNum} Table ${tableT.tableIdx + 1} done — ${realAdvancers.length} advance (${parentT.roundAdvancers.length} total so far)`);

  if (parentT.tablesFinished >= parentT.qualifyingTables.length) {
    if (parentT.finalTableTimer) clearTimeout(parentT.finalTableTimer);
    collapseOrLaunchFinal(parentT);
  }
}

function collapseOrLaunchFinal(parentT) {
  if (parentT.finalTableStarted) return;
  if (parentT.collapsing) return; // prevent race between timeout and last table finishing simultaneously
  parentT.collapsing = true;

  const advancers = [...parentT.roundAdvancers];
  const nextRound = (parentT.currentRound || 1) + 1;

  console.log(`[Satellite ${parentT.id}] Collapse check: ${advancers.length} advancers after round ${parentT.currentRound}`);

  // If we have exactly FINAL_TABLE_SIZE or fewer real players, launch the Final Table
  if (advancers.length <= FINAL_TABLE_SIZE) {
    launchFinalTable(parentT, advancers);
    return;
  }

  // Otherwise run another collapse round
  parentT.roundNumber = nextRound;
  parentT.collapsing = false; // reset so next round can collapse again
  launchRound(parentT, advancers, nextRound);
}

function launchFinalTable(parentT, advancers) {
  if (parentT.finalTableStarted) return;
  parentT.finalTableStarted = true;
  parentT.phase = 'final';

  const finalId = `${parentT.id}_final`;

  // Only real players — no bot fill for the Final Table
  const seats = [...advancers];
  const finalChips = chipsForType(parentT.type === 'saturday' ? 'saturday_final' : 'daily_final');
  seats.forEach((p, i) => { p.chips = finalChips; p.eliminated = false; p.card = null; p.seatIndex = i; });

  const finalT = {
    id: finalId,
    type: 'daily_final',
    parentId: parentT.id,
    allPlayers: seats,
    players: seats,
    gameState: null,
    status: 'inProgress',
    winners: [],
    eliminationOrder: [],
    placements: {},
    isSas: false,
    isFinal: true,
  };

  tournaments.set(finalId, finalT);
  console.log(`[Satellite ${parentT.id}] 🏆 Launching Final Table with ${seats.length} real players`);

  seats.forEach(p => {
    io.to(p.id).emit('advancingToFinal', {
      tournamentId: finalId,
      message: `You advanced to the Final Table!`,
    });
  });

  setTimeout(() => {
    seats.forEach(p => {
      io.to(p.id).emit('tournamentStarting', {
        tournamentId: finalId,
        tournamentType: 'daily_final',
      });
    });
    startTournamentGame(finalT);
  }, 3000);
}

// ─────────────────────────────────────────
//  SHARED GAME LOGIC
// ─────────────────────────────────────────
function makeDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) d.push({ rank: r, suit: s });
  for (let i = d.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function cardValue(card) { return RANK_VALUE[card?.rank] ?? 99; }

function alivePlayers(playerList) {
  return playerList.filter(p => !p.eliminated && p.chips > 0);
}

function nextAliveIndex(playerList, from, step = 1) {
  const n = playerList.length;
  let idx = from;
  for (let i = 0; i < n * 2; i++) {
    idx = ((idx + step) % n + n) % n;
    const p = playerList[idx];
    if (p && !p.eliminated && p.chips > 0) return idx;
  }
  return -1;
}

// Emit game state — each player only sees their own card
function broadcastGameState(playerList, gs, roomOrTournamentId, isTournament = false, isNewRound = false) {
  playerList.forEach(player => {
    if (player.isBot) return;
    const sanitized = playerList.map(p => ({
      id: p.id, name: p.name, chips: p.chips,
      eliminated: p.eliminated, seatIndex: p.seatIndex,
      isBot: p.isBot, avatar: p.avatar,
      isSittingOut: p.isSittingOut || false,
      isGhost: p.isGhost || false,
      card: (p.id === player.id) ? p.card : (p.card ? 'hidden' : null)
    }));
    io.to(player.id).emit('gameState', {
      players: sanitized,
      currentIndex: gs.currentIndex,
      currentPlayerId: playerList[gs.currentIndex]?.id,
      dealerId: playerList[gs.dealerIndex]?.id,
      phase: gs.phase,
      isTournament,
      isNewRound,
      tournamentId: isTournament ? roomOrTournamentId : null
    });
  });
}

// ─────────────────────────────────────────
//  ROOM GAME FLOW
// ─────────────────────────────────────────
function startGame(room) {
  const gs = { deck: [], dealerIndex: 0, currentIndex: 0, turnsTaken: 0, phase: 'playing', botTimer: null };
  room.gameState = gs;
  room.players.forEach(p => { p.chips = CHIPS_START; p.eliminated = false; p.card = null; });
  startRound(room);
}

function startRound(room) {
  const gs = room.gameState;
  if (!gs) return;
  clearBotTimer(gs);
  gs.deck = makeDeck();
  gs.turnsTaken = 0;
  gs.busy = false;
  gs.phase = 'playing';
  alivePlayers(room.players).forEach(p => { p.card = gs.deck.pop(); });
  gs.currentIndex = nextAliveIndex(room.players, gs.dealerIndex, 1);
  broadcastGameState(room.players, gs, room.code, false, true); // isNewRound=true
  scheduleIfBot(gs, room.players, (force) => botAct(room, force), room);
}

function endRound(room) {
  const gs = room.gameState;
  clearBotTimer(gs);
  gs.phase = 'roundEnd';

  const alive = alivePlayers(room.players);
  const minVal = Math.min(...alive.map(p => cardValue(p.card)));
  const losers = alive.filter(p => cardValue(p.card) === minVal);
  losers.forEach(p => { p.chips--; if (p.chips <= 0) p.eliminated = true; });
  io.to(room.code).emit('roundEnded', { players: publicPlayers(room.players), losers: losers.map(p => ({ name: p.name, card: p.card })) });
  const stillAlive = alivePlayers(room.players);
  if (stillAlive.length <= 1) {
    const winner = stillAlive[0] || room.players[0];
    io.to(room.code).emit('gameOver', { winner: { name: winner.name, id: winner.id } });
    room.gameState = null;
    // Forget the finished room after 10 minutes (long enough for "play again")
    setTimeout(() => { if (rooms.get(room.code) === room && !room.gameState) { rooms.delete(room.code); io.emit('lobbyUpdate', getLobbyRooms()); } }, 10 * 60 * 1000);
    return;
  }
  setTimeout(() => {
    if (!room.gameState) return;
    gs.dealerIndex = nextAliveIndex(room.players, gs.dealerIndex, 1);
    room.players.forEach(p => p.card = null);
    startRound(room);
  }, 5000);
}

function advanceTurn(room) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'playing') return;
  gs.turnsTaken++;
  if (gs.turnsTaken >= alivePlayers(room.players).length) { endRound(room); return; }
  gs.currentIndex = nextAliveIndex(room.players, gs.currentIndex, 1);
  broadcastGameState(room.players, gs, room.code, false);
  scheduleIfBot(gs, room.players, (force) => botAct(room, force), room);
}

function handleKeep(room) {
  advanceTurn(room);
}

function handlePass(room) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'playing' || gs.busy) return;
  const fromP = room.players[gs.currentIndex];
  const toP = room.players[nextAliveIndex(room.players, gs.currentIndex, 1)];
  if (!fromP || !toP) return;
  if (toP.card?.rank === 'K') {
    gs.busy = true;
    io.to(room.code).emit('kingBlocked', { blockerName: toP.name, toId: toP.id, card: toP.card });
    setTimeout(() => { gs.busy = false; handleKeep(room); }, 1200);
    return;
  }
  if (fromP.card?.rank === 'K') return handleKeep(room);
  if (gs.turnsTaken + 1 >= alivePlayers(room.players).length) {
    // Last player to act swaps with the deck (same rule as solo)
    const c = gs.deck.pop();
    if (c) fromP.card = c;
    io.to(room.code).emit('deckExchange', { playerId: fromP.id });
  } else {
    [fromP.card, toP.card] = [toP.card, fromP.card];
    io.to(room.code).emit('cardPassed', { fromId: fromP.id, toId: toP.id });
  }
  advanceTurn(room);
}

// force = true when a human ran out of time and the server plays their turn for them
function botAct(room, force = false) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'playing') return;
  const cur = room.players[gs.currentIndex];
  if (!cur || (!cur.isBot && !force)) return;
  const val = cardValue(cur.card);
  const toIdx = nextAliveIndex(room.players, gs.currentIndex, 1);
  const toP = room.players[toIdx];
  const blocked = cur.card?.rank === 'K'; // bots can't see a hidden King either
  const wantPass = !blocked && (val <= 4 || (val <= 8 && Math.random() < 0.55));
  if (wantPass) handlePass(room);
  else handleKeep(room);
}

// ─────────────────────────────────────────
//  TOURNAMENT GAME FLOW
// ─────────────────────────────────────────
function startTournamentGame(t) {
  const gs = { deck: [], dealerIndex: 0, currentIndex: 0, turnsTaken: 0, phase: 'playing', botTimer: null };
  t.gameState = gs;
  startTournamentRound(t);
}

function startTournamentRound(t) {
  const gs = t.gameState;
  if (!gs) return;
  clearBotTimer(gs);
  gs.deck = makeDeck();
  gs.turnsTaken = 0;
  gs.busy = false;
  gs.phase = 'playing';
  alivePlayers(t.allPlayers).forEach(p => { p.card = gs.deck.pop(); });
  gs.currentIndex = nextAliveIndex(t.allPlayers, gs.dealerIndex, 1);
  broadcastGameState(t.allPlayers, gs, t.id, true, true); // isNewRound=true
  scheduleIfBot(gs, t.allPlayers, (force) => tournamentBotAct(t, force), t);
}

function endTournamentRound(t) {
  const gs = t.gameState;
  clearBotTimer(gs);
  gs.phase = 'roundEnd';
  const alive = alivePlayers(t.allPlayers);

  const minVal = Math.min(...alive.map(p => cardValue(p.card)));
  const losers = alive.filter(p => cardValue(p.card) === minVal);
  losers.forEach(p => {
    p.chips--;
    if (p.chips <= 0) {
      p.eliminated = true;
      // Track elimination order for placement
      if (!t.eliminationOrder) t.eliminationOrder = [];
      t.eliminationOrder.push(p.id);
    }
  });

  t.allPlayers.filter(p => !p.isBot).forEach(player => {
    const sanitized = t.allPlayers.map(p => ({
      id: p.id, name: p.name, chips: p.chips, eliminated: p.eliminated,
      seatIndex: p.seatIndex, isBot: p.isBot, avatar: p.avatar,
      card: p.card
    }));
    io.to(player.id).emit('roundEnded', { players: sanitized, losers: losers.map(p => ({ name: p.name, card: p.card })) });
  });

  const stillAlive = alivePlayers(t.allPlayers);
  if (stillAlive.length <= 1) {
    const winner = stillAlive[0] || t.allPlayers[0];
    t.status = 'finished';
    t.winners = [winner.name];

    // Build placements map: socketId -> finishing position
    const humanPlayers = t.allPlayers.filter(p => !p.isBot && !p.isGhost);
    const placements = {};
    placements[winner.id] = 1;
    const eliminated = (t.eliminationOrder || []).filter(id =>
      humanPlayers.find(p => p.id === id)
    );
    eliminated.reverse().forEach((id, idx) => {
      placements[id] = idx + 2;
    });

    // SAS payout: 60% / 25% / 15% of full prize pool — no rake
    // Ghost players (disconnected) receive nothing, and prizes won by bots are not paid out
    let sasPayouts = null;
    if (t.isSas) {
      const allHuman = t.allPlayers.filter(p => !p.isBot); // includes ghosts for pot calc
      // Pot counts at least SAS_MIN_POT_BUYINS buy-ins, so a lone human at a bot-filled table still has a real prize to play for
      const prizePot = Math.max(allHuman.length, SAS_MIN_POT_BUYINS) * t.buyIn;
      sasPayouts = {};
      // Finishing order across ALL seats (bots included): winner first, then last eliminated, and so on.
      // Prizes go by this overall rank, so beating the bots is what earns chips. Prizes won by bots, or by
      // players who disconnected, are not paid out.
      const overallRank = {};
      overallRank[winner.id] = 1;
      (t.eliminationOrder || []).slice().reverse().forEach((id, idx) => {
        if (overallRank[id] === undefined) overallRank[id] = idx + 2;
      });
      const payoutRates = [0.60, 0.25, 0.15];
      humanPlayers.forEach(p => {
        const r = overallRank[p.id];
        sasPayouts[p.id] = (r && r <= payoutRates.length) ? Math.floor(prizePot * payoutRates[r - 1]) : 0;
      });
    }

    // ── QUALIFYING TABLE: notify losers, signal parent satellite ──
    if (t.type === 'daily_table' || t.type === 'saturday_table') {
      const parentT = t.parentId && tournaments.get(t.parentId);
      const advanceCount = t.advanceCount || 1;

      // Determine advancers: top N real non-ghost players by placement
      const advancers = humanPlayers
        .filter(p => !p.isGhost && (placements[p.id] || 99) <= advanceCount)
        .sort((a, b) => (placements[a.id] || 99) - (placements[b.id] || 99));

      const advancerIds = new Set(advancers.map(p => p.id));

      humanPlayers.forEach(player => {
        const isAdvancing = advancerIds.has(player.id);
        if (!isAdvancing) {
          io.to(player.id).emit('gameOver', {
            winner: { name: winner.name, id: winner.id },
            isTournament: true,
            tournamentType: 'daily_table',
            placements,
            sasPayouts: null,
            earnedWeeklyTicket: false,
            eliminated: true,
            message: 'You didn\'t advance. Better luck next time!',
          });
        }
        // Advancing players will get tournamentStarting from launchRound/launchFinalTable
      });

      if (parentT) onQualifyingTableFinished(parentT, t, advancers);
      emitTournamentList();
      return;
    }

    // ── FINAL TABLE: all real players earn a Saturday ticket ──
    t.allPlayers.filter(p => !p.isBot).forEach(player => {
      const playerPlacement = placements[player.id] || 99;
      const earnedWeeklyTicket = t.type === 'daily_final'; // ALL final table players earn a ticket
      const earnedSaturdayTicket = t.type === 'saturday' && playerPlacement === 1;
      io.to(player.id).emit('gameOver', {
        winner: { name: winner.name, id: winner.id },
        allPlayers: t.allPlayers.map(p => ({ id: p.id, name: p.name })),
        isTournament: true,
        tournamentType: t.isSas ? 'sas' : t.type,
        tier: t.tier || null,
        placements,
        sasPayouts,
        buyIn: t.buyIn || null,
        earnedWeeklyTicket,
        earnedSaturdayTicket,
        isFinalTable: t.isFinal || false,
      });
    });
    emitTournamentList();
    return;
  }

  setTimeout(() => {
    if (!t.gameState) return;
    gs.dealerIndex = nextAliveIndex(t.allPlayers, gs.dealerIndex, 1);
    t.allPlayers.forEach(p => p.card = null);
    startTournamentRound(t);
  }, 5000);
}

function advanceTournamentTurn(t) {
  const gs = t.gameState;
  if (!gs || gs.phase !== 'playing') return;
  gs.turnsTaken++;
  if (gs.turnsTaken >= alivePlayers(t.allPlayers).length) { endTournamentRound(t); return; }
  gs.currentIndex = nextAliveIndex(t.allPlayers, gs.currentIndex, 1);
  broadcastGameState(t.allPlayers, gs, t.id, true);
  scheduleIfBot(gs, t.allPlayers, (force) => tournamentBotAct(t, force), t);
}

function tournamentEmit(t, ev, data) {
  t.allPlayers.filter(p => !p.isBot).forEach(p => io.to(p.id).emit(ev, data));
}

// One place for passing at a tournament / Sit & Stay table (humans and bots)
function tournamentDoPass(t) {
  const gs = t.gameState;
  if (!gs || gs.phase !== 'playing' || gs.busy) return;
  const cur = t.allPlayers[gs.currentIndex];
  const toP = t.allPlayers[nextAliveIndex(t.allPlayers, gs.currentIndex, 1)];
  if (!cur || !toP) { advanceTournamentTurn(t); return; }
  if (toP.card?.rank === 'K') {
    gs.busy = true;
    tournamentEmit(t, 'kingBlocked', { blockerName: toP.name, toId: toP.id, card: toP.card });
    setTimeout(() => { gs.busy = false; advanceTournamentTurn(t); }, 1200);
    return;
  }
  if (cur.card?.rank === 'K') { advanceTournamentTurn(t); return; }
  if (gs.turnsTaken + 1 >= alivePlayers(t.allPlayers).length) {
    const c = gs.deck.pop();
    if (c) cur.card = c;
    tournamentEmit(t, 'deckExchange', { playerId: cur.id });
  } else {
    [cur.card, toP.card] = [toP.card, cur.card];
    tournamentEmit(t, 'cardPassed', { fromId: cur.id, toId: toP.id });
  }
  advanceTournamentTurn(t);
}

function tournamentBotAct(t, force = false) {
  const gs = t.gameState;
  if (!gs || gs.phase !== 'playing' || gs.busy) return;
  const cur = t.allPlayers[gs.currentIndex];
  if (!cur || (!cur.isBot && !force)) return;
  const val = cardValue(cur.card);
  const toP = t.allPlayers[nextAliveIndex(t.allPlayers, gs.currentIndex, 1)];
  const blocked = cur.card?.rank === 'K'; // bots can't see a hidden King either
  const wantPass = !blocked && (val <= 4 || (val <= 8 && Math.random() < 0.55));
  if (wantPass) tournamentDoPass(t);
  else advanceTournamentTurn(t);
}

// ─────────────────────────────────────────
//  SHARED BOT SCHEDULING
// ─────────────────────────────────────────
const HUMAN_TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS) || 15000; // 15s to act before strike 1
const MAX_TIMEOUT_STRIKES   = 3;      // strikes before permanent bot conversion

function scheduleIfBot(gs, playerList, actFn, roomOrT) {
  const cur = playerList[gs.currentIndex];

  // If sitting out, act immediately as bot without waiting
  if (cur && !cur.isBot && cur.isSittingOut) {
    // Still away after 3 skipped turns: remove them from the game
    cur.sitOutTurns = (cur.sitOutTurns || 0) + 1;
    if (cur.sitOutTurns > 3) {
      console.log('[Timeout] ' + cur.name + ' removed after sitting out');
      ghostOut(cur);
      if (roomOrT) notifyAwayStatus(roomOrT, playerList, cur, 'left');
    }
    gs.botTimer = setTimeout(() => actFn(true), BOT_DELAY_MS);
    return;
  }

  if (!cur?.isBot) {
    gs.humanTimer = setTimeout(() => {
      const stillCur = playerList[gs.currentIndex];
      if (!stillCur || stillCur.isBot || gs.phase !== 'playing') return;

      stillCur.timeoutStrikes = (stillCur.timeoutStrikes || 0) + 1;
      console.log('[Timeout] ' + stillCur.name + ' strike ' + stillCur.timeoutStrikes + '/' + MAX_TIMEOUT_STRIKES);

      if (stillCur.timeoutStrikes >= MAX_TIMEOUT_STRIKES) {
        // Strike 3 — convert to ghost bot permanently
        stillCur.isBot   = true;
        stillCur.isGhost = true;
        stillCur.name    = stillCur.name + ' (left)';
        console.log('[Timeout] ' + stillCur.name + ' permanently converted to bot');
        // Notify table
        if (roomOrT) notifyAwayStatus(roomOrT, playerList, stillCur, 'left');
      } else if (stillCur.timeoutStrikes >= 2) {
        // Strike 2 — mark sitting out, will be auto-skipped each turn
        stillCur.isSittingOut = true;
        console.log('[Timeout] ' + stillCur.name + ' marked sitting out');
        if (roomOrT) notifyAwayStatus(roomOrT, playerList, stillCur, 'sittingOut');
      } else {
        // Strike 1 — auto-act this turn, warn the table
        console.log('[Timeout] ' + stillCur.name + ' auto-acting (strike 1)');
        if (roomOrT) notifyAwayStatus(roomOrT, playerList, stillCur, 'away');
      }

      actFn(true);   // play the turn for them
    }, HUMAN_TURN_TIMEOUT_MS);
    return;
  }
  gs.botTimer = setTimeout(() => actFn(), BOT_DELAY_MS);
}

// Notify all real players at the table about an away/sitting-out/left player
function notifyAwayStatus(roomOrT, playerList, player, status) {
  const realPlayers = playerList.filter(p => !p.isBot);
  const msgs = {
    away:       '⏳ ' + player.name + ' is taking too long — auto-acting.',
    sittingOut: '💤 ' + player.name + ' is sitting out and will be skipped.',
    left:       '👻 ' + player.name + ' has been removed from the game.',
    back:       '✅ ' + player.name + ' is back.',
  };
  const msg = msgs[status] || '';
  realPlayers.forEach(p => {
    io.to(p.id).emit('playerAwayStatus', { playerId: player.id, playerName: player.name, status, message: msg });
    // Also send updated player list so client can show sitting-out indicator
    io.to(p.id).emit('playerStatusUpdate', {
      playerId: player.id,
      isSittingOut: player.isSittingOut || false,
      isGhost: player.isGhost || false,
    });
  });
}

// Call this when a player successfully acts — resets their timeout strikes
function resetTimeoutStrikes(player) {
  if (player && !player.isBot) {
    player.timeoutStrikes = 0;
    player.sitOutTurns    = 0;
    player.isSittingOut   = false;
  }
}

// Player taps "I'm back": stop auto-play and give them a normal human turn timer again
function resumePlayer(socket) {
  let type = null, ctx = null, list = null, actFn = null;
  const room = socket.data.roomCode && getRoom(socket.data.roomCode);
  const t = socket.data.activeTournamentId && tournaments.get(socket.data.activeTournamentId);
  if (room && room.gameState && room.players.some(p => p.id === socket.id)) {
    type = 'room'; ctx = room; list = room.players; actFn = (force) => botAct(room, force);
  } else if (t && t.gameState && t.allPlayers.some(p => p.id === socket.id)) {
    type = 'tournament'; ctx = t; list = t.allPlayers; actFn = (force) => tournamentBotAct(t, force);
  }
  if (!ctx) return;
  const p = list.find(x => x.id === socket.id);
  if (!p) return;
  if (p.isBot || p.isGhost) {
    socket.emit('resumeResult', { ok: false, message: 'You were removed from this game for being away too long.' });
    return;
  }
  resetTimeoutStrikes(p);
  notifyAwayStatus(ctx, list, p, 'back');
  // If it is their turn right now, cancel the pending auto-play and restart a normal turn
  const gs = ctx.gameState;
  if (gs && gs.phase === 'playing' && list[gs.currentIndex]?.id === p.id && !gs.busy) {
    clearBotTimer(gs);
    scheduleIfBot(gs, list, actFn, ctx);
  }
  socket.emit('resumeResult', { ok: true });
}

function clearBotTimer(gs) {
  if (gs?.botTimer)   { clearTimeout(gs.botTimer);   gs.botTimer   = null; }
  if (gs?.humanTimer) { clearTimeout(gs.humanTimer); gs.humanTimer = null; }
}

// ─────────────────────────────────────────
//  SOCKET EVENTS
// ─────────────────────────────────────────
io.on('connection', socket => {
  console.log('connected:', socket.id);
  // New clients get the current lists once; after that only changes are pushed
  socket.emit('sasQueues', getPublicSasQueues());
  socket.emit('tournamentList', getPublicTournaments());

  // Ignore floods (more than 40 events a second)
  socket.use((packet, next) => {
    const now = Date.now();
    if (now - (socket._win || 0) > 1000) { socket._win = now; socket._cnt = 0; }
    if (++socket._cnt <= 40) next();
  });
  // A handler that throws (e.g. an empty or malformed payload) must not stop the server
  const _on = socket.on.bind(socket);
  socket.on = (ev, fn) => _on(ev, (...args) => { try { fn(...args); } catch (e) { console.error('[socket ' + ev + ']', e.message); } });

  // Send initial data
  socket.emit('tournamentList', getPublicTournaments());
  socket.emit('lobbyUpdate', getLobbyRooms());
  socket.emit('sasQueues', getPublicSasQueues());

  // ── Client requests tournament list explicitly
  socket.on('getTournaments', () => {
    socket.emit('tournamentList', getPublicTournaments());
    socket.emit('sasQueues', getPublicSasQueues());
  });

  // ── Sit & Stay: join a queue
  socket.on('joinSasQueue', ({ sasId, name, avatar } = {}) => {
    ensureSasQueues();
    const q = sasQueues.get(sasId);
    const prev = socket.data.sasQueueId && sasQueues.get(socket.data.sasQueueId);
    if (prev && prev.status === 'registering' && prev.players.some(p => p.id === socket.id)) { socket.emit('error', 'Already in a queue.'); return; }
    if (!q) { socket.emit('error', 'Queue not found.'); return; }
    if (q.status !== 'registering') { socket.emit('error', 'This game has already started.'); return; }
    if (q.players.find(p => p.id === socket.id)) { socket.emit('error', 'Already in this queue.'); return; }
    if (q.players.length >= 8) { socket.emit('error', 'Queue is full.'); return; }

    const player = makeHuman(socket, name, avatar, q.players.length);
    q.players.push(player);
    socket.join(sasId);
    socket.data.sasQueueId = sasId;
    socket.data.playerName = player.name;
    socket.data.playerAvatar = player.avatar;

    // Tell the joiner they're in
    socket.emit('sasJoined', {
      sasId,
      tier: q.tier,
      label: q.label,
      buyIn: q.buyIn,
      startTime: q.startTime,
      playerCount: q.players.length,
    });
    // Tell everyone already in the room about the updated count
    socket.to(sasId).emit('sasPlayerUpdate', {
      playerCount: q.players.length,
      startTime: q.startTime,
    });
    emitSasQueues();
  });

  // ── Sit & Stay: leave queue
  socket.on('leaveSasQueue', () => {
    const sasId = socket.data.sasQueueId;
    if (!sasId) return;
    const q = sasQueues.get(sasId);
    if (q && q.status === 'registering') {
      q.players = q.players.filter(p => p.id !== socket.id);
      emitSasQueues();
    }
    socket.leave(sasId);
    socket.data.sasQueueId = null;
  });

  // Legacy leaveSitAndStay support
  socket.on('leaveSitAndStay', () => {
    const sasId = socket.data.sasQueueId;
    if (!sasId) return;
    const q = sasQueues.get(sasId);
    if (q && q.status === 'registering') {
      q.players = q.players.filter(p => p.id !== socket.id);
      emitSasQueues();
    }
    socket.leave(sasId);
    socket.data.sasQueueId = null;
  });

  // ── Tournament registration
  socket.on('registerTournament', ({ tournamentId, name, avatar, ticketType } = {}) => {
    const t = tournaments.get(tournamentId);
    if (!t) { socket.emit('error', 'Tournament not found.'); return; }
    if (t.status !== 'registering') { socket.emit('error', 'Registration is closed.'); return; }
    if (t.players.length >= maxPlayersForType(t.type)) { socket.emit('error', 'Tournament is full.'); return; }
    if (t.players.find(p => p.id === socket.id)) { socket.emit('error', 'Already registered.'); return; }

    // Ticket-gated tournaments: client already spent the ticket via Firestore
    // Satellites (daily type) are free — no ticket check needed
    // Saturday championships require a saturday ticket
    if (t.type === 'saturday' && ticketType !== 'saturday') {
      socket.emit('error', 'Saturday Ticket required.'); return;
    }

    const player = makeHuman(socket, name, avatar, t.players.length);
    t.players.push(player);
    socket.join(tournamentId);
    socket.data.tournamentId = tournamentId;
    socket.data.tournamentType = t.type;
    socket.data.playerName = player.name;
    socket.data.playerAvatar = player.avatar;

    socket.emit('registeredTournament', { tournamentId, tournamentType: t.type, playerCount: t.players.length });
    emitTournamentList();
  });

  socket.on('unregisterTournament', ({ tournamentId } = {}) => {
    const t = tournaments.get(tournamentId);
    if (!t || t.status !== 'registering') return;
    t.players = t.players.filter(p => p.id !== socket.id);
    socket.leave(tournamentId);
    socket.data.tournamentId = null;
    emitTournamentList();
  });

  // ── Tournament in-game actions
  socket.on('tournamentKeep', () => {
    const tid = socket.data.activeTournamentId;
    const t = tid && tournaments.get(tid);
    if (!t?.gameState || t.gameState.busy) return;
    const cur = t.allPlayers[t.gameState.currentIndex];
    if (cur?.id !== socket.id) return;
    clearBotTimer(t.gameState);
    resetTimeoutStrikes(cur);
    advanceTournamentTurn(t);
  });

  socket.on('tournamentPass', () => {
    const tid = socket.data.activeTournamentId;
    const t = tid && tournaments.get(tid);
    if (!t?.gameState || t.gameState.busy) return;
    const cur = t.allPlayers[t.gameState.currentIndex];
    if (cur?.id !== socket.id) return;
    clearBotTimer(t.gameState);
    resetTimeoutStrikes(cur);
    tournamentDoPass(t);
  });

  // When tournament starts, move player to active game (only if they really have a seat there)
  socket.on('readyForTournament', ({ tournamentId } = {}) => {
    const t = tournaments.get(tournamentId);
    if (!t || !(t.allPlayers || t.players || []).some(p => p.id === socket.id)) return;
    socket.data.activeTournamentId = tournamentId;
  });

  // Leave a running tournament / Sit & Stay table: bot takes the seat right away
  socket.on('leaveTournamentMidGame', () => {
    const tid = socket.data.activeTournamentId;
    const t = tid && tournaments.get(tid);
    if (!t?.gameState) return;
    const p = t.allPlayers.find(p => p.id === socket.id);
    socket.leave(tid);
    socket.data.activeTournamentId = null;
    if (!p || p.isBot) return;
    dropReconnect(p);
    ghostOut(p);
    wakeIfTurn('tournament', t, p);
  });

  // ── Room events
  // Take this socket out of its current private room (if any)
  function leaveRoomFor(sock) {
    const code = sock.data.roomCode;
    const room = code && getRoom(code);
    sock.data.roomCode = null;
    if (!room) return;
    sock.leave(code);
    const p = room.players.find(x => x.id === sock.id);
    if (p) {
      if (room.gameState) { dropReconnect(p); ghostOut(p); wakeIfTurn('room', room, p); }
      else room.players = room.players.filter(x => x !== p);
    }
    if (!humansIn(room.players)) closeRoom(room);
    else if (!room.gameState) io.to(code).emit('playerList', publicPlayers(room.players));
    io.emit('lobbyUpdate', getLobbyRooms());
  }

  socket.on('leaveRoom', () => leaveRoomFor(socket));

  socket.on('createRoom', ({ name, seats, mode, avatar } = {}) => {
    leaveRoomFor(socket);
    const code = Math.random().toString(36).slice(2,8).toUpperCase();
    const nSeats = Math.min(10, Math.max(2, parseInt(seats, 10) || 6));
    const room = makeRoom(code, { seats: nSeats, mode: clean(mode, 20) || 'Classic' });
    rooms.set(code, room);
    const player = makeHuman(socket, name, avatar, 0);
    room.players.push(player);
    socket.join(code);
    socket.data.roomCode = code;
    socket.emit('roomCreated', { code, players: publicPlayers(room.players) });
    io.emit('lobbyUpdate', getLobbyRooms());
  });

  socket.on('joinRoom', ({ name, code, avatar } = {}) => {
    const room = getRoom(String(code || '').toUpperCase());
    if (!room) { socket.emit('error', 'Room not found.'); return; }
    if (room.gameState) { socket.emit('error', 'Game already in progress.'); return; }
    if (room.players.some(p => p.id === socket.id)) return;
    if (room.players.length >= (room.options.seats || 8)) { socket.emit('error', 'Room is full.'); return; }
    leaveRoomFor(socket);
    const player = makeHuman(socket, name, avatar, room.players.length);
    room.players.push(player);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.emit('joinedRoom', { code: room.code, players: publicPlayers(room.players) });
    io.to(room.code).emit('playerList', publicPlayers(room.players));
    io.emit('lobbyUpdate', getLobbyRooms());
  });

  socket.on('startGame', () => {
    const room = getRoom(socket.data.roomCode);
    // Only the host (first seat), and only when no game is running
    if (!room || room.gameState || room.players[0]?.id !== socket.id) return;
    let botCount = 0;
    while (room.players.length < (room.options.seats || 6)) {
      room.players.push({ id: `bot_${Date.now()}_${botCount}`, name: BOT_NAMES[botCount % BOT_NAMES.length], chips: CHIPS_START, eliminated: false, card: null, seatIndex: room.players.length, isBot: true, avatar: BOT_AVATARS[botCount % BOT_AVATARS.length] });
      botCount++;
    }
    startGame(room);
    io.emit('lobbyUpdate', getLobbyRooms());
  });

  // ── Emotes (whitelisted, rate limited, relayed to everyone at the table) ──
  socket.on('emote', (d) => {
    const i = Number(d && d.e);
    if (!Number.isInteger(i) || i < 0 || i > 5) return;
    const now = Date.now();
    if (now - (socket.data.lastEmote || 0) < 1500) return;
    socket.data.lastEmote = now;
    const payload = { id: socket.id, e: i };
    const room = getRoom(socket.data.roomCode);
    if (room) { room.players.filter(p => !p.isBot).forEach(p => io.to(p.id).emit('emote', payload)); return; }
    const t = socket.data.activeTournamentId && tournaments.get(socket.data.activeTournamentId);
    if (t) tournamentEmit(t, 'emote', payload);
  });

  socket.on('imBack', () => resumePlayer(socket));

  socket.on('keep', () => {
    const room = getRoom(socket.data.roomCode);
    if (!room?.gameState || room.gameState.busy) return;
    const cur = room.players[room.gameState.currentIndex];
    if (cur?.id !== socket.id) return;
    clearBotTimer(room.gameState);
    resetTimeoutStrikes(cur);
    handleKeep(room);
  });

  socket.on('pass', () => {
    const room = getRoom(socket.data.roomCode);
    if (!room?.gameState || room.gameState.busy) return;
    const cur = room.players[room.gameState.currentIndex];
    if (cur?.id !== socket.id) return;
    clearBotTimer(room.gameState);
    resetTimeoutStrikes(cur);
    handlePass(room);
  });

  socket.on('disconnect', () => {
    // ── Private room ──
    const code = socket.data.roomCode;
    if (code) {
      const room = getRoom(code);
      if (room) {
        if (room.gameState) {
          const p = room.players.find(p => p.id === socket.id);
          if (p && !p.isBot) {
            // Hold their spot — don't convert to bot yet
            holdSpotForReconnect(p, code, 'room', room);
          }
        } else {
          room.players = room.players.filter(p => p.id !== socket.id);
          if (!humansIn(room.players)) rooms.delete(code);
          else io.to(code).emit('playerList', publicPlayers(room.players));
        }
        io.emit('lobbyUpdate', getLobbyRooms());
      }
    }

    // ── SAS queue ──
    const sasId = socket.data.sasQueueId;
    if (sasId) {
      const q = sasQueues.get(sasId);
      if (q && q.status === 'registering') {
        q.players = q.players.filter(p => p.id !== socket.id);
        emitSasQueues();
        // Refund the buy-in — player disconnected before game started
        socket.emit('sasQueueRefund', { buyIn: q.buyIn, reason: 'You were disconnected from the queue. Your chips have been refunded.' });
      }
    }

    // ── Tournament registration (not yet started) ──
    const tid = socket.data.tournamentId;
    if (tid) {
      const t = tournaments.get(tid);
      if (t && t.status === 'registering') {
        t.players = t.players.filter(p => p.id !== socket.id);
        emitTournamentList();
      }
    }

    // ── Tournament mid-game (active table) ──
    const activeTid = socket.data.activeTournamentId;
    if (activeTid) {
      const t = tournaments.get(activeTid);
      if (t && t.gameState && t.status === 'inProgress') {
        const p = t.allPlayers.find(p => p.id === socket.id);
        if (p && !p.isBot) {
          // Hold their spot for 30 seconds before converting to bot
          holdSpotForReconnect(p, activeTid, 'tournament', t);
        }
      }
    }
  });

  // ── Reconnect: client sends their name + context ID to reclaim their spot ──
  socket.on('reconnectPlayer', ({ token, contextId } = {}) => {
    const entry = typeof token === 'string' ? reconnectMap.get(token) : null;
    if (!entry || entry.contextId !== contextId) {
      socket.emit('reconnectFailed', { message: 'Reconnect window expired or game not found.' });
      return;
    }
    clearTimeout(entry.timer);
    reconnectMap.delete(token);

    const { player, type, contextObj } = entry;
    player.id = socket.id;   // swap in the new socket
    player.timeoutStrikes = 0;
    player.isSittingOut = false;
    socket.data.playerName = player.name;

    if (type === 'tournament') {
      const t = contextObj;
      socket.data.activeTournamentId = contextId;
      socket.join(contextId);
      if (t.gameState) {
        socket.emit('reconnected', { tournamentId: contextId });
        broadcastGameState(t.allPlayers, t.gameState, contextId, true);
      }
      console.log('[Reconnect] ' + player.name + ' reconnected to tournament ' + contextId);
    } else if (type === 'room') {
      const room = contextObj;
      socket.data.roomCode = contextId;
      socket.join(contextId);
      if (room.gameState) {
        socket.emit('reconnected', { roomCode: contextId });
        broadcastGameState(room.players, room.gameState, contextId, false);
      }
      console.log('[Reconnect] ' + player.name + ' reconnected to room ' + contextId);
    }
  });
});

function getLobbyRooms() {
  return Array.from(rooms.values())
    .filter(r => r.players.length > 0)
    .map(r => ({ code: r.code, playerCount: r.players.length, maxPlayers: r.options.seats || 8, inProgress: !!r.gameState, mode: r.options.mode || 'Classic' }));
}

// ─────────────────────────────────────────
//  SIT & STAY TIERED SYSTEM
// ─────────────────────────────────────────

// Minimum number of buy-ins in a Sit & Stay prize pool (empty seats are bot-filled)
const SAS_MIN_POT_BUYINS = 4;

// Tier definitions — 4 tiers, matching client SAS_BUYIN
const SAS_TIERS = {
  tier50:    { buyIn: 100,  label: '100',   color: '#5dcaa5', botFill: true },
  tier250:   { buyIn: 300,  label: '300',   color: '#c8a23c', botFill: true },
  tier500:   { buyIn: 750,  label: '750',   color: '#e08030', botFill: true },
  tier1000:  { buyIn: 2000, label: '2,000', color: '#cce8ff', botFill: true },
};

// 4-slot repeating rotation per hour (slots 0–19, each = 3 minutes)
// Strict ordered cycle: bronze → silver → gold → platinum → repeat
const SAS_ROTATION = [
  'tier50',    // :00
  'tier250',   // :03
  'tier500',   // :06
  'tier1000',  // :09
  'tier50',    // :12
  'tier250',   // :15
  'tier500',   // :18
  'tier1000',  // :21
  'tier50',    // :24
  'tier250',   // :27
  'tier500',   // :30
  'tier1000',  // :33
  'tier50',    // :36
  'tier250',   // :39
  'tier500',   // :42
  'tier1000',  // :45
  'tier50',    // :48
  'tier250',   // :51
  'tier500',   // :54
  'tier1000',  // :57
];

// Map of active queues: sasId -> queue object
const sasQueues = new Map();

function getSasId(startTime, tier) {
  return `sas_${tier}_${startTime}`;
}

// Get start time for a given rotation slot index (0-19) in a given hour epoch
function slotStartTime(hourEpoch, slotIdx) {
  return hourEpoch + slotIdx * 3 * 60 * 1000;
}

// Build all SAS slots for upcoming windows
function ensureSasQueues(windowHours = 16) {
  const now = Date.now();
  // Round down to current hour
  const currentHour = Math.floor(now / (60 * 60 * 1000)) * (60 * 60 * 1000);

  for (let h = 0; h <= windowHours; h++) {
    const hourEpoch = currentHour + h * 60 * 60 * 1000;
    SAS_ROTATION.forEach((tier, slotIdx) => {
      const startTime = slotStartTime(hourEpoch, slotIdx);
      if (startTime < now - 5 * 60 * 1000) return; // skip past slots
      const id = getSasId(startTime, tier);
      if (!sasQueues.has(id)) {
        sasQueues.set(id, {
          id,
          tier,
          startTime,
          buyIn: SAS_TIERS[tier].buyIn,
          label: SAS_TIERS[tier].label,
          color: SAS_TIERS[tier].color,
          botFill: SAS_TIERS[tier].botFill,
          players: [],
          status: 'registering',
          gameStarted: false,
        });
      }
    });
  }

  // Clean up old queues
  const cutoff = now - 60 * 60 * 1000;
  for (const [id, q] of sasQueues.entries()) {
    if (q.startTime < cutoff) sasQueues.delete(id);
  }
}

function getPublicSasQueues() {
  ensureSasQueues();
  const now = Date.now();
  return Array.from(sasQueues.values())
    .filter(q => q.startTime >= now - 10 * 60 * 1000 && q.startTime <= now + 3 * 60 * 60 * 1000)
    .sort((a, b) => a.startTime - b.startTime)
    .map(q => ({
      id: q.id,
      tier: q.tier,
      label: q.label,
      color: q.color,
      buyIn: q.buyIn,
      startTime: q.startTime,
      playerCount: q.players.length,
      maxPlayers: 8,
      status: q.status,
      botFill: q.botFill,
    }));
}

function startSasGame(q) {
  if (q.gameStarted) return;
  q.gameStarted = true;
  q.status = 'inProgress';

  const seats = [...q.players];
  if (q.botFill) {
    let botIdx = 0;
    while (seats.length < 8) {
      seats.push({
        id: `bot_${q.id}_${botIdx}`,
        name: BOT_NAMES[botIdx % BOT_NAMES.length],
        avatar: BOT_AVATARS[botIdx % BOT_AVATARS.length],
        chips: CHIPS_START, eliminated: false, card: null,
        seatIndex: seats.length, isBot: true
      });
      botIdx++;
    }
  } else if (seats.length < 2) {
    // Not enough real players, cancel
    q.status = 'cancelled';
    q.players.forEach(p => {
      io.to(p.id).emit('sasQueueCancelled', { message: 'Not enough players joined. Your chips have been refunded.', refundBuyIn: q.buyIn });
    });
    emitSasQueues();
    return;
  }

  seats.forEach((p, i) => { p.chips = CHIPS_START; p.eliminated = false; p.card = null; p.seatIndex = i; });

  // Create a virtual tournament object to reuse tournament game logic
  const t = {
    id: q.id,
    type: 'sas',
    tier: q.tier,
    buyIn: q.buyIn,
    allPlayers: seats,
    players: q.players,
    gameState: null,
    status: 'inProgress',
    winners: [],
    eliminationOrder: [],
    placements: {},
    isSas: true,
  };
  tournaments.set(q.id, t);

  // Notify players
  q.players.forEach(p => {
    io.to(p.id).emit('tournamentStarting', { tournamentId: q.id, tournamentType: 'sas', tier: q.tier, buyIn: q.buyIn });
  });

  startTournamentGame(t);
  emitSasQueues();
}

// Check SAS queues every 5s
setInterval(() => {
  ensureSasQueues();
  const now = Date.now();
  for (const q of sasQueues.values()) {
    if (q.status === 'registering' && now >= q.startTime && !q.gameStarted) {
      startSasGame(q);
    }
  }
  emitSasQueues();
}, 5000);

// Periodic cleanup of stale reconnect entries (safety net — timers should handle this)
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of reconnectMap.entries()) {
    // If the timer has somehow not fired after 2x grace period, clean up
    if (!entry.timer) reconnectMap.delete(key);
  }
}, RECONNECT_GRACE_MS * 2);

// Generate tournament schedule on startup
ensureTournamentsExist();
const counts = { micro: 0, daily: 0, saturday: 0 };
for (const t of tournaments.values()) counts[t.type] = (counts[t.type] || 0) + 1;
console.log(`Tournaments generated → micro: ${counts.micro}, daily: ${counts.daily}, saturday: ${counts.saturday}`);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running → http://localhost:${PORT}`));
