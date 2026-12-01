const express = require('express'), http = require('http'), { Server } = require('socket.io');
const app = express(), srv = http.createServer(app), io = new Server(srv);
app.use(express.static(__dirname + '/public'));
app.get('/sala/:c', (q, r) => r.sendFile(__dirname + '/public/index.html'));

const fs = require('fs'), PF = __dirname + '/profiles.json';
let profs = {}; try { profs = JSON.parse(fs.readFileSync(PF, 'utf8')); } catch (e) {}
// ---- moedas/perfis: arquivo local + banco Upstash Redis (sobrevive a deploys) ----
// Defina UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN no Render. Sem elas, só o arquivo local (some a cada deploy).
const UP = process.env.UPSTASH_REDIS_REST_URL, UT = process.env.UPSTASH_REDIS_REST_TOKEN, DBKEY = 'dominobr:profiles';
const rcmd = async cmd => {
  const r = await fetch(UP, { method: 'POST', headers: { Authorization: 'Bearer ' + UT }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return (await r.json()).result;
};
let dbReady = !(UP && UT);   // só grava no banco depois de ler: evita apagar tudo se a leitura falhar
(async function dbLoad() {
  if (dbReady) return console.log('Banco não configurado: moedas só em arquivo local.');
  for (;;) {
    try { const v = await rcmd(['GET', DBKEY]); if (v) Object.assign(profs, JSON.parse(v)); dbReady = true; return console.log('Perfis carregados do banco.'); }
    catch (e) { console.log('Banco indisponível, tentando de novo:', e.message); await new Promise(res => setTimeout(res, 5000)); }
  }
})();
let ptm = null;
const saveP = () => {
  clearTimeout(ptm);
  ptm = setTimeout(() => {
    const j = JSON.stringify(profs);
    fs.writeFile(PF, j, () => {});
    if (UP && UT && dbReady) rcmd(['SET', DBKEY, j]).catch(e => console.log('Falha ao salvar no banco:', e.message));
  }, 500);
};
const pkm = (r, pt) => r.peeks.get(pt) || r.peeks.set(pt, new Map()).get(pt); // permissões: dono da mão -> (espectador -> wait/ok/no)
const prof = t => {
  const p = profs[t] || (profs[t] = { coins: 100, owned: [], sel: {} });
  if (p.owned.includes('efeitos')) { p.owned = p.owned.filter(x => x !== 'efeitos'); ['fogo', 'gelo', 'neon', 'ouro'].forEach(k => p.owned.push('fx:' + k)); } // migra o antigo pacote
  return p;
};
const BETS = [0, 10, 25, 50, 100], FXIDS = ['fogo', 'gelo', 'neon', 'ouro'];
const MESAS = [['azul', 'Azul', '#1f3f6b', '#14294a'], ['vinho', 'Vinho', '#6b1f2f', '#4a1420'], ['roxo', 'Roxo', '#4a2a6b', '#31194a'], ['preto', 'Preta', '#2a2a2a', '#141414'], ['cafe', 'Café', '#8a4b12', '#5e3009'], ['rosa', 'Rosa', '#8a2f62', '#5e1d41']];
const PECAS = [['preta', 'Preta', '#2b2b2b', '#f3ead3', '#000'], ['azul', 'Azul', '#cfe3ff', '#12305a', '#2b5a9a'], ['rosa', 'Rosa', '#ffd3e6', '#6a1040', '#b03070'], ['verde', 'Verde', '#d3f2d6', '#124a1c', '#2e8a3f'], ['ouro', 'Dourada', '#f4d57a', '#4a3300', '#9a7410']];
// ---- economia (ajuste os números aqui) ----
const FXPRECO = { fogo: 600, gelo: 1000, neon: 1800, ouro: 4500 };   // escada: cada efeito melhor e mais caro
const maxBet = r => { const c = r.seats.filter(x => x && !x.bot).map(x => prof(x.token).coins); return c.length ? Math.min(...c) : 0; };
// quem ainda não aceitou a aposta atual (bots não votam; sem aposta ninguém precisa aceitar)
const betNeed = r => r.bet > 0 ? r.seats.filter(x => x && !x.bot && (r.bok.get(x.token) || 0) < r.bet) : [];
const SHOP = [
  { id: 'forca', nome: 'Bater com força', preco: 500, desc: 'Libera o botão 💥 na última peça (já vem com o efeito padrão).' },
  ...[['fogo', 'Fogo', '🔥'], ['gelo', 'Gelo', '❄️'], ['neon', 'Neon', '⚡'], ['ouro', 'Ouro', '👑']].map(([k, n, ico]) => ({ id: 'fx:' + k, slot: 'fx', nome: n, ico, preco: FXPRECO[k], req: 'forca', desc: 'Efeito do bater com força.' })),
  ...MESAS.map(([k, n, a, b]) => ({ id: 'mesa:' + k, slot: 'mesa', nome: 'Mesa ' + n, preco: 250, val: [a, b], desc: 'Só você vê.' })),
  ...PECAS.map(([k, n, f, p, st]) => ({ id: 'peca:' + k, slot: 'peca', nome: 'Peças ' + n, preco: 400, val: { f, p, s: st }, desc: 'Só você vê.' }))
];
const sendProf = x => x && x.sid && io.to(x.sid).emit('profile', prof(x.token));
const WINS = [2, 3, 4, 5, 6, 8, 10]; // pontuações que o dono da mesa pode escolher
const BOT_MS = 1000;                  // tempo que o bot "pensa" antes de jogar
const rooms = {};
const reg = new Map(); // sid -> função que atualiza o assento daquele socket (troca de lugar)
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
    win: 6, bet: 0, priv: false, pw: '', // aposta por jogador; sala privada com senha
    prep: true,                 // opção: ao fim de uma partida, volta à preparação (como ao entrar na sala)
    botName: {},                // nome do bot que saiu de cada vaga (para voltar com o mesmo nome)
    round: 0,
    specs: [], specAt: 0, swapped: false, peeks: new Map(), bok: new Map(), // bok: token -> maior aposta que o jogador aceitou // plateia: { name, token, sid }
    timer: null, pickTeam: null,
    jb: { now: null, q: [], t0: 0, n: 0 }, // jukebox: música tocando, fila, quando começou, contador de ids
    tchain: Promise.resolve(), jbt: null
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
  r.g = { hands, board: [], pos: [], by: [], ends: null, turn, start: turn, mustSix: first, log: null, result: null, mult: r.mult, seq: 0, last: null, pick: null };
  // dupla que ganhou a rodada anterior escolhe quem começa, já vendo as próprias peças (turn = padrão, quem bateu)
  if (!first && r.pickTeam !== null) r.g.pick = { team: r.pickTeam, done: false };
  r.pickTeam = null;
}

function legal(r, s) {
  const g = r.g, h = g.hands[s];
  if (!g.board.length)
    return h.map((p, i) => (!g.mustSix || (p[0] === 6 && p[1] === 6)) ? i : -1).filter(i => i >= 0);
  const L = g.board[0][0], R = g.board[g.board.length - 1][1];
  // a peça só é jogável se serve numa ponta E tem pelo menos um lugar livre (nunca sobrepõe outra)
  return h.map((p, i) => ((fits(p, L) || fits(p, R)) && cands(r, s, i).length) ? i : -1).filter(i => i >= 0);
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
    out.push(...list.filter(c => !c.bad)); // posição ocupada nunca é oferecida
  }
  return out;
}

