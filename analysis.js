// Движок технического анализа и правил входа. Не зависит от UI и источника данных.
import { ema, atr, adx, sma, efficiencyRatio, aggregate, median } from './indicators.js';

export const DEFAULT_PARAMS = {
  atrPeriod: 14,
  emaFast: 21,
  emaSlow: 50,
  adxPeriod: 14,
  adxMin: 20, // ниже — рынок считается слабым/флэтовым
  erPeriod: 20,
  erMin: 0.25, // коэффициент эффективности: ниже — шум
  swingLen: 3, // свинг = экстремум на N свечей слева и справа
  lookback: 200, // глубина анализа структуры/уровней (свечей)
  minRR: 2, // минимальный R:R до TP2
  minScore: 65, // минимальная оценка качества сетапа (0..100)
  stopBufferAtr: 0.25, // отступ стопа за зону, в ATR
  maxStopAtr: 3, // максимальный размер стопа, в ATR
  proximityAtr: 1.0, // макс. удаление цены от зоны входа, в ATR
  midLow: 0.4, // «середина диапазона» между S и R
  midHigh: 0.6,
  htfFactor: 4, // во сколько раз старший ТФ больше текущего
  riskPct: 1, // риск на сделку, % от депозита
  balance: 10000,
};

/* ───────────────────────── Валидация входов ───────────────────────── */

// Параметры приходят из UI/кода и могут быть 0, NaN или отрицательными.
// Без этого ATR/EMA дают NaN и вердикт превращается в мусор.
export function sanitizeParams(userParams) {
  const P = { ...DEFAULT_PARAMS, ...userParams };
  const clamp = (v, lo, hi, d) => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
  };
  const int = (v, lo, hi, d) => Math.round(clamp(v, lo, hi, d));
  P.atrPeriod = int(P.atrPeriod, 1, 500, DEFAULT_PARAMS.atrPeriod);
  P.emaFast = int(P.emaFast, 1, 1000, DEFAULT_PARAMS.emaFast);
  P.emaSlow = int(P.emaSlow, 2, 2000, DEFAULT_PARAMS.emaSlow);
  if (P.emaSlow <= P.emaFast) P.emaSlow = P.emaFast + 1;
  P.adxPeriod = int(P.adxPeriod, 2, 500, DEFAULT_PARAMS.adxPeriod);
  P.swingLen = int(P.swingLen, 1, 50, DEFAULT_PARAMS.swingLen);
  P.erPeriod = int(P.erPeriod, 2, 500, DEFAULT_PARAMS.erPeriod);
  P.lookback = int(P.lookback, 50, 5000, DEFAULT_PARAMS.lookback);
  P.htfFactor = int(P.htfFactor, 0, 100, DEFAULT_PARAMS.htfFactor);
  P.adxMin = clamp(P.adxMin, 0, 100, DEFAULT_PARAMS.adxMin);
  P.erMin = clamp(P.erMin, 0, 1, DEFAULT_PARAMS.erMin);
  P.minRR = clamp(P.minRR, 0.5, 100, DEFAULT_PARAMS.minRR);
  P.minScore = clamp(P.minScore, 0, 100, DEFAULT_PARAMS.minScore);
  P.stopBufferAtr = clamp(P.stopBufferAtr, 0, 20, DEFAULT_PARAMS.stopBufferAtr);
  P.maxStopAtr = clamp(P.maxStopAtr, 0.1, 100, DEFAULT_PARAMS.maxStopAtr);
  P.proximityAtr = clamp(P.proximityAtr, 0, 100, DEFAULT_PARAMS.proximityAtr);
  P.midLow = clamp(P.midLow, 0, 0.49, DEFAULT_PARAMS.midLow);
  P.midHigh = clamp(P.midHigh, 0.51, 1, DEFAULT_PARAMS.midHigh);
  P.riskPct = clamp(P.riskPct, 0.01, 100, DEFAULT_PARAMS.riskPct);
  P.balance = clamp(P.balance, 1, 1e12, DEFAULT_PARAMS.balance);
  return P;
}

