/**
 * analyzer.js —— 本地聊天关系分析引擎
 *
 * 五大分析维度：
 *   A. 互动模式：消息量、主动发起率、回复速度、未回复率、消息长度
 *   B. 情绪趋势：每日情感曲线、正负中性占比、情绪极值、时段情绪
 *   C. 时间习惯：小时分布、星期分布、热力图、深夜比例、连续天数
 *   D. 综合报告：亲密度评分、高频词、关系阶段划分、关键信号
 *   E. 深度洞察：对话动力学（开启/收尾/连发）、称呼爱称、早晚安、
 *              吵架与甜蜜日、双方话题对比、消息类型、关系健康信号
 *
 * 所有计算均为纯函数式本地运算，不访问网络、不上传任何数据。
 */

'use strict';

const { annotateMessages, EMOJI_SCORES } = require('./sentiment');

// ============================================================================
// 常量与通用工具
// ============================================================================

/** 会话切分阈值：相邻消息间隔超过 30 分钟视为新一轮对话 */
const SESSION_GAP_MS = 30 * 60 * 1000;
/** 回复统计窗口：超过 2 小时不算作一次「回复」 */
const REPLY_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 深夜时段：23:00 - 05:00 */
const LATE_NIGHT_START = 23;
const LATE_NIGHT_END = 5;