function finish(r, seat, base, kind, at, fx) {
  const g = r.g, pts = seat === null ? 0 : base * g.mult;
  if (seat !== null) { r.score[team(seat)] += pts; r.starter = seat; r.mult = 1; }
  else { r.starter = g.start; r.mult = g.mult * 2; }          // empate: próxima rodada vale em dobro
  if (kind === 'cruzada' && r.c6) r.over = true;              // cruzada de 6 fecha o jogo na hora
  if (r.score[0] >= r.win || r.score[1] >= r.win) r.over = true;
  r.pickTeam = (seat !== null && !r.over) ? team(seat) : null; // quem ganhou escolhe quem começa a próxima
  g.result = {
    seat, team: seat === null ? null : team(seat), pts, base, kind, hands: g.hands, sums: g.hands.map(sum),
    mult: g.mult, nextMult: r.mult,
    starter: r.starter,      // só vale no empate (nas demais, a dupla vencedora escolhe ao abrir a rodada)
    hard: !!at, at: at || null, fx: fx || 'padrao', bet: r.bet, // bateu com força? (efeito na tela) e onde foi a última peça
    winnerTeam: !r.over ? null : (kind === 'cruzada' && r.c6) ? team(seat) : (r.score[0] >= r.score[1] ? 0 : 1)
  };
  if (seat !== null && r.bet) {   // a aposta vale a cada rodada com vencedor (empate não mexe nas moedas)   
    r.seats.forEach((x, i) => { if (!x || x.bot) return; const p = prof(x.token); p.coins = Math.max(0, p.coins + (team(i) === team(seat) ? r.bet : -r.bet)); if (p.coins <= 0) p.coins = 50; });
    saveP(); r.seats.forEach(sendProf);
  }
}

