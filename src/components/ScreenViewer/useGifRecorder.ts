import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { MAX_RECORD_MS, Recording } from "./screenFrames";

export function useGifRecorder(latest: RefObject<Uint8Array | null>, defaultPath: () => string) {
  const recording = useRef<Recording | null>(null);
  const worker = useRef<Worker | null>(null);
  const [isRecording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<Uint8Array | null>(null);
  const [saving, setSaving] = useState(false);

  const saveGif = useCallback(
    async (bytes: Uint8Array) => {
      setSaving(true);
      setFailure(null);
      try {
        const path = await save({
          defaultPath: defaultPath(),
          filters: [{ name: "GIF", extensions: ["gif"] }],
        });
        if (path) {
          await writeFile(path, bytes);
          setUnsaved(null);
        } else {
          setUnsaved(bytes);
        }
      } catch (error) {
        setFailure(String(error));
        setUnsaved(bytes);
      } finally {
        setSaving(false);
      }
    },
    [defaultPath],
  );

  const cancel = useCallback(() => {
    worker.current?.terminate();
    worker.current = null;
    setProgress(null);
    setFailure(null);
    setUnsaved(null);
  }, []);

  const start = () => {
    recording.current = new Recording(performance.now(), latest.current);
    setElapsed(0);
    setFailure(null);
    setRecording(true);
  };

  const stop = useCallback(() => {
    const job = recording.current?.finish(performance.now());
    recording.current = null;
    setRecording(false);
    if (!job?.frames.length) {
      setFailure("No screen frames received.");
      return;
    }
    try {
      const encoder = new Worker(new URL("./gif.worker.ts", import.meta.url), { type: "module" });
      worker.current = encoder;
      setProgress(0);
      encoder.onmessage = ({ data }: MessageEvent<number | Uint8Array>) => {
        if (worker.current !== encoder) return;
        if (typeof data === "number") {
          setProgress(data);
          return;
        }
        cancel();
        void saveGif(data);
      };
      encoder.onerror = (error) => {
        if (worker.current !== encoder) return;
        cancel();
        setFailure(error.message || "GIF encoding failed.");
      };
      encoder.postMessage(
        job,
        job.frames.map((f) => f.data.buffer),
      );
    } catch (error) {
      cancel();
      setFailure(String(error));
    }
  }, [cancel, saveGif]);

  useEffect(() => {
    if (!isRecording) return;
    const id = window.setInterval(() => {
      if (!recording.current) return;
      const duration = performance.now() - recording.current.startedAt;
      if (duration >= MAX_RECORD_MS) stop();
      else setElapsed(duration);
    }, 250);
    return () => window.clearInterval(id);
  }, [isRecording, stop]);

  useEffect(
    () => () => {
      recording.current = null;
      worker.current?.terminate();
      worker.current = null;
    },
    [],
  );

  return {
    recording,
    isRecording,
    elapsed,
    start,
    stop,
    progress,
    failure,
    cancel,
    saving,
    retry: unsaved ? () => void saveGif(unsaved) : null,
  };
}