/** 取本地日期键 YYYY-MM-DD（不使用 toISOString，避免 UTC 时区偏移） */
function dateKey(date) {
  if (!date) return null;
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 中位数 */
function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 平均值 */
function average(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** 保留 n 位小数 */
function round(value, n = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** n;
  return Math.round(value * factor) / factor;
}

/** 安全百分比 */
function percent(part, total) {
  return total > 0 ? round((part / total) * 100, 1) : 0;
}

/** 将秒数格式化为可读时长 */
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${round(seconds / 60, 1)} 分钟`;
  if (seconds < 86400) return `${round(seconds / 3600, 1)} 小时`;
  return `${round(seconds / 86400, 1)} 天`;
}

// ============================================================================
// A. 互动模式
// ============================================================================

/** 分析双方的主动性与回复速度 */
function analyzeInteraction(messages) {
  const senders = [...new Set(messages.map((m) => m.sender))];
  const counts = {};
  const lengths = {};
  const emojiCounts = {};
  const questionCounts = {};
  const replyTimes = {};
  const initiations = {};
  let unanswered = 0;
  let sessions = 0;

  senders.forEach((s) => {
    counts[s] = 0; lengths[s] = []; emojiCounts[s] = 0;
    questionCounts[s] = 0; replyTimes[s] = []; initiations[s] = 0;
  });

  // ① 基础计数：消息量、平均长度、emoji 与疑问句
  for (const m of messages) {
    counts[m.sender] = (counts[m.sender] || 0) + 1;
    const text = String(m.content || '');
    lengths[m.sender].push(text.length);
    if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)) emojiCounts[m.sender]++;
    if (/[?？]/.test(text)) questionCounts[m.sender]++;
  }

  // ② 会话切分 + 主动发起统计
  let prev = null;
  for (const m of messages) {
    const t = m.time ? m.time.getTime() : null;
    const isNewSession = !prev || t === null || prev.time === null ||
      (t - prev.time) > SESSION_GAP_MS;
    if (isNewSession) {
      sessions++;
      initiations[m.sender] = (initiations[m.sender] || 0) + 1;
    }
    prev = m;
  }

  // ③ 回复速度与未回复率
  // 规则：若第 i 条来自 A、第 i+1 条来自 B 且间隔在窗口内，
  // 则记为「B 回复 A 一次」，耗时计入 B 的回复速度分布。
  for (let i = 0; i < messages.length - 1; i++) {
    const cur = messages[i];
    const next = messages[i + 1];
    if (cur.sender === next.sender) continue;
    if (!cur.time || !next.time) continue;
    const delta = (next.time.getTime() - cur.time.getTime()) / 1000;
    if (delta < 0 || delta > REPLY_WINDOW_MS / 1000) continue;
    replyTimes[next.sender].push(delta);
  }
  // 未回复：消息后紧跟着仍由同一人发送，或之后无人回应
  for (let i = 0; i < messages.length; i++) {
    const cur = messages[i];
    const next = messages[i + 1];
    if (!next || next.sender === cur.sender) unanswered++;
  }

  // ④ 汇总为每人指标
  const participants = senders.map((name) => {
    const times = replyTimes[name];
    return {
      name,
      messageCount: counts[name],
      messageRatio: percent(counts[name], messages.length),
      avgLength: round(average(lengths[name]), 1),
      emojiCount: emojiCounts[name],
      questionCount: questionCounts[name],
      initiations: initiations[name],
      initiationRatio: percent(initiations[name], sessions),
      replyCount: times.length,
      medianReplySeconds: round(median(times), 1),
      avgReplySeconds: round(average(times), 1),
      replyBuckets: {
        under1Min: times.filter((t) => t < 60).length,
        '1to5Min': times.filter((t) => t >= 60 && t < 300).length,
        '5to30Min': times.filter((t) => t >= 300 && t < 1800).length,
        '30to120Min': times.filter((t) => t >= 1800 && t <= 7200).length
      }
    };
  }).sort((a, b) => b.messageCount - a.messageCount);

  // ⑤ 平衡度：两方消息量越接近 50/50，得分越高
  const total = messages.length || 1;
  const balance = 100 - Math.min(100, Math.abs(counts[senders[0]] / total - 0.5) * 200);

  const allReplyTimes = Object.values(replyTimes).flat();
  return {
    participants,
    totalMessages: messages.length,
    sessions,
    unansweredCount: unanswered,
    unansweredRate: percent(unanswered, messages.length),
    balanceScore: round(balance, 1),
    overallMedianReplySeconds: round(median(allReplyTimes), 1),
    overallMedianReplyText: formatDuration(median(allReplyTimes)),
    allReplyTimes
  };
}

// ============================================================================
// B. 情绪趋势
// ============================================================================

/** 分析情绪走势与极值 */
function analyzeSentiment(messages) {
  const dailyMap = new Map();
  const hourlyMap = new Map();
  const distribution = { positive: 0, neutral: 0, negative: 0 };
  const bySender = {};
  const scored = [];

  for (const m of messages) {
    const s = m.sentiment || { score: 0, label: 'neutral' };
    distribution[s.label]++;

    const dk = dateKey(m.time);
    if (dk) {
      if (!dailyMap.has(dk)) dailyMap.set(dk, { date: dk, sum: 0, count: 0, pos: 0, neg: 0, neu: 0 });
      const day = dailyMap.get(dk);
      day.sum += s.score; day.count++;
      day[s.label === 'positive' ? 'pos' : s.label === 'negative' ? 'neg' : 'neu']++;
    }

    if (m.time) {
      const h = new Date(m.time).getHours();
      if (!hourlyMap.has(h)) hourlyMap.set(h, { sum: 0, count: 0 });
      hourlyMap.get(h).sum += s.score;
      hourlyMap.get(h).count++;
    }

    if (!bySender[m.sender]) bySender[m.sender] = { sum: 0, count: 0, pos: 0, neg: 0 };
    bySender[m.sender].sum += s.score;
    bySender[m.sender].count++;
    if (s.label === 'positive') bySender[m.sender].pos++;
    if (s.label === 'negative') bySender[m.sender].neg++;

    if (m.type === 'text' && s.hits > 0) scored.push(m);
  }

  const daily = [...dailyMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      score: round(d.sum / (d.count || 1), 3),
      count: d.count,
      positive: d.pos,
      negative: d.neg,
      neutral: d.neu
    }));

  const hourly = Array.from({ length: 24 }, (_, h) => {
    const v = hourlyMap.get(h);
    return { hour: h, score: v ? round(v.sum / (v.count || 1), 3) : 0, count: v ? v.count : 0 };
  });

  const senderStats = Object.entries(bySender).map(([name, v]) => ({
    name,
    avgScore: round(v.sum / (v.count || 1), 3),
    positiveRatio: percent(v.pos, v.count),
    negativeRatio: percent(v.neg, v.count),
    messageCount: v.count
  }));

  // 情绪极值：取最具代表性的 5 条正面 / 负面消息
  const topPositive = [...scored].sort((a, b) => b.sentiment.score - a.sentiment.score).slice(0, 5)
    .map((m) => ({ sender: m.sender, time: dateKey(m.time), content: m.content, score: m.sentiment.score }));
  const topNegative = [...scored].sort((a, b) => a.sentiment.score - b.sentiment.score).slice(0, 5)
    .map((m) => ({ sender: m.sender, time: dateKey(m.time), content: m.content, score: m.sentiment.score }));

  // 趋势：后 1/3 日均分 - 前 1/3 日均分
  let trend = 0;
  if (daily.length >= 6) {
    const third = Math.max(1, Math.floor(daily.length / 3));
    const early = average(daily.slice(0, third).map((d) => d.score));
    const late = average(daily.slice(-third).map((d) => d.score));
    trend = round(late - early, 3);
  }

  const textCount = messages.filter((m) => m.type === 'text').length || 1;
  return {
    daily,
    hourly,
    distribution: {
      positive: distribution.positive,
      neutral: distribution.neutral,
      negative: distribution.negative,
      positiveRatio: percent(distribution.positive, textCount),
      neutralRatio: percent(distribution.neutral, textCount),
      negativeRatio: percent(distribution.negative, textCount)
    },
    bySender: senderStats,
    topPositive,
    topNegative,
    trend,
    overallScore: round(average(messages.map((m) => (m.sentiment || {}).score || 0)), 3)
  };
}

// ============================================================================
// C. 时间习惯
// ============================================================================

/** 分析聊天时间分布与习惯 */
function analyzeTemporal(messages) {
  const hourly = new Array(24).fill(0);
  const weekday = new Array(7).fill(0);
  const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const dailyMap = new Map();
  let lateNight = 0;

  for (const m of messages) {
    if (!m.time) continue;
    const d = new Date(m.time);
    const h = d.getHours();
    const w = d.getDay(); // 0=周日
    hourly[h]++;
    weekday[w]++;
    heatmap[w][h]++;
    const dk = dateKey(d);
    dailyMap.set(dk, (dailyMap.get(dk) || 0) + 1);
    if (h >= LATE_NIGHT_START || h < LATE_NIGHT_END) lateNight++;
  }

  const daily = [...dailyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, count]) => ({ date, count }));

  // 最长连续聊天天数
  let longestStreak = 0;
  let currentStreak = 0;
  let prevDate = null;
  for (const item of daily) {
    const cur = new Date(`${item.date}T00:00:00`);
    if (prevDate) {
      const diffDays = Math.round((cur - prevDate) / 86400000);
      currentStreak = diffDays === 1 ? currentStreak + 1 : 1;
    } else {
      currentStreak = 1;
    }
    longestStreak = Math.max(longestStreak, currentStreak);
    prevDate = cur;
  }

  const timedCount = messages.filter((m) => m.time).length || 1;
  const activeDays = daily.length;
  const mostActive = daily.reduce((best, d) => (!best || d.count > best.count ? d : best), null);

  return {
    hourly: hourly.map((count, hour) => ({ hour, count })),
    weekday: weekday.map((count, day) => ({ day, count })),
    heatmap,
    daily,
    lateNightCount: lateNight,
    lateNightRatio: percent(lateNight, timedCount),
    longestStreak,
    activeDays,
    avgPerActiveDay: round(timedCount / (activeDays || 1), 1),
    mostActiveDay: mostActive,
    peakHour: hourly.indexOf(Math.max(...hourly)),
    peakWeekday: weekday.indexOf(Math.max(...weekday))
  };
}

// ============================================================================
// D. 综合报告：高频词、阶段划分、亲密度评分
// ============================================================================

/** 中文停用词（用于高频词过滤） */
const STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '就',
  '不', '也', '都', '要', '会', '能', '说', '没', '吧', '吗', '呢', '啊', '呀', '哦', '嗯',
  '一个', '什么', '怎么', '可以', '现在', '还是', '这个', '那个', '我们', '你们', '他们',
  '自己', '一下', '一点', '因为', '所以', '但是', '如果', '然后', '已经', '真的', '感觉',
  '知道', '觉得', '时候', '东西', '这样', '那样', '这样子', '大家', '就是', '不是', '没有',
  '好的', '好吧', '收到', '哈哈', '呵呵', '哈哈哈', '谢谢', '一个', '这样', '多少', '哪里',
  '话', '的话', '好好', '真的', '现在', '已经', '还是', '自己', '一下', '一点', '可以',
  '怎么', '为什么', 'the', 'and', 'you', 'for', 'with', 'that', 'this'
]);

/** 关系相关关键短语（单独统计，便于快速洞察） */
const KEY_PHRASES = [
  '想你', '爱你', '爱你哟', '宝贝', '亲爱的', '晚安', '早安', '抱抱', '亲亲',
  '见面', '一起', '永远', '一辈子', '纪念日', '生日快乐', '老公', '老婆',
  '想见你', '等我', '陪你', '在乎', '对不起', '分手', '冷战', '吵架'
];

/** 不宜作为词组首尾的虚词 / 代词 / 语气词（滑窗切词容易切出残片） */
const EDGE_CHARS = new Set([
  '的', '了', '吧', '吗', '呢', '啊', '呀', '哦', '嗯', '嘛', '啦', '咯',
  '我', '你', '他', '她', '它', '们', '这', '那', '其',
  '也', '就', '都', '而', '则', '在', '是', '有', '和', '与', '及',
  '很', '太', '超', '更', '最', '还', '又', '再', '被', '把', '给', '对'
]);

/** 从文本中提取 2~4 字中文词组作为高频词候选 */
function extractNgrams(text, min = 2, max = 4) {
  const result = [];
  const runs = String(text || '').match(/[\u4e00-\u9fa5]+/g) || [];
  for (const run of runs) {
    for (let n = min; n <= max; n++) {
      for (let i = 0; i <= run.length - n; i++) {
        const gram = run.slice(i, i + n);
        if (STOP_WORDS.has(gram)) continue;
        // 含虚词 / 代词的片段通常是切词残片（如「我请你」「天也很喜」「哈你太可」）
        let hasEdge = false;
        for (const ch of gram) {
          if (EDGE_CHARS.has(ch)) { hasEdge = true; break; }
        }
        if (hasEdge) continue;
        result.push(gram);
      }
    }
  }
  return result;
}

/** 统计高频词：先按频次排序，再去掉被更高频长词包含的最短词 */
function analyzeKeywords(messages) {
  const counter = new Map();
  for (const m of messages) {
    if (m.type !== 'text') continue;
    for (const word of extractNgrams(m.content)) {
      counter.set(word, (counter.get(word) || 0) + 1);
    }
  }

  // 只保留出现 2 次以上的词，避免噪声
  const candidates = [...counter.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

  /** 判断两个词是否共享任意 2 字片段（滑窗 n-gram 重叠的典型特征） */
  function sharesBigram(a, b) {
    for (let i = 0; i < a.length - 1; i++) if (b.includes(a.slice(i, i + 2))) return true;
    for (let i = 0; i < b.length - 1; i++) if (a.includes(b.slice(i, i + 2))) return true;
    return false;
  }

  const selected = [];
  for (const [word, count] of candidates) {
    if (selected.length >= 20) break;
    // 跳过被已选词包含、或与已选词高度重叠且频次接近的滑窗碎片
    // 例如「晚上一起」「上一起去」「一起去吃」只保留最先入选的一个
    const covered = selected.some((s) => {
      if (s.word.includes(word) && s.count >= count * 0.8) return true;
      const countClose = Math.abs(s.count - count) / Math.max(s.count, count, 1) < 0.25;
      return countClose && sharesBigram(s.word, word);
    });
    if (!covered) selected.push({ word, count });
  }

  // 关键短语单独统计
  const phrases = KEY_PHRASES.map((phrase) => {
    let count = 0;
    for (const m of messages) {
      if (m.type !== 'text') continue;
      count += (String(m.content).match(new RegExp(phrase, 'g')) || []).length;
    }
    return { word: phrase, count };
  }).filter((p) => p.count > 0).sort((a, b) => b.count - a.count);

  return { topWords: selected, keyPhrases: phrases };
}

/** 将时间线按 4 等分切段，标注关系阶段 */
function analyzeStages(messages, dailySentiment) {
  const dated = messages.filter((m) => m.time).sort((a, b) => a.time - b.time);
  if (dated.length < 4) return [];

  const start = dated[0].time.getTime();
  const end = dated[dated.length - 1].time.getTime();
  if (end <= start) return [];

  const stageCount = 4;
  const span = (end - start) / stageCount;
  const sentimentByDate = new Map(dailySentiment.map((d) => [d.date, d.score]));
  const stages = [];

  for (let i = 0; i < stageCount; i++) {
    const from = start + span * i;
    const to = i === stageCount - 1 ? end + 1 : start + span * (i + 1);
    const group = dated.filter((m) => {
      const t = m.time.getTime();
      return t >= from && t < to;
    });
    if (!group.length) continue;

    const senderCounts = {};
    group.forEach((m) => { senderCounts[m.sender] = (senderCounts[m.sender] || 0) + 1; });
    const scores = group.map((m) => sentimentByDate.get(dateKey(m.time)) || 0);
    const avgScore = round(average(scores), 3);

    // 阶段命名：结合消息密度与情绪分
    let label;
    if (avgScore > 0.15 && group.length > dated.length / stageCount) label = '热烈升温期';
    else if (avgScore > 0.15) label = '甜蜜平稳期';
    else if (avgScore < -0.15) label = '摩擦波动期';
    else if (group.length < dated.length / (stageCount * 1.5)) label = '低频平淡期';
    else label = '稳定交流期';

    stages.push({
      index: i + 1,
      label,
      startDate: dateKey(new Date(from)),
      endDate: dateKey(new Date(to - 1)),
      messageCount: group.length,
      avgSentiment: avgScore,
      senderCounts
    });
  }
  return stages;
}

/** 综合亲密度评分（0~100）及分项拆解；等级措辞随关系类型变化 */
function calculateIntimacy(interaction, sentiment, temporal, keywords, relationship) {
  const components = [];

  // ① 互动平衡度 20%
  const balanceScore = interaction.balanceScore;
  components.push({ name: '互动平衡', weight: 0.20, score: balanceScore });

  // ② 回复速度 20%：中位回复 60 秒内满分，超过 2 小时趋近 0
  const replySec = interaction.overallMedianReplySeconds;
  const replyScore = replySec > 0 ? Math.max(0, 100 - (replySec / 7200) * 100) : 30;
  components.push({ name: '回应速度', weight: 0.20, score: round(replyScore, 1) });

  // ③ 情绪积极性 25%：[-1,1] 映射到 [0,100]
  const emotionScore = (sentiment.overallScore + 1) * 50;
  components.push({ name: '情绪积极度', weight: 0.25, score: round(emotionScore, 1) });

  // ④ 交流连续性 20%：活跃天数与最长连续天数综合
  const continuityScore = Math.min(100, (temporal.activeDays / 30) * 50 + (temporal.longestStreak / 14) * 50);
  components.push({ name: '交流连续性', weight: 0.20, score: round(continuityScore, 1) });

  // ⑤ 情感表达 15%：关键亲密短语出现次数
  const intimatePhrases = new Set(['想你', '爱你', '爱你哟', '宝贝', '亲爱的', '抱抱', '亲亲', '晚安', '早安', '永远', '一辈子']);
  const intimateCount = keywords.keyPhrases
    .filter((p) => intimatePhrases.has(p.word))
    .reduce((sum, p) => sum + p.count, 0);
  const expressionScore = Math.min(100, intimateCount * 2);
  components.push({ name: '情感表达', weight: 0.15, score: round(expressionScore, 1) });

  const total = round(components.reduce((sum, c) => sum + c.score * c.weight, 0), 1);
  // 等级措辞按关系类型选取：同样 70 分在情侣是「关系稳固」，在朋友是「相处融洽」
  const levels = INTIMACY_LEVELS[(relationship && relationship.type) || 'couple'];
  let level;
  if (total >= 80) level = levels[0];
  else if (total >= 65) level = levels[1];
  else if (total >= 50) level = levels[2];
  else if (total >= 35) level = levels[3];
  else level = levels[4];

  return { score: total, level, components, title: (relationship && relationship.intimacyTitle) || '恋爱亲密度' };
}

/** 生成一句话洞察 */
function generateInsights(interaction, sentiment, temporal, intimacy, keywords, relationship) {
  const insights = [];
  const [first, second] = interaction.participants;

  // 判定结论放在洞察最前面：先说清这是什么关系，再谈其他发现
  if (relationship) {
    const ev = relationship.evidence.positive[0];
    insights.push(`关系判定为「${relationship.label}」（置信度 ${relationship.confidence}%）${ev ? '，主要依据：' + ev : ''}。`);
  }

  if (first && second) {
    const diff = Math.abs(first.messageRatio - second.messageRatio);
    if (diff < 8) insights.push(`双方消息量基本均衡（${first.messageRatio}% vs ${second.messageRatio}%），互动较为对等。`);
    else insights.push(`${first.name} 承担了 ${first.messageRatio}% 的消息量，主动程度明显高于对方。`);
  }

  if (interaction.overallMedianReplySeconds > 0) {
    insights.push(`中位回复耗时 ${interaction.overallMedianReplyText}，${interaction.overallMedianReplySeconds < 120 ? '回应相当及时。' : '回复节奏偏慢。'}`);
  }

  if (sentiment.distribution.positiveRatio > sentiment.distribution.negativeRatio * 2) {
    insights.push(`正面情绪占比 ${sentiment.distribution.positiveRatio}%，整体交流氛围轻松愉快。`);
  } else if (sentiment.distribution.negativeRatio > 15) {
    insights.push(`负面情绪占比 ${sentiment.distribution.negativeRatio}%，存在一定情绪压力，值得留意。`);
  }

  if (temporal.lateNightRatio > 10) {
    insights.push(`深夜（23:00-05:00）消息占 ${temporal.lateNightRatio}%，有较多夜间长谈。`);
  }

  if (keywords.keyPhrases.length) {
    const top = keywords.keyPhrases.slice(0, 3).map((p) => `「${p.word}」${p.count}次`).join('、');
    insights.push(`高频亲密表达：${top}。`);
  }

  insights.push(`综合亲密度 ${intimacy.score}/100，评定为「${intimacy.level}」。`);
  return insights;
}

// ============================================================================
// E. 深度洞察：对话动力学 / 称呼 / 问候 / 情绪事件 / 话题对比 / 消息类型
// ============================================================================

/** 常见爱称词表（按出现次数统计，谁的语气里爱称多一目了然） */
const PET_NAMES = [
  '宝贝', '宝宝', '老婆', '老公', '亲爱的', '媳妇', '媳妇儿',
  '哥哥', '姐姐', '小可爱', '小宝贝', '小笨蛋', '笨蛋', '傻瓜', '猪猪',
  'darling', 'honey', 'babe', '亲爱的'
];

/** 早晚安问候词表（识别谁在说早安 / 谁在说晚安） */
const GREETINGS = {
  morning: ['早安', '早上好', '早呀', '早哦', 'good morning', 'morning'],
  night: ['晚安', 'good night', '睡觉吧']
};

/** 微信常见消息类型的中文名映射 */
const TYPE_LABELS = {
  text: '文字', image: '图片', voice: '语音', video: '视频',
  sticker: '表情包', emoji: '表情', link: '链接卡片', file: '文件',
  redpacket: '红包', transfer: '转账', system: '系统消息', other: '其他'
};

/** 敷衍回复词表：仅由语气应答组成的短消息（「好」「行」等正常确认不计入） */
const PERFUNCTORY_SET = new Set([
  '嗯', '哦', '噢', '喔', '呃', '额', '嗯嗯', '哦哦', '噢噢', '喔喔',
  '嗯呐', '嗯哼', '哦豁', '呵', '呵呵', '嘻嘻', '嘿嘿', '哦嗯', '嗯哦',
  '啊这', '哦了', '哦好', '噢好', '嗯呢', '哦哦哦', '嗯嗯嗯', '哦噢'
]);

/** 判断一条回复是否属于敷衍式应答 */
function isPerfunctory(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return false;
  if (PERFUNCTORY_SET.has(s)) return true;
  // 纯重复单字（如「嗯嗯嗯嗯」「哦哦哦」）：去重后仍属于敷衍词表即视为敷衍
  const uniq = [...new Set(s.split(''))].join('');
  return PERFUNCTORY_SET.has(uniq) && uniq.length <= 2;
}

/** 从文本中提取 emoji（复用情感词典键集，按长度降序匹配避免 ❤ 与 ❤️ 重复计数） */
function extractEmojis(text) {
  const result = [];
  const entries = Object.keys(EMOJI_SCORES).sort((a, b) => b.length - a.length);
  let i = 0;
  while (i < text.length) {
    let consumed = 0;
    for (const emoji of entries) {
      if (text.startsWith(emoji, i)) { result.push(emoji); consumed = emoji.length; break; }
    }
    i += consumed || 1;
  }
  return result;
}

/** 转义正则特殊字符（爱称里可能含英文字符，避免误伤） */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 深度洞察主函数。
 * @param {Array} messages 已做情感标注的消息数组
 * @param {Object} interaction 互动模式结果（复用其统计指标生成健康信号）
 * @param {Object} sentiment 情绪趋势结果
 * @param {Object} temporal 时间习惯结果
 */
function analyzeDeepDive(messages, interaction, sentiment, temporal) {
  const senders = [...new Set(messages.map((m) => m.sender))];
  const dated = messages
    .filter((m) => m.time && typeof m.time.getTime === 'function')
    .sort((a, b) => a.time.getTime() - b.time.getTime());

  // ---------- ① 对话动力学：谁开启、谁收尾、平均轮长、最长冷场 ----------
  const opens = {};
  const closes = {};
  senders.forEach((s) => { opens[s] = 0; closes[s] = 0; });
  const sessionStats = [];

  /** 把累积的一轮对话写入统计 */
  const flushSession = () => {
    if (!session.length) return;
    opens[session[0].sender]++;
    closes[session[session.length - 1].sender]++;
    let maxGap = 0;
    for (let i = 1; i < session.length; i++) {
      const gap = (session[i].time.getTime() - session[i - 1].time.getTime()) / 60000;
      if (gap > maxGap) maxGap = gap;
    }
    sessionStats.push({
      initiator: session[0].sender,
      terminator: session[session.length - 1].sender,
      count: session.length,
      maxGapMin: round(maxGap, 1),
      start: dateKey(session[0].time)
    });
    session = [];
  };

  let session = [];
  let prev = null;
  for (const m of dated) {
    if (prev && m.time.getTime() - prev.time.getTime() > SESSION_GAP_MS) flushSession();
    session.push(m);
    prev = m;
  }
  flushSession();

  // 每个「开启者」名下的平均对话长度：开启话题后能否聊得起来
  const lenByInitiator = {};
  for (const s of sessionStats) {
    (lenByInitiator[s.initiator] = lenByInitiator[s.initiator] || []).push(s.count);
  }
  const avgLenByInitiator = senders.map((name) => ({
    name,
    avgLen: round(average(lenByInitiator[name] || []), 1)
  }));

  // 最长冷场：所有轮内最大沉默间隔
  const maxSilenceMin = sessionStats.length
    ? round(Math.max(...sessionStats.map((s) => s.maxGapMin)), 1) : 0;

  // ---------- ② 连发消息（消息轰炸）：同一人连续多条不等回复 ----------
  const bursts = {};
  senders.forEach((s) => bursts[s] = { count: 0, maxLen: 0, msgs: 0 });
  const flushRun = () => {
    if (run.length >= 2) {
      const s = run[0].sender;
      bursts[s].count++;
      bursts[s].maxLen = Math.max(bursts[s].maxLen, run.length);
      bursts[s].msgs += run.length;
    }
    run = [];
  };
  let run = [];
  let prevMsg = null;
  for (const m of dated) {
    // 换了发送者、或与上一条间隔超过 3 分钟，视为一轮连发结束
    if (prevMsg && (prevMsg.sender !== m.sender ||
      m.time.getTime() - prevMsg.time.getTime() > 3 * 60 * 1000)) flushRun();
    run.push(m);
    prevMsg = m;
  }
  flushRun();

  // ---------- ③ 称呼爱称 + 早晚安（按发送者统计） ----------
  const petCounts = {};
  const greetingCounts = {};
  senders.forEach((s) => {
    petCounts[s] = {};
    greetingCounts[s] = { morning: 0, night: 0 };
  });

  for (const m of messages) {
    if (m.type !== 'text') continue;
    const text = String(m.content || '');
    const lower = text.toLowerCase();
    for (const name of PET_NAMES) {
      const hits = (lower.match(new RegExp(escapeRegExp(name), 'g')) || []).length;
      if (hits) petCounts[m.sender][name] = (petCounts[m.sender][name] || 0) + hits;
    }
    for (const [key, words] of Object.entries(GREETINGS)) {
      if (words.some((w) => lower.includes(w.toLowerCase()))) greetingCounts[m.sender][key]++;
    }
  }

  // 合并双方的爱称 → [{name, count, bySender:{A:5,B:2}}]，按总次数排序
  const petMap = new Map();
  for (const name of PET_NAMES) {
    const bySender = {};
    let total = 0;
    for (const s of senders) {
      const c = petCounts[s][name] || 0;
      if (c) { bySender[s] = c; total += c; }
    }
    if (total) petMap.set(name, { name, count: total, bySender });
  }
  const petNames = [...petMap.values()].sort((a, b) => b.count - a.count);

  const greetings = senders.map((s) => ({
    name: s,
    morning: greetingCounts[s].morning,
    night: greetingCounts[s].night
  }));

  // ---------- ④ 情绪事件：吵架日 / 甜蜜日检测 ----------
  const dayMap = new Map();
  for (const m of messages) {
    if (m.type !== 'text') continue;
    const dk = dateKey(m.time);
    if (!dk) continue;
    if (!dayMap.has(dk)) dayMap.set(dk, { date: dk, total: 0, neg: 0, pos: 0 });
    const d = dayMap.get(dk);
    d.total++;
    const label = (m.sentiment || {}).label;
    if (label === 'negative') d.neg++;
    if (label === 'positive') d.pos++;
  }
  // 只统计消息量足够的日期（>=4 条），避免单条负面消息误判为「吵架日」
  const eventDays = [...dayMap.values()].filter((d) => d.total >= 4);
  const quarrelDays = eventDays
    .filter((d) => d.neg >= 3 && d.neg / d.total >= 0.3)
    .sort((a, b) => b.neg - a.neg).slice(0, 5);
  const sweetDays = eventDays
    .filter((d) => d.pos / d.total >= 0.6)
    .sort((a, b) => b.pos - a.pos).slice(0, 5);

  // ---------- ⑤ 话题对比：双方各自「独有」的高频词 ----------
  const perSenderWords = {};
  senders.forEach((s) => perSenderWords[s] = new Map());
  for (const m of messages) {
    if (m.type !== 'text') continue;
    for (const w of extractNgrams(m.content)) {
      const map = perSenderWords[m.sender];
      map.set(w, (map.get(w) || 0) + 1);
    }
  }
  const [senderA, senderB] = senders;
  const topics = [];
  if (senderB) {
    const pick = (owner, other) => {
      const result = [];
      for (const [word, count] of perSenderWords[owner]) {
        const otherCount = perSenderWords[other].get(word) || 0;
        const total = count + otherCount;
        // 总次数足够、且几乎只由一方使用（占比 >= 3/4）才视为该方的专属话题词
        if (total >= 3 && count / total >= 0.75) result.push({ word, count });
      }
      return result.sort((a, b) => b.count - a.count).slice(0, 8);
    };
    topics.push({ name: senderA, words: pick(senderA, senderB) });
    topics.push({ name: senderB, words: pick(senderB, senderA) });
  }

  // ---------- ⑥ 消息类型分布 ----------
  const typeCounter = {};
  for (const m of messages) {
    const t = TYPE_LABELS[m.type] ? m.type : 'other';
    typeCounter[t] = (typeCounter[t] || 0) + 1;
  }
  const totalCount = messages.length || 1;
  const typeDistribution = Object.entries(typeCounter)
    .map(([type, value]) => ({
      label: TYPE_LABELS[type],
      value,
      ratio: percent(value, totalCount)
    }))
    .sort((a, b) => b.value - a.value);

  // ---------- ⑦ 关系健康信号（绿灯 / 红灯） ----------
  const greenFlags = [];
  const redFlags = [];
  const [first, second] = interaction.participants;

  // 绿灯：值得珍惜的积极信号
  if (interaction.balanceScore >= 75) {
    greenFlags.push(`消息量高度均衡（平衡度 ${interaction.balanceScore}/100），双方投入对等。`);
  }
  if (first && second && first.medianReplySeconds > 0 && second.medianReplySeconds > 0 &&
    first.medianReplySeconds < 300 && second.medianReplySeconds < 300) {
    greenFlags.push(`双方中位回复都在 5 分钟内（${Math.round(first.medianReplySeconds)}s / ${Math.round(second.medianReplySeconds)}s），彼此都很重视即时回应。`);
  }
  if (sentiment.distribution.positiveRatio >= 35 && sentiment.distribution.negativeRatio <= 10) {
    greenFlags.push(`正面情绪占比 ${sentiment.distribution.positiveRatio}%、负面仅 ${sentiment.distribution.negativeRatio}%，整体氛围健康。`);
  }
  if (petNames.length && petNames[0].count >= 10) {
    greenFlags.push(`爱称使用频繁（「${petNames[0].name}」出现 ${petNames[0].count} 次），亲昵感强。`);
  }
  if (temporal.lateNightRatio >= 8) {
    greenFlags.push(`深夜聊天占比 ${temporal.lateNightRatio}%，有不少愿意花时间的夜间长谈。`);
  }
  if (first && second && first.initiationRatio >= 35 && second.initiationRatio >= 35) {
    greenFlags.push(`对话发起基本对等（${first.initiationRatio}% / ${second.initiationRatio}%），不存在明显的单方面主动。`);
  }

  // 红灯：值得留意的关系压力信号
  if (interaction.unansweredRate >= 30) {
    redFlags.push(`${interaction.unansweredRate}% 的消息未获直接回应，部分话题可能被忽略。`);
  }
  if (sentiment.distribution.negativeRatio >= 15) {
    redFlags.push(`负面情绪占比 ${sentiment.distribution.negativeRatio}%，情绪压力偏高。`);
  }
  if (first && second && first.medianReplySeconds > 0 && second.medianReplySeconds > 0) {
    const fast = Math.min(first.medianReplySeconds, second.medianReplySeconds);
    const slow = Math.max(first.medianReplySeconds, second.medianReplySeconds);
    if (fast < 300 && slow > 3600) {
      redFlags.push(`回复速度落差明显：一方中位 ${Math.round(fast)} 秒，另一方中位 ${formatDuration(slow)}，投入度不对等。`);
    }
  }
  if (first && second && Math.abs(first.initiationRatio - second.initiationRatio) >= 30) {
    const more = first.initiationRatio > second.initiationRatio ? first.name : second.name;
    redFlags.push(`${more} 发起了绝大多数对话（${Math.max(first.initiationRatio, second.initiationRatio)}%），主动性严重倾斜。`);
  }
  if (quarrelDays.length >= 4) {
    redFlags.push(`检测到 ${quarrelDays.length} 个明显冲突日，沟通摩擦较频繁。`);
  }

  // ---------- ⑧ 深度洞察总结 ----------
  const insights = [];
  if (first && second) {
    const opener = opens[first.name] >= opens[second.name] ? first : second;
    const closer = closes[first.name] >= closes[second.name] ? first : second;
    insights.push(`共识别 ${sessionStats.length} 轮对话，${opener.name} 更常开启话题（${opens[opener.name]} 次），${closer.name} 更常为对话收尾（${closes[closer.name]} 次）。`);
  }
  const burstLeader = senders.reduce((best, s) =>
    (!best || bursts[s].count > bursts[best].count ? s : best), null);
  if (burstLeader && bursts[burstLeader].count > 0) {
    insights.push(`${burstLeader} 有 ${bursts[burstLeader].count} 次连发消息（单次最多 ${bursts[burstLeader].maxLen} 条），表达欲更强或更着急。`);
  }
  if (petNames.length) {
    const top = petNames.slice(0, 3).map((p) => `「${p.name}」×${p.count}`).join('、');
    insights.push(`双方爱称统计：${top}。`);
  }
  const nightFirst = greetings.reduce((best, g) => (!best || g.night > best.night ? g : best), null);
  if (nightFirst && nightFirst.night > 0) {
    insights.push(`${nightFirst.name} 是更常道晚安的一方（${nightFirst.night} 次），睡前仪式感主要由 TA 维系。`);
  }
  if (quarrelDays.length) {
    insights.push(`冲突最集中的一天是 ${quarrelDays[0].date}（${quarrelDays[0].neg} 条负面消息），可回顾当天是否出现了未化解的分歧。`);
  }
  if (topics.length && topics[0].words.length && topics[1].words.length) {
    insights.push(`话题偏好存在差异：${topics[0].name} 常聊「${topics[0].words.slice(0, 3).map((w) => w.word).join('、')}」，${topics[1].name} 常聊「${topics[1].words.slice(0, 3).map((w) => w.word).join('、')}」。`);
  }

  return {
    dynamics: {
      sessions: sessionStats.length,
      opens: senders.map((name) => ({ name, count: opens[name], ratio: percent(opens[name], sessionStats.length) })),
      closes: senders.map((name) => ({ name, count: closes[name], ratio: percent(closes[name], sessionStats.length) })),
      avgLenByInitiator,
      maxSilenceMin
    },
    bursts: senders.map((name) => Object.assign({ name }, bursts[name])),
    petNames,
    greetings,
    quarrelDays,
    sweetDays,
    topics,
    typeDistribution,
    greenFlags,
    redFlags,
    insights
  };
}

// ============================================================================
// F. 关系趋势：活跃度演变 / 长度演变 / emoji 画像 / 敷衍回复 / 冷战破冰 / 情绪同步
// ============================================================================

/**
 * 关系趋势主函数：从时间演化与回应质量的角度看关系走向。
 * @param {Array} messages 已做情感标注的消息数组
 */
function analyzeTrends(messages) {
  const senders = [...new Set(messages.map((m) => m.sender))];
  const dated = messages
    .filter((m) => m.time && typeof m.time.getTime === 'function')
    .sort((a, b) => a.time.getTime() - b.time.getTime());

  // ---------- ① 活跃度趋势：按 7 天滚动桶（跨度长时按月） ----------
  let trend = null;
  if (dated.length >= 10) {
    const startMs = dated[0].time.getTime();
    const spanDays = (dated[dated.length - 1].time.getTime() - startMs) / 86400000;
    const useMonthly = spanDays > 168;
    const buckets = new Map();

    for (const m of dated) {
      if (!useMonthly) break;   // 周桶在下方单独按 idx 统计
      const label = dateKey(m.time).slice(0, 7);   // 月桶：YYYY-MM
      buckets.set(label, (buckets.get(label) || 0) + 1);
    }

    let series;
    if (useMonthly) {
      series = [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, count]) => ({ label: Number(k.slice(5, 7)) + '月', value: count }));
    } else {
      // 周桶：idx = 距第一条消息的整周数，label 取桶内第一天的 MM-DD
      const weeklyCount = new Map();
      for (const m of dated) {
        const idx = Math.floor((m.time.getTime() - startMs) / (7 * 86400000));
        weeklyCount.set(idx, (weeklyCount.get(idx) || 0) + 1);
      }
      series = [...weeklyCount.entries()].sort((a, b) => a[0] - b[0]).map(([idx, count]) => {
        const firstMsg = dated.find((m) =>
          Math.floor((m.time.getTime() - startMs) / (7 * 86400000)) === idx);
        return { label: dateKey(firstMsg.time).slice(5), value: count };
      });
    }

    // 趋势判定：前 1/3 均值 vs 后 1/3 均值
    const third = Math.max(1, Math.floor(series.length / 3));
    const earlyAvg = average(series.slice(0, third).map((s) => s.value));
    const lateAvg = average(series.slice(-third).map((s) => s.value));
    const changePct = earlyAvg > 0 ? round(((lateAvg - earlyAvg) / earlyAvg) * 100, 1) : 0;
    trend = {
      unit: useMonthly ? '月' : '周',
      buckets: series,
      earlyAvg: round(earlyAvg, 1),
      lateAvg: round(lateAvg, 1),
      changePct,
      direction: changePct > 15 ? 'rising' : changePct < -15 ? 'cooling' : 'stable'
    };
  }

  // ---------- ② 消息长度演变：按月统计每个人的平均字数 ----------
  const monthLen = new Map();   // month -> sender -> {sum, count}
  for (const m of messages) {
    if (m.type !== 'text') continue;
    const dk = dateKey(m.time);
    if (!dk) continue;
    const month = dk.slice(0, 7);
    if (!monthLen.has(month)) monthLen.set(month, {});
    const rec = monthLen.get(month);
    if (!rec[m.sender]) rec[m.sender] = { sum: 0, count: 0 };
    rec[m.sender].sum += String(m.content || '').length;
    rec[m.sender].count++;
  }
  const lengthMonths = [...monthLen.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, rec]) => {
      const values = {};
      for (const s of senders) {
        values[s] = rec[s] ? round(rec[s].sum / rec[s].count, 1) : null;
      }
      return { month: Number(month.slice(5, 7)) + '月', monthKey: month, values };
    });

  // ---------- ③ emoji 使用画像：每人高频 emoji ----------
  const emojiCounter = {};
  senders.forEach((s) => emojiCounter[s] = new Map());
  let emojiTotal = 0;
  for (const m of messages) {
    if (m.type !== 'text') continue;
    for (const emoji of extractEmojis(String(m.content || ''))) {
      emojiCounter[m.sender].set(emoji, (emojiCounter[m.sender].get(emoji) || 0) + 1);
      emojiTotal++;
    }
  }
  const emojiProfiles = senders.map((s) => {
    const top = [...emojiCounter[s].entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([emoji, count]) => ({
        emoji, count,
        tone: EMOJI_SCORES[emoji] > 0 ? 'positive' : EMOJI_SCORES[emoji] < 0 ? 'negative' : 'neutral'
      }));
    const total = [...emojiCounter[s].values()].reduce((a, b) => a + b, 0);
    return { name: s, total, top };
  });

  // ---------- ④ 敷衍回复率：相邻对话中用语气词应答的比例 ----------
  const perfunctory = {};
  const replyTotal = {};
  senders.forEach((s) => { perfunctory[s] = 0; replyTotal[s] = 0; });
  for (let i = 0; i < dated.length - 1; i++) {
    const cur = dated[i], next = dated[i + 1];
    if (cur.sender === next.sender) continue;
    if (!cur.time || !next.time) continue;
    const delta = (next.time.getTime() - cur.time.getTime()) / 1000;
    if (delta < 0 || delta > REPLY_WINDOW_MS / 1000) continue;
    replyTotal[next.sender]++;
    if (next.type === 'text' && isPerfunctory(next.content)) perfunctory[next.sender]++;
  }
  const perfunctoryStats = senders.map((s) => ({
    name: s,
    replies: replyTotal[s],
    count: perfunctory[s],
    rate: percent(perfunctory[s], replyTotal[s])
  }));

  // ---------- ⑤ 冷战破冰：超过 24 小时沉默后谁先开口 ----------
  const ICE_GAP_MS = 24 * 3600 * 1000;
  const iceBreakers = {};
  senders.forEach((s) => iceBreakers[s] = 0);
  const silences = [];
  for (let i = 1; i < dated.length; i++) {
    const gap = dated[i].time.getTime() - dated[i - 1].time.getTime();
    if (gap > ICE_GAP_MS) {
      iceBreakers[dated[i].sender]++;
      silences.push({
        days: round(gap / 86400000, 1),
        date: dateKey(dated[i].time),
        breaker: dated[i].sender
      });
    }
  }
  silences.sort((a, b) => b.days - a.days);
  const iceBreakerStats = senders.map((s) => ({ name: s, count: iceBreakers[s] }))
    .sort((a, b) => b.count - a.count);

  // ---------- ⑥ 情绪同步性：一方负面后，另一方 30 分钟内的反应 ----------
  const SYNC_WINDOW_MS = 30 * 60 * 1000;
  const syncByResponder = {};
  senders.forEach((s) => syncByResponder[s] = { comfort: 0, escalate: 0, neutral: 0 });
  let syncTotal = 0;
  for (let i = 0; i < dated.length - 1; i++) {
    const cur = dated[i], next = dated[i + 1];
    if (cur.sender === next.sender) continue;
    if (!cur.time || !next.time) continue;
    const label = (cur.sentiment || {}).label;
    if (label !== 'negative') continue;
    const delta = next.time.getTime() - cur.time.getTime();
    if (delta < 0 || delta > SYNC_WINDOW_MS) continue;
    const respLabel = (next.sentiment || {}).label;
    const rec = syncByResponder[next.sender];
    syncTotal++;
    if (respLabel === 'positive') rec.comfort++;
    else if (respLabel === 'negative') rec.escalate++;
    else rec.neutral++;
  }
  const moodSync = {
    total: syncTotal,
    byResponder: senders.map((s) => {
      const rec = syncByResponder[s];
      const responded = rec.comfort + rec.escalate + rec.neutral;
      return {
        name: s,
        comfort: rec.comfort,
        escalate: rec.escalate,
        neutral: rec.neutral,
        comfortRate: percent(rec.comfort, responded)
      };
    })
  };

  // ---------- ⑦ 红包 / 转账往来（类型数据存在时） ----------
  const money = senders.map((s) => {
    let redpacket = 0, transfer = 0;
    for (const m of messages) {
      if (m.sender !== s) continue;
      if (m.type === 'redpacket') redpacket++;
      else if (m.type === 'transfer') transfer++;
    }
    return { name: s, redpacket, transfer };
  }).filter((x) => x.redpacket + x.transfer > 0);

  // ---------- ⑧ 趋势洞察结论 ----------
  const insights = [];
  if (trend) {
    const dirText = trend.direction === 'rising' ? '聊天频率在上升'
      : trend.direction === 'cooling' ? '聊天频率明显回落'
      : '聊天频率保持稳定';
    insights.push(`按${trend.unit}统计：${dirText}（前段均值 ${trend.earlyAvg} 条/${trend.unit}，后段 ${trend.lateAvg} 条/${trend.unit}，变化 ${trend.changePct > 0 ? '+' : ''}${trend.changePct}%）。`);
  }
  if (lengthMonths.length >= 3) {
    const firstM = lengthMonths[0], lastM = lengthMonths[lengthMonths.length - 1];
    const diffs = senders.map((s) => ({
      name: s,
      delta: (lastM.values[s] || 0) - (firstM.values[s] || 0)
    }));
    const shrink = diffs.filter((d) => d.delta < -3);
    if (shrink.length) {
      insights.push(`消息长度变化：${shrink.map((d) => d.name).join('、')} 近期平均字数比早期短了 ${Math.abs(Math.min(...shrink.map((d) => d.delta)))} 字以上，表达欲可能有所下降。`);
    }
  }
  const mostPerfunctory = perfunctoryStats.slice().sort((a, b) => b.rate - a.rate)[0];
  if (mostPerfunctory && mostPerfunctory.rate > 0 && mostPerfunctory.replies >= 10) {
    insights.push(`${mostPerfunctory.name} 的回复中有 ${mostPerfunctory.rate}% 属于「嗯哦哈哈」式短应答，偶尔可能只是忙，比例过高则值得聊聊。`);
  }
  const topBreaker = iceBreakerStats[0];
  if (silences.length && topBreaker && topBreaker.count > 0) {
    insights.push(`共有 ${silences.length} 次超过一天的沉默，其中 ${topBreaker.name} ${topBreaker.count} 次主动破冰；最长一次沉默 ${silences[0].days} 天（${silences[0].date} 起，由 ${silences[0].breaker} 开口）。`);
  }
  if (syncTotal >= 5) {
    const comfortAll = moodSync.byResponder.reduce((a, r) => a + r.comfort, 0);
    const escalateAll = moodSync.byResponder.reduce((a, r) => a + r.escalate, 0);
    insights.push(`一方出现负面情绪后，另一方安抚 ${comfortAll} 次、跟着激动 ${escalateAll} 次，整体安抚率 ${percent(comfortAll, syncTotal)}%。`);
  }
  if (emojiProfiles.length === 2 && emojiProfiles[0].total > 0 && emojiProfiles[1].total > 0) {
    const [a, b] = emojiProfiles;
    if (a.top[0] && b.top[0]) {
      insights.push(`emoji 口头禅：${a.name} 最爱 ${a.top[0].emoji}（${a.top[0].count} 次），${b.name} 最爱 ${b.top[0].emoji}（${b.top[0].count} 次）。`);
    }
  }

  return {
    trend,
    lengthMonths,
    emojiProfiles,
    emojiTotal,
    perfunctory: perfunctoryStats,
    iceBreakers: iceBreakerStats,
    topSilences: silences.slice(0, 5),
    moodSync,
    money,
    insights
  };
}

// ============================================================================
// G. 关系判定：先判断两人是什么关系，再做对应解读（不做先入为主的情侣假设）
// ============================================================================

/** 关系类型定义与各类型下的亲密度措辞 */
const REL_TYPES = {
  couple: { label: '情侣', hint: '恋爱关系', intimacyTitle: '恋爱亲密度' },
  ambiguous: { label: '暧昧期', hint: '互有好感的过渡阶段', intimacyTitle: '暧昧指数' },
  close_friends: { label: '密友', hint: '无话不谈的好朋友', intimacyTitle: '友谊指数' },
  friends: { label: '朋友', hint: '日常朋友往来', intimacyTitle: '友谊指数' },
  colleagues: { label: '同事 / 同学', hint: '工作或学习伙伴', intimacyTitle: '合作融洽度' },
  family: { label: '家人', hint: '亲情关系', intimacyTitle: '亲情指数' }
};

/** 不同关系类型下亲密度等级的措辞（分数阈值一致，说法随关系变化） */
const INTIMACY_LEVELS = {
  couple: ['非常亲密', '关系稳固', '温和相处', '略有疏离', '需要关注'],
  ambiguous: ['互动热络', '互有好感', '不温不火', '渐渐转淡', '几无交集'],
  close_friends: ['无话不谈', '相处默契', '常有联系', '偶有联系', '渐行渐远'],
  friends: ['走得极近', '相处融洽', '日常来往', '偶有寒暄', '几乎断联'],
  colleagues: ['配合默契', '沟通顺畅', '例行沟通', '偶有交流', '交流不畅'],
  family: ['亲密无间', '常来常往', '时有联系', '联系较少', '疏于联系']
};

/** 工作 / 学习事务词（同事同学信号） */
const WORK_WORDS = [
  '开会', '加班', '领导', '老板', '甲方', '项目', '需求', '文档', '方案',
  '周报', '汇报', '上班', '下班', '打卡', '工资', 'offer', '面试', '上线',
  '评审', '绩效', '对接', '排期', 'bug', '同事', '部门', '客户', '会议',
  '简历', '作业', '考试', '老师', '上课', '自习', '绩点', '论文', '实习',
  '导师', 'deadline', '周会', '答辩'
];

/** 家庭话题词（家人信号） */
const FAMILY_WORDS = [
  '妈妈', '爸爸', '老妈', '老爸', '我妈', '我爸', '我们家', '家里', '回家',
  '爷爷', '奶奶', '外婆', '外公', '姥姥', '姥爷', '过年', '中秋', '团圆'
];

/** 朋友活动词（朋友信号） */
const FRIEND_WORDS = [
  '开黑', '上号', '游戏', '打球', '聚餐', '聚会', '剧本杀', '桌游',
  '喝一杯', '篮球', '足球', '约饭', '王者', '吃鸡', '双排', '五排'
];

/**
 * 情侣专属强信号词：出现即极强暗示恋爱关系（身份称谓 / 婚恋里程碑）。
 * 直接对全量消息计数，权重远高于一般亲密表达。
 */
const COUPLE_EXCLUSIVE_WORDS = [
  '男朋友', '女朋友', '对象', '老婆', '老公', '媳妇', '媳妇儿',
  '结婚', '领证', '求婚', '婚礼', '异地', '脱单', '官宣', '处对象', '见家长'
];

/**
 * 一般亲密表达词：恋爱高频但朋友偶用的词汇。
 * 同样直接对全量消息计数（不再依赖 top-20 关键词表，避免被其他话题挤出而漏计）。
 */
const INTIMATE_WORDS = [
  '想你', '爱你', '喜欢你', '抱抱', '亲亲', '亲一口', '么么', '么么哒', 'mua',
  '想见你', '吻', '贴贴', '牵手', '拥抱', '心肝', '宝儿', '我的宝', '想抱着你',
  '撒娇', '心疼你', '爱你哟', '爱死你', '好喜欢你', '亲亲抱抱'
];

/**
 * 关系判定主函数：用可解释的加权信号给每种关系类型打分，
 * softmax 归一化得到置信度，并输出正反证据供用户核查。
 */
function classifyRelationship(messages, ctx) {
  const { interaction, sentiment, temporal, keywords, deepDive } = ctx;

  // ---------- 词频统计（大小写不敏感，避免 'Bug' 漏计） ----------
  const countWords = (words) => {
    let n = 0;
    for (const m of messages) {
      if (m.type !== 'text') continue;
      const t = String(m.content || '').toLowerCase();
      for (const w of words) n += (t.match(new RegExp(escapeRegExp(w.toLowerCase()), 'g')) || []).length;
    }
    return n;
  };
  const workCount = countWords(WORK_WORDS);
  const familyCount = countWords(FAMILY_WORDS);
  const friendWordCount = countWords(FRIEND_WORDS);
  const laughCount = countWords(['哈哈', '笑死', '233', 'hhh']);
  const heartEmoji = countWords(['❤️', '❤', '💕', '💖', '💗', '💘', '💞', '💓', '🥰', '😍', '😘', '💋']);

  // 亲密表达与情侣专属词：直接对全量消息计数（不依赖 top-20 关键词，避免漏计）
  const intimateDirect = countWords(INTIMATE_WORDS);
  const exclusiveCount = countWords(COUPLE_EXCLUSIVE_WORDS);

  // ---------- 从既有统计中复用的亲密信号 ----------
  const petNameTotal = deepDive.petNames.reduce((s, p) => s + p.count, 0);
  const greetingTotal = deepDive.greetings.reduce((s, g) => s + g.morning + g.night, 0);
  const dailyAvg = temporal.avgPerActiveDay || 0;
  const replyFast = interaction.overallMedianReplySeconds > 0 &&
    interaction.overallMedianReplySeconds < 300;

  // ---------- 信号强度归一化：按「每百条文本消息出现次数」衡量 ----------
  const textCount = messages.filter((m) => m.type === 'text').length || 1;
  const I = (n) => (n / textCount) * 100;
  const petI = I(petNameTotal), intI = I(intimateDirect), heartI = I(heartEmoji);
  const exclI = I(exclusiveCount);
  const laughI = I(laughCount), workI = I(workCount);
  const familyI = I(familyCount), friendI = I(friendWordCount);
  const gpd = greetingTotal / (temporal.activeDays || 1);   // 每活跃天的问候数

  // ---------- 情侣计分（门槛调低 + 信号面拓宽） ----------
  // 专属词权重最高；一般亲密表达与爱称按强度累加；问候 / 秒回 / 均衡 / 深夜作加分项
  const couple = Math.min(100,
    Math.min(28, petI * 3.5) +           // 爱称
    Math.min(38, intI * 2.2) +           // 一般亲密表达（想你/抱抱/亲亲…）
    Math.min(24, exclI * 5) +            // 情侣专属词（老公老婆/对象/结婚…）
    Math.min(14, gpd * 7) +              // 早晚安仪式感
    Math.min(14, heartI * 2.5) +         // ❤️ 类表情
    Math.min(6, temporal.lateNightRatio * 0.4) +
    (replyFast ? 5 : 0) + (interaction.balanceScore > 70 ? 4 : 0));

  // ---------- 朋友类分数抑制：情侣同样高频「哈哈哈」「约饭」， ----------
  // 若已出现明显情侣信号，则朋友 / 密友解释要让位，避免误判
  const coupleSignals = petNameTotal + intimateDirect + exclusiveCount;
  const friendDamp = coupleSignals >= 8 ? 0.5 : coupleSignals >= 3 ? 0.75 : 1;

  // 暧昧 = 行为信号（问候 / 深夜 / 秒回 / 均衡）但缺少强情侣专属信号；
  // 当爱称与亲密表达已经很浓时按 0.55 抑制，避免与情侣并列
  const ambiguousBase = Math.min(100,
    Math.min(20, gpd * 6) + Math.min(15, temporal.lateNightRatio * 0.5) +
    (interaction.balanceScore > 70 ? 10 : 0) + (replyFast ? 12 : 0) +
    Math.min(8, heartI * 1.5) + Math.min(10, dailyAvg * 0.4));
  const ambiguous = Math.round(ambiguousBase *
    (coupleSignals > 10 || exclusiveCount > 2 ? 0.55 : 1));

  // 密友：朋友活动词 + 高频大笑 + 高频互动（乘以情侣信号抑制系数）
  const closeScore = Math.min(100,
    Math.min(45, friendI * 4) + Math.min(35, laughI * 2.5) +
    Math.min(20, dailyAvg * 0.5) + (interaction.balanceScore > 70 ? 10 : 0));
  const close_friends = Math.round(closeScore * friendDamp);
  // 普通朋友 = 相同信号的较低频解释：互动越频繁越偏向「密友」
  const friends = Math.min(100,
    Math.round(closeScore * (dailyAvg >= 8 ? 0.6 : 0.95) * friendDamp + (dailyAvg < 6 ? 10 : 0)));

  // 工作类同样受情侣信号抑制：「上班 / 下班」等弱工作词情侣聊天中也高频出现
  const colleagues = Math.round(Math.min(100,
    Math.min(60, workI * 2.5) + (dailyAvg < 10 ? 10 : 0) +
    (intimateDirect === 0 && petNameTotal === 0 ? 10 : 0)) * friendDamp);

  const family = Math.min(100,
    Math.min(50, familyI * 6) + Math.min(15, temporal.activeDays * 0.2) +
    (intimateDirect === 0 && petNameTotal === 0 && greetingTotal < 10 ? 8 : 0));

  const scores = { couple, ambiguous, close_friends, friends, colleagues, family };

  // ---------- 选出最高分类型，softmax 计算置信度 ----------
  const ranked = Object.entries(scores)
    .map(([type, score]) => ({ type, score: round(score, 1) }))
    .sort((a, b) => b.score - a.score);
  const top = ranked[0];
  const T = 12;   // 温度参数：分数差 25 分以上即给出高置信度
  const expSum = ranked.reduce((s, r) => s + Math.exp(r.score / T), 0);
  let confidence = Math.round((Math.exp(top.score / T) / (expSum || 1)) * 100);
  confidence = Math.min(95, confidence);

  // ---------- 证据生成（正证据支持判定，反证据为竞争类型的最强信号） ----------
  const signalPool = [
    { text: `爱称共出现 ${petNameTotal} 次（如「${deepDive.petNames[0] ? deepDive.petNames[0].name : ''}」）`, supports: ['couple', 'ambiguous'], weight: petNameTotal * 4 },
    { text: `「想你 / 爱你 / 抱抱 / 亲亲」等亲密表达 ${intimateDirect} 次`, supports: ['couple', 'ambiguous'], weight: intimateDirect * 3 },
    { text: `情侣专属词（对象 / 老公老婆 / 结婚 / 异地等）出现 ${exclusiveCount} 次`, supports: ['couple'], weight: exclusiveCount * 5 },
    { text: `早安 / 晚安问候合计 ${greetingTotal} 次`, supports: ['couple', 'ambiguous'], weight: greetingTotal * 1.5 },
    { text: `深夜消息占比 ${temporal.lateNightRatio}%，有较多夜间长谈`, supports: ['couple', 'ambiguous'], weight: temporal.lateNightRatio },
    { text: `❤️ 类表情 ${heartEmoji} 次`, supports: ['couple', 'ambiguous'], weight: heartEmoji * 1.5 },
    { text: `高频「哈哈哈」式互动 ${laughCount} 次，朋友式轻松氛围`, supports: ['close_friends', 'friends'], weight: laughCount * 0.8 },
    { text: `朋友活动词（开黑 / 聚会 / 约饭等）${friendWordCount} 次`, supports: ['close_friends', 'friends'], weight: friendWordCount * 2.5 },
    { text: `工作 / 学习事务词 ${workCount} 次，话题偏事务性`, supports: ['colleagues'], weight: workCount * 2.5 },
    { text: `家庭话题词 ${familyCount} 次`, supports: ['family'], weight: familyCount * 3 },
    { text: `中位回复仅 ${interaction.overallMedianReplyText}，即时回应说明关系紧密`, supports: ['couple', 'ambiguous', 'close_friends'], weight: replyFast ? 10 : 0 },
    { text: `日均消息 ${dailyAvg} 条，互动频率高`, supports: ['couple', 'ambiguous', 'close_friends'], weight: Math.min(15, dailyAvg * 0.4) }
  ].filter((s) => s.weight > 0);

  const positive = signalPool
    .filter((s) => s.supports.includes(top.type))
    .sort((a, b) => b.weight - a.weight).slice(0, 5).map((s) => s.text);
  const competing = ranked[1];
  const negative = signalPool
    .filter((s) => s.supports.includes(competing.type) && !s.supports.includes(top.type))
    .sort((a, b) => b.weight - a.weight).slice(0, 3).map((s) => s.text + `（${REL_TYPES[competing.type].label}特征）`);

  // ---------- 例外提示 ----------
  const caveats = [];
  if (interaction.participants.length > 2) {
    caveats.push(`检测到 ${interaction.participants.length} 位参与者（可能含系统消息发送者），双人关系判定仅供参考`);
  }
  if (messages.length < 50) {
    caveats.push('消息样本较少，判定结果置信度有限');
  }
  if (confidence < 55) {
    caveats.push('各类型信号接近，判定倾向性不强');
  }

  return {
    type: top.type,
    label: REL_TYPES[top.type].label,
    hint: REL_TYPES[top.type].hint,
    intimacyTitle: REL_TYPES[top.type].intimacyTitle,
    confidence,
    scores: ranked,
    evidence: { positive, negative },
    caveats
  };
}

// ============================================================================
// 主入口
// ============================================================================

/**
 * 对解析后的消息执行完整分析。
 * @param {Array} messages 解析器输出的 {sender, time, content, type} 数组
 * @returns {Object} 完整分析结果（可直接 JSON 序列化传给前端）
 */
function analyze(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { error: '没有可分析的消息，请检查文件格式或数据内容。' };
  }

  // 兼容未提供 type 字段的输入：默认按文本消息处理
  const normalized = messages.map((m) => Object.assign({}, m, { type: m.type || 'text' }));

  // 情感标注（仅文本消息参与情感计算）
  const annotated = annotateMessages(normalized);
  const dated = annotated.filter((m) => m.time);

  const interaction = analyzeInteraction(annotated);
  const sentiment = analyzeSentiment(annotated);
  const temporal = analyzeTemporal(annotated);
  const keywords = analyzeKeywords(annotated);
  const stages = analyzeStages(dated, sentiment.daily);
  const deepDive = analyzeDeepDive(annotated, interaction, sentiment, temporal);
  const trends = analyzeTrends(annotated);
  // 先判定关系类型，再让亲密度措辞与洞察解读跟随判定结果
  const relationship = classifyRelationship(annotated, { interaction, sentiment, temporal, keywords, deepDive });
  const intimacy = calculateIntimacy(interaction, sentiment, temporal, keywords, relationship);
  // 核心洞察 = 基础洞察 + 深度洞察与趋势分析中最有代表性的结论
  const insights = generateInsights(interaction, sentiment, temporal, intimacy, keywords, relationship)
    .concat(deepDive.insights.slice(0, 1), trends.insights.slice(0, 2));

  const timeRange = dated.length
    ? {
        start: dateKey(new Date(Math.min(...dated.map((m) => m.time.getTime())))),
        end: dateKey(new Date(Math.max(...dated.map((m) => m.time.getTime()))))
      }
    : null;

  return {
    overview: {
      totalMessages: annotated.length,
      textMessages: annotated.filter((m) => m.type === 'text').length,
      participantCount: interaction.participants.length,
      participants: interaction.participants.map((p) => p.name),
      timeRange,
      activeDays: temporal.activeDays,
      dataQuality: percent(dated.length, annotated.length)
    },
    interaction: Object.assign({}, interaction, { allReplyTimes: undefined }),
    sentiment,
    temporal,
    keywords,
    stages,
    deepDive,
    trends,
    relationship,
    intimacy,
    insights
  };
}

module.exports = {
  analyze,
  analyzeInteraction,
  analyzeSentiment,
  analyzeTemporal,
  analyzeKeywords,
  analyzeStages,
  analyzeDeepDive,
  analyzeTrends,
  classifyRelationship,
  calculateIntimacy,
  generateInsights,
  dateKey,
  median,
  average,
  round,
  percent,
  formatDuration
};