// volta à tela de preparação (mesa vazia de jogo, como ao entrar na sala pela primeira vez)
function backToLobby(r) {
  clearTimeout(r.timer); r.timer = null;
  r.g = null; r.score = [0, 0]; r.over = false; r.starter = null; r.mult = 1;
  r.round = 0; r.pickTeam = null; r.swapped = false; r.specAt = 0;
}

// jogadores humanos conectados de uma dupla (assentos t e t+2)
const online = (r, t) => [t, t + 2].filter(i => r.seats[i] && r.seats[i].sid);
// a dupla vencedora ainda não escolheu quem começa? (enquanto isso ninguém joga)
function waiting(r) {
  const p = r.g && r.g.pick;
  return !!p && !p.done && !r.g.result && online(r, p.team).length > 0;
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
  if (!g || g.result || waiting(r) || g.turn !== s || !g.board.length || legal(r, s).length) return; // só toca quem não tem peça
  advance(r, s); g.log = { passou: [s] }; g.seq++; g.last = 'pass';
}

function play(r, s, i, end, t, hard) {
  const g = r.g;
  if (!g || g.result || waiting(r) || g.turn !== s || !legal(r, s).includes(i)) return;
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
  const pr = r.seats[s] && !r.seats[s].bot ? prof(r.seats[s].token) : null;
  const slam = !!hard && g.hands[s].length === 1 && (!pr || pr.owned.includes('forca')); // só quem comprou
  const fx = pr && pr.sel.fx && pr.owned.includes(pr.sel.fx) ? pr.sel.fx.slice(3) : 'padrao';
  // // "bater com força" só vale na última peça
  g.hands[s].splice(i, 1);
  g.mustSix = false; g.seq++; g.last = 'play';
  if (!g.hands[s].length) {
    const kind = both && dbl ? 'cruzada' : both ? 'lá-e-lô' : dbl ? 'carroça' : 'batida simples';
    const base = { 'cruzada': r.c6 ? 6 : 4, 'lá-e-lô': 3, 'carroça': 2, 'batida simples': 1 }[kind];
    finish(r, s, base, kind, slam ? pos : null, fx);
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
  if (!g || g.result || r.timer || waiting(r)) return;
  const x = r.seats[g.turn];
  if (!x || !x.bot) return;
  r.timer = setTimeout(() => {
    r.timer = null;
    const g = r.g;
    if (!g || g.result || waiting(r)) return;
    const s = g.turn;
    if (!r.seats[s] || !r.seats[s].bot) return;
    if (!legal(r, s).length) pass(r, s); else { const [i, end, t] = botPick(r, s); play(r, s, i, end, t, g.hands[s].length === 1 && Math.random() < .4); }
    push(r); tick(r);
  }, BOT_MS);
}

// ---------- jukebox (fila de músicas compartilhada pela mesa) ----------
// Só YouTube (vídeo) e links diretos de áudio. Cada cliente toca por conta própria e o servidor guarda
// "o que está tocando" + "quando começou", então quem entra depois cai no ponto certo.
const YT_ID = /^[\w-]{11}$/;
const AUDIO = /^https?:\/\/[^\s]+\.(mp3|ogg|oga|opus|m4a|aac|wav|flac|weba)(\?[^\s]*)?$/i;
function jbNext(r) { const j = r.jb; j.now = j.q.shift() || null; j.t0 = Date.now(); }
const jbView = r => ({ now: r.jb.now, q: r.jb.q, t0: r.jb.t0, ts: Date.now() });
function pushJb(r) { [...r.seats, ...r.specs].forEach(x => x && x.sid && io.to(x.sid).emit('jb', jbView(r))); }
function jbSoon(r) { if (r.jbt) return; r.jbt = setTimeout(() => { r.jbt = null; pushJb(r); }, 250); }
function fileName(u) {
  try { const n = decodeURIComponent(new URL(u).pathname.split('/').pop() || ''); return (n || 'Áudio').slice(0, 90); } catch (e) { return 'Áudio'; }
}
// título do vídeo via oEmbed do YouTube (se falhar, fica "Música do YouTube")
function titleFor(r, it) {
  if (it.kind !== 'yt') return;
  if (typeof fetch !== 'function') { it.title = 'Música do YouTube'; return; }
  r.tchain = r.tchain.then(async () => {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 4000);
    try {
      const res = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + it.ref), { signal: ac.signal });
      const d = res.ok ? await res.json() : null;
      it.title = d && d.title ? String(d.title).slice(0, 90) : 'Música do YouTube';
    } catch (e) { it.title = 'Música do YouTube'; }
    clearTimeout(t); jbSoon(r);
  });
}

