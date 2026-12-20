import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { Monitor, ZoomIn, ZoomOut, Camera, Circle, Square, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Check, Undo2, Maximize, Minimize, LockOpen } from "lucide-react";
import { PACKED_BYTES, SCREEN_W, SCREEN_H, unpack } from "./screenFrames";
import { useGifRecorder } from "./useGifRecorder";
import { screenStreamStart, screenStreamStop, screenUnlock, sendInputEvent } from "../../lib/tauri";
import { commandErrorMessage } from "../../lib/commandError";
import { base64ToUint8Array } from "../../lib/encoding";
import { DEFAULT_SETTINGS, loadSettings, subscribeSettings, updateSettings, type AppSettings } from "../../lib/settings";
import { ControlZoom } from "./ControlZoom";
import { Spinner } from "../ui/Spinner";
import {
  createScreenInputController,
  INPUT_REPEAT,
  type ScreenInputController,
} from "./screenInput";

const SCREEN_ASPECT = SCREEN_W / SCREEN_H;
const SCREEN_FRAME_BORDER_PX = 5;
const FULLSCREEN_PADDING_Y = 16;
const FULLSCREEN_HEADER_ESTIMATE = 45;
const FULLSCREEN_DPAD_ESTIMATE = 150;
const WINDOW_CHROME_ESTIMATE = 30;

// InputKey enum values from Flipper protobuf
const KEY_UP = 0, KEY_DOWN = 1, KEY_RIGHT = 2, KEY_LEFT = 3, KEY_OK = 4, KEY_BACK = 5;
// Cap synthesized REPEAT events in the input wait-list. PRESS/SHORT/LONG and
// especially RELEASE are never dropped: doing so would corrupt the firmware's
// input sequence or leave a key stuck down.
const MAX_PENDING_INPUTS = 8;

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const SCALES = [1, 2, 3, 4, 5] as const;
const DEFAULT_SCALE_INDEX = 3;

function formatScale(scale: number): string {
  return `${scale}x`;
}

function DpadBtn({ icon, inputKey, input, ariaLabel, label }: { icon: React.ReactNode; inputKey: number; input: ScreenInputController; ariaLabel: string; label?: string }) {
  const token = (pointerId: number) => `pointer:${pointerId}`;

  const begin = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    if (input.start(token(e.pointerId), inputKey)) {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const finish = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    input.finish(token(e.pointerId));
  };

  const cancel = (e: React.PointerEvent<HTMLButtonElement>) => {
    input.cancel(token(e.pointerId));
  };

  return (
    <button
      type="button"
      onPointerDown={begin}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onContextMenu={(e) => e.preventDefault()}
      aria-label={ariaLabel}
      style={{ touchAction: "none" }}
      className="flex flex-col items-center justify-center gap-0.5 size-[2.25em] rounded-md border border-border-subtle bg-surface hover:bg-elevated hover:border-flipper/40 active:bg-flipper/30 active:border-flipper text-secondary hover:text-primary transition-colors"
      title={ariaLabel}
    >
      {icon}
      {label && <span className="text-[max(8px,0.5625em)] text-secondary leading-none">{label}</span>}
    </button>
  );
}

