/**
 * 穗织工坊 · 识图中转（Netlify Function）
 *
 * 请求：POST /api/identify?mode=auto|search|vision   body = 图片二进制
 *
 * 设计要点（v1.00.14 修）：
 *   1. 反查（SauceNAO / IQDB）和视觉模型**并行**跑，总耗时 ≈ 最慢那条腿（约 5~9 秒），
 *      以前是串行：IQDB 卡 6 秒 + 模型 20 秒 → 撞 Netlify 的 30 秒空闲上限，浏览器只看到 504。
 *   2. 每条外部请求都有超时；哪个挂掉就只记一条 errors，不拖住整个函数。
 *   3. 视觉模型走「模型链」（默认 glm-4v-plus → glm-4v-flash），前一个超时/空回答/报错就换下一个。
 *      （glm-4.5v 是推理模型，会把 token 全花在 reasoning 上、content 为空，所以不放链里。）
 *   4. 模型回答做清洗：去掉「第1行:」「作品：」这类前缀和引号，输出 work / character / text 三个字段。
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

// 各条腿的超时（毫秒）。加起来必须明显小于平台上限（Netlify 同步函数约 30 秒）。
const T = {
  sauce: 8000,
  iqdb: 5000,
  visionTotal: 12000,
  visionEach: 9000,
};

// 模型链：前面失败就往后落。可用环境变量 VISION_MODELS（逗号分隔）覆盖。
const DEFAULT_MODELS = 'glm-4v-plus,glm-4v-flash';

const VISION_PROMPT = [
  '这是日本 galgame / 视觉小说相关的美术图（可能是官图、同人图、二创或修图）。',
  '只输出两行，不要解释、不要编号、不要加引号：',
  '第1行：作品名（原名或常用中文名；认不出就写 不确定）',
  '第2行：角色名（认不出就写 未知）',
].join('\n');

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/**
 * 带超时的 fetch，**连 body 一起**限时。
 * 之前只在「收到响应头」之前计时，IQDB 这种慢慢吐 body 的站点照样能把函数拖到 90 秒
 * （实测：2.1 秒拿到头，body 又流了 15 秒）→ 一定要把 r.text() 包在同一个定时器里。
 */
async function fetchText(url, opts = {}, ms = 8000) {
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
      index: (it.header && it.header.index_name) || '',
    });
  }
  return list.slice(0, 8);
}

async function iqdb(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  const r = await fetchText('https://iqdb.org/', { method: 'POST', body: fd }, T.iqdb);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const html = r.text;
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

const EMPTY_ANSWER = /^(不确定|不能确定|无法确定|无法判断|不知道|认不出|认不出来|无法识别|未知|无|没有|none|unknown|n\/a|null)$/i;

/** 去掉两头的引号/书名号/标点和「作品：」「第1行:」这类前缀 */
function tidy(line) {
  let s = String(line == null ? '' : line).trim();
  // 反复剥前缀：有的模型会写「第1行：作品名：xxx」
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^\s*(?:第?\s*[0-9一二]\s*[行)）、.．:：]|作品(?:名|名称)?|标题|出典|原作|角色(?:名|名称)?|人物)\s*[:：]\s*/, '');
    s = s.replace(/^\s*[\s"'“”‘’《》「」『』【】]+/, '');
    s = s.replace(/[\s"'“”‘’《》「」『』【】]+$/, '');
    if (s === before) break;
  }
  return s.replace(/[。，、；;,.\s]+$/, '').trim();
}

/**
 * 把模型那段自由文本压成「作品 / 角色」两个字段。
 * 认不出时返回 null（调用方会换下一个模型）。
 */
function parseVision(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;

  let work = '';
  let character = '';

  const wm = text.match(/(?:作品(?:名|名称)?|出典|原作)\s*[:：]\s*([^\n]+)/);
  if (wm) work = wm[1];
  const cm = text.match(/(?:角色(?:名|名称)?|人物)\s*[:：]\s*([^\n]+)/);
  if (cm) character = cm[1];

  if (!work) {
    const lines = text
      .split(/\r?\n/)
      .map(tidy)
      .filter((l) => l && !EMPTY_ANSWER.test(l));
    if (lines.length) {
      work = lines[0];
      if (!character && lines[1]) character = lines[1];
    }
  }

  // "千恋＊万花 / Senren Banka" 这种双语标题只留前半
  work = tidy(String(work).split(/\s*[\/／|｜]\s*/)[0]);
  character = tidy(character).split(/\s*[\/／|｜]\s*/)[0];
  if (EMPTY_ANSWER.test(work)) work = '';
  if (EMPTY_ANSWER.test(character) || character === work) character = '';

  if (!work && !character) return null;
  return {
    work,
    character,
    text: [work, character ? '角色：' + character : ''].filter(Boolean).join('\n'),
  };
}

/** 依次试模型链，返回 {text, work, character, model} 或 null；失败原因写进 errors */
async function visionIdentify(buf, errors) {
  const base = process.env.VISION_BASE;
  const key = process.env.VISION_KEY;
  if (!base || !key) {
    errors.push('vision: 没配 VISION_BASE / VISION_KEY');
    return null;
  }
  // 注意：老的 VISION_MODEL 变量已经不用了（它只填一个模型，会把模型链锁死在这个弱模型上）。
  // 想只用一个模型就填 VISION_MODELS=glm-4v-flash。
  const models = String(process.env.VISION_MODELS || DEFAULT_MODELS)
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const url = base.replace(/\/$/, '') + '/chat/completions';
  const dataUrl = 'data:image/jpeg;base64,' + buf.toString('base64');
  const deadline = Date.now() + T.visionTotal;
  let sawAnswer = false; // 模型确实开口了（只是说不确定）→ 别报「空回答」

  for (const model of models) {
    const left = deadline - Date.now();
    if (left < 1200) {
      errors.push('vision: 时间不够，跳过 ' + model);
      break;
    }
    const t0 = Date.now();
    try {
      const r = await fetchText(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify({
            model,
            // 推理型模型（glm-4.5v）会把 token 全烧在 reasoning 上，这里只给普通模型用 300 就够
            max_tokens: 300,
            temperature: 0.1,
            messages: [{ role: 'user', content: [
              { type: 'text', text: VISION_PROMPT },
              { type: 'image_url', image_url: { url: dataUrl } },
            ] }],
          }),
        },
        Math.min(T.visionEach, left)
      );
      const txt = r.text;
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + txt.slice(0, 90));
      const j = JSON.parse(txt);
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
        // 模型明确说「不确定」——这是有效回答，记下来但继续试下一个模型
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
  if (sawAnswer) return { work: '', character: '', text: '', unknown: true };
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

  const mode = (event.queryStringParameters && event.queryStringParameters.mode) || 'auto';
  const result = { matches: [], vision: null, errors: [] };

  // 反查和视觉模型并行：总耗时只取最慢那条腿，不再串着等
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
