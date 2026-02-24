# Nero Party

A real-time listening party game where friends join a room, submit songs, vote by round, and compete on a live leaderboard.

## Getting Started

### Prerequisites

- Node.js 20+ (or 22 LTS)
- npm
- Postgres 14+
- Redis (optional but recommended for cache-backed reconnect/session lookups)

### Installation

```bash
# Install monorepo dependencies
npm install

# Create your local env
cp .env.example .env

# Generate Prisma client + apply schema
cd backend
npx prisma generate
npx prisma migrate dev --name init_party_persistence
cd ..

# Start backend + frontend
npm run dev
```

This starts:
- Backend: `http://localhost:3000`
- Frontend: `http://localhost:5173`

## Environment Variables

- `PORT`: backend port (default `3000`)
- `DATABASE_URL`: Postgres connection string (required for persistence)
- `REDIS_URL`: Redis connection string (optional, requires `cd backend && npm install redis`)
- `CORS_ORIGINS`: allowed frontend origins for backend CORS/socket (`*` for open LAN dev, or comma-separated list)
- `HOST_TRANSFER_GRACE_MS`: milliseconds host can be disconnected before host ownership transfers to another player (default `15000`)
- `VITE_SOCKET_URL`: optional explicit socket backend URL for frontend. If empty, frontend uses `http(s)://<current-hostname>:3000`.
- `SPOTIFY_CLIENT_ID`: Spotify app client ID
- `SPOTIFY_CLIENT_SECRET`: Spotify app client secret
- `SPOTIFY_REDIRECT_URI`: Spotify OAuth redirect URI (e.g. `http://127.0.0.1:3000/api/spotify/callback`)
- `SPOTIFY_MARKET`: market for Spotify search/track lookups (default `US`)

## Multi-Device Testing (LAN)

1. Set `CORS_ORIGINS=*` in root `.env` (or set specific origins).
2. Start app from project root:
   - `npm run dev`
3. Get your machine IP:
   - `ipconfig getifaddr en0`
4. On other devices in the same network, open:
   - `http://<your-ip>:5173`

## Core Features

- Landing page with `Create a party` and `Join a party`
- Random numeric party IDs and shareable `/party/:id` routes
- Required username per session
- Spotify-backed song validation with autocomplete
- Host Spotify Connect OAuth + device playback during voting rounds
- Lobby roster with live presence
- Host-controlled game start and end-between-rounds
- 1-minute submission phase per round
- Auto-advance to voting when everyone submits or timer ends
- Randomized song order for voting
- Voting scale `1-4`, with self-vote prevention
- Round winner scoring and final leaderboard
- Reconnect recovery with persisted reconnect tokens
- Host transfer recovery when host disconnects past grace window
- Persistence via Postgres + optional Redis cache

## Project Structure

```text
nero-party/
├── backend/
│   ├── prisma/
│   └── src/
└── frontend/
    └── src/
```

## Tech Stack

- Backend: Express, Socket.IO, Prisma, Postgres, Redis (optional)
- Frontend: React, Vite, TailwindCSS
