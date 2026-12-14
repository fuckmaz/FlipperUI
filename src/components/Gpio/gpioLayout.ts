// Layout knobs for the GPIO board view.
//
// These were live "tweaks" in the design prototype. They are fixed module
// constants here — promote any of them to a user setting if the need appears.

/** Pad silhouette in the header. `square` is the shipped default. */
export type PadShape = "square" | "octagon" | "circle";

export const PAD_SHAPE: PadShape = "square";

/**
 * Width of the gap between the two physical pin banks, expressed in pin
 * widths. The Flipper's header splits after pin 8.
 */
export const BANK_GAP = 6;

/** Header pin number the bank gap follows. */
export const BANK_GAP_AFTER_PIN = 8;

/** Show the alternate-function hint (`SPI MOSI`, …) on each control card. */
export const SHOW_ALT_HINTS = true;

/** Columns in the control-card grid. */
export const CARD_COLUMNS = 4;

/** Maximum number of entries retained in the recent-activity log. */
export const LOG_LIMIT = 40;

/**
 * `clip-path` for the octagon pad shape. Unused while `PAD_SHAPE` is
 * `"square"`, but kept so switching the constant is a one-line change.
 */
export const OCTAGON_CLIP_PATH =
  "polygon(30% 0%,70% 0%,100% 30%,100% 70%,70% 100%,30% 100%,0% 70%,0% 30%)";
