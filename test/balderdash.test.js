'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Room, GameError, normalizeDeck } = require('../server/game');

const deck = normalizeDeck({
  prompts: Array.from({ length: 20 }, (_, i) => ({ text: `P${i} ____` })),
  answers: Array.from({ length: 200 }, (_, i) => `A${i}`),
}, 'test');

/** A Balderdash room with `n` players, started, and the Dasher's card set. */
function setup(n = 4, { card = true } = {}) {
  const room = new Room('TEST', [deck]);
  const players = Array.from({ length: n }, (_, i) => room.join(`P${i}`));
  const host = players[0];
  room.updateSettings(host.id, { mode: 'balderdash' });
  room.start(host.id);
  const dasher = room.player(room.judgeId);
  const others = room.players.filter((p) => p.id !== dasher.id);
  if (card) room.bdSetCard(dasher.id, { category: 'words', item: 'Flibbertigibbet', answer: 'A flighty, talkative person.' });
  return { room, host, dasher, others };
}

const entryFor = (room, text) => room.bd.entries.find((e) => e.text === text);
const movesOf = (room, player) => room.bd.moves.find((m) => m.playerId === player.id);

test('host switches to the Balderdash companion in the lobby; a round starts with the Dasher setting the card', () => {
  const { room, dasher, others } = setup(3, { card: false });
  assert.equal(room.mode, 'balderdash');
  assert.equal(room.phase, 'bd-setup');
  assert.throws(() => room.bdSetCard(others[0].id, { category: 'words', item: 'x', answer: 'y' }), /Only the Dasher/);
  assert.throws(() => room.bdSetCard(dasher.id, { category: 'nope', item: 'x', answer: 'y' }), /Pick a category/);
  assert.throws(() => room.bdSetCard(dasher.id, { category: 'laws', item: '  ', answer: 'y' }), /Enter the start of the law/);
  room.bdSetCard(dasher.id, { category: 'movies', item: 'Tapeheads', answer: 'Two friends start a video company.' });
  assert.equal(room.phase, 'bd-writing');
  assert.equal(room.viewFor(others[0].id).bd.categories.movies.write, 'Write a fake plot');
});

test('mode can only change between games, and only by the host', () => {
  const room = new Room('TEST', [deck]);
  const host = room.join('H');
  const guest = room.join('G');
  room.join('X');
  assert.throws(() => room.updateSettings(guest.id, { mode: 'balderdash' }), /host/);
  assert.throws(() => room.updateSettings(host.id, { mode: 'chess' }), /Unknown game/);
  room.start(host.id);
  assert.equal(room.phase, 'submitting', 'Hot Take is the default');
  assert.throws(() => room.updateSettings(host.id, { mode: 'balderdash' }), /between games/);
});

test('privacy: the real answer, the fakes and their authors stay hidden until their step', () => {
  const { room, dasher, others } = setup(4);
  const [a, b, c] = others;
  assert.equal(room.viewFor(a.id).bd.answer, null, 'players never see the real answer before the reveal');
  assert.equal(room.viewFor(dasher.id).bd.answer, 'A flighty, talkative person.', 'the Dasher does');
  assert.equal(room.displayView().bd.answer, null, 'neither does the TV');

  room.bdSubmitBluff(a.id, 'A small hat worn at weddings.');
  const writing = JSON.stringify([room.viewFor(b.id), room.viewFor(dasher.id), room.displayView()]);
  assert.ok(!writing.includes('A small hat'), 'nobody sees fake answers while people are writing');
  assert.equal(room.viewFor(a.id).bd.myBluff, 'A small hat worn at weddings.', 'except your own');

  room.bdSubmitBluff(b.id, 'A type of garden gnome.');
  room.bdSubmitBluff(c.id, 'An old word for a hiccup.');
  assert.equal(room.phase, 'bd-review');
  const review = room.viewFor(dasher.id).bd.review;
  assert.equal(review.length, 3);
  const ids = new Set(room.players.map((p) => p.id));
  assert.ok(review.every((r) => !ids.has(r.id)), "the Dasher's check doesn't reveal who wrote what");
  assert.equal(room.viewFor(a.id).bd.review, null);

  room.bdStartVoting(dasher.id, []);
  const voting = [room.viewFor(a.id), room.displayView()];
  for (const v of voting) {
    assert.equal(v.bd.entries.length, 4);
    for (const e of v.bd.entries) assert.deepEqual(Object.keys(e).filter((k) => k !== 'mine').sort(), ['id', 'text'], 'no authors or real flag during voting');
  }
  assert.equal(room.viewFor(a.id).bd.entries.filter((e) => e.mine).length, 1, 'you can see which one is yours');
  for (const p of room.players) assert.ok(!JSON.stringify(room.displayView()).includes(p.token));
});

