import { EventEmitter } from 'node:events';
import { get, all, run, tx } from './db.js';
import { DEFAULT_SCORING, score, statLine } from './scoring.js';
import { playersFor, roundsWithNow, playsIn, teamState, gameFor, statsFor, ROUND_NAMES } from './nfl.js';

export const bus = new EventEmitter();
export const notify = (leagueId, type = 'league') => bus.emit('event', { leagueId, type });

export class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
export const fail = (status, msg) => { throw new HttpError(status, msg); };

export const DEFAULT_SETTINGS = {
  max_teams: 12,
  roster: { QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, BN: 9 },
  flex: ['RB', 'WR', 'TE'],
  limits: { QB: 4, RB: 8, WR: 8, TE: 4 },
  pick_secs: 60,
  faab_budget: 100,
  waiver_hours_before: 3,
  round_mult: [1, 1, 1, 1],
  scoring: DEFAULT_SCORING,
};

export function parseSettings(league) {
  const s = JSON.parse(league.settings || '{}');
  const out = { ...DEFAULT_SETTINGS, ...s, roster: { ...DEFAULT_SETTINGS.roster, ...(s.roster || {}) }, limits: { ...DEFAULT_SETTINGS.limits, ...(s.limits || {}) }, scoring: { ...DEFAULT_SCORING, ...(s.scoring || {}) } };
  for (const k of ['K', 'DEF']) { delete out.roster[k]; delete out.limits[k]; } // kickers and defenses were removed from the game
  return out;
}
export function sanitizeSettings(inp, base) {
  const out = JSON.parse(JSON.stringify(base));
  const int = (v, lo, hi, d) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  if (inp.max_teams != null) out.max_teams = int(inp.max_teams, 2, 32, out.max_teams);
  if (inp.pick_secs != null) out.pick_secs = int(inp.pick_secs, 5, 600, out.pick_secs);
  if (inp.faab_budget != null) out.faab_budget = int(inp.faab_budget, 0, 10000, out.faab_budget);
  if (inp.waiver_hours_before != null) out.waiver_hours_before = int(inp.waiver_hours_before, 0, 120, out.waiver_hours_before);
  if (inp.roster) for (const k of Object.keys(out.roster)) if (inp.roster[k] != null) out.roster[k] = int(inp.roster[k], 0, k === 'BN' ? 20 : 6, out.roster[k]);
  if (inp.limits) for (const k of Object.keys(out.limits)) if (inp.limits[k] != null) out.limits[k] = int(inp.limits[k], 1, 20, out.limits[k]);
  if (Array.isArray(inp.round_mult)) out.round_mult = [0, 1, 2, 3].map((i) => { const v = Number(inp.round_mult[i]); return Number.isFinite(v) ? Math.min(10, Math.max(0, v)) : 1; });
  if (inp.scoring) for (const k of Object.keys(DEFAULT_SCORING)) if (inp.scoring[k] != null && Number.isFinite(Number(inp.scoring[k]))) out.scoring[k] = Number(inp.scoring[k]);
  if (Object.values(out.roster).reduce((a, b) => a + b, 0) < 1) fail(400, 'Roster must have at least one spot');
  return out;
}

export const rosterSize = (s) => Object.values(s.roster).reduce((a, b) => a + b, 0);
export function starterSlots(s) {
  const out = [];
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'FLEX']) {
    const n = s.roster[pos] || 0;
    for (let i = 1; i <= n; i++) out.push({ key: n === 1 ? pos : pos + i, pos });
  }
  return out;
}
export const slotEligible = (slot, pos, s) => (slot.pos === 'FLEX' ? s.flex.includes(pos) : slot.pos === pos);

export const getLeague = (id) => get('SELECT * FROM leagues WHERE id=?', id) || fail(404, 'League not found');
export const nowFor = (league) => (league.sim && league.sim_now ? league.sim_now : Date.now());
export function myTeam(league, user) { return user ? get('SELECT * FROM teams WHERE league_id=? AND user_id=?', league.id, user.id) : null; }

export function ctxFor(league) {
  const now = nowFor(league);
  const settings = parseSettings(league);
  return { league, settings, season: league.season, now, P: playersFor(league.season), rounds: roundsWithNow(league.season, now), slots: starterSlots(settings), stats: {} };
}
const statOf = (ctx, round) => (ctx.stats[round] ||= statsFor(ctx.season, round));

