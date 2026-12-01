require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// PostgreSQL helpers (async). SQL uses $1,$2,... placeholders.
const { pool, all, get, run } = require('./db');
const { initBudgetTables, registerBudgetRoutes, deleteBudgetsForJob } = require('./budgets');
const { initBillingTables, registerBillingRoutes, deleteBillingForJob } = require('./billing');
const { initChangeOrderTables, registerChangeOrderRoutes, deleteChangeOrdersForJob } = require('./changeOrders');
const { initWorkOrderTables, registerWorkOrderRoutes, deleteWorkOrdersForJob } = require('./workOrders');
const { initSmsTables } = require('./sms');

const app = express();
const PORT = process.env.PORT || 5000;

// JWT secret — set JWT_SECRET in the environment for production.
const JWT_SECRET = process.env.JWT_SECRET || 'mb2-core-dev-secret-change-in-production';
const JWT_EXPIRES_IN = '30d';

const isBcryptHash = (str) => typeof str === 'string' && /^\$2[aby]\$/.test(str);
const hashPassword = (plain) => bcrypt.hashSync(plain, 10);

// Middleware
// CORS allowlist: only these origins may call the API. Add/adjust via the
// CORS_ORIGINS env var (comma-separated) without changing code. Localhost is
// always allowed for development. Requests with no Origin (curl, health checks,
// same-origin) are allowed through.
const defaultOrigins = [
  'https://core.mb2restore.com',
  'https://super-kangaroo-4e4b87.netlify.app'
];
const envOrigins = (process.env.CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const allowedOrigins = new Set([...defaultOrigins, ...envOrigins]);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true); // non-browser or same-origin
    if (origin.startsWith('http://localhost')) return callback(null, true);
    if (allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS: ' + origin));
  }
}));
app.use(bodyParser.json({ limit: '15mb' }));
app.use(bodyParser.urlencoded({ limit: '15mb', extended: true }));

// ===== DATABASE SCHEMA =====
// Postgres-native. Full schema created up front (no PRAGMA auto-migration needed).
const initializeDatabase = async () => {
  await run(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      address TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      nickname TEXT NOT NULL,
      address TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT DEFAULT 'Lead',
      lead_source TEXT,
      assigned_to TEXT,
      start_date DATE,
      estimated_completion DATE,
      amount NUMERIC(12, 2),
      notes TEXT,
      customer_email TEXT,
      date_received DATE DEFAULT CURRENT_DATE,
      date_completed DATE,
      date_invoiced DATE,
      project_amount NUMERIC(12, 2),
      mitigation_amount NUMERIC(12, 2),
      repair_amount NUMERIC(12, 2),
      other_amount NUMERIC(12, 2),
      owner TEXT,
      insurance_notes TEXT,
      next_steps TEXT,
      docusketch_url TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS time_entries (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      technician_id TEXT,
      technician_name TEXT,
      clock_in TIMESTAMP,
      clock_out TIMESTAMP,
      duration_minutes INTEGER,
      date DATE,
      notes TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      time_entry_id TEXT,
      technician_id TEXT,
      technician_name TEXT,
      amount NUMERIC(12, 2),
      category TEXT,
      date DATE,
      vendor TEXT,
      description TEXT,
      photo_url TEXT,
      status TEXT DEFAULT 'pending',
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_date TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE,
      phone TEXT,
      password TEXT,
      role TEXT DEFAULT 'field',
      active BOOLEAN DEFAULT TRUE,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS project_notes (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      note_text TEXT NOT NULL,
      created_by TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      description TEXT,
      filename TEXT,
      file_url TEXT NOT NULL,
      file_type TEXT,
      amount NUMERIC(12, 2),
      uploaded_by TEXT,
      created_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Migration: add amount to documents if the table pre-dates this column
  await run(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2)`);

  // Migration: add owner (internal account owner) to jobs if the table pre-dates it
  await run(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS owner TEXT`);

  // Trade budgets (from Xactimate repair estimates) — see budgets.js
  await initBudgetTables(run);

  // Billing statements (direct-bill work) — see billing.js
  await initBillingTables(run, get);

  // Change orders (documentation PDFs; 4th financials section) — see changeOrders.js
  await initChangeOrderTables(run);

  // Work orders + text messages — see workOrders.js / sms.js
  await initSmsTables(run);
  await initWorkOrderTables(run);

  // Seed default admin if no users exist
  const row = await get('SELECT COUNT(*)::int AS count FROM users');
  if (row && row.count === 0) {
    await run(
      `INSERT INTO users (id, name, email, role, password, active)
       VALUES ($1, $2, $3, $4, $5, TRUE)`,
      [uuidv4(), 'DJ Haskins', 'djh@mb2cares.com', 'admin', hashPassword('admin123')]
    );
    console.log('Seeded default admin: djh@mb2cares.com / admin123');
  }

  console.log('Database schema initialized');
};

// Small wrapper so async route handlers forward errors to a 500 instead of crashing.
const h = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error('Route error:', err.message);
  res.status(500).json({ error: err.message });
});

// ===== CUSTOMER ENDPOINTS =====

