// 新聞雷達
// 定時抓 Naver 新聞 + Google News，把同一則新聞的各家報導歸成一組，
// 找出最早發布的那篇（第一手），只把「新出現的新聞」推到 LINE（或 Discord）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';

// ───────── 設定 ─────────
const CONFIG = {
  // 關鍵字放在 GitHub Secrets，格式：韓文=中文譯名，多個用逗號分隔
  // 例如「홍길동=洪吉童」；沒有「=」就只搜尋、不指定譯名
  keywords: (process.env.KEYWORDS || '').split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [ko, zh] = s.split('=').map(x => x.trim());
    return { ko, zh: zh || '' };
  }),
  // 標題相似度（0~1）超過這個值，就當作同一則新聞
  similarity: Number(process.env.SIMILARITY || 0.55),
  // 多久以內的報導才會被歸到同一組
  clusterWindowHours: 72,
  // 紀錄保留天數（超過就清掉，避免檔案一直變大）
  keepDays: 14,
  // 第一次執行時，只推送最近幾小時的新聞，避免一次洗版
  firstRunHours: 24,
  stateFile: process.env.STATE_FILE ||
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'seen.json'),
  naverId: process.env.NAVER_CLIENT_ID,
  naverSecret: process.env.NAVER_CLIENT_SECRET,
  webhook: process.env.DISCORD_WEBHOOK_URL,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
  lineToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  lineTo: process.env.LINE_USER_ID,           // 你的 User ID（U 開頭），或群組 ID
  // 每月額度要留幾則備用（例如自己手動發訊息用）
  lineReserve: Number(process.env.LINE_RESERVE || 10),
  // 即時模式：只要剩下的額度還夠「之後每天至少推這麼多次」，就有新聞馬上推；
  // 不夠了才切換成省額度模式（累積成一批、限制每天次數）
  lineSafePerDay: Number(process.env.LINE_SAFE_PER_DAY || 3),
  dryRun: process.env.DRY_RUN === '1',
};

// 常見韓國媒體網域 → 名稱（沒列到的就顯示網域）
const OUTLETS = {
  'yna.co.kr': '연합뉴스', 'newsen.com': '뉴스엔', 'osen.co.kr': 'OSEN',
  'starnewskorea.com': '스타뉴스', 'xportsnews.com': '엑스포츠뉴스', 'mydaily.co.kr': '마이데일리',
  'tenasia.co.kr': '텐아시아', 'sportschosun.com': '스포츠조선', 'sports.donga.com': '스포츠동아',
  'isplus.com': '일간스포츠', 'mk.co.kr': '매일경제', 'news1.kr': '뉴스1', 'newsis.com': '뉴시스',
  'sedaily.com': '서울경제', 'hankyung.com': '한국경제', 'joynews24.com': '조이뉴스24',
  'topstarnews.net': '톱스타뉴스', 'dispatch.co.kr': '디스패치', 'sportsseoul.com': '스포츠서울',
  'heraldcorp.com': '헤럴드경제', 'edaily.co.kr': '이데일리', 'chosun.com': '조선일보',
  'joongang.co.kr': '중앙일보', 'donga.com': '동아일보', 'tvreport.co.kr': 'TV리포트',
};

// ───────── 小工具 ─────────
const decodeEntities = s => s
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&amp;/g, '&');

const cleanTitle = s => decodeEntities(String(s || '').replace(/<[^>]+>/g, '')).trim();

// 比對用：拿掉 [단독]、括號標籤、標點和空白
function normalize(title) {
  return title
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

// Dice 係數：兩個標題共有的雙字組比例
export function similarity(a, b) {
  const A = bigrams(normalize(a)), B = bigrams(normalize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

const isExclusive = t => /\[\s*단독\s*\]|단독/.test(t.slice(0, 12));

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^(www|m|news|n)\./, ''); } catch { return ''; }
}
function outletName(url) {
  const h = hostOf(url);
  const hit = Object.keys(OUTLETS).find(d => h === d || h.endsWith('.' + d));
  return hit ? OUTLETS[hit] : h;
}

