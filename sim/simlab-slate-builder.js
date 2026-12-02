/* SimLab slate builder (cloud, no desktop). Builds the app's nba/slate dataset from the simlab-feed repo
   (box scores + injury report + schedule) so pre-game projections refresh without the built-in browser.

   Usage:
     node sim/simlab-slate-builder.js --feed . --prev prev_slate.json [--date YYYY-MM-DD] --out slate.json
     (--js <dir> loads the project's simlab-backtest.js + simlab-patterns.js instead of the embedded copies below)

   Same rules as the desktop Gather (claude/nba/simlab/architecture.md):
   - Team inputs, mix, quarter splits, records, player lists and logs: recomputed from 2026-27 box scores.
   - Pattern values for tonight's games and players: computed with the real SimPatterns code;
     the fitted pattern models (team + player weights) and Layer 3 calibration (bt3) are carried over from
     the last desktop Gather, because they need the 2025-26 history that only lives in the browser.
   - Possessions are not in the box score: Basketball-Reference estimate, calibrated to nba.com (POSS_K below).
*/
'use strict';
const fs = require('fs'), path = require('path');

const SEASON = '2026-27';
/* Calibration vs nba.com (Dec 1, 2026, 28 teams with matching games through Nov 30):
   POSS_K: ratings within ±0.4 and pace within ±0.3 of nba.com, average error ~0.
   ORB_ADJ: nba.com's offensive rebound rate runs 4.2 points above OREB/(OREB+opp DREB) from box scores (±0.7). */
