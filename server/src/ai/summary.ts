import { formatOvers, runRate, teamOf } from '../../../shared/engine';
import type { MatchState, SummaryView } from '../../../shared/types';
import { grounded } from './guard';
import type { Llm } from './llm';
import { QUERIES } from './stats';

/** The outcome is always written by code: who won, or what the other side needs. */
function outcome(s: MatchState, innings: 1 | 2): string {
  const i = s.innings[innings - 1];
  return innings === 2 ? `${s.result}.` : `${teamOf(s, i.bowling).name} need ${i.runs + 1} to win.`;
}

/** Summary built only from data. Also the fallback whenever the AI version fails its checks. */
export function dataSummary(s: MatchState, innings: 1 | 2): SummaryView {
  const i = s.innings[innings - 1];
  return {
    cycle: s.cycle, innings, source: 'data',
    summary: `${teamOf(s, i.batting).name} finished on ${i.runs}/${i.wickets} in ${formatOvers(i.legalBalls)} overs, a run rate of ${runRate(i.runs, i.legalBalls)}. ${outcome(s, innings)}`,
    highlights: ['top_scorer', 'best_bowler', 'biggest_over'].map((q) => QUERIES[q].run(s, { innings }).replace(/ so far/, '')),
  };
}

/** Correct numbers can still tell a false story, so the model may not talk about the outcome at all. */
const OUTCOME = /\b(w[io]n(s|ner|ning)?|victor\w*|triumph\w*|chas\w*|target|need(s|ed|ing)?|defen[ds]\w*|defeat\w*|beat(en|s)?|lost|los(e|es|ing)|tied?|requir\w*|yet|so far|remaining)\b/i;

export async function writeSummary(llm: Llm, s: MatchState, innings: 1 | 2): Promise<SummaryView> {
  const base = dataSummary(s, innings);
  const i = s.innings[innings - 1];
  const facts = [
    `${teamOf(s, i.batting).name} batted and ${teamOf(s, i.bowling).name} bowled. The innings is complete.`,
    `Final total: ${i.runs}/${i.wickets} in ${formatOvers(i.legalBalls)} overs, a run rate of ${runRate(i.runs, i.legalBalls)}.`,
    ...base.highlights, QUERIES.boundaries.run(s, { innings }), QUERIES.fall_of_wickets.run(s, { innings }).replace(/ yet/, ''),
  ];
  const out = await llm.json({
    task: 'summary', timeoutMs: 8000,
    system: `You write summaries of a finished cricket innings, about its batting and bowling only. Use only the facts given. Copy numbers exactly; never calculate or add any.
Never mention the target, the chase, who won or lost, or what either side needs: that is added separately.
Reply as JSON: {"summary": "1 or 2 lively sentences", "highlights": ["exactly 3 short highlights, most important first"]}`,
    user: JSON.stringify({ facts }),
  });
  const ok = typeof out?.summary === 'string' && out.summary.length < 500 && Array.isArray(out.highlights) && out.highlights.length === 3
    && out.highlights.every((h: unknown) => typeof h === 'string' && h.length > 0 && h.length < 200);
  const text = ok ? [out.summary, ...out.highlights].join(' ') : '';
  if (!ok || !grounded(text, facts) || OUTCOME.test(text)) return base;
  return { ...base, summary: `${out.summary.trim()} ${outcome(s, innings)}`, highlights: out.highlights, source: 'ai' };
}
