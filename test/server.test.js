'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createServer, loadDecks } = require('../server/index');
const path = require('path');

function client(url) {
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  socket.latest = null;
  socket.on('state', (s) => { socket.latest = s; });
  socket.call = (event, payload) => socket.timeout(2000).emitWithAck(event, payload);
  return socket;
}

const settle = () => new Promise((r) => setTimeout(r, 60));

test('three phones play a full round over sockets', async (t) => {
  const decks = loadDecks(path.join(__dirname, '..', 'data', 'decks'));
  const { server } = createServer({ decks, graceMs: 200 });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const phones = [client(url), client(url), client(url)];
  t.after(() => {
    phones.forEach((s) => s.close());
    server.close();
  });

  const created = await phones[0].call('create', { name: 'Ana' });
  assert.ok(created.ok);
  assert.match(created.code, /^[A-Z]{4}$/);

  assert.equal((await phones[1].call('join', { code: created.code.toLowerCase(), name: 'Ben' })).ok, true);
  assert.equal((await phones[2].call('join', { code: 'ZZZZ', name: 'Cy' })).error, 'No game with that code.');
  const cy = await phones[2].call('join', { code: created.code, name: 'Cy' });
  assert.ok(cy.ok);

  assert.match((await phones[1].call('action', { type: 'start' })).error, /host/);
  assert.ok((await phones[0].call('action', { type: 'settings', settings: { deckIds: ['02-main'] } })).ok);
  assert.ok((await phones[0].call('action', { type: 'start' })).ok);
  await settle();

  const main = new Set(decks.find((d) => d.id === '02-main').answers.map((a) => a.text));
  assert.ok(phones[1].latest.you.hand.every((c) => main.has(c.text)));
  const judgeId = phones[0].latest.judgeId;
  const judge = phones.find((s) => s.latest.you.id === judgeId);
  const players = phones.filter((s) => s !== judge);
  for (const s of players) {
    const res = await s.call('action', { type: 'submit', cardIds: s.latest.you.hand.slice(0, s.latest.prompt.pick).map((c) => c.id) });
    assert.ok(res.ok, res.error);
  }
  await settle();
  assert.equal(judge.latest.phase, 'judging');
  assert.equal(judge.latest.submissions.length, 2);

  const pick = judge.latest.submissions[0].id;
  assert.ok((await judge.call('action', { type: 'pick', submissionId: pick })).ok);
  await settle();
  assert.equal(players[0].latest.phase, 'reveal');
  assert.equal(players[0].latest.players.reduce((n, p) => n + p.score, 0), 1);

  // A phone drops and comes back with its token: same seat, same score.
  const before = phones[2].latest.you;
  phones[2].close();
  await settle();
  assert.equal(phones[0].latest.players.find((p) => p.id === before.id).connected, false);
  phones[2] = client(url);
  const rejoin = await phones[2].call('join', { code: created.code, token: cy.token });
  assert.ok(rejoin.ok);
  await settle();
  assert.equal(phones[2].latest.you.id, before.id);
  assert.equal(phones[2].latest.you.score, before.score);

  // A phone that never comes back is removed after the grace period.
  phones[2].close();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(phones[0].latest.players.length, 2);
  assert.equal(phones[0].latest.phase, 'lobby');
});

test('shipped decks are playable out of the box', () => {
  const decks = loadDecks(path.join(__dirname, '..', 'data', 'decks'));
  assert.ok(decks.length >= 3);
  assert.equal(new Set(decks.map((d) => d.id)).size, decks.length);
  assert.equal(decks[0].name, 'Family Edition', 'the default deck should be the kid-safe one');
  for (const d of decks) {
    // Biggest possible game: 12 players with 12-card hands, plus a pick-2 in flight.
    assert.ok(d.answers.length >= 12 * 14, `${d.name} has only ${d.answers.length} answers`);
    assert.ok(d.prompts.length >= 30, `${d.name} has only ${d.prompts.length} prompts`);
    assert.ok(d.description, `${d.name} needs a description`);
    for (const p of d.prompts) assert.ok([1, 2, 3].includes(p.pick));
  }
});

