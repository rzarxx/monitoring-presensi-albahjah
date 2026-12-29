import { NextResponse } from 'next/server';
import { getPool, query } from '@/lib/db';
import { getUserSession, isDepartmentManager } from '@/lib/auth';
import { requireDevice } from '@/lib/devices';
import { emitRealtimeEvent } from '@/lib/events';
import { DOUBLE_TAP_MINUTES } from '@/lib/attendance-rules';

const leaveTypes = new Set(['Hadir', 'Izin', 'Sakit', 'Cuti', 'Alfa']);

export async function GET(request) {
  try {
    const user = await getUserSession(request);
    if (!user) {
      return NextResponse.json({ error: 'Akses ditolak.' }, { status: 401 });
    }
    const device = await requireDevice(new URL(request.url).searchParams);
    const department = isDepartmentManager(user.role) ? user.department : null;
    if (isDepartmentManager(user.role) && !department?.trim()) return NextResponse.json({ error: 'Akun belum memiliki departemen.' }, { status: 403 });
    const leaves = await query(`
      SELECT l.*, e.name, e.department 
      FROM leaves l 
      LEFT JOIN employees e ON l.uid = e.uid
      WHERE l.device_id = ?${department ? ' AND e.department = ?' : ''}
      ORDER BY l.date DESC
    `, department ? [device.id, department] : [device.id]);
    return NextResponse.json({ data: leaves });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  let connection;
  try {
    const user = await getUserSession(request);
    if (!user || (!['superadmin', 'sdm'].includes(user.role) && !isDepartmentManager(user.role))) return NextResponse.json({ error: 'Akses ditolak.' }, { status: 403 });
    if (isDepartmentManager(user.role) && !user.department?.trim()) return NextResponse.json({ error: 'Akun belum memiliki departemen.' }, { status: 403 });

    const body = await request.json();
    const device = await requireDevice(new URL(request.url).searchParams);
    const uidText = String(body.uid ?? '');
    const uid = /^\d+$/.test(uidText) ? Number(uidText) : NaN;
    const date = String(body.date || '');
    const type = String(body.type || '');
    let reason = String(body.reason || '').trim();
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!Number.isSafeInteger(uid) || uid < 1 || !parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date || !leaveTypes.has(type) || reason.length > 1000) {
      return NextResponse.json({ error: 'Data keterangan ketidakhadiran tidak valid.' }, { status: 422 });
    }
    if (type === 'Hadir' && user.role !== 'superadmin') {
      return NextResponse.json({ error: 'Hanya Super Admin yang dapat mencatat hadir manual.' }, { status: 403 });
    }
    let checkIn = type === 'Hadir' ? String(body.check_in || '') : '';
    let checkOut = type === 'Hadir' ? String(body.check_out || '') : '';
    const validTime = (value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
    // Tanpa jam masuk berarti hanya mengisi jam keluar; jam masuknya diambil dari catatan yang ada.
    const checkOutOnly = type === 'Hadir' && !checkIn && validTime(checkOut);
    if (type === 'Hadir' && !checkOutOnly && (!validTime(checkIn) || (checkOut && (!validTime(checkOut) || checkOut <= checkIn)))) {
      return NextResponse.json({ error: 'Jam masuk wajib diisi dan jam keluar harus lebih akhir pada tanggal yang sama.' }, { status: 422 });
    }

    connection = await getPool().getConnection();
    await connection.beginTransaction();
    const [emp] = await connection.query(`SELECT e.uid FROM employees e WHERE e.uid = ?${isDepartmentManager(user.role) ? ' AND e.department = ?' : ''} AND EXISTS (SELECT 1 FROM device_enrollments de WHERE de.employee_uid = e.uid AND de.device_id = ?) FOR UPDATE`, isDepartmentManager(user.role) ? [uid, user.department, device.id] : [uid, device.id]);
    if (emp.length === 0) {
      await connection.rollback();
      return NextResponse.json({ error: 'Karyawan tidak ditemukan.' }, { status: 404 });
    }

    const [[scan]] = await connection.query(`SELECT COUNT(*) AS total, TIMESTAMPDIFF(MINUTE, MIN(a.timestamp), MAX(a.timestamp)) AS span_minutes, DATE_FORMAT(MIN(a.timestamp), '%H:%i:%s') AS first_time, DATE_FORMAT(MAX(a.timestamp), '%H:%i:%s') AS last_time FROM attendance_logs a JOIN device_enrollments de ON de.device_id = a.device_id AND de.device_uid = a.uid WHERE de.device_id = ? AND de.employee_uid = ? AND DATE(a.timestamp) = ?`, [device.id, uid, date]);
    const hasScan = Number(scan.total) > 0;
    // Hanya jam masuk: tap yang ada adalah tap pulang, jam masuknya dilengkapi.
    const checkInOnly = type === 'Hadir' && Boolean(checkIn) && !checkOut && (hasScan || body.complete === 'check_in');
    if (hasScan && !checkOutOnly && !checkInOnly) {
      await connection.rollback();
      return NextResponse.json({ error: type === 'Hadir' ? 'Pejuang sudah tap di mesin pada tanggal tersebut. Isi salah satu saja: jam masuk atau jam keluar.' : 'Pejuang sudah melakukan tap pada tanggal tersebut.' }, { status: 409 });
    }
    if (hasScan && Number(scan.span_minutes) > DOUBLE_TAP_MINUTES) {
      await connection.rollback();
      return NextResponse.json({ error: 'Jam masuk dan keluar sudah tercatat di mesin pada tanggal tersebut.' }, { status: 409 });
    }

    const [existing] = await connection.query(`SELECT id, type, reason, DATE_FORMAT(manual_check_in, '%H:%i') AS manual_check_in, DATE_FORMAT(manual_check_out, '%H:%i') AS manual_check_out FROM leaves WHERE device_id = ? AND uid = ? AND date = ? ORDER BY id`, [device.id, uid, date]);
    if (user.role !== 'superadmin' && existing.some((row) => row.type === 'Hadir')) {
      await connection.rollback();
      return NextResponse.json({ error: 'Hanya Super Admin yang dapat mengubah hadir manual.' }, { status: 403 });
    }
    const recorded = existing.filter((row) => row.type === 'Hadir' && row.manual_check_in).at(-1);
    if (checkOutOnly) {
      checkIn = hasScan ? scan.last_time : recorded?.manual_check_in || '';
      if (!checkIn || checkOut <= checkIn.slice(0, 5)) {
        await connection.rollback();
        return NextResponse.json({ error: checkIn ? 'Jam keluar harus lebih akhir dari jam masuk atau tap terakhir.' : 'Belum ada jam masuk pada tanggal tersebut.' }, { status: 422 });
      }
      reason ||= recorded?.reason || '';
    }
    if (checkInOnly) {
      checkOut = hasScan ? scan.first_time : recorded?.manual_check_out ? '' : recorded?.manual_check_in || '';
      if (!checkOut || checkIn >= checkOut.slice(0, 5)) {
        await connection.rollback();
        return NextResponse.json({ error: checkOut ? 'Jam masuk harus lebih awal dari jam yang sudah tercatat.' : 'Tidak ada jam yang perlu dilengkapi pada tanggal tersebut.' }, { status: 422 });
      }
      reason ||= recorded?.reason || '';
    }
    // Satu Pejuang hanya punya satu catatan per hari per mesin. Bila isian ini menghilangkan jenis,
    // jam, atau alasan yang sudah dicatat, minta persetujuan lebih dulu.
    const previous = existing.at(-1);
    if (previous && body.replace !== true) {
      const previousTimes = [previous.manual_check_in, previous.manual_check_out].filter(Boolean);
      const newTimes = [checkIn, checkOut].map((time) => time.slice(0, 5));
      const losesReason = Boolean(previous.reason) && previous.reason !== reason;
      if (previous.type !== type || losesReason || previousTimes.some((time) => !newTimes.includes(time))) {
        await connection.rollback();
        const recordedText = [previous.type, previousTimes.join('–')].filter(Boolean).join(' ');
        return NextResponse.json({ needs_confirmation: true, error: `Sudah ada catatan ${recordedText}${previous.reason ? ` ("${previous.reason}")` : ''} pada tanggal ini. Ganti dengan isian baru? Catatan lama akan hilang.` }, { status: 409 });
      }
    }
    if (existing.length > 0) {
      await connection.query(`UPDATE leaves SET type = ?, reason = ?, manual_check_in = ?, manual_check_out = ?, manual_by = ? WHERE device_id = ? AND uid = ? AND date = ?`, [type, reason, checkIn || null, checkOut || null, type === 'Hadir' ? user.username || null : null, device.id, uid, date]);
    } else {
      await connection.query(`INSERT INTO leaves (device_id, uid, date, type, reason, manual_check_in, manual_check_out, manual_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [device.id, uid, date, type, reason, checkIn || null, checkOut || null, type === 'Hadir' ? user.username || null : null]);
    }
    await connection.commit();

    emitRealtimeEvent('leaves', { action: 'save', device_id: device.id, uid, date, type });

    return NextResponse.json({ success: true, message: 'Keterangan ketidakhadiran berhasil disimpan.' });
  } catch (error) {
    if (connection) await connection.rollback();
    return NextResponse.json({ error: error.message }, { status: 500 });
  } finally {
    if (connection) connection.release();
  }
}

export async function DELETE(request) {
  try {
    const user = await getUserSession(request);
    if (!user || user.role !== 'superadmin') {
      return NextResponse.json({ error: 'Akses ditolak. Hanya superadmin yang dapat menghapus data.' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const device = await requireDevice(searchParams);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'ID wajib disertakan.' }, { status: 400 });
    }

    await query(`DELETE FROM leaves WHERE id = ? AND device_id = ?`, [id, device.id]);
    emitRealtimeEvent('leaves', { action: 'delete', device_id: device.id, id: Number(id) });
    return NextResponse.json({ success: true, message: 'Data berhasil dihapus.' });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
