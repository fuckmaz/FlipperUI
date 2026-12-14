/**
 * Flipper Zero top-view body outline, used as the backdrop of the pin header.
 *
 * Mirrors `src/assets/flipper-zero/flipper-frame.svg`, inlined rather than
 * loaded through `<img>` so the strokes inherit `currentColor` and follow the
 * surrounding text colour. Every stroke uses `vector-effect="non-scaling-stroke"`
 * so the outline keeps its weight however the box is scaled.
 */

const BODY_PATH =
  "M42,120 C42,106 49,99 62,95 L150,72 C158,70 164,66 171,59 C177,53 183,49 190,49 " +
  "C197,49 201,55 205,62 L225,92 C231,101 240,105 253,104 L902,84 C935,83 949,94 950,122 " +
  "L954,203 C955,231 945,243 921,244 L706,246 L706,263 C706,268 703,270 699,270 L669,270 " +
  "C665,270 662,268 662,263 L662,246 L631,246 L631,263 C631,268 628,270 624,270 L594,270 " +
  "C590,270 587,268 587,263 L587,246 L64,247 C48,247 42,239 42,224 Z";

export function FlipperFrame({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 1000 300"
      fill="none"
      className={className}
      aria-hidden
      focusable="false"
    >
      <path d={BODY_PATH} fill="currentColor" opacity={0.05} />
      <path
        d={BODY_PATH}
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      {/* Screen bay. */}
      <rect
        x={64}
        y={122}
        width={116}
        height={92}
        rx={15}
        stroke="currentColor"
        strokeWidth={2}
        opacity={0.7}
        vectorEffect="non-scaling-stroke"
      />
      {/* Speaker grille. */}
      <ellipse
        cx={250}
        cy={98}
        rx={24}
        ry={8}
        stroke="currentColor"
        strokeWidth={2}
        opacity={0.55}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
