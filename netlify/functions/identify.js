/**
 * 穗织工坊 · 识图中转（Netlify Function）
 *
 * 用途和 api/identify.js 一样，只是换成 Netlify 的入口签名。
 * Netlify 的好处：注册只要 GitHub 账号，一般不要求手机验证。
 *
 * 部署（Netlify，免费）：
 *   1. https://app.netlify.com → Log in → Continue with GitHub
 *   2. Add new site → Import an existing project → GitHub → 选 chaowuanqing/suizhi-image-api
 *   3. Build command 留空，Publish directory 填 `public`（仓库里没有也行，Netlify 会跳过）
 *   4. Deploy → 得到 https://<站点名>.netlify.app
 *   5. 接口地址：https://<站点名>.netlify.app/.netlify/functions/identify
 *      （想在 /api/identify 上也通，看仓库根目录的 netlify.toml，已配好重定向）
 *   6. 环境变量：Site settings → Environment variables，加
 *        SAUCENAO_KEY / VISION_BASE / VISION_KEY / VISION_MODEL / ALLOW_ORIGIN
 *      加完 Trigger deploy → Clear cache and deploy site
 *
 * 请求：POST /.netlify/functions/identify?mode=auto|search|vision   body = 图片二进制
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

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// 带超时的 fetch：外部站点连不上时快速失败，别把整个函数拖死
async function fetchT(url, opts = {}, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sauceNao(buf, key) {
  if (!key) return [];
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  fd.append('db', '999');
  fd.append('output_type', '2');
  fd.append('api_key', key);
  const r = await fetchT('https://saucenao.com/search.php', { method: 'POST', body: fd }, 12000);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.header && j.header.status < 0) throw new Error(j.header.message || 'saucenao error');
  const list = [];
  for (const it of j.results || []) {
    const d = it.data || {};
    const sim = Number(it.header && it.header.similarity) || 0;
    if (sim < 45) continue;
    list.push({
      similarity: sim,
      title: String(d.title || d.jp_name || d.eng_name || '').slice(0, 120),
      source: [d.material, d.characters].filter(Boolean).join(' / ').slice(0, 120),
      url: d.ext_urls && d.ext_urls.length ? d.ext_urls[0] : 'https://saucenao.com/',
      thumb: it.header && it.header.thumbnail,
      index: (it.header && it.header.index_name) || '',
    });
  }
  return list.slice(0, 8);
}

async function iqdb(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  const r = await fetchT('https://iqdb.org/', { method: 'POST', body: fd }, 6000);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const html = await r.text();
  if (/No relevant matches|no matches found/i.test(html)) return [];
  const list = [];
  for (const b of html.split('<div class="pages">').slice(1)) {
    const sim = Number((b.match(/class="similarity">(\d+)%/) || [])[1] || 0);
    if (!sim || sim < 70) continue;
    const href = (b.match(/<a href="([^"]+)"[^>]*>\s*<img/) || [])[1];
    const thumb = (b.match(/<img[^>]*src="([^"]+)"/) || [])[1];
    const alt = decodeEntities((b.match(/<img[^>]*alt="([^"]*)"/) || [])[1] || '');
    list.push({ similarity: sim, title: (alt || 'IQDB 命中').slice(0, 120), source: 'IQDB', url: href || 'https://iqdb.org/', thumb, index: 'iqdb' });
    if (list.length >= 8) break;
  }
  return list;
}

async function visionIdentify(buf) {
  const base = process.env.VISION_BASE;
  const key = process.env.VISION_KEY;
  if (!base || !key) return null;
  const prompt =
    '这是一张美术作品，可能出自日本的 galgame / 视觉小说，也可能是同人图、二创或修图。' +
    '请判断它出自哪部作品：\n' +
    '1) 先给作品中文名（没有官方中文名就用原名），不确定就写“不确定”；\n' +
    '2) 再给画面里的角色名（知道的话）；\n' +
    '3) 最后一句说明依据（画风/服装/构图）。\n' +
    '不要编造：不确定就明确说不确定。';
  const body = {
    model: process.env.VISION_MODEL || 'qwen-vl-plus',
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
  const r = await fetchT(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  }, 22000);
  const txt = await r.text();
  if (!r.ok) throw new Error('视觉模型 HTTP ' + r.status + ' ' + txt.slice(0, 120));
  const j = JSON.parse(txt);
  const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return text ? { text: String(text).trim() } : null;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  if (process.env.ALLOW_ORIGIN) {
    const origin = (event.headers && (event.headers.origin || event.headers.Origin)) || '';
    const allow = process.env.ALLOW_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
    const ok = allow.some((a) => origin === a || (a.startsWith('*.') && origin.endsWith(a.slice(1))));
    if (!ok) return out(403, { error: '来源不在白名单', origin });
  }

  if (event.httpMethod !== 'POST') return out(405, { error: '用 POST 上传图片' });

  let buf = null;
  try {
    buf = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64') : Buffer.from(event.body || '', 'binary');
  } catch {
    return out(400, { error: '读取图片失败' });
  }
  if (!buf || !buf.length) return out(400, { error: '没有收到图片' });
  if (buf.length > 4.5 * 1024 * 1024) return out(413, { error: '图片太大（>4.5MB）' });

  const mode = (event.queryStringParameters && event.queryStringParameters.mode) || 'auto';
  const result = { matches: [], vision: null, errors: [] };

  if (mode !== 'vision') {
    try {
      result.matches = await sauceNao(buf, process.env.SAUCENAO_KEY);
    } catch (e) {
      result.errors.push('saucenao: ' + e.message);
    }
    if (!result.matches.length) {
      try {
        result.matches = await iqdb(buf);
      } catch (e) {
        result.errors.push('iqdb: ' + e.message);
      }
    }
  }

  const wantVision = mode === 'vision' || result.matches.length === 0;
  if (wantVision) {
    try {
      result.vision = await visionIdentify(buf);
    } catch (e) {
      result.errors.push('vision: ' + e.message);
    }
  }

  result.mode = mode;
  result.hasSauce = Boolean(process.env.SAUCENAO_KEY);
  result.hasVision = Boolean(process.env.VISION_BASE && process.env.VISION_KEY);
  return out(200, result);
};
