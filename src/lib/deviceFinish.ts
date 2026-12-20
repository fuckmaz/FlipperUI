export const finishes = ["Ivory", "Black", "Transparent"] as const;
export type Finish = (typeof finishes)[number];

export function shellFor(code?: string, name?: string | null): Finish {
  switch (code) {
    case "1":
      return "Black";
    case "2":
      return "Ivory";
    case "3":
      return "Transparent";
  }
  if (/\bblack\b/i.test(name ?? "")) return "Black";
  if (/\b(transparent|clear)\b/i.test(name ?? "")) return "Transparent";
  return "Ivory";
}

// Keep the existing per-device Watch bench preference.
function finishKey(uid?: string | null) {
  return uid ? "gpio.finish." + uid : "dashboard.preview.finish";
}

export function savedFinish(uid?: string | null) {
  try {
    const saved = localStorage.getItem(finishKey(uid));
    return finishes.find((finish) => finish === saved);
  } catch {
    return undefined;
  }
}

export function saveFinish(finish: Finish, uid?: string | null) {
  try {
    localStorage.setItem(finishKey(uid), finish);
  } catch {
    // The local selection still works when storage is disabled.
  }
}
