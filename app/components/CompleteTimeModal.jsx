"use client";

import { useState } from "react";
import Modal from "@/app/components/Modal";
import { saveAttendance } from "@/app/components/saveAttendance";

const labels = { check_in: "Jam Masuk", check_out: "Jam Keluar" };

export function CompleteTimeButton({ missing, onClick }) {
  return <button type="button" onClick={() => onClick(missing)} style={{ padding: "4px 10px", border: "1px solid var(--color-primary)", borderRadius: "6px", background: "transparent", color: "var(--color-primary)", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}>Isi {labels[missing]}</button>;
}

/**
 * Super Admin melengkapi hari yang baru punya satu jam: jam keluar yang belum ada, atau jam
 * masuk bila tap yang tercatat sebenarnya tap pulang.
 * target: { uid, name, date: "YYYY-MM-DD", time: "HH:MM", missing: "check_in" | "check_out" }
 * atau null bila tertutup.
 */
export default function CompleteTimeModal({ target, deviceId, onClose, onSaved }) {
  if (!target) return null;
  return <CompleteTimeForm key={`${target.uid}:${target.date}`} target={target} deviceId={deviceId} onClose={onClose} onSaved={onSaved} />;
}

function CompleteTimeForm({ target, deviceId, onClose, onSaved }) {
  const { missing } = target;
  const label = labels[missing];
  const [time, setTime] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const save = async (event) => {
    event.preventDefault();
    setIsSaving(true);
    setError("");
    try {
      await saveAttendance(deviceId, { uid: target.uid, date: target.date, type: "Hadir", complete: missing, [missing]: time, reason }, `${label} gagal disimpan.`);
      onClose();
      await onSaved();
    } catch (saveError) {
      setError(saveError.message || `${label} gagal disimpan.`);
      setIsSaving(false);
    }
  };

  const inputStyle = { display: "block", width: "100%", marginTop: "6px", padding: "9px 12px", boxSizing: "border-box", border: "1px solid #c3c6d6", borderRadius: "8px", color: "var(--color-on-background)", background: "var(--color-surface)" };
  const labelStyle = { fontSize: "12px", fontWeight: 600, color: "var(--color-outline)" };
  return (
    <Modal isOpen onClose={onClose} title={`Isi ${label}`} size="sm">
      <form onSubmit={save} style={{ display: "grid", gap: "14px" }}>
        <div style={{ padding: "12px", borderRadius: "8px", background: "var(--color-background)" }}>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "var(--color-on-background)" }}>{target.name}</div>
          <div style={{ marginTop: "3px", fontSize: "12px", color: "var(--color-outline)" }}>
            {new Date(`${target.date}T00:00:00Z`).toLocaleDateString("id-ID", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" })} · Tercatat {target.time}
          </div>
        </div>
        {missing === "check_in" && <p style={{ margin: 0, fontSize: "12px", color: "var(--color-outline)" }}>Jam yang sudah tercatat akan menjadi jam keluar.</p>}
        <label style={labelStyle}>{label} (WIB)<input required autoFocus type="time" value={time} onChange={(event) => setTime(event.target.value)} style={inputStyle} /></label>
        <label style={labelStyle}>Catatan (opsional)<input type="text" maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Contoh: Lupa tap masuk atau keluar" style={inputStyle} /></label>
        {error && <p role="alert" style={{ margin: 0, color: "var(--color-error)", fontSize: "13px" }}>{error}</p>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button type="button" onClick={onClose} style={{ padding: "9px 16px", border: "1px solid #c3c6d6", borderRadius: "8px", background: "var(--color-surface)", color: "var(--color-on-background)", cursor: "pointer" }}>Batal</button>
          <button type="submit" disabled={isSaving} style={{ padding: "9px 16px", border: "none", borderRadius: "8px", background: "var(--color-primary)", color: "var(--color-surface)", fontWeight: 600, cursor: isSaving ? "wait" : "pointer", opacity: isSaving ? 0.7 : 1 }}>{isSaving ? "Menyimpan..." : "Simpan"}</button>
        </div>
      </form>
    </Modal>
  );
}
