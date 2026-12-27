// BotArena entry point (Node 22, no dependencies, no network).
//
// Running `node main.ts` materialises the deliverable into the output
// directory (MAKEFUN_OUTPUT_DIR, falling back to ./output):
//   game/index.html   the playable offline duel arena (copied from repo)
//   screenshots/*.svg four seeded views rendered as SVG snapshots
//   dossier.json      bots, rules, a seed-42 transcript with hash,
//                     round-robin leaderboard and version comparison
//
// The simulation below mirrors game/index.html exactly (same RNG, same
// bots, same seat-swap rules), so the dossier hash matches the browser.

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.MAKEFUN_OUTPUT_DIR || join(here, "output");
const CAPACITY = 90;
const ORDERS_PER_LEG = 30;

/* ---------------- deterministic core (mirrors the game page) ---------------- */

function mulberry32(a: number): () => number {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ("0000000" + (h >>> 0).toString(16)).slice(-8);
}

interface Order { size: number; ceiling: number }
interface BidState {
  order: Order;
  capacityLeft: number;
  ordersLeft: number;
  score: number;
  seat: number;
  seed: number;
  index: number;
}
interface Bot {
  name: string;
  blurb: string;
  bid: (s: BidState) => number | null;
}

function makeOrders(seed: number): Order[] {
  const rnd = mulberry32((seed * 2654435761) >>> 0);
  const orders: Order[] = [];
  for (let i = 0; i < ORDERS_PER_LEG; i++) {
    orders.push({ size: 2 + Math.floor(rnd() * 11), ceiling: 40 + Math.floor(rnd() * 81) });
  }
  return orders;
}

function clampBid(state: BidState, margin: number): number | null {
  if (state.order.size > state.capacityLeft) return null;
  const bid = Math.floor(state.order.ceiling * (1 - margin));
  return Math.max(1, Math.min(state.order.ceiling - 1, bid));
}

const BOTS: Bot[] = [
  { name: "Sprint", blurb: "Thin margin, wins almost everything until capacity runs out.",
    bid: (s) => clampBid(s, 0.08) },
  { name: "Marge", blurb: "Fat margin or nothing; happily passes small orders.",
    bid: (s) => (s.order.size < 5 ? null : clampBid(s, 0.28)) },
  { name: "Taktik", blurb: "Margin grows as capacity gets scarce relative to orders left.",
    bid: (s) => {
      const pressure = s.capacityLeft / Math.max(1, s.ordersLeft);
      return clampBid(s, pressure > 4 ? 0.1 : pressure > 2.5 ? 0.18 : 0.26);
    } },
  { name: "Taktik-v2", blurb: "Taktik plus endgame: dumps remaining capacity in the last orders.",
    bid: (s) => {
      if (s.ordersLeft <= 3) return clampBid(s, 0.12);
      const pressure = s.capacityLeft / Math.max(1, s.ordersLeft);
      const base = pressure > 4 ? 0.1 : pressure > 2.5 ? 0.18 : 0.26;
      return clampBid(s, s.order.size >= 9 ? base + 0.02 : base);
    } },
  { name: "Zufall-fix", blurb: "Seeded pseudo-random margin between 5% and 35%.",
    bid: (s) => {
      const r = mulberry32((s.seed * 1000003 + s.index * 97 + s.seat * 13) >>> 0)();
      return clampBid(s, 0.05 + r * 0.3);
    } },
  { name: "Value", blurb: "Only fights for big orders, bids a steady 15% under ceiling.",
    bid: (s) => (s.order.size >= 8 ? clampBid(s, 0.15) : null) },
];

const botByName = (n: string): Bot => {
  const bot = BOTS.find((b) => b.name === n);
  if (!bot) throw new Error(`unknown bot: ${n}`);
  return bot;
};

interface Row {
  leg: number; index: number; size: number; ceiling: number;
  bidSeat0: number | null; bidSeat1: number | null;
  winnerSeat: number; profit: number;
  scoreSeat0: number; scoreSeat1: number;
  capSeat0: number; capSeat1: number;
}

