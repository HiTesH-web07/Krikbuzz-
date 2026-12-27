import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { BallMessage, MatchListItem } from '../../shared/types';
import { ApiError, type Session, api, loadSession, saveSession } from './api';
import { Scoreboard, Scorecard } from './Board';
import { Feed } from './Feed';
import { type LiveState, useMatch } from './live';
import { Predict, Skeleton } from './Predict';
import { Ask, Chat } from './Social';

type Tab = 'live' | 'card' | 'predict' | 'chat' | 'ask';
const LABEL: Record<Tab, string> = { live: 'Live', card: 'Scorecard', predict: 'Predict', chat: 'Chat', ask: 'Ask' };

function useWide() {
  const q = '(min-width: 960px)';
  const [wide, set] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q); const on = () => set(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return wide;
}

export function App() {
  const [matchId, setMatchId] = useState('demo');
  const [matches, setMatches] = useState<MatchListItem[]>([]);
  const [session, setSession] = useState<Session | null>(loadSession);
  const [login, setLogin] = useState(false);
  const [tab, setTab] = useState<Tab>('live');
  const wide = useWide();
  const m = useMatch(matchId);
  const change = useCallback((s: Session | null) => { setSession(s); saveSession(s); }, []);

  useEffect(() => { api<{ matches: MatchListItem[] }>('/matches').then((r) => setMatches(r.matches)).catch(() => {}); }, [m.conn]);
  useEffect(() => {
    // Drop a session the server no longer accepts.
    const s = loadSession();
    if (s) api('/auth/me', { token: s.token }).catch((e) => { if (e instanceof ApiError && e.status === 401) change(null); });
  }, [change]);

  const onLogin = () => setLogin(true);
  const panel = (t: Tab) => {
    if (!m.view) return null;
    switch (t) {
      case 'live': return <Feed view={m.view} balls={m.balls} />;
      case 'card': return <Scorecard view={m.view} />;
      case 'predict': return <Predict view={m.view} board={m.board} settled={m.settled} session={session} onLogin={onLogin} />;
      case 'chat': return <Chat matchId={matchId} chat={m.chat} session={session} onLogin={onLogin} />;
      case 'ask': return <Ask view={m.view} session={session} onLogin={onLogin} />;
    }
  };
  const left: Tab = tab === 'card' ? 'card' : 'live';
  const [right, setRight] = useState<Tab>('predict');

  return (
    <>
      <header className="top">
        <span className="brand">Krikbuzz<b>Live</b></span>
        <Status m={m} />
        <span className="grow" />
        <Notify matchId={matchId} />
        {session ? <button type="button" className="quiet" onClick={() => change(null)} aria-label={`Log out ${session.user.name}`}>Log out</button> : <button type="button" className="quiet" onClick={onLogin}>Log in</button>}
      </header>
      {matches.length > 1 && (
        <nav className="matches" aria-label="Matches">
          {matches.map((x) => <button key={x.id} type="button" aria-current={x.id === matchId || undefined} onClick={() => setMatchId(x.id)}>{x.title.replace(/(\w+) \w+ vs (\w+) \w+/, '$1 v $2')}<small>{x.status === 'live' ? 'Live' : x.status === 'upcoming' ? 'Upcoming' : 'Finished'}</small></button>)}
        </nav>
      )}
      <main>
        {m.view ? <Scoreboard view={m.view} last={m.balls.at(-1)} /> : m.error ? (
          <div className="card fail" role="alert"><h1>Can't load the match</h1><p>{m.error}</p><button type="button" className="primary" onClick={m.retry}>Try again</button></div>
        ) : <div className="board loading" role="status" aria-label="Loading the score"><i /><i /><i /></div>}
        {session?.user.role === 'admin' && m.view && <Admin matchId={matchId} upcoming={m.view.status === 'upcoming'} token={session.token} />}
        {!m.view && !m.error && <div className="card"><Skeleton rows={6} /></div>}
        {m.view && (wide ? (
          <div className="columns">
            <div><Tabs name="play" tabs={['live', 'card']} value={left} onChange={setTab} /><Panel name="play" tab={left}>{panel(left)}</Panel></div>
            <div><Tabs name="fans" tabs={['predict', 'chat', 'ask']} value={right} onChange={setRight} /><Panel name="fans" tab={right}>{panel(right)}</Panel></div>
          </div>
        ) : <><Panel name="all" tab={tab}>{panel(tab)}</Panel><Tabs name="all" tabs={['live', 'card', 'predict', 'chat', 'ask']} value={tab} onChange={setTab} bottom /></>)}
      </main>
      <Announcer ball={m.balls.at(-1)} live={m.conn === 'live'} />
      {login && <Login onClose={() => setLogin(false)} onDone={(s) => { change(s); setLogin(false); }} />}
    </>
  );
}

function Tabs({ name, tabs, value, onChange, bottom }: { name: string; tabs: Tab[]; value: Tab; onChange: (t: Tab) => void; bottom?: boolean }) {
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.indexOf(value);
    const to = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    onChange(tabs[to]);
    document.getElementById(`${name}-tab-${tabs[to]}`)?.focus();
  };
  return (
    <div className={bottom ? 'tabs bottom' : 'tabs'} role="tablist" aria-label="Match sections" onKeyDown={key}>
      {tabs.map((t) => <button key={t} id={`${name}-tab-${t}`} type="button" role="tab" aria-selected={t === value} aria-controls={`${name}-panel`} tabIndex={t === value ? 0 : -1} onClick={() => { onChange(t); if (bottom) scrollTo({ top: 0 }); }}>{LABEL[t]}</button>)}
    </div>
  );
}
const Panel = ({ name, tab, children }: { name: string; tab: Tab; children: React.ReactNode }) => <div id={`${name}-panel`} role="tabpanel" aria-labelledby={`${name}-tab-${tab}`} className="panel">{children}</div>;

