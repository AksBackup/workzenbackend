const express = require('express');
const pool = require('../db');
const { verifyFirebaseToken, requireAdminOnly: requireAdmin } = require('../middleware/verifyFirebaseToken');
const asyncHandler = require('../utils/asyncHandler');
const { computeAndRecordOvertime } = require('../utils/overtime');

const router = express.Router();
router.use(verifyFirebaseToken);
router.use(requireAdmin);

/**
 * Import from Device (migration flow): a customer who used other software
 * moves to this app and brings everything their terminal still holds -
 * users AND punch history - in one go.
 *
 * Flow (the Flutter screen drives it):
 *   1. POST /device-import/batches            -> opens a batch, returns its id
 *   2. POST /device-import/check-users        -> which device user IDs already exist as employees
 *   3. POST /device-import/users              -> create / update / skip, per row (user's choice)
 *   4. POST /device-import/punches (repeated) -> <= 2000 punches per call, deduplicated
 *   5. POST /device-import/batches/:id/finish -> closes the batch
 *   6. POST /device-import/batches/:id/revert -> undo everything the batch did
 *
 * Punches land in the SAME tables a live device pull uses (raw_punches +
 * punch_events + attendance, plus overtime), so every existing report
 * (daily, monthly, payroll, ...) computes from them with no special case.
 *
 * Schema: the three tables this touches get an `import_batch_id` column and
 * employees get `profile_incomplete`. They are added lazily and idempotently
 * on first use (ensureSchema), so no manual migration has to be run first.
 */