// Чистим свечи от NaN/дублей/неотсортированных времён и чиним мелкие несоответствия OHLC.
// Источник (CSV) — граница доверия, поэтому проверка нужна до всех расчётов.
function cleanCandles(candles) {
  if (!Array.isArray(candles)) return [];
  const rows = [];
  for (const k of candles) {
    if (!k) continue;
    const time = Number(k.time), open = Number(k.open), high = Number(k.high), low = Number(k.low), close = Number(k.close);
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    if (!(open > 0 && high > 0 && low > 0 && close > 0) || high < low) continue;
    const volume = Number(k.volume);
    rows.push({
      time,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
    });
  }
  rows.sort((a, b) => a.time - b.time);
  const out = [];
  for (const k of rows) {
    if (out.length && out[out.length - 1].time === k.time) out[out.length - 1] = k;
    else out.push(k);
  }
  return out;
}

/* ───────────────────────── Структура рынка ───────────────────────── */

export function findPivots(c, L) {
  const highs = [], lows = [];
  if (!(L >= 1)) return { highs, lows };
  for (let i = L; i < c.length - L; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= L; j++) {
      if (c[i].high <= c[i - j].high || c[i].high < c[i + j].high) isH = false;
      if (c[i].low >= c[i - j].low || c[i].low > c[i + j].low) isL = false;
    }
    if (isH) highs.push({ i, price: c[i].high, time: c[i].time, type: 'H' });
    if (isL) lows.push({ i, price: c[i].low, time: c[i].time, type: 'L' });
  }
  return { highs, lows };
}

function labelSwings(highs, lows) {
  const out = [];
  highs.forEach((p, k) => out.push({ ...p, label: k === 0 ? 'H' : p.price > highs[k - 1].price ? 'HH' : 'LH' }));
  lows.forEach((p, k) => out.push({ ...p, label: k === 0 ? 'L' : p.price > lows[k - 1].price ? 'HL' : 'LL' }));
  return out.sort((a, b) => a.i - b.i);
}

function marketStructure(highs, lows, price) {
  if (highs.length < 2 || lows.length < 2) return { dir: 'none', text: 'Недостаточно свингов', broken: false };
  const [h1, h2] = highs.slice(-2);
  const [l1, l2] = lows.slice(-2);
  const hh = h2.price > h1.price, hl = l2.price > l1.price;
  if (hh && hl) {
    if (price < l2.price) return { dir: 'mixed', text: 'HH/HL, но цена ниже последнего HL — структура сломана', broken: true };
    return { dir: 'up', text: 'Восходящая структура: HH + HL', broken: false, h2, l2 };
  }
  if (!hh && !hl) {
    if (price > h2.price) return { dir: 'mixed', text: 'LH/LL, но цена выше последнего LH — структура сломана', broken: true };
    return { dir: 'down', text: 'Нисходящая структура: LH + LL', broken: false, h2, l2 };
  }
  return { dir: 'mixed', text: hh ? 'HH, но LL — расширение/боковик' : 'LH, но HL — сжатие/боковик', broken: false };
}

/* ───────────────────────── Уровни и зоны ───────────────────────── */

function buildLevels(pivots, tol, price) {
  const sorted = [...pivots].sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const p of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && p.price - last.max <= tol) {
      last.items.push(p);
      last.max = p.price;
    } else clusters.push({ items: [p], max: p.price });
  }
  return clusters.map((cl) => {
    const prices = cl.items.map((x) => x.price);
    const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
    return {
      price: mean,
      low: Math.min(...prices),
      high: Math.max(...prices),
      touches: cl.items.length,
      firstI: Math.min(...cl.items.map((x) => x.i)),
      lastI: Math.max(...cl.items.map((x) => x.i)),
      kind: mean <= price ? 'S' : 'R',
    };
  });
}

