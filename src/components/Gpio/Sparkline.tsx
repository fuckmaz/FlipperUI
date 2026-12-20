import { sampleTrace, type GpioSample } from "./gpioHistory";

export function Sparkline({ samples }: { samples: readonly GpioSample[] }) {
  const { changes, path } = sampleTrace(samples);
  return (
    <>
      <svg
        className="bench-wave"
        aria-hidden="true"
        viewBox="0 0 280 44"
        preserveAspectRatio="none"
      >
        {samples.length === 1 ? (
          <circle cx="2" cy={samples[0] ? 5 : 39} r="2" fill="currentColor" />
        ) : (
          <path
            d={path}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      <div className="bench-stats">
        <span>
          {changes} {changes === 1 ? "change" : "changes"}
        </span>
        <span>
          {samples.length} {samples.length === 1 ? "sample" : "samples"}
        </span>
      </div>
    </>
  );
}