let schemaReady = null;
async function colExists(table, column) {
    const [r] = await pool.query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1',
        [table, column]);
    return r.length > 0;
}
async function addCol(table, column, ddl) {
    if (!(await colExists(table, column))) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
function ensureSchema() {
    if (!schemaReady) {
        schemaReady = (async () => {
            await pool.query(`CREATE TABLE IF NOT EXISTS import_batches (
                id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                company_id BIGINT UNSIGNED NOT NULL,
                device_id BIGINT UNSIGNED NULL,
                source_label VARCHAR(150) NULL,
                status ENUM('open','done','reverted') NOT NULL DEFAULT 'open',
                users_created INT NOT NULL DEFAULT 0,
                users_updated INT NOT NULL DEFAULT 0,
                punches_inserted INT NOT NULL DEFAULT 0,
                punches_duplicate INT NOT NULL DEFAULT 0,
                punches_unmatched INT NOT NULL DEFAULT 0,
                meta JSON NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                reverted_at DATETIME NULL,
                KEY idx_ib_company (company_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            await addCol('employees', 'import_batch_id', 'BIGINT UNSIGNED NULL');
            await addCol('employees', 'profile_incomplete', 'TINYINT(1) NOT NULL DEFAULT 0');
            await addCol('raw_punches', 'import_batch_id', 'BIGINT UNSIGNED NULL');
            await addCol('punch_events', 'import_batch_id', 'BIGINT UNSIGNED NULL');
        })().catch((e) => { schemaReady = null; throw e; });
    }
    return schemaReady;
}

// "007" and "7" are the same device user (matches routes/employees.js device-sync).
function normCode(c) {
    const s = String(c == null ? '' : c).trim();
    return /^[0-9]+$/.test(s) ? String(Number(s)) : s.toLowerCase();
}
async function employeeMap(companyId) {
    const [rows] = await pool.query('SELECT id, emp_code, name, card_no FROM employees WHERE company_id = ?', [companyId]);
    const m = new Map();
    for (const e of rows) m.set(normCode(e.emp_code), e);
    return m;
}
async function ownBatch(req, id) {
    const [r] = await pool.query('SELECT * FROM import_batches WHERE id = ? AND company_id = ?', [id, req.user.companyId]);
    return r[0] || null;
}
const pad = (n) => String(n).padStart(2, '0');
// Device timestamps are local wall-clock strings. Take them as text; never round-trip via Date (timezone shifts).
function parseTs(ts) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(ts || ''));
    if (!m) return null;
    return { date: `${m[1]}-${m[2]}-${m[3]}`, dt: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}` };
}
const VERIFY = { 0: 'password', 1: 'fingerprint', 2: 'card', 15: 'face' };
const VERIFY_OK = new Set(['password', 'fingerprint', 'card', 'face', 'manual', 'mobile', 'unknown']);
function verifyLabel(v) {
    if (v == null) return 'unknown';
    if (typeof v === 'number') return VERIFY[v] || 'unknown';
    const s = String(v).toLowerCase();
    if (/^\d+$/.test(s)) return VERIFY[Number(s)] || 'unknown';
    return VERIFY_OK.has(s) ? s : 'unknown';
}

// GET /device-import/batches
router.get('/batches', asyncHandler(async (req, res) => {
    await ensureSchema();
    const [rows] = await pool.query(
        'SELECT id, device_id, source_label, status, users_created, users_updated, punches_inserted, punches_duplicate, punches_unmatched, created_at, reverted_at FROM import_batches WHERE company_id = ? ORDER BY id DESC LIMIT 50',
        [req.user.companyId]);
    res.json(rows);
}));

// POST /device-import/batches  { device_id?, source_label }
router.post('/batches', asyncHandler(async (req, res) => {
    await ensureSchema();
    const { device_id, source_label } = req.body || {};
    const [r] = await pool.query(
        'INSERT INTO import_batches (company_id, device_id, source_label) VALUES (?, ?, ?)',
        [req.user.companyId, device_id || null, source_label ? String(source_label).slice(0, 150) : null]);
    res.status(201).json({ batch_id: r.insertId });
}));

// POST /device-import/check-users  { user_ids: [..] } -> { existing: { "<user_id>": {id,name} } }
router.post('/check-users', asyncHandler(async (req, res) => {
    await ensureSchema();
    const ids = Array.isArray(req.body && req.body.user_ids) ? req.body.user_ids : null;
    if (!ids) return res.status(400).json({ error: 'user_ids (array) required' });
    const emps = await employeeMap(req.user.companyId);
    const existing = {};
    for (const id of ids) {
        const e = emps.get(normCode(id));
        if (e) existing[String(id)] = { id: e.id, name: e.name };
    }
    res.json({ existing });
}));

/**
 * POST /device-import/users
 * { batch_id, rows: [{ user_id, name, card_no?, device_password?, action: 'create'|'update'|'skip' }] }
 * New employees are created active, with profile_incomplete = 1 (no salary/department/shift yet).
 * 'update' changes name and card only; the previous values are kept in the batch so revert can restore them.
 */
router.post('/users', asyncHandler(async (req, res) => {
    await ensureSchema();
    const { batch_id, rows } = req.body || {};
    const batch = await ownBatch(req, batch_id);
    if (!batch) return res.status(404).json({ error: 'Import batch not found' });
    if (batch.status === 'reverted') return res.status(409).json({ error: 'This batch was already reverted' });
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'rows must be a non-empty array' });
    if (rows.length > 2000) return res.status(400).json({ error: 'At most 2000 users per call' });

    const companyId = req.user.companyId;
    const emps = await employeeMap(companyId);
    let created = 0, updated = 0, skipped = 0;
    const errors = [];
    const previous = [];

    for (const r of rows) {
        const code = String(r.user_id == null ? '' : r.user_id).trim();
        const action = r.action || 'create';
        if (!code) { errors.push({ user_id: code, error: 'empty user id' }); continue; }
        if (action === 'skip') { skipped++; continue; }
        const name = String(r.name || '').trim() || `Employee ${code}`;
        const card = r.card_no != null && String(r.card_no).trim() !== '' && String(r.card_no) !== '0' ? String(r.card_no).trim().slice(0, 30) : null;
        try {
            const ex = emps.get(normCode(code));
            if (ex && action === 'update') {
                previous.push({ id: ex.id, name: ex.name, card_no: ex.card_no == null ? null : ex.card_no });
                await pool.query('UPDATE employees SET name = ?, card_no = COALESCE(?, card_no) WHERE id = ? AND company_id = ?',
                    [name.slice(0, 100), card, ex.id, companyId]);
                updated++;
            } else if (ex) {
                skipped++; // asked to create but it exists: never create a second one
            } else {
                const [ins] = await pool.query(
                    `INSERT INTO employees (company_id, emp_code, name, status, profile_incomplete, import_batch_id)
                     VALUES (?, ?, ?, 'active', 1, ?)`,
                    [companyId, code.slice(0, 20), name.slice(0, 100), batch.id]);
                if (card) await pool.query('UPDATE employees SET card_no = ? WHERE id = ?', [card, ins.insertId]).catch(() => {});
                emps.set(normCode(code), { id: ins.insertId, emp_code: code, name, card_no: card });
                created++;
            }
        } catch (err) {
            errors.push({ user_id: code, error: err.message });
        }
    }

    if (previous.length) {
        const meta = batch.meta ? (typeof batch.meta === 'string' ? JSON.parse(batch.meta) : batch.meta) : {};
        meta.previous_employees = [...(meta.previous_employees || []), ...previous];
        await pool.query('UPDATE import_batches SET meta = ? WHERE id = ?', [JSON.stringify(meta), batch.id]);
    }
    await pool.query('UPDATE import_batches SET users_created = users_created + ?, users_updated = users_updated + ? WHERE id = ?',
        [created, updated, batch.id]);
    res.json({ created, updated, skipped, failed: errors.length, errors });
}));

async function rederiveDay(companyId, employeeId, date, deviceId, verifyMode) {
    const [ev] = await pool.query(
        'SELECT id, punch_time FROM punch_events WHERE company_id = ? AND employee_id = ? AND date = ? ORDER BY punch_time ASC, id ASC',
        [companyId, employeeId, date]);
    if (ev.length === 0) {
        await pool.query('DELETE FROM attendance WHERE company_id = ? AND employee_id = ? AND date = ?', [companyId, employeeId, date]);
        return null;
    }
    // Same labelling rule as attendance.js: IN, OUT, IN, OUT ... by time order.
    const ins = ev.filter((_, i) => i % 2 === 0).map((e) => e.id);
    const outs = ev.filter((_, i) => i % 2 === 1).map((e) => e.id);
    if (ins.length) await pool.query(`UPDATE punch_events SET punch_type = 'in' WHERE id IN (${ins.map(() => '?').join(',')})`, ins);
    if (outs.length) await pool.query(`UPDATE punch_events SET punch_type = 'out' WHERE id IN (${outs.map(() => '?').join(',')})`, outs);
    const checkIn = ev[0].punch_time;
    const checkOut = ev.length > 1 ? ev[ev.length - 1].punch_time : null;
    await pool.query(
        `INSERT INTO attendance (company_id, employee_id, date, check_in, check_out, source, device_id, verify_mode, synced_from_local)
         VALUES (?, ?, ?, ?, ?, 'scanner', ?, ?, TRUE)
         ON DUPLICATE KEY UPDATE check_in = VALUES(check_in), check_out = VALUES(check_out)`,
        [companyId, employeeId, date, checkIn, checkOut, deviceId || null, verifyMode || 'unknown']);
    return checkOut;
}

/**
 * Core punch import, shared by POST /punches (punches the app read from a device / file) and
 * POST /punches-from-raw (punches a cloud device already pushed into raw_punches).
 * items: [{ code, ts: 'YYYY-MM-DD HH:mm:ss', verify, inout }]
 * A punch is a duplicate when the same employee already has a punch at that exact second (from ANY source).
 * Overtime is NOT calculated here - the client calls POST /batches/:id/overtime afterwards so it can show real progress.
 */
async function importPunchList(companyId, batch, devId, items, emps) {
    const stats = { inserted: 0, duplicates: 0, unmatched: 0, invalid: 0, days_recomputed: 0, unmatched_ids: [] };
    const unmatchedIds = new Set();
    const good = [];
    const minOk = '2000-01-01 00:00:00';
    const maxOk = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    for (const p of items) {
        const t = parseTs(p.ts);
        const code = String(p.code == null ? '' : p.code).trim();
        // a device whose clock was reset (e.g. 1970) must not create attendance
        if (!t || !code || t.dt < minOk || t.dt > maxOk) { stats.invalid++; continue; }
        const e = emps.get(normCode(code));
        if (!e) { stats.unmatched++; unmatchedIds.add(code); continue; }
        good.push({ empId: e.id, code, date: t.date, dt: t.dt, verify: verifyLabel(p.verify), inout: p.inout ?? null,
            rawVerify: (p.verify !== null && p.verify !== undefined && /^\d+$/.test(String(p.verify))) ? Number(p.verify) : null });
    }

    const byEmp = new Map();
    for (const it of good) {
        if (!byEmp.has(it.empId)) byEmp.set(it.empId, []);
        byEmp.get(it.empId).push(it);
    }
    const fresh = [];
    for (const [empId, list] of byEmp) {
        const times = [...new Set(list.map((x) => x.dt))];
        const [ex] = await pool.query(
            `SELECT DATE_FORMAT(punch_time, '%Y-%m-%d %H:%i:%s') AS t FROM punch_events WHERE company_id = ? AND employee_id = ? AND punch_time IN (${times.map(() => '?').join(',')})`,
            [companyId, empId, ...times]);
        const seen = new Set(ex.map((r) => r.t));
        for (const it of list) {
            if (seen.has(it.dt)) { stats.duplicates++; continue; }
            seen.add(it.dt);
            fresh.push(it);
        }
    }

    const CHUNK = 500;
    for (let i = 0; i < fresh.length; i += CHUNK) {
        const part = fresh.slice(i, i + CHUNK);
        // raw_punches may already hold these (cloud devices push there first) - never insert a second copy,
        // just link the existing row to its employee.
        const codes = [...new Set(part.map((x) => x.code))];
        const lo = part.reduce((m, x) => (x.dt < m ? x.dt : m), part[0].dt);
        const hi = part.reduce((m, x) => (x.dt > m ? x.dt : m), part[0].dt);
        const [rawEx] = await pool.query(
            `SELECT device_user_id AS c, DATE_FORMAT(punch_time, '%Y-%m-%d %H:%i:%s') AS t FROM raw_punches
              WHERE company_id = ? AND device_id <=> ? AND device_user_id IN (${codes.map(() => '?').join(',')}) AND punch_time BETWEEN ? AND ?`,
            [companyId, devId, ...codes, lo, hi]);
        const rawSeen = new Set(rawEx.map((r) => `${r.c}|${r.t}`));
        const rawNew = part.filter((x) => !rawSeen.has(`${x.code}|${x.dt}`));
        if (rawNew.length) {
            await pool.query(
                `INSERT INTO raw_punches (company_id, device_id, device_user_id, employee_id, punch_time, verify_mode, in_out_mode, import_batch_id) VALUES ${rawNew.map(() => '(?,?,?,?,?,?,?,?)').join(',')}`,
                rawNew.flatMap((x) => [companyId, devId, x.code, x.empId, x.dt, x.rawVerify, x.inout, batch.id]));
        }
        const linked = new Map(part.map((x) => [x.code, x.empId]));
        for (const [code, empId] of linked) {
            await pool.query('UPDATE raw_punches SET employee_id = ? WHERE company_id = ? AND device_user_id = ? AND employee_id IS NULL',
                [empId, companyId, code]);
        }
        await pool.query(
            `INSERT INTO punch_events (company_id, employee_id, date, punch_time, punch_type, source, device_id, verify_mode, import_batch_id) VALUES ${part.map(() => "(?,?,?,?,'in','scanner',?,?,?)").join(',')}`,
            part.flatMap((x) => [companyId, x.empId, x.date, x.dt, devId, x.verify, batch.id]));
    }

    const days = new Map();
    for (const it of fresh) days.set(`${it.empId}|${it.date}`, { empId: it.empId, date: it.date, verify: it.verify });
    for (const d of days.values()) await rederiveDay(companyId, d.empId, d.date, devId, d.verify);

    stats.inserted = fresh.length;
    stats.days_recomputed = days.size;
    stats.unmatched_ids = [...unmatchedIds].slice(0, 50);
    await pool.query(
        'UPDATE import_batches SET punches_inserted = punches_inserted + ?, punches_duplicate = punches_duplicate + ?, punches_unmatched = punches_unmatched + ? WHERE id = ?',
        [stats.inserted, stats.duplicates, stats.unmatched, batch.id]);
    return stats;
}

async function openBatch(req, res) {
    const batch = await ownBatch(req, (req.body || {}).batch_id || req.params.id);
    if (!batch) { res.status(404).json({ error: 'Import batch not found' }); return null; }
    if (batch.status === 'reverted') { res.status(409).json({ error: 'This batch was already reverted' }); return null; }
    return batch;
}

/**
 * POST /device-import/punches
 * { batch_id, device_id, punches: [{ user_id, timestamp: 'YYYY-MM-DD HH:mm:ss', verify_mode?, in_out_mode? }] }  <= 2000 per call
 */
router.post('/punches', asyncHandler(async (req, res) => {
    await ensureSchema();
    const batch = await openBatch(req, res); if (!batch) return;
    const { device_id, punches } = req.body || {};
    if (!Array.isArray(punches) || punches.length === 0) return res.status(400).json({ error: 'punches must be a non-empty array' });
    if (punches.length > 2000) return res.status(400).json({ error: 'At most 2000 punches per call' });
    const emps = await employeeMap(req.user.companyId);
    const stats = await importPunchList(req.user.companyId, batch, device_id || batch.device_id || null, punches.map((p) => ({
        code: p && p.user_id, ts: p && p.timestamp, verify: p && p.verify_mode, inout: p && p.in_out_mode,
    })), emps);
    res.status(201).json(stats);
}));

/**
 * GET /device-import/raw-summary?device_id=&from=&to=
 * What a cloud (ADMS) device has already pushed to this server: per device user id, how many punches and the
 * first/last date, and how many are not linked to an employee yet (their user was not in the app when they arrived).
 */
router.get('/raw-summary', asyncHandler(async (req, res) => {
    await ensureSchema();
    const { device_id, from, to } = req.query;
    if (!device_id) return res.status(400).json({ error: 'device_id required' });
    const params = [req.user.companyId, device_id];
    let where = 'company_id = ? AND device_id = ?';
    if (from) { where += ' AND punch_time >= ?'; params.push(`${String(from).slice(0, 10)} 00:00:00`); }
    if (to) { where += ' AND punch_time <= ?'; params.push(`${String(to).slice(0, 10)} 23:59:59`); }
    const [rows] = await pool.query(
        `SELECT device_user_id AS user_id, COUNT(*) AS cnt, SUM(employee_id IS NULL) AS unlinked,
                DATE_FORMAT(MIN(punch_time), '%Y-%m-%d %H:%i:%s') AS first_t, DATE_FORMAT(MAX(punch_time), '%Y-%m-%d %H:%i:%s') AS last_t
           FROM raw_punches WHERE ${where} GROUP BY device_user_id`, params);
    res.json({
        total: rows.reduce((a, r) => a + Number(r.cnt), 0),
        unlinked: rows.reduce((a, r) => a + Number(r.unlinked || 0), 0),
        per_user: rows.map((r) => ({ user_id: r.user_id, count: Number(r.cnt), unlinked: Number(r.unlinked || 0), first: r.first_t, last: r.last_t })),
    });
}));

/**
 * POST /device-import/punches-from-raw
 * { batch_id, device_id, from?, to?, after_id? }  -> processes the next <= 1500 stored raw punches of that device
 * (ordered by id) and returns { ...stats, last_id, done }. The client repeats with after_id = last_id until done.
 * This builds attendance for punches that arrived before their employee existed.
 */
router.post('/punches-from-raw', asyncHandler(async (req, res) => {
    await ensureSchema();
    const batch = await openBatch(req, res); if (!batch) return;
    const { device_id, from, to, after_id } = req.body || {};
    if (!device_id) return res.status(400).json({ error: 'device_id required' });
    const params = [req.user.companyId, device_id, Number(after_id) || 0];
    let where = 'company_id = ? AND device_id = ? AND id > ?';
    if (from) { where += ' AND punch_time >= ?'; params.push(`${String(from).slice(0, 10)} 00:00:00`); }
    if (to) { where += ' AND punch_time <= ?'; params.push(`${String(to).slice(0, 10)} 23:59:59`); }
    const LIMIT = 1500;
    const [rows] = await pool.query(
        `SELECT id, device_user_id, DATE_FORMAT(punch_time, '%Y-%m-%d %H:%i:%s') AS t, verify_mode, in_out_mode
           FROM raw_punches WHERE ${where} ORDER BY id ASC LIMIT ${LIMIT}`, params);
    if (rows.length === 0) return res.json({ inserted: 0, duplicates: 0, unmatched: 0, invalid: 0, days_recomputed: 0, unmatched_ids: [], last_id: Number(after_id) || 0, done: true });
    const emps = await employeeMap(req.user.companyId);
    const stats = await importPunchList(req.user.companyId, batch, device_id, rows.map((r) => ({
        code: r.device_user_id, ts: r.t, verify: r.verify_mode, inout: r.in_out_mode,
    })), emps);
    res.json({ ...stats, last_id: rows[rows.length - 1].id, done: rows.length < LIMIT });
}));

/**
 * POST /device-import/batches/:id/overtime  { offset?, limit? }
 * Overtime for every employee-day this batch touched, in slices so the app can show a real progress bar.
 */
router.post('/batches/:id/overtime', asyncHandler(async (req, res) => {
    await ensureSchema();
    const b = await ownBatch(req, req.params.id);
    if (!b) return res.status(404).json({ error: 'Import batch not found' });
    const offset = Math.max(0, Number((req.body || {}).offset) || 0);
    const limit = Math.min(500, Math.max(1, Number((req.body || {}).limit) || 200));
    const companyId = req.user.companyId;
    const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM (SELECT DISTINCT employee_id, date FROM punch_events WHERE company_id = ? AND import_batch_id = ?) x', [companyId, b.id]);
    const [days] = await pool.query(
        `SELECT DISTINCT employee_id, DATE_FORMAT(date, '%Y-%m-%d') AS d FROM punch_events WHERE company_id = ? AND import_batch_id = ?
          ORDER BY employee_id, d LIMIT ? OFFSET ?`, [companyId, b.id, limit, offset]);
    for (const day of days) {
        const [[att]] = await pool.query(
            "SELECT DATE_FORMAT(check_out, '%Y-%m-%d %H:%i:%s') AS co FROM attendance WHERE company_id = ? AND employee_id = ? AND date = ?",
            [companyId, day.employee_id, day.d]);
        if (att && att.co) {
            await computeAndRecordOvertime(companyId, day.employee_id, day.d, att.co).catch((e) => console.error('Overtime (import) failed:', e.message));
        }
    }
    const processed = offset + days.length;
    res.json({ processed, total: Number(total), done: processed >= Number(total) || days.length === 0 });
}));

/**
 * POST /device-import/biometrics   (only when the admin ticked fingerprints and/or faces)
 * { items: [{ user_id, fingers?: [{index, data}], face?: '<base64>' }] }
 * Fingerprint templates go to employee_fingerprints (what Employee Details already reads); face templates to
 * employee_faces. Both only for employees that exist. Never touches punches or attendance.
 */
router.post('/biometrics', asyncHandler(async (req, res) => {
    await ensureSchema();
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ error: 'items (array) required' });
    if (items.length > 200) return res.status(400).json({ error: 'At most 200 users per call' });
    await pool.query(`CREATE TABLE IF NOT EXISTS employee_fingerprints (
        employee_id BIGINT UNSIGNED NOT NULL, finger_index TINYINT NOT NULL, template MEDIUMTEXT NOT NULL,
        PRIMARY KEY (employee_id, finger_index)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`CREATE TABLE IF NOT EXISTS employee_faces (
        employee_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, template MEDIUMTEXT NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const emps = await employeeMap(req.user.companyId);
    let fingers = 0, faces = 0, unknown = 0;
    for (const it of items) {
        const e = emps.get(normCode(it && it.user_id));
        if (!e) { unknown++; continue; }
        for (const f of Array.isArray(it.fingers) ? it.fingers : []) {
            const idx = Number(f && f.index);
            const data = f && f.data != null ? String(f.data) : '';
            if (!Number.isInteger(idx) || idx < 0 || idx > 9 || !data) continue;
            await pool.query('INSERT INTO employee_fingerprints (employee_id, finger_index, template) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE template = VALUES(template)', [e.id, idx, data]);
            fingers++;
        }
        if (it.face) {
            await pool.query('INSERT INTO employee_faces (employee_id, template) VALUES (?, ?) ON DUPLICATE KEY UPDATE template = VALUES(template)', [e.id, String(it.face)]);
            faces++;
        }
    }
    res.json({ fingers, faces, unknown });
}));

// POST /device-import/batches/:id/finish
router.post('/batches/:id/finish', asyncHandler(async (req, res) => {
    await ensureSchema();
    const b = await ownBatch(req, req.params.id);
    if (!b) return res.status(404).json({ error: 'Import batch not found' });
    if (b.status === 'open') await pool.query("UPDATE import_batches SET status = 'done' WHERE id = ?", [b.id]);
    res.json({ message: 'Batch closed' });
}));

/**
 * POST /device-import/batches/:id/revert
 * Removes every punch this batch added, re-derives attendance for the days it touched, restores names/cards of
 * employees it only updated, and deletes employees it created (only those that still have no other data).
 */
router.post('/batches/:id/revert', asyncHandler(async (req, res) => {
    await ensureSchema();
    const b = await ownBatch(req, req.params.id);
    if (!b) return res.status(404).json({ error: 'Import batch not found' });
    if (b.status === 'reverted') return res.status(409).json({ error: 'Already reverted' });
    const companyId = req.user.companyId;

    const [days] = await pool.query(
        'SELECT DISTINCT employee_id, date FROM punch_events WHERE company_id = ? AND import_batch_id = ?', [companyId, b.id]);
    await pool.query('DELETE FROM raw_punches WHERE company_id = ? AND import_batch_id = ?', [companyId, b.id]);
    await pool.query('DELETE FROM punch_events WHERE company_id = ? AND import_batch_id = ?', [companyId, b.id]);
    for (const d of days) {
        const date = d.date instanceof Date ? `${d.date.getFullYear()}-${pad(d.date.getMonth() + 1)}-${pad(d.date.getDate())}` : String(d.date).slice(0, 10);
        await rederiveDay(companyId, d.employee_id, date, b.device_id, 'unknown');
    }

    const meta = b.meta ? (typeof b.meta === 'string' ? JSON.parse(b.meta) : b.meta) : {};
    for (const p of meta.previous_employees || []) {
        await pool.query('UPDATE employees SET name = ?, card_no = ? WHERE id = ? AND company_id = ?', [p.name, p.card_no, p.id, companyId]).catch(() => {});
    }
    const [created] = await pool.query('SELECT id FROM employees WHERE company_id = ? AND import_batch_id = ?', [companyId, b.id]);
    let removedEmployees = 0, keptEmployees = 0;
    for (const e of created) {
        const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM attendance WHERE employee_id = ?', [e.id]);
        if (n > 0) { keptEmployees++; continue; } // someone recorded real data for them since - never delete that
        await pool.query('DELETE FROM employees WHERE id = ? AND company_id = ?', [e.id, companyId]);
        removedEmployees++;
    }
    await pool.query("UPDATE import_batches SET status = 'reverted', reverted_at = NOW() WHERE id = ?", [b.id]);
    res.json({ message: 'Import reverted', punch_days_recomputed: days.length, employees_removed: removedEmployees, employees_kept: keptEmployees });
}));

module.exports = router;
