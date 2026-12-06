/**
 * 穗织工坊 · 识图中转（Netlify Function）v2
 *
 * 目标：用户上传一张 galgame 截图 / 同人图，尽量认出来。
 *
 * 顺序（全部并行，总耗时 ≈ 最慢那条腿）：
 *   ① SauceNAO（有 key 时最准，能直接给 Pixiv/DLsite 原图链接）
 *   ② IQDB（免 key；以前 5 秒就掐了，其实它要 10~17 秒才吐完 body → 现在给 12 秒）
 *   ③ ascii2d（免 key；二次元图反查的另一个主力，之前没接）
 *   ④ 视觉模型（glm-4v-plus）—— 反查全空时兜底，同时给「角色/画风」的线索
 *
 * 调试： POST /api/identify?debug=1  会返回各源的状态/耗时/HTML 片段，方便改解析。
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

const T = {
  sauce: 9000,
  iqdb: 13000,
  ascii2d: 13000,
  visionTotal: 10000,
  visionEach: 8000,
  budget: 16000,
};

const DEFAULT_MODELS = 'glm-4v-plus,glm-4v-flash';

const VISION_PROMPT = [
  '这是日本 galgame / 视觉小说相关的美术图（可能是官图、同人图、二创或修图）。',
  '只输出三行，不要解释、不要编号、不要加引号：',
  '作品名（认不出写 不确定）',
  '角色名（认不出写 未知）',
  '一句话外观特征（发色/发型/瞳色/制服，帮助人判断）',
].join('\n');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/** 带超时的 fetch，**连 body 一起**限时 */
async function fetchText(url, opts = {}, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, url: r.url };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- SauceNAO ----------------
async function sauceNao(buf, key) {
  if (!key) return [];
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  fd.append('db', '999');
  fd.append('output_type', '2');
  fd.append('api_key', key);
  const r = await fetchText('https://saucenao.com/search.php', { method: 'POST', body: fd }, T.sauce);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = JSON.parse(r.text);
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
      index: (it.header && it.header.index_name) || 'saucenao',
    });
  }
  return list.slice(0, 8);
}

// ---------------- IQDB ----------------
async function iqdb(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  const r = await fetchText('https://iqdb.org/', { method: 'POST', body: fd, headers: { 'User-Agent': UA } }, T.iqdb);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const html = r.text;
  if (/No relevant matches|no matches found|No image found/i.test(html)) return [];
  const list = [];
  for (const b of html.split('<div class="pages">').slice(1)) {
    const sim = Number((b.match(/class="similarity">(\d+)%/) || [])[1] || 0);
    if (!sim || sim < 55) continue;
    const href = (b.match(/<a href="([^"]+)"[^>]*>\s*<img/) || [])[1];
    const thumb = (b.match(/<img[^>]*src="([^"]+)"/) || [])[1];
    const alt = decodeEntities((b.match(/<img[^>]*alt="([^"]*)"/) || [])[1] || '');
    list.push({
      similarity: sim,
      title: (alt || 'IQDB 命中').slice(0, 120),
      source: 'IQDB',
      url: href ? (href.startsWith('//') ? 'https:' + href : href) : 'https://iqdb.org/',
      thumb: thumb ? (thumb.startsWith('//') ? 'https:' + thumb : thumb) : undefined,
      index: 'iqdb',
    });
    if (list.length >= 8) break;
  }
  return list;
}

// ---------------- ascii2d ----------------
function parseAscii2d(html) {
  const list = [];
  const chunks = html.split('<div class="row item-box">').slice(1);
  for (const c of chunks) {
    const link = c.match(/<a[^>]+class="item-link"[^>]+href="([^"]+)"[^>]*>([^<]*)</);
    const detail = c.match(/<a[^>]+href="(\/search\/[^"]+)"[^>]*>\s*<img/);
    const thumb = c.match(/<img[^>]+src="([^"]+)"/);
    const title = decodeEntities((c.match(/<b>([^<]{2,80})<\/b>/) || [])[1] || '');
    const author = decodeEntities((c.match(/作者[:：]\s*([^<]{1,60})/) || [])[1] || '');
    if (!link && !detail) continue;
    list.push({
      title: title || author || (link ? link[2] : 'ascii2d 命中'),
      source: ['ascii2d', link ? decodeEntities(link[2]) : ''].filter(Boolean).join(' · '),
      url: link ? link[1] : 'https://ascii2d.net' + (detail ? detail[1] : ''),
      thumb: thumb ? (thumb[1].startsWith('//') ? 'https:' + thumb[1] : thumb[1].startsWith('/') ? 'https://ascii2d.net' + thumb[1] : thumb[1]) : undefined,
      index: 'ascii2d',
    });
    if (list.length >= 8) break;
  }
  return list;
}

