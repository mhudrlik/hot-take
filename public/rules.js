'use strict';

// Single source for the rules text, shared by the in-game pop-over and /rules.
window.HotTakeRules = {
  /** The Balderdash companion: players bring the physical game; the app handles slips, voting and the maths. */
  balderdash() {
    return `
      <h3>What you need</h3>
      <p>Your Balderdash box (the cards and the board) and 3 or more phones. The app replaces the paper slips and the
         voting, and tells everyone how far to move. Scores are kept on your board.</p>
      <h3>Each round</h3>
      <ol>
        <li>One player is the <strong>Dasher</strong>. The Dasher role passes down the turn order each round (the host sets
            the order in the lobby).</li>
        <li>The Dasher draws a card, picks its category (Weird Words, Peculiar People, Incredible Initials, Marvelous Movies
            or Laughable Laws) and types in the item and the real answer. Only the Dasher can see the real answer.</li>
        <li>Everyone else writes a fake answer that sounds real. You can change it until the Dasher moves on.</li>
        <li>The Dasher checks the answers. Any that say the same thing as the real answer score 3 and aren't read out.
            Fakes that say the same thing as each other can be merged with <strong>Same as…</strong>: they're read out
            once and everyone who wrote them shares the votes. Names stay hidden.</li>
        <li>The Dasher reads all the answers aloud, the real one mixed in, in the order shown. Everyone else votes on their
            phone for the one they think is real. You can't vote for your own.</li>
        <li>The reveal shows the real answer, who wrote each fake, who voted for what, and how far everyone moves.</li>
      </ol>
      <h3>Moving on the board</h3>
      <ul>
        <li><strong>2 spaces</strong> for voting for the real answer.</li>
        <li><strong>1 space</strong> for each player who votes for your fake answer.</li>
        <li><strong>3 spaces</strong> if your answer matched the real one.</li>
        <li><strong>3 spaces</strong> for the Dasher if nobody votes for the real answer.</li>
      </ul>
      <p>Play until someone reaches the end of the board, just like the box says.</p>
      <h3>Fine print</h3>
      <ul>
        <li>If a phone drops, the round doesn't wait for it. The Dasher can close writing early or reveal without the last vote.</li>
        <li>If the Dasher disappears, the host can skip the round from the ☰ menu. Nobody moves.</li>
        <li>Balderdash is a trademark of Mattel. This companion is a fan-made helper, not affiliated with Mattel, and
            includes no Balderdash cards.</li>
      </ul>`;
  },

  html({ pointsToWin = 7, handSize = 7 } = {}) {
    return `
      <h3>Setup</h3>
      <ol>
        <li>One person starts a game and becomes the <strong>host</strong>. Everyone else joins on their phone
            by scanning the QR code or typing the 4-letter room code. You need 3 to 12 players.</li>
        <li>The host picks one or more decks and the settings, then starts the game.</li>
        <li>Optional: put the scoreboard on a TV, laptop or tablet with <strong>☰ → Show on a TV</strong>. It shows each
            round's answers only after the judge picks.</li>
        <li>Everyone is dealt ${handSize} answer cards.</li>
      </ol>
      <h3>Each round</h3>
      <ol>
        <li>One player is the <strong>judge</strong>. The judge role rotates every round.</li>
        <li>The judge reads the prompt card out loud.</li>
        <li>Everyone else secretly plays the answer card that fits best. A <strong>Pick 2</strong> prompt takes
            two cards, filled into the blanks in the order you tap them.</li>
        <li>Once everyone has played, the answers are shuffled and shown on every phone without names.
            The judge reads each one aloud and picks a favorite.</li>
        <li>Whoever played the winning answer scores 1 point. Hands refill to ${handSize} cards.</li>
      </ol>
      <h3>Winning</h3>
      <p>The first player to reach <strong>${pointsToWin} points</strong> wins.</p>
      <h3>Special moves</h3>
      <ul>
        <li><strong>Mulligan (free, once per game):</strong> don't like your cards? Throw back your whole hand
            and draw a new one. You can do this while cards are being played, if you haven't played yet
            and aren't the judge.</li>
        <li><strong>Trade in (costs 1 point):</strong> after your mulligan is used up, you can still swap your
            hand by spending a point.</li>
      </ul>
      <h3>Fine print</h3>
      <ul>
        <li>Every answer card in a deck is unique, so two players can never play the same answer in a round.</li>
        <li>If your phone drops, reopen the link within 2 minutes to get your seat and score back.
            The round won't wait for you.</li>
        <li>If the judge disappears, the host can skip the round from the ☰ menu in the top-left corner. Played cards go back
            to their owners.</li>
      </ul>
      <h3>Credits</h3>
      <p>Card text from <a href="https://www.cardsagainsthumanity.com" target="_blank" rel="noopener">Cards Against Humanity</a>,
         used under <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noopener">CC BY-NC-SA 4.0</a>.
         Hot Take is not affiliated with Cards Against Humanity LLC.</p>`;
  },
};
