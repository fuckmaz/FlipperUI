import { useEffect } from "react";
import { useFlipperStore } from "../store/useFlipperStore";
import { loadSubghzCache } from "../lib/subghzCache";
import { loadInfraredCache } from "../lib/infraredCache";
import { loadNfcCache } from "../lib/nfcCache";
import { loadRfidCache } from "../lib/rfidCache";
import { loadBadUsbCache } from "../lib/badusbCache";
import { loadAppsCache } from "../lib/appsCache";

/**
 * Hydrate the six library entry lists from their per-device on-disk caches
 * the moment a device connects. Without this, the Dashboard's library counts
 * read 0 until the user actually navigates to each library view (which is
 * what triggers cache load for that library).
 *
 * Each library view runs its own cache-load effect on `deviceUid` change —
 * those effects overwrite with the same data, so this preload is purely
 * additive and safe.
 */
export function usePreloadLibraries(): void {
  const deviceUid = useFlipperStore((s) => s.deviceInfo?.hardware_uid ?? null);
  const setSubghz = useFlipperStore((s) => s.setSubghzEntries);
  const setIr = useFlipperStore((s) => s.setIrEntries);
  const setNfc = useFlipperStore((s) => s.setNfcEntries);
  const setRfid = useFlipperStore((s) => s.setRfidEntries);
  const setBadUsb = useFlipperStore((s) => s.setBadUsbEntries);
  const setApps = useFlipperStore((s) => s.setAppEntries);

  useEffect(() => {
    if (!deviceUid) return;
    let cancelled = false;
    const initial = useFlipperStore.getState();
    Promise.all([
      loadSubghzCache(deviceUid).catch(() => null),
      loadInfraredCache(deviceUid).catch(() => null),
      loadNfcCache(deviceUid).catch(() => null),
      loadRfidCache(deviceUid).catch(() => null),
      loadBadUsbCache(deviceUid).catch(() => null),
      loadAppsCache(deviceUid).catch(() => null),
    ]).then(([subghz, ir, nfc, rfid, badusb, apps]) => {
      if (cancelled || !initial.isCurrentSession()) return;
      const live = useFlipperStore.getState();
      const damaged = Object.entries({ subghz, ir, nfc, rfid, badusb, apps })
        .filter(([, cache]) => cache?.quarantined?.length)
        .map(([family]) => family);
      if (damaged.length) live.setError(
        "Invalid cached records skipped in " + damaged.join(", ") + ". Open the library and rescan."
      );
      if (subghz && live.subghzEntries === initial.subghzEntries) setSubghz(subghz.entries);
      if (ir && live.irEntries === initial.irEntries) setIr(ir.entries);
      if (nfc && live.nfcEntries === initial.nfcEntries) setNfc(nfc.entries);
      if (rfid && live.rfidEntries === initial.rfidEntries) setRfid(rfid.entries);
      if (badusb && live.badusbEntries === initial.badusbEntries) setBadUsb(badusb.entries);
      if (apps && live.appEntries === initial.appEntries) setApps(apps.entries);
    });
    return () => {
      cancelled = true;
    };
  }, [deviceUid, setSubghz, setIr, setNfc, setRfid, setBadUsb, setApps]);
}
