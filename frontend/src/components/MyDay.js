import React, { useState, useEffect, useCallback, useMemo } from 'react';
import './BillingStatements.css';
import './WorkOrders.css';
import { WorkOrderView, dayLabel, timeLabel, mapsLink, statusPill } from './WorkOrders';

// Field staff home screen: today's (and tomorrow's) work orders, Mark done, Past work orders.
// Work-order texts link here (?myday). Opening My Day marks the work orders "opened" for the office.

const firstLine = (s) => String(s || '').split(/\n/).find((l) => l.trim()) || '';

function OrderCard({ wo, onView, onDone, busy }) {
  const done = wo.status === 'closed';
  return (
    <div className={`md-card ${done ? 'done' : ''}`}>
      <div className="md-top"><span>{wo.start_time ? timeLabel(wo.start_time) : 'Time not set'}</span><span>{wo.job_type || ''}</span></div>
      <strong className="md-job">{wo.job_nickname || wo.job_address}</strong>
      {wo.job_address && <a className="md-dir" href={mapsLink(wo.job_address)} target="_blank" rel="noopener noreferrer">Directions (Maps)</a>}
      <div className="md-task">{firstLine(wo.scope)}</div>
      <div className="md-btns">
        <button className="bs-btn bs-btn-primary" onClick={() => onView(wo)}>View work order</button>
        {done ? <span className="md-donebadge">Done ✓</span> : <button className="bs-btn" onClick={() => onDone(wo)} disabled={busy}>Mark done</button>}
      </div>
    </div>
  );
}

// Everyone board card: where a crew is. Only your own can be opened (DJ, Dec 3).
function BoardCard({ wo, onOpen }) {
  const done = wo.status === 'closed';
  return (
    <div className={`md-bcard ${wo.on_crew ? 'mine' : ''}`}>
      <div className="md-top"><span>{wo.start_time ? timeLabel(wo.start_time) : 'Time not set'}</span>
        <span className={done ? 'bs-pill bs-pill-ok' : 'bs-pill wo-pill-open'}>{done ? 'Done ✓' : 'In progress'}</span></div>
      <div className="md-bjob"><strong>{wo.job_address || wo.job_nickname}</strong>
        {wo.job_address && <a href={mapsLink(wo.job_address)} target="_blank" rel="noopener noreferrer">Directions</a>}</div>
      <div className="md-bcrew">👷 {wo.crew.map((c) => c.name).join(', ')}{wo.temps ? ' + Temps' : ''}</div>
      {wo.scope_line && <div className="md-bscope">{wo.scope_line}</div>}
      {wo.on_crew && <button className="bs-btn bs-btn-primary md-bopen" onClick={() => onOpen(wo)}>Open</button>}
    </div>
  );
}

