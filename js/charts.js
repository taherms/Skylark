/* ==========================================================================
   Skylark Weather — tiny chart renderer
   Hand-rolled canvas line/bar charts. No dependency, so the whole app stays
   installable and works offline once the shell is cached.
   ========================================================================== */

const Charts = (() => {
  const PAD_L = 30, PAD_R = 8;
  let raf = null;
  let last = null;       // { canvas, config } from the latest render()
  let lastLayout = null; // scale + geometry of the last drawn frame
  let hoverIdx = null;

  // Missing readings arrive as null (or occasionally NaN). They must render
  // as gaps, never as zeros: a null temperature is not a 0° dip.
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  function niceScale(min, max, padFrac = 0.18) {
    if (min === max) { min -= 1; max += 1; }
    const span = max - min;
    const pad = span * padFrac;
    return { min: min - pad, max: max + pad };
  }

  function drawGrid(ctx, W, H, padL, padR, padT, padB, yMin, yMax, yFormat, gridColor, textColor) {
    const rows = 3;
    ctx.save();
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = '11px Inter, sans-serif';
    ctx.fillStyle = textColor;
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= rows; i++) {
      const t = i / rows;
      const y = padT + t * (H - padT - padB);
      ctx.globalAlpha = i === rows ? 0.3 : 0.16;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      const val = yMax - t * (yMax - yMin);
      ctx.globalAlpha = 0.7;
      ctx.fillText(yFormat(val), 2, y);
    }
    ctx.restore();
  }

  function drawXLabels(ctx, labels, H, padL, padR, padB, step, textColor) {
    ctx.save();
    ctx.fillStyle = textColor;
    ctx.globalAlpha = 0.7;
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'center';
    const innerW = ctx.canvas.clientWidth - padL - padR;
    const n = labels.length;
    for (let i = 0; i < n; i += step) {
      const x = padL + (innerW * i) / (n - 1);
      ctx.fillText(labels[i], x, H - padB + 14);
    }
    ctx.restore();
  }

  function xAt(i, n, padL, innerW) { return padL + (innerW * i) / Math.max(1, n - 1); }
  function yAt(v, yMin, yMax, padT, innerH) { return padT + (1 - (v - yMin) / (yMax - yMin)) * innerH; }

  function renderLine(ctx, opts) {
    const { W, H, labels, series, nowIndex, progress } = opts;
    const padL = PAD_L, padR = PAD_R, padT = 14, padB = 22;
    const innerW = W - padL - padR, innerH = H - padT - padB;

    let yMin = Infinity, yMax = -Infinity;
    series.forEach((s) => s.data.forEach((v) => { if (!isNum(v)) return; if (v < yMin) yMin = v; if (v > yMax) yMax = v; }));
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) { yMin = 0; yMax = 1; } // every reading missing
    const scale = niceScale(yMin, yMax);

    drawGrid(ctx, W, H, padL, padR, padT, padB, scale.min, scale.max, opts.yFormat, opts.gridColor, opts.textColor);

    const n = labels.length;
    const visibleN = Math.max(2, Math.round(n * progress));

    series.forEach((s) => {
      // Split into contiguous runs of real readings; gaps stay gaps.
      const segments = [];
      let seg = null;
      for (let i = 0; i < visibleN; i++) {
        if (isNum(s.data[i])) { if (!seg) { seg = []; segments.push(seg); } seg.push(i); }
        else seg = null;
      }

      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2.6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      segments.forEach((pts) => {
        if (pts.length === 1) {
          // An isolated reading between gaps: show it as a dot.
          ctx.beginPath();
          ctx.arc(xAt(pts[0], n, padL, innerW), yAt(s.data[pts[0]], scale.min, scale.max, padT, innerH), 2.4, 0, Math.PI * 2);
          ctx.fillStyle = s.color;
          ctx.fill();
          return;
        }
        ctx.beginPath();
        pts.forEach((i, k) => {
          const x = xAt(i, n, padL, innerW);
          const y = yAt(s.data[i], scale.min, scale.max, padT, innerH);
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();

        // soft fill under the primary (first) series, per segment
        if (s === series[0]) {
          const grad = ctx.createLinearGradient(0, padT, 0, H - padB);
          grad.addColorStop(0, s.color + '55');
          grad.addColorStop(1, s.color + '02');
          ctx.lineTo(xAt(pts[pts.length - 1], n, padL, innerW), H - padB);
          ctx.lineTo(xAt(pts[0], n, padL, innerW), H - padB);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
        }
      });
      ctx.restore();
    });

    // "now" marker
    if (nowIndex != null && nowIndex < visibleN) {
      const x = xAt(nowIndex, n, padL, innerW);
      ctx.save();
      ctx.strokeStyle = opts.textColor;
      ctx.globalAlpha = 0.35;
      ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, H - padB); ctx.stroke();
      ctx.restore();
      series.forEach((s) => {
        if (!isNum(s.data[nowIndex])) return;
        const y = yAt(s.data[nowIndex], scale.min, scale.max, padT, innerH);
        ctx.save();
        ctx.fillStyle = s.color;
        ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      });
    }

    drawSelection(ctx, opts, n, padL, padR, padT, padB, innerW, innerH, scale.min, scale.max, visibleN);

    drawXLabels(ctx, labels, H, padL, padR, padB, Math.max(1, Math.round(n / 6)), opts.textColor);
  }

  // Stacked bars (precipitation: blue rain chance under white snow chance).
  // A stack total is null when no stacked series has a reading at that
  // index, so the bar leaves a gap like a missing single-series value.
  function isStacked(series) { return series.some((s) => s.stack); }
  function stackTotalAt(series, i) {
    let total = 0, any = false;
    series.forEach((s) => { if (s.stack && isNum(s.data[i])) { total += s.data[i]; any = true; } });
    return any ? total : null;
  }

  function renderBar(ctx, opts) {
    const { W, H, labels, series, nowIndex, progress } = opts;
    const padL = PAD_L, padR = PAD_R, padT = 14, padB = 22;
    const innerW = W - padL - padR, innerH = H - padT - padB;
    const s = series[0];
    const stacked = isStacked(series);
    const n = labels.length;

    const nums = stacked
      ? Array.from({ length: n }, (_, i) => stackTotalAt(series, i)).filter(isNum)
      : s.data.filter(isNum);
    let yMax = Math.max(...nums, opts.minYMax || 1);
    let yMin = Math.min(0, ...nums);
    const scale = niceScale(yMin, yMax, 0.15);
    scale.min = yMin >= 0 ? 0 : Math.min(scale.min, 0);

    drawGrid(ctx, W, H, padL, padR, padT, padB, scale.min, scale.max, opts.yFormat, opts.gridColor, opts.textColor);

    const barW = (innerW / n) * 0.55;
    const zeroY = yAt(0, scale.min, scale.max, padT, innerH);
    const visibleN = Math.max(1, Math.round(n * progress));

    for (let i = 0; i < visibleN; i++) {
      const x = xAt(i, n, padL, innerW);
      if (stacked) {
        const total = stackTotalAt(series, i);
        if (total == null) continue; // no readings: leave a gap
        const segments = series.filter((seg) => seg.stack && isNum(seg.data[i]) && seg.data[i] > 0);
        ctx.save();
        if (!segments.length) {
          // All chances are 0: keep the tiny baseline tick the single-series
          // chart drew, in the first stacked series' colour.
          const first = series.find((seg) => seg.stack);
          ctx.fillStyle = (first.barColors && first.barColors[i]) || first.color;
          roundRect(ctx, x - barW / 2, zeroY - 2, barW, 2, 1);
          ctx.fill();
        } else {
          let base = 0;
          segments.forEach((seg, segIndex) => {
            const yTop = yAt(base + seg.data[i], scale.min, scale.max, padT, innerH);
            const yBase = yAt(base, scale.min, scale.max, padT, innerH);
            ctx.fillStyle = (seg.barColors && seg.barColors[i]) || seg.color;
            if (segIndex === segments.length - 1) {
              const h = Math.max(2, yBase - yTop);
              roundRect(ctx, x - barW / 2, yTop, barW, h, Math.min(4, barW / 2, h / 2));
              ctx.fill();
            } else {
              ctx.fillRect(x - barW / 2, yTop, barW, yBase - yTop);
            }
            base += seg.data[i];
          });
        }
        if (nowIndex === i) {
          const y = yAt(total, scale.min, scale.max, padT, innerH);
          const top = Math.min(y, zeroY), h = Math.max(2, Math.abs(zeroY - y));
          ctx.strokeStyle = 'rgba(255,255,255,0.85)';
          ctx.lineWidth = 1.5;
          roundRect(ctx, x - barW / 2, top, barW, h, Math.min(4, barW / 2, h / 2));
          ctx.stroke();
        }
        ctx.restore();
        continue;
      }
      if (!isNum(s.data[i])) continue; // missing reading: leave a gap, not a zero bar
      const y = yAt(s.data[i], scale.min, scale.max, padT, innerH);
      ctx.save();
      ctx.fillStyle = (s.barColors && s.barColors[i]) || s.color;
      const top = Math.min(y, zeroY), h = Math.max(2, Math.abs(zeroY - y));
      const r = Math.min(4, barW / 2, h / 2);
      roundRect(ctx, x - barW / 2, top, barW, h, r);
      ctx.fill();
      if (nowIndex === i) {
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.5;
        roundRect(ctx, x - barW / 2, top, barW, h, r);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawSelection(ctx, opts, n, padL, padR, padT, padB, innerW, innerH, scale.min, scale.max, visibleN);

    drawXLabels(ctx, labels, H, padL, padR, padB, Math.max(1, Math.round(n / 6)), opts.textColor);
  }

  // Selected hour (dashed) and pointer hover (solid) share one marker style:
  // a vertical rule plus a dot on every line, or an outline around the bar.
  function drawSelection(ctx, opts, n, padL, padR, padT, padB, innerW, innerH, yMin, yMax, visibleN) {
    drawMarker(ctx, opts, opts.selectedIndex, true, n, padL, padT, padB, innerW, innerH, yMin, yMax, visibleN);
    if (opts.hoverIndex !== opts.selectedIndex) {
      drawMarker(ctx, opts, opts.hoverIndex, false, n, padL, padT, padB, innerW, innerH, yMin, yMax, visibleN);
    }
    lastLayout = { n, padL, padT, innerW, innerH, yMin, yMax };
  }

  function drawMarker(ctx, opts, i, dashed, n, padL, padT, padB, innerW, innerH, yMin, yMax, visibleN) {
    if (!Number.isInteger(i) || i < 0 || i >= visibleN) return;
    const x = xAt(i, n, padL, innerW);
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = dashed ? 1 : 0.6;
    if (dashed) ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, opts.H - padB); ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    if (opts.type === 'bar') {
      const value = isStacked(opts.series) ? stackTotalAt(opts.series, i) : opts.series[0].data[i];
      if (!isNum(value)) { ctx.restore(); return; }
      const barW = (innerW / n) * 0.55;
      const y = yAt(value, yMin, yMax, padT, innerH);
      const zeroY = yAt(0, yMin, yMax, padT, innerH);
      const h = Math.max(2, Math.abs(zeroY - y)) + 4;
      roundRect(ctx, x - barW / 2 - 2, Math.min(y, zeroY) - 2, barW + 4, h, Math.min(4, h / 2));
      ctx.stroke();
    } else {
      opts.series.forEach((s) => {
        if (!isNum(s.data[i])) return;
        const y = yAt(s.data[i], yMin, yMax, padT, innerH);
        ctx.beginPath(); ctx.arc(x, y, dashed ? 5 : 4.5, 0, Math.PI * 2);
        ctx.fillStyle = s.color; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.stroke();
      });
    }
    ctx.restore();
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawFrame(canvas, config, progress, hoverIndex) {
    const ctx = canvas.getContext('2d');
    const W = canvas.clientWidth, H = canvas.clientHeight;
    ctx.clearRect(0, 0, W, H);
    const opts = { W, H, progress, hoverIndex, ...config };
    if (config.type === 'bar') renderBar(ctx, opts); else renderLine(ctx, opts);
  }

  function render(canvas, config, { animate = true } = {}) {
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = canvas.clientWidth, H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    last = { canvas, config };

    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (raf) cancelAnimationFrame(raf);
    raf = null;

    const duration = reduceMotion || !animate ? 0 : 520;
    if (duration === 0) { drawFrame(canvas, config, 1, hoverIdx); return; }
    const start = performance.now();

    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      drawFrame(canvas, config, 1 - Math.pow(1 - t, 3), null);
      raf = t < 1 ? requestAnimationFrame(step) : null;
      if (!raf && hoverIdx != null) drawFrame(canvas, config, 1, hoverIdx);
    };
    raf = requestAnimationFrame(step);
  }

  // Redraw the finished chart with a hover marker at `index` (null clears it).
  // Returns the marker's anchor point in CSS pixels so a tooltip can sit on it.
  function hover(index) {
    hoverIdx = index;
    if (!last) return null;
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    drawFrame(last.canvas, last.config, 1, index);
    if (index == null || !lastLayout) return null;
    const { n, padL, padT, innerW, innerH, yMin, yMax } = lastLayout;
    const top = last.config.type === 'bar' && isStacked(last.config.series)
      ? stackTotalAt(last.config.series, index)
      : Math.max(...last.config.series.map((s) => s.data[index]).filter((v) => v != null));
    return { x: xAt(index, n, padL, innerW), y: yAt(Number.isFinite(top) ? top : yMin, yMin, yMax, padT, innerH) };
  }

  // Nearest data index under a pointer's clientX, using the same padding as the drawing code.
  function indexAt(canvas, clientX, n) {
    const rect = canvas.getBoundingClientRect();
    const innerW = Math.max(rect.width - PAD_L - PAD_R, 1);
    return Math.max(0, Math.min(n - 1, Math.round(((clientX - rect.left - PAD_L) / innerW) * (n - 1))));
  }

  return { render, hover, indexAt };
})();
