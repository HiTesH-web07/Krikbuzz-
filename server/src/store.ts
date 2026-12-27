import { randomUUID } from 'node:crypto';
import { applyBall, ballLabel, currentInnings, isLegal, nextOpenOver, pointsFor, predictionTarget, scoreOf, totalRuns, initMatch } from '../../shared/engine';
import type { BallMessage, Bucket, ChatView, Delivery, LeaderRow, MatchListItem, MatchState, MatchView, PredictionView, SummaryView, Team, User } from '../../shared/types';
import { BUCKETS } from '../../shared/types';
import type { Db, Queryable } from './db';

export type PredictResult = { ok: true; prediction: PredictionView } | { ok: false; reason: 'not_found' | 'invalid' | 'locked' | 'duplicate' };
export interface Recorded { ball: BallMessage; state: MatchState }

const toBall = (r: any): BallMessage => ({ ...r.payload, commentary: r.commentary, commentarySource: r.commentary_source });
const publicNext = (s: MatchState) => {
  const n = nextOpenOver(s);
  return n && { innings: n.innings, over: n.over };
};

/** All reads and writes of match data. */
export class Store {
  constructor(readonly db: Db) {}

  async ensureMatch(m: { id: string; title: string; venue: string; status: MatchView['status']; teams: [Team, Team]; overs: number; sort: number }) {
    await this.db.query(
      `INSERT INTO matches (id, title, venue, status, state, sort) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
      [m.id, m.title, m.venue, m.status, JSON.stringify(initMatch(m.teams, m.overs)), m.sort],
    );
  }

  /**
   * Stores one delivery. In a single transaction, with the match row locked, it assigns the
   * next seq, saves the ball and new scorecard, and settles predictions. A crash leaves
   * either all of it or none.
   */
  async recordBall(matchId: string, make: (s: MatchState) => Delivery, now = Date.now()): Promise<Recorded> {
    return this.db.tx(async (q) => {
      const [row] = await q.query('SELECT state, last_seq FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      if (!row) throw new Error(`No match ${matchId}`);
      const d = make(row.state);
      const r = applyBall(row.state, d);
      const seq = row.last_seq + 1;
      const ball: BallMessage = {
        type: 'ball', seq, matchId, ts: now, ...d,
        ball: r.ball, legal: isLegal(d), runs: totalRuns(d), label: ballLabel(d), score: r.score,
        overEnded: r.overEnded, overRuns: r.overRuns, inningsEnded: r.inningsEnded, matchEnded: r.matchEnded, result: r.matchEnded ? r.state.result : null,
      };
      await q.query('INSERT INTO balls (match_id, seq, cycle, innings, over_no, payload) VALUES ($1,$2,$3,$4,$5,$6)',
        [matchId, seq, d.cycle, d.innings, d.over, JSON.stringify(ball)]);
      await q.query('UPDATE matches SET state = $2, last_seq = $3 WHERE id = $1', [matchId, JSON.stringify(r.state), seq]);
      if (r.overEnded || r.inningsEnded) await settle(q, matchId, d, r.overRuns, r.inningsEnded);
      return { ball, state: r.state };
    });
  }

  async match(id: string): Promise<{ state: MatchState; lastSeq: number; status: MatchView['status']; title: string; venue: string } | null> {
    const [r] = await this.db.query('SELECT * FROM matches WHERE id = $1', [id]);
    return r ? { state: r.state, lastSeq: r.last_seq, status: r.status, title: r.title, venue: r.venue } : null;
  }
  async matchView(id: string): Promise<MatchView | null> {
    const m = await this.match(id);
    if (!m) return null;
    const rows = await this.db.query('SELECT payload FROM summaries WHERE match_id = $1 ORDER BY cycle DESC, innings DESC LIMIT 2', [id]);
    return { id, title: m.title, venue: m.venue, status: m.status, lastSeq: m.lastSeq, state: m.state, nextOver: m.status === 'live' ? publicNext(m.state) : null, summaries: rows.map((r) => r.payload) };
  }
  async list(): Promise<MatchListItem[]> {
    const rows = await this.db.query('SELECT * FROM matches ORDER BY sort');
    return rows.map((r) => ({
      id: r.id, title: r.title, venue: r.venue, status: r.status, lastSeq: r.last_seq, oversLimit: r.state.oversLimit,
      score: r.last_seq ? scoreOf(currentInnings(r.state)) : null, nextOver: r.status === 'live' ? publicNext(r.state) : null,
    }));
  }
  setStatus = (id: string, status: MatchView['status']) => this.db.query('UPDATE matches SET status = $2 WHERE id = $1', [id, status]);

  async ballsSince(matchId: string, since: number, limit?: number): Promise<BallMessage[]> {
    const rows = await this.db.query(
      `SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ${limit ? `LIMIT ${Math.floor(limit)}` : ''}`,
      [matchId, since]);
    return rows.map(toBall);
  }
  async recentBalls(matchId: string, n: number): Promise<BallMessage[]> {
    const rows = await this.db.query('SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT $2', [matchId, n]);
    return rows.reverse().map(toBall);
  }
  async oldestSeq(matchId: string): Promise<number> {
    return (await this.db.query('SELECT COALESCE(MIN(seq), 0)::int AS s FROM balls WHERE match_id = $1', [matchId]))[0].s;
  }
  setCommentary = (matchId: string, seq: number, text: string, source: string) =>
    this.db.query('UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2', [matchId, seq, text, source]);
  prune = (matchId: string, beforeCycle: number) => this.db.query('DELETE FROM balls WHERE match_id = $1 AND cycle < $2', [matchId, beforeCycle]);

  async saveSummary(matchId: string, s: SummaryView) {
    await this.db.query('INSERT INTO summaries (match_id, cycle, innings, payload) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [matchId, s.cycle, s.innings, JSON.stringify(s)]);
  }

  // ---------- Predictions ----------

  /**
   * The shared lock on the match row waits for a ball being recorded (which holds it
   * exclusively), so a prediction can never slip in after its over has started.
   */
  async predict(userId: string, matchId: string, innings: number, over: number, bucket: Bucket): Promise<PredictResult> {
    return this.db.tx(async (q): Promise<PredictResult> => {
      const [row] = await q.query('SELECT state, status FROM matches WHERE id = $1 FOR SHARE', [matchId]);
      if (!row) return { ok: false, reason: 'not_found' };
      if (!BUCKETS.includes(bucket)) return { ok: false, reason: 'invalid' };
      const t = predictionTarget(row.state, innings, over);
      if (!t.ok) return { ok: false, reason: t.reason };
      if (row.status !== 'live') return { ok: false, reason: 'locked' };
      const ins = await q.query(
        `INSERT INTO predictions (user_id, match_id, cycle, innings, over_no, bucket) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING RETURNING *`, [userId, matchId, t.cycle, innings, over, bucket]);
      return ins.length ? { ok: true, prediction: toPrediction(ins[0]) } : { ok: false, reason: 'duplicate' };
    });
  }
  async myPredictions(userId: string, matchId: string): Promise<PredictionView[]> {
    const rows = await this.db.query('SELECT * FROM predictions WHERE match_id = $1 AND user_id = $2 ORDER BY cycle DESC, innings DESC, over_no DESC LIMIT 20', [matchId, userId]);
    return rows.map(toPrediction);
  }
  async leaderboard(matchId: string, limit = 500): Promise<LeaderRow[]> {
    const rows = await this.db.query(
      `SELECT p.user_id, u.name, COALESCE(SUM(p.points), 0)::int AS points,
              COUNT(*) FILTER (WHERE p.points = 10)::int AS correct,
              COUNT(*) FILTER (WHERE p.status <> 'void')::int AS predictions
         FROM predictions p JOIN users u ON u.id = p.user_id
        WHERE p.match_id = $1 GROUP BY p.user_id, u.name
        ORDER BY points DESC, correct DESC, predictions ASC, u.name LIMIT $2`, [matchId, limit]);
    let rank = 0;
    return rows.map((r, i) => {
      if (i === 0 || r.points !== rows[i - 1].points) rank = i + 1;
      return { rank, userId: r.user_id, name: r.name, points: r.points, correct: r.correct, predictions: r.predictions };
    });
  }

  /** One fan's own row, however far down the table they are. */
  async standing(matchId: string, user: User): Promise<LeaderRow | null> {
    const [r] = await this.db.query(
      `WITH t AS (SELECT user_id, COALESCE(SUM(points), 0)::int AS points, COUNT(*) FILTER (WHERE points = 10)::int AS correct,
                         COUNT(*) FILTER (WHERE status <> 'void')::int AS predictions
                    FROM predictions WHERE match_id = $1 GROUP BY user_id)
       SELECT t.*, (SELECT COUNT(*) FROM t o WHERE o.points > t.points)::int + 1 AS rank FROM t WHERE user_id = $2`, [matchId, user.id]);
    return r ? { rank: r.rank, userId: r.user_id, name: user.name, points: r.points, correct: r.correct, predictions: r.predictions } : null;
  }

  // ---------- Chat ----------

  async addChat(matchId: string, user: User, text: string): Promise<ChatView> {
    const [r] = await this.db.query('INSERT INTO chat_messages (match_id, user_id, name, body) VALUES ($1,$2,$3,$4) RETURNING *', [matchId, user.id, user.name, text]);
    return toChat(r);
  }
  async chat(matchId: string, limit = 50): Promise<ChatView[]> {
    const rows = await this.db.query('SELECT * FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT $2', [matchId, limit]);
    return rows.reverse().map(toChat);
  }

  // ---------- Users ----------

  async createUser(u: { email: string; name: string; hash: string; role: User['role'] }): Promise<User | null> {
    const [r] = await this.db.query('INSERT INTO users (id, email, name, password_hash, role) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING *',
      [randomUUID(), u.email, u.name, u.hash, u.role]);
    return r ? toUser(r) : null;
  }
  async userByEmail(email: string): Promise<(User & { hash: string }) | null> {
    const [r] = await this.db.query('SELECT * FROM users WHERE email = $1', [email]);
    return r ? { ...toUser(r), hash: r.password_hash } : null;
  }
  async userById(id: string): Promise<User | null> {
    const [r] = await this.db.query('SELECT * FROM users WHERE id = $1', [id]);
    return r ? toUser(r) : null;
  }
}

const toUser = (r: any): User => ({ id: r.id, email: r.email, name: r.name, role: r.role });
const toChat = (r: any): ChatView => ({ id: Number(r.id), userId: r.user_id, name: r.name, text: r.body, ts: new Date(r.created_at).getTime() });
const toPrediction = (r: any): PredictionView => ({ cycle: r.cycle, innings: r.innings, over: r.over_no, bucket: r.bucket, status: r.status, points: r.points, actualRuns: r.actual_runs });

/** Scores the over that just finished. If the innings ended, overs that were never bowled are voided. */
async function settle(q: Queryable, matchId: string, d: Delivery, runs: number, inningsEnded: boolean) {
  const cases = BUCKETS.map((b) => `WHEN '${b}' THEN ${pointsFor(b, runs)}`).join(' ');
  await q.query(
    `UPDATE predictions SET status = 'scored', actual_runs = $5, points = CASE bucket ${cases} END
      WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_no = $4 AND status = 'pending'`,
    [matchId, d.cycle, d.innings, d.over, runs]);
  if (inningsEnded) {
    await q.query(`UPDATE predictions SET status = 'void', points = 0 WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_no > $4 AND status = 'pending'`,
      [matchId, d.cycle, d.innings, d.over]);
  }
}