// ---------- nome da dupla ----------
function lockName(r, t) {
  r.teamNames[t] = r.tprop[t].name; r.tlock[t] = true; r.tprop[t] = null;
}

// o cliente recebe a peça já posicionada + por onde a corrente sai (fx,fy) a partir do ponto (px,py)
const strip = c => ({ e: c.e, t: c.t, a: c.a, b: c.b, cx: c.cx, cy: c.cy, w: c.w, h: c.h, rot: c.rot, px: c.face ? c.face.px : 0, py: c.face ? c.face.py : 0, fx: c.face ? c.face.dx : 0, fy: c.face ? c.face.dy : 0 });
function view(r, you) {
  const g = r.g;
  const mine = g && !g.result && g.turn === you && !waiting(r);
  return {
    code: r.c, teamNames: r.teamNames, you,
    seats: r.seats.map(x => x && { name: x.name, on: !!x.sid || !!x.bot, bot: !!x.bot }),
    score: r.score, over: r.over, c6: r.c6, win: r.win, mult: g ? g.mult : r.mult,
    tprop: r.tprop[team(you)], tlock: r.tlock,
    prep: r.prep, started: !!g, board: g ? g.board : [], pos: g ? g.pos : [], by: g ? g.by : [],
    round: r.round, seq: g ? g.seq : 0, last: g ? g.last : null,
    turn: g ? g.turn : null, hand: g ? g.hands[you] : [],
    counts: g ? g.hands.map(h => h.length) : [],
    legal: mine ? legal(r, you) : [],
    cand: mine ? Object.fromEntries(legal(r, you).map(i => [i, cands(r, you, i).map(strip)])) : {},
    log: g ? g.log : null, canPass: !!g && mine && g.board.length > 0 && !legal(r, you).length,
    result: g ? g.result : null,
    pick: waiting(r) ? { team: g.pick.team, canPick: team(you) === g.pick.team } : null,
    peekq: you >= 0 && r.seats[you] ? [...pkm(r, r.seats[you].token)].map(([tok, st]) => { const sp = r.specs.find(y => y.token === tok); return sp && { tok, name: sp.name, st }; }).filter(Boolean) : [],
    specs: r.specs.map(x => x.name), swap: swapOn(r) ? { name: r.specs[0].name, mine: false } : null,
    mustSix: g ? g.mustSix : false, bet: r.bet, maxBet: maxBet(r), bneed: betNeed(r).map(x => x.name), bme: you >= 0 && !!r.seats[you] && betNeed(r).includes(r.seats[you]), priv: r.priv, pw: you === 0 ? r.pw : undefined
  };
}
// fim de partida com plateia: o 1º da fila escolhe com quem quer jogar (uma troca por partida)
function swapOn(r) { return r.over && r.g && r.g.result && !r.swapped && r.specs.length > 0; }
function specView(r, x) {
  const st = r.seats.map(p => p && (p.bot ? 'ok' : pkm(r, p.token).get(x.token) || null));
  const pov = x.pov != null && st[x.pov] === 'ok' ? x.pov : null;   // vê o jogo de UM jogador por vez, só com permissão
  const v = view(r, pov == null ? 0 : pov);
  return Object.assign(v, { pk: st, bme: false, you: pov == null ? 0 : pov, spec: true, povOf: pov == null ? null : r.seats[pov].name,
    hand: pov == null ? [] : v.hand, legal: [], cand: {}, canPass: false, tprop: null, pw: undefined, peekq: [],
    pick: v.pick && { team: v.pick.team, canPick: false },
    swap: swapOn(r) ? { name: r.specs[0].name, mine: r.specs[0].token === x.token } : null });
}
function push(r) {
  if (!r.over) r.specAt = 0; else if (swapOn(r) && !r.specAt) r.specAt = Date.now();
  r.seats.forEach((x, i) => x && x.sid && io.to(x.sid).emit('state', view(r, i)));
  r.specs.forEach(x => x.sid && io.to(x.sid).emit('state', specView(r, x)));
}