async function ascii2d(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  const r = await fetchText('https://ascii2d.net/search/file', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
  }, T.ascii2d);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return parseAscii2d(r.text);
}

// ---------------- 视觉模型 ----------------
const EMPTY_ANSWER = /^(不确定|不確定|不能确定|无法确定|无法判断|不知道|认不出|认不出来|无法识别|未知|无|没有|none|unknown|n\/a|null)$/i;

function tidy(line) {
  let s = String(line == null ? '' : line).trim();
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^\s*(?:第?\s*[0-9一二]\s*[行)）、.．:：]|作品(?:名|名称)?|标题|出典|原作|角色(?:名|名称)?|人物|外观(?:特征)?)\s*[:：]\s*/, '');
    s = s.replace(/^\s*[\s"'“”‘’《》「」『』【】]+/, '');
    s = s.replace(/[\s"'“”‘’《》「」『』【】]+$/, '');
    if (s === before) break;
  }
  return s.replace(/[。，、；;,.\s]+$/, '').trim();
}

function parseVision(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;

  let work = '';
  let character = '';
  let look = '';

  const wm = text.match(/(?:作品(?:名|名称)?|出典|原作)\s*[:：]\s*([^\n]+)/);
  if (wm) work = wm[1];
  const cm = text.match(/(?:角色(?:名|名称)?|人物)\s*[:：]\s*([^\n]+)/);
  if (cm) character = cm[1];
  const lm = text.match(/(?:外观|特征|外貌)\s*[:：]\s*([^\n]+)/);
  if (lm) look = lm[1];

  if (!work || !look) {
    const lines = text.split(/\r?\n/).map(tidy).filter(Boolean);
    if (!work && lines[0] && !EMPTY_ANSWER.test(lines[0])) work = lines[0];
    if (!character && lines[1] && !EMPTY_ANSWER.test(lines[1])) character = lines[1];
    if (!look && lines[2]) look = lines[2];
  }

  // 模型爱把提示词里的括号原样抄回来：「作品名（不确定）」「角色名（未知）」
  const stripParen = (s) => tidy(String(s || '').replace(/[（(][^）)]{0,20}[）)]\s*$/, ''));
  work = stripParen(String(work).split(/\s*[\/／|｜]\s*/)[0]);
  character = stripParen(character).split(/\s*[\/／|｜]\s*/)[0];
  if (EMPTY_ANSWER.test(work) || /不确定|认不出/.test(work)) work = '';
  if (/^(作品名?|标题|出典|原作)$/.test(work)) work = '';   // 模型只抄了个标签回来
  if (EMPTY_ANSWER.test(character) || /不确定|认不出/.test(character) || character === work) character = '';
  if (/^(角色名?|角色名称|人物)$/.test(character)) character = '';   // 同上，只抄了标签
  if (look) look = tidy(look.replace(/^(外观|特征|外貌)\s*[:：]\s*/, ''));
  if (!work && !character) return null;
  return {
    work,
    character,
    look,
    text: [work, character ? '角色：' + character : '', look ? '特征：' + look : ''].filter(Boolean).join('\n'),
  };
}

async function visionIdentify(buf, errors) {
  const base = process.env.VISION_BASE;
  const key = process.env.VISION_KEY;
  if (!base || !key) {
    errors.push('vision: 没配 VISION_BASE / VISION_KEY');
    return null;
  }
  const models = String(process.env.VISION_MODELS || DEFAULT_MODELS)
    .split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  const url = base.replace(/\/$/, '') + '/chat/completions';
  const dataUrl = 'data:image/jpeg;base64,' + buf.toString('base64');
  const deadline = Date.now() + T.visionTotal;
  let sawAnswer = false;

  for (const model of models) {
    const left = deadline - Date.now();
    if (left < 1200) { errors.push('vision: 时间不够，跳过 ' + model); break; }
    const t0 = Date.now();
    try {
      const r = await fetchText(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model,
          max_tokens: 300,
          temperature: 0.1,
          messages: [{ role: 'user', content: [
            { type: 'text', text: VISION_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl } },
          ] }],
        }),
      }, Math.min(T.visionEach, left));
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + r.text.slice(0, 90));
      const j = JSON.parse(r.text);
      const choice = j.choices && j.choices[0];
      const content = choice && choice.message && choice.message.content;
      const parsed = parseVision(content);
      if (parsed) {
        parsed.model = model;
        parsed.ms = Date.now() - t0;
        return parsed;
      }
      const said = String(content == null ? '' : content).trim();
      if (said) {
        sawAnswer = true;
        errors.push('vision[' + model + ']: 认不出（' + said.replace(/\s+/g, ' ').slice(0, 24) + '）');
      } else {
        errors.push('vision[' + model + ']: 空回答 (' + (choice && choice.finish_reason) + ')');
      }
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
      errors.push('vision[' + model + ']: ' + (aborted ? '超时 ' + (Date.now() - t0) + 'ms' : e.message));
    }
  }
  if (sawAnswer) return { work: '', character: '', look: '', text: '', unknown: true };
  return null;
}

