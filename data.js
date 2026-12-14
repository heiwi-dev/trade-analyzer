// Получение данных: Binance (публичное API), синтетический генератор, CSV.
// Формат свечи везде одинаковый: {time (unix, сек), open, high, low, close, volume}

export const TF_SECONDS = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
// Во сколько раз старший ТФ больше выбранного (5m→1h, 15m→4h, 1h→4h, 4h→1d, 1d→1w)
export const HTF_FACTOR = { '5m': 12, '15m': 16, '1h': 4, '4h': 6, '1d': 7 };

// data-api.binance.vision — публичное зеркало market-data без гео-блокировок (api.binance.com — запасной)
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];

export const POPULAR_SYMBOLS = [
  ['BTCUSDT', 'Bitcoin'], ['ETHUSDT', 'Ethereum'], ['SOLUSDT', 'Solana'], ['BNBUSDT', 'BNB'],
  ['XRPUSDT', 'XRP'], ['DOGEUSDT', 'Dogecoin'], ['ADAUSDT', 'Cardano'], ['LINKUSDT', 'Chainlink'],
  ['AVAXUSDT', 'Avalanche'], ['TRXUSDT', 'TRON'], ['DOTUSDT', 'Polkadot'], ['LTCUSDT', 'Litecoin'],
  ['EURUSD', 'Euro / U.S. Dollar · Forex'], ['EURUSDT', 'Евро / USDT'], ['PAXGUSDT', 'Золото (PAXG) / USDT'],
];

// Ошибка «такого инструмента нет у источника» — отдельный класс, чтобы не путать с сетевыми сбоями
export class SymbolError extends Error {}

const QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY'];
// Эти имена сами являются активами, а не парой с суффиксом валюты котировки.
// Без разделителя (например, REN/BTC) разрешить такую неоднозначность нельзя.
const ASSETS_WITH_QUOTE_SUFFIX = new Set(['STETH', 'RENBTC']);
// Валюты и металлы: пары из них — это форекс/металлы, на Binance spot их нет
const FX_CODES = new Set(['EUR', 'USD', 'GBP', 'JPY', 'CHF', 'AUD', 'NZD', 'CAD', 'CNH', 'CNY', 'SEK', 'NOK', 'MXN', 'PLN', 'TRY', 'RUB', 'UAH', 'KZT', 'INR', 'BRL', 'ZAR', 'SGD', 'HKD', 'XAU', 'XAG', 'XPT', 'XPD']);
const BINANCE_ANALOGUES = { XAUUSD: 'PAXGUSDT' };

// Приводит ввод к формату Binance: «eth», «ETH/USDT», «binance:sol-usdt» → ETHUSDT / SOLUSDT.
// Возвращает {symbol} или {error, unsupported?, alt?}.
export function normalizeSymbol(raw) {
  const input = String(raw ?? '').split(':').pop();
  const s = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return { error: 'Введите тикер, например BTCUSDT, ETH или SOL/USDT.' };
  // EURUSD — реальная валютная пара, загружается с отдельного Forex feed, не через Binance.
  if (s === 'EURUSD') return { symbol: 'EURUSD', market: 'forex' };
  if (s.length === 6 && FX_CODES.has(s.slice(0, 3)) && FX_CODES.has(s.slice(3))) {
    const alt = BINANCE_ANALOGUES[s];
    return {
      unsupported: true, alt,
      error: `«${s}» — форекс/металл: Binance (spot) такие инструменты не поддерживает.` +
        (alt ? ` Ближайший аналог на Binance — ${alt}.` : '') +
        ' Для реальных котировок форекса загрузите CSV (источник «CSV-файл»); для проверки логики есть «Тестовый генератор».',
    };
  }
  // «ETH» → ETHUSDT; пары с известной котируемой валютой (SOLBTC, ETHUSDC…) не трогаем
  const hasQuote = /[/-]/.test(input) || (!ASSETS_WITH_QUOTE_SUFFIX.has(s)
    && QUOTES.some((q) => s.length > q.length + 1 && s.endsWith(q)));
  return { symbol: hasQuote ? s : s + 'USDT' };
}

