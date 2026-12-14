// Отрисовка графика (TradingView Lightweight Charts v4) + оверлей зон/боксов сделки.
// Знает только про свечи и результат анализа, логики входа здесь нет.

// Минимализм: свечи и сигналы — только зелёный/красный, всё остальное — оттенки серого.
const COLORS = {
  up: '#26a69a', down: '#ef5350', ema1: '#d5d9e0', ema2: '#87909f', ink: '#e6e6e3',
  sup: 'rgba(63,182,139,.4)', res: 'rgba(229,100,90,.4)',
};

// Точность цены по масштабу актива: BTC — 2 знака, EUR/USDT — 4, мелкие монеты — до 8
function priceFormatFor(candles, symbol = '') {
  const p = candles.length ? candles[candles.length - 1].close : 1;
  const precision = symbol === 'EURUSD' ? 5 : p >= 1000 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : p >= 0.01 ? 6 : 8;
  return { type: 'price', precision, minMove: Math.pow(10, -precision) };
}


function localChartDate(time) {
  if (typeof time === 'number') return new Date(time * 1000);
  return new Date(time.year, time.month - 1, time.day);
}

function formatLocalTick(time) {
  const date = localChartDate(time);
  if (date.getHours() === 0 && date.getMinutes() === 0) {
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export class ChartView {
  constructor(el) {
    this.el = el;
    this.readout = document.getElementById('chart-readout');
    this.chart = LightweightCharts.createChart(el, {
      autoSize: true,
      localization: {
        locale: 'ru-RU',
        timeFormatter: (time) => localChartDate(time).toLocaleString('ru-RU', {
          day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit',
        }),
      },
      layout: { background: { type: 'solid', color: '#0c0d10' }, textColor: '#8b909a', fontFamily: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif', fontSize: 11 },
      grid: { vertLines: { color: '#17191f' }, horzLines: { color: '#17191f' } },
      crosshair: {
        mode: LightweightCharts.CrosshairMode.Normal,
        vertLine: { color: '#687080', labelBackgroundColor: '#343943', width: 1, style: 3 },
        horzLine: { color: '#687080', labelBackgroundColor: '#343943', width: 1, style: 3 },
      },
      rightPriceScale: { borderColor: '#24272e', minimumWidth: 76, scaleMargins: { top: 0.08, bottom: 0.18 } },
      timeScale: { borderColor: '#24272e', timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 8, minBarSpacing: 2, tickMarkFormatter: formatLocalTick },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    });
    this.candles = this.chart.addCandlestickSeries({
      upColor: COLORS.up, downColor: COLORS.down, borderVisible: false, wickUpColor: COLORS.up, wickDownColor: COLORS.down,
      lastValueVisible: true, priceLineVisible: true, priceLineColor: '#8b909a', priceLineStyle: 2,
    });
    this.emaF = this.chart.addLineSeries({ color: COLORS.ema1, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    this.emaS = this.chart.addLineSeries({ color: COLORS.ema2, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    this.volume = this.chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: '', lastValueVisible: false, priceLineVisible: false });
    this.volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0.02 } });

    this._onCrosshair = (param) => {
      if (!this.readout) return;
      const candle = param?.seriesData?.get(this.candles);
      if (!candle) { this._showReadout(this._lastCandle); return; }
      this._showReadout(candle);
    };
    this.chart.subscribeCrosshairMove(this._onCrosshair);
    this._initToolbar();

    this.lines = [];
    this.items = [];
    this.overlay = document.createElement('div');
    this.overlay.className = 'overlay';
    el.appendChild(this.overlay);
    this._destroyed = false;
    const loop = () => {
      if (this._destroyed) return;
      this._drawOverlay();
      this._rafId = requestAnimationFrame(loop);
    };
    this._rafId = requestAnimationFrame(loop);
  }

  setData(candles, emaFast, emaSlow, { preserveViewport = false, displayCandles = candles } = {}) {
    const symbol = document.getElementById('symbol')?.value?.toUpperCase() || '';
    const displayChanged = displayCandles !== this._displayCandles;
    const needsFullData = !this._displayCandles || symbol !== this._symbol
      || (displayChanged && !preserveViewport);
    this._symbol = symbol;
    if (displayChanged) {
      this.candles.applyOptions({ priceFormat: priceFormatFor(displayCandles, this._symbol) });
      if (needsFullData) {
        this.candles.setData(displayCandles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
        this.volume.setData(displayCandles.map((c) => ({ time: c.time, value: c.volume || 0, color: c.close >= c.open ? 'rgba(63,182,139,.18)' : 'rgba(229,100,90,.18)' })));
        this.chart.timeScale().fitContent();
        this.chart.timeScale().scrollToPosition(6, false);
        this._setActiveRange('all');
      } else {
        // Update the last displayed candle in place, then append any newer bars.
        // This keeps the user's zoom and scroll position while the live bar moves.
        const previousLastTime = this._displayCandles.at(-1)?.time;
        let start = displayCandles.findIndex((c) => c.time >= previousLastTime);
        if (start < 0) start = displayCandles.length;
        for (let i = start; i < displayCandles.length; i++) {
          const c = displayCandles[i];
          this.candles.update({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close });
          this.volume.update({ time: c.time, value: c.volume || 0, color: c.close >= c.open ? 'rgba(63,182,139,.18)' : 'rgba(229,100,90,.18)' });
        }
      }
      this._displayCandles = displayCandles;
      this._candles = displayCandles;
      this._lastCandle = displayCandles.at(-1);
      this._showReadout(this._lastCandle);
    }
    const line = (arr) => arr.map((v, i) => (v == null ? null : { time: candles[i].time, value: v })).filter(Boolean);
    this.emaF.setData(line(emaFast));
    this.emaS.setData(line(emaSlow));
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    cancelAnimationFrame(this._rafId);
    this.items = [];
    this.lines.forEach((line) => this.candles.removePriceLine(line));
    this.lines = [];
    this.chart.unsubscribeCrosshairMove(this._onCrosshair);
    this.overlay.remove();
    this.chart.remove();
  }

  _showReadout(candle) {
    if (!this.readout) return;
    if (!candle) { this.readout.textContent = 'O —   H —   L —   C —'; return; }
    const digits = priceFormatFor([candle], this._symbol).precision;
    const fmt = (x) => Number(x).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    const direction = candle.close >= candle.open ? 'up' : 'down';
    this.readout.innerHTML = `<span>O <b>${fmt(candle.open)}</b></span><span>H <b>${fmt(candle.high)}</b></span><span>L <b>${fmt(candle.low)}</b></span><span>C <b class="${direction}">${fmt(candle.close)}</b></span>`;
  }

  _setActiveRange(range) {
    this.el.closest('.chart-wrap')?.querySelectorAll('[data-range]').forEach((button) => {
      button.classList.toggle('active', button.dataset.range === range);
    });
  }

  _initToolbar() {
    const wrap = this.el.closest('.chart-wrap');
    wrap?.querySelectorAll('[data-range]').forEach((button) => button.addEventListener('click', () => {
      const data = this._candles || [];
      if (!data.length) return;
      const tf = data.length > 1 ? data[data.length - 1].time - data[data.length - 2].time : 900;
      const bars = { '1d': 86400, '1w': 604800, '1m': 2592000 }[button.dataset.range];
      if (bars) {
        const count = Math.max(2, Math.min(data.length, Math.ceil(bars / tf)));
        const end = data.length - 1 + 6;
        this.chart.timeScale().setVisibleLogicalRange({ from: end - count, to: end });
      } else this.chart.timeScale().fitContent();
      this._setActiveRange(button.dataset.range);
    }));
    document.getElementById('chart-reset')?.addEventListener('click', () => {
      if (!this._candles?.length) return;
      const count = Math.min(100, this._candles.length);
      this.chart.timeScale().setVisibleLogicalRange({ from: this._candles.length - count, to: this._candles.length + 6 });
      this._setActiveRange('');
    });
    document.getElementById('chart-fullscreen')?.addEventListener('click', async () => {
      const target = this.el.closest('.chart-wrap');
      try {
        if (!document.fullscreenElement) await target?.requestFullscreen();
        else await document.exitFullscreen();
      } catch { /* Fullscreen may be disabled by the browser. */ }
    });
  }

  // result — вывод analyze(); показываем уровни/зоны всегда, план — только для LONG/SHORT
  render(result, candles) {
    this.lines.forEach((l) => this.candles.removePriceLine(l));
    this.lines = [];
    this.items = [];
    const addLine = (price, color, title, style = 2, width = 1) =>
      this.lines.push(this.candles.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: true, title }));

    const price = result.metrics?.price;
    const atr = result.metrics?.atr || 0;
    const inPlan = (l) => (result.plan?.obstacles || []).some((o) => o.price >= l.low && o.price <= l.high);
    (result.levels || [])
      .filter((l) => l.touches >= 2 || Math.abs(l.price - price) < atr * 6 || inPlan(l))
      .forEach((l) => addLine(l.price, l.kind === 'S' ? COLORS.sup : COLORS.res, `${l.kind} ×${l.touches}`, 2, 1));

    (result.zones || []).forEach((z) =>
      this.items.push({
        time: z.time, high: z.high, low: z.low,
        bg: z.type === 'demand' ? 'rgba(63,182,139,.07)' : 'rgba(229,100,90,.07)',
        border: z.type === 'demand' ? 'rgba(63,182,139,.45)' : 'rgba(229,100,90,.45)',
        label: z.type === 'demand' ? 'Спрос' : 'Предложение',
      }));

    const markers = (result.swings || []).slice(-10).map((s) => ({
      time: s.time, position: s.type === 'H' ? 'aboveBar' : 'belowBar', shape: 'circle', size: 1,
      color: s.type === 'H' ? 'rgba(229,100,90,.8)' : 'rgba(63,182,139,.8)', text: s.label,
    }));

    const p = result.plan;
    if (p) {
      const lastTime = candles[candles.length - 1].time;
      addLine(p.entry, COLORS.ink, `ENTRY ${p.side}`, 0, 1);
      addLine(p.sl, COLORS.down, 'SL', 0, 1);
      if (p.tp1 != null) addLine(p.tp1, COLORS.up, 'TP1', 0, 1);
      if (p.tp2 != null) addLine(p.tp2, COLORS.up, 'TP2', 0, 1);
      const far = p.tp2 ?? p.tp1;
      this.items.push({ time: lastTime, widthBars: 14, high: Math.max(p.entry, p.sl), low: Math.min(p.entry, p.sl), bg: 'rgba(229,100,90,.10)', border: 'rgba(229,100,90,.7)', label: 'Риск' });
      this.items.push({ time: lastTime, widthBars: 14, high: Math.max(p.entry, far), low: Math.min(p.entry, far), bg: 'rgba(63,182,139,.10)', border: 'rgba(63,182,139,.7)', label: 'Цель' });
      markers.push({ time: lastTime, position: p.side === 'LONG' ? 'belowBar' : 'aboveBar', shape: p.side === 'LONG' ? 'arrowUp' : 'arrowDown', color: p.side === 'LONG' ? COLORS.up : COLORS.down, text: p.side, size: 1.5 });
    }
    markers.sort((a, b) => a.time - b.time);
    this.candles.setMarkers(markers);

    this.overlay.innerHTML = '';
    this.items.forEach((it) => {
      const d = document.createElement('div');
      d.className = 'box';
      d.style.background = it.bg;
      d.style.borderColor = it.border;
      d.innerHTML = `<span>${it.label}</span>`;
      this.overlay.appendChild(d);
      it.node = d;
    });
  }

  _drawOverlay() {
    if (!this.items.length) return;
    const ts = this.chart.timeScale();
    const rightEdge = this.el.clientWidth - this.chart.priceScale('right').width();
    const spacing = ts.options().barSpacing;
    for (const it of this.items) {
      const y1 = this.candles.priceToCoordinate(it.high);
      const y2 = this.candles.priceToCoordinate(it.low);
      let x1 = ts.timeToCoordinate(it.time);
      if (y1 == null || y2 == null || x1 == null) {
        it.node.style.display = 'none';
        it.key = null;
        continue;
      }
      x1 = Math.max(0, x1);
      const x2 = it.widthBars ? Math.min(rightEdge, x1 + it.widthBars * spacing) : rightEdge;
      const key = `${x1}|${x2}|${y1}|${y2}`;
      if (it.key === key) continue;
      it.key = key;
      const s = it.node.style;
      s.display = x2 > x1 ? 'block' : 'none';
      s.left = x1 + 'px';
      s.top = Math.min(y1, y2) + 'px';
      s.width = Math.max(0, x2 - x1) + 'px';
      s.height = Math.max(2, Math.abs(y2 - y1)) + 'px';
    }
  }
}