exports.handler = async (event) => {
  const started = Date.now();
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

  const qs = event.queryStringParameters || {};
  const mode = qs.mode || 'auto';

  // ---- 调试模式：只看各源通不通、返回什么 ----
  if (qs.debug === '1') {
    const report = {};
    const raw = {};
    await Promise.all([
      (async () => {
        const t0 = Date.now();
        try {
          const r = await fetchText('https://iqdb.org/', { method: 'POST', body: (() => { const fd = new FormData(); fd.append('file', new Blob([buf]), 'image.jpg'); return fd; })(), headers: { 'User-Agent': UA } }, T.iqdb);
          report.iqdb = { status: r.status, ms: Date.now() - t0, len: r.text.length, url: r.url };
          raw.iqdb = r.text.slice(0, 1200);
        } catch (e) { report.iqdb = { err: e.message, ms: Date.now() - t0 }; }
      })(),
      (async () => {
        const t0 = Date.now();
        try {
          const fd = new FormData(); fd.append('file', new Blob([buf]), 'image.jpg');
          const r = await fetchText('https://ascii2d.net/search/file', { method: 'POST', body: fd, headers: { 'User-Agent': UA } }, T.ascii2d);
          report.ascii2d = { status: r.status, ms: Date.now() - t0, len: r.text.length, url: r.url };
          raw.ascii2d = r.text.slice(0, 300);
        } catch (e) { report.ascii2d = { err: e.message, ms: Date.now() - t0 }; }
      })(),
      (async () => {
        const t0 = Date.now();
        try {
          const fd = new FormData(); fd.append('file', new Blob([buf]), 'image.jpg');
          fd.append('db', '999');
          const r = await fetchText('https://saucenao.com/search.php', { method: 'POST', body: fd, headers: { 'User-Agent': UA } }, 12000);
          report.saucenao_nokey = { status: r.status, ms: Date.now() - t0, len: r.text.length, sim: (r.text.match(/similarity.sim/g) || []).length };
          raw.saucenao = r.text.slice(0, 24000);
        } catch (e) { report.saucenao_nokey = { err: e.message, ms: Date.now() - t0 }; }
      })(),
      (async () => {
        const t0 = Date.now();
        try {
          const r = await fetchText('https://danbooru.donmai.us/posts.json?tags=green_hair+twintails+red_eyes&limit=3', { headers: { 'User-Agent': UA } }, 8000);
          report.danbooru = { status: r.status, ms: Date.now() - t0, len: r.text.length };
        } catch (e) { report.danbooru = { err: e.message, ms: Date.now() - t0 }; }
      })(),
      (async () => {
        const t0 = Date.now();
        try {
          const fd = new FormData(); fd.append('image', new Blob([buf]), 'image.jpg');
          const r = await fetchText('https://api.trace.moe/search?anilistInfo', { method: 'POST', body: fd, headers: { 'User-Agent': UA } }, 8000);
          report.tracemoe = { status: r.status, ms: Date.now() - t0, len: r.text.length };
        } catch (e) { report.tracemoe = { err: e.message, ms: Date.now() - t0 }; }
      })(),
    ]);
    return out(200, { report, raw });
  }

  const result = { matches: [], vision: null, errors: [] };

  const jobs = [];
  if (mode !== 'vision') {
    jobs.push(
      sauceNao(buf, process.env.SAUCENAO_KEY)
        .then((list) => { if (list.length) result.matches = list; })
        .catch((e) => result.errors.push('saucenao: ' + e.message))
    );
    jobs.push(
      iqdb(buf)
        .then((list) => { if (list.length && !result.matches.length) result.matches = list; })
        .catch((e) => result.errors.push('iqdb: ' + e.message))
    );
    jobs.push(
      ascii2d(buf)
        .then((list) => { if (list.length && !result.matches.length) result.matches = list; })
        .catch((e) => result.errors.push('ascii2d: ' + e.message))
    );
  }
  if (mode !== 'search') {
    jobs.push(visionIdentify(buf, result.errors).then((v) => { if (v) result.vision = v; }));
  }
  await Promise.all(jobs);

  result.mode = mode;
  result.ms = Date.now() - started;
  result.hasSauce = Boolean(process.env.SAUCENAO_KEY);
  result.hasVision = Boolean(process.env.VISION_BASE && process.env.VISION_KEY);
  return out(200, result);
};
