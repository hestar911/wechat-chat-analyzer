/**
 * app.js —— 桌面端界面逻辑
 *
 * 职责：
 *   1. 文件拖拽 / 选择 / 粘贴导入，自动识别文本编码（UTF-8 / GBK）
 *   2. 调用本地解析与分析接口，管理应用状态
 *   3. 渲染六个分析视图（总览 / 互动模式 / 情绪趋势 / 时间习惯 / 深度洞察 / 综合报告）
 *   4. 生成并导出独立的 HTML 分析报告
 *
 * 隐私：所有文件读取均在浏览器内完成，仅发送给 127.0.0.1 的本地服务。
 */

(function () {
  'use strict';

  const C = window.Charts;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  /** 应用状态 */
  const state = {
    parsed: null,     // { format, stats, messages }
    analysis: null,   // 分析结果
    activeTab: 'overview'
  };

  /** 双人配色 */
  const PERSON_COLORS = ['#d9558a', '#5a9bd4', '#e08a5b', '#38a169'];

  // ==========================================================================
  // 通用工具
  // ==========================================================================

  /** 显示底部提示条 */
  let toastTimer = null;
  function toast(message, type) {
    const el = $('#toast');
    el.textContent = message;
    el.className = 'toast' + (type ? ' ' + type : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  /** 切换界面状态：empty / loading / result */
  function showView(name) {
    $('#empty-state').hidden = name !== 'empty';
    $('#loading-state').hidden = name !== 'loading';
    $('#result-state').hidden = name !== 'result';
  }

  function setLoading(title, desc) {
    showView('loading');
    $('#loading-title').textContent = title || '正在处理…';
    $('#loading-desc').textContent = desc || '全部计算在本机完成，请稍候';
  }

  /** POST JSON 到本地服务 */
  async function postJSON(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  /** GET JSON 到本地服务 */
  async function getJSON(url) {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  /** 数字千分位 */
  function fmtNumber(n) {
    return Number(n || 0).toLocaleString('zh-CN');
  }

  /** 安全百分比（部分 / 总数），保留 1 位小数，总数为 0 时返回 0 */
  function percent(part, total) {
    if (!total) return 0;
    return Math.round((part / total) * 1000) / 10;
  }

  /** 安全取日期范围文本 */
  function rangeText(range) {
    if (!range) return '未识别到时间';
    return `${range.start} ~ ${range.end}`;
  }

  /** 转义 HTML（用于插入聊天内容） */
  function esc(value) {
    return C.esc(value);
  }

  // ==========================================================================
  // 文件读取：自动编码识别
  // ==========================================================================

  /**
   * 以 ArrayBuffer 读取文件，优先按 UTF-8 解码；
   * 若替换字符过多则回退到 GBK，兼顾国内常见导出编码。
   */
  async function readTextFile(file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // 统计 UTF-8 替换字符（U+FFFD）比例
    const utf8 = new TextDecoder('utf-8').decode(bytes);
    const replacementRatio = (utf8.match(/\uFFFD/g) || []).length / Math.max(1, utf8.length);

    if (replacementRatio > 0.002) {
      try {
        const gbk = new TextDecoder('gbk').decode(bytes);
        return { content: gbk, isBase64: false };
      } catch (_) {
        return { content: utf8, isBase64: false };
      }
    }
    return { content: utf8, isBase64: false };
  }

  /** XLSX 文件以 base64 传输（服务端按 Buffer 解析） */
  async function readBinaryFile(file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return { content: btoa(binary), isBase64: true };
  }

  /** 根据扩展名选择读取方式 */
  async function readFile(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) {
      return readBinaryFile(file);
    }
    return readTextFile(file);
  }

  // ==========================================================================
  // 导入流程
  // ==========================================================================

  /** 处理文件列表（取第一个可识别文件） */
  async function handleFiles(files) {
    if (!files || !files.length) return;
    const file = files[0];
    setLoading('正在解析聊天记录…', `文件：${file.name} · 全部计算在本机完成`);
    try {
      const content = await readFile(file);
      const data = await postJSON('/api/analyze-file', {
        filename: file.name,
        content: content.content,
        isBase64: content.isBase64
      });
      applyResult(data, file.name);
    } catch (err) {
      showView(state.analysis ? 'result' : 'empty');
      toast(err.message || '导入失败', 'error');
    }
  }

  /** 处理粘贴内容 */
  async function handlePaste() {
    const text = $('#paste-text').value.trim();
    if (!text) {
      toast('请先粘贴聊天内容', 'error');
      return;
    }
    setLoading('正在解析粘贴内容…');
    try {
      const data = await postJSON('/api/analyze-file', {
        filename: 'pasted_chat.txt',
        content: text,
        isBase64: false
      });
      applyResult(data, '粘贴内容');
    } catch (err) {
      showView(state.analysis ? 'result' : 'empty');
      toast(err.message || '解析失败', 'error');
    }
  }

  /** 加载演示数据 */
  async function loadDemo() {
    setLoading('正在生成演示数据…', '约 4 个月的双人对话，用于体验全部分析功能');
    try {
      const res = await fetch('/api/demo');
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || '演示数据生成失败');
      applyResult(data, '内置演示数据');
      toast('已加载演示数据', 'success');
    } catch (err) {
      showView(state.analysis ? 'result' : 'empty');
      toast(err.message || '加载失败', 'error');
    }
  }

  /** 应用分析结果到界面 */
  function applyResult(data, sourceName) {
    state.parsed = { format: data.format, stats: data.stats, messages: data.messages };
    state.analysis = data.analysis;
    // 允许 URL 参数指定初始面板，否则默认总览
    state.activeTab = new URLSearchParams(window.location.search).get('tab') || 'overview';
    if (state.analysis && state.analysis.error) {
      showView('empty');
      toast(state.analysis.error, 'error');
      return;
    }
    renderSourceInfo(sourceName);
    renderTab();
    showView('result');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /** 更新左侧数据源信息 */
  function renderSourceInfo(sourceName) {
    const panel = $('#source-panel');
    panel.hidden = false;
    const p = state.parsed;
    const a = state.analysis;
    const formatName = { txt: 'TXT 文本', csv: 'CSV 表格', html: 'HTML 存档', xlsx: 'Excel 工作簿', json: 'JSON 数据', demo: '演示数据', wechat: '微信一键提取' }[p.format] || p.format;
    $('#source-info').innerHTML = `
      <div class="row"><span>来源</span><b title="${esc(sourceName)}">${esc(sourceName.slice(0, 18))}</b></div>
      <div class="row"><span>格式</span><b><span class="format-pill">${esc(formatName)}</span></b></div>
      <div class="row"><span>消息数</span><b>${fmtNumber(p.stats.total)}</b></div>
      <div class="row"><span>参与者</span><b>${esc((p.stats.senders || []).slice(0, 3).join('、'))}</b></div>
      <div class="row"><span>时间跨度</span><b>${a && a.overview ? esc(rangeText(a.overview.timeRange)) : '—'}</b></div>
    `;
  }

  /** 清除数据 */
  function resetData() {
    state.parsed = null;
    state.analysis = null;
    state.activeTab = 'overview';
    $('#source-panel').hidden = true;
    $('#paste-text').value = '';
    showView('empty');
  }

  // ==========================================================================
  // 视图渲染入口
  // ==========================================================================

  function renderTab() {
    const a = state.analysis;
    if (!a) return;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.activeTab));
    const renderers = {
      overview: renderOverview,
      interaction: renderInteraction,
      sentiment: renderSentiment,
      temporal: renderTemporal,
      deep: renderDeepDive,
      trends: renderTrends,
      report: renderReport
    };
    $('#tab-content').innerHTML = (renderers[state.activeTab] || renderOverview)(a);
  }

  // --------------------------------------------------------------------------
  // 1. 总览
  // --------------------------------------------------------------------------

  function renderOverview(a) {
    const o = a.overview;
    const it = a.intimacy;
    const sentiment = a.sentiment;

    const componentRows = it.components.map((c) => `
      <div class="component-row">
        <span class="name">${esc(c.name)}</span>
        <span class="track"><span class="fill" style="width:${Math.max(0, Math.min(100, c.score))}%"></span></span>
        <span class="num">${Math.round(c.score)}</span>
      </div>`).join('');

    const distItems = [
      { label: '正面', value: sentiment.distribution.positive, color: '#38a169' },
      { label: '中性', value: sentiment.distribution.neutral, color: '#a0aab8' },
      { label: '负面', value: sentiment.distribution.negative, color: '#e05353' }
    ];

    const personItems = a.interaction.participants.map((p, i) => ({
      label: p.name, value: p.messageCount, color: PERSON_COLORS[i % PERSON_COLORS.length],
      display: p.messageRatio + '%'
    }));

    // ---- 关系判定卡：先说清这是什么关系，再谈其他 ----
    const rel = a.relationship;
    const relCard = rel ? `
      <section class="card rel-card">
        <div class="rel-head">
          <div class="rel-badge">${esc(rel.label)}</div>
          <div class="rel-meta">
            <div class="rel-conf">判定置信度 <b>${rel.confidence}%</b><span class="rel-hint"> · ${esc(rel.hint)}</span></div>
            <div class="rel-caveats">${rel.caveats.map((c) => '⚠️ ' + esc(c)).join('<br>')}</div>
          </div>
        </div>
        <div class="rel-evidence">
          <div class="rel-col">
            <div class="rel-col-title">支持证据</div>
            ${rel.evidence.positive.length ? `<ul>${rel.evidence.positive.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : '<div class="empty">信号不足</div>'}
          </div>
          <div class="rel-col">
            <div class="rel-col-title">反证 / 竞争特征</div>
            ${rel.evidence.negative.length ? `<ul>${rel.evidence.negative.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : '<div class="empty">无明显反证</div>'}
          </div>
        </div>
        <div class="rel-scores">${rel.scores.map((s) => `<span class="rel-score${s.type === rel.type ? ' on' : ''}">${esc({ couple: '情侣', ambiguous: '暧昧期', close_friends: '密友', friends: '朋友', colleagues: '同事 / 同学', family: '家人' }[s.type])} ${s.score}</span>`).join('')}</div>
      </section>` : '';

    return `
      ${relCard}
      <div class="card-grid grid-12-8" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">${esc(it.title || '关系亲密度')}</h3>
          <p class="card-sub">综合互动平衡、回应速度、情绪、连续性与情感表达五个维度${rel ? '（措辞已按「' + esc(rel.label) + '」关系调整）' : ''}</p>
          <div class="intimacy-box">
            <div style="width:220px;flex:0 0 220px">${C.gauge(it.score)}</div>
            <div class="intimacy-meta">
              <div class="intimacy-level">${esc(it.level)}</div>
              <div class="intimacy-desc">基于 ${fmtNumber(o.totalMessages)} 条消息的综合评估</div>
              ${componentRows}
            </div>
          </div>
        </section>

        <section class="card">
          <h3 class="card-title">数据概览</h3>
          <p class="card-sub">本次分析覆盖的基本信息</p>
          <div class="metric-row" style="display:grid;grid-template-columns:1fr 1fr">
            <div class="metric accent"><div class="label">消息总数</div><div class="value">${fmtNumber(o.totalMessages)}</div><div class="hint">文本 ${fmtNumber(o.textMessages)}</div></div>
            <div class="metric blue"><div class="label">参与人数</div><div class="value">${o.participantCount}</div><div class="hint">${esc(o.participants.slice(0, 2).join(' / '))}</div></div>
            <div class="metric"><div class="label">活跃天数</div><div class="value">${o.activeDays}</div><div class="hint">有聊天记录的天数</div></div>
            <div class="metric"><div class="label">时间跨度</div><div class="value" style="font-size:14px;padding-top:8px">${esc(o.timeRange ? o.timeRange.start : '—')}<br>${esc(o.timeRange ? o.timeRange.end : '')}</div></div>
          </div>
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">核心洞察</h3>
          <p class="card-sub">从数据中自动提炼的关键发现</p>
          <ul class="insight-list">${a.insights.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
        </section>
        <section class="card">
          <h3 class="card-title">情绪与消息分布</h3>
          <p class="card-sub">整体情绪倾向与双方消息量对比</p>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <div style="width:200px;flex:0 0 200px">${C.donut(distItems, { center: sentiment.distribution.positiveRatio + '%', sub: '正面占比' })}</div>
            <div style="flex:1;min-width:200px">${C.hbar(personItems, { labelWidth: 62 })}</div>
          </div>
        </section>
      </div>`;
  }

  // --------------------------------------------------------------------------
  // 2. 互动模式
  // --------------------------------------------------------------------------

  function renderInteraction(a) {
    const it = a.interaction;
    const people = it.participants;

    const personCards = people.map((p, i) => `
      <div class="person-card">
        <div class="pname"><span class="dot" style="background:${PERSON_COLORS[i % PERSON_COLORS.length]}"></span>${esc(p.name)}</div>
        <div class="stat"><span>消息数</span><b>${fmtNumber(p.messageCount)} 条 (${p.messageRatio}%)</b></div>
        <div class="stat"><span>主动发起</span><b>${p.initiations} 次 (${p.initiationRatio}%)</b></div>
        <div class="stat"><span>中位回复</span><b>${p.medianReplySeconds > 0 ? p.medianReplySeconds + ' 秒' : '—'}</b></div>
        <div class="stat"><span>平均消息长度</span><b>${p.avgLength} 字</b></div>
        <div class="stat"><span>提问次数</span><b>${p.questionCount}</b></div>
        <div class="stat"><span>表情使用</span><b>${p.emojiCount}</b></div>
      </div>`).join('');

    const initItems = people.map((p, i) => ({ label: p.name, value: p.initiations, color: PERSON_COLORS[i % PERSON_COLORS.length] }));

    const bucketChart = people.map((p, i) => {
      const b = p.replyBuckets;
      return {
        title: `${p.name} · 回复耗时分布`,
        html: C.bar([
          { label: '<1分', value: b.under1Min, color: PERSON_COLORS[i % PERSON_COLORS.length] },
          { label: '1-5分', value: b['1to5Min'], color: PERSON_COLORS[i % PERSON_COLORS.length] },
          { label: '5-30分', value: b['5to30Min'], color: PERSON_COLORS[i % PERSON_COLORS.length] },
          { label: '30-120分', value: b['30to120Min'], color: PERSON_COLORS[i % PERSON_COLORS.length] }
        ], { height: 210 })
      };
    });

    return `
      <div class="card-grid grid-3">
        <div class="metric accent"><div class="label">互动平衡度</div><div class="value">${it.balanceScore}</div><div class="hint">越接近 100 越对等</div></div>
        <div class="metric blue"><div class="label">中位回复耗时</div><div class="value" style="font-size:18px;padding-top:6px">${esc(it.overallMedianReplyText)}</div><div class="hint">双方总体平均</div></div>
        <div class="metric"><div class="label">未获回应比例</div><div class="value">${it.unansweredRate}%</div><div class="hint">${it.unansweredCount} 条消息</div></div>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">对话双方对比</h3>
        <p class="card-sub">消息量、主动性、回复速度与表达习惯</p>
        <div class="person-compare">${personCards}</div>
      </section>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">谁更主动</h3>
          <p class="card-sub">共识别 ${it.sessions} 轮对话，统计每轮的发起方</p>
          ${C.bar(initItems, { height: 230 })}
        </section>
        <section class="card">
          <h3 class="card-title">回复耗时分布</h3>
          <p class="card-sub">消息发出后，对方首次回应所花的时间</p>
          <div class="card-grid grid-2">${bucketChart.map((c) => `
            <div><div style="font-size:12px;font-weight:650;margin-bottom:4px">${esc(c.title)}</div>${c.html}</div>
          `).join('')}</div>
        </section>
      </div>`;
  }

  // --------------------------------------------------------------------------
  // 3. 情绪趋势
  // --------------------------------------------------------------------------

  function renderSentiment(a) {
    const s = a.sentiment;
    const daily = s.daily;

    const trendText = s.trend > 0.05 ? '情绪逐步升温 ↗' : s.trend < -0.05 ? '情绪略有回落 ↘' : '情绪整体平稳 →';
    const trendClass = s.trend > 0.05 ? 'green' : s.trend < -0.05 ? 'red' : '';

    const lineSeries = [{
      name: '每日情绪分',
      color: '#d9558a',
      points: daily.map((d, i) => ({ x: i, y: d.score, label: `${d.date}: ${d.score}` }))
    }];

    const distItems = [
      { label: '正面', value: s.distribution.positive, color: '#38a169' },
      { label: '中性', value: s.distribution.neutral, color: '#a0aab8' },
      { label: '负面', value: s.distribution.negative, color: '#e05353' }
    ];

    const hourlyItems = s.hourly.map((h) => ({ label: String(h.hour), value: h.score, color: h.score >= 0 ? '#38a169' : '#e05353' }));

    return `
      <div class="card-grid grid-3">
        <div class="metric green"><div class="label">正面消息占比</div><div class="value">${s.distribution.positiveRatio}%</div><div class="hint">${s.distribution.positive} 条</div></div>
        <div class="metric red"><div class="label">负面消息占比</div><div class="value">${s.distribution.negativeRatio}%</div><div class="hint">${s.distribution.negative} 条</div></div>
        <div class="metric ${trendClass}"><div class="label">情绪走势</div><div class="value" style="font-size:17px;padding-top:6px">${trendText}</div><div class="hint">变化 ${s.trend > 0 ? '+' : ''}${s.trend}</div></div>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">每日情绪曲线</h3>
        <p class="card-sub">正值代表当天整体语气积极，负值代表偏消极；虚线为中性基准</p>
        ${C.line(lineSeries, {
          height: 280, yMin: -1, yMax: 1, zeroLine: true, area: true,
          xLabels: daily.map((d) => d.date.slice(5)),
          yFormat: (v) => v.toFixed(1)
        })}
      </section>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">情绪构成</h3>
          <p class="card-sub">全部文本消息的情感倾向分布</p>
          <div style="display:flex;justify-content:center">${C.donut(distItems, { center: s.distribution.positiveRatio + '%', sub: '正面' })}</div>
        </section>
        <section class="card">
          <h3 class="card-title">各时段情绪</h3>
          <p class="card-sub">不同聊天时段的平均情绪分</p>
          ${C.bar(hourlyItems, { height: 230 })}
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">最温暖的时刻</h3>
          <p class="card-sub">情感得分最高的 5 条消息</p>
          <div class="extreme-list">${s.topPositive.map((m) => `
            <div class="extreme-item"><div>${esc(m.content)}</div><div class="meta">${esc(m.sender)} · ${esc(m.time || '')} · ${m.score}</div></div>
          `).join('') || '<div class="empty">暂无数据</div>'}</div>
        </section>
        <section class="card">
          <h3 class="card-title">需要留意的时刻</h3>
          <p class="card-sub">情感得分最低的 5 条消息</p>
          <div class="extreme-list">${s.topNegative.map((m) => `
            <div class="extreme-item negative"><div>${esc(m.content)}</div><div class="meta">${esc(m.sender)} · ${esc(m.time || '')} · ${m.score}</div></div>
          `).join('') || '<div class="empty">暂无数据</div>'}</div>
        </section>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">双方情绪对比</h3>
        <p class="card-sub">各自的平均情绪分与正负面比例</p>
        <div class="metric-row">${s.bySender.map((p, i) => `
          <div class="metric ${i === 0 ? 'accent' : 'blue'}">
            <div class="label">${esc(p.name)}</div>
            <div class="value">${p.avgScore > 0 ? '+' : ''}${p.avgScore}</div>
            <div class="hint">正面 ${p.positiveRatio}% · 负面 ${p.negativeRatio}%</div>
          </div>
        `).join('')}</div>
      </section>`;
  }

  // --------------------------------------------------------------------------
  // 4. 时间习惯
  // --------------------------------------------------------------------------

  function renderTemporal(a) {
    const t = a.temporal;
    const hourItems = t.hourly.map((h) => ({
      label: String(h.hour), value: h.count,
      color: h.hour === t.peakHour ? '#d9558a' : '#9fb8d0'
    }));
    const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const weekItems = t.weekday.map((w, i) => ({
      label: weekNames[i], value: w.count,
      color: i === t.peakWeekday ? '#d9558a' : '#9fb8d0'
    }));
    const dailySeries = [{
      name: '每日消息数', color: '#5a9bd4',
      points: t.daily.map((d, i) => ({ x: i, y: d.count, label: `${d.date}: ${d.count}` }))
    }];

    return `
      <div class="card-grid grid-3">
        <div class="metric accent"><div class="label">深夜消息占比</div><div class="value">${t.lateNightRatio}%</div><div class="hint">23:00 - 05:00 · ${t.lateNightCount} 条</div></div>
        <div class="metric blue"><div class="label">最长连续聊天</div><div class="value">${t.longestStreak} 天</div><div class="hint">连续有消息的天数</div></div>
        <div class="metric"><div class="label">日均消息</div><div class="value">${t.avgPerActiveDay}</div><div class="hint">活跃日 ${t.activeDays} 天</div></div>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">24 小时活跃分布</h3>
          <p class="card-sub">峰值时段：${String(t.peakHour).padStart(2, '0')}:00</p>
          ${C.bar(hourItems, { height: 240 })}
        </section>
        <section class="card">
          <h3 class="card-title">星期活跃分布</h3>
          <p class="card-sub">最活跃：${weekNames[t.peakWeekday]}</p>
          ${C.bar(weekItems, { height: 240 })}
        </section>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">聊天热力图</h3>
        <p class="card-sub">横轴为小时，纵轴为星期；颜色越深代表该时段消息越多</p>
        ${C.heatmap(t.heatmap)}
      </section>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">每日消息量趋势</h3>
        <p class="card-sub">观察关系热度随时间的变化</p>
        ${C.line(dailySeries, {
          height: 250, area: true,
          xLabels: t.daily.map((d) => d.date.slice(5)),
          yFormat: (v) => Math.round(v)
        })}
      </section>`;
  }

  // --------------------------------------------------------------------------
  // 5. 深度洞察：对话动力学 / 称呼 / 问候 / 情绪事件 / 话题对比 / 健康信号
  // --------------------------------------------------------------------------

  function renderDeepDive(a) {
    const d = a.deepDive;
    if (!d) return '<div class="empty">当前数据不支持深度洞察</div>';

    const personColor = (name) => {
      const idx = a.interaction.participants.findIndex((p) => p.name === name);
      return PERSON_COLORS[idx >= 0 ? idx : 0];
    };

    // ---- 顶部指标条 ----
    const burstLeader = d.bursts.reduce((best, b) => (!best || b.count > best.count ? b : best), null);
    const metrics = `
      <div class="card-grid grid-3" style="margin-bottom:16px">
        <div class="metric accent"><div class="label">对话轮数</div><div class="value">${fmtNumber(d.dynamics.sessions)}</div><div class="hint">间隔超 30 分钟算新一轮</div></div>
        <div class="metric blue"><div class="label">单轮最长冷场</div><div class="value">${d.dynamics.maxSilenceMin >= 60 ? (d.dynamics.maxSilenceMin / 60).toFixed(1) + ' 小时' : d.dynamics.maxSilenceMin + ' 分钟'}</div><div class="hint">一轮对话中的最大沉默</div></div>
        <div class="metric"><div class="label">连发最多</div><div class="value" style="font-size:15px;padding-top:8px">${burstLeader && burstLeader.count ? esc(burstLeader.name) : '—'}</div><div class="hint">${burstLeader && burstLeader.count ? burstLeader.count + ' 次连发 · 单次最多 ' + burstLeader.maxLen + ' 条' : '无连发行为'}</div></div>
      </div>`;

    // ---- 对话开启 / 收尾对比 ----
    const openItems = d.dynamics.opens.map((o) => ({ label: o.name, value: o.count, color: personColor(o.name), display: o.ratio + '%' }));
    const closeItems = d.dynamics.closes.map((o) => ({ label: o.name, value: o.count, color: personColor(o.name), display: o.ratio + '%' }));
    const avgLenItems = d.dynamics.avgLenByInitiator.map((o) => ({ label: o.name, value: o.avgLen, color: personColor(o.name), display: o.avgLen + ' 条/轮' }));

    // ---- 称呼与问候 ----
    const petTags = d.petNames.slice(0, 18).map((p) => {
      const by = Object.entries(p.bySender).map(([n, c]) => `${esc(n)} ${c}`).join(' · ');
      return `<span class="tag key" title="${by}">${esc(p.name)}<b>${p.count}</b></span>`;
    }).join('');
    const greetRows = d.greetings.map((g) => `
      <div class="extreme-item"><div style="font-weight:650">${esc(g.name)}</div>
        <div class="meta">早安 ${g.morning} 次 · 晚安 ${g.night} 次</div>
      </div>`).join('');

    // ---- 吵架日 / 甜蜜日 ----
    const quarrelList = d.quarrelDays.map((day) => `
      <div class="extreme-item negative"><div>${esc(day.date)}</div>
        <div class="meta">${day.total} 条消息 · ${day.neg} 条负面（${Math.round(day.neg / day.total * 100)}%）</div>
      </div>`).join('');
    const sweetList = d.sweetDays.map((day) => `
      <div class="extreme-item"><div>${esc(day.date)}</div>
        <div class="meta">${day.total} 条消息 · ${day.pos} 条正面（${Math.round(day.pos / day.total * 100)}%）</div>
      </div>`).join('');

    // ---- 话题对比 ----
    const topicCols = d.topics.map((t) => `
      <div>
        <div style="font-size:12px;font-weight:650;margin-bottom:6px;color:${personColor(t.name)}">${esc(t.name)} 常聊的话题</div>
        ${t.words.length ? C.hbar(t.words.map((w) => ({ label: w.word, value: w.count, color: personColor(t.name) })), { labelWidth: 76 }) : '<div class="empty">未发现明显专属话题</div>'}
      </div>`).join('');

    // ---- 消息类型分布 ----
    const typeItems = d.typeDistribution.map((t, i) => ({
      label: t.label, value: t.value, display: t.ratio + '%',
      color: ['#d9558a', '#5a9bd4', '#e08a5b', '#38a169', '#9fb8d0', '#c9a45c', '#8c9bad'][i % 7]
    }));
    const hasMedia = d.typeDistribution.some((t) => t.label !== '文字' && t.value > 0);

    // ---- 关系健康信号 ----
    const flagList = (items, icon, cls) => items.length
      ? `<ul class="insight-list">${items.map((f) => `<li class="${cls || ''}">${icon} ${esc(f)}</li>`).join('')}</ul>`
      : '<div class="empty">暂无</div>';

    return `
      ${metrics}

      <div class="card-grid grid-3">
        <section class="card">
          <h3 class="card-title">谁开启对话</h3>
          <p class="card-sub">每轮对话由谁先发出第一条消息</p>
          ${C.hbar(openItems, { labelWidth: 76 })}
        </section>
        <section class="card">
          <h3 class="card-title">谁收尾对话</h3>
          <p class="card-sub">每轮对话的最后一条由谁发出（常收尾的一方更在意「聊完」）</p>
          ${C.hbar(closeItems, { labelWidth: 76 })}
        </section>
        <section class="card">
          <h3 class="card-title">开启后的热度</h3>
          <p class="card-sub">各自开启的话题平均能聊多少条</p>
          ${C.hbar(avgLenItems, { labelWidth: 76 })}
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">称呼与爱称</h3>
          <p class="card-sub">悬停可查看双方各自的使用次数</p>
          <div class="tag-cloud">${petTags || '<div class="empty">未发现明显的爱称使用</div>'}</div>
        </section>
        <section class="card">
          <h3 class="card-title">早晚安仪式感</h3>
          <p class="card-sub">谁在维系「早安 / 晚安」的日常问候</p>
          <div class="extreme-list">${greetRows || '<div class="empty">未识别到早晚安问候</div>'}</div>
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">冲突最集中的日子</h3>
          <p class="card-sub">负面消息占比超过 30% 的日期</p>
          <div class="extreme-list">${quarrelList || '<div class="empty">没有检测到明显冲突日 👍</div>'}</div>
        </section>
        <section class="card">
          <h3 class="card-title">最甜蜜的日子</h3>
          <p class="card-sub">正面消息占比超过 60% 的日期</p>
          <div class="extreme-list">${sweetList || '<div class="empty">暂无符合条件的日期</div>'}</div>
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">话题偏好对比</h3>
          <p class="card-sub">双方各自独有的高频词（几乎只由一方使用）</p>
          <div class="card-grid grid-2" style="gap:14px">${topicCols}</div>
        </section>
        <section class="card">
          <h3 class="card-title">消息类型构成</h3>
          <p class="card-sub">${hasMedia ? '文字之外的图片、语音、表情包等也是关系的重要载体' : '当前数据以文字消息为主，建议用「微信一键提取」获得完整类型'}</p>
          ${C.donut(typeItems, { center: fmtNumber(d.typeDistribution[0] ? d.typeDistribution[0].value : 0), sub: d.typeDistribution[0] ? d.typeDistribution[0].label : '' })}
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">💚 健康信号</h3>
          <p class="card-sub">这段关系里值得珍惜的积极表现</p>
          ${flagList(d.greenFlags, '✅', 'flag-green')}
        </section>
        <section class="card">
          <h3 class="card-title">⚠️ 需要留意</h3>
          <p class="card-sub">可能存在的压力点，供沟通参考</p>
          ${flagList(d.redFlags, '⚠️', 'flag-red')}
        </section>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">深度洞察结论</h3>
        <p class="card-sub">从对话动力学、称呼与话题中提炼的发现</p>
        <ul class="insight-list">${d.insights.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
      </section>`;
  }

  // --------------------------------------------------------------------------
  // 6. 关系趋势：活跃度演变 / 长度演变 / emoji 画像 / 敷衍回复 / 破冰 / 情绪同步
  // --------------------------------------------------------------------------

  function renderTrends(a) {
    const tr = a.trends;
    if (!tr) return '<div class="empty">当前数据不支持趋势分析</div>';
    const personColor = (name) => {
      const idx = a.interaction.participants.findIndex((p) => p.name === name);
      return PERSON_COLORS[idx >= 0 ? idx : 0];
    };

    // ---- 顶部指标条 ----
    const trendText = tr.trend
      ? (tr.trend.direction === 'rising' ? '📈 升温' : tr.trend.direction === 'cooling' ? '📉 降温' : '➖ 平稳')
      : '—';
    const perfunctoryWorst = tr.perfunctory.slice().sort((x, y) => y.rate - x.rate)[0];
    const iceTotal = tr.iceBreakers.reduce((s, x) => s + x.count, 0);
    const comfortAll = tr.moodSync.byResponder.reduce((s, x) => s + x.comfort, 0);
    const metrics = `
      <div class="card-grid grid-4" style="margin-bottom:16px">
        <div class="metric accent"><div class="label">聊天频率</div><div class="value" style="font-size:20px">${trendText}</div><div class="hint">${tr.trend ? '近段较早期 ' + (tr.trend.changePct > 0 ? '+' : '') + tr.trend.changePct + '%' : '数据跨度不足'}</div></div>
        <div class="metric blue"><div class="label">最长沉默</div><div class="value">${tr.topSilences.length ? tr.topSilences[0].days + ' 天' : '—'}</div><div class="hint">${iceTotal ? '共 ' + iceTotal + ' 次超一天沉默' : '无超一天沉默'}</div></div>
        <div class="metric"><div class="label">敷衍回复最多</div><div class="value" style="font-size:15px;padding-top:8px">${perfunctoryWorst && perfunctoryWorst.rate > 0 ? esc(perfunctoryWorst.name) : '—'}</div><div class="hint">${perfunctoryWorst && perfunctoryWorst.rate > 0 ? perfunctoryWorst.rate + '% 为语气词应答' : '无明显敷衍行为'}</div></div>
        <div class="metric"><div class="label">负面后的安抚率</div><div class="value">${tr.moodSync.total >= 5 ? percent(comfortAll, tr.moodSync.total) + '%' : '—'}</div><div class="hint">${tr.moodSync.total} 次可观察的反应</div></div>
      </div>`;

    // ---- 活跃度趋势折线 ----
    const trendCard = tr.trend ? `
      <section class="card">
        <h3 class="card-title">聊天频率演变</h3>
        <p class="card-sub">每${tr.trend.unit}消息量变化 — 判断关系升温还是降温最直接的信号</p>
        ${C.line([{ name: '消息量', color: '#d9558a', points: tr.trend.buckets.map((b, i) => ({ x: i, y: b.value })) }],
          { height: 240, area: true, xLabels: tr.trend.buckets.map((b) => b.label), yFormat: (v) => Math.round(v) })}
        <p class="card-sub">早期均值 ${tr.trend.earlyAvg} 条/${tr.trend.unit} → 近期均值 ${tr.trend.lateAvg} 条/${tr.trend.unit}（${tr.trend.changePct > 0 ? '+' : ''}${tr.trend.changePct}%）</p>
      </section>` : '<section class="card"><h3 class="card-title">聊天频率演变</h3><div class="empty">数据时间跨度不足，无法计算趋势</div></section>';

    // ---- 消息长度演变双折线 ----
    const lengthCard = tr.lengthMonths.length >= 2 ? `
      <section class="card">
        <h3 class="card-title">消息长度演变</h3>
        <p class="card-sub">月度平均字数 — 持续变短可能是表达欲下降的信号</p>
        ${C.line(a.interaction.participants.map((p) => ({
          name: p.name,
          color: PERSON_COLORS[a.interaction.participants.indexOf(p) % PERSON_COLORS.length],
          points: tr.lengthMonths.map((mo, i) => ({ x: i, y: mo.values[p.name] })).filter((pt) => pt.y !== null)
        })), { height: 240, xLabels: tr.lengthMonths.map((mo) => mo.month), yFormat: (v) => Math.round(v) })}
      </section>` : '';

    // ---- emoji 画像 ----
    const emojiCols = tr.emojiProfiles.map((p) => `
      <div>
        <div style="font-size:12px;font-weight:650;margin-bottom:6px;color:${personColor(p.name)}">${esc(p.name)} · 共 ${p.total} 个</div>
        <div class="tag-cloud">${p.top.map((e) => `<span class="tag" title="${e.tone === 'positive' ? '偏正面' : e.tone === 'negative' ? '偏负面' : '中性'}">${e.emoji}<b>${e.count}</b></span>`).join('') || '<div class="empty">很少用 emoji</div>'}</div>
      </div>`).join('');

    // ---- 敷衍回复率 ----
    const perfunctoryItems = tr.perfunctory.map((p) => ({
      label: p.name, value: p.rate, display: p.rate + '% (' + p.count + '/' + p.replies + ')',
      color: personColor(p.name)
    }));

    // ---- 冷战破冰 ----
    const iceItems = tr.iceBreakers.map((x) => ({ label: x.name, value: x.count, color: personColor(x.name) }));
    const silenceList = tr.topSilences.map((s) => `
      <div class="extreme-item"><div>${esc(s.date)} 起</div><div class="meta">沉默 ${s.days} 天 · 由 ${esc(s.breaker)} 先开口</div></div>`).join('');

    // ---- 情绪同步 ----
    const syncRows = tr.moodSync.byResponder.map((r) => `
      <div class="extreme-item"><div style="font-weight:650">${esc(r.name)} 的反应</div>
        <div class="meta">安抚 ${r.comfort} 次 · 跟着激动 ${r.escalate} 次 · 中性回应 ${r.neutral} 次${tr.moodSync.total >= 5 ? ' · 安抚率 ' + r.comfortRate + '%' : ''}</div>
      </div>`).join('');

    // ---- 红包转账 ----
    const moneyCard = tr.money.length ? `
      <section class="card">
        <h3 class="card-title">红包与转账往来</h3>
        <p class="card-sub">次数统计（金额信息不在文本导出范围内）</p>
        ${C.hbar(tr.money.flatMap((x) => [
          { label: x.name + '·红包', value: x.redpacket, color: '#e05353' },
          { label: x.name + '·转账', value: x.transfer, color: '#38a169' }
        ]), { labelWidth: 96 })}
      </section>` : '';

    return `
      ${metrics}

      <div class="card-grid grid-2">
        ${trendCard}
        ${lengthCard || `<section class="card"><h3 class="card-title">消息长度演变</h3><div class="empty">数据跨度不足一个月</div></section>`}
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">emoji 使用画像</h3>
          <p class="card-sub">高频 emoji 是一个人的情绪口头禅（悬停查看情感倾向）</p>
          <div class="card-grid grid-2" style="gap:14px">${emojiCols}</div>
        </section>
        <section class="card">
          <h3 class="card-title">敷衍回复率</h3>
          <p class="card-sub">「嗯 / 哦 / 哈哈」式语气词应答占自己全部回复的比例</p>
          ${C.hbar(perfunctoryItems, { labelWidth: 76, max: 100 })}
        </section>
      </div>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">冷战与破冰</h3>
          <p class="card-sub">超过 24 小时无消息后，谁先主动开口</p>
          ${iceTotal ? C.hbar(iceItems, { labelWidth: 76 }) : '<div class="empty">没有出现过超过一天的沉默 👍</div>'}
          ${silenceList ? `<div class="extreme-list" style="margin-top:10px">${silenceList}</div>` : ''}
        </section>
        <section class="card">
          <h3 class="card-title">情绪同步性</h3>
          <p class="card-sub">一方出现负面情绪后，另一方的反应是安抚还是跟着激动</p>
          <div class="extreme-list">${syncRows || '<div class="empty">未观察到可分析的负面→回应序列</div>'}</div>
        </section>
      </div>

      ${moneyCard ? `<div class="card-grid grid-1" style="margin-top:16px">${moneyCard}</div>` : ''}

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">趋势洞察</h3>
        <p class="card-sub">从时间演化与回应质量中提炼的发现</p>
        <ul class="insight-list">${tr.insights.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
      </section>`;
  }

  // --------------------------------------------------------------------------
  // 7. 综合报告
  // --------------------------------------------------------------------------

  function renderReport(a) {
    const k = a.keywords;

    const wordItems = k.topWords.slice(0, 15).map((w, i) => ({
      label: w.word, value: w.count,
      color: ['#d9558a', '#e08a5b', '#5a9bd4', '#38a169'][i % 4]
    }));

    // AI 解读卡片：异步拉取配置状态填充（渲染后 0ms 调度）
    const aiCard = `
      <section class="card" style="margin-top:16px">
        <h3 class="card-title">🤖 AI 解读</h3>
        <p class="card-sub">调用免费大模型生成自然语言解读 · 只发送聚合统计数据，不发送聊天原文 · 密钥仅存本机 config/ai.json</p>
        <div id="ai-status" class="ai-status">正在检查 AI 配置…</div>
        <div id="ai-config" class="ai-config" hidden>
          <div class="ai-row">
            <select id="ai-provider" class="ai-input"></select>
            <a id="ai-key-url" class="ai-link" href="#" target="_blank" rel="noreferrer">免费获取 API Key ↗</a>
          </div>
          <div class="ai-row">
            <input id="ai-key-input" type="password" class="ai-input" placeholder="粘贴 API Key（只保存在你本机）" autocomplete="off">
            <button id="btn-ai-save" class="btn btn-secondary">保存密钥</button>
          </div>
        </div>
        <div class="ai-actions">
          <button id="btn-ai-run" class="btn btn-primary">生成 AI 解读</button>
          <button id="btn-ai-toggle" class="btn btn-secondary" hidden>修改配置</button>
        </div>
        <div id="ai-result" class="ai-result" hidden></div>
      </section>`;

    // 卡片已随 HTML 渲染，稍后在 refreshAICard 中异步填充配置状态并绑定按钮
    setTimeout(() => refreshAICard(a), 0);

    const stageRows = a.stages.map((s) => `
      <div class="stage-item">
        <div class="stage-num">${s.index}</div>
        <div class="stage-info">
          <div class="label">${esc(s.label)}</div>
          <div class="meta">${esc(s.startDate)} ~ ${esc(s.endDate)} · ${s.messageCount} 条 · 情绪 ${s.avgSentiment > 0 ? '+' : ''}${s.avgSentiment}</div>
          <div class="counts">${Object.entries(s.senderCounts).map(([n, c]) => `${esc(n)} ${c} 条`).join(' · ')}</div>
        </div>
      </div>`).join('');

    return `
      ${aiCard}

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">关系阶段划分</h3>
        <p class="card-sub">按时间均分为四段，结合消息密度与情绪命名</p>
        <div class="stage-list">${stageRows || '<div class="empty">数据时间跨度太短，无法划分阶段</div>'}</div>
      </section>

      <div class="card-grid grid-2" style="margin-top:16px">
        <section class="card">
          <h3 class="card-title">高频词 TOP 15</h3>
          <p class="card-sub">自动过滤停用词后的常见表达</p>
          ${C.hbar(wordItems)}
        </section>
        <section class="card">
          <h3 class="card-title">关键情感表达</h3>
          <p class="card-sub">亲密关系相关短语出现次数</p>
          <div class="tag-cloud">${k.keyPhrases.slice(0, 24).map((p) => `
            <span class="tag key">${esc(p.word)}<b>${p.count}</b></span>
          `).join('') || '<div class="empty">未发现明显关键表达</div>'}</div>
        </section>
      </div>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">完整分析结论</h3>
        <p class="card-sub">由数据自动生成的综合解读</p>
        <ul class="insight-list">${a.insights.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
      </section>

      <section class="card" style="margin-top:16px">
        <h3 class="card-title">评分说明</h3>
        <p class="card-sub">${esc(a.intimacy.title || '亲密度')}各分项权重与得分${a.relationship ? '（已按「' + esc(a.relationship.label) + '」关系解读）' : ''}</p>
        <div class="metric-row">${a.intimacy.components.map((c) => `
          <div class="metric"><div class="label">${esc(c.name)} · 权重 ${Math.round(c.weight * 100)}%</div>
            <div class="value">${Math.round(c.score)}</div><div class="hint">满分 100</div></div>
        `).join('')}</div>
        <p style="font-size:11.5px;color:var(--text-3);margin:14px 0 0">
          说明：本报告基于词典与统计方法生成，结果仅供情感回顾参考，不构成对关系的客观评判。
        </p>
      </section>`;
  }

  // ==========================================================================
  // AI 辅助解读（免费大模型，可选功能）
  // ==========================================================================

  /** 拉取 AI 配置状态并填充卡片（服务商下拉框 / 密钥状态 / 按钮绑定） */
  async function refreshAICard(analysis) {
    const statusEl = $('#ai-status');
    if (!statusEl) return;   // 用户已切走标签页，放弃填充

    let status;
    try {
      status = await getJSON('/api/ai/status');
    } catch {
      statusEl.textContent = '无法连接本地服务，AI 解读不可用。';
      return;
    }

    // 服务商下拉框（只在第一次填充）
    const select = $('#ai-provider');
    if (select && !select.options.length) {
      for (const p of status.providers) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.label;
        select.appendChild(opt);
      }
      // 切换服务商时同步「获取 Key」链接
      select.addEventListener('change', () => {
        const p = status.providers.find((x) => x.id === select.value);
        if (p) $('#ai-key-url').href = p.keyUrl;
      });
    }

    // 状态行 + 表单显隐
    const cfgBox = $('#ai-config');
    const toggleBtn = $('#btn-ai-toggle');
    if (status.configured) {
      statusEl.innerHTML = `✅ 已配置：<b>${esc(status.provider)}</b>（${esc(status.model)}）· 密钥 <code>${esc(status.keyMasked)}</code>`;
      cfgBox.hidden = true;
      toggleBtn.hidden = false;
    } else {
      statusEl.innerHTML = '⚠️ 尚未配置。下方选择服务商并填入 <b>免费</b> API Key（注册即送，见链接），密钥只保存在本机。';
      cfgBox.hidden = false;
      toggleBtn.hidden = true;
      const first = status.providers[0];
      if (first) $('#ai-key-url').href = first.keyUrl;
    }

    // ---- 事件绑定（幂等：先解除旧绑定） ----
    const runBtn = $('#btn-ai-run');
    runBtn.onclick = null;
    runBtn.onclick = () => runAIInterpret(analysis);

    const saveBtn = $('#btn-ai-save');
    saveBtn.onclick = null;
    saveBtn.onclick = async () => {
      const provider = $('#ai-provider').value;
      const apiKey = $('#ai-key-input').value.trim();
      if (!apiKey) { toast('请先粘贴 API Key', 'error'); return; }
      try {
        await postJSON('/api/ai/config', { provider, apiKey });
        toast('密钥已保存（仅本机）', 'ok');
        refreshAICard(analysis);
      } catch (e) {
        toast(e.message, 'error');
      }
    };

    if (toggleBtn) {
      toggleBtn.onclick = null;
      toggleBtn.onclick = () => { cfgBox.hidden = !cfgBox.hidden; };
    }
  }

  /** 调用后端生成 AI 解读并展示 */
  async function runAIInterpret(analysis) {
    const resultEl = $('#ai-result');
    const runBtn = $('#btn-ai-run');
    if (!resultEl || !analysis) return;

    runBtn.disabled = true;
    runBtn.textContent = 'AI 思考中…（约 10~30 秒）';
    resultEl.hidden = false;
    resultEl.className = 'ai-result loading';
    resultEl.textContent = '正在把聚合统计交给大模型解读…';

    try {
      const names = (analysis.interaction.participants || []).map((p) => p.name);
      const data = await postJSON('/api/ai/interpret', { analysis, names });
      resultEl.className = 'ai-result';
      resultEl.textContent = data.text;
    } catch (e) {
      resultEl.className = 'ai-result error';
      resultEl.textContent = '❌ ' + e.message;
    } finally {
      runBtn.disabled = false;
      runBtn.textContent = '重新生成解读';
    }
  }

  // ==========================================================================
  // 聊天记录 / 报告导出
  // ==========================================================================

  /** 通用：以 Blob 方式触发浏览器下载 */
  function downloadText(content, filename, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** 将解析后的消息还原为标准 TXT 文本（时间 + 昵称 + 正文） */
  function buildChatTXT(messages) {
    return messages.map((m) => {
      const t = m.time ? new Date(m.time) : null;
      const pad = (n) => String(n).padStart(2, '0');
      const ts = t
        ? `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`
        : '未知时间';
      return `${ts} ${m.sender}\n${m.content || ''}`;
    }).join('\n\n');
  }

  /** 导出当前聊天记录为 TXT：浏览器下载 + 保存到程序 output 目录 */
  async function exportChatTXT() {
    if (!state.parsed || !state.parsed.messages || !state.parsed.messages.length) {
      toast('请先导入聊天记录', 'error');
      return;
    }
    const name = `聊天记录_${new Date().toISOString().slice(0, 10)}`;
    const text = buildChatTXT(state.parsed.messages);
    downloadText(text, `${name}.txt`);
    try {
      await postJSON('/api/save-chat-txt', { filename: name, content: text });
      toast(`已导出 ${state.parsed.messages.length} 条消息，并保存到 output 目录`, 'success');
    } catch (_) {
      toast('聊天记录已下载到本地', 'success');
    }
  }

  /** 下载 TXT 格式示例，方便用户对照整理自己的记录 */
  async function downloadSampleTXT() {
    try {
      const res = await fetch('/api/demo-txt');
      const text = await res.text();
      downloadText(text, '微信聊天记录_TXT格式示例.txt');
      toast('格式示例已下载', 'success');
    } catch (_) {
      toast('示例下载失败', 'error');
    }
  }

  /** 生成独立 HTML 报告文件（样式内联，可离线打开） */
  async function exportReport() {
    if (!state.analysis) {
      toast('请先导入聊天记录', 'error');
      return;
    }
    try {
      setLoading('正在生成报告…');
      const a = state.analysis;

      // 读取样式文件并内联，保证报告脱离程序也能正常显示
      let css = '';
      try {
        const res = await fetch('style.css');
        css = await res.text();
      } catch (_) { /* 样式读取失败时使用极简兜底 */ }
      if (!css) css = 'body{font-family:sans-serif;max-width:1100px;margin:0 auto;padding:24px}';

      const content = [
        renderOverview(a), renderInteraction(a), renderSentiment(a),
        renderTemporal(a), renderDeepDive(a), renderTrends(a), renderReport(a)
      ].join('<div style="height:12px"></div>');

      const now = new Date().toLocaleString('zh-CN');
      const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<title>恋爱分析报告</title><style>${css}
body{background:#fff}.topbar,.sidebar,.tabs,.empty-state,.loading-state{display:none!important}
.workspace{display:block}.content{padding:0}
.report-head{border-bottom:2px solid var(--accent);padding-bottom:14px;margin-bottom:20px}
.report-head h1{margin:0;font-size:24px}.report-head p{margin:4px 0 0;color:var(--text-3);font-size:12px}
@media print{.card{break-inside:avoid;box-shadow:none}}
</style></head><body>
<div class="report-head"><h1>恋爱分析报告</h1>
<p>生成时间：${esc(now)} · 数据来源：本地聊天记录 · 仅在本机生成</p></div>
${content}
</body></html>`;

      // 浏览器下载
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `恋爱分析报告_${new Date().toISOString().slice(0, 10)}.html`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      // 同时保存到本地 output 目录
      try {
        await postJSON('/api/save-report', {
          filename: `恋爱分析报告_${new Date().toISOString().slice(0, 10)}`,
          html
        });
        toast('报告已导出，并保存到程序 output 目录', 'success');
      } catch (_) {
        toast('报告已下载到本地', 'success');
      }
      showView('result');
    } catch (err) {
      showView('result');
      toast(err.message || '报告生成失败', 'error');
    }
  }

  // ==========================================================================
  // 微信一键提取向导
  // ==========================================================================

  const wx = {
    status: null,     // /api/wechat/status 的返回
    selected: null,   // 当前选中的账号 wxid
    contacts: null,   // 会话列表缓存
    busy: false       // 防止重复点击
  };

  /** 打开向导：显示模态框并刷新环境状态 */
  function wxOpen() {
    $('#wechat-modal').hidden = false;
    wxRefresh();
  }

  function wxClose() {
    if (wx.busy) { toast('正在处理中，请稍候…', 'warn'); return; }
    $('#wechat-modal').hidden = true;
  }

  /** 设置某个步骤的状态点：'' 未开始 / active 进行中 / done 完成 / error 出错 */
  function wxStep(id, cls) {
    const el = $(id);
    el.classList.remove('active', 'done', 'error');
    if (cls) el.classList.add(cls);
  }

  /** 刷新环境状态，并按状态显示对应的操作按钮 */
  async function wxRefresh() {
    let st;
    try {
      st = await (await fetch('/api/wechat/status')).json();
    } catch (_) {
      wxStep('#wx-step-env', 'error');
      $('#wx-env-text').textContent = '无法连接本地服务';
      return;
    }
    wx.status = st;
    wx.contacts = null;
    $('#wx-contacts').hidden = true;
    $('#wx-log').hidden = true;

    // 环境检测
    const problems = [];
    if (!st.pythonOk) problems.push('缺少 Python 解密组件');
    if (!st.accounts.length) problems.push('未找到微信 4.x 数据目录');
    if (!st.wechatRunning) problems.push('微信未在运行');

    // 账号下拉框（服务端已按最近活跃排序，第一个即当前登录微信的账号）
    const sel = $('#wx-account');
    sel.hidden = st.accounts.length <= 1;
    sel.innerHTML = st.accounts.map((a, i) => {
      const tag = i === 0 && st.wechatRunning ? '（当前登录）' : '';
      const label = a.wxid + tag + (a.hasMessages ? '' : '（无消息库）');
      return `<option value="${esc(a.wxid)}">${esc(label)}</option>`;
    }).join('');
    // 默认选：最近活跃的（排第一的）> 已有密钥的 > 有消息库的
    const preferred = st.accounts.find((a) => a.wxid === wx.selected && a.lastActive)
      || st.accounts.find((a) => a.hasMessages)
      || st.accounts.find((a) => a.hasKeys)
      || st.accounts[0];
    if (preferred) {
      sel.value = preferred.wxid;
      wx.selected = preferred.wxid;
    }

    const acct = st.accounts.find((a) => a.wxid === wx.selected);
    if (acct && acct.hasKeys) wxStep('#wx-step-keys', 'done');
    else wxStep('#wx-step-keys', '');

    if (problems.length) {
      wxStep('#wx-step-env', st.accounts.length && !st.pythonOk ? 'error' : 'active');
      $('#wx-env-text').textContent = problems.join('，');
    } else {
      wxStep('#wx-step-env', 'done');
      $('#wx-env-text').textContent = '微信运行中，依赖就绪，可以开始提取';
    }

    // 按钮显隐
    $('#wx-btn-deps').hidden = st.pythonOk;
    $('#wx-btn-keys').hidden = !st.pythonOk || !st.accounts.length;
    $('#wx-btn-rekeys').hidden = !(acct && acct.hasKeys);
    $('#wx-btn-contacts').hidden = !(acct && acct.hasKeys);
  }

  /** 安装 Python 解密依赖 */
  async function wxInstallDeps() {
    if (wx.busy) return;
    wx.busy = true;
    wxStep('#wx-step-env', 'active');
    $('#wx-env-text').innerHTML = '<span class="wx-spin"></span>正在安装依赖组件（约 1~2 分钟）…';
    try {
      const r = await (await fetch('/api/wechat/deps', { method: 'POST' })).json();
      if (r.ok) {
        toast('依赖安装完成', 'ok');
      } else {
        toast('依赖安装失败，详情见日志', 'error');
        $('#wx-log').hidden = false;
        $('#wx-log').textContent = r.out || '未知错误';
      }
    } catch (e) {
      toast('依赖安装请求失败：' + e.message, 'error');
    }
    wx.busy = false;
    wxRefresh();
  }

  /** 提取密钥（触发 UAC 管理员确认框） */
  async function wxExtractKeys() {
    if (wx.busy || !wx.selected) return;
    wx.busy = true;
    wxStep('#wx-step-keys', 'active');
    $('#wx-log').hidden = false;
    $('#wx-log').textContent = '正在扫描微信进程内存中的数据库密钥（通常 10~60 秒，请保持微信登录状态）…';
    try {
      const r = await (await fetch('/api/wechat/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wxid: wx.selected })
      })).json();
      if (r.ok) {
        wxStep('#wx-step-keys', 'done');
        $('#wx-log').textContent = `密钥提取成功（${r.keysCount} 个数据库）\n\n${r.log || ''}`;
        toast('密钥提取成功', 'ok');
      } else {
        wxStep('#wx-step-keys', 'error');
        $('#wx-log').textContent = `提取失败：${r.error || '未知错误'}\n\n${r.log || ''}`;
        toast('密钥提取失败：' + (r.error || '请查看日志'), 'error');
      }
    } catch (e) {
      wxStep('#wx-step-keys', 'error');
      $('#wx-log').textContent = '请求失败：' + e.message;
      toast('密钥提取请求失败', 'error');
    }
    wx.busy = false;
    wxRefresh();
    // 刷新后保持日志可见
    $('#wx-log').hidden = false;
  }

  /** 解密数据库并加载会话列表 */
  async function wxLoadContacts() {
    if (wx.busy || !wx.selected) return;
    wx.busy = true;
    wxStep('#wx-step-decrypt', 'active');
    $('#wx-contacts').hidden = false;
    $('#wx-contact-list').innerHTML = '<div class="wx-contact-item"><div class="wx-name"><b><span class="wx-spin"></span>正在解密数据库（首次较慢，请耐心等待）…</b></div></div>';
    $('#wx-search').value = '';
    try {
      const r = await (await fetch('/api/wechat/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wxid: wx.selected })
      })).json();
      if (r.error) {
        wxStep('#wx-step-decrypt', 'error');
        $('#wx-contact-list').innerHTML = `<div class="wx-contact-item"><div class="wx-name"><b>${esc(r.error)}</b></div></div>`;
      } else {
        wx.contacts = r.contacts || [];
        wxStep('#wx-step-decrypt', 'done');
        wxRenderContacts();
        if (!wx.contacts.length) toast('没有找到会话记录', 'warn');
      }
    } catch (e) {
      wxStep('#wx-step-decrypt', 'error');
      $('#wx-contact-list').innerHTML = `<div class="wx-contact-item"><div class="wx-name"><b>请求失败：${esc(e.message)}</b></div></div>`;
    }
    wx.busy = false;
  }

  /** 渲染会话列表（按搜索词过滤） */
  function wxRenderContacts() {
    const kw = ($('#wx-search').value || '').trim().toLowerCase();
    const list = wx.contacts || [];
    const shown = kw
      ? list.filter((c) => c.display.toLowerCase().includes(kw) || c.username.toLowerCase().includes(kw))
      : list;
    $('#wx-contact-list').innerHTML = shown.slice(0, 200).map((c) => {
      const timeStr = c.lastTime
        ? new Date(c.lastTime * 1000).toLocaleDateString('zh-CN')
        : '';
      return `<div class="wx-contact-item" data-username="${esc(c.username)}">
        <div class="wx-avatar">${esc(c.display.slice(0, 1))}</div>
        <div class="wx-name">
          <b>${esc(c.display)}${c.isGroup ? '<span class="wx-badge">群聊</span>' : ''}</b>
          <small>${esc(c.summary || c.username)}</small>
        </div>
        <div class="wx-meta">
          <b>${fmtNumber(c.msgCount)} 条</b>
          <small>${timeStr}</small>
        </div>
      </div>`;
    }).join('') || '<div class="wx-contact-item"><div class="wx-name"><b>没有匹配的联系人</b></div></div>';
    if (shown.length > 200) {
      $('#wx-contact-list').insertAdjacentHTML('beforeend',
        `<div class="wx-contact-item"><div class="wx-name"><small>仅显示前 200 个，请用搜索缩小范围</small></div></div>`);
    }
  }

  /** 提取指定联系人的完整聊天记录并直接进入分析 */
  async function wxExtractChat(username) {
    if (wx.busy || !wx.selected) return;
    const meta = (wx.contacts || []).find((c) => c.username === username);
    if (meta && meta.isGroup && !confirm('群聊记录也可以分析（按成员统计），但一对一分析更贴合「恋爱分析」主题。继续吗？')) return;
    wx.busy = true;
    wxStep('#wx-step-decrypt', 'active');
    $('#wx-contact-list').innerHTML = `<div class="wx-contact-item"><div class="wx-name"><b><span class="wx-spin"></span>正在导出「${esc(meta ? meta.display : username)}」的聊天记录…</b></div></div>`;
    try {
      const r = await (await fetch('/api/wechat/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wxid: wx.selected, username })
      })).json();
      if (r.error) {
        wxStep('#wx-step-decrypt', 'error');
        $('#wx-contact-list').innerHTML = `<div class="wx-contact-item"><div class="wx-name"><b>${esc(r.error)}</b></div></div>`;
        toast(r.error, 'error');
      } else {
        wxStep('#wx-step-decrypt', 'done');
        $('#wechat-modal').hidden = true;
        applyResult(r, `微信 · ${r.chatInfo.display}`);
        toast(`已提取 ${fmtNumber(r.stats.total)} 条消息，TXT 已保存到 ${r.txtPath}`, 'ok');
      }
    } catch (e) {
      wxStep('#wx-step-decrypt', 'error');
      toast('提取请求失败：' + e.message, 'error');
    }
    wx.busy = false;
  }

  // ==========================================================================
  // 事件绑定
  // ==========================================================================

  function bindEvents() {
    const fileInput = $('#file-input');
    const dropzone = $('#dropzone');

    const openPicker = () => fileInput.click();
    ['#btn-import-top', '#btn-import-empty', '#dropzone'].forEach((sel) => {
      $(sel).addEventListener('click', openPicker);
    });

    fileInput.addEventListener('change', (e) => {
      handleFiles(e.target.files);
      e.target.value = ''; // 允许重复选择同一文件
    });

    // 拖拽导入
    ['dragenter', 'dragover'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault(); e.stopPropagation();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', (e) => {
      if (e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });

    // 整页拖放支持
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
    });

    $('#btn-paste').addEventListener('click', handlePaste);
    $('#btn-demo').addEventListener('click', loadDemo);
    $('#btn-demo-empty').addEventListener('click', loadDemo);
    $('#btn-reset').addEventListener('click', resetData);
    $('#btn-export').addEventListener('click', exportReport);
    $('#btn-export-txt').addEventListener('click', exportChatTXT);
    $('#btn-sample-txt').addEventListener('click', downloadSampleTXT);

    // 微信一键提取向导
    $('#btn-wechat-top').addEventListener('click', wxOpen);
    $('#btn-wechat-empty').addEventListener('click', wxOpen);
    $('#wechat-close').addEventListener('click', wxClose);
    $('#wechat-modal').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) wxClose();
    });
    $('#wx-account').addEventListener('change', () => {
      wx.selected = $('#wx-account').value;
      wxRefresh();
    });
    $('#wx-btn-deps').addEventListener('click', wxInstallDeps);
    $('#wx-btn-keys').addEventListener('click', wxExtractKeys);
    $('#wx-btn-rekeys').addEventListener('click', wxExtractKeys);
    $('#wx-btn-contacts').addEventListener('click', wxLoadContacts);
    $('#wx-search').addEventListener('input', wxRenderContacts);
    $('#wx-contact-list').addEventListener('click', (e) => {
      const item = e.target.closest('.wx-contact-item');
      if (item && item.dataset.username) wxExtractChat(item.dataset.username);
    });

    // Tab 切换
    $('#tabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (!tab) return;
      state.activeTab = tab.dataset.tab;
      renderTab();
    });
  }

  // ==========================================================================
  // 启动
  // ==========================================================================

  bindEvents();
  showView('empty');

  // 调试 / 快捷入口：访问 ?demo=1 自动载入演示数据，&tab=xxx 直接跳到指定面板
  const params = new URLSearchParams(window.location.search);
  if (params.get('wx') === '1') wxOpen();   // 调试：直接打开微信提取向导
  if (params.get('demo') === '1') {
    const targetTab = params.get('tab');
    if (targetTab) state.activeTab = targetTab;
    loadDemo();
  }
})();