// Зоны спроса/предложения: последняя противоположная свеча перед импульсом (тело ≥ 1.8 ATR),
// пока цена не закрылась за зоной (не «отработана»)
function findZones(c, atrArr, lookback, price) {
  const n = c.length, zones = [];
  for (let i = Math.max(3, n - lookback); i < n - 1; i++) {
    const a = atrArr[i];
    if (!(a > 0)) continue;
    if (Math.abs(c[i].close - c[i].open) < 1.8 * a) continue;
    const up = c[i].close > c[i].open;
    let b = -1;
    for (let k = i - 1; k >= Math.max(0, i - 3); k--) {
      if ((c[k].close < c[k].open) === up) { b = k; break; }
    }
    if (b < 0) continue;
    const z = up
      ? { type: 'demand', low: c[b].low, high: c[b].open }
      : { type: 'supply', low: c[b].open, high: c[b].high };
    let mitigated = false;
    for (let j = i + 1; j < n; j++) {
      if (up ? c[j].close < z.low : c[j].close > z.high) { mitigated = true; break; }
    }
    if (!mitigated && z.high > z.low) zones.push({ ...z, i: b, time: c[b].time });
  }
  const near = (t) => zones
    .filter((z) => z.type === t)
    .sort((x, y) => Math.abs((x.low + x.high) / 2 - price) - Math.abs((y.low + y.high) / 2 - price))
    .slice(0, 3);
  return [...near('demand'), ...near('supply')];
}

// Ложные пробои: тень за уровень без закрепления.
// Уровень учитывается только если он был подтверждён (свинг + swingLen свечей) до начала окна,
// иначе мы судим прошлые бары по уровням, «найденным» позже — look-ahead.
function countFalseBreaks(c, levels, a, from, swingLen) {
  const bars = new Set();
  for (const L of levels) {
    if (L.touches < 2 || L.firstI + swingLen > from) continue;
    for (let j = from; j < c.length; j++) {
      const k = c[j];
      if ((k.high - L.high >= 0.1 * a && k.close < L.price) || (L.low - k.low >= 0.1 * a && k.close > L.price)) bars.add(j);
    }
  }
  return bars.size;
}

function htfBias(c, factor, P) {
  if (!(factor >= 1)) return { dir: 'none', text: 'Старший ТФ не определён (CSV без явного шага свечей)' };
  const h = aggregate(c, Math.max(1, factor));
  if (h.length < 25) return { dir: 'none', text: 'Мало данных для старшего ТФ' };
  const cl = h.map((x) => x.close);
  const f = ema(cl, 8), s = ema(cl, 21);
  const i = h.length - 1;
  if (f[i] > s[i] && cl[i] > s[i]) return { dir: 'up', text: 'Старший ТФ: EMA8 > EMA21, цена выше' };
  if (f[i] < s[i] && cl[i] < s[i]) return { dir: 'down', text: 'Старший ТФ: EMA8 < EMA21, цена ниже' };
  return { dir: 'neutral', text: 'Старший ТФ: нет чёткого направления' };
}

/* ───────────────────────── Главная функция ───────────────────────── */

function emptyResult(msg) {
  return { verdict: 'NO TRADE', score: 0, reasons: [msg], checklist: [], plan: null, levels: [], zones: [], swings: [], metrics: {}, summary: msg };
}

