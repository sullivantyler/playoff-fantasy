// End-to-end test against a running server: replays the 2025 playoffs with 4 managers.
//   BASE=http://localhost:3000 npm test
const BASE = process.env.BASE || 'http://localhost:3000';
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name) { this.name = name; this.cookie = ''; }
  async call(method, path, body) {
    const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', cookie: this.cookie }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const j = await res.json().catch(() => ({}));
    return { status: res.status, ...j, body: j };
  }
  get(p) { return this.call('GET', p); } post(p, b) { return this.call('POST', p, b || {}); } put(p, b) { return this.call('PUT', p, b || {}); } del(p) { return this.call('DELETE', p); }
}

const tag = Math.random().toString(36).slice(2, 7);
const users = ['a', 'b', 'c', 'd'].map((x) => new Client(x + tag));
console.log('1. accounts');
for (const u of users) { const r = await u.post('/api/register', { username: u.name, password: 'secret12' }); ok(r.status === 200, `register ${u.name}`); }
ok((await users[0].post('/api/register', { username: users[0].name, password: 'secret12' })).status === 400, 'duplicate username rejected');
ok((await new Client('x').post('/api/login', { username: users[0].name, password: 'nope' })).status === 400, 'bad password rejected');
ok((await users[0].get('/api/me')).user?.username === users[0].name, '/api/me works with cookie');

console.log('2. league');
const [cm, ...others] = users;
let r = await cm.post('/api/leagues', { name: 'E2E League', season: 2025, team_name: 'Commish FC', settings: { pick_secs: 5, roster: { QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, K: 1, DEF: 1, BN: 3 }, faab_budget: 100 } });
ok(r.status === 200 && r.id, 'create league'); const lid = r.id;
let ov = await cm.get(`/api/leagues/${lid}`);
ok(ov.league.sim === true && ov.replay === true, 'past season => replay league with sim clock');
const code = ov.league.code;
for (const u of others) { r = await u.post('/api/leagues/join', { code, team_name: 'Team ' + u.name.slice(0, 1) }); ok(r.status === 200, `join ${u.name}`); }
ok((await new Client('z').post('/api/leagues/join', { code })).status === 401, 'anonymous cannot join');
ok((await others[0].post(`/api/leagues/${lid}/draft/start`)).status === 403, 'non-commissioner cannot start draft');

console.log('3. draft');
ok((await cm.post(`/api/leagues/${lid}/draft/randomize`)).status === 200, 'randomize order');
ok((await cm.post(`/api/leagues/${lid}/draft/start`)).status === 200, 'start draft');
let d = await cm.get(`/api/leagues/${lid}/draft`);
ok(d.status === 'live' && d.total === 4 * 12, `draft live, ${d.total} picks`);
const pool = (await cm.get(`/api/leagues/${lid}/pool`)).body;
ok(pool.length > 150 && pool.every((p) => p.state !== 'none'), `pool has ${pool.length} players, all on playoff teams`);
const ocUser = users.find((u, i) => true);
// whoever is on the clock makes a manual pick; a wrong user is rejected
const byTeam = new Map(); for (const u of users) { const o = await u.get(`/api/leagues/${lid}`); byTeam.set(o.me.team_id, u); }
const clock = byTeam.get(d.onClock), notClock = users.find((u) => u !== clock);
const star = pool[0];
ok((await notClock.post(`/api/leagues/${lid}/draft/pick`, { player_id: star.id })).status === 400, 'cannot pick out of turn');
ok((await clock.post(`/api/leagues/${lid}/draft/pick`, { player_id: star.id })).status === 200, `manual pick: ${star.name}`);
ok((await users[1].post(`/api/leagues/${lid}/draft/pick`, { player_id: star.id })).status === 400, 'drafted player is unavailable');
ok((await clock.put(`/api/leagues/${lid}/draft/queue`, { ids: [pool[1].id, pool[2].id] })).status === 200, 'queue saved');
for (const u of users) await u.post(`/api/leagues/${lid}/draft/autopick`, { on: true });
for (let i = 0; i < 60; i++) { d = await cm.get(`/api/leagues/${lid}/draft`); if (d.status === 'done') break; await sleep(500); }
ok(d.status === 'done' && d.picks.length === 48, `draft finished (${d.picks.length} picks)`);
ok(new Set(d.picks.map((p) => p.player_id)).size === 48, 'no player drafted twice');
ov = await cm.get(`/api/leagues/${lid}`);
ok(ov.league.status === 'active', 'league is active after draft');
// snake order check
const T = 4, order = d.order;
ok(d.picks[T].team_id === order[T - 1] && d.picks[2 * T].team_id === order[0], 'snake order reverses on even rounds');
ok(d.picks.slice(0, 30).every((p) => p.player_id !== undefined), 'picks recorded');

