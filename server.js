import crypto from 'node:crypto';
import { OBJECTS, OTHERS } from './words.js';

const INVALID_MOVE = 'INVALID_MOVE';

// Timings and sizes. Exported so the tests can change them.
export const config = {
  memorizeMs: 10000, // how long the list is on screen
  raceBaseMs: 60000, // the race lasts this long ...
  racePerItemMs: 5000, // ... plus this much per word
  revealMs: 8000, // the answer stays up this long
  clueMs: 30000, // a clue every 30 seconds
  startLen: 10, // words in round 1
  maxLen: 40, // the list stops growing here
};
export const lengthFor = (round) => Math.min(config.startLen + round - 1, config.maxLen);
const raceMs = (len) => config.raceBaseMs + config.racePerItemMs * len;

const isSeat = (id) => id !== null && id !== undefined && id !== '';

// Every move carries a sequence number, so a resent move is applied once and in order.
function takeSeq(G, id, seq) {
  if (seq !== (G.seqs[id] || 0) + 1) return false;
  G.seqs[id] = seq;
  return true;
}
const accept = (G, playerID, seq) => isSeat(playerID) && takeSeq(G, playerID, seq);

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// About 80% objects, the rest animals, foods and places, in a random order
function pickWords(len) {
  const others = Math.min(OTHERS.length, Math.round(len * 0.2));
  return shuffle([...shuffle(OBJECTS).slice(0, len - others), ...shuffle(OTHERS).slice(0, others)]);
}

function setTimer(G, ms) {
  G.until = Date.now() + ms;
  G.timerSeq += 1;
}

function member(G, id) {
  if (!G.members[id]) G.members[id] = { points: 0, wins: 0, missed: 0, away: false };
  return G.members[id];
}

const racingNow = (G) => G.phase === 'race' || (G.phase === 'paused' && G.paused.resume === 'race');
const progressOf = (G, id) => {
  const c = G.checks[id];
  return c && c.round === G.round ? c.correct.filter(Boolean).length : 0;
};

function startRound(G) {
  G.round += 1;
  G.answer = pickWords(lengthFor(G.round));
  G.scramble = null;
  G.checks = {};
  G.active = {};
  G.clues = [];
  G.clueAt = null;
  G.phase = 'memorize';
  setTimer(G, config.memorizeMs);
}

function startRace(G) {
  let s = shuffle(G.answer);
  while (s.every((w, i) => w === G.answer[i])) s = shuffle(G.answer);
  G.scramble = s;
  G.phase = 'race';
  G.raceStart = Date.now();
  G.raceBanked = 0;
  G.clueAt = Date.now() + config.clueMs;
  G.clueSeq += 1;
  setTimer(G, raceMs(G.answer.length));
}

// A clue reveals where one word belongs: first the top, then the bottom, then random spots.
function addClue(G) {
  const len = G.answer.length;
  const known = new Set(G.clues.map((c) => c.pos));
  const free = [...Array(len).keys()].filter((i) => !known.has(i));
  if (free.length === 0) return false;
  let pos;
  if (!known.has(0)) pos = 0;
  else if (!known.has(len - 1)) pos = len - 1;
  else pos = free[crypto.randomInt(free.length)];
  G.clues.push({ pos, word: G.answer[pos] });
  return free.length > 1;
}

function endRace(G, winner) {
  const len = G.answer.length;
  const now = Date.now();
  if (!winner && Object.keys(G.active).length === 0) {
    // Nobody even tried: stop and ask if anyone is still there
    for (const id of Object.keys(G.members)) G.members[id].missed += 1;
    G.phase = 'checkin';
    G.until = null;
    G.clueAt = null;
    G.timerSeq += 1;
    return;
  }
  const progress = {};
  for (const id of Object.keys(G.members)) {
    const mb = G.members[id];
    progress[id] = progressOf(G, id);
    mb.missed = G.active[id] ? 0 : mb.missed + 1;
  }
  if (winner) {
    G.members[winner].points += len;
    G.members[winner].wins += 1;
  }
  G.last = {
    round: G.round,
    len,
    answer: [...G.answer],
    winner: winner || null,
    ms: winner ? G.raceBanked + now - G.raceStart : null,
    progress,
  };
  G.clueAt = null;
  G.phase = 'reveal';
  setTimer(G, config.revealMs);
}