// 自己組合格式，不依賴各環境的語系設定（有些環境日期和時間之間會沒有空格）
const fmtTaipei = ts => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
};

// ───────── 資料來源 ─────────
async function fetchNaver(keyword) {
  if (!CONFIG.naverId || !CONFIG.naverSecret) return [];
  const url = `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(keyword)}&display=100&sort=date`;
  const res = await fetch(url, {
    headers: { 'X-Naver-Client-Id': CONFIG.naverId, 'X-Naver-Client-Secret': CONFIG.naverSecret },
  });
  if (!res.ok) throw new Error(`Naver ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.items || []).map(it => {
    const url = it.originallink || it.link;
    return {
      title: cleanTitle(it.title),
      url,
      naverUrl: it.link?.includes('naver.com') ? it.link : null,
      desc: cleanTitle(it.description),
      outlet: outletName(url),
      time: Date.parse(it.pubDate),
      via: 'Naver',
    };
  });
}

// 依關鍵字的文字判斷要搜尋哪一國的 Google News
export function editionFor(keyword) {
  if (/[\uAC00-\uD7AF]/.test(keyword)) return 'hl=ko&gl=KR&ceid=KR:ko';          // 韓文
  if (/[\u3040-\u30FF]/.test(keyword)) return 'hl=ja&gl=JP&ceid=JP:ja';          // 日文（有假名）
  if (/[\u4E00-\u9FFF]/.test(keyword)) return 'hl=zh-TW&gl=TW&ceid=TW:zh-Hant';  // 中文
  return 'hl=en-US&gl=US&ceid=US:en';                                              // 英文和其他
}

async function fetchGoogle(keyword) {
  // 多個字的關鍵字（例如英文全名）加上引號，只找完整符合的
  const q = /\s/.test(keyword) ? `"${keyword}"` : keyword;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&${editionFor(keyword)}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 news-radar' } });
  if (!res.ok) throw new Error(`Google News ${res.status}`);
  const xml = await res.text();
  const parsed = new XMLParser({ ignoreAttributes: false }).parse(xml);
  let items = parsed?.rss?.channel?.item || [];
  if (!Array.isArray(items)) items = [items];
  return items.map(it => {
    const source = typeof it.source === 'object' ? it.source['#text'] : it.source;
    let title = cleanTitle(it.title);
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    return {
      title,
      url: it.link,
      outlet: source || hostOf(it.source?.['@_url'] || ''),
      time: Date.parse(it.pubDate),
      via: 'Google',
    };
  });
}

// ───────── 狀態檔 ─────────
function loadState() {
  try { return JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8')); }
  catch { return { urls: {}, clusters: [] }; }
}
function saveState(state) {
  fs.mkdirSync(path.dirname(CONFIG.stateFile), { recursive: true });
  fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
}

// ───────── 核心：去重 + 歸組 ─────────
export function processItems(items, state, now = Date.now()) {
  const firstRun = state.clusters.length === 0 && Object.keys(state.urls).length === 0;
  const windowMs = CONFIG.clusterWindowHours * 3600e3;
  const touched = new Set();

  // 依發布時間從早到晚處理，最早的自然成為每組的「第一手」
  const fresh = items
    .filter(it => it.title && it.url && Number.isFinite(it.time))
    .sort((a, b) => a.time - b.time);

  for (const it of fresh) {
    if (state.urls[it.url]) continue;
    state.urls[it.url] = now;

    let best = null, bestScore = 0;
    for (const c of state.clusters) {
      if (Math.abs(it.time - c.first.time) > windowMs) continue;
      const score = similarity(it.title, c.first.title);
      if (score > bestScore) { best = c; bestScore = score; }
    }

    if (best && bestScore >= CONFIG.similarity) {
      // 同一則新聞：記下跟進的媒體；如果這篇更早，就換它當第一手
      if (!best.outlets.includes(it.outlet)) best.outlets.push(it.outlet);
      if (it.time < best.first.time) best.first = it;
      if (isExclusive(it.title)) best.exclusive = true;
      if (!best.desc && it.desc) best.desc = it.desc;
      if (!best.articleUrl && it.via === 'Naver') best.articleUrl = it.url;
      best.lastSeen = now;
      touched.add(best);
    } else {
      const c = {
        id: `${it.time}-${Math.random().toString(36).slice(2, 7)}`,
        first: it,
        desc: it.desc || '',
        articleUrl: it.via === 'Naver' ? it.url : null,
        outlets: [it.outlet],
        exclusive: isExclusive(it.title),
        notified: false,
        lastSeen: now,
      };
      state.clusters.push(c);
      touched.add(c);
    }
  }

  // 要通知的：還沒通知過的新組；第一次執行時只取最近 N 小時
  const cutoff = now - CONFIG.firstRunHours * 3600e3;
  const toNotify = state.clusters.filter(c => !c.notified && (!firstRun || c.first.time >= cutoff));
  for (const c of state.clusters) if (!c.notified && firstRun && c.first.time < cutoff) c.notified = true;

  // 清理過期紀錄
  const keepMs = CONFIG.keepDays * 86400e3;
  state.clusters = state.clusters.filter(c => now - c.lastSeen < keepMs);
  for (const [u, t] of Object.entries(state.urls)) if (now - t > keepMs) delete state.urls[u];

  return toNotify.sort((a, b) => a.first.time - b.first.time);
}

// ───────── 翻譯＋大綱（Claude API）─────────
// 盡量抓原文頁面的 og:description，讓大綱比只看標題更完整
async function fetchArticleSummary(url) {
  if (!url) return '';
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; news-radar)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return '';
    const html = (await res.text()).slice(0, 300_000);
    const meta = html.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]*content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:description|description)["']/i);
    return meta ? cleanTitle(meta[1]).slice(0, 600) : '';
  } catch { return ''; }
}

async function translate(clusters) {
  const todo = clusters.filter(c => !c.zh);
  if (!todo.length || !CONFIG.anthropicKey) return;

  await Promise.all(todo.map(async c => {
    const extra = await fetchArticleSummary(c.articleUrl);
    if (extra.length > (c.desc || '').length) c.desc = extra;
  }));

  const input = todo.map((c, i) => ({ i, title: c.first.title, outlet: c.first.outlet, snippet: c.desc || '' }));
  const names = CONFIG.keywords.filter(k => k.zh).map(k => `「${k.ko}」一律譯為「${k.zh}」`).join('、');
  const prompt = `以下是新聞（可能是韓文、日文、英文或中文）。請逐則翻譯成台灣用語的繁體中文（原本就是繁體中文的保持原樣）：
- zh_title：翻譯後的標題（保留 [獨家] 等標記${names ? `，人名${names}` : ''}）
- summary：1～2 句繁體中文大綱，說明這則新聞的重點（作品名稱、日期、活動、地點等具體資訊要保留）；若 snippet 是空的，就只根據標題寫，不要自行推測沒寫到的內容

只回傳 JSON 陣列，格式：[{"i":0,"zh_title":"...","summary":"..."}]，不要有其他文字。

${JSON.stringify(input)}`;

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CONFIG.anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: CONFIG.model,
        max_tokens: 4000,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
    const data = await res.json();
    const text = data.content.map(b => b.text || '').join('');
    const json = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    for (const r of json) {
      const c = todo[r.i];
      if (c && r.zh_title) c.zh = { title: r.zh_title, summary: r.summary || '' };
    }
  } catch (e) {
    // 翻譯失敗不影響推送，只是卡片會顯示韓文原文
    console.error(`翻譯失敗：${e.message}`);
  }
}

// ───────── Discord 通知 ─────────
function toEmbed(c) {
  const f = c.first;
  const others = c.outlets.length - 1;
  const lines = [
    ...(c.zh ? [`**${c.zh.title}**`, c.zh.summary, `> ${f.title}`, ''] : []),
    `📰 **${f.outlet}** · ${fmtTaipei(f.time)}（台北時間）`,
    others > 0 ? `🔁 另有 ${others} 家跟進：${c.outlets.slice(1, 8).join('、')}${others > 7 ? '…' : ''}` : '🆕 目前只有這一家報導',
  ];
  if (f.naverUrl) lines.push(`[Naver 版本](${f.naverUrl})`);
  return {
    title: (c.exclusive ? '⭐ 獨家｜' : '') + f.title.slice(0, 240),
    url: f.url,
    description: lines.join('\n'),
    color: c.exclusive ? 0xe8590c : 0x4c6ef5,
    footer: { text: `來源：${f.via}` },
  };
}

async function notifyDiscord(clusters) {
  const embeds = clusters.map(toEmbed);
  for (let i = 0; i < embeds.length; i += 10) {
    const res = await fetch(CONFIG.webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: '新聞雷達', embeds: embeds.slice(i, i + 10) }),
    });
    if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
    await new Promise(r => setTimeout(r, 1200));
  }
}

// ───────── LINE 通知 ─────────
// 一次 push 最多 5 則訊息物件、每個 carousel 最多 12 張卡片，
// 但整個 push 只算 1 則額度，所以同一批新聞全部塞在同一次 push 裡。
function toBubble(c) {
  const f = c.first;
  const others = c.outlets.length - 1;
  return {
    type: 'bubble',
    size: 'kilo',
    header: {
      type: 'box', layout: 'vertical', paddingAll: '12px',
      backgroundColor: c.exclusive ? '#E8590C' : '#4C6EF5',
      contents: [{ type: 'text', text: c.exclusive ? '⭐ 獨家' : '🆕 第一手', color: '#FFFFFF', size: 'sm', weight: 'bold' }],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'md',
      contents: [
        { type: 'text', text: (c.zh?.title || f.title).slice(0, 150), wrap: true, weight: 'bold', size: 'md', maxLines: 4 },
        ...(c.zh?.summary ? [{ type: 'text', text: c.zh.summary.slice(0, 300), wrap: true, size: 'sm', color: '#333333', maxLines: 6 }] : []),
        ...(c.zh ? [{ type: 'text', text: f.title.slice(0, 150), wrap: true, size: 'xxs', color: '#999999', maxLines: 3 }] : []),
        { type: 'separator' },
        { type: 'text', text: `📰 ${f.outlet}`, size: 'sm', color: '#555555' },
        { type: 'text', text: `🕒 ${fmtTaipei(f.time)}（台北）`, size: 'sm', color: '#555555' },
        { type: 'text', text: others > 0 ? `🔁 另有 ${others} 家跟進` : '目前只有這一家報導', size: 'xs', color: '#888888' },
      ],
    },
    footer: {
      type: 'box', layout: 'vertical',
      contents: [{ type: 'button', style: 'link', height: 'sm',
        action: { type: 'uri', label: '閱讀原文', uri: (f.naverUrl || f.url).slice(0, 1000) } }],
    },
  };
}

function toLineMessages(clusters) {
  const msgs = [];
  for (let i = 0; i < clusters.length && msgs.length < 5; i += 12) {
    const batch = clusters.slice(i, i + 12);
    msgs.push({
      type: 'flex',
      altText: `新聞 ${clusters.length} 則：${batch[0].zh?.title || batch[0].first.title}`.slice(0, 400),
      contents: { type: 'carousel', contents: batch.map(toBubble) },
    });
  }
  return msgs;
}

async function lineApi(pathname, body) {
  const res = await fetch(`https://api.line.me${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${CONFIG.lineToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`LINE ${pathname} ${res.status}: ${await res.text()}`);
  return res.json();
}

const taipeiDate = (ts = Date.now()) => new Date(ts).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });

// 依剩餘額度平均分到這個月剩下的每一天
async function lineDailyBudget() {
  const [quota, used] = await Promise.all([
    lineApi('/v2/bot/message/quota'),
    lineApi('/v2/bot/message/quota/consumption'),
  ]);
  if (quota.type === 'none') return { remaining: Infinity, perDay: Infinity, daysLeft: 1 }; // 沒有上限的方案
  const remaining = quota.value - used.totalUsage - CONFIG.lineReserve;
  const [y, m, d] = taipeiDate().split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const daysLeft = daysInMonth - d + 1;
  return { remaining, daysLeft, perDay: Math.max(1, Math.floor(remaining / daysLeft)) };
}

async function notifyLine(clusters, state) {
  const today = taipeiDate();
  if (state.linePush?.date !== today) state.linePush = { date: today, count: 0 };
  const { remaining, perDay, daysLeft } = await lineDailyBudget();
  if (remaining <= 0) {
    console.log(`LINE 本月額度已用完，${clusters.length} 則新聞先保留`);
    return [];
  }
  const instant = remaining > daysLeft * CONFIG.lineSafePerDay;
  if (!instant && state.linePush.count >= perDay) {
    console.log(`省額度模式：今天已推 ${state.linePush.count}/${perDay} 次，${clusters.length} 則新聞留到下次一起推`);
    return [];
  }
  console.log(`${instant ? '即時模式' : '省額度模式'}：本月剩 ${remaining} 則，推送 ${clusters.length} 則新聞`);
  const sent = clusters.slice(0, 60); // 5 個 carousel × 12 張
  await lineApi('/v2/bot/message/push', { to: CONFIG.lineTo, messages: toLineMessages(sent) });
  state.linePush.count++;
  return sent;
}

