require('dotenv').config();
// Wall-clock consistency: ZK devices have no timezone, MySQL DATETIME has none,
// so the whole backend treats stored times as plain wall-clock values. Pinning
// the process to UTC + mysql2 timezone 'Z' (db.js) makes Date<->DATETIME
// round-trips lossless and makes `new Date('YYYY-MM-DDTHH:mm:ss')` comparisons
// agree with values read from the DB no matter where the server is hosted.
process.env.TZ = 'UTC';
const path = require('path');
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

// Two ways to supply the Firebase service account:
//   - FIREBASE_SERVICE_ACCOUNT_JSON: the whole JSON pasted as one env var
//     value. Use this on Render - there's no convenient way to upload a
//     standalone file there, and you never want this secret committed to git.
//   - FIREBASE_SERVICE_ACCOUNT_PATH: a path to the JSON file on disk. Use
//     this for local dev, where dropping the downloaded file in the project
//     root (and .gitignore-ing it) is simplest.
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} else {
    serviceAccount = require(path.resolve(
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './firebase-service-account.json'
    ));
}
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

const licenseRoutes = require('./routes/license');
// Vendor panel API (/panel/*) for /admin and /254: Firebase platform tokens only (migration_052).
const panelAdminRoutes = require('./routes/panelAdmins');
// migration_038: Cloud Server (ADMS/iClock) push receiver - public by design.
const { verifyFirebaseToken, requireFeature } = require('./middleware/verifyFirebaseToken');
// Workstream A: platform admin pages (/admin, /254) + payroll/geofence lock (migration_048).
const { requireUnlocked } = require('./middleware/screenLock');
const lockStatusRoutes = require('./routes/lockStatus');
const { employeeDevicesRouter, deviceUserCopyRouter } = require('./routes/employeeDevices');
const admsRoutes = require('./routes/adms');
const authRoutes = require('./routes/auth');
const communicationsEmailRoutes = require('./routes/communicationsEmail');
const communicationsSmsRoutes = require('./routes/communicationsSms');
const employeeRoutes = require('./routes/employees');
const attendanceRoutes = require('./routes/attendance');
const leaveRoutes = require('./routes/leaves');
const taskRoutes = require('./routes/tasks');
const holidayRoutes = require('./routes/holidays');
const departmentRoutes = require('./routes/departments');
const designationRoutes = require('./routes/designations');
const officeTimePolicyRoutes = require('./routes/officeTimePolicy');
const overtimeRoutes = require('./routes/overtime');
const weeklyOffRoutes = require('./routes/weeklyOff');
const payrollRoutes = require('./routes/payroll');
const statutorySettingsRoutes = require('./routes/statutorySettings');
const paymentWindowRoutes = require('./routes/paymentWindow');

// --- Phase 5 parallel build pass (see docs/FROZEN_CONTRACT_V2.md) ---

// Agent A scope (AGENT_A_MASTERS_DEVICES.md).
const deviceRoutes = require('./routes/devices');
const branchRoutes = require('./routes/branches');
const shiftRoutes = require('./routes/shifts');
const workCodeRoutes = require('./routes/workCodes');
const companyRoutes = require('./routes/companies');

// Agent B scope (AGENT_B_ATTENDANCE_LEAVE_OPS.md).
// NOTE (merge): both Agent A and Agent B independently built
// routes/leaveTypes.js - a genuine collision (Define Leave, 3.8, sits
// on the boundary between "masters" and "leave ops"). The merged
// leaveTypes.js combines both (A's PUT support + B's duplicate-name
// guard on POST) and is required/mounted exactly once, here.
const leaveTypeRoutes = require('./routes/leaveTypes');
const leaveOpeningRoutes = require('./routes/leaveOpening');
// Earn/Adjust Leave (CONTEXT.md section 8 item 3,
// migration_014_leave_adjustments.sql) - deliberately separate from
// leaveOpeningRoutes above: same underlying leave_balances.allocated
// column, but this applies a delta with an audit trail instead of an
// absolute overwrite. See that migration's header comment for the full
// scope note.
const leaveAdjustmentRoutes = require('./routes/leaveAdjustments');
const shiftAssignmentRoutes = require('./routes/shiftAssignments');
const manualPunchRoutes = require('./routes/manualPunch');
// GPS/mobile-submitted punch approval (CONTEXT.md section 7/8 item 1,
// migration_013_mobile_punches.sql). Same queue-table pattern as
// manualPunchRoutes above, kept as its own route module/table rather
// than folded into manual_punches - see migration_013's header comment
// for why.
const mobilePunchRoutes = require('./routes/mobilePunch');
const visitorRoutes = require('./routes/visitors');
const canteenRoutes = require('./routes/canteen');

