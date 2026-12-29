const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const mysql = require('mysql2/promise');
const { execFileSync } = require('node:child_process');

const port = Number(process.env.ATTENDANCE_AUDIT_PORT || 0);

test('attendance queries and department isolation on an isolated MySQL instance', { skip: !port }, async () => {
  const root = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
  const [[server]] = await root.query('SELECT @@port AS port, @@datadir AS datadir');
  assert.equal(Number(server.port), port);
  assert.match(server.datadir, /attendance-audit-/i);
  const database = `attendance_audit_${Date.now()}`;
  await root.query(`CREATE DATABASE \`${database}\``);
  await root.end();
  const pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', database, connectionLimit: 5 });
  const query = async (sql, args) => (await pool.query(sql, args))[0];
  try {
    for (const sql of [
      'CREATE TABLE employees (uid INT PRIMARY KEY, name VARCHAR(255), department VARCHAR(255))',
      'CREATE TABLE device_enrollments (id INT PRIMARY KEY AUTO_INCREMENT, device_id INT, device_uid INT, employee_uid INT, display_name VARCHAR(255))',
      'CREATE TABLE attendance_logs (id INT PRIMARY KEY AUTO_INCREMENT, device_id INT, uid INT, timestamp DATETIME, state INT DEFAULT 0)',
      'CREATE TABLE leaves (id INT PRIMARY KEY AUTO_INCREMENT, device_id INT, uid INT, date DATE, type VARCHAR(50), reason TEXT)',
      'CREATE TABLE login_attempt_limits (account_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, attempts INT UNSIGNED NOT NULL, window_start DATETIME NOT NULL, INDEX idx_login_attempt_window (window_start)) ENGINE=InnoDB',
      'CREATE TABLE admins (id INT PRIMARY KEY AUTO_INCREMENT, username VARCHAR(255) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL, role VARCHAR(50), department VARCHAR(255))',
    ]) await query(sql);
    const env = { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'root', DB_PASSWORD: '', DB_NAME: database };
    execFileSync(process.execPath, ['scripts/migrate-manual-attendance.js'], { env });
    execFileSync(process.execPath, ['scripts/migrate-manual-attendance.js'], { env });
    const [[{ today }]] = await pool.query("SELECT DATE_FORMAT(UTC_TIMESTAMP() + INTERVAL 7 HOUR, '%Y-%m-%d') AS today");
    await query("INSERT INTO employees VALUES (1,'Nama Sama','Teknik'),(2,'Nama Sama','Teknik'),(3,'Lain','SDM')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (2,11,1,'A'),(2,14,1,'A2'),(2,12,2,'B'),(2,13,3,'C'),(2,2,NULL,'Unmapped'),(3,11,3,'Other')");
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (2,11,?),(2,14,?),(2,2,?),(3,11,?)', [`${today} 08:00:00`, `${today} 16:00:00`, `${today} 09:00:00`, `${today} 10:00:00`]);
    await query("INSERT INTO leaves (device_id,uid,date,type,reason) VALUES (2,2,?,'Izin','old'),(2,2,?,'Alfa','new'),(2,3,?,'Sakit','other department')", [today, today, today]);

    const user = { role: 'kepala_divisi', department: 'Teknik' };
    const dependencies = {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status || 200 }) } },
      '@/lib/db': { query, getPool: () => pool },
      '@/lib/auth': { getUserSession: async () => user, isDepartmentManager: (role) => ['manager', 'kepala_divisi', 'kepala_subdivisi'].includes(role) },
      '@/lib/devices': { requireDevice: async (params) => ({ id: Number(params.get('device_id')), name: 'Test', code: 'T' }) },
      '@/lib/events': { emitRealtimeEvent() {} },
    };
    async function load(path) {
      const source = new vm.SourceTextModule(fs.readFileSync(path, 'utf8'), { importModuleDynamically: (specifier) => import(specifier) });
      await source.link((specifier) => {
        const values = dependencies[specifier];
        return new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); });
      });
      await source.evaluate();
      return source.namespace;
    }

    dependencies['@/lib/attendance-rules'] = { ...await load('lib/attendance-rules.js') };
    dependencies['@/lib/recorded-time'] = { ...await load('lib/recorded-time.js') };
    const report = await load('lib/attendance-report.js');
    const rows = await report.getAttendanceReport({ deviceId: 2, user, dateFrom: today, dateTo: today, department: user.department });
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((row) => row.employee_key)).size, 2);
    assert.equal(rows.find((row) => row.employee_key === '1').jam_keluar, '16:00');
    assert.equal(rows.find((row) => row.employee_key === '2').leave_type, 'Alfa');

    const logs = await load('app/api/logs/route.js');
    const logResponse = await logs.GET({ url: `http://localhost/api/logs?device_id=2&date=${today}&limit=100` });
    assert.equal(logResponse.status, 200, logResponse.body.error);
    assert.equal(logResponse.body.report.length, 2);
    assert.equal(logResponse.body.missingAttendance.length, 1);
    assert.equal(logResponse.body.missingAttendance[0].status_type, 'Alfa');

    const recap = await load('app/api/employees/[uid]/recap/route.js');
    const recapResponse = await recap.GET({ url: 'http://localhost/api/employees/1/recap?device_id=2&period=weekly' }, { params: Promise.resolve({ uid: '1' }) });
    assert.equal(recapResponse.status, 200, recapResponse.body.error);
    const day = recapResponse.body.daily.find((entry) => entry.date === today);
    assert.equal(day.status, 'Hadir');
    assert.equal(day.check_in, '08:00');
    assert.equal(day.check_out, '16:00');
    const denied = await recap.GET({ url: 'http://localhost/api/employees/3/recap?device_id=2' }, { params: Promise.resolve({ uid: '3' }) });
    assert.equal(denied.status, 404);

    const stats = await load('app/api/stats/route.js');
    const statsResponse = await stats.GET({ url: 'http://localhost/api/stats?device_id=2' });
    assert.equal(statsResponse.status, 200, statsResponse.body.error);
    const summary = statsResponse.body.data.find((entry) => entry.date === today);
    assert.equal(summary.hadir, 1);
    assert.equal(summary.alfa, 1);
    assert.equal(summary.sakit, 0);

    const leaves = await load('app/api/leaves/route.js');
    const save = (uid, type, extra = {}) => leaves.POST({ url: 'http://localhost/api/leaves?device_id=2', json: async () => ({ uid, date: today, type, check_in: '08:15', check_out: '16:30', ...extra }) });
    assert.equal((await save(3, 'Alfa')).status, 404);
    assert.equal((await save(1, 'Alfa')).status, 409);
    assert.equal((await save(2, 'Hadir')).status, 403);
    user.role = 'superadmin';
    user.username = 'super-tester';
    assert.equal((await save(2, 'Hadir')).status, 409);
    assert.equal((await save(2, 'Hadir', { replace: true })).status, 200);
    user.role = 'kepala_divisi';
    assert.equal((await save(2, 'Alfa')).status, 403);
    const [savedPresence] = await query('SELECT manual_by FROM leaves WHERE device_id = 2 AND uid = 2 AND date = ? LIMIT 1', [today]);
    assert.equal(savedPresence.manual_by, 'super-tester');
    const updated = await report.getAttendanceReport({ deviceId: 2, user, dateFrom: today, dateTo: today, department: user.department });
    assert.equal(updated.find((row) => row.employee_key === '2').leave_type, null);
    assert.equal(Number(updated.find((row) => row.employee_key === '2').total_scan), 2);
    assert.equal(updated.find((row) => row.employee_key === '2').jam_masuk, '08:15');
    assert.equal(updated.find((row) => row.employee_key === '2').jam_keluar, '16:30');
    assert.equal(Number(updated.find((row) => row.employee_key === '2').dur_min), 495);
    const manualRecap = await recap.GET({ url: 'http://localhost/api/employees/2/recap?device_id=2&period=weekly' }, { params: Promise.resolve({ uid: '2' }) });
    assert.equal(manualRecap.body.daily.find((entry) => entry.date === today).check_in, '08:15');
    assert.equal(manualRecap.body.daily.find((entry) => entry.date === today).check_out, '16:30');
    const manualLogs = await logs.GET({ url: `http://localhost/api/logs?device_id=2&date=${today}&limit=100` });
    const manualLog = manualLogs.body.report.find((entry) => entry.employee_uid === 2);
    assert.equal(manualLog.leave_type, null);
    assert.equal(Number(manualLog.scan_count), 2);
    assert.ok(!manualLogs.body.missingAttendance.some((entry) => entry.uid === 2));
    user.role = 'superadmin';
    const superLogs = await logs.GET({ url: `http://localhost/api/logs?device_id=2&date=${today}&limit=100` });
    assert.ok(!superLogs.body.missingAttendance.some((entry) => entry.uid === 2));
    user.role = 'kepala_divisi';
    const manualStats = await stats.GET({ url: 'http://localhost/api/stats?device_id=2' });
    assert.equal(manualStats.body.data.find((entry) => entry.date === today).hadir, 2);
    dependencies['@/lib/attendance-report'] = { getAttendanceReport: report.getAttendanceReport };
    const pdf = await load('app/api/pdf/route.js');
    const pdfResponse = await pdf.GET({ url: `http://localhost/api/pdf?device_id=2&date_from=${today}&date_to=${today}` });
    assert.equal(pdfResponse.status, 200, pdfResponse.body?.error);
    const pdfHtml = await pdfResponse.text();
    assert.doesNotMatch(pdfHtml, /manual/i);
    assert.equal(pdfHtml.match(/>Hadir Penuh</g).length, 2);
    assert.match(pdfHtml, /08:15/);
    assert.match(pdfHtml, /16:30/);
    assert.doesNotMatch(pdfHtml, /other department/);
    const excel = await load('app/api/export/route.js');
    const excelResponse = await excel.GET({ url: `http://localhost/api/export?device_id=2&date_from=${today}&date_to=${today}` });
    assert.equal(excelResponse.status, 200, excelResponse.body?.error);
    const xlsx = await import('xlsx');
    const workbook = xlsx.read(Buffer.from(await excelResponse.arrayBuffer()), { type: 'buffer' });
    const cells = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 }).flat();
    assert.equal(cells.filter((value) => value === 'Nama Sama').length, 2);
    assert.ok(cells.includes('08:15'));
    assert.ok(!cells.some((value) => /manual/i.test(String(value))));
    assert.ok(cells.includes('16:30'));
    assert.ok(!cells.includes('Lain'));

    // Jam yang sama dari mesin dan dari Super Admin harus menghasilkan data yang identik.
    await query("INSERT INTO employees VALUES (21,'Kembar','Uji'),(22,'Kembar','Uji'),(23,'Kembar','Uji'),(24,'Kembar','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (4,21,21,'K'),(4,22,22,'K'),(4,23,23,'K'),(4,24,24,'K')");
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (4,21,?),(4,21,?),(4,23,?)', [`${today} 07:30:00`, `${today} 15:45:00`, `${today} 07:30:00`]);
    user.role = 'superadmin';
    for (const [uid, check_out] of [[22, '15:45'], [24, '']]) {
      const saved = await leaves.POST({ url: 'http://localhost/api/leaves?device_id=4', json: async () => ({ uid, date: today, type: 'Hadir', check_in: '07:30', check_out, reason: 'catatan internal' }) });
      assert.equal(saved.status, 200, saved.body.error);
    }
    const twinReport = await report.getAttendanceReport({ deviceId: 4, user, dateFrom: today, dateTo: today });
    const twinBody = (await logs.GET({ url: `http://localhost/api/logs?device_id=4&date=${today}&limit=100` })).body;
    const twinLogs = twinBody.report;
    assert.deepEqual(twinBody.metrics, { totalScansToday: 6, authorized: 6, unauthorized: 0 });
    assert.equal(twinBody.missingAttendance.length, 0);
    const feed = (body, uid) => body.data.filter((entry) => entry.device_uid === uid).map(({ id, device_uid, ...entry }) => (assert.ok(id), assert.ok(device_uid), entry));
    const undated = (await logs.GET({ url: 'http://localhost/api/logs?device_id=4&limit=100' })).body;
    for (const body of [twinBody, undated]) {
      assert.equal(body.data.length, 6);
      assert.equal(new Set(body.data.map((entry) => entry.id)).size, 6);
      assert.deepEqual(feed(body, 22), feed(body, 21));
      assert.deepEqual(feed(body, 24), feed(body, 23));
    }
    for (const [machine, recorded] of [[21, 22], [23, 24]]) {
      const reportRow = (uid) => { const row = { ...twinReport.find((entry) => entry.employee_key === String(uid)) }; delete row.employee_key; return row; };
      assert.deepEqual(reportRow(recorded), reportRow(machine));
      const logRow = (uid) => { const row = { ...twinLogs.find((entry) => entry.employee_uid === uid) }; delete row.employee_uid; delete row.device_uid; return row; };
      assert.deepEqual(logRow(recorded), logRow(machine));
      const recapDay = async (uid) => (await recap.GET({ url: `http://localhost/api/employees/${uid}/recap?device_id=4&period=weekly` }, { params: Promise.resolve({ uid: String(uid) }) })).body.daily.find((entry) => entry.date === today);
      assert.deepEqual(await recapDay(recorded), await recapDay(machine));
    }
    const twinExcel = await excel.GET({ url: `http://localhost/api/export?device_id=4&date_from=${today}&date_to=${today}` });
    const twinBook = xlsx.read(Buffer.from(await twinExcel.arrayBuffer()), { type: 'buffer' });
    const twinRows = xlsx.utils.sheet_to_json(twinBook.Sheets[twinBook.SheetNames[0]], { header: 1 }).filter((row) => row[1] === 'Kembar').map((row) => JSON.stringify(row.slice(1)));
    assert.equal(twinRows.length, 4);
    assert.equal(new Set(twinRows).size, 2);
    const [audit] = await query('SELECT manual_by, reason FROM leaves WHERE device_id = 4 AND uid = 22');
    assert.deepEqual({ ...audit }, { manual_by: 'super-tester', reason: 'catatan internal' });

    // Tap masuk di mesin + jam keluar dari Super Admin = dua tap di mesin.
    await query("INSERT INTO employees VALUES (31,'Kembar','Uji'),(32,'Kembar','Uji'),(33,'Kembar','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (5,131,31,'K'),(5,132,32,'K'),(5,133,33,'K')");
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,131,?),(5,131,?),(5,132,?),(5,133,?)', [`${today} 07:30:12`, `${today} 15:45:00`, `${today} 07:30:12`, `${today} 07:30:12`]);
    const checkOut = (uid, check_out, device = 5, extra = {}) => leaves.POST({ url: `http://localhost/api/leaves?device_id=${device}`, json: async () => ({ uid, date: today, type: 'Hadir', check_out, ...extra }) });
    assert.equal((await checkOut(31, '17:00')).status, 409);
    assert.equal((await checkOut(32, '07:30')).status, 422);
    assert.equal((await checkOut(32, '15:00')).status, 200);
    // Isian kedua tidak menimpa jam lama tanpa persetujuan; isian yang sama tidak perlu bertanya.
    const refused = await checkOut(32, '15:45');
    assert.equal(refused.status, 409);
    assert.equal(refused.body.needs_confirmation, true);
    assert.match(refused.body.error, /Hadir 07:30–15:00/);
    assert.equal((await query("SELECT TIME_FORMAT(manual_check_out, '%H:%i') AS t FROM leaves WHERE device_id = 5 AND uid = 32"))[0].t, '15:00');
    assert.equal((await checkOut(32, '15:00')).status, 200);
    assert.equal((await checkOut(32, '15:45', 5, { replace: true })).status, 200);
    const snapshot = async (uid, people = 3) => {
      const { employee_key, ...reportRow } = (await report.getAttendanceReport({ deviceId: 5, user, dateFrom: today, dateTo: today })).find((entry) => entry.employee_key === String(uid));
      const { body } = await logs.GET({ url: `http://localhost/api/logs?device_id=5&date=${today}&limit=100` });
      const { employee_uid, device_uid, ...logRow } = body.report.find((entry) => entry.employee_uid === uid);
      const recapDay = (await recap.GET({ url: `http://localhost/api/employees/${uid}/recap?device_id=5&period=weekly` }, { params: Promise.resolve({ uid: String(uid) }) })).body.daily.find((entry) => entry.date === today);
      assert.equal(body.report.length, people);
      return { reportRow, logRow, recapDay, feed: feed(body, uid + 100), metrics: body.metrics, missing: body.missingAttendance.length };
    };
    assert.deepEqual(await snapshot(32), await snapshot(31));
    assert.deepEqual((await snapshot(31)).metrics, { totalScansToday: 5, authorized: 5, unauthorized: 0 });
    const outExcel = await excel.GET({ url: `http://localhost/api/export?device_id=5&date_from=${today}&date_to=${today}` });
    const outBook = xlsx.read(Buffer.from(await outExcel.arrayBuffer()), { type: 'buffer' });
    const outRows = xlsx.utils.sheet_to_json(outBook.Sheets[outBook.SheetNames[0]], { header: 1 }).filter((row) => row[1] === 'Kembar').map((row) => JSON.stringify(row.slice(1)));
    assert.equal(outRows.length, 3);
    assert.equal(outRows.filter((row) => row.includes('15:45') && row.includes('8j 14m')).length, 2);
    assert.equal(new Set(outRows).size, 2);
    // Log mesin tidak disentuh, pencatat tersimpan, dan tap mesin yang datang belakangan menang.
    assert.equal((await query('SELECT COUNT(*) AS n FROM attendance_logs WHERE uid = 132'))[0].n, 1);
    assert.equal((await query('SELECT manual_by FROM leaves WHERE device_id = 5 AND uid = 32'))[0].manual_by, 'super-tester');
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,132,?)', [`${today} 15:20:00`]);
    const late = await snapshot(32);
    assert.equal(late.reportRow.jam_keluar, '15:20');
    assert.equal(late.recapDay.check_out, '15:20');
    assert.equal(late.recapDay.scan_count, 2);
    assert.equal(late.feed.length, 2);
    // Tap ganda saat masuk: jam keluar masih dapat diisi dan sama dengan tiga tap mesin.
    await query("INSERT INTO employees VALUES (41,'Ganda','Uji'),(42,'Ganda','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (5,141,41,'G'),(5,142,42,'G')");
    for (const time of ['07:30:05', '07:31:10']) await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,141,?),(5,142,?)', [`${today} ${time}`, `${today} ${time}`]);
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,141,?)', [`${today} 15:45:00`]);
    assert.equal((await checkOut(42, '07:31')).status, 422);
    assert.equal((await checkOut(42, '15:45')).status, 200);
    const [double, machine] = [await snapshot(42, 5), await snapshot(41, 5)];
    assert.deepEqual(double, machine);
    assert.equal(machine.reportRow.jam_masuk, '07:30');
    assert.equal(machine.reportRow.jam_keluar, '15:45');
    assert.equal(machine.recapDay.scan_count, 3);
    // Tap pulang terbaca sebagai masuk: jam masuk dilengkapi dan sama dengan tap mesin.
    await query("INSERT INTO employees VALUES (61,'Malam','Uji'),(62,'Malam','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (5,161,61,'M'),(5,162,62,'M')");
    for (const time of ['22:28:24', '22:28:31']) await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,161,?),(5,162,?)', [`${today} ${time}`, `${today} ${time}`]);
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,161,?)', [`${today} 14:05:00`]);
    const checkIn = (uid, check_in, extra = {}, device = 5) => leaves.POST({ url: `http://localhost/api/leaves?device_id=${device}`, json: async () => ({ uid, date: today, type: 'Hadir', check_in, ...extra }) });
    assert.equal((await checkIn(61, '13:00')).status, 409);
    assert.equal((await checkIn(62, '22:28')).status, 422);
    assert.equal((await checkIn(62, '13:00')).status, 200);
    assert.equal((await checkIn(62, '14:05')).status, 409);
    assert.equal((await checkIn(62, '14:05', { replace: true })).status, 200);
    assert.deepEqual(await snapshot(62, 7), await snapshot(61, 7));
    const evening = await snapshot(62, 7);
    assert.deepEqual([evening.reportRow.jam_masuk, evening.reportRow.jam_keluar, evening.recapDay.scan_count, evening.feed.length], ['14:05', '22:28', 3, 3]);
    // Tap masuk asli yang baru tersinkron menggantikan jam masuk yang dilengkapi.
    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,162,?)', [`${today} 14:20:00`]);
    const synced = await snapshot(62, 7);
    assert.deepEqual([synced.reportRow.jam_masuk, synced.recapDay.check_in, synced.recapDay.scan_count, synced.feed.length], ['14:20', '14:20', 3, 3]);
    // Tap susulan di dekat jam yang sudah ada tidak menghilangkan jam yang dilengkapi.
    await query("INSERT INTO employees VALUES (71,'Susulan','Uji'),(72,'Susulan','Uji'),(73,'Susulan','Uji'),(74,'Susulan','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (5,171,71,'S'),(5,172,72,'S'),(5,173,73,'S'),(5,174,74,'S')");
    const tap = (uid, time) => query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (5,?,?)', [uid + 100, `${today} ${time}`]);
    const times = async (uid, people) => { const s = await snapshot(uid, people); assert.equal(s.recapDay.check_in, s.reportRow.jam_masuk); assert.equal(s.recapDay.check_out, s.reportRow.jam_keluar); assert.equal(s.feed.length, s.recapDay.scan_count); return [s.reportRow.jam_masuk, s.reportRow.jam_keluar, s.recapDay.scan_count]; };
    await tap(71, '07:30:12');
    assert.equal((await checkOut(71, '16:00')).status, 200);
    await tap(71, '07:33:40');
    assert.deepEqual(await times(71, 8), ['07:30', '16:00', 3]);
    await tap(72, '16:10:12');
    assert.equal((await checkIn(72, '07:30')).status, 200);
    await tap(72, '16:12:40');
    assert.deepEqual(await times(72, 9), ['07:30', '16:12', 3]);
    // Jam masuk dicatat manual, lalu tap pulang asli masuk dari mesin: keduanya dipakai.
    assert.equal((await checkIn(73, '07:30')).status, 200);
    await tap(73, '16:05:00');
    assert.deepEqual(await times(73, 10), ['07:30', '16:05', 2]);
    // Masuk dan keluar dicatat manual, lalu hanya tap masuk asli yang muncul.
    assert.equal((await checkIn(74, '07:30', { check_out: '16:00' })).status, 200);
    await tap(74, '07:25:00');
    assert.deepEqual(await times(74, 11), ['07:25', '16:00', 2]);
    // Setelah tap mesin lengkap, seluruhnya memakai mesin.
    await tap(74, '15:40:00');
    assert.deepEqual(await times(74, 11), ['07:25', '15:40', 2]);
    await query("INSERT INTO employees VALUES (63,'Catat','Uji')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (6,163,63,'C')");
    // Keterangan Izin tidak berubah menjadi Hadir tanpa persetujuan.
    await query("INSERT INTO leaves (device_id,uid,date,type,reason) VALUES (6,63,?,'Izin','surat')", [today]);
    const overLeave = await checkIn(63, '08:00', {}, 6);
    assert.equal(overLeave.status, 409);
    assert.match(overLeave.body.error, /Izin \("surat"\)/);
    await query('DELETE FROM leaves WHERE device_id = 6 AND uid = 63');
    // Tanpa tap mesin: jam yang dicatat Super Admin dapat dijadikan jam keluar.
    assert.equal((await checkIn(63, '08:00', { complete: 'check_in' }, 6)).status, 422);
    assert.equal((await checkIn(63, '16:00', {}, 6)).status, 200);
    assert.equal((await checkIn(63, '08:00', { complete: 'check_in' }, 6)).status, 200);
    const [turned] = await query("SELECT TIME_FORMAT(manual_check_in, '%H:%i') AS masuk, TIME_FORMAT(manual_check_out, '%H:%i') AS keluar FROM leaves WHERE device_id = 6 AND uid = 63");
    assert.deepEqual({ ...turned }, { masuk: '08:00', keluar: '16:00' });
    assert.equal((await checkIn(63, '07:00', { complete: 'check_in' }, 6)).status, 422);
    // Masuk juga dari Super Admin: jam keluar menyusul tanpa menghapus jam masuk dan catatan.
    assert.equal((await checkOut(24, '15:45', 4)).status, 200);
    const [completed] = await query("SELECT TIME_FORMAT(manual_check_in, '%H:%i') AS masuk, TIME_FORMAT(manual_check_out, '%H:%i') AS keluar, reason FROM leaves WHERE device_id = 4 AND uid = 24");
    assert.deepEqual({ ...completed }, { masuk: '07:30', keluar: '15:45', reason: 'catatan internal' });
    user.role = 'kepala_divisi';

    await query('INSERT INTO attendance_logs (device_id,uid,timestamp) VALUES (2,12,?)', [`${today} 09:00:00`]);
    const afterTap = await report.getAttendanceReport({ deviceId: 2, user, dateFrom: today, dateTo: today, department: user.department });
    const personTwo = afterTap.filter((row) => row.employee_key === '2');
    assert.equal(personTwo.length, 1);
    assert.equal(personTwo[0].leave_type, null);
    assert.equal(personTwo[0].jam_masuk, '09:00');
    assert.equal(personTwo[0].jam_keluar, '16:30');

    await query("INSERT INTO employees VALUES (4,'Concurrent','Teknik')");
    await query("INSERT INTO device_enrollments (device_id,device_uid,employee_uid,display_name) VALUES (2,15,4,'Concurrent')");
    const results = await Promise.all([save(4, 'Sakit'), save(4, 'Izin')]);
    // Dua orang menyimpan bersamaan: yang kedua diberi tahu, bukan menimpa diam-diam.
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const [{ count }] = await query('SELECT COUNT(*) AS count FROM leaves WHERE device_id = 2 AND uid = 4 AND date = ?', [today]);
    assert.equal(count, 1);

    dependencies['node:crypto'] = require('node:crypto');
    const limiter = await load('lib/login-rate-limit.js');
    const secret = Buffer.from('test-only-secret-at-least-32-characters');
    const attempts = await Promise.all(Array.from({ length: 12 }, () => limiter.recordLoginAttempt('account:1', secret)));
    assert.equal(attempts.filter((item) => item.allowed).length, 10);
    assert.equal(attempts.filter((item) => !item.allowed).length, 2);
    await limiter.clearLoginAttempts(attempts[0].key);
    assert.equal((await limiter.recordLoginAttempt('account:1', secret)).allowed, true);

    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-only-secret-at-least-32-characters';
    try {
      dependencies['jose'] = await import('jose');
      dependencies['node:crypto'] = { ...require('node:crypto'), default: require('node:crypto') };
      dependencies['node:util'] = require('node:util');
      const auth = await load('lib/auth.js');
      const passwords = await load('lib/password.js');
      dependencies['@/lib/auth'] = auth;
      dependencies['@/lib/password'] = passwords;
      dependencies['@/lib/login-rate-limit'] = limiter;
      dependencies['next/server'] = { NextResponse: { json: (body, init = {}) => ({ body, status: init.status || 200, cookies: { set(name, value) { this[name] = value; } } }) } };
      const login = await load('app/api/auth/login/route.js');
      await query('INSERT INTO admins (username,password,role,department) VALUES (?,?,?,?)', ['dummy', await passwords.hashPassword('dummy-password-123'), 'kepala_divisi', 'Teknik']);
      const loginRequest = (password) => ({ json: async () => ({ username: 'dummy', password }) });
      const loggedIn = await login.POST(loginRequest('dummy-password-123'));
      assert.equal(loggedIn.status, 200, loggedIn.body.error);
      const sessionRequest = { cookies: { get: () => ({ value: loggedIn.cookies.auth_token }) } };
      assert.equal((await auth.getUserSession(sessionRequest)).department, 'Teknik');
      await query('UPDATE admins SET password = ? WHERE username = ?', [await passwords.hashPassword('different-password-123'), 'dummy']);
      assert.equal(await auth.getUserSession(sessionRequest), null);
      for (let i = 0; i < 10; i++) assert.equal((await login.POST(loginRequest('incorrect'))).status, 401);
      assert.equal((await login.POST(loginRequest('incorrect'))).status, 429);
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  } finally {
    await pool.end();
  }
});
