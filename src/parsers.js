/**
 * parsers.js —— 聊天记录多格式解析器
 *
 * 支持格式：
 *   1. TXT 文本导出（微信原生 / 聊天迁移工具 / 常见第三方格式）
 *   2. CSV / TSV 表格（含中文表头自动识别）
 *   3. HTML 网页存档（ChatSaver / 留痕 / 通用 div 结构）
 *   4. XLSX 工作簿（纯 Node 内置模块实现，无外部依赖）
 *
 * 统一输出结构：
 *   { sender: string, time: Date, content: string, type: 'text'|'media'|'system' }
 *
 * 设计原则：
 *   - 所有解析均在本地完成，不访问网络
 *   - 自动探测格式，失败时回退到通用解析
 *   - 系统消息与媒体消息单独标记，不参与情感计算
 */

'use strict';

const zlib = require('zlib');

// ============================================================================
// 通用工具函数
// ============================================================================

/** 去除 UTF-8 BOM 与行尾空白，统一换行符 */
function normalizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ');
}

/** HTML 实体解码（覆盖常见实体 + 数字实体） */
function decodeEntities(str) {
  if (typeof str !== 'string') return '';
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
    middot: '·', times: '×', divide: '÷', copy: '©',
    reg: '®', trade: '™', euro: '€', pound: '£', yen: '¥'
  };
  return str
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity) => {
      if (entity[0] === '#') {
        const isHex = entity[1] === 'x' || entity[1] === 'X';
        const code = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
        if (!Number.isNaN(code) && code >= 0 && code <= 0x10FFFF) {
          try { return String.fromCodePoint(code); } catch (_) { return full; }
        }
        return full;
      }
      return Object.prototype.hasOwnProperty.call(named, entity) ? named[entity] : full;
    });
}

/** 去除 HTML 标签，保留换行语义 */
function stripTags(html) {
  if (typeof html !== 'string') return '';
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]*>/g, '')
  );
}

/**
 * 将多种时间写法解析为 Date 对象。
 * 支持：2024-03-15 20:13:45 / 2024/3/15 8:13 / 2024年3月15日 20:13
 *      仅时间 20:13:45（需传入基准日期）
 *      Unix 时间戳（10 位秒 / 13 位毫秒，chatlog 等工具的数字时间）
 */
function parseTime(value, baseDate) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  let s = String(value).trim();
  if (!s) return null;

  // Unix 时间戳：10 位秒级 / 13 位毫秒级（微信 MSG 表 CreateTime 为 10 位秒）
  if (typeof value === 'number' || /^\d{10}(\.\d+)?$/.test(s) || /^\d{13}$/.test(s)) {
    const num = Number(value);
    if (num > 1000000000 && num < 40000000000) {
      const ms = num > 100000000000 ? num : num * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }

  // Excel 序列号日期（1900 日期系统）
  if (typeof value === 'number' || /^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      const ms = Math.round((serial - 25569) * 86400 * 1000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }

  // 中文日期格式
  s = s.replace(/年|\//g, '-').replace(/月/g, '-').replace(/日/g, ' ').trim();

  let datePart = null;
  let timePart = null;

  const fullMatch = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (fullMatch) {
    datePart = fullMatch;
    if (fullMatch[4] !== undefined) {
      timePart = [fullMatch[4], fullMatch[5], fullMatch[6] || '0'];
    }
  } else {
    const onlyTime = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (onlyTime && baseDate) {
      datePart = [null, baseDate.getFullYear(), baseDate.getMonth() + 1, baseDate.getDate()];
      timePart = [onlyTime[1], onlyTime[2], onlyTime[3] || '0'];
    }
  }

  if (!datePart) return null;
  const [, y, mo, d] = datePart;
  if (timePart === null) {
    // 只有日期，补零点到零点
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), 0, 0, 0, 0);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const [h, mi, se] = timePart;
  const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se), 0);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/** 判断消息类型：系统消息 / 媒体消息 / 文本 */