export function ScreenViewer() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const screenAreaRef = useRef<HTMLDivElement>(null);
  const dpadRef = useRef<HTMLDivElement>(null);
  const [connected, setConnected] = useState(false);
  const [scaleIndex, setScaleIndex] = useState(DEFAULT_SCALE_INDEX);
  const scale = SCALES[scaleIndex];
  const [error, setError] = useState<string | null>(null);
  const [unlockState, setUnlockState] = useState<"idle" | "pending" | "sent">("idle");
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const requestUnlock = async () => {
    if (!connected || unlockState !== "idle") return;
    setUnlockState("pending");
    setUnlockError(null);
    try {
      await screenUnlock();
      // The acknowledgement confirms receipt. The streamed display shows
      // whether the firmware actually unlocked the desktop.
      setUnlockState("sent");
    } catch (err) {
      setUnlockState("idle");
      setUnlockError(commandErrorMessage(err, "screen_unlock"));
    }
  };

  useEffect(() => {
    if (unlockState !== "sent") return;
    const timer = window.setTimeout(() => setUnlockState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [unlockState]);
  const [fullscreenScreenSize, setFullscreenScreenSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const settingsRef = useRef<AppSettings | null>(null);
  const latest = useRef<Uint8Array | null>(null);
  const paintNow = useRef<(() => void) | null>(null);
  const gifPath = useCallback(
    () => joinDir(settingsRef.current?.screenStream.gifDir, "flipper-recording.gif"), [],
  );
  const gif = useGifRecorder(latest, gifPath);
  const { isRecording, elapsed: recordElapsed, recording } = gif;
  const [controlZoom, setControlZoom] = useState(DEFAULT_SETTINGS.screenStream.controlZoom);
  const [zoomError, setZoomError] = useState(false);
  const pendingZoom = useRef<Promise<AppSettings> | null>(null);
  useEffect(() => {
    const apply = (settings: AppSettings) => {
      settingsRef.current = settings;
      if (pendingZoom.current === null) {
        setControlZoom(settings.screenStream.controlZoom);
        setZoomError(false);
      }
    };
    void loadSettings().then(apply).catch(() => {});
    return subscribeSettings(apply);
  }, []);

  const changeControlZoom = (value: number) => {
    setControlZoom(value);
    setZoomError(false);
    const saving = updateSettings({ screenStream: { controlZoom: value } });
    pendingZoom.current = saving;
    void saving.catch(() => {
      if (pendingZoom.current === saving) setZoomError(true);
    }).finally(() => {
      if (pendingZoom.current === saving) pendingZoom.current = null;
    });
  };

  const [isFullscreen, setIsFullscreen] = useState(false);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => !prev);
  }, []);

  const joinDir = (dir: string | null | undefined, filename: string) =>
    dir ? `${dir.replace(/[\\/]+$/, "")}/${filename}` : filename;

  // Lock the OS window's minimum height while fullscreen is active so the
  // full-width stream usually fits. The canvas sizing still has its own
  // aspect-ratio guard below, so smaller displays fall back to contain sizing
  // instead of distorting.
  useEffect(() => {
    if (!isFullscreen) return;
    const win = getCurrentWindow();

    const apply = () => {
      const innerW = window.innerWidth;
      const reserved =
        (headerRef.current?.offsetHeight ?? FULLSCREEN_HEADER_ESTIMATE) +
        (dpadRef.current?.offsetHeight ?? (connected ? FULLSCREEN_DPAD_ESTIMATE : 0)) +
        FULLSCREEN_PADDING_Y +
        WINDOW_CHROME_ESTIMATE;
      const minHeight = Math.min(
        window.screen.availHeight - WINDOW_CHROME_ESTIMATE,
        Math.ceil(innerW / SCREEN_ASPECT) + reserved,
      );
      void win.setMinSize(new LogicalSize(400, minHeight)).catch(() => {});
      if (window.innerHeight < minHeight) {
        void win.setSize(new LogicalSize(innerW, minHeight)).catch(() => {});
      }
    };

    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      // Clear the constraint so the user can shrink the window again after
      // exiting fullscreen.
      void win.setMinSize(null).catch(() => {});
    };
  }, [isFullscreen, connected, controlZoom]);

  useEffect(() => {
    if (!isFullscreen) {
      setFullscreenScreenSize(null);
      return;
    }

    const area = screenAreaRef.current;
    if (!area) return;

    const apply = () => {
      const frameChrome = SCREEN_FRAME_BORDER_PX * 2;
      const availableWidth = area.clientWidth - frameChrome;
      const availableHeight = area.clientHeight - frameChrome;
      if (availableWidth <= 0 || availableHeight <= 0) return;

      const nextWidth = Math.floor(
        Math.min(availableWidth, availableHeight * SCREEN_ASPECT),
      );
      const nextHeight = Math.floor(nextWidth / SCREEN_ASPECT);
      setFullscreenScreenSize((prev) =>
        prev?.width === nextWidth && prev?.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };

    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(area);
    return () => observer.disconnect();
  }, [isFullscreen, connected]);

  const zoomIn = useCallback(() => {
    setScaleIndex((i) => Math.min(SCALES.length - 1, i + 1));
  }, []);
  const zoomOut = useCallback(() => {
    setScaleIndex((i) => Math.max(0, i - 1));
  }, []);

  const saveScreenshot = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    paintNow.current?.();
    const dataUrl = canvas.toDataURL("image/png");
    const b64 = dataUrl.replace(/^data:image\/png;base64,/, "");
    const bytes = base64ToUint8Array(b64);

    const path = await save({
      defaultPath: joinDir(settingsRef.current?.screenStream.screenshotDir, "flipper-screen.png"),
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (path) await writeFile(path, bytes);
  }, []);

  // Serial wait-list for input events. Each call chains onto the previous so
  // only one `sendInputEvent` is in flight at a time. The input controller
  // emits the same PRESS / SHORT-or-LONG / REPEAT / RELEASE lifecycle as the
  // physical buttons and qFlipper for every key and every input source.
  const inputChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingInputsRef = useRef(0);

  const enqueueInput = useCallback((key: number, inputType: number) => {
    if (
      inputType === INPUT_REPEAT &&
      pendingInputsRef.current >= MAX_PENDING_INPUTS
    ) return;
    pendingInputsRef.current += 1;
    inputChainRef.current = inputChainRef.current
      .then(() => sendInputEvent(key, inputType))
      .catch(() => {})
      .finally(() => {
        pendingInputsRef.current -= 1;
      });
  }, []);

  const inputController = useMemo(
    () => createScreenInputController(enqueueInput),
    [enqueueInput],
  );

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let mounted = true;

    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) {
      setError("Could not initialize the screen canvas.");
      return;
    }
    const image = ctx.createImageData(SCREEN_W, SCREEN_H);
    const pixels = new Uint32Array(image.data.buffer);
    let frameId: number | null = null;
    let lastPainted: Uint8Array | null = null;
    let previous = "";
    const paint = () => {
      const current = latest.current;
      if (!current || !mounted || current === lastPainted || document.hidden) return;
      unpack(current, pixels);
      ctx.putImageData(image, 0, 0);
      lastPainted = current;
    };
    const schedule = () => {
      if (frameId !== null || document.hidden) return;
      frameId = requestAnimationFrame(() => {
        frameId = null;
        paint();
      });
    };
    paintNow.current = paint;
    document.addEventListener("visibilitychange", schedule);

    (async () => {
      try {
        unlisten = await listen<string>("screen-frame", (event) => {
          if (!mounted || previous === event.payload) return;
          const bytes = base64ToUint8Array(event.payload);
          if (bytes.length !== PACKED_BYTES) return;
          previous = event.payload;
          latest.current = bytes;
          // Preserve recording timing independently of display coalescing.
          recording.current?.append(bytes, performance.now());
          schedule();
        });

        if (!mounted) {
          unlisten();
          return;
        }
        await screenStreamStart();
        if (mounted) setConnected(true);
      } catch (err) {
        if (mounted) setError(String(err));
      }
    })();

    return () => {
      mounted = false;
      unlisten?.();
      if (frameId !== null) cancelAnimationFrame(frameId);
      document.removeEventListener("visibilitychange", schedule);
      latest.current = null;
      paintNow.current = null;
      // Balance every pointer/keyboard PRESS before stopping the stream. The
      // release events are appended to the same promise chain, so teardown
      // cannot overtake them and leave a key held on the device.
      inputController.cancelAll();
      void screenStreamStop(inputChainRef.current).catch(() => {});
      setConnected(false);
    };
  }, [inputController, recording]);

  // Global keyboard shortcuts while the viewer is open, without requiring focus.
  // Skip if the user is typing in an input (e.g. the CLI) so text entry wins.
  //
  // Browser auto-repeat is ignored because the shared controller emits Flipper
  // REPEAT events on its own after LONG. Pointer and keyboard holds therefore
  // have exactly the same lifecycle for arrows, OK, and Back.
  useEffect(() => {
    if (!connected) return;
    const keyMap: Record<string, number> = {
      ArrowUp: KEY_UP, ArrowDown: KEY_DOWN,
      ArrowLeft: KEY_LEFT, ArrowRight: KEY_RIGHT,
      Enter: KEY_OK, Backspace: KEY_BACK,
    };
    const isTextTarget = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTextTarget(e.target)) return;
      if (e.key === "Enter" && e.target instanceof HTMLButtonElement) return;
      const fkey = keyMap[e.key];
      if (fkey === undefined) return;
      e.preventDefault();
      if (e.repeat) return; // hold = one press, not many
      inputController.start(`keyboard:${e.code}`, fkey);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (inputController.finish(`keyboard:${e.code}`)) e.preventDefault();
    };

    // Alt-tabbing mid-hold means we'd never see keyup; balance it with RELEASE.
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", inputController.cancelAll);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", inputController.cancelAll);
      inputController.cancelAll();
    };
  }, [connected, inputController]);

  // Fullscreen shortcuts: F toggles, Escape exits
  useEffect(() => {
    const isTextTarget = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTextTarget(e.target)) return;
      if (!e.repeat && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === "Escape" && isFullscreen) {
        e.preventDefault();
        setIsFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleFullscreen, isFullscreen]);

  const width = SCREEN_W * scale;
  const height = SCREEN_H * scale;

  return (
    <div
      className={
        isFullscreen
          ? "fixed inset-0 z-50 flex flex-col bg-app overflow-hidden"
          : "flex-1 min-h-0 flex flex-col bg-app overflow-hidden"
      }
    >
      {/* Header */}
      <div ref={headerRef} className="flex items-center justify-between px-3 py-2 border-b border-border-subtle bg-panel/50 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <Monitor size={14} className="text-accent shrink-0" />
          <span className="text-xs text-primary font-medium">Screen</span>
          {!connected && !error && (
            <span className="text-[11px] text-dim">connecting…</span>
          )}
          {isRecording && (
            <span
              className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-danger/15 border border-danger/30 text-danger text-[11px] font-mono tabular-nums"
              role="status"
              aria-live="polite"
            >
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-danger opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-danger" />
              </span>
              <span>REC {formatElapsed(recordElapsed)}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title={isFullscreen ? "Exit fullscreen (F / Esc)" : "Fullscreen (F)"}
            className="p-1 text-muted hover:text-primary rounded transition-colors"
          >
            {isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
          </button>

          {/* Zoom group */}
          <div className="flex items-center gap-0.5 px-1 py-0.5 rounded border border-border-subtle bg-surface/40">
            <button
              onClick={zoomOut}
              disabled={scaleIndex === 0}
              aria-label="Zoom out"
              className="p-0.5 text-muted hover:text-primary rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              title="Zoom out"
            >
              <ZoomOut size={13} />
            </button>
            <span className="text-[10px] text-dim w-9 text-center tabular-nums">
              {formatScale(scale)}
            </span>
            <button
              onClick={zoomIn}
              disabled={scaleIndex === SCALES.length - 1}
              aria-label="Zoom in"
              className="p-0.5 text-muted hover:text-primary rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              title="Zoom in"
            >
              <ZoomIn size={13} />
            </button>
          </div>

          <button
            onClick={saveScreenshot}
            disabled={!connected}
            aria-label="Save screenshot"
            className="p-1 text-muted hover:text-primary rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
            title="Save screenshot (PNG)"
          >
            <Camera size={14} />
          </button>

          {/* Divider */}
          <div className="w-px h-5 bg-border-subtle mx-0.5" />

          <button
            type="button"
            onClick={requestUnlock}
            disabled={!connected || unlockState !== "idle"}
            aria-label="Unlock Flipper"
            title="Ask the Flipper to unlock its screen"
            className="flex items-center justify-center gap-1.5 min-w-20 px-2.5 py-1 rounded-full text-[11px] font-medium border border-border-subtle bg-surface/60 text-secondary hover:border-accent/40 hover:text-accent disabled:cursor-default disabled:opacity-60"
          >
            {unlockState === "pending" ? <Spinner size={12} /> : unlockState === "sent" ? <Check size={12} /> : <LockOpen size={12} />}
            <span aria-live="polite">
              {unlockState === "pending" ? "Sending…" : unlockState === "sent" ? "Sent" : "Unlock"}
            </span>
          </button>

          {/* Prominent GIF record button */}
          <button
            onClick={isRecording ? gif.stop : gif.start}
            disabled={!connected || gif.progress !== null || gif.saving || !!gif.retry}
            aria-label={isRecording ? "Stop recording" : "Record GIF"}
            title={isRecording ? "Stop recording" : "Record GIF"}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
              isRecording
                ? "bg-danger/20 border-danger/50 text-danger hover:bg-danger/30"
                : "bg-surface/60 border-border-subtle text-secondary hover:bg-danger/10 hover:border-danger/40 hover:text-danger"
            }`}
          >
            {isRecording ? (
              <>
                <Square size={11} fill="currentColor" />
                <span>Stop</span>
              </>
            ) : (
              <>
                <Circle size={11} fill="currentColor" className="text-danger" />
                <span>Record GIF</span>
              </>
            )}
          </button>
        </div>
      </div>

      {(gif.progress !== null || gif.failure || gif.retry) && (
        <div role="status" className="flex items-center gap-3 px-3 py-2 text-xs bg-panel text-secondary">
          <span className="flex-1 truncate">
            {gif.progress !== null ? `Encoding GIF … ${gif.progress}%` : gif.failure || "GIF not saved"}
          </span>
          {gif.retry && <button className="text-accent" disabled={gif.saving} onClick={gif.retry}>Save again</button>}
          <button disabled={gif.saving} onClick={gif.cancel} className="underline">
            {gif.progress !== null ? "Cancel encoding" : gif.retry ? "Discard GIF" : "Dismiss"}
          </button>
        </div>
      )}

      {unlockError && (
        <div role="alert" className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-danger bg-danger/10">
          <span>Couldn’t unlock the Flipper. {unlockError}</span>
          <button type="button" className="underline" onClick={() => setUnlockError(null)}>Dismiss</button>
        </div>
      )}

      {/* Canvas */}
      <div
        ref={screenAreaRef}
        className={`flex-1 min-h-0 bg-app flex overflow-auto ${
          isFullscreen ? "p-2" : "p-6"
        }`}
      >
        {error ? (
          <div className="m-auto text-xs text-danger px-4 py-8">{error}</div>
        ) : (
          <div
            style={
              isFullscreen
                ? {
                    width: fullscreenScreenSize?.width ?? width,
                    height: fullscreenScreenSize?.height ?? height,
                  }
                : { width, height }
            }
            className={`relative m-auto shrink-0 rounded-md border-[5px] border-[#FF8300] overflow-hidden transition-shadow ${
              isRecording
                ? "shadow-[0_0_0_2px_rgba(239,68,68,0.55),0_0_28px_4px_rgba(239,68,68,0.25)]"
                : ""
            }`}
          >
            {!connected && (
              <div className="absolute inset-0 flex items-center justify-center">
                <Spinner size={20} />
              </div>
            )}
            <canvas
              ref={canvasRef}
              width={SCREEN_W}
              height={SCREEN_H}
              style={{
                width: "100%",
                height: "100%",
                imageRendering: "pixelated",
                opacity: connected ? 1 : 0.15,
              }}
              className="block"
            />
          </div>
        )}
      </div>

      {/* D-pad */}
      {connected && (
        <div ref={dpadRef} className="relative flex items-center justify-center px-3 py-4 border-t border-border-subtle bg-panel/30 shrink-0">
          {/* Use em units so the icons, hit targets and spacing scale together. */}
          <div className="flex items-center gap-[1.25em]" style={{ fontSize: 16 * controlZoom / 100 }}>
            {/* Directional pad */}
            <div className="grid grid-cols-3 grid-rows-3 gap-[0.25em]">
              <div />
              <DpadBtn icon={<ArrowUp size="0.875em" />} inputKey={KEY_UP} input={inputController} ariaLabel="Up" />
              <div />
              <DpadBtn icon={<ArrowLeft size="0.875em" />} inputKey={KEY_LEFT} input={inputController} ariaLabel="Left" />
              <DpadBtn icon={<Check size="0.875em" />} inputKey={KEY_OK} input={inputController} ariaLabel="OK" />
              <DpadBtn icon={<ArrowRight size="0.875em" />} inputKey={KEY_RIGHT} input={inputController} ariaLabel="Right" />
              <div />
              <DpadBtn icon={<ArrowDown size="0.875em" />} inputKey={KEY_DOWN} input={inputController} ariaLabel="Down" />
              <div />
            </div>
            {/* Back */}
            <DpadBtn icon={<Undo2 size="0.875em" />} inputKey={KEY_BACK} input={inputController} ariaLabel="Back" label="Back" />
          </div>
          <ControlZoom value={controlZoom} onChange={changeControlZoom} />
          {zoomError && (
            <span role="alert" className="absolute left-3 bottom-2 text-[11px] text-danger">
              Couldn’t save button size.
            </span>
          )}
        </div>
      )}
    </div>
  );
}
