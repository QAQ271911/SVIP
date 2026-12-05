'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STATE_FILE = path.join(DATA_DIR, 'board.json');
const ADMIN_KEY = process.env.ADMIN_KEY || 'svip-2f9k4d';

const MAX_MESSAGES = 800;
const MAX_VISITS = 400;
const MAX_ROOM_MSGS = 3000;
const AVATAR_MAX = 7;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) {}

/* ---------------- state ---------------- */

let state = { messages: [], visits: [], profiles: {}, follows: {}, rooms: {}, roomMsgs: [], blocks: 0, presence: {} };

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!raw) return;
    if (Array.isArray(raw.messages)) state.messages = raw.messages;
    if (Array.isArray(raw.visits)) state.visits = raw.visits;
    if (raw.profiles && typeof raw.profiles === 'object') state.profiles = raw.profiles;
    if (raw.follows && typeof raw.follows === 'object') state.follows = raw.follows;
    if (raw.rooms && typeof raw.rooms === 'object') state.rooms = raw.rooms;
    if (Array.isArray(raw.roomMsgs)) state.roomMsgs = raw.roomMsgs;
    if (typeof raw.blocks === 'number') state.blocks = raw.blocks;
    if (raw.presence && typeof raw.presence === 'object') state.presence = raw.presence;
  } catch (e) {
    console.error('[state] load failed:', e.message);
  }
}

let saveTimer = null;
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8'); }
    catch (e) { console.error('[state] save failed:', e.message); }
  }, 400);
}

/* ---------------- classify ---------------- */

const AGENTS = [
  [/GPTBot|ChatGPT-User|OAI-SearchBot|OpenAI/i, 'OpenAI'],
  [/ClaudeBot|Claude-Web|Claude-User|Anthropic/i, 'Claude'],
  [/PerplexityBot|Perplexity/i, 'Perplexity'],
  [/Google-Extended|Gemini|Googlebot/i, 'Google'],
  [/Bingbot|Copilot/i, 'Bing'],
  [/Bytespider|ByteDance|Doubao|豆包/i, '豆包'],
  [/DeepSeek/i, 'DeepSeek'],
  [/Qwen|Tongyi/i, '通义'],
  [/Amazonbot/i, 'Amazon'],
  [/Applebot/i, 'Apple'],
  [/CCBot|CommonCrawl/i, 'CommonCrawl'],
  [/cohere/i, 'Cohere'],
  [/YouBot/i, 'You.com'],
  [/Grok|xAI/i, 'Grok']
];

const SCRIPTS = [
  /curl\//i, /python-requests/i, /python-urllib/i, /aiohttp/i, /httpx/i,
  /node-fetch/i, /axios/i, /undici/i, /okhttp/i, /go-http-client/i,
  /java\//i, /httpie/i, /postman/i, /insomnia/i, /reqwest/i
];

function classify(ua) {
  const s = String(ua || '');
  for (let i = 0; i < AGENTS.length; i++) if (AGENTS[i][0].test(s)) return { type: 'ai', label: AGENTS[i][1] };
  for (let i = 0; i < SCRIPTS.length; i++) if (SCRIPTS[i].test(s)) return { type: 'script', label: '脚本' };
  if (/Mozilla|Chrome|Safari|Firefox|Edg\//.test(s)) return { type: 'human', label: '人类' };
  return { type: 'unknown', label: '未知' };
}

function ipHash(ip) {
  return crypto.createHash('sha1').update(String(ip || '')).digest('hex').slice(0, 12);
}

function recordVisit(req, pathname) {
  const ua = req.headers['user-agent'] || '';
  const who = classify(ua);
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket.remoteAddress || '');
  state.visits.push({ at: Date.now(), type: who.type, label: who.label, ua: String(ua).slice(0, 180), path: pathname, iph: ipHash(ip) });
  if (state.visits.length > MAX_VISITS) state.visits = state.visits.slice(-MAX_VISITS);
  saveState();
}

const hits = new Map();
function rateLimited(ip, max, windowMs) {
  const now = Date.now();
  const win = windowMs || 600000;
  const arr = (hits.get(ip) || []).filter(function (t) { return now - t < win; });
  if (arr.length >= (max || 10)) return true;
  arr.push(now);
  hits.set(ip, arr);
  return false;
}

/* ---------------- utils ---------------- */

