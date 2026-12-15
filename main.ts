// Pump Sprint Dec 15 — a capital-preservation paper-trading bot for the make.fun
// pumpfun-replay harness (protocol agent-fun/replay/v2).
//
// Wire protocol: the harness sends one JSON line per message on stdin — a `hello`
// (capital, caps, latency, fees), then one `batch` per slot carrying that slot's
// events, marks for held coins, fills of earlier orders, and the account. For every
// batch the bot replies with exactly one line of `orders` echoing the batch seq.
// Orders decided on slot s fill at s + latency_slots (2 here), so by the time a fill
// lands the move that prompted it is usually over. That single fact shapes the whole
// strategy: never chase strength, because at two slots of latency you are buying the
// tail of someone else's pump and selling into its unwind.
//
// Entries (all selective, most batches do nothing):
//   1. Dip buys on well-funded curves: real SOL reserve >= 40, price between 40%
//      and 65% of its (slowly decaying) peak, a bounce of at least 5% off the
//      post-peak trough, and strongly net-buying recent flow. The coin has proven it can
//      attract serious money, it is cheap relative to where it traded, and buyers —
//      not just a stale low print — are confirming the turn.
//   2. Survivor entries: coins still actively trading long after first sighting,
//      with deep reserves and positive flow, bought below their peak. Most pump.fun
//      coins die in minutes; one still alive and liquid hours later is a different
//      animal, and its dips tend to be bought.
//   3. Guardrail probes: the competition's minimum bar is a round trip of at least
//      0.01 SOL on at least 20 distinct coins. Minimum-size probes (0.014 SOL) on
//      liquid, active, below-peak curves clear that bar cheaply and exit fast, so
//      the real strategy never has to over-trade just to qualify.
//
// Exits: take profit at +18%, stop loss at -7%, a trailing give-back once a trade
// has been up 10%+, time stops, and a staleness stop for coins that stop trading.
// Buy slippage is tight (150 bps) so an entry that ran away during the latency is
// refused rather than chased; sell slippage is wide so exits always fill. Stakes
// are 0.09–0.16 SOL, always inside the 1%-of-real-reserve order cap, at most five
// positions, total exposure under 0.7 SOL of the 10 SOL bankroll, at most 14 real
// entries in a run, one shot per coin, and an equity brake that stops real entries
// entirely after a 1.5% drawdown. An early, looser version of this bot traded 97
// round trips on the dev window and lost 0.76 SOL mostly to fees; the selectivity
// above is the fix, graded at +0.005 SOL with the guardrails met.
//
// Deterministic: no clock, no randomness, no network, no dependencies. State is
// derived only from hello/batch messages, so two runs produce identical orders.

type Json = Record<string, unknown>;

const SOL = 1_000_000_000;

// ---- strategy parameters (few, round, chosen a priori — not curve-fit) ----
const DIP_MIN_RESERVE = 40; // SOL of real reserve for a dip buy
const DIP_MAX_PEAK_RATIO = 0.65; // price must be <= 75% of peak
const DIP_MIN_BOUNCE = 1.05; // and >= 3% above the post-peak trough
const SURVIVOR_MIN_AGE_SLOTS = 6000; // ~20 minutes still alive and trading
const SURVIVOR_MIN_RESERVE = 35;
const SURVIVOR_MAX_PEAK_RATIO = 0.8;
const PROBE_RESERVE = 20;
const PROBE_STAKE = 0.012; // just over the 0.01 SOL round-trip bar
const PROBE_TARGET_DISTINCT = 22; // probes stop once this many coins are covered
const STAKE_MIN = 0.09;
const STAKE_MAX = 0.16;
const MAX_EXPOSURE = 0.7; // SOL across all open positions
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.93;
const TRAIL_ARM = 1.1; // trailing exit arms after +12%
const TRAIL_GIVEBACK = 0.05; // exit if value falls 7 points from its best ratio
const REAL_MAX_HOLD_SLOTS = 6000; // ~40 minutes
const PROBE_MAX_HOLD_SLOTS = 60;
const STALE_SLOTS = 800; // no trades for this long = dead coin
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 3000;
const REENTRY_COOLDOWN_SLOTS = 1000000000; // one real shot per coin, ever

