/**
 * AI 辅助解读模块（可选功能，默认关闭）
 *
 * 设计原则：
 *   1. 纯本地密钥管理：API Key 只保存在本机 config/ai.json（已加入 .gitignore），
 *      绝不上传到任何服务器（除用户配置的模型服务商官方接口外）。
 *   2. 隐私优先：发送给大模型的只有「聚合统计结果」（消息量、回复速度、
 *      情绪占比、判定分数等数字与短语统计），不发送任何原始聊天内容，
 *      聊天原文始终只留在本机。
 *   3. 零依赖：使用 Node 18+ 内置 fetch，直接调用 OpenAI 兼容接口。
 *
 * 预置的免费模型服务商（国内可直连，注册即送免费额度）：
 *   - 智谱 GLM：glm-4-flash 完全免费，api key 在 open.bigmodel.cn 注册获取
 *   - 硅基流动：Qwen2.5-7B-Instruct 免费模型，api key 在 cloud.siliconflow.cn 获取
 */

const fs = require('fs');
const path = require('path');

/** 配置文件位置：本机 config/ai.json（不入 git） */
const CONFIG_PATH = path.join(__dirname, '..', 'config', 'ai.json');

/** 预置服务商清单（均为 OpenAI 兼容接口） */
const PROVIDERS = {
  zhipu: {
    label: '智谱 GLM（glm-4-flash 免费）',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4-flash',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  },
  siliconflow: {
    label: '硅基流动（Qwen2.5-7B 免费）',
    endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak'
  }
};

/** 读取本机 AI 配置（不存在或损坏时返回 null） */
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!raw || !raw.provider || !PROVIDERS[raw.provider] || !raw.apiKey) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 保存 AI 配置（自动创建 config/ 目录） */
function saveConfig(cfg) {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/** 密钥脱敏显示（只露前 4 位 + 后 4 位） */
function maskKey(key) {
  if (!key || key.length < 10) return '****';
  return key.slice(0, 4) + '****' + key.slice(-4);
}

/**
 * 从完整分析结果中提炼「给大模型看的聚合摘要」。
 * 注意：只取统计数字与短语频次，绝不包含任何一条原始聊天消息。
 */
function buildSummary(analysis, meta) {
  const a = analysis;
  const rel = a.relationship || {};
  const intimacy = a.intimacy || {};
  const it = a.interaction || {};
  const se = a.sentiment || {};
  const tp = a.temporal || {};
  const dd = a.deepDive || {};
  const tr = a.trends || {};

  const brief = {
    参与者: meta && meta.names ? meta.names : (it.participants || []).map((p) => p.name),
    覆盖时段: `${(a.stats && a.stats.days) || (a.stats && a.stats.totalDays) || '未知'} 天 / 共 ${a.stats.total} 条消息`,
    关系判定: {
      类型: rel.label || '未知',
      置信度: `${rel.confidence || 0}%`,
      六类得分: (rel.scores || []).map((s) => `${s.type}:${s.score}`).join(', '),
      支持证据: rel.evidence ? rel.evidence.positive : [],
      反证据: rel.evidence ? rel.evidence.negative : []
    },
    亲密度: { 总分: intimacy.score, 等级: intimacy.level, 分项: (intimacy.components || []).map((c) => `${c.name}:${c.score}`).join(', ') },
    互动特征: {
      消息量占比: (it.participants || []).map((p) => `${p.name}:${p.messageRatio}%`).join(', '),
      双方中位回复秒: (it.participants || []).map((p) => `${p.name}:${p.medianReplySeconds}s`).join(', '),
      未回应率: (it.participants || []).map((p) => `${p.name}:${p.unansweredRatio}%`).join(', ')
    },
    情绪特征: {
      正面占比: `${se.positiveRatio || 0}%`,
      负面占比: `${se.negativeRatio || 0}%`,
      双方平均情绪分: (se.participants || []).map((p) => `${p.name}:${p.avgScore}`).join(', ')
    },
    时间特征: {
      深夜消息占比: `${tp.lateNightRatio || 0}%`,
      活跃天数: tp.activeDays,
      日均条数: tp.avgPerActiveDay
    },
    深度洞察: {
      对话动力学: dd.dynamics ? { 开启: dd.dynamics.opens, 收尾: dd.dynamics.closes, 最长冷场分钟: dd.dynamics.maxSilenceMin } : null,
      爱称: (dd.petNames || []).slice(0, 5).map((p) => `${p.name}×${p.count}`),
      早晚安: dd.greetings || [],
      吵架日: (dd.quarrelDays || []).length,
      甜蜜日: (dd.sweetDays || []).length,
      健康信号: { 绿灯: (dd.greenFlags || []).slice(0, 5), 红灯: (dd.redFlags || []).slice(0, 5) }
    },
    趋势: tr.trend ? { 方向: tr.trend.direction, 变化: `${tr.trend.changePct}%` } : null,
    高频短语: (a.keywords && a.keywords.keyPhrases || []).slice(0, 10).map((p) => `${p.word}×${p.count}`)
  };
  return JSON.stringify(brief, null, 1);
}

/** 构造对话式 prompt：角色设定 + 聚合数据 + 输出要求 */
function buildMessages(analysis, meta) {
  const summary = buildSummary(analysis, meta);
  const relLabel = (analysis.relationship && analysis.relationship.label) || '';
  return [
    {
      role: 'system',
      content:
        '你是一位客观、克制的关系观察者。用户会给你一段两人聊天记录的聚合统计（不含聊天原文）。' +
        '请基于数据给出简洁、有洞察、不说教的解读。要求：\n' +
        '1. 先用两三句话概括这段关系的整体面貌；\n' +
        '2. 挑 3~4 个最有意思的数据发现展开（如回复速度、情绪同步、话题偏好、趋势变化）；\n' +
        '3. 用一段话给出温和、可操作的建议（如有必要）；\n' +
        '4. 全文 250~400 字，分小段落，语气自然亲切，不要堆砌数字，不要用 markdown 标题；\n' +
        '5. 判定类型为「' + relLabel + '」，解读措辞要与此匹配（不要硬套情侣话术）；\n' +
        '6. 数据有歧义或样本有限时，明确说明局限，不要过度断言。'
    },
    {
      role: 'user',
      content: '以下是两人聊天记录的聚合统计 JSON：\n' + summary
    }
  ];
}

/**
 * 调用大模型生成解读文本。
 * @returns {Promise<{text: string, model: string}>}
 */
async function interpret(analysis, meta) {
  const cfg = loadConfig();
  if (!cfg) {
    const err = new Error('尚未配置 AI 服务商，请先在「AI 解读」卡片中填入免费的 API Key。');
    err.code = 'NO_CONFIG';
    throw err;
  }
  const provider = PROVIDERS[cfg.provider];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);   // 60s 超时
  let resp;
  try {
    resp = await fetch(provider.endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model || provider.model,
        messages: buildMessages(analysis, meta),
        temperature: 0.7,
        max_tokens: 1024
      })
    });
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') throw new Error('请求超时（60 秒），请检查网络后重试。');
    throw new Error('无法连接到 ' + provider.label + '：' + e.message);
  }
  clearTimeout(timer);

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    if (resp.status === 401) throw new Error('API Key 无效或已过期（401），请检查密钥。');
    throw new Error(`模型接口返回 ${resp.status}：${detail.slice(0, 200)}`);
  }
  const data = await resp.json();
  const text = data.choices && data.choices[0] && data.choices[0].message
    ? String(data.choices[0].message.content || '').trim() : '';
  if (!text) throw new Error('模型返回了空内容，请稍后重试。');
  return { text, model: cfg.model || provider.model };
}

module.exports = { PROVIDERS, loadConfig, saveConfig, maskKey, interpret };
