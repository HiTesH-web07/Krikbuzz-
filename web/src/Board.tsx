import { currentInnings, formatOvers, requiredRate, runRate, teamOf } from '../../shared/engine';
import type { BallMessage, InningsState, MatchView } from '../../shared/types';

export function chipKind(label: string): string {
  if (label.startsWith('W')) return 'wicket';
  if (/wd|nb|b$/.test(label)) return 'extra';
  return label === '4' ? 'four' : label === '6' ? 'six' : label === '0' ? 'dot' : 'run';
}
const SPOKEN: Record<string, string> = { wicket: 'wicket', four: 'four', six: 'six', dot: 'no run' };
export function Chip({ label }: { label: string }) {
  const kind = chipKind(label);
  return <span className={`chip ${kind}`}><span aria-hidden="true">{label === '0' ? '•' : label}</span><span className="sr">{SPOKEN[kind] ?? label}</span></span>;
}

export function Scoreboard({ view, last }: { view: MatchView; last: BallMessage | undefined }) {
  const s = view.state;
  if (view.status === 'upcoming') {
    return (
      <section className="board" aria-label="Scoreboard">
        <p className="board-top">{view.venue} · {s.oversLimit} overs a side</p>
        <p className="versus">{s.teams[0].name}<br /><span>vs</span> {s.teams[1].name}</p>
        <p className="need">This match has not started yet.</p>
      </section>
    );
  }
  const inn = currentInnings(s);
  const other = s.innings.length === 2 ? s.innings[0] : null;
  const need = requiredRate(s);
  const over = inn.overs.at(-1);
  const batters = [inn.striker, inn.nonStriker].map((n) => inn.batters.find((b) => b.name === n)!).filter((b) => !b.out);
  const bowler = inn.bowlers.find((b) => b.name === inn.bowler);
  const flash = last && (last.wicket ? 'wicket' : last.batRuns === 6 ? 'six' : last.batRuns === 4 ? 'four' : null);
  return (
    <section className="board" aria-label="Scoreboard">
      <p className="board-top">{view.venue} · Innings {inn.number}</p>
      <div className="board-main">
        <div>
          <h1 className="team">{teamOf(s, inn.batting).name}</h1>
          <p className="score" key={flash ? last!.seq : 'still'} data-flash={flash ?? undefined}>
            {inn.runs}<span className="slash">/</span>{inn.wickets}
            <span className="overs"><span className="sr">after </span>{formatOvers(inn.legalBalls)}<small> / {s.oversLimit} ov</small></span>
          </p>
        </div>
        <dl className="rates">
          <div><dt>Run rate</dt><dd>{runRate(inn.runs, inn.legalBalls).toFixed(2)}</dd></div>
          {need && <div><dt>Required</dt><dd>{need.rate.toFixed(2)}</dd></div>}
          {other && <div><dt>{other.batting}</dt><dd>{other.runs}/{other.wickets}</dd></div>}
        </dl>
      </div>
      <p className="need">
        {s.result ?? (need ? `Need ${need.runs} from ${need.balls} balls` : s.previousResult ? `Last match: ${s.previousResult}` : `${teamOf(s, inn.bowling).name} to chase`)}
      </p>
      <div className="middle">
        <ul className="batters">
          {batters.map((b) => <li key={b.name}><span>{b.name}{b.name === inn.striker && <><i aria-hidden="true"> *</i><span className="sr"> on strike</span></>}</span><b>{b.runs} <small>({b.balls})</small></b></li>)}
          {bowler && <li className="bowling"><span>{bowler.name}</span><b>{bowler.wickets}/{bowler.runs} <small>({formatOvers(bowler.balls)})</small></b></li>}
        </ul>
        <div className="this-over">
          <span>{over ? `Over ${over.over}` : 'Over 1'}</span>
          <div className="chips">{over?.balls.map((l, i) => <Chip key={i} label={l} />)}{!over && <em>First ball coming up</em>}</div>
        </div>
      </div>
    </section>
  );
}

export function Scorecard({ view }: { view: MatchView }) {
  if (view.status === 'upcoming') return <p className="empty">The scorecard fills in once the first ball is bowled.</p>;
  return <div className="stack">{[...view.state.innings].reverse().map((i) => <InningsCard key={i.number} inn={i} view={view} />)}</div>;
}
function InningsCard({ inn, view }: { inn: InningsState; view: MatchView }) {
  const e = inn.extras;
  const waiting = teamOf(view.state, inn.batting).players.filter((p) => !inn.batters.some((b) => b.name === p));
  return (
    <section className="card" aria-label={`Innings ${inn.number}`}>
      <h2 className="card-head"><span>{teamOf(view.state, inn.batting).name}</span><b>{inn.runs}/{inn.wickets} <small>({formatOvers(inn.legalBalls)})</small></b></h2>
      <table>
        <thead><tr><th scope="col">Batter</th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Balls">B</abbr></th><th scope="col">4s</th><th scope="col">6s</th><th scope="col"><abbr title="Strike rate">SR</abbr></th></tr></thead>
        <tbody>{inn.batters.map((b) => (
          <tr key={b.name}><th scope="row">{b.name}<small>{b.out ?? 'not out'}</small></th><td><b>{b.runs}</b></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{b.balls ? Math.round((b.runs * 100) / b.balls) : '–'}</td></tr>
        ))}</tbody>
      </table>
      <p className="note"><b>Extras {e.wide + e.noball + e.bye + e.legbye}</b> (wd {e.wide}, nb {e.noball}, b {e.bye}, lb {e.legbye}){waiting.length > 0 && !inn.complete && <><br /><b>Yet to bat</b> {waiting.join(', ')}</>}</p>
      {inn.bowlers.length > 0 && (
        <table>
          <thead><tr><th scope="col">Bowler</th><th scope="col"><abbr title="Overs">O</abbr></th><th scope="col"><abbr title="Maidens">M</abbr></th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Wickets">W</abbr></th><th scope="col"><abbr title="Economy">Econ</abbr></th></tr></thead>
          <tbody>{inn.bowlers.map((b) => <tr key={b.name}><th scope="row">{b.name}</th><td>{formatOvers(b.balls)}</td><td>{b.maidens}</td><td>{b.runs}</td><td><b>{b.wickets}</b></td><td>{runRate(b.runs, b.balls).toFixed(1)}</td></tr>)}</tbody>
        </table>
      )}
      {inn.fow.length > 0 && <p className="note"><b>Fall of wickets</b> {inn.fow.map((w) => `${w.runs}/${w.wicket} ${w.player} (${w.overs})`).join(', ')}</p>}
    </section>
  );
}
