const express = require('express');
const admin = require('firebase-admin');
const pool = require('../db');
const { verifyFirebaseToken, requireAdmin, isStaff } = require('../middleware/verifyFirebaseToken');
const asyncHandler = require('../utils/asyncHandler');
const { loadWeeklyOffIndex, effectiveOffDaysBitmask, isAltSaturdayOff, loadShiftPolicyOffIndex, loadShiftPolicyIndex } = require('../utils/attendanceRules');
const { basisKeyFor, isOfficePolicyEmployee, officePolicyShiftFor } = require('../utils/officePolicyBasis');
const { resolveEmployeeOffDays } = require('../utils/dayClassifier');
const { loadRosterOffIndex } = require('../utils/dayShift');
const { computeMonthlyPaidUsage } = require('../utils/leaveQuota');
const { loadLeaveIndex } = require('../utils/leaveIndex');
// The reports' own day classifier (office-time-policy hours rules, roster, holiday groups, leave) - see monthly-summary below.
const reportsRoutes = require('./reports');

const router = express.Router();
router.use(verifyFirebaseToken);
// POST /employees/:id/push-to-devices (routes/employeePush.js) - only that one path, so mounting it here is safe.
router.use(require('./employeePush'));

// ---- No-shift employees (migration_049) -----------------------------------
// work_mode 'shift' (default, every existing employee): the employee works to a shift.
// work_mode 'office_policy': no shift; the Office Time Policy named by office_time_policy_id applies.
const WORK_MODES = ['shift', 'office_policy'];
async function hasWorkModeColumns() {
    return require('../utils/columnCache').hasColumn('employees', 'work_mode');
}
async function validateOfficePolicy(companyId, policyId) {
    if (policyId === undefined || policyId === null || policyId === '') {
        return 'Pick an Office Time Policy for an employee with no shift (or choose Shift and pick a shift instead).';
    }
    const [rows] = await pool.query('SELECT id, policy_name, check_in_time, check_out_time FROM office_time_policies WHERE id = ? AND company_id = ?', [policyId, companyId]);
    if (!rows.length) return 'The selected Office Time Policy does not exist. Pick one from Settings > Office Time.';
    // The policy is authoritative for a no-shift employee, so it must define the working hours.
    if (!rows[0].check_in_time || !rows[0].check_out_time) {
        return `The policy "${rows[0].policy_name}" has no Check-In / Check-Out time. Set both times on it in Settings > Office Time first.`;
    }
    return null;
}


// ---- Multi-shift (migration_044) ------------------------------------------
// An employee can work in several shifts. employee_shifts holds the full list;
// employees.shift_id always mirrors the FIRST one (primary) so every screen that
// only understands a single shift keeps working.
function normaliseShiftIds(body) {
    let ids = body.shift_ids;
    if (ids === undefined) return null; // not sent -> leave as is
    if (!Array.isArray(ids)) ids = [];
    const seen = new Set();
    return ids.map(Number).filter((n) => Number.isInteger(n) && n > 0 && !seen.has(n) && seen.add(n));
}
async function saveEmployeeShifts(db, companyId, employeeId, shiftIds) {
    try {
        await db.query('DELETE FROM employee_shifts WHERE employee_id = ? AND company_id = ?', [employeeId, companyId]);
        for (let i = 0; i < shiftIds.length; i++) {
            await db.query('INSERT INTO employee_shifts (employee_id, shift_id, company_id, sort_order) VALUES (?, ?, ?, ?)',
                [employeeId, shiftIds[i], companyId, i]);
        }
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE') throw err; // migration_044 not run - single shift only
    }
    await db.query('UPDATE employees SET shift_id = ? WHERE id = ? AND company_id = ?',
        [shiftIds.length ? shiftIds[0] : null, employeeId, companyId]);
}
async function attachShiftIds(rows, companyId) {
    if (!rows.length) return rows;
    let links = [];
    try {
        [links] = await pool.query('SELECT employee_id, shift_id FROM employee_shifts WHERE company_id = ? ORDER BY sort_order, shift_id', [companyId]);
    } catch (err) { if (err.code !== 'ER_NO_SUCH_TABLE') throw err; }
    const byEmp = new Map();
    for (const l of links) { if (!byEmp.has(l.employee_id)) byEmp.set(l.employee_id, []); byEmp.get(l.employee_id).push(l.shift_id); }
    return rows.map((r) => ({ ...r, shift_ids: byEmp.get(r.id) || (r.shift_id != null ? [r.shift_id] : []) }));
}

// Admin: all employees in their company. Employee: only their own record.
// ---- Geofence zone assignment (migration_047) -----------------------------
// Returns an error string when `zoneId` is not a zone of this company, else null.
async function validateGeofenceZone(companyId, zoneId) {
    if (zoneId === undefined || zoneId === null || zoneId === '') return null;
    const [rows] = await pool.query('SELECT id FROM geofence_zones WHERE id = ? AND company_id = ?', [zoneId, companyId]);
    return rows.length ? null : 'The selected geofence location does not exist. Pick one from Set Geo Location.';
}

// Next free numeric Emp Code. Starts at (employee count + 1) like before but SKIPS codes already
// taken - the old `COUNT(*) + 1` handed out a duplicate (-> database error on Add Employee) as soon
// as any employee had been deleted or a code had been typed in by hand.
async function nextEmpCode(conn, companyId) {
    const [rows] = await conn.query('SELECT emp_code FROM employees WHERE company_id = ?', [companyId]);
    const used = new Set(rows.map((r) => String(r.emp_code).trim()));
    let n = rows.length + 1;
    while (used.has(String(n))) n++;
    return String(n);
}

router.get('/', asyncHandler(async (req, res) => {
    if (isStaff(req.user)) {
        const [rows] = await pool.query('SELECT * FROM employees WHERE company_id = ?', [req.user.companyId]);
        return res.json(await attachShiftIds(rows, req.user.companyId));
    }
    const [rows] = await pool.query(
        'SELECT * FROM employees WHERE company_id = ? AND firebase_uid = ?',
        [req.user.companyId, req.user.uid]
    );
    return res.json(await attachShiftIds(rows, req.user.companyId));
}));

/**
 * GET /employees/diagnose/:code   (admin)
 * Checks, in one call, every condition that makes an employee "not fetch from the
 * device / not push to the device / not appear in payroll". Built for the
 * "emp id 9999" report: run it with the code and read the `problems` list.
 */
