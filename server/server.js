// Летай · сервер приложения команды (база знаний, вход через Telegram, команда студий).
// Без внешних зависимостей: Node.js 18+. Данные — в ./data (секреты в config.json, права 600).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const PORT = 3000;
const PARTNER_HOST = 'partner.letay-fitness.ru', CLIENT_HOST = 'client.letay-fitness.ru';
const MODEL = 'claude-sonnet-5-5';
const DAILY_LIMIT = 60;            // вопросов в день на человека
const SESSION_DAYS = 90;
const BOT_NAME = 'letay_vhod_bot';
// Telegram и Claude из РФ недоступны: ходим через Google Apps Script «Летай · База знаний» (серверы Google за рубежом).
const RELAY_URL = 'https://script.google.com/macros/s/AKfycbw9302XnAddZ7wyNWjHj0xZHMrhse581OmbPmhIfz4y6mpAoWIeYlwQA0VGVXp4JegGVg/exec';
const ROLES = { admin: 'УК', owner: 'Владелец', manager: 'Менеджер', trainer: 'Тренер', client: 'Клиентка' };
const KB_ROLE = { admin: 'owner', owner: 'owner', manager: 'manager', trainer: 'trainer' };

fs.mkdirSync(DATA, { recursive: true });
const file = n => path.join(DATA, n);
function load(n, def) { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (e) { return def; } }
function store(n, v, secret) {
  const tmp = file(n) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: secret ? 0o600 : 0o640 });
  fs.renameSync(tmp, file(n));
}

let config = load('config.json', {});          // { relay: true }
function relayKey() { try { return fs.readFileSync(file('relay_key'), 'utf8').trim(); } catch (e) { const k = crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(file('relay_key'), k, { mode: 0o600 }); return k; } }
let people = load('people.json', {});          // phone10 -> { name, role, studio, added }
let tg = load('telegram.json', {});            // phone10 -> chat_id
let sessions = load('sessions.json', {});      // token -> { phone, exp }
let studios = load('studios.json', {});
let clients = load('clients.json', {});        // phone10 -> { name, studio, id } — клиентки, найденные в базе Fitbase при входе
let news = load('news.json', []);              // посты канала «Система Летай»: { id, d, t, ph, link }        // name -> { sys: 'fitbase' | 'yclients' }
let kb = load('kb.json', null);                // { owner: [blocks], manager: [...], trainer: [...] }
const codes = {};                              // phone -> { code, exp, tries, sent }
const usage = {};                              // phone|date -> count

if (!Object.keys(studios).length) {
  for (const s of ['Кичигина, 9', 'Чемпионов, 15', 'Рощинская, 29', 'Светлый, 4', 'Щербакова, 77/4',
    'Библиотечная, 50а', 'Уральских рабочих, 45А', 'Торговая, 2', 'Пехотинцев, 2г']) studios[s] = { sys: 'yclients' };
  store('studios.json', studios);
}

