// UI: панель управления, загрузка данных, вывод вердикта. Логика анализа — в analysis.js.
import { fetchBinance, fetchForexCandles, generateSynthetic, parseCsv, normalizeSymbol, inferTimeframe, POPULAR_SYMBOLS, SCENARIOS, HTF_FACTOR, TF_SECONDS } from './data.js';
import { analyze, DEFAULT_PARAMS, sanitizeParams } from './analysis.js';
import { ema } from './indicators.js';
import { ChartView } from './chartView.js';

const $ = (id) => document.getElementById(id);
const REPORT_SYMBOLS = [['BTCUSDT', 'Bitcoin'], ['EURUSD', 'EUR/USD'], ['PAXGUSDT', 'Золото (PAXG)']];
const REPORTS_KEY = 'tradeAnalyzer.dailyReports.v1';
const REPORT_CURSORS_KEY = 'tradeAnalyzer.dailyReportCursors.v1';
const REPORT_SCAN_MS = 60_000;
const CHART_REFRESH_MS = 15_000;
const loadStored = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key) || 'null') || fallback; } catch { return fallback; }
};
const storedReports = loadStored(REPORTS_KEY, []);
const storedCursors = loadStored(REPORT_CURSORS_KEY, {});
let reportRecords = Array.isArray(storedReports) ? storedReports : [];
let reportCursors = storedCursors && typeof storedCursors === 'object' && !Array.isArray(storedCursors) ? storedCursors : {};
let reportScanBusy = false;
let reportCurrentDay = '';
const PARAM_FIELDS = [
  ['atrPeriod', 'Период ATR', 1, 1], ['emaFast', 'EMA быстрая', 1, 1], ['emaSlow', 'EMA медленная', 1, 2],
  ['swingLen', 'Длина свинга (свечей)', 1, 1], ['adxMin', 'ADX мин. (флэт ниже)', 1, 0], ['erMin', 'ER мин. (шум ниже)', 0.05, 0],
  ['proximityAtr', 'Макс. удаление от зоны, ATR', 0.1, 0], ['stopBufferAtr', 'Отступ SL, ATR', 0.05, 0], ['maxStopAtr', 'Макс. стоп, ATR', 0.5, 0.1],
  ['minRR', 'Мин. R:R (до TP2)', 0.1, 0.5], ['minScore', 'Мин. оценка сетапа', 1, 0],
  ['riskPct', 'Риск на сделку, %', 0.1, 0.01], ['balance', 'Депозит', 100, 1],
];

let chartView, candles = [], displayCandles = [], meta = { label: '' }, debounceId, reqId = 0, dataSource = '', chartRefreshBusy = false;
const CUSTOM = '__custom__'; // пункт «Свой тикер…» в выпадающем списке

function buildParamInputs() {
  $('params').innerHTML = PARAM_FIELDS.map(([k, label, step, min]) =>
    `<label>${label}<input type="number" data-param="${k}" value="${DEFAULT_PARAMS[k]}" step="${step}" min="${min}"></label>`).join('');
  document.querySelectorAll('[data-param]').forEach((el) => el.addEventListener('input', () => {
    clearTimeout(debounceId);
    debounceId = setTimeout(runAnalysis, 250);
  }));
}

function readParams() {
  const p = {};
  document.querySelectorAll('[data-param]').forEach((el) => { const v = parseFloat(el.value); if (Number.isFinite(v)) p[el.dataset.param] = v; });
  const tf = $('tf').value;
  // Для CSV селектор ТФ скрыт — определяем шаг по самим свечам, иначе старший ТФ «врёт».
  const csvTf = dataSource === 'csv' ? inferTimeframe(candles) : null;
  p.htfFactor = dataSource === 'csv' ? (csvTf ? HTF_FACTOR[csvTf] : 0) : (HTF_FACTOR[tf] || 4);
  return p;
}

function fmt(x) {
  if (x == null) return '—';
  if ($('symbol')?.value?.toUpperCase() === 'EURUSD') return x.toFixed(5);
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(2) : a >= 1 ? x.toFixed(4) : x.toPrecision(5);
}

function setStatus(msg, err = false) {
  $('status').textContent = msg;
  $('status').className = err ? 'status err' : 'status';
}

