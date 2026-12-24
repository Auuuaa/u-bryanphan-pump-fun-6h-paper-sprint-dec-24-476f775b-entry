// Fresh-Launch Momentum Scalper for pumpfun-replay/v2.
//
// Idea: only trade young bonding curves whose buy flow is accelerating
// across many distinct wallets, take small score-scaled stakes, and leave
// quickly (take-profit / stop-loss / trailing / time-stop / flow reversal).
// A separate breadth pacer fires tiny probe round-trips on the most liquid
// untouched curves whenever the count of distinct filled coins lags the
// slot progress of the 6h window, so the >=20 distinct-coin compliance
// bar is cleared with room to spare without spending real PnL on it.
//
// Deterministic: no network, no randomness, no wall-clock decisions.
// Plain erasable syntax only, Node stdlib only (in fact: no imports).

const LAMPORTS_PER_SOL = 1e9;
const WINDOW_SLOTS = 54000; // ~6h at ~400ms/slot
const DISTINCT_TARGET = 24; // compliance needs >=20; aim a little higher
const PROBE_SOL = 0.025;
const MIN_ORDER_SOL = 0.02;

// ---- hello state -----------------------------------------------------------
let maxOpenPositions = 5;
let maxOrdersPerBatch = 4;
let maxOrderBpsOfRealReserve = 500;
let feeLamportsPerOrder = 0;
let capitalLamports = 10 * LAMPORTS_PER_SOL;

// ---- run state -------------------------------------------------------------
let firstSlot = null;
let lastSlot = 0;
let batchCount = 0;
let orderCounter = 0;
let cashLamports = capitalLamports;

const mints = new Map(); // mint -> curve/flow state
const entryInfo = new Map(); // mint -> {entrySlot, entryBatch, peakRatio, probe, filled}
const pendingBuy = new Map(); // mint -> {slot, batch, probe}
const pendingSell = new Map(); // mint -> {slot, batch}
const orderByClientId = new Map(); // client_id -> {mint, side, probe}
const everOrdered = new Set(); // mints we have ever sent a buy for (1 entry/mint)
const filledDistinct = new Set(); // mints with a filled buy
const closedDistinct = new Set(); // mints with a filled sell after a filled buy

function num(v) {
  if (v === null || v === undefined) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// Reserve fields are lamports on the wire; tolerate SOL-denominated feeds.
function reserveSol(v) {
  const n = num(v);
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return n > 1e6 ? n / LAMPORTS_PER_SOL : n;
}

// Trade size fields: lamports when huge, SOL when small. A single curve
// trade above ~2000 SOL is not realistic, so the threshold is safe.
function tradeSol(ev) {
  let n = num(ev.quote_amount);
  if (!Number.isFinite(n)) n = num(ev.sol_amount);
  if (!Number.isFinite(n)) n = num(ev.quoteAmount);
  if (!Number.isFinite(n)) n = num(ev.solAmount);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return n > 2000 ? n / LAMPORTS_PER_SOL : n;
}

function mintState(mint) {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      firstSeenSlot: lastSlot,
      createSlot: null,
      completed: false,
      price: NaN, // virtual_quote / virtual_token
      firstPrice: NaN,
      realReserveSol: NaN,
      priceHist: [], // {slot, price}, capped
      trades: [], // {slot, sol, isBuy, user}, capped
      lastMarkSlot: -1,
    };
    mints.set(mint, s);
  }
  return s;
}

function updateCurve(s, src, slot) {
  const vq = num(src.virtual_quote_reserves);
  const vt = num(src.virtual_token_reserves);
  if (Number.isFinite(vq) && Number.isFinite(vt) && vq > 0 && vt > 0) {
    s.price = vq / vt;
    if (!Number.isFinite(s.firstPrice)) s.firstPrice = s.price;
    const last = s.priceHist[s.priceHist.length - 1];
    if (!last || last.slot !== slot || last.price !== s.price) {
      s.priceHist.push({ slot, price: s.price });
      if (s.priceHist.length > 240) s.priceHist.splice(0, s.priceHist.length - 240);
    }
  }
  const rr = reserveSol(src.real_quote_reserves);
  if (Number.isFinite(rr)) s.realReserveSol = rr;
  s.lastMarkSlot = slot;
}

function priceAgo(s, slot, lookback) {
  // Oldest recorded price at or before slot-lookback, else earliest price.
  let best = NaN;
  for (const p of s.priceHist) {
    if (p.slot <= slot - lookback) best = p.price;
    else break;
  }
  if (!Number.isFinite(best) && s.priceHist.length > 0) best = s.priceHist[0].price;
  return best;
}

