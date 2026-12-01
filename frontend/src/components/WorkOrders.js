import React, { useState, useEffect, useCallback, useMemo } from 'react';
import './BillingStatements.css';
import './WorkOrders.css';

// Work Orders. Design: project doc "UI_Roadmap.md" (DJ, Nov 2026).
// One-day work orders, one per crew, closed by the crew (Mark done). Texts: 5 PM ET the evening
// before (bundled per person) or right away for same-day changes — handled by the server.

export const STANDARD_FOOTER = 'Notify the office before working outside the scope of work or the allotted time. ' +
  'When the crew is finished, Mark done in CORE.';

const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const addDays = (d, n) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};
// Next workday (Mon–Fri) after a date — used by Clone. The office can change it.
const nextWorkday = (d) => {
  let n = addDays(d, 1);
  for (let i = 0; i < 3; i++) {
    const [y, m, dd] = n.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, dd)).getUTCDay();
    if (dow !== 0 && dow !== 6) break;
    n = addDays(n, 1);
  }
  return n;
};
export const dayLabel = (d) => {
  if (!d) return '';
  const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, dd, 12));
  return `${dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${m}/${dd}`;
};
export const timeLabel = (t) => {
  if (!t) return '';
  const [h, mi] = String(t).split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(mi || 0).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};
