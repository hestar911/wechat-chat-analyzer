/**
 * sentiment.js —— 本地中文情感分析器
 *
 * 完全离线运行：内置情感词典 + 否定词 + 程度副词 + emoji 映射，
 * 不调用任何外部 API，聊天内容不会离开本机。
 *
 * 打分流程（逐字符扫描）：
 *   1. 按首字索引快速匹配词典词条（避免 O(词典大小 × 文本长度) 的暴力扫描）
 *   2. 向前查看 4 个字符，识别否定词（"不开心" → 反转）
 *   3. 向前查看 3 个字符，识别程度副词（"非常开心" → 放大）
 *   4. 叠加 emoji / 表情符号情感分
 *   5. 用 sqrt(文本长度) 做长度归一化，避免长消息天然占优
 *   6. 将原始分映射到 [-1, 1] 并给出 正面 / 中性 / 负面 标签
 */

'use strict';

// ============================================================================
// 情感词典：权重绝对值代表情感强度，正数正面 / 负数负面
// ============================================================================

/** 正面词条（权重 1~3） */
const POSITIVE_WORDS = {
  // 通用喜悦
  '开心': 3, '快乐': 3, '高兴': 3, '兴奋': 3, '欢喜': 3, '愉悦': 2, '愉快': 2,
  '美好': 2, '幸福': 3, '甜蜜': 3, '温暖': 2, '舒服': 2, '惬意': 2, '满足': 2,
  '喜欢': 3, '热爱': 3, '爱': 3, '爱你': 3, '喜爱': 2, '中意': 2, '心动': 3,
  '想念': 2, '想你': 3, '思念': 2, '牵挂': 2, '在乎': 2, '珍惜': 2,
  // 夸奖与认可
  '好': 2, '很好': 2, '太好': 3, '超级好': 3, '棒': 3, '很棒': 3, '厉害': 2,
  '优秀': 2, '完美': 3, '漂亮': 2, '好看': 2, '帅': 2, '可爱': 2, '温柔': 2,
  '体贴': 2, '贴心': 2, '善良': 2, '聪明': 2, '能干': 2, '靠谱': 2, '厉害了': 3,
  '不错': 2, '可以': 1, '满意': 2, '赞': 2, '点赞': 2, '服了': 1,
  // 关系正向
  '亲爱的': 3, '宝贝': 3, '宝宝': 2, '乖': 2, '抱抱': 2, '亲亲': 3, '想见': 2,
  '见面': 1, '一起': 1, '陪伴': 2, '陪你': 2, '等你': 1, '一起走': 2,
  '晚安': 2, '早安': 2, '爱你哟': 3, '一直在': 2, '永远': 2, '一辈子': 3,
  '纪念日': 2, '生日快乐': 3, '祝福': 2, '恭喜': 2, '加油': 2, '支持': 2,
  // 轻松语气
  '哈哈': 2, '呵呵': 0, '嘿嘿': 2, '嘻嘻': 2, '哈哈哈哈': 3, '笑死': 2,
  '好玩': 2, '有趣': 2, '搞笑': 2, '开心果': 2, '顺利': 2, '成功': 2,
  '谢谢': 2, '感谢': 2, '辛苦了': 1, '麻烦你': 0, '好的': 1, '收到': 1,
  '没问题': 2, '放心': 2, '安心': 2, '踏实': 2, '期待': 2, '希望': 1
};