test('standard moves: 2 for the real answer, 1 per vote fooled, 3 for a match', () => {
  const { room, dasher, others } = setup(5);
  const [a, b, c, d] = others;
  room.bdSubmitBluff(a.id, 'A small hat.');
  room.bdSubmitBluff(b.id, 'A garden gnome.');
  room.bdSubmitBluff(c.id, 'Someone flighty and talkative'); // close, but not word for word
  room.bdSubmitBluff(d.id, 'A hiccup.');
  const close = room.viewFor(dasher.id).bd.review.find((r) => r.text.startsWith('Someone flighty')).id;
  room.bdStartVoting(dasher.id, [close]);
  assert.equal(room.bd.entries.length, 4, 'the matched answer is not read out');
  assert.throws(() => room.bdVote(c.id, room.bd.entries[0].id), /sit this vote out/);
  assert.throws(() => room.bdVote(dasher.id, room.bd.entries[0].id), /Dasher does not vote/);
  assert.throws(() => room.bdVote(a.id, entryFor(room, 'A small hat.').id), /own answer/);

  const real = room.bd.entries.find((e) => e.real).id;
  room.bdVote(a.id, real); // +2 for a
  room.bdVote(b.id, entryFor(room, 'A small hat.').id); // +1 for a
  room.bdVote(d.id, entryFor(room, 'A small hat.').id); // +1 for a; last voter -> reveal
  assert.equal(room.phase, 'bd-reveal');

  assert.equal(movesOf(room, a).spaces, 4);
  assert.deepEqual(movesOf(room, a).reasons, ['Picked the real answer', `Fooled ${b.name}, ${d.name}`]);
  assert.equal(movesOf(room, b).spaces, 0);
  assert.equal(movesOf(room, c).spaces, 3);
  assert.equal(movesOf(room, d).spaces, 0);
  assert.equal(movesOf(room, dasher).spaces, 0, 'someone found the real answer');

  const reveal = room.viewFor(b.id).bd;
  assert.equal(reveal.answer, 'A flighty, talkative person.');
  const hat = reveal.entries.find((e) => e.text === 'A small hat.');
  assert.deepEqual(hat.authors, [a.name]);
  assert.deepEqual(hat.voters.sort(), [b.name, d.name].sort());
  assert.deepEqual(reveal.closeNames, [c.name]);
  assert.equal(room.displayView().bd.moves.length, 5);
});

test('the Dasher moves 3 when nobody finds the real answer', () => {
  const { room, dasher, others } = setup(3);
  const [a, b] = others;
  room.bdSubmitBluff(a.id, 'A hat.');
  room.bdSubmitBluff(b.id, 'A gnome.');
  room.bdStartVoting(dasher.id, []);
  room.bdVote(a.id, entryFor(room, 'A gnome.').id);
  room.bdVote(b.id, entryFor(room, 'A hat.').id);
  assert.equal(movesOf(room, dasher).spaces, 3);
  assert.equal(movesOf(room, a).spaces, 1);
  assert.equal(movesOf(room, b).spaces, 1);
});

test('an exact copy of the real answer is matched automatically; identical fakes are read out once', () => {
  const { room, dasher, others } = setup(5);
  const [a, b, c, d] = others;
  room.bdSubmitBluff(a.id, '  a flighty, TALKATIVE person. ');
  room.bdSubmitBluff(b.id, 'A gnome.');
  room.bdSubmitBluff(c.id, 'a gnome.');
  room.bdSubmitBluff(d.id, 'A hat.');
  assert.ok(room.viewFor(dasher.id).bd.review.find((r) => r.text.includes('TALKATIVE')).close, 'pre-ticked for the Dasher');
  room.bdStartVoting(dasher.id, []);
  assert.ok(room.bd.close.has(a.id));
  const gnome = room.bd.entries.find((e) => !e.real && e.text.toLowerCase() === 'a gnome.');
  assert.deepEqual(gnome.authors.sort(), [b.id, c.id].sort());
  assert.equal(room.bd.entries.length, 3, 'real + one gnome + hat');
  room.bdVote(d.id, gnome.id);
  room.bdVote(b.id, entryFor(room, 'A hat.').id);
  room.bdVote(c.id, entryFor(room, 'A hat.').id);
  assert.equal(movesOf(room, b).spaces, 1);
  assert.equal(movesOf(room, c).spaces, 1);
  assert.equal(movesOf(room, d).spaces, 2);
  assert.equal(movesOf(room, a).spaces, 3);
});

test('players can change their answer until writing closes; the Dasher can close early', () => {
  const { room, dasher, others } = setup(4);
  const [a] = others;
  assert.throws(() => room.bdCloseWriting(dasher.id), /at least one answer/);
  room.bdSubmitBluff(a.id, 'First try.');
  room.bdSubmitBluff(a.id, 'Better answer.');
  assert.equal(room.viewFor(a.id).bd.myBluff, 'Better answer.');
  assert.throws(() => room.bdCloseWriting(a.id), /Only the Dasher/);
  room.bdCloseWriting(dasher.id);
  assert.equal(room.phase, 'bd-review');
  assert.throws(() => room.bdSubmitBluff(others[1].id, 'Too late.'), /closed/);
});