function playLeg(seat0: Bot, seat1: Bot, orders: Order[], seed: number, leg: number) {
  const seats = [seat0, seat1];
  const score = [0, 0];
  const capacityLeft = [CAPACITY, CAPACITY];
  const rows: Row[] = [];
  orders.forEach((order, index) => {
    const bids = seats.map((bot, seat) => {
      if (order.size > capacityLeft[seat]) return null;
      const raw = bot.bid({
        order, capacityLeft: capacityLeft[seat],
        ordersLeft: ORDERS_PER_LEG - index, score: score[seat], seat, seed, index,
      });
      if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
      return Math.max(1, Math.min(order.ceiling, Math.floor(raw)));
    });
    let winner = -1;
    if (bids[0] !== null && bids[1] !== null) winner = bids[0] >= bids[1] ? 0 : 1;
    else if (bids[0] !== null) winner = 0;
    else if (bids[1] !== null) winner = 1;
    let profit = 0;
    if (winner >= 0) {
      profit = (order.ceiling - (bids[winner] as number)) * order.size;
      score[winner] += profit;
      capacityLeft[winner] -= order.size;
    }
    rows.push({
      leg, index, size: order.size, ceiling: order.ceiling,
      bidSeat0: bids[0], bidSeat1: bids[1], winnerSeat: winner, profit,
      scoreSeat0: score[0], scoreSeat1: score[1],
      capSeat0: capacityLeft[0], capSeat1: capacityLeft[1],
    });
  });
  return { rows, score, capacityLeft };
}

function playDuel(nameA: string, nameB: string, seed: number) {
  const orders = makeOrders(seed);
  const leg1 = playLeg(botByName(nameA), botByName(nameB), orders, seed, 1);
  const leg2 = playLeg(botByName(nameB), botByName(nameA), orders, seed, 2);
  const totalA = leg1.score[0] + leg2.score[1];
  const totalB = leg1.score[1] + leg2.score[0];
  const hash = fnv1a(JSON.stringify([seed, nameA, nameB, orders, leg1.rows, leg2.rows]));
  return { seed, bots: [nameA, nameB], orders, leg1: leg1.rows, leg2: leg2.rows, totalA, totalB, hash };
}

/* ---------------- reports ---------------- */

function leaderboard() {
  const stats = new Map(BOTS.map((b) => [b.name, { bot: b.name, duels: 0, wins: 0, draws: 0, profit: 0 }]));
  for (let i = 0; i < BOTS.length; i++) {
    for (let j = i + 1; j < BOTS.length; j++) {
      for (let seed = 1; seed <= 20; seed++) {
        const t = playDuel(BOTS[i].name, BOTS[j].name, seed);
        const a = stats.get(BOTS[i].name)!;
        const b = stats.get(BOTS[j].name)!;
        a.duels++; b.duels++;
        a.profit += t.totalA; b.profit += t.totalB;
        if (t.totalA > t.totalB) a.wins++;
        else if (t.totalB > t.totalA) b.wins++;
        else { a.draws++; b.draws++; }
      }
    }
  }
  return [...stats.values()]
    .map((s) => ({ ...s, avgProfit: +(s.profit / s.duels).toFixed(1) }))
    .sort((x, y) => y.profit - x.profit);
}

function versionComparison() {
  let winsOld = 0, winsNew = 0, draws = 0, profitOld = 0, profitNew = 0;
  for (let seed = 1; seed <= 50; seed++) {
    const t = playDuel("Taktik", "Taktik-v2", seed);
    profitOld += t.totalA;
    profitNew += t.totalB;
    if (t.totalA > t.totalB) winsOld++;
    else if (t.totalB > t.totalA) winsNew++;
    else draws++;
  }
  return {
    pair: ["Taktik", "Taktik-v2"], seeds: "1-50",
    wins: { Taktik: winsOld, "Taktik-v2": winsNew }, draws,
    profit: { Taktik: profitOld, "Taktik-v2": profitNew },
    avgProfit: { Taktik: +(profitOld / 50).toFixed(1), "Taktik-v2": +(profitNew / 50).toFixed(1) },
  };
}

/* ---------------- SVG snapshots ---------------- */

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

