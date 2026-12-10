/**
 * analyzer.js —— 本地聊天关系分析引擎
 *
 * 四大分析维度：
 *   A. 互动模式：消息量、主动发起率、回复速度、未回复率、消息长度
 *   B. 情绪趋势：每日情感曲线、正负中性占比、情绪极值、时段情绪
 *   C. 时间习惯：小时分布、星期分布、热力图、深夜比例、连续天数
 *   D. 综合报告：亲密度评分、高频词、关系阶段划分、关键信号
 *
 * 所有计算均为纯函数式本地运算，不访问网络、不上传任何数据。
 */

'use strict';

const { annotateMessages } = require('./sentiment');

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

/** 综合亲密度评分（0~100）及分项拆解 */
function calculateIntimacy(interaction, sentiment, temporal, keywords) {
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
  let level;
  if (total >= 80) level = '非常亲密';
  else if (total >= 65) level = '关系稳固';
  else if (total >= 50) level = '温和相处';
  else if (total >= 35) level = '略有疏离';
  else level = '需要关注';

  return { score: total, level, components };
}

/** 生成一句话洞察 */
function generateInsights(interaction, sentiment, temporal, intimacy, keywords) {
  const insights = [];
  const [first, second] = interaction.participants;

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
  const intimacy = calculateIntimacy(interaction, sentiment, temporal, keywords);
  const insights = generateInsights(interaction, sentiment, temporal, intimacy, keywords);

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
  calculateIntimacy,
  generateInsights,
  dateKey,
  median,
  average,
  round,
  percent,
  formatDuration
};
