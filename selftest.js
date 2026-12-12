// Автотесты достоверности: математика, причинность (нет look-ahead), данные, сигналы.
// Запуск: http://localhost:8080/selftest.html — результат в окне и в window.__selftest.
import { sma, ema, atr, adx, efficiencyRatio, aggregate } from './indicators.js';
import { analyze, findPivots } from './analysis.js';
import { generateSynthetic, parseCsv, normalizeSymbol, inferTimeframe, SCENARIOS } from './data.js';

let passed = 0, failed = 0;
const log = [];
const ok = (cond, name, info = '') => {
  if (cond) { passed++; log.push('PASS ' + name); }
  else { failed++; log.push('FAIL ' + name + (info ? ' — ' + info : '')); }
};
const near = (a, b, eps = 1e-9) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const same = (a, b, eps) => (a == null && b == null) || near(a, b, eps);
const group = (name, fn) => { try { fn(); } catch (e) { ok(false, name + ' (threw)', e.message); } };
const P = { htfFactor: 16 }; // как в UI для 15m

group('indicators: известные значения', () => {
  const s = sma([1, 2, 3, 4, 5], 3);
  ok(s[0] === null && s[1] === null && near(s[2], 2) && near(s[3], 3) && near(s[4], 4), 'SMA(3)');
  const e = ema([1, 2, 3, 4, 5], 3);
  ok(e[1] === null && near(e[2], 2) && near(e[3], 3) && near(e[4], 4), 'EMA(3) seed + шаг');
  const flat = Array.from({ length: 20 }, (_, i) => ({ time: i * 900, open: 100, high: 110, low: 90, close: 100, volume: 1 }));
  ok(near(atr(flat, 14)[13], 20) && near(atr(flat, 14)[19], 20), 'ATR = 20 на постоянном диапазоне');
  const up = Array.from({ length: 60 }, (_, i) => ({ time: i * 900, open: i + 0.2, high: i + 1, low: i, close: i + 0.5, volume: 1 }));
  const ad = adx(up, 14);
  ok(ad[ad.length - 1] > 99 && ad[ad.length - 1] <= 100, 'ADX = 100 на одностороннем движении', String(ad[ad.length - 1]));
  ok(near(efficiencyRatio(Array.from({ length: 30 }, (_, i) => i + 1), 29, 20), 1), 'ER = 1 на прямой');
  const zig = Array.from({ length: 30 }, (_, i) => (i % 2 ? 2 : 1));
  ok(efficiencyRatio(zig, 29, 20) < 0.2, 'ER низкий на пиле');
});

group('indicators: причинность (нет look-ahead)', () => {
  const c = generateSynthetic('trend_up_pullback', 7, 500, '15m');
  const k = 320;
  const cl = c.map((x) => x.close);
  const checks = [
    ['EMA fast', ema(cl, 21), ema(cl.slice(0, k), 21)],
    ['EMA slow', ema(cl, 50), ema(cl.slice(0, k), 50)],
    ['ATR', atr(c, 14), atr(c.slice(0, k), 14)],
    ['ADX', adx(c, 14), adx(c.slice(0, k), 14)],
  ];
  for (const [name, full, part] of checks) {
    let good = true;
    for (let i = 0; i < k; i++) if (!same(full[i], part[i])) { good = false; break; }
    ok(good, name + ' на полном и усечённом ряду совпадает');
  }
  let erGood = true;
  for (let i = 0; i < k; i++) if (!same(efficiencyRatio(cl, i, 20), efficiencyRatio(cl.slice(0, k), i, 20))) erGood = false;
  ok(erGood, 'ER причинный');
});

group('aggregate: календарные бакеты без будущих данных', () => {
  const c = generateSynthetic('trend_up', 3, 500, '15m');
  const full = aggregate(c, 4);
  const part = aggregate(c.slice(0, 320), 4);
  const map = new Map(full.map((x) => [x.time, x]));
  let good = true;
  for (const b of part) {
    const f = map.get(b.time);
    if (!f || !same(f.open, b.open) || !same(f.high, b.high) || !same(f.low, b.low) || !same(f.close, b.close)) { good = false; break; }
  }
  ok(good, 'завершённые HTF-бары не меняются от будущих свечей');
  ok(full.length > 0 && full.every((b) => b.high >= Math.max(b.open, b.close) && b.low <= Math.min(b.open, b.close)), 'OHLC агрегации корректен');
});

group('pivots: только подтверждённые свинги', () => {
  const c = generateSynthetic('trend_up_pullback', 9, 500, '15m');
  const { highs, lows } = findPivots(c, 3);
  ok([...highs, ...lows].every((p) => p.i + 3 < c.length), 'свинг требует 3 свечи справа');
  ok(highs.every((p) => c[p.i].high === p.price) && lows.every((p) => c[p.i].low === p.price), 'цена свинга = экстремум свечи');
});

group('data: normalizeSymbol', () => {
  ok(normalizeSymbol('eth').symbol === 'ETHUSDT', 'eth → ETHUSDT');
  ok(normalizeSymbol('ETH/USDT').symbol === 'ETHUSDT', 'ETH/USDT → ETHUSDT');
  ok(normalizeSymbol('binance:sol-usdt').symbol === 'SOLUSDT', 'binance: префикс');
  ok(normalizeSymbol('SOLBTC').symbol === 'SOLBTC', 'SOLBTC не превращается в SOLBTCUSDT');
  ok(normalizeSymbol('EURUSD').unsupported === true, 'EURUSD помечен как форекс');
  ok(normalizeSymbol('XAUUSD').alt === 'PAXGUSDT', 'XAUUSD → аналог PAXGUSDT');
  ok(!!normalizeSymbol('').error, 'пустой тикер — ошибка');
});

