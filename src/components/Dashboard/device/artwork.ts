import { HEADER_PINS } from "../../../types/gpio";
import type { Finish } from "../../../lib/deviceFinish";
import original from "../../../assets/flipper-zero/FZWhiteNormal.svg?raw";
import { prints, type Print } from "./mesh";

export function artwork(finish: Finish) {
  const sheet = document.createElement("canvas");
  sheet.width = sheet.height = 1024;
  const ctx = sheet.getContext("2d")!;
  function paint(name: Print, draw: (w: number, h: number) => void) {
    const [x, y, w, h] = prints[name];
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    draw(w, h);
    ctx.restore();
  }

  // Original 128 × 64 landscape for the preview. No device screen polling.
  paint("lcd", () => {
    ctx.scale(4, 4);
    ctx.beginPath();
    ctx.roundRect(0, 0, 128, 64, 5);
    ctx.clip();
    const glow = ctx.createRadialGradient(65, 32, 8, 66, 34, 73);
    glow.addColorStop(0, "#ffbd48");
    glow.addColorStop(1, "#ff7b13");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, 128, 64);
    ctx.fillStyle = "#412409";
    const dot = (x: number, y: number, w = 1, h = 1) => ctx.fillRect(x, y, w, h);
    for (let i = 0; i < 4; i++) dot(6 + 3 * i, 9 - i, 2, 2 + i);
    dot(21, 8, 85, 1);
    dot(110, 6, 11);
    dot(110, 11, 11);
    dot(110, 7, 1, 4);
    dot(120, 7, 1, 4);
    dot(121, 8, 1, 2);
    dot(112, 8, 6, 2);
    for (let i = 0; i < 19; i++) dot(((17 + i * 41) % 118) + 5, 14 + ((i * 13) % 19));
    for (let y = -13; y < 14; y++) {
      const radius = Math.round(Math.sqrt(180 - y * y));
      if (y < 1 || y % 3 !== 0) dot(82 - radius, 33 + y, radius * 2);
    }
    for (let x = 0; x < 128; x++) {
      const hill = Math.round(
        Math.min(
          47,
          25 + Math.abs(x - 33) * 0.8,
          29 + Math.abs(x - 48) * 0.8,
          26 + Math.abs(x - 111) * 0.9,
        ),
      );
      dot(x, hill, 1, 48 - hill);
      if (x % 7 < 5) dot(x, 49, 1, 1);
      const near = Math.floor(Math.min(61, 46 + x * 0.38, 42 + (128 - x) * 0.44));
      dot(x, near, 1, 64 - near);
    }
    for (let i = 0; i < 8; i++) {
      dot(47 + ((i * 7) % 30), 52 + (i % 6), 3 + (i % 4));
      dot(77 + ((i * 3) % 13), 52 + (i % 5), 4);
    }
    for (const [x, y, h] of [
      [11, 23, 29],
      [17, 33, 23],
      [6, 33, 18],
      [105, 32, 23],
      [117, 26, 28],
      [123, 39, 14],
    ]) {
      for (let i = 0; i < h; i++) {
        const w = Math.floor(i * 0.24 * (1 - (i % 6) * 0.09));
        dot(x - w, y + i, 2 * w + 1);
      }
    }
    ctx.fillStyle = "rgba(88,40,0,.09)";
    for (let y = 0; y < 64; y++) dot(0, y, 128, 0.25);
  });
  paint("brand", (w, h) => {
    // Reuse the seven vector glyphs from the existing Dashboard illustration.
    const svg = new DOMParser().parseFromString(original, "image/svg+xml");
    ctx.scale(w / 110, h / 13);
    ctx.translate(-80, -76);
    ctx.fillStyle = "#ff8013";
    Array.from(svg.querySelectorAll("path"))
      .slice(-7)
      .forEach((path) => ctx.fill(new Path2D(path.getAttribute("d")!)));
  });
  ctx.lineWidth = 6;
  ctx.lineJoin = "round";
  function engrave(path: string) {
    ctx.save();
    ctx.translate(0, 3);
    ctx.strokeStyle = "#ffb05b";
    ctx.stroke(new Path2D(path));
    ctx.restore();
    ctx.strokeStyle = "#ad420a";
    ctx.stroke(new Path2D(path));
  }
  paint("keys", () => {
    ctx.translate(128, 128);
    for (let i = 0; i < 4; i++) {
      engrave("M0 -113 L20 -80 H-20 Z");
      ctx.rotate(Math.PI / 2);
    }
  });
  paint("back", () => engrave("M38 43 H76 A22 22 0 0 1 76 87 H44 M56 26 L36 43 L56 60"));
  ctx.textAlign = "center";
  ctx.fillStyle = finish === "Ivory" ? "#4d4a47" : "#f2eee3";
  paint("pins", (w) => {
    for (const { number, label } of HEADER_PINS) {
      const x = w / 2 + ((number - 1 + (number > 8 ? 6 : 0) - 11.5) * 2.7 * w) / 66;
      ctx.font = "bold 21px monospace";
      ctx.fillText(String(number), x, 192);
      ctx.font = "bold 21px monospace";
      ctx.fillText(label, x, 115, 37);
    }
  });
  paint("rear", (w) => {
    ctx.font = "bold 68px monospace";
    ctx.fillText("FLIPPER ZERO", w / 2, 125);
    ctx.font = "38px monospace";
    ctx.fillText("MODEL FZ.1  /  USB 5V", w / 2, 190);
    ctx.font = "32px monospace";
    ctx.fillText("flipperzero.one", w / 2, 244);
  });
  return sheet;
}
