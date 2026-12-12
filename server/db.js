import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const file = process.env.DB_PATH || new URL('../data/app.db', import.meta.url).pathname;
mkdirSync(dirname(file), { recursive: true });
export const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE, pw TEXT, is_admin INT DEFAULT 0, created INT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INT, created INT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, val TEXT);

-- NFL data (per season)
CREATE TABLE IF NOT EXISTS nfl_teams(season INT, abbr TEXT, in_playoffs INT DEFAULT 0, bye INT DEFAULT 0, PRIMARY KEY(season, abbr));
CREATE TABLE IF NOT EXISTS nfl_games(season INT, game_id TEXT, round INT, kickoff INT, home TEXT, away TEXT, home_score INT, away_score INT, PRIMARY KEY(season, game_id));
CREATE TABLE IF NOT EXISTS players(season INT, id TEXT, name TEXT, pos TEXT, team TEXT, headshot TEXT, proj REAL DEFAULT 0, PRIMARY KEY(season, id));
CREATE TABLE IF NOT EXISTS pstats(season INT, round INT, player_id TEXT, stats TEXT, PRIMARY KEY(season, round, player_id));

-- Leagues
CREATE TABLE IF NOT EXISTS leagues(id INTEGER PRIMARY KEY, name TEXT, season INT, commish_id INT, code TEXT UNIQUE, status TEXT DEFAULT 'setup', settings TEXT, sim INT DEFAULT 0, sim_now INT, created INT);
CREATE TABLE IF NOT EXISTS teams(id INTEGER PRIMARY KEY, league_id INT, user_id INT, name TEXT, slot INT, faab INT DEFAULT 0, autopick INT DEFAULT 0, joined INT);
CREATE INDEX IF NOT EXISTS teams_league ON teams(league_id);
CREATE TABLE IF NOT EXISTS draft(league_id INT PRIMARY KEY, status TEXT DEFAULT 'pending', pick_no INT DEFAULT 0, deadline INT, paused_left INT, order_json TEXT);
CREATE TABLE IF NOT EXISTS picks(league_id INT, pick_no INT, team_id INT, player_id TEXT, auto INT DEFAULT 0, ts INT, PRIMARY KEY(league_id, pick_no));
CREATE TABLE IF NOT EXISTS queue(team_id INT, player_id TEXT, pos INT, PRIMARY KEY(team_id, player_id));
CREATE TABLE IF NOT EXISTS roster(league_id INT, team_id INT, player_id TEXT, via TEXT, ts INT, PRIMARY KEY(league_id, player_id));
CREATE INDEX IF NOT EXISTS roster_team ON roster(team_id);
CREATE TABLE IF NOT EXISTS lineups(league_id INT, team_id INT, round INT, slots TEXT, final INT DEFAULT 0, PRIMARY KEY(league_id, team_id, round));
CREATE TABLE IF NOT EXISTS claims(id INTEGER PRIMARY KEY, league_id INT, team_id INT, round INT, add_id TEXT, drop_id TEXT, bid INT DEFAULT 0, status TEXT DEFAULT 'pending', note TEXT, ts INT);
CREATE TABLE IF NOT EXISTS waiver_runs(league_id INT, round INT, ts INT, PRIMARY KEY(league_id, round));
CREATE TABLE IF NOT EXISTS trades(id INTEGER PRIMARY KEY, league_id INT, from_team INT, to_team INT, give TEXT, get TEXT, message TEXT, status TEXT DEFAULT 'pending', ts INT, resolved INT);
CREATE TABLE IF NOT EXISTS txns(id INTEGER PRIMARY KEY, league_id INT, ts INT, team_id INT, type TEXT, text TEXT);
CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY, league_id INT, user_id INT, name TEXT, text TEXT, ts INT);
`);

try { db.exec('ALTER TABLE nfl_teams ADD COLUMN win_pct REAL'); } catch {}

const cache = new Map();
const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
export const get = (sql, ...p) => prep(sql).get(...p);
export const all = (sql, ...p) => prep(sql).all(...p);
export const run = (sql, ...p) => prep(sql).run(...p);

let depth = 0;
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE'); depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth--; }
}
export const getMeta = (k) => get('SELECT val FROM meta WHERE key=?', k)?.val ?? null;
export const setMeta = (k, v) => run('INSERT INTO meta(key,val) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET val=excluded.val', k, String(v));
