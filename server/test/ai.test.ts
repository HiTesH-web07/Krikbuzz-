import { describe, expect, it } from 'vitest';
import { applyBall, ballLabel, initMatch, isLegal, totalRuns } from '../../shared/engine';
import type { BallMessage, MatchState } from '../../shared/types';
import { Asker, findPlayer, keywordPlan } from '../src/ai/ask';
import { Budget, KINDS, bankLine, kindOf, lineIsTrue } from '../src/ai/commentary';
import { grounded } from '../src/ai/guard';
import { Moderator, resultsIn, ruleCheck } from '../src/ai/moderation';
import { QUERIES } from '../src/ai/stats';
import { writeSummary } from '../src/ai/summary';
import { mulberry32, nextDelivery } from '../src/delivery';
import { JAI, MUM } from '../src/teams';
import { fakeLlm } from './helpers';

function sim(balls: number, seed = 5) {
  const rng = mulberry32(seed);
  let state: MatchState = initMatch([MUM, JAI], 10);
  const out: BallMessage[] = [];
  for (let seq = 1; seq <= balls; seq++) {
    const d = nextDelivery(state, rng);
    const r = applyBall(state, d);
    state = r.state;
    out.push({ type: 'ball', seq, matchId: 'demo', ts: 0, ...d, ball: r.ball, legal: isLegal(d), runs: totalRuns(d), label: ballLabel(d), score: r.score, overEnded: r.overEnded, overRuns: r.overRuns, inningsEnded: r.inningsEnded, matchEnded: r.matchEnded, result: null });
  }
  return { state, balls: out };
}
const { state } = sim(90);

describe('numeric guard', () => {
  it('accepts numbers from the facts and rejects any other, digits or words', () => {
    const facts = { score: '41/2', overs: '4.3', runs: 4 };
    expect(grounded('A four takes them to 41/2 after 4.3 overs', facts)).toBe(true);
    expect(grounded('That brings up his fifty!', facts)).toBe(false);
    expect(grounded('They need 12 more', facts)).toBe(false);
    expect(grounded('Three in a row', facts)).toBe(false);
  });
});

describe('commentary', () => {
  it('has a true bank line for every ball of 5,000, covering every kind', () => {
    const { balls } = sim(5000);
    expect(new Set(balls.map(kindOf)).size).toBe(KINDS.length);
    for (const b of balls) {
      const text = bankLine(b);
      expect(text).not.toMatch(/[{}]|undefined/);
      expect(grounded(text, { ...b, score: b.score, over: `${b.score.runs}/${b.score.wickets}` }), text).toBe(true);
      if (b.wicket) expect(text).toContain(b.wicket.playerOut);
    }
  });
  it('rejects model lines that contradict the ball', () => {
    const { balls } = sim(300);
    const dot = balls.find((b) => kindOf(b) === 'dot')!;
    const wicket = balls.find((b) => b.wicket?.kind === 'caught')!;
    expect(lineIsTrue(`${dot.striker} blocks it back to ${dot.bowler}.`, dot)).toBe(true);
    expect(lineIsTrue(`${dot.striker} smashes it for four!`, dot)).toBe(false);
    expect(lineIsTrue(`${dot.striker} is gone, what a wicket!`, dot)).toBe(false);
    expect(lineIsTrue(`${dot.striker} moves to 37 with that.`, { ...dot, score: { ...dot.score, runs: 90 } })).toBe(false);
    expect(lineIsTrue(`${wicket.wicket!.playerOut} is stumped!`, wicket)).toBe(false);
    expect(lineIsTrue('A big wicket falls here!', wicket)).toBe(false);
  });
  it('saves calls for wickets when the budget runs low', () => {
    const b = new Budget(12, 3);
    const t = Date.now();
    expect([b.take(1.5, t), b.take(1.5, t), b.take(0, t), b.take(0, t), b.take(0, t)]).toEqual([true, false, true, true, false]);
    expect(b.take(0, t + 5000)).toBe(true);
    expect(new Budget(0).take(0)).toBe(false);
  });
});