app.get('/api/customers', h(async (req, res) => {
  const rows = await all('SELECT * FROM customers ORDER BY created_date DESC');
  res.json(rows);
}));

app.get('/api/customers/:id', h(async (req, res) => {
  const row = await get('SELECT * FROM customers WHERE id = $1', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Customer not found' });
  res.json(row);
}));

// Create or get customer (dedupe on name + phone)
app.post('/api/customers', h(async (req, res) => {
  const { name, email, phone, address } = req.body;
  const existing = await get('SELECT * FROM customers WHERE name = $1 AND phone = $2', [name, phone]);
  if (existing) return res.json(existing);

  const customerId = uuidv4();
  await run(
    'INSERT INTO customers (id, name, email, phone, address) VALUES ($1, $2, $3, $4, $5)',
    [customerId, name, email, phone, address]
  );
  res.json({ id: customerId, name, email, phone, address, created_date: new Date() });
}));

app.put('/api/customers/:id', h(async (req, res) => {
  const { name, email, phone, address } = req.body;
  await run(
    'UPDATE customers SET name = $1, email = $2, phone = $3, address = $4 WHERE id = $5',
    [name, email, phone, address, req.params.id]
  );
  res.json({ success: true });
}));

// ===== JOB ENDPOINTS =====

app.get('/api/jobs', h(async (req, res) => {
  const rows = await all(`
    SELECT j.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
      (SELECT pn.note_text FROM project_notes pn
        WHERE pn.job_id = j.id
        ORDER BY pn.created_date DESC LIMIT 1) AS latest_note
    FROM jobs j
    LEFT JOIN customers c ON j.customer_id = c.id
    ORDER BY j.created_date DESC
  `);
  res.json(rows);
}));

app.get('/api/jobs/:id', h(async (req, res) => {
  const row = await get(`
    SELECT j.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address
    FROM jobs j
    LEFT JOIN customers c ON j.customer_id = c.id
    WHERE j.id = $1
  `, [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Job not found' });
  res.json(row);
}));

app.post('/api/jobs', h(async (req, res) => {
  const { customer_id, nickname, address, type, lead_source, emergency, notes, created_by } = req.body;
  const jobId = uuidv4();
  // "Today" in MB2's business timezone (Eastern), NOT the server's UTC. Render runs in
  // UTC, so toISOString() would record tomorrow's date for jobs added after ~8pm ET.
  // en-CA formats as 'YYYY-MM-DD'.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const status = emergency ? 'In Process' : 'Lead';

  // Owner defaults to whoever added the job; editable later in Job Information.
  const owner = created_by || null;
  await run(
    `INSERT INTO jobs (id, customer_id, nickname, address, type, status, lead_source, date_received, owner)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [jobId, customer_id, nickname, address, type, status, lead_source, today, owner]
  );
  res.json({ id: jobId, customer_id, nickname, address, type, status, lead_source, date_received: today, owner });

  // Notify admins of the new job (non-blocking — never affects the create response).
  (async () => {
    const cust = customer_id ? await get('SELECT name FROM customers WHERE id = $1', [customer_id]) : null;
    sendNewJobAlert({ nickname, address, type, status, lead_source, date_received: today, customer_name: cust ? cust.name : '', notes, created_by });
  })().catch(() => {});
}));

// Update job — dynamic column set, $N placeholders
app.put('/api/jobs/:id', h(async (req, res) => {
  const b = req.body;
  const fields = [
    'nickname', 'address', 'type', 'status', 'lead_source', 'date_received',
    'assigned_to', 'notes', 'amount', 'customer_email', 'start_date',
    'date_completed', 'date_invoiced', 'project_amount', 'mitigation_amount',
    'repair_amount', 'other_amount', 'insurance_notes', 'next_steps', 'docusketch_url',
    'owner', 'billing_customer_name', 'billing_address'
  ];
  // These columns coerce '' to NULL (dates / numerics)
  const nullable = new Set([
    'date_received', 'start_date', 'date_completed', 'date_invoiced',
    'project_amount', 'mitigation_amount', 'repair_amount', 'other_amount', 'amount',
    'owner'
  ]);

  const updates = [];
  const values = [];
  let i = 1;
  for (const f of fields) {
    if (b[f] !== undefined) {
      updates.push(`${f} = $${i++}`);
      values.push(nullable.has(f) ? (b[f] || null) : b[f]);
    }
  }

  updates.push('updated_date = CURRENT_TIMESTAMP');
  if (updates.length === 1) return res.json({ success: true });

  values.push(req.params.id);
  await run(`UPDATE jobs SET ${updates.join(', ')} WHERE id = $${i}`, values);
  // Project Amount = Mitigation + Repair + Other + Change Orders, always figured here so the
  // Change Orders total (not editable) can't be dropped by an older screen.
  if (['mitigation_amount', 'repair_amount', 'other_amount', 'project_amount'].some((f) => b[f] !== undefined)) {
    await run(
      `UPDATE jobs SET project_amount = CASE
         WHEN COALESCE(mitigation_amount,0) + COALESCE(repair_amount,0) + COALESCE(other_amount,0) + COALESCE(change_order_amount,0) <> 0
         THEN COALESCE(mitigation_amount,0) + COALESCE(repair_amount,0) + COALESCE(other_amount,0) + COALESCE(change_order_amount,0)
         ELSE project_amount END
       WHERE id = $1`, [req.params.id]);
  }
  res.json({ success: true });
}));

// ===== TIME ENTRY ENDPOINTS =====

app.get('/api/jobs/:jobId/time-entries', h(async (req, res) => {
  const rows = await all(
    'SELECT * FROM time_entries WHERE job_id = $1 ORDER BY clock_in DESC',
    [req.params.jobId]
  );
  res.json(rows);
}));

app.get('/api/time-entries', h(async (req, res) => {
  const rows = await all(`
    SELECT te.*, j.nickname AS job_name, j.address AS job_address
    FROM time_entries te
    LEFT JOIN jobs j ON te.job_id = j.id
    ORDER BY te.clock_in DESC
  `);
  res.json(rows);
}));

app.post('/api/time-entries/manual', h(async (req, res) => {
  const { job_id, technician_id, technician_name, date, clock_in, clock_out, duration_minutes, notes } = req.body;
  const entryId = uuidv4();
  await run(
    `INSERT INTO time_entries (id, job_id, technician_id, technician_name, clock_in, clock_out, date, duration_minutes, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [entryId, job_id, technician_id, technician_name || null, clock_in, clock_out, date, duration_minutes, notes || null]
  );
  res.json({ id: entryId, job_id, technician_id, technician_name, clock_in, clock_out, date, duration_minutes, notes });
}));

app.put('/api/time-entries/:id', h(async (req, res) => {
  const b = req.body;
  const fields = ['job_id', 'technician_name', 'date', 'clock_in', 'clock_out', 'duration_minutes', 'notes'];
  const updates = [];
  const values = [];
  let i = 1;
  for (const f of fields) {
    if (b[f] !== undefined) { updates.push(`${f} = $${i++}`); values.push(b[f]); }
  }
  if (updates.length === 0) return res.json({ success: true });

  values.push(req.params.id);
  const { rowCount } = await run(`UPDATE time_entries SET ${updates.join(', ')} WHERE id = $${i}`, values);
  if (rowCount === 0) return res.status(404).json({ error: 'Time entry not found' });
  res.json({ success: true });
}));

app.delete('/api/time-entries/:id', h(async (req, res) => {
  const { rowCount } = await run('DELETE FROM time_entries WHERE id = $1', [req.params.id]);
  if (rowCount === 0) return res.status(404).json({ error: 'Time entry not found' });
  res.json({ success: true });
}));

app.post('/api/time-entries/clock-in', h(async (req, res) => {
  const { job_id, technician_id } = req.body;
  const entryId = uuidv4();
  const now = new Date().toISOString();
  const date = now.split('T')[0];
  await run(
    `INSERT INTO time_entries (id, job_id, technician_id, clock_in, date) VALUES ($1, $2, $3, $4, $5)`,
    [entryId, job_id, technician_id, now, date]
  );
  res.json({ id: entryId, job_id, technician_id, clock_in: now, date });
}));

app.post('/api/time-entries/:id/clock-out', h(async (req, res) => {
  const clockOut = new Date().toISOString();
  const row = await get('SELECT clock_in FROM time_entries WHERE id = $1', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Time entry not found' });

  const durationMinutes = Math.round((new Date(clockOut) - new Date(row.clock_in)) / 60000);
  await run(
    'UPDATE time_entries SET clock_out = $1, duration_minutes = $2 WHERE id = $3',
    [clockOut, durationMinutes, req.params.id]
  );
  res.json({ id: req.params.id, clock_out: clockOut, duration_minutes: durationMinutes });
}));

// ===== RECEIPT ENDPOINTS =====
//
// Photo storage is handled by ./storage — Cloudflare R2 in production (when the
// R2_* env vars are set) or local disk for development. savePhoto/deletePhoto are async.
const express_static = express.static;
const { savePhoto, deletePhoto, saveDocument, R2_ENABLED, uploadsDir } = require('./storage');

// When using local-disk storage, serve the uploads folder. (No-op route under R2,
// but harmless — R2 URLs are absolute and never hit this path.)
if (!R2_ENABLED) {
  app.use('/uploads', express_static(uploadsDir));
}

app.get('/api/jobs/:jobId/receipts', h(async (req, res) => {
  const rows = await all('SELECT * FROM receipts WHERE job_id = $1 ORDER BY date DESC', [req.params.jobId]);
  res.json(rows);
}));

app.get('/api/receipts', h(async (req, res) => {
  const rows = await all(`
    SELECT r.*, j.nickname AS job_name, j.address AS job_address
    FROM receipts r
    LEFT JOIN jobs j ON r.job_id = j.id
    ORDER BY r.date DESC
  `);
  res.json(rows);
}));

app.post('/api/receipts', h(async (req, res) => {
  const { job_id, technician_id, technician_name, amount, description, vendor, date, photo } = req.body;
  if (!job_id) return res.status(400).json({ error: 'A job is required' });

  const photo_url = await savePhoto(photo);
  const receiptId = uuidv4();
  const receiptDate = date || new Date().toISOString().split('T')[0];

  await run(
    `INSERT INTO receipts (id, job_id, technician_id, technician_name, amount, description, vendor, date, photo_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [receiptId, job_id, technician_id || null, technician_name || null, amount || null,
     description || null, vendor || null, receiptDate, photo_url]
  );
  res.json({ id: receiptId, job_id, technician_id, technician_name, amount, description, vendor, date: receiptDate, photo_url });
}));

app.put('/api/receipts/:id', h(async (req, res) => {
  const b = req.body;
  const fields = ['job_id', 'amount', 'description', 'vendor', 'date'];
  const nullable = new Set(['amount']);
  const updates = [];
  const values = [];
  let i = 1;
  for (const f of fields) {
    if (b[f] !== undefined) {
      updates.push(`${f} = $${i++}`);
      values.push(nullable.has(f) ? (b[f] || null) : b[f]);
    }
  }

  if (b.photo && typeof b.photo === 'string' && b.photo.startsWith('data:image')) {
    const newUrl = await savePhoto(b.photo);
    if (newUrl) { updates.push(`photo_url = $${i++}`); values.push(newUrl); }
  }

  updates.push('updated_date = CURRENT_TIMESTAMP');
  if (updates.length === 1) return res.json({ success: true });

  values.push(req.params.id);
  const { rowCount } = await run(`UPDATE receipts SET ${updates.join(', ')} WHERE id = $${i}`, values);
  if (rowCount === 0) return res.status(404).json({ error: 'Receipt not found' });
  res.json({ success: true });
}));

app.delete('/api/receipts/:id', h(async (req, res) => {
  const row = await get('SELECT photo_url FROM receipts WHERE id = $1', [req.params.id]);
  const { rowCount } = await run('DELETE FROM receipts WHERE id = $1', [req.params.id]);
  if (rowCount === 0) return res.status(404).json({ error: 'Receipt not found' });
  if (row && row.photo_url) {
    await deletePhoto(row.photo_url);
  }
  res.json({ success: true });
}));

// ===== PROJECT NOTES ENDPOINTS =====

app.get('/api/jobs/:jobId/notes', h(async (req, res) => {
  const limit = req.query.limit ? parseInt(req.query.limit) : 50;
  const offset = req.query.offset ? parseInt(req.query.offset) : 0;
  const rows = await all(
    `SELECT id, job_id, note_text, created_by, created_date
     FROM project_notes WHERE job_id = $1
     ORDER BY created_date DESC LIMIT $2 OFFSET $3`,
    [req.params.jobId, limit, offset]
  );
  res.json(rows);
}));

app.post('/api/jobs/:jobId/notes', h(async (req, res) => {
  const { note_text, created_by } = req.body;
  if (!note_text || note_text.trim().length === 0) {
    return res.status(400).json({ error: 'Note text is required' });
  }
  const noteId = uuidv4();
  const now = new Date().toISOString();
  await run(
    `INSERT INTO project_notes (id, job_id, note_text, created_by, created_date)
     VALUES ($1, $2, $3, $4, $5)`,
    [noteId, req.params.jobId, note_text, created_by || 'Unknown', now]
  );
  res.json({ id: noteId, job_id: req.params.jobId, note_text, created_by: created_by || 'Unknown', created_date: now });
}));

// Advance "Next Steps": push the CURRENT next_steps down into Project Notes (so the
// history is preserved), then set the new next_steps text. Any logged-in user.
// Returns the updated next_steps and the archived note (if one was created).
app.post('/api/jobs/:jobId/next-steps', h(async (req, res) => {
  const { next_steps, created_by } = req.body;
  const newText = (next_steps || '').trim();
  if (!newText) return res.status(400).json({ error: 'Next steps text is required' });

  const jobId = req.params.jobId;
  const job = await get('SELECT next_steps FROM jobs WHERE id = $1', [jobId]);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const now = new Date().toISOString();
  let archivedNote = null;

  // Archive the existing next step as a project note (only if there was one)
  const prev = (job.next_steps || '').trim();
  if (prev) {
    const noteId = uuidv4();
    await run(
      `INSERT INTO project_notes (id, job_id, note_text, created_by, created_date)
       VALUES ($1, $2, $3, $4, $5)`,
      [noteId, jobId, prev, created_by || 'Unknown', now]
    );
    archivedNote = { id: noteId, job_id: jobId, note_text: prev, created_by: created_by || 'Unknown', created_date: now };
  }

  await run('UPDATE jobs SET next_steps = $1, updated_date = CURRENT_TIMESTAMP WHERE id = $2', [newText, jobId]);

  res.json({ success: true, next_steps: newText, archivedNote });
}));

// ===== AUTH & USER ENDPOINTS =====
// Passwords hashed with bcryptjs; sessions via signed JWT. Legacy plain-text
// passwords auto-upgrade to bcrypt on first successful login. Roles: admin, office, field.

const safeUser = (u) => {
  if (!u) return u;
  const { password, ...rest } = u;
  return rest;
};

// Postgres unique-violation error code
const isUniqueViolation = (err) => err && err.code === '23505';

// Read the current user from a signed JWT in the Authorization header
const getUserFromToken = async (req) => {
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return null; // invalid/expired
  }
  const row = await get('SELECT * FROM users WHERE id = $1 AND active = TRUE', [payload.id]);
  return row || null;
};

const issueToken = (user) =>
  jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

// Middleware: require any logged-in active user
const requireAuth = (req, res, next) => {
  getUserFromToken(req)
    .then((user) => {
      if (!user) return res.status(401).json({ error: 'Not authenticated' });
      req.user = user;
      next();
    })
    .catch((err) => res.status(500).json({ error: err.message }));
};

const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
};

// Require office or admin (for job document management)
const requireOfficeOrAdmin = (req, res, next) => {
  if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'office')) {
    return res.status(403).json({ error: 'Office or Admin access required' });
  }
  next();
};

// ===== TRADE BUDGET ENDPOINTS (budgets.js) =====
registerBudgetRoutes(app, { all, get, run, h, requireAuth, requireOfficeOrAdmin });

// ===== BILLING STATEMENT ENDPOINTS (billing.js) =====
registerBillingRoutes(app, { all, get, run, h, requireAuth, requireAdmin, requireOfficeOrAdmin });

// ===== CHANGE ORDER ENDPOINTS (changeOrders.js) =====
registerChangeOrderRoutes(app, { all, get, run, h, requireAuth, requireOfficeOrAdmin });

// ===== WORK ORDER + TEXTING ENDPOINTS (workOrders.js, sms.js) =====
const workOrderJobs = registerWorkOrderRoutes(app, { all, get, run, h, requireAuth, requireOfficeOrAdmin });

// ===== JOBS EXPORT (admin) — full list with per-job cost aggregates for analysis =====
app.get('/api/jobs-export', requireAuth, requireAdmin, h(async (req, res) => {
  const rows = await all(`
    SELECT
      j.nickname, j.type, j.lead_source, j.status,
      j.date_received, j.date_completed,
      j.amount, j.project_amount, j.mitigation_amount, j.repair_amount, j.other_amount, j.change_order_amount,
      c.name AS customer_name,
      COALESCE((SELECT SUM(te.duration_minutes) FROM time_entries te WHERE te.job_id = j.id), 0) AS total_minutes,
      COALESCE((SELECT SUM(r.amount) FROM receipts r WHERE r.job_id = j.id), 0) AS total_receipts,
      COALESCE((SELECT SUM(d.amount) FROM documents d WHERE d.job_id = j.id), 0) AS total_documents
    FROM jobs j
    LEFT JOIN customers c ON j.customer_id = c.id
    ORDER BY j.date_received DESC NULLS LAST, j.created_date DESC
  `);
  res.json(rows);
}));

// ===== JOB DOCUMENTS ENDPOINTS (estimates, approvals, authorizations, etc.) =====

// List documents for a job (any logged-in user who can reach the job)
app.get('/api/jobs/:jobId/documents', requireAuth, h(async (req, res) => {
  const rows = await all(
    `SELECT id, job_id, description, filename, file_url, file_type, amount, uploaded_by, created_date
     FROM documents WHERE job_id = $1 ORDER BY created_date DESC`,
    [req.params.jobId]
  );
  res.json(rows);
}));

// Upload a document (office/admin). Body: { file (base64 data URL), filename, description }
app.post('/api/jobs/:jobId/documents', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
  const { file, filename, description, amount } = req.body;
  if (!file) return res.status(400).json({ error: 'A file is required' });

  const saved = await saveDocument(file, filename);
  if (saved.error) return res.status(400).json({ error: saved.error });

  const id = uuidv4();
  const now = new Date().toISOString();
  const amt = amount === '' || amount === undefined || amount === null ? null : parseFloat(amount);
  await run(
    `INSERT INTO documents (id, job_id, description, filename, file_url, file_type, amount, uploaded_by, created_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, req.params.jobId, (description || '').trim() || null, filename || null,
     saved.url, saved.ext || null, (amt != null && !isNaN(amt)) ? amt : null, req.user.name || 'Unknown', now]
  );
  res.json({ id, job_id: req.params.jobId, description: (description || '').trim(),
    filename, file_url: saved.url, file_type: saved.ext,
    amount: (amt != null && !isNaN(amt)) ? amt : null, uploaded_by: req.user.name, created_date: now });
}));

// Delete a document (office/admin) — removes the row and the stored file
app.delete('/api/documents/:id', requireAuth, requireOfficeOrAdmin, h(async (req, res) => {
  const row = await get('SELECT file_url FROM documents WHERE id = $1', [req.params.id]);
  const { rowCount } = await run('DELETE FROM documents WHERE id = $1', [req.params.id]);
  if (rowCount === 0) return res.status(404).json({ error: 'Document not found' });
  if (row && row.file_url) { try { await deletePhoto(row.file_url); } catch (e) { /* ignore */ } }
  res.json({ success: true });
}));

// Delete a job and its child records (time entries, receipts, notes, documents).
// Office or Admin only. Photos for the job's receipts are removed from storage too.
app.delete('/api/jobs/:id', requireAuth, h(async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'office') {
    return res.status(403).json({ error: 'Office or Admin access required to delete jobs' });
  }
  const jobId = req.params.id;

  const job = await get('SELECT id FROM jobs WHERE id = $1', [jobId]);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  // Clean up receipt photos AND document files from storage before deleting the rows
  const photos = await all('SELECT photo_url FROM receipts WHERE job_id = $1', [jobId]);
  for (const p of photos) {
    if (p.photo_url) { try { await deletePhoto(p.photo_url); } catch (e) { /* ignore */ } }
  }
  const docs = await all('SELECT file_url FROM documents WHERE job_id = $1', [jobId]);
  for (const d of docs) {
    if (d.file_url) { try { await deletePhoto(d.file_url); } catch (e) { /* ignore */ } }
  }

  // Billing statements + their PDFs
  const statementFiles = await deleteBillingForJob(all, run, jobId);
  for (const url of statementFiles) {
    try { await deletePhoto(url); } catch (e) { /* ignore */ }
  }

  // Work orders
  await deleteWorkOrdersForJob(run, jobId);

  // Change order PDFs + rows
  const coFiles = await deleteChangeOrdersForJob(all, run, jobId);
  for (const url of coFiles) {
    try { await deletePhoto(url); } catch (e) { /* ignore */ }
  }

  // Trade budget PDFs + rows
  const budgetFiles = await deleteBudgetsForJob(all, run, jobId);
  for (const url of budgetFiles) {
    try { await deletePhoto(url); } catch (e) { /* ignore */ }
  }

  // Delete children first (no DB-level cascade defined), then the job
  await run('DELETE FROM receipts WHERE job_id = $1', [jobId]);
  await run('DELETE FROM time_entries WHERE job_id = $1', [jobId]);
  await run('DELETE FROM project_notes WHERE job_id = $1', [jobId]);
  await run('DELETE FROM documents WHERE job_id = $1', [jobId]);
  await run('DELETE FROM jobs WHERE id = $1', [jobId]);

  res.json({ success: true });
}));

app.post('/api/auth/login', h(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  const user = await get('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
  if (!user) return res.status(401).json({ error: 'Invalid email or password' });
  if (!user.active) return res.status(403).json({ error: 'This account is deactivated' });

  const stored = user.password || '';
  let ok = false;
  if (isBcryptHash(stored)) {
    ok = bcrypt.compareSync(password, stored);
  } else {
    ok = stored === password;
    if (ok) {
      // self-heal: upgrade legacy plain-text password to a hash
      await run('UPDATE users SET password = $1 WHERE id = $2', [hashPassword(password), user.id]);
    }
  }
  if (!ok) return res.status(401).json({ error: 'Invalid email or password' });

  res.json({ token: issueToken(user), user: safeUser(user) });
}));

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: safeUser(req.user) });
});