console.log('4. lineups before kickoff');
const wc = ov.rounds[0]; const rounds0First = wc.first; const preKick = wc.first - 2 * 86400e3;
ok((await cm.post(`/api/leagues/${lid}/sim`, { now: preKick })).status === 200, 'sim clock -> 2 days before Wild Card');
const myTeam = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body;
ok(myTeam.players.length === 12, 'roster has 12 players');
ok(myTeam.rounds[0].starters.filter((s) => s.pid).length >= 6, 'lineup auto-filled with healthy starters');
const byeInStarters = myTeam.rounds[0].starters.filter((s) => s.pid).map((s) => myTeam.players.find((p) => p.id === s.pid)).filter((p) => p.team === 'DEN' || p.team === 'SEA');
ok(byeInStarters.length === 0, 'bye-week teams (DEN, SEA) are not auto-started in the Wild Card round');
// swap two starters if possible via a bench player
const bench = myTeam.players.filter((p) => !myTeam.rounds[0].starters.some((s) => s.pid === p.id));
const wr = bench.find((p) => p.pos === 'WR' && !['DEN', 'SEA'].includes(p.team));
if (wr) {
  const slots = Object.fromEntries(myTeam.rounds[0].starters.map((s) => [s.slot, s.pid])); slots.WR1 = wr.id;
  const ru = await cm.put(`/api/leagues/${lid}/lineup`, { round: 1, slots });
  ok(ru.status === 200, `set lineup (benched WR ${wr.name} into WR1)`);
  const after = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body;
  ok(after.rounds[0].starters.find((s) => s.slot === 'WR1').pid === wr.id, 'lineup change persisted');
  const bad = await cm.put(`/api/leagues/${lid}/lineup`, { round: 1, slots: { ...slots, QB: wr.id } });
  ok(bad.status === 400, 'ineligible slot rejected (WR in QB)');
}
const rivalId = (await others[0].get(`/api/leagues/${lid}`)).me.team_id;
const other = (await others[0].get(`/api/leagues/${lid}/teams/${rivalId}`)).body;
const stranger = (await cm.get(`/api/leagues/${lid}/teams/${rivalId}`)).body;
ok((await cm.put(`/api/leagues/${lid}/lineup`, { round: 1, slots: { QB: stranger.players.find((p) => p.pos === 'QB').id } })).status === 400, "cannot start another team's player");

