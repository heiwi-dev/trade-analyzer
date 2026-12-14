#!/usr/bin/env node
// Background signal monitor for BTCUSDT, EURUSD and PAXGUSDT.
// Sends push alerts through ntfy.sh; it never places orders.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { analyze } from './analysis.js';
import { fetchBinance, fetchForexCandles, TF_SECONDS } from './data.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = process.env.MONITOR_DATA_DIR || (process.env.APPDATA
  ? path.join(process.env.APPDATA, 'TradeAnalyzer')
  : path.join(os.homedir(), '.trade-analyzer'));
const CONFIG_FILE = path.join(APP_DIR, 'monitor-config.json');
const STATE_FILE = path.join(APP_DIR, 'monitor-state.json');
const LOG_FILE = path.join(APP_DIR, 'monitor.log');
const SYMBOLS = ['BTCUSDT', 'EURUSD', 'PAXGUSDT'];
const INTERVAL = '15m';
const BAR_SECONDS = TF_SECONDS[INTERVAL] || 900;
const POLL_MS = 15_000;
const HTF_FACTOR = 16;

async function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try { await fs.appendFile(LOG_FILE, line, 'utf8'); } catch { /* log errors must not stop scanning */ }
  console.log(line.trimEnd());
}

async function readState() {
  try { return JSON.parse((await fs.readFile(STATE_FILE, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { return { symbols: {} }; }
}

async function writeState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, STATE_FILE);
}

function price(value, symbol = '') {
  if (!Number.isFinite(value)) return '—';
  if (symbol === 'EURUSD') return value.toFixed(5);
  return value >= 1000 ? value.toFixed(2) : value >= 1 ? value.toFixed(4) : value.toPrecision(6);
}

function formatAlert(symbol, verdict, result, candle) {
  const plan = result.plan;
  const candleTime = new Date((candle.time + BAR_SECONDS) * 1000).toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short',
  });
  const lines = [
    `${symbol} · ${verdict} · ${INTERVAL}`,
    `Свеча закрылась: ${candleTime} МСК`,
    `Качество: ${result.score}/100`,
  ];
  if (plan) {
    lines.push(
      `Entry ${price(plan.entry, symbol)} · SL ${price(plan.sl, symbol)}`,
      `TP1 ${price(plan.tp1, symbol)} · TP2 ${price(plan.tp2, symbol)} · R:R ${plan.rr2.toFixed(2)}`,
    );
  }
  lines.push(result.summary);
  lines.push('Учебный сигнал анализатора; это не торговый приказ.');
  return lines.join('\n');
}

async function sendPush(topic, title, message, tags) {
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Title': title,
      'Priority': '4',
      'Tags': tags,
    },
    body: message,
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`ntfy HTTP ${response.status}: ${await response.text()}`);
}