export function analyze(candles, userParams = {}) {
  const P = sanitizeParams(userParams);
  const c = cleanCandles(candles), n = c.length;
  const minBars = Math.max(P.emaSlow + 20, 2 * P.adxPeriod + 1, P.atrPeriod + 1, 120);
  if (n < minBars) return emptyResult(`Недостаточно свечей: ${n} (нужно минимум ${minBars})`);

  const closes = c.map((x) => x.close);
  const atrArr = atr(c, P.atrPeriod);
  const adxArr = adx(c, P.adxPeriod);
  const emaF = ema(closes, P.emaFast), emaS = ema(closes, P.emaSlow);
  const a = atrArr[n - 1], price = closes[n - 1], last = c[n - 1], prev = c[n - 2];
  if (!(a > 0)) return emptyResult('ATR = 0: у данных нет диапазона (все свечи одинаковые) — анализ невозможен');
  const startI = Math.max(0, n - P.lookback);

  const { highs, lows } = findPivots(c, P.swingLen);
  const rh = highs.filter((p) => p.i >= startI), rl = lows.filter((p) => p.i >= startI);
  const swings = labelSwings(rh, rl);
  const st = marketStructure(rh, rl, price);
  const levels = buildLevels([...rh, ...rl], 0.5 * a, price);
  const zones = findZones(c, atrArr, P.lookback, price);

  const er = efficiencyRatio(closes, n - 1, P.erPeriod);
  const adxNow = adxArr[n - 1] ?? 0;
  let crosses = 0;
  for (let i = Math.max(1, n - 30); i < n; i++) {
    if (![emaF[i], emaS[i], emaF[i - 1], emaS[i - 1]].every(Number.isFinite)) continue;
    if (Math.sign(emaF[i] - emaS[i]) !== Math.sign(emaF[i - 1] - emaS[i - 1])) crosses++;
  }
  const flat = (er < P.erMin && adxNow < P.adxMin) || crosses >= 3;
  // Низкий ER при высоком ADX — это не тренд, а рваный рынок: честнее «переход», чем trend_*.
  const regime = flat ? 'range' : er < P.erMin ? 'transition' : st.dir === 'up' ? 'trend_up' : st.dir === 'down' ? 'trend_down' : 'transition';

  const volSma = sma(c.map((x) => x.volume || 0), 20)[n - 1];
  const avgVol3 = (c.slice(-3).reduce((s, x) => s + (x.volume || 0), 0)) / 3;
  const falseBreaks = countFalseBreaks(c, levels, a, n - 40, P.swingLen);
  const atrRatio = a / (median(atrArr.slice(-100)) || a);
  const htf = htfBias(c, P.htfFactor, P);

  const supBelow = levels.filter((l) => l.kind === 'S').sort((x, y) => y.price - x.price)[0];
  const resAbove = levels.filter((l) => l.kind === 'R').sort((x, y) => x.price - y.price)[0];
  let corridorPos = null;
  if (supBelow && resAbove && resAbove.price - supBelow.price >= 2 * a) {
    corridorPos = (price - supBelow.price) / (resAbove.price - supBelow.price);
  }

  const dropped = Array.isArray(candles) ? Math.max(0, candles.length - n) : 0;
  const metrics = { price, atr: a, atrPct: (a / price) * 100, adx: adxNow, er, crosses, falseBreaks, atrRatio, corridorPos, regime, structure: st, htf, emaFast: emaF[n - 1], emaSlow: emaS[n - 1], dropped };
  const ctx = { P, c, n, a, price, last, prev, levels, zones, emaF, emaS, st, htf, flat, er, adxNow, crosses, falseBreaks, atrRatio, corridorPos, volSma, avgVol3, swings };

  const sides = [evaluateSide('LONG', ctx), evaluateSide('SHORT', ctx)];
  sides.sort((x, y) => (x.vetoes.length === 0) !== (y.vetoes.length === 0) ? (x.vetoes.length === 0 ? -1 : 1) : y.score - x.score);
  const best = sides[0];

  let verdict = 'NO TRADE', reasons = [];
  if (best.vetoes.length) reasons = best.vetoes.map((v) => `${v.label}: ${v.detail}`);
  else if (best.score < P.minScore) reasons = [`Качество сетапа ${best.score}/100 ниже порога ${P.minScore}`];
  else verdict = best.side;

  const summary = verdict === 'NO TRADE'
    ? `Входа нет. ${reasons[0] || ''}`
    : `${verdict}: качество ${best.score}/100, R:R ${best.plan.rr2.toFixed(2)}`;

  return { verdict, score: best.score, side: best.side, reasons, checklist: best.checks, plan: verdict === 'NO TRADE' ? null : best.plan, levels, zones, swings, metrics, summary, params: P, alt: sides[1], vetoes: best.vetoes };
}

/* ───────────────────────── Оценка стороны ───────────────────────── */

