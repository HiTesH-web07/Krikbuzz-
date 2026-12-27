import { currentInnings, formatOvers, requiredRate, runRate, teamOf } from '../../../shared/engine';
import type { BatterLine, BowlerLine, InningsState, MatchState } from '../../../shared/types';

/**
 * Every question "Ask the match" can answer. Each query reads the stored scorecard and
 * returns a finished sentence, so a number can only come from the data.
 */
export interface Args { innings?: number; player?: string; over?: number; count?: number }
type Query = (s: MatchState, a: Args) => string;

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const inningsFor = (s: MatchState, a: Args): InningsState[] => (a.innings ? s.innings.filter((i) => i.number === a.innings) : s.innings);
const notYet = (a: Args) => `Innings ${a.innings} has not started yet.`;
const bat = (b: BatterLine) => `${b.name} has ${n(b.runs, 'run')} off ${n(b.balls, 'ball')} (${n(b.fours, 'four')}, ${n(b.sixes, 'six', 'sixes')}), ${b.out ? `out ${b.out}` : 'not out'}`;
const bowl = (b: BowlerLine) => `${b.name} has ${n(b.wickets, 'wicket')} for ${n(b.runs, 'run')} in ${formatOvers(b.balls)} overs, economy ${runRate(b.runs, b.balls)}`;
const line = (i: InningsState) => `${i.batting} ${i.runs}/${i.wickets} in ${formatOvers(i.legalBalls)} overs`;

