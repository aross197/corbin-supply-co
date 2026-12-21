# UNO Arena

Real-time multiplayer UNO with private rooms, quick match, reconnection, and a leaderboard.

Live multiplayer needs a Node.js host (GitHub Pages is static-only and cannot run Socket.IO).

## Features

- Create / join rooms by code
- Quick match queue
- Full UNO rules (skip, reverse, +2, wild, +4, UNO call + catch)
- Reconnect with the same player ID
- Persistent SQLite leaderboard (wins / win rate)
- Mobile-friendly UI

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000

## Deploy (recommended: Render free tier)

1. Push this repo to GitHub (already done if you're reading this).
2. Go to [https://render.com](https://render.com) → **New** → **Web Service**.
3. Connect the `corbin-supply-co` (or renamed) repository.
4. Settings:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance type**: Free
5. Click **Create Web Service**.

Render will give you a public URL like `https://uno-arena-xxxx.onrender.com`.

> Free instances spin down after inactivity. First load after idle can take ~30–50 seconds.

### Optional: persistent disk (keeps leaderboard across restarts)

On Render, add a **Disk** mounted at `/data` and set the environment variable:

```
DB_PATH=/data/uno-arena.sqlite
```

Then the server will use that path (see note in `server.js` if you want to enable it).

## Other hosts

Works on Railway, Fly.io, Glitch, or any Node host that supports native modules (`better-sqlite3`).

## Repo layout

| File          | Purpose                          |
|---------------|----------------------------------|
| `server.js`   | Full game server + embedded UI   |
| `package.json`| Dependencies & start script      |
| `README.md`   | This file                        |

## How to play

1. Enter a name → **Create Room** or **Quick Match**.
2. Share the room code with friends.
3. Host presses **Start** when 2–4 players are ready.
4. Match colors / numbers, call UNO, catch others who forget.

Have fun.