/** 负面词条（权重 1~3，取负） */
const NEGATIVE_WORDS = {
  '难过': 3, '伤心': 3, '痛苦': 3, '难受': 2, '不舒服': 2, '委屈': 3,
  '生气': 3, '愤怒': 3, '气死': 3, '恼火': 2, '烦躁': 2, '烦': 2, '讨厌': 3,
  '失望': 3, '绝望': 3, '崩溃': 3, '压抑': 2, '窒息': 3, '焦虑': 2, '紧张': 2,
  '担心': 2, '害怕': 2, '恐惧': 2, '不安': 2, '心累': 3, '疲惫': 2, '累': 1,
  '无聊': 2, '没意思': 2, '乏味': 2, '孤单': 2, '孤独': 3, '寂寞': 2,
  '失落': 2, '郁闷': 2, '沮丧': 2, '灰心': 2, '无奈': 2, '纠结': 1,
  '后悔': 2, '遗憾': 2, '抱歉': 1, '对不起': 2, '内疚': 2, '自责': 2,
  '吵架': 3, '冷战': 3, '分手': 3, '分开': 2, '离婚': 3, '劈腿': 3, '骗': 2,
  '欺骗': 3, '谎言': 2, '背叛': 3, '背叛我': 3, '不在乎': 2, '冷漠': 2,
  '忽略': 2, '忽视': 2, '敷衍': 2, '冷淡': 2, '疏远': 2, '误会': 2,
  '讨厌你': 3, '烦死': 3, '滚': 3, '闭嘴': 3, '够了': 2, '随便你': 2,
  '差': 2, '很差': 3, '太差': 3, '糟糕': 3, '烂': 3, '垃圾': 3, '恶心': 3,
  '丑': 2, '难看': 2, '讨厌死了': 3, '不行': 1, '没办法': 1, '可惜': 1,
  '问题': 1, '麻烦': 1, '困难': 1, '压力': 2, '加班': 1, '生病': 2, '疼': 1,
  '哭': 2, '哭了': 2, '流泪': 2, '睡不着': 2, '失眠': 2, '噩梦': 2
};

/** 否定词：命中后将其后方的情感词符号反转 */
const NEGATIONS = [
  '不', '没', '没有', '无', '别', '未', '并非', '不是', '不用', '不要',
  '不会', '不能', '不曾', '从不', '从不曾', '一点不', '一点也不', '根本不',
  '并不', '没那么', '没什么', '谈不上', '毫无', '全无', '绝不'
];
// 注意：这里刻意不收录单字「非」。否则程度副词「非常」会被误判为否定。

/** 程度副词：命中后放大情感强度 */
const DEGREE_WORDS = {
  '非常': 1.8, '特别': 1.8, '超级': 2.0, '极其': 2.0, '极为': 1.8,
  '太': 1.6, '巨': 1.8, '超': 1.7, '很': 1.4, '十分': 1.6, '相当': 1.3,
  '格外': 1.4, '尤其': 1.4, '最': 1.8, '更': 1.2, '挺': 1.2, '蛮': 1.2,
  '有点': 0.6, '有些': 0.6, '稍微': 0.5, '略': 0.5, '稍稍': 0.5,
  '有点儿': 0.6, '稍微有点': 0.5, '不太': 0.5
};

/** emoji / 颜文字情感分 */
const EMOJI_SCORES = {
  '😊': 2, '😄': 2, '😃': 2, '😁': 2, '😂': 2, '🤣': 2, '😆': 2,
  '🥰': 3, '😍': 3, '❤️': 3, '❤': 3, '💕': 3, '💖': 3, '💗': 3, '💘': 3,
  '💞': 3, '💓': 3, '💝': 3, '👍': 2, '👏': 2, '🙌': 2, '🤝': 1,
  '✨': 1, '🌟': 1, '🎉': 2, '🎊': 2, '🌹': 2, '🌸': 1, '☺️': 2,
  '😢': -2, '😭': -3, '😔': -2, '😞': -2, '😟': -2, '😠': -3, '😡': -3,
  '😤': -2, '😒': -2, '😩': -2, '😫': -2, '🥺': -1, '😱': -2, '😨': -2,
  '👎': -2, '💔': -3, '😑': -2, '🙁': -2, '😣': -2, '😖': -2,
  ':)': 1, ':-)': 1, '(^_^)': 2, '(*^▽^*)': 2, 'QAQ': -2, 'T_T': -3,
  'ToT': -3, 'Orz': -1, ':-(': -2, ':-|': -1
};

/** 合并词典并建立首字索引，便于 O(文本长度) 扫描 */
function buildLexiconIndex() {
  const index = new Map();
  const add = (word, weight) => {
    // 过滤权重为 0 的中性词，避免干扰
    if (!word || weight === 0) return;
    const first = word[0];
    if (!index.has(first)) index.set(first, []);
    index.get(first).push({ word, weight });
  };
  for (const [w, s] of Object.entries(POSITIVE_WORDS)) add(w, s);
  for (const [w, s] of Object.entries(NEGATIVE_WORDS)) add(w, -s);
  // 长词优先，避免 "好" 抢在 "很好" 前面命中
  for (const list of index.values()) list.sort((a, b) => b.word.length - a.word.length);
  return index;
}

