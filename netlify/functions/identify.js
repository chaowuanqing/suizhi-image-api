/**
 * 穗织工坊 · 识图中转（Netlify Function）v3
 *
 * 上一版的问题：**只有视觉模型在干活**。
 *   - SauceNAO 必须配 key 才走（没 key 直接跳过）；
 *   - IQDB 要 10~17 秒才吐完 body，5 秒超时把它掐死；
 *   - ascii2d 被 Cloudflare 拦（403 challenge）。
 * 结果就是「认不出」= 模型没认出来 → 一切全靠模型猜。
 *
 * 这一版（v3）实测发现：**SauceNAO 网页版不带 key 也能查**（POST 图片到 search.php，返回 HTML），
 * 从 Netlify 机房 0.5~2 秒就回来。于是改成：
 *   ① SauceNAO 网页反查（免 key，主力）
 *   ② 视觉模型（glm-4v-plus → glm-4v-flash）并行，作为二次确认 / 给角色特征
 * 两条腿并行，总耗时约 2~4 秒；IQDB / ascii2d 都去掉（一个超时、一个被 Cloudflare 挡）。
 *
 * 请求：POST /api/identify?mode=auto|search|vision   body = 图片二进制
 * 调试：POST /api/identify?debug=1  返回各源状态与 HTML 片段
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
  sauceHtml: 12000,
  sauceJson: 9000,
  visionTotal: 10000,
  visionEach: 8000,
};

const DEFAULT_MODELS = 'glm-4v-plus,glm-4v-flash';

const VISION_PROMPT = [
  '这是日本 galgame / 视觉小说相关的美术图（可能是官图、同人图、二创或修图）。',
  '只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字：',
  '{"work":"出自哪部作品（原名或常用中文名，认不出就空字符串）","character":"角色名（认不出就空字符串）","look":"一句话外观特征：发色/发型/瞳色/制服"}',
  '注意：确实认不出就把 work 和 character 留空，不要编造。',
].join('\n');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 低于这个相似度就别当「命中」了（SauceNAO 认到同图通常 80%+） */
const MIN_SIM = 62;

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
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

/** 网页版反查（免 key）：POST 图片 → HTML 结果页 */
async function sauceNaoHtml(buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  fd.append('db', '999');
  const r = await fetchText('https://saucenao.com/search.php', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
  }, T.sauceHtml);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (/Too many searches|rate limit|被禁止|Access Denied/i.test(r.text)) throw new Error('被 SauceNAO 限速了，过一会儿再试');
  if (/No results found|couldn't find any results|Insufficient image data/i.test(r.text)) return [];
  return parseSauceHtml(r.text);
}

function parseSauceHtml(html) {
  const list = [];
  const chunks = html.split('<table class="resulttable">').slice(1);
  for (const c of chunks) {
    const sim = Number((c.match(/resultsimilarityinfo">\s*([\d.]+)%/) || [])[1] || 0);
    if (!sim || sim < MIN_SIM) continue;

    // 命中哪个库：<img title="Index #35: Twitter - xxxx.jpg">
    const dbName = ((c.match(/title="Index #\d+:\s*([^-"]+?)\s*-/) || [])[1] || '').trim();
    let title = stripTags((c.match(/resulttitle"><strong>([\s\S]{0,300}?)<\/strong>/) || [])[1] || '');
    const creator = stripTags((c.match(/Creator\(s\):<\/strong>([\s\S]{0,140}?)<br/) || [])[1] || '');
    const ext = (c.match(/href="(https?:\/\/(?!saucenao\.com)[^"]+)"/) || [])[1];
    const thumb = (c.match(/data-src2="([^"]+)"/) || c.match(/data-src="([^"]+)"/) || [])[1];

    // Twitter 的标题是一串时间戳，没意义，换成「库名 + 原图」
    if (!title || /^\d{4}-\d{2}-\d{2}T/.test(title) || title.length < 3) {
      title = (dbName ? dbName + ' 原图' : 'SauceNAO 命中');
    }
    let host = '';
    try { host = ext ? new URL(ext).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }

    list.push({
      similarity: sim,
      title: title.slice(0, 120),
      source: ['SauceNAO', dbName, creator].filter(Boolean).join(' · ').slice(0, 120),
      url: ext || 'https://saucenao.com/',
      thumb,
      index: host || 'saucenao',
    });
    if (list.length >= 8) break;
  }
  return list;
}

/** 配了 key 就走 JSON 接口（更稳、字段更全） */
async function sauceNaoJson(buf, key) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'image.jpg');
  fd.append('db', '999');
  fd.append('output_type', '2');
  fd.append('api_key', key);
  const r = await fetchText('https://saucenao.com/search.php', { method: 'POST', body: fd, headers: { 'User-Agent': UA } }, T.sauceJson);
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
  let text = String(raw || '').trim();
  if (!text) return null;

  // 优先按 JSON 解析（提示词就是让它输出 JSON）
  const jsonText = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const brace = jsonText.match(/\{[\s\S]*\}/);
  if (brace) {
    try {
      const o = JSON.parse(brace[0]);
      const work = tidy(String(o.work || ''));
      const character = tidy(String(o.character || ''));
      const look = tidy(String(o.look || ''));
      if ((work || character) && !/不确定|认不出|未知|unknown？?/i.test(work + character)) {
        return {
          work,
          character: character === work ? '' : character,
          look,
          text: [work, character ? '角色：' + character : '', look ? '特征：' + look : ''].filter(Boolean).join('\n'),
        };
      }
      if (look) return { work: '', character: '', look, text: '特征：' + look, unknown: true };
      return null;
    } catch {
      // 落到下面的逐行解析
    }
  }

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
  if (/^(作品名?|标题|出典|原作)$/.test(work)) work = '';
  if (EMPTY_ANSWER.test(character) || /不确定|认不出/.test(character) || character === work) character = '';
  if (/^(角色名?|角色名称|人物)$/.test(character)) character = '';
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

  if (qs.debug === '1') {
    const t0 = Date.now();
    try {
      const r = await fetchText('https://saucenao.com/search.php', {
        method: 'POST',
        body: (() => { const fd = new FormData(); fd.append('file', new Blob([buf]), 'image.jpg'); fd.append('db', '999'); return fd; })(),
        headers: { 'User-Agent': UA },
      }, T.sauceHtml);
      const parsed = parseSauceHtml(r.text);
      return out(200, {
        saucenao: { status: r.status, ms: Date.now() - t0, len: r.text.length, parsed },
        sims: [...r.text.matchAll(/resultsimilarityinfo">\s*([\d.]+)%/g)].map((m) => Number(m[1])),
      });
    } catch (e) {
      return out(200, { saucenao: { err: e.message, ms: Date.now() - t0 } });
    }
  }

  const result = { matches: [], vision: null, errors: [] };

  const jobs = [];
  if (mode !== 'vision') {
    const key = process.env.SAUCENAO_KEY;
    jobs.push(
      (key ? sauceNaoJson(buf, key) : sauceNaoHtml(buf))
        .then((list) => { if (list.length) result.matches = list; })
        .catch((e) => result.errors.push('saucenao: ' + e.message))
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
