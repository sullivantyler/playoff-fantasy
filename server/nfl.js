// Read-side helpers for imported NFL data (players, schedule, stats) with small in-memory caches.
import { all, get } from './db.js';

export const ROUND_NAMES = ['Wild Card', 'Divisional', 'Conference', 'Super Bowl'];
const FINAL_AFTER_MS = 3.5 * 3600e3;
const caches = { players: new Map(), rounds: new Map(), stats: new Map() };
export function invalidate(season) {
  for (const c of Object.values(caches)) for (const k of [...c.keys()]) if (String(k).startsWith(season + ':') || k === season) c.delete(k);
}

export function playersFor(season) {
  if (caches.players.has(season)) return caches.players.get(season);
  const teams = new Map(all('SELECT * FROM nfl_teams WHERE season=?', season).map((t) => [t.abbr, t]));
  const rows = all("SELECT * FROM players WHERE season=? AND pos NOT IN ('K','DEF') ORDER BY proj DESC, name", season).map((p) => ({ ...p, inPlayoffs: !!teams.get(p.team)?.in_playoffs }));
  const pool = rows.filter((p) => p.inPlayoffs);
  pool.forEach((p, i) => { p.rank = i + 1; });
  const res = { list: pool, all: rows, byId: new Map(rows.map((p) => [p.id, p])), teams };
  caches.players.set(season, res);
  return res;
}

export function gamesFor(season) {
  if (!caches.rounds.has(season)) {
    const games = all('SELECT * FROM nfl_games WHERE season=? ORDER BY kickoff', season);
    caches.rounds.set(season, games);
  }
  return caches.rounds.get(season);
}

const isFinal = (g, now) => g.home_score != null && g.away_score != null && now >= g.kickoff + FINAL_AFTER_MS;

// Info for rounds 1..4 as of `now`.
export function roundsFor(season, now) {
  return [1, 2, 3, 4].map((round) => {
    const games = gamesFor(season).filter((g) => g.round === round);
    const teams = new Set(games.flatMap((g) => [g.home, g.away]));
    const first = games.length ? Math.min(...games.map((g) => g.kickoff)) : null;
    const last = games.length ? Math.max(...games.map((g) => g.kickoff)) : null;
    return {
      round, name: ROUND_NAMES[round - 1], games, teams,
      first, last, known: games.length > 0,
      started: first != null && now >= first,
      final: games.length > 0 && games.every((g) => isFinal(g, now)),
    };
  });
}

// Is the NFL team playing in this round (as far as we know)?
export function playsIn(season, rounds, team, round) {
  const rd = rounds[round - 1];
  if (rd.known) return rd.teams.has(team);
  const t = playersFor(season).teams.get(team);
  if (!t || !t.in_playoffs) return false;
  if (round === 1) return !t.bye;
  // unknown bracket: be optimistic unless the team already lost
  return teamState(season, rounds, team).status !== 'out';
}

// alive | bye | out | none (not a playoff team). Needs rounds from roundsWithNow (games carry _now).
export function teamState(season, rounds, team) {
  const t = playersFor(season).teams.get(team);
  if (!t || !t.in_playoffs) return { status: 'none' };
  for (const rd of rounds) {
    for (const g of rd.games) {
      if (g.home !== team && g.away !== team) continue;
      if (g.home_score == null || g.away_score == null || g._now == null || g._now < g.kickoff + FINAL_AFTER_MS) continue;
      if ((g.home === team) !== (g.home_score > g.away_score)) return { status: 'out', lostRound: rd.round };
    }
  }
  if (t.bye && !rounds[0].started) return { status: 'bye' };
  return { status: 'alive' };
}

// Decorate games with finality at `now` so teamState works without threading `now` everywhere.
export function roundsWithNow(season, now) {
  const rs = roundsFor(season, now);
  for (const rd of rs) rd.games = rd.games.map((g) => ({ ...g, _now: now }));
  return rs;
}

export function gameFor(rounds, team, round) {
  return rounds[round - 1].games.find((g) => g.home === team || g.away === team) || null;
}

export function statsFor(season, round) {
  const k = `${season}:${round}`;
  if (!caches.stats.has(k)) {
    const m = new Map();
    for (const r of all('SELECT player_id, stats FROM pstats WHERE season=? AND round=?', season, round)) m.set(r.player_id, JSON.parse(r.stats));
    caches.stats.set(k, m);
  }
  return caches.stats.get(k);
}

export const seasonsAvailable = () => all('SELECT DISTINCT season FROM players ORDER BY season DESC').map((r) => r.season);
export const hasData = (season) => !!get('SELECT 1 x FROM players WHERE season=? LIMIT 1', season);