const ready = () => !!(config.relay && kb && Object.values(people).some(p => p.role === 'admin'));
const norm = s => { const d = String(s || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const today = () => new Date().toISOString().slice(0, 10);
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- Telegram ----------
async function relay(payload) {
  const r = await fetch(RELAY_URL, { method: 'POST', redirect: 'follow', headers: { 'content-type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ k: relayKey() }, payload)) });
  const j = JSON.parse(await r.text());
  if (j.error) throw new Error('relay: ' + j.error);
  return j; // { status, body }
}
async function tgCall(method, body) {
  const r = await relay({ relay: 'tg', method, params: body || {} });
  const j = JSON.parse(r.body);
  if (!j.ok) throw new Error(method + ': ' + (j.description || r.status));
  return j.result;
}

let tgOffset = 0, polling = false;
async function pollTelegram() {
  if (polling) return; polling = true;
  while (config.relay) {
    try {
      const ups = await tgCall('getUpdates', { offset: tgOffset, timeout: 25, allowed_updates: ['message', 'channel_post', 'edited_channel_post'] });
      for (const u of ups) { tgOffset = u.update_id + 1; if (u.channel_post || u.edited_channel_post) { try { onChannelPost(u.channel_post || u.edited_channel_post); } catch (e) { log('news', e.message); } continue; } await onTelegram(u.message).catch(e => log('tg msg', e.message)); }
    } catch (e) { log('tg poll', e.message); await new Promise(r => setTimeout(r, 5000)); }
  }
  polling = false;
}

async function onTelegram(m) {
  if (!m || !m.chat || m.chat.type !== 'private') return;
  const ask = { chat_id: m.chat.id, text: 'Здравствуйте! Это вход в приложение «Летай». Нажмите кнопку ниже, чтобы отправить свой номер — после этого коды для входа будут приходить сюда.',
    reply_markup: { keyboard: [[{ text: '📱 Отправить мой номер', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } };
  if (m.contact) {
    if (m.contact.user_id !== m.from.id) return tgCall('sendMessage', { chat_id: m.chat.id, text: 'Пожалуйста, отправьте свой номер кнопкой ниже, а не чужой контакт.' });
    const ph = norm(m.contact.phone_number);
    tg[ph] = m.chat.id; store('telegram.json', tg);
    const p = people[ph] || clients[ph];
    return tgCall('sendMessage', { chat_id: m.chat.id, reply_markup: { remove_keyboard: true },
      text: p ? `Готово! Вернитесь в приложение «Летай» и нажмите «Получить код».`
              : 'Номер сохранён, но его пока нет в команде «Летай». Попросите владельца студии или УК добавить вас, затем войдите в приложение.' });
  }
  return tgCall('sendMessage', ask);
}

async function clientLookup(ph) {
  const r = await relay({ relay: 'client', phone: ph });
  const c = JSON.parse(r.body);
  if (!c.found) return null;
  clients[ph] = { name: c.name, studio: c.studio, id: c.id, archived: !!c.archived, at: today() };
  store('clients.json', clients, true);
  return clients[ph];
}
function onChannelPost(p) {
  if (!p || !p.chat) return;
  const t = String(p.text || p.caption || '').trim();
  if (!t) return;
  const link = p.chat.username ? `https://t.me/${p.chat.username}/${p.message_id}` : '';
  const item = { id: p.chat.id + ':' + p.message_id, d: p.date, t: t.slice(0, 4000), ph: !!(p.photo || p.video), link };
  const i = news.findIndex(n => n.id === item.id);
  if (i >= 0) news[i] = item; else news.unshift(item);
  news = news.slice(0, 40); store('news.json', news);
  log('news', item.id);
}

// ---------- Claude ----------
function kbText(role) {
  const out = ['МАТЕРИАЛЫ БАЗЫ ЗНАНИЙ:'], idx = [];
  (kb[role] || []).forEach(b => b.tp.forEach(t => t.p.forEach(p => {
    idx.push({ topic: t.n, link: p[1] });
    out.push(`[${idx.length}] ${b.t} → ${t.n}\n${p[0]}`);
  })));
  return { text: out.join('\n\n'), idx };
}
const kbCache = {};
function instructions(role) {
  const src = { owner: 'группа «Запуск | Франшиза Летай»', manager: 'группа «База знаний для менеджера»', trainer: 'группа «База знаний для тренера Летай»' }[role];
  return [
    'Ты — помощник «База знаний Летай» для сотрудников сети женских фитнес-студий «Летай».',
    `Отвечай ТОЛЬКО по материалам ниже (${src}). Не придумывай факты, цены, сроки, имена и ссылки, которых нет в материалах.`,
    'Отвечай полностью и по делу: если в материалах есть порядок действий, скрипт или текст сообщения — дай его целиком, по шагам, с готовыми фразами. Объединяй сведения из нескольких записей.',
    'Если в материалах есть только видео или файл без текста — скажи, что инструкция в видео/файле, и укажи эту запись в источниках.',
    'Если ответа в материалах нет — честно скажи: «В базе знаний этого нет» и посоветуй спросить куратора. Не отвечай из общих знаний.',
    'Если материалы противоречат друг другу, молча опирайся на более позднюю запись.',
    'НИКОГДА не упоминай даты материалов и не добавляй оговорок вроде «уточни, цифры могли устареть» — просто отвечай по сути.',
    'Пиши по-русски, просто и дружелюбно, на «ты», как коллега. Форматирование: короткие абзацы, списки с «- » или «1. », выделение **жирным**. Без таблиц и заголовков с #.',
    'В самом конце отдельной строкой напиши: ИСТОЧНИКИ: и номера записей через запятую (например: ИСТОЧНИКИ: 12, 40). Если ответа нет — ИСТОЧНИКИ: нет.',
    'Номера записей в тексте ответа НЕ упоминай — только в последней строке ИСТОЧНИКИ.'
  ].join('\n');
}
async function askClaude(role, messages) {
  const k = kbCache[role] || (kbCache[role] = kbText(role));
  const r = await relay({ relay: 'claude', payload: { model: MODEL, max_tokens: 2500,
    system: [{ type: 'text', text: instructions(role) }, { type: 'text', text: k.text, cache_control: { type: 'ephemeral' } }],
    messages } });
  if (r.status !== 200) throw new Error('Claude ' + r.status + ': ' + String(r.body).slice(0, 300));
  const d = JSON.parse(r.body);
  let text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  const sources = [], seen = {};
  const m = text.match(/\n?\s*ИСТОЧНИКИ:\s*([^\n]*)\s*$/i);
  if (m) {
    text = text.slice(0, m.index).trim();
    (m[1].match(/\d+/g) || []).forEach(n => { const e = k.idx[+n - 1]; if (e && !seen[e.topic]) { seen[e.topic] = 1; sources.push(e); } });
  }
  return { answer: text, sources: sources.slice(0, 4) };
}

// ---------- HTTP ----------
function send(res, code, obj, headers) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'content-type': typeof obj === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }, headers || {}));
  res.end(body);
}
function readBody(req, max) {
  return new Promise((ok, fail) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > max) { fail(new Error('too big')); req.destroy(); } else ch.push(c); });
    req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch (e) { fail(e); } });
  });
}
function me(req) {
  const t = (req.headers.cookie || '').split(/;\s*/).map(x => x.split('=')).find(x => x[0] === 'lt')?.[1];
  const s = t && sessions[t];
  if (!s || s.exp < Date.now()) return null;
  const p = people[s.phone] || (clients[s.phone] && { name: clients[s.phone].name, role: 'client', studio: clients[s.phone].studio, cid: String(clients[s.phone].id || '') });
  return p ? Object.assign({ phone: s.phone, token: t }, p) : null;
}
const pub = u => ({ name: u.name, role: u.role, roleName: ROLES[u.role], studio: u.studio || '', sys: (studios[own(u)[0]] || studios[u.studio] || {}).sys || 'fitbase' });
let dashCache = { t: 0, d: null };
async function dash() {
  if (dashCache.d && Date.now() - dashCache.t < 10 * 60e3) return dashCache.d;
  const r = await relay({ relay: 'dash' });
  const d = JSON.parse(r.body);
  dashCache = { t: Date.now(), d };
  return d;
}
let clCache = { t: 0, d: null };
async function clData() {
  if (clCache.d && Date.now() - clCache.t < 10 * 60e3) return clCache.d;
  const r = await relay({ relay: 'cl' });
  const d = JSON.parse(r.body);
  if (d && d.clubs) clCache = { t: Date.now(), d };
  return d;
}
const ckey = n => String(n || '').toLowerCase().replace(/ё/g, 'е').split(/[,(]/)[0].trim();
function findClub(clubs, name) {
  const k = ckey(name); if (!k) return null;
  return clubs.find(c => ckey(c.name) === k) || clubs.find(c => { const e = ckey(c.name); return e.startsWith(k) || k.startsWith(e) || k.split(' ')[0] === e.split(' ')[0]; }) || null;
}
function setupOk(c) { let code = ''; try { code = fs.readFileSync(file('setup_code'), 'utf8').trim(); } catch (e) {} return !!code && String(c || '').trim() === code; }
const own = u => String(u.studio || '').split(' | ').map(x => x.trim()).filter(Boolean); // у владельца может быть несколько студий через « | »
Object.keys(studios).filter(k => k.includes(' | ')).forEach(k => { delete studios[k]; store('studios.json', studios); });
const canManage = (u, target) => u.role === 'admin' || (u.role === 'owner' && own(u).includes(target.studio) && ['manager', 'trainer'].includes(target.role));

const routes = {
  'GET /api/status': async () => ({ ready: ready(), bot: BOT_NAME }),

  'POST /api/setup/key': async (req) => {
    if (ready()) return [403, { error: 'Настройка уже выполнена.' }];
    const b = await readBody(req, 2e3);
    if (!setupOk(b.code)) return [403, { error: 'Неверный код настройки. Он показан в консоли сервера.' }];
    return { key: relayKey() };
  },

  'POST /api/setup': async (req) => {
    if (ready()) return [403, { error: 'Настройка уже выполнена.' }];
    const b = await readBody(req, 5e6);
    if (!setupOk(b.code)) return [403, { error: 'Неверный код настройки. Он показан в консоли сервера.' }];
    const ph = norm(b.adminPhone);
    if (!ph || !b.adminName) return [400, { error: 'Нужны ваше имя и номер телефона.' }];
    if (!b.kb || !b.kb.owner || !b.kb.manager || !b.kb.trainer) return [400, { error: 'Файл материалов не подошёл.' }];
    try { await tgCall('getMe'); } catch (e) {
      log('setup relay', e.message);
      return [400, { error: /relay key/.test(e.message) ? 'Google-скрипт не узнал ключ связи. Проверьте свойство RELAY_KEY.' : 'Telegram не ответил. Проверьте свойство TG_TOKEN в Google-скрипте (' + e.message.slice(0, 80) + ').' }];
    }
    config = { relay: true }; store('config.json', config, true);
    kb = b.kb; store('kb.json', kb); for (const k in kbCache) delete kbCache[k];
    people[ph] = { name: String(b.adminName).trim().slice(0, 60), role: 'admin', studio: '', added: today() };
    store('people.json', people);
    try { fs.unlinkSync(file('setup_code')); } catch (e) {}
    pollTelegram();
    log('setup done');
    return { ok: true };
  },

  'POST /api/login/start': async (req) => {
    const b = await readBody(req, 2e3), ph = norm(b.phone);
    if (!ph) return [400, { error: 'Введите номер целиком.' }];
    if (!people[ph] && !clients[ph]) {
      let c = null; try { c = await clientLookup(ph); } catch (e) { log('client lookup', e.message); }
      if (!c) return [404, { error: 'Этого номера нет ни в команде, ни в базе клиенток «Летай». Проверьте номер или спросите на ресепшене студии.' }];
    }
    if (!tg[ph]) return { needBot: true, bot: BOT_NAME };
    const c = codes[ph];
    if (c && Date.now() - c.sent < 60e3) return { sent: true };
    const code = String(crypto.randomInt(100000, 1000000));
    codes[ph] = { code, exp: Date.now() + 10 * 60e3, tries: 0, sent: Date.now() };
    await tgCall('sendMessage', { chat_id: tg[ph], text: `Код для входа в «Летай»: ${code}\nДействует 10 минут. Никому его не сообщайте.` });
    return { sent: true };
  },

  'POST /api/login/verify': async (req) => {
    const b = await readBody(req, 2e3), ph = norm(b.phone), c = codes[ph];
    if (!c || c.exp < Date.now()) return [400, { error: 'Код устарел. Запросите новый.' }];
    if (++c.tries > 5) { delete codes[ph]; return [429, { error: 'Слишком много попыток. Запросите новый код.' }]; }
    if (String(b.code || '').trim() !== c.code) return [400, { error: 'Код не подошёл.' }];
    delete codes[ph];
    const t = crypto.randomBytes(24).toString('base64url');
    sessions[t] = { phone: ph, exp: Date.now() + SESSION_DAYS * 864e5 };
    for (const k in sessions) if (sessions[k].exp < Date.now()) delete sessions[k];
    store('sessions.json', sessions, true);
    return [200, { ok: true }, { 'set-cookie': `lt=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` }];
  },

  'POST /api/logout': async (req, u) => {
    if (u) { delete sessions[u.token]; store('sessions.json', sessions, true); }
    return [200, { ok: true }, { 'set-cookie': 'lt=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' }];
  },

  'GET /api/me': async (req, u) => u ? pub(u) : [401, { error: 'login' }],

  'GET /api/kb': async (req, u) => {
    if (!u) return [401, { error: 'login' }];
    if (u.role === 'client') return [403, { error: 'Нет доступа.' }];
    const q = new URL(req.url, 'http://x').searchParams.get('role');
    const role = u.role === 'admin' && KB_ROLE[q] ? KB_ROLE[q] : KB_ROLE[u.role];
    return { role, blocks: kb[role] || [] };
  },

  'POST /api/ask': async (req, u) => {
    if (!u) return [401, { error: 'login' }];
    if (u.role === 'client') return [403, { error: 'Нет доступа.' }];
    const b = await readBody(req, 60e3);
    const role = u.role === 'admin' && KB_ROLE[b.role] ? KB_ROLE[b.role] : KB_ROLE[u.role];
    const key = u.phone + '|' + today();
    if ((usage[key] = (usage[key] || 0) + 1) > DAILY_LIMIT) return [429, { error: 'На сегодня вопросы закончились. Завтра можно снова.' }];
    const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-10)
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return [400, { error: 'Пустой вопрос.' }];
    const r = await askClaude(role, msgs);
    fs.appendFile(file('questions.log'), JSON.stringify({ t: new Date().toISOString(), role, q: msgs[msgs.length - 1].content.slice(0, 300), n: r.answer.length }) + '\n', () => {});
    return r;
  },

  'GET /api/studio': async (req, u) => {
    if (!u) return [401, { error: 'login' }];
    if (u.role === 'client') return [403, { error: 'Нет доступа.' }];
    const d = await dash();
    const clubs = d.clubs || [];
    if (!clubs.length) return { club: null };
    const q = new URL(req.url, 'http://x').searchParams.get('name'), mine = own(u);
    const want = u.role === 'admin' ? (q || clubs[0].name) : (q && mine.some(n => (findClub(clubs, n) || {}).name === q) ? q : mine[0]);
    const club = findClub(clubs, want);
    const sum = k => clubs.reduce((a, c) => a + (Number(c[k]) || 0), 0);
    const byPct = clubs.filter(c => c.plan).slice().sort((a, b) => (b.fcPct || 0) - (a.fcPct || 0));
    return { month: d.month, dayN: d.dayN, dim: d.dim, updated: d.updated, club,
      list: u.role === 'admin' ? clubs.map(c => c.name) : mine.length > 1 ? mine.map(n => (findClub(clubs, n) || { name: n }).name) : undefined,
      net: { n: clubs.length, conv: sum('cVis') ? sum('cBuy') / sum('cVis') : null, reg: sum('leads') ? sum('cReg') / sum('leads') : null,
        place: club ? byPct.findIndex(c => c.name === club.name) + 1 : null, ranked: byPct.length } };
  },

  'GET /api/my': async (req, u) => {
    if (!u) return [401, { error: 'login' }];
    if (u.role !== 'client') return [403, { error: 'Только для клиенток.' }];
    let d; try { d = await clData(); } catch (e) { log('cl', e.message); return { studio: u.studio, ok: false }; }
    const club = findClub((d && d.clubs) || [], u.studio);
    const cl = (club && club.cl) || {};
    const mine = x => u.cid && String(x.cid) === u.cid;
    const end = (cl.ends || []).filter(mine).sort((a, b) => String(b.end).localeCompare(String(a.end)))[0] || null;
    const debt = (cl.debts || []).filter(mine).reduce((a, x) => a + (+x.debt || 0), 0);
    const today0 = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
    const sched = (cl.sched || []).filter(x => !x.cancel && String(x.d) >= today0)
      .map(x => ({ d: x.d, tm: x.tm, te: x.te, name: x.name, coach: x.coach, free: x.max ? Math.max(0, x.max - (x.reg || 0)) : null }))
      .sort((a, b) => (a.d + a.tm).localeCompare(b.d + b.tm));
    return { ok: !!club, studio: club ? club.name : u.studio, upd: cl.upd || '',
      sub: end ? { name: end.name, end: end.end, left: end.left == null ? null : end.left, past: !!end.past, why: end.why || '' } : null,
      debt, sched };
  },

  'GET /api/news': async (req, u) => {
    if (!u) return [401, { error: 'login' }];
    return { list: news.slice(0, 20) };
  },

  'GET /api/team': async (req, u) => {
    if (!u || !['admin', 'owner'].includes(u.role)) return [403, { error: 'Нет доступа.' }];
    const list = Object.entries(people).filter(([, p]) => u.role === 'admin' || own(u).includes(p.studio) || p.studio === u.studio)
      .map(([ph, p]) => ({ phone: ph, name: p.name, role: p.role, roleName: ROLES[p.role], studio: p.studio || '', tg: !!tg[ph], me: ph === u.phone }));
    let dn = []; try { dn = ((await dash()).clubs || []).map(c => c.name); } catch (e) {}
    const st = Object.entries(studios).map(([n, s]) => ({ name: n, sys: s.sys }));
    dn.forEach(n => { if (!st.some(x => x.name === n)) st.push({ name: n, sys: 'fitbase' }); });
    return { list, studios: st };
  },

  'POST /api/team': async (req, u) => {
    if (!u || !['admin', 'owner'].includes(u.role)) return [403, { error: 'Нет доступа.' }];
    const b = await readBody(req, 4e3), ph = norm(b.phone);
    const t = { name: String(b.name || '').trim().slice(0, 60), role: b.role, studio: u.role === 'owner' ? (own(u).includes(String(b.studio || '').trim()) ? String(b.studio).trim() : own(u)[0]) : String(b.studio || '').trim().slice(0, 160) };
    if (!ph || !t.name || !ROLES[t.role]) return [400, { error: 'Нужны имя, номер и роль.' }];
    if (t.role !== 'admin' && !t.studio) return [400, { error: 'Укажите студию.' }];
    if (!canManage(u, t)) return [403, { error: 'Владелец может добавлять только менеджеров и тренеров своей студии.' }];
    if (people[ph] && !canManage(u, people[ph])) return [403, { error: 'Этот номер уже есть в другой студии.' }];
    people[ph] = Object.assign(t, { added: today() }); store('people.json', people);
    own(t).forEach(n => { if (!studios[n]) { studios[n] = { sys: b.sys === 'yclients' ? 'yclients' : 'fitbase' }; store('studios.json', studios); } });
    return { ok: true };
  },

  'POST /api/team/remove': async (req, u) => {
    if (!u || !['admin', 'owner'].includes(u.role)) return [403, { error: 'Нет доступа.' }];
    const b = await readBody(req, 2e3), ph = norm(b.phone), p = people[ph];
    if (!p || ph === u.phone || !canManage(u, p)) return [403, { error: 'Нельзя удалить этого человека.' }];
    delete people[ph]; store('people.json', people);
    for (const k in sessions) if (sessions[k].phone === ph) delete sessions[k];
    store('sessions.json', sessions, true);
    return { ok: true };
  },

  'POST /api/studio': async (req, u) => {
    if (!u || u.role !== 'admin') return [403, { error: 'Нет доступа.' }];
    const b = await readBody(req, 2e3), n = String(b.name || '').trim().slice(0, 80);
    if (!n) return [400, { error: 'Нужно название студии.' }];
    studios[n] = { sys: b.sys === 'yclients' ? 'yclients' : 'fitbase' }; store('studios.json', studios);
    return { ok: true };
  },

  'POST /api/kb/upload': async (req, u) => {
    if (!u || u.role !== 'admin') return [403, { error: 'Нет доступа.' }];
    const b = await readBody(req, 8e6);
    if (!b.kb || !b.kb.owner || !b.kb.manager || !b.kb.trainer) return [400, { error: 'Файл материалов не подошёл.' }];
    kb = b.kb; store('kb.json', kb); for (const k in kbCache) delete kbCache[k];
    return { ok: true };
  }
};

