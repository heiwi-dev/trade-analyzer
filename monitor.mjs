#!/usr/bin/env node
// Background signal monitor for BTCUSDT, EURUSDT and PAXGUSDT.
// Sends push alerts through ntfy.sh; it never places orders.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { analyze } from './analysis.js';
import { fetchBinance } from './data.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = process.env.MONITOR_DATA_DIR || (process.env.APPDATA
  ? path.join(process.env.APPDATA, 'TradeAnalyzer')
  : path.join(os.homedir(), '.trade-analyzer'));
const CONFIG_FILE = path.join(APP_DIR, 'monitor-config.json');
const STATE_FILE = path.join(APP_DIR, 'monitor-state.json');
const LOG_FILE = path.join(APP_DIR, 'monitor.log');
const SYMBOLS = ['BTCUSDT', 'EURUSDT', 'PAXGUSDT'];
const INTERVAL = '15m';
const POLL_MS = 60_000;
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

function price(value) {
  if (!Number.isFinite(value)) return '—';
  return value >= 1000 ? value.toFixed(2) : value >= 1 ? value.toFixed(4) : value.toPrecision(6);
}

function formatAlert(symbol, verdict, result, candle) {
  const plan = result.plan;
  const candleTime = new Date(candle.time * 1000).toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short',
  });
  const lines = [
    `${symbol} · ${verdict} · ${INTERVAL}`,
    `Свеча закрылась: ${candleTime} МСК`,
    `Качество: ${result.score}/100`,
  ];
  if (plan) {
    lines.push(
      `Entry ${price(plan.entry)} · SL ${price(plan.sl)}`,
      `TP1 ${price(plan.tp1)} · TP2 ${price(plan.tp2)} · R:R ${plan.rr2.toFixed(2)}`,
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

async function scanSymbol(symbol, state, topic, dryRun = false) {
  const candles = await fetchBinance(symbol, INTERVAL, 500);
  if (candles.length < 200) throw new Error(`${symbol}: недостаточно закрытых свечей (${candles.length})`);
  const candle = candles.at(-1);
  const result = analyze(candles, { htfFactor: HTF_FACTOR });
  const previous = state.symbols[symbol] || { verdict: 'NO TRADE' };
  const verdict = result.verdict;
  const newSignal = verdict !== 'NO TRADE' && previous.verdict !== verdict;

  if (newSignal) {
    const message = formatAlert(symbol, verdict, result, candle);
    if (dryRun) {
      console.log(`\n[DRY RUN]\n${message}\n`);
    } else {
      await sendPush(topic, `${symbol} ${verdict}`, message,
        verdict === 'LONG' ? 'chart_increasing' : 'chart_decreasing');
      await log(`Уведомление отправлено: ${symbol} ${verdict}, свеча ${new Date(candle.time * 1000).toISOString()}, score ${result.score}`);
    }
  }

  const candleKey = `${symbol}:${candle.time}`;
  if (!dryRun && state.symbols[symbol]?.lastCandle !== candleKey) {
    const detail = result.plan
      ? `score ${result.score}, entry ${price(result.plan.entry)}, SL ${price(result.plan.sl)}, TP2 ${price(result.plan.tp2)}`
      : `score ${result.score}`;
    await log(`${symbol} ${INTERVAL}: ${verdict}; ${detail}`);
  }
  state.symbols[symbol] = { verdict, lastCandle: candleKey };
  return { symbol, verdict, score: result.score, summary: result.summary, candleTime: candle.time };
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
  if (!dryRun && (!topic || !/^[A-Za-z0-9_-]{16,}$/.test(topic))) {
    console.error('В monitor-config.json отсутствует корректный ntfyTopic.');
    process.exitCode = 1;
    return;
  }

  if (process.argv.includes('--test-notification')) {
    await sendPush(topic, 'Trade Analyzer · проверка',
      'Канал уведомлений подключён. Монитор будет присылать только новые LONG/SHORT сигналы для BTCUSDT, EURUSDT и PAXGUSDT на 15m.', 'bell');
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