function MyDay({ apiUrl, token, currentUser, onLogTime, onAddReceipt, onOpenJob }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [screen, setScreen] = useState({ kind: 'day' }); // day | view | past
  const [past, setPast] = useState([]);
  const [pastQ, setPastQ] = useState('');
  const [pastAll, setPastAll] = useState(false);
  const [mode, setMode] = useState('mine');          // 'mine' | 'everyone'
  const [boardDay, setBoardDay] = useState('today'); // 'today' | 'tomorrow'
  const [board, setBoard] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/my-day`, { headers: auth });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not load My Day');
      setData(d); setError('');
    } catch (e) { setError(e.message); }
  }, [apiUrl, auth]);
  useEffect(() => { if (screen.kind === 'day') load(); }, [load, screen.kind]);

  const loadBoard = useCallback(async () => {
    if (!data) return;
    setBoard(null);
    try {
      const date = boardDay === 'tomorrow' ? data.tomorrow : data.today;
      const res = await fetch(`${apiUrl}/api/work-orders-board?date=${date}`, { headers: auth });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not load everyone\'s work orders');
      setBoard(d);
    } catch (e) { setError(e.message); }
  }, [apiUrl, auth, data, boardDay]);
  useEffect(() => { if (screen.kind === 'day' && mode === 'everyone') loadBoard(); }, [loadBoard, screen.kind, mode]);

  const loadPast = useCallback(async () => {
    const p = new URLSearchParams({ days: pastAll ? '0' : '30' });
    if (pastQ.trim()) p.set('q', pastQ.trim());
    const res = await fetch(`${apiUrl}/api/my-work-orders/past?${p}`, { headers: auth });
    const d = await res.json().catch(() => []);
    if (res.ok) setPast(d);
  }, [apiUrl, auth, pastQ, pastAll]);
  useEffect(() => { if (screen.kind === 'past') { const t = setTimeout(loadPast, 250); return () => clearTimeout(t); } return undefined; }, [loadPast, screen.kind]);

  const view = async (wo) => {
    const res = await fetch(`${apiUrl}/api/work-orders/${wo.id}`, { headers: auth });
    const d = await res.json().catch(() => ({}));
    if (res.ok) setScreen({ kind: 'view', wo: d, from: screen.kind });
  };
  const markDone = async (wo) => {
    setBusy(true);
    try {
      const res = await fetch(`${apiUrl}/api/work-orders/${wo.id}/done`, { method: 'POST', headers: auth });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not mark it done');
      await load();
      if (window.confirm('Marked done. Log your time for this job now?\n\nOK = open Time\nCancel = later')) onLogTime(wo.job_id);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  if (screen.kind === 'view') {
    return (
      <div className="md">
        <WorkOrderView wo={screen.wo} apiUrl={apiUrl} token={token} currentUser={currentUser} onLogTime={onLogTime} onOpenJob={onOpenJob}
          onBack={() => setScreen({ kind: screen.from || 'day' })} onChanged={(d) => d && setScreen({ ...screen, wo: d })} />
      </div>
    );
  }

  if (screen.kind === 'past') {
    return (
      <div className="md">
        <button className="bs-link" onClick={() => setScreen({ kind: 'day' })}>← My Day</button>
        <h2 className="bs-title">Past work orders</h2>
        <input className="wo-search" value={pastQ} onChange={(e) => setPastQ(e.target.value)} placeholder="Search job or address" aria-label="Search past work orders" />
        {past.length === 0 ? <div className="bs-muted">No past work orders{pastAll ? '' : ' in the last 30 days'}.</div> : past.map((w) => {
          const p = statusPill(w);
          return (
            <button key={w.id} className="md-past" onClick={() => view(w)}>
              <span className="md-top"><span>{dayLabel(w.work_date)} · #{w.number}</span><span className={p.cls}>{p.label}</span></span>
              <strong>{w.job_nickname || w.job_address}</strong>
              <span className="bs-muted">{firstLine(w.scope)}</span>
            </button>
          );
        })}
        {!pastAll && <button className="bs-btn" onClick={() => setPastAll(true)}>Show older</button>}
      </div>
    );
  }

  const today = data ? data.orders : [];
  const tomorrow = data ? data.tomorrow_orders : [];
  const toggle = (
    <div className="md-seg" role="tablist">
      <button role="tab" aria-selected={mode === 'mine'} className={mode === 'mine' ? 'on' : ''} onClick={() => setMode('mine')}>Mine</button>
      <button role="tab" aria-selected={mode === 'everyone'} className={mode === 'everyone' ? 'on' : ''} onClick={() => setMode('everyone')}>Everyone</button>
    </div>
  );

  if (mode === 'everyone') {
    const n = board ? board.orders.length : 0;
    return (
      <div className="md">
        {error && <div className="bs-alert bs-alert-error" role="alert">{error}</div>}
        {toggle}
        <div className="md-bhead">
          <div className="md-days">
            <button className={boardDay === 'today' ? 'on' : ''} onClick={() => setBoardDay('today')}>Today</button>
            <button className={boardDay === 'tomorrow' ? 'on' : ''} onClick={() => setBoardDay('tomorrow')}>Tomorrow</button>
          </div>
          {board && <span className="bs-muted">{n} work order{n === 1 ? '' : 's'} · {board.people} {board.people === 1 ? 'person' : 'people'}</span>}
        </div>
        {!board ? <div className="bs-muted">Loading…</div> : n === 0 ? (
          <div className="md-empty">No work orders {boardDay === 'tomorrow' ? 'tomorrow' : 'today'}.</div>
        ) : board.orders.map((w) => <BoardCard key={w.id} wo={w} onOpen={view} />)}
      </div>
    );
  }

  return (
    <div className="md">
      {error && <div className="bs-alert bs-alert-error" role="alert">{error}</div>}
      {toggle}
      <div className="md-h">Today's work orders{data ? <span className="bs-muted"> · {dayLabel(data.today)}</span> : null}</div>
      {!data ? <div className="bs-muted">Loading…</div> : today.length === 0 ? (
        <div className="md-empty">No work orders today. You can still log time or add a receipt for any job.</div>
      ) : today.map((w) => <OrderCard key={w.id} wo={w} onView={view} onDone={markDone} busy={busy} />)}

      {tomorrow.length > 0 && (
        <>
          <div className="md-h">Tomorrow<span className="bs-muted"> · {dayLabel(data.tomorrow)}</span></div>
          {tomorrow.map((w) => <OrderCard key={w.id} wo={w} onView={view} onDone={markDone} busy={busy} />)}
        </>
      )}

      <div className="md-quick">
        <button className="bs-btn bs-btn-primary" onClick={() => onLogTime('')}>Log time</button>
        <button className="bs-btn md-receipt" onClick={onAddReceipt}>Add receipt</button>
      </div>
      <button className="md-pastlink" onClick={() => setScreen({ kind: 'past' })}><span>Past work orders</span><span className="bs-muted">Last 30 days ›</span></button>
    </div>
  );
}

export default MyDay;
