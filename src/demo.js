/**
 * demo.js —— 内置演示数据生成器
 *
 * 生成一段约 4 个月的双人聊天记录，包含：
 *   - 热络期 → 平稳期 → 波动期 → 回升期 四个阶段
 *   - 早晚活跃、部分深夜长谈的时间分布
 *   - 正面 / 中性 / 负面混合情绪，以及 emoji、媒体消息
 *
 * 使用固定种子的伪随机数，保证每次生成的演示结果一致。
 * 所有数据均为虚构，仅用于体验程序功能。
 */

'use strict';

const { classifyMessage } = require('./parsers');

/** 线性同余伪随机数生成器（固定种子，结果可复现） */
function createRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const PEOPLE = ['林小满', '陈屿'];

/** 正面语料池 */
const POSITIVE_TEXTS = [
  '早安呀，今天天气好好 ☀️', '昨晚睡得好吗？想你了', '今天超开心，跟你说个好消息！',
  '你发的照片好好看 ❤️', '哈哈哈哈太逗了', '晚上一起去吃饭吧，我请你',
  '亲爱的你真好 😊', '刚看到一句很温柔的话，想分享给你', '晚安，梦里见 🌙',
  '今天也很喜欢你', '抱抱，辛苦啦', '周末有空吗？好想见你',
  '这个餐厅看起来很不错，我们下次去', '有你在我就很安心', '宝贝早安！',
  '谢谢你记得我说过的话 🥰', '哈哈哈你太可爱了', '今天一切都顺利，开心',
  '想和你一直在一起', '无论怎样我都支持你'
];

/** 中性语料池 */
const NEUTRAL_TEXTS = [
  '在吗？', '好的，我知道了', '你现在忙吗？', '我刚到家', '吃了吗？',
  '今天开了三个会，好长', '明天几点见面？', '这个文件我发你邮箱了',
  '我看看再回复你', '嗯嗯', '稍等一下', '周末你有什么安排？',
  '路上注意安全', '我先把事情处理完', '这道题怎么做？', '晚点聊',
  '刚洗完澡', '手机快没电了', '你在干嘛？', '明天要早起'
];

/** 负面语料池 */
const NEGATIVE_TEXTS = [
  '今天好累啊，有点心累', '你怎么又不回我消息，有点失落', '我有点难过',
  '刚才做的事真的很失望', '我们能不能好好说话？', '感觉你最近很冷淡',
  '有点烦，先不聊了', '对不起，是我不好', '我睡不着，心里有点乱',
  '你这样让我很尴尬', '算了，不说了', '我真的很生气',
  '今天压力好大，快崩溃了', '被气到了 😤', '有些话我不知道该怎么说',
  '为什么总是这样', '我觉得很委屈', '等了你好久，有点伤心'
];

/** 媒体消息池 */
const MEDIA_TEXTS = ['[图片]', '[语音]', '[表情]', '[视频]', '[图片]', '[语音]'];

/** 根据阶段返回当天的消息量与正面倾向 */
function phaseProfile(dayIndex) {
  if (dayIndex < 30) return { volume: 14, positive: 0.62, negative: 0.06 }; // 热络期
  if (dayIndex < 60) return { volume: 10, positive: 0.52, negative: 0.10 }; // 平稳期
  if (dayIndex < 90) return { volume: 6, positive: 0.32, negative: 0.28 };  // 波动期
  return { volume: 11, positive: 0.58, negative: 0.09 };                    // 回升期
}

/** 生成一条消息的小时：早晚双峰 + 少量深夜 */
function pickHour(rand) {
  const r = rand();
  if (r < 0.18) return 7 + Math.floor(rand() * 3);      // 早间
  if (r < 0.42) return 12 + Math.floor(rand() * 3);     // 午间
  if (r < 0.88) return 19 + Math.floor(rand() * 4);     // 晚间高峰
  return rand() < 0.5 ? 23 : Math.floor(rand() * 5);    // 深夜
}

/** 从语料池按权重抽取一条文本 */
function pickText(rand, profile) {
  const r = rand();
  if (r < 0.08) return MEDIA_TEXTS[Math.floor(rand() * MEDIA_TEXTS.length)];
  if (r < 0.08 + profile.positive) return POSITIVE_TEXTS[Math.floor(rand() * POSITIVE_TEXTS.length)];
  if (r < 0.08 + profile.positive + profile.negative) return NEGATIVE_TEXTS[Math.floor(rand() * NEGATIVE_TEXTS.length)];
  return NEUTRAL_TEXTS[Math.floor(rand() * NEUTRAL_TEXTS.length)];
}

/** 生成演示消息数组，格式为解析器统一结构 */
function generateDemoMessages() {
  const rand = createRandom(20260315);
  const messages = [];
  const start = new Date(2024, 2, 1); // 2024-03-01

  for (let day = 0; day < 120; day++) {
    const profile = phaseProfile(day);
    // 每周略有起伏，周末更活跃
    const current = new Date(start.getTime() + day * 86400000);
    const weekday = current.getDay();
    const weekendBoost = weekday === 0 || weekday === 6 ? 1.35 : 1;
    const count = Math.max(1, Math.round(profile.volume * weekendBoost * (0.65 + rand() * 0.7)));

    const dayMessages = [];
    for (let i = 0; i < count; i++) {
      const hour = pickHour(rand);
      const minute = Math.floor(rand() * 60);
      const second = Math.floor(rand() * 60);
      const time = new Date(current.getFullYear(), current.getMonth(), current.getDate(), hour, minute, second);
      const content = pickText(rand, profile);
      dayMessages.push({
        sender: PEOPLE[Math.floor(rand() * 2)],
        time,
        content,
        // 与解析器输出结构保持一致：媒体消息不参与情感计算
        type: classifyMessage(content)
      });
    }
    dayMessages.sort((a, b) => a.time - b.time);
    messages.push(...dayMessages);
  }

  return messages;
}

/** 生成可直接导入的 TXT 文本（便于用户查看格式） */
function generateDemoTXT() {
  const messages = generateDemoMessages();
  return messages.map((m) => {
    const d = m.time;
    const ts = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    return `${ts} ${m.sender}\n${m.content}`;
  }).join('\n\n');
}

module.exports = { generateDemoMessages, generateDemoTXT, PEOPLE };
