/**
 * charts.js —— 零依赖 SVG 图表库
 *
 * 所有图表均为纯 SVG 字符串生成，不引入 ECharts / Chart.js 等 CDN，
 * 保证程序完全离线可用。图表宽度自适应容器（viewBox + width:100%）。
 */

(function (global) {
  'use strict';

  /** SVG 文本转义，防止聊天内容中的 < > & 破坏结构 */
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** 生成渐变定义 */
  function defs(id, color, opacity) {
    return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="${opacity || 0.35}"/>
      <stop offset="100%" stop-color="${color}" stop-opacity="0.02"/>
    </linearGradient></defs>`;
  }

  /**
   * 环形仪表盘：用于亲密度评分
   * @param {number} value 0-100
   */
  function gauge(value) {
    const v = Math.max(0, Math.min(100, Number(value) || 0));
    const cx = 110, cy = 110, r = 82;
    const circumference = Math.PI * r; // 半圆周长
    const filled = (v / 100) * circumference;
    const color = v >= 80 ? '#d9558a' : v >= 65 ? '#e08a5b' : v >= 50 ? '#5a9bd4' : '#8c9bad';

    return `<svg viewBox="0 0 220 145" class="chart gauge-chart" role="img" aria-label="亲密度 ${v} 分">
      ${defs('gaugeGrad', color, 0.3)}
      <path d="M 28 110 A 82 82 0 0 1 192 110" fill="none" stroke="var(--chart-track)" stroke-width="16" stroke-linecap="round"/>
      <path d="M 28 110 A 82 82 0 0 1 192 110" fill="none" stroke="url(#gaugeGrad)" stroke-width="16" stroke-linecap="round"
        stroke-dasharray="${filled} ${circumference}" style="transition:stroke-dasharray .8s ease"/>
      <text x="110" y="96" text-anchor="middle" class="gauge-value">${v}</text>
      <text x="110" y="118" text-anchor="middle" class="gauge-unit">/ 100</text>
      <text x="28" y="132" text-anchor="middle" class="gauge-label">0</text>
      <text x="192" y="132" text-anchor="middle" class="gauge-label">100</text>
    </svg>`;
  }

  /**
   * 折线图（支持多序列、日期标签、正负零线）
   * @param {Array} series [{name, color, points:[{x,y}]}]
   * @param {Object} opts {height, yMin, yMax, xLabels, zeroLine, area, yFormat}
   */
  function line(series, opts) {
    opts = opts || {};
    const W = 720, H = opts.height || 260;
    const pad = { l: 48, r: 18, t: 18, b: 34 };
    const iw = W - pad.l - pad.r;
    const ih = H - pad.t - pad.b;

    const allPoints = series.flatMap((s) => s.points || []);
    if (!allPoints.length) return emptyChart(H, '暂无数据');

    const xs = allPoints.map((p) => p.x);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    let minY = opts.yMin !== undefined ? opts.yMin : Math.min(...allPoints.map((p) => p.y));
    let maxY = opts.yMax !== undefined ? opts.yMax : Math.max(...allPoints.map((p) => p.y));
    if (minY === maxY) { minY -= 1; maxY += 1; }
    const yPad = (maxY - minY) * 0.12;
    if (opts.yMin === undefined) minY -= yPad;
    if (opts.yMax === undefined) maxY += yPad;

    const sx = (x) => pad.l + ((x - minX) / (maxX - minX || 1)) * iw;
    const sy = (y) => pad.t + ih - ((y - minY) / (maxY - minY || 1)) * ih;

    // 网格与 Y 轴刻度
    let grid = '';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const y = minY + ((maxY - minY) / ticks) * i;
      const py = sy(y);
      const label = opts.yFormat ? opts.yFormat(y) : (Math.abs(y) >= 10 ? Math.round(y) : y.toFixed(1));
      grid += `<line x1="${pad.l}" y1="${py}" x2="${W - pad.r}" y2="${py}" stroke="var(--chart-grid)" stroke-width="1"/>
        <text x="${pad.l - 8}" y="${py + 4}" text-anchor="end" class="axis-label">${esc(label)}</text>`;
    }

    // 零线（情感图用）
    if (opts.zeroLine && minY < 0 && maxY > 0) {
      const zy = sy(0);
      grid += `<line x1="${pad.l}" y1="${zy}" x2="${W - pad.r}" y2="${zy}" stroke="var(--chart-zero)" stroke-width="1.5" stroke-dasharray="5 4"/>`;
    }

    // X 轴标签（最多显示 6 个）
    let xLabels = '';
    const labels = opts.xLabels || [];
    if (labels.length) {
      const step = Math.max(1, Math.ceil(labels.length / 6));
      labels.forEach((lab, i) => {
        if (i % step !== 0 && i !== labels.length - 1) return;
        xLabels += `<text x="${sx(i)}" y="${H - 10}" text-anchor="middle" class="axis-label">${esc(lab)}</text>`;
      });
    }

    let paths = '';
    series.forEach((s, idx) => {
      const pts = (s.points || []).filter((p) => Number.isFinite(p.y));
      if (!pts.length) return;
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
      const color = s.color || ['#d9558a', '#5a9bd4', '#e08a5b'][idx % 3];
      if (opts.area && idx === 0) {
        const areaD = `${d} L${sx(pts[pts.length - 1].x).toFixed(1)},${sy(minY).toFixed(1)} L${sx(pts[0].x).toFixed(1)},${sy(minY).toFixed(1)} Z`;
        paths += `<path d="${areaD}" fill="${color}" opacity="0.10"/>`;
      }
      paths += `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`;
      if (pts.length <= 40) {
        pts.forEach((p) => {
          paths += `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="3" fill="var(--chart-bg)" stroke="${color}" stroke-width="2">
            <title>${esc(p.label || p.y)}</title></circle>`;
        });
      }
    });

    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img">${grid}${xLabels}${paths}${legend(series)}</svg>`;
  }

  /**
   * 柱状图
   * @param {Array} items [{label, value, color}]
   */
  function bar(items, opts) {
    opts = opts || {};
    const W = 720, H = opts.height || 240;
    const pad = { l: 42, r: 16, t: 18, b: 36 };
    const iw = W - pad.l - pad.r;
    const ih = H - pad.t - pad.b;
    if (!items || !items.length) return emptyChart(H, '暂无数据');

    const max = Math.max(...items.map((d) => d.value), 1);
    const slot = iw / items.length;
    const bw = Math.min(slot * 0.72, 42);
    const ticks = 4;
    let grid = '';
    for (let i = 0; i <= ticks; i++) {
      const y = pad.t + ih - (ih / ticks) * i;
      const val = (max / ticks) * i;
      grid += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="var(--chart-grid)"/>
        <text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" class="axis-label">${Math.round(val)}</text>`;
    }

    let bars = '';
    items.forEach((d, i) => {
      const h = (d.value / max) * ih;
      const x = pad.l + slot * i + (slot - bw) / 2;
      const y = pad.t + ih - h;
      const color = d.color || '#d9558a';
      bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="3" fill="${color}" opacity="0.88">
        <title>${esc(d.label)}: ${d.value}</title></rect>`;
      // 标签过密时隔一个显示
      const showLabel = items.length <= 16 || i % 2 === 0;
      if (showLabel) {
        bars += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle" class="axis-label">${esc(d.label)}</text>`;
      }
    });
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img">${grid}${bars}</svg>`;
  }

  /** 环形（饼）图 */
  function donut(items, opts) {
    opts = opts || {};
    const size = 210, cx = size / 2, cy = size / 2;
    const r = 76, thickness = 26;
    const total = items.reduce((s, d) => s + d.value, 0);
    if (!total) return emptyChart(size, '暂无数据');

    let angle = -Math.PI / 2;
    let arcs = '';
    items.forEach((d) => {
      if (!d.value) return;
      const sweep = (d.value / total) * Math.PI * 2;
      const end = angle + sweep;
      const large = sweep > Math.PI ? 1 : 0;
      const x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(end), y2 = cy + r * Math.sin(end);
      const path = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
      arcs += `<path d="${path}" fill="none" stroke="${d.color}" stroke-width="${thickness}" stroke-linecap="butt">
        <title>${esc(d.label)}: ${d.value} (${((d.value / total) * 100).toFixed(1)}%)</title></path>`;
      angle = end;
    });

    const center = opts.center || '';
    const sub = opts.sub || '';
    return `<svg viewBox="0 0 ${size} ${size}" class="chart donut-chart" role="img">${arcs}
      <text x="${cx}" y="${cy - 2}" text-anchor="middle" class="donut-center">${esc(center)}</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" class="donut-sub">${esc(sub)}</text>
    </svg>` + legend(items);
  }

  /** 横向条形图（词频排行） */
  function hbar(items, opts) {
    opts = opts || {};
    if (!items || !items.length) return '<div class="empty">暂无数据</div>';
    // 支持指定满刻度（如百分比图固定 0-100），否则取数据最大值
    const max = opts.max || Math.max(...items.map((d) => d.value), 1);
    const rowH = 28;
    const W = 320, H = items.length * rowH + 8;
    const labelW = opts.labelWidth || 92;
    let rows = '';
    items.forEach((d, i) => {
      const y = i * rowH + 4;
      const width = ((W - labelW - 44) * d.value) / max;
      rows += `<text x="0" y="${y + 16}" class="hbar-label">${esc(d.label)}</text>
        <rect x="${labelW}" y="${y + 4}" width="${W - labelW - 44}" height="16" rx="3" fill="var(--chart-track)"/>
        <rect x="${labelW}" y="${y + 4}" width="${Math.max(2, width).toFixed(1)}" height="16" rx="3" fill="${d.color || '#d9558a'}" opacity="0.85">
          <title>${esc(d.label)}: ${d.value}</title></rect>
        <text x="${W - 2}" y="${y + 16}" text-anchor="end" class="hbar-value">${esc(d.display != null ? d.display : d.value)}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" class="chart hbar-chart" role="img">${rows}</svg>`;
  }

  /**
   * 热力图：7 行（周）× 24 列（小时）
   * @param {Array<Array<number>>} matrix
   */
  function heatmap(matrix) {
    if (!matrix || !matrix.length) return '<div class="empty">暂无数据</div>';
    const cell = 22, gap = 3;
    const left = 40, top = 24;
    const W = left + 24 * (cell + gap) + 10;
    const H = top + 7 * (cell + gap) + 10;
    const max = Math.max(...matrix.flat(), 1);
    const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
    let cells = '';

    for (let d = 0; d < 7; d++) {
      for (let h = 0; h < 24; h++) {
        const v = (matrix[d] && matrix[d][h]) || 0;
        const intensity = v / max;
        // 低值透明度渐增，高值转向主色
        const opacity = v === 0 ? 1 : 0.18 + intensity * 0.82;
        const fill = v === 0 ? 'var(--chart-track)' : `rgba(217, 85, 138, ${opacity.toFixed(2)})`;
        cells += `<rect x="${left + h * (cell + gap)}" y="${top + d * (cell + gap)}" width="${cell}" height="${cell}" rx="3" fill="${fill}">
          <title>周${dayNames[d]} ${String(h).padStart(2, '0')}:00 — ${v} 条</title></rect>`;
      }
    }

    let hourLabels = '';
    for (let h = 0; h < 24; h += 3) {
      hourLabels += `<text x="${left + h * (cell + gap) + cell / 2}" y="${top - 7}" text-anchor="middle" class="axis-label">${h}</text>`;
    }
    let dayLabels = '';
    for (let d = 0; d < 7; d++) {
      dayLabels += `<text x="${left - 8}" y="${top + d * (cell + gap) + cell / 2 + 3}" text-anchor="end" class="axis-label">周${dayNames[d]}</text>`;
    }

    return `<svg viewBox="0 0 ${W} ${H}" class="chart heatmap-chart" role="img">${hourLabels}${dayLabels}${cells}</svg>
      <div class="heatmap-legend"><span>少</span><i></i><i></i><i></i><i></i><i></i><span>多</span></div>`;
  }

  /** 图例 */
  function legend(items) {
    if (!items || items.length < 2) return '';
    return `<div class="chart-legend">${items.map((d) =>
      `<span><i style="background:${d.color}"></i>${esc(d.label)}</span>`
    ).join('')}</div>`;
  }

  /** 空图表占位 */
  function emptyChart(height, message) {
    return `<div class="empty" style="min-height:${height}px">${esc(message || '暂无数据')}</div>`;
  }

  global.Charts = { gauge, line, bar, donut, hbar, heatmap, legend, esc };
})(window);
