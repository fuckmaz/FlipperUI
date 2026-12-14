/**
 * Recent-activity log for the GPIO board view.
 *
 * Every mutating action appends one entry, newest first, bounded to a fixed
 * window. Entries are colour-coded by the state they left the device in, which
 * is derived from the message text rather than tracked separately — the
 * handlers already phrase their messages consistently ("… HIGH", "… OFF").
 */

export interface GpioLogEntry {
  /** Monotonic identity — the timestamp alone is not unique enough for keys. */
  id: number;
  text: string;
  /** Wall-clock `HH:MM:SS` at the moment the action completed. */
  time: string;
}

/** Which colour an entry reads in. */
export type GpioLogTone = "success" | "accent" | "neutral";

/**
 * Classify an entry by its trailing state word.
 *
 * `" ON"` is matched with its leading space so ordinary words ending in "on"
 * ("Snapshot loaded on…") do not read as a power-on event.
 */
export function logStatusTone(text: string): GpioLogTone {
  if (/HIGH$/.test(text) || / ON$/.test(text)) return "success";
  if (/LOW$/.test(text) || /OFF$/.test(text)) return "accent";
  return "neutral";
}

/**
 * Prepend an entry, retaining only the newest `limit` entries.
 *
 * Returns a new array every time so React always sees the change.
 */
export function appendBoundedLogEntry(
  entries: ReadonlyArray<GpioLogEntry>,
  entry: GpioLogEntry,
  limit: number,
): GpioLogEntry[] {
  if (!Number.isInteger(limit) || limit <= 0) {
    return [];
  }

  return [entry, ...entries].slice(0, limit);
}

/** Format an epoch timestamp as the `HH:MM:SS` shown in the log's time column. */
export function formatLogTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

let nextId = 0;

/** Build a log entry stamped with the current time. */
export function createLogEntry(text: string, ts: number = Date.now()): GpioLogEntry {
  nextId += 1;
  return { id: nextId, text, time: formatLogTime(ts) };
}
