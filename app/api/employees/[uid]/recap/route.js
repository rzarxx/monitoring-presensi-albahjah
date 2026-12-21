import { NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getUserSession, isDepartmentManager } from '@/lib/auth';
import { requireDevice } from '@/lib/devices';
import { lastScan, recordedCheckoutJoin, scanTotal } from '@/lib/recorded-checkout';

const jakartaFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
});

function jakartaToday() {
  const parts = jakartaFormatter.formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function dateRange(period) {
  const today = jakartaToday();
  const [year, month, day] = today.split('-').map(Number);
  const end = new Date(Date.UTC(year, month - 1, day));
  const start = period === 'monthly'
    ? new Date(Date.UTC(year, month - 1, 1))
    : new Date(end.getTime() - 6 * 24 * 60 * 60 * 1000);
  const dates = [];
  for (let cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    dates.push(cursor.toISOString().slice(0, 10));
  }
  return { from: dates[0], to: today, dates };
}

export async function GET(request, context) {
  try {
    const user = await getUserSession(request);
    if (!user) return NextResponse.json({ error: 'Akses ditolak.' }, { status: 401 });
    if (isDepartmentManager(user.role) && !user.department?.trim()) return NextResponse.json({ error: 'Akun belum memiliki departemen.' }, { status: 403 });

    const { uid: rawUid } = await context.params;
    const uid = Number.parseInt(rawUid, 10);
    if (!Number.isInteger(uid) || uid < 1) return NextResponse.json({ error: 'Pejuang tidak valid.' }, { status: 400 });

    const params = new URL(request.url).searchParams;
    const period = params.get('period') === 'monthly' ? 'monthly' : 'weekly';
    const device = await requireDevice(params);
    const employees = await query(
      `SELECT uid, name, COALESCE(department, '') AS department FROM employees WHERE uid = ?${isDepartmentManager(user.role) ? ' AND department = ?' : ''}`,
      isDepartmentManager(user.role) ? [uid, user.department] : [uid]
    );
    if (!employees[0]) return NextResponse.json({ error: 'Pejuang tidak ditemukan atau di luar akses Anda.' }, { status: 404 });

    const range = dateRange(period);
    const attendance = await query(`
      SELECT DATE_FORMAT(a.timestamp, '%Y-%m-%d') AS date, ${scanTotal} AS scan_count,
             DATE_FORMAT(MIN(a.timestamp), '%H:%i') AS check_in,
             CASE WHEN MIN(a.timestamp) < ${lastScan} THEN DATE_FORMAT(${lastScan}, '%H:%i') ELSE NULL END AS check_out
      FROM attendance_logs a
      JOIN device_enrollments de ON de.device_id = a.device_id AND de.device_uid = a.uid
      ${recordedCheckoutJoin}
      WHERE a.device_id = ? AND de.employee_uid = ? AND DATE(a.timestamp) BETWEEN ? AND ?
      GROUP BY DATE_FORMAT(a.timestamp, '%Y-%m-%d')
    `, [device.id, uid, range.from, range.to]);
    const leaves = await query(`
      SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date, type, reason,
             DATE_FORMAT(manual_check_in, '%H:%i') AS manual_check_in,
             DATE_FORMAT(manual_check_out, '%H:%i') AS manual_check_out
      FROM leaves
      WHERE device_id = ? AND uid = ? AND date BETWEEN ? AND ?
      ORDER BY id ASC
    `, [device.id, uid, range.from, range.to]);

    const byDate = new Map(attendance.map((row) => [row.date, row]));
    const leaveByDate = new Map(leaves.map((row) => [String(row.date).slice(0, 10), row]));
    const daily = range.dates.map((date) => {
      const scans = byDate.get(date);
      const leave = leaveByDate.get(date);
      // Hadir yang dicatat Super Admin tampil sama seperti tap mesin.
      const recorded = !scans && leave?.type === 'Hadir' && leave.manual_check_in ? leave : null;
      const scanCount = recorded ? (recorded.manual_check_out ? 2 : 1) : Number(scans?.scan_count || 0);
      return {
        date,
        status: scanCount ? 'Hadir' : leave?.type || 'Belum tercatat',
        scan_count: scanCount,
        check_in: scans?.check_in || recorded?.manual_check_in || null,
        check_out: scans?.check_out || recorded?.manual_check_out || null,
        reason: scanCount ? '' : leave?.reason || '',
      };
    });
    const summary = daily.reduce((total, day) => {
      if (day.status === 'Hadir') total.hadir++;
      else if (day.status === 'Izin') total.izin++;
      else if (day.status === 'Sakit') total.sakit++;
      else if (day.status === 'Alfa') total.alfa++;
      else if (day.status === 'Cuti') total.cuti++;
      else total.belum_tercatat++;
      return total;
    }, { hadir: 0, izin: 0, sakit: 0, alfa: 0, cuti: 0, belum_tercatat: 0 });

    return NextResponse.json({ employee: employees[0], device: { id: device.id, name: device.name }, period, range: { from: range.from, to: range.to }, summary, daily });
  } catch (error) {
    return NextResponse.json({ error: error.message || 'Gagal membuat rekap kehadiran.' }, { status: error.status || 500 });
  }
}
