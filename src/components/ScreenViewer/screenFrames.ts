export const SCREEN_W = 128;
export const SCREEN_H = 64;
export const PACKED_BYTES = (SCREEN_W * SCREEN_H) / 8;
export const MAX_RECORD_MS = 60_000;
// GIF players commonly clamp shorter delays. One sample per 20 ms bounds
// the payload even if the device sends much faster than the display.
const SAMPLE_MS = 20;
export const MAX_RECORD_BYTES = (MAX_RECORD_MS / SAMPLE_MS) * PACKED_BYTES;

const pixels = new Uint32Array(new Uint8Array([0, 0, 0, 255, 255, 131, 0, 255]).buffer);
const indices = Uint8Array.from({ length: 256 * 8 }, (_, i) => {
  const byte = i >> 3;
  const bit = i & 7;
  return 1 - ((byte >> bit) & 1);
});

// Each byte is one vertical column of eight pixels, least significant
// bit at the top. GIF and canvas share the same palette and orientation.
export function unpack(packed: Uint8Array, output: Uint32Array | Uint8Array) {
  if (packed.length !== PACKED_BYTES || output.length !== SCREEN_W * SCREEN_H) {
    throw new Error("Unexpected Flipper frame size");
  }
  const rgba = output instanceof Uint32Array;
  for (let y = 0; y < SCREEN_H; y++) {
    const page = (y >> 3) * SCREEN_W;
    for (let x = 0; x < SCREEN_W; x++) {
      const index = indices[packed[page + x] * 8 + (y & 7)];
      output[y * SCREEN_W + x] = rgba ? pixels[index] : index;
    }
  }
}

export interface Sample {
  data: Uint8Array<ArrayBuffer>;
  at: number;
}

export interface GifJob {
  frames: Sample[];
  duration: number;
}

export class Recording {
  readonly startedAt: number;
  private frames: Sample[] = [];

  constructor(startedAt: number, current: Uint8Array | null) {
    this.startedAt = startedAt;
    if (current) this.append(current, startedAt);
  }

  append(data: Uint8Array, now: number) {
    const elapsed = now - this.startedAt;
    if (data.length !== PACKED_BYTES || elapsed < 0 || elapsed >= MAX_RECORD_MS) return;
    const at = this.frames.length ? elapsed : 0;
    const last = this.frames[this.frames.length - 1];
    if (last && Math.floor(last.at / SAMPLE_MS) === Math.floor(at / SAMPLE_MS)) {
      last.data.set(data);
      return;
    }
    if ((this.frames.length + 1) * PACKED_BYTES > MAX_RECORD_BYTES) return;
    // The paint buffer remains usable after transferring ownership to the worker.
    this.frames.push({ data: data.slice(), at });
  }

  finish(now: number): GifJob {
    return {
      frames: this.frames,
      duration: Math.min(MAX_RECORD_MS, Math.max(SAMPLE_MS, now - this.startedAt)),
    };
  }
}

// Quantize cumulative time, not each delta independently. This preserves
// both the final still and the total duration at non-integer frame rates.
export function frameDelays(job: GifJob): number[] {
  const end = Math.round(job.duration / 10);
  let emitted = 0;
  return job.frames.map((_, i) => {
    const next = job.frames[i + 1];
    const boundary = next ? Math.round(next.at / 10) : end;
    // A sub-20 ms tail would be stretched by many GIF players.
    const until = Math.max(emitted + 2, boundary);
    const delay = (end - until < 2 ? end : until) - emitted;
    emitted += delay;
    return delay * 10;
  });
}