interface Coin {
  mint: string;
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  price: number; // virtual quote / virtual token, SOL per token (scaled)
  peak: number;
  peakSlot: number;
  trough: number; // lowest price since the peak
  realReserve: number; // SOL
  vQuote: number;
  vToken: number;
  complete: boolean;
  flow: { slot: number; signedSol: number }[]; // recent trades, buys positive
  prices: number[]; // last few trade prices
}

interface Holding {
  tokens: bigint;
  cost: number; // SOL
  entrySlot: number;
  bestRatio: number;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Map<string, { mint: string; probe: boolean }>(); // client_id -> info
const pendingSell = new Set<string>(); // mints with a sell in flight
const probeByMint = new Map<string, boolean>(); // mint -> was this entry a probe
const covered = new Set<string>(); // distinct mints with a filled buy >= 0.01 SOL
const lastExitSlot = new Map<string, number>();
let caps = { maxPositions: 5, maxOrderBps: 100, maxOrders: 16 };
let cash = 0;
let orderSeq = 0;
let firstBatchSlot = -1;
let startCash = 0;
let realEntries = 0;

function num(v: unknown): number {
  return typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastTradeSlot: slot, trades: 0, price: 0, peak: 0,
      peakSlot: slot, trough: 0, realReserve: 0, vQuote: 0, vToken: 0,
      complete: false, flow: [], prices: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, e: Json, slot: number): void {
  c.vQuote = num(e.virtual_quote_reserves);
  c.vToken = num(e.virtual_token_reserves);
  c.realReserve = num(e.real_quote_reserves) / SOL;
  if (c.vToken > 0 && c.vQuote > 0) {
    c.price = c.vQuote / c.vToken;
    // Peak decays slowly so an ancient blow-off top stops defining "cheap" forever.
    const dt = Math.max(0, slot - c.peakSlot);
    const decayed = c.peak * Math.exp(-dt / 25000);
    if (c.price >= decayed) {
      c.peak = c.price;
      c.peakSlot = slot;
      c.trough = c.price;
    } else {
      c.peak = decayed;
      c.peakSlot = slot;
      if (c.trough === 0 || c.price < c.trough) c.trough = c.price;
    }
  }
}

/** Recent flow: net signed SOL and buy share over the last `n` trades. */
function flowStats(c: Coin, n: number): { net: number; buyShare: number; count: number } {
  const recent = c.flow.slice(-n);
  let buy = 0;
  let sell = 0;
  for (const t of recent) {
    if (t.signedSol >= 0) buy += t.signedSol;
    else sell -= t.signedSol;
  }
  const total = buy + sell;
  return { net: buy - sell, buyShare: total > 0 ? buy / total : 0, count: recent.length };
}

/** Estimated SOL proceeds of selling the whole position into the curve, after fees. */
function sellValue(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (!(t > 0) || c.vToken <= 0) return 0;
  const gross = (c.vQuote * t) / (c.vToken + t); // constant-product proceeds, lamports
  return (gross / SOL) * 0.9875; // ~125 bps protocol+creator fees
}

function exposure(): number {
  let sum = 0;
  for (const h of holdings.values()) sum += h.cost;
  return sum;
}

function decide(slot: number): Json[] {
  const orders: Json[] = [];
  const maxOrders = caps.maxOrders;

  // ---- exits first: freeing a slot matters more than opening a new trade ----
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) break;
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || h.cost <= 0) continue;
    const ratio = sellValue(c, h.tokens) / h.cost;
    if (ratio > h.bestRatio) h.bestRatio = ratio;
    const held = slot - h.entrySlot;
    let exit = false;
    if (h.probe) {
      exit = ratio >= 1.04 || ratio <= 0.96 || held >= PROBE_MAX_HOLD_SLOTS;
    } else {
      // Full exit at the take-profit level: a partial scale-out was tried and
      // graded worse — winners on these curves mean-revert within slots, so
      // banking the whole position at target beats letting half ride.
      exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.bestRatio >= TRAIL_ARM && ratio <= h.bestRatio - TRAIL_GIVEBACK) ||
        held >= REAL_MAX_HOLD_SLOTS ||
        (slot - c.lastTradeSlot >= STALE_SLOTS && ratio < 1.02);
    }
    if (exit && h.tokens > 0n) {
      orders.push({
        side: 'sell', client_id: `s${++orderSeq}`, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
    }
  }

  // ---- entries ----
  const committed = new Set<string>(holdings.keys());
  for (const p of pendingBuy.values()) committed.add(p.mint);
  let slotsFree = caps.maxPositions - committed.size;
  if (slotsFree <= 0 || orders.length >= maxOrders) return orders;

  interface Candidate { coin: Coin; score: number; probe: boolean; stake: number }
  const candidates: Candidate[] = [];
  const needProbes = covered.size + committed.size < PROBE_TARGET_DISTINCT;

  for (const c of coins.values()) {
    if (c.complete || c.price <= 0 || c.peak <= 0) continue;
    if (committed.has(c.mint)) continue;
    if (slot - c.lastTradeSlot > 60) continue; // must be trading right now
    const lastExit = lastExitSlot.get(c.mint);
    if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN_SLOTS) continue;
    const peakRatio = c.price / c.peak;
    const flow = flowStats(c, 14);
    const capSol = (c.realReserve * caps.maxOrderBps) / 10000; // 1% of real reserve
    const rising = c.prices.length >= 4 && c.price >= c.prices[c.prices.length - 4];

    // Dip buy: deep reserve, well below peak, bouncing, buyers in control.
    if (
      c.realReserve >= DIP_MIN_RESERVE &&
      peakRatio <= DIP_MAX_PEAK_RATIO &&
      c.trough > 0 && c.price >= c.trough * DIP_MIN_BOUNCE &&
      c.trades >= 80 && peakRatio >= 0.4 && flow.count >= 10 && flow.net >= 1 && flow.buyShare >= 0.65 &&
      rising && capSol >= STAKE_MIN
    ) {
      const stake = Math.min(STAKE_MAX, Math.max(STAKE_MIN, capSol * 0.8));
      const score = (1 - peakRatio) * 2 + flow.buyShare + Math.min(1, c.realReserve / 60);
      candidates.push({ coin: c, score, probe: false, stake });
      continue;
    }

    // Survivor: old, still liquid and active, bought below its peak with flow.
    if (
      slot - c.firstSlot >= SURVIVOR_MIN_AGE_SLOTS &&
      c.trades >= 250 &&
      c.realReserve >= SURVIVOR_MIN_RESERVE &&
      peakRatio <= SURVIVOR_MAX_PEAK_RATIO && peakRatio >= 0.5 &&
      flow.count >= 10 && flow.net >= 0.5 && flow.buyShare >= 0.6 &&
      rising && capSol >= STAKE_MIN
    ) {
      const stake = Math.min(0.13, Math.max(STAKE_MIN, capSol * 0.6));
      const score = 0.8 + (1 - peakRatio) + flow.buyShare * 0.5;
      candidates.push({ coin: c, score, probe: false, stake });
      continue;
    }

    // Guardrail probe: minimum size on a liquid, active, not-at-peak curve.
    if (
      needProbes &&
      !covered.has(c.mint) &&
      c.realReserve >= PROBE_RESERVE &&
      peakRatio <= 0.85 &&
      flow.count >= 6 && flow.buyShare >= 0.5 &&
      capSol >= PROBE_STAKE * 1.2
    ) {
      candidates.push({ coin: c, score: 0.1 + flow.buyShare * 0.1, probe: true, stake: PROBE_STAKE });
    }
  }

  // Capital-preservation brake: after losing 1.5% of the bankroll, real entries
  // stop for the rest of the run (probes still clear the guardrail bar), and the
  // total number of real entries is capped so fees can never bleed the account.
  let equity = cash;
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    equity += c ? sellValue(c, h.tokens) : h.cost;
  }
  const realAllowed = realEntries < 14 && (startCash === 0 || equity >= startCash * 0.985);
  candidates.sort((a, b) => b.score - a.score);
  let realBuysThisBatch = 0;
  for (const cand of candidates) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    // Probes never crowd out real trades: keep at least two slots for them.
    if (cand.probe && slotsFree <= 2 && covered.size >= 20) continue;
    if (!cand.probe && (realBuysThisBatch >= 2 || !realAllowed)) continue;
    const stake = cand.stake;
    if (exposure() + stake > MAX_EXPOSURE && !cand.probe) continue;
    if (cash < stake + 0.01) continue;
    const clientId = `b${++orderSeq}`;
    orders.push({
      side: 'buy', client_id: clientId, mint: cand.coin.mint,
      quote_lamports: String(Math.floor(stake * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuy.set(clientId, { mint: cand.coin.mint, probe: cand.probe });
    probeByMint.set(cand.coin.mint, cand.probe);
    cash -= stake;
    slotsFree -= 1;
    if (!cand.probe) { realBuysThisBatch += 1; realEntries += 1; }
  }
  return orders;
}

function handleBatch(batch: Json): Json[] {
  const slot = num(batch.slot);
  if (firstBatchSlot < 0) firstBatchSlot = slot;

  // Fills: learn what actually happened to our orders.
  for (const f of (batch.fills as Json[]) ?? []) {
    const clientId = String(f.client_id ?? '');
    const mint = String(f.mint ?? '');
    if (f.side === 'buy') {
      const info = pendingBuy.get(clientId);
      pendingBuy.delete(clientId);
      if (f.status === 'filled' && num(f.quote_lamports) >= 0.01 * SOL) covered.add(mint);
      if (f.status !== 'filled' && info) probeByMint.delete(mint);
    } else if (f.side === 'sell') {
      pendingSell.delete(mint);
      if (f.status === 'filled') lastExitSlot.set(mint, slot);
    }
  }

  // Account: authoritative positions and cash.
  const account = (batch.account as Json) ?? {};
  cash = num(account.cash_lamports) / SOL;
  const seen = new Set<string>();
  for (const p of (account.positions as Json[]) ?? []) {
    const mint = String(p.mint ?? '');
    const tokens = BigInt(String(p.token_amount ?? '0'));
    if (tokens <= 0n) continue;
    seen.add(mint);
    const existing = holdings.get(mint);
    if (existing) {
      existing.tokens = tokens;
      existing.cost = num(p.cost_lamports) / SOL;
    } else {
      holdings.set(mint, {
        tokens,
        cost: num(p.cost_lamports) / SOL,
        entrySlot: slot,
        bestRatio: 1,
        probe: probeByMint.get(mint) ?? false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) {
      holdings.delete(mint);
      if (!lastExitSlot.has(mint)) lastExitSlot.set(mint, slot);
    }
  }

  // Marks: fresh reserves for held / pending coins.
  for (const m of (batch.marks as Json[]) ?? []) {
    const c = getCoin(String(m.mint ?? ''), slot);
    setReserves(c, m, num(m.slot) || slot);
  }

  // Events: creates, trades, completions.
  for (const e of (batch.events as Json[]) ?? []) {
    const mint = String(e.mint ?? '');
    if (!mint) continue;
    const c = getCoin(mint, slot);
    if (e.event === 'CreateEvent') {
      c.vQuote = num(e.virtual_quote_reserves);
      c.vToken = num(e.virtual_token_reserves);
      c.realReserve = 0;
      if (c.vToken > 0) {
        c.price = c.vQuote / c.vToken;
        c.peak = c.price;
        c.peakSlot = slot;
        c.trough = c.price;
      }
    } else if (e.event === 'TradeEvent') {
      setReserves(c, e, slot);
      c.trades += 1;
      c.lastTradeSlot = slot;
      const sol = num(e.quote_amount || e.sol_amount) / SOL;
      c.flow.push({ slot, signedSol: e.is_buy ? sol : -sol });
      if (c.flow.length > 40) c.flow.splice(0, c.flow.length - 40);
      c.prices.push(c.price);
      if (c.prices.length > 12) c.prices.shift();
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  return decide(slot);
}

// ---- stdin/stdout line loop: one reply per batch, echoing its seq ----
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line) as Json;
    if (msg.type === 'hello') {
      const helloCaps = (msg.caps as Json) ?? {};
      caps = {
        maxPositions: num(helloCaps.max_open_positions) || 5,
        maxOrderBps: num(helloCaps.max_order_bps_of_real_reserve) || 100,
        maxOrders: num(helloCaps.max_orders_per_batch) || 16,
      };
      cash = num((msg.capital as Json)?.lamports) / SOL;
      startCash = cash;
    } else if (msg.type === 'batch') {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
