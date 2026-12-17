(function () {
  const root = document.getElementById('root');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const send = (name, ...args) => parent.postMessage({ type: 'move', name, args }, '*');
  const $ = (id) => document.getElementById(id);
  const nameOf = (names, id) => esc(names[id] || `Player ${Number(id) + 1}`);

  // ---------------- State kept by this screen ----------------
  let last = null;
  let layoutKey = null;
  const deadlines = {}; // timer id -> local end time
  let nextTick = 0;
  let leaving = false;
  let leaveAsk = false;
  let mainKey = null;
  let controlsKey = null;
  let overlayKey = null;
  // The player's own arrangement: order[i] = which shuffled word sits in spot i
  let order = [];
  let orderRound = 0;
  let sel = null; // the spot that is picked up
  let sig = '';
  let checkTimer = null;

  function track(S) {
    [S.timer, S.clue].forEach((t) => {
      if (t && deadlines[t.id] === undefined) deadlines[t.id] = Date.now() + t.left;
    });
  }
  const left = (t) => (t && deadlines[t.id] !== undefined ? deadlines[t.id] - Date.now() : null);

  // ---------------- Reliable sending (same scheme as the other games) ----------------
  const rel = { queue: [], inflight: null, sentAt: 0, ack: 0 };
  function relSend() {
    const op = rel.inflight;
    if (!op) return;
    op.seq = rel.ack + 1;
    rel.sentAt = Date.now();
    send(op.type, op.seq, ...(op.args || []));
  }
  function relPump() {
    if (!rel.inflight && rel.queue.length) {
      rel.inflight = rel.queue.shift();
      rel.inflight.base = rel.ack;
      rel.inflight.tries = 0;
      relSend();
    }
  }
  function relAck(ack) {
    rel.ack = ack;
    if (rel.inflight && rel.ack > rel.inflight.base) {
      const done = rel.inflight;
      rel.inflight = null;
      if (done.then) done.then();
    }
    relPump();
  }
  function enqueue(op) {
    if (op.dedupe && (rel.queue.some((o) => o.type === op.type) || (rel.inflight && rel.inflight.type === op.type))) return;
    // A newer arrangement replaces an older one that has not been sent yet
    if (op.replace) rel.queue = rel.queue.filter((o) => o.type !== op.type);
    rel.queue.push(op);
    relPump();
  }

  function layout(key, html) {
    if (key === layoutKey) return false;
    layoutKey = key;
    root.innerHTML = html;
    mainKey = null;
    controlsKey = null;
    overlayKey = null;
    sig = '';
    return true;
  }

  function isAway(msg, id) {
    const m = msg.state.G.members[id];
    if (!m || m.away) return true;
    const p = (msg.players || []).find((x) => String(x.id) === String(id));
    return p ? !p.connected : false;
  }

  const byPoints = (S, ids, names) =>
    ids.sort((a, b) => S.members[b].points - S.members[a].points || String(names[a]).localeCompare(String(names[b])));

  // ---------------- TV and spectators ----------------
  function listHTML(words, cls) {
    return `<ol class="${cls}">${words.map((w, i) => `<li><b>${i + 1}</b>${esc(w)}</li>`).join('')}</ol>`;
  }
  function cluesHTML(S) {
    if (!S.clues.length) return '';
    return `<div class="cluebox">${S.clues.map((c) => `<div>💡 Word #${c.pos + 1} is <strong>${esc(c.word)}</strong></div>`).join('')}</div>`;
  }

  function tvScreen(msg) {
    const { names, state } = msg;
    const S = state.G;
    layout(
      'tv',
      `<div class="tvwrap">
         <div class="tvhead"><h1>🧠 Memory Race</h1><div id="tvclock" class="bigclock"></div></div>
         <div id="tvmsg" class="tvmsg"></div>
         <div class="tvcols">
           <div class="tvleft"><div id="tvmain"></div></div>
           <div class="tvright"><h2>Scores</h2><div id="tvboard"></div></div>
         </div>
         <p class="foot">Memorize the list, then race on your phone to put it back in order. First to finish scores one point per word. Every round adds a word, and every 30 seconds a clue appears.</p>
       </div>`
    );
    const present = Object.keys(S.members).filter((id) => !isAway(msg, id));
    let text;
    if (S.phase === 'idle') text = 'Waiting for the first player to join…';
    else if (S.phase === 'memorize') text = `Round ${S.round}: memorize these ${S.len} words!`;
    else if (S.phase === 'race') text = `Round ${S.round}: put the ${S.len} words back in order on your phone!`;
    else if (S.phase === 'reveal') {
      const L = S.last;
      text = L.winner ? `🏆 ${nameOf(names, L.winner)} wins round ${L.round}! +${L.len} points` : `Time is up. Nobody finished round ${L.round}.`;
    } else if (S.phase === 'checkin') text = '👋 Are you still there? Tap “Yes, I’m here” on any phone to carry on.';
    else text = `⏸ Paused by ${nameOf(names, S.paused.by)}. Anyone can resume.`;
    $('tvmsg').innerHTML = text;

    let main = '';
    if (S.phase === 'memorize') main = listHTML(S.list, 'tvlist');
    else if (S.phase === 'race' || S.phase === 'paused') {
      main =
        '<h2>Who is closest?</h2>' +
        (present.length ? '' : '<p class="hint">Waiting for players…</p>') +
        present
          .sort((a, b) => S.members[b].progress - S.members[a].progress)
          .map((id) => {
            const m = S.members[id];
            const pct = S.len ? Math.round((m.progress / S.len) * 100) : 0;
            return `<div class="racer"><span class="nm">${nameOf(names, id)}</span><span class="bar"><i style="width:${pct}%"></i></span><span class="ct">${m.progress}/${S.len}</span></div>`;
          })
          .join('') +
        cluesHTML(S);
    } else if (S.phase === 'reveal') {
      main = `<h2>The right order</h2>${listHTML(S.last.answer, 'tvlist')}`;
    }
    $('tvmain').innerHTML = main;

    const ids = byPoints(S, Object.keys(S.members).filter((id) => S.members[id].points > 0 || !isAway(msg, id)), names);
    $('tvboard').innerHTML = ids.length
      ? `<table class="board"><thead><tr><th></th><th>Player</th><th>Wins</th><th>Points</th></tr></thead><tbody>${ids
          .map((id, i) => {
            const m = S.members[id];
            const away = isAway(msg, id);
            return `<tr class="${away ? 'away' : ''}"><td>${i + 1}</td><td>${nameOf(names, id)}${away ? ' (away)' : ''}</td><td>${m.wins}</td><td><strong>${m.points}</strong></td></tr>`;
          })
          .join('')}</tbody></table>`
      : '<p class="hint">Waiting for players…</p>';
  }

  // ---------------- A player's phone ----------------
  function resetOrder(S) {
    orderRound = S.round;
    sel = null;
    order = S.mine && S.mine.order.length === S.len ? [...S.mine.order] : [...Array(S.len).keys()];
    clearTimeout(checkTimer);
  }

  // After the player stops moving words for a moment, the server tells them which spots are right
  function changed(S) {
    paintRace(S);
    clearTimeout(checkTimer);
    const round = S.round;
    checkTimer = setTimeout(() => enqueue({ type: 'check', args: [round, order.slice()], replace: true }), 350);
  }

  function paintRace(S) {
    const box = $('words');
    if (!box || !S.scramble) return;
    const mine = S.mine;
    const okAt = (i) => !!(mine && mine.order[i] === order[i] && mine.correct[i]);
    const s = JSON.stringify([order, sel, mine && mine.correct, mine && mine.order, S.clues]);
    if (s === sig) return;
    sig = s;
    let good = 0;
    box.innerHTML = order
      .map((v, i) => {
        const ok = okAt(i);
        if (ok) good++;
        return `<li class="w${ok ? ' ok' : ''}${sel === i ? ' sel' : ''}" data-i="${i}"><span class="num">${i + 1}</span><span class="word">${esc(S.scramble[v])}</span>${
          sel === i ? '<span class="mv"><button data-up>▲</button><button data-down>▼</button></span>' : ''
        }${ok ? '<span class="tick">✓</span>' : ''}</li>`;
      })
      .join('');
    $('inplace').textContent = `${good} of ${S.len} in the right place`;
    $('cluebox').innerHTML = cluesHTML(S);
  }

  function bindRace(S) {
    $('words').onclick = (e) => {
      const G = last.state.G;
      if (G.phase !== 'race') return;
      const li = e.target.closest('[data-i]');
      if (!li) return;
      const i = Number(li.dataset.i);
      if (e.target.closest('[data-up]') || e.target.closest('[data-down]')) {
        const j = e.target.closest('[data-up]') ? i - 1 : i + 1;
        if (j < 0 || j >= order.length) return;
        [order[i], order[j]] = [order[j], order[i]];
        sel = j;
        changed(G);
        return;
      }
      if (sel === null) sel = i;
      else if (sel === i) sel = null;
      else {
        const [v] = order.splice(sel, 1); // pick the word up and drop it in this spot
        order.splice(i, 0, v);
        sel = null;
        changed(G);
        return;
      }
      paintRace(G);
    };
  }

  function mainHTML(S, names, key) {
    if (key === 'idle') return '<h2>Joining…</h2>';
    if (key.startsWith('m:')) {
      return `<h2>Memorize the order!</h2><p class="hint">${S.len} words. They disappear when the clock runs out.</p>${listHTML(S.list, 'words static')}`;
    }
    if (key.startsWith('r:')) {
      return `<h2>Put them in order</h2>
        <p class="hint">Tap a word to pick it up, then tap where it goes. Green means it is in the right place.</p>
        <p><strong id="inplace"></strong></p><div id="cluebox"></div><ol id="words" class="words"></ol>`;
    }
    const L = S.last;
    const me = last.playerID;
    const mine = L.progress[me];
    const result = L.winner === me ? '🎉 You won this round!' : L.winner ? `${nameOf(names, L.winner)} was first.` : 'Nobody finished in time.';
    return `<h2>${result}</h2><p class="hint">${mine !== undefined ? `You had ${mine} of ${L.len} in place.` : ''} The right order:</p>${listHTML(L.answer, 'words static')}`;
  }

  function leaveNow() {
    if (leaving) return;
    leaving = true;
    const go = () => parent.postMessage({ type: 'leave' }, '*');
    enqueue({ type: 'goAway', then: go });
    setTimeout(go, 2500);
  }

  function phoneScreen(msg) {
    const { names, state, playerID } = msg;
    const S = state.G;
    const me = S.members[playerID];
    layout(
      'p',
      `<div class="topline"><span id="mini"></span><span id="clock" class="clock"></span></div>
       <div id="main"></div><div id="mystats"></div><div id="controls"></div>
       <div id="overlay" class="overlay" hidden></div>`
    );

    let key = null;
    if (S.phase === 'memorize') key = `m:${S.round}`;
    else if (S.phase === 'race') key = `r:${S.round}`;
    else if (S.phase === 'reveal') key = `v:${S.round}`;
    else if (S.phase === 'idle') key = 'idle';
    if (key && key !== mainKey) {
      mainKey = key;
      if (key.startsWith('r:') && orderRound !== S.round) resetOrder(S);
      $('main').innerHTML = mainHTML(S, names, key);
      sig = '';
      if (key.startsWith('r:')) bindRace(S);
    }
    if (S.phase === 'race') paintRace(S);

    $('mini').textContent = me ? `⭐ ${me.points} points · Round ${S.round}` : '';
    const ids = byPoints(S, Object.keys(S.members).filter((id) => !isAway(msg, id)), names).slice(0, 5);
    $('mystats').innerHTML = ids.length > 1
      ? ids.map((id) => `<div class="line${id === playerID ? ' me' : ''}"><span>${nameOf(names, id)}</span><span>${S.members[id].points}</span></div>`).join('')
      : '';

    const canPause = ['memorize', 'race', 'reveal'].includes(S.phase);
    const ckey = `${canPause}:${leaveAsk}`;
    if (ckey !== controlsKey) {
      controlsKey = ckey;
      const c = $('controls');
      if (leaveAsk) {
        c.innerHTML = '<p>Leave the game?</p><button id="leaveyes">Yes, leave</button> <button id="leaveno" class="secondary">Stay</button>';
        $('leaveyes').onclick = leaveNow;
        $('leaveno').onclick = () => { leaveAsk = false; controlsKey = null; render(last); };
      } else {
        c.innerHTML = `${canPause ? '<button id="pause" class="secondary">⏸ Pause</button>' : ''}<button id="leave" class="secondary">🚪 Leave</button>`;
        const p = $('pause');
        if (p) p.onclick = () => enqueue({ type: 'pause', dedupe: true });
        $('leave').onclick = () => { leaveAsk = true; controlsKey = null; render(last); };
      }
    }

    let okey = null;
    let ohtml = '';
    if (S.phase === 'checkin') {
      okey = 'checkin';
      ohtml = '<h1>👋 Are you still there?</h1><p>The game waits until someone says they are.</p><button id="here" class="big good">Yes, I’m here!</button>';
    } else if (S.phase === 'paused') {
      okey = `paused:${S.paused ? S.paused.by : ''}`;
      ohtml = `<h1>⏸ Paused</h1><p>${S.paused ? nameOf(names, S.paused.by) : 'Someone'} paused the game.</p><button id="resume" class="big good">Resume</button>`;
    }
    if (okey !== overlayKey) {
      overlayKey = okey;
      const ov = $('overlay');
      if (okey) {
        ov.innerHTML = ohtml;
        ov.hidden = false;
        const h = $('here');
        if (h) h.onclick = () => enqueue({ type: 'imHere', dedupe: true });
        const r = $('resume');
        if (r) r.onclick = () => enqueue({ type: 'resume', dedupe: true });
        if (okey === 'checkin') {
          try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { /* not every phone can vibrate */ }
        }
      } else {
        ov.hidden = true;
        ov.innerHTML = '';
      }
    }
  }

  function render(msg) {
    last = msg;
    const S = msg.state.G;
    track(S);
    if (msg.view === 'player') {
      relAck(S.mySeq);
      const me = S.members[msg.playerID];
      if (!leaving && (!me || me.away)) enqueue({ type: 'hello', dedupe: true });
      phoneScreen(msg);
    } else {
      tvScreen(msg);
    }
  }

  // Several times a second: the clocks, moving play on when time is up, and resending
  setInterval(() => {
    const now = Date.now();
    if (last) {
      const S = last.state.G;
      const r = left(S.timer);
      const c = left(S.clue);
      let text = '';
      if (S.timer && r !== null) text = `⏱ ${Math.max(0, Math.ceil(r / 1000))}`;
      else if (S.phase === 'paused') text = '⏸';
      ['clock', 'tvclock'].forEach((id) => {
        const el = $(id);
        if (el) {
          el.textContent = text;
          el.classList.toggle('low', r !== null && S.timer && S.timer.kind !== 'reveal' && r < 5000);
        }
      });
      // The server checks both clocks itself, so asking a little early or twice does no harm
      if (last.view === 'player' && !leaving) {
        const stagger = 250 + (Number(last.playerID) % 5) * 200;
        const due = (r !== null && r <= -stagger) || (c !== null && c <= -stagger);
        if (due && now >= nextTick) {
          nextTick = now + 1500;
          enqueue({ type: 'tick', dedupe: true });
        }
      }
    }
    if (rel.inflight && now - rel.sentAt > 900) {
      rel.inflight.tries += 1;
      if (rel.inflight.tries > 6) {
        const dropped = rel.inflight;
        rel.inflight = null;
        if (dropped.then) dropped.then();
        relPump();
      } else {
        relSend();
      }
    }
  }, 250);

  window.addEventListener('message', (e) => {
    if (e.source === parent && e.data && e.data.type === 'state') render(e.data);
  });
  parent.postMessage({ type: 'ready' }, '*');
})();