// Agent C scope (AGENT_C_PAYROLL_REPORTS_ADMIN.md).
const loanRoutes = require('./routes/loans');
const adHocPaymentRoutes = require('./routes/adHocPayments');
const salaryStructureRoutes = require('./routes/salaryStructures');
const appUserRoutes = require('./routes/appUsers');
const importDataRoutes = require('./routes/importData');
const deviceImportRoutes = require('./routes/deviceImport');
const bonusRoutes = require('./routes/bonuses');
const conveyanceRoutes = require('./routes/conveyance');
const reportRoutes = require('./routes/reports');
const errorLogRoutes = require('./routes/errorLogs');
const backupRoutes = require('./routes/backup');
const adminRoutes = require('./routes/admins');

// Dashboard redesign scope - calendar widget + notes widget, both new
// (see migration_006_dashboard_widgets.sql).
const calendarEventRoutes = require('./routes/calendarEvents');
const dashboardNotesRoutes = require('./routes/dashboardNotes');
// This build batch (migration_015): Shift's remaining rule fields ship
// as new columns on the existing shiftRoutes/shiftAssignmentRoutes
// above, not a new route file. These five are the genuinely new
// resources from that same migration.
const holidayGroupRoutes = require('./routes/holidayGroups');
const employeeCategoryRoutes = require('./routes/employeeCategories');
const { router: geofenceZoneRoutes } = require('./routes/geofenceZones');
const fieldTrackingRoutes = require('./routes/fieldTracking');
const rawPunchRoutes = require('./routes/rawPunches');

const pool = require('./db');
const { classifyError, areaFor, withCode, STATUS_MESSAGES } = require('./utils/errorCatalog');

const app = express();
// Render terminates TLS at its proxy. Without this, req.ip is the proxy's
// address, so the /iclock per-IP rate limit would put every device (and
// every attacker) in ONE shared bucket.
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());

// Platform consoles (Firebase sign-in): /admin (app admin) and /254 (super admin).
// Explicit page routes so /admin and /254 (no trailing slash) serve the page directly;
// only these folders are served statically (the old single-page public/index.html is gone).
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.get('/', (req, res) => res.redirect('/admin'));
app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html')));
app.get('/254', (req, res) => res.sendFile(path.join(PUBLIC_DIR, '254', 'index.html')));
app.use('/admin', express.static(path.join(PUBLIC_DIR, 'admin'), { index: false }));
app.use('/254', express.static(path.join(PUBLIC_DIR, '254'), { index: false }));
app.use('/platform-assets', express.static(path.join(PUBLIC_DIR, 'platform'), { index: false }));

// Friendly errors + codes for EVERY failed response (see utils/errorCatalog.js, ERROR_CODES.md):
// any JSON body with an `error` string and HTTP >= 400 gets a `code` and the code appended to the
// text the user sees: "<message> (Code: WZ-DEV-404)". Routes need no changes.
app.use((req, res, next) => {
    const origJson = res.json.bind(res);
    res.json = (body) => {
        try {
            if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body) && typeof body.error === 'string' && !body.code) {
                const code = `WZ-${areaFor(req.originalUrl)}-${res.statusCode}`;
                const msg = body.error && body.error !== 'Internal server error' ? body.error : (STATUS_MESSAGES[res.statusCode] || STATUS_MESSAGES[500]);
                body = { ...body, message: msg, code, error: withCode(msg, code) };
            }
        } catch (_) { /* never break a response over decoration */ }
        return origJson(body);
    };
    next();
});

app.use('/license', licenseRoutes);
app.use('/panel', panelAdminRoutes);
// Cloud Server (ADMS) - devices push here with no login; locked down inside
// routes/adms.js (registered serial + per-device switch + rate limit).
// Mounted after express.json() on purpose: devices send text/plain, which
// express.json() ignores, and adms.js parses its own text body.
app.use('/iclock', admsRoutes);
app.use('/auth', authRoutes);
app.use('/communications/email', communicationsEmailRoutes);
app.use('/communications/sms', communicationsSmsRoutes);
app.use('/employees', employeeRoutes);
app.use('/attendance', attendanceRoutes);
app.use('/leave-applications', leaveRoutes);
app.use('/tasks', taskRoutes);
app.use('/holidays', holidayRoutes);
app.use('/departments', departmentRoutes);
app.use('/designations', designationRoutes);
app.use('/office-time-policy', officeTimePolicyRoutes);
app.use('/overtime', overtimeRoutes);
app.use('/weekly-off', weeklyOffRoutes);
// Payroll-family routes are locked by default (migration_048): verifyFirebaseToken, then
// requireUnlocked returns 403 unless the company is unlocked or the caller is a platform admin.
app.use('/payroll', verifyFirebaseToken, requireUnlocked, payrollRoutes);
app.use('/statutory-settings', verifyFirebaseToken, requireUnlocked, statutorySettingsRoutes);
app.use('/payroll-payment-window', verifyFirebaseToken, requireUnlocked, paymentWindowRoutes);