app.post('/api/auth/change-password', requireAuth, h(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters' });
  }
  const stored = req.user.password || '';
  const currentOk = isBcryptHash(stored)
    ? bcrypt.compareSync(currentPassword, stored)
    : stored === currentPassword;
  if (!currentOk) return res.status(400).json({ error: 'Current password is incorrect' });

  await run('UPDATE users SET password = $1 WHERE id = $2', [hashPassword(newPassword), req.user.id]);
  res.json({ success: true });
}));

app.get('/api/users', requireAuth, requireAdmin, h(async (req, res) => {
  const rows = await all('SELECT * FROM users ORDER BY name ASC');
  res.json(rows.map(safeUser));
}));

app.get('/api/users/active', requireAuth, h(async (req, res) => {
  const rows = await all("SELECT id, name, email, role FROM users WHERE active = TRUE ORDER BY name ASC");
  res.json(rows);
}));

app.get('/api/users/all', requireAuth, h(async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'office') {
    return res.status(403).json({ error: 'Office or Admin access required' });
  }
  const rows = await all("SELECT id, name, email, role, active FROM users ORDER BY active DESC, name ASC");
  res.json(rows);
}));

app.post('/api/users', requireAuth, requireAdmin, h(async (req, res) => {
  const { name, email, phone, password, role, sms_opt_in } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required' });
  }
  const validRoles = ['admin', 'office', 'field'];
  const userRole = validRoles.includes(role) ? role : 'field';
  const userId = uuidv4();
  try {
    await run(
      `INSERT INTO users (id, name, email, phone, password, role, active, sms_opt_in)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)`,
      [userId, name, email, phone || null, hashPassword(password), userRole, !!sms_opt_in]
    );
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(400).json({ error: 'A user with that email already exists' });
    throw err;
  }
  res.json(safeUser({ id: userId, name, email, phone, role: userRole, active: true, sms_opt_in: !!sms_opt_in }));
}));

