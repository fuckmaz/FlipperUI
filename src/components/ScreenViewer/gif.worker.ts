import { GIFEncoder, type Palette } from "gifenc";
import { frameDelays, SCREEN_H, SCREEN_W, unpack, type GifJob } from "./screenFrames";

const palette: Palette = [
  [0, 0, 0],
  [255, 131, 0],
];
self.onmessage = ({ data: job }: MessageEvent<GifJob>) => {
  const gif = GIFEncoder();
  const indexed = new Uint8Array(SCREEN_W * SCREEN_H);
  const delays = frameDelays(job);
  for (let i = 0; i < job.frames.length; i++) {
    if (delays[i] === 0) continue;
    unpack(job.frames[i].data, indexed);
    gif.writeFrame(indexed, SCREEN_W, SCREEN_H, { palette, delay: delays[i] });
    if (i % 40 === 0) self.postMessage(Math.floor((100 * i) / job.frames.length));
  }
  gif.finish();
  const bytes = gif.bytes();
  self.postMessage(bytes, { transfer: [bytes.buffer] });
};