router.get('/diagnose/:code', requireAdmin, asyncHandler(async (req, res) => {
    const code = String(req.params.code || '').trim();
    const companyId = req.user.companyId;
    const problems = [];
    const [rows] = await pool.query(
        'SELECT id, emp_code, name, status, salary, doj, shift_id FROM employees WHERE company_id = ? AND TRIM(emp_code) = ?',
        [companyId, code]);
    if (rows.length === 0) problems.push('No employee has this emp_code in this company (the device punch/push cannot match anyone).');
    if (rows.length > 1) problems.push('More than one employee has this emp_code - matching is ambiguous.');
    const emp = rows[0] || null;
    if (emp) {
        if (String(emp.status || '').toLowerCase() !== 'active') problems.push(`Status is "${emp.status}" - payroll only includes "active" employees.`);
        if (emp.doj && new Date(emp.doj) > new Date()) problems.push('Date of joining is in the future - payroll skips months before joining.');
        if (!emp.salary || Number(emp.salary) <= 0) problems.push('Base salary is empty/0 - payroll will compute 0.');
    }
    // Same code stored with different spacing / leading zeros (device sends exact digits).
    const [alike] = await pool.query(
        "SELECT id, emp_code FROM employees WHERE company_id = ? AND TRIM(emp_code) <> ? AND CAST(TRIM(emp_code) AS UNSIGNED) = CAST(? AS UNSIGNED)",
        [companyId, code, code]);
    if (alike.length) problems.push(`Look-alike codes exist (${alike.map((a) => `"${a.emp_code}"`).join(', ')}) - device matching is exact, so "0${code}" and "${code}" are different IDs.`);
    let deviceUsers = [], punches = 0, attendance = 0;
    try {
        [deviceUsers] = await pool.query(
            'SELECT d.id AS device_id, d.name AS device_name, u.pin, u.name FROM device_cloud_users u JOIN devices d ON d.id = u.device_id WHERE u.company_id = ? AND u.pin = ?', [companyId, code]);
    } catch (_) {}
    try {
        const [[p]] = await pool.query('SELECT COUNT(*) AS c FROM raw_punches WHERE company_id = ? AND device_user_id = ?', [companyId, code]);
        punches = p.c;
    } catch (_) {}
    if (emp) {
        try {
            const [[a]] = await pool.query('SELECT COUNT(*) AS c FROM attendance WHERE company_id = ? AND employee_id = ?', [companyId, emp.id]);
            attendance = a.c;
        } catch (_) {}
        if (punches > 0 && attendance === 0) problems.push('Raw punches exist but no attendance rows were created for this employee.');
    }
    if (!/^[0-9]{1,9}$/.test(code)) problems.push('Code is not numeric (device User ID must be digits only).');
    return res.json({ emp_code: code, employee: emp, device_users: deviceUsers, raw_punch_count: punches, attendance_rows: attendance, problems });
}));

/**
 * POST /employees
 * Called after a successful biometric enrollment (or manual add).
 * Auto-generates emp_code and stores the employee record.
 *
 * Login is opt-in, per employee, provisioned separately via
 * POST /employees/:id/login below - creating an employee here does
 * NOT create a login. (An earlier pass removed automatic per-employee
 * Firebase account creation on the theory that this app was
 * admin-only; that theory didn't hold - routes/mobilePunch.js and
 * routes/fieldTracking.js both require an employee's own
 * role:'employee' login to let them self-submit their own punches/
 * pings from a phone, which is the entire mechanism a mobile app needs.
 * migration_018 restores it as an explicit admin action instead of an
 * automatic one, since not every employee needs mobile access.)
 */
