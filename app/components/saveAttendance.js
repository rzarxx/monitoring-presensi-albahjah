/**
 * Menyimpan keterangan kehadiran. Bila isian baru akan menghapus catatan yang sudah ada,
 * server menolak dulu dan pengguna diminta memastikan; tanpa persetujuan catatan lama tetap.
 */
export async function saveAttendance(deviceId, payload, failure = "Keterangan gagal disimpan.") {
  const post = async (body) => {
    const res = await fetch(`/api/leaves?device_id=${encodeURIComponent(deviceId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, json: await res.json().catch(() => ({})) };
  };
  let result = await post(payload);
  if (result.json.needs_confirmation) {
    if (!window.confirm(result.json.error)) throw new Error("Dibatalkan. Catatan lama tidak diubah.");
    result = await post({ ...payload, replace: true });
  }
  if (!result.ok) throw new Error(result.json.error || failure);
}