// 回傳實際送出的新聞（LINE 額度不夠時會留到下次）
async function notify(clusters, state) {
  if (!clusters.length) return [];
  await translate(clusters.slice(0, 60));
  if (CONFIG.dryRun) {
    console.log(JSON.stringify(CONFIG.lineToken ? toLineMessages(clusters) : clusters.map(toEmbed), null, 2));
    return clusters;
  }
  if (CONFIG.lineToken && CONFIG.lineTo) return notifyLine(clusters, state);
  if (CONFIG.webhook) { await notifyDiscord(clusters); return clusters; }
  // 不在 log 印出標題（公開 repo 的執行紀錄任何人都看得到）
  throw new Error('沒有設定 LINE（LINE_CHANNEL_ACCESS_TOKEN、LINE_USER_ID）或 DISCORD_WEBHOOK_URL');
  return clusters;
}

// ───────── 主程式 ─────────
async function main() {
  const state = loadState();
  const items = [];
  if (!CONFIG.keywords.length) throw new Error('沒有設定 KEYWORDS（請在 GitHub Secrets 新增）');
  // 注意：公開 repo 的執行紀錄任何人都看得到，所以 log 裡不印出關鍵字或新聞標題
  for (const [i, kw] of CONFIG.keywords.entries()) {
    for (const [name, fn] of [['Naver', fetchNaver], ['Google', fetchGoogle]]) {
      try { items.push(...await fn(kw.ko)); }
      catch (e) { console.error(`[${name}] 第 ${i + 1} 個關鍵字抓取失敗：${e.message}`); }
    }
  }
  const toNotify = processItems(items, state);
  const sent = await notify(toNotify, state);
  for (const c of sent) c.notified = true;
  saveState(state);
  console.log(`抓到 ${items.length} 篇，待通知 ${toNotify.length} 則，已送出 ${sent.length} 則，目前追蹤 ${state.clusters.length} 組`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
