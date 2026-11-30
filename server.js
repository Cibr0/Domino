const express = require('express'), http = require('http'), { Server } = require('socket.io');
const app = express(), srv = http.createServer(app), io = new Server(srv);
app.use(express.static(__dirname + '/public'));
app.get('/sala/:c', (q, r) => r.sendFile(__dirname + '/public/index.html'));

const WIN = 6;               // pontos para vencer a partida (duplas: assentos 0+2 x 1+3)
const BOT_MS = 1000;         // tempo que o bot "pensa" antes de jogar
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
  // left = quantas peças foram colocadas à esquerda da primeira peça (que fica no centro da mesa)
  // by   = quem jogou cada peça da mesa (mesma ordem de board)
  r.g = { hands, board: [], by: [], left: 0, turn, start: turn, mustSix: first, log: null, result: null, mult: r.mult };
}

function legal(r, s) {
  const g = r.g, h = g.hands[s];
  if (!g.board.length)
    return h.map((p, i) => (!g.mustSix || (p[0] === 6 && p[1] === 6)) ? i : -1).filter(i => i >= 0);
  const L = g.board[0][0], R = g.board[g.board.length - 1][1];
  return h.map((p, i) => (fits(p, L) || fits(p, R)) ? i : -1).filter(i => i >= 0);
}

function finish(r, seat, base, kind) {
  const g = r.g, pts = seat === null ? 0 : base * g.mult;
  if (seat !== null) { r.score[team(seat)] += pts; r.starter = seat; r.mult = 1; }
  else { r.starter = g.start; r.mult = g.mult * 2; }          // empate: próxima rodada vale em dobro
  if (kind === 'cruzada' && r.c6) r.over = true;              // cruzada de 6 fecha o jogo na hora
  if (r.score[0] >= WIN || r.score[1] >= WIN) r.over = true;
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
  if (!g || g.result || g.turn !== s || !g.board.length || legal(r, s).length) return; // só passa quem não tem peça
  advance(r, s); g.log = { passou: [s] };
}

function play(r, s, i, end) {
  const g = r.g;
  if (!g || g.result || g.turn !== s || !legal(r, s).includes(i)) return;
  const p = g.hands[s][i];
  let both = false;
  if (!g.board.length) { g.board.push(p); g.by.push(s); }
  else {
    const L = g.board[0][0], R = g.board[g.board.length - 1][1];
    if (end === 'L' && fits(p, L)) { g.board.unshift(p[1] === L ? p : [p[1], p[0]]); g.by.unshift(s); g.left++; }
    else if (end === 'R' && fits(p, R)) { g.board.push(p[0] === R ? p : [p[1], p[0]]); g.by.push(s); }
    else return;
    // peça que serve nas duas pontas ao mesmo tempo:
    //  - pontas diferentes: a peça tem exatamente os dois números das pontas (lá-e-lô)
    //  - pontas iguais: carroça desse número (cruzada)
    both = L !== R ? ((p[0] === L && p[1] === R) || (p[0] === R && p[1] === L)) : (p[0] === p[1] && p[0] === L);
  }
  g.hands[s].splice(i, 1);
  g.mustSix = false;
  if (!g.hands[s].length) {
    const dbl = p[0] === p[1];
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
  const p = h[best]; let end = 'R';
  if (g.board.length) {
    const L = g.board[0][0], R = g.board[g.board.length - 1][1], fl = fits(p, L), fr = fits(p, R);
    end = fl && fr ? (Math.random() < .5 ? 'L' : 'R') : fl ? 'L' : 'R';
  }
  return [best, end];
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
    const l = legal(r, s);
    if (!l.length) pass(r, s); else { const [i, end] = botPick(r, s); play(r, s, i, end); }
    push(r); tick(r);
  }, BOT_MS);
}

// ---------- nome da dupla ----------
function lockName(r, t) {
  r.teamNames[t] = r.tprop[t].name; r.tlock[t] = true; r.tprop[t] = null;
}

function view(r, you) {
  const g = r.g;
  return {
    code: r.c, teamNames: r.teamNames, you,
    seats: r.seats.map(x => x && { name: x.name, on: !!x.sid || !!x.bot, bot: !!x.bot }),
    score: r.score, over: r.over, c6: r.c6, mult: g ? g.mult : r.mult,
    tprop: r.tprop[team(you)], tlock: r.tlock,
    started: !!g, board: g ? g.board : [], by: g ? g.by : [], left: g ? g.left : 0,
    turn: g ? g.turn : null, hand: g ? g.hands[you] : [],
    counts: g ? g.hands.map(h => h.length) : [], legal: g && !g.result && g.turn === you ? legal(r, you) : [],
    log: g ? g.log : null, canPass: !!g && !g.result && g.turn === you && g.board.length > 0 && !legal(r, you).length,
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
  sock.on('opt', v => { if (room && seat === 0 && !room.g) { room.c6 = !!(v && v.c6); push(room); } });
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
  sock.on('play', ({ i, end }) => { if (room) { play(room, seat, i, end); push(room); tick(room); } });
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