test('invite endpoints: QR svg and join URL', async (t) => {
  const { server } = createServer({ decks: loadDecks(path.join(__dirname, '..', 'data', 'decks')) });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;

  const qr = await fetch(`${base}/qr.svg?room=bcdf`);
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(await qr.text(), /^<svg/);
  assert.equal((await fetch(`${base}/qr.svg?room=<script>`)).status, 400);

  const invite = await (await fetch(`${base}/api/invite?room=BCDF`)).json();
  assert.match(invite.url, /\/\?room=BCDF$/);
  // localhost is swapped for a LAN address when one exists (outside Docker).
  if (invite.reachable) assert.doesNotMatch(invite.url, /localhost/);

  const proxied = await (await fetch(`${base}/api/invite?room=BCDF`, {
    headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cards.example.com' },
  })).json();
  assert.equal(proxied.url, 'https://cards.example.com/?room=BCDF');

  assert.equal((await fetch(`${base}/rules`)).status, 200);

  // The TV/scoreboard display page and its link.
  assert.equal(proxied.displayUrl, 'https://cards.example.com/display?room=BCDF');
  const page = await fetch(`${base}/display?room=BCDF`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /display\.js/);
  const tvQr = await fetch(`${base}/qr.svg?room=BCDF&target=display`);
  assert.equal(tvQr.status, 200);
  assert.notEqual(await tvQr.text(), await (await fetch(`${base}/qr.svg?room=BCDF`)).text(), 'display QR encodes a different URL');
});

test('themed family decks stay family-safe and well-formed', () => {
  const decks = loadDecks(path.join(__dirname, '..', 'data', 'decks')).filter((d) => /^01[a-z]-/.test(d.id));
  assert.ok(decks.length >= 7, `expected the themed family decks, found ${decks.length}`);
  // Whole words only, so "Buttercup", "peel" or "pool" stay allowed.
  const banned = /\b(butts?|pee|peed|peeing|poop\w*|poo|farts?|farting|vomit\w*|barf\w*|puke[sd]?|puking|boogers?|toilets?|naked|sexy|sex|drunk\w*|beer|wine|kill\w*|dead|die|dies|died|murder\w*|blood\w*|hell|damn\w*|god|jesus|guns?|weapons?)\b/i;
  for (const d of decks) {
    assert.match(d.description, /family-friendly|safe for work/i, `${d.name}: description should say it's family/work safe`);
    for (const p of d.prompts) {
      assert.doesNotMatch(p.text, banned, `${d.name} prompt: ${p.text}`);
      const blanks = (p.text.match(/_{3,}/g) || []).length;
      assert.ok(blanks <= p.pick, `${d.name} prompt has more blanks than picks: ${p.text}`);
      if (p.pick > 1) assert.equal(blanks, p.pick, `${d.name} pick-${p.pick} prompt needs ${p.pick} blanks: ${p.text}`);
    }
    for (const a of d.answers) assert.doesNotMatch(a.text, banned, `${d.name} answer: ${a.text}`);
  }
});

test('a TV display follows a room without taking a seat', async (t) => {
  const decks = loadDecks(path.join(__dirname, '..', 'data', 'decks'));
  const { server } = createServer({ decks, graceMs: 50 });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const [a, b, c, tv] = [client(url), client(url), client(url), client(url)];
  tv.views = [];
  tv.on('display', (v) => tv.views.push(v));
  let ended = false;
  tv.on('room-ended', () => { ended = true; });
  t.after(() => {
    [a, b, c, tv].forEach((s) => s.close());
    server.close();
  });

  assert.equal((await tv.call('watch', { code: 'ZZZZ' })).error, 'No game with that code.');
  const { code } = await a.call('create', { name: 'Ana' });
  assert.ok((await tv.call('watch', { code: code.toLowerCase() })).ok);
  await settle();
  assert.equal(tv.views.at(-1).phase, 'lobby');
  assert.equal(a.latest.displays, 1, 'host sees the display count');

  // A display is not a player: with only two players the game can't start.
  await b.call('join', { code, name: 'Ben' });
  assert.match((await a.call('action', { type: 'start' })).error, /at least 3/);
  assert.equal(a.latest.players.length, 2);
  await c.call('join', { code, name: 'Cy' });
  assert.ok((await a.call('action', { type: 'start' })).ok);
  await settle();
  assert.equal(tv.views.at(-1).phase, 'submitting');
  assert.ok(tv.views.at(-1).prompt.text);

  const phones = [a, b, c];
  const judge = phones.find((s) => s.latest.you.id === s.latest.judgeId);
  const played = [];
  for (const s of phones.filter((x) => x !== judge)) {
    const cards = s.latest.you.hand.slice(0, s.latest.prompt.pick);
    played.push(...cards.map((x) => x.text));
    await s.call('action', { type: 'submit', cardIds: cards.map((x) => x.id) });
  }
  await settle();
  assert.equal(tv.views.at(-1).phase, 'judging');
  const everything = JSON.stringify(tv.views);
  for (const text of played) assert.ok(!everything.includes(text), `display saw "${text}" before the pick`);

  await judge.call('action', { type: 'pick', submissionId: judge.latest.submissions[0].id });
  await settle();
  const reveal = tv.views.at(-1);
  assert.equal(reveal.phase, 'reveal');
  const shown = reveal.history.at(-1).submissions.flatMap((s) => s.cards.map((x) => x.text));
  assert.deepEqual(shown.sort(), played.sort());

  // Displays are told when the game goes away.
  for (const s of phones) await s.call('leave');
  await settle();
  assert.ok(ended, 'display was told the room ended');
});

