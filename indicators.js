// Чистые функции индикаторов. Свеча: {time, open, high, low, close, volume}

export function sma(values, p) {
  const out = new Array(values.length).fill(null);
  if (!(p >= 1)) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= p) sum -= values[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

export function ema(values, p) {
  const out = new Array(values.length).fill(null);
  if (!(p >= 1)) return out;
  const k = 2 / (p + 1);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    if (i < p - 1) continue;
    if (prev === null) {
      let s = 0;
      for (let j = i - p + 1; j <= i; j++) s += values[j];
      prev = s / p;
    } else {
      prev = values[i] * k + prev * (1 - k);
    }
    out[i] = prev;
  }
  return out;
}

function trueRange(c, i) {
  if (i === 0) return c[0].high - c[0].low;
  const pc = c[i - 1].close;
  return Math.max(c[i].high - c[i].low, Math.abs(c[i].high - pc), Math.abs(c[i].low - pc));
}

// ATR по Уайлдеру
export function atr(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (!(p >= 1) || c.length < p) return out;
  let s = 0;
  for (let i = 0; i < p; i++) s += trueRange(c, i);
  let prev = s / p;
  out[p - 1] = prev;
  for (let i = p; i < c.length; i++) {
    prev = (prev * (p - 1) + trueRange(c, i)) / p;
    out[i] = prev;
  }
  return out;
}

// ADX по Уайлдеру
export function adx(c, p = 14) {
  const n = c.length;
  const out = new Array(n).fill(null);
  if (!(p >= 2) || n < 2 * p + 1) return out;
  let trS = 0, pS = 0, mS = 0, prevAdx = null;
  const dx = [];
  for (let i = 1; i < n; i++) {
    const up = c[i].high - c[i - 1].high;
    const dn = c[i - 1].low - c[i].low;
    const pdm = up > dn && up > 0 ? up : 0;
    const mdm = dn > up && dn > 0 ? dn : 0;
    const tr = trueRange(c, i);
    if (i <= p) {
      trS += tr; pS += pdm; mS += mdm;
    } else {
      trS = trS - trS / p + tr;
      pS = pS - pS / p + pdm;
      mS = mS - mS / p + mdm;
    }
    if (i >= p) {
      const pdi = (100 * pS) / (trS || 1);
      const mdi = (100 * mS) / (trS || 1);
      const d = (100 * Math.abs(pdi - mdi)) / (pdi + mdi || 1);
      dx.push(d);
      if (dx.length === p) {
        prevAdx = dx.reduce((a, b) => a + b, 0) / p;
        out[i] = prevAdx;
      } else if (dx.length > p) {
        prevAdx = (prevAdx * (p - 1) + d) / p;
        out[i] = prevAdx;
      }
    }
  }
  return out;
}

// Коэффициент эффективности Кауфмана: 1 = чистый тренд, 0 = шум/флэт
export function efficiencyRatio(closes, i, n = 20) {
  if (!(n >= 1) || i < n) return 0;
  let path = 0;
  for (let j = i - n + 1; j <= i; j++) path += Math.abs(closes[j] - closes[j - 1]);
  return path === 0 ? 0 : Math.abs(closes[i] - closes[i - n]) / path;
}

// Агрегация свечей в старший ТФ по календарным бакетам времени, а не по смещению индекса:
// иначе 4h-бары «съезжают» и EMA старшего ТФ считается по несуществующим свечам.
// Незавершённый последний бакет отбрасывается, чтобы не было repaint/look-ahead.
// shortcut: шаг ТФ оценивается как медианный интервал; при дырах в данных бакеты могут быть неполными.
export function aggregate(c, factor) {
  if (!Array.isArray(c) || c.length < 2 || !(factor >= 1)) return [];
  const diffs = [];
  for (let i = 1; i < c.length; i++) {
    const d = c[i].time - c[i - 1].time;
    if (d > 0) diffs.push(d);
  }
  const dt = diffs.length ? median(diffs) : 0;
  if (!(dt > 0)) return [];
  const bucketSec = dt * factor;
  // Unix epoch начинается в четверг. Для дневных свечей, агрегируемых в
  // недели (UTC), выравниваем бакеты по понедельнику, как Binance/TradingView.
  const weekAligned = factor === 7 && Math.abs(dt - 86400) <= 86400 * 0.1;
  const offset = weekAligned ? 4 * 86400 : 0; // 1970-01-05 00:00 UTC
  const groups = new Map();
  for (const k of c) {
    const key = Math.floor((k.time - offset) / bucketSec);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  const keys = [...groups.keys()].sort((a, b) => a - b);
  if (keys.length && groups.get(keys[keys.length - 1]).length < factor) keys.pop();
  return keys.map((key) => {
    const g = groups.get(key);
    return {
      time: key * bucketSec + offset,
      open: g[0].open,
      high: Math.max(...g.map((x) => x.high)),
      low: Math.min(...g.map((x) => x.low)),
      close: g[g.length - 1].close,
      volume: g.reduce((s, x) => s + (x.volume || 0), 0),
    };
  });
}

export function median(arr) {
  const a = arr.filter((x) => x != null).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