// Agent A scope.
app.use('/devices', deviceRoutes);
app.use('/branches', branchRoutes);
app.use('/shifts', shiftRoutes);
app.use('/leave-types', leaveTypeRoutes);
app.use('/work-codes', workCodeRoutes);
app.use('/companies', companyRoutes);

// Agent B scope - appended, existing lines above are untouched per
// FROZEN_CONTRACT_V2.md. '/leave-types' is NOT re-mounted here (see the
// merged leaveTypeRoutes require above) - mounting the same path twice
// would silently shadow one implementation with the other.
app.use('/leave-balances', leaveOpeningRoutes);
app.use('/leave-adjustments', leaveAdjustmentRoutes);
app.use('/shift-assignments', shiftAssignmentRoutes);
app.use('/manual-punches', manualPunchRoutes);
app.use('/mobile-punches', mobilePunchRoutes);
app.use('/visitors', visitorRoutes);
app.use('/canteen', canteenRoutes);

// Agent C scope (Phase 5) - appended, existing app.use(...) lines above untouched.
app.use('/loans', verifyFirebaseToken, requireUnlocked, loanRoutes);
app.use('/ad-hoc-payments', verifyFirebaseToken, requireUnlocked, adHocPaymentRoutes);
app.use('/salary-structures', verifyFirebaseToken, requireUnlocked, salaryStructureRoutes);
app.use('/app-users', appUserRoutes);
app.use('/import', importDataRoutes);
app.use('/device-import', deviceImportRoutes);
app.use('/bonuses', verifyFirebaseToken, requireUnlocked, bonusRoutes);
app.use('/conveyance', verifyFirebaseToken, requireUnlocked, conveyanceRoutes);
app.use('/reports', reportRoutes);
app.use('/error-logs', errorLogRoutes);
app.use('/backup', backupRoutes);
app.use('/admins', adminRoutes);

// Dashboard redesign scope.
app.use('/calendar-events', calendarEventRoutes);
app.use('/dashboard-notes', dashboardNotesRoutes);
app.use('/holiday-groups', holidayGroupRoutes);
app.use('/employee-categories', employeeCategoryRoutes);
app.use('/geofence-zones', verifyFirebaseToken, requireFeature('geofence'), requireUnlocked, geofenceZoneRoutes);
app.use('/field-tracking', verifyFirebaseToken, requireFeature('geofence'), requireUnlocked, fieldTrackingRoutes);
app.use('/raw-punches', rawPunchRoutes);

// Workstream A: lock state (GET any company user / POST platform admins) and platform-admin info.
app.use('/employee-devices', employeeDevicesRouter);
app.use('/device-users', deviceUserCopyRouter);
app.use('/lock-status', lockStatusRoutes.lockStatusRouter);
app.use('/platform', lockStatusRoutes.platformRouter);

app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

// 404 for anything unmatched (after the console pages and all routes above)
app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
});

// Last-resort error handler. Every route is wrapped in asyncHandler, which
// forwards rejected promises here via next(err) instead of throwing - this
// is what turns "one bad query" into a clean 500 response instead of a
// crashed process that takes every company on this server offline.
//
// Agent C addition (View Error Logs, SCREENS.md 10.3): every 500 caught
// here now also gets INSERTed into error_logs, in addition to the
// existing console.error. This insert is deliberately best-effort and
// wrapped in its own try/catch - if the DB itself is what's down (the
// exact scenario CONTEXT.md's crash-safety fix was written for), a
// failed logging attempt must never throw again and re-trigger this same
// handler. req.user may not be set (e.g. the error happened before
// verifyFirebaseToken ran, or on a route with no auth at all) - those
// rows are written with company_id = NULL for the vendor's own
// debugging, and are intentionally excluded from any customer's own
// Error Logs screen (see errorLogs.js) and from Backup export/restore
// (see backup.js).
app.use(async (err, req, res, next) => {
    const c = classifyError(err);
    console.error(`Unhandled error [${c.code}] ${req.method} ${req.originalUrl}:`, err);
    try {
        await pool.query(
            'INSERT INTO error_logs (company_id, route, message, stack) VALUES (?, ?, ?, ?)',
            [req.user?.companyId || null, req.originalUrl || null, `[${c.code}] ${err.sqlMessage || err.message || String(err)}`, err.stack || null]
        );
    } catch (logErr) {
        console.error('Failed to write to error_logs (DB may be unreachable):', logErr);
    }
    if (res.headersSent) return;
    res.status(c.status || 500).json({ error: withCode(c.message, c.code), message: c.message, code: c.code });
});

// Belt-and-braces: catch anything that still somehow slips through
// (e.g. an error thrown outside of any Express request cycle) so the
// process logs it and can be restarted by Render instead of failing silently.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    process.exit(1); // let Render's process manager restart cleanly
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`HRMS API listening on port ${PORT}`));