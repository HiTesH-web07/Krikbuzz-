import { formatOvers, runRate } from '../../../shared/engine';
import type { MatchState, SummaryView } from '../../../shared/types';
import { grounded } from './guard';
import type { Llm } from './llm';
import { QUERIES } from './stats';

/** Summary built only from data. Also the fallback whenever the AI version fails its checks. */
export function dataSummary(s: MatchState, innings: 1 | 2): SummaryView {
  const i = s.innings[innings - 1];
  return {
    cycle: s.cycle, innings, source: 'data',
    summary: `${i.batting} finished on ${i.runs}/${i.wickets} in ${formatOvers(i.legalBalls)} overs, a run rate of ${runRate(i.runs, i.legalBalls)}.${innings === 2 ? ` ${s.result}.` : ` The target is ${i.runs + 1}.`}`,
    highlights: ['top_scorer', 'best_bowler', 'biggest_over'].map((q) => QUERIES[q].run(s, { innings })),
  };
}

export async function writeSummary(llm: Llm, s: MatchState, innings: 1 | 2): Promise<SummaryView> {
  const base = dataSummary(s, innings);
  const facts = [base.summary, ...base.highlights, QUERIES.boundaries.run(s, { innings }), QUERIES.fall_of_wickets.run(s, { innings })];
  const out = await llm.json({
    task: 'summary', timeoutMs: 8000, maxTokens: 900,
    system: `You write cricket innings summaries. Use only the facts given. Copy numbers exactly; never calculate or add any.
Reply as JSON: {"summary": "2 lively sentences", "highlights": ["exactly 3 short highlights, most important first"]}`,
    user: JSON.stringify({ facts }),
  });
  const ok = typeof out?.summary === 'string' && out.summary.length < 500 && Array.isArray(out.highlights) && out.highlights.length === 3
    && out.highlights.every((h: unknown) => typeof h === 'string' && h.length > 0 && h.length < 200)
    && grounded([out.summary, ...out.highlights].join(' '), facts);
  return ok ? { ...base, summary: out.summary, highlights: out.highlights, source: 'ai' } : base;
}
