const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const W = 960, H = 540, WIN = 5;
const WALLS = [
  [0,0,W,12],[0,H-12,W,12],[0,0,12,H],[W-12,0,12,H],
  [W/2-70,H/2-8,140,16],[W/2-8,H/2-70,16,140],
  [240,100,120,16],[W-360,H-116,120,16],
  [300,300,16,130],[W-316,110,16,130],
  [150,230,16,80],[W-166,230,16,80]
];
const hitWall = (x, y, r) => {
  for (const [a,b,w,h] of WALLS) {
    const cx = Math.max(a, Math.min(x, a+w)), cy = Math.max(b, Math.min(y, b+h));
    if ((x-cx)**2 + (y-cy)**2 < r*r) return true;
  }
  return false;
};

/* ---------- HTTP: serves the game page ---------- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.end('ok'); return; }
  fs.readFile(path.join(__dirname, 'public', 'index.html'), (err, data) => {
    if (err) { res.writeHead(500); res.end('index.html missing'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

/* ---------- Rooms ---------- */
const rooms = new Map();
const newCode = () => {
  let c;
  do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(c));
  return c;
};

function resetRound(r) {
  r.tanks = [
    { x: 90,     y: H/2, a: 0,       cd: 0, alive: true },
    { x: W - 90, y: H/2, a: Math.PI, cd: 0, alive: true }
  ];
  r.bullets = [];
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function startMatch(r) {
  r.score = [0, 0];
  resetRound(r);
  r.mode = 'play';
  r.timer = 0;
  r.events = [];
  r.players.forEach((ws, i) => send(ws, { t: 'start', p: i, walls: WALLS }));
}

function fire(r, i) {
  const t = r.tanks[i];
  if (!t.alive || t.cd > 0) return;
  if (r.bullets.filter(b => b.o === i).length >= 4) return;
  t.cd = 0.3;
  r.bullets.push({
    x: t.x + Math.cos(t.a) * 24, y: t.y + Math.sin(t.a) * 24,
    vx: Math.cos(t.a) * 320, vy: Math.sin(t.a) * 320, o: i, n: 0, age: 0
  });
  r.events.push({ e: 'fire' });
}

function step(r, dt) {
  if (r.mode === 'wait' || r.mode === 'over') return;
  for (let i = 0; i < 2; i++) {
    const t = r.tanks[i], k = r.input[i];
    t.cd = Math.max(0, t.cd - dt);
    if (!t.alive) continue;
    t.a += (k.r - k.l) * 2.8 * dt;
    const v = (k.f - k.b) * (k.f ? 140 : 90);
    const nx = t.x + Math.cos(t.a) * v * dt, ny = t.y + Math.sin(t.a) * v * dt;
    if (!hitWall(nx, t.y, 15)) t.x = nx;
    if (!hitWall(t.x, ny, 15)) t.y = ny;
    if (k.x) fire(r, i);
  }
  for (const b of r.bullets) {
    b.age += dt;
    b.x += b.vx * dt;
    if (hitWall(b.x, b.y, 3)) { b.x -= b.vx * dt; b.vx *= -1; b.n++; r.events.push({ e: 'bounce' }); }
    b.y += b.vy * dt;
    if (hitWall(b.x, b.y, 3)) { b.y -= b.vy * dt; b.vy *= -1; b.n++; r.events.push({ e: 'bounce' }); }
  }
  r.bullets = r.bullets.filter(b => b.n < 5 && b.age < 6);

  if (r.mode === 'play') {
    for (const b of r.bullets) {
      for (let i = 0; i < 2; i++) {
        const t = r.tanks[i];
        if (!t.alive || (i === b.o && b.age < 0.15)) continue;
        if ((b.x - t.x) ** 2 + (b.y - t.y) ** 2 < 17 * 17) {
          t.alive = false; b.n = 99;
          r.score[1 - i]++;
          r.events.push({ e: 'boom', x: t.x, y: t.y, i });
          r.mode = 'pause'; r.timer = 1.4;
        }
      }
    }
  } else if (r.mode === 'pause') {
    r.timer -= dt;
    if (r.timer <= 0) {
      if (r.score[0] >= WIN || r.score[1] >= WIN) {
        r.mode = 'over';
        r.events.push({ e: 'over', w: r.score[0] > r.score[1] ? 0 : 1 });
      } else { resetRound(r); r.mode = 'play'; }
    }
  }
}

function broadcast(r) {
  const msg = {
    t: 's', m: r.mode, sc: r.score,
    tk: r.tanks.map(t => [Math.round(t.x*10)/10, Math.round(t.y*10)/10, Math.round(t.a*100)/100, t.alive ? 1 : 0]),
    bl: r.bullets.map(b => [Math.round(b.x), Math.round(b.y)]),
    ev: r.events
  };
  r.events = [];
  r.players.forEach(ws => send(ws, msg));
}

/* one global loop: physics 60Hz, network 30Hz */
let tick = 0;
setInterval(() => {
  tick++;
  for (const r of rooms.values()) {
    if (r.players.length < 2) continue;
    step(r, 1 / 60);
    if (tick % 2 === 0) broadcast(r);
  }
}, 1000 / 60);

/* ---------- WebSocket ---------- */
const wss = new WebSocketServer({ server });

function leave(ws) {
  const r = ws.room;
  if (!r) return;
  rooms.delete(r.code);
  r.players.forEach(p => { if (p !== ws) { send(p, { t: 'left' }); p.room = null; } });
  ws.room = null;
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'create') {
      leave(ws);
      const code = newCode();
      const r = { code, players: [ws], mode: 'wait', input: [{l:0,r:0,f:0,b:0,x:0},{l:0,r:0,f:0,b:0,x:0}],
                  tanks: [], bullets: [], score: [0,0], timer: 0, events: [] };
      rooms.set(code, r); ws.room = r; ws.p = 0;
      send(ws, { t: 'created', code });

    } else if (m.t === 'join') {
      const r = rooms.get(String(m.code || '').trim());
      if (!r) return send(ws, { t: 'err', m: 'Yeh code nahi mila. Dobara check karo.' });
      if (r.players.length >= 2) return send(ws, { t: 'err', m: 'Room pehle se bhara hua hai.' });
      leave(ws);
      r.players.push(ws); ws.room = r; ws.p = 1;
      startMatch(r);

    } else if (m.t === 'in' && ws.room && m.k) {
      const k = m.k;
      ws.room.input[ws.p] = { l: k.l ? 1 : 0, r: k.r ? 1 : 0, f: k.f ? 1 : 0, b: k.b ? 1 : 0, x: k.x ? 1 : 0 };

    } else if (m.t === 'again' && ws.room && ws.room.mode === 'over' && ws.room.players.length === 2) {
      startMatch(ws.room);
    }
  });

  ws.on('close', () => leave(ws));
});

/* drop dead connections */
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false; ws.ping();
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Tank Muqabla chal raha hai, port ' + PORT));
