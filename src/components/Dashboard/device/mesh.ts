import type { Finish } from "../../../lib/deviceFinish";
type Point = [number, number, number];
type UV = [number, number];
type Face = [Point, Point];
export type Print = "lcd" | "brand" | "keys" | "back" | "pins" | "rear";

// Coordinates in the single printed artwork atlas (top-left origin).
export const prints: Record<Print, [number, number, number, number]> = {
  lcd: [4, 4, 512, 256],
  brand: [4, 272, 800, 104],
  keys: [540, 4, 256, 256],
  back: [816, 4, 128, 128],
  pins: [4, 390, 1008, 240],
  rear: [4, 644, 800, 320],
};

const front: Face = [
  [1, 0, 0],
  [0, 1, 0],
];
const rear: Face = [
  [-1, 0, 0],
  [0, 1, 0],
];
const top: Face = [
  [1, 0, 0],
  [0, 0, -1],
];
const bottom: Face = [
  [1, 0, 0],
  [0, 0, 1],
];
const right: Face = [
  [0, 0, -1],
  [0, 1, 0],
];
const ir: Face = [
  [0.6, 0.8, 0],
  [0, 0, -1],
];
const bevel: Face = [
  [1, 0, 0],
  [0, Math.SQRT1_2, Math.SQRT1_2],
];

function cross([a, b, c]: Point, [x, y, z]: Point): Point {
  return [b * z - c * y, c * x - a * z, a * y - b * x];
}
function move([x, y, z]: Point, [a, b, c]: Point, t = 1): Point {
  return [x + a * t, y + b * t, z + c * t];
}
function unit(p: Point): Point {
  return move([0, 0, 0], p, 1 / Math.hypot(...p));
}

// Counterclockwise contours with a constant number of samples per corner
// so differently shaped sections can be joined along the depth axis.
function contour(corners: UV[], r: number, steps = 6): UV[] {
  return corners.flatMap(([x, y], i) => {
    function towards(offset: number): UV {
      const [a, b] = corners[(i + corners.length + offset) % corners.length];
      const factor = Math.min(0.499, r / Math.hypot(a - x, b - y));
      return [(a - x) * factor, (b - y) * factor];
    }
    const a = towards(-1),
      b = towards(1);
    return Array.from({ length: steps + 1 }, (_, j): UV => {
      const t = j / steps,
        s = 1 - t;
      return [x + a[0] * s * s + b[0] * t * t, y + a[1] * s * s + b[1] * t * t];
    });
  });
}
function outline(inset: number, low = -20 + inset, high = 20 - inset) {
  return contour(
    [
      [-50 + inset, 0],
      [-35 + inset, low],
      [50 - inset, low],
      [50 - inset, 6 - inset * 0.25],
      [38 - inset, high],
      [-35 + inset, high],
    ],
    4 - inset * 0.28,
  );
}