test('a dropped phone does not hold up writing or voting; the Dasher can reveal early', () => {
  const { room, dasher, others } = setup(4);
  const [a, b, c] = others;
  room.bdSubmitBluff(a.id, 'One.');
  room.bdSubmitBluff(b.id, 'Two.');
  room.setConnected(c.id, false);
  assert.equal(room.phase, 'bd-review');
  room.setConnected(c.id, true);
  room.bdStartVoting(dasher.id, []);
  room.bdVote(a.id, room.bd.entries.find((e) => e.real).id);
  assert.equal(room.phase, 'bd-voting');
  assert.throws(() => room.bdRevealNow(a.id), /Only the Dasher/);
  room.bdRevealNow(dasher.id);
  assert.equal(room.phase, 'bd-reveal');
});

test('the Dasher leaving voids the round; the Dasher role rotates; the host can skip', () => {
  const { room, dasher } = setup(4);
  const seat = room.players.findIndex((p) => p.id === dasher.id);
  room.leave(dasher.id);
  assert.equal(room.phase, 'bd-setup');
  assert.equal(room.round, 2);
  assert.equal(room.judgeId, room.players[seat % room.players.length].id);
  assert.match(room.notice, /Dasher\) left/);
  const before = room.judgeId;
  room.skipRound(room.hostId); // the host may have changed if the Dasher was hosting
  assert.equal(room.round, 3);
  assert.notEqual(room.judgeId, before);
});

test('a writer leaving mid-vote removes their answer and any votes for it', () => {
  const { room, dasher, others } = setup(5);
  const [a, b, c, d] = others;
  room.bdSubmitBluff(a.id, 'Hat.');
  room.bdSubmitBluff(b.id, 'Gnome.');
  room.bdSubmitBluff(c.id, 'Hiccup.');
  room.bdSubmitBluff(d.id, 'Spoon.');
  room.bdStartVoting(dasher.id, []);
  room.bdVote(b.id, entryFor(room, 'Hat.').id);
  room.leave(a.id);
  assert.ok(!room.bd.entries.some((e) => e.text === 'Hat.'));
  assert.ok(!room.bd.votes.has(b.id), 'the vote for a removed answer is cleared so they can vote again');
  room.bdVote(b.id, entryFor(room, 'Hiccup.').id);
  room.bdVote(c.id, entryFor(room, 'Spoon.').id);
  room.bdVote(d.id, entryFor(room, 'Gnome.').id);
  assert.equal(room.phase, 'bd-reveal');
});

test('next round: judge or host continues; late joiners can write right away; back to lobby below 3 players', () => {
  const { room, dasher, others, host } = setup(3);
  const [a, b] = others;
  room.bdSubmitBluff(a.id, 'Hat.');
  room.bdSubmitBluff(b.id, 'Gnome.');
  room.bdStartVoting(dasher.id, []);
  room.bdRevealNow(dasher.id);
  const notDasherOrHost = [a, b].find((p) => p.id !== host.id);
  if (notDasherOrHost.id !== dasher.id) assert.throws(() => room.nextRound(notDasherOrHost.id), /Dasher to continue/);
  room.nextRound(dasher.id);
  assert.equal(room.phase, 'bd-setup');
  assert.equal(room.bdHistory.length, 1);
  assert.equal(room.bdHistory[0].item, 'Flibbertigibbet');

  const late = room.join('Late');
  assert.deepEqual(late.hand, [], 'no Hot Take cards are dealt in Balderdash mode');
  room.bdSetCard(room.judgeId, { category: 'initials', item: 'FBI', answer: 'Federal Bureau of Investigation.' });
  room.bdSubmitBluff(late.id, 'Fun Bread Inc.');
  room.leave(late.id);
  room.leave(room.players.find((p) => p.id !== room.judgeId).id);
  assert.equal(room.phase, 'lobby');
  assert.equal(room.bd, null);
});

test('text limits', () => {
  const { room, others } = setup(3);
  assert.throws(() => room.bdSubmitBluff(others[0].id, 'x'.repeat(241)), /under 240/);
  assert.throws(() => room.bdSubmitBluff(others[0].id, '   '), GameError);
});

test('the host-set order decides who is Dasher first', () => {
  const room = new Room('TEST', [deck]);
  const [a, b, c] = ['A', 'B', 'C'].map((n) => room.join(n));
  room.updateSettings(a.id, { mode: 'balderdash' });
  room.setOrder(a.id, [b.id, c.id, a.id]);
  room.start(a.id);
  assert.equal(room.judgeId, b.id);
  room.skipRound(a.id);
  assert.equal(room.judgeId, c.id);
});

