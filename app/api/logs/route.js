import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getUserSession, isDepartmentManager } from '@/lib/auth';
import { requireDevice } from '@/lib/devices';
import { lastScan, recordedCheckoutJoin, scanTotal } from '@/lib/recorded-checkout';

const sortableColumns = {
  date: 'date',
  name: 'name',
  department: 'department',
  check_in: 'check_in',
  check_out: 'check_out',
  scan_count: 'scan_count',
};

export async function GET(request) {
  try {
    const user = await getUserSession(request);
    if (!user) return NextResponse.json({ error: 'Akses ditolak.' }, { status: 401 });
    if (isDepartmentManager(user.role) && !user.department?.trim()) return NextResponse.json({ error: 'Akun belum memiliki departemen.' }, { status: 403 });

    const searchParams = new URL(request.url).searchParams;
    const device = await requireDevice(searchParams);
    const date = searchParams.get('date');
    const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(searchParams.get('date_from') || '') ? searchParams.get('date_from') : null;
    const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(searchParams.get('date_to') || '') ? searchParams.get('date_to') : null;
    const search = searchParams.get('search');
    const page = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(100, Math.max(1, Number.parseInt(searchParams.get('limit') || '5', 10)));
    const offset = (page - 1) * limit;
    const orderColumn = sortableColumns[searchParams.get('sortCol')] || sortableColumns.date;
    const orderDirection = String(searchParams.get('sortDir') || 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const department = isDepartmentManager(user.role) ? user.department : null;
    const employeeUid = Number.parseInt(searchParams.get('employee_uid') || '', 10);

    // 1. Kondisi untuk attendance_logs
    const attConditions = ['a.device_id = ?'];
    const attParams = [device.id];
    if (date) { attConditions.push('DATE(a.timestamp) = ?'); attParams.push(date); }
    else if (dateFrom && dateTo) { attConditions.push('DATE(a.timestamp) BETWEEN ? AND ?'); attParams.push(dateFrom, dateTo); }
    else attConditions.push('DATE(a.timestamp) = DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR)');
    if (department) { attConditions.push('e.department = ?'); attParams.push(department); }
    if (search) {
      attConditions.push('(e.name LIKE ? OR de.display_name LIKE ? OR CAST(a.uid AS CHAR) = ?)');
      attParams.push(`%${search}%`, `%${search}%`, search);
    }
    if (Number.isInteger(employeeUid)) { attConditions.push('de.employee_uid = ?'); attParams.push(employeeUid); }
    const attWhere = `WHERE ${attConditions.join(' AND ')}`;

    // 2. Kondisi untuk leaves (hari tanpa scan). Hadir yang dicatat Super Admin
    //    dikembalikan dengan bentuk yang sama seperti tap mesin.
    const leaveConditions = ['l.device_id = ?'];
    const leaveParams = [device.id];
    if (date) { leaveConditions.push('l.date = ?'); leaveParams.push(date); }
    else if (dateFrom && dateTo) { leaveConditions.push('l.date BETWEEN ? AND ?'); leaveParams.push(dateFrom, dateTo); }
    else leaveConditions.push('l.date = DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR)');
    if (department) { leaveConditions.push('e.department = ?'); leaveParams.push(department); }
    if (search) {
      leaveConditions.push('(e.name LIKE ? OR CAST(l.uid AS CHAR) = ? OR EXISTS (SELECT 1 FROM device_enrollments de3 WHERE de3.device_id = l.device_id AND de3.employee_uid = l.uid AND CAST(de3.device_uid AS CHAR) = ?) OR (l.type <> \'Hadir\' AND l.type LIKE ?))');
      leaveParams.push(`%${search}%`, search, search, `%${search}%`);
    }
    if (Number.isInteger(employeeUid)) { leaveConditions.push('l.uid = ?'); leaveParams.push(employeeUid); }
    const leaveWhere = `WHERE ${leaveConditions.join(' AND ')}`;

    // Jam hadir yang dicatat Super Admin sebagai baris pindaian (masuk, lalu keluar bila ada),
    // agar panel aktivitas dan angka pindaian sama dengan hari yang berisi tap mesin.
    // Bila hari itu sudah ada scan, hanya jam keluar yang berlaku (lihat lib/recorded-checkout.js).
    const lastScanTime = `(
          SELECT TIME(MAX(a2.timestamp)) FROM attendance_logs a2
          JOIN device_enrollments de2 ON de2.device_id = a2.device_id AND de2.device_uid = a2.uid
          WHERE a2.device_id = l.device_id AND DATE(a2.timestamp) = l.date AND de2.employee_uid = l.uid
        )`;
    const recordedTaps = (conditions, params, limit = '') => query(`
      SELECT CONCAT('leave:', l.id, ':', t.n) AS id,
             (SELECT MIN(de.device_uid) FROM device_enrollments de WHERE de.device_id = l.device_id AND de.employee_uid = l.uid) AS device_uid,
             TIMESTAMP(l.date, CASE WHEN t.n = 1 THEN l.manual_check_in ELSE l.manual_check_out END) AS timestamp,
             0 AS state, e.name, e.department
      FROM leaves l
      JOIN employees e ON e.uid = l.uid
      JOIN (SELECT 1 AS n UNION ALL SELECT 2) t ON t.n = 1 OR l.manual_check_out IS NOT NULL
      WHERE ${conditions.join(' AND ')}
        AND l.type = 'Hadir' AND l.manual_check_in IS NOT NULL
        AND l.id = (SELECT MAX(l2.id) FROM leaves l2 WHERE l2.device_id = l.device_id AND l2.uid = l.uid AND l2.date = l.date)
        AND CASE WHEN t.n = 1 THEN ${lastScanTime} IS NULL
                 ELSE COALESCE(${lastScanTime}, l.manual_check_in) = l.manual_check_in END
      ORDER BY timestamp DESC ${limit}
    `, params);

    // Raw logs untuk panel "Aktivitas Terkini"
    const rawConditions = ['a.device_id = ?'];
    const rawParams = [device.id];
    if (date) { rawConditions.push('DATE(a.timestamp) = ?'); rawParams.push(date); }
    else if (dateFrom && dateTo) { rawConditions.push('DATE(a.timestamp) BETWEEN ? AND ?'); rawParams.push(dateFrom, dateTo); }
    if (department) { rawConditions.push('e.department = ?'); rawParams.push(department); }
    if (search) {
      rawConditions.push('(e.name LIKE ? OR de.display_name LIKE ? OR CAST(a.uid AS CHAR) = ?)');
      rawParams.push(`%${search}%`, `%${search}%`, search);
    }
    if (Number.isInteger(employeeUid)) { rawConditions.push('de.employee_uid = ?'); rawParams.push(employeeUid); }
    const machineLogs = await query(`
      SELECT a.id, a.uid AS device_uid, a.timestamp, a.state,
             COALESCE(e.name, de.display_name) AS name, e.department
      FROM attendance_logs a
      LEFT JOIN device_enrollments de ON de.device_id = a.device_id AND de.device_uid = a.uid
      LEFT JOIN employees e ON e.uid = de.employee_uid
      WHERE ${rawConditions.join(' AND ')}
      ORDER BY a.timestamp DESC LIMIT 100
    `, rawParams);
    // Tanpa filter tanggal, panel ini memuat semua hari; kondisi leaves default-nya hari ini.
    const feedConditions = date || (dateFrom && dateTo) ? leaveConditions : leaveConditions.filter((condition) => !condition.startsWith('l.date = DATE('));
    const rawLogs = [...machineLogs, ...await recordedTaps(feedConditions, leaveParams, 'LIMIT 100')]
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 100);

    const combinedSubquery = `
      SELECT DATE(a.timestamp) AS date,
             MIN(a.uid) AS device_uid,
             MAX(de.employee_uid) AS employee_uid,
             COALESCE(MAX(e.name), MAX(de.display_name)) AS name,
             COALESCE(e.department, '') AS department,
             MIN(a.timestamp) AS check_in,
             ${lastScan} AS check_out,
             ${scanTotal} AS scan_count,
             NULL AS leave_type,
             NULL AS leave_reason
      FROM attendance_logs a
      LEFT JOIN device_enrollments de ON de.device_id = a.device_id AND de.device_uid = a.uid
      LEFT JOIN employees e ON e.uid = de.employee_uid
      ${recordedCheckoutJoin}
      ${attWhere}
      GROUP BY DATE(a.timestamp), COALESCE(CAST(de.employee_uid AS CHAR), CONCAT('device:', a.uid)), e.name, e.department

      UNION ALL

      SELECT l.date AS date,
             (SELECT MIN(de.device_uid) FROM device_enrollments de WHERE de.device_id = l.device_id AND de.employee_uid = l.uid) AS device_uid,
             l.uid AS employee_uid,
             COALESCE(e.name, CONCAT('UID_', l.uid)) AS name,
             COALESCE(e.department, '') AS department,
             CASE WHEN l.type = 'Hadir' AND l.manual_check_in IS NOT NULL THEN TIMESTAMP(l.date, l.manual_check_in) END AS check_in,
             CASE WHEN l.type = 'Hadir' AND l.manual_check_in IS NOT NULL THEN TIMESTAMP(l.date, COALESCE(l.manual_check_out, l.manual_check_in)) END AS check_out,
             CASE WHEN l.type = 'Hadir' THEN (l.manual_check_in IS NOT NULL) + (l.manual_check_out IS NOT NULL) ELSE 0 END AS scan_count,
             CASE WHEN l.type = 'Hadir' AND l.manual_check_in IS NOT NULL THEN NULL ELSE l.type END AS leave_type,
             CASE WHEN l.type = 'Hadir' AND l.manual_check_in IS NOT NULL THEN NULL ELSE l.reason END AS leave_reason
      FROM leaves l
      LEFT JOIN employees e ON e.uid = l.uid
      ${leaveWhere}
      AND l.id = (SELECT MAX(l2.id) FROM leaves l2 WHERE l2.device_id = l.device_id AND l2.uid = l.uid AND l2.date = l.date)
      AND NOT EXISTS (
        SELECT 1 FROM attendance_logs a2
        LEFT JOIN device_enrollments de2 ON de2.device_id = a2.device_id AND de2.device_uid = a2.uid
        WHERE a2.device_id = l.device_id
          AND DATE(a2.timestamp) = l.date
          AND de2.employee_uid = l.uid
      )
    `;

    const unionParams = [...attParams, ...leaveParams];

    const report = await query(`
      SELECT * FROM (${combinedSubquery}) AS combined_report
      ORDER BY ${orderColumn} ${orderDirection}, name ASC
      LIMIT ? OFFSET ?
    `, [...unionParams, limit, offset]);

    const [{ count }] = await query(`
      SELECT COUNT(*) AS count FROM (${combinedSubquery}) AS grouped
    `, unionParams);

    const [metrics] = await query(`
      SELECT COUNT(*) AS totalScansToday,
             SUM(CASE WHEN e.uid IS NOT NULL THEN 1 ELSE 0 END) AS authorized,
             SUM(CASE WHEN e.uid IS NULL THEN 1 ELSE 0 END) AS unauthorized
      FROM attendance_logs a
      LEFT JOIN device_enrollments de ON de.device_id = a.device_id AND de.device_uid = a.uid
      LEFT JOIN employees e ON e.uid = de.employee_uid
      WHERE a.device_id = ? AND DATE(a.timestamp) = DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR)${department ? ' AND e.department = ?' : ''}
    `, department ? [device.id, department] : [device.id]);

    const recordedToday = (await recordedTaps(
      ['l.device_id = ?', 'l.date = DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR)', ...(department ? ['e.department = ?'] : [])],
      department ? [device.id, department] : [device.id]
    )).length;

    const missingDepartment = department ? 'AND e.department = ?' : '';
    const missingParams = [date || null, date || null, device.id];
    if (department) missingParams.push(department);
    // Pejuang dengan jam hadir tercatat sudah hadir, sama seperti yang tap di mesin.
    const missingAttendance = await query(`
      SELECT e.uid, e.name, COALESCE(e.department, '') AS department,
             MAX(l.id) AS status_id,
             MAX(l.type) AS status_type,
             MAX(l.reason) AS status_reason
      FROM device_enrollments de
      JOIN employees e ON e.uid = de.employee_uid
      LEFT JOIN leaves l
        ON l.device_id = de.device_id
       AND l.uid = e.uid
       AND l.date = COALESCE(?, DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR))
       AND l.id = (SELECT MAX(l2.id) FROM leaves l2 WHERE l2.device_id = l.device_id AND l2.uid = l.uid AND l2.date = l.date)
      LEFT JOIN attendance_logs a2
        ON a2.device_id = de.device_id
       AND a2.uid = de.device_uid
       AND DATE(a2.timestamp) = COALESCE(?, DATE(UTC_TIMESTAMP() + INTERVAL 7 HOUR))
      WHERE de.device_id = ?
        AND de.employee_uid IS NOT NULL
        ${missingDepartment}
      GROUP BY e.uid, e.name, e.department
      HAVING COUNT(a2.id) = 0 AND MAX(l.manual_check_in) IS NULL
      ORDER BY e.name ASC
    `, missingParams);

    return NextResponse.json({
      device: { id: device.id, code: device.code, name: device.name, segment: device.segment_name },
      data: rawLogs,
      report,
      missingAttendance,
      pagination: { page, totalPages: Math.max(1, Math.ceil(Number(count) / limit)), totalItems: Number(count) },
      metrics: {
        totalScansToday: Number(metrics.totalScansToday || 0) + recordedToday,
        authorized: Number(metrics.authorized || 0) + recordedToday,
        unauthorized: Number(metrics.unauthorized || 0),
      },
    });
  } catch (error) {
    return NextResponse.json({ error: error.message || 'Gagal memuat data presensi.' }, { status: error.status || 500 });
  }
}