export const stride = 13;
export function buildModel(finish: Finish) {
  const clear = finish === "Transparent",
    black = finish === "Black";
  const plastic = black ? 0x2d3034 : 0xf7eedc;
  const edge = clear ? 0x8c99a1 : black ? 0x16171b : 0xc1bdaf;
  const orange = 0xff740a,
    ink = 0x14141a,
    graphite = 0x1f2227;
  const vertices: number[] = [];
  let color = plastic,
    shine = 0.25,
    alpha = 1;
  function paint(rgb: number, spec = 0.25, opacity = 1) {
    color = rgb;
    shine = spec;
    alpha = opacity;
  }
  function vertex(p: Point, n: Point, u = -1, v = -1) {
    vertices.push(
      ...p,
      ...n,
      (color >> 16) / 255,
      ((color >> 8) & 255) / 255,
      (color & 255) / 255,
      shine,
      alpha,
      u,
      v,
    );
  }
  function section(c: Point, [u, v]: Face, loop: UV[], depth: number) {
    const base = move(c, cross(u, v), depth);
    return loop.map(([x, y]) => move(move(base, u, x), v, y));
  }
  function cap(ring: Point[], n: Point) {
    const center = move(
      [0, 0, 0],
      ring.reduce((a, b) => move(a, b)),
      1 / ring.length,
    );
    ring.forEach((p, i) => {
      vertex(center, n);
      vertex(p, n);
      vertex(ring[(i + 1) % ring.length], n);
    });
  }
  function bridge(a: Point[], b: Point[]) {
    const normals = a.map((p, i) => {
      const next = (i + 1) % a.length;
      return unit(cross(move(a[next], p, -1), move(b[i], p, -1)));
    });
    const smooth = normals.map((n, i) => unit(move(n, normals[(i + a.length - 1) % a.length])));
    a.forEach((p, i) => {
      const j = (i + 1) % a.length;
      vertex(p, smooth[i]);
      vertex(a[j], smooth[j]);
      vertex(b[j], smooth[j]);
      vertex(p, smooth[i]);
      vertex(b[j], smooth[j]);
      vertex(b[i], smooth[i]);
    });
  }
  function solid(sections: Point[][], n: Point) {
    cap([...sections[0]].reverse(), move([0, 0, 0], n, -1));
    for (let i = 1; i < sections.length; i++) bridge(sections[i - 1], sections[i]);
    cap(sections[sections.length - 1], n);
  }
  // The center is on the exposed surface. Depth extends into the part.
  function part(c: Point, w: number, h: number, d: number, r: number, face: Face = front, lip = 0) {
    function ring(z: number, inset = 0) {
      const x = w / 2 - inset,
        y = h / 2 - inset;
      const shape =
        w === h && r >= w * 0.49
          ? Array.from({ length: r > 5 ? 64 : 24 }, (_, i): UV => {
              const a = (2 * Math.PI * i) / (r > 5 ? 64 : 24);
              return [x * Math.cos(a), y * Math.sin(a)];
            })
          : contour(
              [
                [-x, -y],
                [x, -y],
                [x, y],
                [-x, y],
              ],
              Math.max(0.02, r - inset),
              r > 2 ? 9 : 3,
            );
      return section(c, face, shape, z);
    }
    solid(lip ? [ring(-d), ring(-lip), ring(0, lip)] : [ring(-d), ring(0)], cross(...face));
  }
  function print(key: Print, c: Point, w: number, h: number, face: Face = front) {
    const [x, y, a, b] = prints[key];
    const n = cross(...face);
    paint(0xffffff, key === "lcd" ? -0.25 : 0.05);
    for (const [u, v] of [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 1],
      [1, 0],
      [0, 0],
    ]) {
      vertex(
        move(move(c, face[0], (u - 0.5) * w), face[1], (0.5 - v) * h),
        n,
        (x + u * a) / 1024,
        (y + v * b) / 1024,
      );
    }
  }
  function hull(z: number, i: number, lo?: number, hi?: number) {
    return section([0, 0, 0], front, outline(i, lo, hi), z);
  }
  function casework() {
    solid(
      [hull(-12, 4), hull(-11.6, 3), hull(-8, 0.45), hull(-7, 0), hull(-3.4, 0), hull(-3.15, 0.22)],
      [0, 0, 1],
    );
    solid(
      [
        hull(-3, 0.22),
        hull(-2.8, 0),
        hull(4.7, 0),
        hull(5.3, 0.12, -19.7),
        hull(8, 0.7, -17),
        hull(11.6, 3.8, -13.4, 17.4),
        hull(12, 4.6, -12.7, 16.9),
      ],
      [0, 0, 1],
    );
  }
  paint(edge, 0.12);
  bridge(hull(-3.4, 0.15), hull(-2.85, 0.15));
  if (!clear) {
    paint(plastic);
    casework();
  }
  if (clear) {
    // Blue foil pack, green boards, key carrier and guide posts behind the clear cover.
    paint(0x187ef0, 0.45);
    part([2, 0, -1.02], 68, 37.25, 9.1, 1.65, front, 0.62);
    paint(0x429cf5, 0.6);
    part([2, -18.68, -7.95], 66, 1.3, 0.32, 0.5, bottom);
    paint(0x1856ba, 0.43);
    part([2, -18.68, -2.62], 66, 0.72, 0.3, 0.28, bottom);
    paint(0x58abff, 0.4);
    part([2, 18.7, -6], 65, 1.15, 0.26, 0.4, top);
    paint(0x184d36);
    solid([hull(-0.45, 1.48), hull(0.7, 1.48)], [0, 0, 1]);
    paint(0x176647, 0.14);
    solid([hull(0.7, 1.5), hull(0.8, 1.5)], [0, 0, 1]);
    part([4, 0, -10.65], 61, 32, 1, 3, rear, 0.25);
    paint(graphite);
    part([3, 0.55, 10.4], 71, 29.3, 9.5, 3, front, 0.65);
    part([36, -5, 9.7], 16, 14, 9, 3, front, 0.75);
    // The top edge of the board is visible under the label strip.
    paint(0x135039);
    part([1.5, 18.86, 0.72], 66, 3.8, 0.95, 0.32, top);
    paint(0x439567);
    part([1.5, 18.95, -0.84], 65, 0.36, 0.95, 0.14, top);
    for (const x of [-21, -3, 19]) {
      paint(0xb9c7d0, 0.52);
      part([x, 18.88, -7.3], 0.48, 3.4, 0.28, 0.18, top);
      part([x + 1.25, 18.88, -5.62], 2.96, 0.48, 0.28, 0.18, top);
      part([x + 2.5, 18.88, -7.3], 0.48, 3.4, 0.28, 0.18, top);
    }
    paint(0x226140);
    for (const offset of [0, 0.9, 1.8]) {
      part([-0.8, -17.35 + offset, 0.94], 55, 0.3, 0.2, 0.13);
      part([39.3 + offset, 4, 0.94], 0.3, 9, 0.2, 0.13);
      part([-37 + offset, 1, 0.94], 0.3, 14, 0.2, 0.13);
    }
    // Exposed traces alongside the display.
    for (const sy of [1, -1]) {
      for (let i = 0; i < 5; i++) {
        paint(0x337055);
        part([-36 + sy * i * 0.68, sy * 3, 1.04], 0.19, 7.6, 0.18, 0.07);
        paint(0xcbba78, 0.5);
        part([-36 + sy * i * 0.68, sy * 6.75, 1.11], 0.48, 0.48, 0.19, 0.24);
      }
    }
    paint(0x171c22);
    part([3, -14, 6.85], 62, 8, 5, 1, bevel, 0.4);
    for (const x of [-26, 30]) {
      paint(0x358156);
      part([x, 2, -10.95], 0.28, 24, 0.4, 0.14, rear);
    }
    for (const [i, tint] of [0xe33d22, 0xffbb27, 0x231e21].entries()) {
      paint(tint);
      part([31, -16 + i * 0.92, 4.1], 27, 0.86, 0.92, 0.4);
      part([44, -12 + i * 0.92, 4.1], 0.86, 8, 0.92, 0.4);
    }
    for (const [x, y] of [
      [-39, 0],
      [-32, -11],
      [-31, 12],
      [39, 9],
      [43, -11],
    ]) {
      paint(0x49555b, 0.7);
      part([x, y, 9.6], 4, 4, 18, 2, front, 0.45);
      paint(ink);
      part([x, y, 9.7], 2.65, 2.65, 0.3, 1.3);
      paint(0xb7bdba);
      part([x, y, 9.84], 1.42, 1.42, 0.3, 0.7);
      paint(0x30383f);
      part([x, y, 9.91], 0.61, 0.61, 0.12, 0.3);
    }
    for (const [x, y] of [
      [-36, 4],
      [-34, -4],
      [-38, -4],
      [41, 2],
      [43, -8],
    ]) {
      paint(0x1b3828);
      part([x, y, 1.8], 1.55, 3, 0.98, 0.15);
      for (const end of [-1, 1]) {
        paint(0xced0b6, 0.65);
        part([x, y + end * 1.35, 1.86], 1.62, 0.45, 1.04, 0.15);
      }
    }
    for (const x of [-29, -12, 6, 24, 37]) {
      paint(0xa4b6c8, 0.4);
      part([x, -18.78, -4], 0.65, 10, 0.5, 0.3, bottom);
    }
  }

  // Recessed display, status light and molded keys.
  paint(ink);
  part([-6.6, 4.2, 12.14], 40, 23.5, 2, 2.65, front, 0.37);
  paint(black ? 0x53545a : 0x706b62, 0.45);
  part([-6.6, 4.2, 12.27], 39.15, 22.64, 0.42, 2.35, front, 0.28);
  paint(ink);
  part([-6.6, 4.2, 12.39], 38.4, 21.88, 0.42, 2.18);
  paint(0x4d4642, 0.51);
  part([-6.6, 4.2, 12.41], 37.15, 20.56, 0.075, 1.68);
  print("lcd", [-6.6, 4.2, 12.48], 36.45, 19.94);
  paint(ink, 0.55);
  part([14, -6.9, 12.18], 1.42, 1.42, 2, 0.7);
  for (const [x, y, r] of [
    [25.9, 4.2, 10.95],
    [40, -4.1, 3.34],
  ]) {
    paint(edge);
    part([x, y, 12.16], 2 * r + 1.6, 2 * r + 1.6, 2.5, r + 1, front, 0.48);
    paint(ink);
    part([x, y, 12.3], 2 * r + 0.75, 2 * r + 0.75, 0.6, r + 0.5);
    paint(orange, 0.43);
    part([x, y, 13.3], 2 * r, 2 * r, 1.15, r, front, 0.55);
  }
  print("keys", [25.9, 4.2, 13.35], 20, 20);
  paint(0x9a390a);
  part([25.9, 4.2, 13.43], 7.75, 7.75, 0.35, 4);
  paint(0xff810a, 0.4);
  part([25.9, 4.2, 13.96], 7, 7, 0.6, 3.5, front, 0.32);
  print("back", [40, -4.1, 13.38], 5.4, 5.4);
  print("brand", [5, -16.2, 8.97], 43, 5.6, bevel);

  // The header banks share one printed legend. Leave the board gap clear.
  for (const [x, w, count] of [
    [-19.85, 21.6, 8],
    [20.65, 27, 10],
  ]) {
    paint(0x28282a);
    part([x, 20.07, 1.24], w, 2.96, 5, 0.36, top, 0.16);
    for (let i = 0; i < count; i++) {
      const cx = x + (i - (count - 1) / 2) * 2.7;
      paint(0xaba8a0);
      part([cx, 20.15, 1.24], 2.43, 2.4, 0.24, 0.26, top, 0.12);
      paint(0x070709);
      part([cx, 20.19, 1.24], 1.62, 1.62, 0.24, 0.1, top);
      paint(0xb39b74);
      part([cx, 20.21, 1.55], 0.88, 0.22, 0.12, 0.08, top);
    }
  }
  print("pins", [1.75, 20.28, -0.45], 66, 15.7, top);
  paint(0x241e26, 0.78);
  part([-42.7, 10.15, -0.6], 15.7, 9.4, 3.4, 2.8, ir, 0.48);
  paint(edge);
  part([50.26, -4.8, 0], 10.3, 4.6, 3, 2.25, right, 0.3);
  paint(ink);
  part([50.32, -4.8, 0], 9.2, 3.61, 0.3, 1.85, right);
  paint(0xa6a7ac);
  part([50.39, -4.8, 0], 6.35, 0.67, 0.2, 0.26, right);
  paint(ink);
  part([26, -20.15, 0.6], 14, 1.6, 2, 0.38, bottom);
  paint(orange);
  part([45, -20.15, -1], 4, 2.3, 2, 1, bottom);

  paint(edge);
  part([-34, 0, -12.28], 19, 15, 2, 7, rear, 0.38);
  for (const x of [-39, -30]) {
    paint(plastic);
    part([x, 0, -12.6], 8, 8, 1, 4, rear, 0.25);
    paint(0xe4b557, 0.7);
    part([x, 0, -13.62], 1.85, 1.85, 1.1, 0.94, rear, 0.25);
  }
  for (const [x, y] of [
    [-29, 13],
    [-29, -13],
    [42, -12],
    [35, 12],
  ]) {
    paint(edge);
    part([x, y, -12.1], 4.4, 4.4, 4, 2.2, rear, 0.28);
    paint(ink);
    part([x, y, -12.16], 2.6, 2.6, 0.3, 1.3, rear);
    paint(0x858589);
    part([x, y, -12.24], 1.55, 1.55, 0.2, 0.78, rear);
  }
  print("rear", [5, 0, -12.15], 45, 18, rear);
  const opaqueCount = vertices.length / stride;
  if (clear) {
    paint(0xc2def0, 0.83, 0.089);
    casework();
    // Rolled edges catch light on the inside of the transparent molding.
    paint(0xe3f6ff, 0.7, 0.39);
    bridge(hull(-7.12, 0.025), hull(-6.87, 0.025));
    bridge(hull(-3.35, 0.13), hull(-3.15, 0.22));
    bridge(hull(4.98, 0.11, -19.94), hull(5.15, 0.11, -19.85));
    bridge(hull(11.45, 3.68, -13.6, 17.4), hull(11.68, 3.96, -13.2, 17.3));
    bridge(hull(-11.68, 3.22), hull(-11.48, 2.89));
  }
  return { data: new Float32Array(vertices), opaqueCount };
}
