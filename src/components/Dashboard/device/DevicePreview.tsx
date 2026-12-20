import { useEffect, useRef, useState } from "react";
import { Expand, Pause, Play, RotateCcw, X } from "lucide-react";
import { finishes, savedFinish, saveFinish, type Finish } from "../../../lib/deviceFinish";
import { renderer } from "./renderer";
import "./preview.css";

const home = { yaw: 0, pitch: 0 };
const hoverPeriod = 3.8;
const finishLabel = (finish: Finish) => (finish === "Ivory" ? "White(default)" : finish);
const tilt = (angle: number) => Math.max(-Math.PI / 2, Math.min(Math.PI / 2, angle));

type PreviewProps = {
  uid?: string | null;
  detected: Finish;
  unavailable: () => void;
};

export default function DevicePreview({ uid, detected, unavailable }: PreviewProps) {
  const [picked, setPicked] = useState(() => savedFinish(uid));
  const finish = picked ?? detected;
  const [expanded, setExpanded] = useState(false);
  const [motion, setMotion] = useState(
    () => !matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const pose = useRef({ ...home });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const scene = useRef<ReturnType<typeof renderer> | null>(null);
  const redraw = useRef(() => {});
  const animate = useRef(motion);
  const elapsed = useRef(0);

  useEffect(() => {
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setMotion(!preference.matches);
    preference.addEventListener("change", change);
    return () => preference.removeEventListener("change", change);
  }, []);

  useEffect(() => {
    const surface = canvas.current!;
    const stage = surface.parentElement!;
    const modal = dialog.current;
    if (expanded) modal?.showModal();
    let model: ReturnType<typeof renderer>;
    try {
      model = renderer(surface);
    } catch {
      unavailable();
      return;
    }
    scene.current = model;
    let visible = false,
      frame = 0,
      timer = 0,
      last = 0;

    function draw(now: number) {
      frame = 0;
      if (!visible || document.hidden) return;
      if (animate.current && !drag.current) {
        // Only wake up for idle frames at ~20 fps. Dragging uses the display rate.
        elapsed.current += Math.min(64, now - last) / 1000;
        timer = window.setTimeout(refresh, 41);
      }
      last = now;
      // Only user input changes the viewing angle. The shadow follows the same lift.
      const lift = Math.sin((elapsed.current * 2 * Math.PI) / hoverPeriod);
      model.draw(pose.current.yaw, pose.current.pitch, lift);
      stage.style.setProperty("--fz-lift", String(lift));
    }
    function refresh() {
      clearTimeout(timer);
      if (!frame && visible && !document.hidden) frame = requestAnimationFrame(draw);
    }
    redraw.current = refresh;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const ratio = Math.min(2, window.devicePixelRatio, 2048 / width);
      surface.width = Math.max(1, Math.round(width * ratio));
      surface.height = Math.max(1, Math.round(height * ratio));
      refresh();
    });
    const visibility = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    resize.observe(surface);
    visibility.observe(surface);
    document.addEventListener("visibilitychange", refresh);
    surface.addEventListener("webglcontextlost", unavailable);
    return () => {
      modal?.close();
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      surface.removeEventListener("webglcontextlost", unavailable);
      drag.current = null;
      scene.current = null;
      model.dispose();
    };
  }, [expanded, unavailable]);

  useEffect(() => {
    try {
      scene.current?.load(finish);
      redraw.current();
    } catch {
      unavailable();
    }
  }, [expanded, finish, unavailable]);

  useEffect(() => {
    animate.current = motion;
    redraw.current();
  }, [motion]);

  function reset() {
    elapsed.current = 0;
    pose.current = { ...home };
    redraw.current();
  }
  const stage = (
    <div className="fz-stage">
      <canvas
        ref={canvas}
        tabIndex={0}
        role="img"
        aria-label={`${finishLabel(finish)} Flipper Zero. Drag or use arrow keys to rotate. Double-click or press Home for the front view.`}
        title="Drag to rotate · Double-click for front view"
        onDoubleClick={reset}
        onKeyDown={(e) => {
          const p = pose.current;
          switch (e.key) {
            case "ArrowLeft":
              p.yaw -= 0.2;
              break;
            case "ArrowRight":
              p.yaw += 0.2;
              break;
            case "ArrowUp":
              p.pitch = tilt(p.pitch - 0.2);
              break;
            case "ArrowDown":
              p.pitch = tilt(p.pitch + 0.2);
              break;
            case "Home":
              reset();
              break;
            default:
              return;
          }
          e.preventDefault();
          redraw.current();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || drag.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start?.id !== e.pointerId) return;
          const speed = 4 / e.currentTarget.clientWidth;
          pose.current.yaw += (e.clientX - start.x) * speed;
          pose.current.pitch = tilt(pose.current.pitch + (e.clientY - start.y) * speed);
          start.x = e.clientX;
          start.y = e.clientY;
          redraw.current();
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.id === e.pointerId) {
            drag.current = null;
            redraw.current();
          }
        }}
      />
    </div>
  );
  const playLabel = motion ? "Pause motion" : "Resume motion";
  const playback = (
    <button aria-label={playLabel} title={playLabel} onClick={() => setMotion(!motion)}>
      {motion ? <Pause size={14} /> : <Play size={14} />}
    </button>
  );

  return (
    <div className="fz-preview">
      {!expanded && stage}
      <div className="fz-tools">
        {!expanded && playback}
        <button
          onClick={() => setExpanded(true)}
          aria-label="Expand 3D device"
          title="Expand 3D device"
        >
          <Expand size={14} />
        </button>
      </div>
      {expanded && (
        <dialog
          className="fz-lightbox"
          aria-label="Flipper Zero 3D preview"
          ref={dialog}
          onCancel={() => setExpanded(false)}
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpanded(false);
          }}
        >
          <div className="fz-studio">
            <header>
              <span>Flipper Zero</span>
              <small>3D preview</small>
              <button onClick={() => setExpanded(false)} aria-label="Close preview">
                <X size={18} />
              </button>
            </header>
            {stage}
            <footer>
              <div className="fz-finishes" role="group" aria-label="Device finish">
                {finishes.map((f) => (
                  <button
                    key={f}
                    aria-pressed={finish === f}
                    onClick={() => {
                      setPicked(f);
                      saveFinish(f, uid);
                    }}
                  >
                    <i data-finish={f} />
                    {finishLabel(f)}
                  </button>
                ))}
              </div>
              <div className="fz-actions">
                {playback}
                <button onClick={reset} title="Reset view" aria-label="Reset view">
                  <RotateCcw size={15} />
                </button>
              </div>
            </footer>
            <p>Drag or use arrow keys to rotate · Double-click for front view</p>
          </div>
        </dialog>
      )}
    </div>
  );
}