function findAnchor(side, ctx) {
  const { a, price, levels, zones, emaF, emaS, n } = ctx;
  const long = side === 'LONG';
  const cands = [];
  const add = (kind, label, lo, hi, prio, strength) => {
    let dist;
    if (long) dist = price > hi ? price - hi : price < lo - 0.5 * a ? Infinity : 0;
    else dist = price < lo ? lo - price : price > hi + 0.5 * a ? Infinity : 0;
    if (Number.isFinite(dist)) cands.push({ kind, label, low: lo, high: hi, dist, prio, strength });
  };
  zones.filter((z) => z.type === (long ? 'demand' : 'supply')).forEach((z) => add('zone', long ? 'Зона спроса' : 'Зона предложения', z.low, z.high, 0, 2));
  levels.filter((l) => l.kind === (long ? 'S' : 'R'))
    .forEach((l) => add('level', long ? 'Поддержка' : 'Сопротивление', l.low - 0.15 * a, l.high + 0.15 * a, 1, l.touches));
  [['EMA' + ctx.P.emaFast, emaF[n - 1]], ['EMA' + ctx.P.emaSlow, emaS[n - 1]]]
    .forEach(([name, e]) => add('ema', name, e - 0.2 * a, e + 0.2 * a, 2, 2));
  cands.sort((x, y) => x.dist - y.dist || x.prio - y.prio);
  return cands[0] || null;
}

function buildPlan(side, ctx, anchor) {
  const { P, a, price, c, levels, zones } = ctx;
  const long = side === 'LONG';
  const dir = long ? 1 : -1;
  const entry = price;
  const ext = long ? Math.min(...c.slice(-3).map((x) => x.low)) : Math.max(...c.slice(-3).map((x) => x.high));
  let sl = long ? Math.min(anchor.low, ext) - P.stopBufferAtr * a : Math.max(anchor.high, ext) + P.stopBufferAtr * a;
  if (Math.abs(entry - sl) < 0.5 * a) sl = entry - dir * 0.5 * a;
  const risk = Math.abs(entry - sl);

  // препятствия по ходу сделки: ближайшие кромки противоположных уровней/зон
  const obstacles = [];
  levels.forEach((l) => {
    const edge = long ? l.low : l.high;
    if ((long ? edge > entry + 0.05 * a : edge < entry - 0.05 * a))
      obstacles.push({ price: edge, label: `${long ? 'Сопротивление' : 'Поддержка'} (×${l.touches})` });
  });
  zones.filter((z) => z.type === (long ? 'supply' : 'demand')).forEach((z) => {
    const edge = long ? z.low : z.high;
    if (long ? edge > entry : edge < entry) obstacles.push({ price: edge, label: long ? 'Зона предложения' : 'Зона спроса' });
  });
  obstacles.forEach((o) => (o.r = Math.abs(o.price - entry) / risk));
  obstacles.sort((x, y) => x.r - y.r);

  const plan = { side, entry, sl, risk, obstacles, tp1: null, tp2: null, rr1: 0, rr2: 0, projected: false, note: '' };
  plan.blocked = obstacles.find((o) => o.r < 1) || null;
  const ahead = obstacles.filter((o) => o.r >= 1);
  if (ahead.length) {
    if (ahead[0].r >= P.minRR) {
      plan.tp1 = entry + dir * risk * (P.minRR / 2);
      plan.tp2 = ahead[0].price;
    } else {
      // Ближайшее препятствие не даёт minRR. Не подгоняем TP2 к более далёкому уровню
      // через промежуточные сопротивления — это и есть «притянутый» R:R.
      plan.tp1 = ahead[0].price;
      plan.tp2 = null;
    }
  } else {
    plan.tp1 = entry + dir * risk;
    plan.tp2 = entry + dir * risk * P.minRR;
    plan.projected = true;
    plan.note = 'Впереди нет уровней — TP2 по проекции R:R (не по структуре)';
  }
  if (plan.tp1 != null) plan.rr1 = Math.abs(plan.tp1 - entry) / risk;
  if (plan.tp2 != null) plan.rr2 = Math.abs(plan.tp2 - entry) / risk;
  plan.riskAmount = (P.balance * P.riskPct) / 100;
  plan.qty = plan.riskAmount / risk;
  plan.notional = plan.qty * entry;
  return plan;
}