group('data: parseCsv', () => {
  const a = parseCsv('time,open,high,low,close,volume\n1700000000,1,2,0.5,1.5,10\n1700000900,1.5,2.5,1,2,20');
  ok(a.length === 2 && a[0].time === 1700000000 && a[1].close === 2, 'заголовок и сек/объём');
  const b = parseCsv('1700000000000,1,2,0.5,1.5,10');
  ok(b.length === 1 && b[0].time === 1700000000, 'миллисекунды → секунды');
  const c = parseCsv('2023-11-14 22:13:20,1,2,0.5,1.5,10');
  ok(c.length === 1 && c[0].time === Date.parse('2023-11-14T22:13:20Z') / 1000, 'наивная дата трактуется как UTC');
  const d = parseCsv('1700000000,1,2,0.5,1.5,10\n1700000000,9,9,9,9,9');
  ok(d.length === 1 && d[0].open === 9, 'дубликат времени — последняя строка');
  ok(inferTimeframe([{ time: 0 }, { time: 3600 }, { time: 7200 }]) === '1h', 'шаг 1h определяется');
  ok(inferTimeframe([{ time: 0 }, { time: 100 }, { time: 200 }, { time: 1000 }]) === null, 'нерегулярный шаг → ТФ не определён');
});

group('analyze: защита от мусора', () => {
  ok(analyze([], {}).verdict === 'NO TRADE', 'пустые данные → NO TRADE');
  const flat = Array.from({ length: 200 }, (_, i) => ({ time: i * 900, open: 100, high: 100, low: 100, close: 100, volume: 0 }));
  ok(analyze(flat, {}).verdict === 'NO TRADE', 'ATR=0 → NO TRADE');
  const c = generateSynthetic('trend_up_pullback', 7, 500, '15m');
  for (const bad of [{ atrPeriod: 0 }, { emaFast: 0, emaSlow: 0 }, { swingLen: 0 }, { adxPeriod: 0 }, { minRR: 0 }, { riskPct: 0 }, { balance: 0 }]) {
    const r = analyze(c, bad);
    ok(r && typeof r.verdict === 'string', 'битые параметры не роняют анализ: ' + JSON.stringify(bad));
    if (r.plan) ok(Number.isFinite(r.plan.qty) && r.plan.qty > 0 && Number.isFinite(r.plan.rr2), 'план конечен при ' + JSON.stringify(bad));
  }
  const noHtf = analyze(c, { htfFactor: 0 });
  ok(noHtf.metrics.htf.dir === 'none', 'htfFactor=0 → старший ТФ не оценивается');
});

group('analyze: флэт и запил → NO TRADE', () => {
  for (const scenario of ['range', 'chop']) {
    for (let seed = 1; seed <= 12; seed++) {
      const r = analyze(generateSynthetic(scenario, seed, 500, '15m'), P);
      ok(r.verdict === 'NO TRADE', `${scenario} seed ${seed} → NO TRADE`, r.verdict);
    }
  }
});

group('analyze: направление и инварианты плана', () => {
  for (const scenario of Object.keys(SCENARIOS)) {
    for (let seed = 1; seed <= 15; seed++) {
      const r = analyze(generateSynthetic(scenario, seed, 500, '15m'), P);
      if (scenario.startsWith('trend_up')) ok(r.verdict !== 'SHORT', `trend_up seed ${seed} не SHORT`, r.verdict);
      if (scenario.startsWith('trend_down')) ok(r.verdict !== 'LONG', `trend_down seed ${seed} не LONG`, r.verdict);
      if (r.verdict !== 'NO TRADE') {
        const p = r.plan;
        const long = r.verdict === 'LONG';
        ok(!!p && p.side === r.verdict, `план есть и совпадает со стороной (${scenario} ${seed})`);
        ok(p.risk > 0 && p.rr1 > 0 && p.rr2 >= r.params.minRR - 1e-9, `риск и R:R корректны (${scenario} ${seed})`, `rr2=${p.rr2}`);
        ok(long ? p.sl < p.entry && p.tp1 > p.entry && p.tp2 > p.tp1 : p.sl > p.entry && p.tp1 < p.entry && p.tp2 < p.tp1, `SL/TP по стороне (${scenario} ${seed})`);
        ok(p.qty > 0 && p.riskAmount > 0 && Number.isFinite(p.notional), `размер позиции конечен (${scenario} ${seed})`);
        const rr = (r.checklist || []).find((x) => x.id === 'rr');
        if (p.projected) ok(rr && rr.status === 'warn', `проекция TP помечена warn (${scenario} ${seed})`);
      }
    }
  }
});

group('analyze: свинги/уровни/зоны без будущих баров', () => {
  const c = generateSynthetic('trend_up_pullback', 20, 500, '15m');
  const r = analyze(c, P);
  ok((r.swings || []).every((s) => s.i + 3 < c.length), 'свинги подтверждены справа');
  ok((r.levels || []).every((l) => l.firstI >= 0 && l.lastI < c.length), 'уровни из существующих баров');
  ok((r.zones || []).every((z) => z.time <= c[c.length - 1].time), 'зоны не из будущего');
});

const summary = `${passed} passed, ${failed} failed`;
const out = document.getElementById('out');
if (out) out.textContent = summary + '\n\n' + log.join('\n');
window.__selftest = { passed, failed, log };
