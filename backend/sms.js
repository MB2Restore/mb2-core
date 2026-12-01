// ===== TEXT MESSAGES (Twilio) =====
// Work order notifications to field staff (UI_Roadmap.md, DJ Nov 24):
//   - One text per person per evening at 5:00 PM ET listing tomorrow's work orders (every day incl. Sunday).
//   - Work orders created/changed for TODAY, or for tomorrow after the 5 PM text went out → text right away.
//   - Outbound only; no replies expected. Never put lockbox/access codes in a text.
//   - Only people with a mobile number AND "texts OK" (sms_opt_in) on their user profile get texts.
// Twilio's Messaging Service (A2P 10DLC campaign) handles STOP / HELP automatically.
//
// Render environment variables:
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_MESSAGING_SERVICE_SID
//   SMS_ENABLED=true            (anything else = texts are logged but NOT sent)
//   APP_URL=https://<the Netlify site>   (link in the text; falls back to the first CORS origin)

const { v4: uuidv4 } = require('uuid');

const env = () => ({
  sid: process.env.TWILIO_ACCOUNT_SID || '',
  token: process.env.TWILIO_AUTH_TOKEN || '',
  service: process.env.TWILIO_MESSAGING_SERVICE_SID || '',
  enabled: process.env.SMS_ENABLED === 'true',
});

const appUrl = () => {
  const u = process.env.APP_URL || (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).find((s) => s.startsWith('https://')) || '';
  return u.replace(/\/+$/, '');
};
const myDayLink = () => `${appUrl()}/?myday`;

// US numbers → E.164 (+1XXXXXXXXXX). Returns null if it doesn't look like a US mobile number.
const toE164 = (raw) => {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
};

const initSmsTables = async (run) => {
  await run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_opt_in BOOLEAN DEFAULT FALSE`);
  await run(`
    CREATE TABLE IF NOT EXISTS sms_log (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      phone TEXT,
      kind TEXT,                 -- 'evening' | 'immediate' | 'test'
      work_date DATE,
      body TEXT,
      status TEXT,               -- 'sent' | 'failed' | 'disabled' | 'skipped'
      twilio_sid TEXT,
      error TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // One row per work date once the 5 PM text for that date has gone out.
  await run(`
    CREATE TABLE IF NOT EXISTS sms_evening_runs (
      work_date DATE PRIMARY KEY,
      ran_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      texts INTEGER DEFAULT 0
    )
  `);
};

// Send one text. Always logs. Returns { ok, status, error }.
const sendSms = async (run, { user, kind, workDate, body }) => {
  const e = env();
  const phone = toE164(user && user.phone);
  const log = async (status, extra = {}) => {
    await run(
      `INSERT INTO sms_log (id, user_id, phone, kind, work_date, body, status, twilio_sid, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [uuidv4(), user ? user.id : null, phone || (user && user.phone) || null, kind, workDate || null, body, status,
        extra.sid || null, extra.error || null]);
    return { ok: status === 'sent', status, error: extra.error };
  };
  if (!phone) return log('skipped', { error: 'No valid mobile number on the user profile' });
  if (!e.enabled) return log('disabled', { error: 'SMS_ENABLED is not "true" on the server' });
  if (!e.sid || !e.token || !e.service) return log('failed', { error: 'Twilio keys are missing on the server' });
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${e.sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${e.sid}:${e.token}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: phone, MessagingServiceSid: e.service, Body: body }).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return log('failed', { error: data.message || `Twilio HTTP ${res.status}` });
    return log('sent', { sid: data.sid });
  } catch (err) {
    return log('failed', { error: err.message });
  }
};

// ---------- Message wording (keep in line with the A2P campaign samples) ----------
const dayLabel = (d) => {
  const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, dd, 12));
  return `${dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${m}/${dd}`;
};
const timeLabel = (t) => {
  if (!t) return '';
  const [h, mi] = String(t).split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  return `${((h + 11) % 12) + 1}:${String(mi || 0).padStart(2, '0')} ${ap}`;
};
const siteName = (wo) => String(wo.job_address || wo.job_nickname || 'the job site').split(',')[0].trim();
const firstStop = (wo) => `${wo.start_time ? `${timeLabel(wo.start_time)} at ` : ''}${siteName(wo)}`;
const STOP = ' Reply STOP to opt out.';

const eveningText = (orders, workDate) => {
  const n = orders.length;
  return `MB2 Restore: You have ${n} work order${n === 1 ? '' : 's'} tomorrow (${dayLabel(workDate)}). ` +
    `First: ${firstStop(orders[0])}. Open My Day: ${myDayLink()}${STOP}`;
};
// when: 'today' | 'tomorrow' | null (another day → just the date)
const immediateText = (wo, { updated, when }) =>
  `MB2 Restore: ${updated ? 'Updated' : 'New'} work order for ${when ? `${when} (${dayLabel(wo.work_date)})` : dayLabel(wo.work_date)}: ` +
  `${firstStop(wo)}. Open My Day: ${myDayLink()}${STOP}`;

module.exports = { initSmsTables, sendSms, toE164, eveningText, immediateText, env, myDayLink, dayLabel, timeLabel };
