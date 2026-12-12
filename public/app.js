// Playoff Fantasy — single-page client (no build step).
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = (x) => (Math.round((x || 0) * 10) / 10).toFixed(1);
const POS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const RN = ['Wild Card', 'Divisional', 'Conference', 'Super Bowl'];

async function api(method, path, body) {
  const r = await fetch('/api' + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'Request failed'); e.status = r.status; throw e; }
  return j;
}
function toast(msg, err) {
  const el = document.createElement('div'); el.className = 'toast' + (err ? ' err' : ''); el.textContent = msg;
  $('#toasts').append(el); setTimeout(() => el.remove(), err ? 5000 : 2800);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

const S = { me: null, seasons: [], current: null, lid: null, tab: 'draft', ov: null, draft: null, pool: null, pmap: new Map(), team: null, myTeam: null, teamId: null, round: null,
  standings: null, waivers: null, chat: [], ui: { pos: 'ALL', q: '', avail: 'avail', panel: 'players', showAll: false, auth: 'login' }, modal: null, off: 0, ws: null, admin: null };

const posTag = (p) => `<span class="pos ${p}">${p}</span>`;
const initials = (n) => n.split(' ').map((w) => w[0]).slice(0, 2).join('');
const short = (n) => { const p = n.split(' '); return p.length > 1 ? p[0][0] + '. ' + p.slice(1).join(' ') : n; };
const avatar = (p) => p.pos === 'DEF' ? `<div class="avatar">${esc(p.team)}</div>` : p.headshot ? `<div class="avatar" style="background-image:url('${esc(p.headshot)}')"></div>` : `<div class="avatar">${esc(initials(p.name))}</div>`;
const fmtTime = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const leagueNow = () => (S.ov ? S.ov.now + (Date.now() - S.ovAt) : Date.now());
const myTeamId = () => S.ov?.me.team_id;
const teamById = (id) => S.ov?.teams.find((t) => t.id === id);
const stateTag = (st, bye) => st === 'out' ? '<span class="tag out">Eliminated</span>' : st === 'bye' ? '<span class="tag bye">Bye</span>' : bye && st === 'alive' ? '' : '';

// ---------------------------------------------------------------- routing
function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '').split('/');
  if (h[0] === 'l' && h[1]) return { page: 'league', lid: Number(h[1]), tab: h[2] || 'draft', arg: h[3] };
  if (h[0] === 'admin') return { page: 'admin' };
  if (h[0] === 'mock') return { page: 'mock' };
  return { page: 'home' };
}
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
window.addEventListener('hashchange', route);

async function route() {
  if (!S.me) return render();
  const r = parseRoute();
  if (r.page !== 'league') { closeWs(); S.lid = null; S.ov = null; }
  try {
    if (r.page === 'home') { S.leagues = await api('GET', '/leagues'); }
    else if (r.page === 'mock') { /* runs entirely client-side */ }
    else if (r.page === 'admin') { S.admin = await api('GET', '/admin/status'); }
    else {
      if (S.lid !== r.lid) { S.lid = r.lid; S.ov = null; S.draft = null; S.pool = null; S.team = null; S.myTeam = null; S.standings = null; S.waivers = null; S.chat = []; S.teamId = null; S.round = null; openWs(); }
      S.tab = r.tab; if (r.tab === 'team' && r.arg) S.teamId = Number(r.arg);
      await loadLeague();
    }
  } catch (e) { if (e.status === 401) { S.me = null; } else if (r.page === 'league') { toast(e.message, true); S.lid = null; return go('#/'); } else toast(e.message, true); }
  render();
}

async function loadLeague(light) {
  const ov = await api('GET', `/leagues/${S.lid}`);
  S.ov = ov; S.ovAt = Date.now();
  const need = [];
  const tab = S.tab;
  if (tab === 'draft') need.push(api('GET', `/leagues/${S.lid}/draft`).then((d) => { S.draft = d; S.off = d.now - Date.now(); }), loadPool(), api('GET', `/leagues/${S.lid}/chat`).then((c) => (S.chat = c)));
  if (tab === 'team') {
    const id = S.teamId || myTeamId() || ov.teams[0]?.id; S.teamId = id;
    need.push(api('GET', `/leagues/${S.lid}/teams/${id}`).then((t) => (S.team = t)));
    if (!S.round) S.round = defaultRound();
  }
  if (tab === 'players' || tab === 'waivers') {
    need.push(loadPool(), api('GET', `/leagues/${S.lid}/waivers`).then((w) => (S.waivers = w)));
    if (myTeamId()) need.push(api('GET', `/leagues/${S.lid}/teams/${myTeamId()}`).then((t) => (S.myTeam = t)));
  }
  if (tab === 'trades') need.push(api('GET', `/leagues/${S.lid}/trades`).then((t) => (S.trades = t)), loadPool());
  if (tab === 'standings') need.push(api('GET', `/leagues/${S.lid}/standings`).then((s) => (S.standings = s)));
  await Promise.all(need);
}
async function loadPool() { S.pool = await api('GET', `/leagues/${S.lid}/pool`); S.pmap = new Map(S.pool.map((p) => [p.id, p])); }
function defaultRound() {
  const rs = S.ov.rounds; let r = 1;
  for (const x of rs) { if (!x.final) { r = x.round; break; } r = x.round; }
  return r;
}

