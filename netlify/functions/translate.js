/**
 * 穗织工坊 · 译文中转（Netlify Function）
 *
 * 为什么需要它：App 里走免费接口时用的是 Bing / MyMemory，它们只做「逐句直译」，
 * 而且拿到的原文经常带 OCR 错字（地磁気→地球配気），翻出来就一塌糊涂。
 * 这里改用大模型翻：能按上下文纠正 OCR 错字、保留专有名词、处理拟声词/语气词。
 *
 * 请求：POST /api/translate   body = {"text":"…","to":"zh-Hans"}
 * 返回：{"text":"…", "model":"glm-4-flash", "ms":1234}
 *
 * 环境变量：VISION_BASE / VISION_KEY 复用识图那套；可选 TEXT_MODEL（默认 glm-4-flash）。
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const out = (statusCode, obj) => ({
  statusCode,
  headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(obj),
});

const SYSTEM_PROMPT = [
  '你是日语到简体中文的翻译器，翻译的是 galgame / 视觉小说里的台词。',
  '原文来自屏幕 OCR，可能有错字、漏字、多出来的符号：请结合上下文推测原意再翻，不要逐字硬译。',
  '只输出中文译文：不要解释、不要保留日文、不要加引号、不要输出「无法翻译」。',
  '规则：拟声词/拟态词用自然的中文拟声词（ドン→咚、バシャッ→哗啦）；',
  '感叹词保留语气（あっ→啊、え？→诶？、うわ→哇）；短句也要翻，哪怕只有一个词；',
  '人名、作品名、地名保持原样不要意译。',
].join('\n');

async function fetchJson(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text };
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async (event) => {
  const started = Date.now();
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return out(405, { error: '用 POST' });

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return out(400, { error: 'JSON 格式不对' });
  }

  const text = String(body.text || '').trim().slice(0, 600);
  if (!text) return out(400, { error: '没有收到文本' });

  const base = process.env.VISION_BASE;
  const key = process.env.VISION_KEY;
  if (!base || !key) return out(500, { error: '中转没配 VISION_BASE / VISION_KEY' });

  const model = process.env.TEXT_MODEL || 'glm-4-flash';
  let r;
  try {
    r = await fetchJson(
      base.replace(/\/$/, '') + '/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model,
          max_tokens: 500,
          temperature: 0.2,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
        }),
      },
      8000
    );
  } catch (e) {
    return out(504, { error: '模型超时：' + (e.message || e) });
  }

  if (!r.ok) return out(502, { error: '模型 HTTP ' + r.status, detail: r.text.slice(0, 200) });

  let translated = '';
  try {
    const j = JSON.parse(r.text);
    translated = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
  } catch {
    return out(502, { error: '模型返回解析失败' });
  }
  if (!translated) return out(502, { error: '模型返回空' });

  return out(200, { text: translated, model, ms: Date.now() - started });
};
