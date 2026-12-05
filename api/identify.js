/**
 * 穗织工坊 · 识图中转（Vercel Serverless Function）
 *
 * 作用：浏览器不能跨域调 SauceNAO / IQDB / 视觉模型（都没 CORS 头），
 * 所以由这个函数代发请求、把结果整理成 JSON 返回。
 *
 * 部署（Vercel，免费）：
 *   1. 去 https://vercel.com 用 GitHub 账号登录（不用邮箱验证）
 *   2. Add New… → Project → 选仓库 chaowuanqing/suizhi-image-api → Import
 *   3. Framework Preset 保持 Other，直接 Deploy（十几秒）
 *   4. 拿到地址 https://<项目名>.vercel.app，接口是 /api/identify
 *   5. 在 Vercel → Settings → Environment Variables 里按需加：
 *        SAUCENAO_KEY   SauceNAO 的 API key（强烈建议，反查二次元图最准）
 *        VISION_BASE    视觉模型的 OpenAI 兼容地址，如 https://dashscope.aliyuncs.com/compatible-mode/v1
 *        VISION_KEY     对应 key
 *        VISION_MODEL   如 qwen-vl-plus / glm-4v-flash / gpt-4o-mini
 *        ALLOW_ORIGIN   允许的页面来源（逗号分隔），如 https://chaowuanqing.github.io
 *      加完要 Redeploy 一次才生效
 *   6. 回到穗织工坊 → 「识图」→ 填 https://<项目名>.vercel.app/api/identify
 *
 * 请求：POST /api/identify?mode=auto|search|vision   body = 图片二进制
 * 返回：{ matches[], vision, errors[], mode, hasSauce, hasVision }
 */

// 关掉 Vercel 的 body 解析，我们要原始二进制
module.exports.config = { api: { bodyParser: false } };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function send(res, status, obj) {
  res.statusCode = status;
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// ---------- SauceNAO ----------
async function sauceNao(buf, key) {
  if (!key) return [];
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  fd.append('db', '999');
  fd.append('output_type', '2');
  fd.append('api_key', key);
  const r = await fetch('https://saucenao.com/search.php', { method: 'POST', body: fd });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.header && j.header.status < 0) throw new Error(j.header.message || 'saucenao error');
  const out = [];
  for (const it of j.results || []) {
    const d = it.data || {};
    const sim = Number(it.header && it.header.similarity) || 0;
    if (sim < 45) continue;
    out.push({
      similarity: sim,
      title: String(d.title || d.jp_name || d.eng_name || '').slice(0, 120),
      source: [d.material, d.characters].filter(Boolean).join(' / ').slice(0, 120),
      url: d.ext_urls && d.ext_urls.length ? d.ext_urls[0] : 'https://saucenao.com/',
      thumb: it.header && it.header.thumbnail,
      index: (it.header && it.header.index_name) || '',
    });
  }
  return out.slice(0, 8);
}

// ---------- IQDB（免 key） ----------
async function iqdb(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  const r = await fetch('https://iqdb.org/', { method: 'POST', body: fd });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const html = await r.text();
  if (/No relevant matches|no matches found/i.test(html)) return [];
  const out = [];
  for (const b of html.split('<div class="pages">').slice(1)) {
    const sim = Number((b.match(/class="similarity">(\d+)%/) || [])[1] || 0);
    if (!sim || sim < 70) continue;
    const href = (b.match(/<a href="([^"]+)"[^>]*>\s*<img/) || [])[1];
    const thumb = (b.match(/<img[^>]*src="([^"]+)"/) || [])[1];
    const alt = decodeEntities((b.match(/<img[^>]*alt="([^"]*)"/) || [])[1] || '');
    out.push({
      similarity: sim,
      title: (alt || 'IQDB 命中').slice(0, 120),
      source: 'IQDB',
      url: href || 'https://iqdb.org/',
      thumb,
      index: 'iqdb',
    });
    if (out.length >= 8) break;
  }
  return out;
}

// ---------- 视觉模型（认二创 / 同人 / P 图） ----------
async function visionIdentify(buf, env) {
  if (!env.VISION_BASE || !env.VISION_KEY) return null;
  const prompt =
    '这是一张美术作品，可能出自日本的 galgame / 视觉小说，也可能是同人图、二创或修图。' +
    '请判断它出自哪部作品：\n' +
    '1) 先给作品中文名（没有官方中文名就用原名），不确定就写“不确定”；\n' +
    '2) 再给画面里的角色名（知道的话）；\n' +
    '3) 最后一句说明依据（画风/服装/构图）。\n' +
    '不要编造：不确定就明确说不确定。';
  const body = {
    model: env.VISION_MODEL || 'qwen-vl-plus',
    max_tokens: 300,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + buf.toString('base64') } },
        ],
      },
    ],
  };
  const r = await fetch(env.VISION_BASE.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.VISION_KEY },
    body: JSON.stringify(body),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('视觉模型 HTTP ' + r.status + ' ' + txt.slice(0, 120));
  const j = JSON.parse(txt);
  const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return text ? { text: String(text).trim() } : null;
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
    return res.end();
  }

  const url = new URL(req.url, 'http://localhost');

  // 可选防盗用：只在配了 ALLOW_ORIGIN 时生效
  if (process.env.ALLOW_ORIGIN) {
    const origin = req.headers.origin || '';
    const allow = process.env.ALLOW_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
    const ok = allow.some((a) => origin === a || (a.startsWith('*.') && origin.endsWith(a.slice(1))));
    if (!ok) return send(res, 403, { error: '来源不在白名单', origin });
  }

  if (req.method !== 'POST') return send(res, 405, { error: '用 POST 上传图片' });

  let buf;
  try {
    buf = await readBody(req);
  } catch (e) {
    return send(res, 400, { error: '读取图片失败' });
  }
  if (!buf || !buf.length) return send(res, 400, { error: '没有收到图片' });
  if (buf.length > 4.5 * 1024 * 1024) return send(res, 413, { error: '图片太大（>4.5MB），前端会压到 1MB 内' });

  const mode = url.searchParams.get('mode') || 'auto';
  const out = { matches: [], vision: null, errors: [] };

  if (mode !== 'vision') {
    try {
      out.matches = await sauceNao(buf, process.env.SAUCENAO_KEY);
    } catch (e) {
      out.errors.push('saucenao: ' + e.message);
    }
    if (!out.matches.length) {
      try {
        out.matches = await iqdb(buf);
      } catch (e) {
        out.errors.push('iqdb: ' + e.message);
      }
    }
  }

  const wantVision = mode === 'vision' || out.matches.length === 0;
  if (wantVision) {
    try {
      out.vision = await visionIdentify(buf, process.env);
    } catch (e) {
      out.errors.push('vision: ' + e.message);
    }
  }

  out.mode = mode;
  out.hasSauce = Boolean(process.env.SAUCENAO_KEY);
  out.hasVision = Boolean(process.env.VISION_BASE && process.env.VISION_KEY);
  return send(res, 200, out);
};
