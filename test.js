import { game, config, lengthFor } from './server.js';
import { OBJECTS, OTHERS } from './words.js';

let failures = 0;
const check = (label, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', label);
  if (!ok) failures++;
};
const REJECT = 'INVALID_MOVE';
const random = { Shuffle: (a) => [...a] };

function newGame() {
  const ctx = { numPlayers: 16, currentPlayer: '0' };
  const G = game.setup({ ctx, random });
  const g = {
    G,
    play: (name, id, ...args) => game.moves[name].move({ G, ctx, playerID: id, random }, ...args),
    view: (id) => game.playerView({ G, ctx, playerID: id }),
    expire: () => { if (G.until) G.until = Date.now() - 1; },
  };
  const seq = (id) => (G.seqs[id] || 0) + 1;
  for (const m of ['hello', 'tick', 'pause', 'resume', 'imHere', 'goAway']) g[m] = (id) => g.play(m, id, seq(id));
  g.check = (id, order, round = G.round) => g.play('check', id, seq(id), round, order);
  // The correct arrangement, worked out by peeking at the secret answer
  g.solution = () => G.answer.map((w) => G.scramble.indexOf(w));
  g.toRace = () => { g.expire(); g.tick('1'); };
  return g;
}

// ---- Words and lengths ----
{
  const all = [...OBJECTS, ...OTHERS];
  check('every word is unique', new Set(all).size === all.length);
  check('there are enough words for the longest list', OBJECTS.length >= 32 && OTHERS.length >= 8);
  check('round 1 has 10 words and each round adds one', lengthFor(1) === 10 && lengthFor(2) === 11 && lengthFor(6) === 15);
  check('the list stops growing at the maximum', lengthFor(500) === config.maxLen);
}

// ---- Joining and the memorize phase ----
{
  const g = newGame();
  check('the game waits for the first player', g.G.phase === 'idle' && g.view(null).timer === null);
  check('a spectator cannot join in', g.play('hello', null, 1) === REJECT);
  check('a wrong sequence number is rejected', g.play('hello', '1', 5) === REJECT);
  g.hello('1');
  const v = g.view(null);
  check('the first player starts round 1 with 10 different words', v.phase === 'memorize' && v.round === 1 && v.list.length === 10 && new Set(v.list).size === 10);
  check('the list is on screen for 10 seconds', v.timer.kind === 'memorize' && v.timer.left > 9000 && v.timer.left <= config.memorizeMs);
  check('nobody receives a deadline', !JSON.stringify(v).includes('until') && !JSON.stringify(v).includes('clueAt'));
  g.hello('2');
  check('a second player can join mid-round', Object.keys(g.G.members).length === 2 && g.G.round === 1);
  g.tick('1');
  check('a tick before time is up changes nothing', g.G.phase === 'memorize');
  check('checking is ignored during memorizing', g.check('1', [...Array(10).keys()]) === undefined && Object.keys(g.G.checks).length === 0);
}

