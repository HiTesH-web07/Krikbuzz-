/**
 * The numeric guard. Text from a model is shown only if every number in it also appears in
 * the facts the model was given. Otherwise the caller falls back to text built from data.
 */
const WORDS: Record<string, number> = {
  zero: 0, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, century: 100,
  fours: 4, sixes: 6, double: 2, hattrick: 3, 'hat-trick': 3,
};
// "one" is left out: it is usually a pronoun ("that one races away").
const TOKEN = new RegExp(`\\d+(?:\\.\\d+)?|\\b(?:${Object.keys(WORDS).join('|')})\\b`, 'gi');

export function numbersIn(text: string): number[] {
  return (text.match(TOKEN) ?? []).map((t) => (/^\d/.test(t) ? Number(t) : WORDS[t.toLowerCase()]));
}
export function factNumbers(facts: unknown, out = new Set<number>()): Set<number> {
  if (typeof facts === 'number') out.add(facts);
  else if (typeof facts === 'string') numbersIn(facts).forEach((n) => out.add(n));
  else if (facts && typeof facts === 'object') Object.values(facts).forEach((v) => factNumbers(v, out));
  return out;
}
export function grounded(text: string, facts: unknown): boolean {
  const allowed = factNumbers(facts);
  return numbersIn(text).every((n) => allowed.has(n));
}
