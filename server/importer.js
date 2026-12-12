// Imports NFL data from the open nflverse project (github.com/nflverse/nflverse-data).
// Safe to re-run any time: it refreshes games, stats and player pool for a season.
import { parse } from 'csv-parse/sync';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { get, all, run, tx, setMeta } from './db.js';
import { score, DEFAULT_SCORING, PLAYER_KEYS } from './scoring.js';

const CACHE = process.env.CACHE_DIR || new URL('../data/cache/', import.meta.url).pathname;
const BASE = 'https://github.com/nflverse/nflverse-data/releases/download';
const ROUND_BY_TYPE = { WC: 1, DIV: 2, CON: 3, SB: 4 };
const POS_MAP = { QB: 'QB', RB: 'RB', FB: 'RB', WR: 'WR', TE: 'TE', K: 'K' };

export const currentSeason = () => { const d = new Date(); return d.getUTCMonth() <= 6 ? d.getUTCFullYear() - 1 : d.getUTCFullYear(); };

async function fetchCsv(tag, file, { refresh, maxAgeH = 6 } = {}) {
  mkdirSync(CACHE, { recursive: true });
  const path = CACHE + file;
  const fresh = existsSync(path) && (Date.now() - statSync(path).mtimeMs) / 36e5 < maxAgeH;
  if (!(fresh && !refresh) && !(existsSync(path) && !refresh && process.env.OFFLINE)) {
    const res = await fetch(`${BASE}/${tag}/${file}`, { redirect: 'follow' });
    if (!res.ok) {
      if (existsSync(path)) console.warn(`[import] ${file}: HTTP ${res.status}, using cached copy`);
      else throw new Error(`Could not download ${file} (HTTP ${res.status})`);
    } else writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }
  return parse(readFileSync(path), { columns: true, skip_empty_lines: true, cast: (v, c) => (c.header || v === '' ? v : v) });
}

const num = (v) => { if (v === '' || v == null) return 0; const x = Number(v); return Number.isFinite(x) ? x : 0; };
function pickStats(row, keys) { const o = {}; for (const k of keys) { const v = num(row[k]); if (v) o[k] = v; } return o; }