function localDayKey(epochSeconds) {
  const d = new Date(epochSeconds * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function reportText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function reportPrice(value) {
  return Number.isFinite(value) ? value.toLocaleString('ru-RU', { maximumFractionDigits: 6 }) : '—';
}

function renderReports() {
  const day = $('report-date')?.value || localDayKey(Date.now() / 1000);
  const rows = reportRecords.filter((r) => r.day === day).sort((a, b) => a.closeTime - b.closeTime || a.symbol.localeCompare(b.symbol));
  const longs = rows.filter((r) => r.verdict === 'LONG').length;
  const shorts = rows.length - longs;
  const counts = REPORT_SYMBOLS.map(([symbol, label]) => `${label}: ${rows.filter((r) => r.symbol === symbol).length}`).join(' · ');
  $('report-summary').innerHTML = `<span>Сигналов: <b>${rows.length}</b></span><span>LONG: <b>${longs}</b></span><span>SHORT: <b>${shorts}</b></span><span>${counts}</span>`;
  $('report-rows').innerHTML = rows.map((r) => `
    <tr>
      <td>${new Date(r.closeTime * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</td>
      <td>${reportText(r.label)}</td>
      <td>${reportText(r.tf)}</td>
      <td class="signal-${r.verdict === 'LONG' ? 'long' : 'short'}">${r.verdict === 'LONG' ? 'LONG' : 'SHORT'}</td>
      <td>${Number(r.score) || 0}/100</td><td>${reportPrice(r.entry)}</td><td>${reportPrice(r.sl)}</td>
      <td>${reportPrice(r.tp1)}</td><td>${reportPrice(r.tp2)}</td><td>${Number.isFinite(r.rr2) ? `1:${r.rr2.toFixed(2)}` : '—'}</td>
    </tr>`).join('');
  $('report-empty').hidden = rows.length > 0;
}

function saveReportState() {
  try {
    localStorage.setItem(REPORTS_KEY, JSON.stringify(reportRecords));
    localStorage.setItem(REPORT_CURSORS_KEY, JSON.stringify(reportCursors));
  } catch (e) {
    $('report-status').textContent = `Не удалось сохранить отчёт в браузере: ${e.message}`;
    $('report-status').classList.add('err');
  }
}

async function scanDailyReports(manual = false) {
  if (reportScanBusy) return;
  reportScanBusy = true;
  $('report-scan').disabled = true;
  $('report-status').classList.remove('err');
  const tf = $('tf').value;
  const seconds = TF_SECONDS[tf] || 900;
  const today = localDayKey(Date.now() / 1000);
  if (!$('report-date').value || $('report-date').value === reportCurrentDay) $('report-date').value = today;
  reportCurrentDay = today;
  $('report-status').textContent = `Сканирую BTC, EUR и золото · ${tf} · закрытые свечи…`;
  const params = sanitizeParams({ ...DEFAULT_PARAMS, htfFactor: HTF_FACTOR[tf] || 4 });
  let added = 0, scanned = 0;
  const errors = [];

  await Promise.all(REPORT_SYMBOLS.map(async ([symbol, label]) => {
    const cursorKey = `${today}|${tf}|${symbol}`;
    try {
      const candles = symbol === 'EURUSD'
        ? await fetchForexCandles(tf, 500)
        : await fetchBinance(symbol, tf, 500);
      const todays = [];
      candles.forEach((c, i) => {
        const closeTime = c.time + seconds;
        if (localDayKey(closeTime) === today) todays.push({ c, i, closeTime });
      });
      if (!todays.length) return;

      const cursor = reportCursors[cursorKey] || null;
      let lastTime = cursor?.time || 0;
      let previousSignal = cursor?.signal || null;
      if (!cursor) {
        const firstTodayI = todays[0].i;
        if (firstTodayI > 0) {
          const start = Math.max(0, firstTodayI - 499);
          const before = analyze(candles.slice(start, firstTodayI), params);
          previousSignal = ['LONG', 'SHORT'].includes(before.verdict) ? before.verdict : null;
        }
      }

      for (const { c, i, closeTime } of todays) {
        if (c.time <= lastTime) continue;
        const start = Math.max(0, i - 499);
        const result = analyze(candles.slice(start, i + 1), params);
        scanned++;
        if (result.verdict === 'LONG' || result.verdict === 'SHORT') {
          if (result.verdict !== previousSignal) {
            const plan = result.plan || {};
            const key = `${symbol}|${tf}|${c.time}`;
            const record = {
              key, day: today, symbol, label, tf, candleTime: c.time, closeTime,
              verdict: result.verdict, score: result.score,
              entry: plan.entry, sl: plan.sl, tp1: plan.tp1, tp2: plan.tp2, rr2: plan.rr2,
            };
            const existing = reportRecords.findIndex((r) => r.key === key);
            if (existing < 0) { reportRecords.push(record); added++; }
            else reportRecords[existing] = record;
          }
          previousSignal = result.verdict;
        } else previousSignal = null;
        lastTime = c.time;
      }
      if (lastTime) reportCursors[cursorKey] = { time: lastTime, signal: previousSignal };
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
    }
  }));

  saveReportState();
  renderReports();
  const checkedAt = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (errors.length) {
    $('report-status').textContent = `Проверено ${scanned} свечей; новых сигналов: ${added}. Ошибки: ${errors.join(' · ')}`;
    $('report-status').classList.add('err');
  } else {
    $('report-status').textContent = `Проверено ${scanned} новых закрытых свечей; добавлено сигналов: ${added}. Последняя проверка ${checkedAt}. Сбор идёт, пока страница открыта.`;
  }
  $('report-scan').disabled = false;
  reportScanBusy = false;
}

function exportDailyReport() {
  const day = $('report-date').value || localDayKey(Date.now() / 1000);
  const rows = reportRecords.filter((r) => r.day === day).sort((a, b) => a.closeTime - b.closeTime);
  const fields = ['Дата', 'Время', 'Инструмент', 'Таймфрейм', 'Сигнал', 'Оценка', 'Entry', 'SL', 'TP1', 'TP2', 'RR'];
  const values = rows.map((r) => [r.day, new Date(r.closeTime * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }), r.label, r.tf, r.verdict, r.score, r.entry, r.sl, r.tp1, r.tp2, r.rr2]);
  const csv = [fields, ...values].map((row) => row.map((v) => `"${String(v ?? '').replaceAll('"', '""')}"`).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = `trade-report-${day}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function initTabsAndReports() {
  document.querySelectorAll('.tab').forEach((button) => button.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((tab) => {
      const active = tab === button;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    $('chart-view').hidden = button.dataset.view !== 'chart-view';
    $('reports-view').hidden = button.dataset.view !== 'reports-view';
    if (button.dataset.view === 'reports-view') scanDailyReports();
  }));
  $('report-date').value = localDayKey(Date.now() / 1000);
  reportCurrentDay = $('report-date').value;
  $('report-date').addEventListener('change', renderReports);
  $('report-scan').addEventListener('click', () => scanDailyReports(true));
  $('report-export').addEventListener('click', exportDailyReport);
  renderReports();
  scanDailyReports();
  setInterval(() => scanDailyReports(), REPORT_SCAN_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scanDailyReports(); });
}

async function loadData({ preserveViewport = false } = {}) {
  const source = $('source').value;
  const myReq = ++reqId; // защита от гонки: ответ на устаревший запрос не перезапишет график
  if (!preserveViewport) setStatus('Загрузка данных…');
  try {
    if (source === 'binance') {
      const norm = normalizeSymbol($('symbol').value);
      if (norm.error) { markStale(); setStatus(norm.error, true); return; }
      const symbol = norm.symbol;
      const displaySymbol = norm.displaySymbol || symbol;
      $('symbol').value = displaySymbol;
      syncSymbolList(displaySymbol);
      const isForex = norm.market === 'forex';
      const data = isForex
        ? await fetchForexCandles($('tf').value, 500, null, true)
        : await fetchBinance(symbol, $('tf').value, 500);
      if (myReq !== reqId) return;
      displayCandles = data;
      candles = isForex ? data.filter((bar) => !bar.isOpen) : data;
      if (!candles.length) throw new Error('Forex feed не вернул закрытых свечей для анализа');
      dataSource = isForex ? 'forex' : 'binance';
      meta.label = isForex
        ? `${displaySymbol} · Forex · ${$('tf').value} · Biquote`
        : `${displaySymbol} · ${$('tf').value} · Binance`;
    } else if (source === 'synthetic') {
      const seed = parseInt($('seed').value, 10) || 1;
      candles = generateSynthetic($('scenario').value, seed, 500, $('tf').value);
      displayCandles = candles;
      dataSource = 'synthetic';
      meta.label = `Синтетика: ${SCENARIOS[$('scenario').value]} · seed ${seed} · ${$('tf').value}`;
    } else {
      // CSV не должен молча показывать/анализировать данные другого источника
      if (dataSource !== 'csv' || !candles.length) { setStatus('Выберите CSV-файл', true); return; }
      const csvTf = inferTimeframe(candles);
      meta.label = `CSV · ${candles.length} свечей${csvTf ? ' · ' + csvTf : ' · ТФ не определён'}`;
    }
    const chartTitleParts = meta.label.split(' · ');
    $('chart-symbol').textContent = chartTitleParts.shift() || 'График';
    $('chart-title').textContent = chartTitleParts.join(' · ');
    if (preserveViewport) {
      $('status').textContent = `Обновлено: ${new Date().toLocaleTimeString('ru-RU')}${dataSource === 'forex' ? ' · EUR/USD · Forex feed Biquote' : ''}`;
    } else {
      setStatus(`Загружено свечей: ${candles.length}${dataSource === 'forex' ? ' · EUR/USD · Forex feed Biquote' : ''}`);
    }
    runAnalysis({ preserveViewport }); // анализ получает только закрытые свечи
  } catch (e) {
    if (myReq !== reqId) return;
    markStale();
    setStatus(e.message, true);
  }
}

// При ошибке график остаётся прежним — явно помечаем это, чтобы не выглядело как «тихий откат»
function markStale() {
  if (candles.length && meta.label) $('chart-title').textContent = `${meta.label} — прежние данные (новый запрос не выполнен)`;
}

function buildSymbolList() {
  $('symbol-list').innerHTML = POPULAR_SYMBOLS.map(([s, n]) => `<option value="${s}">${s} — ${n}</option>`).join('')
    + `<option value="${CUSTOM}">Свой тикер…</option>`;
  syncSymbolList($('symbol').value);
}

function syncSymbolList(symbol) {
  $('symbol-list').value = POPULAR_SYMBOLS.some(([s]) => s === symbol) ? symbol : CUSTOM;
}

function runAnalysis({ preserveViewport = false } = {}) {
  if (!candles.length) return;
  try {
    const P = readParams();
    const result = analyze(candles, P);
    // EMA на графике — по тем же (санитизированным) периодам, что и в анализе
    const RP = sanitizeParams(P);
    const closes = candles.map((c) => c.close);
    chartView.setData(candles, ema(closes, RP.emaFast), ema(closes, RP.emaSlow), {
      preserveViewport, displayCandles: displayCandles.length ? displayCandles : candles,
    });
    chartView.render(result, candles);
    renderPanel(result);
  } catch (e) {
    setStatus('Ошибка анализа: ' + e.message, true);
  }
}

const ICON = { pass: '✓', warn: '!', fail: '×' };

function renderPanel(r) {
  const v = $('verdict');
  v.className = 'verdict ' + (r.verdict === 'LONG' ? 'long' : r.verdict === 'SHORT' ? 'short' : 'none');
  v.querySelector('.v-text').textContent = r.verdict;
  v.querySelector('.v-sub').textContent = r.summary;
  $('score-bar').style.width = r.score + '%';
  const threshold = r.params?.minScore ?? 65;
  const hasVeto = (r.vetoes || []).length > 0;
  $('score-bar').className = r.verdict !== 'NO TRADE' && r.score >= threshold ? 'ok' : 'low';
  $('score-val').textContent = r.verdict === 'NO TRADE' && hasVeto
    ? `${r.score}/100 — есть стоп-фактор`
    : `${r.score}/100 (порог ${threshold})`;

  const m = r.metrics || {};
  const regimeRu = { trend_up: 'Восходящий тренд', trend_down: 'Нисходящий тренд', range: 'Флэт / боковик', transition: 'Переход / неопределённость' }[m.regime] || '—';
  $('metrics').innerHTML = m.price == null ? '' : `
    <div><span>Режим</span><b>${regimeRu}</b></div>
    <div><span>ATR</span><b>${fmt(m.atr)} (${m.atrPct == null ? '—' : m.atrPct.toFixed(2) + '%'})</b></div>
    <div><span>ADX / ER</span><b>${m.adx == null ? '—' : m.adx.toFixed(1)} / ${m.er == null ? '—' : m.er.toFixed(2)}</b></div>
    <div><span>Ложные пробои (40 св.)</span><b>${m.falseBreaks ?? '—'}</b></div>
    <div><span>Позиция в коридоре S–R</span><b>${m.corridorPos == null ? '—' : (m.corridorPos * 100).toFixed(0) + '%'}</b></div>
    ${m.dropped ? `<div><span>Отброшено битых свечей</span><b>${m.dropped}</b></div>` : ''}`;

  if (r.plan) {
    const p = r.plan;
    const riskAtr = m.atr ? (p.risk / m.atr).toFixed(2) : '—';
    $('plan').innerHTML = `
      <h3>План (${p.side})</h3>
      <table>
        <tr><td>Entry</td><td>${fmt(p.entry)}</td><td></td></tr>
        <tr><td>SL</td><td class="neg">${fmt(p.sl)}</td><td>${riskAtr} ATR</td></tr>
        <tr><td>TP1</td><td class="pos">${fmt(p.tp1)}</td><td>1:${p.rr1.toFixed(2)}</td></tr>
        <tr><td>TP2</td><td class="pos">${fmt(p.tp2)}</td><td>1:${p.rr2.toFixed(2)}</td></tr>
        <tr><td>Объём позиции</td><td>${fmt(p.qty)}</td><td>≈ ${p.notional.toFixed(0)}</td></tr>
        <tr><td>Риск в деньгах</td><td>${p.riskAmount.toFixed(2)}</td><td></td></tr>
      </table>${p.notional > (r.params?.balance ?? 0)
        ? `<p class="hint warning">Номинал ${p.notional.toFixed(2)} превышает депозит ${r.params.balance.toFixed(2)}. На споте такой объём недоступен без уменьшения позиции или использования плеча.</p>`
        : ''}${p.note ? `<p class="hint">${p.note}</p>` : ''}`;
  } else {
    $('plan').innerHTML = `<h3>Причина отказа от входа</h3><ul class="reasons">${(r.reasons || []).map((x) => `<li>${x}</li>`).join('')}</ul>`;
  }

  const ct = $('checklist-title');
  if (ct) ct.textContent = r.side
    ? (r.verdict === 'NO TRADE' ? `Чек-лист: сторона ${r.side} (вход отклонён)` : `Чек-лист: ${r.side}`)
    : 'Почему такой вердикт — чек-лист';
  $('checklist').innerHTML = (r.checklist || []).map((c) =>
    `<li class="${c.status}"><i>${ICON[c.status]}</i><div><b>${c.label}${c.veto && c.status === 'fail' ? ' <em>стоп-фактор</em>' : ''}</b><span>${c.detail}</span></div></li>`).join('');
}

function syncSourceUi() {
  const s = $('source').value;
  $('row-binance').hidden = s !== 'binance';
  $('row-synth').hidden = s !== 'synthetic';
  $('row-csv').hidden = s !== 'csv';
  $('tf-wrap').hidden = s === 'csv';
}

function init() {
  chartView = new ChartView($('chart'));
  buildParamInputs();
  buildSymbolList();
  $('scenario').innerHTML = Object.entries(SCENARIOS).map(([k, l]) => `<option value="${k}">${l}</option>`).join('');
  $('source').addEventListener('change', () => {
    syncSourceUi();
    if ($('source').value === 'csv') setStatus('Выберите CSV-файл', false);
    else loadData();
  });
  ['tf', 'scenario'].forEach((id) => $(id)?.addEventListener('change', loadData));
  // выбор из списка — сразу загрузка; «Свой тикер…» — фокус на поле ввода
  $('symbol-list').addEventListener('change', () => {
    const v = $('symbol-list').value;
    if (v === CUSTOM) { $('symbol').focus(); $('symbol').select(); return; }
    $('symbol').value = v;
    loadData();
  });
  // ручной ввод: Enter или «Обновить» применяют тикер
  $('symbol').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadData(); } });
  $('symbol').addEventListener('focus', (e) => e.target.select());
  $('symbol').addEventListener('input', () => {
    syncSymbolList($('symbol').value.trim().toUpperCase());
    setStatus('Нажмите Enter или «Обновить», чтобы применить тикер');
  });
  $('seed').addEventListener('change', loadData);
  $('reload').addEventListener('click', loadData);
  $('new-seed').addEventListener('click', () => { $('seed').value = Math.floor(Math.random() * 9999) + 1; loadData(); });
  $('csv').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const parsed = parseCsv(await f.text());
    if (!parsed.length) { setStatus('CSV: не найдено ни одной корректной свечи (time,open,high,low,close)', true); return; }
    candles = parsed;
    displayCandles = parsed;
    dataSource = 'csv';
    loadData();
  });
  $('reset-params').addEventListener('click', () => {
    document.querySelectorAll('[data-param]').forEach((el) => (el.value = DEFAULT_PARAMS[el.dataset.param]));
    runAnalysis();
  });
  syncSourceUi();
  loadData();
  initTabsAndReports();
  setInterval(() => {
    if (chartRefreshBusy || document.hidden || $('source').value !== 'binance') return;
    chartRefreshBusy = true;
    loadData({ preserveViewport: true }).finally(() => { chartRefreshBusy = false; });
  }, CHART_REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && $('source').value === 'binance' && !chartRefreshBusy) {
      chartRefreshBusy = true;
      loadData({ preserveViewport: true }).finally(() => { chartRefreshBusy = false; });
    }
  });
}

init();