function evaluateSide(side, ctx) {
  const { P, a, price, last, prev, st, htf, flat, er, adxNow, falseBreaks, atrRatio, corridorPos, emaF, emaS, n, volSma, avgVol3 } = ctx;
  const long = side === 'LONG';
  const dirWord = long ? 'вверх' : 'вниз';
  const checks = [];
  const chk = (id, label, status, detail, weight, veto = false) => checks.push({ id, label, status, detail, weight, veto });
  const fmt = (x) => (Math.abs(x) >= 100 ? x.toFixed(2) : x.toPrecision(5));

  // 1. Режим рынка
  chk('regime', 'Режим рынка (не флэт)', flat ? 'fail' : 'pass',
    flat ? `Флэт/шум: ER ${er.toFixed(2)}, ADX ${adxNow.toFixed(1)}, пересечений EMA за 30 св.: ${ctx.crosses}`
         : `Есть направленное движение: ER ${er.toFixed(2)}, ADX ${adxNow.toFixed(1)}`, 10, true);

  // 2. Структура
  const wantDir = long ? 'up' : 'down';
  chk('structure', 'Структура рынка (HH/HL · LH/LL)', st.dir === wantDir ? 'pass' : 'fail',
    st.dir === wantDir ? st.text : `${st.text}. Для ${side} нужна структура «${long ? 'HH/HL' : 'LH/LL'}»`, 20, true);

  // 3. Старший ТФ
  const hOk = htf.dir === wantDir;
  chk('htf', 'Старший таймфрейм', hOk ? 'pass' : htf.dir === (long ? 'down' : 'up') ? 'fail' : 'warn', htf.text, 10);

  // 4. EMA
  const al = long ? emaF[n - 1] > emaS[n - 1] : emaF[n - 1] < emaS[n - 1];
  const slope = (emaS[n - 1] - emaS[n - 11]) * (long ? 1 : -1) > 0;
  chk('ema', `EMA${P.emaFast}/EMA${P.emaSlow}`, al && slope ? 'pass' : al || slope ? 'warn' : 'fail',
    `${al ? 'порядок EMA верный' : 'порядок EMA против'}, наклон медленной EMA ${slope ? 'по ходу' : 'против'} сделки`, 10);

  // 5. Локация входа
  const anchor = findAnchor(side, ctx);
  if (!anchor || anchor.dist > P.proximityAtr * a) {
    chk('location', 'Вход от ключевой зоны', 'fail',
      anchor ? `Ближайшая зона (${anchor.label}) в ${(anchor.dist / a).toFixed(1)} ATR — цена «в воздухе»` : 'Рядом нет поддержки/зоны/EMA для входа', 20, true);
  } else {
    // EMA — динамическая зона, но без подтверждённого S/R или зоны это слабее: warn, не pass.
    const strong = anchor.kind === 'zone' || (anchor.kind === 'level' && anchor.strength >= 2);
    chk('location', 'Вход от ключевой зоны', strong ? 'pass' : 'warn',
      `${anchor.label}${anchor.kind === 'level' ? ` (касаний: ${anchor.strength})` : ''}, ${anchor.dist < 0.01 * a ? 'цена в зоне' : (anchor.dist / a).toFixed(1) + ' ATR от неё'}`, 20, true);
  }

  // 6. Середина диапазона
  if (corridorPos == null) chk('midrange', 'Не середина диапазона', 'pass', 'Чёткого коридора S–R нет (или он узкий)', 10);
  else {
    const inMid = corridorPos >= P.midLow && corridorPos <= P.midHigh;
    const goodHalf = long ? corridorPos < P.midLow : corridorPos > P.midHigh;
    chk('midrange', 'Не середина диапазона', inMid ? 'fail' : goodHalf ? 'pass' : 'fail',
      `Положение в коридоре S–R: ${(corridorPos * 100).toFixed(0)}%${inMid ? ' — середина, вход запрещён' : goodHalf ? '' : ' — вход у противоположной границы'}`, 10, inMid);
  }

  // 7. Подтверждение свечой
  const body = Math.abs(last.close - last.open), rng = last.high - last.low || 1e-9;
  const dirCandle = long ? last.close > last.open : last.close < last.open;
  const wick = long ? Math.min(last.open, last.close) - last.low : last.high - Math.max(last.open, last.close);
  const brk = long ? last.close > prev.high : last.close < prev.low;
  const reject = wick >= Math.max(1.5 * body, 0.4 * rng);
  const strongBody = body >= 0.3 * a;
  chk('confirm', 'Подтверждение сигнальной свечой', dirCandle && strongBody && (brk || reject) ? 'pass' : dirCandle ? 'warn' : 'fail',
    dirCandle ? `${brk ? 'закрытие за экстремумом предыдущей свечи' : reject ? 'отбой тенью от зоны' : 'свеча по направлению, но без пробоя/отбоя'}${strongBody ? '' : ', тело слабое'}`
              : `Последняя свеча закрылась ${dirWord === 'вверх' ? 'вниз' : 'вверх'} — подтверждения нет`, 15, true);
  if (dirCandle && !(strongBody && (brk || reject))) checks[checks.length - 1].veto = false;

  // 8. Объём
  const volOk = volSma > 0 && (last.volume >= 0.9 * volSma || avgVol3 >= volSma);
  chk('volume', 'Объём', volSma > 0 ? (volOk ? 'pass' : 'warn') : 'warn',
    volSma > 0 ? `Объём ${(last.volume / volSma).toFixed(2)}× от среднего (3 св.: ${(avgVol3 / volSma).toFixed(2)}×)` : 'Нет данных об объёме', 5);

  // 9. Шум / ложные пробои
  const noisy = falseBreaks >= 4 || atrRatio > 2.5;
  chk('noise', 'Шум и ложные пробои', noisy ? 'fail' : falseBreaks >= 2 ? 'warn' : 'pass',
    `Ложных пробоев за 40 св.: ${falseBreaks}; ATR ${atrRatio.toFixed(2)}× от медианы`, 5, noisy);

  // 10. R:R и план
  let plan = null;
  if (!anchor || anchor.dist > P.proximityAtr * a) {
    chk('rr', `R:R ≥ 1:${P.minRR}`, 'fail', 'План не построен — нет точки входа', 15, true);
  } else {
    plan = buildPlan(side, ctx, anchor);
    let status = 'pass', detail = `Риск ${fmt(plan.risk)} (${(plan.risk / a).toFixed(1)} ATR), R:R до TP2 = 1:${plan.rr2.toFixed(2)}`;
    if (plan.risk > P.maxStopAtr * a) { status = 'fail'; detail = `Стоп слишком широкий: ${(plan.risk / a).toFixed(1)} ATR > ${P.maxStopAtr}`; }
    else if (plan.blocked) { status = 'fail'; detail = `${plan.blocked.label} на ${fmt(plan.blocked.price)} — всего ${plan.blocked.r.toFixed(2)}R до входа`; }
    else if (plan.tp2 == null) { status = 'fail'; detail = `Ближайшее препятствие даёт только 1:${(plan.obstacles.find((o) => o.r >= 1)?.r ?? 0).toFixed(2)} — не хватает до 1:${P.minRR}`; }
    else if (plan.projected) { status = 'warn'; detail = `Уровней впереди нет: TP2 1:${plan.rr2.toFixed(2)} — проекция R:R, а не структура`; }
    else if (plan.rr2 < P.minRR) { status = 'fail'; detail = `R:R 1:${plan.rr2.toFixed(2)} ниже порога 1:${P.minRR}`; }
    chk('rr', `R:R ≥ 1:${P.minRR}`, status, detail, 15, true);
  }

  const totalW = checks.reduce((s, x) => s + x.weight, 0);
  const got = checks.reduce((s, x) => s + x.weight * (x.status === 'pass' ? 1 : x.status === 'warn' ? 0.5 : 0), 0);
  const score = Math.round((got / totalW) * 100);
  const vetoes = checks.filter((x) => x.veto && x.status === 'fail');
  return { side, checks, score, vetoes, plan, anchor };
}

