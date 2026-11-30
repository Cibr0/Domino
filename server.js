const express = require('express'), http = require('http'), { Server } = require('socket.io');
const app = express(), srv = http.createServer(app), io = new Server(srv);
app.use(express.static(__dirname + '/public'));
app.get('/sala/:c', (q, r) => r.sendFile(__dirname + '/public/index.html'));

const WINS = [2, 3, 4, 5, 6, 8, 10]; // pontuações que o dono da mesa pode escolher
const BOT_MS = 1000;                  // tempo que o bot "pensa" antes de jogar
const rooms = {};
const team = s => s % 2;
const fits = (p, v) => p[0] === v || p[1] === v;
const sum = h => h.reduce((a, p) => a + p[0] + p[1], 0);

function newRoom() {
  let c; do { c = Math.random().toString(36).slice(2, 7).toUpperCase(); } while (rooms[c]);
  return (rooms[c] = {
    c, seats: [null, null, null, null], score: [0, 0], g: null, starter: null, over: false,
    teamNames: ['Dupla A', 'Dupla B'],
    tprop: [null, null],        // proposta de nome pendente por dupla: { name, by, ok: [assentos que aceitaram] }
    tlock: [false, false],      // nome da dupla já confirmado (não muda mais)
    mult: 1,                    // multiplicador da próxima rodada (dobra a cada empate)
    c6: false,                  // opção: cruzada vale 6 e fecha o jogo
    win: 6,                     // pontos para vencer a partida
    round: 0,
    timer: null
  });
}

function deal(r) {
  const first = r.starter === null;
  let hands, turn;
  do {
    const d = [];
    for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) d.push([a, b]);
    for (let i = 27; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [d[i], d[j]] = [d[j], d[i]]; }
    hands = [0, 1, 2, 3].map(i => d.slice(i * 6, i * 6 + 6)); // 4 peças ficam fora ("dorme")
    turn = first ? hands.findIndex(h => h.some(p => p[0] === 6 && p[1] === 6)) : r.starter;
  } while (turn < 0); // na 1ª rodada, se a sena dormiu, embaralha de novo
  r.round++;
  // board = peças em ordem de corrente; pos = geometria de cada uma (mesma ordem); by = quem jogou
  // ends = "face" aberta de cada ponta (onde a próxima peça encosta)
  r.g = { hands, board: [], pos: [], by: [], ends: null, turn, start: turn, mustSix: first, log: null, result: null, mult: r.mult, seq: 0, last: null };
}

function legal(r, s) {
  const g = r.g, h = g.hands[s];
  if (!g.board.length)
    return h.map((p, i) => (!g.mustSix || (p[0] === 6 && p[1] === 6)) ? i : -1).filter(i => i >= 0);
  const L = g.board[0][0], R = g.board[g.board.length - 1][1];
  return h.map((p, i) => (fits(p, L) || fits(p, R)) ? i : -1).filter(i => i >= 0);
}

// ---------- geometria da mesa ----------
// Unidade: peça comum = 4x2, carroça atravessada = 2x4. x vai para a direita, y para baixo.
// Uma "face" é onde a próxima peça encosta: ponto central (px,py), direção de saída (dx,dy) e meia-largura hw.
const rotOf = v => v[0] === 1 ? 0 : v[1] === 1 ? 90 : v[0] === -1 ? 180 : 270;
const box = q => [q.cx - q.w / 2, q.cy - q.h / 2, q.cx + q.w / 2, q.cy + q.h / 2];
const hit = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

// t = 0: segue reto | t = +1 / -1: vira 90° para um dos lados
function geom(f, dbl, t) {
  const { px, py, dx, dy } = f, hz = dx !== 0;
  let cx, cy, w, h, face, axis;
  if (t === 0) {
    if (!dbl) { cx = px + 2 * dx; cy = py + 2 * dy; [w, h] = hz ? [4, 2] : [2, 4]; face = { px: px + 4 * dx, py: py + 4 * dy, dx, dy, hw: 1 }; axis = [dx, dy]; }
    else { cx = px + dx; cy = py + dy; [w, h] = hz ? [2, 4] : [4, 2]; face = { px: px + 2 * dx, py: py + 2 * dy, dx, dy, hw: 2 }; axis = [-dy, dx]; } // carroça atravessada
  } else {
    const ex = -dy * t, ey = dx * t, ehz = ex !== 0;
    if (!dbl) { cx = px + dx + ex; cy = py + dy + ey; [w, h] = ehz ? [4, 2] : [2, 4]; face = { px: px + dx + 3 * ex, py: py + dy + 3 * ey, dx: ex, dy: ey, hw: 1 }; axis = [ex, ey]; }
    else { cx = px + 2 * dx; cy = py + 2 * dy; [w, h] = hz ? [4, 2] : [2, 4]; face = { px: px + 2 * dx + ex, py: py + 2 * dy + ey, dx: ex, dy: ey, hw: 2 }; axis = [dx, dy]; }
  }
  return { cx, cy, w, h, face, axis };
}