export const QUERIES: Record<string, { about: string; run: Query }> = {
  score: {
    about: 'current score, runs, wickets or overs of either side',
    run: (s, a) => {
      const inns = inningsFor(s, a);
      return inns.length ? `${list(inns.map(line))}.${s.result ? ` ${s.result}.` : ''}` : notYet(a);
    },
  },
  run_rate: {
    about: 'current run rate',
    run: (s) => { const i = currentInnings(s); return `${i.batting} are scoring at ${runRate(i.runs, i.legalBalls)} runs an over (${i.runs} off ${n(i.legalBalls, 'legal ball')}).`; },
  },
  chase: {
    about: 'target, runs needed, balls left, required rate',
    run: (s) => {
      if (s.result) return `${s.result}.`;
      const r = requiredRate(s);
      const i = currentInnings(s);
      return r ? `${i.batting} need ${n(r.runs, 'run')} from ${n(r.balls, 'ball')} to reach the target of ${i.target}, a required rate of ${r.rate}.`
        : `There is no target yet. ${line(i)} in the first innings.`;
    },
  },
  result: {
    about: 'who won or whether the match is over (not predictions)',
    run: (s) => (s.result ? `${s.result}.` : `The match is still in progress: ${line(currentInnings(s))}.${s.previousResult ? ` The previous match ended: ${s.previousResult}.` : ''}`),
  },
  teams: {
    about: 'who is playing, who bats or bowls now',
    run: (s) => { const i = currentInnings(s); return `${s.teams[0].name} are playing ${s.teams[1].name}, ${n(s.oversLimit, 'over')} a side. ${teamOf(s, i.batting).name} are batting.`; },
  },
  top_scorer: {
    about: 'highest scoring batter; innings optional',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.batters.map((b) => ({ ...b, team: i.batting })));
      if (!all.length) return notYet(a);
      const best = Math.max(...all.map((b) => b.runs));
      if (best === 0) return 'Nobody has scored a run off the bat yet.';
      const top = all.filter((b) => b.runs === best);
      return top.length > 1 ? `${list(top.map((b) => `${b.name} (${b.team})`))} are level as top scorers with ${n(best, 'run')} each.`
        : `${top[0].name} (${top[0].team}) is the top scorer with ${n(best, 'run')} off ${n(top[0].balls, 'ball')}${top[0].out ? '' : ', not out'}.`;
    },
  },
  best_bowler: {
    about: 'most wickets / best bowling figures; innings optional',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.bowlers);
      if (!all.length) return 'Nobody has bowled yet.';
      const [top] = [...all].sort((x, y) => y.wickets - x.wickets || x.runs - y.runs);
      return top.wickets ? `Best bowling so far: ${bowl(top)}.` : 'No bowler has taken a wicket yet.';
    },
  },
  best_economy: {
    about: 'most economical bowler',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.bowlers).filter((b) => b.balls >= 6);
      if (!all.length) return 'No bowler has completed an over yet.';
      const [top] = [...all].sort((x, y) => x.runs / x.balls - y.runs / y.balls);
      return `Most economical (at least one over): ${bowl(top)}.`;
    },
  },
  best_strike_rate: {
    about: 'fastest scoring batter / highest strike rate',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.batters).filter((b) => b.balls >= 5);
      if (!all.length) return 'No batter has faced five balls yet.';
      const [top] = [...all].sort((x, y) => y.runs / y.balls - x.runs / x.balls);
      return `Highest strike rate (at least 5 balls faced): ${top.name}, ${Math.round((top.runs * 100) / top.balls)}, with ${n(top.runs, 'run')} off ${n(top.balls, 'ball')}.`;
    },
  },
  player: {
    about: 'how one player has done with bat and ball; needs player',
    run: (s, a) => {
      const name = a.player!;
      const parts = s.innings.flatMap((i) => [
        ...i.batters.filter((b) => b.name === name).map((b) => `${bat(b)}.`),
        ...i.bowlers.filter((b) => b.name === name).map((b) => `${bowl(b)}.`),
      ]);
      return parts.length ? parts.join(' ') : `${name} has not batted or bowled yet in this match.`;
    },
  },
  at_the_crease: {
    about: 'who is batting now and who is bowling now',
    run: (s) => {
      const i = currentInnings(s);
      const get = (p: string) => i.batters.find((b) => b.name === p)!;
      const who = [i.striker, i.nonStriker].map(get).filter((b) => !b.out).map((b) => `${b.name} (${b.runs} off ${b.balls})`);
      return `${list(who)} ${who.length === 1 ? 'is' : 'are'} at the crease for ${i.batting}.${i.bowler ? ` ${i.bowler} is bowling.` : ''}`;
    },
  },
  boundaries: {
    about: 'how many fours and sixes; player or innings optional',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.batters).filter((b) => !a.player || b.name === a.player);
      const sum = (k: 'fours' | 'sixes') => all.reduce((t, b) => t + b[k], 0);
      return `${a.player ?? (a.innings ? `Innings ${a.innings}` : 'The match')} has ${n(sum('fours'), 'four')} and ${n(sum('sixes'), 'six', 'sixes')}.`;
    },
  },
  extras: {
    about: 'wides, no-balls, byes, leg byes',
    run: (s, a) => {
      const inns = inningsFor(s, a);
      if (!inns.length) return notYet(a);
      return inns.map((i) => { const e = i.extras; return `${i.batting} have received ${n(e.wide + e.noball + e.bye + e.legbye, 'extra')}: ${n(e.wide, 'run')} in wides, ${e.noball} in no-balls, ${e.bye} in byes, ${e.legbye} in leg byes.`; }).join(' ');
    },
  },
  over_summary: {
    about: 'what happened in one over; over and innings optional, defaults to the latest over',
    run: (s, a) => {
      const i = a.innings ? s.innings[a.innings - 1] : currentInnings(s);
      if (!i) return notYet(a);
      const o = a.over ? i.overs.find((x) => x.over === a.over) : i.overs.at(-1);
      if (!o) return a.over ? `Over ${a.over} of innings ${i.number} has not been bowled.` : 'No ball has been bowled in this innings yet.';
      return `Over ${o.over} of innings ${i.number}, bowled by ${o.bowler}: ${n(o.runs, 'run')} and ${n(o.wickets, 'wicket')} (${o.balls.join(', ')})${o.complete || i.complete ? '' : ', still in progress'}.`;
    },
  },
  biggest_over: {
    about: 'most expensive or highest scoring over',
    run: (s, a) => {
      const all = inningsFor(s, a).flatMap((i) => i.overs.map((o) => ({ ...o, inn: i })));
      if (!all.length) return 'No over has been bowled yet.';
      const [o] = [...all].sort((x, y) => y.runs - x.runs);
      return `The biggest over so far is over ${o.over} of ${o.inn.batting}'s innings: ${n(o.runs, 'run')} off ${o.bowler}.`;
    },
  },
  last_wicket: {
    about: 'most recent wicket, who got out last',
    run: (s) => {
      const i = [...s.innings].reverse().find((x) => x.fow.length);
      if (!i) return 'No wicket has fallen yet.';
      const w = i.fow.at(-1)!;
      return `The last wicket was ${w.player} (${i.batters.find((b) => b.name === w.player)!.out}), at ${i.batting} ${w.runs}/${w.wicket} after ${w.overs} overs.`;
    },
  },
  fall_of_wickets: {
    about: 'list of wickets and the score at each',
    run: (s, a) => {
      const inns = inningsFor(s, a).filter((i) => i.fow.length);
      return inns.length ? inns.map((i) => `${i.batting}: ${i.fow.map((w) => `${w.runs}/${w.wicket} (${w.player}, ${w.overs} ov)`).join(', ')}.`).join(' ') : 'No wicket has fallen yet.';
    },
  },
  partnership: {
    about: 'current partnership',
    run: (s) => { const i = currentInnings(s); return `The current ${i.batting} partnership is ${n(i.partnership.runs, 'run')} off ${n(i.partnership.balls, 'ball')}.`; },
  },
  not_out_yet: {
    about: 'who is still to bat',
    run: (s) => {
      const i = currentInnings(s);
      const left = teamOf(s, i.batting).players.filter((p) => !i.batters.some((b) => b.name === p));
      return left.length ? `Still to bat for ${i.batting}: ${list(left)}.` : `Everyone in the ${i.batting} side has batted.`;
    },
  },
};