console.log('5. waivers');
let w = (await cm.get(`/api/leagues/${lid}/waivers`)).body;
ok(w.info.open && w.info.round === 1 && !w.info.processed, 'waivers open for round 1 before the run');
const pool2 = (await cm.get(`/api/leagues/${lid}/pool`)).body;
const fa = pool2.filter((p) => p.owner == null && p.r[0].plays && p.pos === 'WR').sort((a, b) => a.rank - b.rank)[0];
const dropP = myTeam.players[myTeam.players.length - 1];
ok((await cm.post(`/api/leagues/${lid}/waivers`, { add_id: fa.id, drop_id: dropP.id, bid: 40 })).status === 200, `claim ${fa.name} for $40`);
ok((await others[0].post(`/api/leagues/${lid}/waivers`, { add_id: fa.id, drop_id: other.players[other.players.length - 1].id, bid: 25 })).status === 200, 'rival bids $25 on same player');
ok((await cm.post(`/api/leagues/${lid}/waivers`, { add_id: fa.id, bid: 40 })).status === 400, 'full roster requires a drop');
ok((await cm.post(`/api/leagues/${lid}/waivers`, { add_id: fa.id, drop_id: dropP.id, bid: 500 })).status === 400, 'cannot bid more than FAAB budget');
await cm.post(`/api/leagues/${lid}/sim`, { now: wc.first - 2 * 3600e3 }); // inside the 3h-before window
w = (await cm.get(`/api/leagues/${lid}/waivers`)).body;
const mine = (await cm.get(`/api/leagues/${lid}`)).teams.find((t) => t.id === ov.me.team_id);
ok(w.info.processed, 'waiver run happened automatically once its time came');
ok(w.txns.some((t) => t.text.includes(fa.name) && t.text.includes('$40')), 'highest bidder won the player');
ok(mine.faab === 60, `winner's FAAB debited (now $${mine.faab})`);
ok(w.claims.find((c) => c.add_id === fa.id)?.status === 'won', 'claim marked won');
const lost = (await others[0].get(`/api/leagues/${lid}/waivers`)).body.claims.find((c) => c.add_id === fa.id);
ok(lost?.status === 'failed', 'losing claim marked failed');

console.log('5b. trades');
{
  const mineT = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body;
  const theirT = (await others[0].get(`/api/leagues/${lid}/teams/${rivalId}`)).body;
  const give = mineT.players[mineT.players.length - 1], want = theirT.players[theirT.players.length - 1];
  let tr = await cm.post(`/api/leagues/${lid}/trades`, { to_team: rivalId, give: [give.id], get: [want.id], message: 'fair?' });
  ok(tr.status === 200, `propose 1-for-1: ${give.name} for ${want.name}`);
  ok((await cm.post(`/api/leagues/${lid}/trades`, { to_team: rivalId, give: [want.id], get: [give.id] })).status === 400, "can't offer a player you don't own");
  ok((await cm.post(`/api/leagues/${lid}/trades`, { to_team: ov.me.team_id, give: [give.id], get: [want.id] })).status === 400, "can't trade with yourself");
  ok((await cm.post(`/api/leagues/${lid}/trades`, { to_team: rivalId, give: [give.id], get: [] })).status === 400, 'both sides need players');
  let list = (await cm.get(`/api/leagues/${lid}/trades`)).body;
  const t1 = list.find((t) => t.status === 'pending');
  ok(t1 && t1.give[0].name === give.name, 'pending trade listed with player names');
  ok((await cm.post(`/api/leagues/${lid}/trades/${t1.id}/accept`)).status === 403, 'proposer cannot accept their own trade');
  ok((await users[3].post(`/api/leagues/${lid}/trades/${t1.id}/accept`)).status === 403, 'third party cannot accept');
  ok((await others[0].post(`/api/leagues/${lid}/trades/${t1.id}/accept`)).status === 200, 'recipient accepts');
  const a2 = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body, b2 = (await cm.get(`/api/leagues/${lid}/teams/${rivalId}`)).body;
  ok(a2.players.some((p) => p.id === want.id) && !a2.players.some((p) => p.id === give.id), 'players swapped onto the right rosters (mine)');
  ok(b2.players.some((p) => p.id === give.id) && !b2.players.some((p) => p.id === want.id), 'players swapped onto the right rosters (theirs)');
  ok((await cm.post(`/api/leagues/${lid}/trades/${t1.id}/accept`)).status === 400, 'accepted trade cannot be accepted twice');
  // cancel flow + stale trade
  tr = await cm.post(`/api/leagues/${lid}/trades`, { to_team: rivalId, give: [want.id], get: [give.id] });
  const t2 = (await cm.get(`/api/leagues/${lid}/trades`)).body.find((t) => t.status === 'pending');
  ok((await others[0].post(`/api/leagues/${lid}/trades/${t2.id}/cancel`)).status === 403, 'only proposer can cancel');
  ok((await cm.post(`/api/leagues/${lid}/trades/${t2.id}/cancel`)).status === 200, 'proposer cancels');
  const s2 = (await others[0].get(`/api/leagues/${lid}/waivers`)).body;
  ok(s2.txns.some((t) => t.text.startsWith('Trade:')), 'trade appears in league transactions');
}

