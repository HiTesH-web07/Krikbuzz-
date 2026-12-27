import type { BallMessage } from '../../../shared/types';
import type { Bus } from '../bus';
import type { Store } from '../store';
import rawBank from './commentary-bank.json';
import { grounded } from './guard';
import type { Llm } from './llm';

export type Kind = 'dot' | 'run' | 'four' | 'six' | 'wide' | 'noball' | 'bye' | 'legbye' | 'bowled' | 'caught' | 'lbw' | 'stumped' | 'runout';
export const KINDS: Kind[] = ['dot', 'run', 'four', 'six', 'wide', 'noball', 'bye', 'legbye', 'bowled', 'caught', 'lbw', 'stumped', 'runout'];
const bank = rawBank as Record<Kind, string[]>;

export function kindOf(b: BallMessage): Kind {
  if (b.wicket) return b.wicket.kind;
  if (b.extraType) return b.extraType;
  return b.batRuns === 0 ? 'dot' : b.batRuns === 4 ? 'four' : b.batRuns === 6 ? 'six' : 'run';
}

/** The only facts a commentary line may use. */
export const factsOf = (b: BallMessage) => ({
  outcome: kindOf(b), batter: b.striker, bowler: b.bowler, runs: b.runs, runsOffBat: b.batRuns, extras: b.extraRuns,
  shot: b.shot, length: b.length, zone: b.zone, freeHit: b.freeHit,
  playerOut: b.wicket?.playerOut ?? null, fielder: b.wicket?.fielder ?? null,
  score: `${b.score.runs}/${b.score.wickets}`, overs: b.score.overs, team: b.score.team,
});

/** Fills an AI-written phrase with this ball's data. */
export function bankLine(b: BallMessage): string {
  const lines = bank[kindOf(b)];
  const f: Record<string, string> = {
    batter: b.striker, bowler: b.bowler, fielder: b.wicket?.fielder ?? '', out: b.wicket?.playerOut ?? '',
    shot: b.shot, length: b.length, zone: b.zone, score: `${b.score.runs}/${b.score.wickets}`, team: b.score.team,
    runs: `${b.runs} run${b.runs === 1 ? '' : 's'}`,
  };
  const text = lines[(b.seq * 7) % lines.length].replace(/\{(\w+)\}/g, (_, k) => f[k]);
  return text[0].toUpperCase() + text.slice(1);
}

const CLAIMS: [RegExp, (b: BallMessage) => boolean][] = [
  [/\b(six|maximum)\b/i, (b) => b.batRuns === 6],
  [/\b(four|boundary)\b/i, (b) => b.batRuns === 4 || b.runs === 4],
  [/\b(wicket|dismissed|gone|departs|is out|bowled him)\b/i, (b) => b.wicket !== null],
  [/\bcaught\b/i, (b) => b.wicket?.kind === 'caught'],
  [/\bstumped\b/i, (b) => b.wicket?.kind === 'stumped'],
  [/\brun[- ]out\b/i, (b) => b.wicket?.kind === 'runout'],
  [/\blbw\b/i, (b) => b.wicket?.kind === 'lbw'],
  [/\b(dot|no run)\b/i, (b) => b.runs === 0],
];
/** Rejects a line that states a number or an outcome the ball data does not support. */
export function lineIsTrue(text: string, b: BallMessage): boolean {
  if (text.length < 10 || text.length > 180) return false;
  if (b.wicket && !text.includes(b.wicket.playerOut.split(' ').at(-1)!)) return false;
  return grounded(text, factsOf(b)) && CLAIMS.every(([re, ok]) => !re.test(text) || ok(b));
}

const SYSTEM = `You are a lively cricket commentator. Write ONE line of commentary, at most 22 words, for the ball described in the JSON.
Use only facts in the JSON. Never add numbers, milestones, records, history, crowd size, speeds or players that are not there.
"runs" is what the ball added to the total. Name the batter or bowler. If playerOut is set, name that player.
Reply as JSON: {"line": "..."}`;

/** Allows calls up to a rate, holding back tokens so wickets and sixes get served first. */
export class Budget {
  private tokens: number;
  private at = Date.now();
  constructor(private perMinute: number, private cap = Math.max(3, perMinute / 4)) { this.tokens = this.cap; }
  take(reserve: number, now = Date.now()): boolean {
    this.tokens = Math.min(this.cap, this.tokens + ((now - this.at) / 60_000) * this.perMinute);
    this.at = now;
    if (this.perMinute <= 0 || this.tokens < 1 + reserve) return false;
    this.tokens--;
    return true;
  }
}

/** Writes a line for every ball, after the ball has already gone out to fans. */
export class Commentator {
  private budget: Budget;
  constructor(private store: Store, private bus: Bus, private llm: Llm, perMinute: number, private watched: (matchId: string) => boolean) {
    this.budget = new Budget(perMinute);
  }
  async comment(b: BallMessage) {
    let text: string | null = null;
    const reserve = b.wicket ? 0 : b.batRuns >= 4 ? 0.5 : 1.5;
    if (this.llm.enabled && this.watched(b.matchId) && this.budget.take(reserve)) {
      const out = await this.llm.json({ task: 'commentary', system: SYSTEM, user: JSON.stringify(factsOf(b)), timeoutMs: 4000, maxTokens: 400 });
      const line = typeof out?.line === 'string' ? out.line.trim() : '';
      if (lineIsTrue(line, b)) text = line;
    }
    const source = text ? 'ai-live' : 'ai-bank';
    text ??= bankLine(b);
    await this.store.setCommentary(b.matchId, b.seq, text, source);
    this.bus.publish('live', { type: 'commentary', matchId: b.matchId, ballSeq: b.seq, text, source });
  }
}