function classifyMessage(content) {
  const c = String(content || '').trim();
  if (!c) return 'system';
  if (/^(你已添加了|.*添加了你为好友|.*撤回了一条消息|.*加入了群聊|.*退出了群聊|.*邀请.*加入了群聊|你已.*为好友|.*拍了拍.*|以上是打招呼的内容|对方正在输入)/.test(c)) {
    return 'system';
  }
  if (/^\[(图片|语音|视频|文件|表情|动画表情|位置|名片|链接|小程序|语音通话|视频通话|红包|转账)\]$/.test(c)) {
    return 'media';
  }
  return 'text';
}

/** 清理昵称（去掉微信备注符号、群昵称前缀、chatlog 的 "(我)/(wxid_xxx)" 后缀等） */
function cleanSender(name) {
  if (typeof name !== 'string') return '未知';
  return name
    .trim()
    .replace(/^\[.*?\]\s*/, '')
    .replace(/^@/, '')
    // chatlog 纯文本格式写作「昵称(我)」或「昵称(wxid_xxx)」，只保留显示名
    .replace(/\((?:我|wxid[\w\-]*|[^()\s]*@chatroom)\)\s*$/, '')
    .slice(0, 40) || '未知';
}

/** 去重：相同时间 + 相同发送人 + 相同内容只保留一条 */
function deduplicate(messages) {
  const seen = new Set();
  return messages.filter((m) => {
    const key = `${m.sender}|${m.time ? m.time.getTime() : ''}|${m.content}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 按时间升序排序，无效时间放末尾 */
function sortMessages(messages) {
  return messages.sort((a, b) => {
    const ta = a.time ? a.time.getTime() : Infinity;
    const tb = b.time ? b.time.getTime() : Infinity;
    return ta - tb;
  });
}

// ============================================================================
// TXT 文本解析
// ============================================================================

/** 日期片段，例如 2024-03-15 / 2024/3/15 / 2024年3月15日 */
const DATE_PART = '\\d{4}[-/年]\\d{1,2}[-/月]\\d{1,2}日?';
/** 时钟片段，例如 20:13:45 */
const CLOCK_PART = '\\d{1,2}:\\d{2}(?::\\d{2})?';
/** 完整日期时间（时钟必填），避免可选组回溯导致截半匹配 */
const FULL_CLOCK = `${DATE_PART}[ T]${CLOCK_PART}`;

/**
 * 从整行中「先定位时间串」，再按时间串的位置切分昵称与正文。
 *
 * 之所以不用一整条复杂正则：可选组（秒数）会为了满足后续的冒号而回溯，
 * 导致 "2024-03-15 20:13:45 小明" 被截成时间=日期、昵称=20、正文=13:45 小明。
 * 先独立、贪婪地抽出最长合法时间串，可以彻底规避这类回溯问题。
 */
function extractTimeToken(line) {
  // ① 完整日期 + 时钟（最优先，最长匹配）
  let m = line.match(new RegExp(FULL_CLOCK));
  if (m) return { raw: m[0], index: m.index, end: m.index + m[0].length, clockOnly: false };

  // ② 仅日期
  m = line.match(new RegExp(DATE_PART));
  if (m) return { raw: m[0], index: m.index, end: m.index + m[0].length, clockOnly: false };

  // ③ 仅时钟（必须出现在行首，允许方括号包裹）
  m = line.match(new RegExp(`^\\[?(${CLOCK_PART})\\]?`));
  if (m) return { raw: m[1], index: m.index, end: m.index + m[0].length, clockOnly: true };

  return null;
}

/** 在字符串中查找第一个中/英文冒号的位置 */
function findColon(text) {
  const a = text.indexOf(':');
  const b = text.indexOf('：');
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

/** 尝试把一行解析为消息头，返回 {sender, time, content} 或 null */
function matchTxtHeader(line, knownSenders, baseDate) {
  const token = extractTimeToken(line);

  if (token) {
    const before = line.slice(0, token.index).replace(/[\[\s]$/, '').trim();
    const after = line.slice(token.end).replace(/^[\]\s]+/, '').trim();
    const time = parseTime(token.raw, token.clockOnly ? baseDate : null);
    if (!time) return null;

    let sender = '';
    let content = '';

    if (!before) {
      // 时间在行首：after 形如 "小明: 内容" 或 "小明"
      const colon = findColon(after);
      if (colon !== -1) {
        sender = after.slice(0, colon).trim();
        content = after.slice(colon + 1).trim();
      } else {
        sender = after;
      }
    } else {
      // 时间在中间：before 是昵称，after 可能以冒号开头（"昵称 时间: 内容"）
      sender = before;
      const colon = findColon(after);
      if (colon === 0) {
        content = after.slice(1).trim();
      } else if (colon > 0) {
        sender = after.slice(0, colon).trim() || before;
        content = after.slice(colon + 1).trim();
      } else {
        content = after;
      }
    }

    sender = cleanSender(sender);
    // 昵称过长或为空通常意味着这不是一条真正的消息头
    if (!sender || sender.length > 30) return null;
    knownSenders.add(sender);
    return { sender, time, content, clockOnly: token.clockOnly };
  }

  // 回退策略：若已识别出发送人，支持 "昵称: 内容"（无时间，沿用上一条时间）
  if (knownSenders.size > 0) {
    const colon = findColon(line);
    if (colon > 0) {
      const sender = cleanSender(line.slice(0, colon));
      if (knownSenders.has(sender)) {
        return {
          sender,
          time: baseDate ? new Date(baseDate.getTime()) : null,
          content: line.slice(colon + 1).trim(),
          clockOnly: false
        };
      }
    }
  }
  return null;
}

/** 解析 TXT 聊天记录 */
function parseTXT(text) {
  const lines = normalizeText(text).split('\n');
  const knownSenders = new Set();
  const messages = [];
  let current = null;
  let lastDate = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // 纯日期分隔行：2024-03-15 / 2024年3月15日
    if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?$/.test(line)) {
      lastDate = parseTime(line);
      continue;
    }

    // 纯「日期+时间」行：WeChatMsg（留痕）导出的系统消息只有一行时间戳
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2} \d{1,2}:\d{2}(:\d{2})?$/.test(line)) {
      if (current) {
        current.content = current.content.trim();
        current.type = classifyMessage(current.content);
        messages.push(current);
        current = null;
      }
      messages.push({ sender: '系统', time: parseTime(line), content: line, type: 'system' });
      lastDate = parseTime(line);
      continue;
    }

    if (!line) {
      // 空行：若当前消息已有内容，保留一个换行占位
      if (current && current.content) current.content += '\n';
      continue;
    }

    const header = matchTxtHeader(line, knownSenders, lastDate || (current && current.time));
    if (header) {
      if (current) {
        current.content = current.content.trim();
        current.type = classifyMessage(current.content);
        messages.push(current);
      }
      current = {
        sender: header.sender,
        time: header.time,
        content: header.content,
        type: 'text'
      };
      lastDate = current.time;
    } else if (current) {
      // 续行：追加到当前消息正文
      current.content += (current.content ? '\n' : '') + line;
    }
    // 无消息头且无当前消息 → 忽略（通常是导出文件的说明文字）
  }

  if (current) {
    current.content = current.content.trim();
    current.type = classifyMessage(current.content);
    messages.push(current);
  }

  return sortMessages(deduplicate(messages));
}

// ============================================================================
// CSV / TSV 解析
// ============================================================================

/** CSV 表头别名映射 */
const CSV_HEADER_ALIASES = {
  sender: ['sender', 'from', 'name', 'nickname', 'user', 'speaker', 'talker', 'strtalker', 'sendername', '发送人', '昵称', '用户', '发言人', '说话人', '姓名', '发送者', '联系人', '账号'],
  time: ['time', 'date', 'datetime', 'timestamp', 'createdat', 'createtime', 'strtime', '时间', '日期', '发送时间', '消息时间', '聊天时间', '创建时间', '时间戳'],
  content: ['content', 'message', 'text', 'msg', 'body', 'word', 'strcontent', '内容', '消息', '文本', '正文', '聊天内容', '消息内容', '话语', '文字'],
  type: ['type', 'msgtype', 'typename', '消息类型', '类型'],
  isSender: ['issender', 'is_send', '是否发送']
};

/** 规范化表头名称：小写、去空格与符号 */
function normalizeHeader(h) {
  return String(h || '').trim().toLowerCase().replace(/[\s_\-()（）]/g, '');
}

/** 根据别名猜测列索引 */
function guessColumns(headers) {
  const normalized = headers.map(normalizeHeader);
  const result = {};
  for (const [field, aliases] of Object.entries(CSV_HEADER_ALIASES)) {
    for (const alias of aliases) {
      const idx = normalized.indexOf(normalizeHeader(alias));
      if (idx !== -1) {
        result[field] = idx;
        break;
      }
    }
  }
  return result;
}

/** 解析 CSV 文本为二维数组（支持引号包裹、转义引号、字段内换行） */
function parseCSVRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = normalizeText(text);

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field); field = '';
      } else if (ch === '\n') {
        row.push(field); field = '';
        rows.push(row); row = [];
      } else {
        field += ch;
      }
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** 自动推断 CSV 分隔符 */
function detectDelimiter(text) {
  const firstLines = normalizeText(text).split('\n').slice(0, 5);
  const candidates = [',', '\t', ';', '|'];
  let best = ',';
  let bestCount = -1;
  for (const d of candidates) {
    const counts = firstLines.map((l) => l.split(d).length - 1);
    const avg = counts.reduce((a, b) => a + b, 0) / (counts.length || 1);
    const consistent = counts.every((c) => c === counts[0]) && counts[0] > 0;
    const score = avg + (consistent ? 10 : 0);
    if (score > bestCount) { bestCount = score; best = d; }
  }
  return best;
}

/** 解析 CSV / TSV 聊天记录 */
function parseCSV(text) {
  const delimiter = detectDelimiter(text);
  const rows = parseCSVRows(text, delimiter);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h).trim());
  const cols = guessColumns(headers);

  // 若表头无法识别，尝试按固定列序 时间,发送人,内容 / 发送人,时间,内容 推断
  if (cols.sender === undefined || cols.time === undefined || cols.content === undefined) {
    const h = headers.map(normalizeHeader);
    if (h.length >= 3) {
      if (/时间|date|time/.test(h[0])) {
        cols.time = 0; cols.sender = 1; cols.content = 2;
      } else {
        cols.sender = 0; cols.time = 1; cols.content = 2;
      }
    }
  }
  if (cols.content === undefined) return [];

  const messages = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rawContent = String(row[cols.content] ?? '').trim();
    if (!rawContent) continue;

    // 原始 MSG 表导出（IsSender + StrTalker）没有显示名列：
    // 用 IsSender 方向区分「我 / 对方」，避免所有消息都归到同一个人
    let sender;
    if (cols.isSender !== undefined && cols.sender !== undefined) {
      const isSelf = Number(String(row[cols.isSender]).trim()) === 1;
      const talkerName = cleanSender(row[cols.sender]);
      sender = isSelf ? '我' : talkerName;
    } else {
      sender = cleanSender(cols.sender !== undefined ? row[cols.sender] : '未知');
    }

    // 数字类型码（chatlog CSV 可能携带 Type 列）映射为占位文本
    const rawType = cols.type !== undefined ? String(row[cols.type]).trim() : '';
    let finalContent = rawContent;
    if (/^\d+$/.test(rawType)) {
      const subRaw = cols.subType !== undefined ? row[cols.subType] : 0;
      finalContent = wechatTypeText(Number(rawType), Number(subRaw) || 0, rawContent);
    }

    const time = cols.time !== undefined ? parseTime(row[cols.time]) : null;
    const type = classifyMessage(finalContent);
    messages.push({ sender, time, content: finalContent, type });
  }
  return sortMessages(deduplicate(messages));
}

// ============================================================================
// HTML 存档解析
// ============================================================================

/** 从一段 HTML 中提取可用文本 */
function htmlToText(html) {
  return stripTags(html)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** 解析 HTML 聊天存档 */
function parseHTML(text) {
  const src = normalizeText(text);
  const messages = [];

  // 策略 A：识别常见聊天工具的整条消息块
  // 典型结构：<div class="message ..."><span class="name">昵称</span><span class="time">时间</span><div class="content">内容</div></div>
  //
  // 注意：不能用 <\/\1> 直接收尾——HTML 里 message 块内部还有 div，
  // 非贪婪匹配会在内容的 </div> 处提前截断。这里改用「下一个消息块开始」作为终止边界。
  const BLOCK_HEAD = '<(?:div|li|article|section)\\b[^>]*\\bclass\\s*=\\s*["\'][^"\']*(?:message|msg|chat-item|chatitem|bubble|record|talk)[^"\']*["\'][^>]*>';
  const blockRegex = new RegExp(`${BLOCK_HEAD}([\\s\\S]*?)(?=${BLOCK_HEAD}|<\\/body>|$)`, 'gi');
  let match;
  let blockCount = 0;
  while ((match = blockRegex.exec(src)) !== null) {
    const block = match[1];
    if (block.length > 20000) continue;

    const nameMatch = block.match(/<[^>]*\b(?:class|id)\s*=\s*["'][^"']*(?:name|nick|sender|user|author|from)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
    const timeMatch = block.match(/<[^>]*\b(?:class|id)\s*=\s*["'][^"']*(?:time|date|timestamp)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
    // 内容类名不要包含宽泛的 message / msg，否则会误匹配外层容器
    const contentMatch = block.match(/<[^>]*\b(?:class|id)\s*=\s*["'][^"']*(?:content|text|body|msgtext|message-text|bubble-text)[^"']*["'][^>]*>([\s\S]*?)(?:<\/[^>]+>|$)/i);

    if (!nameMatch && !timeMatch && !contentMatch) continue;

    const sender = cleanSender(htmlToText(nameMatch ? nameMatch[1] : ''));
    const time = parseTime(htmlToText(timeMatch ? timeMatch[1] : ''));
    const content = htmlToText(contentMatch ? contentMatch[1] : block);
    if (!content || !sender) continue;

    messages.push({
      sender,
      time,
      content,
      type: classifyMessage(content)
    });
    blockCount++;
  }

  if (blockCount >= 2) {
    return sortMessages(deduplicate(messages));
  }

  // 策略 B：通用「昵称 时间 / 内容」成对 div 结构
  // 先剥离 script / style，再按块提取
  const cleaned = src
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
  const pairRegex = /<(?:div|p|li)\b[^>]*>([\s\S]{0,300}?)<\/(?:div|p|li)>/gi;
  const chunks = [];
  while ((match = pairRegex.exec(cleaned)) !== null) {
    const t = htmlToText(match[1]);
    if (t) chunks.push(t);
  }

  let currentSender = null;
  let currentTime = null;
  for (const chunk of chunks) {
    const headerMatch = chunk.match(/^(.{1,30}?)\s+(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?)\s*$/);
    if (headerMatch) {
      currentSender = cleanSender(headerMatch[1]);
      currentTime = parseTime(headerMatch[2]);
      continue;
    }
    if (currentSender && chunk) {
      messages.push({
        sender: currentSender,
        time: currentTime ? new Date(currentTime.getTime()) : null,
        content: chunk,
        type: classifyMessage(chunk)
      });
    }
  }

  if (messages.length >= 2) {
    return sortMessages(deduplicate(messages));
  }

  // 策略 C：HTML 本质是纯文本包裹的 TXT，退化为 TXT 解析
  const plain = htmlToText(cleaned);
  if (plain.length > 20) {
    const fallback = parseTXT(plain);
    if (fallback.length) return fallback;
  }
  return [];
}

// ============================================================================
// XLSX 解析（纯 Node 实现：ZIP 目录读取 + inflateRaw + XML 正则提取）
// ============================================================================

/** 读取 ZIP 中央目录，返回 {文件名: 局部头偏移} */
function readZipCentralDirectory(buffer) {
  const entries = {};
  // 定位 EOCD（End of Central Directory），最多回溯 64KB
  const searchStart = Math.max(0, buffer.length - 66000);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= searchStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return entries;

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  for (let i = 0; i < totalEntries; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const compression = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    entries[name] = { compression, compressedSize, localHeaderOffset };
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 从 ZIP 中提取指定文件内容 */
function extractZipEntry(buffer, entry) {
  if (!entry) return null;
  const offset = entry.localHeaderOffset;
  if (buffer.readUInt32LE(offset) !== 0x04034b50) return null;
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);

  try {
    if (entry.compression === 0) return compressed;
    if (entry.compression === 8) return zlib.inflateRawSync(compressed);
  } catch (_) { /* 解压失败则返回 null */ }
  return null;
}

/** 解析 XLSX 中的 sharedStrings.xml */
function parseSharedStrings(xml) {
  if (!xml) return [];
  const result = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRegex.exec(xml)) !== null) {
    // 拼接所有 <t> 片段，处理富文本分段
    const texts = [];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRegex.exec(m[1])) !== null) texts.push(decodeEntities(tm[1]));
    result.push(texts.join(''));
  }
  return result;
}

/** 将 Excel 列字母（A, B, ...）转为索引 */
function columnIndex(ref) {
  const letters = String(ref || '').match(/^[A-Z]+/);
  if (!letters) return -1;
  let idx = 0;
  for (const ch of letters[0]) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

/** 解析 XLSX 工作表 XML 为二维数组 */
function parseSheetXML(xml, sharedStrings) {
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRegex.exec(xml)) !== null) {
    const row = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
    let cm;
    while ((cm = cellRegex.exec(rm[1])) !== null) {
      const attrs = cm[1] || cm[3] || '';
      const body = cm[2] || '';
      const refMatch = attrs.match(/r="([A-Z]+\d+)"/);
      const idx = refMatch ? columnIndex(refMatch[1]) : row.length;
      const typeMatch = attrs.match(/t="([^"]+)"/);
      const type = typeMatch ? typeMatch[1] : 'n';

      let value = '';
      if (type === 's') {
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) value = sharedStrings[Number(vMatch[1])] ?? '';
      } else if (type === 'inlineStr') {
        const tMatch = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/);
        if (tMatch) value = decodeEntities(tMatch[1]);
      } else {
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) value = decodeEntities(vMatch[1]);
      }
      while (row.length < idx) row.push('');
      row[idx] = value;
    }
    rows.push(row);
  }
  return rows;
}

/** 解析 XLSX Buffer（Node Buffer） */
function parseXLSX(buffer) {
  if (!Buffer.isBuffer(buffer)) return [];
  const entries = readZipCentralDirectory(buffer);

  // 优先读取 sharedStrings，再读取第一个工作表
  const sharedXml = extractZipEntry(buffer, entries['xl/sharedStrings.xml']);
  const sharedStrings = parseSharedStrings(sharedXml ? sharedXml.toString('utf8') : null);

  const sheetNames = Object.keys(entries)
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!sheetNames.length) return [];

  const sheetXml = extractZipEntry(buffer, entries[sheetNames[0]]);
  if (!sheetXml) return [];
  const rows = parseSheetXML(sheetXml.toString('utf8'), sharedStrings);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h).trim());
  const cols = guessColumns(headers);
  if (cols.content === undefined) {
    if (headers.length >= 3) {
      if (/时间|date|time/i.test(headers[0])) { cols.time = 0; cols.sender = 1; cols.content = 2; }
      else { cols.sender = 0; cols.time = 1; cols.content = 2; }
    }
  }
  if (cols.content === undefined) return [];

  const messages = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const content = String(row[cols.content] ?? '').trim();
    if (!content) continue;
    messages.push({
      sender: cleanSender(cols.sender !== undefined ? row[cols.sender] : '未知'),
      time: cols.time !== undefined ? parseTime(row[cols.time]) : null,
      content,
      type: classifyMessage(content)
    });
  }
  return sortMessages(deduplicate(messages));
}

// ============================================================================
// JSON 解析（兼容 chatlog / WeChatMsg 等工具的导出）
// ============================================================================

/**
 * 微信消息类型码 → 占位文本。
 * 参考 chatlog PlainText 输出与微信 MSG 表 Type/SubType 定义，
 * 非文本消息转为占位符并标记为媒体类型，不参与情感计算。
 */
const WECHAT_TYPE_MAP = {
  3: '[图片]', 34: '[语音]', 43: '[视频]', 47: '[动画表情]',
  48: '[位置]', 51: '[状态]', 50: '[语音通话]', 10000: '[系统消息]'
};

const WECHAT_SUBTYPE_MAP = {
  '49:6': '[文件]', '49:8': '[GIF表情]', '49:19': '[合并转发]',
  '49:33': '[小程序]', '49:36': '[小程序]', '49:57': '[引用]',
  '49:63': '[视频号]', '49:87': '[群公告]', '49:2000': '[转账]',
  '49:2003': '[红包封面]', '49:default': '[分享]'
};

/** 将微信类型码转换为占位文本或原文 */
function wechatTypeText(type, subType, content) {
  const t = Number(type) || 0;
  if (t === 1) return String(content || '');
  if (t === 49) {
    const key = `49:${Number(subType) || 0}`;
    if (key === '49:57' && typeof content === 'string') {
      // 引用消息：XML 里提取 <title> 正文
      const m = content.match(/<title[><!?[\s\S]*?>([\s\S]*?)<\/title>/i) ||
        content.match(/<title>([\s\S]*?)<\/title>/i);
      const title = m ? decodeEntities(m[1]).replace(/<[^>]+>/g, '') : '';
      return title ? `[引用] ${title.trim()}` : '[引用]';
    }
    return WECHAT_SUBTYPE_MAP[key] || WECHAT_SUBTYPE_MAP['49:default'];
  }
  return Object.prototype.hasOwnProperty.call(WECHAT_TYPE_MAP, t) ? WECHAT_TYPE_MAP[t] : String(content || '');
}

/** 从消息对象里提取字段值（兼容驼峰 / 下划线 / 帕斯卡命名） */
function pickField(obj, names) {
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return undefined;
}

/** 解析 JSON 聊天记录（chatlog JSON / WeChatMsg JSON / 通用结构） */
function parseJSON(text) {
  let data;
  try {
    data = JSON.parse(normalizeText(text));
  } catch (_) {
    return [];
  }

  // 包装结构：{messages:[...]} / {data:[...]} / {chatlog:[...]}
  if (!Array.isArray(data) && data && typeof data === 'object') {
    data = data.messages || data.data || data.chatlog || null;
  }
  if (!Array.isArray(data) || !data.length) return [];

  const messages = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;

    const content = pickField(item, ['content', 'msg', 'StrContent', 'str_content', 'text', 'Content']);
    const timeRaw = pickField(item, ['createTime', 'CreateTime', 'str_time', 'strTime', 'time', 'timestamp', '时间']);
    const typeRaw = pickField(item, ['type', 'Type', 'msgType']);
    const subType = pickField(item, ['subType', 'SubType']) || 0;

    let sender;
    // isSender / is_sender：1 = 自己发送，0 = 对方
    const isSender = pickField(item, ['isSender', 'is_sender', 'IsSender']);
    const talker = pickField(item, ['talker', 'Talker', 'StrTalker', 'strTalker', 'sender', 'room_name', 'roomName']);
    const chatRoomSender = pickField(item, ['chatRoomSender']) || undefined;
    if (Number(isSender) === 1) {
      sender = '我';
    } else {
      sender = chatRoomSender || talker || '未知';
    }

    let finalContent;
    if (typeof typeRaw === 'number' || /^\d+$/.test(String(typeRaw || ''))) {
      // chatlog 风格：数字类型码需要映射
      finalContent = wechatTypeText(Number(typeRaw), Number(subType), content);
    } else if (pickField(item, ['type_name', 'typeName'])) {
      // WeChatMsg 风格：type_name 形如 "文本"/"图片"/"语音"
      const typeName = String(item.type_name || item.typeName);
      finalContent = /^文本|Text$/i.test(typeName) ? String(content || '') : `[${typeName}]`;
    } else {
      finalContent = String(content || '');
    }
    if (!finalContent) continue;

    messages.push({
      sender: cleanSender(sender),
      time: parseTime(timeRaw),
      content: finalContent,
      type: classifyMessage(finalContent)
    });
  }
  return sortMessages(deduplicate(messages));
}

/** 判断文本是否为可解析的消息 JSON */
function looksLikeJSON(text) {
  const head = normalizeText(text).slice(0, 200).trim();
  if (!head.startsWith('[') && !head.startsWith('{')) return false;
  try {
    const data = JSON.parse(normalizeText(text));
    const arr = Array.isArray(data) ? data : (data && (data.messages || data.data || data.chatlog));
    if (!Array.isArray(arr) || !arr.length) return false;
    // 至少包含内容字段，避免把无关 JSON 误判为聊天记录
    const sample = arr.find((x) => x && typeof x === 'object');
    return !!sample && pickField(sample, ['content', 'msg', 'StrContent', 'text']) !== undefined;
  } catch (_) {
    return false;
  }
}

// ============================================================================
// 统一入口与格式探测
// ============================================================================

/** 根据文件名与内容猜测格式 */
function detectFormat(text, filename) {
  const name = String(filename || '').toLowerCase();
  const head = normalizeText(text).slice(0, 4000);

  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) return 'xlsx';
  if (name.endsWith('.json')) return 'json';
  if (name.endsWith('.html') || name.endsWith('.htm') || /<html[\s>]/i.test(head)) return 'html';
  if (name.endsWith('.csv') || name.endsWith('.tsv') || name.endsWith('.txt') === false && /,/.test(head.split('\n')[0])) return 'csv';
  if (name.endsWith('.csv') || name.endsWith('.tsv')) return 'csv';
  if (looksLikeJSON(text)) return 'json';

  // 内容及文件名都无法确定时，用 TXT 解析器试探
  const txtTry = parseTXT(head);
  if (txtTry.length >= 2) return 'txt';

  // CSV 特征：首行含逗号/制表符且表头可识别
  const firstLine = head.split('\n')[0] || '';
  if (/[,\t]/.test(firstLine) && guessColumns(firstLine.split(/[,\t]/)).content !== undefined) return 'csv';

  return 'txt';
}

/**
 * 统一解析入口。
 * @param {string|Buffer} input 文件内容（XLSX 传 Buffer，其余传字符串）
 * @param {string} filename 原始文件名（用于格式提示）
 * @returns {{format:string, messages:Array, stats:Object}}
 */
function parseChat(input, filename) {
  let format = detectFormat(
    typeof input === 'string' ? input : '',
    filename
  );

  let messages = [];
  if (format === 'xlsx' && Buffer.isBuffer(input)) {
    messages = parseXLSX(input);
  } else {
    const text = typeof input === 'string' ? input : '';
    if (format === 'json') messages = parseJSON(text);
    else if (format === 'html') messages = parseHTML(text);
    else if (format === 'csv') messages = parseCSV(text);
    else messages = parseTXT(text);

    // 主格式解析失败时，依次尝试其他格式
    if (!messages.length) {
      if (format !== 'json' && looksLikeJSON(text)) messages = parseJSON(text);
      if (!messages.length && format !== 'csv') messages = parseCSV(text);
      if (!messages.length && format !== 'html') messages = parseHTML(text);
      if (!messages.length && format !== 'txt') messages = parseTXT(text);
    }
  }

  const senders = [...new Set(messages.map((m) => m.sender))];
  const validTimes = messages.filter((m) => m.time).map((m) => m.time.getTime());
  const typeCounts = messages.reduce((acc, m) => {
    acc[m.type] = (acc[m.type] || 0) + 1;
    return acc;
  }, {});

  return {
    format,
    messages,
    stats: {
      total: messages.length,
      senders,
      senderCount: senders.length,
      timeRange: validTimes.length
        ? { start: new Date(Math.min(...validTimes)).toISOString(), end: new Date(Math.max(...validTimes)).toISOString() }
        : null,
      typeCounts
    }
  };
}

module.exports = {
  parseChat,
  parseTXT,
  parseCSV,
  parseHTML,
  parseJSON,
  parseXLSX,
  detectFormat,
  wechatTypeText,
  looksLikeJSON,
  parseTime,
  classifyMessage,
  normalizeText,
  decodeEntities,
  stripTags
};
