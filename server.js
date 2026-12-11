/**
 * server.js —— 本地桌面服务端
 *
 * 职责：
 *   1. 托管 public/ 下的桌面界面（静态资源）
 *   2. 提供 /api/parse（格式解析）、/api/analyze（关系分析）、/api/demo（演示数据）接口
 *   3. 提供 /api/save-report（把生成的 HTML 报告保存到本地 output/ 目录）
 *
 * 隐私承诺：
 *   - 服务仅监听 127.0.0.1，不对外网开放
 *   - 所有解析与分析在本机内存完成，不落盘聊天原文（除非用户主动导出报告）
 *   - 不发起任何外部网络请求
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseChat } = require('./src/parsers');
const { analyze } = require('./src/analyzer');
const { generateDemoMessages, generateDemoTXT } = require('./src/demo');
const ai = require('./src/ai');

/** 默认端口 4790（4780 已被「每日便签」桌面程序占用）；可用环境变量 PORT 覆盖 */
const FIXED_PORT = process.env.PORT ? Number(process.env.PORT) : null;
let PORT = FIXED_PORT || 4790;
const HOST = '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUTPUT_DIR = path.join(ROOT, 'output');

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// ============================================================================
// 微信一键提取（配合 tools/wcdb-key-tool 与 tools/extract_chats.py）
// 流程：检测环境 → 提取密钥(UAC 提权) → 解密数据库 → 列出会话 → 导出指定聊天
// 所有步骤都在本机完成，聊天数据不出电脑。
// ============================================================================
const WECHAT_DIR = path.join(OUTPUT_DIR, 'wechat');
const EXTRACT_SCRIPT = path.join(ROOT, 'tools', 'extract_chats.py');
if (!fs.existsSync(WECHAT_DIR)) fs.mkdirSync(WECHAT_DIR, { recursive: true });

/** 依次尝试候选 Python 解释器，返回第一个装好 pycryptodome + zstandard 的 */
let _pythonCache = null;
function findPython() {
  if (_pythonCache) return _pythonCache;
  const { spawnSync } = require('child_process');
  const candidates = [
    path.join(process.env.USERPROFILE || '', 'miniconda3', 'python.exe'),
    path.join(process.env.USERPROFILE || '', 'anaconda3', 'python.exe'),
    'python'
  ];
  for (const py of candidates) {
    try {
      const r = spawnSync(py, ['-c', 'import Crypto, zstandard'], { timeout: 30000 });
      if (r.status === 0) { _pythonCache = py; return py; }
    } catch (_) { /* 换下一个候选 */ }
  }
  return null;
}

/** 枚举微信 4.x 账号目录（Documents/xwechat_files 下 wxid 开头、含 db_storage 的目录） */
function listWechatAccounts() {
  const base = path.join(process.env.USERPROFILE || '', 'Documents', 'xwechat_files');
  const out = [];
  if (!fs.existsSync(base)) return out;
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith('wxid_')) continue;
    const dbDir = path.join(base, name, 'db_storage');
    if (!fs.existsSync(dbDir)) continue;
    const msgDir = path.join(dbDir, 'message');
    let hasMessages = false;
    try {
      hasMessages = fs.readdirSync(msgDir).some((f) => /^message_\d+\.db$/.test(f));
    } catch (_) { /* 没有 message 子目录 */ }
    // 最近活跃时间 = 数据库文件的最大修改时间（登录中的账号会持续写入）
    let lastActive = 0;
    try {
      for (const f of fs.readdirSync(msgDir)) {
        const st = fs.statSync(path.join(msgDir, f));
        if (st.mtimeMs > lastActive) lastActive = st.mtimeMs;
      }
    } catch (_) { /* 忽略 */ }
    out.push({
      wxid: name,
      dbDir,
      hasMessages,
      lastActive,
      keysFile: path.join(WECHAT_DIR, `keys_${name}.json`),
      hasKeys: fs.existsSync(path.join(WECHAT_DIR, `keys_${name}.json`)),
      contactsFile: path.join(WECHAT_DIR, `contacts_${name}.json`),
      hasContacts: fs.existsSync(path.join(WECHAT_DIR, `contacts_${name}.json`))
    });
  }
  // 最近活跃的账号排最前（当前登录微信的账号就是它）
  out.sort((a, b) => b.lastActive - a.lastActive);
  return out;
}

