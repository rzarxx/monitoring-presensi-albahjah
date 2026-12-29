import { DOUBLE_TAP_MINUTES } from '@/lib/attendance-rules';

// Menggabungkan jam yang dicatat Super Admin (leaves.manual_check_in/out) dengan tap mesin
// pada hari yang sama. attendance_logs tidak pernah diubah. Aturannya:
// 1. Tap mesin yang sudah lengkap (jarak pertama-terakhir > DOUBLE_TAP_MINUTES) selalu dipakai.
// 2. Bila mesin baru punya satu jam (atau tap ganda), tap itu menggantikan jam catatan yang
//    paling dekat dan jam satunya tetap dari catatan. Jadi tap susulan atau tap pulang yang
//    datang belakangan tidak menghilangkan jam yang sudah dilengkapi.
// first/last/checkIn/checkOut adalah ekspresi SQL bertipe TIME.
function rules({ first, last, checkIn, checkOut }) {
  const limit = (DOUBLE_TAP_MINUTES + 1) * 60;
  const sec = (time) => `TIME_TO_SEC(${time})`;
  const incomplete = `${sec(last)} - ${sec(first)} < ${limit}`;
  const tapIsCheckIn = `(CASE WHEN ${checkOut} IS NULL THEN ${sec(first)} - ${sec(checkIn)} < ${limit}
    ELSE ABS(${sec(last)} - ${sec(checkIn)}) <= ABS(${sec(checkOut)} - ${sec(first)}) END)`;
  return {
    checkInApplies: `COALESCE(${incomplete} AND NOT ${tapIsCheckIn} AND ${checkIn} < ${first}, 0)`,
    checkOutApplies: `COALESCE(${incomplete} AND ${tapIsCheckIn} AND ${checkOut} > ${last}, 0)`,
  };
}

// Untuk query dengan alias a (attendance_logs) dan de (device_enrollments), dikelompokkan
// per Pejuang dan tanggal.
export const recordedTimeJoin = `
  LEFT JOIN leaves rc
    ON rc.device_id = a.device_id AND rc.uid = de.employee_uid AND rc.date = DATE(a.timestamp)
   AND rc.type = 'Hadir' AND rc.manual_check_in IS NOT NULL
   AND rc.id = (SELECT MAX(rc2.id) FROM leaves rc2 WHERE rc2.device_id = rc.device_id AND rc2.uid = rc.uid AND rc2.date = rc.date)`;

const grouped = rules({
  first: 'TIME(MIN(a.timestamp))',
  last: 'TIME(MAX(a.timestamp))',
  checkIn: 'MAX(rc.manual_check_in)',
  checkOut: 'MAX(rc.manual_check_out)',
});

export const firstScan = `CASE WHEN ${grouped.checkInApplies} THEN TIMESTAMP(DATE(MIN(a.timestamp)), MAX(rc.manual_check_in)) ELSE MIN(a.timestamp) END`;
export const lastScan = `CASE WHEN ${grouped.checkOutApplies} THEN TIMESTAMP(DATE(MAX(a.timestamp)), MAX(rc.manual_check_out)) ELSE MAX(a.timestamp) END`;
export const scanTotal = `(COUNT(a.id) + ${grouped.checkInApplies} + ${grouped.checkOutApplies})`;

// Untuk query per catatan dengan alias l (leaves) dan t.n (1 = jam masuk, 2 = jam keluar).
const scanTime = (edge) => `(
  SELECT TIME(${edge}(a2.timestamp)) FROM attendance_logs a2
  JOIN device_enrollments de2 ON de2.device_id = a2.device_id AND de2.device_uid = a2.uid
  WHERE a2.device_id = l.device_id AND DATE(a2.timestamp) = l.date AND de2.employee_uid = l.uid)`;
const perRecord = rules({ first: scanTime('MIN'), last: scanTime('MAX'), checkIn: 'l.manual_check_in', checkOut: 'l.manual_check_out' });

export const recordedTapApplies = `(${scanTime('MIN')} IS NULL OR CASE WHEN t.n = 1 THEN ${perRecord.checkInApplies} ELSE ${perRecord.checkOutApplies} END)`;