export function isLocked(ctx, player, round) {
  const g = gameFor(ctx.rounds, player.team, round);
  return !!g && g.kickoff <= ctx.now;
}
export function playerRound(ctx, player, round) {
  const g = gameFor(ctx.rounds, player.team, round);
  const plays = playsIn(ctx.season, ctx.rounds, player.team, round);
  const visible = g ? g.kickoff <= ctx.now : false;
  const st = visible ? statOf(ctx, round).get(player.id) : null;
  const pts = st ? Math.round(score(st, player.pos, ctx.settings.scoring) * (ctx.settings.round_mult[round - 1] ?? 1) * 100) / 100 : 0;
  const opp = g ? (g.home === player.team ? g.away : '@' + g.home) : null;
  return { plays, game: g ? { opp, kickoff: g.kickoff, final: g.home_score != null && ctx.now >= g.kickoff + 3.5 * 3600e3 } : null, locked: !!g && g.kickoff <= ctx.now, pts, line: st ? statLine(st, player.pos) : '' };
}

// Lineup resolution: saved lineup (or last round's) -> drop anyone not playing/ineligible -> auto-fill from bench.
function resolveSlots(ctx, rosterIds, savedBy, round, memo) {
  if (memo[round]) return memo[round];
  const row = savedBy[round];
  if (row?.final) return (memo[round] = JSON.parse(row.slots));
  const base = row ? JSON.parse(row.slots) : round > 1 ? resolveSlots(ctx, rosterIds, savedBy, round - 1, memo) : {};
  const rset = new Set(rosterIds), used = new Set(), out = {};
  const pl = (id) => ctx.P.byId.get(id);
  const ok = (id, slot) => id && rset.has(id) && !used.has(id) && pl(id) && slotEligible(slot, pl(id).pos, ctx.settings) && playsIn(ctx.season, ctx.rounds, pl(id).team, round);
  for (const slot of ctx.slots) { const id = base[slot.key]; if (ok(id, slot)) { out[slot.key] = id; used.add(id); } }
  const bench = rosterIds.map(pl).filter(Boolean).sort((a, b) => b.proj - a.proj);
  for (const slot of ctx.slots) {
    if (out[slot.key]) continue;
    const c = bench.find((p) => !used.has(p.id) && ok(p.id, slot));
    out[slot.key] = c ? c.id : null;
    if (c) used.add(c.id);
  }
  return (memo[round] = out);
}

export function teamDetail(ctx, team) {
  const rosterIds = all('SELECT player_id FROM roster WHERE team_id=?', team.id).map((r) => r.player_id);
  const savedBy = Object.fromEntries(all('SELECT * FROM lineups WHERE team_id=?', team.id).map((r) => [r.round, r]));
  const memo = {};
  const players = rosterIds.map((id) => ctx.P.byId.get(id)).filter(Boolean).sort((a, b) => b.proj - a.proj);
  const rounds = [1, 2, 3, 4].map((round) => {
    const slotsMap = resolveSlots(ctx, rosterIds, savedBy, round, memo);
    const info = Object.fromEntries(players.map((p) => [p.id, playerRound(ctx, p, round)]));
    const starters = ctx.slots.map((s) => ({ slot: s.key, pos: s.pos, pid: slotsMap[s.key] || null }));
    const total = Math.round(starters.reduce((a, s) => a + (s.pid ? info[s.pid].pts : 0), 0) * 100) / 100;
    const start = new Set(starters.map((s) => s.pid).filter(Boolean));
    const bench = Math.round(players.filter((p) => !start.has(p.id)).reduce((a, p) => a + info[p.id].pts, 0) * 100) / 100;
    return { round, name: ROUND_NAMES[round - 1], starters, info, total, benchPts: bench, final: !!savedBy[round]?.final };
  });
  const alive = players.filter((p) => ['alive', 'bye'].includes(teamState(ctx.season, ctx.rounds, p.team).status)).length;
  return { team, players, rounds, total: Math.round(rounds.reduce((a, r) => a + r.total, 0) * 100) / 100, alive };
}

