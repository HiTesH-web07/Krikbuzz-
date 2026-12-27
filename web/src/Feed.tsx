import type { BallMessage, MatchView } from '../../shared/types';
import { Chip } from './Board';

const plain = (b: BallMessage) => `${b.bowler} to ${b.striker}, ${b.wicket ? 'wicket' : b.runs === 0 ? 'no run' : `${b.runs} run${b.runs > 1 ? 's' : ''}`}`;

export function Feed({ view, balls }: { view: MatchView; balls: BallMessage[] }) {
  const recent = [...balls].reverse().slice(0, 60);
  const latest = view.summaries[0];
  if (!recent.length) return <p className="empty">{view.status === 'upcoming' ? 'Ball-by-ball coverage starts with the first delivery.' : 'Waiting for the first ball.'}</p>;
  return (
    <div className="stack">
      {latest && (
        <section className="card summary" aria-label="Latest innings summary">
          <h2>Innings {latest.innings} summary</h2>
          <p>{latest.summary}</p>
          <ul>{latest.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
        </section>
      )}
      <ol className="feed" aria-label="Ball by ball">
        {recent.map((b) => (
          <li key={b.seq} className={b.wicket ? 'is-wicket' : undefined}>
            {(b.overEnded || b.inningsEnded) && (
              <p className="over-end"><b>{b.inningsEnded ? 'End of innings' : `End of over ${b.over}`}</b><span>{b.overRuns} run{b.overRuns === 1 ? '' : 's'}</span><span>{b.score.team} {b.score.runs}/{b.score.wickets}</span></p>
            )}
            <div className="ball">
              <span className="at">{b.over - 1}.{b.ball}</span>
              <Chip label={b.label} />
              <p>{b.commentary ?? plain(b)}</p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
