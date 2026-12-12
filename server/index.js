import express from 'express';
import { createServer } from 'node:http';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { get, all, run, tx } from './db.js';
import * as L from './league.js';
import * as D from './draft.js';
import { importSeason, currentSeason } from './importer.js';
import { playersFor, roundsWithNow, teamState, invalidate, hasData, seasonsAvailable, ROUND_NAMES } from './nfl.js';
import { SCORING_LABELS } from './scoring.js';
import { getMeta } from './db.js';

const { fail } = L;
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  next();
});

// ---------- auth ----------
const hash = (pw, salt = randomBytes(16)) => `${salt.toString('hex')}:${scryptSync(pw, salt, 64).toString('hex')}`;
const verify = (pw, stored) => {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  return a.length === b.length && timingSafeEqual(a, b);
};
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((c) => c[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const userFromReq = (req) => {
  const t = cookies(req).sid;
  return t ? get('SELECT u.id,u.username,u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t) : null;
};
function startSession(req, res, userId) {
  const token = randomBytes(32).toString('hex');
  run('INSERT INTO sessions(token,user_id,created) VALUES(?,?,?)', token, userId, Date.now());
  const secure = req.secure || process.env.COOKIE_SECURE === '1';
  res.set('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${secure ? '; Secure' : ''}`);
}
const attempts = new Map();
function throttle(req) {
  const k = req.ip, now = Date.now();
  const a = (attempts.get(k) || []).filter((t) => now - t < 60000);
  if (a.length >= 15) fail(429, 'Too many attempts — wait a minute and try again');
  a.push(now); attempts.set(k, a);
}

const h = (fn) => async (req, res) => {
  try {
    req.user = userFromReq(req);
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (e) {
    if (!(e instanceof L.HttpError)) console.error(e);
    res.status(e.status || 500).json({ error: e instanceof L.HttpError ? e.message : 'Server error' });
  }
};
const needUser = (req) => req.user || fail(401, 'Please log in');
const needAdmin = (req) => { needUser(req); if (!req.user.is_admin) fail(403, 'Admins only'); };
function ctxOf(req) {
  needUser(req);
  const league = L.getLeague(Number(req.params.id));
  const team = L.myTeam(league, req.user);
  if (!team && !req.user.is_admin) fail(403, 'You are not in this league');
  req.league = league; req.team = team;
  return L.ctxFor(league);
}
const needCommish = (req) => { if (req.league.commish_id !== req.user.id) fail(403, 'Commissioner only'); };
const str = (v, max, what) => { v = String(v ?? '').trim(); if (!v) fail(400, `${what} is required`); if (v.length > max) fail(400, `${what} is too long`); return v; };

app.post('/api/register', h((req, res) => {
  throttle(req);
  const username = String(req.body.username || '').trim(), pw = String(req.body.password || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) fail(400, 'Username: 3-20 letters, numbers or underscores');
  if (pw.length < 6) fail(400, 'Password must be at least 6 characters');
  if (get('SELECT 1 x FROM users WHERE username=?', username)) fail(400, 'That username is taken');
  const first = !get('SELECT 1 x FROM users LIMIT 1');
  const admins = (process.env.ADMIN_USERS || '').toLowerCase().split(',').map((s) => s.trim());
  const id = run('INSERT INTO users(username,pw,is_admin,created) VALUES(?,?,?,?)', username, hash(pw), first || admins.includes(username.toLowerCase()) ? 1 : 0, Date.now()).lastInsertRowid;
  startSession(req, res, Number(id));
  return { ok: true };
}));
app.post('/api/login', h((req, res) => {
  throttle(req);
  const u = get('SELECT * FROM users WHERE username=?', String(req.body.username || '').trim());
  if (!u || !verify(String(req.body.password || ''), u.pw)) fail(400, 'Wrong username or password');
  startSession(req, res, u.id);
  return { ok: true };
}));
app.post('/api/logout', h((req, res) => {
  const t = cookies(req).sid; if (t) run('DELETE FROM sessions WHERE token=?', t);
  res.set('Set-Cookie', 'sid=; Path=/; Max-Age=0'); return { ok: true };
}));
app.get('/api/me', h((req) => ({
  user: req.user ? { id: req.user.id, username: req.user.username, is_admin: !!req.user.is_admin } : null,
  seasons: seasonsAvailable().map((s) => ({ season: s, replay: s < currentSeason() })), current: currentSeason(),
})));

// ---------- leagues ----------
const leagueRow = (l) => ({ id: l.id, name: l.name, season: l.season, status: l.status, sim: !!l.sim });
app.get('/api/leagues', h((req) => {
  needUser(req);
  return all('SELECT l.*, t.name AS team_name, (SELECT COUNT(*) FROM teams WHERE league_id=l.id) AS n FROM leagues l JOIN teams t ON t.league_id=l.id WHERE t.user_id=? ORDER BY l.id DESC', req.user.id)
    .map((l) => ({ ...leagueRow(l), team_name: l.team_name, teams: l.n, commish: l.commish_id === req.user.id }));
}));

const newCode = () => { for (;;) { const c = randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); if (!get('SELECT 1 x FROM leagues WHERE code=?', c)) return c; } };
app.post('/api/leagues', h((req) => {
  needUser(req);
  const name = str(req.body.name, 40, 'League name'), teamName = str(req.body.team_name || req.user.username + "'s team", 30, 'Team name');
  const season = Number(req.body.season);
  if (!hasData(season)) fail(400, 'No NFL data for that season yet — ask an admin to import it');
  const settings = L.sanitizeSettings(req.body.settings || {}, L.DEFAULT_SETTINGS);
  return tx(() => {
    const id = Number(run('INSERT INTO leagues(name,season,commish_id,code,status,settings,sim,created) VALUES(?,?,?,?,?,?,?,?)', name, season, req.user.id, newCode(), 'setup', JSON.stringify(settings), season < currentSeason() ? 1 : 0, Date.now()).lastInsertRowid);
    run('INSERT INTO teams(league_id,user_id,name,joined) VALUES(?,?,?,?)', id, req.user.id, teamName, Date.now());
    D.ensureDraft(id);
    return { id };
  });
}));
app.post('/api/leagues/join', h((req) => {
  needUser(req);
  const l = get('SELECT * FROM leagues WHERE code=?', String(req.body.code || '').trim().toUpperCase());
  if (!l) fail(404, 'No league with that invite code');
  if (get('SELECT 1 x FROM teams WHERE league_id=? AND user_id=?', l.id, req.user.id)) return { id: l.id };
  if (l.status !== 'setup') fail(400, 'That league has already started its draft');
  const s = L.parseSettings(l);
  if (get('SELECT COUNT(*) c FROM teams WHERE league_id=?', l.id).c >= s.max_teams) fail(400, 'That league is full');
  run('INSERT INTO teams(league_id,user_id,name,joined) VALUES(?,?,?,?)', l.id, req.user.id, str(req.body.team_name || req.user.username + "'s team", 30, 'Team name'), Date.now());
  L.notify(l.id, 'league');
  return { id: l.id };
}));

app.get('/api/leagues/:id', h((req) => {
  const ctx = ctxOf(req); const { league, team } = req;
  const teams = all('SELECT t.id,t.name,t.slot,t.faab,t.autopick,t.user_id,u.username FROM teams t JOIN users u ON u.id=t.user_id WHERE t.league_id=? ORDER BY COALESCE(t.slot,999), t.id', league.id);
  return {
    league: { ...leagueRow(league), code: league.code, commish_id: league.commish_id, sim_now: league.sim_now, settings: ctx.settings },
    me: team ? { team_id: team.id, user_id: req.user.id, commish: league.commish_id === req.user.id } : { team_id: null, user_id: req.user.id, commish: false },
    teams,
    rounds: ctx.rounds.map((r) => ({ round: r.round, name: r.name, known: r.known, first: r.first, last: r.last, started: r.started, final: r.final, games: r.games.map((g) => ({ id: g.game_id, home: g.home, away: g.away, kickoff: g.kickoff, hs: g.home_score, as: g.away_score })) })),
    slots: ctx.slots, rosterSize: L.rosterSize(ctx.settings), waiver: L.waiverInfo(ctx), now: ctx.now, serverNow: Date.now(),
    replay: league.season < currentSeason(), scoringLabels: SCORING_LABELS,
  };
}));

app.put('/api/leagues/:id/settings', h((req) => {
  ctxOf(req); needCommish(req);
  const { league } = req, body = req.body || {};
  if (league.status === 'complete') fail(400, 'League is complete');
  const cur = L.parseSettings(league);
  const next = L.sanitizeSettings(body.settings || {}, cur);
  if (league.status !== 'setup') { // structure is frozen once the draft starts
    next.roster = cur.roster; next.limits = cur.limits; next.max_teams = cur.max_teams; next.pick_secs = body.settings?.pick_secs != null ? next.pick_secs : cur.pick_secs; next.faab_budget = cur.faab_budget;
  }
  run('UPDATE leagues SET settings=?, name=? WHERE id=?', JSON.stringify(next), body.name ? str(body.name, 40, 'League name') : league.name, league.id);
  L.notify(league.id); return { ok: true };
}));
app.put('/api/leagues/:id/team', h((req) => {
  ctxOf(req); if (!req.team) fail(403, 'No team');
  run('UPDATE teams SET name=? WHERE id=?', str(req.body.name, 30, 'Team name'), req.team.id); L.notify(req.league.id); return { ok: true };
}));
app.delete('/api/leagues/:id/teams/:tid', h((req) => {
  ctxOf(req); needCommish(req);
  if (req.league.status !== 'setup') fail(400, 'Can only remove teams before the draft');
  const t = get('SELECT * FROM teams WHERE id=? AND league_id=?', Number(req.params.tid), req.league.id);
  if (!t) fail(404, 'No such team'); if (t.user_id === req.user.id) fail(400, "You can't remove yourself");
  run('DELETE FROM teams WHERE id=?', t.id); L.notify(req.league.id); return { ok: true };
}));
app.post('/api/leagues/:id/sim', h((req) => {
  ctxOf(req); needCommish(req);
  if (!req.league.sim) fail(400, 'Only replay leagues (past seasons) have a simulated clock');
  const now = req.body.now == null ? null : Number(req.body.now);
  run('UPDATE leagues SET sim_now=? WHERE id=?', now, req.league.id);
  const lg = L.getLeague(req.league.id);
  L.processDue(lg); L.finalizeRounds(lg); L.notify(req.league.id); return { ok: true };
}));

// ---------- players / teams ----------
app.get('/api/leagues/:id/pool', h((req) => {
  const ctx = ctxOf(req);
  const owner = new Map(all('SELECT player_id, team_id FROM roster WHERE league_id=?', req.league.id).map((r) => [r.player_id, r.team_id]));
  return ctx.P.list.map((p) => {
    const rounds = [1, 2, 3, 4].map((r) => L.playerRound(ctx, p, r));
    const st = teamState(ctx.season, ctx.rounds, p.team);
    return { id: p.id, name: p.name, pos: p.pos, team: p.team, rank: p.rank, proj: p.proj, headshot: p.headshot, owner: owner.get(p.id) ?? null, state: st.status, bye: !!ctx.P.teams.get(p.team)?.bye,
      r: rounds.map((x) => ({ plays: x.plays, opp: x.game?.opp ?? null, pts: x.pts, locked: x.locked })), total: Math.round(rounds.reduce((a, x) => a + x.pts, 0) * 100) / 100 };
  });
}));
app.get('/api/leagues/:id/teams/:tid', h((req) => {
  const ctx = ctxOf(req);
  const team = get('SELECT t.*, u.username FROM teams t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.league_id=?', Number(req.params.tid), req.league.id) || fail(404, 'No such team');
  const d = L.teamDetail(ctx, team);
  return {
    team: { id: team.id, name: team.name, username: team.username, faab: team.faab },
    total: d.total, alive: d.alive,
    players: d.players.map((p) => ({ id: p.id, name: p.name, pos: p.pos, team: p.team, proj: p.proj, headshot: p.headshot, state: teamState(ctx.season, ctx.rounds, p.team).status })),
    rounds: d.rounds.map((r) => ({ round: r.round, name: r.name, total: r.total, benchPts: r.benchPts, final: r.final, starters: r.starters, info: r.info })),
  };
}));
app.put('/api/leagues/:id/lineup', h((req) => {
  const ctx = ctxOf(req); if (!req.team) fail(403, 'No team');
  if (!['active', 'complete'].includes(req.league.status)) fail(400, 'Lineups open after the draft');
  L.saveLineup(ctx, req.team, Number(req.body.round), req.body.slots || {});
  L.notify(req.league.id); return { ok: true };
}));
app.get('/api/leagues/:id/standings', h((req) => { const ctx = ctxOf(req); return L.standings(ctx); }));

// ---------- draft ----------
app.get('/api/leagues/:id/draft', h((req) => { ctxOf(req); return D.draftState(req.league, req.team); }));
const draftCommish = (fn) => h((req) => { ctxOf(req); needCommish(req); fn(req.league, req); return { ok: true }; });
app.post('/api/leagues/:id/draft/start', draftCommish((l) => D.startDraft(l)));
app.post('/api/leagues/:id/draft/pause', draftCommish((l) => D.pauseDraft(l)));
app.post('/api/leagues/:id/draft/resume', draftCommish((l) => D.resumeDraft(l)));
app.post('/api/leagues/:id/draft/randomize', draftCommish((l) => D.randomizeOrder(l)));
app.post('/api/leagues/:id/draft/order', draftCommish((l, req) => D.setOrder(l, (req.body.order || []).map(Number))));
app.post('/api/leagues/:id/draft/pick', h((req) => { ctxOf(req); if (!req.team) fail(403, 'No team'); D.makePick(req.league, req.team, String(req.body.player_id)); return { ok: true }; }));
app.post('/api/leagues/:id/draft/autopick', h((req) => { ctxOf(req); if (!req.team) fail(403, 'No team'); D.setAutopick(req.league, req.team, !!req.body.on); return { ok: true }; }));
app.put('/api/leagues/:id/draft/queue', h((req) => {
  ctxOf(req); if (!req.team) fail(403, 'No team');
  const P = playersFor(req.league.season);
  const ids = [...new Set((req.body.ids || []).map(String))].filter((i) => P.byId.get(i)?.inPlayoffs).slice(0, 100);
  tx(() => { run('DELETE FROM queue WHERE team_id=?', req.team.id); ids.forEach((id, i) => run('INSERT INTO queue(team_id,player_id,pos) VALUES(?,?,?)', req.team.id, id, i)); });
  return { ok: true };
}));

// ---------- chat ----------
app.get('/api/leagues/:id/chat', h((req) => { ctxOf(req); return all('SELECT id,name,text,ts FROM chat WHERE league_id=? ORDER BY id DESC LIMIT 100', req.league.id).reverse(); }));
app.post('/api/leagues/:id/chat', h((req) => {
  ctxOf(req); if (!req.team) fail(403, 'No team');
  run('INSERT INTO chat(league_id,user_id,name,text,ts) VALUES(?,?,?,?,?)', req.league.id, req.user.id, req.team.name, str(req.body.text, 300, 'Message'), Date.now());
  L.notify(req.league.id, 'chat'); return { ok: true };
}));

// ---------- waivers / transactions ----------
app.get('/api/leagues/:id/waivers', h((req) => {
  const ctx = ctxOf(req);
  return {
    info: L.waiverInfo(ctx),
    claims: req.team ? all('SELECT * FROM claims WHERE team_id=? ORDER BY id DESC LIMIT 50', req.team.id) : [],
    txns: all('SELECT * FROM txns WHERE league_id=? ORDER BY id DESC LIMIT 100', req.league.id),
  };
}));
app.post('/api/leagues/:id/waivers', h((req) => { const ctx = ctxOf(req); if (!req.team) fail(403, 'No team'); L.createClaim(ctx, req.team, req.body); L.notify(req.league.id, 'waiver'); return { ok: true }; }));
app.delete('/api/leagues/:id/waivers/:cid', h((req) => {
  ctxOf(req); if (!req.team) fail(403, 'No team');
  run("DELETE FROM claims WHERE id=? AND team_id=? AND status='pending'", Number(req.params.cid), req.team.id); return { ok: true };
}));
app.post('/api/leagues/:id/pickup', h((req) => { const ctx = ctxOf(req); if (!req.team) fail(403, 'No team'); L.freeAgentPickup(ctx, req.team, req.body); L.notify(req.league.id); return { ok: true }; }));
app.post('/api/leagues/:id/waivers/process', h((req) => {
  const ctx = ctxOf(req); needCommish(req);
  const w = L.waiverInfo(ctx); if (!w.open) fail(400, 'No waiver round is open');
  L.processWaivers(req.league, w.round); return { ok: true };
}));

// ---------- mock drafts (practice, nothing is saved) ----------
app.get('/api/mock/pool', h((req) => {
  needUser(req);
  const season = Number(req.query.season);
  if (!hasData(season)) fail(400, 'No data for that season yet');
  return L.mockPool(season);
}));
app.post('/api/mock/score', h((req) => {
  needUser(req);
  const season = Number(req.body.season), rosters = req.body.rosters;
  if (!hasData(season) || !Array.isArray(rosters) || rosters.length > 32 || rosters.some((r) => !Array.isArray(r) || r.length > 40)) fail(400, 'Bad request');
  return L.scoreRosters(season, rosters.map((r) => r.map(String)));
}));

// ---------- trades ----------
app.get('/api/leagues/:id/trades', h((req) => { const ctx = ctxOf(req); return L.listTrades(ctx); }));
app.post('/api/leagues/:id/trades', h((req) => {
  const ctx = ctxOf(req); if (!req.team) fail(403, 'No team');
  const b = req.body || {};
  L.proposeTrade(ctx, req.team, b.to_team, Array.isArray(b.give) ? b.give : [], Array.isArray(b.get) ? b.get : [], b.message);
  return { ok: true };
}));
app.post('/api/leagues/:id/trades/:tid/:action', h((req) => { const ctx = ctxOf(req); if (!req.team) fail(403, 'No team'); L.respondTrade(ctx, req.team, req.params.tid, req.params.action); return { ok: true }; }));

// ---------- admin ----------
app.get('/api/admin/status', h((req) => {
  needAdmin(req);
  const seasons = [...new Set([currentSeason(), currentSeason() - 1, ...seasonsAvailable()])].sort((a, b) => b - a);
  return {
    seasons: seasons.map((s) => ({ season: s, replay: s < currentSeason(), meta: JSON.parse(getMeta(`import:${s}`) || 'null'),
      teams: all('SELECT abbr,in_playoffs,bye FROM nfl_teams WHERE season=? ORDER BY abbr', s) })),
  };
}));
app.post('/api/admin/import', h(async (req) => {
  needAdmin(req);
  const season = Number(req.body.season); if (!(season >= 2018 && season <= currentSeason())) fail(400, 'Bad season');
  const logs = [];
  try { const r = await importSeason(season, { refresh: true, log: (m) => logs.push(m) }); invalidate(season); return { ok: true, ...r, logs }; }
  catch (e) { console.error(e); fail(502, 'Import failed: ' + e.message); }
}));
app.post('/api/admin/playoff-teams', h((req) => {
  needAdmin(req);
  const season = Number(req.body.season);
  tx(() => { for (const t of req.body.teams || []) run('UPDATE nfl_teams SET in_playoffs=?, bye=? WHERE season=? AND abbr=?', t.in_playoffs ? 1 : 0, t.in_playoffs && t.bye ? 1 : 0, season, String(t.abbr)); });
  invalidate(season); return { ok: true };
}));

app.use(express.static(new URL('../public/', import.meta.url).pathname, { maxAge: 0, etag: true }));

// ---------- websocket ----------
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const rooms = new Map();
server.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    const user = userFromReq(req), lid = Number(url.searchParams.get('league'));
    if (!user || !get('SELECT 1 x FROM teams WHERE league_id=? AND user_id=?', lid, user.id)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!rooms.has(lid)) rooms.set(lid, new Set());
      rooms.get(lid).add(ws);
      ws.on('close', () => rooms.get(lid)?.delete(ws));
      ws.on('error', () => {});
    });
  } catch { socket.destroy(); }
});
L.bus.on('event', ({ leagueId, type }) => {
  const msg = JSON.stringify({ type, now: Date.now() });
  for (const ws of rooms.get(leagueId) || []) if (ws.readyState === 1) ws.send(msg);
});

