import { useCallback, useEffect, useState } from "react";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";
import { SettingsDialog } from "./settings/SettingsDialog";
import { api, ApiError } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { PAIR_HASH } from "../../shared/browser-device/protocol";

type Device = { id: string; label: string; online: boolean; enrolledHere: boolean; enrolledBy: string | null };
type Pairing = { code: string; expiresAt: number };

/** The Chrome profiles paired with this server through the companion extension. Shown only while the feature is on.
 * Security: a pairing code is asked for, and kept, only while its dialog is open; the server lists and removes
 * devices only for a signed-in session with full access. */
export function BrowserDevicesSection() {
  const { enabled, online } = useStoreSelector((s) => ({
    enabled: s.config?.browserEngine?.extension?.enabled === true,
    online: s.config?.browserEngine?.extension?.devicesOnline ?? 0,
  }), sameFields);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refused, setRefused] = useState(false);

  const failed = (cause: unknown, fallback: string) => {
    if (cause instanceof ApiError && cause.status === 403) setRefused(true);
    setError(cause instanceof Error && cause.message ? cause.message : fallback);
  };
  const load = useCallback(async () => {
    try {
      const listed: { devices: Device[] } = await api("/api/browser-devices");
      setDevices(listed.devices);
      setError("");
    } catch (cause) {
      failed(cause, t("settings.browserDevices.loadError"));
    }
  }, []);
  // While the Pair dialog is open the tab's address carries its mark, which the extension's one-click pairing requires.
  useEffect(() => {
    if (!pairing) return;
    const before = window.location.hash;
    const at = (hash: string) => window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + hash);
    at(PAIR_HASH);
    return () => { if (window.location.hash === PAIR_HASH) at(before); };
  }, [pairing]);
  // Asked again whenever a browser connects or leaves.
  useEffect(() => { if (enabled) void load(); }, [enabled, online, load]);

  if (!enabled) return null;

  const pair = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setPairing(await api("/api/browser-devices/pairing", { method: "POST", body: "{}" }));
    } catch (cause) {
      failed(cause, t("settings.browserDevices.pairError"));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (device: Device) => {
    if (busy || !window.confirm(t("settings.browserDevices.removeConfirm", { name: device.label }))) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/browser-devices/${encodeURIComponent(device.id)}`, { method: "DELETE" });
      await load();
    } catch (cause) {
      failed(cause, t("settings.browserDevices.removeError"));
    } finally {
      setBusy(false);
    }
  };
  const closePairing = () => { setPairing(null); void load(); };
  const pairedFrom = (device: Device) => device.enrolledHere ? t("settings.browserDevices.pairedHere")
    : device.enrolledBy ? t("settings.browserDevices.pairedBy", { session: device.enrolledBy }) : t("settings.browserDevices.pairedByGone");

  return (
    <SettingsGroup label={t("settings.browserDevices.title")} block="browser-devices" description={t("settings.browserDevices.hint")}
      actions={<button type="button" disabled={busy || refused} className="ui-button ui-button-md rounded-full" data-browser-device-pair="" onClick={() => void pair()}>{t("settings.browserDevices.pair")}</button>}>
      <div className="flex min-w-0 flex-col gap-2" aria-busy={busy}>
        <SettingsRows>
          {devices !== null && !devices.length && <SettingsEmptyRow>{t("settings.browserDevices.none")}</SettingsEmptyRow>}
          {(devices ?? []).map((device) => (
            <SettingRow key={device.id} title={device.label || t("settings.browserDevices.unnamed")}
              subtitle={`${device.online ? t("settings.browserDevices.online") : t("settings.browserDevices.offline")} · ${pairedFrom(device)}`}>
              <button type="button" disabled={busy} onClick={() => void remove(device)} data-danger="" className="settings-quiet cursor-pointer"
                aria-label={`${t("settings.browserDevices.remove")} ${device.label}`}>{t("settings.browserDevices.remove")}</button>
            </SettingRow>
          ))}
        </SettingsRows>
        <p className="px-4 text-[12px] leading-4 text-ink-secondary">{t("settings.browserDevices.onlyThisDevice")}</p>
        {error && !pairing && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
      </div>
      {pairing && (
        <SettingsDialog title={t("settings.browserDevices.pairTitle")} onClose={closePairing}
          footer={<button type="button" className="ui-button ui-button-md ui-button-primary rounded-full" data-autofocus="" onClick={closePairing}>{t("common.done")}</button>}>
          <div className="flex flex-col gap-3 text-[13px] leading-[18px] text-ink" data-browser-device-pair="">
            <p>{t("settings.browserDevices.pairSteps")}</p>
            <dl className="flex flex-col gap-2">
              <div><dt className="text-[12px] text-ink-secondary">{t("settings.browserDevices.pairAddress")}</dt><dd className="select-all break-all font-mono" data-browser-device-address="">{window.location.origin}</dd></div>
              <div><dt className="text-[12px] text-ink-secondary">{t("settings.browserDevices.pairCode")}</dt><dd className="select-all font-mono text-[18px] leading-6 tracking-wider" data-browser-device-code="">{pairing.code}</dd></div>
            </dl>
            <p className="text-[12px] leading-4 text-ink-secondary">{t("settings.browserDevices.pairExpires", { time: new Date(pairing.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })}</p>
            <p className="text-[12px] leading-4 text-ink-secondary">{t("settings.browserDevices.onlyThisDevice")}</p>
          </div>
        </SettingsDialog>
      )}
    </SettingsGroup>
  );
}