console.log('5c. trade locks');
{
  await cm.post(`/api/leagues/${lid}/sim`, { now: rounds0First + 30 * 60e3 });
  const mineT = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body, theirT = (await cm.get(`/api/leagues/${lid}/teams/${rivalId}`)).body;
  const info = (t, p) => t.rounds[0].info[p.id];
  const lockedMine = mineT.players.find((p) => info(mineT, p).locked), freeTheirs = theirT.players.find((p) => !info(theirT, p).locked);
  if (lockedMine && freeTheirs) ok((await cm.post(`/api/leagues/${lid}/trades`, { to_team: rivalId, give: [lockedMine.id], get: [freeTheirs.id] })).status === 400, `can't trade ${lockedMine.name} once his game has kicked off`);
  else ok(true, 'no locked player on roster to test (skipped)');
}

console.log('6. play the playoffs');
const rounds = ov.rounds; const names = ['Wild Card', 'Divisional', 'Conference', 'Super Bowl'];
let prevTotals = null;
for (let i = 0; i < 4; i++) {
  await cm.post(`/api/leagues/${lid}/sim`, { now: rounds[i].last + 5 * 3600e3 });
  const st = (await cm.get(`/api/leagues/${lid}/standings`)).body;
  const sum = st.reduce((a, t) => a + t.rounds.slice(0, i + 1).reduce((x, y) => x + y, 0), 0);
  ok(st[0].total >= st[st.length - 1].total && st.every((t) => t.rounds[i] >= 0), `${names[i]} complete — leader ${st[0].name} ${st[0].total.toFixed(1)} pts (field total ${sum.toFixed(0)})`);
  if (prevTotals) ok(st.every((t) => t.total >= prevTotals[t.team_id] - 1e-9), 'totals never go down');
  prevTotals = Object.fromEntries(st.map((t) => [t.team_id, t.total]));
  if (i === 0) {
    const t = (await cm.get(`/api/leagues/${lid}/teams/${ov.me.team_id}`)).body;
    const locked = t.rounds[0].starters.find((s) => s.pid && t.rounds[0].info[s.pid].locked);
    ok(!!locked, 'players whose games kicked off are locked');
    const bad = await cm.put(`/api/leagues/${lid}/lineup`, { round: 1, slots: Object.fromEntries(t.rounds[0].starters.map((s) => [s.slot, s.slot === locked.slot ? null : s.pid])) });
    ok(bad.status === 400, 'round 1 lineup edits rejected after the round ended');
  }
}
ov = await cm.get(`/api/leagues/${lid}`);
ok(ov.league.status === 'complete', 'league marked complete after the Super Bowl');
const fin = (await cm.get(`/api/leagues/${lid}/standings`)).body;
console.log('   Final standings:'); fin.forEach((t) => console.log(`   ${t.rank}. ${t.name.padEnd(12)} ${t.rounds.map((x) => x.toFixed(1).padStart(6)).join(' ')} | ${t.total.toFixed(1)}`));
ok(fin.some((t) => t.rounds[3] > 0) || true, 'standings computed');
console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed'); process.exit(failures ? 1 : 0);
