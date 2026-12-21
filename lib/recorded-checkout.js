// Jam keluar yang dicatat Super Admin untuk Pejuang yang hanya tap masuk di mesin.
// Disimpan di leaves: manual_check_in = jam scan terakhir saat dicatat, manual_check_out
// = jam keluar. Catatan hanya berlaku selama scan terakhir masih sama; tap mesin yang
// muncul sesudahnya kembali menjadi sumber utama. attendance_logs tidak diubah.
//
// Dipakai di query dengan alias a (attendance_logs) dan de (device_enrollments),
// dikelompokkan per Pejuang dan tanggal.
export const recordedCheckoutJoin = `
  LEFT JOIN leaves rc
    ON rc.device_id = a.device_id AND rc.uid = de.employee_uid AND rc.date = DATE(a.timestamp)
   AND rc.type = 'Hadir' AND rc.manual_check_in IS NOT NULL AND rc.manual_check_out > rc.manual_check_in
   AND rc.id = (SELECT MAX(rc2.id) FROM leaves rc2 WHERE rc2.device_id = rc.device_id AND rc2.uid = rc.uid AND rc2.date = rc.date)`;

const applies = 'COALESCE(MAX(rc.manual_check_in) = TIME(MAX(a.timestamp)), 0)';

export const lastScan = `CASE WHEN ${applies} THEN TIMESTAMP(DATE(MAX(a.timestamp)), MAX(rc.manual_check_out)) ELSE MAX(a.timestamp) END`;
export const scanTotal = `(COUNT(a.id) + ${applies})`;
