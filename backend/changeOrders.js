// ===== CHANGE ORDERS =====
// Design: project doc "Change_Orders.md" (DJ, Nov 24, 2026).
// - Documentation only for now: a letterhead PDF saved to the job's Documents. DJ sends it manually.
//   No email from CORE and no client approval workflow yet (signature lines print on the PDF).
// - Numbered per job: CO-1, CO-2… (next = highest existing + 1).
// - Cost = lines (negative = credit) + optional overhead % and profit %, both figured on the subtotal.
// - Every save/delete recalculates the job's change_order_amount (sum of its change orders) and
//   Project Amount = Mitigation + Repair + Other + Change Orders.
// - Supplements are NOT change orders (they stay in Trade Budgets).
// Postgres returns NUMERIC as strings, so money is parseFloat'ed on the way out.

const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { pool } = require('./db');
const { saveDocument, deletePhoto } = require('./storage');
const { pdfSafe, money, longDate, LOGO_PATH } = require('./billing');

const num = (v) => (v === null || v === undefined ? null : parseFloat(v));
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const coLabel = (n) => `CO-${n}`;
const fail = (status, message) => Object.assign(new Error(message), { status });

const initChangeOrderTables = async (run) => {
  await run(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS change_order_amount NUMERIC(12, 2)`);
  await run(`
    CREATE TABLE IF NOT EXISTS change_orders (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      number INTEGER NOT NULL,            -- per job: 1, 2, 3… shown as CO-1
      co_date DATE NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      scope_items TEXT,                   -- one item per line, prints as bullets
      scheduling TEXT,
      client_name TEXT,
      property_address TEXT,
      overhead_pct NUMERIC(6, 2),         -- NULL = no overhead line
      profit_pct NUMERIC(6, 2),           -- NULL = no profit line
      subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
      overhead_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
      profit_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
      total NUMERIC(12, 2) NOT NULL DEFAULT 0,
      signature_lines BOOLEAN NOT NULL DEFAULT TRUE,
      pdf_url TEXT,
      document_id TEXT,
      created_by TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by TEXT,
      updated_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (job_id, number)
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS change_order_lines (
      id TEXT PRIMARY KEY,
      change_order_id TEXT NOT NULL,
      description TEXT NOT NULL,
      amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
      sort_order INTEGER
    )
  `);
  await run(`CREATE INDEX IF NOT EXISTS idx_col_co ON change_order_lines (change_order_id)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_co_job ON change_orders (job_id)`);
  // "50% due upfront" checkbox (DJ, Dec 1): prints Payment Terms on the PDF. Not tracked in financials.
  await run(`ALTER TABLE change_orders ADD COLUMN IF NOT EXISTS upfront_50 BOOLEAN NOT NULL DEFAULT FALSE`);
};

const shapeCO = (c) => c && ({
  ...c,
  label: coLabel(c.number),
  overhead_pct: num(c.overhead_pct), profit_pct: num(c.profit_pct),
  subtotal: num(c.subtotal), overhead_amount: num(c.overhead_amount), profit_amount: num(c.profit_amount), total: num(c.total),
});
const shapeLine = (l) => ({ ...l, amount: num(l.amount) });
// 50% upfront split; the balance takes any odd cent so the two always add up to the total.
const upfrontSplit = (total) => {
  const upfront = round2(Number(total) / 2);
  return { upfront, balance: round2(Number(total) - upfront) };
};

// ---------- Math (server is the source of truth) ----------
const pctOrNull = (on, v) => {
  if (!on) return null;
  const p = parseFloat(v);
  if (!(p >= 0 && p <= 100)) throw fail(400, 'Overhead and profit must be a percent between 0 and 100.');
  return round2(p);
};
const computeCO = (b) => {
  const lines = [];
  for (const l of b.lines || []) {
    const description = String(l.description || '').trim();
    const raw = String(l.amount ?? '').replace(/[$,\s]/g, '');
    const amount = round2(parseFloat(raw) || 0);
    if (!description && !amount) continue;
    if (!description) throw fail(400, 'Each cost line needs a description.');
    lines.push({ description, amount, sort_order: lines.length });
  }
  if (!lines.length) throw fail(400, 'Add at least one cost line.');
  const overhead_pct = pctOrNull(b.overhead_on, b.overhead_pct);
  const profit_pct = pctOrNull(b.profit_on, b.profit_pct);
  const subtotal = round2(lines.reduce((a, l) => a + l.amount, 0));
  const overhead_amount = overhead_pct === null ? 0 : round2(subtotal * overhead_pct / 100);
  const profit_amount = profit_pct === null ? 0 : round2(subtotal * profit_pct / 100);
  const total = round2(subtotal + overhead_amount + profit_amount);
  const upfront_50 = !!b.upfront_50;
  if (upfront_50 && total <= 0) throw fail(400, "A credit can't be set to 50% due upfront. Uncheck it or adjust the amounts.");
  return { lines, overhead_pct, profit_pct, subtotal, overhead_amount, profit_amount, total, upfront_50 };
};

// Pull the text fields out of a request body (shared by save and preview).
const readFields = (b, job) => {
  const title = String(b.title || '').trim();
  if (!title) throw fail(400, 'Give the change order a short title (e.g. "Moving lights").');
  const d = b.co_date ? String(b.co_date).slice(0, 10) : todayET();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw fail(400, 'Pick a valid date.');
  return {
    title,
    co_date: d,
    summary: String(b.summary || '').trim(),
    scope_items: String(b.scope_items || '').split(/\r?\n/).map((s) => s.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean).join('\n'),
    scheduling: String(b.scheduling || '').trim(),
    client_name: job.customer_name || '',
    property_address: job.address || '',
    signature_lines: b.signature_lines !== false,
  };
};

// ---------- PDF on the MB2 letterhead ----------
async function buildChangeOrderPdf(co, lines) {
  const doc = await PDFDocument.create();
  doc.setTitle(`Change Order ${coLabel(co.number)} - ${pdfSafe(co.property_address)}`);
  doc.setAuthor('MB2 Restore LLC');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logo = null;
  try { logo = await doc.embedPng(fs.readFileSync(LOGO_PATH)); } catch (e) { /* no logo: text header */ }

  const W = 612, H = 792, M = 54, BOTTOM = 60;
  const black = rgb(0.07, 0.07, 0.07), grey = rgb(0.3, 0.3, 0.3);
  let page, y;

  const wrap = (t, f, size, maxW) => {
    const out = [];
    for (const para of pdfSafe(t).split(/\n/)) {
      let line = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const tt = line ? `${line} ${word}` : word;
        if (f.widthOfTextAtSize(tt, size) <= maxW) line = tt;
        else { if (line) out.push(line); line = word; }
      }
      out.push(line);
    }
    return out;
  };
  const text = (s, x, yy, f = font, size = 10.5, color = black) => page.drawText(pdfSafe(s), { x, y: yy, size, font: f, color });
  const right = (s, xr, yy, f = font, size = 10.5) => text(s, xr - f.widthOfTextAtSize(pdfSafe(s), size), yy, f, size);
  const footer = () => {
    const fy = 30;
    text('MB2 Restore LLC', M + 20, fy, font, 8, grey);
    const mid = '933 Islington Street Portsmouth, NH 03801';
    text(mid, W / 2 - font.widthOfTextAtSize(mid, 8) / 2, fy, font, 8, grey);
    right('mb2restore.com', W - M - 20, fy, font, 8);
  };
  const newPage = (first) => {
    page = doc.addPage([W, H]);
    footer();
    y = H - 40;
    if (first && logo) {
      const lw = 175, lh = (logo.height / logo.width) * lw;
      page.drawImage(logo, { x: W / 2 - lw / 2, y: y - lh, width: lw, height: lh });
      y -= lh + 22;
    } else if (first) {
      text('MB2 RESTORE LLC', M, y - 14, bold, 16); y -= 40;
    } else {
      text(`Change Order ${coLabel(co.number)} (continued)`, M, y - 10, bold, 10); y -= 30;
    }
  };
  const ensure = (h) => { if (y - h < BOTTOM) newPage(false); };
  const heading = (s) => { ensure(40); y -= 6; text(s, M, y, bold, 13); y -= 18; };
  const para = (s, indent = 0) => {
    for (const l of wrap(s, font, 10.5, W - 2 * M - indent)) { ensure(15); text(l, M + indent, y); y -= 14.5; }
  };

  newPage(true);
  text('CHANGE ORDER', M, y - 16, bold, 17);
  right(coLabel(co.number), W - M, y - 8, bold, 11);
  right(longDate(co.co_date), W - M, y - 22, font, 10.5);
  y -= 30;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.5, color: black });
  y -= 22;

  const info = [['Client:', co.client_name], ['Address:', co.property_address], ['Re:', co.title]].filter(([, v]) => String(v || '').trim());
  for (const [k, v] of info) {
    const vl = wrap(v, font, 10.5, W - 2 * M - 70);
    text(k, M, y, bold);
    vl.forEach((l, i) => text(l, M + 70, y - i * 14.5));
    y -= vl.length * 14.5 + 2;
  }
  y -= 8;

  const items = String(co.scope_items || '').split('\n').filter(Boolean);
  if (co.summary || items.length) {
    heading('Scope of Work');
    if (co.summary) { para(co.summary); y -= 6; }
    if (items.length) {
      para('The scope of work includes:'); y -= 2;
      for (const it of items) {
        const wl = wrap(it, font, 10.5, W - 2 * M - 22);
        ensure(wl.length * 14.5);
        text('•', M + 8, y);
        wl.forEach((l, i) => text(l, M + 22, y - i * 14.5));
        y -= wl.length * 14.5 + 1;
      }
    }
    y -= 6;
  }

  if (co.scheduling) { heading('Scheduling'); para(co.scheduling); y -= 6; }

  heading('Project Cost');
  const amtX = M + 330, descW = 300;
  const row = (label, amount, f = font) => {
    const wl = wrap(label, f, 10.5, descW);
    ensure(wl.length * 14.5 + 4);
    wl.forEach((l, i) => text(l, M + 8, y - i * 14.5, f));
    right(money(amount), amtX, y, f);
    y -= wl.length * 14.5 + 2;
  };
  for (const l of lines) row(l.description, l.amount);
  if (co.overhead_pct !== null && co.overhead_pct !== undefined) row(`${num(co.overhead_pct)}% overhead`, co.overhead_amount);
  if (co.profit_pct !== null && co.profit_pct !== undefined) row(`${num(co.profit_pct)}% profit`, co.profit_amount);
  ensure(24);
  page.drawLine({ start: { x: M + 8, y: y + 9 }, end: { x: amtX, y: y + 9 }, thickness: 1, color: black });
  y -= 6;
  text('Total cost', M + 8, y, bold, 11.5); right(money(co.total), amtX, y, bold, 11.5);
  y -= 26;

  if (co.upfront_50) {
    const { upfront, balance } = upfrontSplit(co.total);
    heading('Payment Terms');
    ensure(40);
    page.drawRectangle({ x: M, y: y - 22, width: amtX - M + 8, height: 38, color: rgb(0.955, 0.957, 0.97) });
    page.drawRectangle({ x: M, y: y - 22, width: 3, height: 38, color: rgb(0.949, 0.396, 0.133) });
    text('50% due upfront', M + 12, y, bold); right(money(upfront), amtX, y, bold);
    y -= 15;
    text('Balance due upon completion', M + 12, y); right(money(balance), amtX, y);
    y -= 30;
  }

  if (co.signature_lines) {
    ensure(110);
    heading('Acceptance');
    y -= 14;
    const sig = (label) => {
      text(label, M, y);
      const x1 = M + font.widthOfTextAtSize(label, 10.5) + 6;
      page.drawLine({ start: { x: x1, y: y - 2 }, end: { x: M + 330, y: y - 2 }, thickness: 0.8, color: black });
      text('Date:', M + 345, y);
      page.drawLine({ start: { x: M + 375, y: y - 2 }, end: { x: W - M, y: y - 2 }, thickness: 0.8, color: black });
      y -= 34;
    };
    sig('Client Signature:');
    sig('MB2 Restore Representative:');
  }

  ensure(20);
  y -= 4;
  text('Questions: MB2 Restore  ·  603-294-9972  ·  mb2banking@gmail.com', M, y, font, 10);

  return Buffer.from(await doc.save());
}

const safeName = (s) => String(s || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

// Recalculate the job's Change Orders line and Project Amount. Uses the client inside a transaction.
const refreshJobTotals = async (q, jobId) => {
  // If every section is empty, leave Project Amount alone (older jobs use the legacy amount field).
  await q(
    `UPDATE jobs SET change_order_amount = s.t,
            project_amount = CASE
              WHEN COALESCE(mitigation_amount, 0) + COALESCE(repair_amount, 0) + COALESCE(other_amount, 0) + COALESCE(s.t, 0) <> 0
              THEN COALESCE(mitigation_amount, 0) + COALESCE(repair_amount, 0) + COALESCE(other_amount, 0) + COALESCE(s.t, 0)
              ELSE project_amount END,
            updated_date = CURRENT_TIMESTAMP
       FROM (SELECT SUM(total) AS t FROM change_orders WHERE job_id = $1) s
      WHERE jobs.id = $1`, [jobId]);
};

// ---------- Routes ----------
const registerChangeOrderRoutes = (app, { all, get, run, h, requireAuth, requireOfficeOrAdmin }) => {
  const send = (res, err) => res.status(err.status || 500).json({ error: err.message });

  const loadJob = (jobId) => get(
    `SELECT j.*, c.name AS customer_name FROM jobs j LEFT JOIN customers c ON c.id = j.customer_id WHERE j.id = $1`, [jobId]);

  const loadCO = async (id) => {
    const c = await get(
      `SELECT co.*, j.nickname AS job_nickname, j.address AS job_address
         FROM change_orders co LEFT JOIN jobs j ON j.id = co.job_id WHERE co.id = $1`, [id]);
    if (!c) return null;
    const lines = await all('SELECT * FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort_order', [id]);
    return { ...shapeCO(c), lines: lines.map(shapeLine) };
  };

  const LIST_SQL = `SELECT co.id, co.job_id, co.number, co.co_date, co.title, co.client_name, co.property_address,
                           co.total, co.pdf_url, co.created_by, co.created_date, co.updated_by, co.updated_date,
                           j.nickname AS job_nickname
                      FROM change_orders co LEFT JOIN jobs j ON j.id = co.job_id`;

  app.get('/api/change-orders', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const rows = await all(`${LIST_SQL} ORDER BY co.co_date DESC, co.created_date DESC`);
    res.json(rows.map(shapeCO));
  }));

  app.get('/api/change-orders/:id', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const c = await loadCO(req.params.id);
    if (!c) return res.status(404).json({ error: 'Change order not found' });
    res.json(c);
  }));

  app.get('/api/jobs/:jobId/change-orders', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const rows = await all(`${LIST_SQL} WHERE co.job_id = $1 ORDER BY co.number`, [req.params.jobId]);
    const next = await get('SELECT COALESCE(MAX(number), 0)::int + 1 AS n FROM change_orders WHERE job_id = $1', [req.params.jobId]);
    res.json({ change_orders: rows.map(shapeCO), next_label: coLabel(next ? next.n : 1) });
  }));

  // Preview: build the PDF from the form without saving anything.
  app.post('/api/change-orders/preview', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    try {
      const b = req.body || {};
      const existing = b.id ? await get('SELECT job_id, number FROM change_orders WHERE id = $1', [b.id]) : null;
      const jobId = existing ? existing.job_id : b.job_id;
      const job = jobId && (await loadJob(jobId));
      if (!job) throw fail(400, 'Pick a job for this change order.');
      let number = existing ? existing.number : null;
      if (!number) {
        const r = await get('SELECT COALESCE(MAX(number), 0)::int + 1 AS n FROM change_orders WHERE job_id = $1', [jobId]);
        number = r ? r.n : 1;
      }
      const calc = computeCO(b);
      const pdf = await buildChangeOrderPdf({ ...readFields(b, job), ...calc, number }, calc.lines);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="Change_Order_${coLabel(number)}_preview.pdf"`);
      res.send(pdf);
    } catch (err) { send(res, err); }
  }));

  // Create or update. Body: { job_id, co_date, title, summary, scope_items, scheduling,
  //   lines: [{description, amount}], overhead_on, overhead_pct, profit_on, profit_pct, signature_lines }
  const save = async (req, res, existingId) => {
    const client = await pool.connect();
    let newPdfUrl = null;
    try {
      const b = req.body || {};
      const existing = existingId ? await get('SELECT * FROM change_orders WHERE id = $1', [existingId]) : null;
      if (existingId && !existing) return res.status(404).json({ error: 'Change order not found' });
      const jobId = existing ? existing.job_id : b.job_id;
      const job = jobId && (await loadJob(jobId));
      if (!job) throw fail(400, 'Pick a job for this change order.');
      const fields = readFields(b, job);
      const calc = computeCO(b);
      const by = req.user.name || req.user.email;
      const q = (sql, params) => client.query(sql, params);

      await q('BEGIN');
      let id = existing ? existing.id : uuidv4();
      let number = existing ? existing.number : null;
      if (!existing) {
        // Lock so two people saving at once can't both get CO-3 on the same job.
        await q('LOCK TABLE change_orders IN SHARE ROW EXCLUSIVE MODE');
        const r = await q('SELECT COALESCE(MAX(number), 0)::int + 1 AS n FROM change_orders WHERE job_id = $1', [jobId]);
        number = r.rows[0].n;
      }
      const co = { ...fields, ...calc, number };
      const pdf = await buildChangeOrderPdf(co, calc.lines);
      const filename = `Change_Order_${coLabel(number)}_${safeName(job.nickname || job.address)}.pdf`;
      const saved = await saveDocument(`data:application/pdf;base64,${pdf.toString('base64')}`, filename);
      if (saved.error) throw fail(400, saved.error);
      newPdfUrl = saved.url;

      const vals = [fields.co_date, fields.title, fields.summary || null, fields.scope_items || null, fields.scheduling || null,
        fields.client_name, fields.property_address, calc.overhead_pct, calc.profit_pct, calc.subtotal, calc.overhead_amount,
        calc.profit_amount, calc.total, fields.signature_lines, saved.url, by, calc.upfront_50];
      if (!existing) {
        await q(
          `INSERT INTO change_orders (co_date, title, summary, scope_items, scheduling, client_name, property_address,
             overhead_pct, profit_pct, subtotal, overhead_amount, profit_amount, total, signature_lines, pdf_url, created_by,
             upfront_50, updated_by, id, job_id, number)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$16,$18,$19,$20)`,
          [...vals, id, jobId, number]);
      } else {
        await q(
          `UPDATE change_orders SET co_date=$1, title=$2, summary=$3, scope_items=$4, scheduling=$5, client_name=$6,
             property_address=$7, overhead_pct=$8, profit_pct=$9, subtotal=$10, overhead_amount=$11, profit_amount=$12,
             total=$13, signature_lines=$14, pdf_url=$15, updated_by=$16, upfront_50=$17, updated_date=CURRENT_TIMESTAMP WHERE id=$18`,
          [...vals, id]);
        await q('DELETE FROM change_order_lines WHERE change_order_id = $1', [id]);
        if (existing.document_id) await q('DELETE FROM documents WHERE id = $1', [existing.document_id]);
      }
      for (const l of calc.lines) {
        await q('INSERT INTO change_order_lines (id, change_order_id, description, amount, sort_order) VALUES ($1,$2,$3,$4,$5)',
          [uuidv4(), id, l.description, l.amount, l.sort_order]);
      }
      // Attach to the job's Documents. No amount: a change order is billing (revenue), not a job cost.
      const docId = uuidv4();
      await q(
        `INSERT INTO documents (id, job_id, description, filename, file_url, file_type, amount, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,NULL,$7)`,
        [docId, jobId, `Change Order ${coLabel(number)} – ${fields.title}`, filename, saved.url, 'pdf', by]);
      await q('UPDATE change_orders SET document_id = $1 WHERE id = $2', [docId, id]);
      await refreshJobTotals(q, jobId);
      await q('COMMIT');

      if (existing && existing.pdf_url) { try { await deletePhoto(existing.pdf_url); } catch (e) { /* ignore */ } }
      res.json(await loadCO(id));
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
      if (newPdfUrl) { try { await deletePhoto(newPdfUrl); } catch (e) { /* ignore */ } }
      if (!err.status) console.error('Change order save:', err.message);
      send(res, err);
    } finally {
      client.release();
    }
  };

  app.post('/api/change-orders', requireAuth, requireOfficeOrAdmin, (req, res) => save(req, res, null));
  app.put('/api/change-orders/:id', requireAuth, requireOfficeOrAdmin, (req, res) => save(req, res, req.params.id));

  app.delete('/api/change-orders/:id', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
    const c = await get('SELECT * FROM change_orders WHERE id = $1', [req.params.id]);
    if (!c) return res.status(404).json({ error: 'Change order not found' });
    await run('DELETE FROM change_order_lines WHERE change_order_id = $1', [c.id]);
    if (c.document_id) await run('DELETE FROM documents WHERE id = $1', [c.document_id]);
    await run('DELETE FROM change_orders WHERE id = $1', [c.id]);
    await refreshJobTotals(run, c.job_id);
    if (c.pdf_url) { try { await deletePhoto(c.pdf_url); } catch (e) { /* ignore */ } }
    res.json({ success: true });
  }));
};

// Called when a job is deleted. Returns stored PDF urls for the caller to delete from storage.
const deleteChangeOrdersForJob = async (all, run, jobId) => {
  const rows = await all('SELECT id, pdf_url FROM change_orders WHERE job_id = $1', [jobId]);
  for (const r of rows) await run('DELETE FROM change_order_lines WHERE change_order_id = $1', [r.id]);
  await run('DELETE FROM change_orders WHERE job_id = $1', [jobId]);
  return rows.map((r) => r.pdf_url).filter(Boolean);
};

module.exports = { initChangeOrderTables, registerChangeOrderRoutes, deleteChangeOrdersForJob, buildChangeOrderPdf, computeCO };
