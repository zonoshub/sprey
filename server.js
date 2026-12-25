// Sprey online sunucusu: oyunu yayınlar ve aynı odadakiler arasında mesaj taşır
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000, MAX = 8;
const rooms = new Map(); // kod -> Map(id -> oyuncu)

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, html) => {
    if (err) { res.writeHead(404); return res.end('index.html yok'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
});

// ---- hesaplar ve arkadaşlar ----
const crypto = require('crypto');
const users = new Map(), online = new Map(), busy = new Set();
const FILE = path.join(__dirname, 'users.json');
let db = null, secret;
const key = s => String(s || '').trim().toLocaleLowerCase('tr');
async function load() {
  let rows = [];
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    db = new Pool({ connectionString: process.env.DATABASE_URL });
    db.on('error', e => console.error(e.message));
    await db.query('create table if not exists sprey (k text primary key, v jsonb)');
    rows = (await db.query('select v from sprey')).rows.map(r => r.v);
  } else {
    console.warn('DATABASE_URL yok: hesaplar users.json dosyasında (Render yeniden başlayınca silinir)');
    try { rows = JSON.parse(fs.readFileSync(FILE)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  for (const u of rows) u.secret ? secret = u.secret : users.set(key(u.name), u);
  if (!secret) { secret = crypto.randomBytes(32).toString('hex'); await save({ name: '', secret }); }
}
async function save(u) {
  if (db) return db.query('insert into sprey values ($1,$2) on conflict (k) do update set v=$2', [key(u.name), u]);
  fs.writeFileSync(FILE, JSON.stringify([{ name: '', secret }, ...users.values()]));
}
const hash = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, (e, h) => e ? no(e) : ok(h.toString('hex'))));
const sign = u => u.id + '.' + crypto.createHmac('sha256', secret).update(u.id + u.hash).digest('hex');
const byId = id => [...users.values()].find(u => u.id === String(id));
function friends(u) {
  const p = online.get(u.id);
  const card = id => { const f = byId(id); return f && { id, name: f.name, on: online.has(id), week: wxp(f) }; };
  if (p) send(p.ws, { type: 'friends', list: u.friends.map(card).filter(Boolean), req: u.req.map(card).filter(Boolean) });
}
const week = () => Math.floor((Date.now() / 864e5 + 3) / 7); // pazartesi başlar
const stats = u => u.stats || (u.stats = { xp: 0, m: 0, w: 0, k: 0, d: 0 });
const wxp = u => u.week && u.week.id === week() ? u.week.xp : 0;
const profile = p => send(p.ws, { type: 'profile', stats: stats(p.u), week: wxp(p.u) });
const notify = u => u.friends.forEach(id => { const f = byId(id); if (f) friends(f); });
function login(p, u) {
  const old = online.get(u.id);
  if (old && old !== p) { leave(old); old.u = null; old.ws.close(); }
  if (p.u && p.u !== u) { leave(p); logout(p); }
  p.u = u; p.name = u.name; online.set(u.id, p);
  send(p.ws, { type: 'me', id: u.id, name: u.name, token: sign(u) });
  profile(p); friends(u); notify(u);
}
function logout(p) {
  if (!p.u || online.get(p.u.id) !== p) return;
  online.delete(p.u.id); notify(p.u);
}
// şifre denemesi sınırı: bağlantı yenilense de sayılır
const tries = new Map(), WINDOW = 10 * 60000;
function slot(k) {
  let t = tries.get(k);
  if (!t || Date.now() > t.until) tries.set(k, t = { n: 0, until: Date.now() + WINDOW });
  return t;
}
setInterval(() => tries.forEach((t, k) => Date.now() > t.until && tries.delete(k)), WINDOW).unref();
// true dönerse mesaj burada işlendi
async function account(p, m) {
  const say = text => (send(p.ws, { type: 'info', text }), true);
  try {
    if (m.type === 'register' || m.type === 'login') {
      const name = String(m.user || '').trim(), pw = String(m.pass || ''), k = key(name);
      if (k.length > 16 || pw.length > 64) return say('Kullanıcı adı ya da şifre yanlış.');
      const byIp = slot('ip:' + p.ip), byName = slot('ad:' + k);
      if (byIp.n >= 30 || byName.n >= 10) return say('Çok fazla deneme. 10 dakika sonra tekrar dene.');
      byIp.n++; byName.n++; // hash beklenmeden sayılır, aynı anda gelenler sınırı aşamaz
      let u = users.get(k);
      if (m.type === 'login') {
        if (!u || await hash(pw, u.salt) !== u.hash) return say('Kullanıcı adı ya da şifre yanlış.');
      } else {
        if (!/^[a-z0-9_çğıöşü]{3,16}$/.test(k)) return say('Ad 3-16 harf, rakam ya da _ olmalı.');
        if (pw.length < 6 || pw.length > 64) return say('Şifre en az 6 karakter olmalı.');
        if (u || busy.has(k)) return say('Bu ad alınmış.');
        busy.add(k);
        try {
          let id;
          do id = String(crypto.randomInt(100000, 1000000)); while (byId(id));
          const salt = crypto.randomBytes(16).toString('hex');
          u = { id, name, salt, hash: await hash(pw, salt), friends: [], req: [] };
          await save(u); users.set(k, u); if (!db) await save(u);
        } finally { busy.delete(k); }
      }
      tries.delete('ad:' + k); byIp.n--;
      login(p, u); return true;
    }
    if (m.type === 'auth') {
      const u = byId(String(m.token).split('.')[0]);
      if (u && sign(u) === m.token) login(p, u); else send(p.ws, { type: 'auth_need' });
      return true;
    }
    const me = p.u;
    if (me && m.type === 'profile') { profile(p); friends(me); return true; }
    if (me && m.type === 'result') {
      const r = p.room, end = r && r.end;
      // maçın bittiğini ve kazananı kurucunun skorundan alır, oyuncunun beyanından değil
      if (!end || r.list.length < 2 || p.paid === end) return true;
      p.paid = end;
      const n = (v, max) => Math.min(max, Math.max(0, v | 0)), s = stats(me);
      const k = n(m.k, Math.min(30, Math.floor(end.ms / 8000))), win = end.sc[p.team] > end.sc[1 - p.team];
      const xp = 50 + (win ? 50 : 0) + k * 10;
      s.xp += xp; s.m++; s.w += win ? 1 : 0; s.k += k; s.d += n(m.d, 30);
      me.week = { id: week(), xp: wxp(me) + xp };
      await save(me); profile(p); return say('+' + xp + ' XP');
    }
    if (!me || !['add', 'accept', 'reject', 'remove', 'invite'].includes(m.type)) return false;
    const f = byId(m.id);
    if (!f || f === me) return say('Bu ID ile oyuncu yok.');
    if (m.type === 'add') {
      if (me.friends.includes(f.id)) return say('Zaten arkadaşsınız.');
      if (!f.req.includes(me.id)) f.req.push(me.id);
      await save(f); friends(f); say('İstek gönderildi: ' + f.name);
    } else if (m.type === 'invite') {
      const t = online.get(f.id), r = p.room;
      if (!me.friends.includes(f.id) || !r || r.started) return true;
      if (!t || (t.room && t.room.started)) return say(f.name + ' şu an müsait değil.');
      send(t.ws, { type: 'invite', from: me.name, code: r.code }); say('Davet gönderildi: ' + f.name);
    } else {
      if (m.type === 'accept' && me.req.includes(f.id)) { me.friends.push(f.id); f.friends.push(me.id); f.req = f.req.filter(x => x !== me.id); }
      if (m.type === 'remove') { me.friends = me.friends.filter(x => x !== f.id); f.friends = f.friends.filter(x => x !== me.id); }
      me.req = me.req.filter(x => x !== f.id);
      await save(me); await save(f); friends(me); friends(f);
    }
    return true;
  } catch (e) { console.error(e.message); return say('Sunucu hatası, tekrar dene.'); }
}

const wss = new WebSocketServer({ server, maxPayload: 8192 });
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const all = (r, m, not) => r.list.forEach(p => p !== not && send(p.ws, m));
const clean = s => ({ mode: s && s.mode === 'savas' ? 'savas' : 'kola', bots: !s || s.bots !== false,
  size: [0, 1].map(t => Math.min(4, Math.max(1, (s && s.size && s.size[t] | 0) || 4))) });
const info = r => ({ type: 'room', code: r.code, host: r.list[0].id, set: r.set, players: r.list.map(p => ({ id: p.id, name: p.name, uid: p.u.id, team: p.team })) });
let nextId = 1, queue = [], timer = null;

function newRoom(set) {
  let code;
  do code = Math.random().toString(36).slice(2, 6).toUpperCase(); while (rooms.has(code) || code.length < 4);
  const r = { code, set, list: [], started: false };
  rooms.set(code, r);
  return r;
}
const count = (r, t) => r.list.filter(p => p.team === t).length;
function add(r, p) { p.team = count(r, 0) <= count(r, 1) ? 0 : 1; r.list.push(p); p.room = r; }
function start(r) {
  r.started = true; r.since = Date.now(); r.over = false; r.end = null;
  const n = [0, 0];
  r.list.forEach(p => p.slot = n[p.team]++);
  const players = r.list.map(p => ({ id: p.id, name: p.name, team: p.team, slot: p.slot }));
  r.list.forEach(p => send(p.ws, { type: 'start', you: p.id, host: r.list[0].id, set: r.set, players }));
}
// oyun arama: 2 kişi olunca 8 sn daha bekle, 8 kişi olursa hemen başla
function match() {
  clearTimeout(timer); timer = null;
  const r = newRoom(clean());
  queue.splice(0, 8).forEach(p => add(r, p));
  start(r);
}
function checkQueue() {
  queue.forEach(p => send(p.ws, { type: 'queue', n: queue.length }));
  if (queue.length >= 8) match();
  else if (queue.length >= 2) { if (!timer) timer = setTimeout(match, +process.env.WAIT || 8000); }
  else { clearTimeout(timer); timer = null; }
}
// kurucunun gönderdiği skoru izler
function track(r, sc) {
  if (!Array.isArray(sc) || sc.length !== 2 || !sc.every(v => Number.isInteger(v) && v >= 0)) return;
  const done = Math.max(...sc) >= (r.set.mode === 'savas' ? 15 : 3);
  if (done && !r.over) {
    const ms = Date.now() - r.since;
    r.end = ms >= +(process.env.MIN_MATCH || 60000) ? { sc: [...sc], ms } : null;
  }
  if (!done && r.over) r.since = Date.now(); // yeni maç
  r.over = done;
}
// maç içi mesajları süzer; geçersizse null
const EVENTS = ['hit', 'frag', 'boom', 'kill', 'msg', 'ping', 'stun', 'yell'];
function filter(m, host) {
  if (m.type === 's') {
    if (!Array.isArray(m.p)) return null;
    return host ? m : { type: 's', p: m.p };
  }
  if (!EVENTS.includes(m.k) || (m.k === 'boom' && !host)) return null;
  if (m.k === 'hit' && !(Number.isFinite(m.d) && m.d >= 0 && m.d <= 999)) return null;
  return m;
}
function leave(p) {
  if (queue.includes(p)) { queue = queue.filter(q => q !== p); checkQueue(); }
  const r = p.room;
  if (!r) return;
  p.room = null;
  r.list = r.list.filter(q => q !== p);
  if (!r.list.length) return rooms.delete(r.code);
  all(r, r.started ? { type: 'left', id: p.id, host: r.list[0].id } : info(r));
}

wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  let second = 0, count = 0;
  const p = { ws, ip, id: nextId++, name: 'Oyuncu', room: null };
  ws.alive = true;
  ws.on('pong', () => ws.alive = true);
  ws.on('error', () => {});
  ws.on('close', () => { leave(p); logout(p); });
  ws.on('message', async raw => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) { second = now; count = 0; }
    if (++count > 200) return; // mesaj yağmurunu kes
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const r = p.room, host = r && r.list[0] === p;
    if (await account(p, m)) return;
    if (!p.u) return send(ws, { type: 'auth_need' });
    if (m.type === 'find') { leave(p); queue.push(p); checkQueue(); }
    else if (m.type === 'create') { leave(p); const n = newRoom(clean(m.set)); add(n, p); send(ws, info(n)); }
    else if (m.type === 'join') {
      const n = rooms.get(String(m.code || '').toUpperCase());
      if (!n || n.started || n === r || n.list.length >= 8) return send(ws, { type: 'no' });
      leave(p); add(n, p); all(n, info(n));
    }
    else if (m.type === 'set' && host && !r.started) {
      const set = clean(m.set);
      r.set = set;
      all(r, info(r));
    }
    else if (m.type === 'go' && host && !r.started) {
      start(r);
    }
    else if (m.type === 'team' && r && !r.started) {
      const t = m.t ? 1 : 0;
      if (p.team !== t && count(r, t) < 4) { p.team = t; all(r, info(r)); }
    }
    else if (r && r.started && (m.type === 's' || m.type === 'e')) {
      const ok = filter(m, host);
      if (!ok) return;
      if (ok.type === 's' && host && ok.sc) track(r, ok.sc);
      all(r, { ...ok, id: p.id }, p);
    }
  });
});

// kopan bağlantıları temizle
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 30000);

load().then(() => server.listen(PORT, () => console.log('Sprey sunucusu: http://localhost:' + PORT)))
  .catch(e => { console.error(e); process.exit(1); });