export async function importSeason(season, opts = {}) {
  season = Number(season);
  const replay = season < currentSeason();
  const log = opts.log || console.log;
  log(`Importing ${season} (${replay ? 'replay of a past season' : 'current season'}) …`);
  const [games, roster, pstatsRows, tstatsRows] = await Promise.all([
    fetchCsv('schedules', 'games.csv', opts),
    fetchCsv('rosters', `roster_${season}.csv`, opts),
    fetchCsv('stats_player', `stats_player_week_${season}.csv`, opts).catch((e) => { log('  (no player stats yet: ' + e.message + ')'); return []; }),
    fetchCsv('stats_team', `stats_team_week_${season}.csv`, opts).catch((e) => { log('  (no team stats yet: ' + e.message + ')'); return []; }),
  ]);

  const sg = games.filter((g) => Number(g.season) === season);
  const oppScore = new Map(); // game_id|team -> points allowed
  for (const g of sg) {
    if (g.home_score === '' || g.away_score === '') continue;
    oppScore.set(`${g.game_id}|${g.home_team}`, num(g.away_score));
    oppScore.set(`${g.game_id}|${g.away_team}`, num(g.home_score));
  }

  // ---- players (pool) ----
  const maxWeek = 22; // roster snapshots are sparse: playoff teams only appear in weeks 19+, so take each player's latest row
  const latest = new Map();
  for (const r of roster) {
    const w = num(r.week); if (w > maxWeek || !r.gsis_id) continue;
    const prev = latest.get(r.gsis_id);
    if (!prev || w >= num(prev.week)) latest.set(r.gsis_id, r);
  }

  // projection = fantasy points over the last 8 regular-season weeks (default scoring)
  const regRows = pstatsRows.filter((r) => r.season_type === 'REG');
  const lastReg = Math.max(0, ...regRows.map((r) => num(r.week)));
  const proj = new Map();
  for (const r of regRows) {
    if (num(r.week) <= lastReg - 8) continue;
    const pos = POS_MAP[r.position]; if (!pos) continue;
    proj.set(r.player_id, (proj.get(r.player_id) || 0) + score(pickStats(r, PLAYER_KEYS), pos, DEFAULT_SCORING));
  }
  const defProj = new Map();
  const defStats = (r) => ({
    def_sacks: num(r.def_sacks), def_interceptions: num(r.def_interceptions), fumble_recovery_opp: num(r.fumble_recovery_opp),
    def_tds: num(r.def_tds), special_teams_tds: num(r.special_teams_tds), def_safeties: num(r.def_safeties),
    blk: num(r.def_fg_blocks) + num(r.def_punt_blocks) + num(r.def_pat_blocks),
    pts_allowed: oppScore.has(`${r.game_id}|${r.team}`) ? oppScore.get(`${r.game_id}|${r.team}`) : null,
  });
  for (const r of tstatsRows) {
    if (r.season_type !== 'REG' || num(r.week) <= lastReg - 8) continue;
    defProj.set(r.team, (defProj.get(r.team) || 0) + score(defStats(r), 'DEF', DEFAULT_SCORING));
  }

  const hasPost = new Set(pstatsRows.filter((r) => r.season_type === 'POST').map((r) => r.player_id));
  const teams = new Set();
  const playerRows = [];
  for (const [id, r] of latest) {
    const pos = POS_MAP[r.position]; if (!pos || (r.status !== 'ACT' && !hasPost.has(id))) continue;
    teams.add(r.team);
    playerRows.push([season, id, r.full_name, pos, r.team, r.headshot_url || '', Math.round((proj.get(id) || 0) * 100) / 100]);
  }
  for (const t of teams) playerRows.push([season, `DEF_${t}`, `${t} Defense`, 'DEF', t, '', Math.round((defProj.get(t) || 0) * 100) / 100]);

  // regular-season record -> used to project a playoff field before the real one is known
  const rec = new Map();
  for (const g of sg) {
    if (g.game_type !== 'REG' || g.home_score === '' || g.away_score === '') continue;
    const hs = num(g.home_score), as = num(g.away_score);
    for (const [t, f, a] of [[g.home_team, hs, as], [g.away_team, as, hs]]) {
      const r = rec.get(t) || { w: 0, g: 0, pd: 0 }; r.g++; r.pd += f - a; r.w += f > a ? 1 : f === a ? 0.5 : 0; rec.set(t, r);
    }
  }

  // ---- post-season games + playoff teams ----
  const postGames = sg.filter((g) => ROUND_BY_TYPE[g.game_type]);
  const inRound = { 1: new Set(), 2: new Set() };
  for (const g of postGames) { const rd = ROUND_BY_TYPE[g.game_type]; if (inRound[rd]) { inRound[rd].add(g.home_team); inRound[rd].add(g.away_team); } }
  const fromGames = new Set(postGames.flatMap((g) => [g.home_team, g.away_team]));
  const byes = new Set([...inRound[2]].filter((t) => !inRound[1].has(t) && inRound[1].size > 0));

  // ---- post-season stats ----
  const statRows = [];
  for (const r of pstatsRows) {
    if (r.season_type !== 'POST') continue;
    const pos = POS_MAP[r.position]; if (!pos || !latest.has(r.player_id)) continue;
    const st = pickStats(r, PLAYER_KEYS);
    if (Object.keys(st).length) statRows.push([season, num(r.week) - 18, r.player_id, JSON.stringify(st)]);
  }
  for (const r of tstatsRows) {
    if (r.season_type !== 'POST') continue;
    statRows.push([season, num(r.week) - 18, `DEF_${r.team}`, JSON.stringify(defStats(r))]);
  }

  tx(() => {
    run('DELETE FROM players WHERE season=?', season);
    run('DELETE FROM pstats WHERE season=?', season);
    run('DELETE FROM nfl_games WHERE season=?', season);
    for (const p of playerRows) run('INSERT INTO players(season,id,name,pos,team,headshot,proj) VALUES(?,?,?,?,?,?,?)', ...p);
    for (const s of statRows) run('INSERT OR REPLACE INTO pstats(season,round,player_id,stats) VALUES(?,?,?,?)', ...s);
    for (const g of postGames) {
      const ko = Date.parse(`${g.gameday}T${g.gametime || '13:00'}:00-05:00`);
      run('INSERT INTO nfl_games(season,game_id,round,kickoff,home,away,home_score,away_score) VALUES(?,?,?,?,?,?,?,?)',
        season, g.game_id, ROUND_BY_TYPE[g.game_type], ko, g.home_team, g.away_team,
        g.home_score === '' ? null : num(g.home_score), g.away_score === '' ? null : num(g.away_score));
    }
    for (const t of teams) run('INSERT OR IGNORE INTO nfl_teams(season,abbr) VALUES(?,?)', season, t);
    for (const [t, r] of rec) run('UPDATE nfl_teams SET win_pct=? WHERE season=? AND abbr=?', r.w / r.g + r.pd / 1e5, season, t);
    // Only overwrite playoff flags automatically when the schedule tells us (admin can always override).
    if (fromGames.size) {
      for (const t of teams) {
        const inP = fromGames.has(t) || byes.has(t);
        run('UPDATE nfl_teams SET in_playoffs=?, bye=? WHERE season=? AND abbr=?', inP ? 1 : 0, byes.has(t) ? 1 : 0, season, t);
      }
    }
  });
  setMeta(`import:${season}`, JSON.stringify({ at: Date.now(), players: playerRows.length, stats: statRows.length, games: postGames.length, replay }));
  const n = get('SELECT COUNT(*) c FROM nfl_teams WHERE season=? AND in_playoffs=1', season).c;
  log(`  ${playerRows.length} players, ${postGames.length} playoff games, ${statRows.length} stat lines, ${n} playoff teams flagged.`);
  return { players: playerRows.length, games: postGames.length, stats: statRows.length, playoffTeams: n };
}
