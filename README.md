# Playoff Fantasy

Fantasy football for the NFL playoffs. Draft only players on playoff teams, set a lineup each round, and watch your roster shrink as teams are eliminated. Most total points across Wild Card, Divisional, Conference and Super Bowl wins.

## What's in it
- Accounts, leagues, invite codes (`#/join/CODE` links)
- Live snake draft: timer, queue, auto-pick, pause/resume, draft board, chat, commissioner-set order
- Lineups per round with player-by-player kickoff locks, and automatic bench substitution when a starter's team is out or on a bye
- Blind FAAB waivers between rounds (processed automatically before the round's first kickoff), then first-come free-agent adds
- Offense only: QB, RB, WR, TE and a FLEX (no kickers or defenses). Fully configurable roster slots, position limits, scoring (every stat), per-round multipliers, pick clock, FAAB budget
- Trades between managers: propose, accept, decline, cancel. Blocked for players whose game has kicked off, and when a roster would go over its size or position limits
- Mock drafts against bots for any season. On a replay season your team and every bot are scored against the real playoffs; before the playoff field exists, the pool is the top 14 teams by record
- Standings with per-round totals and "players still alive"
- **Replay leagues**: pick a past season and the commissioner gets a simulated clock to fast-forward through that year's real playoffs. This is how you test everything before the real thing.

Data comes from [nflverse](https://github.com/nflverse/nflverse-data) (free, no API key).

## Run it
Needs Node 22.13+.
```bash
npm install
npm start          # http://localhost:3000, imports NFL data on first boot
npm test           # end-to-end test (server must be running): 4 managers draft and play the 2025 playoffs
```
The first account you register becomes the admin.

## Deploy
Any host that runs Node and has a persistent disk works. `Dockerfile` and `render.yaml` are included. Mount a volume at `/app/data` (SQLite database + data cache live there). Env vars: `PORT`, `DB_PATH`, `ADMIN_USERS`, `COOKIE_SECURE=1` (behind HTTPS), `AUTO_IMPORT=0` to disable background data refresh.

## Running the real thing (admin checklist)
1. After Week 18: open **Admin**, press **Refresh data** for the current season. Playoff teams are detected as soon as nflverse lists playoff games. Until then (or to mark the two 1-seed byes) tick the teams by hand and **Save playoff teams**.
2. Create the league, share the code, draft before Wild Card weekend.
3. Between rounds the server re-imports stats every 30 minutes and processes waivers by itself.

## Known limits
- Scores update when nflverse publishes a game's stats (typically a few hours after it ends), not play-by-play.
- Total-points format only (no head-to-head matchups, by design). Trades have no commissioner veto.
- Single process + SQLite: great for friends-and-family leagues, not for thousands of users.
