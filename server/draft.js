import { get, all, run, tx } from './db.js';
import { playersFor } from './nfl.js';
import { parseSettings, rosterSize, notify, fail, getLeague } from './league.js';

const AUTO_MS = Number(process.env.AUTOPICK_MS || 1500);
export const teamAtPick = (order, pick) => {
  const T = order.length, r = Math.floor(pick / T), i = pick % T;
  return r % 2 === 0 ? order[i] : order[T - 1 - i];
};

export function ensureDraft(leagueId) {
  run('INSERT OR IGNORE INTO draft(league_id,status,pick_no) VALUES(?,?,0)', leagueId, 'pending');
  return get('SELECT * FROM draft WHERE league_id=?', leagueId);
}

const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

export function setOrder(league, ids) {
  const d = ensureDraft(league.id);
  if (d.status !== 'pending') fail(400, 'The draft has already started');
  const teams = all('SELECT id FROM teams WHERE league_id=?', league.id).map((t) => t.id);
  if (ids.length !== teams.length || ids.some((i) => !teams.includes(i)) || new Set(ids).size !== ids.length) fail(400, 'Order must list every team once');
  tx(() => ids.forEach((id, i) => run('UPDATE teams SET slot=? WHERE id=?', i + 1, id)));
  notify(league.id, 'draft');
}
export function randomizeOrder(league) {
  setOrder(league, shuffle(all('SELECT id FROM teams WHERE league_id=?', league.id).map((t) => t.id)));
}

export function orderOf(league) {
  const d = ensureDraft(league.id);
  if (d.order_json) return JSON.parse(d.order_json);
  return all('SELECT id FROM teams WHERE league_id=? ORDER BY COALESCE(slot, 999), id', league.id).map((t) => t.id);
}

export function startDraft(league) {
  const d = ensureDraft(league.id);
  if (d.status !== 'pending') fail(400, 'The draft has already started');
  const teams = all('SELECT * FROM teams WHERE league_id=?', league.id);
  if (teams.length < 2) fail(400, 'You need at least 2 teams to draft');
  const P = playersFor(league.season);
  if (!P.list.length) fail(400, `No playoff teams are set for ${league.season}. An admin needs to import data / pick the playoff teams first.`);
  if (teams.some((t) => t.slot == null)) randomizeOrder(league);
  const order = orderOf(league);
  const s = parseSettings(league);
  const first = get('SELECT * FROM teams WHERE id=?', order[0]);
  tx(() => {
    run("UPDATE draft SET status='live', pick_no=0, order_json=?, deadline=? WHERE league_id=?", JSON.stringify(order), Date.now() + (first.autopick ? AUTO_MS : s.pick_secs * 1000), league.id);
    run("UPDATE leagues SET status='drafting' WHERE id=?", league.id);
  });
  notify(league.id, 'draft');
}

export function pauseDraft(league) {
  const d = ensureDraft(league.id);
  if (d.status !== 'live') fail(400, 'Draft is not live');
  run("UPDATE draft SET status='paused', paused_left=? WHERE league_id=?", Math.max(1000, d.deadline - Date.now()), league.id);
  notify(league.id, 'draft');
}
export function resumeDraft(league) {
  const d = ensureDraft(league.id);
  if (d.status !== 'paused') fail(400, 'Draft is not paused');
  run("UPDATE draft SET status='live', deadline=? WHERE league_id=?", Date.now() + (d.paused_left || 30000), league.id);
  notify(league.id, 'draft');
}

export function takenSet(leagueId) { return new Set(all('SELECT player_id FROM picks WHERE league_id=?', leagueId).map((p) => p.player_id)); }

function limitsOk(s, P, teamId, leagueId, pos) {
  const have = all('SELECT player_id FROM roster WHERE team_id=?', teamId).filter((r) => P.byId.get(r.player_id)?.pos === pos).length;
  return have < (s.limits[pos] ?? 99);
}

export function bestFor(league, team) {
  const s = parseSettings(league), P = playersFor(league.season);
  const taken = takenSet(league.id);
  const mine = all('SELECT player_id FROM roster WHERE team_id=?', team.id).map((r) => P.byId.get(r.player_id)).filter(Boolean);
  const have = (pos) => mine.filter((p) => p.pos === pos).length;
  const remaining = rosterSize(s) - mine.length;
  const need = {};
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'K', 'DEF']) need[pos] = Math.max(0, (s.roster[pos] || 0) - have(pos));
  const missing = Object.values(need).reduce((a, b) => a + b, 0);
  const forced = remaining <= missing;
  const ok = (p) => {
    if (taken.has(p.id) || !limitsOk(s, P, team.id, league.id, p.pos)) return false;
    if (forced) return need[p.pos] > 0;
    if (p.pos === 'K' || p.pos === 'DEF') return remaining <= 5 && have(p.pos) < Math.max(1, s.roster[p.pos] || 0);
    if (p.pos === 'QB') return have('QB') < (s.roster.QB || 1) + 1;
    return true;
  };
  // queue first
  for (const q of all('SELECT player_id FROM queue WHERE team_id=? ORDER BY pos', team.id)) {
    const p = P.byId.get(q.player_id);
    if (p?.inPlayoffs && !taken.has(p.id) && limitsOk(s, P, team.id, league.id, p.pos)) return p;
  }
  return P.list.find(ok) || P.list.find((p) => !taken.has(p.id) && limitsOk(s, P, team.id, league.id, p.pos));
}