// Реальные EUR/USD OHLC свечи из Forex feed. API отвечает свечами newest-first;
// includeOpen показывает формирующуюся свечу на графике; по умолчанию возвращаются только закрытые бары.
export async function fetchForexCandles(interval, limit = 500, startTime = null, includeOpen = false) {
  const query = new URLSearchParams({ interval, limit: String(Math.min(1000, Math.max(1, Math.floor(limit)))) });
  if (Number.isFinite(startTime)) query.set('from', new Date(startTime * 1000).toISOString());
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const response = await fetch(`https://biquote.io/api/EURUSD/ohlc?${query}`, { signal: ctrl.signal });
    if (!response.ok) throw new Error(`Forex API HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.symbol !== 'EURUSD' || !Array.isArray(payload.bars)) throw new Error('Forex API вернул неожиданный ответ');
    const out = payload.bars
      .filter((bar) => includeOpen || !bar.isOpen)
      .map((bar) => ({
        time: Math.floor(Date.parse(bar.openTime) / 1000),
        open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close),
        volume: Number(bar.tickVolume ?? bar.volume ?? 0),
        isOpen: Boolean(bar.isOpen),
      }))
      .filter((bar) => [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)
        && bar.time > 0 && bar.open > 0 && bar.close > 0 && bar.low > 0 && bar.high >= bar.low
        && bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close) && bar.volume >= 0)
      .sort((a, b) => a.time - b.time);
    if (!out.length) throw new Error('Forex API не вернул закрытых свечей EURUSD');
    return out;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Истекло время ожидания Forex API');
    throw new Error(`Не удалось загрузить EURUSD: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBinance(symbol, interval, limit = 500, startTime = null, endTime = null) {
  const sym = symbol.toUpperCase();
  let lastErr;
  for (const host of HOSTS) {
    try {
      const query = new URLSearchParams({ symbol: sym, interval, limit: String(Math.min(1000, Math.max(1, Math.floor(limit)))) });
      if (Number.isFinite(startTime)) query.set('startTime', String(Math.floor(startTime)));
      if (Number.isFinite(endTime)) query.set('endTime', String(Math.floor(endTime)));
      const url = `${host}/api/v3/klines?${query}`;
      // без таймаута UI может висеть на «Загрузка…» бесконечно
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      let r;
      // Date не входит в CORS-safelisted response headers. /time возвращает
      // serverTime в JSON и доступен JavaScript независимо от expose headers.
      const serverTimePromise = (async () => {
        const timeCtrl = new AbortController();
        const timeTimer = setTimeout(() => timeCtrl.abort(), 5000);
        try {
          const response = await fetch(`${host}/api/v3/time`, { signal: timeCtrl.signal });
          if (!response.ok) return null;
          const payload = await response.json();
          return Number.isFinite(payload?.serverTime) ? payload.serverTime : null;
        } catch {
          return null;
        } finally {
          clearTimeout(timeTimer);
        }
      })();
      try {
        r = await fetch(url, { signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (r.status === 400) {
        // 400 — это ответ по существу (неверный тикер/интервал), запасной хост не поможет
        const body = await r.json().catch(() => ({}));
        if (body.code === -1121) {
          throw new SymbolError(`Тикер «${sym}» не найден на Binance (spot). Проверьте написание (например BTCUSDT, ETHUSDT, SOLUSDT) или выберите актив из списка.`);
        }
        const err = new Error(`Binance отклонил запрос: ${body.msg || 'HTTP 400'}`);
        err.fatal = true;
        throw err;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const [rows, serverTime] = await Promise.all([r.json(), serverTimePromise]);
      if (!Array.isArray(rows)) throw new Error('Binance вернул неожиданный ответ');
      // Используем время самого ответа, а не только часы устройства: их рассинхрон
      // мог преждевременно добавить текущую незакрытую свечу в график и анализ.
      const now = Number.isFinite(serverTime) ? serverTime : Date.now();
      // Отбрасываем незакрытые и некорректные строки, чтобы график и анализ
      // получали только завершённые свечи с согласованным OHLC.
      const out = rows
        .filter((k) => Array.isArray(k) && Number.isFinite(+k[6]) && +k[6] <= now)
        .map((k) => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }))
        .filter((k) => [k.time, k.open, k.high, k.low, k.close, k.volume].every(Number.isFinite)
          && k.time > 0 && k.open > 0 && k.close > 0 && k.low > 0 && k.high >= k.low
          && k.high >= Math.max(k.open, k.close) && k.low <= Math.min(k.open, k.close)
          && k.volume >= 0);
      if (!out.length) {
        if (Number.isFinite(startTime)) return [];
        throw new SymbolError(`Для «${sym}» на таймфрейме ${interval} нет закрытых свечей.`);
      }
      return out;
    } catch (e) {
      if (e instanceof SymbolError || e.fatal) throw e;
      lastErr = e;
    }
  }
  throw new Error('Не удалось получить данные Binance: ' + (lastErr?.message || 'нет ответа') + '. Проверьте интернет/доступность Binance.');
}

/* ─────────────── Синтетический генератор (воспроизводимый по seed) ─────────────── */

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r) => {
  let u = 0;
  while (!u) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
};

export const SCENARIOS = {
  trend_up_pullback: 'Тренд ↑, откат завершён',
  trend_down_pullback: 'Тренд ↓, откат завершён',
  trend_up: 'Тренд ↑ (в импульсе)',
  range: 'Боковик (флэт)',
  chop: 'Запил / шум',
};

export function generateSynthetic(scenario, seed = 1, count = 500, tf = '15m') {
  const r = rng(seed);
  const dt = TF_SECONDS[tf] || 900;
  const sigma = scenario === 'chop' ? 0.004 : scenario === 'range' ? 0.0022 : 0.0016;
  const trendSign = scenario.startsWith('trend_down') ? -1 : 1;
  const isTrend = scenario.startsWith('trend');

  // сегменты дрейфа: импульс / откат
  const drifts = [];
  if (isTrend) {
    let impulse = true;
    while (drifts.length < count) {
      const len = impulse ? 25 + Math.floor(r() * 25) : 10 + Math.floor(r() * 10);
      for (let k = 0; k < len; k++) drifts.push(trendSign * (impulse ? 0.0018 : -0.0011));
      impulse = !impulse;
    }
    drifts.length = count;
    if (scenario.endsWith('pullback')) {
      // гарантируем: откат ~14 свечей и разворотные свечи на конце
      for (let k = count - 17; k < count - 3; k++) drifts[k] = trendSign * -0.0013;
      for (let k = count - 3; k < count; k++) drifts[k] = trendSign * 0.0024;
    }
  }

  const mid = Math.log(100);
  let lp = mid;
  const k = scenario === 'chop' ? 0.15 : 0.08;
  const out = [];
  const t0 = Math.floor(Date.now() / 1000 / dt) * dt - count * dt;
  for (let i = 0; i < count; i++) {
    const open = Math.exp(lp);
    const g = gauss(r);
    const ret = isTrend ? drifts[i] + sigma * g : -k * (lp - mid) + sigma * g;
    lp += ret;
    const close = Math.exp(lp);
    const wickU = Math.abs(gauss(r)) * sigma * 0.6 * open;
    const wickD = Math.abs(gauss(r)) * sigma * 0.6 * open;
    out.push({
      time: t0 + i * dt,
      open,
      high: Math.max(open, close) + wickU,
      low: Math.min(open, close) - wickD,
      close,
      volume: 1000 * (0.7 + 0.6 * r()) * (1 + (Math.abs(ret) / sigma) * 0.5),
    });
  }
  return out;
}

/* ─────────────── CSV: time,open,high,low,close[,volume] ─────────────── */

export function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const delim = lines[0].includes(';') ? ';' : lines[0].includes('\t') ? '\t' : ',';
  const numeric = (value) => Number(delim === ';' ? value.replace(',', '.') : value);
  const rows = [];
  for (const line of lines) {
    const p = line.split(delim).map((s) => s.trim());
    if (p.length < 5 || !p[0]) continue;
    let t = numeric(p[0]);
    if (Number.isNaN(t)) {
      // «2023-11-14 22:13:20» без зоны трактуем как UTC, иначе результат зависит от TZ машины
      const s = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(p[0]) ? p[0].replace(' ', 'T') + 'Z' : p[0];
      t = Date.parse(s) / 1000;
    } else if (t > 1e12) t = Math.floor(t / 1000);
    const [o, h, l, c] = p.slice(1, 5).map(numeric);
    if (!Number.isFinite(t) || [o, h, l, c].some((x) => !Number.isFinite(x))) continue; // заголовок/мусор
    if (!(o > 0 && h > 0 && l > 0 && c > 0) || h < l) continue; // явно битая OHLC-строка
    // Нормализуем диапазон как и анализатор, чтобы OHLC на графике совпадал
    // с теми же свечами, по которым рассчитываются индикаторы.
    rows.push({ time: Math.floor(t), open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, volume: numeric(p[5] || '0') || 0 });
  }
  rows.sort((a, b) => a.time - b.time);
  const out = [];
  for (const k of rows) {
    if (out.length && out[out.length - 1].time === k.time) out[out.length - 1] = k;
    else out.push(k);
  }
  return out;
}

// Определяет таймфрейм по шагу свечей (для CSV, где селектор ТФ скрыт).
export function inferTimeframe(candles) {
  if (!Array.isArray(candles) || candles.length < 3) return null;
  const diffs = [];
  for (let i = 1; i < candles.length; i++) {
    const d = candles[i].time - candles[i - 1].time;
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return null;
  diffs.sort((a, b) => a - b);
  const dt = diffs[Math.floor(diffs.length / 2)];
  return Object.keys(TF_SECONDS).find((k) => Math.abs(TF_SECONDS[k] - dt) <= TF_SECONDS[k] * 0.1) || null;
}