function Status({ m }: { m: LiveState }) {
  if (m.conn === 'live') return <span className="status on" role="status">{m.viewers > 0 ? `${m.viewers.toLocaleString('en-IN')} watching` : 'Connected'}</span>;
  const saved = m.savedAt && new Date(m.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return <span className="status" role="status">{m.conn === 'connecting' ? 'Connecting' : saved ? `Offline, saved ${saved}` : m.conn === 'offline' ? 'Offline' : 'Reconnecting'}</span>;
}

/** Tells screen readers about the moments that matter, not every dot ball. */
function Announcer({ ball: b, live }: { ball: BallMessage | undefined; live: boolean }) {
  let text = '';
  if (b && live) {
    const score = `${b.score.team} ${b.score.runs} for ${b.score.wickets}`;
    if (b.wicket) text = `Wicket. ${b.wicket.playerOut} is out. ${score}.`;
    else if (b.batRuns >= 4) text = `${b.batRuns === 6 ? 'Six' : 'Four'} to ${b.striker}. ${score}.`;
    else if (b.overEnded) text = `End of over ${b.over}. ${score}.`;
  }
  return <p className="sr" aria-live="polite">{text}</p>;
}

function Login({ onClose, onDone }: { onClose: () => void; onDone: (s: Session) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { onDone(await api<Session>(`/auth/${mode}`, { body: Object.fromEntries(new FormData(e.currentTarget)) })); }
    catch (err) { setError((err as Error).message.replace(/^(\w+): /, (_, f) => `${f[0].toUpperCase()}${f.slice(1)} `)); setBusy(false); }
  }
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="login-title">
      <form onSubmit={submit}>
        <h2 id="login-title">{mode === 'signup' ? 'Join the match' : 'Welcome back'}</h2>
        <p className="hint">Predict overs, chat with fans and ask about the match.</p>
        {mode === 'signup' && <label>Name<input name="name" required maxLength={40} autoComplete="nickname" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={mode === 'signup' ? 6 : 1} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />{mode === 'signup' && <small>At least 6 characters</small>}</label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>{mode === 'signup' ? 'Create account' : 'Log in'}</button>
        <div className="dialog-foot">
          <button type="button" className="link" onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setError(null); }}>{mode === 'signup' ? 'I have an account' : 'Create an account'}</button>
          <button type="button" className="link" onClick={() => ref.current?.close()}>Close</button>
        </div>
      </form>
    </dialog>
  );
}

const bytes = (b64: string) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
function Notify({ matchId }: { matchId: string }) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const [on, setOn] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { if (supported) navigator.serviceWorker.getRegistration().then((r) => r?.pushManager.getSubscription()).then((s) => setOn(!!s)).catch(() => {}); }, [supported]);
  useEffect(() => { if (!note) return; const t = setTimeout(() => setNote(null), 5000); return () => clearTimeout(t); }, [note]);
  if (!supported) return null;
  async function toggle() {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return setNote('Wicket alerts are not available here.');
      const have = await reg.pushManager.getSubscription();
      if (have) {
        await api(`/matches/${matchId}/push`, { method: 'DELETE', body: { endpoint: have.endpoint } });
        await have.unsubscribe();
        setOn(false);
        return setNote('Wicket alerts are off.');
      }
      if ((await Notification.requestPermission()) !== 'granted') return setNote('Allow notifications in your browser settings to get wicket alerts.');
      const { publicKey } = await api<{ publicKey: string }>('/push/key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
      const { endpoint, keys } = sub.toJSON();
      await api(`/matches/${matchId}/push`, { body: { endpoint, keys } });
      setOn(true);
      setNote('You will get an alert for every wicket.');
    } catch { setNote("Couldn't change wicket alerts. Try again."); }
  }
  return (
    <>
      <button type="button" className={on ? 'bell on' : 'bell'} onClick={toggle} aria-pressed={on} aria-label="Wicket alerts" title="Wicket alerts"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" /></svg></button>
      {note && <p className="toast" role="status">{note}</p>}
    </>
  );
}

function Admin({ matchId, upcoming, token }: { matchId: string; upcoming: boolean; token: string }) {
  const [note, setNote] = useState('');
  const run = (body: object, done: string) => api(`/matches/${matchId}/simulate`, { token, body }).then(() => setNote(done), (e) => setNote(e.message));
  return (
    <section className="admin" aria-label="Admin controls">
      <b>Admin</b>
      {upcoming ? <button type="button" onClick={() => run({ action: 'start' }, 'Match started.')}>Start match</button>
        : (['wicket', 'six', 'four'] as const).map((e) => <button key={e} type="button" onClick={() => run({ event: e }, `Next ball: ${e}.`)}>{e[0].toUpperCase() + e.slice(1)}</button>)}
      <span role="status">{note}</span>
    </section>
  );
}
