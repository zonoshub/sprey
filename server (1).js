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

const wss = new WebSocketServer({ server, maxPayload: 8192 });
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const all = (r, m, not) => r.list.forEach(p => p !== not && send(p.ws, m));
const clean = s => ({ mode: s && s.mode === 'savas' ? 'savas' : 'kola', bots: !s || s.bots !== false,
  size: Math.min(4, Math.max(1, (s && s.size | 0) || 4)) });
const info = r => ({ type: 'room', code: r.code, host: r.list[0].id, set: r.set, players: r.list.map(p => ({ id: p.id, name: p.name })) });
let nextId = 1, queue = [], timer = null;

function newRoom(set) {
  let code;
  do code = Math.random().toString(36).slice(2, 6).toUpperCase(); while (rooms.has(code) || code.length < 4);
  const r = { code, set, list: [], started: false };
  rooms.set(code, r);
  return r;
}
function add(r, p) { r.list.push(p); p.room = r; }
function start(r) {
  r.started = true;
  r.list.forEach((p, i) => { p.team = i % 2; p.slot = i >> 1; });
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
function leave(p) {
  if (queue.includes(p)) { queue = queue.filter(q => q !== p); checkQueue(); }
  const r = p.room;
  if (!r) return;
  p.room = null;
  r.list = r.list.filter(q => q !== p);
  if (!r.list.length) return rooms.delete(r.code);
  all(r, r.started ? { type: 'left', id: p.id, host: r.list[0].id } : info(r));
}

wss.on('connection', ws => {
  const p = { ws, id: nextId++, name: 'Oyuncu', room: null };
  ws.alive = true;
  ws.on('pong', () => ws.alive = true);
  ws.on('error', () => {});
  ws.on('close', () => leave(p));
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const r = p.room, host = r && r.list[0] === p;
    if (m.name) p.name = String(m.name).slice(0, 16);
    if (m.type === 'find') { leave(p); queue.push(p); checkQueue(); }
    else if (m.type === 'create') { leave(p); const n = newRoom(clean(m.set)); add(n, p); send(ws, info(n)); }
    else if (m.type === 'join') {
      const n = rooms.get(String(m.code || '').toUpperCase());
      if (!n || n.started || n === r || n.list.length >= n.set.size * 2) return send(ws, { type: 'no' });
      leave(p); add(n, p); all(n, info(n));
    }
    else if (m.type === 'set' && host && !r.started) {
      const set = clean(m.set);
      if (r.list.length <= set.size * 2) r.set = set;
      all(r, info(r));
    }
    else if (m.type === 'go' && host && !r.started) {
      if (!r.set.bots && r.list.length < 2) return send(ws, { type: 'need' });
      start(r);
    }
    else if (r && r.started && (m.type === 's' || m.type === 'e')) all(r, { ...m, id: p.id }, p);
  });
});

// kopan bağlantıları temizle
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 30000);

server.listen(PORT, () => console.log('Sprey sunucusu: http://localhost:' + PORT));