test('the Dasher merges fakes that say the same thing in different words', () => {
  const { room, dasher, others } = setup(5);
  const [a, b, c, d] = others;
  room.bdSubmitBluff(a.id, 'A small hat.');
  room.bdSubmitBluff(b.id, 'A tiny hat');
  room.bdSubmitBluff(c.id, 'a little cap');
  room.bdSubmitBluff(d.id, 'A garden gnome.');
  const review = room.viewFor(dasher.id).bd.review;
  const idOf = (text) => review.find((r) => r.text === text).id;
  const hats = [idOf('A small hat.'), idOf('A tiny hat'), idOf('a little cap')];
  room.bdStartVoting(dasher.id, [], [{ ids: hats, readId: idOf('A tiny hat') }]);

  assert.equal(room.bd.entries.length, 3, 'real + one hat entry + gnome');
  const hat = room.bd.entries.find((e) => e.text === 'A tiny hat');
  assert.deepEqual(hat.authors.sort(), [a.id, b.id, c.id].sort());
  assert.ok(!room.viewFor(d.id).bd.entries.some((e) => e.text === 'A small hat.'), 'only the chosen wording is read out');
  assert.ok(room.viewFor(a.id).bd.entries.find((e) => e.id === hat.id).mine, 'each author sees the merged entry as theirs');
  assert.throws(() => room.bdVote(a.id, hat.id), /own answer/);

  room.bdVote(d.id, hat.id);
  room.bdVote(a.id, room.bd.entries.find((e) => e.text === 'A garden gnome.').id);
  room.bdVote(b.id, room.bd.entries.find((e) => e.real).id);
  room.bdVote(c.id, room.bd.entries.find((e) => e.text === 'A garden gnome.').id);
  assert.equal(room.phase, 'bd-reveal');
  assert.equal(movesOf(room, a).spaces, 1, 'every author in the group gets the vote');
  assert.equal(movesOf(room, b).spaces, 3, '1 for the vote + 2 for finding the real answer');
  assert.equal(movesOf(room, c).spaces, 1);
  assert.equal(movesOf(room, d).spaces, 2, 'fooled two players');

  const reveal = room.displayView().bd.entries.find((e) => e.text === 'A tiny hat');
  assert.deepEqual(reveal.authors.sort(), [a.name, b.name, c.name].sort());
  assert.deepEqual(reveal.alternates.sort(), ['A small hat.', 'a little cap'].sort(), 'the other wordings are shown at the reveal');
});

test('merge groups: ticking one answer as matching the real one covers its whole group; bad input is ignored', () => {
  const { room, dasher, others } = setup(5);
  const [a, b, c, d] = others;
  room.bdSubmitBluff(a.id, 'A flighty chatterbox.');
  room.bdSubmitBluff(b.id, 'Someone who talks a lot and flits about.');
  room.bdSubmitBluff(c.id, 'A hat.');
  room.bdSubmitBluff(d.id, 'A gnome.');
  const review = room.viewFor(dasher.id).bd.review;
  const idOf = (text) => review.find((r) => r.text === text).id;
  room.bdStartVoting(dasher.id, [idOf('A flighty chatterbox.')], [
    { ids: [idOf('A flighty chatterbox.'), idOf('Someone who talks a lot and flits about.')] },
    { ids: [idOf('A hat.'), 'not-a-real-id'] }, // one real answer left: not a group
    { ids: [idOf('A hat.'), idOf('A flighty chatterbox.')] }, // the chatterbox is already grouped
    'junk',
  ]);
  assert.ok(room.bd.close.has(a.id) && room.bd.close.has(b.id));
  assert.equal(room.bd.entries.length, 3, 'real + hat + gnome');
  assert.ok(room.bd.entries.some((e) => e.text === 'A hat.') && room.bd.entries.some((e) => e.text === 'A gnome.'));
});

test('a group with no chosen wording is read out in its first answer', () => {
  const { room, dasher, others } = setup(4);
  const [a, b, c] = others;
  room.bdSubmitBluff(a.id, 'One way to say it.');
  room.bdSubmitBluff(b.id, 'Another way to say it.');
  room.bdSubmitBluff(c.id, 'Something else.');
  const review = room.viewFor(dasher.id).bd.review;
  const first = review.find((r) => r.text.endsWith('way to say it.'));
  const second = review.find((r) => r.text.endsWith('way to say it.') && r !== first);
  room.bdStartVoting(dasher.id, [], [{ ids: [first.id, second.id], readId: 'nope' }]);
  assert.ok(room.bd.entries.some((e) => e.text === first.text));
  assert.ok(!room.bd.entries.some((e) => e.text === second.text));
});