router.post('/', requireAdmin, asyncHandler(async (req, res) => {
    const { name, designation, department, department_id, designation_id, shift_id, doj, dob, salary, biometric_template_id, photo_url, emp_code, category_id, remote_location_enabled, branch_id,
        phone, personal_email, office_email, address, id_proof_type, id_proof_number, bank_account_holder, bank_account_no, bank_ifsc, bank_name, assigned_device_id,
        pf_percent, epf_percent, esi_percent, pf_limit, ot_rate_type, ot_rate_value, tds_amount, tds_percent, statutory_override_active, card_no } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });

    // migration_035 - Employee Extra Details v2 (statutory/OT overrides).
    // ot_rate_type is single-select like id_proof_type above - only
    // meaningful together with a value, and only one of 'fixed'/'percentage'.
    if (ot_rate_type !== undefined && ot_rate_type !== null && !['fixed', 'percentage'].includes(ot_rate_type)) {
        return res.status(400).json({ error: "ot_rate_type must be 'fixed' or 'percentage'" });
    }

    // id_proof_type is single-select (whichever one document the
    // employee actually provided - Aadhaar OR PAN OR Voter ID, never
    // more than one), matching the id_proof_type ENUM added by
    // migration_024. A number without a type (or vice versa) is
    // rejected rather than silently dropped.
    if ((id_proof_type && !id_proof_number) || (id_proof_number && !id_proof_type)) {
        return res.status(400).json({ error: 'id_proof_type and id_proof_number must be provided together' });
    }
    if (id_proof_type && !['aadhaar', 'pan', 'voter_id'].includes(id_proof_type)) {
        return res.status(400).json({ error: 'id_proof_type must be one of: aadhaar, pan, voter_id' });
    }

    // emp_code is normally auto-generated (see below) but can optionally be
    // supplied explicitly, e.g. to match an ID already printed on an
    // access card. Still digits-only either way - the device's User ID
    // field is a real integer, and CMD_USER_WRQ (used to push this ID +
    // name to the device from the app) requires a numeric uid too, so a
    // code like "ACME-0007" can't go into either.
    if (emp_code !== undefined && emp_code !== null && String(emp_code).trim() !== '') {
        if (!/^[0-9]+$/.test(String(emp_code).trim())) {
            return res.status(400).json({ error: 'emp_code must contain digits only (the device\'s User ID field is numeric)' });
        }
    }

    if (req.body.geofence_enabled && req.body.geofence_zone_id) {
        const zoneErr = await validateGeofenceZone(req.user.companyId, req.body.geofence_zone_id);
        if (zoneErr) return res.status(400).json({ error: zoneErr });
    }

    // migration_049: shift or no-shift (Office Time Policy).
    const workMode = req.body.work_mode == null ? 'shift' : String(req.body.work_mode);
    if (!WORK_MODES.includes(workMode)) return res.status(400).json({ error: "work_mode must be 'shift' or 'office_policy'" });
    if (workMode === 'office_policy') {
        if (!(await hasWorkModeColumns())) return res.status(400).json({ error: 'Run migration_049_office_policy_employees.sql first (employees.work_mode is missing).' });
        const policyErr = await validateOfficePolicy(req.user.companyId, req.body.office_time_policy_id);
        if (policyErr) return res.status(400).json({ error: policyErr });
    }

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        let empCode;
        if (emp_code !== undefined && emp_code !== null && String(emp_code).trim() !== '') {
            empCode = String(emp_code).trim();
            const [dupRows] = await conn.query(
                'SELECT id FROM employees WHERE company_id = ? AND emp_code = ?',
                [req.user.companyId, empCode]
            );
            if (dupRows.length > 0) {
                await conn.rollback();
                return res.status(409).json({ error: `emp_code ${empCode} is already used by another employee` });
            }
        } else {
            // Plain sequential digits, unique per company - NOT slug-prefixed.
            // Uniqueness is still guaranteed per company via the employees
            // table's UNIQUE(company_id, emp_code) constraint.
            empCode = await nextEmpCode(conn, req.user.companyId);
        }

        const [result] = await conn.query(
            `INSERT INTO employees
             (company_id, emp_code, name, designation, department, department_id, designation_id, shift_id, doj, dob, salary, photo_url, biometric_template_id, category_id, remote_location_enabled, branch_id,
              phone, personal_email, office_email, address, id_proof_type, id_proof_number, bank_account_holder, bank_account_no, bank_ifsc, bank_name, assigned_device_id,
              pf_percent, epf_percent, esi_percent, pf_limit, ot_rate_type, ot_rate_value, tds_amount, tds_percent, statutory_override_active, card_no, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
            [req.user.companyId, empCode, name, designation || null, department || null,
                department_id || null, designation_id || null, shift_id || null,
                doj || null, dob || null, salary || null, photo_url || null, biometric_template_id || null,
                category_id || null, !!remote_location_enabled, branch_id || null,
                phone || null, personal_email || null, office_email || null, address || null,
                id_proof_type || null, id_proof_number || null, bank_account_holder || null,
                bank_account_no || null, bank_ifsc || null, bank_name || null, assigned_device_id || null,
                pf_percent ?? null, epf_percent ?? null, esi_percent ?? null, pf_limit ?? null,
                ot_rate_type || null, ot_rate_value ?? null, tds_amount ?? null, tds_percent ?? null,
                !!statutory_override_active, card_no || null]
        );

        // migration_055: per-employee PF / ESI / PT settings.
        if (await require('../utils/columnCache').hasColumn('employees', 'pf_applicable')) {
            const b = req.body;
            const tri = (v) => (v === undefined || v === null ? null : (v ? 1 : 0));
            await conn.query(
                'UPDATE employees SET pf_applicable = ?, pf_number = ?, esi_applicable = ?, esi_number = ?, pt_amount = ? WHERE id = ?',
                [tri(b.pf_applicable), b.pf_number ? String(b.pf_number).trim().slice(0, 30) : null,
                    tri(b.esi_applicable), b.esi_number ? String(b.esi_number).trim().slice(0, 30) : null,
                    b.pt_amount === undefined || b.pt_amount === null || b.pt_amount === '' ? null : Number(b.pt_amount), result.insertId]);
        }

        if (req.body.geofence_enabled !== undefined && (await require('../utils/columnCache').hasColumn('employees', 'geofence_enabled'))) {
            await conn.query('UPDATE employees SET geofence_enabled = ? WHERE id = ?', [req.body.geofence_enabled ? 1 : 0, result.insertId]);
        }
        if (req.body.geofence_enabled && req.body.geofence_zone_id && (await require('../utils/columnCache').hasColumn('employees', 'geofence_zone_id'))) {
            await conn.query('UPDATE employees SET geofence_zone_id = ? WHERE id = ?', [req.body.geofence_zone_id, result.insertId]);
        }
        if (workMode === 'office_policy') {
            // No shift at all: clears shift_id and any employee_shifts rows.
            await conn.query('UPDATE employees SET work_mode = ?, office_time_policy_id = ? WHERE id = ?',
                ['office_policy', Number(req.body.office_time_policy_id), result.insertId]);
            await saveEmployeeShifts(conn, req.user.companyId, result.insertId, []);
        } else {
            if (await hasWorkModeColumns()) {
                await conn.query('UPDATE employees SET work_mode = ?, office_time_policy_id = NULL WHERE id = ?', ['shift', result.insertId]);
            }
            const newShiftIds = normaliseShiftIds(req.body);
            if (newShiftIds && newShiftIds.length) await saveEmployeeShifts(conn, req.user.companyId, result.insertId, newShiftIds);
            else if (shift_id) await saveEmployeeShifts(conn, req.user.companyId, result.insertId, [Number(shift_id)]);
        }

        await conn.commit();
        return res.status(201).json({
            id: result.insertId,
            emp_code: empCode
        });
    } catch (err) {
        await conn.rollback();
        console.error('Employee creation failed:', err);
        return res.status(500).json({ error: 'Failed to create employee', detail: err.message });
    } finally {
        conn.release();
    }
}));

/**
 * POST /employees/:id/login
 * Provisions (or re-provisions) this employee's mobile login: creates
 * a Firebase Auth account with { company_id, role: 'employee' } custom
 * claims - the exact shape verifyFirebaseToken.js requires - and links
 * it via employees.firebase_uid, the same column mobilePunch.js's
 * _currentEmployeeId() and fieldTracking.js already key off. See
 * migration_018's header comment for why this exists.
 *
 * Deliberately admin-initiated and explicit rather than automatic on
 * every employee create: not every employee needs a phone-facing
 * login (e.g. someone who only ever punches at a fixed biometric
 * terminal), so this is a separate opt-in action, closer in spirit to
 * Device Admin/Device User privilege grants elsewhere in this app than
 * to a mandatory step of onboarding.
 */
/**
 * POST /employees/:id/login
 * body: { password }
 *
 * Sets (or resets) the password an employee uses to sign into the
 * Android app - see routes/auth.js's POST /employee-login for the
 * matching sign-in side. There is deliberately no `email` field here
 * anymore: employees sign in with Organization + Employee ID (emp_code)
 * + Password, never an email address. Firebase Auth still requires an
 * email-shaped identifier internally, so one is auto-generated
 * (`e{id}@mobile.internal`, using the globally-unique employees.id, not
 * emp_code which repeats across companies) and stored in
 * employees.email purely as that hidden identifier - it's never shown
 * to the employee and the app never asks for or displays it.
 */
router.post('/:id/login', requireAdmin, asyncHandler(async (req, res) => {
    const { password } = req.body;
    if (!password) {
        return res.status(400).json({ error: 'password is required' });
    }
    if (String(password).length < 6) {
        return res.status(400).json({ error: 'password must be at least 6 characters (Firebase Auth minimum)' });
    }

    const [empRows] = await pool.query(
        'SELECT id, firebase_uid, name, email FROM employees WHERE id = ? AND company_id = ?',
        [req.params.id, req.user.companyId]
    );
    if (empRows.length === 0) return res.status(404).json({ error: 'Employee not found' });
    const employee = empRows[0];

    if (employee.firebase_uid) {
        // Resetting a password (e.g. employee forgot it) reuses the
        // existing Firebase account and its already-generated hidden
        // email rather than creating a second account and orphaning
        // the first - UNLESS that account no longer actually exists.
        //
        // Real bug hit in testing: some employees carry a firebase_uid
        // left over from an OLDER version of this app (see this file's
        // POST /'s doc comment - it used to auto-create a Firebase
        // account per employee before that was removed and later
        // reintroduced as this explicit opt-in flow). That old
        // Firebase user may since have been deleted/never fully
        // existed, leaving a firebase_uid that points at nothing.
        // updateUser() on a nonexistent uid fails with
        // 'auth/user-not-found' - when that specific error happens,
        // self-heal by falling through to the same "create fresh"
        // path used for an employee who never had a login at all,
        // rather than permanently hard-failing the button.
        try {
            await admin.auth().updateUser(employee.firebase_uid, { password });
            await admin.auth().setCustomUserClaims(employee.firebase_uid, {
                company_id: req.user.companyId,
                role: 'employee',
            });
            return res.json({ message: `Mobile password reset for ${employee.name}` });
        } catch (err) {
            if (err.code !== 'auth/user-not-found') {
                return res.status(500).json({ error: 'Failed to update existing login', detail: err.message });
            }
            // Fall through - stale firebase_uid, treat as if this
            // employee never had a login and create a fresh one below.
        }
    }

    const generatedEmail = `e${employee.id}@mobile.internal`;
    try {
        const firebaseUser = await admin.auth().createUser({ email: generatedEmail, password, displayName: employee.name });
        await admin.auth().setCustomUserClaims(firebaseUser.uid, {
            company_id: req.user.companyId,
            role: 'employee',
        });
        await pool.query(
            'UPDATE employees SET firebase_uid = ?, email = ? WHERE id = ? AND company_id = ?',
            [firebaseUser.uid, generatedEmail, employee.id, req.user.companyId]
        );
        return res.status(201).json({ message: `Mobile login created for ${employee.name} (Employee ID: sign in with their emp_code + this password)` });
    } catch (err) {
        return res.status(409).json({ error: 'Failed to create login', detail: err.message });
    }
}));

// DELETE /employees/:id/login - revoke mobile access without deleting
// the employee record itself (same "sync both sides deliberately"
// spirit as Device Users' delete-time employee-sync prompt). Disables
// the Firebase account (rather than deleting it outright) so
// re-enabling later doesn't require creating a brand new account and
// losing the firebase_uid linkage the employees row already has.
router.delete('/:id/login', requireAdmin, asyncHandler(async (req, res) => {
    const [empRows] = await pool.query(
        'SELECT id, firebase_uid, name FROM employees WHERE id = ? AND company_id = ?',
        [req.params.id, req.user.companyId]
    );
    if (empRows.length === 0) return res.status(404).json({ error: 'Employee not found' });
    const employee = empRows[0];
    if (!employee.firebase_uid) {
        return res.status(400).json({ error: 'This employee has no mobile login to revoke' });
    }
    try {
        await admin.auth().updateUser(employee.firebase_uid, { disabled: true });
    } catch (err) {
        if (err.code !== 'auth/user-not-found') throw err;
        // Same stale-firebase_uid situation POST /:id/login self-heals
        // from (see its comment) - nothing to disable, so clear the
        // dangling reference here instead of reporting a false success
        // ("revoked" implies there was something to revoke) or a
        // confusing 500 for a login that, functionally, already
        // doesn't work.
        await pool.query('UPDATE employees SET firebase_uid = NULL, email = NULL WHERE id = ?', [employee.id]);
        return res.json({ message: `${employee.name} had no working mobile login (stale record) - cleared. They can be set up again from scratch.` });
    }
    return res.json({ message: `Mobile login revoked for ${employee.name}` });
}));

/**
 * PUT /employees/:id
 * `emp_code` is now editable (it wasn't before - only auto-generated at
 * create time). Kept numeric-only here too, not just in the Flutter form,
 * since the device write (CMD_USER_WRQ) and the UNIQUE(company_id,
 * emp_code) constraint both require it - never trust client-side
 * validation alone for a rule the DB/device actually depend on.
 *
 * Device-push dirtiness: whenever `name` or `emp_code` changes, this
 * flips `device_push_status` back to 'pending' automatically. That's the
 * server-side half of "if new changes are made, the Push button must
 * re-enable" - the Flutter button reads this field rather than trying to
 * track dirtiness itself in local widget state (which would be lost the
 * moment the screen is left and re-entered).
 */
router.put('/:id', requireAdmin, asyncHandler(async (req, res) => {
    // category_id, remote_location_enabled added by migration_015.
    // branch_id added by migration_016 (Holiday Group resolution needs
    // to know which branch an employee belongs to). phone/personal_email/
    // office_email/address/id_proof_type/id_proof_number/bank_* added by
    // migration_024 (Employees > Extra Details); assigned_device_id
    // added by migration_025 (which registered device this employee's
    // data was pushed to).
    // pf_percent/epf_percent/esi_percent/pf_limit/ot_rate_type/
    // ot_rate_value/tds_amount/tds_percent/statutory_override_active
    // added by migration_035 (Employee Extra Details v2 - per-employee
    // statutory/OT overrides; see that migration's header comment).
    const fields = ['name', 'designation', 'department', 'department_id', 'designation_id', 'shift_id', 'doj', 'dob', 'salary', 'status', 'photo_url', 'category_id', 'remote_location_enabled', 'branch_id',
        'phone', 'personal_email', 'office_email', 'address', 'id_proof_type', 'id_proof_number', 'bank_account_holder', 'bank_account_no', 'bank_ifsc', 'bank_name', 'assigned_device_id',
        'pf_percent', 'epf_percent', 'esi_percent', 'pf_limit', 'ot_rate_type', 'ot_rate_value', 'tds_amount', 'tds_percent', 'statutory_override_active', 'card_no', 'geofence_enabled'];
    if (!(await require('../utils/columnCache').hasColumn('employees', 'geofence_enabled'))) {
        fields.splice(fields.indexOf('geofence_enabled'), 1); // migration_046 not run yet
    }
    // migration_055: per-employee PF / ESI / PT settings (only once that migration has run).
    if (await require('../utils/columnCache').hasColumn('employees', 'pf_applicable')) {
        fields.push('pf_applicable', 'pf_number', 'esi_applicable', 'esi_number', 'pt_amount');
    }
    // migration_047: the zone this employee is tied to. Turning geofencing OFF clears it.
    if (await require('../utils/columnCache').hasColumn('employees', 'geofence_zone_id')) {
        fields.push('geofence_zone_id');
        if (req.body.geofence_enabled !== undefined && !req.body.geofence_enabled) req.body.geofence_zone_id = null;
        if (req.body.geofence_zone_id) {
            const zoneErr = await validateGeofenceZone(req.user.companyId, req.body.geofence_zone_id);
            if (zoneErr) return res.status(400).json({ error: zoneErr });
        }
    }
    if (req.body.id_proof_type !== undefined && req.body.id_proof_type !== null
        && !['aadhaar', 'pan', 'voter_id'].includes(req.body.id_proof_type)) {
        return res.status(400).json({ error: 'id_proof_type must be one of: aadhaar, pan, voter_id' });
    }
    if (req.body.ot_rate_type !== undefined && req.body.ot_rate_type !== null
        && !['fixed', 'percentage'].includes(req.body.ot_rate_type)) {
        return res.status(400).json({ error: "ot_rate_type must be 'fixed' or 'percentage'" });
    }
    // payroll v3: employees.salary is the BASE salary and is always editable here.
    // Payment Setup heads no longer overwrite it (routes/salaryStructures.js).
    let salaryWarning = null;

    const updates = [];
    const values = [];
    fields.forEach(f => {
        if (req.body[f] !== undefined) {
            updates.push(`${f} = ?`);
            values.push(req.body[f]);
        }
    });

    let empCodeChanging = false;
    if (req.body.emp_code !== undefined) {
        const newCode = String(req.body.emp_code).trim();
        if (!/^[0-9]+$/.test(newCode)) {
            return res.status(400).json({ error: 'emp_code must contain digits only (the device\'s User ID field is numeric)' });
        }
        const [dupRows] = await pool.query(
            'SELECT id FROM employees WHERE company_id = ? AND emp_code = ? AND id != ?',
            [req.user.companyId, newCode, req.params.id]
        );
        if (dupRows.length > 0) {
            return res.status(409).json({ error: `emp_code ${newCode} is already used by another employee` });
        }
        updates.push('emp_code = ?');
        values.push(newCode);
        empCodeChanging = true;
    }

    // migration_049: shift vs no-shift. work_mode decides which of the two the employee follows.
    // Sending a work_mode is the explicit choice; an older client that only sends shift ids is
    // treated as 'shift' so it keeps working exactly as before.
    let forceNoShifts = false;
    const bodyShiftIds = normaliseShiftIds(req.body);
    const bodyGivesShift = (bodyShiftIds && bodyShiftIds.length > 0) || (req.body.shift_id != null && req.body.shift_id !== '');
    let workModeChosen = req.body.work_mode == null ? undefined : String(req.body.work_mode);
    if (workModeChosen === undefined && bodyGivesShift) workModeChosen = 'shift';
    if (workModeChosen !== undefined && (await hasWorkModeColumns())) {
        if (!WORK_MODES.includes(workModeChosen)) return res.status(400).json({ error: "work_mode must be 'shift' or 'office_policy'" });
        if (workModeChosen === 'office_policy') {
            const policyErr = await validateOfficePolicy(req.user.companyId, req.body.office_time_policy_id);
            if (policyErr) return res.status(400).json({ error: policyErr });
            updates.push('work_mode = ?', 'office_time_policy_id = ?');
            values.push('office_policy', Number(req.body.office_time_policy_id));
            forceNoShifts = true;
        } else if (bodyGivesShift) {
            updates.push('work_mode = ?', 'office_time_policy_id = ?');
            values.push('shift', null);
        } else {
            // A shift-mode employee saved without a shift (e.g. Mark Inactive / rejoin, which send the whole
            // record) is fine as it is. Only switching a no-shift employee over to 'shift' needs a shift picked.
            const [[current]] = await pool.query('SELECT work_mode FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
            if (current && current.work_mode === 'office_policy') {
                return res.status(400).json({ error: 'Pick a shift for this employee, or keep No shift and an Office Time Policy.' });
            }
        }
    }

    const putShiftIds = normaliseShiftIds(req.body);
    if (putShiftIds || forceNoShifts) {
        // shift_ids owns shift_id: drop a plain shift_id from this update, it is re-derived below
        // (a no-shift employee has shift_id NULL, set by saveEmployeeShifts([])).
        const i = updates.indexOf('shift_id = ?');
        if (i !== -1) { updates.splice(i, 1); values.splice(i, 1); }
    }

    if (updates.length === 0 && putShiftIds && !forceNoShifts) {
        await saveEmployeeShifts(pool, req.user.companyId, req.params.id, putShiftIds);
        return res.json({ message: 'Updated' });
    }

    if (updates.length === 0) {
        // Only reachable with nothing left to update if `salary` was the
        // ONLY field sent and the guard above just dropped it - that's a
        // successful, expected outcome (Payment Setup wins), not a
        // client error, so respond 200 with the warning instead of 400.
        if (salaryWarning) return res.json({ message: 'No changes applied', warnings: [salaryWarning] });
        return res.status(400).json({ error: 'No fields to update' });
    }

    // Any change to name or emp_code invalidates whatever's currently on
    // the device for this employee - force the push button to re-enable
    // rather than silently leaving the device out of date.
    if (req.body.name !== undefined || empCodeChanging) {
        updates.push('device_push_status = ?');
        values.push('pending');
    }

    values.push(req.params.id, req.user.companyId);
    await pool.query(
        `UPDATE employees SET ${updates.join(', ')} WHERE id = ? AND company_id = ?`,
        values
    );
    // Employees created by "Import from Device" start flagged profile_incomplete; the flag clears itself once
    // the profile has what payroll needs (a salary and a department).
    try {
        if (await require('../utils/columnCache').hasColumn('employees', 'profile_incomplete')) {
            await pool.query(
                "UPDATE employees SET profile_incomplete = 0 WHERE id = ? AND company_id = ? AND profile_incomplete = 1 AND salary IS NOT NULL AND salary > 0 AND (department_id IS NOT NULL OR (department IS NOT NULL AND department <> ''))",
                [req.params.id, req.user.companyId]);
        }
    } catch (_) { /* best effort */ }
    if (forceNoShifts) await saveEmployeeShifts(pool, req.user.companyId, req.params.id, []);
    else if (putShiftIds) await saveEmployeeShifts(pool, req.user.companyId, req.params.id, putShiftIds);
    return res.json(salaryWarning ? { message: 'Updated', warnings: [salaryWarning] } : { message: 'Updated' });
}));

/**
 * POST /employees/device-sync   (admin)
 * body: { items: [{ emp_code, card_no?, device_password?, fingers?: [{ index, data }] }] }
 *
 * Saves what was read from a device while copying users (Device Users > Copy to device) onto the matching
 * employee (emp_code = the device User ID): card number, device password and fingerprint templates, so
 * Employee Details shows them. Only the fields present in an item are touched; a fingers list replaces
 * the stored templates of just those finger positions. Unknown emp_codes are counted, not an error.
 */
router.post('/device-sync', requireAdmin, asyncHandler(async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ error: 'items (array) required' });
    if (items.length > 2000) return res.status(400).json({ error: 'At most 2000 users per call' });
    const companyId = req.user.companyId;
    let updated = 0, unknown = 0, fingerprints = 0;
    for (const it of items) {
        const code = String(it && it.emp_code != null ? it.emp_code : '').trim();
        if (!code) continue;
        // device User IDs compare numerically ("007" and "7" are one user)
        const [rows] = await pool.query(
            'SELECT id FROM employees WHERE company_id = ? AND (emp_code = ? OR (emp_code REGEXP \'^[0-9]+$\' AND ? REGEXP \'^[0-9]+$\' AND CAST(emp_code AS UNSIGNED) = CAST(? AS UNSIGNED))) LIMIT 1',
            [companyId, code, code, code]);
        if (!rows.length) { unknown++; continue; }
        const id = rows[0].id;
        const sets = [], params = [];
        if (it.card_no !== undefined && it.card_no !== null && String(it.card_no).trim() !== '' && String(it.card_no) !== '0') {
            sets.push('card_no = ?'); params.push(String(it.card_no).trim().slice(0, 30));
        }
        if (it.device_password !== undefined && it.device_password !== null && String(it.device_password) !== '') {
            sets.push('device_password = ?'); params.push(String(it.device_password).slice(0, 20));
        }
        if (sets.length) {
            try {
                await pool.query(`UPDATE employees SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
            } catch (err) {
                if (err.code !== 'ER_BAD_FIELD_ERROR') throw err; // migration_053 not applied: skip the password
                const onlyCard = sets.findIndex((x) => x.startsWith('card_no'));
                if (onlyCard >= 0) await pool.query('UPDATE employees SET card_no = ? WHERE id = ?', [params[onlyCard], id]);
            }
        }
        if (Array.isArray(it.fingers)) {
            for (const f of it.fingers) {
                const idx = Number(f && f.index);
                const data = f && f.data != null ? String(f.data) : '';
                if (!Number.isInteger(idx) || idx < 0 || idx > 9 || !data) continue;
                try {
                    await pool.query(
                        `INSERT INTO employee_fingerprints (employee_id, finger_index, template) VALUES (?, ?, ?)
                         ON DUPLICATE KEY UPDATE template = VALUES(template)`, [id, idx, data]);
                    fingerprints++;
                } catch (err) {
                    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
                }
            }
        }
        updated++;
    }
    return res.json({ updated, unknown, fingerprints });
}));

