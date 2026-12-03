// ===== WORK ORDERS =====
// Design: project doc "UI_Roadmap.md" (DJ, Nov 19–24, 2026).
// - Every work order is for ONE day. The crew closes it with "Mark done" (any crew member closes it
//   for the whole crew; CORE records who and when). Ongoing jobs get a new work order each day (Clone).
// - One work order per crew (several people); a person can have several work orders in a day.
// - Crew = any active CORE user. "Temps on crew" is a Yes/No (temps aren't CORE users).
// - Creating a work order moves the job to "In Process" when it's at an earlier status. If the job is
//   Hold / Project Cancelled / Send Final Bill / Completed, the office is asked first (move_job_status).
// - Photos stay in WorkPhotos (optional link). Access info (lockbox etc.) is only shown to the crew and office.
// - "Opened" is tracked per crew member (free) instead of text replies.
// - Texts: see sms.js.

const { v4: uuidv4 } = require('uuid');
const { pool } = require('./db');
const sms = require('./sms');

const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const addDays = (d, n) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};
const fail = (status, message) => Object.assign(new Error(message), { status });
const d10 = (v) => (v ? String(v).slice(0, 10) : v);

const EARLY_STATUSES = ['Lead', 'Assessment Scheduled', 'Referred for Testing', 'Estimate Due', 'Estimate Delivered',
  'Work Scheduled', 'Work to be Scheduled'];
const LATE_STATUSES = ['Hold', 'Project Cancelled', 'Send Final Bill', 'Completed'];
const TEXT_FIELDS = ['vehicle', 'parking', 'access_info', 'scope', 'protection', 'supplies', 'instructions', 'contingency', 'workphotos_url'];

const initWorkOrderTables = async (run) => {
  await run(`
    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE,
      job_id TEXT NOT NULL,
      work_date DATE NOT NULL,
      start_time TEXT,                 -- 'HH:MM' (24h), optional
      temps BOOLEAN DEFAULT FALSE,
      vehicle TEXT,
      parking TEXT,
      access_info TEXT,                -- lockbox / door codes: crew + office only, never texted
      scope TEXT,
      protection TEXT,
      supplies TEXT,
      instructions TEXT,
      contingency TEXT,                -- "If … then …" instruction
      workphotos_url TEXT,
      status TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'closed'
      closed_by TEXT,
      closed_at TIMESTAMP,
      created_by TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by TEXT,
      updated_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS work_order_crew (
      work_order_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      opened_at TIMESTAMP,
      texted_at TIMESTAMP,
      PRIMARY KEY (work_order_id, user_id)
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS idx_wo_date ON work_orders (work_date)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_wo_job ON work_orders (job_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_woc_user ON work_order_crew (user_id)`);
};

const WO_SELECT = `
  SELECT wo.*, j.nickname AS job_nickname, j.address AS job_address, j.status AS job_status, j.type AS job_type,
         c.name AS customer_name, c.phone AS customer_phone
    FROM work_orders wo
    LEFT JOIN jobs j ON j.id = wo.job_id
    LEFT JOIN customers c ON c.id = j.customer_id`;

// Attach crew [{user_id, name, phone, opened_at}] to each work order.
const withCrew = async (all, rows) => {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const crew = await all(
    `SELECT wc.work_order_id, wc.user_id, wc.opened_at, wc.texted_at, u.name
       FROM work_order_crew wc LEFT JOIN users u ON u.id = wc.user_id
      WHERE wc.work_order_id = ANY($1::text[]) ORDER BY u.name`, [`{${ids.map((i) => `"${i}"`).join(',')}}`]);
  const today = todayET();
  return rows.map((r) => ({
    ...r,
    work_date: d10(r.work_date),
    not_closed: r.status === 'open' && d10(r.work_date) < today,
    crew: crew.filter((c) => c.work_order_id === r.id).map(({ work_order_id, ...c }) => c),
  }));
};

// Field users see access info only on work orders they're on.
const forViewer = (user, wo) => {
  if (user.role === 'admin' || user.role === 'office') return wo;
  const onCrew = wo.crew.some((c) => c.user_id === user.id);
  return onCrew ? { ...wo, on_crew: true } : { ...wo, on_crew: false, access_info: wo.access_info ? '(shown to the assigned crew only)' : null };
};