// todas as posições possíveis para a peça i da mão do assento s
function cands(r, s, i) {
  const g = r.g, p = g.hands[s][i], dbl = p[0] === p[1];
  if (!g.board.length) return [{ e: 'R', t: 0, a: p[0], b: p[1], cx: 0, cy: 0, w: dbl ? 2 : 4, h: dbl ? 4 : 2, rot: dbl ? 90 : 0 }];
  const L = g.board[0][0], R = g.board[g.board.length - 1][1], out = [];
  for (const e of ['L', 'R']) {
    const v = e === 'L' ? L : R;
    if (!fits(p, v)) continue;
    // ordem de corrente [a,b]: na esquerda o b encosta; na direita o a encosta
    const [a, b] = e === 'L' ? (p[1] === v ? [p[0], p[1]] : [p[1], p[0]]) : (p[0] === v ? [p[0], p[1]] : [p[1], p[0]]);
    const list = [];
    for (const t of [0, 1, -1]) {
      const gm = geom(g.ends[e], dbl, t);
      const ax = e === 'R' ? gm.axis : [-gm.axis[0], -gm.axis[1]]; // direção do lado a para o lado b
      const c = { e, t, a, b, cx: gm.cx, cy: gm.cy, w: gm.w, h: gm.h, rot: rotOf(ax), face: gm.face };
      c.bad = g.pos.some(q => hit(box(c), box(q)));
      list.push(c);
    }
    const ok = list.filter(c => !c.bad);
    out.push(...(ok.length ? ok : [list[0]])); // sem espaço em lugar nenhum: libera a reta para não travar o jogo
  }
  return out;
}

function finish(r, seat, base, kind) {
  const g = r.g, pts = seat === null ? 0 : base * g.mult;
  if (seat !== null) { r.score[team(seat)] += pts; r.starter = seat; r.mult = 1; }
  else { r.starter = g.start; r.mult = g.mult * 2; }          // empate: próxima rodada vale em dobro
  if (kind === 'cruzada' && r.c6) r.over = true;              // cruzada de 6 fecha o jogo na hora
  if (r.score[0] >= r.win || r.score[1] >= r.win) r.over = true;
  g.result = { seat, team: seat === null ? null : team(seat), pts, kind, hands: g.hands, mult: g.mult, nextMult: r.mult };
}

function checkBlock(r) {
  const g = r.g;
  if ([0, 1, 2, 3].some(t => legal(r, t).length)) return;
  // tranca: vence quem tem menos pontos na mão; empate entre duplas diferentes = ninguém pontua
  const sums = g.hands.map(sum), min = Math.min(...sums);
  const w = sums.map((v, i) => v === min ? i : -1).filter(i => i >= 0);
  if (w.every(i => team(i) === team(w[0]))) finish(r, w[0], 1, 'tranca');
  else finish(r, null, 0, 'tranca empatada');
}
function advance(r, s) { r.g.turn = (s + 1) % 4; r.g.log = null; checkBlock(r); }
function pass(r, s) {
  const g = r.g;
  if (!g || g.result || g.turn !== s || !g.board.length || legal(r, s).length) return; // só toca quem não tem peça
  advance(r, s); g.log = { passou: [s] }; g.seq++; g.last = 'pass';
}