const POSS_K = 1.009, ORB_ADJ = 0.042;
const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100, r3 = v => Math.round(v * 1000) / 1000;
const mins = iso => { const m = /PT(\d+)M([\d.]+)S/.exec(iso || ''); return m ? +m[1] + +m[2] / 60 : 0; };
const q = s => /[",]/.test(s) ? '"' + String(s).replace(/"/g, '') + '"' : s;

function load(feed) {
  const dir = path.join(feed, 'data', 'box'), teamRows = [], playerRows = [], meta = {};
  for (const f of fs.readdirSync(dir).filter(f => /^002\d+\.json$/.test(f))) {
    const g = JSON.parse(fs.readFileSync(path.join(dir, f))).game;
    if (g.gameStatus !== 3) continue;
    const d = String(g.gameEt || g.gameTimeUTC).slice(0, 10);
    const sides = [['awayTeam', 'homeTeam', false], ['homeTeam', 'awayTeam', true]];
    /* Basketball-Reference possession estimate, averaged over both teams, times POSS_K (calibrated to nba.com) */
    const br = (t, o) => { const s = t.statistics, so = o.statistics, orbPct = s.reboundsOffensive / Math.max(1, s.reboundsOffensive + so.reboundsDefensive);
      return s.fieldGoalsAttempted + 0.4 * s.freeThrowsAttempted - 1.07 * orbPct * (s.fieldGoalsAttempted - s.fieldGoalsMade) + (s.turnoversTotal ?? s.turnovers); };
    const pA = POSS_K * (br(g.awayTeam, g.homeTeam) + br(g.homeTeam, g.awayTeam)) / 2, pH = pA, teamMin = mins(g.homeTeam.statistics.minutes) || 240;
    const pace = 48 * ((pA + pH) / 2) / (teamMin / 5);
    for (const [k, ok, home] of sides) {
      const t = g[k], o = g[ok], s = t.statistics, qs = [1, 2, 3, 4].map(p => (t.periods.find(x => x.period === p) || {}).score || 0);
      const mu = home ? t.teamTricode + ' vs. ' + o.teamTricode : t.teamTricode + ' @ ' + o.teamTricode;
      teamRows.push({ t: 'R', g: g.gameId, tm: t.teamTricode, s: SEASON, d, mu, poss: r2(home ? pH : pA), pace: r2(pace), pts: s.points,
        fg3m: s.threePointersMade, ftm: s.freeThrowsMade, orb: s.reboundsOffensive, q1: qs[0], q2: qs[1], q3: qs[2], q4: qs[3],
        /* extras for records (not used by prepare) */ fga: s.fieldGoalsAttempted, fgm: s.fieldGoalsMade, fg3a: s.threePointersAttempted,
        fta: s.freeThrowsAttempted, tov: s.turnoversTotal ?? s.turnovers, drbOpp: o.statistics.reboundsDefensive });
      for (const p of t.players || []) {
        const ps = p.statistics || {}, m = mins(ps.minutes);
        playerRows.push({ t: 'R', g: g.gameId, pid: String(p.personId), d, s: SEASON, name: p.name, tm: t.teamTricode, min: r2(m),
          pts: ps.points || 0, reb: ps.reboundsTotal || 0, ast: ps.assists || 0, fg3m: ps.threePointersMade || 0 });
        meta[p.personId] = p.name;
      }
    }
  }
  return { teamRows, playerRows };
}

function toCsv(rows, cols) { return [cols.join(','), ...rows.map(r => cols.map(c => q(r[c] ?? '')).join(','))].join('\n'); }

function slateFor(feed, date) {
  /* tonight's games: schedule file if the feed has it, else the injury report's game tags, else today's scoreboard */
  const sch = path.join(feed, 'data', 'schedule', 'upcoming.json');
  if (fs.existsSync(sch)) {
    const S = JSON.parse(fs.readFileSync(sch)), days = Object.keys(S.days || {}).sort().filter(d => d >= date);
    if (days.length) return { date: days[0], slate: S.days[days[0]].map(x => [x[0], x[1]]), src: 'schedule' };
  }
  const inj = JSON.parse(fs.readFileSync(path.join(feed, 'data', 'injuries', 'latest.json')));
  const tags = new Set([...(inj.rows || []).map(r => r[4]), ...(inj.not_submitted || []).map(r => r[1])].filter(Boolean));
  const days = [...new Set([...tags].map(t => t.slice(0, 10)))].sort().filter(d => d >= date);
  if (days.length) return { date: days[0], slate: [...tags].filter(t => t.startsWith(days[0])).map(t => t.slice(11).split('@')).sort(), src: 'injury report' };
  throw new Error('no upcoming games found for ' + date);
}

function main() {
  const feed = arg('feed'), jsDir = arg('js'), out = arg('out') || 'slate.json';
  globalThis.AUGMENT = process.argv.includes('--augment');
  const prev = arg('prev') && fs.existsSync(arg('prev')) ? JSON.parse(fs.readFileSync(arg('prev'))) : {};
  const P0 = typeof prev.json === 'string' ? JSON.parse(prev.json) : prev;
  if (jsDir) { require(path.resolve(jsDir, 'simlab-backtest.js')); require(path.resolve(jsDir, 'simlab-patterns.js')); }
  else { embedded(); }
  const { SimBacktest, SimPatterns } = globalThis;

  const { teamRows, playerRows } = load(feed);
  const TCOLS = ['t', 'g', 'tm', 's', 'd', 'mu', 'poss', 'pace', 'pts', 'fg3m', 'ftm', 'orb', 'q1', 'q2', 'q3', 'q4'];
  const PCOLS = ['t', 'g', 'pid', 'd', 's', 'name', 'tm', 'min', 'pts', 'reb', 'ast', 'fg3m'];
  const { games, P } = SimBacktest.prepare(toCsv(teamRows, TCOLS), toCsv(playerRows, PCOLS));
  const asof = games[games.length - 1].d;
  const today = arg('date') || new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const { date, slate, src } = slateFor(feed, today);
  const slateTeams = new Set(slate.flat());

  /* ---- team history (season to date) ---- */
  const extra = new Map(teamRows.map(r => [r.g + r.tm, r]));
  const H = {}; for (const gm of games) for (const r of [gm.A, gm.H]) (H[r.tm] = H[r.tm] || []).push(r);
  const all = Object.values(H).flat();
  const lg = { ortg: r1(100 * all.reduce((s, r) => s + r.pts, 0) / all.reduce((s, r) => s + r.poss, 0)), pace: Math.round(mean(all.map(r => r.pace))) };
  const teams = {}, mix = {}, qs = {}, rec = {};
  for (const [tm, h] of Object.entries(H)) {
    const S = k => h.reduce((s, r) => s + r[k], 0), X = h.map(r => extra.get(r.g + r.tm));
    teams[tm] = [h.length, r1(100 * S('pts') / S('poss')), r1(100 * h.reduce((s, r) => s + r.opp.pts, 0) / h.reduce((s, r) => s + r.opp.poss, 0)), r2(S('pace') / h.length), h[h.length - 1].d];
    mix[tm] = [r3(3 * S('fg3m') / S('pts')), r3(S('ftm') / S('pts')), r3(S('orb') / (S('orb') + X.reduce((s, x) => s + x.drbOpp, 0)) + ORB_ADJ)];
    const split = home => { const rr = h.filter(r => r.home === home), use = rr.length >= 2 ? rr : h; return [0, 1, 2, 3].map(i => [r1(mean(use.map(r => r.q[i]))), r1(mean(use.map(r => r.opp.q[i])))]); };
    qs[tm] = { h: split(true), r: split(false) };
    const W = r => r.pts > r.opp.pts, l10 = h.slice(-10);
    let streak = 0; for (let i = h.length - 1; i >= 0; i--) { if (i === h.length - 1) { streak = W(h[i]) ? 1 : -1; continue; } if (W(h[i]) === (streak > 0)) streak += streak > 0 ? 1 : -1; else break; }
    const c = (f, a = h) => a.filter(f).length;
    rec[tm] = [c(W), c(r => !W(r)), c(r => r.home && W(r)), c(r => r.home && !W(r)), c(r => !r.home && W(r)), c(r => !r.home && !W(r)), c(W, l10), c(r => !W(r), l10), streak,
      r1(mean(h.map(r => r.pts))), r1(mean(h.map(r => r.opp.pts))), teams[tm][1], teams[tm][2], r1(teams[tm][3]),
      r1(mean(X.map(x => 100 * (x.fgm + 0.5 * x.fg3m) / x.fga))), r1(mean(X.map((x, i) => 100 * x.tov / h[i].poss))), r1(mean(X.map(x => 100 * (x.orb / (x.orb + x.drbOpp) + ORB_ADJ)))),
      r1(mean(X.map(x => x.fg3m))), r1(100 * X.reduce((s, x) => s + x.fg3m, 0) / X.reduce((s, x) => s + x.fg3a, 0)), r1(mean(X.map(x => x.fta))),
      r1(mean(h.map(r => r.q[0] + r.q[1]))), r1(mean(h.map(r => r.pts - r.q[0] - r.q[1]))), r1(mean(h.map(r => r.pts + r.opp.pts)))];
  }

  /* ---- players: 12+ games, 16+ min over last 12, played in one of team's last 3, top 9 per team ----
     Dec 2 (Trey): also add players coming back from injury or newly traded, who the 12-game rule leaves out:
     1-11 games this season (any team), 16+ min on average, latest team = tonight's team, and either played in the
     team's last game or listed on tonight's injury report as Available / Probable / Questionable. Averages use
     their games this season (all teams). Up to 3 such players per team, on top of the 9 regulars. */
  const inj = JSON.parse(fs.readFileSync(path.join(feed, 'data', 'injuries', 'latest.json')));
  const nmz = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
  const injTonight = (inj.rows || []).filter(r => r[4] && r[4].startsWith(date) && slateTeams.has(r[0]) && !/^GLeague/.test(r[3] || ''));
  const injStatus = new Map(injTonight.map(r => [r[0] + '|' + nmz(r[1]), r[2]]));
  const PL = {}; for (const gm of games) for (const r of P.get(gm.g) || []) { if (r.min <= 0) continue; const side = r.tm === gm.A.tm ? gm.A : gm.H; (PL[r.pid] = PL[r.pid] || []).push({ ...r, home: side.home, opp: side.opp.tm }); }
  const pvPrev = new Map((P0.p || []).map(x => [String(x[0]), x[5]]));
  const row = (pid, L, tm, n) => { const l12 = L.slice(-12); return [+pid, L[0].name, tm, n, [r1(mean(l12.map(z => z.min))), r1(mean(l12.map(z => z.pts))), r1(mean(l12.map(z => z.reb))), r1(mean(l12.map(z => z.ast))), r1(mean(l12.map(z => z.tpm)))],
    pvPrev.get(pid) ?? null, l12.map(z => [+z.d.slice(5).replace('-', ''), z.opp, z.home ? 1 : 0, Math.round(z.min), z.pts, z.reb, z.ast, z.tpm])]; };
  function returners(tm, have) {
    const lastG = (H[tm] || []).slice(-1).map(r => r.g)[0], out = [];
    for (const [pid, L] of Object.entries(PL)) {
      if (have.has(String(pid)) || L[L.length - 1].tm !== tm) continue;
      const st = injStatus.get(tm + '|' + nmz(L[0].name)), S = L.filter(z => z.tm === tm);
      if (L.length >= 12 && S.length >= 12) continue;                      // regular path already decided
      if (st && /^(Out|Doubtful)$/.test(st)) continue;
      const back = (st && /^(Available|Probable|Questionable)$/.test(st)) || L[L.length - 1].g === lastG;
      if (!back || mean(L.slice(-12).map(z => z.min)) < 16) continue;
      out.push(row(pid, L, tm, L.length));
    }
    return out.sort((a, b) => b[4][0] - a[4][0]).slice(0, 3);
  }
  const p = [], added = [];
  for (const tm of slate.flat()) {
    const last3 = new Set((H[tm] || []).slice(-3).map(r => r.g)), cand = [];
    for (const [pid, L] of Object.entries(PL)) {
      if (L[L.length - 1].tm !== tm) continue;
      const S = L.filter(z => z.tm === tm), l12 = S.slice(-12);
      if (S.length < 12 || mean(l12.map(z => z.min)) < 16 || !S.some(z => last3.has(z.g))) continue;
      cand.push(row(pid, S, tm, S.length));
    }
    cand.sort((a, b) => b[4][0] - a[4][0]); const reg = cand.slice(0, 9);
    const ret = AUGMENT ? [] : returners(tm, new Set(reg.map(x => String(x[0]))));
    p.push(...reg, ...ret); added.push(...ret.map(x => x[1] + ' (' + tm + ', ' + x[3] + ' g)'));
  }
  if (AUGMENT) {                                                        // keep the desktop slate's players, only add returners
    p.length = 0; p.push(...(P0.p || []));
    const have = new Set(p.map(x => String(x[0])));
    for (const tm of slate.flat()) { const ret = returners(tm, have); p.push(...ret); added.push(...ret.map(x => x[1] + ' (' + tm + ', ' + x[3] + ' g)')); }
  }

  /* ---- outs from the official injury report (Out / Doubtful, tonight's games) ---- */
  const lastSeen = name => { for (const L of Object.values(PL)) if (L[0].name === name) return L[L.length - 1].d; return inj.asof; };
  const outs = (inj.rows || []).filter(r => r[4] && r[4].startsWith(date) && slateTeams.has(r[0]) && /^(Out|Doubtful)$/.test(r[2]) && !/^GLeague/.test(r[3]))
    .map(r => [r[0], r[1], lastSeen(r[1])]);

  /* ---- pattern values for tonight, real SimPatterns code, carried-over fitted models ---- */
  let pat = P0.pat || null;
  if (pat && pat.team) {
    const pteam = {}; for (const [pid, L] of Object.entries(PL)) pteam[pid] = L[L.length - 1].tm;
    const ids = p.map(x => String(x[0])), G2 = [...games], R2 = [], P2 = new Map(P);
    slate.forEach(([a, h], i) => { const g = 'SLATE-' + i, A = { s: SEASON, g, d: date, tm: a, home: false, poss: 100, pace: 100, pts: 0, fg3m: 0, ftm: 0, orb: 0, q: [0, 0, 0, 0] }, Hh = { ...A, tm: h, home: true }; A.opp = Hh; Hh.opp = A;
      G2.push({ g, s: SEASON, d: date, A, H: Hh }); R2.push({ g, win: .5, seg: { total: [0] }, act: { total: 0 } });
      P2.set(g, ids.filter(x => pteam[x] === a || pteam[x] === h).map(pid => ({ g, d: date, s: SEASON, pid, name: '', tm: pteam[pid], min: 1, pts: 0, reb: 0, ast: 0, tpm: 0 }))); });
    const T = SimPatterns.teamFeatures(G2, R2), PF = SimPatterns.playerFeatures(G2, P2), idx = pat.team.idx || [];
    pat = { ...pat, asof: date,
      games: T.filter(r => r.g.startsWith('SLATE')).map(r => [r.A, r.H, idx.map(j => +r.x[j].toFixed(3))]),
      players: Object.fromEntries(PF.filter(r => r.g.startsWith('SLATE')).map(r => [r.pid, r.x.map(v => +v.toFixed(3))])) };
  }
  const keep = new Set(p.map(x => String(x[0])));
  const pq = P0.pq ? { ...P0.pq, p: Object.fromEntries(Object.entries(P0.pq.p || {}).filter(([k]) => keep.has(k))) } : undefined;
  const zones = P0.zones ? { test: P0.zones.test, games: [] } : undefined;
  const recCols = ['w', 'l', 'hw', 'hl', 'rw', 'rl', 'l10w', 'l10l', 'streak', 'ppg', 'oppg', 'ortg', 'drtg', 'pace', 'efg', 'tov', 'orb', 'fg3m', 'fg3pct', 'fta', 'h1', 'h2', 'gameTotal'];

  const ds = { asof, lg, slate, teams, mix, qs, out: outs, p, bt3: P0.bt3, pat, zones, pq, rec: { asof, cols: recCols, t: rec },
    via: { by: 'cloud feed', date, slateFrom: src, injuries: inj.report, carried: 'bt3, pattern models, pq from desktop Gather ' + (P0.asof || 'n/a'), poss: 'Basketball-Reference estimate x1.009 (calibrated to nba.com)' } };
  const dsOut = AUGMENT ? { ...P0, p, aug: { by: 'cloud bridge', at: new Date().toISOString(), added, injuries: inj.report } } : ds;
  const json = JSON.stringify(dsOut);
  const checksum = require('crypto').createHash('sha256').update(json).digest('hex');
  fs.writeFileSync(out, JSON.stringify({ json, at: new Date().toISOString(), asof: AUGMENT ? (P0.asof || asof) : asof, checksum }));
  console.log(JSON.stringify({ out, date, asof, games: slate.length, slateFrom: src, players: p.length, added, augment: AUGMENT, outs: outs.length, patGames: pat ? pat.games.length : 0, bytes: json.length, checksum }));
}
function embedded() {
/* --- embedded: prepare() from claude/simlab-backtest.js (engine-v2.4 era, Nov 30 2026) --- */
(function(G){
'use strict';
function csv(text){const L=text.trim().split('\n'),h=L[0].split(','),out=[];
  for(let i=1;i<L.length;i++){const c=[];let cur='',q=false;for(const ch of L[i]){if(ch==='"'){q=!q;continue}if(ch===','&&!q){c.push(cur);cur='';continue}cur+=ch}c.push(cur);const o={};h.forEach((k,j)=>o[k]=c[j]);out.push(o)}return out}
const N_=v=>+v||0;
function prepare(teamCsv,playerCsv){
  const seen=new Set(),T=[];for(const r of csv(teamCsv)){if(r.t!=='R')continue;const k=r.g+r.tm;if(seen.has(k))continue;seen.add(k);
    T.push({s:r.s,g:r.g,d:r.d,tm:r.tm,home:r.mu.includes('vs.'),poss:N_(r.poss),pace:N_(r.pace),pts:N_(r.pts),fg3m:N_(r.fg3m),ftm:N_(r.ftm),orb:N_(r.orb),q:[N_(r.q1),N_(r.q2),N_(r.q3),N_(r.q4)]})}
  const byG=new Map();for(const r of T){if(!byG.has(r.g))byG.set(r.g,[]);byG.get(r.g).push(r)}
  const games=[];for(const [g,rs] of byG){if(rs.length!==2)continue;const A=rs.find(r=>!r.home),H=rs.find(r=>r.home);if(!A||!H)continue;A.opp=H;H.opp=A;games.push({g,s:A.s,d:A.d,A,H})}
  games.sort((a,b)=>a.d<b.d?-1:a.d>b.d?1:a.g<b.g?-1:1);
  const pseen=new Set(),P=new Map();for(const r of csv(playerCsv)){if(r.t!=='R')continue;const k=r.g+'|'+r.pid;if(pseen.has(k))continue;pseen.add(k);
    const row={g:r.g,d:r.d,s:r.s,pid:r.pid,name:r.name,tm:r.tm,min:N_(r.min),pts:N_(r.pts),reb:N_(r.reb),ast:N_(r.ast),tpm:N_(r.fg3m)};if(!P.has(r.g))P.set(r.g,[]);P.get(r.g).push(row)}
  return{games,P}}
G.SimBacktest={prepare};
})(typeof window!=='undefined'?window:globalThis);

/* --- embedded: teamFeatures/side/playerFeatures from claude/simlab-patterns.js (Nov 30 2026) --- */
(function(G){
'use strict';
const DIV={BOS:'A',BKN:'A',NYK:'A',PHI:'A',TOR:'A',CHI:'C',CLE:'C',DET:'C',IND:'C',MIL:'C',ATL:'S',CHA:'S',MIA:'S',ORL:'S',WAS:'S',
  DEN:'N',MIN:'N',OKC:'N',POR:'N',UTA:'N',GSW:'P',LAC:'P',LAL:'P',PHX:'P',SAC:'P',DAL:'W',HOU:'W',MEM:'W',NOP:'W',SAS:'W'};
const CONF=d=>'ACS'.includes(d)?'E':'W';
const mean=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:0;
const days=(a,b)=>(Date.parse(b)-Date.parse(a))/864e5;
function teamFeatures(games,recs){const byG=new Map(recs.map(r=>[r.g,r])),H={},pair={},out=[];
  const tot=r=>r.pts+r.opp.pts;
  for(const gm of games){const s=gm.s,hk=t=>(H[s]=H[s]||{})[t]=(H[s][t]||[]);
    const fA=side(hk(gm.A.tm),gm.A,gm.d,false),fH=side(hk(gm.H.tm),gm.H,gm.d,true),pk=[gm.A.tm,gm.H.tm].sort().join('-'),prior=pair[pk]||[];
    const r=byG.get(gm.g);
    if(r&&fA&&fH){const lgTot=mean(Object.values(H[s]).flat().map(tot));
      const x=[fA.b2b+fH.b2b,fA.rest3+fH.rest3,fA.paceForm+fH.paceForm,fA.offForm+fH.offForm+fA.defForm+fH.defForm,
        prior.length?mean(prior.slice(-4)):0,DIV[gm.A.tm]===DIV[gm.H.tm]?1:0,CONF(DIV[gm.A.tm])===CONF(DIV[gm.H.tm])?1:0,
        Math.abs(r.win-.5),Math.max(0,20-Math.min(fA.gp,fH.gp))/20,fA.trip,fA.otPrev+fH.otPrev,fA.streak+fH.streak,
        r.seg.total[0]-lgTot,fA.venueDev+fH.venueDev,fA.games5+fH.games5];
      out.push({g:gm.g,s,d:gm.d,A:gm.A.tm,H:gm.H.tm,x,y:r.act.total-r.seg.total[0],y0shift:0,med:r.seg.total[0]})}
    const expT=(mean(hk(gm.A.tm).map(tot))+mean(hk(gm.H.tm).map(tot)))/2;
    if(hk(gm.A.tm).length>=3&&hk(gm.H.tm).length>=3)(pair[pk]=pair[pk]||[]).push(tot(gm.A)-expT);
    hk(gm.A.tm).push(gm.A);hk(gm.H.tm).push(gm.H)}
  return out}
function side(h,row,d,home){if(h.length<8)return null;const last=h[h.length-1],rest=days(last.d,d),n=h.length,S=k=>mean(h.map(r=>r[k]));
  const ortg=r=>100*r.pts/r.poss,drtg=r=>100*r.opp.pts/r.opp.poss,l10=h.slice(-10),l5=h.slice(-5);
  let trip=0;if(!home)for(let i=n-1;i>=0&&!h[i].home;i--)trip++;
  let streak=0;const w=r=>r.pts>r.opp.pts;for(let i=n-1;i>=0;i--){if(i===n-1){streak=w(h[i])?1:-1;continue}if(w(h[i])===(streak>0))streak+=streak>0?1:-1;else break}
  const ven=h.filter(r=>r.home===home),tot=r=>r.pts+r.opp.pts;
  return{gp:n,b2b:rest<=1?1:0,rest3:rest>=3?1:0,paceForm:mean(l5.map(r=>r.pace))-S('pace'),offForm:mean(l10.map(ortg))-mean(h.map(ortg)),defForm:mean(l10.map(drtg))-mean(h.map(drtg)),
    trip:Math.min(trip,5),otPrev:last.pts>last.q.reduce((a,b)=>a+b,0)?1:0,streak:Math.max(-6,Math.min(6,streak)),
    venueDev:ven.length>=3?mean(ven.map(tot))-mean(h.map(tot)):0,games5:h.filter(r=>days(r.d,d)<=5).length}}
function playerFeatures(games,P){const hist={},teamH={},roster={},out=[];
  for(const gm of games){const rows=P.get(gm.g)||[];const s=gm.s;teamH[s]=teamH[s]||{};roster[s]=roster[s]||{};
    const played=new Set(rows.filter(r=>r.min>0).map(r=>r.pid));
    for(const side of [gm.A,gm.H]){const opp=side.opp,th=teamH[s][side.tm]||[],oh=teamH[s][opp.tm]||[];if(th.length<5||oh.length<5)continue;
      const all=Object.values(teamH[s]).flat(),lgD=100*all.reduce((a,r)=>a+r.opp.pts,0)/all.reduce((a,r)=>a+r.opp.poss,0),oD=100*oh.reduce((a,r)=>a+r.opp.pts,0)/oh.reduce((a,r)=>a+r.opp.poss,0);
      const tPace=mean(th.map(r=>r.pace)),oPace=mean(oh.map(r=>r.pace)),rest=days(th[th.length-1].d,gm.d),tPts=mean(th.map(r=>r.pts)),lastG=th[th.length-1].g;
      let outPts=0;for(const [pid,a] of Object.entries(roster[s][side.tm]||{})){if(a.n>=5&&!played.has(pid)&&a.lastG===lastG&&a.min/a.n>=20)outPts+=a.pts/a.n}
      for(const r of rows){if(r.tm!==side.tm||r.min<=0)continue;const L=hist[r.pid]||[],S=L.filter(z=>z.s===s&&z.tm===side.tm);if(S.length<5)continue;
        const B=mean(S.map(z=>z.pts)),l12=mean(S.slice(-12).map(z=>z.pts)),mins=mean(S.map(z=>z.min)),ppm=B/Math.max(1,mins);
        const hv=S.filter(z=>z.home===side.home),venue=hv.length>=3?mean(hv.map(z=>z.pts))-B:0;
        const vs=L.filter(z=>z.opp===opp.tm).slice(-4),vsDev=vs.length?mean(vs.map(z=>z.pts-z.base)):0;
        const x=[mean(S.slice(-5).map(z=>z.pts))-B,(mean(S.slice(-3).map(z=>z.min))-mins)*ppm,rest<=1?1:0,rest>=3?1:0,venue,vsDev,(oD-lgD)*B/100,outPts*B/Math.max(1,tPts),((tPace+oPace)/2-tPace)/tPace*B,S.length<15?1:0];
        out.push({g:gm.g,s,d:gm.d,pid:r.pid,name:r.name,x,y:r.pts-B,B,l12,act:r.pts})}}
    for(const side of [gm.A,gm.H]){(teamH[s][side.tm]=teamH[s][side.tm]||[]).push(side)}
    for(const r of rows){if(r.min<=0)continue;const L=hist[r.pid]=hist[r.pid]||[],S=L.filter(z=>z.s===s&&z.tm===r.tm);const side=r.tm===gm.A.tm?gm.A:gm.H;
      L.push({s,tm:r.tm,pts:r.pts,min:r.min,home:side.home,opp:side.opp.tm,base:S.length?mean(S.map(z=>z.pts)):r.pts});
      const R=roster[s][r.tm]=roster[s][r.tm]||{},a=R[r.pid]=R[r.pid]||{n:0,pts:0,min:0,lastG:null};a.n++;a.pts+=r.pts;a.min+=r.min;a.lastG=gm.g}}
  return out}
G.SimPatterns={teamFeatures,playerFeatures,DIV};
})(typeof window!=='undefined'?window:globalThis);

}
main();