export function standings(ctx) {
  const teams = all('SELECT t.*, u.username FROM teams t JOIN users u ON u.id=t.user_id WHERE t.league_id=?', ctx.league.id);
  const rows = teams.map((t) => {
    const d = teamDetail(ctx, t);
    return { team_id: t.id, name: t.name, username: t.username, faab: t.faab, rounds: d.rounds.map((r) => r.total), total: d.total, alive: d.alive, size: d.players.length };
  });
  rows.sort((a, b) => b.total - a.total || b.alive - a.alive || a.name.localeCompare(b.name));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

export function saveLineup(ctx, team, round, slotsIn) {
  if (!(round >= 1 && round <= 4)) fail(400, 'Bad round');
  if (ctx.rounds[round - 1].final) fail(400, 'That round is over');
  const d = teamDetail(ctx, team);
  const roster = new Set(d.players.map((p) => p.id));
  const before = Object.fromEntries(d.rounds[round - 1].starters.map((s) => [s.slot, s.pid]));
  const out = {}, seen = new Set();
  for (const slot of ctx.slots) {
    const id = slotsIn[slot.key] || null;
    if (id) {
      if (!roster.has(id)) fail(400, 'That player is not on your roster');
      if (seen.has(id)) fail(400, 'A player can only fill one slot');
      const p = ctx.P.byId.get(id);
      if (!slotEligible(slot, p.pos, ctx.settings)) fail(400, `${p.name} cannot play ${slot.key}`);
      seen.add(id);
    }
    if ((before[slot.key] || null) !== id) {
      for (const pid of [before[slot.key], id]) {
        if (pid && isLocked(ctx, ctx.P.byId.get(pid), round)) fail(400, `${ctx.P.byId.get(pid).name}'s game has already kicked off — that slot is locked`);
      }
    }
    out[slot.key] = id;
  }
  run('INSERT INTO lineups(league_id,team_id,round,slots,final) VALUES(?,?,?,?,0) ON CONFLICT(league_id,team_id,round) DO UPDATE SET slots=excluded.slots WHERE final=0', ctx.league.id, team.id, round, JSON.stringify(out));
}

// Freeze lineups of rounds that are over so later roster changes can never rewrite history.
export function finalizeRounds(league) {
  const ctx = ctxFor(league);
  for (const rd of ctx.rounds) {
    if (!rd.final) continue;
    for (const t of all('SELECT * FROM teams WHERE league_id=?', league.id)) {
      const row = get('SELECT final FROM lineups WHERE team_id=? AND round=?', t.id, rd.round);
      if (row?.final) continue;
      const d = teamDetail(ctx, t);
      const slots = Object.fromEntries(d.rounds[rd.round - 1].starters.map((s) => [s.slot, s.pid]));
      run('INSERT INTO lineups(league_id,team_id,round,slots,final) VALUES(?,?,?,?,1) ON CONFLICT(league_id,team_id,round) DO UPDATE SET slots=excluded.slots, final=1', league.id, t.id, rd.round, JSON.stringify(slots));
    }
  }
  if (ctx.rounds[3].final && league.status === 'active') { run("UPDATE leagues SET status='complete' WHERE id=?", league.id); notify(league.id); }
}

// ---------- Waivers (FAAB) ----------
export function waiverInfo(ctx) {
  const r = ctx.rounds.find((x) => x.known && !x.started && ctx.now < x.first);
  if (!r || ctx.league.status !== 'active') return { open: false, round: null };
  const processAt = r.first - ctx.settings.waiver_hours_before * 3600e3;
  const ran = !!get('SELECT 1 x FROM waiver_runs WHERE league_id=? AND round=?', ctx.league.id, r.round);
  return { open: true, round: r.round, name: r.name, processAt, processed: ran || ctx.now >= processAt, firstKickoff: r.first };
}

export function addDropAllowed(ctx, team, addId, dropId, round) {
  const add = ctx.P.byId.get(addId);
  if (!add || !add.inPlayoffs) fail(400, 'That player is not in the playoff pool');
  if (get('SELECT 1 x FROM roster WHERE league_id=? AND player_id=?', ctx.league.id, addId)) fail(400, `${add.name} is already on a roster`);
  if (!playsIn(ctx.season, ctx.rounds, add.team, round)) fail(400, `${add.name}'s team is not playing in the ${ROUND_NAMES[round - 1]} round`);
  const size = rosterSize(ctx.settings);
  const have = get('SELECT COUNT(*) c FROM roster WHERE team_id=?', team.id).c;
  if (dropId) {
    if (!get('SELECT 1 x FROM roster WHERE team_id=? AND player_id=?', team.id, dropId)) fail(400, 'You can only drop a player on your roster');
  } else if (have >= size) fail(400, 'Your roster is full — pick a player to drop');
  const lim = ctx.settings.limits[add.pos];
  const same = all('SELECT player_id FROM roster WHERE team_id=?', team.id).filter((r) => r.player_id !== dropId && ctx.P.byId.get(r.player_id)?.pos === add.pos).length;
  if (lim && same >= lim) fail(400, `Roster limit for ${add.pos} is ${lim}`);
  return add;
}

export function createClaim(ctx, team, { add_id, drop_id, bid }) {
  const w = waiverInfo(ctx);
  if (!w.open) fail(400, 'Waivers are not open right now');
  if (w.processed) fail(400, 'The waiver run for this round has already happened — free-agent pickups are first come, first served until kickoff');
  bid = Math.max(0, Math.round(Number(bid) || 0));
  if (bid > team.faab) fail(400, `You only have $${team.faab} left`);
  addDropAllowed(ctx, team, add_id, drop_id || null, w.round);
  run('INSERT INTO claims(league_id,team_id,round,add_id,drop_id,bid,status,ts) VALUES(?,?,?,?,?,?,?,?)', ctx.league.id, team.id, w.round, add_id, drop_id || null, bid, 'pending', Date.now());
}

export function freeAgentPickup(ctx, team, { add_id, drop_id }) {
  const w = waiverInfo(ctx);
  if (!w.open || !w.processed) fail(400, 'Free-agent pickups open after the waiver run, before kickoff');
  const add = addDropAllowed(ctx, team, add_id, drop_id || null, w.round);
  if (isLocked(ctx, add, w.round)) fail(400, 'That game has kicked off');
  applyMove(ctx, team, add_id, drop_id || null, 0, 'fa');
}

function applyMove(ctx, team, addId, dropId, bid, via) {
  tx(() => {
    if (dropId) run('DELETE FROM roster WHERE league_id=? AND player_id=?', ctx.league.id, dropId);
    run('INSERT INTO roster(league_id,team_id,player_id,via,ts) VALUES(?,?,?,?,?)', ctx.league.id, team.id, addId, via, Date.now());
    if (bid) run('UPDATE teams SET faab=faab-? WHERE id=?', bid, team.id);
    const a = ctx.P.byId.get(addId), d = dropId && ctx.P.byId.get(dropId);
    run('INSERT INTO txns(league_id,ts,team_id,type,text) VALUES(?,?,?,?,?)', ctx.league.id, Date.now(), team.id, via,
      `${team.name} ${via === 'waiver' ? `won ${a.name} (${a.pos}, ${a.team}) for $${bid}` : `added ${a.name} (${a.pos}, ${a.team})`}${d ? `, dropped ${d.name}` : ''}`);
    // a dropped/added player invalidates saved slots; resolveSlots handles it lazily
  });
}

export function processWaivers(league, round) {
  const ctx = ctxFor(league);
  const claims = all("SELECT * FROM claims WHERE league_id=? AND round=? AND status='pending'", league.id, round);
  const st = standings(ctx);
  const prio = new Map(st.slice().reverse().map((r, i) => [r.team_id, i])); // worst team first
  claims.sort((a, b) => b.bid - a.bid || prio.get(a.team_id) - prio.get(b.team_id) || a.ts - b.ts);
  for (const c of claims) {
    const team = get('SELECT * FROM teams WHERE id=?', c.team_id);
    try {
      if (c.bid > team.faab) fail(400, 'Not enough FAAB left');
      addDropAllowed(ctx, team, c.add_id, c.drop_id, round);
      applyMove(ctx, team, c.add_id, c.drop_id, c.bid, 'waiver');
      run("UPDATE claims SET status='won' WHERE id=?", c.id);
    } catch (e) { run("UPDATE claims SET status='failed', note=? WHERE id=?", e.message, c.id); }
  }
  run('INSERT OR REPLACE INTO waiver_runs(league_id,round,ts) VALUES(?,?,?)', league.id, round, Date.now());
  run('INSERT INTO txns(league_id,ts,team_id,type,text) VALUES(?,?,?,?,?)', league.id, Date.now(), null, 'info', `Waivers processed for the ${ROUND_NAMES[round - 1]} round (${claims.length} claim${claims.length === 1 ? '' : 's'}).`);
  notify(league.id);
}

// Run waiver processing when its time has come (called by the background loop and the sim clock).
export function processDue(league) {
  const ctx = ctxFor(league);
  const w = waiverInfo(ctx);
  if (w.open && w.processed && !get('SELECT 1 x FROM waiver_runs WHERE league_id=? AND round=?', league.id, w.round)) processWaivers(league, w.round);
}

// ---------- Trades ----------
const parseIds = (j) => JSON.parse(j || '[]');

function checkTrade(ctx, from, to, give, get) {
  if (ctx.league.status !== 'active') fail(400, 'Trades are open once the draft is done and until the Super Bowl ends');
  if (from.id === to.id) fail(400, "You can't trade with yourself");
  if (!give.length || !get.length) fail(400, 'Each side must include at least one player');
  if (give.length > 10 || get.length > 10) fail(400, 'Too many players');
  const live = ctx.rounds.find((r) => r.known && !r.final) || null;
  if (!live) fail(400, 'No rounds left to play');
  const own = (team) => new Set(all('SELECT player_id FROM roster WHERE team_id=?', team.id).map((r) => r.player_id));
  const fromSet = own(from), toSet = own(to);
  const size = rosterSize(ctx.settings);
  for (const [ids, set, who] of [[give, fromSet, from], [get, toSet, to]]) {
    for (const id of ids) {
      const p = ctx.P.byId.get(id);
      if (!p || !set.has(id)) fail(400, `${p?.name || id} is no longer on ${who.name}'s roster`);
      if (isLocked(ctx, p, live.round)) fail(400, `${p.name}'s game has already kicked off, so he can't be traded until the round ends`);
    }
  }
  for (const [team, set, out, inn] of [[from, fromSet, give, get], [to, toSet, get, give]]) {
    if (set.size - out.length + inn.length > size) fail(400, `${team.name} would have more than ${size} players`);
    const after = [...set].filter((x) => !out.includes(x)).concat(inn).map((x) => ctx.P.byId.get(x));
    for (const [pos, lim] of Object.entries(ctx.settings.limits)) if (after.filter((p) => p?.pos === pos).length > lim) fail(400, `${team.name} would exceed the ${pos} limit of ${lim}`);
  }
}

export function proposeTrade(ctx, from, toId, give, get, message) {
  const to = get_team(toId, ctx.league.id);
  give = [...new Set(give.map(String))]; get = [...new Set(get.map(String))];
  checkTrade(ctx, from, to, give, get);
  run('INSERT INTO trades(league_id,from_team,to_team,give,get,message,status,ts) VALUES(?,?,?,?,?,?,?,?)', ctx.league.id, from.id, to.id, JSON.stringify(give), JSON.stringify(get), String(message || '').slice(0, 200), 'pending', Date.now());
  notify(ctx.league.id, 'trade');
}
const get_team = (id, leagueId) => get('SELECT * FROM teams WHERE id=? AND league_id=?', Number(id), leagueId) || fail(404, 'No such team');

export function respondTrade(ctx, team, tradeId, action) {
  const t = get('SELECT * FROM trades WHERE id=? AND league_id=?', Number(tradeId), ctx.league.id) || fail(404, 'No such trade');
  if (t.status !== 'pending') fail(400, `That trade was already ${t.status}`);
  const finish = (status) => run('UPDATE trades SET status=?, resolved=? WHERE id=?', status, Date.now(), t.id);
  if (action === 'cancel') { if (t.from_team !== team.id) fail(403, 'Only the proposer can cancel'); finish('cancelled'); }
  else if (action === 'decline') { if (t.to_team !== team.id) fail(403, 'Only the other manager can decline'); finish('declined'); }
  else if (action === 'accept') {
    if (t.to_team !== team.id) fail(403, 'Only the other manager can accept');
    const from = get_team(t.from_team, ctx.league.id), to = get_team(t.to_team, ctx.league.id);
    const give = parseIds(t.give), got = parseIds(t.get);
    try { checkTrade(ctx, from, to, give, got); } catch (e) { finish('cancelled'); notify(ctx.league.id, 'trade'); fail(400, `Trade is no longer valid and was cancelled: ${e.message}`); }
    tx(() => {
      for (const id of give) run('UPDATE roster SET team_id=?, via=?, ts=? WHERE league_id=? AND player_id=?', to.id, 'trade', Date.now(), ctx.league.id, id);
      for (const id of got) run('UPDATE roster SET team_id=?, via=?, ts=? WHERE league_id=? AND player_id=?', from.id, 'trade', Date.now(), ctx.league.id, id);
      // any other pending trade touching these players is now stale
      for (const o of all("SELECT * FROM trades WHERE league_id=? AND status='pending' AND id<>?", ctx.league.id, t.id)) {
        const ids = [...parseIds(o.give), ...parseIds(o.get)];
        if (ids.some((x) => give.includes(x) || got.includes(x))) run("UPDATE trades SET status='cancelled', resolved=? WHERE id=?", Date.now(), o.id);
      }
      const names = (ids) => ids.map((i) => ctx.P.byId.get(i)?.name).join(', ');
      run('INSERT INTO txns(league_id,ts,team_id,type,text) VALUES(?,?,?,?,?)', ctx.league.id, Date.now(), from.id, 'trade', `Trade: ${from.name} sends ${names(give)} to ${to.name} for ${names(got)}`);
      finish('accepted');
    });
  } else fail(400, 'Bad action');
  notify(ctx.league.id, 'trade');
}

export function listTrades(ctx) {
  const name = (id) => get('SELECT name FROM teams WHERE id=?', id)?.name || '?';
  const pl = (ids) => parseIds(ids).map((id) => { const p = ctx.P.byId.get(id); return { id, name: p?.name || id, pos: p?.pos, team: p?.team }; });
  return all('SELECT * FROM trades WHERE league_id=? ORDER BY id DESC LIMIT 100', ctx.league.id)
    .map((t) => ({ id: t.id, from_team: t.from_team, to_team: t.to_team, from_name: name(t.from_team), to_name: name(t.to_team), give: pl(t.give), get: pl(t.get), message: t.message, status: t.status, ts: t.ts, resolved: t.resolved }));
}

// ---------- Mock drafts ----------
function mockCtx(season) {
  const settings = parseSettings({ settings: '{}' });
  const now = 4e12; // far future: every round is over, so real results (if any) are all visible
  return { league: { status: 'active' }, settings, season, now, P: playersFor(season), rounds: roundsWithNow(season, now), slots: starterSlots(settings), stats: {} };
}

// Draft pool for practice drafts. Uses the real playoff field when known, else the top 14 teams by record.
export function mockPool(season) {
  const ctx = mockCtx(season), P = ctx.P;
  let list = P.list, projected = false, byes = new Set([...P.teams.values()].filter((t) => t.bye && t.in_playoffs).map((t) => t.abbr));
  if (!list.length) {
    projected = true;
    const top = all('SELECT abbr FROM nfl_teams WHERE season=? AND win_pct IS NOT NULL ORDER BY win_pct DESC LIMIT 14', season).map((t) => t.abbr);
    byes = new Set(top.slice(0, 2));
    const set = new Set(top);
    list = P.all.filter((p) => set.has(p.team)).map((p, i) => ({ ...p, rank: i + 1 }));
  }
  const hasResults = !!get('SELECT 1 x FROM pstats WHERE season=? LIMIT 1', season);
  const players = list.map((p) => {
    const rr = hasResults ? [1, 2, 3, 4].map((r) => playerRound(ctx, p, r).pts) : null;
    return { id: p.id, name: p.name, pos: p.pos, team: p.team, rank: p.rank, proj: p.proj, headshot: p.headshot, bye: byes.has(p.team), r: rr, total: rr ? Math.round(rr.reduce((a, b) => a + b, 0) * 100) / 100 : null };
  });
  const s = ctx.settings;
  return { players, projected, hasResults, teams: [...new Set(list.map((p) => p.team))].sort(), byes: [...byes], settings: { roster: s.roster, limits: s.limits, flex: s.flex } };
}

// Best auto-lineup per round for each roster, using default scoring against real results.
export function scoreRosters(season, rosters) {
  const ctx = mockCtx(season);
  return rosters.map((ids) => {
    ids = ids.filter((id) => ctx.P.byId.has(id));
    const memo = {};
    const rounds = [1, 2, 3, 4].map((r) => {
      const slots = resolveSlots(ctx, ids, {}, r, memo);
      return Math.round(Object.values(slots).filter(Boolean).reduce((a, id) => a + playerRound(ctx, ctx.P.byId.get(id), r).pts, 0) * 100) / 100;
    });
    return { rounds, total: Math.round(rounds.reduce((a, b) => a + b, 0) * 100) / 100 };
  });
}