function savedCandleTime(entry, symbol) {
  const raw = entry?.lastCandle;
  if (Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const suffix = raw.startsWith(`${symbol}:`) ? raw.slice(symbol.length + 1) : raw;
  const time = Number(suffix);
  return Number.isFinite(time) ? time : null;
}

// Fetch enough history for the 500-bar analysis window, then page forward through
// every closed candle since the saved cursor. This catches signals during delayed Actions runs.
async function fetchCandlesForCatchup(symbol, lastTime) {
  if (symbol === 'EURUSD') {
    const startTime = Number.isFinite(lastTime) ? Math.max(0, lastTime - 499 * BAR_SECONDS) : null;
    return fetchForexCandles(INTERVAL, Number.isFinite(lastTime) ? 1000 : 500, startTime);
  }
  if (!Number.isFinite(lastTime)) return fetchBinance(symbol, INTERVAL, 500);

  let startMs = Math.max(0, lastTime - 499 * BAR_SECONDS) * 1000;
  const all = [];
  const seen = new Set();
  for (;;) {
    const page = await fetchBinance(symbol, INTERVAL, 1000, startMs);
    if (!page.length) break;
    for (const candle of page) {
      if (!seen.has(candle.time)) { all.push(candle); seen.add(candle.time); }
    }
    const nextMs = (page.at(-1).time + BAR_SECONDS) * 1000;
    if (nextMs <= startMs) throw new Error(`${symbol}: Binance вернул повторяющуюся страницу свечей`);
    startMs = nextMs;
    if (page.length < 1000) break;
  }
  all.sort((a, b) => a.time - b.time);
  if (!all.length) throw new Error(`${symbol}: не удалось получить свечи для продолжения сканирования`);
  return all;
}

async function scanSymbol(symbol, state, topic, dryRun = false) {
  const previous = state.symbols[symbol] || null;
  const lastTime = savedCandleTime(previous, symbol);
  const candles = await fetchCandlesForCatchup(symbol, lastTime);
  if (candles.length < 120) throw new Error(`${symbol}: недостаточно закрытых свечей (${candles.length})`);

  // A new monitor starts from the latest closed candle; an existing monitor resumes
  // strictly after its saved candle and evaluates every intervening close in order.
  let from = lastTime == null ? candles.length - 1 : candles.findIndex((c) => c.time > lastTime);
  if (from < 0) from = candles.length;
  let verdict = previous?.verdict || 'NO TRADE';
  let result = null, candle = null, sent = 0, scanned = 0;

  for (let i = from; i < candles.length; i++) {
    candle = candles[i];
    const windowStart = Math.max(0, i - 499);
    result = analyze(candles.slice(windowStart, i + 1), { htfFactor: HTF_FACTOR });
    const nextVerdict = result.verdict;
    const newSignal = nextVerdict !== 'NO TRADE' && nextVerdict !== verdict;

    if (newSignal) {
      const message = formatAlert(symbol, nextVerdict, result, candle);
      if (dryRun) {
        console.log(`\n[DRY RUN]\n${message}\n`);
      } else {
        // Do not advance the cursor until the push is accepted; a failed send is retried next run.
        await sendPush(topic, `${symbol} ${nextVerdict}`, message,
          nextVerdict === 'LONG' ? 'chart_increasing' : 'chart_decreasing');
        sent++;
        await log(`Уведомление отправлено: ${symbol} ${nextVerdict}, свеча ${new Date(candle.time * 1000).toISOString()}, score ${result.score}`);
      }
    }

    verdict = nextVerdict;
    const candleKey = `${symbol}:${candle.time}`;
    state.symbols[symbol] = { verdict, lastCandle: candleKey };
    scanned++;
    if (!dryRun) {
      const detail = result.plan
        ? `score ${result.score}, entry ${price(result.plan.entry, symbol)}, SL ${price(result.plan.sl, symbol)}, TP2 ${price(result.plan.tp2, symbol)}`
        : `score ${result.score}`;
      await log(`${symbol} ${INTERVAL}: ${verdict}; свеча ${new Date(candle.time * 1000).toISOString()}; ${detail}`);
      await writeState(state);
    }
  }

  return { symbol, verdict, score: result?.score ?? previous?.score ?? 0, summary: result?.summary ?? 'Нет новых закрытых свечей', candleTime: candle?.time ?? lastTime, scanned, sent };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const once = process.argv.includes('--once');
  let config = {};
  try { config = JSON.parse((await fs.readFile(CONFIG_FILE, 'utf8')).replace(/^\uFEFF/, '')); }
  catch {
    if (!dryRun && !process.env.NTFY_TOPIC) {
      console.error(`Не найден конфиг ${CONFIG_FILE}. Сначала запустите setup-monitor.ps1.`);
      process.exitCode = 1;
      return;
    }
  }
  const topic = process.env.NTFY_TOPIC || config.ntfyTopic;
  if (!dryRun && (!topic || !/^[A-Za-z0-9_-]{16,64}$/.test(topic))) {
    console.error('В monitor-config.json отсутствует корректный ntfyTopic.');
    process.exitCode = 1;
    return;
  }

  if (process.argv.includes('--test-notification')) {
    await sendPush(topic, 'Trade Analyzer - test',
      'Канал уведомлений подключён. Монитор будет присылать только новые LONG/SHORT сигналы для BTCUSDT, EURUSD и PAXGUSDT на 15m.', 'bell');
    console.log('Тестовое уведомление отправлено.');
    return;
  }

  if (dryRun) {
    for (const symbol of SYMBOLS) {
      try {
        const state = { symbols: {} };
        const result = await scanSymbol(symbol, state, config.ntfyTopic, true);
        console.log(`${symbol}: ${result.verdict}, свеча ${new Date(result.candleTime * 1000).toISOString()}`);
      } catch (error) {
        console.log(`${symbol}: ОШИБКА — ${error.message}`);
      }
    }
    return;
  }

  await fs.mkdir(APP_DIR, { recursive: true });
  if (once) {
    const state = await readState();
    let failed = false;
    for (const symbol of SYMBOLS) {
      try { await scanSymbol(symbol, state, topic); }
      catch (error) { failed = true; await log(`Ошибка ${symbol}: ${error.message}`); }
    }
    await writeState(state);
    if (failed) process.exitCode = 1;
    return;
  }

  await log(`Монитор запущен: ${SYMBOLS.join(', ')}, ${INTERVAL}, опрос раз в ${POLL_MS / 1000} сек.`);
  const state = await readState();
  for (;;) {
    for (const symbol of SYMBOLS) {
      try { await scanSymbol(symbol, state, topic); }
      catch (error) { await log(`Ошибка ${symbol}: ${error.message}`); }
    }
    try { await writeState(state); }
    catch (error) { await log(`Не удалось сохранить состояние: ${error.message}`); }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