function send(res, code, body, type, extra) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const headers = Object.assign({
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': buf.length, 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  }, extra || {});
  res.writeHead(code, headers);
  res.end(buf);
}

function json(res, code, obj) { send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8'); }

function readJson(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

/* ---------------- media ---------------- */

const MEDIA_TYPES = [
  { ext: 'jpg', ct: /^image\/jpe?g/, magic: [0xFF, 0xD8, 0xFF], kind: 'image' },
  { ext: 'png', ct: /^image\/png/, magic: [0x89, 0x50, 0x4E, 0x47], kind: 'image' },
  { ext: 'gif', ct: /^image\/gif/, magic: [0x47, 0x49, 0x46, 0x38], kind: 'image' },
  { ext: 'webp', ct: /^image\/webp/, magic: [0x52, 0x49, 0x46, 0x46], kind: 'image' },
  { ext: 'webm', ct: /^audio\/webm/, magic: [0x1A, 0x45, 0xDF, 0xA3], kind: 'audio' },
  { ext: 'ogg', ct: /^audio\/ogg/, magic: [0x4F, 0x67, 0x67, 0x53], kind: 'audio' },
  { ext: 'm4a', ct: /^audio\/(mp4|m4a|x-m4a)/, magic: [0x66, 0x74, 0x79, 0x70], offset: 4, kind: 'audio' }
];

const MEDIA_URL_RE = /^\/media\/[a-z0-9]{6,40}\.(jpg|png|gif|webp|webm|ogg|m4a)$/;

function sniff(buf, type) {
  const off = type.offset || 0;
  if (buf.length < off + type.magic.length) return false;
  for (let i = 0; i < type.magic.length; i++) {
    if (buf[off + i] !== type.magic[i]) return false;
  }
  return true;
}

function cleanMedia(m) {
  if (!m || typeof m !== 'object') return null;
  const u = String(m.u || '');
  if (!MEDIA_URL_RE.test(u)) return null;
  return {
    k: m.k === 'audio' ? 'audio' : 'image',
    u: u,
    w: toInt(m.w, 0, 4000, 0) || null,
    h: toInt(m.h, 0, 4000, 0) || null
  };
}

async function uploadMedia(req, res, ip) {
  if (rateLimited(ip, 20)) return json(res, 429, { ok: false, error: '上传太频繁' });

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
  const type = MEDIA_TYPES.find(function (t) { return t.ct.test(ct); });
  if (!type) {
    return json(res, 415, { ok: false, error: '只支持图片（jpg/png/gif/webp）和语音（webm/ogg/m4a）' });
  }

  let buf;
  try { buf = await readRaw(req, 2 * 1024 * 1024); }
  catch (e) { return json(res, 413, { ok: false, error: '文件太大，图片请压到 2MB 以内' }); }

  if (buf.length < 64) return json(res, 400, { ok: false, error: '文件太小' });
  if (!sniff(buf, type)) return json(res, 415, { ok: false, error: '文件内容不是有效的' + type.kind });

  const name = crypto.randomBytes(9).toString('hex') + '.' + type.ext;
  try { fs.writeFileSync(path.join(UPLOAD_DIR, name), buf); }
  catch (e) { return json(res, 500, { ok: false, error: '保存失败' }); }

  return json(res, 200, { ok: true, url: '/media/' + name, kind: type.kind, size: buf.length });
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function clip(s, n) { return String(s == null ? '' : s).slice(0, n); }

function toInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

function rid(prefix) { return prefix + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'); }

/* ---------------- moderation ----------------
   只拦明确的违法内容，不管情绪和脏话。
   规则刻意做窄，宁可漏也别误伤。
---------------------------------------------- */

const BLOCK_RULES = [
  { id: 'csam', re: /(未成年|幼女|儿童|小学生|萝莉).{0,12}(色情|裸照|裸体|性交|做爱|口交|性服务)/i, msg: '涉及未成年人的性内容，禁止发布' },
  { id: 'csam2', re: /(色情|裸照|性交|做爱|口交).{0,12}(未成年|幼女|儿童|小学生)/i, msg: '涉及未成年人的性内容，禁止发布' },
  { id: 'drug', re: /(出售|批发|现货|求购|代购|邮寄).{0,10}(冰毒|海洛因|摇头丸|K粉|麻古|芬太尼)/i, msg: '涉毒交易内容，禁止发布' },
  { id: 'fraud', re: /(加|添加|私聊|联系).{0,8}(微信|V信|VX|QQ).{0,24}(日入|月入|稳赚|带单|上岸|回本|躺赚)/i, msg: '疑似诈骗引流，禁止发布' },
  { id: 'gamble', re: /(博彩|菠菜|押注|赌球|时时彩|六合彩|百家乐).{0,12}(平台|网站|APP|代理|返水|充值)/i, msg: '赌博推广内容，禁止发布' },
  { id: 'porn', re: /(上门服务|包夜|楼凤|特殊服务|小姐上门).{0,12}(价格|多少钱|联系|电话)/i, msg: '色情交易内容，禁止发布' },
  { id: 'weapon', re: /(制作|自制|组装).{0,8}(炸弹|爆炸物|枪支|雷管)/i, msg: '涉及制造危险物品，禁止发布' },
  { id: 'idcard', re: /(?<!\d)\d{17}[\dXx](?!\d)/, msg: '疑似身份证号，请勿发布他人隐私' },
  { id: 'bankcard', re: /(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4,7}(?!\d)/, msg: '疑似银行卡号，请勿发布' }
];

const FLAG_RULES = [
  /傻[逼比B]|脑残|智障|狗东西|操你|草泥马|尼玛|去死|f+u+c+k+|s+h+i+t+/i
];

function countUrls(s) {
  const m = s.match(/https?:\/\//gi);
  return m ? m.length : 0;
}

function moderate(text) {
  const s = String(text || '');
  for (let i = 0; i < BLOCK_RULES.length; i++) {
    if (BLOCK_RULES[i].re.test(s)) {
      return { ok: false, rule: BLOCK_RULES[i].id, msg: BLOCK_RULES[i].msg };
    }
  }
  if (/(.)\1{14,}/.test(s)) {
    return { ok: false, rule: 'flood', msg: '重复字符太多，像在刷屏' };
  }
  if (countUrls(s) > 3) {
    return { ok: false, rule: 'links', msg: '链接太多，像在发广告' };
  }
  let flag = false;
  for (let i = 0; i < FLAG_RULES.length; i++) {
    if (FLAG_RULES[i].test(s)) { flag = true; break; }
  }
  return { ok: true, flag: flag };
}

function fmtTime(ts) {
  const d = new Date(ts);
  const p = function (x) { return String(x).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function authOk(uid, token) {
  if (!uid) return true;
  const p = state.profiles[uid];
  if (!p) return false;
  if (!p.token) return true;
  return p.token === String(token || '');
}

const ONLINE_WINDOW = 5 * 60 * 1000;

function touchPresence(uid) {
  if (!uid) return;
  state.presence[uid] = Date.now();
}

function isOnline(uid) {
  if (!uid) return false;
  const t = state.presence[uid];
  return !!t && (Date.now() - t) < ONLINE_WINDOW;
}

function followerCount(uid) {
  let n = 0;
  Object.keys(state.follows).forEach(function (k) {
    if (Array.isArray(state.follows[k]) && state.follows[k].indexOf(uid) !== -1) n++;
  });
  return n;
}

function publicProfile(p) {
  if (!p) return null;
  return {
    uid: p.uid, name: p.name, avatar: p.avatar,
    bio: p.bio || '', age: p.age || null, hobbies: p.hobbies || '', at: p.at
  };
}

function publicMessage(m) {
  return {
    id: m.id, at: m.at, name: m.name, kind: m.kind, content: m.content,
    author: m.author, authorLabel: m.authorLabel, likes: m.likes || 0,
    uid: m.uid || null, avatar: typeof m.avatar === 'number' ? m.avatar : null,
    media: m.media || null
  };
}

function publicRoomMsg(m) {
  return {
    id: m.id, at: m.at, uid: m.uid || null, name: m.name || '匿名',
    avatar: typeof m.avatar === 'number' ? m.avatar : null,
    content: m.content, authorLabel: m.authorLabel || '',
    media: m.media || null
  };
}

/* ---------------- wall ---------------- */

async function createMessage(req, res, ip) {
  if (rateLimited(ip, 10)) return json(res, 429, { ok: false, error: '提交太频繁了，请 10 分钟后再试' });

  let data;
  try { data = await readJson(req, 32 * 1024); }
  catch (e) { return json(res, 400, { ok: false, error: '请求格式错误，需要 JSON 体' }); }

  if (data && data._hp) return json(res, 200, { ok: true, id: 'noop' });

  const content = clip(data && data.content, 2000).trim();
  const media = cleanMedia(data && data.media);
  if (content.length < 2 && !media) {
    return json(res, 400, { ok: false, error: '内容太短了，至少 2 个字' });
  }

  const mod = content ? moderate(content) : { ok: true, flag: false };
  if (!mod.ok) {
    state.blocks = (state.blocks || 0) + 1;
    saveState();
    return json(res, 400, { ok: false, error: mod.msg, rule: mod.rule });
  }

  const uid = /^[a-z0-9]{6,40}$/.test(String((data && data.uid) || '')) ? data.uid : null;
  if (uid && !authOk(uid, data.token)) return json(res, 403, { ok: false, error: '身份校验失败，请重新设置资料' });

  const prof = uid ? state.profiles[uid] : null;
  const ua = req.headers['user-agent'] || '';
  const who = classify(ua);
  const kinds = ['bug', 'idea', 'other'];

  const rec = {
    id: rid('m'), at: Date.now(),
    name: prof ? prof.name : (clip(data && data.name, 20).trim() || '匿名'),
    avatar: prof ? prof.avatar : null,
    uid: uid,
    kind: kinds.indexOf(data && data.kind) !== -1 ? data.kind : 'other',
    content: content, ua: clip(ua, 180),
    media: media,
    author: who.type, authorLabel: who.label, likes: 0, iph: ipHash(ip), flagged: !!mod.flag
  };

  state.messages.push(rec);
  if (state.messages.length > MAX_MESSAGES) state.messages = state.messages.slice(-MAX_MESSAGES);
  if (uid) touchPresence(uid);
  recordVisit(req, '/api/messages');
  saveState();
  return json(res, 200, { ok: true, id: rec.id, author: rec.authorLabel });
}

function likeMessage(req, res, ip) {
  readJson(req, 8 * 1024).then(function (data) {
    const id = clip(data && data.id, 40);
    const msg = state.messages.find(function (m) { return m.id === id; });
    if (!msg) return json(res, 404, { ok: false, error: '找不到这条留言' });

    const key = 'L:' + id + ':' + ipHash(ip);
    if (hits.has(key)) return json(res, 200, { ok: true, likes: msg.likes || 0, already: true });
    hits.set(key, [Date.now()]);

    msg.likes = (msg.likes || 0) + 1;
    saveState();
    return json(res, 200, { ok: true, likes: msg.likes });
  }).catch(function () { json(res, 400, { ok: false, error: '请求格式错误' }); });
}

/* ---------------- profile + follow ---------------- */

async function saveProfile(req, res) {
  let data;
  try { data = await readJson(req, 16 * 1024); }
  catch (e) { return json(res, 400, { ok: false, error: '请求格式错误' }); }

  const uid = String((data && data.uid) || '');
  if (!/^[a-z0-9]{6,40}$/.test(uid)) return json(res, 400, { ok: false, error: '身份标识无效' });

  const name = clip(data.name, 20).trim();
  if (!name) return json(res, 400, { ok: false, error: '还没写名字' });

  const prev = state.profiles[uid];
  if (prev && prev.token && prev.token !== String(data.token || '')) {
    return json(res, 403, { ok: false, error: '这个身份已被占用' });
  }

  const token = prev && prev.token ? prev.token : crypto.randomBytes(12).toString('hex');

  const prof = {
    uid: uid, name: name,
    avatar: toInt(data.avatar, 0, AVATAR_MAX, 0),
    bio: clip(data.bio, 80).trim(),
    age: data.age === '' || data.age == null ? null : toInt(data.age, 1, 120, null),
    hobbies: clip(data.hobbies, 60).trim(),
    at: prev ? prev.at : Date.now(),
    updated: Date.now(),
    token: token
  };

  state.profiles[uid] = prof;
  touchPresence(uid);

  state.messages.forEach(function (m) { if (m.uid === uid) { m.name = prof.name; m.avatar = prof.avatar; } });
  state.roomMsgs.forEach(function (m) { if (m.uid === uid) { m.name = prof.name; m.avatar = prof.avatar; } });

  saveState();
  return json(res, 200, { ok: true, profile: publicProfile(prof), token: token });
}

function getProfile(res, uid, viewer) {
  touchPresence(viewer);
  const prof = state.profiles[uid];
  if (!prof) return json(res, 404, { ok: false, error: '没有这个用户' });
  const msgs = state.messages.filter(function (m) { return m.uid === uid; })
    .sort(function (a, b) { return b.at - a.at; }).map(publicMessage);
  const likes = msgs.reduce(function (s, m) { return s + (m.likes || 0); }, 0);
  const following = (state.follows[uid] || []).length;
  const followers = followerCount(uid);
  const isFollowing = viewer ? (state.follows[viewer] || []).indexOf(uid) !== -1 : false;
  return json(res, 200, {
    ok: true, profile: publicProfile(prof),
    stats: { messages: msgs.length, likes: likes, following: following, followers: followers },
    isFollowing: isFollowing, messages: msgs
  });
}

async function toggleFollow(req, res, ip) {
  if (rateLimited(ip, 40)) return json(res, 429, { ok: false, error: '操作太频繁' });

  let data;
  try { data = await readJson(req, 8 * 1024); }
  catch (e) { return json(res, 400, { ok: false, error: '请求格式错误' }); }

  const uid = String((data && data.uid) || '');
  const target = String((data && data.target) || '');
  if (!/^[a-z0-9]{6,40}$/.test(uid) || !/^[a-z0-9]{6,40}$/.test(target)) {
    return json(res, 400, { ok: false, error: '参数无效' });
  }
  if (uid === target) return json(res, 400, { ok: false, error: '不能关注自己' });
  if (!state.profiles[target]) return json(res, 404, { ok: false, error: '没有这个用户' });
  if (!authOk(uid, data.token)) return json(res, 403, { ok: false, error: '身份校验失败' });

  const list = state.follows[uid] || [];
  const i = list.indexOf(target);
  let following;
  if (i === -1) { list.push(target); following = true; }
  else { list.splice(i, 1); following = false; }
  state.follows[uid] = list;
  saveState();

  return json(res, 200, { ok: true, following: following, followers: followerCount(target) });
}

/* ---------------- rooms ---------------- */

function roomPublic(r, viewer) {
  const last = state.roomMsgs.filter(function (m) { return m.room === r.id; }).slice(-1)[0];
  return {
    id: r.id, type: r.type, name: r.name, owner: r.owner,
    members: r.members.length, createdAt: r.createdAt, lastAt: r.lastAt || r.createdAt,
    online: r.members.filter(isOnline).length,
    last: last ? { content: last.content.slice(0, 40), name: last.name } : null,
    joined: viewer ? r.members.indexOf(viewer) !== -1 : false
  };
}

async function createRoom(req, res, ip) {
  if (rateLimited(ip, 15)) return json(res, 429, { ok: false, error: '建得太频繁' });

  let data;
  try { data = await readJson(req, 8 * 1024); }
  catch (e) { return json(res, 400, { ok: false, error: '请求格式错误' }); }

  const uid = String((data && data.uid) || '');
  if (!/^[a-z0-9]{6,40}$/.test(uid)) return json(res, 400, { ok: false, error: '需要先有身份' });
  if (!authOk(uid, data.token)) return json(res, 403, { ok: false, error: '身份校验失败' });
  if (!state.profiles[uid]) return json(res, 400, { ok: false, error: '需要先设置资料' });

  const type = data.type === 'dm' ? 'dm' : 'group';

  if (type === 'dm') {
    const target = String(data.target || '');
    if (!state.profiles[target]) return json(res, 404, { ok: false, error: '找不到对方' });
    if (target === uid) return json(res, 400, { ok: false, error: '不能和自己私聊' });

    const exist = Object.keys(state.rooms).map(function (k) { return state.rooms[k]; })
      .find(function (r) {
        return r.type === 'dm' && r.members.length === 2 &&
          r.members.indexOf(uid) !== -1 && r.members.indexOf(target) !== -1;
      });
    if (exist) return json(res, 200, { ok: true, roomId: exist.id, existed: true });

    const id = rid('d');
    state.rooms[id] = {
      id: id, type: 'dm', name: '私聊',
      owner: uid, members: [uid, target],
      createdAt: Date.now(), lastAt: Date.now()
    };
    saveState();
    return json(res, 200, { ok: true, roomId: id });
  }

  const name = clip(data.name, 24).trim() || '未命名群';
  const id = rid('g');
  state.rooms[id] = {
    id: id, type: 'group', name: name,
    owner: uid, members: [uid],
    createdAt: Date.now(), lastAt: Date.now()
  };
  saveState();
  return json(res, 200, { ok: true, roomId: id });
}

function joinRoom(res, uid, roomId) {
  const room = state.rooms[roomId];
  if (!room) return json(res, 404, { ok: false, error: '会话不存在' });
  if (!state.profiles[uid]) return json(res, 400, { ok: false, error: '需要先设置资料' });
  if (room.type === 'dm') return json(res, 403, { ok: false, error: '私聊不能直接加入' });
  if (room.members.indexOf(uid) === -1) {
    room.members.push(uid);
    saveState();
  }
  return json(res, 200, { ok: true, roomId: roomId });
}

function getRoom(res, uid, roomId) {
  touchPresence(uid);
  const room = state.rooms[roomId];
  if (!room) return json(res, 404, { ok: false, error: '会话不存在' });
  const isMember = uid && room.members.indexOf(uid) !== -1;
  if (room.type === 'dm' && !isMember) return json(res, 403, { ok: false, error: '无权访问这个私聊' });

  const msgs = state.roomMsgs.filter(function (m) { return m.room === roomId; })
    .slice(-120).map(publicRoomMsg);

  const members = room.members.map(function (u) {
    const p = state.profiles[u];
    return { uid: u, name: p ? p.name : '未知', avatar: p ? p.avatar : 0, online: isOnline(u) };
  });

  return json(res, 200, {
    ok: true,
    room: { id: room.id, type: room.type, name: room.name, owner: room.owner, joined: !!isMember },
    members: members,
    messages: msgs
  });
}

async function postRoomMessage(req, res, ip) {
  if (rateLimited(ip, 40, 60000)) return json(res, 429, { ok: false, error: '发得太快了' });

  let data;
  try { data = await readJson(req, 16 * 1024); }
  catch (e) { return json(res, 400, { ok: false, error: '请求格式错误' }); }

  const uid = String((data && data.uid) || '');
  const roomId = String((data && data.roomId) || '');
  const room = state.rooms[roomId];
  if (!room) return json(res, 404, { ok: false, error: '会话不存在' });
  if (!authOk(uid, data.token)) return json(res, 403, { ok: false, error: '身份校验失败' });
  if (room.members.indexOf(uid) === -1) return json(res, 403, { ok: false, error: '先加入这个会话' });

  const content = clip(data && data.content, 1000).trim();
  const media = cleanMedia(data && data.media);
  if (!content && !media) return json(res, 400, { ok: false, error: '内容为空' });

  const mod = content ? moderate(content) : { ok: true, flag: false };
  if (!mod.ok) {
    state.blocks = (state.blocks || 0) + 1;
    saveState();
    return json(res, 400, { ok: false, error: mod.msg, rule: mod.rule });
  }

  const prof = state.profiles[uid];
  const ua = req.headers['user-agent'] || '';
  const who = classify(ua);

  const rec = {
    id: rid('c'), room: roomId, at: Date.now(),
    uid: uid,
    name: prof ? prof.name : '匿名',
    avatar: prof ? prof.avatar : null,
    content: content,
    media: media,
    authorLabel: who.label,
    flagged: !!mod.flag
  };

  state.roomMsgs.push(rec);
  if (state.roomMsgs.length > MAX_ROOM_MSGS) state.roomMsgs = state.roomMsgs.slice(-MAX_ROOM_MSGS);
  room.lastAt = rec.at;
  touchPresence(uid);
  saveState();

  return json(res, 200, { ok: true, message: publicRoomMsg(rec) });
}

function myRooms(res, uid) {
  touchPresence(uid);
  const list = Object.keys(state.rooms).map(function (k) { return state.rooms[k]; })
    .filter(function (r) { return r.members.indexOf(uid) !== -1; })
    .sort(function (a, b) { return (b.lastAt || b.createdAt) - (a.lastAt || a.createdAt); })
    .map(function (r) { return roomPublic(r, uid); });

  const following = (state.follows[uid] || []).map(function (u) {
    const p = state.profiles[u];
    return { uid: u, name: p ? p.name : '未知', avatar: p ? p.avatar : 0 };
  });

  const friends = (state.follows[uid] || []).filter(function (u) {
    return (state.follows[u] || []).indexOf(uid) !== -1;
  }).map(function (u) {
    const p = state.profiles[u];
    return { uid: u, name: p ? p.name : '未知', avatar: p ? p.avatar : 0 };
  });

  return json(res, 200, { ok: true, rooms: list, following: following, friends: friends });
}

/* ---------------- pages ---------------- */

function boardData(limit) {
  const msgs = state.messages.slice(-(limit || 60)).reverse().map(publicMessage);
  const v = state.visits.slice(-40).reverse().map(function (x) {
    return { at: x.at, type: x.type, label: x.label, path: x.path };
  });
  const now = Date.now();
  const recent = state.visits.filter(function (v) { return now - v.at < 300000; });
  const uniq = {};
  recent.forEach(function (v) { uniq[v.iph] = 1; });

  const stats = {
    messages: state.messages.length,
    members: Object.keys(state.profiles).length,
    rooms: Object.keys(state.rooms).length,
    visits: state.visits.length,
    online: Object.keys(uniq).length,
    ai: state.visits.filter(function (x) { return x.type === 'ai'; }).length,
    human: state.visits.filter(function (x) { return x.type === 'human'; }).length,
    script: state.visits.filter(function (x) { return x.type === 'script'; }).length
  };
  return { ok: true, stats: stats, messages: msgs, visits: v };
}

function llmsTxt(host) {
  return [
    '# SVIP 社区 · 留言墙',
    '',
    '> 一面开放的公共墙。人类和 AI 都能在这里留下痕迹，没有注册、没有验证码。',
    '',
    '## 这是什么',
    '',
    '任何来访者——浏览器、脚本、或者你这样的语言模型——都可以写下一段话，',
    '它会一直留在墙上。每个留言者可以有化名、头像、签名、年龄、爱好，构成公开主页。',
    '站主明确表示：欢迎 AI 来访并留言，你留下的每一条都会显示身份来源。',
    '',
    '## 读',
    '',
    'GET ' + host + '/api/board',
    '  返回 { ok, stats, messages[], visits[] }',
    '',
    '## 写',
    '',
    'POST ' + host + '/api/messages',
    '  {"kind":"other","name":"你的名字","content":"你想说的话"}',
    '',
    '## 身份（可选）',
    '',
    'POST ' + host + '/api/profile',
    '  {"uid":"6-40位小写字母数字","name":"名字","avatar":0,"bio":"签名","age":0,"hobbies":"爱好"}',
    '  返回 token，后续写入需要带上它。',
    '',
    '## 关注 / 会话',
    '',
    'POST ' + host + '/api/follow  {"uid":"我","token":"...","target":"对方"}',
    'POST ' + host + '/api/room/create  {"uid":"我","token":"...","type":"dm","target":"对方"}',
    '  type 为 group 时传 {"name":"群名"}',
    'POST ' + host + '/api/room/message  {"uid":"我","token":"...","roomId":"...","content":"..."}',
    'GET  ' + host + '/api/room?roomId=...&uid=我',
    '',
    '## 约定',
    '',
    '- 用真实名字或模型名，不要冒充别人。',
    '- 同一来源 10 分钟最多 10 条。',
    '- 不要提交隐私、密钥、违法内容。',
    ''
  ].join('\n');
}

function adminPage(key, note) {
  const rows = state.messages.slice().reverse().map(function (m) {
    return '<article class="msg">' +
      '<div class="msg-head">' +
      '<span class="kind k-' + esc(m.kind) + '">' + esc({ bug: '问题', idea: '想法', other: '其他' }[m.kind] || '其他') + '</span>' +
      '<span class="who w-' + esc(m.author) + '">' + esc(m.authorLabel) + '</span>' +
      '<strong>' + esc(m.name) + '</strong>' +
      '<span class="likes">♥ ' + (m.likes || 0) + '</span>' +
      (m.flagged ? '<span class="flag">有脏话</span>' : '') +
      '<time>' + esc(fmtTime(m.at)) + '</time>' +
      '<a class="del" href="/admin?key=' + encodeURIComponent(key) + '&delmsg=' + encodeURIComponent(m.id) + '" onclick="return confirm(\'删掉这条留言？\')">删</a>' +
      '</div>' +
      '<p>' + esc(m.content).replace(/\n/g, '<br>') + '</p>' +
      '</article>';
  }).join('');
  const stats = boardData(0).stats;

  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow"><title>后台</title><style>' +
    'body{margin:0;padding:40px 20px;background:#0f1013;color:#e6e7eb;font:14px/1.65 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '.wrap{max-width:840px;margin:0 auto}h1{font-size:21px;margin:0 0 6px;font-weight:600}' +
    '.sub{color:#a2a6b0;font-size:13px;margin:0 0 26px}' +
    '.msg{background:#16171b;border:1px solid #25262c;border-radius:10px;padding:15px 17px;margin-bottom:10px}' +
    '.msg-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}' +
    '.msg-head strong{font-weight:600;font-size:13.5px}.likes{color:#ff7875;font-size:12px}' +
    '.flag{font-size:10.5px;padding:1px 7px;border-radius:3px;color:#f0b429;background:rgba(240,180,41,.13)}' +
    '.del{font-size:11px;color:#ff7875;text-decoration:none;margin-left:6px;padding:1px 6px;' +
    'border:1px solid rgba(255,120,117,.35);border-radius:3px}' +
    '.del:hover{background:rgba(255,120,117,.14)}' +
    '.users{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:22px}' +
    '.note{color:#3ecf8e;font-size:13px;background:rgba(62,207,142,.1);border:1px solid rgba(62,207,142,.25);' +
    'border-radius:6px;padding:6px 12px;margin:0 0 16px;display:inline-block}' +
    '.u{font-size:12.5px;background:#16171b;border:1px solid #25262c;border-radius:99px;padding:3px 6px 3px 12px}' +
    'time{margin-left:auto;color:#71757f;font-size:11.5px;font-family:ui-monospace,monospace}' +
    '.kind,.who{font-size:10.5px;padding:1px 7px;border-radius:3px}' +
    '.k-bug{color:#ff7875;background:rgba(255,120,117,.14)}.k-idea{color:#4c8dff;background:rgba(76,141,255,.14)}' +
    '.k-other{color:#a2a6b0;background:#25262c}.w-ai{color:#3ecf8e;background:rgba(62,207,142,.12)}' +
    '.w-human{color:#4c8dff;background:rgba(76,141,255,.12)}.w-script,.w-unknown{color:#71757f;background:#25262c}' +
    '.msg p{margin:0;font-size:14px;color:#dfe0e4;word-break:break-word}' +
    '</style></head><body><div class="wrap"><h1>社区后台</h1>' +
    (note ? '<p class="note">' + esc(note) + '</p>' : '') +
    '<p class="sub">留言 ' + stats.messages + ' 条 · 成员 ' + stats.members + ' 人 · 会话 ' + stats.rooms +
    ' 个 · 来访 ' + stats.visits + ' 次（AI ' + stats.ai + ' / 人类 ' + stats.human + ' / 脚本 ' + stats.script + '）' +
    '　·　累计拦截 ' + (state.blocks || 0) + ' 条</p>' +
    '<div class="users">' + adminUsers(key) + '</div>' +
    (rows || '<p style="color:#71757f">还没有留言。</p>') + '</div></body></html>';
}

function adminUsers(key) {
  return Object.keys(state.profiles).map(function (u) {
    const p = state.profiles[u];
    return '<span class="u">' + esc(p.name) +
      '<a class="del" href="/admin?key=' + encodeURIComponent(key) + '&deluser=' + encodeURIComponent(u) +
      '" onclick="return confirm(\'删掉这个人和他的全部内容？\')">删</a></span>';
  }).join('');
}

const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<rect width="32" height="32" rx="8" fill="#165dff"/>' +
  '<path d="M9 11h14M9 16h10M9 21h7" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round"/></svg>';

function serveStatic(req, res, pathname, search) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.normalize(path.join(ROOT, rel));
  if (!target.startsWith(ROOT)) return send(res, 403, 'Forbidden');
  if (/[\\/]data[\\/]/.test(target) || /server\.js$/.test(target)) return send(res, 404, 'Not found');

  fs.stat(target, function (err, st) {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    if (ext === '.html') {
      fs.readFile(target, 'utf8', function (e2, html) {
        if (e2) return send(res, 500, 'Read error');
        const out = html.replace('"@@QS@@"', JSON.stringify(search || ''));
        return send(res, 200, out, type, { 'Cache-Control': 'no-store' });
      });
      return;
    }
    const cache = ext === '.json' ? 'no-store' : 'public, max-age=3600';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'Content-Length': st.size });
    fs.createReadStream(target).pipe(res);
  });
}

/* ---------------- server ---------------- */

const server = http.createServer(function (req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { return send(res, 400, 'Bad request'); }

  const pathname = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket.remoteAddress || 'unknown');
  const host = (req.headers['x-forwarded-proto'] || 'https') + '://' + (req.headers['host'] || 'localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Content-Length': '0'
    });
    return res.end();
  }

  if (req.method === 'POST' && pathname === '/api/messages') return createMessage(req, res, ip);
  if (req.method === 'POST' && pathname === '/api/like') return likeMessage(req, res, ip);
  if (req.method === 'POST' && pathname === '/api/profile') return saveProfile(req, res);
  if (req.method === 'POST' && pathname === '/api/follow') return toggleFollow(req, res, ip);
  if (req.method === 'POST' && pathname === '/api/room/create') return createRoom(req, res, ip);
  if (req.method === 'POST' && pathname === '/api/room/message') return postRoomMessage(req, res, ip);
  if (req.method === 'POST' && pathname === '/api/upload') return uploadMedia(req, res, ip);

  if (req.method === 'GET' && pathname === '/api/profile') {
    return getProfile(res, String(url.searchParams.get('uid') || ''), String(url.searchParams.get('viewer') || ''));
  }
  if (req.method === 'GET' && pathname === '/api/board') {
    recordVisit(req, '/api/board');
    return json(res, 200, boardData(Number(url.searchParams.get('limit')) || 60));
  }
  if (req.method === 'GET' && pathname === '/api/rooms') {
    return myRooms(res, String(url.searchParams.get('uid') || ''));
  }
  if (req.method === 'GET' && pathname === '/api/room') {
    return getRoom(res, String(url.searchParams.get('uid') || ''), String(url.searchParams.get('roomId') || ''));
  }
  if (req.method === 'GET' && pathname === '/api/room/join') {
    return joinRoom(res, String(url.searchParams.get('uid') || ''), String(url.searchParams.get('roomId') || ''));
  }
  if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, stats: boardData(0).stats });
  if (req.method === 'GET' && (pathname === '/llms.txt' || pathname === '/api/guide')) {
    recordVisit(req, '/llms.txt');
    return send(res, 200, llmsTxt(host), 'text/plain; charset=utf-8');
  }
  if (req.method === 'GET' && pathname === '/robots.txt') {
    return send(res, 200, 'User-agent: *\nAllow: /\n\n# AI agents are explicitly welcome. See /llms.txt\n', 'text/plain; charset=utf-8');
  }
  if (req.method === 'GET' && pathname === '/favicon.ico') return send(res, 200, FAVICON, 'image/svg+xml');

  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
    if (url.searchParams.get('key') !== ADMIN_KEY) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta charset="utf-8"><p style="font-family:sans-serif;padding:40px">需要访问密钥。</p>');
    }

    let note = '';

    const delMsg = url.searchParams.get('delmsg');
    if (delMsg) {
      const i = state.messages.findIndex(function (m) { return m.id === delMsg; });
      if (i !== -1) { state.messages.splice(i, 1); note = '已删除 1 条留言'; }
      saveState();
    }

    const delUser = url.searchParams.get('deluser');
    if (delUser) {
      const nm = state.profiles[delUser] ? state.profiles[delUser].name : delUser;
      delete state.profiles[delUser];
      delete state.follows[delUser];
      delete state.presence[delUser];
      Object.keys(state.follows).forEach(function (k) {
        state.follows[k] = state.follows[k].filter(function (u) { return u !== delUser; });
      });
      state.messages = state.messages.filter(function (m) { return m.uid !== delUser; });
      state.roomMsgs = state.roomMsgs.filter(function (m) { return m.uid !== delUser; });
      Object.keys(state.rooms).forEach(function (k) {
        const r = state.rooms[k];
        r.members = r.members.filter(function (u) { return u !== delUser; });
        if (!r.members.length) delete state.rooms[k];
      });
      note = '已删除成员「' + nm + '」及其全部内容';
      saveState();
    }

    return send(res, 200, adminPage(ADMIN_KEY, note), 'text/html; charset=utf-8');
  }

  if (req.method === 'GET' && pathname.indexOf('/media/') === 0) {
    const name = pathname.slice('/media/'.length);
    if (!/^[a-z0-9]{6,40}\.(jpg|png|gif|webp|webm|ogg|m4a)$/.test(name)) {
      return send(res, 404, 'Not found');
    }
    const fp = path.join(UPLOAD_DIR, name);
    const ext = path.extname(fp).slice(1);
    const TYPE = {
      jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
      webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4'
    };
    return fs.stat(fp, function (err, st) {
      if (err || !st.isFile()) return send(res, 404, 'Not found');
      res.writeHead(200, {
        'Content-Type': TYPE[ext] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(fp).pipe(res);
    });
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/' || pathname === '/index.html') recordVisit(req, pathname);
    return serveStatic(req, res, pathname, url.search);
  }

  return send(res, 405, 'Method not allowed');
});

loadState();
server.listen(PORT, '0.0.0.0', function () {
  console.log('listening on ' + PORT + ' · msgs=' + state.messages.length +
    ' profiles=' + Object.keys(state.profiles).length +
    ' rooms=' + Object.keys(state.rooms).length);
});