/**
 * GET /employees/:id/device-data   (admin) - what Employee Details shows: card no., device password and
 * the enrolled finger positions (the templates themselves are never sent to the screen).
 */
router.get('/:id/device-data', requireAdmin, asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
    if (!rows.length) return res.status(404).json({ error: 'Employee not found' });
    let fingers = [];
    try {
        const [f] = await pool.query(
            'SELECT finger_index, updated_at FROM employee_fingerprints WHERE employee_id = ? ORDER BY finger_index', [req.params.id]);
        fingers = f.map((x) => ({ index: x.finger_index, updated_at: x.updated_at }));
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    return res.json({
        card_no: rows[0].card_no || null,
        device_password: rows[0].device_password || null,
        fingers,
    });
}));

/**
 * PATCH /employees/:id/device-push
 * Called by the Flutter app immediately after ZkWriteService.pushUser()
 * (and, when the emp_code changed, after the old device slot has been
 * cleaned up) succeeds. Records exactly what was written so the button
 * can be correctly disabled until the next real edit - this endpoint is
 * the only thing that ever sets device_push_status back to 'pushed'.
 */
router.patch('/:id/device-push', requireAdmin, asyncHandler(async (req, res) => {
    const { emp_code, name } = req.body;
    if (!emp_code || !name) {
        return res.status(400).json({ error: 'emp_code and name are required to record a push' });
    }
    const [result] = await pool.query(
        `UPDATE employees
         SET device_push_status = 'pushed', last_pushed_emp_code = ?, last_pushed_name = ?, last_pushed_at = NOW()
         WHERE id = ? AND company_id = ?`,
        [emp_code, name, req.params.id, req.user.companyId]
    );
    if (result.affectedRows === 0) {
        return res.status(404).json({ error: 'Employee not found' });
    }
    const [rows] = await pool.query('SELECT * FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
    return res.json(rows[0]);
}));

router.delete('/:id', requireAdmin, asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
    return res.json({ message: 'Deleted' });
}));

