'use strict';

(() => {
  const { readJSON, writeJSON, esc, plural, initial, fillPrompt, icons } = window.HotTake;
  const SESSION_KEY = 'hottake.session';
  const NAME_KEY = 'hottake.name';

  const socket = io();
  const app = document.getElementById('app');
  const connBanner = document.getElementById('conn');
  const toastEl = document.getElementById('toast');
  const overlay = document.getElementById('overlay');

  let state = null; // latest server view, or null when not in a game
  let session = readJSON(SESSION_KEY); // { code, token }
  let replaced = false;
  // sheet: null | 'menu' | 'rules' | 'invite' | 'tv' | 'pick-game'
  const ui = {
    roundKey: null, cards: [], entry: null, sheet: null, busy: false, invite: null,
    rulesTab: null, // 'hottake' | 'balderdash' (defaults to the room's game)
    bdCat: 'words', bdPick: null, bdClose: null, // Balderdash: Dasher's category, my vote, Dasher's matches
    bdGroups: [], bdMergeFrom: null, // Dasher's "Same as…" groups [{ ids, readId }] and the answer being merged
  };

  function setSession(value) {
    session = value;
    writeJSON(SESSION_KEY, value);
  }

  // ---- helpers -----------------------------------------------------------

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => toastEl.classList.remove('show'), 2800);
  }

  function buzz(pattern) {
    if (navigator.vibrate) navigator.vibrate(pattern);
  }

  function send(event, payload = {}) {
    return new Promise((resolve) => {
      socket.timeout(8000).emit(event, payload, (err, reply) => {
        resolve(err ? { error: 'The server did not respond. Check your connection.' } : reply);
      });
    });
  }

  async function act(type, extra = {}) {
    if (ui.busy) return;
    ui.busy = true;
    render();
    const res = await send('action', { type, ...extra });
    ui.busy = false;
    if (res.error) toast(res.error);
    render();
    return res;
  }

  const me = () => state.you;
  const nameOf = (id) => state.players.find((p) => p.id === id)?.name ?? '?';
  const isHost = () => state.hostId === state.you.id;
  const isJudge = () => state.judgeId === state.you.id;
  const isBd = () => state?.mode === 'balderdash';
  const GAME_NAMES = { hottake: 'Hot Take', balderdash: 'Balderdash companion' };
  const busyAttr = () => (ui.busy ? ' disabled' : '');

  // ---- invite (QR + link) -----------------------------------------------

  /** Fetches the join URL other phones should use (the server knows the LAN / public address). */
  function loadInvite() {
    const code = state.code;
    if (ui.invite?.code === code) return;
    ui.invite = { code, url: `${location.origin}/?room=${code}`, displayUrl: `${location.origin}/display?room=${code}`, reachable: true };
    fetch(`/api/invite?room=${code}`)
      .then((r) => r.json())
      .then((info) => {
        if (ui.invite?.code !== code || !info.url) return;
        ui.invite = { code, url: info.url, displayUrl: info.displayUrl || ui.invite.displayUrl, reachable: info.reachable };
        render();
      })
      .catch(() => { /* keep the location.origin fallback */ });
  }

  function inviteBlock(big = false) {
    loadInvite();
    const { url, reachable } = ui.invite;
    const warning = reachable ? '' : `
      <div class="warn">Other phones can't reach <strong>localhost</strong>. Open this page using this computer's
        network address (e.g. <strong>http://192.168.x.x:${esc(location.port || '80')}</strong>), or set
        <code>PUBLIC_URL</code> on the server.</div>`;
    return `
      <div class="invite">
        <img class="qr${big ? ' big' : ''}" src="/qr.svg?room=${esc(state.code)}&v=${encodeURIComponent(url)}"
             alt="QR code to join room ${esc(state.code)}" width="240" height="240">
        <p class="eyebrow">Scan to join · or enter code</p>
        <div class="bigcode">${esc(state.code)}</div>
        <p class="url">${esc(url)}</p>
        ${warning}
        <button class="btn dark" data-act="share">${icons.link} Share invite link</button>
      </div>`;
  }

  // ---- wake lock: keep phones from sleeping mid-game ---------------------

  const keepAwake = window.HotTake.keepAwake(() => Boolean(state));

  // ---- socket events -----------------------------------------------------

  socket.on('connect', async () => {
    connBanner.hidden = true;
    if (!session || replaced) return;
    const res = await send('join', { code: session.code, token: session.token });
    if (res.error) {
      setSession(null);
      state = null;
      toast(res.error === 'No game with that code.' ? 'That game has ended.' : res.error);
      render();
    }
  });

  socket.on('disconnect', () => {
    if (state && !replaced) connBanner.hidden = false;
  });

  socket.on('state', (next) => {
    const prev = state;
    state = next;
    const roundKey = `${next.round}:${next.phase}`;
    if (roundKey !== ui.roundKey) {
      ui.roundKey = roundKey;
      ui.cards = [];
      ui.entry = null;
      ui.bdPick = null;
      ui.bdClose = null;
      ui.bdGroups = [];
      ui.bdMergeFrom = null;
      // Nudge the judge when it's their move.
      if (next.phase === 'judging' && next.judgeId === next.you?.id) buzz([80, 60, 80]);
      else if (next.phase === 'submitting' && prev?.phase !== 'submitting') buzz(60);
    }
    keepAwake();
    renderSoon();
  });

  socket.on('kicked', () => {
    setSession(null);
    state = null;
    toast('The host removed you from the game.');
    render();
  });

  socket.on('replaced', () => {
    replaced = true;
    state = null;
    render();
  });

  // ---- shell pieces ------------------------------------------------------

  // Menu on the left, logo centered, room code and rules on the right.
  function appbar() {
    const menu = state ? `<button class="icon-btn" data-act="menu" aria-label="Menu: players and scores">${icons.menu}</button>` : '';
    const room = state
      ? `<button class="room-chip" data-act="invite" aria-label="Room ${esc(state.code)}: invite players" title="Invite players">
           <span>${esc(state.code)}</span></button>`
      : '';
    return `
      <header class="appbar">
        <div class="bar-left">${menu}</div>
        <span class="logo">Hot<span>Take</span></span>
        <div class="bar-right">
          ${room}
          <button class="icon-btn yellow" data-act="rules" aria-label="How to play" title="How to play">${icons.info}</button>
        </div>
      </header>`;
  }

  function stageHead(eyebrow, title) {
    return `<div class="stage-head"><span class="eyebrow">${eyebrow}</span><h1>${title}</h1></div>`;
  }

  function roundEyebrow() {
    return `Round ${state.round}`;
  }

  function judgeBar() {
    const needed = state.players.filter((p) => p.id !== state.judgeId && p.connected).length;
    const judge = nameOf(state.judgeId);
    return `
      <div class="pills">
        <div class="judge-chip"><span class="avatar">${initial(judge)}</span><span class="eyebrow">Judge</span>
          <b>${isJudge() ? 'You' : esc(judge)}</b></div>
        <div class="pill">${state.submittedCount} of ${needed} submitted</div>
      </div>`;
  }

  function promptCard(prompt, cards = [], small = false) {
    const pick = prompt.pick > 1 ? `<span class="pick">Pick ${prompt.pick}</span>` : '';
    return `<div class="prompt-card${small ? ' small' : ''}"><p>${fillPrompt(prompt.text, cards)}</p>${pick}</div>`;
  }

  function notice() {
    return state.notice ? `<div class="notice">${esc(state.notice)}</div>` : '';
  }

  function playerList({ showScore = true, showSubmitted = false, allowKick = false, ordered = false, reorder = false } = {}) {
    const last = state.players.length - 1;
    const rows = state.players.map((p, i) => {
      const tags = [];
      if (p.id === state.hostId) tags.push('<span class="tag">Host</span>');
      if (state.phase !== 'lobby' && p.id === state.judgeId) tags.push(`<span class="tag yellow">${isBd() ? 'Dasher' : 'Judge'}</span>`);
      if (showSubmitted && p.id !== state.judgeId) {
        const [done, busy] = state.phase === 'bd-voting' ? ['Voted', 'Voting'] : state.phase === 'bd-writing' ? ['Written', 'Writing'] : ['Played', 'Thinking'];
        tags.push(p.submitted ? `<span class="tag green">${done}</span>` : `<span class="tag">${busy}</span>`);
      }
      const kick = allowKick && p.id !== state.you.id
        ? `<button class="mini-btn" data-act="kick" data-id="${esc(p.id)}" aria-label="Remove ${esc(p.name)}">${icons.close}</button>` : '';
      // Host-only turn-order controls (lobby): move a player up or down the list.
      const move = reorder ? `
          <span class="order-ctl">
            <button class="mini-btn" data-act="order-move" data-id="${esc(p.id)}" data-delta="-1" aria-label="Move ${esc(p.name)} up"${i === 0 || ui.busy ? ' disabled' : ''}>▲</button>
            <button class="mini-btn" data-act="order-move" data-id="${esc(p.id)}" data-delta="1" aria-label="Move ${esc(p.name)} down"${i === last || ui.busy ? ' disabled' : ''}>▼</button>
          </span>` : '';
      return `
        <li class="${p.connected ? '' : 'off'}">
          ${ordered ? `<span class="turn-num" title="Turn order">${i + 1}</span>` : ''}
          <span class="avatar">${initial(p.name)}</span>
          <span class="name">${esc(p.name)}${p.id === state.you.id ? ' <span class="muted">(you)</span>' : ''}</span>
          ${tags.join('')}
          ${showScore ? `<span class="score">${p.score}</span>` : ''}
          ${move}
          ${kick}
        </li>`;
    });
    return `<ul class="players">${rows.join('')}</ul>`;
  }

  /** A dock with one big button or a status line. */
  function dockBar(inner) {
    return `<div class="dock"><div class="dock-bar">${inner}</div></div>`;
  }

  function dockWait(text) {
    return dockBar(`<div class="dock-wait"><span class="dots"><i></i><i></i><i></i></span>${text}</div>`);
  }

  // ---- screens -----------------------------------------------------------

  function renderHome() {
    const params = new URLSearchParams(location.search);
    const code = (params.get('room') || '').toUpperCase().slice(0, 4);
    const name = readJSON(NAME_KEY) || '';
    return {
      body: `
        <div class="hero">
          <div class="hero-cards" aria-hidden="true">
            <span class="hc purple">____?</span><span class="hc white">${icons.flame}</span>
          </div>
          <h1 class="hero-title">Hot<span>Take</span></h1>
          <p class="muted">One judge. One prompt. Everyone plays their worst best answer.</p>
        </div>
        <div class="panel form">
          <label for="name" class="eyebrow">Your name</label>
          <input id="name" type="text" maxlength="16" autocomplete="nickname" autocapitalize="words" value="${esc(name)}" placeholder="e.g. Sam">
          <label for="code" class="eyebrow">Room code</label>
          <input id="code" class="code" type="text" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" value="${esc(code)}" placeholder="ABCD">
          <button class="btn yellow" data-act="join"${busyAttr()}>Join game</button>
          <div class="divider">or</div>
          <button class="btn dark" data-act="pick-game"${busyAttr()}>Start a new game</button>
          <a class="text-link" href="/display">${icons.tv} Set up a TV or scoreboard display</a>
        </div>`,
    };
  }

  function renderReplaced() {
    return {
      body: `
        <div class="panel center stack">
          <h2>This game was opened somewhere else</h2>
          <p class="muted">You can only play from one tab or phone at a time.</p>
          <button class="btn yellow" data-act="reclaim">Play here instead</button>
        </div>`,
    };
  }

  function stepper(key, label) {
    const value = state.settings[key];
    const { min, max } = state.limits[key];
    if (!isHost()) {
      return `<div class="setting"><span>${label}</span><output>${value}</output></div>`;
    }
    return `
      <div class="setting">
        <span>${label}</span>
        <span class="ctl">
          <button class="mini-btn" data-act="setting" data-key="${key}" data-delta="-1" aria-label="Decrease"${value <= min || ui.busy ? ' disabled' : ''}>−</button>
          <output>${value}</output>
          <button class="mini-btn" data-act="setting" data-key="${key}" data-delta="1" aria-label="Increase"${value >= max || ui.busy ? ' disabled' : ''}>+</button>
        </span>
      </div>`;
  }

  const num = (n) => n.toLocaleString('en-US');

  function deckPicker() {
    const selected = new Set(state.settings.deckIds);
    const chosen = state.decks.filter((d) => selected.has(d.id));
    const { prompts, answers } = state.deckTotals;
    const summary = `
      <p class="muted small">${plural(chosen.length, 'deck')} · ${num(prompts)} prompts · ${num(answers)} answers
        ${chosen.length > 1 ? '<br>Cards that appear in more than one deck are only counted once.' : ''}</p>`;

    if (!isHost()) {
      return `
        <div class="deck-row">
          <span class="eyebrow">Decks</span>
          <div class="deck-chips">${chosen.map((d) => `<span class="pill">${esc(d.name)}</span>`).join('')}</div>
          ${summary}
        </div>`;
    }

    const options = state.decks.map((d) => {
      const on = selected.has(d.id);
      return `
        <button class="deck-opt${on ? ' on' : ''}" role="checkbox" aria-checked="${on}" data-act="deck" data-id="${esc(d.id)}"${busyAttr()}>
          <span class="box" aria-hidden="true">${on ? '✓' : ''}</span>
          <span class="deck-info">
            <span class="deck-name">${esc(d.name)}</span>
            <span class="deck-desc">${d.description ? `${esc(d.description)} · ` : ''}${num(d.answers)} answers</span>
          </span>
        </button>`;
    }).join('');
    return `
      <div class="deck-row">
        <span class="eyebrow">Decks · pick one or more</span>
        ${summary}
        <div class="deck-list" role="group" aria-label="Decks">${options}</div>
      </div>`;
  }

  function renderLobby() {
    const connected = state.players.filter((p) => p.connected).length;
    const short = state.minPlayers - connected;
    const dock = isHost()
      ? dockBar(`<button class="btn yellow wide" data-act="start"${short > 0 || ui.busy ? ' disabled' : ''}>
           ${short > 0 ? `Need ${plural(short, 'more player')}` : `Start game · ${connected} players`}</button>`)
      : dockWait('Waiting for the host to start');
    return {
      body: `
        ${stageHead(`Lobby · ${GAME_NAMES[state.mode]}`, 'Get everyone in')}
        ${notice()}
        <section class="panel center">${inviteBlock()}</section>
        <section class="panel">
          <div class="panel-head"><h2>Players</h2><span class="pill">${state.players.length}/${state.maxPlayers}</span></div>
          ${playerList({ showScore: false, allowKick: isHost(), ordered: true, reorder: isHost() && state.players.length > 1 })}
          <p class="muted small">Turn order: #1 is ${isBd() ? 'Dasher' : 'judge'} first, then it passes down the list.
            ${isHost() ? 'Use the arrows to change it.' : 'The host can change it.'}</p>
          ${isHost() && state.players.length > 2 ? `<button class="btn dark" data-act="order-shuffle"${busyAttr()}>Shuffle order</button>` : ''}
        </section>
        ${isBd() ? bdLobbyPanel() : `
        <section class="panel">
          <div class="panel-head"><h2>Settings</h2>${isHost() ? '' : '<span class="muted small">Host decides</span>'}</div>
          ${deckPicker()}
          ${stepper('pointsToWin', 'Points to win')}
          ${stepper('handSize', 'Cards in hand')}
        </section>`}`,
      dock,
    };
  }

  function handCards({ locked = false } = {}) {
    const pick = state.prompt.pick;
    return me().hand.map((c) => {
      const order = ui.cards.indexOf(c.id);
      const badge = order >= 0 && pick > 1 ? `<span class="order">${order + 1}</span>` : '';
      return `
        <button class="pcard${order >= 0 ? ' selected' : ''}" data-act="card" data-id="${esc(c.id)}"${locked ? ' disabled tabindex="-1"' : ''}>
          <span class="txt${c.text.length > 70 ? ' long' : ''}">${esc(c.text)}</span>${icons.flame}${badge}
        </button>`;
    }).join('');
  }

  function handTools() {
    if (!me().mulliganUsed) {
      return `<button class="chip-btn yellow" data-act="mulligan"${busyAttr()}><span class="badge">Free</span>Redraw</button>`;
    }
    if (me().score > 0) {
      return `<button class="chip-btn" data-act="trade"${busyAttr()}><span class="badge dark">1 pt</span>Trade</button>`;
    }
    return '<button class="chip-btn" disabled><span class="badge dark">Used</span>Redraw</button>';
  }

  function renderSubmitting() {
    const pick = state.prompt.pick;
    const chosen = ui.cards.map((id) => me().hand.find((c) => c.id === id)).filter(Boolean);

    if (isJudge()) {
      return {
        body: `
          ${stageHead(roundEyebrow(), "You're the judge")}
          ${notice()}
          ${judgeBar()}
          ${promptCard(state.prompt)}
          <p class="hint">Read the prompt out loud. Answers show up here once everyone has played.</p>
          <section class="panel">${playerList({ showScore: false, showSubmitted: true })}</section>`,
        dock: `<div class="dock"><div class="dock-tools"><span class="dock-note">Your hand sits out this round</span></div>
                 <div class="hand locked" data-keep-scroll="hand">${handCards({ locked: true })}</div></div>`,
      };
    }

    if (state.yourSubmission) {
      return {
        body: `
          ${stageHead(roundEyebrow(), 'Answer locked in')}
          ${judgeBar()}
          ${promptCard(state.prompt, state.yourSubmission)}
          <section class="panel">${playerList({ showScore: false, showSubmitted: true })}</section>`,
        dock: `<div class="dock"><div class="dock-tools"><span class="dock-note">Waiting for the others…</span></div>
                 <div class="hand locked" data-keep-scroll="hand">${handCards({ locked: true })}</div></div>`,
      };
    }

    const ready = chosen.length === pick;
    return {
      body: `
        ${stageHead(roundEyebrow(), pick === 1 ? 'Pick your answer' : `Pick ${pick} answers`)}
        ${notice()}
        ${judgeBar()}
        ${promptCard(state.prompt, chosen)}
        ${pick > 1 ? `<p class="hint">Tap cards in the order they should fill the blanks.</p>` : ''}`,
      dock: `
        <div class="dock">
          <div class="dock-tools">
            ${handTools()}
            <span class="spacer"></span>
            <button class="btn yellow play" data-act="submit"${ready && !ui.busy ? '' : ' disabled'}>
              ${ready ? 'Play it' : `Pick ${pick - chosen.length}`}</button>
          </div>
          <div class="hand" data-keep-scroll="hand">${handCards()}</div>
        </div>`,
    };
  }

  function renderJudging() {
    const judging = isJudge();
    const entries = state.submissions.map((s) => {
      const html = fillPrompt(state.prompt.text, s.cards);
      return judging
        ? `<button class="answer-card${ui.entry === s.id ? ' selected' : ''}" data-act="entry" data-id="${esc(s.id)}">${html}</button>`
        : `<div class="answer-card">${html}</div>`;
    }).join('');

    return {
      body: `
        ${stageHead(roundEyebrow(), judging ? 'Pick the winner' : `${esc(nameOf(state.judgeId))} is judging`)}
        ${promptCard(state.prompt, [], true)}
        <p class="hint">${judging ? 'Read each answer out loud, then tap your favorite.' : 'Answers are anonymous until the judge picks.'}</p>
        <div class="entries">${entries}</div>`,
      dock: judging
        ? dockBar(`<button class="btn yellow wide" data-act="pick"${ui.entry && !ui.busy ? '' : ' disabled'}>${ui.entry ? 'Crown this answer' : 'Tap an answer'}</button>`)
        : dockWait(`${esc(nameOf(state.judgeId))} is choosing`),
    };
  }

  function scoreboard() {
    const sorted = [...state.players].sort((a, b) => b.score - a.score);
    const lead = sorted[0]?.score ?? 0;
    return `
      <section class="panel">
        <div class="panel-head"><h2>Scores</h2><span class="muted small">First to ${state.settings.pointsToWin}</span></div>
        <ul class="players">${sorted.map((p) => `
          <li><span class="avatar${p.score === lead && lead > 0 ? ' gold' : ''}">${initial(p.name)}</span>
            <span class="name">${esc(p.name)}${p.id === state.you.id ? ' <span class="muted">(you)</span>' : ''}</span>
            <span class="score">${p.score}</span></li>`).join('')}</ul>
      </section>`;
  }

  function renderResult() {
    const r = state.lastResult;
    const over = state.phase === 'gameOver';
    const youWon = r.winnerId === state.you.id;
    const others = r.submissions.filter((s) => s.playerId !== r.winnerId).map((s) => `
      <div class="answer-card">${fillPrompt(r.prompt.text, s.cards)}<span class="who">${esc(s.playerName)}</span></div>`).join('');

    const head = over
      ? `${stageHead('Game over', `${esc(nameOf(state.winnerId))} wins!`)}
         <div class="trophy" aria-hidden="true">🏆</div>
         <p class="hint center">${youWon ? 'That’s you. Gloat responsibly.' : 'Final scores below.'}</p>`
      : stageHead(roundEyebrow(), youWon ? 'You won the round!' : `${esc(r.winnerName)} takes it`);

    let dock;
    if (over) {
      dock = isHost()
        ? dockBar(`<button class="btn yellow wide" data-act="start"${busyAttr()}>Play again</button>`)
        : dockWait('Waiting for the host to start a new game');
    } else if (isJudge() || isHost()) {
      dock = dockBar(`<button class="btn yellow wide" data-act="next"${busyAttr()}>Next round</button>`);
    } else {
      dock = dockWait(`Waiting for ${esc(nameOf(state.judgeId))} to continue`);
    }

    return {
      body: `
        ${head}
        <div class="answer-card winner"><span class="crown">★ ${esc(r.winnerName)}</span>${fillPrompt(r.prompt.text, r.cards)}
          <span class="who">Picked by ${esc(nameOf(state.judgeId))}</span></div>
        ${others ? `<p class="eyebrow section">Also played</p><div class="entries">${others}</div>` : ''}
        ${scoreboard()}`,
      dock,
    };
  }

  // ---- Balderdash companion ---------------------------------------------------

  /** Hot Take / Balderdash companion tabs; clicks arrive as data-act="<act>" data-value="<mode>". */
  function gameTabs(current, act) {
    return `
      <div class="segmented" role="radiogroup" aria-label="Game">
        ${Object.entries(GAME_NAMES).map(([value, label]) => `
          <button role="radio" aria-checked="${current === value}" class="${current === value ? 'on' : ''}"
            data-act="${act}" data-value="${value}"${busyAttr()}>${label}</button>`).join('')}
      </div>`;
  }

  function bdLobbyPanel() {
    const { scoring } = state.bd;
    return `
      <section class="panel">
        <div class="panel-head"><h2>Balderdash companion</h2>${isHost() ? '' : '<span class="muted small">Host decides</span>'}</div>
        <p>Bring your Balderdash box. Each round the <strong>Dasher</strong> draws a card and types it in; everyone else
          writes a fake answer on their phone, then everyone votes for the one they think is real.</p>
        <ul class="bd-list">
          <li><strong>${scoring.guessedReal}</strong> spaces for voting for the real answer</li>
          <li><strong>${scoring.perVote}</strong> space for each vote your fake answer gets</li>
          <li><strong>${scoring.closeEnough}</strong> spaces if your answer matches the real one</li>
          <li><strong>${scoring.dasherStumpedEveryone}</strong> spaces for the Dasher if nobody finds the real answer</li>
        </ul>
        <p class="muted small">After each round the app shows how far everyone moves. Scores are kept on your board.
          ${isHost() ? 'To play Hot Take instead, switch games in the ☰ menu.' : ''}</p>
      </section>`;
  }

  const bdCat = () => state.bd.categories[state.bd.category] || state.bd.categories.words;
  const dasherName = () => nameOf(state.judgeId);

  /** Takes an answer out of its "Same as…" group; a group left with one answer dissolves. */
  function bdUngroup(id) {
    const g = ui.bdGroups.find((x) => x.ids.includes(id));
    if (!g) return;
    g.ids = g.ids.filter((x) => x !== id);
    if (g.readId === id) g.readId = g.ids[0];
    if (g.ids.length < 2) ui.bdGroups = ui.bdGroups.filter((x) => x !== g);
  }

  /** Puts answer `from` in the same group as answer `into` (the target's wording stays the one read out). */
  function bdMerge(from, into) {
    if (!from || !into || from === into) return;
    const close = bdCloseSet();
    const matched = close.has(from) || close.has(into);
    bdUngroup(from);
    let g = ui.bdGroups.find((x) => x.ids.includes(into));
    if (!g) {
      g = { ids: [into], readId: into };
      ui.bdGroups.push(g);
    }
    g.ids.push(from);
    // Merged answers said the same thing, so they match the real answer together or not at all.
    for (const x of g.ids) matched ? close.add(x) : close.delete(x);
  }

  function bdCloseSet() {
    if (!ui.bdClose) ui.bdClose = new Set((state.bd.review || []).filter((r) => r.close).map((r) => r.id));
    return ui.bdClose;
  }

  /** The card: category, the item in big type, and what to write. */
  function bdItemCard({ small = false } = {}) {
    const c = bdCat();
    return `
      <div class="prompt-card bd-card${small ? ' small' : ''}">
        <span class="eyebrow">${esc(c.name)} · ${esc(c.item)}</span>
        <p>${esc(state.bd.item)}</p>
        <span class="bd-instr">${esc(c.write)}</span>
      </div>`;
  }

  function bdDasherBar(label) {
    const d = dasherName();
    return `
      <div class="pills">
        <div class="judge-chip"><span class="avatar">${initial(d)}</span><span class="eyebrow">Dasher</span>
          <b>${isJudge() ? 'You' : esc(d)}</b></div>
        ${label ? `<div class="pill">${label}</div>` : ''}
      </div>`;
  }

  function bdRealAnswer() {
    const c = bdCat();
    return `<div class="panel bd-real"><span class="eyebrow">${esc(c.answer)} · only you can see this</span>
      <p>${esc(state.bd.answer)}</p></div>`;
  }

  function renderBdSetup() {
    if (!isJudge()) {
      return {
        body: `
          ${stageHead(roundEyebrow(), `${esc(dasherName())} is the Dasher`)}
          ${notice()}
          ${bdDasherBar('Drawing a card')}
          <p class="hint">${esc(dasherName())} is drawing a card and typing it in. You'll write your answer next.</p>`,
        dock: dockWait(`Waiting for ${esc(dasherName())}`),
      };
    }
    const cats = state.bd.categories;
    const c = cats[ui.bdCat];
    return {
      body: `
        ${stageHead(roundEyebrow(), "You're the Dasher")}
        ${notice()}
        <p class="hint">Draw a card and type it in. Only you see the real answer until the reveal.</p>
        <section class="panel form bd-form">
          <span class="eyebrow">Category</span>
          <div class="bd-cats">
            ${Object.entries(cats).map(([id, cat]) => `
              <button class="chip-btn${id === ui.bdCat ? ' yellow' : ''}" data-act="bd-cat" data-id="${id}">${esc(cat.name)}</button>`).join('')}
          </div>
          <label for="bd-item" class="eyebrow">${esc(c.item)}</label>
          <input id="bd-item" type="text" maxlength="120" autocomplete="off" data-keep-value placeholder="From the card">
          <label for="bd-answer" class="eyebrow">${esc(c.answer)}</label>
          <textarea id="bd-answer" rows="3" maxlength="240" data-keep-value placeholder="Exactly as the card says"></textarea>
        </section>`,
      dock: dockBar(`<button class="btn yellow wide" data-act="bd-card"${busyAttr()}>Start the round</button>`),
    };
  }

  function renderBdWriting() {
    const progress = `${state.bd.doneCount} of ${state.bd.needed} answers in`;
    if (isJudge()) {
      return {
        body: `
          ${stageHead(roundEyebrow(), 'Answers coming in')}
          ${bdDasherBar(progress)}
          ${bdItemCard()}
          ${bdRealAnswer()}
          <section class="panel">${playerList({ showScore: false, showSubmitted: true })}</section>`,
        dock: dockBar(`<button class="btn yellow wide" data-act="bd-close-writing"${state.bd.doneCount && !ui.busy ? '' : ' disabled'}>
          ${state.bd.doneCount ? 'Check the answers now' : 'Waiting for answers…'}</button>`),
      };
    }
    const mine = state.bd.myBluff;
    return {
      body: `
        ${stageHead(roundEyebrow(), mine ? 'Answer locked in' : bdCat().write)}
        ${bdDasherBar(progress)}
        ${bdItemCard()}
        <section class="panel form">
          <label for="bd-bluff" class="eyebrow">Your answer${mine ? ' · you can change it until the Dasher moves on' : ''}</label>
          <textarea id="bd-bluff" rows="4" maxlength="240" data-keep-value placeholder="Make it sound real">${esc(mine || '')}</textarea>
        </section>
        <p class="hint">Fool the others into voting for yours. If yours matches the real answer, you get ${state.bd.scoring.closeEnough}.</p>`,
      dock: dockBar(`<button class="btn yellow wide" data-act="bd-bluff"${busyAttr()}>${mine ? 'Update my answer' : 'Send my answer'}</button>`),
    };
  }

  function renderBdReview() {
    if (!isJudge()) {
      return {
        body: `
          ${stageHead(roundEyebrow(), 'Answers are in')}
          ${bdDasherBar('Checking answers')}
          ${bdItemCard()}
          ${state.bd.myBluff ? `<div class="entry"><span class="eyebrow">Your answer</span><br>${esc(state.bd.myBluff)}</div>` : ''}`,
        dock: dockWait(`${esc(dasherName())} is checking the answers`),
      };
    }
    const close = bdCloseSet();
    const merging = ui.bdMergeFrom;
    const byId = new Map(state.bd.review.map((r) => [r.id, r]));
    const groupOf = (id) => ui.bdGroups.find((g) => g.ids.includes(id));
    const plus = state.bd.scoring.closeEnough;

    // One unit per group (at its first answer's place) or per ungrouped answer.
    const units = [];
    for (const r of state.bd.review) {
      const g = groupOf(r.id);
      if (!g) units.push({ ids: [r.id] });
      else if (!units.some((u) => u.group === g)) units.push({ ids: g.ids, group: g });
    }

    const tick = (ids, text, extra = '') => {
      const on = ids.some((id) => close.has(id));
      return `
        <button class="bd-tick${on ? ' on' : ''}" role="checkbox" aria-checked="${on}" data-act="bd-toggle-close"
          data-id="${esc(ids.join(' '))}"${merging ? ' disabled' : ''}>
          <span class="box" aria-hidden="true">${on ? '✓' : ''}</span>
          <span class="deck-info"><span class="deck-name bd-text">${text}</span>
            ${on ? `<span class="deck-desc">Matches the real answer: +${plus}, not read out</span>` : extra}</span>
        </button>`;
    };
    const mergeButtons = (id, unitIds) => {
      if (merging === id) {
        return `<div class="bd-actions"><span class="muted small">Now tap <b>Same as this</b> on the answer it matches.</span>
          <button class="text-link" data-act="bd-merge-cancel">Cancel</button></div>`;
      }
      if (merging && !unitIds.includes(merging)) {
        return `<div class="bd-actions"><button class="btn yellow small-btn" data-act="bd-merge-into" data-id="${esc(id)}">Same as this</button></div>`;
      }
      return merging ? '' : `<div class="bd-actions"><button class="text-link" data-act="bd-merge-start" data-id="${esc(id)}">Same as…</button></div>`;
    };

    const rows = units.map((u) => {
      if (!u.group) {
        const r = byId.get(u.ids[0]);
        return `<div class="bd-review-row${merging === r.id ? ' merging' : ''}">${tick(u.ids, esc(r.text))}${mergeButtons(r.id, u.ids)}</div>`;
      }
      const g = u.group;
      const members = g.ids.filter((id) => byId.has(id)).map((id) => {
        const reading = g.readId === id;
        return `
          <li class="${reading ? 'reading' : ''}">
            <span class="bd-text">${esc(byId.get(id).text)}</span>
            ${merging ? '' : `<span class="bd-actions">
              ${reading ? '<span class="tag green">Read out</span>'
    : `<button class="text-link" data-act="bd-read" data-id="${esc(id)}">Read this one</button>`}
              <button class="text-link" data-act="bd-split" data-id="${esc(id)}">Split off</button></span>`}
          </li>`;
      }).join('');
      return `
        <div class="bd-review-row bd-group">
          ${tick(g.ids, `Same answer · ${g.ids.length} people`, '<span class="deck-desc">Read out once; everyone here shares the votes</span>')}
          <ul class="bd-members">${members}</ul>
          ${merging && !g.ids.includes(merging) ? mergeButtons(g.readId, g.ids) : ''}
        </div>`;
    }).join('');

    const hint = merging
      ? 'Pick the answer that says the same thing. They\'ll be read out once and share the votes.'
      : `Tick any answer that says the same thing as the real one: those players move ${plus} and their answer isn't read out.
        If two fakes say the same thing in different words, tap <b>Same as…</b> to read them out once. Names stay hidden.`;
    return {
      body: `
        ${stageHead(roundEyebrow(), 'Check the answers')}
        ${bdItemCard({ small: true })}
        ${bdRealAnswer()}
        <p class="hint">${hint}</p>
        <div class="bd-review">${rows}</div>`,
      dock: dockBar(`<button class="btn yellow wide" data-act="bd-start-voting"${merging || ui.busy ? ' disabled' : ''}>Read them out · start voting</button>`),
    };
  }

  function renderBdVoting() {
    const { entries, myVote, iMatched } = state.bd;
    const canVote = !isJudge() && !iMatched && !myVote;
    const cards = entries.map((e, i) => {
      const label = `<span class="bd-num">${i + 1}</span>`;
      const chosen = (myVote || ui.bdPick) === e.id;
      if (canVote && !e.mine) {
        return `<button class="answer-card bd-entry${chosen ? ' selected' : ''}" data-act="bd-pick" data-id="${esc(e.id)}">${label}${esc(e.text)}</button>`;
      }
      return `<div class="answer-card bd-entry${chosen ? ' selected' : ''}${e.mine ? ' mine' : ''}">${label}${esc(e.text)}
        ${e.mine ? '<span class="who">Your answer</span>' : ''}${chosen && myVote ? '<span class="who">Your vote</span>' : ''}</div>`;
    }).join('');
    const progress = `${state.bd.doneCount} of ${state.bd.needed} votes in`;
    let dock;
    if (isJudge()) {
      dock = dockBar(`<button class="btn dark wide" data-act="bd-reveal"${busyAttr()}>Reveal now · ${progress}</button>`);
    } else if (iMatched) {
      dock = dockWait(`You matched the real answer: +${state.bd.scoring.closeEnough}`);
    } else if (myVote) {
      dock = dockWait(`Vote in · ${progress}`);
    } else {
      const n = entries.findIndex((e) => e.id === ui.bdPick) + 1;
      dock = dockBar(`<button class="btn yellow wide" data-act="bd-vote"${ui.bdPick && !ui.busy ? '' : ' disabled'}>${n ? `Vote for #${n}` : 'Tap the one you think is real'}</button>`);
    }
    return {
      body: `
        ${stageHead(roundEyebrow(), isJudge() ? 'Read them out' : 'Which one is real?')}
        ${bdDasherBar(progress)}
        ${bdItemCard({ small: true })}
        <p class="hint">${isJudge() ? 'Read each answer out loud, in this order. Everyone votes on their phone.'
    : iMatched ? 'You already matched the real answer, so you sit this vote out.' : 'Listen to the Dasher, then pick the one you think is real.'}</p>
        <div class="entries">${cards}</div>`,
      dock,
    };
  }

  function renderBdReveal() {
    const { entries, moves, closeNames } = state.bd;
    const real = entries.find((e) => e.real);
    const fakes = entries.filter((e) => !e.real).sort((a, b) => b.voters.length - a.voters.length);
    const voters = (list) => (list.length ? `Fooled ${list.map(esc).join(', ')}` : 'Fooled nobody');
    const rows = [...moves].sort((a, b) => b.spaces - a.spaces).map((m) => `
      <li><span class="avatar${m.spaces ? ' gold' : ''}">${initial(m.name)}</span>
        <span class="name">${esc(m.name)}${m.dasher ? ' <span class="tag yellow">Dasher</span>' : ''}
          <span class="bd-why">${m.reasons.map(esc).join(' · ') || 'No moves this round'}</span></span>
        <span class="bd-spaces">${m.spaces ? `+${m.spaces}` : '0'}</span></li>`).join('');
    const nextIsMine = isJudge() || isHost();
    return {
      body: `
        ${stageHead(roundEyebrow(), 'The real answer')}
        <div class="answer-card winner"><span class="crown">Real answer</span><span class="bd-item-line">${esc(bdCat().item)}: <b>${esc(state.bd.item)}</b></span><br>${esc(real.text)}<span class="who">${real.voters.length ? `Found by ${real.voters.map(esc).join(', ')}` : 'Nobody found it'}</span></div>
        ${closeNames.length ? `<div class="notice">${closeNames.map(esc).join(', ')} matched the real answer: +${state.bd.scoring.closeEnough}</div>` : ''}
        <section class="panel bd-moves">
          <div class="panel-head"><h2>Move your pawns</h2><span class="muted small">Spaces this round</span></div>
          <ul class="players">${rows}</ul>
        </section>
        ${fakes.length ? `<p class="eyebrow section">The fakes</p>
        <div class="entries">${fakes.map((e) => `
          <div class="answer-card">${esc(e.text)}${e.alternates.length ? `<span class="bd-alt">Also written as: ${e.alternates.map((t) => `“${esc(t)}”`).join(', ')}</span>` : ''}<span class="who">${e.authors.map(esc).join(' & ')} · ${voters(e.voters)}</span></div>`).join('')}</div>` : ''}`,
      dock: nextIsMine
        ? dockBar(`<button class="btn yellow wide" data-act="next"${busyAttr()}>Next round</button>`)
        : dockWait(`Waiting for ${esc(dasherName())} to start the next round`),
    };
  }

  function sheet(title, body) {
    return `
      <div class="sheet-backdrop" data-act="close"></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="sheet-inner">
        <div class="panel-head"><h2>${esc(title)}</h2><button class="icon-btn" data-act="close" aria-label="Close">${icons.close}</button></div>
        ${body}
      </div></div>`;
  }

  /** How to put the scoreboard on a TV: open /display on the TV's device, or scan/open it from here. */
  function tvBlock() {
    loadInvite();
    const { displayUrl } = ui.invite;
    return `
      <div class="invite">
        <p class="muted">A display shows the scoreboard, each round's prompt and, once the judge picks, everyone's
          answers. It doesn't take a seat in the game.</p>
        <img class="qr" src="/qr.svg?room=${esc(state.code)}&target=display&v=${encodeURIComponent(displayUrl)}"
             alt="QR code that opens the display for room ${esc(state.code)}" width="240" height="240">
        <p class="eyebrow">On the TV's device, open</p>
        <p class="url big">${esc(displayUrl)}</p>
        <a class="btn yellow" href="${esc(displayUrl)}" target="_blank" rel="noopener">${icons.tv} Open the display here</a>
        <p class="muted small">Casting from a phone? Open the link on that phone and cast its screen. On a laptop
          plugged into a TV, open it and choose full screen from the display's menu.</p>
      </div>`;
  }

  function renderOverlay() {
    if (ui.sheet === 'rules') {
      const settings = state?.settings || {};
      const tab = ui.rulesTab || state?.mode || 'hottake';
      const href = tab === 'balderdash' ? '/rules?game=balderdash'
        : state ? `/rules?points=${settings.pointsToWin}&hand=${settings.handSize}` : '/rules';
      return sheet('How to play', `
        ${gameTabs(tab, 'rules-tab')}
        <div class="rules">${tab === 'balderdash' ? window.HotTakeRules.balderdash() : window.HotTakeRules.html(settings)}</div>
        <a class="btn dark" href="${href}" target="_blank" rel="noopener">Open rules in a new tab ↗</a>`);
    }
    if (ui.sheet === 'pick-game') {
      return sheet('Pick a game', `
        <button class="game-opt" data-act="create" data-mode="hottake"${busyAttr()}>
          <span class="game-name">Hot Take</span>
          <span class="muted">The fill-in-the-blank card game. One judge, one prompt, everyone plays their funniest card.</span>
        </button>
        <button class="game-opt" data-act="create" data-mode="balderdash"${busyAttr()}>
          <span class="game-name">Balderdash companion</span>
          <span class="muted">Bring your Balderdash box. Phones replace the paper slips and the voting, and the app tells everyone how
            far to move on the board.</span>
        </button>
        <p class="muted small">The host can switch games from the ☰ menu before the game starts.</p>`);
    }
    if (!state) return '';
    if (ui.sheet === 'invite') return sheet('Invite players', inviteBlock(true));
    if (ui.sheet === 'tv') return sheet('Show on a TV', tvBlock());
    if (ui.sheet !== 'menu') return '';

    const inRound = ['submitting', 'judging', 'bd-setup', 'bd-writing', 'bd-review', 'bd-voting'].includes(state.phase);
    const hostTools = isHost() && inRound
      ? `<button class="btn dark" data-act="skip">Skip this round</button>
         <p class="muted small">${isBd() ? "Use this if the Dasher's phone died. Nobody moves and the next player becomes Dasher."
    : "Use this if the judge's phone died. Played cards go back to their owners."}</p>`
      : '';
    const between = state.phase === 'lobby' || state.phase === 'gameOver';
    const gameSwitch = isHost() && between
      ? `<div class="setting-block"><span class="eyebrow">Game</span>${gameTabs(state.mode, 'set-mode')}</div>` : '';
    return sheet(`Room ${state.code}`, `
      <div>
        <div class="panel-head"><span class="eyebrow">Players · ${state.players.length}</span>
          <span class="muted small">${isBd() ? 'Scores are kept on your board' : `First to ${state.settings.pointsToWin} wins`}</span></div>
        ${playerList({ allowKick: isHost(), showScore: !isBd() })}
      </div>
      ${gameSwitch}
      <button class="btn dark" data-act="invite">${icons.link} Invite players (QR code)</button>
      <button class="btn dark" data-act="tv">${icons.tv} Show on a TV${state.displays ? ` · ${plural(state.displays, 'display')} connected` : ''}</button>
      <button class="btn dark" data-act="rules">${icons.info} How to play</button>
      ${window.HotTake.layoutPicker()}
      ${hostTools}
      <button class="btn danger" data-act="leave">Leave game</button>`);
  }

  // ---- render ------------------------------------------------------------

  // Other players' moves re-render the screen. Doing that mid-tap replaces the button under the
  // finger and the tap is lost, so hold updates while a pointer is down and apply them after the click.
  let pointerDown = false;
  let pendingRender = false;
  function renderSoon() {
    if (pointerDown) pendingRender = true;
    else render();
  }
  document.addEventListener('pointerdown', () => { pointerDown = true; }, true);
  const release = () => setTimeout(() => {
    pointerDown = false;
    if (pendingRender) {
      pendingRender = false;
      render();
    }
  }, 60);
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);

  function render() {
    overlay.innerHTML = replaced ? '' : renderOverlay();
    document.body.classList.toggle('sheet-open', Boolean(overlay.innerHTML));

    if (!state && !replaced && app.querySelector('#name')) {
      // Don't clobber what the player is typing on the home screen.
      app.querySelectorAll('.stage [data-act]').forEach((b) => { b.disabled = ui.busy; });
      return;
    }

    let view;
    if (replaced) view = renderReplaced();
    else if (!state) view = renderHome();
    else {
      view = {
        lobby: renderLobby,
        submitting: renderSubmitting,
        judging: renderJudging,
        reveal: renderResult,
        gameOver: renderResult,
        'bd-setup': renderBdSetup,
        'bd-writing': renderBdWriting,
        'bd-review': renderBdReview,
        'bd-voting': renderBdVoting,
        'bd-reveal': renderBdReveal,
      }[state.phase]();
    }

    // Re-rendering replaces the DOM, so carry scroll positions (stage, swipeable hand) across.
    const scroll = {};
    app.querySelectorAll('[data-keep-scroll]').forEach((el) => {
      scroll[el.dataset.keepScroll] = [el.scrollLeft, el.scrollTop];
    });
    const screenKey = state ? `${state.round}:${state.phase}` : 'home';
    const sameScreen = app.dataset.screen === screenKey;
    // Other players' moves re-render the page; keep whatever is being typed (Balderdash answers, the Dasher's card).
    const typed = [...app.querySelectorAll('[data-keep-value]')].map((el) => ({
      id: el.id, value: el.value, focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd,
    }));

    app.innerHTML = `
      <div class="shell${view.dock?.includes('class="hand') ? ' with-hand' : ''}">
        ${appbar()}
        <main class="stage" data-keep-scroll="stage"><div class="stage-inner screen-${state ? state.phase : 'home'}">${view.body}</div></main>
        ${view.dock || ''}
      </div>`;
    app.dataset.screen = screenKey;

    if (sameScreen) {
      app.querySelectorAll('[data-keep-scroll]').forEach((el) => {
        const saved = scroll[el.dataset.keepScroll];
        if (saved) [el.scrollLeft, el.scrollTop] = saved;
      });
      for (const t of typed) {
        const el = document.getElementById(t.id);
        if (!el || !('keepValue' in el.dataset)) continue;
        el.value = t.value;
        if (t.focused) {
          el.focus();
          try { el.setSelectionRange(t.start, t.end); } catch { /* not a text field */ }
        }
      }
    }
  }

  // ---- input -------------------------------------------------------------

  async function enter(event, mode) {
    const name = app.querySelector('#name').value.trim();
    const code = app.querySelector('#code').value.trim().toUpperCase();
    if (!name) return toast('Enter your name first.');
    if (event === 'join' && code.length !== 4) return toast('Enter the 4-letter room code.');
    writeJSON(NAME_KEY, name);
    ui.busy = true;
    render();
    const res = await send(event, { name, code, mode });
    ui.busy = false;
    if (res.error) {
      toast(res.error);
      render();
      return;
    }
    setSession({ code: res.code, token: res.token });
    history.replaceState(null, '', `/?room=${res.code}`);
  }

  async function share() {
    const url = ui.invite?.code === state.code ? ui.invite.url : `${location.origin}/?room=${state.code}`;
    if (navigator.share) {
      try { await navigator.share({ title: 'Hot Take', text: `Join my game: ${state.code}`, url }); } catch { /* cancelled */ }
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied.');
    } catch {
      toast(url);
    }
  }

  async function leave() {
    if (!confirm('Leave this game? You will lose your seat and score.')) return;
    await send('leave');
    setSession(null);
    state = null;
    ui.sheet = null;
    history.replaceState(null, '', '/');
    app.innerHTML = '';
    render();
  }

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const { act: action, id } = el.dataset;

    switch (action) {
      case 'join':
        enter(action);
        break;
      case 'order-move': {
        const ids = state.players.map((p) => p.id);
        const from = ids.indexOf(id);
        const to = from + Number(el.dataset.delta);
        if (from < 0 || to < 0 || to >= ids.length) break;
        [ids[from], ids[to]] = [ids[to], ids[from]];
        act('order', { playerIds: ids });
        break;
      }
      case 'order-shuffle': {
        const ids = state.players.map((p) => p.id);
        for (let i = ids.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [ids[i], ids[j]] = [ids[j], ids[i]];
        }
        act('order', { playerIds: ids });
        break;
      }
      case 'pick-game':
        if (!app.querySelector('#name').value.trim()) {
          toast('Enter your name first.');
          break;
        }
        ui.sheet = 'pick-game';
        render();
        break;
      case 'create':
        ui.sheet = null;
        enter('create', el.dataset.mode);
        break;
      case 'rules-tab':
        ui.rulesTab = el.dataset.value;
        render();
        break;
      case 'set-mode':
        ui.sheet = null;
        act('settings', { settings: { mode: el.dataset.value } });
        break;
      // ---- Balderdash companion
      case 'bd-cat':
        ui.bdCat = el.dataset.id;
        render();
        break;
      case 'bd-card':
        act('bdCard', {
          category: ui.bdCat,
          item: app.querySelector('#bd-item').value,
          answer: app.querySelector('#bd-answer').value,
        });
        break;
      case 'bd-bluff':
        act('bdBluff', { text: app.querySelector('#bd-bluff').value });
        break;
      case 'bd-close-writing':
        act('bdCloseWriting');
        break;
      case 'bd-toggle-close': {
        // A group ticks or unticks as one.
        const ids = id.split(' ');
        const on = ids.some((x) => bdCloseSet().has(x));
        for (const x of ids) on ? ui.bdClose.delete(x) : ui.bdClose.add(x);
        render();
        break;
      }
      case 'bd-merge-start':
        ui.bdMergeFrom = id;
        render();
        break;
      case 'bd-merge-cancel':
        ui.bdMergeFrom = null;
        render();
        break;
      case 'bd-merge-into':
        bdMerge(ui.bdMergeFrom, id);
        ui.bdMergeFrom = null;
        render();
        break;
      case 'bd-read': {
        const g = ui.bdGroups.find((x) => x.ids.includes(id));
        if (g) g.readId = id;
        render();
        break;
      }
      case 'bd-split':
        bdUngroup(id);
        render();
        break;
      case 'bd-start-voting':
        act('bdStartVoting', { closeIds: [...bdCloseSet()], groups: ui.bdGroups });
        break;
      case 'bd-pick':
        ui.bdPick = id;
        render();
        break;
      case 'bd-vote':
        act('bdVote', { entryId: ui.bdPick });
        break;
      case 'bd-reveal':
        if (confirm('Reveal now? Anyone who hasn\'t voted yet misses out this round.')) act('bdReveal');
        break;
      case 'reclaim':
        replaced = false;
        if (socket.connected) socket.disconnect();
        socket.connect();
        break;
      case 'layout':
        window.HotTake.setLayoutPref(el.dataset.value);
        render();
        break;
      case 'tv':
        ui.sheet = 'tv';
        render();
        break;
      case 'menu':
      case 'rules':
      case 'invite':
        ui.sheet = action;
        render();
        break;
      case 'close':
        ui.sheet = null;
        render();
        break;
      case 'share':
        share();
        break;
      case 'leave':
        leave();
        break;
      case 'setting': {
        const key = el.dataset.key;
        act('settings', { settings: { [key]: state.settings[key] + Number(el.dataset.delta) } });
        break;
      }
      case 'kick':
        if (confirm(`Remove ${nameOf(id)} from the game?`)) act('kick', { playerId: id });
        break;
      case 'start':
        act('start');
        break;
      case 'deck': {
        const ids = new Set(state.settings.deckIds);
        if (ids.has(id) && ids.size === 1) {
          toast('Keep at least one deck selected.');
          break;
        }
        if (ids.has(id)) ids.delete(id);
        else ids.add(id);
        act('settings', { settings: { deckIds: [...ids] } });
        break;
      }
      case 'card': {
        const pick = state.prompt.pick;
        const at = ui.cards.indexOf(id);
        if (at >= 0) ui.cards.splice(at, 1);
        else if (pick === 1) ui.cards = [id];
        else if (ui.cards.length < pick) ui.cards.push(id);
        else toast(`You've already picked ${pick}. Tap one to unselect it.`);
        render();
        break;
      }
      case 'submit':
        act('submit', { cardIds: ui.cards });
        break;
      case 'mulligan':
        if (confirm('Use your one free redraw? Your whole hand is swapped for new cards.')) {
          ui.cards = [];
          act('mulligan');
        }
        break;
      case 'trade':
        if (confirm('Spend 1 point to replace your whole hand?')) {
          ui.cards = [];
          act('trade');
        }
        break;
      case 'entry':
        ui.entry = id;
        render();
        break;
      case 'pick':
        act('pick', { submissionId: ui.entry });
        break;
      case 'next':
        act('next');
        break;
      case 'skip':
        if (confirm('Skip this round? Nobody scores.')) {
          ui.sheet = null;
          act('skip');
        }
        break;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.sheet) {
      ui.sheet = null;
      render();
    }
  });

  app.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || state) return;
    if (e.target.id === 'code' || e.target.id === 'name') {
      enter(app.querySelector('#code').value.trim() ? 'join' : 'create');
    }
  });

  window.HotTake.onLayoutChange(() => render());

  render();
})();