const stamp = (s) => {
  if (!s) return '';
  const d = new Date(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? '' : 'Z'));
  return d.toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
};
export const mapsLink = (address) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address || '')}`;

export const statusPill = (wo) => {
  if (wo.status === 'closed') return { label: `Closed · ${wo.closed_by || ''}${wo.closed_at ? ' ' + stamp(wo.closed_at) : ''}`, cls: 'bs-pill bs-pill-ok' };
  if (wo.not_closed) return { label: 'Not closed', cls: 'bs-pill bs-pill-warn' };
  return { label: wo.work_date === todayET() ? 'Open · today' : 'Open', cls: 'bs-pill wo-pill-open' };
};

const FIELDS = [
  ['scope', 'Scope of work', 5, 'What the crew is doing today, by room/area'],
  ['protection', 'Protection, containment & treatment', 3, 'e.g. Poly floors to the work area, zip wall at hallway'],
  ['supplies', 'Supplies & equipment', 3, 'One per line'],
  ['instructions', 'Site / daily instructions', 3, 'e.g. Send Ronny an end-of-day summary with photos'],
  ['contingency', 'If… then…', 2, 'e.g. If moisture extends beyond the marked areas, photograph before/after and notify Ronny'],
];

const blank = (jobId) => ({
  job_id: jobId || '', work_date: todayET(), start_time: '07:30', crew: [], temps: false, vehicle: '', workphotos_url: '',
  parking: '', access_info: '', scope: '', protection: '', supplies: '', instructions: '', contingency: '',
});
const fromWO = (wo, clone) => ({
  job_id: wo.job_id, work_date: clone ? nextWorkday(wo.work_date) : wo.work_date, start_time: wo.start_time || '',
  crew: wo.crew.map((c) => c.user_id), temps: !!wo.temps, vehicle: wo.vehicle || '', workphotos_url: wo.workphotos_url || '',
  parking: wo.parking || '', access_info: wo.access_info || '', scope: wo.scope || '', protection: wo.protection || '',
  supplies: wo.supplies || '', instructions: wo.instructions || '', contingency: wo.contingency || '',
});

// ---------- New / edit / clone ----------
export function WorkOrderEditor({ apiUrl, token, jobs, jobId, existing, cloneFrom, onSaved, onCancel }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [form, setForm] = useState(existing ? fromWO(existing) : cloneFrom ? fromWO(cloneFrom, true) : blank(jobId));
  const [users, setUsers] = useState([]);
  const [vehicles, setVehicles] = useState([]);
  const [crewSearch, setCrewSearch] = useState('');
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch(`${apiUrl}/api/users/active`, { headers: auth }).then((r) => (r.ok ? r.json() : [])).then((l) => setUsers(Array.isArray(l) ? l : [])).catch(() => {});
    fetch(`${apiUrl}/api/work-orders-vehicles`, { headers: auth }).then((r) => (r.ok ? r.json() : [])).then((l) => setVehicles(Array.isArray(l) ? l : [])).catch(() => {});
  }, [apiUrl, auth]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const toggleCrew = (id) => setForm((f) => ({ ...f, crew: f.crew.includes(id) ? f.crew.filter((x) => x !== id) : [...f.crew, id] }));
  const job = (jobs || []).find((j) => j.id === form.job_id);
  const pickable = (jobs || []).filter((j) => j.status !== 'Project Cancelled' || j.id === form.job_id)
    .sort((a, b) => String(a.nickname || a.address).localeCompare(String(b.nickname || b.address)));
  const q = crewSearch.trim().toLowerCase();
  const shownUsers = users.filter((u) => !q || u.name.toLowerCase().includes(q) || form.crew.includes(u.id));

  const today = todayET();
  const textHint = !form.job_id ? 'Pick a job at the top to save.'
    : form.work_date === today ? 'Work order for today: either button texts the crew right away.'
    : form.work_date === addDays(today, 1) ? 'The crew gets it in the 5:00 PM text tonight (or right away if that text already went out).'
      : form.work_date > today ? `"Save & schedule text" = the 5:00 PM text the evening before (${dayLabel(addDays(form.work_date, -1))}). "Save & Send Now" = text the crew now.`
        : 'This date is in the past, so no text goes out.';

  // sendNow = "Save & Send Now": text the crew right away instead of waiting for the 5 PM text.
  const save = async (moveJobStatus, sendNow = false) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const payload = { ...form, notify, send_now: sendNow };
      if (moveJobStatus !== undefined) payload.move_job_status = moveJobStatus;
      const res = await fetch(`${apiUrl}/api/work-orders${existing ? `/${existing.id}` : ''}`, {
        method: existing ? 'PUT' : 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const d = await res.json().catch(() => ({}));
      if (res.status === 409 && d.needs_status_choice) {
        setBusy(false);
        return save(window.confirm(`${d.error}\n\nOK = change the job to In Process\nCancel = leave it as "${d.job_status}"`), sendNow);
      }
      if (!res.ok) throw new Error(d.error || 'Could not save the work order');
      onSaved(d);
    } catch (e) { setError(e.message); setBusy(false); }
  };

  return (
    <div className="bs">
      <div className="bs-head">
        <h2 className="bs-title">{existing ? `Edit work order #${existing.number}` : cloneFrom ? `Clone of #${cloneFrom.number}` : 'New work order'}</h2>
        <button className="bs-link" onClick={onCancel}>Cancel</button>
      </div>
      {error && <div className="bs-alert bs-alert-error" role="alert">{error}</div>}

      <div className="bs-card">
        <div className="bs-grid3" style={{ gridTemplateColumns: '2fr 1fr 1fr' }}>
          <label className="bs-field">Job
            {jobId || existing ? <div className="bs-box">{job ? (job.nickname || job.address) : (existing && existing.job_nickname) || 'This job'}</div> : (
              <select value={form.job_id} onChange={(e) => set('job_id', e.target.value)}>
                <option value="">Pick a job…</option>
                {pickable.map((j) => <option key={j.id} value={j.id}>{j.nickname || j.address}{j.status ? ` (${j.status})` : ''}</option>)}
              </select>
            )}
          </label>
          <label className="bs-field">Work date<input type="date" value={form.work_date} onChange={(e) => set('work_date', e.target.value)} /></label>
          <label className="bs-field">On-site time<input type="time" value={form.start_time} onChange={(e) => set('start_time', e.target.value)} /></label>
        </div>
        {job && <div className="bs-box bs-muted">{job.address}{job.customer_name ? ` · ${job.customer_name}` : ''}{job.customer_phone ? ` · ${job.customer_phone}` : ''}</div>}
      </div>

      <div className="bs-card">
        <h3>Crew</h3>
        <div className="wo-crew-top">
          <input className="wo-search" value={crewSearch} onChange={(e) => setCrewSearch(e.target.value)} placeholder="Search people…" aria-label="Search crew" />
          <span className="bs-muted">{form.crew.length} picked</span>
        </div>
        <div className="wo-crew-list">
          {shownUsers.map((u) => (
            <label key={u.id} className={`wo-chip ${form.crew.includes(u.id) ? 'on' : ''}`}>
              <input type="checkbox" checked={form.crew.includes(u.id)} onChange={() => toggleCrew(u.id)} /> {u.name}
            </label>
          ))}
        </div>
        <div className="bs-grid3">
          <fieldset className="bs-calls"><legend>Temps on crew?</legend>
            <label><input type="radio" checked={!form.temps} onChange={() => set('temps', false)} /> No</label>
            <label><input type="radio" checked={form.temps} onChange={() => set('temps', true)} /> Yes</label>
          </fieldset>
          <label className="bs-field">Vehicle
            <input list="wo-vehicles" value={form.vehicle} onChange={(e) => set('vehicle', e.target.value)} placeholder="e.g. Cargo van" />
            <datalist id="wo-vehicles">{vehicles.map((v) => <option key={v} value={v} />)}</datalist>
          </label>
          <label className="bs-field">WorkPhotos link (optional)<input value={form.workphotos_url} onChange={(e) => set('workphotos_url', e.target.value)} placeholder="https://…" /></label>
        </div>
      </div>

      <div className="bs-card">
        <h3>Site</h3>
        <div className="bs-grid2">
          <label className="bs-field">Parking<textarea rows="2" value={form.parking} onChange={(e) => set('parking', e.target.value)} placeholder="e.g. Park on the street, not the driveway" /></label>
          <label className="bs-field">Property access (crew only, never texted)<textarea rows="2" value={form.access_info} onChange={(e) => set('access_info', e.target.value)} placeholder="e.g. Lockbox on back door, code 4471" /></label>
        </div>
      </div>

      <div className="bs-card">
        <h3>Work</h3>
        {FIELDS.map(([k, label, rows, ph]) => (
          <label key={k} className="bs-field">{label}<textarea rows={rows} value={form[k]} onChange={(e) => set(k, e.target.value)} placeholder={ph} /></label>
        ))}
        <div className="bs-box bs-muted"><span className="bs-k">Standard on every work order</span>{STANDARD_FOOTER}</div>
      </div>

      <div className="bs-actions">
        <span className="bs-muted" style={{ flex: 1, minWidth: 220 }}>{textHint}</span>
        {existing && <label className="bs-inline"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Text the crew about this change</label>}
        <button className="bs-btn" onClick={() => save()} disabled={busy || !form.job_id}>{busy ? 'Saving…' : existing ? 'Save changes' : 'Save & schedule text'}</button>
        <button className="bs-btn bs-btn-primary" onClick={() => save(undefined, true)} disabled={busy || !form.job_id || form.work_date < today}
          title={form.work_date < today ? 'The date is in the past' : 'Save and text the crew right now'}>{busy ? 'Saving…' : 'Save & Send Now'}</button>
      </div>
    </div>
  );
}

