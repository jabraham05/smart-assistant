"use client";

import { useCallback, useEffect, useState } from "react";

// Signed-in browsers and devices (contract §3.1, §3.7.5): see each
// credential, revoke one, or revoke all (which also signs this browser out).

interface Device {
  id: string;
  kind: "browser" | "ios";
  deviceName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  current: boolean;
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

export default function DevicesPage() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [showRevoked, setShowRevoked] = useState(false);

  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/devices")
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((body) => { if (!cancelled) { setDevices(body.devices); setError(undefined); } })
      .catch(() => { if (!cancelled) setError("Couldn't load devices."); });
    return () => { cancelled = true; };
  }, [reloadKey]);

  const revoke = async (d: Device) => {
    if (!window.confirm(d.current ? "Sign out this browser?" : `Revoke ${d.deviceName ?? d.kind}?`)) return;
    const res = await fetch(`/api/auth/devices/${d.id}/revoke`, { method: "POST" });
    if (!res.ok) { setError("Revoke failed."); return; }
    if (d.current) { window.location.assign("/login"); return; }
    reload();
  };

  const revokeAll = async () => {
    if (!window.confirm("Revoke every browser and device, including this one?")) return;
    const res = await fetch("/api/auth/devices/revoke-all", { method: "POST" });
    if (res.ok) window.location.assign("/login");
    else setError("Revoke all failed.");
  };

  const visible = (devices ?? []).filter((d) => showRevoked || !d.revokedAt);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-4 p-4 text-sm text-zinc-300">
      <div className="flex items-center justify-between">
        <h1 className="text-base font-semibold text-zinc-100">Devices</h1>
        <button type="button" onClick={revokeAll} className="rounded border border-red-500/40 px-2 py-1 text-xs text-red-300 hover:bg-red-500/10">
          Revoke all
        </button>
      </div>
      <label className="flex items-center gap-2 text-xs text-zinc-500">
        <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} />
        show revoked and expired history
      </label>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {devices === null && !error && <p className="text-xs text-zinc-500">Loading…</p>}
      <ul className="space-y-2">
        {visible.map((d) => (
          <li key={d.id} className="rounded-lg border border-white/10 p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium text-zinc-100">
                {d.deviceName ?? (d.kind === "browser" ? "Browser session" : "iOS device")}
                {d.current && <span className="ml-2 text-xs text-indigo-300">this one</span>}
              </span>
              {!d.revokedAt && (
                <button type="button" onClick={() => revoke(d)} className="text-xs text-zinc-400 hover:text-red-300">
                  Revoke
                </button>
              )}
            </div>
            <p className="mt-1 text-xs text-zinc-500">
              {d.kind} · signed in {fmt(d.createdAt)} · last used {fmt(d.lastUsedAt)} ·{" "}
              {d.revokedAt ? `revoked ${fmt(d.revokedAt)} (${d.revokedReason})` : `expires ${fmt(d.expiresAt)}`}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