/** 检测微信是否正在运行（Weixin.exe 是 4.x 主进程；带多级回退保证可靠） */
function isWechatRunning() {
  const { spawnSync } = require('child_process');
  const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
  // 依次尝试：带过滤的 tasklist → 全量 tasklist → wmic
  const attempts = [
    () => spawnSync(tasklist, ['/FI', 'IMAGENAME eq Weixin.exe', '/FO', 'CSV', '/NH'], { timeout: 15000 }),
    () => spawnSync(tasklist, ['/FO', 'CSV', '/NH'], { timeout: 20000 }),
    () => spawnSync('wmic', ['process', 'where', 'name="Weixin.exe"', 'get', 'name'], { timeout: 20000 })
  ];
  for (const run of attempts) {
    try {
      const r = run();
      if (r.status === 0 && r.stdout && /Weixin\.exe/i.test(r.stdout.toString())) return true;
    } catch (_) { /* 尝试下一级回退 */ }
  }
  return false;
}

/** 运行外部命令并收集 stdout/stderr（utf8） */
function runPython(args, timeoutMs = 10 * 60 * 1000) {
  const { spawnSync } = require('child_process');
  const py = findPython();
  if (!py) throw new Error('未找到可用的 Python（需已安装 pycryptodome + zstandard）');
  const r = spawnSync(py, args, {
    timeout: timeoutMs,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    maxBuffer: 64 * 1024 * 1024
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * 运行 wcdb-key-tool 提取密钥（适配微信 4.1+/4.2 的 runtime Config.Cipher 扫描）。
 * 同用户进程内存可直接读取，通常无需管理员权限；elevated=true 时走 UAC 提权重试。
 */
function runWcdbExtract(dbDir, keysFile, elevated) {
  const { spawnSync } = require('child_process');
  const tool = path.join(ROOT, 'tools', 'wcdb-key-tool', 'wcdb_key_tool_windows.py');
  const py = findPython();
  if (elevated) {
    // UAC 提权路径：Start-Process 不能重定向输出，用包装器自己写日志（包装器透传 extract 参数）
    const logFile = path.join(WECHAT_DIR, 'keys_extract.log');
    const wrapper = path.join(ROOT, 'tools', 'run_keys_admin.py');
    const tool = path.join(ROOT, 'tools', 'wcdb-key-tool', 'wcdb_key_tool_windows.py');
    const argStr = [
      `'"${wrapper}"'`, `'"${tool}"'`, `'"${logFile}"'`,
      `'extract'`, `'--db-dir'`, `'"${dbDir}"'`, `'--output'`, `'"${keysFile}"'`
    ].join(' ');
    const ps = `$p = Start-Process -FilePath '${findPython().replace(/'/g, "''")}' -ArgumentList ${argStr} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      timeout: 10 * 60 * 1000, encoding: 'utf8'
    });
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    return { ok: r.status === 0 && log.includes('密钥保存到'), log: log.split('\n').slice(-25).join('\n') };
  }
  // 免提权直跑：微信 4.1+ 的 Config.Cipher 扫描为只读同用户内存访问
  const r = spawnSync(py, [tool, 'extract', '--db-dir', dbDir, '--output', keysFile], {
    timeout: 5 * 60 * 1000, encoding: 'utf8'
  });
  const out = (r.stdout || '') + (r.stderr || '');
  return { ok: r.status === 0 && out.includes('密钥保存到'), log: out.split('\n').slice(-25).join('\n') };
}

/** 统计密钥文件里的有效密钥条数（跳过 _db_dir 等元数据键） */
function countKeys(keysFile) {
  try {
    const data = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    return Object.values(data).filter((v) => v && typeof v === 'object' && v.enc_key).length;
  } catch (_) {
    return 0;
  }
}

/** 把 extract_chats.py 导出的聊天 JSON 转成分析器需要的消息结构 */
function buildMessagesFromChat(chatJson) {
  const typeMap = { 1: 'text', 10000: 'system' };
  return (chatJson.messages || []).map((m) => ({
    // 一对一：me/them 两方；群聊：them 用解析出的成员名
    sender: m.sender === 'me' ? '我'
      : m.sender === 'system' ? '系统'
        : (m.name || chatJson.display),
    time: new Date(m.t * 1000),
    content: m.text,
    type: typeMap[m.type] || 'media'
  })).filter((m) => m.content);
}

/** MIME 类型映射 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

/** 读取请求体（限制 60MB，足以覆盖大型聊天记录） */
function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('文件过大，单次导入请控制在 60MB 以内。'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 发送 JSON 响应 */
function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/** 静态文件服务（限制在 public 目录内，防止路径穿越） */
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

/** 将 Date 对象序列化为 ISO 字符串（JSON .stringify 默认行为） */
function serializeMessages(messages) {
  return messages.map((m) => ({
    sender: m.sender,
    time: m.time ? m.time.toISOString() : null,
    content: m.content,
    type: m.type
  }));
}

/** 把 ISO 字符串还原为 Date（分析器需要 getHours / getTime） */
function deserializeMessages(messages) {
  return (messages || []).map((m) => ({
    sender: m.sender,
    time: m.time ? new Date(m.time) : null,
    content: m.content,
    type: m.type || 'text'
  }));
}

// ============================================================================
// 路由处理
// ============================================================================

async function handleAPI(req, res, pathname) {
  // 健康检查
  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, privacy: 'local-only', version: '1.0.0' });
  }

  // 文件解析
  if (pathname === '/api/parse' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const filename = String(body.filename || 'chat.txt');
      let input;
      if (body.isBase64) {
        input = Buffer.from(String(body.content || ''), 'base64');
      } else {
        input = String(body.content || '');
      }
      const result = parseChat(input, filename);
      return sendJSON(res, 200, {
        format: result.format,
        stats: result.stats,
        messages: serializeMessages(result.messages)
      });
    } catch (err) {
      return sendJSON(res, 400, { error: `解析失败：${err.message}` });
    }
  }

  // 关系分析
  if (pathname === '/api/analyze' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const messages = deserializeMessages(body.messages);
      if (!messages.length) return sendJSON(res, 400, { error: '没有可分析的消息。' });
      const result = analyze(messages);
      return sendJSON(res, 200, result);
    } catch (err) {
      return sendJSON(res, 500, { error: `分析失败：${err.message}` });
    }
  }

  // 一步到位：上传 → 解析 → 分析
  if (pathname === '/api/analyze-file' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const filename = String(body.filename || 'chat.txt');
      const input = body.isBase64
        ? Buffer.from(String(body.content || ''), 'base64')
        : String(body.content || '');
      const parsed = parseChat(input, filename);
      if (!parsed.messages.length) {
        return sendJSON(res, 400, { error: '未能从文件中识别出聊天记录，请检查格式。' });
      }
      const result = analyze(parsed.messages);
      return sendJSON(res, 200, {
        format: parsed.format,
        stats: parsed.stats,
        messages: serializeMessages(parsed.messages),
        analysis: result
      });
    } catch (err) {
      return sendJSON(res, 500, { error: `处理失败：${err.message}` });
    }
  }

  // 演示数据
  if (pathname === '/api/demo' && req.method === 'GET') {
    try {
      const messages = generateDemoMessages();
      const result = analyze(messages);
      return sendJSON(res, 200, {
        format: 'demo',
        stats: {
          total: messages.length,
          senders: [...new Set(messages.map((m) => m.sender))],
          timeRange: {
            start: messages[0].time.toISOString(),
            end: messages[messages.length - 1].time.toISOString()
          },
          typeCounts: {}
        },
        messages: serializeMessages(messages),
        analysis: result
      });
    } catch (err) {
      return sendJSON(res, 500, { error: `演示数据生成失败：${err.message}` });
    }
  }

  // 演示数据 TXT 下载
  if (pathname === '/api/demo-txt' && req.method === 'GET') {
    const txt = generateDemoTXT();
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="sample_chat.txt"'
    });
    return res.end(txt);
  }

  // 保存聊天记录 TXT 到本地（用户主动点击导出时才写盘）
  if (pathname === '/api/save-chat-txt' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const safeName = String(body.filename || '聊天记录')
        .replace(/[\\/:*?"<>|]/g, '_')
        .slice(0, 80);
      const filePath = path.join(OUTPUT_DIR, `${safeName}.txt`);
      fs.writeFileSync(filePath, String(body.content || ''), 'utf8');
      return sendJSON(res, 200, { path: filePath });
    } catch (err) {
      return sendJSON(res, 500, { error: `聊天记录导出失败：${err.message}` });
    }
  }

  // 保存报告到本地
  if (pathname === '/api/save-report' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const safeName = String(body.filename || '恋爱分析报告')
        .replace(/[\\/:*?"<>|]/g, '_')
        .slice(0, 80);
      const filePath = path.join(OUTPUT_DIR, `${safeName}.html`);
      fs.writeFileSync(filePath, String(body.html || ''), 'utf8');
      return sendJSON(res, 200, { path: filePath });
    } catch (err) {
      return sendJSON(res, 500, { error: `报告保存失败：${err.message}` });
    }
  }

  // ---------------- AI 辅助解读（可选，密钥只存本机 config/ai.json） ----------------

  // AI 配置状态：是否已配置、服务商清单（不回传密钥明文）
  if (pathname === '/api/ai/status' && req.method === 'GET') {
    const cfg = ai.loadConfig();
    return sendJSON(res, 200, {
      configured: !!cfg,
      provider: cfg ? cfg.provider : null,
      model: cfg ? (cfg.model || ai.PROVIDERS[cfg.provider].model) : null,
      keyMasked: cfg ? ai.maskKey(cfg.apiKey) : null,
      providers: Object.entries(ai.PROVIDERS).map(([id, p]) => ({
        id, label: p.label, model: p.model, keyUrl: p.keyUrl
      }))
    });
  }

  // 保存 AI 配置（服务商 + 免费密钥）
  if (pathname === '/api/ai/config' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const provider = String(body.provider || '');
      const apiKey = String(body.apiKey || '').trim();
      if (!ai.PROVIDERS[provider]) return sendJSON(res, 400, { error: '未知的服务商。' });
      if (!apiKey) return sendJSON(res, 400, { error: 'API Key 不能为空。' });
      ai.saveConfig({ provider, apiKey, model: ai.PROVIDERS[provider].model });
      return sendJSON(res, 200, { ok: true, keyMasked: ai.maskKey(apiKey) });
    } catch (err) {
      return sendJSON(res, 400, { error: `保存配置失败：${err.message}` });
    }
  }

  // 生成 AI 解读：前端把当前分析结果发回来，服务端提炼聚合摘要调用大模型
  if (pathname === '/api/ai/interpret' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      if (!body.analysis || body.analysis.error) {
        return sendJSON(res, 400, { error: '没有可用的分析结果，请先导入聊天数据。' });
      }
      const result = await ai.interpret(body.analysis, { names: body.names });
      return sendJSON(res, 200, result);
    } catch (err) {
      return sendJSON(res, 500, { error: err.message });
    }
  }

  // ---------------- 微信一键提取 ----------------

  // 环境状态：微信是否在运行、账号列表、Python 依赖、密钥/缓存情况
  if (pathname === '/api/wechat/status' && req.method === 'GET') {
    const py = findPython();
    return sendJSON(res, 200, {
      wechatRunning: isWechatRunning(),
      pythonOk: !!py,
      accounts: listWechatAccounts()
    });
  }

  // 一键安装 Python 依赖（pycryptodome + zstandard，走国内镜像）
  if (pathname === '/api/wechat/deps' && req.method === 'POST') {
    try {
      const { spawnSync } = require('child_process');
      // 优先用 miniconda，其次 PATH 里的 python
      const py = fs.existsSync(path.join(process.env.USERPROFILE || '', 'miniconda3', 'python.exe'))
        ? path.join(process.env.USERPROFILE || '', 'miniconda3', 'python.exe')
        : 'python';
      const r = spawnSync(py, ['-m', 'pip', 'install', '--quiet',
        '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple', 'pycryptodome', 'zstandard'], {
        timeout: 5 * 60 * 1000, encoding: 'utf8'
      });
      _pythonCache = null;
      return sendJSON(res, 200, { ok: r.status === 0 && !!findPython(), out: (r.stdout || '') + (r.stderr || '') });
    } catch (err) {
      return sendJSON(res, 500, { error: `依赖安装失败：${err.message}` });
    }
  }

  // 提取密钥：优先免提权（微信 4.1+ runtime Config.Cipher 扫描），失败再弹 UAC 重试
  if (pathname === '/api/wechat/keys' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const acct = listWechatAccounts().find((a) => a.wxid === body.wxid);
      if (!acct) return sendJSON(res, 400, { error: '未找到该微信账号目录。' });
      if (!isWechatRunning()) {
        return sendJSON(res, 400, { error: '微信 4.x 未在运行——请先登录微信，再点「提取密钥」。' });
      }
      // 第 1 次：免提权直跑（同用户进程内存读取，4.2 实测可行）
      let result = runWcdbExtract(acct.dbDir, acct.keysFile, false);
      let elevated = false;
      // 第 2 次：仍拿不到密钥时走 UAC 提权重试（弹管理员确认框）
      if (!result.ok) {
        elevated = true;
        result = runWcdbExtract(acct.dbDir, acct.keysFile, true);
      }
      const n = countKeys(acct.keysFile);
      return sendJSON(res, 200, {
        ok: result.ok && n > 0,
        keysCount: n,
        elevated,
        log: result.log
      });
    } catch (err) {
      return sendJSON(res, 500, { error: `密钥提取失败：${err.message}` });
    }
  }

  // 解密并列出所有会话
  if (pathname === '/api/wechat/contacts' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const acct = listWechatAccounts().find((a) => a.wxid === body.wxid);
      if (!acct) return sendJSON(res, 400, { error: '未找到该微信账号目录。' });
      if (!acct.hasKeys) return sendJSON(res, 400, { error: '还没有提取密钥，请先完成上一步。' });
      const outJson = path.join(WECHAT_DIR, `contacts_${acct.wxid}.json`);
      const r = runPython([EXTRACT_SCRIPT, 'contacts', acct.dbDir, acct.keysFile,
        path.join(WECHAT_DIR, `decrypted_${acct.wxid}`), outJson]);
      if (r.code !== 0 || !fs.existsSync(outJson)) {
        return sendJSON(res, 500, { error: `解密/读取失败：\n${r.out.slice(-800)}` });
      }
      return sendJSON(res, 200, JSON.parse(fs.readFileSync(outJson, 'utf8')));
    } catch (err) {
      return sendJSON(res, 500, { error: `读取会话失败：${err.message}` });
    }
  }

  // 导出指定会话的完整聊天记录并直接分析
  if (pathname === '/api/wechat/chat' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const acct = listWechatAccounts().find((a) => a.wxid === body.wxid);
      if (!acct) return sendJSON(res, 400, { error: '未找到该微信账号目录。' });
      if (!acct.hasKeys) return sendJSON(res, 400, { error: '还没有提取密钥，请先完成上一步。' });
      const username = String(body.username || '');
      if (!/^[\w\-@.]+$/.test(username)) return sendJSON(res, 400, { error: '非法的联系人标识。' });

      const chatJson = path.join(WECHAT_DIR, `chat_${acct.wxid}_${username}.json`);
      const r = runPython([EXTRACT_SCRIPT, 'chat', acct.dbDir, acct.keysFile,
        path.join(WECHAT_DIR, `decrypted_${acct.wxid}`), chatJson, username]);
      if (r.code !== 0 || !fs.existsSync(chatJson)) {
        return sendJSON(res, 500, { error: `导出聊天记录失败：\n${r.out.slice(-800)}` });
      }
      const chat = JSON.parse(fs.readFileSync(chatJson, 'utf8'));
      const messages = buildMessagesFromChat(chat);
      if (!messages.length) {
        return sendJSON(res, 400, { error: '该会话没有可分析的消息。' });
      }
      const analysis = analyze(messages);

      // 顺手导出一份标准化 TXT 到 output/（复用之前的导出功能）
      const txtLines = messages.map((m) =>
        `${m.time.toISOString().slice(0, 19).replace('T', ' ')} ${m.sender}\n${m.content}`);
      const safeName = `微信聊天记录_${chat.display}`.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
      const txtPath = path.join(OUTPUT_DIR, `${safeName}.txt`);
      fs.writeFileSync(txtPath, txtLines.join('\n\n'), 'utf8');

      return sendJSON(res, 200, {
        format: 'wechat',
        chatInfo: { username, display: chat.display, isGroup: !!chat.isGroup },
        stats: {
          total: messages.length,
          senders: [...new Set(messages.map((m) => m.sender))],
          timeRange: {
            start: messages[0].time.toISOString(),
            end: messages[messages.length - 1].time.toISOString()
          },
          typeCounts: {}
        },
        messages: serializeMessages(messages),
        analysis,
        txtPath
      });
    } catch (err) {
      return sendJSON(res, 500, { error: `导出聊天记录失败：${err.message}` });
    }
  }

  return sendJSON(res, 404, { error: '接口不存在' });
}

// ============================================================================
// 服务启动
// ============================================================================

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, `http://${HOST}:${PORT}`).pathname;
  } catch (_) { /* 使用默认路径 */ }

  if (pathname.startsWith('/api/')) {
    try { await handleAPI(req, res, pathname); }
    catch (err) { sendJSON(res, 500, { error: err.message }); }
  } else {
    serveStatic(req, res, pathname);
  }
});

/** 启动后自动打开默认浏览器（桌面程序体验） */
function openBrowser() {
  const url = `http://${HOST}:${PORT}`;
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {
    // 自动打开失败不影响服务本身，用户可手动访问地址
  }
}

server.listen(PORT, HOST, () => {
  // 控制台横幅用 ASCII，避免 GBK 控制台下中文乱码（界面内全部为中文）
  console.log('');
  console.log('  ========================================');
  console.log('   LoveAnalysis Desktop - RUNNING');
  console.log('  ========================================');
  console.log(`  Browser:  http://${HOST}:${PORT}`);
  console.log('  Privacy:  local-only, no upload');
  console.log('  Exit:     Ctrl+C');
  console.log('');
  if (process.env.NO_BROWSER !== '1') openBrowser();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // 用户显式指定端口时不再自动换；否则自动尝试下一个端口（最多 10 次）
    if (FIXED_PORT || PORT >= 4790 + 10) {
      console.error(`[ERROR] Port ${PORT} is in use. Run "set PORT=4800" then retry, or close the other app.`);
      process.exit(1);
    }
    console.log(`[INFO] Port ${PORT} busy, trying ${PORT + 1}...`);
    PORT += 1;
    server.listen(PORT, HOST);
  } else {
    console.error('[ERROR] Failed to start:', err.message);
    process.exit(1);
  }
});
