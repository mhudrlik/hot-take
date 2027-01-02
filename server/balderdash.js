'use strict';

// Balderdash companion: players bring the physical game and its cards. The app replaces the paper slips,
// the reading-out order, the voting and the arithmetic; the board is still where scores live.
//
// Round: bd-setup (Dasher enters the card) -> bd-writing (everyone else writes a fake answer) ->
//        bd-review (Dasher marks fakes that are close enough to the real answer) -> bd-voting -> bd-reveal.
//
// These methods are mixed into Room (server/game.js) and use its players, host, judgeId (the Dasher) and
// judge rotation. Only the Dasher ever sees the real answer before the reveal; nobody sees the fake answers
// before voting; nobody learns who wrote what before the reveal.

const { randomUUID } = require('crypto');

const CATEGORIES = {
  words: { name: 'Weird Words', item: 'Word', write: 'Write a fake definition', answer: 'Real definition' },
  people: { name: 'Peculiar People', item: 'Person', write: 'Write why they are famous', answer: 'Why they are really famous' },
  initials: { name: 'Incredible Initials', item: 'Initials', write: 'Write what they stand for', answer: 'What they really stand for' },
  movies: { name: 'Marvelous Movies', item: 'Movie title', write: 'Write a fake plot', answer: 'The real plot' },
  laws: { name: 'Laughable Laws', item: 'Start of the law', write: 'Finish the law', answer: 'How the law really ends' },
};
const MAX_ITEM = 120;
const MAX_ANSWER = 240;
const BD_HISTORY = 50;
const BD_PHASES = ['bd-setup', 'bd-writing', 'bd-review', 'bd-voting', 'bd-reveal'];

// Standard Balderdash moves.
const MOVES = { guessedReal: 2, perVote: 1, dasherStumpedEveryone: 3, closeEnough: 3 };

const same = (a, b) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cleanText(raw, max, what, GameError) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new GameError(`Enter ${what}.`);
  if (text.length > max) throw new GameError(`Keep ${what} under ${max} characters.`);
  return text;
}

