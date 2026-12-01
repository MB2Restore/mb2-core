import React, { useState, useEffect, useCallback, useMemo } from 'react';
import './BillingStatements.css';

// Admin → Texting: Twilio status, test text, re-run tonight's 5 PM text, recent texts.
const stamp = (s) => (s ? new Date(String(s).replace(' ', 'T') + 'Z').toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : '');
const STATUS = { sent: 'bs-pill bs-pill-ok', failed: 'bs-pill bs-pill-warn', disabled: 'bs-pill', skipped: 'bs-pill' };

function Texting({ apiUrl, token }) {
  const auth = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);
  const [st, setSt] = useState(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`${apiUrl}/api/sms/status`, { headers: auth });
    const d = await res.json().catch(() => ({}));
    if (res.ok) setSt(d); else setErr(d.error || 'Could not load texting status');
  }, [apiUrl, auth]);
  useEffect(() => { load(); }, [load]);

  const post = async (path, body, okMsg) => {
    setBusy(true); setErr(''); setMsg('');
    try {
      const res = await fetch(`${apiUrl}${path}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Failed');
      setMsg(okMsg(d)); load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="bs">
      <h2 className="bs-title">Texting (work orders)</h2>
      {msg && <div className="bs-alert bs-alert-ok">{msg}</div>}
      {err && <div className="bs-alert bs-alert-error">{err}</div>}
      {st && (
        <div className="bs-card">
          <div className="bs-grid3">
            <div className="bs-box"><span className="bs-k">Twilio keys</span>{st.configured ? 'Set on the server ✓' : 'Missing — add them in Render'}</div>
            <div className="bs-box"><span className="bs-k">Sending</span>{st.enabled ? 'ON — texts go out' : 'OFF — texts are logged, not sent (SMS_ENABLED)'}</div>
            <div className="bs-box"><span className="bs-k">Link in texts</span>{st.link || '—'}</div>
          </div>
          <div className="bs-muted">Schedule: every evening at 5:00 PM ET, one text per person with tomorrow's work orders. Work orders made or changed for today (or after the 5 PM text) text the crew right away. Only people with a mobile number and "Text work orders" checked on their user get texts.</div>
          <div className="bs-actions">
            <button className="bs-btn" disabled={busy} onClick={() => post('/api/sms/test', {}, (d) => `Test text: ${d.status}.`)}>Send a test text to me</button>
            <button className="bs-btn" disabled={busy} onClick={() => {
              if (window.confirm("Send tomorrow's work-order texts now? Use this only if the 5 PM text didn't go out.")) {
                post('/api/sms/run-evening', { force: true }, (d) => `Sent ${d.texts} text(s) for ${d.work_date} (${d.people} people on work orders).`);
              }
            }}>Send tomorrow's texts now</button>
          </div>
        </div>
      )}
      {st && (
        <div className="bs-card">
          <h3>Recent texts</h3>
          {st.recent.length === 0 ? <div className="bs-muted">No texts yet.</div> : (
            <div className="bs-table-wrap">
              <table className="bs-table">
                <thead><tr><th>When</th><th>To</th><th>Kind</th><th>For</th><th>Status</th></tr></thead>
                <tbody>{st.recent.map((r, i) => (
                  <tr key={i}><td className="bs-nowrap">{stamp(r.created_date)}</td><td>{r.name || '—'}</td><td>{r.kind}</td><td>{r.work_date || ''}</td>
                    <td><span className={STATUS[r.status] || 'bs-pill'}>{r.status}</span>{r.error ? <div className="bs-muted">{r.error}</div> : null}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default Texting;