// ---- The race, feedback and privacy ----
{
  const g = newGame();
  g.hello('1');
  g.hello('2');
  g.toRace();
  const tv = g.view(null);
  check('the list disappears when the race starts', tv.phase === 'race' && tv.list === null);
  check('everyone gets the same 10 words, shuffled', tv.scramble.length === 10 && [...tv.scramble].sort().join() === [...g.G.answer].sort().join());
  check('the shuffled order is never the right order', tv.scramble.some((w, i) => w !== g.G.answer[i]));
  check('the race has a clock and a clue clock', tv.timer.kind === 'race' && tv.timer.left > 100000 && tv.clue.left > 29000 && tv.clue.left <= config.clueMs);
  check('nobody receives the answer during the race', tv.last === null && !JSON.stringify(g.view('1')).includes(`"${g.G.answer.join('","')}"`));

  const sol = g.solution();
  const bad = [...sol];
  [bad[8], bad[9]] = [bad[9], bad[8]];
  g.check('1', bad);
  check('a player sees which of their spots are right', g.view('1').mine.correct.filter(Boolean).length === 8 && g.view('1').mine.correct[8] === false);
  check('others see only how many are right, not which', g.view('2').mine === null && g.view(null).members['1'].progress === 8 && !('correct' in g.view(null).members['1']));
  check('a trying player is marked as working', g.view(null).members['1'].working === true && g.view(null).members['2'].working === false);
  const before = JSON.stringify(g.G.checks);
  g.check('1', [0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
  g.check('1', [0, 1, 2]);
  g.check('1', 'nope');
  g.check('1', sol, 99);
  check('duplicates, short lists, junk and the wrong round are ignored', JSON.stringify(g.G.checks) === before && g.G.phase === 'race');

  g.check('2', sol);
  check('the first full match wins the round', g.G.phase === 'reveal' && g.G.last.winner === '2');
  check('the winner scores one point per word', g.G.members['2'].points === 10 && g.G.members['2'].wins === 1 && g.G.members['1'].points === 0);
  check('the answer is shown at the reveal', g.view(null).last.answer.join() === g.G.answer.join() && g.view(null).timer.kind === 'reveal');
  const late = JSON.stringify(g.G.members);
  g.check('1', sol);
  check('a later finish scores nothing', JSON.stringify(g.G.members) === late);
  g.expire();
  g.tick('1');
  check('after the reveal the next round starts with one more word', g.G.phase === 'memorize' && g.G.round === 2 && g.view(null).list.length === 11);
  check('the old checks are cleared', g.view('1').mine === null && g.view(null).members['1'].progress === 0);
}

// ---- Clues ----
{
  const g = newGame();
  g.hello('1');
  g.toRace();
  g.G.clueAt = Date.now() - 1;
  const id0 = g.view(null).clue.id;
  g.tick('1');
  let c = g.view(null).clues;
  check('after 30 seconds a clue reveals the first word', c.length === 1 && c[0].pos === 0 && c[0].word === g.G.answer[0]);
  check('the clue clock restarts', g.view(null).clue.id !== id0 && g.view(null).clue.left > 29000);
  g.G.clueAt = Date.now() - 1;
  g.tick('1');
  c = g.view(null).clues;
  check('the second clue reveals the last word', c.length === 2 && c[1].pos === 9 && c[1].word === g.G.answer[9]);
  for (let i = 0; i < 20; i++) { g.G.clueAt = Date.now() - 1; g.tick('1'); }
  const pos = g.view(null).clues.map((x) => x.pos);
  check('clues never repeat and stop when every word is known', pos.length === 10 && new Set(pos).size === 10 && g.view(null).clue === null);
  check('every clue is true', g.view(null).clues.every((x) => g.G.answer[x.pos] === x.word));
}

// ---- Nobody plays ----
{
  const g = newGame();
  g.hello('1');
  g.hello('2');
  g.toRace();
  g.expire();
  g.tick('1');
  check('with nobody trying, play stops to ask if anyone is there', g.G.phase === 'checkin' && g.view(null).timer === null);
  check('nobody scores and no result is recorded', g.G.last === null && g.G.members['1'].points === 0 && g.G.members['1'].missed === 1);
  g.tick('1');
  check('time does not move on while waiting', g.G.phase === 'checkin');
  g.imHere('2');
  check('anyone saying they are here starts a fresh, longer round', g.G.phase === 'memorize' && g.G.round === 2 && g.G.answer.length === 11);

  const h = newGame();
  h.hello('1');
  h.toRace();
  h.check('1', h.solution().reverse());
  h.expire();
  h.tick('1');
  check('time running out after an attempt gives a reveal with no winner', h.G.phase === 'reveal' && h.G.last.winner === null && h.G.members['1'].points === 0);
  check('a player who tried is not marked as missing', h.G.members['1'].missed === 0);
}

// ---- Pause ----
{
  const g = newGame();
  g.hello('1');
  g.hello('2');
  g.pause('9');
  check('someone who has not joined cannot pause', g.G.phase === 'memorize');
  g.toRace();
  g.G.until = Date.now() + 40000;
  g.G.clueAt = Date.now() + 10000;
  g.pause('2');
  check('a player can pause the race for everyone', g.G.phase === 'paused' && g.view(null).paused.by === '2' && g.view(null).timer === null && g.view(null).clue === null);
  check('the list and the answer stay hidden while paused', g.view(null).list === null && g.view(null).last === null);
  g.check('1', g.solution());
  check('nothing moves while paused', g.G.phase === 'paused' && Object.keys(g.G.checks).length === 0);
  g.resume('1');
  check('resuming restores the time left and the clue clock', g.G.phase === 'race' && g.G.until - Date.now() > 39000 && g.G.clueAt - Date.now() > 9000);

  const h = newGame();
  h.hello('1');
  h.pause('1');
  h.resume('1');
  check('a pause during memorizing resumes into memorizing', h.G.phase === 'memorize' && h.view(null).list.length === 10);
}

// ---- Leaving ----
{
  const g = newGame();
  g.hello('1');
  g.goAway('1');
  check('a player who leaves is marked away', g.view(null).members['1'].away === true);
  g.hello('1');
  check('coming back clears the mark', g.view(null).members['1'].away === false);
}

// ---- 3000 random actions never break the books ----
{
  const g = newGame();
  const ids = ['0', '1', '2', '3', '4'];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  let problem = '';
  for (let step = 0; step < 3000 && !problem; step++) {
    const id = pick(ids);
    const r = Math.random();
    if (r < 0.15) g.hello(id);
    else if (r < 0.45) {
      if (g.G.scramble && Math.random() < 0.3) g.check(id, g.solution());
      else g.check(id, g.G.answer.map((_, i) => i).sort(() => Math.random() - 0.5));
    } else if (r < 0.7) { g.expire(); g.G.clueAt && Math.random() < 0.5 && (g.G.clueAt = Date.now() - 1); g.tick(id); }
    else if (r < 0.78) g.pause(id);
    else if (r < 0.86) g.resume(id);
    else if (r < 0.93) g.imHere(id);
    else g.goAway(id);

    const G = g.G;
    const v = g.view(id);
    if (!['idle', 'memorize', 'race', 'reveal', 'checkin', 'paused'].includes(G.phase)) problem = 'a strange phase';
    else if (G.phase === 'paused' && !G.paused) problem = 'paused with nobody pausing';
    else if (G.phase !== 'paused' && G.paused) problem = 'pause left behind';
    else if (['memorize', 'race', 'reveal'].includes(G.phase) && typeof G.until !== 'number') problem = 'a running clock with no deadline';
    else if (G.phase === 'race' && (!G.scramble || G.scramble.length !== G.answer.length)) problem = 'a race with no words';
    else if (G.answer.length && G.answer.length !== lengthFor(G.round)) problem = 'the wrong list length';
    else if (v.phase === 'race' && v.list !== null) problem = 'the list leaked into the race';
    else if (Object.values(G.members).some((m) => m.points < 0 || m.wins * 10 > m.points)) problem = 'a score went wrong';
  }
  check(`the books stay balanced through 3000 random actions${problem ? ` (${problem})` : ''}`, !problem);
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