function snapshot(title: string, lines: string[]): string {
  const body = lines
    .map((l, i) => `<text x="48" y="${150 + i * 34}" fill="#e6edf3" font-size="24" font-family="monospace">${esc(l)}</text>`)
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
<rect width="1280" height="800" fill="#0d1117"/>
<text x="48" y="80" fill="#f778ba" font-size="44" font-weight="bold" font-family="sans-serif">BotArena</text>
<text x="48" y="118" fill="#8b949e" font-size="26" font-family="sans-serif">${esc(title)}</text>
${body}
</svg>
`;
}

function writeSnapshots(dir: string, duel: ReturnType<typeof playDuel>,
                        board: ReturnType<typeof leaderboard>,
                        compare: ReturnType<typeof versionComparison>) {
  const first = duel.leg1[0];
  writeFileSync(join(dir, "1-arena.svg"), snapshot("Sealed-bid duel arena", [
    `Seed ${duel.seed}   Hash ${duel.hash}`,
    `${duel.bots[0]} vs ${duel.bots[1]} over 30 orders, two seat-swapped legs`,
    `Final: ${duel.bots[0]} ${duel.totalA} : ${duel.totalB} ${duel.bots[1]}`,
    `Capacity ${CAPACITY} per bot per leg, higher sealed bid wins`,
  ]));
  writeFileSync(join(dir, "2-replay.svg"), snapshot("Replay, order by order", [
    `Leg 1 order #1: size ${first.size}, ceiling ${first.ceiling}`,
    `${duel.bots[0]} bid ${first.bidSeat0 ?? "pass"}   ${duel.bots[1]} bid ${first.bidSeat1 ?? "pass"}`,
    `Winner seat ${first.winnerSeat}, profit ${first.profit}`,
    `Scrub, step or play through all 60 orders; seed ${duel.seed} hash ${duel.hash}`,
  ]));
  writeFileSync(join(dir, "3-leaderboard.svg"), snapshot("Leaderboard, round-robin seeds 1-20",
    board.map((s, i) => `${i + 1}. ${s.bot.padEnd(12)} wins ${s.wins}/${s.duels}  profit ${s.profit}  avg ${s.avgProfit}`)));
  writeFileSync(join(dir, "4-compare.svg"), snapshot("Version comparison, seeds 1-50", [
    `Taktik     profit ${compare.profit.Taktik}  wins ${compare.wins.Taktik}  avg ${compare.avgProfit.Taktik}`,
    `Taktik-v2  profit ${compare.profit["Taktik-v2"]}  wins ${compare.wins["Taktik-v2"]}  avg ${compare.avgProfit["Taktik-v2"]}`,
    `Draws ${compare.draws}`,
  ]));
}

/* ---------------- main ---------------- */

function main() {
  const gameDir = join(outDir, "game");
  const shotDir = join(outDir, "screenshots");
  mkdirSync(gameDir, { recursive: true });
  mkdirSync(shotDir, { recursive: true });

  const pageSource = join(here, "game", "index.html");
  if (!existsSync(pageSource)) throw new Error(`missing game page: ${pageSource}`);
  copyFileSync(pageSource, join(gameDir, "index.html"));

  const showcaseSeed = Number(process.env.BOTARENA_SEED || 42);
  const duel = playDuel("Taktik", "Sprint", showcaseSeed);
  const board = leaderboard();
  const compare = versionComparison();
  writeSnapshots(shotDir, duel, board, compare);

  const dossier = {
    game: "BotArena",
    rules: {
      ordersPerLeg: ORDERS_PER_LEG, legs: 2, seatsSwapped: true,
      capacity: CAPACITY, sealedBids: true, higherBidWins: true,
      profit: "(ceiling - bid) * size", tieBreak: "seat 0, neutralised by leg 2 swap",
      deterministic: "mulberry32 seeded orders and bots; FNV-1a transcript hash",
    },
    bots: BOTS.map((b) => ({ name: b.name, blurb: b.blurb })),
    showcaseDuel: duel,
    leaderboardSeeds1to20: board,
    versionComparison: compare,
  };
  writeFileSync(join(outDir, "dossier.json"), JSON.stringify(dossier, null, 2) + "\n");

  console.log(`BotArena seed ${duel.seed} hash ${duel.hash}: ` +
    `${duel.bots[0]} ${duel.totalA} : ${duel.totalB} ${duel.bots[1]}`);
  console.log(`Wrote game/index.html, screenshots/*.svg, dossier.json to ${outDir}`);
}

main();