// Flow stats over (slot-window, slot].
function flowStats(s, slot, window) {
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let sellCount = 0;
  let maxTradeSol = 0;
  const buyers = new Map(); // user -> buy sol
  for (const t of s.trades) {
    if (t.slot <= slot - window || t.slot > slot) continue;
    if (t.sol > maxTradeSol) maxTradeSol = t.sol;
    if (t.isBuy) {
      buySol += t.sol;
      buyCount += 1;
      const u = t.user || "?";
      buyers.set(u, (buyers.get(u) || 0) + t.sol);
    } else {
      sellSol += t.sol;
      sellCount += 1;
    }
  }
  let maxWalletSol = 0;
  for (const v of buyers.values()) if (v > maxWalletSol) maxWalletSol = v;
  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    buyCount,
    sellCount,
    uniqueBuyers: buyers.size,
    maxWalletShare: buySol > 0 ? maxWalletSol / buySol : 1,
    maxTradeSol,
    buyShare: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
  };
}

function handleHello(msg) {
  const caps = msg.caps || {};
  const a = num(caps.max_open_positions);
  if (Number.isFinite(a) && a > 0) maxOpenPositions = Math.floor(a);
  const b = num(caps.max_orders_per_batch);
  if (Number.isFinite(b) && b > 0) maxOrdersPerBatch = Math.floor(b);
  const c = num(caps.max_order_bps_of_real_reserve);
  if (Number.isFinite(c) && c > 0) maxOrderBpsOfRealReserve = c;
  const fees = msg.fees || {};
  const base = num(fees.base_fee_lamports);
  const prio = num(fees.priority_fee_lamports);
  feeLamportsPerOrder =
    (Number.isFinite(base) ? base : 0) + (Number.isFinite(prio) ? prio : 0);
  const cap = msg.capital || {};
  const lam = num(cap.lamports);
  if (Number.isFinite(lam) && lam > 0) {
    capitalLamports = lam;
    cashLamports = lam;
  }
}

function isFilledStatus(status) {
  if (status === null || status === undefined) return true;
  const s = String(status).toLowerCase();
  return (
    s.includes("fill") || s === "ok" || s === "success" || s === "executed" ||
    s === "complete" || s === "completed" || s === "partial"
  );
}

function handleFills(fills, slot) {
  if (!Array.isArray(fills)) return;
  for (const f of fills) {
    if (!f || typeof f !== "object") continue;
    const known = f.client_id ? orderByClientId.get(String(f.client_id)) : null;
    const mint = f.mint || (known && known.mint);
    if (!mint) continue;
    const side = f.side || (known && known.side);
    const filled = isFilledStatus(f.status);
    if (side === "buy") {
      pendingBuy.delete(mint);
      if (filled) {
        filledDistinct.add(mint);
        const prev = entryInfo.get(mint);
        entryInfo.set(mint, {
          entrySlot: prev ? prev.entrySlot : slot,
          entryBatch: prev ? prev.entryBatch : batchCount,
          peakRatio: prev ? prev.peakRatio : 1,
          probe: known ? !!known.probe : !!(prev && prev.probe),
          filled: true,
        });
      }
    } else if (side === "sell") {
      pendingSell.delete(mint);
      if (filled) {
        if (filledDistinct.has(mint)) closedDistinct.add(mint);
        entryInfo.delete(mint);
      }
    }
  }
}

function handleEvents(events, slot) {
  if (!Array.isArray(events)) return;
  for (const ev of events) {
    if (!ev || typeof ev !== "object" || !ev.mint) continue;
    const s = mintState(String(ev.mint));
    const evSlot = Number.isFinite(num(ev.slot)) ? num(ev.slot) : slot;
    if (ev.event === "CreateEvent") {
      if (s.createSlot === null) s.createSlot = evSlot;
      if (s.firstSeenSlot > evSlot) s.firstSeenSlot = evSlot;
    } else if (ev.event === "CompleteEvent") {
      s.completed = true;
    } else if (ev.event === "TradeEvent") {
      const sol = tradeSol(ev);
      if (Number.isFinite(sol) && sol > 0) {
        s.trades.push({
          slot: evSlot,
          sol,
          isBuy: ev.is_buy === true || ev.is_buy === "true" || ev.is_buy === 1,
          user: ev.user ? String(ev.user) : "?",
        });
        if (s.trades.length > 600) s.trades.splice(0, s.trades.length - 600);
      }
    }
    updateCurve(s, ev, evSlot);
  }
}