function install(Room, GameError) {
  const methods = {
    isBalderdashPhase() {
      return BD_PHASES.includes(this.phase);
    },

    requireDasher(id) {
      if (id !== this.judgeId) throw new GameError('Only the Dasher can do that.');
    },

    /** Called by start() when the room is in Balderdash mode. */
    bdStart() {
      for (const p of this.players) {
        p.score = 0;
        p.hand = [];
      }
      this.round = 0;
      this.judgeId = null;
      this.bdHistory = [];
      this.notice = null;
      this.bdNewRound();
    },

    bdNewRound() {
      this.round += 1;
      this.judgeId = this.nextJudge();
      this.judgeSeat = this.players.findIndex((p) => p.id === this.judgeId);
      this.bd = {
        category: null,
        item: '',
        answer: '',
        bluffs: new Map(), // playerId -> { id, text }; the id is random so the Dasher's check stays anonymous
        close: new Set(), // playerIds whose answer the Dasher ruled close enough
        entries: [], // built for voting: { id, text, real, authors: [playerId] }
        votes: new Map(), // voterId -> entryId
        moves: null,
      };
      this.phase = 'bd-setup';
      this.touch();
    },

    /** Ends the round without moves (Dasher left, or the host skipped it) and starts the next. */
    bdVoid(notice) {
      this.notice = notice;
      this.bdNewRound();
    },

    bdSetCard(byId, { category, item, answer } = {}) {
      if (this.phase !== 'bd-setup') throw new GameError('The card is already set for this round.');
      this.requireDasher(byId);
      if (!CATEGORIES[category]) throw new GameError('Pick a category.');
      this.bd.category = category;
      this.bd.item = cleanText(item, MAX_ITEM, `the ${CATEGORIES[category].item.toLowerCase()}`, GameError);
      this.bd.answer = cleanText(answer, MAX_ANSWER, 'the real answer', GameError);
      this.phase = 'bd-writing';
      this.notice = null;
      this.touch();
    },

    bdWriters() {
      return this.players.filter((p) => p.connected && p.id !== this.judgeId);
    },

    /** Players may send or change their fake answer until the Dasher moves on. */
    bdSubmitBluff(playerId, text) {
      this.requirePlayer(playerId);
      if (this.phase !== 'bd-writing') throw new GameError('Answers are closed for this round.');
      if (playerId === this.judgeId) throw new GameError('The Dasher writes the real answer, not a fake one.');
      const previous = this.bd.bluffs.get(playerId);
      this.bd.bluffs.set(playerId, { id: previous?.id ?? randomUUID(), text: cleanText(text, MAX_ANSWER, 'your answer', GameError) });
      // Everyone connected has written: hand over to the Dasher's check.
      if (this.bdWriters().every((p) => this.bd.bluffs.has(p.id))) this.phase = 'bd-review';
      this.touch();
    },

    /** The Dasher can stop waiting once at least one answer is in. */
    bdCloseWriting(byId) {
      this.requireDasher(byId);
      if (this.phase !== 'bd-writing') throw new GameError('Answers are already closed.');
      if (this.bd.bluffs.size === 0) throw new GameError('Wait for at least one answer.');
      this.phase = 'bd-review';
      this.touch();
    },

    /**
     * The Dasher's check before reading out: fakes that match the real answer (by the Dasher's judgement)
     * earn 3 and are left out of the vote. Exact matches are ticked automatically.
     */
    bdReviewList() {
      return [...this.bd.bluffs.values()].map(({ id, text }) => ({ id, text, close: same(text, this.bd.answer) }));
    },

    /**
     * Cleans the Dasher's "Same as…" groups: [{ ids: [bluffId, ...], readId }]. Unknown ids (e.g. the
     * writer left) are dropped, an answer can only be in one group, and groups need two answers.
     * Returns a Map of bluffId -> { ids: Set, readId }.
     */
    bdCleanGroups(groups) {
      const known = new Set([...this.bd.bluffs.values()].map((b) => b.id));
      const byBluff = new Map();
      for (const g of Array.isArray(groups) ? groups : []) {
        const ids = [...new Set(Array.isArray(g?.ids) ? g.ids : [])].filter((id) => known.has(id) && !byBluff.has(id));
        if (ids.length < 2) continue;
        const group = { ids: new Set(ids), readId: ids.includes(g.readId) ? g.readId : ids[0] };
        for (const id of ids) byBluff.set(id, group);
      }
      return byBluff;
    },

    bdStartVoting(byId, closeIds = [], groups = []) {
      this.requireDasher(byId);
      if (this.phase !== 'bd-review') throw new GameError('It is not time to vote.');
      const ids = new Set(Array.isArray(closeIds) ? closeIds : []);
      const grouped = this.bdCleanGroups(groups);
      const matches = (b) => ids.has(b.id) || same(b.text, this.bd.answer);
      // Answers merged together said the same thing: if one of them matches the real answer, they all do.
      const closeBluffs = new Set();
      for (const b of this.bd.bluffs.values()) {
        if (!matches(b)) continue;
        closeBluffs.add(b.id);
        for (const other of grouped.get(b.id)?.ids || []) closeBluffs.add(other);
      }
      this.bd.close = new Set([...this.bd.bluffs.entries()].filter(([, b]) => closeBluffs.has(b.id)).map(([pid]) => pid));

      // Each group is read out once, in the wording the Dasher chose, and credited to everyone in it.
      // Identical fakes are merged the same way without the Dasher having to.
      const entries = [{ id: randomUUID(), text: this.bd.answer, real: true, authors: [], alternates: [] }];
      const groupEntry = new Map(); // group -> entry
      for (const [pid, b] of this.bd.bluffs) {
        if (this.bd.close.has(pid)) continue;
        const group = grouped.get(b.id);
        let entry = group ? groupEntry.get(group) : null;
        if (!entry) entry = entries.find((e) => !e.real && same(e.text, b.text));
        if (!entry) {
          const readText = group ? [...this.bd.bluffs.values()].find((x) => x.id === group.readId).text : b.text;
          entry = { id: randomUUID(), text: readText, real: false, authors: [], alternates: [] };
          entries.push(entry);
        }
        if (group) groupEntry.set(group, entry);
        entry.authors.push(pid);
        if (!same(b.text, entry.text) && !entry.alternates.some((t) => same(t, b.text))) entry.alternates.push(b.text);
      }
      this.bd.entries = shuffle(entries);
      this.bd.votes = new Map();
      this.phase = 'bd-voting';
      this.bdMaybeReveal();
      this.touch();
    },

    /** Who votes: everyone but the Dasher and anyone who already matched the real answer. */
    bdVoters() {
      return this.players.filter((p) => p.connected && p.id !== this.judgeId && !this.bd.close.has(p.id));
    },

    bdVote(playerId, entryId) {
      this.requirePlayer(playerId);
      if (this.phase !== 'bd-voting') throw new GameError('Voting is not open.');
      if (playerId === this.judgeId) throw new GameError('The Dasher does not vote.');
      if (this.bd.close.has(playerId)) throw new GameError('You already matched the real answer, so you sit this vote out.');
      if (this.bd.votes.has(playerId)) throw new GameError('You already voted.');
      const entry = this.bd.entries.find((e) => e.id === entryId);
      if (!entry) throw new GameError('Pick one of the answers.');
      if (entry.authors.includes(playerId)) throw new GameError("You can't vote for your own answer.");
      this.bd.votes.set(playerId, entryId);
      this.bdMaybeReveal();
      this.touch();
    },

    bdMaybeReveal() {
      if (this.phase !== 'bd-voting') return;
      if (this.bdVoters().every((p) => this.bd.votes.has(p.id))) this.bdReveal();
    },

    /** The Dasher can reveal without waiting for the last vote (e.g. a phone went to sleep). */
    bdRevealNow(byId) {
      this.requireDasher(byId);
      if (this.phase !== 'bd-voting') throw new GameError('There is nothing to reveal yet.');
      this.bdReveal();
      this.touch();
    },

    bdReveal() {
      const name = (id) => this.player(id)?.name ?? '(left)';
      const tally = new Map();
      const credit = (pid, spaces, reason) => {
        if (!this.player(pid)) return;
        const row = tally.get(pid) || { spaces: 0, reasons: [] };
        row.spaces += spaces;
        row.reasons.push(reason);
        tally.set(pid, row);
      };

      let someoneGotIt = false;
      for (const [voter, entryId] of this.bd.votes) {
        const entry = this.bd.entries.find((e) => e.id === entryId);
        if (!entry) continue;
        if (entry.real) {
          someoneGotIt = true;
          credit(voter, MOVES.guessedReal, 'Picked the real answer');
        } else {
          for (const author of entry.authors) credit(author, MOVES.perVote, `Fooled ${name(voter)}`);
        }
      }
      for (const pid of this.bd.close) credit(pid, MOVES.closeEnough, 'Wrote the real answer');
      if (this.bd.votes.size > 0 && !someoneGotIt) credit(this.judgeId, MOVES.dasherStumpedEveryone, 'Nobody found the real answer');

      this.bd.moves = this.players.map((p) => {
        const row = tally.get(p.id) || { spaces: 0, reasons: [] };
        // Group "Fooled X" lines into one: "Fooled Ana, Ben".
        const fooled = row.reasons.filter((r) => r.startsWith('Fooled ')).map((r) => r.slice(7));
        const other = row.reasons.filter((r) => !r.startsWith('Fooled '));
        const reasons = [...other, ...(fooled.length ? [`Fooled ${fooled.join(', ')}`] : [])];
        return { playerId: p.id, name: p.name, spaces: row.spaces, reasons, dasher: p.id === this.judgeId };
      });

      this.bdHistory.push({
        round: this.round,
        dasherName: name(this.judgeId),
        category: this.bd.category,
        item: this.bd.item,
        answer: this.bd.answer,
      });
      if (this.bdHistory.length > BD_HISTORY) this.bdHistory.shift();
      this.phase = 'bd-reveal';
    },

    bdNextRound(byId) {
      if (this.phase !== 'bd-reveal') throw new GameError('The round is not over yet.');
      if (byId !== this.judgeId && byId !== this.hostId) throw new GameError('Waiting for the Dasher to continue.');
      this.notice = null;
      this.bdNewRound();
    },

    /** Keeps a round moving when someone drops out or leaves. */
    bdPlayerGone(id, name, { left }) {
      if (!this.isBalderdashPhase() || !this.bd) return;
      if (left && id === this.judgeId && this.phase !== 'bd-reveal') {
        this.bdVoid(`${name} (the Dasher) left. Starting a new round.`);
        return;
      }
      if (left) {
        this.bd.bluffs.delete(id);
        this.bd.votes.delete(id);
        this.bd.close.delete(id);
        for (const e of this.bd.entries) e.authors = e.authors.filter((a) => a !== id);
        this.bd.entries = this.bd.entries.filter((e) => e.real || e.authors.length);
        for (const [voter, entryId] of this.bd.votes) if (!this.bd.entries.some((e) => e.id === entryId)) this.bd.votes.delete(voter);
      }
      if (this.phase === 'bd-writing' && this.bd.bluffs.size > 0 && this.bdWriters().every((p) => this.bd.bluffs.has(p.id))) {
        this.phase = 'bd-review';
      }
      this.bdMaybeReveal();
    },

    /** Who has finished this step, for the "played / thinking" tags. */
    bdDoneIds() {
      if (!this.bd) return new Set();
      if (this.phase === 'bd-writing') return new Set(this.bd.bluffs.keys());
      if (this.phase === 'bd-voting') return new Set(this.bd.votes.keys());
      return new Set();
    },

    bdNeeded() {
      if (this.phase === 'bd-writing') return this.bdWriters().length;
      if (this.phase === 'bd-voting') return this.bdVoters().length;
      return 0;
    },

    /** What one player may see. */
    bdViewFor(playerId) {
      if (!this.bd) return { categories: CATEGORIES, scoring: MOVES, history: this.bdHistory || [] };
      const isDasher = playerId === this.judgeId;
      const revealed = this.phase === 'bd-reveal';
      const votingOrLater = this.phase === 'bd-voting' || revealed;
      const name = (id) => this.player(id)?.name ?? '(left)';
      return {
        categories: CATEGORIES,
        scoring: MOVES,
        category: this.bd.category,
        item: this.bd.item || null,
        // The real answer: the Dasher always, everyone else only at the reveal.
        answer: isDasher || revealed ? this.bd.answer || null : null,
        myBluff: this.bd.bluffs.get(playerId)?.text ?? null,
        myVote: this.bd.votes.get(playerId) ?? null,
        iMatched: this.bd.close.has(playerId),
        doneCount: this.bdDoneIds().size,
        needed: this.bdNeeded(),
        // The Dasher's private check, anonymous so it stays fair.
        review: isDasher && this.phase === 'bd-review' ? this.bdReviewList() : null,
        entries: votingOrLater ? this.bd.entries.map((e) => (revealed
          ? {
            id: e.id,
            text: e.text,
            real: e.real,
            authors: e.authors.map(name),
            alternates: e.alternates || [],
            voters: [...this.bd.votes].filter(([, v]) => v === e.id).map(([voter]) => name(voter)),
          }
          : { id: e.id, text: e.text, mine: e.authors.includes(playerId) })) : null,
        closeNames: revealed ? [...this.bd.close].map(name) : null,
        moves: revealed ? this.bd.moves : null,
        history: this.bdHistory,
      };
    },

    /** What a TV/scoreboard display may see: the same as a non-Dasher player, minus anything personal. */
    bdDisplayView() {
      const v = this.bdViewFor(null);
      delete v.myBluff;
      delete v.myVote;
      delete v.iMatched;
      if (v.entries && this.phase === 'bd-voting') v.entries = v.entries.map(({ id, text }) => ({ id, text }));
      return v;
    },
  };
  Object.assign(Room.prototype, methods);
}

module.exports = { install, CATEGORIES, MOVES, BD_PHASES };
