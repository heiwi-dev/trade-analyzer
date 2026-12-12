// UI: панель управления, загрузка данных, вывод вердикта. Логика анализа — в analysis.js.
import { fetchBinance, generateSynthetic, parseCsv, normalizeSymbol, inferTimeframe, POPULAR_SYMBOLS, SCENARIOS, HTF_FACTOR } from './data.js';
import { analyze, DEFAULT_PARAMS, sanitizeParams } from './analysis.js';
import { ema } from './indicators.js';
import { ChartView } from './chartView.js';

const $ = (id) => document.getElementById(id);
const PARAM_FIELDS = [
  ['atrPeriod', 'Период ATR', 1, 1], ['emaFast', 'EMA быстрая', 1, 1], ['emaSlow', 'EMA медленная', 1, 2],
  ['swingLen', 'Длина свинга (свечей)', 1, 1], ['adxMin', 'ADX мин. (флэт ниже)', 1, 0], ['erMin', 'ER мин. (шум ниже)', 0.05, 0],
  ['proximityAtr', 'Макс. удаление от зоны, ATR', 0.1, 0], ['stopBufferAtr', 'Отступ SL, ATR', 0.05, 0], ['maxStopAtr', 'Макс. стоп, ATR', 0.5, 0.1],
  ['minRR', 'Мин. R:R (до TP2)', 0.1, 0.5], ['minScore', 'Мин. оценка сетапа', 1, 0],
  ['riskPct', 'Риск на сделку, %', 0.1, 0.01], ['balance', 'Депозит', 100, 1],
];

let chartView, candles = [], meta = { label: '' }, debounceId, reqId = 0, dataSource = '';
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
  const a = Math.abs(x);
  return a >= 1000 ? x.toFixed(2) : a >= 1 ? x.toFixed(4) : x.toPrecision(5);
}

function setStatus(msg, err = false) {
  $('status').textContent = msg;
  $('status').className = err ? 'status err' : 'status';
}

async function loadData() {
  const source = $('source').value;
  const myReq = ++reqId; // защита от гонки: ответ на устаревший запрос не перезапишет график
  setStatus('Загрузка данных…');
  try {
    if (source === 'binance') {
      const norm = normalizeSymbol($('symbol').value);
      if (norm.error) { markStale(); setStatus(norm.error, true); return; }
      const symbol = norm.symbol;
      $('symbol').value = symbol; // показываем, как тикер понят (регистр, «ETH» → ETHUSDT)
      syncSymbolList(symbol);
      const data = await fetchBinance(symbol, $('tf').value, 500);
      if (myReq !== reqId) return;
      candles = data;
      dataSource = 'binance';
      meta.label = `${symbol} · ${$('tf').value} · Binance`;
    } else if (source === 'synthetic') {
      const seed = parseInt($('seed').value, 10) || 1;
      candles = generateSynthetic($('scenario').value, seed, 500, $('tf').value);
      dataSource = 'synthetic';
      meta.label = `Синтетика: ${SCENARIOS[$('scenario').value]} · seed ${seed} · ${$('tf').value}`;
    } else {
      // CSV не должен молча показывать/анализировать данные другого источника
      if (dataSource !== 'csv' || !candles.length) { setStatus('Выберите CSV-файл', true); return; }
      const csvTf = inferTimeframe(candles);
      meta.label = `CSV · ${candles.length} свечей${csvTf ? ' · ' + csvTf : ' · ТФ не определён'}`;
    }
    $('chart-title').textContent = meta.label;
    setStatus(`Загружено свечей: ${candles.length}`);
    runAnalysis(); // он же перерисовывает график под актуальные параметры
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

function runAnalysis() {
  if (!candles.length) return;
  try {
    const P = readParams();
    const result = analyze(candles, P);
    // EMA на графике — по тем же (санитизированным) периодам, что и в анализе
    const RP = sanitizeParams(P);
    const closes = candles.map((c) => c.close);
    chartView.setData(candles, ema(closes, RP.emaFast), ema(closes, RP.emaSlow));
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
    dataSource = 'csv';
    loadData();
  });
  $('reset-params').addEventListener('click', () => {
    document.querySelectorAll('[data-param]').forEach((el) => (el.value = DEFAULT_PARAMS[el.dataset.param]));
    runAnalysis();
  });
  syncSourceUi();
  loadData();
}

init();

