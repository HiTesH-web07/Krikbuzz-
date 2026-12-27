import { useCallback, useEffect, useState } from 'react';
import { currentInnings, nextOpenOver } from '../../shared/engine';
import { BUCKETS, type Bucket, type LeaderRow, type MatchView, type PredictionView } from '../../shared/types';
import { ApiError, type Session, api } from './api';

export function Predict({ view, board, settled, session, onLogin }: { view: MatchView; board: LeaderRow[] | null; settled: number; session: Session | null; onLogin: () => void }) {
  const [mine, setMine] = useState<PredictionView[]>([]);
  const [me, setMe] = useState<LeaderRow | null>(null);
  const [busy, setBusy] = useState<Bucket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const token = session?.token;
  const refresh = useCallback(() => {
    if (!token) { setMine([]); setMe(null); return; }
    api<{ predictions: PredictionView[]; standing: LeaderRow | null }>(`/matches/${view.id}/predictions`, { token }).then((r) => { setMine(r.predictions); setMe(r.standing); }).catch(() => {});
  }, [token, view.id]);
  useEffect(refresh, [refresh, settled]);

  const s = view.state;
  const next = view.status === 'live' ? nextOpenOver(s) : null;
  const picked = next && mine.find((p) => p.cycle === next.cycle && p.innings === next.innings && p.over === next.over);
  const inn = currentInnings(s);
  const inPlay = !s.complete && mine.find((p) => p.cycle === s.cycle && p.innings === s.current && p.over === inn.lastStartedOver && p.status === 'pending');
  const midOver = inn.legalBalls % 6;
  const left = s.complete || (inn.lastStartedOver > 0 && midOver === 0) ? 0 : inn.lastStartedOver === 0 ? 0 : 6 - midOver;

  const top = (board ?? []).slice(0, 20);

  async function pick(bucket: Bucket) {
    if (!next) return;
    if (!token) return onLogin();
    setBusy(bucket); setError(null);
    try {
      const { prediction } = await api<{ prediction: PredictionView }>(`/matches/${view.id}/predictions`, { token, body: { innings: next.innings, over: next.over, bucket } });
      setMine((m) => [prediction, ...m]);
      refresh();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) refresh();
    } finally { setBusy(null); }
  }

  return (
    <div className="stack">
      <section className="card predict" aria-labelledby="predict-title">
        {next ? (
          <>
            <h2 id="predict-title">How many runs in over {next.over}?</h2>
            <p className="hint">{next.innings !== s.current || next.cycle !== s.cycle ? `Innings ${next.innings}${next.cycle !== s.cycle ? ', next match' : ''}. ` : ''}{left ? `Locks after ${left} more ball${left > 1 ? 's' : ''}.` : 'Locks on the next ball.'}</p>
            <div className="buckets" role="group" aria-labelledby="predict-title">
              {BUCKETS.map((b) => (
                <button key={b} type="button" className={picked?.bucket === b ? 'picked' : undefined} aria-pressed={picked?.bucket === b} disabled={!!picked || busy !== null} onClick={() => pick(b)}>
                  <b>{b.replace('-', '–')}</b><small>{picked?.bucket === b ? 'Your pick' : 'runs'}</small>
                </button>
              ))}
            </div>
            <p className="hint">10 points for the right range, 3 for the one next to it.</p>
          </>
        ) : <><h2 id="predict-title">No over to predict</h2><p className="hint">{view.status === 'upcoming' ? 'Predictions open when the match starts.' : 'Predictions reopen when the next match begins.'}</p></>}
        {error && <p className="error" role="alert">{error}</p>}
        {inPlay && <p className="in-play">Over {inPlay.over} is on now. You said <b>{inPlay.bucket}</b>; it has {inn.overs.at(-1)!.runs} so far.</p>}
      </section>
      {mine.some((p) => p.status !== 'pending') && (
        <section className="card" aria-label="Your recent predictions">
          <h2 className="card-head">Your last overs</h2>
          <ul className="mine">{mine.filter((p) => p.status !== 'pending').slice(0, 5).map((p) => (
            <li key={`${p.cycle}-${p.innings}-${p.over}`}><span>Inn {p.innings}, over {p.over}</span><span>{p.bucket}</span><span>{p.status === 'void' ? 'not bowled' : `${p.actualRuns} runs`}</span><b>{p.status === 'void' ? '–' : `+${p.points}`}</b></li>
          ))}</ul>
        </section>
      )}
      <section className="card" aria-label="Leaderboard">
        <h2 className="card-head">Leaderboard</h2>
        {!board ? <Skeleton rows={3} /> : board.length === 0 && !me ? <p className="empty">Nobody has predicted yet. Be the first.</p> : (
          <ol className="leaders">{[...top, ...(me && !top.some((r) => r.userId === me.userId) ? [me] : [])].map((r) => (
            <li key={r.userId} className={r.userId === session?.user.id ? 'me' : undefined}><span className="rank">{r.rank}</span><span className="who">{r.name}{r.userId === session?.user.id && ' (you)'}</span><small>{r.correct} of {r.predictions} right</small><b>{r.points}<span className="sr"> points</span></b></li>
          ))}</ol>
        )}
      </section>
    </div>
  );
}
export const Skeleton = ({ rows }: { rows: number }) => <div className="skeleton" role="status" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <i key={i} />)}</div>;