/**
 * Employee > Assets Allotted (migration_023). "Flexible field" as
 * requested: asset_type/asset_details are free text the admin types
 * themselves (laptop, router, ID card, whatever a given company
 * issues) rather than a fixed list this schema would have to guess.
 * An employee can have many rows over time - some currently allotted
 * (returned_date NULL), some already returned.
 */
function isMissingAssetTable(err) {
    return err && err.code === 'ER_NO_SUCH_TABLE';
}
const MISSING_ASSET_TABLE_MESSAGE =
    'The employee assets table is missing - migration_023_employee_assets.sql has not been run against this database yet. Run it, then try again.';

router.get('/:id/assets', asyncHandler(async (req, res) => {
    if (req.user.role === 'employee') {
        const [selfRows] = await pool.query('SELECT id FROM employees WHERE firebase_uid = ? AND company_id = ?', [req.user.uid, req.user.companyId]);
        if (selfRows.length === 0 || String(selfRows[0].id) !== String(req.params.id)) {
            return res.status(403).json({ error: 'Not authorized to view this employee\'s assets' });
        }
    }
    try {
        const [rows] = await pool.query(
            'SELECT * FROM employee_assets WHERE employee_id = ? AND company_id = ? ORDER BY allotted_date DESC, id DESC',
            [req.params.id, req.user.companyId]
        );
        return res.json(rows);
    } catch (err) {
        if (isMissingAssetTable(err)) return res.status(503).json({ error: MISSING_ASSET_TABLE_MESSAGE });
        throw err;
    }
}));