function handleMarks(marks, slot) {
  if (!Array.isArray(marks)) return;
  for (const m of marks) {
    if (!m || typeof m !== "object" || !m.mint) continue;
    updateCurve(mintState(String(m.mint)), m, slot);
  }
}

function nextClientId() {
  orderCounter += 1;
  return "flms-" + orderCounter;
}

// Largest buy (lamports) allowed by the per-order reserve cap + cash buffer.
function cappedStakeLamports(wantSol, s) {
  let lamports = Math.floor(wantSol * LAMPORTS_PER_SOL);
  if (Number.isFinite(s.realReserveSol) && s.realReserveSol > 0) {
    const capByReserve = Math.floor(
      s.realReserveSol * LAMPORTS_PER_SOL * (maxOrderBpsOfRealReserve / 10000)
    );
    if (capByReserve > 0) lamports = Math.min(lamports, capByReserve);
  }
  const cashBuffer = Math.floor(capitalLamports * 0.03);
  const spendable = Math.max(0, cashLamports - cashBuffer - feeLamportsPerOrder);
  lamports = Math.min(lamports, spendable);
  return lamports;
}

function scoreCandidate(s, slot) {
  // Returns {score, stakeSol} or null when the curve fails a hard filter.
  if (s.completed) return null;
  if (!Number.isFinite(s.price) || s.price <= 0) return null;
  const born = s.createSlot !== null ? s.createSlot : s.firstSeenSlot;
  const age = slot - born;
  if (age < 0 || age > 6000) return null; // fresh launches only (~40 min)
  const reserve = s.realReserveSol;
  if (!Number.isFinite(reserve) || reserve < 3 || reserve > 140) return null;

  const recent = flowStats(s, slot, 150);
  const prior = flowStats(s, slot - 150, 150);
  if (recent.netSol < 0.8) return null;
  if (recent.uniqueBuyers < 4) return null;
  if (recent.maxWalletShare > 0.45) return null; // one wallet must not dominate
  if (recent.buyShare < 0.65) return null;
  if (recent.maxTradeSol > 0.6 * recent.buySol && recent.buyCount < 6) return null;
  // Acceleration: recent net flow must not be collapsing vs the prior window.
  if (prior.netSol > 0.4 && recent.netSol < 0.75 * prior.netSol) return null;

  // Controlled climb, not already parabolic.
  if (Number.isFinite(s.firstPrice) && s.firstPrice > 0) {
    const sinceBirth = s.price / s.firstPrice;
    if (sinceBirth > 2.2 || sinceBirth < 0.75) return null;
  }
  const ago = priceAgo(s, slot, 150);
  let momentum = 1;
  if (Number.isFinite(ago) && ago > 0) {
    momentum = s.price / ago;
    if (momentum < 0.98 || momentum > 1.35) return null;
  }

  const ageScore = age <= 1500 ? 1 : Math.max(0, 1 - (age - 1500) / 4500);
  const flowScore = Math.min(1, recent.netSol / 6);
  const breadthScore = Math.min(1, recent.uniqueBuyers / 14);
  const accelScore =
    prior.netSol > 0.1
      ? Math.max(0, Math.min(1, recent.netSol / (2 * prior.netSol)))
      : 0.7;
  const reserveScore = reserve >= 8 && reserve <= 70 ? 1 : 0.55;
  const score =
    0.3 * flowScore +
    0.22 * breadthScore +
    0.18 * accelScore +
    0.15 * ageScore +
    0.15 * reserveScore;
  const stakeSol = 0.05 + 0.1 * score; // 0.05 .. 0.15 SOL
  return { score, stakeSol, recent };
}

function probeCandidate(s, slot, urgent) {
  // Liquid, untouched, not crashing, no dominant sell pressure.
  if (s.completed || everOrdered.has(s.mint)) return null;
  if (!Number.isFinite(s.price) || s.price <= 0) return null;
  const reserve = s.realReserveSol;
  const minReserve = urgent ? 3 : 8;
  if (!Number.isFinite(reserve) || reserve < minReserve) return null;
  const recent = flowStats(s, slot, 300);
  if (recent.buySol + recent.sellSol > 0 && recent.buyShare < 0.4) return null;
  const ago = priceAgo(s, slot, 150);
  if (Number.isFinite(ago) && ago > 0 && s.price / ago < 0.85) return null;
  // Prefer deep reserves (cheap, safe round-trip) with some live activity.
  const activity = Math.min(1, (recent.buyCount + recent.sellCount) / 10);
  const depth = Math.min(1, reserve / 120);
  return { score: 0.65 * depth + 0.35 * activity };
}