// ---------- background work ----------
let busy = false;
setInterval(() => { try { D.tickDrafts(); } catch (e) { console.error(e); } }, 250);
setInterval(() => {
  if (busy) return; busy = true;
  try { for (const l of all("SELECT * FROM leagues WHERE status='active'")) { L.processDue(l); L.finalizeRounds(L.getLeague(l.id)); } }
  catch (e) { console.error(e); } finally { busy = false; }
}, 15000);
// Re-import the live season periodically while a real league is active so scores keep arriving.
if (process.env.AUTO_IMPORT !== '0') {
  setInterval(async () => {
    const cur = currentSeason();
    if (!get("SELECT 1 x FROM leagues WHERE season=? AND status IN ('active','drafting','setup') AND sim=0", cur)) return;
    try { await importSeason(cur, { refresh: true, log: () => {} }); invalidate(cur); } catch (e) { console.warn('auto-import failed:', e.message); }
  }, 30 * 60 * 1000);
}

// First boot: pull NFL data so the app is usable without any manual step.
(async () => {
  if (process.env.AUTO_IMPORT === '0') return;
  for (const season of [currentSeason(), currentSeason() - 1]) {
    if (!hasData(season) || get('SELECT 1 x FROM nfl_teams WHERE season=? AND win_pct IS NULL LIMIT 1', season)) { try { await importSeason(season, { log: console.log }); invalidate(season); } catch (e) { console.warn(`[import ${season}] ${e.message}`); } }
  }
})();

const port = Number(process.env.PORT || 3000);
server.listen(port, () => console.log(`Playoff Fantasy running on http://localhost:${port}`));