function play(r, s, i, end, t) {
  const g = r.g;
  if (!g || g.result || g.turn !== s || !legal(r, s).includes(i)) return;
  const c = cands(r, s, i).find(c => c.e === end && c.t === (t | 0));
  if (!c) return;                                   // posição inválida ou ocupada
  const p = g.hands[s][i], dbl = p[0] === p[1], pos = { cx: c.cx, cy: c.cy, w: c.w, h: c.h, rot: c.rot };
  let both = false;
  if (!g.board.length) {
    g.board.push([p[0], p[1]]); g.pos.push(pos); g.by.push(s);
    g.ends = {
      R: { px: dbl ? 1 : 2, py: 0, dx: 1, dy: 0, hw: dbl ? 2 : 1 },
      L: { px: dbl ? -1 : -2, py: 0, dx: -1, dy: 0, hw: dbl ? 2 : 1 }
    };
  } else {
    const L = g.board[0][0], R = g.board[g.board.length - 1][1];
    // a peça servia nas duas pontas ao mesmo tempo:
    //  - pontas diferentes: a peça tem exatamente os dois números das pontas (lá-e-lô)
    //  - pontas iguais: carroça desse número (cruzada)
    both = L !== R ? ((p[0] === L && p[1] === R) || (p[0] === R && p[1] === L)) : (dbl && p[0] === L);
    if (end === 'L') { g.board.unshift([c.a, c.b]); g.pos.unshift(pos); g.by.unshift(s); }
    else { g.board.push([c.a, c.b]); g.pos.push(pos); g.by.push(s); }
    g.ends[end] = c.face;
  }
  g.hands[s].splice(i, 1);
  g.mustSix = false; g.seq++; g.last = 'play';
  if (!g.hands[s].length) {
    const kind = both && dbl ? 'cruzada' : both ? 'lá-e-lô' : dbl ? 'carroça' : 'batida simples';
    const base = { 'cruzada': r.c6 ? 6 : 4, 'lá-e-lô': 3, 'carroça': 2, 'batida simples': 1 }[kind];
    finish(r, s, base, kind);
  } else advance(r, s);
}

// ---------- bots ----------
function botPick(r, s) {
  const g = r.g, h = g.hands[s], l = legal(r, s);
  let best = l[0], bs = -1;
  l.forEach(i => { const v = h[i][0] + h[i][1] + (h[i][0] === h[i][1] ? 3 : 0); if (v > bs) { bs = v; best = i; } });
  // o bot evita posições ocupadas e becos sem saída (ponta que não teria mais onde continuar)
  const all = cands(r, s, best);
  const free = c => {
    const w = g.pos.concat([c]);
    return [0, 1, -1].some(t => { const gm = geom(c.face, false, t); return !w.some(o => hit(box(gm), box(o))); });
  };
  const good = all.filter(c => !c.bad && (!c.face || free(c)));
  const cs = good.length ? good : all, st = cs.filter(c => c.t === 0);
  const pool = st.length && Math.random() < .8 ? st : cs;
  const c = pool[(Math.random() * pool.length) | 0];
  return [best, c.e, c.t];
}
function tick(r) {
  const g = r.g;
  if (!g || g.result || r.timer) return;
  const x = r.seats[g.turn];
  if (!x || !x.bot) return;
  r.timer = setTimeout(() => {
    r.timer = null;
    const g = r.g;
    if (!g || g.result) return;
    const s = g.turn;
    if (!r.seats[s] || !r.seats[s].bot) return;
    if (!legal(r, s).length) pass(r, s); else { const [i, end, t] = botPick(r, s); play(r, s, i, end, t); }
    push(r); tick(r);
  }, BOT_MS);
}

// ---------- nome da dupla ----------
function lockName(r, t) {
  r.teamNames[t] = r.tprop[t].name; r.tlock[t] = true; r.tprop[t] = null;
}

// o cliente recebe a peça já posicionada + por onde a corrente sai (fx,fy) a partir do ponto (px,py)
const strip = c => ({ e: c.e, t: c.t, a: c.a, b: c.b, cx: c.cx, cy: c.cy, w: c.w, h: c.h, rot: c.rot, px: c.face ? c.face.px : 0, py: c.face ? c.face.py : 0, fx: c.face ? c.face.dx : 0, fy: c.face ? c.face.dy : 0 });
function view(r, you) {
  const g = r.g;
  const mine = g && !g.result && g.turn === you;
  return {
    code: r.c, teamNames: r.teamNames, you,
    seats: r.seats.map(x => x && { name: x.name, on: !!x.sid || !!x.bot, bot: !!x.bot }),
    score: r.score, over: r.over, c6: r.c6, win: r.win, mult: g ? g.mult : r.mult,
    tprop: r.tprop[team(you)], tlock: r.tlock,
    started: !!g, board: g ? g.board : [], pos: g ? g.pos : [], by: g ? g.by : [],
    round: r.round, seq: g ? g.seq : 0, last: g ? g.last : null,
    turn: g ? g.turn : null, hand: g ? g.hands[you] : [],
    counts: g ? g.hands.map(h => h.length) : [],
    legal: mine ? legal(r, you) : [],
    cand: mine ? Object.fromEntries(legal(r, you).map(i => [i, cands(r, you, i).map(strip)])) : {},
    log: g ? g.log : null, canPass: !!g && mine && g.board.length > 0 && !legal(r, you).length,
    result: g ? g.result : null, mustSix: g ? g.mustSix : false
  };
}
function push(r) { r.seats.forEach((x, i) => x && x.sid && io.to(x.sid).emit('state', view(r, i))); }