// ---------- Read-only work order (office detail, field phone view) ----------
export function WorkOrderView({ wo, apiUrl, token, currentUser, onChanged, onEdit, onClone, onBack, onOpenJob, onLogTime }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const isOffice = currentUser.role === 'admin' || currentUser.role === 'office';
  const onCrew = wo.crew.some((c) => c.user_id === currentUser.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pill = statusPill(wo);

  const act = async (path, method = 'POST') => {
    setBusy(true); setError('');
    try {
      const res = await fetch(`${apiUrl}/api/work-orders/${wo.id}${path}`, { method, headers: auth });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Something went wrong');
      return d;
    } catch (e) { setError(e.message); return null; } finally { setBusy(false); }
  };
  const markDone = async () => {
    const d = await act('/done');
    if (!d) return;
    onChanged && onChanged(d);
    if (!isOffice && onLogTime && window.confirm('Marked done. Log your time for this job now?\n\nOK = open Time\nCancel = later')) onLogTime(wo.job_id);
  };
  const del = async () => {
    if (!window.confirm(`Delete work order #${wo.number}? This can't be undone.`)) return;
    const d = await act('', 'DELETE');
    if (d) onChanged && onChanged(null);
  };

  const sec = (title, body) => (body ? <div className="wo-sec"><div className="bs-k">{title}</div><div className="wo-pre">{body}</div></div> : null);
  return (
    <div className="wo-view">
      {onBack && <button className="bs-link" onClick={onBack}>← Back</button>}
      {error && <div className="bs-alert bs-alert-error" role="alert">{error}</div>}
      <div className="bs-card">
        <div className="wo-view-head">
          <div>
            <div className="bs-muted">Work order #{wo.number} · {dayLabel(wo.work_date)}{wo.start_time ? ` · on site ${timeLabel(wo.start_time)}` : ''}</div>
            <h2 className="bs-title">{wo.job_nickname || wo.job_address}</h2>
            <div>{wo.job_address}</div>
            {wo.customer_name && <div className="bs-muted">{wo.customer_name}{wo.customer_phone ? <> · <a href={`tel:${wo.customer_phone}`}>{wo.customer_phone}</a></> : null}</div>}
          </div>
          <span className={pill.cls}>{pill.label}</span>
        </div>
        <div className="bs-actions">
          <a className="bs-btn" href={mapsLink(wo.job_address)} target="_blank" rel="noopener noreferrer">Directions (Maps)</a>
          {wo.workphotos_url && <a className="bs-btn" href={wo.workphotos_url} target="_blank" rel="noopener noreferrer">WorkPhotos</a>}
          {onOpenJob && <button className="bs-btn" onClick={() => onOpenJob(wo.job_id)}>Job details</button>}
        </div>
        <div className="wo-crew-line"><span className="bs-k">Crew</span>{wo.crew.map((c) => (
          <span key={c.user_id} className="wo-chip-ro">{c.name}{isOffice ? <em className={c.opened_at ? 'wo-op' : 'wo-nop'}>{c.opened_at ? ' ✓ opened' : ' not opened'}</em> : null}</span>
        ))}{wo.temps ? <span className="wo-chip-ro">+ Temps</span> : null}{wo.vehicle ? <span className="bs-muted"> · {wo.vehicle}</span> : null}</div>
      </div>

      {(wo.parking || wo.access_info) && (
        <div className="bs-card">
          <h3>Site</h3>
          {sec('Parking', wo.parking)}
          {sec('Property access', wo.access_info)}
        </div>
      )}
      <div className="bs-card">
        <h3>Work</h3>
        {sec('Scope of work', wo.scope)}
        {sec('Protection, containment & treatment', wo.protection)}
        {sec('Supplies & equipment', wo.supplies)}
        {sec('Site / daily instructions', wo.instructions)}
        {wo.contingency && <div className="wo-if"><strong>If… then…</strong><div className="wo-pre">{wo.contingency}</div></div>}
        <div className="bs-muted">{STANDARD_FOOTER}</div>
      </div>

      <div className="bs-actions">
        {isOffice && onEdit && <button className="bs-btn" onClick={() => onEdit(wo)} disabled={busy}>Edit</button>}
        {isOffice && onClone && <button className="bs-btn" onClick={() => onClone(wo)} disabled={busy}>Clone</button>}
        {isOffice && <button className="bs-btn bs-btn-danger" onClick={del} disabled={busy}>Delete</button>}
        <span className="bs-spacer" />
        {isOffice && wo.status === 'closed' && <button className="bs-btn" onClick={async () => { const d = await act('/reopen'); if (d) onChanged && onChanged(d); }} disabled={busy}>Reopen</button>}
        {wo.status === 'open' && (onCrew || isOffice) && <button className="bs-btn bs-btn-primary wo-done" onClick={markDone} disabled={busy}>Mark done</button>}
      </div>
    </div>
  );
}

// ---------- Rows table (Work Orders tab + Job Detail tab) ----------
function WorkOrderTable({ rows, showJob, isOffice, onOpen, onClone }) {
  return (
    <div className="bs-table-wrap">
      <table className="bs-table wo-table">
        <thead><tr><th>WO #</th><th>Date</th>{showJob && <th>Job</th>}<th>Scope</th><th>Crew</th><th>Status</th>{isOffice && <th>Clone</th>}</tr></thead>
        <tbody>
          {rows.map((w) => {
            const p = statusPill(w);
            return (
              <tr key={w.id} className="bs-click" onClick={() => onOpen(w)}>
                <td className="b">{w.number}</td>
                <td className="bs-nowrap">{dayLabel(w.work_date)}{w.start_time ? <div className="bs-muted">{timeLabel(w.start_time)}</div> : null}</td>
                {showJob && <td>{w.job_nickname || w.job_address}{w.vehicle ? <div className="bs-muted">{w.vehicle}</div> : null}</td>}
                <td className="wo-scope">{w.scope}</td>
                <td>{w.crew.map((c) => (
                  <span key={c.user_id} className={`wo-chip-ro ${isOffice ? (c.opened_at ? 'opened' : 'unopened') : ''}`} title={isOffice ? (c.opened_at ? 'Opened' : 'Not opened yet') : ''}>
                    {c.name}{isOffice && c.opened_at ? ' ✓' : ''}
                  </span>
                ))}{w.temps ? <span className="wo-chip-ro">+ Temps</span> : null}</td>
                <td><span className={p.cls}>{p.label}</span></td>
                {isOffice && <td><button className="bs-btn wo-small" onClick={(e) => { e.stopPropagation(); onClone(w); }} aria-label={`Clone work order ${w.number}`}>Clone</button></td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Shared screen state: list → view → edit/clone/new.
function useWorkOrderScreens(apiUrl, token) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [screen, setScreen] = useState({ kind: 'list' });
  const [message, setMessage] = useState('');
  const flash = (m) => { setMessage(m); setTimeout(() => setMessage(''), 6000); };
  const openById = async (id) => {
    const res = await fetch(`${apiUrl}/api/work-orders/${id}`, { headers: auth });
    const d = await res.json().catch(() => ({}));
    if (res.ok) setScreen({ kind: 'view', wo: d });
  };
  const savedMsg = (d) => {
    const t = d.text || {};
    const parts = [`Work order #${d.number} saved.`];
    if (d.job_status_changed_to) parts.push(`Job moved to ${d.job_status_changed_to}.`);
    if (t.texted) parts.push(`Texted ${t.texted} crew member${t.texted === 1 ? '' : 's'}.`);
    else if (t.reason === 'will go out with the 5 PM text') parts.push('The crew gets it in the 5:00 PM text.');
    else if (d.status === 'open' && t.texted === 0 && !t.reason) parts.push('No texts went out (check that the crew have a mobile number and "Text work orders" on).');
    flash(parts.join(' '));
  };
  return { auth, screen, setScreen, message, flash, openById, savedMsg };
}

// ---------- Work Orders tab (Office/Admin) ----------
function WorkOrders({ jobs, apiUrl, token, currentUser, onOpenJob }) {
  const { auth, screen, setScreen, message, flash, openById, savedMsg } = useWorkOrderScreens(apiUrl, token);
  const [rows, setRows] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [day, setDay] = useState(todayET());
  const [person, setPerson] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    fetch(`${apiUrl}/api/users/active`, { headers: auth }).then((r) => (r.ok ? r.json() : [])).then((l) => setUsers(Array.isArray(l) ? l : [])).catch(() => {});
  }, [apiUrl, auth]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams();
      if (day && status !== 'not_closed') p.set('date', day);
      if (person) p.set('user', person);
      if (status) p.set('status', status);
      const res = await fetch(`${apiUrl}/api/work-orders?${p}`, { headers: auth });
      const d = await res.json().catch(() => []);
      if (!res.ok) throw new Error(d.error || 'Could not load work orders');
      setRows(d); setError('');
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }, [apiUrl, auth, day, person, status]);
  useEffect(() => { if (screen.kind === 'list') load(); }, [load, screen.kind]);

  if (screen.kind === 'edit') {
    return <WorkOrderEditor apiUrl={apiUrl} token={token} jobs={jobs} existing={screen.wo} cloneFrom={screen.clone}
      onCancel={() => setScreen(screen.wo ? { kind: 'view', wo: screen.wo } : { kind: 'list' })}
      onSaved={(d) => { savedMsg(d); if (d.work_date) setDay(d.work_date); setScreen({ kind: 'list' }); }} />;
  }
  if (screen.kind === 'view') {
    return <WorkOrderView wo={screen.wo} apiUrl={apiUrl} token={token} currentUser={currentUser} onBack={() => setScreen({ kind: 'list' })}
      onOpenJob={onOpenJob} onEdit={(wo) => setScreen({ kind: 'edit', wo })} onClone={(wo) => setScreen({ kind: 'edit', clone: wo })}
      onChanged={(d) => { if (d) setScreen({ kind: 'view', wo: d }); else { flash('Work order deleted.'); setScreen({ kind: 'list' }); } }} />;
  }

  const notClosed = status === 'not_closed';
  return (
    <div className="bs">
      <div className="bs-head">
        <h2 className="bs-title">Work Orders</h2>
        <button className="bs-btn bs-btn-primary" onClick={() => setScreen({ kind: 'edit' })}>+ New work order</button>
      </div>
      {message && <div className="bs-alert bs-alert-ok">{message}</div>}
      {error && <div className="bs-alert bs-alert-error">{error}</div>}
      <div className="bs-filters wo-filters">
        <label className="bs-field">Day
          <div className="wo-day">
            <button className="bs-x" aria-label="Previous day" onClick={() => setDay(addDays(day || todayET(), -1))} disabled={notClosed}>‹</button>
            <input type="date" value={day} onChange={(e) => setDay(e.target.value)} disabled={notClosed} />
            <button className="bs-x" aria-label="Next day" onClick={() => setDay(addDays(day || todayET(), 1))} disabled={notClosed}>›</button>
            <button className="bs-link" onClick={() => setDay(todayET())} disabled={notClosed}>Today</button>
            <button className="bs-link" onClick={() => setDay('')} disabled={notClosed}>All days</button>
          </div>
        </label>
        <label className="bs-field">Person
          <select value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Everyone</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
        <label className="bs-field">Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All</option><option value="open">Open</option><option value="closed">Closed</option>
            <option value="not_closed">Not closed (past days)</option>
          </select>
        </label>
      </div>
      {loading ? <div className="bs-muted">Loading…</div> : rows.length === 0 ? (
        <div className="bs-muted">{notClosed ? 'Nothing left open from past days.' : `No work orders${day ? ` for ${dayLabel(day)}` : ''}.`}</div>
      ) : (
        <WorkOrderTable rows={rows} showJob isOffice onOpen={(w) => openById(w.id)} onClone={(w) => setScreen({ kind: 'edit', clone: w })} />
      )}
      <div className="bs-muted">✓ = that person opened it in CORE. Click a row to open it.</div>
    </div>
  );
}

// ---------- Job Detail → Work Orders tab ----------
export function JobWorkOrders({ job, jobs, apiUrl, token, currentUser, onLogTime }) {
  const isOffice = currentUser.role === 'admin' || currentUser.role === 'office';
  const { auth, screen, setScreen, message, flash, openById, savedMsg } = useWorkOrderScreens(apiUrl, token);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/jobs/${job.id}/work-orders`, { headers: auth });
      const d = await res.json().catch(() => []);
      if (!res.ok) throw new Error(d.error || 'Could not load work orders');
      setRows(d); setError('');
    } catch (e) { setError(e.message); }
  }, [apiUrl, auth, job.id]);
  useEffect(() => { if (screen.kind === 'list') load(); }, [load, screen.kind]);

  const jobList = jobs && jobs.length ? jobs : [job];
  if (screen.kind === 'edit') {
    return <WorkOrderEditor apiUrl={apiUrl} token={token} jobs={jobList} jobId={job.id} existing={screen.wo} cloneFrom={screen.clone}
      onCancel={() => setScreen({ kind: 'list' })} onSaved={(d) => { savedMsg(d); setScreen({ kind: 'list' }); }} />;
  }
  if (screen.kind === 'view') {
    return <WorkOrderView wo={screen.wo} apiUrl={apiUrl} token={token} currentUser={currentUser} onBack={() => setScreen({ kind: 'list' })}
      onLogTime={onLogTime} onEdit={(wo) => setScreen({ kind: 'edit', wo })} onClone={(wo) => setScreen({ kind: 'edit', clone: wo })}
      onChanged={(d) => { if (d) setScreen({ kind: 'view', wo: d }); else { flash('Work order deleted.'); setScreen({ kind: 'list' }); } }} />;
  }
  const crewDays = rows.reduce((a, w) => a + w.crew.length, 0);
  const notClosed = rows.filter((w) => w.not_closed).length;
  return (
    <div className="bs-stack" style={{ gap: 14 }}>
      {message && <div className="bs-alert bs-alert-ok">{message}</div>}
      {error && <div className="bs-alert bs-alert-error">{error}</div>}
      <div className="bs-head" style={{ alignItems: 'center' }}>
        <div className="wo-stats">
          <div className="wo-stat"><span>Work orders</span><strong>{rows.length}</strong></div>
          {isOffice && <div className="wo-stat"><span>Crew-days</span><strong>{crewDays}</strong></div>}
          {isOffice && notClosed > 0 && <div className="wo-stat wo-stat-warn"><span>Not closed</span><strong>{notClosed}</strong></div>}
        </div>
        {isOffice && <button className="bs-btn bs-btn-primary" onClick={() => setScreen({ kind: 'edit' })}>+ New work order for this job</button>}
      </div>
      {rows.length === 0 ? <div className="bs-muted">No work orders for this job yet.</div> : (
        <WorkOrderTable rows={rows} isOffice={isOffice} onOpen={(w) => openById(w.id)} onClone={(w) => setScreen({ kind: 'edit', clone: w })} />
      )}
      <div className="bs-muted">Newest first. Click a work order to open it.</div>
    </div>
  );
}

export default WorkOrders;
