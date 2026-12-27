export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'runout';
export type Bucket = '0-5' | '6-10' | '11+';
export const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

export interface Team {
  name: string;
  short: string;
  /** Batting order. */
  players: string[];
  /** Subset of players who bowl. */
  bowlers: string[];
  keeper: string;
}

/** What physically happened on one delivery. Everything else is derived from this. */
export interface Delivery {
  cycle: number;
  innings: 1 | 2;
  /** 1-based over number. */
  over: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  batRuns: number;
  extraType: ExtraType | null;
  extraRuns: number;
  wicket: { kind: WicketKind; playerOut: string; fielder: string | null } | null;
  freeHit: boolean;
  /** Descriptive colour, part of the ball data so commentary never has to invent it. */
  shot: string;
  length: string;
  zone: string;
}

export interface Score {
  team: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
}

/** The wire format of a delivery (WebSocket and REST). */
export interface BallMessage extends Delivery {
  type: 'ball';
  seq: number;
  matchId: string;
  /** Server clock, epoch ms, taken as the ball is stored. */
  ts: number;
  /** Ball of the over it counts as; an illegal ball carries the number still to be bowled. */
  ball: number;
  legal: boolean;
  runs: number;
  label: string;
  score: Score;
  overEnded: boolean;
  overRuns: number;
  inningsEnded: boolean;
  matchEnded: boolean;
  result: string | null;
  commentary?: string | null;
  commentarySource?: CommentarySource | null;
}

export type CommentarySource = 'ai-live' | 'ai-bank';

export interface BatterLine {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: string | null;
}
export interface BowlerLine {
  name: string;
  balls: number;
  runs: number;
  wickets: number;
  maidens: number;
  wides: number;
  noballs: number;
  dots: number;
}
export interface OverLine {
  over: number;
  bowler: string;
  runs: number;
  wickets: number;
  /** Runs charged to the bowler, used for maidens. */
  conceded: number;
  balls: string[];
  complete: boolean;
}
export interface InningsState {
  number: 1 | 2;
  batting: string;
  bowling: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: { wide: number; noball: number; bye: number; legbye: number };
  batters: BatterLine[];
  bowlers: BowlerLine[];
  overs: OverLine[];
  fow: { wicket: number; runs: number; overs: string; player: string }[];
  partnership: { runs: number; balls: number };
  striker: string;
  nonStriker: string;
  bowler: string | null;
  /** Highest over in which a ball has been bowled. Predictions up to here are locked. */
  lastStartedOver: number;
  freeHit: boolean;
  target: number | null;
  complete: boolean;
}
export interface MatchState {
  cycle: number;
  oversLimit: number;
  teams: [Team, Team];
  current: 1 | 2;
  innings: InningsState[];
  complete: boolean;
  result: string | null;
  previousResult: string | null;
}

export interface MatchView {
  id: string;
  title: string;
  venue: string;
  status: 'live' | 'upcoming' | 'completed';
  lastSeq: number;
  state: MatchState;
  nextOver: { innings: number; over: number } | null;
  summaries: SummaryView[];
}
export interface MatchListItem {
  id: string;
  title: string;
  venue: string;
  status: MatchView['status'];
  lastSeq: number;
  oversLimit: number;
  score: Score | null;
  nextOver: { innings: number; over: number } | null;
}
export interface SummaryView {
  cycle: number;
  innings: number;
  summary: string;
  highlights: string[];
  source: 'ai' | 'data';
}
export interface ChatView {
  id: number;
  userId: string;
  name: string;
  text: string;
  ts: number;
}
export interface LeaderRow {
  rank: number;
  userId: string;
  name: string;
  points: number;
  correct: number;
  predictions: number;
}
export interface PredictionView {
  cycle: number;
  innings: number;
  over: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  actualRuns: number | null;
}
export interface User {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

/** Everything the hub can push. Only deliveries use type "ball" and carry "seq". */
export type LiveMessage =
  | BallMessage
  | { type: 'commentary'; matchId: string; ballSeq: number; text: string; source: CommentarySource }
  | { type: 'chat'; matchId: string; message: ChatView }
  | { type: 'over_result'; matchId: string; cycle: number; innings: number; over: number; runs: number; bucket: Bucket }
  | { type: 'leaderboard'; matchId: string; leaderboard: LeaderRow[] }
  | ({ type: 'summary'; matchId: string } & SummaryView)
  | { type: 'presence'; matchId: string; viewers: number }
  | { type: 'hello'; matchId: string; lastSeq: number; oldestSeq: number };