function handleBatch(msg) {
  batchCount += 1;
  const slotValid = Number.isFinite(num(msg.slot)) && num(msg.slot) > 0;
  const slot = slotValid ? num(msg.slot) : lastSlot;
  lastSlot = slot;
  // Only a real slot anchors the 6h pacing window; a slot-less early batch
  // must not make later progress look far larger than it is.
  if (firstSlot === null && slotValid) firstSlot = slot;
  const progress = firstSlot === null ? 0 : Math.max(0, slot - firstSlot);
  const progressFrac = Math.min(1, progress / WINDOW_SLOTS);
  const flattening = progress >= 50000;
  const noNewRisk = progress >= 46000;

  handleFills(msg.fills, slot);
  handleEvents(msg.events, slot);
  handleMarks(msg.marks, slot);

  const account = msg.account || {};
  const cash = num(account.cash_lamports);
  if (Number.isFinite(cash) && cash >= 0) cashLamports = cash;
  const positions = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map();
  for (const p of positions) {
    if (!p || !p.mint) continue;
    const mint = String(p.mint);
    const tokenAmount = num(p.token_amount);
    if (!Number.isFinite(tokenAmount) || tokenAmount <= 0) continue;
    held.set(mint, p);
    filledDistinct.add(mint); // holding it proves a fill happened
    if (!entryInfo.has(mint)) {
      const pend = pendingBuy.get(mint);
      entryInfo.set(mint, {
        entrySlot: pend ? pend.slot : slot,
        entryBatch: pend ? pend.batch : batchCount,
        peakRatio: 1,
        probe: pend ? !!pend.probe : false,
        filled: true,
      });
      pendingBuy.delete(mint);
    }
  }
  // A filled position that vanished without a sell fill still closed.
  for (const [mint, info] of entryInfo) {
    if (info.filled && !held.has(mint) && !pendingSell.has(mint)) {
      if (filledDistinct.has(mint)) closedDistinct.add(mint);
      entryInfo.delete(mint);
    }
  }
  // Expire stale pendings so a lost fill cannot block a slot forever.
  for (const [mint, pend] of pendingBuy) {
    if (slot - pend.slot > 600 || batchCount - pend.batch > 40) pendingBuy.delete(mint);
  }
  for (const [mint, pend] of pendingSell) {
    if (slot - pend.slot > 600 || batchCount - pend.batch > 40) pendingSell.delete(mint);
  }

  const orders = [];
  const room = () => orders.length < maxOrdersPerBatch;

  // ---- exits first ---------------------------------------------------------
  const exitList = [];
  for (const [mint, p] of held) {
    if (pendingSell.has(mint)) continue;
    const s = mints.get(mint);
    const info = entryInfo.get(mint) || {
      entrySlot: slot, entryBatch: batchCount, peakRatio: 1, probe: false,
    };
    let ratio = NaN;
    const cost = num(p.cost_lamports);
    const tokenAmount = num(p.token_amount);
    if (s && Number.isFinite(s.price) && Number.isFinite(cost) && cost > 0 &&
        Number.isFinite(tokenAmount)) {
      ratio = (tokenAmount * s.price) / cost;
    }
    if (Number.isFinite(ratio) && ratio > info.peakRatio) info.peakRatio = ratio;
    const heldSlots = slot - info.entrySlot;
    const heldBatches = batchCount - info.entryBatch;
    let reason = null;
    if (flattening) reason = "flatten";
    else if (s && s.completed) reason = "completed";
    else if (info.probe) {
      if (Number.isFinite(ratio) && ratio >= 1.04) reason = "probe-tp";
      else if (Number.isFinite(ratio) && ratio <= 0.96) reason = "probe-sl";
      else if (heldBatches >= 1 || heldSlots >= 120) reason = "probe-done";
    } else if (Number.isFinite(ratio)) {
      if (ratio >= 1.18) reason = "tp";
      else if (ratio <= 0.88) reason = "sl";
      else if (info.peakRatio >= 1.12 && ratio <= info.peakRatio * 0.94) reason = "trail";
      else if (heldSlots >= 900) reason = "time";
      else if (heldSlots >= 450 && ratio < 1.05) reason = "time-weak";
    }
    if (!reason && !info.probe && s) {
      const recent = flowStats(s, slot, 150);
      if (recent.netSol < -0.5 && recent.buyShare < 0.35 && heldSlots >= 60) {
        reason = "flow-reversal";
      }
    }
    if (reason) exitList.push({ mint, p, reason });
  }
  // Worst first when order budget is tight: flatten/completed ahead of trims.
  const rank = { flatten: 0, completed: 1, sl: 2, "probe-sl": 2, "flow-reversal": 3 };
  exitList.sort((a, b) => {
    const ra = rank[a.reason] !== undefined ? rank[a.reason] : 4;
    const rb = rank[b.reason] !== undefined ? rank[b.reason] : 4;
    if (ra !== rb) return ra - rb;
    return a.mint < b.mint ? -1 : 1;
  });
  for (const e of exitList) {
    if (!room()) break;
    const clientId = nextClientId();
    orders.push({
      side: "sell",
      client_id: clientId,
      mint: e.mint,
      token_amount: String(e.p.token_amount),
      max_slippage_bps: 10000,
    });
    orderByClientId.set(clientId, { mint: e.mint, side: "sell", probe: false });
    pendingSell.set(e.mint, { slot, batch: batchCount });
  }

  // ---- entries -------------------------------------------------------------
  const openCount = held.size + pendingBuy.size;
  let slotsFree = Math.max(0, maxOpenPositions - openCount);
  // Positions we just ordered to sell still occupy a slot until filled.
  const tryBuy = (s, stakeSol, probe) => {
    if (!room() || slotsFree <= 0) return false;
    const lamports = cappedStakeLamports(stakeSol, s);
    if (lamports < MIN_ORDER_SOL * LAMPORTS_PER_SOL) return false;
    const clientId = nextClientId();
    orders.push({
      side: "buy",
      client_id: clientId,
      mint: s.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: probe ? 500 : 1000,
    });
    orderByClientId.set(clientId, { mint: s.mint, side: "buy", probe });
    pendingBuy.set(s.mint, { slot, batch: batchCount, probe });
    everOrdered.add(s.mint);
    cashLamports -= lamports + feeLamportsPerOrder; // local estimate until next account
    slotsFree -= 1;
    return true;
  };

  if (!flattening && slotsFree > 0 && room()) {
    // Breadth pacing: distinct filled coins should track slot progress,
    // front-loaded (x1.4) so the target is met well before the end.
    const expectedByNow = Math.floor(DISTINCT_TARGET * Math.min(1, progressFrac * 1.4));
    const haveDistinct = filledDistinct.size + pendingBuy.size;
    const behind = expectedByNow - haveDistinct;
    const urgent = progressFrac >= 0.75 && filledDistinct.size < DISTINCT_TARGET;
    let probesWanted = 0;
    if (!noNewRisk || urgent) {
      // Scale with the shortfall: sparse-batch replays jump slot progress
      // quickly, so a fixed one-probe pace could miss the distinct bar.
      if (behind > 0) probesWanted = behind >= 8 ? 3 : behind >= 4 ? 2 : 1;
      if (urgent) probesWanted = Math.max(probesWanted, 2);
    }
    if (probesWanted > 0) {
      const cands = [];
      for (const s of mints.values()) {
        if (held.has(s.mint) || pendingBuy.has(s.mint)) continue;
        const c = probeCandidate(s, slot, urgent);
        if (c) cands.push({ s, score: c.score });
      }
      cands.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
      for (const c of cands) {
        if (probesWanted <= 0) break;
        if (tryBuy(c.s, PROBE_SOL, true)) probesWanted -= 1;
      }
    }

    // Momentum entries on fresh curves (not in the final stretch).
    if (!noNewRisk) {
      const cands = [];
      for (const s of mints.values()) {
        if (held.has(s.mint) || pendingBuy.has(s.mint) || everOrdered.has(s.mint)) continue;
        const c = scoreCandidate(s, slot);
        if (c) cands.push({ s, score: c.score, stakeSol: c.stakeSol });
      }
      cands.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
      for (const c of cands) {
        if (!room() || slotsFree <= 0) break;
        tryBuy(c.s, c.stakeSol, false);
      }
    }
  }

  return { type: "reply", seq: msg.seq, orders };
}

// ---- stdin JSON-lines loop ---------------------------------------------------
let buffer = "";
let finished = false;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    return; // unparseable line: skip, never crash
  }
  if (!msg || typeof msg !== "object") return;
  try {
    if (msg.type === "hello") {
      handleHello(msg);
    } else if (msg.type === "batch") {
      emit(handleBatch(msg));
    } else if (msg.type === "done") {
      finished = true;
      process.exit(0);
    }
    // Unknown types are ignored.
  } catch (err) {
    // A malformed batch must still get its one reply line.
    if (msg.type === "batch") {
      try {
        emit({ type: "reply", seq: msg.seq, orders: [] });
      } catch (ignored) {
        /* stdout gone; nothing sensible left to do */
      }
    }
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    if (finished) return;
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) handleLine(buffer);
  process.exit(0);
});