io.on('connection', sock => {
  let room = null, seat = -1, tk = null;
  reg.set(sock.id, n => { seat = n; });
  const watch = (r, name, token) => {   // sala cheia: entra como espectador
    token = String(token || '').slice(0, 80); if (!token) return;
    let x = r.specs.find(y => y.token === token);
    if (x) x.sid = sock.id; else r.specs.push(x = { name: (name || 'Jogador').slice(0, 16), token, sid: sock.id });
    tk = token; prof(token); saveP(); sock.emit('shop', SHOP); sock.emit('profile', prof(token));
    room = r; seat = -1; push(r); sock.emit('jb', jbView(r));
  };
  const sit = (r, name, token) => {
    let i = r.seats.findIndex(x => x && x.token === token);
    if (i < 0) i = r.seats.findIndex(x => !x);
    if (i < 0) return watch(r, name, token);
    token = String(token || '').slice(0, 80); if (!token) return;
    r.seats[i] = { name: (name || 'Jogador').slice(0, 16), token, sid: sock.id }; tk = token; prof(token); saveP(); sock.emit('shop', SHOP); sendProf(r.seats[i]);
    room = r; seat = i; push(r); sock.emit('jb', jbView(r));
  };
  sock.on('hello', ({ token } = {}) => { if (typeof token !== 'string' || !token || token.length > 80) return; tk = token; sock.emit('shop', SHOP); sock.emit('profile', prof(token)); });
  sock.on('create', ({ name, token, priv, pw }) => {
    pw = String(pw || '').slice(0, 20);
    if (priv && pw.length < 3) return sock.emit('erro', 'A senha precisa ter pelo menos 3 caracteres.');
    const r = newRoom(); r.priv = !!priv; r.pw = priv ? pw : ''; sock.emit('created', r.c); sit(r, name, token);
  });
  sock.on('join', ({ code, name, token, pw }) => {
    const r = rooms[(code || '').toUpperCase()];
    if (!r) return sock.emit('erro', 'Sala não encontrada.');
    const had = r.seats.some(x => x && x.token === token);   // quem já estava sentado volta sem senha
    if (r.priv && !had && String(pw || '') !== r.pw) return sock.emit(pw ? 'erro' : 'needpw', pw ? 'Senha incorreta.' : r.c);
    sit(r, name, token);
  });
  sock.on('list', () => sock.emit('rooms', Object.values(rooms).filter(r => !r.priv && r.seats.some(x => x && x.sid) && r.seats.some(x => !x))
    .slice(0, 30).map(r => ({ c: r.c, host: (r.seats.find(x => x) || {}).name, n: r.seats.filter(Boolean).length, on: !!r.g, bet: r.bet }))));
  sock.on('buy', id => {
    const it = SHOP.find(x => x.id === id); if (!it || !tk) return;
    const p = prof(tk); if (p.owned.includes(id)) return;
    if (it.req && !p.owned.includes(it.req)) return sock.emit('erro', 'Compre "Bater com força" primeiro.');
    if (p.coins < it.preco) return sock.emit('erro', 'Moedas insuficientes.');
    p.coins -= it.preco; p.owned.push(id); if (it.slot) p.sel[it.slot] = id;
    saveP(); sock.emit('profile', p);
  });
  sock.on('equip', ({ slot, id } = {}) => {
    if (!tk || !['mesa', 'peca', 'fx'].includes(slot)) return;
    const p = prof(tk);
    if (!id) delete p.sel[slot];
    else if ((p.owned.includes(id) && (SHOP.find(x => x.id === id) || {}).slot === slot)) p.sel[slot] = id;
    else return;
    saveP(); sock.emit('profile', p);
  });
  // só o dono da mesa muda as opções, e só antes de começar
  sock.on('opt', v => {
    if (!room || seat !== 0 || !v) return;
    const idle = !room.g, between = !room.g || !!room.g.result;   // c6 e pontuação: só antes de começar; aposta: entre rodadas
    if ('prep' in v) room.prep = !!v.prep;
    if (idle && 'c6' in v) room.c6 = !!v.c6;
    if (idle && WINS.includes(+v.win)) room.win = +v.win;
    if (between && Number.isInteger(+v.bet) && +v.bet >= 0 && +v.bet <= maxBet(room)) {   // qualquer valor até o menor saldo; os outros precisam aceitar
      room.bet = +v.bet;
      const ot = room.seats[0].token;
      if (room.bet > 0) room.bok.set(ot, Math.max(room.bok.get(ot) || 0, room.bet));
    }
    push(room);
  });
  // o dono põe bot em lugar vazio a qualquer momento. Se a vaga ficou vazia no meio da partida,
  // as peças continuam guardadas em g.hands[i]: o bot (ou quem entrar) assume exatamente o mesmo jogo.
  sock.on('addbot', i => {
    i = +i;
    if (!room || seat !== 0 || !(i >= 0 && i < 4) || room.seats[i]) return;
    room.seats[i] = { name: room.botName[i] || 'Bot ' + (i + 1), token: 'bot-' + i, sid: null, bot: true };
    push(room); tick(room);
  });
  // o dono tira bot a qualquer momento (inclusive no meio da partida; a mão dele fica guardada na vaga)
  sock.on('rmbot', i => {
    i = +i;
    if (!room || seat !== 0 || !(i >= 0 && i < 4) || !room.seats[i] || !room.seats[i].bot) return;
    room.botName[i] = room.seats[i].name;
    room.seats[i] = null;
    if (!room.tlock[team(i)]) room.tprop[team(i)] = null;
    push(room);
  });
  // o dono pode expulsar outro jogador (ex.: quem ficou offline). Antes de começar a vaga fica livre;
  // no meio da partida um bot assume as peças dele para o jogo continuar.
  sock.on('kick', i => {
    i = +i;
    if (!room || seat !== 0 || !(i > 0 && i < 4) || !room.seats[i] || room.seats[i].bot) return;
    const r = room, x = r.seats[i];
    if (x.sid) { const a = reg.get(x.sid); if (a) a(-1); io.to(x.sid).emit('kicked'); }
    if (!r.g) { r.seats[i] = null; if (!r.tlock[team(i)]) r.tprop[team(i)] = null; }
    else r.seats[i] = { name: ('Bot ' + x.name).slice(0, 16), token: 'bot-' + i, sid: null, bot: true };
    push(r); tick(r);
  });
  sock.on('start', () => { if (room && seat === 0 && room.seats.every(Boolean) && !room.g) {
    if (room.bet) {
      const need = betNeed(room);
      if (need.length) return sock.emit('erro', 'Aguardando ' + need.map(x => x.name).join(', ') + ' aceitar a aposta de ' + room.bet + ' 💰.');
      if (room.seats.some(x => x.bot)) return sock.emit('erro', 'Aposta só vale em mesa sem bots.');
      const lack = room.seats.find(x => prof(x.token).coins < room.bet);
      if (lack) return sock.emit('erro', lack.name + ' não tem moedas para essa aposta.');
    }
    deal(room); push(room); tick(room);
  } });
  sock.on('play', ({ i, end, t, hard }) => { if (room) { play(room, seat, i, end, t, hard); push(room); tick(room); } });
  sock.on('pass', () => { if (room) { pass(room, seat); push(room); tick(room); } });
  // nome da dupla: um propõe, o parceiro precisa aceitar; depois de aceito não muda mais
  sock.on('tpropose', n => {
    if (seat < 0) return;
    const t = String(n || '').trim().slice(0, 14);
    if (!room || seat < 0 || !t) return;
    const tm = team(seat), partner = room.seats[(seat + 2) % 4];
    if (room.tlock[tm] || !partner) return;
    room.tprop[tm] = { name: t, by: seat, ok: [seat] };
    if (partner.bot) lockName(room, tm);
    push(room);
  });
  sock.on('tvote', ok => {
    if (seat < 0) return;
    if (!room || seat < 0) return;
    const tm = team(seat), p = room.tprop[tm];
    if (!p || room.tlock[tm]) return;
    if (!ok) room.tprop[tm] = null;
    else { if (!p.ok.includes(seat)) p.ok.push(seat); if (p.ok.length >= 2) lockName(room, tm); }
    push(room);
  });
  // a dupla que ganhou a rodada escolhe quem da dupla começa a próxima (com a rodada já aberta)
  sock.on('pick', s => {
    s = +s;
    if (!room || seat < 0 || !waiting(room)) return;
    const p = room.g.pick;
    if (team(seat) !== p.team || !(s >= 0 && s < 4) || team(s) !== p.team || !room.seats[s]) return;
    p.done = true; room.g.turn = s; room.g.start = s; room.starter = s;
    push(room); tick(room);
  });
  // jukebox: qualquer um da mesa adiciona e pula; só quem adicionou (ou o dono) remove da fila
  sock.on('jbadd', v => {
    if (!room || !v || !Array.isArray(v.items)) return;   // plateia também pode pôr música
    const j = room.jb, by = seat >= 0 ? room.seats[seat].name : ((room.specs.find(y => y.sid === sock.id) || {}).name || 'Plateia');
    for (const x of v.items.slice(0, 100)) {
      if (j.q.length >= 200) break;
      if (!x || typeof x.ref !== 'string') continue;
      let it = null;
      if (x.kind === 'yt' && YT_ID.test(x.ref)) it = { kind: 'yt', ref: x.ref, title: 'Carregando…' };
      else if (x.kind === 'audio' && x.ref.length <= 300 && AUDIO.test(x.ref)) it = { kind: 'audio', ref: x.ref, title: fileName(x.ref) };
      if (!it) continue;
      it.id = ++j.n; it.by = by; it.seat = seat; it.tok = tk;
      j.q.push(it); titleFor(room, it);
      if (!j.now) jbNext(room);
    }
    pushJb(room);
  });
  sock.on('jbskip', () => { if (room && seat >= 0) { jbNext(room); pushJb(room); } });
  sock.on('jbend', id => { if (room && room.jb.now && room.jb.now.id === id) { jbNext(room); pushJb(room); } }); // o 1º cliente que avisa avança; os outros são ignorados
  sock.on('jbdel', id => {
    if (!room) return;
    const k = room.jb.q.findIndex(it => it.id === id);
    if (k >= 0 && (room.jb.q[k].tok === tk || seat === 0)) { room.jb.q.splice(k, 1); pushJb(room); }
  });
  sock.on('next', () => {
    if (!room || seat < 0 || !room.g || !room.g.result) return;
    if (room.over && swapOn(room) && Date.now() - room.specAt < 20000) return sock.emit('erro', 'Aguardando o espectador escolher com quem jogar…');
    if (room.over && room.prep) { backToLobby(room); return push(room); }   // fim de partida: volta à preparação
    if (!room.seats.every(Boolean)) return sock.emit('erro', 'Tem vaga livre na mesa: coloque um bot ou espere alguém entrar.');
    room.swapped = false;
    if (room.bet) {
      const need = betNeed(room);
      if (need.length) return sock.emit('erro', 'Aguardando ' + need.map(x => x.name).join(', ') + ' aceitar a aposta de ' + room.bet + ' 💰.');
      const lack = room.seats.find(x => x && !x.bot && prof(x.token).coins < room.bet);
      if (lack) return sock.emit('erro', lack.name + ' não tem moedas para essa aposta. Diminua a aposta.');
    }
    if (room.over) { room.score = [0, 0]; room.over = false; room.starter = null; room.mult = 1; }
    deal(room); push(room); tick(room);
  });
  sock.on('bok', () => {   // aceita a aposta atual (vale até esse valor)
    const x = room && seat >= 0 && room.seats[seat];
    if (!x || x.bot) return;
    room.bok.set(x.token, Math.max(room.bok.get(x.token) || 0, room.bet)); push(room);
  });
  sock.on('bno', () => {   // recusa: a aposta volta ao maior valor que todos já aceitaram
    const x = room && seat > 0 && room.seats[seat];
    if (!x || !betNeed(room).includes(x)) return;
    room.bet = Math.min(room.bet, ...room.seats.filter(y => y && !y.bot).map(y => room.bok.get(y.token) || 0));
    room.seats.forEach(y => y && y.sid && io.to(y.sid).emit('erro', x.name + ' recusou a aposta. Valor atual: ' + (room.bet || 'sem aposta') + '.'));
    push(room);
  });
  const spx = () => room && seat < 0 && room.specs.find(y => y.sid === sock.id);
  sock.on('povset', i => {   // espectador escolhe de quem ver o jogo (pede permissão se ainda não tiver)
    i = +i; const x = spx(), p = x && room.seats[i];
    if (!p) return;
    const st = p.bot ? 'ok' : pkm(room, p.token).get(tk);
    if (st === 'ok') { x.pov = i; x.want = null; push(room); }
    else if (!p.bot && st !== 'wait') { pkm(room, p.token).set(tk, 'wait'); x.want = i; push(room); }
  });
  sock.on('povoff', () => { const x = spx(); if (x) { x.pov = null; x.want = null; push(room); } });
  sock.on('peekreq', i => {   // espectador pede pra ver a mão de um jogador
    i = +i; const r = room, p = r && r.seats[i];
    if (!r || seat >= 0 || !p || p.bot) return;
    const m = pkm(r, p.token); if (m.get(tk) === 'wait') return;
    m.set(tk, 'wait'); push(r);
  });
  sock.on('peekans', ({ tok, ok } = {}) => {   // o jogador permite, nega ou revoga
    if (!room || seat < 0 || !room.seats[seat]) return;
    const m = pkm(room, room.seats[seat].token);
    if (m.has(tok)) {
      m.set(tok, ok ? 'ok' : 'no');
      const sp = room.specs.find(y => y.token === tok);   // se ele tinha pedido este jogador, passa a ver o jogo dele
      if (sp && ok && sp.want === seat) { sp.pov = seat; sp.want = null; }
      push(room);
    }
  });
  sock.on('specpick', s => {   // espectador escolhe o parceiro; o parceiro dele sai da mesa e vai pra plateia
    s = +s; const r = room;
    if (!r || seat >= 0 || !swapOn(r) || r.specs[0].token !== tk || !(s >= 0 && s < 4) || !r.seats[s]) return;
    const out = (s + 2) % 4, old = r.seats[out], me = r.specs.shift();
    r.seats[out] = { name: me.name, token: me.token, sid: me.sid };
    const a = reg.get(me.sid); if (a) a(out);
    if (old && !old.bot) { r.specs.push({ name: old.name, token: old.token, sid: old.sid }); const b = reg.get(old.sid); if (b) b(-1); }
    r.tlock[out % 2] = false; r.tprop[out % 2] = null; r.swapped = true;
    push(r); pushJb(r);
  });
  sock.on('specskip', () => { if (room && seat < 0 && swapOn(room) && room.specs[0].token === tk) { room.swapped = true; push(room); } });
  sock.on('leave', () => {
    if (room && seat < 0) { const si = room.specs.findIndex(x => x.sid === sock.id); if (si >= 0) room.specs.splice(si, 1); const r0 = room; room = null; push(r0); return; }   // voltar ao menu: antes de começar libera a vaga; durante o jogo fica offline
    if (room && room.seats[seat]) {
      if (!room.g) { room.seats[seat] = null; if (!room.tlock[team(seat)]) room.tprop[team(seat)] = null; } else room.seats[seat].sid = null;
      const r = room; room = null; seat = -1; push(r); tick(r);
    }
  });
  sock.on('disconnect', () => {
    reg.delete(sock.id);
    if (room && seat < 0) { const si = room.specs.findIndex(x => x.sid === sock.id); if (si >= 0) { room.specs.splice(si, 1); push(room); } return; }
    if (room && room.seats[seat]) { room.seats[seat].sid = null; push(room); tick(room); } });
});

srv.listen(process.env.PORT || 3000, () => console.log('Domino Br em http://localhost:' + (process.env.PORT || 3000)));