test('Balderdash companion over sockets: turn order, a full round, and a display that sees nothing early', async (t) => {
  const decks = loadDecks(path.join(__dirname, '..', 'data', 'decks'));
  const { server } = createServer({ decks, graceMs: 50 });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const phones = [client(url), client(url), client(url), client(url)];
  const tv = client(url);
  tv.views = [];
  tv.on('display', (v) => tv.views.push(v));
  t.after(() => {
    [...phones, tv].forEach((s) => s.close());
    server.close();
  });

  const { code } = await phones[0].call('create', { name: 'Ana', mode: 'balderdash' });
  for (const [i, name] of ['Ben', 'Cy', 'Dee'].entries()) await phones[i + 1].call('join', { code, name });
  await tv.call('watch', { code });
  await settle();
  assert.equal(phones[1].latest.mode, 'balderdash');
  assert.equal(tv.views.at(-1).mode, 'balderdash');

  // The host puts Cy first, so Cy is the first Dasher.
  const ids = phones[0].latest.players.map((p) => p.id);
  assert.match((await phones[1].call('action', { type: 'order', playerIds: ids.reverse() })).error, /host/);
  const byName = Object.fromEntries(phones[0].latest.players.map((p) => [p.name, p.id]));
  assert.ok((await phones[0].call('action', { type: 'order', playerIds: [byName.Cy, byName.Ana, byName.Ben, byName.Dee] })).ok);
  assert.ok((await phones[0].call('action', { type: 'start' })).ok);
  await settle();
  const dasher = phones[2];
  assert.equal(dasher.latest.judgeId, byName.Cy);
  assert.equal(dasher.latest.phase, 'bd-setup');

  const answer = 'A hat worn only on Tuesdays.';
  assert.ok((await dasher.call('action', { type: 'bdCard', category: 'words', item: 'Zorbit', answer })).ok);
  const fakes = { Ana: 'A small moon.', Ben: 'A sneeze in Danish.', Dee: 'A toy spinning top.' };
  for (const s of [phones[0], phones[1], phones[3]]) {
    assert.ok((await s.call('action', { type: 'bdBluff', text: fakes[s.latest.you.name] })).ok);
  }
  await settle();
  assert.equal(dasher.latest.phase, 'bd-review');
  const beforeVoting = JSON.stringify(tv.views);
  assert.ok(!beforeVoting.includes(answer), 'display saw the real answer early');
  for (const f of Object.values(fakes)) assert.ok(!beforeVoting.includes(f), 'display saw a fake answer before voting');
  assert.ok(!JSON.stringify(phones[0].latest).includes(answer), 'a player saw the real answer early');

  assert.ok((await dasher.call('action', { type: 'bdStartVoting', closeIds: [] })).ok);
  await settle();
  const entries = phones[0].latest.bd.entries;
  assert.equal(entries.length, 4);
  const real = tv.views.at(-1).bd.entries.find((e) => e.text === answer);
  assert.ok(real && !('real' in real), 'during voting the display lists answers without marking the real one');
  // Ana finds the real answer; Ben and Dee both fall for Ana's fake.
  const anaFake = entries.find((e) => e.text === fakes.Ana).id;
  await phones[0].call('action', { type: 'bdVote', entryId: real.id });
  await phones[1].call('action', { type: 'bdVote', entryId: anaFake });
  await phones[3].call('action', { type: 'bdVote', entryId: anaFake });
  await settle();
  const reveal = tv.views.at(-1);
  assert.equal(reveal.phase, 'bd-reveal');
  assert.equal(reveal.bd.answer, answer);
  const spaces = Object.fromEntries(reveal.bd.moves.map((m) => [m.name, m.spaces]));
  assert.deepEqual(spaces, { Cy: 0, Ana: 4, Ben: 0, Dee: 0 });
  assert.ok((await dasher.call('action', { type: 'next' })).ok);
  await settle();
  assert.equal(phones[0].latest.judgeId, byName.Ana, 'the Dasher passes down the host-set order');
});
