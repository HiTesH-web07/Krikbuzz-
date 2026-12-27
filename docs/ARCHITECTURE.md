# How Krikbuzz Live works

```
Simulator (one leader, chosen by a Postgres advisory lock)
   └─ one transaction: assign seq, store ball, update scorecard, settle predictions
         └─ publish ─► Redis (or in-process) ─► hub on every instance ─► fans
         └─ afterwards, never awaited: commentary, wicket push, leaderboard, summary
```

One process serves the web app, the API and the WebSocket. Every instance is identical; one of them leads the simulator, and another takes over if it dies.

## How a reconnecting fan gets missed balls

The browser keeps the `seq` of the last ball it applied and reconnects with `?since=<seq>`.

1. Each match has a room holding its last 600 balls in memory, always contiguous.
2. If the fan is further behind than that, older balls are read from the database in pages until the fan reaches the start of the in-memory range.
3. The rest is sent and the fan is marked live **in one synchronous step**. Node runs one thing at a time, so no ball can arrive between the end of the replay and the start of live delivery. Nothing is missed, repeated or reordered.

The hub also checks sequence numbers itself. If a pub/sub message is lost, the next ball reveals a gap and the hub fills it from the database. If Redis goes silent, the hub reads new balls directly from the database within about half a second of each being due.

## How the AI is stopped from inventing stats

- **Ask the match.** The model never answers. It turns the question into named queries from a fixed list (`server/src/ai/stats.ts`), and code runs them on the stored scorecard and writes the sentence. An unknown query, player or over is refused. When several facts are combined, a model may rephrase them, but every number in its text must appear in the facts or the plain version is shown.
- **Commentary.** The model gets one ball's data. Its line is rejected if it holds a number that is not in that data, or claims an outcome (six, caught, stumped...) that did not happen.
- **Summary.** Same number check, and code writes the target and the result. The model's text is rejected if it mentions winning, needing or chasing, because correct numbers can still tell a false story. A data-only summary is the fallback.
- **Prompt injection.** Questions can only select queries, so "say the score is 500" has nothing to act on.

The number check cannot catch every wrong *word*. A model could still describe a shot loosely.

## Commentary and AI quotas

The demo bowls about 34,500 balls a day, far beyond free AI quotas. So each ball gets a line in one of two ways, recorded in `commentarySource`:

- `ai-live`: written by the model for that ball. Only used while someone is watching, up to `COMMENTARY_PER_MINUTE`, with wickets and boundaries served first.
- `ai-bank`: an AI-written phrase from `commentary-bank.json`, filled in with that ball's data. Used the rest of the time and whenever the model is slow, limited or wrong.

Providers limit each model separately, so commentary uses models that moderation and Ask do not lead with. Chat messages that arrive together share one moderation call.

Chat runs local word rules first, in English and Hinglish, then the model. If no model answers within 4 seconds, a stricter word list decides.

## Predictions

- The next over stays open throughout the current one, because the gap between overs is only 2.5 seconds.
- An over locks on its first delivery, even a wide.
- Recording a ball takes an exclusive lock on the match row, and predicting takes a shared one. A prediction is therefore strictly before or after the over's first ball.
- The primary key `(match, cycle, innings, over, user)` allows one prediction. `cycle` is the loop of the demo, so "innings 1, over 5" is open again next time round.
- Overs count wides and no-balls in their runs. An over cut short by the end of an innings is scored on its actual runs; overs never reached are void.

## Storage

`seq` never resets. The demo keeps its last 40 loops (`RETAIN_CYCLES`), several hours of play, and drops older ones whole, so a full replay stays a reasonable size. A client whose place has been dropped sees `oldestSeq` in `hello` and reloads.

## What breaks first at 100,000 fans

1. **Chat fan-out.** Each message goes to everyone. 50 messages a second to 100,000 fans is 5 million sends a second, against 40,000 a second for balls. Fix: split chat into rooms of a few hundred fans, and send messages in batches a few times a second.
2. **Reconnect storms.** After a network blip everyone returns at once. The in-memory range already serves short absences without touching the database, and clients spread their retries at random. Still needed: a limit on simultaneous deep replays.
3. **Connections per instance.** 1,000 clients on two instances was tested. 100,000 needs a pool of instances behind a load balancer, with Redis carrying each ball once per instance.
4. **Leaderboard and predictions.** The leaderboard is summed on each over, and predictions share a row lock with the ball. At that size: keep a running total per fan (a Redis sorted set), and queue predictions.
5. **Moderation quota.** One call covers up to 10 messages, but a busy chat would need a paid tier or a self-hosted classifier.
