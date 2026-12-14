import { Minus, Plus } from "lucide-react";
import { CONTROL_ZOOM_LEVELS } from "../../lib/settingsSchema";

const buttonClass = "grid size-7 place-items-center rounded-md transition-colors enabled:hover:bg-surface enabled:hover:text-primary enabled:active:text-accent focus-visible:outline-1 focus-visible:outline-accent disabled:opacity-30 disabled:cursor-default";

interface ControlZoomProps {
  value: number;
  onChange: (size: number) => void;
}

export function ControlZoom({ value, onChange }: ControlZoomProps) {
  const index = CONTROL_ZOOM_LEVELS.indexOf(value);

  return (
    <div
      role="group"
      aria-label="Button size"
      className="absolute bottom-2.5 right-3 flex items-center rounded-lg border border-[#2a2a2e] bg-[#141416] text-secondary"
    >
      <button
        type="button"
        aria-label="Decrease button size"
        title="Decrease button size"
        disabled={index <= 0}
        onClick={() => onChange(CONTROL_ZOOM_LEVELS[index - 1])}
        className={buttonClass}
      >
        <Minus size={15} strokeWidth={1.7} />
      </button>
      <span className="h-3 w-px bg-[#323236]" aria-hidden="true" />
      <button
        type="button"
        aria-label="Increase button size"
        title="Increase button size"
        disabled={index === CONTROL_ZOOM_LEVELS.length - 1}
        onClick={() => onChange(CONTROL_ZOOM_LEVELS[index + 1])}
        className={buttonClass}
      >
        <Plus size={15} strokeWidth={1.7} />
      </button>
      <span className="sr-only" role="status">Button size {value}%</span>
    </div>
  );
}