app.put('/api/users/:id', requireAuth, requireAdmin, h(async (req, res) => {
  const { name, email, phone, role, active, password, sms_opt_in } = req.body;
  const updates = [];
  const values = [];
  let i = 1;

  if (name !== undefined) { updates.push(`name = $${i++}`); values.push(name); }
  if (email !== undefined) { updates.push(`email = $${i++}`); values.push(email); }
  if (phone !== undefined) { updates.push(`phone = $${i++}`); values.push(phone); }
  if (role !== undefined) {
    if (!['admin', 'office', 'field'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    updates.push(`role = $${i++}`); values.push(role);
  }
  if (active !== undefined) { updates.push(`active = $${i++}`); values.push(!!active); }
  if (sms_opt_in !== undefined) { updates.push(`sms_opt_in = $${i++}`); values.push(!!sms_opt_in); }
  if (password !== undefined && password !== '') { updates.push(`password = $${i++}`); values.push(hashPassword(password)); }

  if (updates.length === 0) return res.json({ success: true });

  // Guard: don't let an admin deactivate or demote the last active admin
  const wouldRemoveAdmin =
    (active !== undefined && !active) ||
    (role !== undefined && role !== 'admin');

  if (wouldRemoveAdmin) {
    const target = await get('SELECT role FROM users WHERE id = $1', [req.params.id]);
    if (target && target.role === 'admin') {
      const row = await get("SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND active = TRUE");
      if (row.count <= 1) {
        return res.status(400).json({ error: 'Cannot deactivate or demote the last active admin' });
      }
    }
  }

  values.push(req.params.id);
  try {
    await run(`UPDATE users SET ${updates.join(', ')} WHERE id = $${i}`, values);
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(400).json({ error: 'A user with that email already exists' });
    throw err;
  }
  res.json({ success: true });
}));

// ===== WEEKLY RECAP ENDPOINTS (office ops + field) =====
const { buildOfficeRecap, officeRecapHtml, buildFieldRecap, fieldRecapHtml,
        buildHoursByEmployee, hoursByEmployeeHtml } = require('./recap');
const { sendEmail } = require('./email');

const fetchAllJobsForRecap = () =>
  all(`SELECT j.*, c.name AS customer_name FROM jobs j LEFT JOIN customers c ON j.customer_id = c.id`);

app.get('/api/recap/office', requireAuth, h(async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'office') {
    return res.status(403).json({ error: 'Office or Admin access required' });
  }
  const jobs = await fetchAllJobsForRecap();
  const recap = buildOfficeRecap(jobs, req.query.week);
  if (req.query.format === 'json') return res.json(recap);
  res.set('Content-Type', 'text/html; charset=utf-8').send(officeRecapHtml(recap));
}));