export function makePick(league, team, playerId, auto = false) {
  const d = ensureDraft(league.id);
  if (d.status !== 'live') fail(400, d.status === 'paused' ? 'The draft is paused' : 'The draft is not live');
  const order = JSON.parse(d.order_json);
  if (teamAtPick(order, d.pick_no) !== team.id) fail(400, "It's not your turn");
  const s = parseSettings(league), P = playersFor(league.season);
  const p = P.byId.get(playerId);
  if (!p || !p.inPlayoffs) fail(400, 'That player is not in the pool');
  if (takenSet(league.id).has(playerId)) fail(400, 'That player was already drafted');
  if (!limitsOk(s, P, team.id, league.id, p.pos)) fail(400, `Roster limit for ${p.pos} is ${s.limits[p.pos]}`);
  const total = order.length * rosterSize(s);
  tx(() => {
    run('INSERT INTO picks(league_id,pick_no,team_id,player_id,auto,ts) VALUES(?,?,?,?,?,?)', league.id, d.pick_no, team.id, playerId, auto ? 1 : 0, Date.now());
    run('INSERT INTO roster(league_id,team_id,player_id,via,ts) VALUES(?,?,?,?,?)', league.id, team.id, playerId, 'draft', Date.now());
    run('DELETE FROM queue WHERE player_id=? AND team_id IN (SELECT id FROM teams WHERE league_id=?)', playerId, league.id);
    const next = d.pick_no + 1;
    if (next >= total) {
      run("UPDATE draft SET status='done', pick_no=?, deadline=NULL WHERE league_id=?", next, league.id);
      run("UPDATE leagues SET status='active' WHERE id=?", league.id);
      run('UPDATE teams SET faab=? WHERE league_id=?', s.faab_budget, league.id);
    } else {
      const nt = get('SELECT autopick FROM teams WHERE id=?', teamAtPick(order, next));
      run('UPDATE draft SET pick_no=?, deadline=? WHERE league_id=?', next, Date.now() + (nt.autopick ? AUTO_MS : s.pick_secs * 1000), league.id);
    }
  });
  notify(league.id, 'draft');
}

export function autoPickNow(league) {
  const d = ensureDraft(league.id);
  const order = JSON.parse(d.order_json);
  const team = get('SELECT * FROM teams WHERE id=?', teamAtPick(order, d.pick_no));
  const p = bestFor(league, team);
  if (!p) fail(500, 'No player available');
  makePick(league, team, p.id, true);
}

export function tickDrafts() {
  for (const d of all("SELECT * FROM draft WHERE status='live'")) {
    if (d.deadline && Date.now() >= d.deadline) {
      try { autoPickNow(getLeague(d.league_id)); } catch (e) { console.error('autopick failed', d.league_id, e.message); }
    }
  }
}

export function setAutopick(league, team, on) {
  run('UPDATE teams SET autopick=? WHERE id=?', on ? 1 : 0, team.id);
  const d = ensureDraft(league.id);
  if (on && d.status === 'live' && teamAtPick(JSON.parse(d.order_json), d.pick_no) === team.id) {
    run('UPDATE draft SET deadline=? WHERE league_id=?', Date.now() + AUTO_MS, league.id);
  }
  notify(league.id, 'draft');
}

export function draftState(league, team) {
  const d = ensureDraft(league.id);
  const s = parseSettings(league);
  const teams = all('SELECT t.id,t.name,t.slot,t.autopick,u.username FROM teams t JOIN users u ON u.id=t.user_id WHERE t.league_id=? ORDER BY COALESCE(t.slot,999), t.id', league.id);
  const order = d.order_json ? JSON.parse(d.order_json) : teams.map((t) => t.id);
  const size = rosterSize(s);
  return {
    status: d.status, pick_no: d.pick_no, total: order.length * size, rounds: size,
    deadline: d.deadline, paused_left: d.paused_left, order, teams,
    onClock: d.status === 'live' || d.status === 'paused' ? teamAtPick(order, d.pick_no) : null,
    picks: all('SELECT pick_no,team_id,player_id,auto FROM picks WHERE league_id=? ORDER BY pick_no', league.id),
    queue: team ? all('SELECT player_id FROM queue WHERE team_id=? ORDER BY pos', team.id).map((q) => q.player_id) : [],
    pick_secs: s.pick_secs, now: Date.now(),
  };
}
