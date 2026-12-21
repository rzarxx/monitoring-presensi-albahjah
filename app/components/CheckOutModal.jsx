"use client";

import { useState } from "react";
import Modal from "@/app/components/Modal";

/**
 * Super Admin mengisi jam keluar untuk Pejuang yang sudah masuk tetapi belum keluar.
 * target: { uid, name, date: "YYYY-MM-DD", checkIn: "HH:MM" } atau null bila tertutup.
 */
export default function CheckOutModal({ target, deviceId, onClose, onSaved }) {
  if (!target) return null;
  return <CheckOutForm key={`${target.uid}:${target.date}`} target={target} deviceId={deviceId} onClose={onClose} onSaved={onSaved} />;
}

function CheckOutForm({ target, deviceId, onClose, onSaved }) {
  const [checkOut, setCheckOut] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const save = async (event) => {
    event.preventDefault();
    setIsSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/leaves?device_id=${encodeURIComponent(deviceId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid: target.uid, date: target.date, type: "Hadir", check_out: checkOut, reason }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Jam keluar gagal disimpan.");
      onClose();
      await onSaved();
    } catch (saveError) {
      setError(saveError.message || "Jam keluar gagal disimpan.");
      setIsSaving(false);
    }
  };

  const inputStyle = { display: "block", width: "100%", marginTop: "6px", padding: "9px 12px", boxSizing: "border-box", border: "1px solid #c3c6d6", borderRadius: "8px", color: "var(--color-on-background)", background: "var(--color-surface)" };
  const labelStyle = { fontSize: "12px", fontWeight: 600, color: "var(--color-outline)" };
  return (
    <Modal isOpen onClose={onClose} title="Isi Jam Keluar" size="sm">
      <form onSubmit={save} style={{ display: "grid", gap: "14px" }}>
        <div style={{ padding: "12px", borderRadius: "8px", background: "var(--color-background)" }}>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "var(--color-on-background)" }}>{target.name}</div>
          <div style={{ marginTop: "3px", fontSize: "12px", color: "var(--color-outline)" }}>
            {new Date(`${target.date}T00:00:00Z`).toLocaleDateString("id-ID", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" })} · Masuk {target.checkIn}
          </div>
        </div>
        <label style={labelStyle}>Jam keluar (WIB)<input required autoFocus type="time" value={checkOut} onChange={(event) => setCheckOut(event.target.value)} style={inputStyle} /></label>
        <label style={labelStyle}>Catatan (opsional)<input type="text" maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Contoh: Lupa tap keluar" style={inputStyle} /></label>
        {error && <p role="alert" style={{ margin: 0, color: "var(--color-error)", fontSize: "13px" }}>{error}</p>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button type="button" onClick={onClose} style={{ padding: "9px 16px", border: "1px solid #c3c6d6", borderRadius: "8px", background: "var(--color-surface)", color: "var(--color-on-background)", cursor: "pointer" }}>Batal</button>
          <button type="submit" disabled={isSaving} style={{ padding: "9px 16px", border: "none", borderRadius: "8px", background: "var(--color-primary)", color: "var(--color-surface)", fontWeight: 600, cursor: isSaving ? "wait" : "pointer", opacity: isSaving ? 0.7 : 1 }}>{isSaving ? "Menyimpan..." : "Simpan"}</button>
        </div>
      </form>
    </Modal>
  );
}
