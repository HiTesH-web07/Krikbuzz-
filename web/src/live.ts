import { useCallback, useEffect, useReducer, useRef } from 'react';
import { applyBall } from '../../shared/engine';
import type { BallMessage, ChatView, LeaderRow, LiveMessage, MatchView } from '../../shared/types';
import { ApiError, api } from './api';

export type Conn = 'connecting' | 'live' | 'reconnecting' | 'offline';
export interface LiveState {
  view: MatchView | null;
  balls: BallMessage[];
  chat: ChatView[] | null;
  board: LeaderRow[] | null;
  viewers: number;
  /** Goes up each time an over is scored, so personal predictions can be refreshed. */
  settled: number;
  conn: Conn;
  savedAt: number | null;
  error: string | null;
}
const EMPTY: LiveState = { view: null, balls: [], chat: null, board: null, viewers: 0, settled: 0, conn: 'connecting', savedAt: null, error: null };
const KEEP = 150;

type Action =
  | { t: 'reset' }
  | { t: 'loaded'; view: MatchView; balls: BallMessage[]; savedAt?: number }
  | { t: 'conn'; conn: Conn }
  | { t: 'error'; error: string }
  | { t: 'chat'; chat: ChatView[] }
  | { t: 'board'; board: LeaderRow[] }
  | { t: 'msg'; m: LiveMessage };

function reduce(s: LiveState, a: Action): LiveState {
  switch (a.t) {
    case 'reset': return EMPTY;
    case 'loaded': return { ...s, view: a.view, balls: a.balls, savedAt: a.savedAt ?? null, error: null };
    case 'conn': return { ...s, conn: a.conn, savedAt: a.conn === 'live' ? null : s.savedAt };
    case 'error': return { ...s, error: a.error };
    case 'chat': return { ...s, chat: a.chat };
    case 'board': return { ...s, board: a.board };
    case 'msg': {
      const m = a.m;
      switch (m.type) {
        case 'ball': {
          if (!s.view || m.seq !== s.view.lastSeq + 1) return s;
          const state = applyBall(s.view.state, m).state;
          return { ...s, view: { ...s.view, state, lastSeq: m.seq, status: s.view.id !== 'demo' && m.matchEnded ? 'completed' : 'live' }, balls: [...s.balls, m].slice(-KEEP) };
        }
        case 'commentary': return { ...s, balls: s.balls.map((b) => (b.seq === m.ballSeq ? { ...b, commentary: m.text, commentarySource: m.source } : b)) };
        case 'chat': return s.chat?.some((c) => c.id === m.message.id) ? s : { ...s, chat: [...(s.chat ?? []), m.message].slice(-200) };
        case 'leaderboard': return { ...s, board: m.leaderboard };
        case 'over_result': return { ...s, settled: s.settled + 1 };
        case 'presence': return { ...s, viewers: m.viewers };
        case 'summary': return s.view ? { ...s, view: { ...s.view, summaries: [{ cycle: m.cycle, innings: m.innings, summary: m.summary, highlights: m.highlights, source: m.source }, ...s.view.summaries].slice(0, 2) } } : s;
        default: return s;
      }
    }
  }
}

const cacheKey = (id: string) => `krik.match.${id}`;

/** Follows a match: loads the scorecard, then applies every ball in order, reconnecting as needed. */
export function useMatch(id: string) {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const latest = useRef(state);
  latest.current = state;
  const retry = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    /** Last ball applied. Sent as ?since= on every reconnect. */
    let seq = -1;
    dispatch({ t: 'reset' });

    async function load() {
      const view = await api<MatchView>(`/matches/${id}`);
      const { balls } = await api<{ balls: BallMessage[] }>(`/matches/${id}/balls?since=${Math.max(0, view.lastSeq - 36)}`);
      if (stopped) return;
      // Balls bowled between the two requests are left for the socket to deliver.
      seq = view.lastSeq;
      dispatch({ t: 'loaded', view, balls: balls.filter((b) => b.seq <= seq) });
    }
    function extras() {
      api<{ messages: ChatView[] }>(`/matches/${id}/chat`).then((r) => !stopped && dispatch({ t: 'chat', chat: r.messages })).catch(() => {});
      api<{ leaderboard: LeaderRow[] }>(`/matches/${id}/leaderboard`).then((r) => !stopped && dispatch({ t: 'board', board: r.leaderboard })).catch(() => {});
    }
    async function start() {
      clearTimeout(timer);
      if (stopped) return;
      try {
        if (seq < 0) await load();
        if (stopped) return;
        extras();
        connect();
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.status === 404) return dispatch({ t: 'error', error: e.message });
        if (!latest.current.view) {
          try {
            const saved = JSON.parse(localStorage.getItem(cacheKey(id)) ?? 'null');
            if (saved) dispatch({ t: 'loaded', ...saved });
            else dispatch({ t: 'error', error: (e as Error).message });
          } catch { dispatch({ t: 'error', error: (e as Error).message }); }
        }
        again();
      }
    }
    function again() {
      if (stopped) return;
      dispatch({ t: 'conn', conn: navigator.onLine ? 'reconnecting' : 'offline' });
      clearTimeout(timer);
      // Random spread stops every phone reconnecting in the same instant after an outage.
      timer = setTimeout(start, Math.min(10_000, 500 * 2 ** attempt++) * (0.5 + Math.random()));
    }
    function heard() {
      clearTimeout(silence);
      // Presence arrives every 5s, so a long silence means the connection is dead.
      silence = setTimeout(() => ws?.close(), 13_000);
    }
    function connect() {
      const sock = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?matchId=${id}&since=${seq}`);
      ws = sock;
      heard();
      sock.onmessage = (e) => {
        if (sock !== ws) return;
        heard();
        const m = JSON.parse(e.data) as LiveMessage;
        if (m.type === 'hello') {
          attempt = 0;
          // Away so long that our place in the match is no longer stored: start afresh.
          if (m.oldestSeq > seq + 1 || m.lastSeq < seq) { seq = -1; sock.close(); return; }
          return dispatch({ t: 'conn', conn: 'live' });
        }
        if (m.type === 'ball') {
          if (m.seq <= seq) return;
          if (m.seq !== seq + 1) return sock.close();
          seq = m.seq;
        }
        dispatch({ t: 'msg', m });
      };
      sock.onclose = () => { if (sock === ws) { clearTimeout(silence); ws = null; again(); } };
    }
    const wake = () => { if (!ws) { attempt = 0; void start(); } };
    const visible = () => { if (document.visibilityState === 'visible') wake(); };
    const lost = () => ws?.close();
    retry.current = () => { dispatch({ t: 'reset' }); wake(); };
    addEventListener('online', wake);
    addEventListener('offline', lost);
    document.addEventListener('visibilitychange', visible);
    const save = setInterval(() => {
      const { view, balls, conn } = latest.current;
      if (view?.id === id && conn === 'live') try { localStorage.setItem(cacheKey(id), JSON.stringify({ view, balls: balls.slice(-36), savedAt: Date.now() })); } catch { /* storage full or blocked */ }
    }, 4000);
    void start();
    return () => {
      stopped = true;
      clearTimeout(timer); clearTimeout(silence); clearInterval(save);
      removeEventListener('online', wake); removeEventListener('offline', lost); document.removeEventListener('visibilitychange', visible);
      const w = ws; ws = null; w?.close();
    };
  }, [id]);

  return { ...state, retry: useCallback(() => retry.current(), []) };
}