export const game = {
  name: 'memory-race',
  minPlayers: 16,
  maxPlayers: 16,

  // Everyone acts at the same time, with no turns
  turn: { activePlayers: { all: null } },

  setup: () => ({
    phase: 'idle', // idle -> memorize -> race -> reveal -> memorize ... (or checkin, or paused)
    round: 0,
    until: null, // server only, never sent
    timerSeq: 0,
    members: {},
    answer: [], // the list in the right order, hidden during the race
    scramble: null, // the same words in a shuffled order, for the race
    checks: {}, // player id -> their latest arrangement and which spots are right
    active: {}, // who has tried this round
    clues: [],
    clueAt: null, // server only, never sent
    clueSeq: 0,
    raceStart: 0,
    raceBanked: 0,
    last: null,
    paused: null,
    seqs: {},
  }),

  moves: {
    // A phone says "I'm here". The first one starts the game.
    hello: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        const mb = member(G, playerID);
        mb.away = false;
        mb.missed = 0;
        if (G.phase === 'idle' || G.phase === 'checkin') startRound(G);
      },
    },

    // "Here is my order." order[i] is the position in the shuffled list of the word I put
    // in spot i. The server answers with which spots are right. A full match wins the round.
    check: {
      client: false,
      move: ({ G, playerID }, seq, round, order) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        if (G.phase !== 'race' || round !== G.round || Date.now() >= G.until) return;
        const len = G.answer.length;
        if (!Array.isArray(order) || order.length !== len) return;
        const seen = new Set();
        for (const v of order) {
          if (!Number.isInteger(v) || v < 0 || v >= len || seen.has(v)) return;
          seen.add(v);
        }
        const mb = member(G, playerID);
        mb.away = false;
        const correct = order.map((v, i) => G.scramble[v] === G.answer[i]);
        G.checks[playerID] = { round: G.round, order: [...order], correct };
        G.active[playerID] = true;
        if (correct.every(Boolean)) endRace(G, playerID);
      },
    },

    // Any phone can move play on when a clock has run out. The server checks the time itself.
    tick: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        const now = Date.now();
        if (G.phase === 'race' && G.clueAt !== null && now >= G.clueAt) {
          const more = addClue(G);
          G.clueAt = more ? now + config.clueMs : null;
          G.clueSeq += 1;
        }
        if (G.until === null || now < G.until) return;
        if (G.phase === 'memorize') startRace(G);
        else if (G.phase === 'race') endRace(G, null);
        else if (G.phase === 'reveal') startRound(G);
      },
    },

    pause: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        if (!['memorize', 'race', 'reveal'].includes(G.phase) || !G.members[playerID]) return;
        const now = Date.now();
        G.paused = {
          by: playerID,
          left: Math.max(0, G.until - now),
          resume: G.phase,
          clueLeft: G.phase === 'race' && G.clueAt !== null ? Math.max(0, G.clueAt - now) : null,
        };
        if (G.phase === 'race') G.raceBanked += now - G.raceStart;
        G.phase = 'paused';
        G.until = null;
        G.clueAt = null;
        G.timerSeq += 1;
      },
    },

    resume: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        if (G.phase !== 'paused' || !G.members[playerID]) return;
        const now = Date.now();
        G.phase = G.paused.resume;
        setTimer(G, Math.max(G.paused.left, 1500));
        if (G.phase === 'race') {
          G.raceStart = now;
          if (G.paused.clueLeft !== null) G.clueAt = now + Math.max(G.paused.clueLeft, 1500);
          G.clueSeq += 1;
        }
        G.paused = null;
      },
    },

    // "Yes, I'm still here": carries on after a round nobody played
    imHere: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        if (G.phase !== 'checkin') return;
        member(G, playerID).missed = 0;
        startRound(G);
      },
    },

    goAway: {
      client: false,
      move: ({ G, playerID }, seq) => {
        if (!accept(G, playerID, seq)) return INVALID_MOVE;
        if (G.members[playerID]) G.members[playerID].away = true;
      },
    },
  },

  // THE PRIVACY RULES:
  //  - the list is sent only while it is meant to be on screen (and never while paused)
  //  - during the race nobody receives the right order, only the shuffled words
  //  - you see which of YOUR spots are right; others only see how many spots are right
  //  - clocks are sent as time left, never as deadlines
  playerView: ({ G, playerID }) => {
    const isPlayer = isSeat(playerID);
    const racing = racingNow(G);
    const now = Date.now();
    const members = {};
    for (const id of Object.keys(G.members)) {
      const mb = G.members[id];
      members[id] = {
        points: mb.points,
        wins: mb.wins,
        away: mb.away,
        idle: mb.missed >= 2,
        progress: racing ? progressOf(G, id) : 0,
        working: racing && !!G.active[id],
      };
    }
    let timer = null;
    if (['memorize', 'race', 'reveal'].includes(G.phase)) {
      timer = { id: `t${G.timerSeq}`, kind: G.phase, left: Math.max(0, G.until - now) };
    }
    const clue =
      G.phase === 'race' && G.clueAt !== null ? { id: `c${G.clueSeq}`, left: Math.max(0, G.clueAt - now) } : null;
    const mine = isPlayer ? G.checks[playerID] : null;
    return {
      phase: G.phase,
      round: G.round,
      len: G.answer.length,
      list: G.phase === 'memorize' ? G.answer : null,
      scramble: racing ? G.scramble : null,
      clues: racing ? G.clues : [],
      timer,
      clue,
      members,
      mine:
        mine && mine.round === G.round && (racing || G.phase === 'reveal')
          ? { order: mine.order, correct: mine.correct }
          : null,
      last: G.last,
      paused: G.paused ? { by: G.paused.by } : null,
      mySeq: isPlayer ? G.seqs[playerID] || 0 : 0,
    };
  },
};
