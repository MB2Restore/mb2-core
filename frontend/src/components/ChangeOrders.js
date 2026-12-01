import React, { useState, useEffect, useCallback, useMemo } from 'react';
import './BillingStatements.css';

// Change Orders (Office/Admin). Design: project doc "Change_Orders.md".
// Documentation PDF on the letterhead, saved to the job's Documents; sent manually for now.
// The server does the math, numbering (CO-1, CO-2… per job) and the PDF.

const money = (v) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || Number.isNaN(n)) return '–';
  return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
};
const fmtDate = (s) => {
  if (!s) return '';
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return `${m}/${d}/${y}`;
};
const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const num = (v) => parseFloat(String(v ?? '').replace(/[$,\s]/g, '')) || 0;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const fileHref = (apiUrl, u) => (!u ? '#' : /^https?:\/\//i.test(u) ? u : `${apiUrl}${u}`);

const emptyForm = () => ({
  co_date: todayET(), title: '', summary: '', scope_items: '', scheduling: '',
  lines: [{ description: '', amount: '' }, { description: '', amount: '' }],
  overhead_on: true, overhead_pct: '10', profit_on: true, profit_pct: '10', signature_lines: true, upfront_50: false,
});
const formFrom = (co) => ({
  co_date: String(co.co_date).slice(0, 10), title: co.title || '', summary: co.summary || '',
  scope_items: co.scope_items || '', scheduling: co.scheduling || '',
  lines: co.lines.map((l) => ({ description: l.description, amount: String(l.amount) })),
  overhead_on: co.overhead_pct !== null, overhead_pct: co.overhead_pct !== null ? String(co.overhead_pct) : '10',
  profit_on: co.profit_pct !== null, profit_pct: co.profit_pct !== null ? String(co.profit_pct) : '10',
  signature_lines: co.signature_lines !== false,
  upfront_50: !!co.upfront_50,
});

// ---------- Editor (new or existing). jobId fixed when opened from a job. ----------
export function ChangeOrderEditor({ apiUrl, token, jobs, jobId: fixedJobId, existing, onSaved, onCancel }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [jobId, setJobId] = useState(existing ? existing.job_id : (fixedJobId || ''));
  const [form, setForm] = useState(existing ? formFrom(existing) : emptyForm());
  const [nextLabel, setNextLabel] = useState(existing ? existing.label : '');
  const [jobInfo, setJobInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const job = (jobs || []).find((j) => j.id === jobId);

  // Next CO number + the job's current financials (for the "after saving" box).
  useEffect(() => {
    if (!jobId) { setJobInfo(null); return; }
    let live = true;
    (async () => {
      try {
        const [a, b] = await Promise.all([
          fetch(`${apiUrl}/api/jobs/${jobId}/change-orders`, { headers: auth }),
          fetch(`${apiUrl}/api/jobs/${jobId}`, { headers: auth }),
        ]);
        const la = await a.json().catch(() => ({})); const lb = await b.json().catch(() => ({}));
        if (!live) return;
        if (!existing && la.next_label) setNextLabel(la.next_label);
        setJobInfo({ job: b.ok ? lb : null, cos: la.change_orders || [] });
      } catch (e) { /* the box just won't show */ }
    })();
    return () => { live = false; };
  }, [jobId, apiUrl, auth, existing]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const setLine = (i, k, v) => setForm((f) => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));

  const subtotal = round2(form.lines.reduce((a, l) => a + num(l.amount), 0));
  const overhead = form.overhead_on ? round2(subtotal * num(form.overhead_pct) / 100) : 0;
  const profit = form.profit_on ? round2(subtotal * num(form.profit_pct) / 100) : 0;
  const total = round2(subtotal + overhead + profit);
  const upfront = round2(total / 2);
  const balance = round2(total - upfront);

  // Financials preview: other change orders on the job + this one.
  const fin = (() => {
    if (!jobInfo || !jobInfo.job) return null;
    const j = jobInfo.job;
    const others = jobInfo.cos.filter((c) => !existing || c.id !== existing.id);
    const coTotal = round2(others.reduce((a, c) => a + (Number(c.total) || 0), 0) + total);
    const m = num(j.mitigation_amount), r = num(j.repair_amount), o = num(j.other_amount);
    return { m, r, o, coTotal, count: others.length + 1, project: round2(m + r + o + coTotal) };
  })();

  const body = () => ({ job_id: jobId, ...form });

  const preview = async () => {
    setError('');
    try {
      const res = await fetch(`${apiUrl}/api/change-orders/preview`, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body(), id: existing ? existing.id : undefined }),
      });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Could not build the preview'); }
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { setError(e.message); }
  };

  const save = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const res = await fetch(`${apiUrl}/api/change-orders${existing ? `/${existing.id}` : ''}`, {
        method: existing ? 'PUT' : 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body()),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not save');
      onSaved(d);
    } catch (e) { setError(e.message); setBusy(false); }
  };

  const del = async () => {
    if (!existing || !window.confirm(`Delete ${existing.label}? The PDF is removed from the job's Documents and the job's Change Orders total goes down.`)) return;
    setBusy(true);
    try {
      const res = await fetch(`${apiUrl}/api/change-orders/${existing.id}`, { method: 'DELETE', headers: auth });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'Could not delete'); }
      onSaved(null);
    } catch (e) { setError(e.message); setBusy(false); }
  };

  const activeJobs = (jobs || []).slice().sort((a, b) => String(a.nickname || a.address).localeCompare(String(b.nickname || b.address)));

  return (
    <div className="bs">
      <div className="bs-head">
        <h2 className="bs-title">{existing ? `Edit ${existing.label}` : 'New change order'}{nextLabel && !existing ? <span className="bs-muted"> · {nextLabel} for this job</span> : null}</h2>
        <button className="bs-link" onClick={onCancel}>Cancel</button>
      </div>
      {error && <div className="bs-alert bs-alert-error" role="alert">{error}</div>}

      <div className="co-layout">
        <div className="bs-stack" style={{ gap: 16 }}>
          <div className="bs-card">
            <div className="bs-grid2" style={{ gridTemplateColumns: '2fr 1fr' }}>
              <label className="bs-field">Job
                {fixedJobId || existing ? (
                  <div className="bs-box">{job ? (job.nickname || job.address) : (existing && existing.job_nickname) || 'This job'}</div>
                ) : (
                  <select value={jobId} onChange={(e) => setJobId(e.target.value)}>
                    <option value="">Pick a job…</option>
                    {activeJobs.map((j) => <option key={j.id} value={j.id}>{j.nickname || j.address}</option>)}
                  </select>
                )}
              </label>
              <label className="bs-field">Date
                <input type="date" value={form.co_date} onChange={(e) => set('co_date', e.target.value)} />
              </label>
            </div>
            {(job || (jobInfo && jobInfo.job)) && (
              <div className="bs-box bs-muted">
                From the job: <span><strong>Client</strong> {(jobInfo && jobInfo.job && jobInfo.job.customer_name) || (job && job.customer_name) || '—'} · <strong>Address</strong> {(jobInfo && jobInfo.job && jobInfo.job.address) || (job && job.address) || '—'}</span>
              </div>
            )}
            <label className="bs-field">Title (short name, shows in lists)
              <input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="e.g. Moving lights – bathroom and living room" />
            </label>
          </div>

          <div className="bs-card">
            <h3>Scope of work</h3>
            <label className="bs-field">Summary
              <textarea rows="3" value={form.summary} onChange={(e) => set('summary', e.target.value)} placeholder="What's changing and why" />
            </label>
            <label className="bs-field">Scope items (one per line, prints as bullets)
              <textarea rows="6" value={form.scope_items} onChange={(e) => set('scope_items', e.target.value)} placeholder={'Remove (3) bathroom lights and round boxes\nPatch the original light location (drywall, tape, mud, sand)'} />
            </label>
            <label className="bs-field">Scheduling (optional)
              <textarea rows="2" value={form.scheduling} onChange={(e) => set('scheduling', e.target.value)} placeholder="e.g. Work to be completed the week of August 31 to keep the current schedule." />
            </label>
          </div>

          <div className="bs-card">
            <h3>Project cost</h3>
            {form.lines.map((l, i) => (
              <div className="bs-misc" key={i}>
                <input aria-label={`Line ${i + 1} description`} value={l.description} onChange={(e) => setLine(i, 'description', e.target.value)} placeholder="Description (e.g. Electrical work)" />
                <input aria-label={`Line ${i + 1} amount`} inputMode="decimal" value={l.amount} onChange={(e) => setLine(i, 'amount', e.target.value)} placeholder="0.00" style={{ textAlign: 'right' }} />
                <button className="bs-x" aria-label={`Remove line ${i + 1}`} onClick={() => setForm((f) => ({ ...f, lines: f.lines.filter((_, j) => j !== i) }))}>×</button>
              </div>
            ))}
            <button className="bs-btn bs-btn-dashed" onClick={() => setForm((f) => ({ ...f, lines: [...f.lines, { description: '', amount: '' }] }))}>+ Add line</button>
            <div className="co-sums">
              <span>Subtotal</span><span className="r">{money(subtotal)}</span>
              <label className="bs-inline"><input type="checkbox" checked={form.overhead_on} onChange={(e) => set('overhead_on', e.target.checked)} /> Overhead
                <input className="bs-num" inputMode="decimal" value={form.overhead_pct} disabled={!form.overhead_on} onChange={(e) => set('overhead_pct', e.target.value)} aria-label="Overhead percent" /> %</label>
              <span className="r">{money(overhead)}</span>
              <label className="bs-inline"><input type="checkbox" checked={form.profit_on} onChange={(e) => set('profit_on', e.target.checked)} /> Profit
                <input className="bs-num" inputMode="decimal" value={form.profit_pct} disabled={!form.profit_on} onChange={(e) => set('profit_pct', e.target.value)} aria-label="Profit percent" /> %</label>
              <span className="r">{money(profit)}</span>
              <strong>Total cost</strong><strong className="r bs-total-v">{money(total)}</strong>
            </div>
            <div className="bs-muted">Use a negative amount for a credit. Overhead and profit are figured on the subtotal.</div>
          </div>

          <div className="bs-card co-pay">
            <h3>Payment</h3>
            <label className="bs-inline" style={{ fontSize: 15, fontWeight: 600 }}>
              <input type="checkbox" checked={form.upfront_50} onChange={(e) => set('upfront_50', e.target.checked)} /> 50% due upfront
            </label>
            {form.upfront_50 && (total > 0 ? (
              <div className="co-sums co-split">
                <span>Due upfront (50%)</span><strong className="r">{money(upfront)}</strong>
                <span>Balance due upon completion</span><span className="r">{money(balance)}</span>
              </div>
            ) : <div className="bs-alert bs-alert-warn">A credit can't be set to 50% due upfront.</div>)}
            <div className="bs-muted">Unchecked = no payment terms print on the PDF.</div>
          </div>

          <div className="bs-card">
            <label className="bs-inline"><input type="checkbox" checked={form.signature_lines} onChange={(e) => set('signature_lines', e.target.checked)} /> Include signature lines on the PDF (Client / MB2 Restore Representative)</label>
          </div>

          <div className="bs-actions">
            {existing && <button className="bs-btn bs-btn-danger" onClick={del} disabled={busy}>Delete</button>}
            <span className="bs-spacer" />
            <button className="bs-btn" onClick={preview} disabled={!jobId || busy}>Preview PDF</button>
            <button className="bs-btn bs-btn-primary" onClick={save} disabled={!jobId || busy}>{busy ? 'Saving…' : 'Save & create PDF'}</button>
          </div>
        </div>

        {fin && (
          <div className="bs-card co-fin">
            <h3>Project Financials after saving</h3>
            <div className="co-fin-row"><span>Mitigation</span><span>{money(fin.m)}</span></div>
            <div className="co-fin-row"><span>Repair</span><span>{money(fin.r)}</span></div>
            <div className="co-fin-row"><span>Other</span><span>{money(fin.o)}</span></div>
            <div className="co-fin-row co-fin-hl"><span><strong>Change Orders</strong> ({fin.count})</span><strong>{money(fin.coTotal)}</strong></div>
            <div className="co-fin-row co-fin-total"><span>Project Amount</span><span>{money(fin.project)}</span></div>
            <div className="bs-muted">Change Orders is read-only: CORE adds up all change orders on the job. Supplements stay in the Trade Budget.</div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- A job's change orders (Job Detail → Billing tab) ----------
export function JobChangeOrders({ job, apiUrl, token, jobs, onTotalChanged }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [list, setList] = useState([]);
  const [editing, setEditing] = useState(null); // 'new' | change order
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/jobs/${job.id}/change-orders`, { headers: auth });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not load change orders');
      setList(d.change_orders || []);
      if (onTotalChanged) onTotalChanged((d.change_orders || []).length ? round2(d.change_orders.reduce((a, c) => a + (Number(c.total) || 0), 0)) : null);
    } catch (e) { setError(e.message); }
  }, [apiUrl, auth, job.id, onTotalChanged]);
  useEffect(() => { load(); }, [load]);

  const open = async (co) => {
    const res = await fetch(`${apiUrl}/api/change-orders/${co.id}`, { headers: auth });
    const d = await res.json().catch(() => ({}));
    if (res.ok) setEditing(d); else setError(d.error || 'Could not open');
  };

  if (editing) {
    return (
      <ChangeOrderEditor apiUrl={apiUrl} token={token} jobs={jobs || [job]} jobId={job.id} existing={editing === 'new' ? null : editing}
        onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
    );
  }
  const total = round2(list.reduce((a, c) => a + (Number(c.total) || 0), 0));
  return (
    <div className="bs-card">
      <div className="bs-head" style={{ alignItems: 'center' }}>
        <h3>Change Orders</h3>
        <button className="bs-btn bs-btn-primary" onClick={() => setEditing('new')}>+ New change order</button>
      </div>
      {error && <div className="bs-alert bs-alert-error">{error}</div>}
      {list.length === 0 ? <div className="bs-muted">No change orders on this job yet.</div> : (
        <div className="bs-table-wrap">
          <table className="bs-table">
            <thead><tr><th>#</th><th>Date</th><th>Title</th><th>Created by</th><th className="r">Amount</th><th>PDF</th></tr></thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} className="bs-click" onClick={() => open(c)}>
                  <td className="b">{c.label}</td><td>{fmtDate(c.co_date)}</td><td>{c.title}</td>
                  <td>{c.created_by || '—'}{c.updated_by && c.updated_by !== c.created_by ? <div className="bs-muted">edited by {c.updated_by}</div> : null}</td>
                  <td className="r b">{money(c.total)}</td>
                  <td><a href={fileHref(apiUrl, c.pdf_url)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>PDF</a></td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan="4" className="b">Change Orders total</td><td className="r b">{money(total)}</td><td /></tr></tfoot>
          </table>
        </div>
      )}
      <div className="bs-muted">Documentation PDF on your letterhead, saved to this job's Documents. Click a row to edit it.</div>
    </div>
  );
}

// ---------- Billing → Change Orders (all jobs) ----------
function ChangeOrders({ jobs, apiUrl, token }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${apiUrl}/api/change-orders`, { headers: auth });
      const d = await res.json().catch(() => []);
      if (!res.ok) throw new Error(d.error || 'Could not load change orders');
      setList(d); setError('');
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }, [apiUrl, auth]);
  useEffect(() => { load(); }, [load]);

  const open = async (co) => {
    const res = await fetch(`${apiUrl}/api/change-orders/${co.id}`, { headers: auth });
    const d = await res.json().catch(() => ({}));
    if (res.ok) setEditing(d); else setError(d.error || 'Could not open');
  };

  if (editing) {
    return (
      <ChangeOrderEditor apiUrl={apiUrl} token={token} jobs={jobs} existing={editing === 'new' ? null : editing}
        onCancel={() => setEditing(null)}
        onSaved={(co) => { setEditing(null); load(); setMessage(co ? `${co.label} saved. The PDF is in the job's Documents.` : 'Change order deleted.'); setTimeout(() => setMessage(''), 4000); }} />
    );
  }

  const q = search.trim().toLowerCase();
  const shown = list.filter((c) => !q || [c.job_nickname, c.property_address, c.title, c.client_name].some((v) => String(v || '').toLowerCase().includes(q)));
  return (
    <div className="bs">
      <div className="bs-head">
        <h2 className="bs-title">Change Orders</h2>
        <button className="bs-btn bs-btn-primary" onClick={() => setEditing('new')}>+ New change order</button>
      </div>
      {message && <div className="bs-alert bs-alert-ok">{message}</div>}
      {error && <div className="bs-alert bs-alert-error">{error}</div>}
      <div className="bs-filters">
        <label className="bs-field">Search<input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Job, client or title" /></label>
      </div>
      {loading ? <div className="bs-muted">Loading…</div> : shown.length === 0 ? <div className="bs-muted">No change orders yet.</div> : (
        <div className="bs-table-wrap">
          <table className="bs-table">
            <thead><tr><th>Job</th><th>#</th><th>Date</th><th>Title</th><th className="r">Amount</th><th>Created by</th><th>PDF</th></tr></thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id} className="bs-click" onClick={() => open(c)}>
                  <td>{c.job_nickname || c.property_address}</td><td className="b">{c.label}</td><td>{fmtDate(c.co_date)}</td>
                  <td>{c.title}</td><td className="r b">{money(c.total)}</td><td>{c.created_by || '—'}</td>
                  <td><a href={fileHref(apiUrl, c.pdf_url)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>PDF</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default ChangeOrders;

// ---------- Job Detail → Billing tab: the job's billing statement (one per job) ----------
export function JobBillingStatementSummary({ job, apiUrl, token, onOpenBilling }) {
  const [st, setSt] = useState(undefined);
  useEffect(() => {
    let live = true;
    fetch(`${apiUrl}/api/jobs/${job.id}/billing-statement`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : null)).then((d) => { if (live) setSt(d); }).catch(() => live && setSt(null));
    return () => { live = false; };
  }, [apiUrl, token, job.id]);
  const label = { draft: 'Draft', sent: 'Sent to Controller', changed: 'Changed since sent' };
  return (
    <div className="bs-card">
      <div className="bs-head" style={{ alignItems: 'center' }}>
        <h3>Billing Statement</h3>
        <span className="bs-muted">One per job</span>
      </div>
      {st === undefined ? <div className="bs-muted">Loading…</div> : !st ? (
        <div className="bs-muted">No billing statement for this job. Create one in Billing → Billing Statements{onOpenBilling ? <> (<button className="bs-link" onClick={onOpenBilling}>open</button>)</> : null}.</div>
      ) : (
        <div className="bs-table-wrap">
          <table className="bs-table">
            <tbody><tr>
              <td className="b">{st.number}</td>
              <td>{label[st.status] || st.status}{st.sent_date ? ` · ${new Date(String(st.sent_date).replace(' ', 'T') + 'Z').toLocaleDateString('en-US')}` : ''} · Bill To: {st.bill_to_name}</td>
              <td className="r b">{money(st.total)}</td>
              <td><a href={fileHref(apiUrl, st.pdf_url)} target="_blank" rel="noopener noreferrer">PDF</a></td>
            </tr></tbody>
          </table>
        </div>
      )}
    </div>
  );
}