describe('ask the match', () => {
  const ask = (llm: ReturnType<typeof fakeLlm>, q: string) => new Asker(llm).ask('demo', state, async () => state, q);
  const best = Math.max(...state.innings.flatMap((i) => i.batters.map((b) => b.runs)));

  it('answers from the scorecard, not from the model', async () => {
    const r = await ask(fakeLlm(() => ({ queries: [{ name: 'top_scorer' }], answer: 'Someone with 999' })), 'who is the top scorer?');
    expect(r).toMatchObject({ grounded: true, queries: ['top_scorer'] });
    expect(r.answer).toContain(String(best));
    expect(r.answer).not.toContain('999');
  });
  it('refuses what the plan or the data cannot support', async () => {
    for (const queries of [[], [{ name: 'win_probability' }], [{ name: 'player', player: 'Virat Kohli' }], [{ name: 'over_summary', over: 40 }], [{ name: 'constructor' }]]) {
      expect((await ask(fakeLlm(() => ({ queries })), 'x?')).grounded).toBe(false);
    }
  });
  it('drops a rephrased answer that adds a number', async () => {
    const llm = (answer: string) => fakeLlm((r) => (r.system.startsWith('You route') ? { queries: [{ name: 'top_scorer' }, { name: 'extras' }] } : { answer }));
    expect((await ask(llm('Top scorer has 777.'), 'a')).answer).not.toContain('777');
    expect((await ask(llm(`Best is ${best}.`), 'b')).answer).toBe(`Best is ${best}.`);
  });
  it('caches plans', async () => {
    const llm = fakeLlm(() => ({ queries: [{ name: 'score' }] }));
    const a = new Asker(llm);
    for (const q of ['What is the score?', 'what is the score', 'WHAT IS THE SCORE??']) await a.ask('demo', state, async () => state, q);
    expect(llm.calls).toHaveLength(1);
  });
  it('still works with no model, and still refuses', async () => {
    const down = fakeLlm(() => null);
    expect((await ask(down, 'Who is the top scorer?')).queries).toEqual(['top_scorer']);
    expect((await ask(down, 'How many runs has Khatri made?')).queries).toEqual(['player']);
    for (const q of ['Who was top scorer in the 2011 World Cup?', 'Will Mumbai win?', 'What is the weather like?', 'Tell me a joke']) expect((await ask(down, q)).grounded, q).toBe(false);
  });
  it('finds players by surname and small typos', () => {
    expect(findPlayer(state, 'khatri')).toBe('Arnav Khatri');
    expect(findPlayer(state, 'Kathwaha')).toBe('Rudra Kachwaha');
    expect(findPlayer(state, 'Sachin')).toBeNull();
  });
  it('every query copes with every stage of a match', () => {
    let s = initMatch([MUM, JAI], 10);
    const rng = mulberry32(1);
    for (let i = 0; i < 300; i++) {
      for (const [name, q] of Object.entries(QUERIES)) for (const innings of [undefined, 1, 2]) {
        const text = q.run(s, { innings, player: name === 'player' ? 'Kabir Dalvi' : undefined });
        expect(text.length).toBeGreaterThan(5);
        expect(text).not.toMatch(/undefined|NaN|Infinity|null/);
      }
      s = applyBall(s, nextDelivery(s, rng)).state;
    }
  });
  it('keyword planner reads the over number', () => expect(keywordPlan(state, 'what happened in over 3 of the first innings')).toEqual([{ name: 'over_summary', args: { over: 3, innings: 1 } }]));
});

describe('moderation', () => {
  it('blocks abuse in English and Hinglish, including disguises', () => {
    for (const t of ['fuck off', 'f u c k you', 'f.u.c.k', 'sh1t umpire', 'fuuuuck', 'teri maa ki madarchod', 'chutiya umpire', 'CHU.TI.YA', 'bhenchod', 'kill yourself', 'I will kill you', 'join https://spam.example', 'चूतिया']) {
      expect(ruleCheck(t), t).not.toBeNull();
    }
  });
  it('leaves cricket talk alone', () => {
    for (const t of ['What a shot!', 'He killed it', 'Assam boy playing well', 'class act', 'great bowling Gandhi ground', 'kya shot mara yaar', 'Dickson at cover', 'drop him, worst over ever', 'scunthorpe', 'shot of the day', 'lets go MUM 200+', 'balls are swinging', 'random over', 'Pakistan zindabad', 'laundry day']) {
      expect(ruleCheck(t), t).toBeNull();
    }
  });
  const verdicts = (block: (m: string) => boolean) => fakeLlm((r) => ({ results: JSON.parse(r.user).map((m: any) => ({ id: m.id, block: block(m.message) })) }));
  it('uses the model for the rest and caches it', async () => {
    const llm = verdicts((m) => /subtle/i.test(m));
    const m = new Moderator(llm);
    expect(await m.check('subtle insult')).toMatchObject({ allowed: false, by: 'ai' });
    await m.check('Subtle  insult');
    expect(await m.check('nice ball')).toMatchObject({ allowed: true, by: 'ai' });
    expect(llm.calls).toHaveLength(2);
  });
  it('shares calls between messages and gives each its own verdict', async () => {
    const llm = verdicts((m) => m.includes('bad'));
    const m = new Moderator(llm);
    const out = await Promise.all(Array.from({ length: 22 }, (_, i) => m.check(`${i % 4 ? 'good' : 'bad'} message ${i}`)));
    expect(out.map((v) => v.allowed)).toEqual(out.map((_, i) => i % 4 !== 0));
    expect(llm.calls.length).toBeLessThanOrEqual(4);
  });
  it('reads the reply shapes models have actually sent', () => {
    const r = [{ id: 0, block: true }];
    for (const out of [{ results: r }, r, [{ results: r }], { block: true }]) expect(resultsIn(out)).toEqual(r);
    for (const out of [null, {}, 'x', []]) expect(resultsIn(out === 'x' ? null : out)).toEqual([]);
  });
  it('falls back to stricter rules when no model answers', async () => {
    const m = new Moderator(fakeLlm(() => null));
    expect(await m.check('Great over!')).toMatchObject({ allowed: true, by: 'rules-only' });
    for (const t of ['You are a pathetic loser', 'tu ek number ka kutta hai']) expect(await m.check(t)).toMatchObject({ allowed: false, by: 'rules-only' });
  });
});

describe('innings summary', () => {
  it('always has 3 highlights and rejects invented numbers', async () => {
    let n = 30;
    while (!sim(n).state.innings[0].complete) n++;
    const done = sim(n).state;
    const fallback = await writeSummary(fakeLlm(() => ({ summary: 'They made 999.', highlights: ['a', 'b', 'c'] })), done, 1);
    expect(fallback.source).toBe('data');
    expect(fallback.highlights).toHaveLength(3);
    const good = await writeSummary(fakeLlm(() => ({ summary: `They made ${done.innings[0].runs}.`, highlights: ['a', 'b', 'c'] })), done, 1);
    expect(good.source).toBe('ai');
    expect(good.summary).toMatch(/need \d+ to win\.$/);
    // Seen live: every number was right, but the side batting first was described as chasing.
    for (const summary of [`They made ${done.innings[0].runs} in the chase.`, 'They need just one run to win.', 'A fine victory.']) {
      expect((await writeSummary(fakeLlm(() => ({ summary, highlights: ['a', 'b', 'c'] })), done, 1)).source, summary).toBe('data');
    }
  });
});
