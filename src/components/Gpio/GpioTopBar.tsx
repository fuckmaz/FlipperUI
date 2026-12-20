import { Cpu, Pause, Play, RefreshCw, StepForward } from "lucide-react";
import { finishes, type Finish } from "../../lib/deviceFinish";
import type { Bench } from "./useGpioBench";

export function GpioTopBar({
  bench,
  finish,
  onFinish,
}: {
  bench: Bench;
  finish: Finish;
  onFinish: (finish: Finish) => void;
}) {
  const { busy, playing, watched, pollMs, setPollMs, minPollMs } = bench;
  const disabled = busy || !watched.length;
  return (
    <header className="bench-bar">
      <h2>
        <Cpu size={17} />
        Watch bench
      </h2>
      <div role="group" aria-label="Shell finish" className="bench-finishes">
        {finishes.map((item) => (
          <button
            key={item}
            data-shell={item}
            title={item}
            aria-label={item}
            aria-pressed={finish === item}
            onClick={() => onFinish(item)}
          >
            <span>{item}</span>
          </button>
        ))}
      </div>
      <div className="bench-actions">
        <label
          title={
            minPollMs === 500 ? "Bluetooth polling starts at 500 ms" : "Requested polling interval"
          }
        >
          <input
            aria-label="Poll interval"
            type="range"
            min={minPollMs}
            max={1000}
            step={50}
            value={pollMs}
            onChange={(e) => setPollMs(Number(e.target.value))}
          />
          <span>{pollMs} ms</span>
        </label>
        <button className="bench-play" onClick={bench.play} disabled={disabled}>
          {playing ? <Pause size={12} /> : <Play size={12} />}
          {playing ? "Pause" : "Play"}
        </button>
        <button
          aria-label="Step"
          title="Read watched inputs once"
          disabled={disabled || playing}
          onClick={() => void bench.read(watched)}
        >
          Step <StepForward size={12} />
        </button>
        <button
          title="Refresh modes, levels and OTG. Clears traces."
          aria-label="Refresh GPIO"
          disabled={busy}
          onClick={bench.refresh}
        >
          <RefreshCw className={busy ? "animate-spin" : ""} size={13} />
        </button>
      </div>
    </header>
  );
}