// ---------------------------------------------------------------- websocket
let wsTimer;
function openWs() {
  closeWs();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?league=${S.lid}`);
  S.ws = ws;
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    clearTimeout(wsTimer);
    wsTimer = setTimeout(guard(async () => { if (S.lid) { await loadLeague(); render(); } }), m.type === 'chat' ? 50 : 120);
  };
  ws.onclose = () => { if (S.ws === ws && S.lid) setTimeout(() => { if (S.ws === ws && S.lid) openWs(); }, 2000); };
}
function closeWs() { if (S.ws) { const w = S.ws; S.ws = null; w.close(); } }

// ---------------------------------------------------------------- render shell
function render() {
  const a = document.activeElement; const keep = a && a.id ? { id: a.id, s: a.selectionStart, e: a.selectionEnd } : null;
  const scrolls = [...document.querySelectorAll('[data-keep-scroll]')].map((el) => [el.dataset.keepScroll, el.scrollTop, el.scrollLeft]);
  const app = $('#app');
  if (!S.me) app.innerHTML = authView();
  else {
    const r = parseRoute();
    app.innerHTML = topbar() + `<div class="page">${r.page === 'home' ? homeView() : r.page === 'admin' ? adminView() : r.page === 'mock' ? mockView() : S.ov ? leagueView() : '<div class="empty">Loading…</div>'}</div>` + (S.modal ? modalView() : '');
  }
  if (keep) { const el = document.getElementById(keep.id); if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.e); } catch {} } }
  for (const [k, t, l] of scrolls) { const el = document.querySelector(`[data-keep-scroll="${k}"]`); if (el) { el.scrollTop = t; el.scrollLeft = l; } }
  tickTimers();
}
const logo = `<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#141c2e"/><ellipse cx="16" cy="16" rx="11" ry="7" transform="rotate(-35 16 16)" fill="#b6f23c"/><path d="M10 22 22 10M13.5 15.5l3 3M16 13l3 3M11 18l3 3" stroke="#0b1300" stroke-width="1.5" stroke-linecap="round"/></svg>`;
function topbar() {
  return `<div class="top"><a class="brand" href="#/">${logo}<span>Playoff <b>Fantasy</b></span></a><div class="grow"></div>
    <a class="btn sm ghost" href="#/mock">Mock draft</a><span class="mute small">${esc(S.me.username)}</span>${S.me.is_admin ? '<a class="btn sm ghost" href="#/admin">Admin</a>' : ''}<button class="btn sm ghost" data-act="logout">Log out</button></div>`;
}

// ---------------------------------------------------------------- auth
function authView() {
  const reg = S.ui.auth === 'register';
  return `<div class="auth"><div class="hero">${logo.replace('<svg', '<svg width="46" height="46"')}<div><h1>Playoff Fantasy</h1><div class="mute">Draft only the teams still playing. Lose players as the bracket shrinks.</div></div></div>
  <form class="card col" data-form="auth"><label class="f">Username<input name="username" autocomplete="username" required maxlength="20"></label>
  <label class="f">Password<input name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="6"></label>
  <button class="btn pri">${reg ? 'Create account' : 'Log in'}</button>
  <div class="small mute center">${reg ? 'Have an account?' : 'New here?'} <a href="#" data-act="auth-toggle">${reg ? 'Log in' : 'Create an account'}</a></div></form></div>`;
}

// ---------------------------------------------------------------- home
function homeView() {
  const cur = S.seasons.find((s) => s.season === S.current) || S.seasons[0];
  const opts = S.seasons.map((s) => `<option value="${s.season}">${s.season} season${s.replay ? ' — replay (past playoffs)' : ''}</option>`).join('');
  const lg = S.leagues || [];
  return `<div class="grid2"><div class="col"><h2>Your leagues</h2>
    <a class="card row between" href="#/mock" style="color:inherit;text-decoration:none;border-color:#b6f23c55"><div><div style="font-weight:700">Practice with a mock draft</div><div class="mute small">Draft against bots on any season — on the 2025 replay it scores your team against the real playoffs.</div></div><span class="btn sm pri">Start</span></a>
    ${lg.length ? lg.map((l) => `<a class="card row between" href="#/l/${l.id}/${l.status === 'setup' || l.status === 'drafting' ? 'draft' : 'team'}" style="color:inherit;text-decoration:none"><div><div style="font-weight:700;font-size:16px">${esc(l.name)}</div><div class="mute small">${esc(l.team_name)} · ${l.teams} team${l.teams === 1 ? '' : 's'}${l.commish ? ' · commissioner' : ''}</div></div>
      <div class="row"><span class="pill ${l.sim ? 'replay' : 'live'}">${l.sim ? 'Replay ' + l.season : l.season}</span><span class="pill acc">${esc(l.status)}</span></div></a>`).join('') : '<div class="card empty">You are not in a league yet. Create one or join with an invite code.</div>'}</div>
  <div class="col"><form class="card col" data-form="create"><h3>Create a league</h3>
    <label class="f">League name<input name="name" required maxlength="40" placeholder="The Playoff Pit"></label>
    <label class="f">Your team name<input name="team_name" maxlength="30" placeholder="${esc(S.me.username)}'s team"></label>
    <label class="f">Season<select name="season">${opts || '<option value="">no data imported yet</option>'}</select></label>
    <div class="small mute">Pick a past season to play a full <b>replay</b> — the app fast-forwards a simulated clock through that year's real playoffs so you can try everything.</div>
    <button class="btn pri" ${S.seasons.length ? '' : 'disabled'}>Create league</button></form>
  <form class="card col" data-form="join"><h3>Join a league</h3><div class="row"><label class="f grow">Invite code<input name="code" required maxlength="8" style="text-transform:uppercase" placeholder="ABC123"></label>
    <label class="f grow">Team name<input name="team_name" maxlength="30"></label></div><button class="btn">Join</button></form></div></div>`;
}

// ---------------------------------------------------------------- league shell
function leagueView() {
  const { league, me } = S.ov;
  const tabs = [['draft', 'Draft'], ['team', 'My Team'], ['players', 'Players'], ['trades', 'Trades'], ['standings', 'Standings'], ['waivers', 'Waivers'], ['league', 'League']];
  const body = { draft: draftView, team: teamView, players: playersView, trades: tradesView, standings: standingsView, waivers: waiversView, league: settingsView }[S.tab] || draftView;
  return `<div class="lh"><div><div class="row wrap"><h1>${esc(league.name)}</h1><span class="pill ${league.sim ? 'replay' : 'live'}">${league.sim ? 'Replay ' + league.season : league.season + ' playoffs'}</span><span class="pill acc">${esc(league.status)}</span></div>
    <div class="mute small">${S.ov.teams.length} teams · ${S.ov.rosterSize}-man rosters${me.commish ? ' · you are the commissioner' : ''}</div></div></div>
    ${league.sim ? simBanner() : ''}
    <div class="tabs">${tabs.map(([k, n]) => `<button class="tab ${S.tab === k ? 'on' : ''}" data-act="tab" data-tab="${k}">${n}</button>`).join('')}</div>${body()}`;
}
function simBanner() {
  const { league, me, rounds } = S.ov;
  const when = fmtTime(S.ov.now);
  const pts = [['Before kickoff', rounds[0].first - 2 * 86400e3], ['Waiver run', rounds[0].first - 2 * 3600e3]].concat(rounds.filter((r) => r.known).map((r) => [`After ${r.name}`, r.last + 5 * 3600e3]));
  return `<div class="banner"><span><b>Replay mode.</b> Simulated clock: <b>${when}</b></span><div class="grow"></div>${me.commish ? `<div class="chips">${pts.map(([n, t]) => `<button class="chip ${Math.abs(S.ov.now - t) < 1000 ? 'on' : ''}" data-act="sim" data-t="${t}">${esc(n)}</button>`).join('')}</div>` : '<span class="small mute">The commissioner controls the clock.</span>'}</div>`;
}

// ---------------------------------------------------------------- DRAFT
function draftView() {
  const d = S.draft; if (!d || !S.pool) return '<div class="empty">Loading draft…</div>';
  return d.status === 'pending' ? lobbyView(d) : draftRoom(d);
}
function lobbyView(d) {
  const { me, league } = S.ov; const teams = d.teams;
  const poolTeams = [...new Set(S.pool.map((p) => p.team))].sort();
  return `<div class="grid2"><div class="card flush"><div style="padding:16px 16px 6px" class="row between"><h3>Draft order (${teams.length}/${league.settings.max_teams})</h3>${me.commish ? '<button class="btn sm" data-act="randomize">Randomize</button>' : ''}</div>
    <ol class="order">${teams.map((t, i) => `<li><span class="no">${i + 1}</span><div class="grow"><b>${esc(t.name)}</b> <span class="mute small">${esc(t.username)}</span></div>
      ${me.commish ? `<button class="btn sm ghost" data-act="move" data-i="${i}" data-d="-1" ${i === 0 ? 'disabled' : ''}>↑</button><button class="btn sm ghost" data-act="move" data-i="${i}" data-d="1" ${i === teams.length - 1 ? 'disabled' : ''}>↓</button>` : ''}</li>`).join('')}</ol></div>
  <div class="col"><div class="card"><h3>Invite friends</h3><div class="row wrap"><span class="code">${esc(league.code)}</span><button class="btn sm" data-act="copy-invite">Copy link</button></div>
    <div class="small mute" style="margin-top:8px">They sign up, then paste the code under “Join a league”.</div></div>
  <div class="card"><h3>The pool</h3><div class="mute">${S.pool.length ? `<b>${S.pool.length}</b> players from the <b>${poolTeams.length}</b> playoff teams: ${poolTeams.join(', ')}.` : 'No playoff teams are set for this season yet. An admin needs to import the schedule or pick the playoff teams.'}</div>
    <div class="small mute" style="margin-top:8px">${d.rounds} rounds · snake · ${d.pick_secs}s per pick. Players on eliminated teams score 0, so depth and bye weeks matter.</div></div>
  ${me.commish ? `<button class="btn pri" data-act="start-draft" ${teams.length < 2 || !S.pool.length ? 'disabled' : ''}>Start the draft</button>${teams.length < 2 ? '<div class="small mute">Waiting for at least one more team.</div>' : ''}` : '<div class="mute">Waiting for the commissioner to start the draft.</div>'}</div></div>`;
}

function draftRoom(d) {
  const { me, league } = S.ov; const mine = d.teams.find((t) => t.id === myTeamId());
  const T = d.order.length, byTeam = Object.fromEntries(d.teams.map((t) => [t.id, t]));
  const picks = new Map(d.picks.map((p) => [p.pick_no, p]));
  const onClock = d.onClock ? byTeam[d.onClock] : null;
  const myTurn = d.status === 'live' && d.onClock === myTeamId();
  const done = d.status === 'done';
  const boardTable = boardHtml(d.order, (id) => byTeam[id].name, myTeamId(), picks, d.rounds, done ? -1 : d.pick_no, S.pmap);
  const taken = new Set(d.picks.map((p) => p.player_id));
  const panel = S.ui.panel;
  return `<div class="card dbar">${done ? `<div><div class="otc">Draft complete</div><b style="font-size:20px">All ${d.total} picks are in.</b></div><a class="btn pri" href="#/l/${S.lid}/team">Set your lineup →</a>` :
    `<div class="clock" data-deadline="${d.status === 'live' ? d.deadline : ''}" data-paused="${d.paused_left || 0}">--</div>
    <div class="otc">${d.status === 'paused' ? 'Draft paused' : 'On the clock'}<b>${onClock ? esc(onClock.name) : ''}${myTurn ? ' <span class="pill acc">your pick</span>' : ''}</b></div>
    <div class="otc">Pick<b>${Math.min(d.pick_no + 1, d.total)} <span class="mute" style="font-size:13px">/ ${d.total}</span></b></div><div class="grow"></div>
    ${mine ? `<label class="row small mute" style="cursor:pointer"><input type="checkbox" data-chg="autopick" ${mine.autopick ? 'checked' : ''} style="width:auto"> Auto-pick for me</label>` : ''}
    ${me.commish ? (d.status === 'live' ? '<button class="btn sm" data-act="pause">Pause</button>' : '<button class="btn sm pri" data-act="resume">Resume</button>') : ''}`}</div>
  <div class="dlayout"><div class="card flush"><div class="board" data-keep-scroll="board">${boardTable}</div></div>
  <div class="card flush"><div class="panel-tabs">${[['players', 'Players'], ['queue', `Queue (${d.queue.length})`], ['roster', 'My roster'], ['chat', 'Chat']].map(([k, n]) => `<button class="tab ${panel === k ? 'on' : ''}" data-act="panel" data-p="${k}">${n}</button>`).join('')}</div>
   ${panel === 'players' ? draftPlayers(d, taken, myTurn) : panel === 'queue' ? draftQueue(d, taken, myTurn) : panel === 'roster' ? draftRoster(d) : chatPanel()}</div></div>`;
}
function boardHtml(order, nameOf, meId, picks, rounds, curPick, pm) {
  const T = order.length;
  const head = '<tr><th class="rowh"></th>' + order.map((id) => `<th class="${id === meId ? 'me' : ''}" title="${esc(nameOf(id))}">${esc(nameOf(id))}</th>`).join('') + '</tr>';
  let rows = '';
  for (let r = 0; r < rounds; r++) {
    rows += `<tr><td class="rowh">${r + 1}</td>`;
    for (let c = 0; c < T; c++) {
      const no = r * T + (r % 2 === 0 ? c : T - 1 - c); const pk = picks.get(no);
      if (pk) { const p = pm.get(pk.player_id); rows += `<td><div class="cell f ${p?.pos}" title="${esc(p?.name)} — pick ${no + 1}${pk.auto ? ' (auto)' : ''}"><span class="no">${no + 1}</span><div class="pn">${esc(short(p?.name || '?'))}</div><div class="pt">${p?.pos} · ${p?.team}${pk.auto ? ' · auto' : ''}</div></div></td>`; }
      else rows += `<td><div class="cell e ${no === curPick ? 'cur' : ''}"><span class="no" style="color:inherit;opacity:.6">${no + 1}</span></div></td>`;
    }
    rows += '</tr>';
  }
  return `<table>${head}${rows}</table>`;
}
function filterBar(extra = '') {
  return `<div style="padding:10px 12px;border-bottom:1px solid var(--line)" class="col"><input id="q" placeholder="Search players or teams" value="${esc(S.ui.q)}" data-chg="q" autocomplete="off">
  <div class="row wrap"><div class="chips">${['ALL', ...POS].map((p) => `<button class="chip ${S.ui.pos === p ? 'on' : ''}" data-act="pos" data-p="${p}">${p}</button>`).join('')}</div><div class="grow"></div>${extra}</div></div>`;
}
function matchFilter(p) {
  if (S.ui.pos !== 'ALL' && p.pos !== S.ui.pos) return false;
  const q = S.ui.q.trim().toLowerCase(); if (q && !(p.name.toLowerCase().includes(q) || p.team.toLowerCase().includes(q))) return false;
  return true;
}
function playerLine(p, right) {
  return `<div class="prow"><span class="rk">${p.rank}</span>${avatar(p)}<div class="who grow"><div style="min-width:0"><div class="n">${esc(p.name)}${p.bye ? '<span class="tag bye">Bye</span>' : ''}</div><div class="s">${posTag(p.pos)} ${p.team}</div></div></div><span class="stat">${f1(p.proj)}<div class="dim" style="font-size:10px">proj</div></span>${right}</div>`;
}
function draftPlayers(d, taken, myTurn) {
  const inQ = new Set(d.queue); const list = S.pool.filter((p) => !taken.has(p.id) && matchFilter(p));
  return filterBar() + `<div class="plist" data-keep-scroll="plist">${list.slice(0, 120).map((p) => playerLine(p, `<button class="btn sm ghost" data-act="q-add" data-id="${p.id}" ${inQ.has(p.id) ? 'disabled' : ''} title="Add to queue">${inQ.has(p.id) ? '✓' : '＋'}</button><button class="btn sm pri" data-act="pick" data-id="${p.id}" ${myTurn ? '' : 'disabled'}>Draft</button>`)).join('') || '<div class="empty">No players match.</div>'}${list.length > 120 ? `<div class="empty small">Showing the top 120 of ${list.length} — use search or filters.</div>` : ''}</div>`;
}
function draftQueue(d, taken, myTurn) {
  const q = d.queue.map((id) => S.pmap.get(id)).filter((p) => p && !taken.has(p.id));
  return `<div class="plist"><div class="small mute" style="padding:10px 12px">When your timer runs out (or auto-pick is on), the draft takes the first available player here.</div>${q.map((p, i) => playerLine(p, `<button class="btn sm ghost" data-act="q-up" data-i="${i}" ${i ? '' : 'disabled'}>↑</button><button class="btn sm ghost" data-act="q-rm" data-id="${p.id}">✕</button><button class="btn sm pri" data-act="pick" data-id="${p.id}" ${myTurn ? '' : 'disabled'}>Draft</button>`)).join('') || '<div class="empty">Your queue is empty. Use ＋ on the Players tab.</div>'}</div>`;
}
function draftRoster(d) {
  const mineP = d.picks.filter((p) => p.team_id === myTeamId()).map((p) => S.pmap.get(p.player_id)).filter(Boolean);
  const by = (pos) => mineP.filter((p) => p.pos === pos);
  return `<div class="plist">${POS.map((pos) => `<div style="padding:8px 12px 2px" class="row">${posTag(pos)}<span class="mute small">${by(pos).length}${S.ov.league.settings.limits[pos] ? ' / max ' + S.ov.league.settings.limits[pos] : ''}</span></div>${by(pos).map((p) => playerLine(p, '')).join('')}`).join('')}</div>`;
}
function chatPanel() {
  return `<div class="chat"><div class="msgs" id="msgs" data-keep-scroll="msgs">${S.chat.map((m) => `<div class="msg"><b>${esc(m.name)}</b><span class="t">${new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span><div>${esc(m.text)}</div></div>`).join('') || '<div class="empty small">Trash talk goes here.</div>'}</div>
  <form class="cform" data-form="chat"><input name="text" class="grow" maxlength="300" placeholder="Say something…" autocomplete="off"><button class="btn">Send</button></form></div>`;
}

// ---------------------------------------------------------------- MY TEAM (lineup)
function teamView() {
  const t = S.team; if (!t) return '<div class="empty">Loading team…</div>';
  const mine = t.team.id === myTeamId(); const ro = S.ov.rounds;
  const r = S.round || 1; const R = t.rounds[r - 1]; const rd = ro[r - 1];
  const status = (x) => x.final ? 'Final' : x.started ? 'In progress' : x.known ? 'Kickoff ' + fmtTime(x.first) : 'Bracket TBD';
  const infoOf = (pid) => R.info[pid];
  const pl = Object.fromEntries(t.players.map((p) => [p.id, p]));
  const startersSet = new Set(R.starters.map((s) => s.pid).filter(Boolean));
  const slotRows = R.starters.map((s) => {
    const p = s.pid ? pl[s.pid] : null; const inf = p ? infoOf(p.id) : null;
    const lockedHere = inf?.locked;
    let sel;
    if (mine && S.ov.league.status !== 'setup' && S.ov.league.status !== 'drafting' && !rd.final) {
      const elig = t.players.filter((x) => (s.pos === 'FLEX' ? S.ov.league.settings.flex.includes(x.pos) : x.pos === s.pos));
      sel = `<select data-chg="slot" data-slot="${s.slot}" ${lockedHere ? 'disabled' : ''}><option value="">— empty —</option>${elig.map((x) => { const i = infoOf(x.id); const dis = !i.plays || (i.locked && x.id !== s.pid); return `<option value="${x.id}" ${x.id === s.pid ? 'selected' : ''} ${dis ? 'disabled' : ''}>${esc(x.name)} · ${x.pos} ${x.team}${i.game ? ' (' + i.game.opp + ')' : ''}${!i.plays ? ' — not playing' : i.locked ? ' 🔒' : ''}</option>`; }).join('')}</select>`;
    } else sel = p ? `<div class="who">${avatar(p)}<div style="min-width:0"><div class="n">${esc(p.name)}</div><div class="s">${p.team}</div></div></div>` : '<span class="dim">— empty —</span>';
    const sub = p && mine && !rd.final ? '' : '';
    return `<div class="slot ${p && inf && !inf.plays ? 'out-row' : ''}"><div>${posTag(s.pos)}${s.pos === 'FLEX' ? '' : ''}</div><div>${sel}${sub}</div>
      <div class="lk">${p && inf ? (inf.game ? `${inf.game.opp.startsWith('@') ? '' : 'vs '}${esc(inf.game.opp)}<div class="dim">${fmtTime(inf.game.kickoff)}${inf.locked ? ' 🔒' : ''}</div>` : inf.plays ? 'TBD' : '<span class="tag out">no game</span>') : ''}</div>
      <div class="ln small mute">${p && inf ? esc(inf.line) : ''}</div><div class="right"><span class="pts ${p && inf?.pts ? '' : 'zero'}">${p && inf ? f1(inf.pts) : '—'}</span></div></div>`;
  }).join('');
  const bench = t.players.filter((p) => !startersSet.has(p.id));
  const benchRows = bench.map((p) => { const i = infoOf(p.id); return `<div class="slot ${!i.plays ? 'out-row' : ''}"><div>${posTag(p.pos)}</div><div class="who">${avatar(p)}<div style="min-width:0"><div class="n">${esc(p.name)}${p.state === 'out' ? '<span class="tag out">Eliminated</span>' : ''}</div><div class="s">${p.team}</div></div></div>
    <div class="lk">${i.game ? esc(i.game.opp) : i.plays ? 'TBD' : 'no game'}</div><div class="ln small mute">${esc(i.line)}</div><div class="right"><span class="pts ${i.pts ? '' : 'zero'}">${f1(i.pts)}</span></div></div>`; }).join('');
  const selTeam = `<select data-chg="teamsel" style="min-width:200px">${S.ov.teams.map((x) => `<option value="${x.id}" ${x.id === t.team.id ? 'selected' : ''}>${esc(x.name)}${x.id === myTeamId() ? ' (you)' : ''}</option>`).join('')}</select>`;
  return `<div class="row between wrap" style="margin-bottom:14px"><div class="row">${selTeam}<span class="mute small">${esc(t.team.username)}</span></div><div class="row gap"><div class="right"><div class="small mute">Total</div><div class="big">${f1(t.total)}</div></div><div class="right"><div class="small mute">Players alive</div><div class="big">${t.alive}<span class="mute" style="font-size:14px">/${t.players.length}</span></div></div></div></div>
  <div class="rtabs" style="margin-bottom:16px">${t.rounds.map((x) => `<button class="rtab ${x.round === r ? 'on' : ''}" data-act="round" data-r="${x.round}"><span class="rp">${f1(x.total)}</span><div class="rn">${x.name}</div><div class="rs">${status(ro[x.round - 1])}</div></button>`).join('')}</div>
  <div class="card flush"><div style="padding:14px 14px 4px" class="row between"><h3>Starters · ${RN[r - 1]}</h3>${mine && !rd.final && S.ov.league.status === 'active' ? '<button class="btn sm" data-act="optimize">Auto-set best lineup</button>' : ''}</div>${slotRows}<div class="total"><span>Round total</span><span class="big">${f1(R.total)}</span></div></div>
  <div class="card flush" style="margin-top:16px"><div style="padding:14px 14px 4px" class="row between"><h3>Bench</h3><span class="small mute">${f1(R.benchPts)} pts left on the bench</span></div>${benchRows || '<div class="empty">No bench players.</div>'}</div>
  ${mine ? '<div class="small mute" style="margin-top:10px">Lineups lock player-by-player at kickoff. If a starter’s team is eliminated or on a bye, the best available bench player is slotted in automatically.</div>' : ''}`;
}

// ---------------------------------------------------------------- PLAYERS
function playersView() {
  if (!S.pool || !S.waivers) return '<div class="empty">Loading players…</div>';
  const w = S.waivers.info; const q = S.ui.q.trim().toLowerCase();
  let list = S.pool.filter((p) => matchFilter(p) && (S.ui.avail === 'all' || (S.ui.avail === 'avail' ? p.owner == null : p.owner != null)));
  const shown = S.ui.showAll ? list : list.slice(0, 100);
  const myId = myTeamId();
  const rows = shown.map((p) => {
    const owner = p.owner != null ? teamById(p.owner) : null;
    let act = '';
    if (p.owner == null && myId && S.ov.league.status === 'active') {
      const canAdd = w.open && p.r[w.round - 1]?.plays && !(p.r[w.round - 1]?.locked);
      act = canAdd ? `<button class="btn sm pri" data-act="claim" data-id="${p.id}">${w.processed ? 'Add' : 'Claim'}</button>` : `<button class="btn sm" disabled title="${w.open ? 'Not playing next round' : 'Waivers closed'}">—</button>`;
    }
    if (p.owner != null && p.owner !== myId && myId && S.ov.league.status === 'active') act = `<button class="btn sm" data-act="trade-with" data-team="${p.owner}" data-id="${p.id}">Trade</button>`;
    return `<tr class="hover ${p.state === 'out' ? 'out-row' : ''}"><td class="num dim">${p.rank}</td><td><div class="who">${avatar(p)}<div style="min-width:0"><div class="n">${esc(p.name)}${p.state === 'out' ? '<span class="tag out">Out</span>' : p.bye && p.state === 'bye' ? '<span class="tag bye">Bye</span>' : ''}</div><div class="s">${posTag(p.pos)} ${p.team}</div></div></div></td>
      <td class="num">${f1(p.proj)}</td>${p.r.map((x, i) => `<td class="num"><span class="pts ${x.pts ? '' : 'zero'}">${x.plays ? (x.pts ? f1(x.pts) : '–') : '<span class="dim">×</span>'}</span>${x.opp ? `<div class="dim" style="font-size:10px">${esc(x.opp)}</div>` : ''}</td>`).join('')}
      <td class="num"><b>${f1(p.total)}</b></td><td>${owner ? `<span class="small">${esc(owner.name)}</span>` : '<span class="pill">FA</span>'}</td><td class="right">${act}</td></tr>`;
  }).join('');
  const wtxt = !w.open ? 'Waivers are closed.' : w.processed ? `Waiver run is done for the ${w.name} round — free agents can be added instantly (first come, first served) until their kickoff.` : `Blind FAAB claims for the ${w.name} round process ${fmtTime(w.processAt)}.`;
  return `<div class="card" style="margin-bottom:14px"><div class="row between wrap"><div><b>${S.ov.league.status === 'active' ? 'Free agents & waivers' : 'Player pool'}</b><div class="small mute">${wtxt}${myId ? ` Your FAAB: <b>$${teamById(myId)?.faab ?? 0}</b>` : ''}</div></div></div></div>
  <div class="card flush">${filterBar(`<select data-chg="avail"><option value="avail" ${S.ui.avail === 'avail' ? 'selected' : ''}>Available</option><option value="all" ${S.ui.avail === 'all' ? 'selected' : ''}>All players</option><option value="rostered" ${S.ui.avail === 'rostered' ? 'selected' : ''}>Rostered</option></select>`)}
  <div class="scroll" data-keep-scroll="ptable"><table><thead><tr><th class="num">#</th><th>Player</th><th class="num">Proj</th>${RN.map((n) => `<th class="num">${n.replace('Conference', 'Conf')}</th>`).join('')}<th class="num">Total</th><th>Owner</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="10" class="empty">No players match.</td></tr>'}</tbody></table>
  ${list.length > shown.length ? `<div class="center" style="padding:12px"><button class="btn sm" data-act="show-all">Show all ${list.length}</button></div>` : ''}</div></div>
  <div class="small mute" style="margin-top:8px">“Proj” = fantasy points over the last 8 regular-season weeks. × = team not playing that round.</div>`;
}

// ---------------------------------------------------------------- TRADES
function tradeSide(list) { return list.map((p) => `<div class="row" style="padding:2px 0">${posTag(p.pos)} <b>${esc(p.name)}</b> <span class="mute small">${esc(p.team)}</span></div>`).join(''); }
function tradeCard(t) {
  const me = myTeamId(); const pending = t.status === 'pending';
  const incoming = pending && t.to_team === me, outgoing = pending && t.from_team === me;
  const cls = { pending: 'acc', accepted: 'live', declined: 'out', cancelled: '' }[t.status];
  return `<div class="card" style="margin-bottom:12px"><div class="row between wrap" style="margin-bottom:10px"><div><b>${esc(t.from_name)}</b> <span class="mute">→</span> <b>${esc(t.to_name)}</b> <span class="dim small">${fmtTime(t.ts)}</span></div><span class="pill ${cls}">${t.status}</span></div>
  <div class="grid2"><div><div class="small mute" style="margin-bottom:4px">${esc(t.from_name)} sends</div>${tradeSide(t.give)}</div><div><div class="small mute" style="margin-bottom:4px">${esc(t.to_name)} sends</div>${tradeSide(t.get)}</div></div>
  ${t.message ? `<div class="small mute" style="margin-top:10px">“${esc(t.message)}”</div>` : ''}
  ${incoming ? `<div class="row" style="margin-top:12px"><button class="btn pri" data-act="trade-accept" data-id="${t.id}">Accept</button><button class="btn" data-act="trade-decline" data-id="${t.id}">Decline</button></div>` : ''}
  ${outgoing ? `<div class="row" style="margin-top:12px"><button class="btn danger" data-act="trade-cancel" data-id="${t.id}">Cancel offer</button><span class="small mute">Waiting for ${esc(t.to_name)}…</span></div>` : ''}</div>`;
}
function tradesView() {
  if (!S.trades || !S.pool) return '<div class="empty">Loading trades…</div>';
  const me = myTeamId(); const active = S.ov.league.status === 'active';
  const pend = S.trades.filter((t) => t.status === 'pending'), done = S.trades.filter((t) => t.status !== 'pending');
  const mineP = pend.filter((t) => t.from_team === me || t.to_team === me), others = pend.filter((t) => t.from_team !== me && t.to_team !== me);
  return `<div class="row between wrap" style="margin-bottom:14px"><div><h2>Trades</h2><div class="small mute">Players can't be traded once their game has kicked off in the current round. Both rosters must stay within size and position limits.</div></div>${me && active ? '<button class="btn pri" data-act="trade-new">Propose a trade</button>' : ''}</div>
  ${mineP.length ? `<h3 style="margin:6px 0 10px">Needs your attention / yours</h3>${mineP.map(tradeCard).join('')}` : ''}
  ${others.length ? `<h3 style="margin:14px 0 10px">Other pending trades</h3>${others.map(tradeCard).join('')}` : ''}
  ${done.length ? `<h3 style="margin:14px 0 10px">History</h3>${done.map(tradeCard).join('')}` : ''}
  ${!S.trades.length ? `<div class="card empty">No trades yet.${active ? ' Propose one, or hit “Trade” next to a player on the Players tab.' : ''}</div>` : ''}`;
}
function tradeModal(m) {
  const mine = S.myTeam.players, theirs = m.theirs ? m.theirs.players : [];
  const chk = (side, p) => `<label class="row" style="padding:5px 0;cursor:pointer"><input type="checkbox" style="width:auto" data-chg="trade-chk" data-side="${side}" data-id="${p.id}" ${m[side].includes(p.id) ? 'checked' : ''}>${posTag(p.pos)} <span>${esc(p.name)}</span> <span class="mute small">${esc(p.team)}</span>${p.state === 'out' ? '<span class="tag out">Out</span>' : ''}</label>`;
  return `<div class="overlay" data-act="modal-bg"><form class="modal col" data-form="trade" style="width:min(760px,100%);max-height:92vh;overflow:auto"><h2>Propose a trade</h2>
    <label class="f">Trade with<select data-chg="trade-to"><option value="">Choose a manager…</option>${S.ov.teams.filter((t) => t.id !== myTeamId()).map((t) => `<option value="${t.id}" ${t.id === m.to ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
    <div class="grid2"><div><h3 style="margin-bottom:6px">You send</h3>${mine.map((p) => chk('give', p)).join('')}</div><div><h3 style="margin-bottom:6px">You get</h3>${m.to ? theirs.map((p) => chk('get', p)).join('') || '<div class="mute small">Loading…</div>' : '<div class="mute small">Pick a manager first.</div>'}</div></div>
    <label class="f">Message (optional)<input name="msg" maxlength="200" value="${esc(m.msg || '')}" data-chg="trade-msg"></label>
    <div class="row"><button class="btn pri grow" ${m.give.length && m.get.length ? '' : 'disabled'}>Send offer (${m.give.length} for ${m.get.length})</button><button type="button" class="btn" data-act="modal-close">Cancel</button></div></form></div>`;
}
async function openTrade(to, getIds) {
  if (!S.myTeam) S.myTeam = await api('GET', `/leagues/${S.lid}/teams/${myTeamId()}`);
  S.modal = { type: 'trade', to: to || null, give: [], get: getIds || [], msg: '', theirs: null };
  if (to) S.modal.theirs = await api('GET', `/leagues/${S.lid}/teams/${to}`);
  render();
}

// ---------------------------------------------------------------- STANDINGS
function standingsView() {
  const st = S.standings; if (!st) return '<div class="empty">Loading…</div>';
  const max = Math.max(1, ...st.map((t) => t.total));
  return `<div class="card flush"><table><thead><tr><th></th><th>Team</th>${RN.map((n) => `<th class="num">${n.replace('Conference', 'Conf')}</th>`).join('')}<th class="num" style="min-width:160px">Total</th><th class="num">Alive</th><th class="num">FAAB</th></tr></thead><tbody>
  ${st.map((t) => `<tr class="hover ${t.team_id === myTeamId() ? 'me' : ''}"><td class="rank ${t.rank === 1 ? 'r1' : ''}">${t.rank}</td><td><a href="#/l/${S.lid}/team/${t.team_id}" style="color:inherit"><b>${esc(t.name)}</b></a><div class="small mute">${esc(t.username)}</div></td>
  ${t.rounds.map((x) => `<td class="num">${x ? f1(x) : '<span class="dim">–</span>'}</td>`).join('')}<td class="num bar"><i style="width:${(t.total / max) * 100}%"></i><span class="big">${f1(t.total)}</span></td><td class="num">${t.alive}/${t.size}</td><td class="num">$${t.faab}</td></tr>`).join('')}</tbody></table></div>
  <div class="small mute" style="margin-top:10px">Highest combined score across all four rounds wins. “Alive” counts rostered players whose NFL team hasn’t been eliminated.</div>`;
}

// ---------------------------------------------------------------- WAIVERS
function waiversView() {
  const w = S.waivers; if (!w || !S.pool) return '<div class="empty">Loading…</div>';
  const info = w.info; const me = S.ov.me;
  const cl = w.claims.filter((c) => c.status === 'pending'), hist = w.claims.filter((c) => c.status !== 'pending');
  const pn = (id) => S.pmap.get(id)?.name || id;
  return `<div class="grid2"><div class="col"><div class="card"><h3>Status</h3>${info.open ? `<div><b>${info.name}</b> round · blind FAAB claims ${info.processed ? '<span class="pill">processed</span>' : `process <b>${fmtTime(info.processAt)}</b>`}</div>
      <div class="small mute" style="margin-top:6px">Highest bid wins; ties go to the team lower in the standings. Winning costs your bid. Find players on the <a href="#/l/${S.lid}/players">Players</a> tab.</div>` : '<div class="mute">No waiver window is open right now.</div>'}
      ${myTeamId() ? `<div style="margin-top:10px">Your FAAB balance: <span class="big">$${teamById(myTeamId())?.faab ?? 0}</span></div>` : ''}${me.commish && info.open && !info.processed ? '<button class="btn sm" style="margin-top:10px" data-act="process-waivers">Process claims now</button>' : ''}</div>
    <div class="card"><h3>Your pending claims</h3>${cl.map((c) => `<div class="row between" style="padding:6px 0"><div>Add <b>${esc(pn(c.add_id))}</b>${c.drop_id ? `, drop ${esc(pn(c.drop_id))}` : ''} · <b>$${c.bid}</b></div><button class="btn sm danger" data-act="cancel-claim" data-id="${c.id}">Cancel</button></div>`).join('') || '<div class="mute">None.</div>'}
      ${hist.length ? '<h3 style="margin-top:14px">Recent results</h3>' + hist.slice(0, 8).map((c) => `<div class="small" style="padding:3px 0">${c.status === 'won' ? '✅' : '❌'} ${esc(pn(c.add_id))} · $${c.bid}${c.note ? ` <span class="mute">— ${esc(c.note)}</span>` : ''}</div>`).join('') : ''}</div></div>
  <div class="card"><h3>League transactions</h3>${w.txns.map((t) => `<div style="padding:6px 0;border-bottom:1px solid #1d2840" class="small"><span class="dim">${new Date(t.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span> · ${esc(t.text)}</div>`).join('') || '<div class="mute">Nothing yet.</div>'}</div></div>`;
}

// ---------------------------------------------------------------- LEAGUE SETTINGS
function settingsView() {
  const { league, me, teams } = S.ov; const s = league.settings; const c = me.commish; const frozen = league.status !== 'setup';
  const num = (path, val, dis, w) => `<input type="number" step="any" data-path="${path}" value="${val}" ${dis || !c ? 'disabled' : ''} ${w ? `style="width:${w}"` : ''}>`;
  const sc = Object.entries(S.ov.scoringLabels).map(([k, label]) => `<label class="f">${esc(label)}${num('scoring.' + k, s.scoring[k], false)}</label>`).join('');
  return `<div class="grid2"><div class="col"><div class="card"><h3>Invite</h3><div class="row wrap"><span class="code">${esc(league.code)}</span><button class="btn sm" data-act="copy-invite">Copy link</button></div></div>
    <div class="card"><h3>Teams</h3>${teams.map((t) => `<div class="row between" style="padding:6px 0"><div><b>${esc(t.name)}</b> <span class="mute small">${esc(t.username)}${t.user_id === league.commish_id ? ' · commissioner' : ''}</span></div>${c && !frozen && t.user_id !== league.commish_id ? `<button class="btn sm danger" data-act="kick" data-id="${t.id}">Remove</button>` : ''}</div>`).join('')}
    ${myTeamId() ? `<form class="row" data-form="rename" style="margin-top:12px"><input name="name" class="grow" value="${esc(teamById(myTeamId()).name)}" maxlength="30"><button class="btn sm">Rename my team</button></form>` : ''}</div>
    <div class="card"><h3>How it works</h3><div class="small mute col"><div>Draft players only from the NFL teams in the playoffs. Set a lineup each round; a player scores only while their team is still playing.</div><div>Winner = most total points across the Wild Card, Divisional, Conference and Super Bowl rounds.</div><div>Between rounds, use FAAB to pick up free agents on surviving teams to replace players who were eliminated.</div><div>Scores come from public nflverse data and appear once it publishes each game’s stats (usually within hours of the final whistle).</div></div></div></div>
  <div class="card col"><h3>Settings ${c ? '' : '<span class="small dim">(read-only)</span>'}</h3>${frozen && c ? '<div class="small mute">The draft has started, so roster structure is locked. Scoring and multipliers can still be adjusted.</div>' : ''}
    <label class="f">League name<input id="s-name" value="${esc(league.name)}" ${c ? '' : 'disabled'}></label>
    <div class="setgrid"><label class="f">Max teams${num('max_teams', s.max_teams, frozen)}</label><label class="f">Seconds per pick${num('pick_secs', s.pick_secs, false)}</label><label class="f">FAAB budget ($)${num('faab_budget', s.faab_budget, frozen)}</label><label class="f">Waiver run (hrs before 1st kickoff)${num('waiver_hours_before', s.waiver_hours_before, false)}</label></div>
    <h3>Roster spots</h3><div class="setgrid">${Object.keys(s.roster).map((k) => `<label class="f">${k === 'BN' ? 'Bench' : k}${num('roster.' + k, s.roster[k], frozen)}</label>`).join('')}</div>
    <h3>Max per position</h3><div class="setgrid">${Object.keys(s.limits).map((k) => `<label class="f">${k}${num('limits.' + k, s.limits[k], frozen)}</label>`).join('')}</div>
    <h3>Round multipliers</h3><div class="setgrid">${RN.map((n, i) => `<label class="f">${n}${num('round_mult.' + i, s.round_mult[i], false)}</label>`).join('')}</div>
    <h3>Scoring</h3><div class="setgrid">${sc}</div>${c ? '<button class="btn pri" data-act="save-settings">Save settings</button>' : ''}</div></div>`;
}

// ---------------------------------------------------------------- ADMIN
function adminView() {
  const a = S.admin; if (!a) return '<div class="empty">Loading…</div>';
  return `<h2>Admin</h2><div class="mute" style="margin-bottom:14px">Import NFL data from nflverse and choose which teams made the playoffs. Playoff teams are detected automatically once the schedule lists playoff games — mark byes (1-seeds) by hand before that.</div>
  ${a.seasons.map((s) => `<div class="card" style="margin-bottom:16px"><div class="row between wrap"><div><h2>${s.season} ${s.replay ? '<span class="pill replay">replay</span>' : '<span class="pill live">current</span>'}</h2><div class="small mute">${s.meta ? `Imported ${new Date(s.meta.at).toLocaleString()} · ${s.meta.players} players · ${s.meta.games} playoff games · ${s.meta.stats} stat lines` : 'Not imported yet'}</div></div>
    <button class="btn pri" data-act="import" data-season="${s.season}">${s.meta ? 'Refresh data' : 'Import data'}</button></div>
    ${s.teams.length ? `<div style="margin-top:14px"><h3>Playoff teams</h3><div class="setgrid" style="grid-template-columns:repeat(auto-fill,minmax(120px,1fr));margin-top:10px">${s.teams.map((t) => `<div class="row" style="gap:6px"><label class="row" style="gap:6px;cursor:pointer"><input type="checkbox" data-ptm="${s.season}:${t.abbr}" ${t.in_playoffs ? 'checked' : ''} style="width:auto"><b>${t.abbr}</b></label><label class="row small mute" style="gap:3px;cursor:pointer"><input type="checkbox" data-bye="${s.season}:${t.abbr}" ${t.bye ? 'checked' : ''} style="width:auto">bye</label></div>`).join('')}</div><button class="btn" style="margin-top:12px" data-act="save-teams" data-season="${s.season}">Save playoff teams</button></div>` : ''}</div>`).join('')}`;
}

// ---------------------------------------------------------------- modal
function modalView() {
  const m = S.modal;
  if (m.type === 'claim') {
    const p = S.pmap.get(m.id); const w = S.waivers.info; const mt = S.myTeam; const full = mt.players.length >= S.ov.rosterSize; const faab = teamById(myTeamId()).faab;
    return `<div class="overlay" data-act="modal-bg"><form class="modal col" data-form="claim"><h2>${w.processed ? 'Add' : 'Claim'} ${esc(p.name)}</h2><div class="mute">${posTag(p.pos)} ${p.team} · proj ${f1(p.proj)}</div>
      <label class="f">Drop ${full ? '(required — roster full)' : '(optional)'}<select name="drop" ${full ? 'required' : ''}><option value="">${full ? 'Choose a player…' : '— nobody —'}</option>${mt.players.map((x) => `<option value="${x.id}">${esc(x.name)} · ${x.pos} ${x.team}${x.state === 'out' ? ' (eliminated)' : ''}</option>`).join('')}</select></label>
      ${w.processed ? '<div class="small mute">Waiver run is done — this is an instant free-agent add (no cost).</div>' : `<label class="f">FAAB bid (you have $${faab})<input name="bid" type="number" min="0" max="${faab}" value="0" style="width:120px"></label>`}
      <div class="row"><button class="btn pri grow">${w.processed ? 'Add player' : 'Submit claim'}</button><button type="button" class="btn" data-act="modal-close">Cancel</button></div></form></div>`;
  }
  if (m.type === 'trade') return tradeModal(m);
  return '';
}

// ---------------------------------------------------------------- MOCK DRAFT
const snakeTeam = (order, no) => { const T = order.length, r = Math.floor(no / T), i = no % T; return r % 2 === 0 ? order[i] : order[T - 1 - i]; };
S.mockCfg = { season: null, teams: 10, slot: 0, secs: 0 };

function mockView() {
  const m = S.mock;
  if (!m) return mockSetup();
  return m.status === 'done' ? mockResults() : mockRoom();
}
function mockSetup() {
  const c = S.mockCfg; if (!c.season) c.season = S.current && S.seasons.find((x) => x.season === S.current) ? S.current : S.seasons[0]?.season;
  const opts = S.seasons.map((x) => `<option value="${x.season}" ${x.season === c.season ? 'selected' : ''}>${x.season}${x.replay ? ' — replay (scores vs. the real playoffs)' : ' — current season'}</option>`).join('');
  return `<div class="grid2"><form class="card col" data-form="mock-start"><h2>Mock draft</h2><div class="mute">Practice against bots. Nothing is saved and it doesn't touch any league.</div>
    <label class="f">Season<select name="season" data-chg="mock-season">${opts}</select></label>
    <div class="grid2" style="gap:12px"><label class="f">Teams<select name="teams" data-chg="mock-teams">${[4, 6, 8, 10, 12, 14].map((n) => `<option ${n === c.teams ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <label class="f">Your pick<select name="slot"><option value="0">Random</option>${Array.from({ length: c.teams }, (_, i) => `<option value="${i + 1}" ${c.slot === i + 1 ? 'selected' : ''}>#${i + 1}</option>`).join('')}</select></label></div>
    <label class="f">Pick timer<select name="secs">${[[0, 'No timer'], [15, '15 seconds'], [30, '30 seconds'], [60, '60 seconds']].map(([v, n]) => `<option value="${v}" ${c.secs === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <button class="btn pri">Start mock draft</button></form>
  <div class="card"><h3>How it works</h3><div class="small mute col"><div>16-man rosters, snake draft, the same position limits as a real league. Bots draft by rank with a little randomness so every mock plays out differently.</div>
  <div>Before the NFL playoff field is set, the pool is the <b>top 14 teams by regular-season record</b> (the top 2 treated as byes) so you can practice early.</div>
  <div>When the season has real playoff results (the 2025 replay), your team and every bot are auto-lineuped each round and scored against what actually happened, so you can see which draft strategies win.</div></div></div></div>`;
}
async function mockStart(c) {
  const data = await api('GET', `/mock/pool?season=${c.season}`);
  if (!data.players.length) throw new Error('No players available for that season yet');
  const T = c.teams, me = (c.slot || 1 + Math.floor(Math.random() * T)) - 1;
  const size = Object.values(data.settings.roster).reduce((a, b) => a + b, 0);
  S.off = 0;
  S.mock = { cfg: { ...c }, data, pmap: new Map(data.players.map((p) => [p.id, p])), T, me, order: [...Array(T).keys()], size, picks: [], status: 'live', deadline: null, results: null };
  mockNext(); render();
}
const mockName = (m, i) => (i === m.me ? 'You' : `Bot ${i < m.me ? i + 1 : i}`);
function mockRoster(m, i) { return m.picks.filter((p) => p.team === i).map((p) => m.pmap.get(p.player_id)); }
function mockCan(m, i, p) { const st = m.data.settings; return !m.picks.some((x) => x.player_id === p.id) && mockRoster(m, i).filter((x) => x.pos === p.pos).length < (st.limits[p.pos] ?? 99); }
function mockBest(m, i, randomize) {
  const st = m.data.settings, mine = mockRoster(m, i), have = (pos) => mine.filter((p) => p.pos === pos).length;
  const remaining = m.size - mine.length, need = {};
  for (const pos of POS) need[pos] = Math.max(0, (st.roster[pos] || 0) - have(pos));
  const forced = remaining <= Object.values(need).reduce((a, b) => a + b, 0);
  const ok = (p) => {
    if (!mockCan(m, i, p)) return false;
    if (forced) return need[p.pos] > 0;
    if (p.pos === 'K' || p.pos === 'DEF') return remaining <= 5 && have(p.pos) < Math.max(1, st.roster[p.pos] || 0);
    if (p.pos === 'QB') return have('QB') < (st.roster.QB || 1) + 1;
    return true;
  };
  let c = m.data.players.filter(ok); if (!c.length) c = m.data.players.filter((p) => mockCan(m, i, p));
  if (!randomize) return c[0];
  const top = c.slice(0, 4), w = [5, 3, 2, 1].slice(0, top.length); let r = Math.random() * w.reduce((a, b) => a + b, 0);
  for (let k = 0; k < top.length; k++) { r -= w[k]; if (r <= 0) return top[k]; }
  return top[0];
}
function mockTotal(m) { return m.T * m.size; }
function mockNext() {
  const m = S.mock; if (!m || m.status !== 'live') return;
  clearTimeout(m.timer);
  if (m.picks.length >= mockTotal(m)) return mockFinish();
  const team = snakeTeam(m.order, m.picks.length);
  if (team === m.me) m.deadline = m.cfg.secs ? Date.now() + m.cfg.secs * 1000 : null;
  else { m.deadline = null; m.timer = setTimeout(() => { if (S.mock === m) { mockPick(m, team, mockBest(m, team, true), true); } }, 350); }
}
function mockPick(m, team, p, auto) {
  m.picks.push({ pick_no: m.picks.length, team, player_id: p.id, auto: team === m.me ? auto : false });
  mockNext(); if (parseRoute().page === 'mock') render();
}
async function mockFinish() {
  const m = S.mock; m.status = 'done';
  const rosters = m.order.map((i) => mockRoster(m, i).map((p) => p.id));
  try { m.results = await api('POST', '/mock/score', { season: m.cfg.season, rosters }); } catch (e) { toast(e.message, true); }
  render();
}
function lineupStrength(m, players) {
  const st = m.data.settings, used = new Set(); let sum = 0;
  const take = (pos) => { const c = players.filter((p) => !used.has(p.id) && (pos === 'FLEX' ? st.flex.includes(p.pos) : p.pos === pos)).sort((a, b) => b.proj - a.proj)[0]; if (c) { used.add(c.id); sum += c.proj / 8; } };
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'FLEX', 'K', 'DEF']) for (let k = 0; k < (st.roster[pos] || 0); k++) take(pos);
  return sum;
}
function mockRoom() {
  const m = S.mock, total = mockTotal(m), n = m.picks.length, team = snakeTeam(m.order, n), myTurn = team === m.me;
  const picks = new Map(m.picks.map((p) => [p.pick_no, p]));
  const taken = new Set(m.picks.map((p) => p.player_id));
  const list = m.data.players.filter((p) => !taken.has(p.id) && matchFilter(p));
  const mine = mockRoster(m, m.me), panel = S.ui.mpanel || 'players';
  const roster = POS.map((pos) => { const l = mine.filter((p) => p.pos === pos); return `<div style="padding:8px 12px 2px" class="row">${posTag(pos)}<span class="mute small">${l.length}${m.data.settings.limits[pos] ? ' / max ' + m.data.settings.limits[pos] : ''}</span></div>${l.map((p) => playerLine(p, '')).join('')}`; }).join('');
  return `<div class="card dbar"><div class="clock" data-mock="1" data-deadline="${myTurn && m.deadline ? m.deadline : ''}" data-paused="0">${m.cfg.secs && myTurn ? '--' : m.cfg.secs ? '…' : '∞'}</div>
    <div class="otc">On the clock<b>${mockName(m, team)}${myTurn ? ' <span class="pill acc">your pick</span>' : ''}</b></div><div class="otc">Pick<b>${Math.min(n + 1, total)} <span class="mute" style="font-size:13px">/ ${total}</span></b></div>
    <div class="grow"></div><span class="pill replay">Mock · ${m.cfg.season}${m.data.projected ? ' · projected field' : ''}</span><button class="btn sm" data-act="mock-auto" ${myTurn ? '' : 'disabled'}>Auto-pick</button><button class="btn sm danger" data-act="mock-quit">Quit</button></div>
  ${m.data.projected ? `<div class="banner"><span><b>Projected field.</b> The real playoff teams aren't set yet, so this pool is the top 14 teams by record: ${m.data.teams.join(', ')}.</span></div>` : ''}
  <div class="dlayout"><div class="card flush"><div class="board" data-keep-scroll="board">${boardHtml(m.order, (i) => mockName(m, i), m.me, picks, m.size, n >= total ? -1 : n, m.pmap)}</div></div>
  <div class="card flush"><div class="panel-tabs">${[['players', 'Players'], ['roster', `My roster (${mine.length})`]].map(([k, nme]) => `<button class="tab ${panel === k ? 'on' : ''}" data-act="mpanel" data-p="${k}">${nme}</button>`).join('')}</div>
  ${panel === 'players' ? filterBar() + `<div class="plist" data-keep-scroll="plist">${list.slice(0, 120).map((p) => playerLine(p, `<button class="btn sm pri" data-act="mock-pick" data-id="${p.id}" ${myTurn && mockCan(m, m.me, p) ? '' : 'disabled'} title="${mockCan(m, m.me, p) ? '' : 'Position limit reached'}">Draft</button>`)).join('') || '<div class="empty">No players match.</div>'}</div>` : `<div class="plist">${roster}</div>`}</div></div>`;
}
function mockResults() {
  const m = S.mock, res = m.results, has = m.data.hasResults;
  const rows = m.order.map((i) => { const pl = mockRoster(m, i); return { i, name: mockName(m, i), pl, str: lineupStrength(m, pl), sc: res ? res[i] : null }; });
  rows.sort((a, b) => (has && a.sc && b.sc ? b.sc.total - a.sc.total : b.str - a.str));
  const rank = rows.findIndex((r) => r.i === m.me) + 1; const mine = rows.find((r) => r.i === m.me);
  const verdict = has ? `You finished <b>${rank}${['st', 'nd', 'rd'][rank - 1] || 'th'}</b> of ${m.T} with <b>${f1(mine.sc?.total)}</b> points against the real ${m.cfg.season} playoffs.` : `Your lineup ranks <b>${rank}${['st', 'nd', 'rd'][rank - 1] || 'th'}</b> of ${m.T} on projected strength. Real scores show up once the playoffs are played.`;
  return `<div class="row between wrap" style="margin-bottom:14px"><div><h2>Mock draft complete</h2><div class="mute">${verdict}</div></div><div class="row"><button class="btn pri" data-act="mock-again">Draft again</button><button class="btn" data-act="mock-quit">Change setup</button></div></div>
  <div class="card flush" style="margin-bottom:16px"><table><thead><tr><th></th><th>Team</th><th class="num" title="Best lineup, average points per game over the last 8 regular-season weeks">Strength</th>${has ? RN.map((n) => `<th class="num">${n.replace('Conference', 'Conf')}</th>`).join('') + '<th class="num">Total</th>' : ''}</tr></thead><tbody>
  ${rows.map((r, k) => `<tr class="${r.i === m.me ? 'me' : ''}"><td class="rank ${k === 0 ? 'r1' : ''}">${k + 1}</td><td><b>${esc(r.name)}</b></td><td class="num">${f1(r.str)}</td>${has && r.sc ? r.sc.rounds.map((x) => `<td class="num">${f1(x)}</td>`).join('') + `<td class="num"><b>${f1(r.sc.total)}</b></td>` : has ? '<td colspan="5"></td>' : ''}</tr>`).join('')}</tbody></table></div>
  <div class="card flush"><div style="padding:14px 14px 6px"><h3>Your roster</h3></div>${mine.pl.sort((a, b) => POS.indexOf(a.pos) - POS.indexOf(b.pos) || a.rank - b.rank).map((p) => playerLine(p, has ? `<span class="stat"><b>${f1(p.total)}</b><div class="dim" style="font-size:10px">playoff pts</div></span>` : '')).join('')}</div>
  ${has ? '<div class="small mute" style="margin-top:10px">Each team is auto-lineuped every round with its best available players (by regular-season form), using default scoring. Real leagues let you set lineups and use FAAB, so you can do better.</div>' : ''}`;
}

// ---------------------------------------------------------------- timers
function tickTimers() {
  document.querySelectorAll('[data-deadline]').forEach((el) => {
    if (el.dataset.mock && !el.dataset.deadline) return; // mock draft: untimed or a bot's turn
    const dl = Number(el.dataset.deadline);
    let ms = dl ? dl - (Date.now() + S.off) : Number(el.dataset.paused);
    ms = Math.max(0, ms); const s = Math.ceil(ms / 1000);
    el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; el.classList.toggle('low', !!dl && s <= 10);
  });
}
setInterval(tickTimers, 250);
setInterval(() => { const m = S.mock; if (m && m.status === 'live' && m.deadline && Date.now() > m.deadline && snakeTeam(m.order, m.picks.length) === m.me) mockPick(m, m.me, mockBest(m, m.me, false), true); }, 300);

// ---------------------------------------------------------------- actions
const reload = async () => { await loadLeague(); render(); };
const post = (p, b) => api('POST', `/leagues/${S.lid}${p}`, b);
const ACTIONS = {
  logout: async () => { await api('POST', '/logout'); S.me = null; closeWs(); location.hash = ''; render(); },
  'auth-toggle': (el, e) => { e.preventDefault(); S.ui.auth = S.ui.auth === 'login' ? 'register' : 'login'; render(); },
  tab: (el) => go(`#/l/${S.lid}/${el.dataset.tab}${el.dataset.tab === 'team' ? '' : ''}`),
  sim: guard(async (el) => { await post('/sim', { now: Number(el.dataset.t) }); await reload(); toast('Clock moved'); }),
  randomize: guard(async () => { await post('/draft/randomize'); await reload(); }),
  move: guard(async (el) => { const ids = S.draft.teams.map((t) => t.id); const i = Number(el.dataset.i), j = i + Number(el.dataset.d); [ids[i], ids[j]] = [ids[j], ids[i]]; await post('/draft/order', { order: ids }); await reload(); }),
  'start-draft': guard(async () => { await post('/draft/start'); await reload(); }),
  pause: guard(async () => { await post('/draft/pause'); await reload(); }),
  resume: guard(async () => { await post('/draft/resume'); await reload(); }),
  panel: (el) => { S.ui.panel = el.dataset.p; render(); },
  pos: (el) => { S.ui.pos = el.dataset.p; render(); },
  'show-all': () => { S.ui.showAll = true; render(); },
  pick: guard(async (el) => { const p = S.pmap.get(el.dataset.id); if (!confirm(`Draft ${p.name} (${p.pos}, ${p.team})?`)) return; await post('/draft/pick', { player_id: p.id }); await reload(); }),
  'q-add': guard(async (el) => { await saveQueue([...S.draft.queue, el.dataset.id]); }),
  'q-rm': guard(async (el) => { await saveQueue(S.draft.queue.filter((x) => x !== el.dataset.id)); }),
  'q-up': guard(async (el) => { const q = [...S.draft.queue]; const i = Number(el.dataset.i); [q[i - 1], q[i]] = [q[i], q[i - 1]]; await saveQueue(q); }),
  'copy-invite': async () => { const url = `${location.origin}/#/join/${S.ov.league.code}`; try { await navigator.clipboard.writeText(`Join my playoff fantasy league: ${url}  (code ${S.ov.league.code})`); toast('Invite link copied'); } catch { toast(`Code: ${S.ov.league.code}`); } },
  round: (el) => { S.round = Number(el.dataset.r); render(); },
  optimize: guard(async () => { await optimizeLineup(); }),
  claim: (el) => { S.modal = { type: 'claim', id: el.dataset.id }; render(); },
  'trade-new': guard(async () => { await openTrade(null, []); }),
  'trade-with': guard(async (el) => { await openTrade(Number(el.dataset.team), [el.dataset.id]); }),
  'trade-accept': guard(async (el) => { await post(`/trades/${el.dataset.id}/accept`); await reload(); toast('Trade accepted — rosters updated'); }),
  'trade-decline': guard(async (el) => { await post(`/trades/${el.dataset.id}/decline`); await reload(); }),
  'trade-cancel': guard(async (el) => { await post(`/trades/${el.dataset.id}/cancel`); await reload(); }),
  mpanel: (el) => { S.ui.mpanel = el.dataset.p; render(); },
  'mock-pick': guard(async (el) => { const m = S.mock, p = m.pmap.get(el.dataset.id); if (snakeTeam(m.order, m.picks.length) !== m.me) return; if (!mockCan(m, m.me, p)) { toast(`Roster limit for ${p.pos} reached`, true); return; } mockPick(m, m.me, p, false); }),
  'mock-auto': () => { const m = S.mock; if (m && snakeTeam(m.order, m.picks.length) === m.me) mockPick(m, m.me, mockBest(m, m.me, false), true); },
  'mock-quit': () => { if (S.mock) { clearTimeout(S.mock.timer); } S.mock = null; render(); },
  'mock-again': guard(async () => { const c = S.mock.cfg; clearTimeout(S.mock.timer); await mockStart({ ...c, slot: 0 }); }),
  'modal-close': () => { S.modal = null; render(); },
  'modal-bg': (el, e) => { if (e.target === el) { S.modal = null; render(); } },
  'cancel-claim': guard(async (el) => { await api('DELETE', `/leagues/${S.lid}/waivers/${el.dataset.id}`); await reload(); }),
  'process-waivers': guard(async () => { await post('/waivers/process'); await reload(); toast('Waivers processed'); }),
  kick: guard(async (el) => { if (!confirm('Remove this team from the league?')) return; await api('DELETE', `/leagues/${S.lid}/teams/${el.dataset.id}`); await reload(); }),
  'save-settings': guard(async () => {
    const s = { roster: {}, limits: {}, scoring: {}, round_mult: [] };
    document.querySelectorAll('[data-path]').forEach((i) => { if (i.disabled) return; const [a, b] = i.dataset.path.split('.'); const v = Number(i.value); if (b == null) s[a] = v; else if (a === 'round_mult') s.round_mult[Number(b)] = v; else s[a][b] = v; });
    await api('PUT', `/leagues/${S.lid}/settings`, { name: $('#s-name').value, settings: s }); await reload(); toast('Settings saved');
  }),
  import: guard(async (el) => { el.disabled = true; el.textContent = 'Importing… (can take ~30s)'; try { const r = await api('POST', '/admin/import', { season: Number(el.dataset.season) }); toast(`Imported ${r.players} players, ${r.games} playoff games`); } finally { S.admin = await api('GET', '/admin/status'); S.me = (await api('GET', '/me')).user; const me = await api('GET', '/me'); S.seasons = me.seasons; render(); } }),
  'save-teams': guard(async (el) => {
    const season = el.dataset.season; const teams = [...document.querySelectorAll(`[data-ptm^="${season}:"]`)].map((c) => { const abbr = c.dataset.ptm.split(':')[1]; return { abbr, in_playoffs: c.checked, bye: document.querySelector(`[data-bye="${season}:${abbr}"]`).checked }; });
    await api('POST', '/admin/playoff-teams', { season: Number(season), teams }); toast('Saved'); S.admin = await api('GET', '/admin/status'); render();
  }),
};
async function saveQueue(ids) { await api('PUT', `/leagues/${S.lid}/draft/queue`, { ids }); S.draft.queue = ids.filter((x, i) => ids.indexOf(x) === i); render(); }

async function saveSlots(slots) { await api('PUT', `/leagues/${S.lid}/lineup`, { round: S.round, slots }); await loadLeague(); render(); }
async function optimizeLineup() {
  const t = S.team, R = t.rounds[S.round - 1], slots = {}, used = new Set();
  const pl = Object.fromEntries(t.players.map((p) => [p.id, p]));
  for (const s of R.starters) if (s.pid && R.info[s.pid].locked) { slots[s.slot] = s.pid; used.add(s.pid); }
  const flex = S.ov.league.settings.flex;
  for (const s of R.starters) {
    if (slots[s.slot]) continue;
    const c = t.players.filter((p) => !used.has(p.id) && R.info[p.id].plays && !R.info[p.id].locked && (s.pos === 'FLEX' ? flex.includes(p.pos) : p.pos === s.pos)).sort((a, b) => b.proj - a.proj)[0];
    slots[s.slot] = c ? c.id : null; if (c) used.add(c.id);
  }
  await saveSlots(slots); toast('Lineup set');
}

document.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el && !el.disabled) ACTIONS[el.dataset.act]?.(el, e); });
document.addEventListener('input', (e) => { if (e.target.dataset.chg === 'q') { S.ui.q = e.target.value; render(); } });
document.addEventListener('change', guard(async (e) => {
  const el = e.target, k = el.dataset.chg;
  if (k === 'autopick') { await post('/draft/autopick', { on: el.checked }); await reload(); }
  else if (k === 'trade-to') { S.modal.to = Number(el.value) || null; S.modal.get = []; S.modal.theirs = S.modal.to ? await api('GET', `/leagues/${S.lid}/teams/${S.modal.to}`) : null; render(); }
  else if (k === 'trade-chk') { const a = S.modal[el.dataset.side]; const i = a.indexOf(el.dataset.id); if (el.checked && i < 0) a.push(el.dataset.id); if (!el.checked && i >= 0) a.splice(i, 1); render(); }
  else if (k === 'trade-msg') { S.modal.msg = el.value; }
  else if (k === 'mock-season') { S.mockCfg.season = Number(el.value); }
  else if (k === 'mock-teams') { S.mockCfg.teams = Number(el.value); S.mockCfg.slot = 0; render(); }
  else if (k === 'avail') { S.ui.avail = el.value; render(); }
  else if (k === 'teamsel') { go(`#/l/${S.lid}/team/${el.value}`); }
  else if (k === 'slot') {
    const t = S.team, R = t.rounds[S.round - 1], slots = Object.fromEntries(R.starters.map((s) => [s.slot, s.pid]));
    const prev = slots[el.dataset.slot], next = el.value || null;
    if (next) { const other = Object.keys(slots).find((x) => slots[x] === next && x !== el.dataset.slot); if (other) { const pp = t.players.find((p) => p.id === prev); const slotObj = R.starters.find((s) => s.slot === other); const elig = pp && (slotObj.pos === 'FLEX' ? S.ov.league.settings.flex.includes(pp.pos) : slotObj.pos === pp.pos); slots[other] = elig && !R.info[prev]?.locked ? prev : null; } }
    slots[el.dataset.slot] = next;
    try { await saveSlots(slots); } catch (err) { toast(err.message, true); await reload(); }
  }
}));
document.addEventListener('submit', guard(async (e) => {
  const form = e.target.closest('[data-form]'); if (!form) return; e.preventDefault();
  const v = Object.fromEntries(new FormData(form));
  const k = form.dataset.form;
  if (k === 'auth') { await api('POST', S.ui.auth === 'register' ? '/register' : '/login', v); const me = await api('GET', '/me'); S.me = me.user; S.seasons = me.seasons; S.current = me.current; await afterAuth(); }
  else if (k === 'create') { const r = await api('POST', '/leagues', { name: v.name, team_name: v.team_name || undefined, season: Number(v.season) }); go(`#/l/${r.id}/draft`); }
  else if (k === 'join') { const r = await api('POST', '/leagues/join', { code: v.code, team_name: v.team_name || undefined }); go(`#/l/${r.id}/draft`); }
  else if (k === 'mock-start') { S.mockCfg = { season: Number(v.season), teams: Number(v.teams), slot: Number(v.slot), secs: Number(v.secs) }; await mockStart(S.mockCfg); }
  else if (k === 'chat') { form.reset(); await post('/chat', { text: v.text }); }
  else if (k === 'rename') { await api('PUT', `/leagues/${S.lid}/team`, { name: v.name }); await reload(); toast('Renamed'); }
  else if (k === 'trade') { await post('/trades', { to_team: S.modal.to, give: S.modal.give, get: S.modal.get, message: v.msg || '' }); S.modal = null; toast('Trade offer sent'); if (S.tab !== 'trades') go(`#/l/${S.lid}/trades`); else await reload(); }
  else if (k === 'claim') {
    const w = S.waivers.info;
    if (w.processed) await post('/pickup', { add_id: S.modal.id, drop_id: v.drop || null });
    else await post('/waivers', { add_id: S.modal.id, drop_id: v.drop || null, bid: Number(v.bid || 0) });
    S.modal = null; toast(w.processed ? 'Player added' : 'Claim submitted'); await reload();
  }
}));

// ---------------------------------------------------------------- boot
async function afterAuth() {
  const code = sessionStorage.getItem('pf-join'); sessionStorage.removeItem('pf-join');
  if (code && S.me) { try { const r = await api('POST', '/leagues/join', { code }); location.hash = `#/l/${r.id}/draft`; return; } catch (e) { toast(e.message, true); location.hash = ''; } }
  await route();
}
(async () => {
  try { const me = await api('GET', '/me'); S.me = me.user; S.seasons = me.seasons; S.current = me.current; } catch {}
  const m = location.hash.match(/^#\/join\/(\w+)/);
  if (m) { sessionStorage.setItem('pf-join', m[1]); if (S.me) return afterAuth(); location.hash = ''; }
  await route();
})();