router.post('/:id/assets', requireAdmin, asyncHandler(async (req, res) => {
    const { asset_type, asset_details, allotted_date, notes } = req.body;
    if (!asset_type || !asset_type.trim()) {
        return res.status(400).json({ error: 'asset_type is required' });
    }
    if (!allotted_date) {
        return res.status(400).json({ error: 'allotted_date is required' });
    }
    const [empRows] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
    if (empRows.length === 0) return res.status(404).json({ error: 'Employee not found' });

    try {
        const [result] = await pool.query(
            `INSERT INTO employee_assets (company_id, employee_id, asset_type, asset_details, allotted_date, notes)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [req.user.companyId, req.params.id, asset_type.trim(), asset_details || null, allotted_date, notes || null]
        );
        return res.status(201).json({ id: result.insertId, message: 'Asset recorded' });
    } catch (err) {
        if (isMissingAssetTable(err)) return res.status(503).json({ error: MISSING_ASSET_TABLE_MESSAGE });
        throw err;
    }
}));

// PUT /employees/:id/assets/:assetId - edit any field, most commonly
// used to set returned_date when the asset comes back (leaving it out
// keeps whatever was already stored, same "only touch what's sent"
// convention as the email/statutory settings PUTs elsewhere).
router.put('/:id/assets/:assetId', requireAdmin, asyncHandler(async (req, res) => {
    const { asset_type, asset_details, allotted_date, returned_date, notes } = req.body;
    const [existingRows] = await pool.query(
        'SELECT * FROM employee_assets WHERE id = ? AND employee_id = ? AND company_id = ?',
        [req.params.assetId, req.params.id, req.user.companyId]
    );
    if (existingRows.length === 0) return res.status(404).json({ error: 'Asset record not found' });
    const existing = existingRows[0];

    await pool.query(
        `UPDATE employee_assets SET asset_type = ?, asset_details = ?, allotted_date = ?, returned_date = ?, notes = ?
         WHERE id = ? AND employee_id = ? AND company_id = ?`,
        [
            asset_type !== undefined && asset_type.trim() ? asset_type.trim() : existing.asset_type,
            asset_details !== undefined ? asset_details : existing.asset_details,
            allotted_date !== undefined ? allotted_date : existing.allotted_date,
            returned_date !== undefined ? returned_date : existing.returned_date,
            notes !== undefined ? notes : existing.notes,
            req.params.assetId, req.params.id, req.user.companyId,
        ]
    );
    return res.json({ message: 'Asset updated' });
}));

router.delete('/:id/assets/:assetId', requireAdmin, asyncHandler(async (req, res) => {
    await pool.query(
        'DELETE FROM employee_assets WHERE id = ? AND employee_id = ? AND company_id = ?',
        [req.params.assetId, req.params.id, req.user.companyId]
    );
    return res.json({ message: 'Asset record deleted' });
}));

/**
 * GET /employees/:id/monthly-summary?year=YYYY&month=M
 *
 * Backs the new Employee Details "Attendance & Leave" table (a
 * non-push-to-device view - nothing here touches the biometric device).
 * Aggregates across attendance, holidays, approved leave_applications,
 * weekly_off_config, and overtime_records into one day-by-day grid plus
 * the month's headline numbers, so the Flutter side doesn't have to make
 * 5 separate calls and stitch them together itself.
 *
 * Per-day status precedence (a day can only be one thing): holiday >
 * approved leave > present (has a check-in) > weekly off > absent for
 * any day up to and including today; days after today are 'upcoming'
 * and excluded from every count below.
 */
router.get('/:id/monthly-summary', asyncHandler(async (req, res) => {
    const employeeId = req.params.id;
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const month = parseInt(req.query.month, 10) || (new Date().getMonth() + 1); // 1-12

    const [empRows] = await pool.query(
        'SELECT * FROM employees WHERE id = ? AND company_id = ?',
        [employeeId, req.user.companyId]
    );
    if (empRows.length === 0) return res.status(404).json({ error: 'Employee not found' });
    if (req.user.role === 'employee') {
        const [selfRows] = await pool.query(
            'SELECT id FROM employees WHERE firebase_uid = ? AND company_id = ?',
            [req.user.uid, req.user.companyId]
        );
        if (selfRows.length === 0 || String(selfRows[0].id) !== String(employeeId)) {
            return res.status(403).json({ error: 'Not authorized to view this employee' });
        }
    }
    const employee = empRows[0];

    const daysInMonth = new Date(year, month, 0).getDate();
    const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const monthEnd = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    const [attendanceRows] = await pool.query(
        'SELECT date, check_in, check_out, verify_mode FROM attendance WHERE employee_id = ? AND date BETWEEN ? AND ?',
        [employeeId, monthStart, monthEnd]
    );
    // This employee's own holiday group (via their branch, migration_016)
    // - NULL group means "only company-wide (ungrouped) holidays", same
    // as before this employee has a branch assigned.
    let employeeHolidayGroupId = employee.holiday_group_id != null ? employee.holiday_group_id : null; // explicit group (migration_044) wins
    if (employeeHolidayGroupId == null && employee.branch_id) {
        const [branchRows] = await pool.query('SELECT holiday_group_id FROM branches WHERE id = ? AND company_id = ?', [employee.branch_id, req.user.companyId]);
        employeeHolidayGroupId = branchRows.length > 0 ? branchRows[0].holiday_group_id : null;
    }
    const [holidayRows] = await pool.query(
        'SELECT date, name, holiday_group_id FROM holidays WHERE company_id = ? AND date BETWEEN ? AND ?',
        [req.user.companyId, monthStart, monthEnd]
    );
    // Only keep holidays that actually apply to this employee - either
    // ungrouped (company-wide) or in their own branch's group. A
    // group-specific holiday for a DIFFERENT group must not show up
    // here, which the old unfiltered query didn't distinguish at all.
    const holidayByDate = new Map();
    for (const row of holidayRows) {
        if (row.holiday_group_id != null && row.holiday_group_id !== employeeHolidayGroupId) continue;
        holidayByDate.set(toDateStr(row.date), row.name);
    }
    const weeklyOffIndex = await loadWeeklyOffIndex(req.user.companyId);
    // migration_027 - shift-level weekly-off (weekly_off_bitmask AND
    // alt_saturdays) now actually resolved via the employee's shift_id,
    // fixing the gap the previous comment here flagged.
    // migration_049: a no-shift employee's weekly off comes from their Office Time Policy (basisKeyFor 'p:<id>').
    const basisKey = basisKeyFor(employee);
    let empShift = null;
    if (!isOfficePolicyEmployee(employee) && employee.shift_id != null) {
        const [shiftRows] = await pool.query(
            'SELECT weekly_off_bitmask, alt_saturdays FROM shifts WHERE id = ? AND company_id = ?',
            [employee.shift_id, req.user.companyId]
        );
        empShift = shiftRows[0] ?? null;
    }
    // Same resolution as the reports / payroll: the shift's assigned Office Time Policy first,
    // else the shift's own weekly-off columns / department / company config. Plus the Shift
    // Roster: a rostered OFF day is a week off / holiday too.
    const shiftPolicyOffIndex = await loadShiftPolicyOffIndex(req.user.companyId);
    const { offDaysBitmask: offBitmask, altSaturdays, isWeeklyOff2 } =
        resolveEmployeeOffDays(basisKey, empShift, employee.department, weeklyOffIndex, shiftPolicyOffIndex);
    const rosterOffIdx = await loadRosterOffIndex(req.user.companyId, monthStart, monthEnd);
    // Leave v2: whole-day leave only (half / quarter / hours leave days are normal working days
    // here); holidays / weekly offs inside a leave only show as leave if the leave type counts them.
    const leaveIdx = await loadLeaveIndex(req.user.companyId, monthStart, monthEnd, { employeeId });

    // Shares computeMonthlyPaidUsage with routes/leaves.js so this
    // screen and Apply Leave/Payroll always agree - see that function's
    // header comment in utils/leaveQuota.js for why this is monthly
    // (by explicit request) rather than the annual-bank version an
    // earlier pass tried first, and how Opening Entry/Earn-Adjust
    // Leave (leave_balances) plug into a monthly reset without a month
    // column of their own.
    const [leaveTypeRows] = await pool.query(
        'SELECT id, name FROM leave_types WHERE company_id = ? ORDER BY name ASC',
        [req.user.companyId]
    );
    const leaveBalances = await Promise.all(leaveTypeRows.map(async lt => {
        const { quota, used } = await computeMonthlyPaidUsage(req.user.companyId, employeeId, lt.id, year, month);
        return {
            leave_type_id: lt.id,
            leave_type_name: lt.name,
            quota,
            used,
            remaining: Math.max(0, Math.round((quota - used) * 10) / 10),
        };
    }));
    const leaveQuota = leaveBalances.reduce((acc, b) => acc + b.quota, 0);



    const [policyRows] = await pool.query(
        'SELECT check_in_window_end FROM office_time_policy WHERE company_id = ?',
        [req.user.companyId]
    );
    // Grace window for an on-time check-in (migration_010) - a check-in
    // after this is still recorded/counted as present, just flagged
    // 'late' below rather than silently unrecorded.
    let checkInWindowEnd = policyRows.length > 0 ? policyRows[0].check_in_window_end : '09:45:00';
    // migration_049: a no-shift employee is late after their Office Time Policy in-time + its late grace.
    if (isOfficePolicyEmployee(employee)) {
        const policyShift = await officePolicyShiftFor(req.user.companyId, employeeId);
        if (policyShift && policyShift.start_time) {
            const grace = (await loadShiftPolicyIndex(req.user.companyId)).graceFor(basisKey);
            const [hh, mm] = String(policyShift.start_time).split(':').map(Number);
            const total = hh * 60 + mm + ((grace && grace.lateGraceMinutes) || 0);
            const pad = (n) => String(n).padStart(2, '0');
            checkInWindowEnd = `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}:00`; // same rule as computeLateEarly: late once strictly after in-time + grace
        }
    }
    const [overtimeRows] = await pool.query(
        `SELECT id, date, checkout_time, overtime_hours, rate_per_hour, amount, status
         FROM overtime_records WHERE employee_id = ? AND date BETWEEN ? AND ? ORDER BY date ASC`,
        [employeeId, monthStart, monthEnd]
    );

    const attendanceByDate = new Map(attendanceRows.map(r => [toDateStr(r.date), r]));
    const today = toDateStr(new Date());

    // One source of truth for "was this person present": the same per-day classification the Daily /
    // Weekly / Monthly reports, the muster and payroll use (reports.js computeMuster -> utils/dayClassifier).
    // It applies the Office Time Policy rules (a day shorter than the policy's half-day / absent limits is
    // a Half Day / Absent even with a check-in; a punch on a weekly-off day is still Weekly Off, ...), which
    // this screen used to skip by counting every day with a check-in as present.
    let musterByDate = new Map();
    try {
        const ctx = await reportsRoutes.loadCompanyContext(req.user.companyId);
        const [m] = await reportsRoutes.computeMuster(req.user.companyId, monthStart, monthEnd, ctx, { employeeId: Number(employeeId), anyStatus: true });
        if (m) musterByDate = new Map(m.days.map(d => [d.date, d]));
    } catch (err) {
        console.error('monthly-summary: report classifier failed, falling back to the plain check-in rule:', err);
    }

    const days = [];
    let presentDays = 0, halfDays = 0, absentDays = 0, leaveDays = 0, holidayDays = 0, weeklyOffDays = 0;

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const dow = new Date(year, month - 1, d).getDay(); // 0=Sun..6=Sat
        const isWeeklyOff = ((offBitmask >> dow) & 1) === 1 || isAltSaturdayOff(dateStr, altSaturdays) || isWeeklyOff2(dateStr) || rosterOffIdx.isOff(Number(employeeId), dateStr);
        const holidayName = holidayByDate.get(dateStr);
        const onLeave = leaveIdx.isFullLeave(Number(employeeId), dateStr);
        const att = attendanceByDate.get(dateStr);
        const isFuture = dateStr > today;

        let status;
        let isLate = false;
        const md = musterByDate.get(dateStr);
        if (md) {
            switch (md.status) {
                case 'holiday': status = 'holiday'; holidayDays++; break;
                case 'weekly_off': status = 'weekly_off'; weeklyOffDays++; break;
                case 'leave': status = 'leave'; leaveDays++; break;
                case 'present':
                    // A day worked after an approved half-day leave is shown (and counted) as a half day, like the reports' P/2.
                    if (md.status_code === 'P/2') { status = 'half_day'; halfDays++; } else { status = 'present'; presentDays++; }
                    break;
                case 'half_day': status = 'half_day'; halfDays++; break;
                default: // 'absent'
                    if (isFuture) { status = 'upcoming'; } else { status = 'absent'; absentDays++; }
            }
            if ((status === 'present' || status === 'half_day') && att && att.check_in && timeOfDayStr(att.check_in) > checkInWindowEnd) {
                isLate = true;
            }
        } else if (holidayName) {
            status = 'holiday';
            holidayDays++;
        } else if (onLeave) {
            status = 'leave';
            leaveDays++;
        } else if (att && att.check_in) {
            status = 'present';
            presentDays++;
            if (timeOfDayStr(att.check_in) > checkInWindowEnd) {
                isLate = true;
            }
        } else if (isWeeklyOff) {
            status = 'weekly_off';
            weeklyOffDays++;
        } else if (isFuture) {
            status = 'upcoming';
        } else {
            status = 'absent';
            absentDays++;
        }

        days.push({
            date: dateStr,
            status,
            check_in: att?.check_in || null,
            check_out: att?.check_out || null,
            verify_mode: att?.verify_mode || null,
            holiday_name: holidayName || null,
            // migration_010: true only when status === 'present' and the
            // check-in landed after check_in_window_end - never changes
            // whether the day counts as present/absent, just flags it.
            is_late: isLate,
        });
    }

    // A half day counts 0.5 present (same weighting as the reports' present total).
    const workingDaysElapsed = presentDays + halfDays + absentDays;
    const attendancePercentage = workingDaysElapsed > 0
        ? Math.round(((presentDays + 0.5 * halfDays) / workingDaysElapsed) * 1000) / 10
        : 0;
    const leaveUsed = leaveBalances.reduce((acc, b) => acc + b.used, 0);
    const leaveRemaining = leaveBalances.reduce((acc, b) => acc + b.remaining, 0);

    const overtimePending = overtimeRows.filter(o => o.status === 'pending');
    const overtimeApproved = overtimeRows.filter(o => o.status === 'approved');
    const sum = (rows, field) => rows.reduce((acc, r) => acc + parseFloat(r[field] || 0), 0);

    return res.json({
        employee_id: employee.id,
        name: employee.name,
        emp_code: employee.emp_code,
        dob: employee.dob,
        year,
        month,
        attendance_percentage: attendancePercentage,
        present_days: presentDays,
        half_days: halfDays, // new: days that count as a half day (policy half day, or worked after a half-day leave)
        absent_days: absentDays,
        leave_days: leaveDays,
        holiday_days: holidayDays,
        weekly_off_days: weeklyOffDays,
        // DEPRECATED (migration_010): flat sum across leave_balances
        // below, kept only for any caller not yet updated to the
        // per-type breakdown. leave_used here is paid-days-used summed
        // across types (so it can legitimately be less than leave_days,
        // which counts ALL on-leave calendar days regardless of type or
        // paid/unpaid split). leave_balances/leave_quota/leave_used/
        // leave_remaining reset every month (this `month`/`year`) - see
        // utils/leaveQuota.js's computeMonthlyPaidUsage for how Opening
        // Entry/Earn-Adjust Leave plug into that monthly figure.
        leave_quota: leaveQuota,
        leave_used: leaveUsed,
        leave_remaining: leaveRemaining,
        leave_balances: leaveBalances,
        overtime: {
            pending_hours: sum(overtimePending, 'overtime_hours'),
            pending_amount: sum(overtimePending, 'amount'),
            approved_hours: sum(overtimeApproved, 'overtime_hours'),
            approved_amount: sum(overtimeApproved, 'amount'),
            records: overtimeRows.map(o => ({ ...o, date: toDateStr(o.date) })),
        },
        days,
    });
}));

// mysql2 can return DATE columns as JS Date objects (driver-dependent on
// timezone config) or as plain 'YYYY-MM-DD' strings - normalizing here
// once means every comparison above can just do plain string equality
// instead of every call site guessing which shape it got.
function toDateStr(value) {
    if (value instanceof Date) {
        return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
    }
    return String(value).split('T')[0];
}

// attendance.check_in is a DATETIME (mysql2 hands it back as a JS Date),
// but office_time_policy.check_in_window_end is a TIME string
// ('HH:MM:SS') - this pulls just the time-of-day out of the Date so the
// two can be compared lexically (safe for zero-padded HH:MM:SS).
function timeOfDayStr(value) {
    if (value instanceof Date) {
        return `${String(value.getHours()).padStart(2, '0')}:${String(value.getMinutes()).padStart(2, '0')}:${String(value.getSeconds()).padStart(2, '0')}`;
    }
    // Already a string (e.g. 'YYYY-MM-DD HH:MM:SS' or 'HH:MM:SS') -
    // take whatever's after a space if present, else the whole thing.
    const str = String(value);
    return str.includes(' ') ? str.split(' ')[1] : str;
}

module.exports = router;
