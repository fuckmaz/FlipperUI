import { Plus, X } from "lucide-react";
import type { HeaderPin } from "../../types/gpio";
import type { PinState } from "./gpioLayout";
import { Sparkline } from "./Sparkline";

interface Props {
  pin: HeaderPin;
  state: PinState;
  highlight: boolean;
  onHighlight: (n: number | null) => void;
  onRemove: () => void;
  onInspect: () => void;
  busy: boolean;
}

export function PinCard({ pin, state, highlight, onHighlight, onRemove, onInspect, busy }: Props) {
  return (
    <section
      className="bench-card"
      data-pin-card={pin.number}
      data-hover={highlight}
      aria-label={pin.name + " history"}
      onMouseEnter={() => onHighlight(pin.number)}
      onMouseLeave={() => onHighlight(null)}
      onFocus={() => onHighlight(pin.number)}
      onBlur={() => onHighlight(null)}
    >
      <div className="bench-card-head">
        <button onClick={onInspect} title={`Show ${pin.name} controls`}>
          <span className="bench-badge">{String(pin.number).padStart(2, "0")}</span>
          {pin.name}
          <span className="bench-kind">Digital input</span>
        </button>
        <button
          className="bench-remove"
          disabled={busy}
          aria-label={`Remove ${pin.name} from watch`}
          onClick={onRemove}
        >
          <X size={15} />
        </button>
      </div>
      <div className="bench-level" data-high={state.value === 1}>
        {state.value === null ? "—" : state.value === 1 ? "1 HIGH" : "0 LOW"}
      </div>
      <Sparkline samples={state.history} />
    </section>
  );
}

export function EmptyChannel({ onChoose, disabled }: { onChoose: () => void; disabled: boolean }) {
  return (
    <button className="bench-empty" onClick={onChoose} disabled={disabled}>
      <Plus size={14} /> Choose input
    </button>
  );
}
