import { type FormEvent, useEffect, useRef, useState } from 'react';
import type { ChatView, MatchView } from '../../shared/types';
import { type Session, api } from './api';
import { Skeleton } from './Predict';

export function Chat({ matchId, chat, session, onLogin }: { matchId: string; chat: ChatView[] | null; session: Session | null; onLogin: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => { const el = list.current; if (el && pinned.current) el.scrollTop = el.scrollHeight; }, [chat]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!session) return onLogin();
    const sent = text;
    if (!sent.trim()) return;
    // Clear at once so the next message can be typed; put the text back if it is refused.
    setText(''); setError(null); pinned.current = true;
    try { await api(`/matches/${matchId}/chat`, { token: session.token, body: { text: sent } }); }
    catch (err) { setError((err as Error).message); setText((now) => now || sent); }
  }
  return (
    <section className="card talk" aria-label="Fan chat">
      {!chat ? <Skeleton rows={4} /> : chat.length === 0 ? <p className="empty">No messages yet. Say hello to the other fans.</p> : (
        <div className="messages" ref={list} role="log" aria-label="Messages" tabIndex={0} onScroll={(e) => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
          <ol>{chat.map((m) => <li key={m.id} className={m.userId === session?.user.id ? 'mine-msg' : undefined}><b>{m.name}</b><p>{m.text}</p></li>)}</ol>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <form className="compose" onSubmit={send}>
        <label className="sr" htmlFor="chat-text">Message</label>
        <input id="chat-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} autoComplete="off" placeholder={session ? 'Say something' : 'Log in to chat'} />
        <button type="submit" className="primary">Send</button>
      </form>
    </section>
  );
}

interface Turn { id: number; question: string; answer: string | null; ok: boolean }
const IDEAS = ['Who is the top scorer?', 'What do they need to win?', 'Best bowler so far?', 'What happened in the last over?'];
const Recognition: any = typeof window !== 'undefined' && ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition);

export function Ask({ view, session, onLogin }: { view: MatchView; session: Session | null; onLogin: () => void }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const mic = useRef<any>(null);
  useEffect(() => () => { mic.current?.abort(); window.speechSynthesis?.cancel(); }, []);

  async function ask(question: string, aloud = false) {
    question = question.trim();
    if (question.length < 2 || busy) return;
    if (!session) return onLogin();
    const id = Date.now();
    setText(''); setBusy(true);
    setTurns((t) => [{ id, question, answer: null, ok: true }, ...t]);
    let answer: string; let ok = true;
    try { answer = (await api<{ answer: string }>(`/matches/${view.id}/ask`, { token: session.token, body: { question } })).answer; }
    catch (e) { answer = (e as Error).message; ok = false; }
    setTurns((t) => t.map((x) => (x.id === id ? { ...x, answer, ok } : x)));
    setBusy(false);
    if (aloud && ok && window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(answer.replace(/(\d+)\/(\d+)/g, '$1 for $2'));
      u.lang = 'en-IN';
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    }
  }
  function listen() {
    if (listening) return mic.current?.stop();
    if (!session) return onLogin();
    setMicError(null);
    const r = new Recognition();
    mic.current = r;
    r.lang = 'en-IN';
    r.interimResults = true;
    let heard = '';
    r.onresult = (e: any) => { heard = [...e.results].map((x: any) => x[0].transcript).join(''); setText(heard); };
    r.onerror = (e: any) => { if (e.error !== 'aborted') setMicError(e.error === 'not-allowed' ? 'Allow microphone access to ask by voice.' : "Didn't catch that. Try again."); };
    r.onend = () => { setListening(false); if (heard) void ask(heard, true); };
    r.start();
    setListening(true);
  }
  return (
    <section className="card talk" aria-label="Ask the match">
      <form className="compose" onSubmit={(e) => { e.preventDefault(); void ask(text); }}>
        <label className="sr" htmlFor="ask-text">Your question</label>
        <input id="ask-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} autoComplete="off" placeholder={listening ? 'Listening…' : 'Ask about this match'} />
        {Recognition && <button type="button" className={listening ? 'mic on' : 'mic'} onClick={listen} aria-pressed={listening} aria-label={listening ? 'Stop listening' : 'Ask by voice'}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg></button>}
        <button type="submit" className="primary" disabled={busy}>Ask</button>
      </form>
      {micError && <p className="error" role="alert">{micError}</p>}
      <div className="ideas">{IDEAS.map((q) => <button key={q} type="button" onClick={() => ask(q)} disabled={busy}>{q}</button>)}</div>
      <div className="answers" aria-live="polite">
        {turns.map((t) => <article key={t.id}><h3>{t.question}</h3>{t.answer === null ? <p className="thinking">Checking the scorecard…</p> : <p className={t.ok ? undefined : 'error'}>{t.answer}</p>}</article>)}
        {turns.length === 0 && <p className="empty">Answers come only from this match's scorecard. If it isn't in there, you'll be told so.</p>}
      </div>
    </section>
  );
}