const registerWorkOrderRoutes = (app, { all, get, run, h, requireAuth, requireOfficeOrAdmin }) => {
  const send = (res, err) => res.status(err.status || 500).json({ error: err.message });
  const isOffice = (u) => u.role === 'admin' || u.role === 'office';

  const loadWO = async (id) => {
    const row = await get(`${WO_SELECT} WHERE wo.id = $1`, [id]);
    return row ? (await withCrew(all, [row]))[0] : null;
  };

  // ---------- Texting ----------
  // Text the crew of one work order now. Automatic for today (or tomorrow after the 5 PM text);
  // sendNow = the office pressed "Save & text crew now" (any upcoming date).
  const textCrewNow = async (wo, updated, sendNow = false) => {
    const today = todayET();
    const isToday = wo.work_date === today;
    const isTomorrow = wo.work_date === addDays(today, 1);
    if (wo.status !== 'open') return { texted: 0, reason: 'closed' };
    if (sendNow) {
      if (wo.work_date < today) return { texted: 0, reason: 'date is in the past' };
    } else if (!isToday && !isTomorrow) {
      return { texted: 0, reason: 'will go out with the 5 PM text' };
    } else if (isTomorrow) {
      const ran = await get('SELECT work_date FROM sms_evening_runs WHERE work_date = $1', [wo.work_date]);
      if (!ran) return { texted: 0, reason: 'will go out with the 5 PM text' };
    }
    let texted = 0;
    for (const c of wo.crew) {
      const user = await get('SELECT id, name, phone, sms_opt_in, active FROM users WHERE id = $1', [c.user_id]);
      if (!user || !user.active || !user.sms_opt_in) continue;
      const when = isToday ? 'today' : isTomorrow ? 'tomorrow' : null;
      const r = await sms.sendSms(run, { user, kind: 'immediate', workDate: wo.work_date, body: sms.immediateText(wo, { updated, when }) });
      if (r.ok) { texted++; await run('UPDATE work_order_crew SET texted_at = CURRENT_TIMESTAMP WHERE work_order_id = $1 AND user_id = $2', [wo.id, user.id]); }
    }
    return { texted };
  };

  // 5 PM ET: one text per person listing tomorrow's open work orders. Runs once per work date.
  const runEveningTexts = async (workDate, { force = false } = {}) => {
    const done = await get('SELECT work_date FROM sms_evening_runs WHERE work_date = $1', [workDate]);
    if (done && !force) return { skipped: true, reason: 'already sent for this date' };
    if (!done) await run('INSERT INTO sms_evening_runs (work_date) VALUES ($1)', [workDate]);
    const rows = await withCrew(all, await all(`${WO_SELECT} WHERE wo.work_date = $1 AND wo.status = 'open'`, [workDate]));
    const byUser = new Map();
    for (const wo of rows) for (const c of wo.crew) {
      if (!byUser.has(c.user_id)) byUser.set(c.user_id, []);
      byUser.get(c.user_id).push(wo);
    }
    let texts = 0; const results = [];
    for (const [userId, orders] of byUser) {
      // Already texted about every one of these (e.g. "Save & text crew now") → no second text.
      if (orders.every((wo) => wo.crew.find((c) => c.user_id === userId && c.texted_at))) {
        results.push({ name: (orders[0].crew.find((c) => c.user_id === userId) || {}).name, status: 'already texted' });
        continue;
      }
      const user = await get('SELECT id, name, phone, sms_opt_in, active FROM users WHERE id = $1', [userId]);
      if (!user || !user.active || !user.sms_opt_in) { results.push({ name: user && user.name, status: 'not opted in' }); continue; }
      orders.sort((a, b) => String(a.start_time || '99').localeCompare(String(b.start_time || '99')));
      const r = await sms.sendSms(run, { user, kind: 'evening', workDate, body: sms.eveningText(orders, workDate) });
      results.push({ name: user.name, status: r.status, error: r.error });
      if (r.ok) {
        texts++;
        for (const wo of orders) await run('UPDATE work_order_crew SET texted_at = CURRENT_TIMESTAMP WHERE work_order_id = $1 AND user_id = $2', [wo.id, userId]);
      }
    }
    await run('UPDATE sms_evening_runs SET texts = $1, ran_at = CURRENT_TIMESTAMP WHERE work_date = $2', [texts, workDate]);
    return { work_date: workDate, people: byUser.size, texts, results };
  };

  // ---------- Lists ----------
  // Office list. Filters: date (YYYY-MM-DD), from/to, user (crew member id), status (open|closed|not_closed), job.
  app.get('/api/work-orders', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const where = []; const p = [];
    const add = (sql, v) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
    const q = req.query;
    if (q.date) add('wo.work_date = ?', q.date);
    if (q.from) add('wo.work_date >= ?', q.from);
    if (q.to) add('wo.work_date <= ?', q.to);
    if (q.job) add('wo.job_id = ?', q.job);
    if (q.user) add('EXISTS (SELECT 1 FROM work_order_crew x WHERE x.work_order_id = wo.id AND x.user_id = ?)', q.user);
    if (q.status === 'open') where.push(`wo.status = 'open'`);
    if (q.status === 'closed') where.push(`wo.status = 'closed'`);
    if (q.status === 'not_closed') add(`wo.status = 'open' AND wo.work_date < ?`, todayET());
    const rows = await all(`${WO_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY wo.work_date DESC, COALESCE(wo.start_time, '99'), wo.number DESC LIMIT 500`, p);
    res.json(await withCrew(all, rows));
  }));

  // A job's work orders (Job Detail tab). Field staff can view; access info only on their own.
  app.get('/api/jobs/:jobId/work-orders', requireAuth, h(async (req, res) => {
    const rows = await withCrew(all, await all(`${WO_SELECT} WHERE wo.job_id = $1 ORDER BY wo.work_date DESC, wo.number DESC`, [req.params.jobId]));
    res.json(rows.map((w) => forViewer(req.user, w)));
  }));

  // Vehicles used before (suggestions for the vehicle box).
  app.get('/api/work-orders-vehicles', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const rows = await all(`SELECT vehicle, COUNT(*)::int AS n FROM work_orders WHERE COALESCE(vehicle, '') <> '' GROUP BY vehicle ORDER BY n DESC LIMIT 20`);
    res.json(rows.map((r) => r.vehicle));
  }));

  // Field: My Day = today's (and tomorrow's) work orders for the signed-in person. Marks them opened.
  app.get('/api/my-day', requireAuth, h(async (req, res) => {
    const today = todayET(); const tomorrow = addDays(today, 1);
    const rows = await withCrew(all, await all(
      `${WO_SELECT} WHERE wo.work_date IN ($1, $2)
         AND EXISTS (SELECT 1 FROM work_order_crew x WHERE x.work_order_id = wo.id AND x.user_id = $3)
       ORDER BY wo.work_date, COALESCE(wo.start_time, '99'), wo.number`, [today, tomorrow, req.user.id]));
    if (rows.length) {
      await run(`UPDATE work_order_crew SET opened_at = CURRENT_TIMESTAMP
                  WHERE user_id = $1 AND opened_at IS NULL AND work_order_id = ANY($2::text[])`,
        [req.user.id, `{${rows.map((r) => `"${r.id}"`).join(',')}}`]);
    }
    const shaped = rows.map((w) => ({ ...w, on_crew: true }));
    res.json({ today, tomorrow, orders: shaped.filter((w) => w.work_date === today), tomorrow_orders: shaped.filter((w) => w.work_date === tomorrow) });
  }));

  // Everyone board ("who's where", DJ Dec 3): all work orders for one day, for any signed-in user.
  // Only what's needed to see where people are: time, job address, crew names, first line of scope, status.
  // No WO #, no access info, no full work order (only your own can be opened, via /api/work-orders/:id).
  app.get('/api/work-orders-board', requireAuth, h(async (req, res) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : todayET();
    const rows = await withCrew(all, await all(`${WO_SELECT} WHERE wo.work_date = $1
      ORDER BY COALESCE(wo.start_time, '99'), wo.number`, [date]));
    const people = new Set();
    const orders = rows.map((w) => {
      w.crew.forEach((c) => people.add(c.user_id));
      return {
        id: w.id, work_date: w.work_date, start_time: w.start_time, status: w.status,
        job_address: w.job_address, job_nickname: w.job_nickname, job_type: w.job_type, temps: !!w.temps,
        crew: w.crew.map((c) => ({ user_id: c.user_id, name: c.name })),
        scope_line: (String(w.scope || '').split(/\n/).find((l) => l.trim()) || '').trim(),
        on_crew: w.crew.some((c) => c.user_id === req.user.id),
      };
    });
    res.json({ date, orders, people: people.size });
  }));

  // Field: my past work orders (before today), newest first. ?days=30 (0 = all), ?q= job/address search.
  app.get('/api/my-work-orders/past', requireAuth, h(async (req, res) => {
    const today = todayET();
    const days = req.query.days === undefined ? 30 : parseInt(req.query.days, 10) || 0;
    const p = [req.user.id, today]; let extra = '';
    if (days > 0) { p.push(addDays(today, -days)); extra += ` AND wo.work_date >= $${p.length}`; }
    if (req.query.q) { p.push(`%${String(req.query.q).toLowerCase()}%`); extra += ` AND (LOWER(COALESCE(j.nickname,'')) LIKE $${p.length} OR LOWER(COALESCE(j.address,'')) LIKE $${p.length})`; }
    const rows = await withCrew(all, await all(
      `${WO_SELECT} WHERE EXISTS (SELECT 1 FROM work_order_crew x WHERE x.work_order_id = wo.id AND x.user_id = $1)
         AND wo.work_date < $2 ${extra} ORDER BY wo.work_date DESC, wo.number DESC LIMIT 200`, p));
    res.json(rows.map((w) => ({ ...w, on_crew: true })));
  }));

  app.get('/api/work-orders/:id', requireAuth, h(async (req, res) => {
    const wo = await loadWO(req.params.id);
    if (!wo) return res.status(404).json({ error: 'Work order not found' });
    if (wo.crew.some((c) => c.user_id === req.user.id)) {
      await run('UPDATE work_order_crew SET opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP) WHERE work_order_id = $1 AND user_id = $2', [wo.id, req.user.id]);
    }
    res.json(forViewer(req.user, wo));
  }));

  // ---------- Create / update ----------
  // Body: { job_id, work_date, start_time, crew: [userId], temps, vehicle, parking, access_info, scope, protection,
  //         supplies, instructions, contingency, workphotos_url, move_job_status (bool), notify (bool, default true) }
  const save = async (req, res, existingId) => {
    const client = await pool.connect();
    try {
      const b = req.body || {};
      const existing = existingId ? await get('SELECT * FROM work_orders WHERE id = $1', [existingId]) : null;
      if (existingId && !existing) throw fail(404, 'Work order not found');
      const jobId = existing ? existing.job_id : b.job_id;
      const job = jobId && (await get('SELECT id, status FROM jobs WHERE id = $1', [jobId]));
      if (!job) throw fail(400, 'Pick a job for this work order.');
      const workDate = d10(b.work_date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate || '')) throw fail(400, 'Pick the work date.');
      const startTime = b.start_time ? String(b.start_time).slice(0, 5) : null;
      if (startTime && !/^\d{2}:\d{2}$/.test(startTime)) throw fail(400, 'Start time looks wrong.');
      const crewIds = [...new Set((Array.isArray(b.crew) ? b.crew : []).filter(Boolean))];
      if (!crewIds.length) throw fail(400, 'Pick at least one person for the crew.');
      const users = await all(`SELECT id FROM users WHERE active = TRUE AND id = ANY($1::text[])`, [`{${crewIds.map((i) => `"${i}"`).join(',')}}`]);
      if (users.length !== crewIds.length) throw fail(400, 'One of the crew members is no longer an active user. Refresh and try again.');
      if (!String(b.scope || '').trim()) throw fail(400, 'Add the scope of work.');

      // Job status: move forward to In Process; ask first when the job is on Hold / closed out.
      let newJobStatus = null;
      if (!existing) {
        if (!job.status || EARLY_STATUSES.includes(job.status)) newJobStatus = 'In Process';
        else if (LATE_STATUSES.includes(job.status)) {
          if (b.move_job_status === undefined) {
            return res.status(409).json({ error: `This job is "${job.status}". Change it to "In Process"?`, needs_status_choice: true, job_status: job.status });
          }
          if (b.move_job_status === true) newJobStatus = 'In Process';
        }
      }

      const by = req.user.name || req.user.email;
      const q = (sql, params) => client.query(sql, params);
      const vals = TEXT_FIELDS.map((f) => (String(b[f] ?? '').trim() || null));
      await q('BEGIN');
      let id = existing ? existing.id : uuidv4();
      if (!existing) {
        await q('LOCK TABLE work_orders IN SHARE ROW EXCLUSIVE MODE');
        const r = await q('SELECT COALESCE(MAX(number), 1000)::int + 1 AS n FROM work_orders');
        const number = r.rows[0].n;
        await q(
          `INSERT INTO work_orders (id, number, job_id, work_date, start_time, temps, ${TEXT_FIELDS.join(', ')}, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,${TEXT_FIELDS.map((_, i) => `$${i + 7}`).join(',')},$${TEXT_FIELDS.length + 7},$${TEXT_FIELDS.length + 7})`,
          [id, number, jobId, workDate, startTime, !!b.temps, ...vals, by]);
      } else {
        await q(
          `UPDATE work_orders SET work_date=$1, start_time=$2, temps=$3, ${TEXT_FIELDS.map((f, i) => `${f}=$${i + 4}`).join(', ')},
             updated_by=$${TEXT_FIELDS.length + 4}, updated_date=CURRENT_TIMESTAMP WHERE id=$${TEXT_FIELDS.length + 5}`,
          [workDate, startTime, !!b.temps, ...vals, by, id]);
      }
      // Crew: keep opened/texted stamps for people who stay on.
      const prev = existing ? (await q('SELECT user_id FROM work_order_crew WHERE work_order_id = $1', [id])).rows.map((r) => r.user_id) : [];
      for (const uid of prev) if (!crewIds.includes(uid)) await q('DELETE FROM work_order_crew WHERE work_order_id = $1 AND user_id = $2', [id, uid]);
      for (const uid of crewIds) if (!prev.includes(uid)) await q('INSERT INTO work_order_crew (work_order_id, user_id) VALUES ($1, $2)', [id, uid]);
      if (newJobStatus) await q('UPDATE jobs SET status = $1, updated_date = CURRENT_TIMESTAMP WHERE id = $2', [newJobStatus, jobId]);
      await q('COMMIT');

      const wo = await loadWO(id);
      let text = { texted: 0, reason: 'not requested' };
      if (b.notify !== false || b.send_now) {
        try { text = await textCrewNow(wo, !!existing, !!b.send_now); } catch (e) { text = { texted: 0, error: e.message }; }
      }
      res.json({ ...wo, job_status_changed_to: newJobStatus, text });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
      if (!err.status) console.error('Work order save:', err.message);
      send(res, err);
    } finally {
      client.release();
    }
  };

  app.post('/api/work-orders', requireAuth, requireOfficeOrAdmin, (req, res) => save(req, res, null));
  app.put('/api/work-orders/:id', requireAuth, requireOfficeOrAdmin, (req, res) => save(req, res, req.params.id));

  app.delete('/api/work-orders/:id', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    await run('DELETE FROM work_order_crew WHERE work_order_id = $1', [req.params.id]);
    await run('DELETE FROM work_orders WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  }));

  // Mark done: any crew member (or the office). Closes it for the whole crew.
  app.post('/api/work-orders/:id/done', requireAuth, h(async (req, res) => {
    const wo = await loadWO(req.params.id);
    if (!wo) return res.status(404).json({ error: 'Work order not found' });
    if (!isOffice(req.user) && !wo.crew.some((c) => c.user_id === req.user.id)) {
      return res.status(403).json({ error: 'Only the crew on this work order can mark it done.' });
    }
    if (wo.status === 'closed') return res.json(forViewer(req.user, wo));
    await run(`UPDATE work_orders SET status = 'closed', closed_by = $1, closed_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [req.user.name || req.user.email, wo.id]);
    res.json(forViewer(req.user, await loadWO(wo.id)));
  }));

  app.post('/api/work-orders/:id/reopen', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    await run(`UPDATE work_orders SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = $1`, [req.params.id]);
    res.json(await loadWO(req.params.id));
  }));

  // ---------- Texting admin ----------
  app.get('/api/sms/status', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const e = sms.env();
    const recent = await all(`SELECT l.kind, l.work_date, l.status, l.error, l.created_date, u.name
                                FROM sms_log l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.created_date DESC LIMIT 25`);
    res.json({ enabled: e.enabled, configured: !!(e.sid && e.token && e.service), link: sms.myDayLink(),
      recent: recent.map((r) => ({ ...r, work_date: d10(r.work_date) })) });
  }));

  // Admin: send a test text to yourself.
  app.post('/api/sms/test', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    const me = await get('SELECT id, name, phone FROM users WHERE id = $1', [req.user.id]);
    const r = await sms.sendSms(run, { user: me, kind: 'test', workDate: null,
      body: `MB2 Restore: Test message from MB2 Core. Work order texts will link to My Day: ${sms.myDayLink()} Reply STOP to opt out.` });
    res.status(r.ok ? 200 : 400).json(r);
  }));

  // Admin: run tonight's 5 PM text now (e.g. if the server was down at 5).
  app.post('/api/sms/run-evening', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    res.json(await runEveningTexts(req.body && req.body.work_date ? d10(req.body.work_date) : addDays(todayET(), 1), { force: !!(req.body && req.body.force) }));
  }));

  return { runEveningTexts, tomorrowET: () => addDays(todayET(), 1) };
};

// Job delete cleanup.
const deleteWorkOrdersForJob = async (run, jobId) => {
  await run('DELETE FROM work_order_crew WHERE work_order_id IN (SELECT id FROM work_orders WHERE job_id = $1)', [jobId]);
  await run('DELETE FROM work_orders WHERE job_id = $1', [jobId]);
};

module.exports = { initWorkOrderTables, registerWorkOrderRoutes, deleteWorkOrdersForJob, EARLY_STATUSES, LATE_STATUSES };