app.get('/api/recap/field/:userId', requireAuth, h(async (req, res) => {
  const targetId = req.params.userId;
  const isManager = req.user.role === 'admin' || req.user.role === 'office';
  if (!isManager && req.user.id !== targetId) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const user = await get('SELECT id, name FROM users WHERE id = $1', [targetId]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const times = await all(
    `SELECT te.*, j.nickname AS job_name FROM time_entries te LEFT JOIN jobs j ON te.job_id = j.id WHERE te.technician_id = $1`,
    [targetId]
  );
  const receipts = await all(
    `SELECT r.*, j.nickname AS job_name FROM receipts r LEFT JOIN jobs j ON r.job_id = j.id WHERE r.technician_id = $1`,
    [targetId]
  );
  const recap = buildFieldRecap(user.name, times || [], receipts || [], req.query.week);
  if (req.query.format === 'json') return res.json(recap);
  res.set('Content-Type', 'text/html; charset=utf-8').send(fieldRecapHtml(recap));
}));

// ===== WEEKLY EMAIL SENDERS (shared by manual buttons + cron scheduler) =====

// Recipient helpers
const getFieldUsers = () =>
  all("SELECT id, name, email FROM users WHERE active = TRUE AND role = 'field' AND email IS NOT NULL");
const getOfficeAndAdmins = () =>
  all("SELECT id, name, email FROM users WHERE active = TRUE AND role IN ('office','admin') AND email IS NOT NULL");
const getAdmins = () =>
  all("SELECT id, name, email FROM users WHERE active = TRUE AND role = 'admin' AND email IS NOT NULL");
const getActiveUsers = () =>
  all("SELECT id, name FROM users WHERE active = TRUE");

// Email #1: field staff Sunday hours reminder — one personalized email per field user.
async function sendFieldReminders(weekParam) {
  const users = await getFieldUsers();
  const results = [];
  for (const u of users) {
    const times = await all(
      `SELECT te.*, j.nickname AS job_name FROM time_entries te LEFT JOIN jobs j ON te.job_id = j.id WHERE te.technician_id = $1`, [u.id]);
    const receipts = await all(
      `SELECT r.*, j.nickname AS job_name FROM receipts r LEFT JOIN jobs j ON r.job_id = j.id WHERE r.technician_id = $1`, [u.id]);
    const recap = buildFieldRecap(u.name, times || [], receipts || [], weekParam);
    const r = await sendEmail({
      to: u.email,
      subject: 'MB2 Core — Please confirm your hours before Monday 8 AM',
      html: fieldRecapHtml(recap)
    });
    results.push({ user: u.name, email: u.email, ...r });
  }
  return { count: results.length, results };
}

// Email #2: office/admin Monday job recap — one email to all office + admins.
async function sendOfficeRecap(weekParam) {
  const recipients = (await getOfficeAndAdmins()).map(u => u.email);
  const jobs = await fetchAllJobsForRecap();
  const recap = buildOfficeRecap(jobs, weekParam);
  const r = await sendEmail({
    to: recipients,
    subject: 'MB2 Core — Weekly Job Recap',
    html: officeRecapHtml(recap)
  });
  return { recipients: recipients.length, ...r };
}

// Email #3: hours-by-employee summary — to admins only.
async function sendHoursByEmployee(weekParam) {
  const recipients = (await getAdmins()).map(u => u.email);
  const users = await getActiveUsers();
  const times = await all('SELECT technician_id, technician_name, job_id, date, duration_minutes FROM time_entries');
  const recap = buildHoursByEmployee(users, times || [], weekParam);
  const r = await sendEmail({
    to: recipients,
    subject: 'MB2 Core — Weekly Hours by Employee',
    html: hoursByEmployeeHtml(recap)
  });
  return { recipients: recipients.length, ...r };
}

// New-job alert: emails all admins when a job is created. Fire-and-forget.
function newJobAlertHtml(job) {
  const orange = '#F26522', dark = '#1a1a2e';
  const row = (label, val) => val ? `<tr><td style="padding:6px 10px;color:#666;font-size:13px">${label}</td><td style="padding:6px 10px;font-size:14px"><strong>${String(val).replace(/[<>&]/g,'')}</strong></td></tr>` : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:560px;margin:0 auto;padding:16px">
    <div style="background:${dark};color:#fff;padding:16px 20px;border-bottom:3px solid ${orange};border-radius:8px 8px 0 0">
      <h2 style="margin:0;font-size:19px">New Job Added</h2>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-top:14px">
      ${row('Job Name', job.nickname || job.address)}
      ${row('Customer', job.customer_name)}
      ${row('Address', job.address)}
      ${row('Type', job.type)}
      ${row('Status', job.status)}
      ${row('Lead Source', job.lead_source)}
      ${row('Date Received', job.date_received)}
      ${row('Added By', job.created_by)}
    </table>
    ${job.notes && job.notes.trim() ? `<div style="margin-top:16px"><div style="color:#666;font-size:13px;margin-bottom:4px">Initial Notes</div><div style="background:#f9f9f9;border-left:3px solid ${orange};padding:10px 12px;border-radius:4px;font-size:14px;white-space:pre-wrap">${String(job.notes).replace(/[<>&]/g,'')}</div></div>` : ''}
    <p style="font-size:13px;color:#666;margin-top:18px">Log in to MB2 Core to view the full job.</p>
  </body></html>`;
}

async function sendNewJobAlert(job) {
  try {
    const recipients = (await getOfficeAndAdmins()).map(u => u.email);
    if (recipients.length === 0) return;
    await sendEmail({
      to: recipients,
      subject: `MB2 Core — New Job: ${job.nickname || job.address || 'Untitled'}`,
      html: newJobAlertHtml(job)
    });
  } catch (e) {
    console.error('[email] new-job alert failed (ignored):', e.message);
  }
}

// Admin-only endpoints to send each email on demand (for testing before/besides the schedule).
app.post('/api/emails/field-reminders', requireAuth, requireAdmin, h(async (req, res) => {
  res.json(await sendFieldReminders(req.body?.week));
}));
app.post('/api/emails/office-recap', requireAuth, requireAdmin, h(async (req, res) => {
  res.json(await sendOfficeRecap(req.body?.week));
}));
app.post('/api/emails/hours-by-employee', requireAuth, requireAdmin, h(async (req, res) => {
  res.json(await sendHoursByEmployee(req.body?.week));
}));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'Backend is running' });
});

// Weekly email schedule (node-cron). Times are America/New_York (ET).
//   #1 Field reminders  -> Sunday 7:00 AM ET
//   #2 Office recap      -> Monday 8:00 AM ET
//   #3 Hours by employee -> Monday 8:00 AM ET
function scheduleWeeklyEmails() {
  let cron;
  try { cron = require('node-cron'); }
  catch (e) { console.warn('[cron] node-cron not installed — weekly emails will NOT auto-send.'); return; }

  const TZ = 'America/New_York';
  const safe = (label, fn) => async () => {
    try { const r = await fn(); console.log(`[cron] ${label} sent:`, JSON.stringify(r)); }
    catch (e) { console.error(`[cron] ${label} failed:`, e.message); }
  };

  // Sunday 7:00 AM ET
  cron.schedule('0 7 * * 0', safe('field-reminders', () => sendFieldReminders()), { timezone: TZ });
  // Monday 8:00 AM ET
  cron.schedule('0 8 * * 1', safe('office-recap', () => sendOfficeRecap()), { timezone: TZ });
  cron.schedule('0 8 * * 1', safe('hours-by-employee', () => sendHoursByEmployee()), { timezone: TZ });

  console.log('[cron] Weekly email schedule armed (Sun 7am + Mon 8am ET).');

  // Every day (incl. Sunday) 5:00 PM ET: one text per person with tomorrow's work orders.
  cron.schedule('0 17 * * *', safe('work-order-texts', () => workOrderJobs.runEveningTexts(workOrderJobs.tomorrowET())), { timezone: TZ });
  console.log('[cron] Work order texts armed (daily 5pm ET).');
}

// Start server after the schema is ready
initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`MB2 Core backend running on port ${PORT}`);
    });
    scheduleWeeklyEmails();
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('Closing database pool...');
  process.exit(0);
});