io.on('connection', sock => {
  let room = null, seat = -1;
  const sit = (r, name, token) => {
    let i = r.seats.findIndex(x => x && x.token === token);
    if (i < 0) i = r.seats.findIndex(x => !x);
    if (i < 0) return sock.emit('erro', 'Sala cheia.');
    r.seats[i] = { name: (name || 'Jogador').slice(0, 16), token, sid: sock.id };
    room = r; seat = i; push(r);
  };
  sock.on('create', ({ name, token }) => { const r = newRoom(); sock.emit('created', r.c); sit(r, name, token); });
  sock.on('join', ({ code, name, token }) => {
    const r = rooms[(code || '').toUpperCase()];
    r ? sit(r, name, token) : sock.emit('erro', 'Sala não encontrada.');
  });
  // só o dono da mesa muda as opções, e só antes de começar
  sock.on('opt', v => {
    if (!room || seat !== 0 || room.g || !v) return;
    if ('c6' in v) room.c6 = !!v.c6;
    if (WINS.includes(+v.win)) room.win = +v.win;
    push(room);
  });
  // o dono da mesa só pode colocar bot em lugar vazio, antes de começar
  sock.on('addbot', i => {
    i = +i;
    if (!room || seat !== 0 || room.g || !(i >= 0 && i < 4) || room.seats[i]) return;
    room.seats[i] = { name: 'Bot ' + (i + 1), token: 'bot-' + i, sid: null, bot: true };
    push(room);
  });
  sock.on('rmbot', i => {
    i = +i;
    if (!room || seat !== 0 || room.g || !(i >= 0 && i < 4) || !room.seats[i] || !room.seats[i].bot) return;
    room.seats[i] = null;
    if (!room.tlock[team(i)]) room.tprop[team(i)] = null;
    push(room);
  });
  sock.on('start', () => { if (room && seat === 0 && room.seats.every(Boolean) && !room.g) { deal(room); push(room); tick(room); } });
  sock.on('play', ({ i, end, t }) => { if (room) { play(room, seat, i, end, t); push(room); tick(room); } });
  sock.on('pass', () => { if (room) { pass(room, seat); push(room); tick(room); } });
  // nome da dupla: um propõe, o parceiro precisa aceitar; depois de aceito não muda mais
  sock.on('tpropose', n => {
    const t = String(n || '').trim().slice(0, 14);
    if (!room || seat < 0 || !t) return;
    const tm = team(seat), partner = room.seats[(seat + 2) % 4];
    if (room.tlock[tm] || !partner) return;
    room.tprop[tm] = { name: t, by: seat, ok: [seat] };
    if (partner.bot) lockName(room, tm);
    push(room);
  });
  sock.on('tvote', ok => {
    if (!room || seat < 0) return;
    const tm = team(seat), p = room.tprop[tm];
    if (!p || room.tlock[tm]) return;
    if (!ok) room.tprop[tm] = null;
    else { if (!p.ok.includes(seat)) p.ok.push(seat); if (p.ok.length >= 2) lockName(room, tm); }
    push(room);
  });
  sock.on('next', () => {
    if (!room || !room.g || !room.g.result) return;
    if (room.over) { room.score = [0, 0]; room.over = false; room.starter = null; room.mult = 1; }
    deal(room); push(room); tick(room);
  });
  sock.on('disconnect', () => { if (room && room.seats[seat]) { room.seats[seat].sid = null; push(room); } });
});

srv.listen(process.env.PORT || 3000, () => console.log('Dominó em http://localhost:' + (process.env.PORT || 3000)));
