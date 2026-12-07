import React, { useState, useEffect, useMemo, useCallback } from 'react';
import './BillingStatements.css';
import { bucketOf, BUCKET_LABEL } from '../timeBuckets';

// Time & Receipts → Time Off (Office/Admin). Paid Time Off, Holiday and Unpaid Time Off by person
// for a date range (default: this year so far), with each day listed and a CSV export (DJ, Dec 7, 2026).

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const fmtDate = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return `${m}/${d}/${y}`; };
const hrs = (min) => (min / 60).toFixed(2);
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const OFF = ['pto', 'holiday', 'unpaid'];

function TimeOffReport({ apiUrl, token }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const year = todayStr().slice(0, 4);
  const [start, setStart] = useState(`${year}-01-01`);
  const [end, setEnd] = useState(todayStr());
  const [entries, setEntries] = useState(null);
  const [users, setUsers] = useState([]);
  const [open, setOpen] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([
        fetch(`${apiUrl}/api/time-entries`, { headers: auth }),
        fetch(`${apiUrl}/api/users/all`, { headers: auth }),
      ]);
      if (!a.ok) throw new Error('Could not load time entries');
      setEntries(await a.json());
      if (b.ok) setUsers(await b.json());
    } catch (e) { setError(e.message); }
  }, [apiUrl, auth]);
  useEffect(() => { load(); }, [load]);

  const nameOf = useCallback((e) => {
    const u = users.find((x) => x.id === e.technician_id);
    return (u && u.name) || e.technician_name || 'Unknown';
  }, [users]);

  // Time-off entries in the range, grouped by person.
  const people = useMemo(() => {
    if (!entries) return [];
    const map = new Map();
    entries.forEach((e) => {
      const b = bucketOf(e);
      if (!OFF.includes(b)) return;
      const d = String(e.date || '').slice(0, 10);
      if (!d || d < start || d > end) return;
      const name = nameOf(e);
      if (!map.has(name)) map.set(name, { name, pto: 0, holiday: 0, unpaid: 0, rows: [] });
      const p = map.get(name);
      p[b] += e.duration_minutes || 0;
      p.rows.push({ date: d, bucket: b, minutes: e.duration_minutes || 0, notes: e.notes || '' });
    });
    return [...map.values()].map((p) => ({ ...p, rows: p.rows.sort((x, y) => x.date.localeCompare(y.date)) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [entries, start, end, nameOf]);

  const totals = people.reduce((t, p) => ({ pto: t.pto + p.pto, holiday: t.holiday + p.holiday, unpaid: t.unpaid + p.unpaid }), { pto: 0, holiday: 0, unpaid: 0 });

  const setRange = (kind) => {
    const t = todayStr(); const [y, m] = t.split('-').map(Number);
    if (kind === 'year') { setStart(`${y}-01-01`); setEnd(t); }
    if (kind === 'lastyear') { setStart(`${y - 1}-01-01`); setEnd(`${y - 1}-12-31`); }
    if (kind === 'month') { setStart(`${y}-${pad(m)}-01`); setEnd(t); }
    if (kind === 'lastmonth') { const s = new Date(y, m - 2, 1); const e = new Date(y, m - 1, 0); setStart(ymd(s)); setEnd(ymd(e)); }
  };

  const exportCsv = () => {
    const lines = [['Employee', 'Date', 'Type', 'Hours', 'Description'].map(csvCell).join(',')];
    people.forEach((p) => {
      p.rows.forEach((r) => lines.push([p.name, r.date, BUCKET_LABEL[r.bucket], hrs(r.minutes), r.notes].map(csvCell).join(',')));
      OFF.forEach((b) => { if (p[b]) lines.push(['', '', `${p.name} ${BUCKET_LABEL[b].toLowerCase()} total`, hrs(p[b]), ''].map(csvCell).join(',')); });
      lines.push('');
    });
    OFF.forEach((b) => lines.push(['', '', `ALL EMPLOYEES ${BUCKET_LABEL[b].toUpperCase()}`, hrs(totals[b]), ''].map(csvCell).join(',')));
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url; a.download = `time_off_${start}_to_${end}.csv`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <div className="bs">
      <div className="bs-head">
        <h2 className="bs-title">Time Off</h2>
        <button className="bs-btn" onClick={exportCsv} disabled={!people.length}>Export CSV</button>
      </div>
      {error && <div className="bs-alert bs-alert-error">{error}</div>}
      <div className="bs-filters">
        <label className="bs-field">From<input type="date" value={start} onChange={(e) => setStart(e.target.value)} /></label>
        <label className="bs-field">To<input type="date" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
        <div className="bs-field"><span>Quick pick</span>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', paddingTop: 8 }}>
            <button className="bs-link" onClick={() => setRange('year')}>This year</button>
            <button className="bs-link" onClick={() => setRange('month')}>This month</button>
            <button className="bs-link" onClick={() => setRange('lastmonth')}>Last month</button>
            <button className="bs-link" onClick={() => setRange('lastyear')}>Last year</button>
          </div>
        </div>
      </div>
      {!entries ? <div className="bs-muted">Loading…</div> : people.length === 0 ? (
        <div className="bs-muted">No Paid Time Off, Holiday or Unpaid Time Off between {fmtDate(start)} and {fmtDate(end)}.</div>
      ) : (
        <div className="bs-table-wrap">
          <table className="bs-table">
            <thead><tr><th>Employee</th><th className="r">Paid Time Off</th><th className="r">Holiday</th><th className="r">Unpaid Time Off</th><th /></tr></thead>
            <tbody>
              {people.map((p) => (
                <React.Fragment key={p.name}>
                  <tr className="bs-click" onClick={() => setOpen(open === p.name ? null : p.name)}>
                    <td className="b">{p.name}</td>
                    <td className="r">{p.pto ? `${hrs(p.pto)} hrs` : '–'}</td>
                    <td className="r">{p.holiday ? `${hrs(p.holiday)} hrs` : '–'}</td>
                    <td className="r">{p.unpaid ? `${hrs(p.unpaid)} hrs` : '–'}</td>
                    <td className="r bs-muted">{open === p.name ? 'Hide days ▴' : 'Show days ▾'}</td>
                  </tr>
                  {open === p.name && p.rows.map((r, i) => (
                    <tr key={i} className="to-day">
                      <td style={{ paddingLeft: 28 }}>{fmtDate(r.date)}</td>
                      <td colSpan="2">{BUCKET_LABEL[r.bucket]}{r.notes ? <span className="bs-muted"> · {r.notes}</span> : null}</td>
                      <td className="r">{hrs(r.minutes)} hrs</td><td />
                    </tr>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
            <tfoot><tr><td className="b">All employees</td><td className="r b">{hrs(totals.pto)} hrs</td><td className="r b">{hrs(totals.holiday)} hrs</td><td className="r b">{hrs(totals.unpaid)} hrs</td><td /></tr></tfoot>
          </table>
        </div>
      )}
      <div className="bs-muted">Counts time logged as Paid Time Off, Holiday or Unpaid Time Off. Click a name to see each day.</div>
    </div>
  );
}

export default TimeOffReport;