const STATIC = { '/': 'index.html', '/app': 'app.html', '/client': 'client.html', '/setup': 'setup.html', '/manifest.webmanifest': 'manifest.webmanifest', '/icon.svg': 'icon.svg' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const h = routes[req.method + ' ' + url.pathname];
    if (h) {
      if (!ready() && !['/api/status', '/api/setup', '/api/setup/key'].includes(url.pathname)) return send(res, 503, { error: 'Сервер ещё не настроен.' });
      const r = await h(req, me(req));
      return Array.isArray(r) ? send(res, r[0], r[1], r[2]) : send(res, 200, r);
    }
    const f = STATIC[url.pathname];
    if (req.method === 'GET' && f) {
      if (f === 'setup.html' && ready()) { res.writeHead(302, { location: '/' }); return res.end(); }
      if ((f === 'index.html' || f === 'app.html' || f === 'client.html') && !ready()) { res.writeHead(302, { location: '/setup' }); return res.end(); }
      const host = String(req.headers.host || '').split(':')[0];
      if (f === 'app.html' && host === CLIENT_HOST) { res.writeHead(302, { location: 'https://' + PARTNER_HOST + '/' }); return res.end(); }
      if (f === 'client.html' && host === PARTNER_HOST) { res.writeHead(302, { location: 'https://' + CLIENT_HOST + '/' }); return res.end(); }
      if (f === 'app.html') { const u0 = me(req); if (u0 && u0.role === 'client') { res.writeHead(302, { location: '/client' }); return res.end(); } }
      const p = path.join(ROOT, 'public', f);
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)], 'cache-control': f.endsWith('.html') ? 'no-cache' : 'max-age=86400',
        'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      return fs.createReadStream(p).pipe(res);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('err', req.method, url.pathname, e.message);
    send(res, 500, { error: /Claude|tg|sendMessage/.test(e.message) ? 'Сервис временно недоступен, попробуйте через минуту.' : 'Ошибка на сервере. Попробуйте ещё раз.' });
  }
}).listen(PORT, '127.0.0.1', () => {
  log('Летай: порт', PORT, ready() ? 'готов' : 'ждёт настройки');
  if (!ready() && !fs.existsSync(file('setup_code'))) fs.writeFileSync(file('setup_code'), String(crypto.randomInt(100000, 1000000)), { mode: 0o600 });
  if (config.relay) pollTelegram();
});