const LEXICON_INDEX = buildLexiconIndex();

// ============================================================================
// 打分核心
// ============================================================================

/** 检查 text 在 pos 之前的窗口内是否出现否定词 */
function hasNegationBefore(text, pos) {
  const start = Math.max(0, pos - 4);
  const window = text.slice(start, pos);
  return NEGATIONS.some((n) => window.includes(n));
}

/** 提取 pos 之前窗口内最强程度副词倍率 */
function degreeMultiplierBefore(text, pos) {
  const start = Math.max(0, pos - 3);
  const window = text.slice(start, pos);
  let multiplier = 1;
  for (const [word, mult] of Object.entries(DEGREE_WORDS)) {
    if (window.includes(word)) {
      // 取偏离 1 最远的倍率（放大或缩小都优先）
      if (Math.abs(mult - 1) > Math.abs(multiplier - 1)) multiplier = mult;
    }
  }
  return multiplier;
}

/**
 * 对单条消息打分。
 * @returns {{score:number, label:'positive'|'negative'|'neutral', hits:number, raw:number}}
 */
function scoreMessage(content) {
  const text = String(content || '').trim();
  if (!text) return { score: 0, label: 'neutral', hits: 0, raw: 0 };

  let raw = 0;
  let hits = 0;

  // ① 词典词条扫描
  for (let i = 0; i < text.length; i++) {
    const candidates = LEXICON_INDEX.get(text[i]);
    if (!candidates) continue;

    let matched = null;
    for (const c of candidates) {
      if (text.startsWith(c.word, i)) { matched = c; break; }
    }
    if (!matched) continue;

    let value = matched.weight;
    // 向前看否定词，反转符号（衰减系数 0.8，保留残余倾向）
    if (hasNegationBefore(text, i)) value = -value * 0.8;
    // 向前看程度副词，放大或缩小
    value *= degreeMultiplierBefore(text, i);
    raw += value;
    hits++;
    // 跳过已匹配词条，避免重复计数（如 "很好" 不再重复计 "好"）
    i += matched.word.length - 1;
  }

  // ② emoji / 颜文字扫描
  // 按长度降序排列，逐字符单遍扫描并跳过已消费区间，
  // 避免 "❤️" 同时被 "❤️" 和 "❤" 重复计分。
  const emojiEntries = Object.entries(EMOJI_SCORES).sort((a, b) => b[0].length - a[0].length);
  for (let i = 0; i < text.length; i++) {
    let consumed = 0;
    for (const [emoji, score] of emojiEntries) {
      if (text.startsWith(emoji, i)) {
        raw += score;
        hits++;
        consumed = emoji.length;
        break;
      }
    }
    if (consumed > 1) i += consumed - 1;
  }

  // ③ 长度归一化：sqrt 抑制长消息的天然优势，同时保留强度信息
  const normalized = hits > 0 ? raw / Math.sqrt(Math.max(1, text.length)) : 0;
  // ④ 映射到 [-1, 1]，使用 tanh 平滑极端值
  const score = Math.tanh(normalized / 2.2);

  let label = 'neutral';
  if (score > 0.12) label = 'positive';
  else if (score < -0.12) label = 'negative';

  return { score: Math.round(score * 1000) / 1000, label, hits, raw: Math.round(raw * 100) / 100 };
}

/** 批量打分，返回附带情感字段的消息数组 */
function annotateMessages(messages) {
  return messages.map((m) => {
    const sentiment = m.type === 'text'
      ? scoreMessage(m.content)
      : { score: 0, label: 'neutral', hits: 0, raw: 0 };
    return Object.assign({}, m, { sentiment });
  });
}

// ============================================================================
// 导出
// ============================================================================

module.exports = {
  scoreMessage,
  annotateMessages,
  POSITIVE_WORDS,
  NEGATIVE_WORDS,
  NEGATIONS,
  DEGREE_WORDS,
  EMOJI_SCORES
};
