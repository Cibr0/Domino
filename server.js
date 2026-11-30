const express = require('express'), http = require('http'), { Server } = require('socket.io');
const app = express(), srv = http.createServer(app), io = new Server(srv);
app.use(express.static(__dirname + '/public'));
app.get('/sala/:c', (q, r) => r.sendFile(__dirname + '/public/index.html'));

const WIN = 6;               // pontos para vencer a partida (duplas: assentos 0+2 x 1+3)
const rooms = {};
const team = s => s % 2;
const fits = (p, v) => p[0] === v || p[1] === v;
const sum = h => h.reduce((a, p) => a + p[0] + p[1], 0);

function newRoom() {
  let c; do { c = Math.random().toString(36).slice(2, 7).toUpperCase(); } while (rooms[c]);
  return (rooms[c] = { c, seats: [null, null, null, null], score: [0, 0], g: null, starter: null, over: false, teamNames: ['Dupla A', 'Dupla B'] });
}

function deal(r) {
  const d = [];
  for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) d.push([a, b]);
  for (let i = 27; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [d[i], d[j]] = [d[j], d[i]]; }
  const hands = [0, 1, 2, 3].map(i => d.slice(i * 6, i * 6 + 6)); // 4 peças ficam fora ("dorme")
  const first = r.starter === null;
  const turn = first ? hands.findIndex(h => h.some(p => p[0] === 6 && p[1] === 6)) : r.starter;
  r.g = { hands, board: [], turn, start: turn, mustSix: first, log: null, result: null };
}

function legal(r, s) {
  const g = r.g, h = g.hands[s];
  if (!g.board.length)
    return h.map((p, i) => (!g.mustSix || (p[0] === 6 && p[1] === 6)) ? i : -1).filter(i => i >= 0);
  const L = g.board[0][0], R = g.board[g.board.length - 1][1];
  return h.map((p, i) => (fits(p, L) || fits(p, R)) ? i : -1).filter(i => i >= 0);
}

function finish(r, seat, pts, kind) {
  const g = r.g;
  g.result = { seat, team: seat === null ? null : team(seat), pts, kind, hands: g.hands };
  if (seat !== null) { r.score[team(seat)] += pts; r.starter = seat; } else r.starter = g.start;
  if (r.score[0] >= WIN || r.score[1] >= WIN) r.over = true;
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
  if (!g || g.result || g.turn !== s || !g.board.length || legal(r, s).length) return; // só passa quem não tem peça
  advance(r, s); g.log = { passou: [s] };
}

function play(r, s, i, end) {
  const g = r.g;
  if (!g || g.result || g.turn !== s || !legal(r, s).includes(i)) return;
  const p = g.hands[s][i];
  let both = false;
  if (!g.board.length) g.board.push(p);
  else {
    const L = g.board[0][0], R = g.board[g.board.length - 1][1];
    if (end === 'L' && fits(p, L)) g.board.unshift(p[1] === L ? p : [p[1], p[0]]);
    else if (end === 'R' && fits(p, R)) g.board.push(p[0] === R ? p : [p[1], p[0]]);
    else return;
    both = L === R && fits(p, L);          // a peça servia nas duas pontas
  }
  g.hands[s].splice(i, 1);
  g.mustSix = false;
  if (!g.hands[s].length) {
    const dbl = p[0] === p[1];
    finish(r, s, both && dbl ? 4 : both ? 3 : dbl ? 2 : 1, both && dbl ? 'cruzada' : both ? 'lá-e-lô' : dbl ? 'carroça' : 'batida simples');
  } else advance(r, s);
}

function view(r, you) {
  const g = r.g;
  return {
    code: r.c, teamNames: r.teamNames, you, seats: r.seats.map(x => x && { name: x.name, on: !!x.sid }), score: r.score, over: r.over,
    started: !!g, board: g ? g.board : [], turn: g ? g.turn : null, hand: g ? g.hands[you] : [],
    counts: g ? g.hands.map(h => h.length) : [], legal: g && !g.result && g.turn === you ? legal(r, you) : [],
    log: g ? g.log : null, canPass: !!g && !g.result && g.turn === you && g.board.length > 0 && !legal(r, you).length, result: g ? g.result : null, mustSix: g ? g.mustSix : false
  };
}
const push = r => r.seats.forEach((x, i) => x && x.sid && io.to(x.sid).emit('state', view(r, i)));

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
  sock.on('start', () => { if (room && seat === 0 && room.seats.every(Boolean) && !room.g) { deal(room); push(room); } });
  sock.on('play', ({ i, end }) => { if (room) { play(room, seat, i, end); push(room); } });
  sock.on('pass', () => { if (room) { pass(room, seat); push(room); } });
  sock.on('tname', n => {
    const t = String(n || '').trim().slice(0, 14);
    if (room && seat >= 0 && t) { room.teamNames[team(seat)] = t; push(room); }
  });
  sock.on('next', () => {
    if (!room || !room.g || !room.g.result) return;
    if (room.over) { room.score = [0, 0]; room.over = false; room.starter = null; }
    deal(room); push(room);
  });
  sock.on('disconnect', () => { if (room && room.seats[seat]) { room.seats[seat].sid = null; push(room); } });
});

srv.listen(process.env.PORT || 3000, () => console.log('Dominó em http://localhost:' + (process.env.PORT || 3000)));
