# Krikbuzz Live

A live cricket match centre: ball-by-ball scores over WebSocket, over predictions, fan chat, AI commentary and "Ask the match". A simulator bowls the `demo` match forever, one ball every 2.5 seconds.

## Run it

Needs Node 20 or newer. No database or keys are required to start.

```bash
npm install
```
```bash
npm run build
```
```bash
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=choose-one npm start
```

Open http://localhost:8080. For development with reload, use `npm run dev` and open http://localhost:5173.

To run two instances with Postgres, Redis and a load balancer, copy `.env.example` to `.env`, fill it in, then:

```bash
docker compose up --build
```

## Settings

All are optional and listed in `.env.example`.

| Variable | Without it |
|---|---|
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Nobody can use the admin endpoint |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | Commentary uses the phrase bank, Ask matches keywords, chat uses word rules |
| `DATABASE_URL` | Embedded Postgres in `DATA_DIR`, for one instance only |
| `REDIS_URL` | In-process messaging, for one instance only |

## Requirements covered

| | Where |
|---|---|
| M1 Auth and roles | `server/src/auth.ts`, `server/src/app.ts` |
| M2 Live feed and scorecard | `shared/engine.ts`, `server/src/store.ts` |
| M3 Realtime and replay | `server/src/hub.ts`, `web/src/live.ts` |
| M4 Predictions | `shared/engine.ts`, `Store.predict` and `settle` in `server/src/store.ts` |
| M5 Chat | `server/src/ai/moderation.ts`, limiter in `server/src/bus.ts` |
| M6 AI | `server/src/ai/` |
| M7 Product quality | `web/src/` |
| G1 Two instances over Redis | `server/src/bus.ts`, `docker-compose.yml` |
| G2 AI innings summary | `server/src/ai/summary.ts` |
| Bonus | Wicket push (`server/src/push.ts`), offline scorecard (`web/public/sw.js`), voice Ask (`web/src/Social.tsx`) |

## API

Send `Authorization: Bearer <token>` where a login is needed. Errors are `{ "error": "message", "code": "machine_code" }`.

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{email, password, name}` gives `{token, user}`. 409 if the email is taken |
| `POST /api/auth/login` | `{email, password}` gives `{token, user}`. 401 if wrong, 429 after repeated failures |
| `GET /api/matches`, `GET /api/matches/:id` | List; full scorecard, `lastSeq` and `nextOver` |
| `GET /api/matches/:id/balls?since=<seq>` | `{balls}`, every stored ball after `seq` |
| `WS /ws?matchId=<id>&since=<seq>` | Replays every ball after `seq`, then live. Without `since`, starts live |
| `POST /api/matches/:id/predictions` | Login. `{innings, over, bucket}`. 409 if locked or already predicted |
| `GET /api/matches/:id/predictions` | Login. Your recent `predictions` and leaderboard `standing` |
| `GET /api/matches/:id/leaderboard` | `{leaderboard}`, the top 500 fans |
| `POST /api/matches/:id/chat` | Login. `{text}`. 422 if blocked, 429 over 5 messages in 10 seconds |
| `GET /api/matches/:id/chat` | Recent messages |
| `POST /api/matches/:id/ask` | Login. `{question}` gives `{answer, grounded, queries}` |
| `POST /api/matches/:id/simulate` | Admin. `{event: "wicket"}` forces the next ball, `{balls: 6}` bowls at once, `{action: "start"}` starts an upcoming match, `{intervalMs: 1000}` changes the pace |

Over numbers start at 1, so `over: 5` is the balls shown as 4.1 to 4.6. `nextOver` in `GET /api/matches/demo` always gives the one to predict.

WebSocket messages have a `type`. Only deliveries use `ball` and carry `seq`; the others are `hello`, `commentary`, `chat`, `over_result`, `leaderboard`, `summary` and `presence`.

## Tests

```bash
npm test
```

Check a running server, local or deployed, against the contract in the brief:

```bash
npm run test:contract -- https://your-host
```
```bash
npm run loadtest -- --url https://your-host --clients 50
```

CI runs all of these, with the last two against two instances sharing Postgres and Redis.

How it works, and the reasoning behind it: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
