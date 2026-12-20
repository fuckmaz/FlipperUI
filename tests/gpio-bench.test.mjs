import { shellFor } from "../src/lib/deviceFinish.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { HEADER_PINS, RPC_GPIO_PINS } from "../src/types/gpio.ts";
import { sampleTrace } from "../src/components/Gpio/gpioHistory.ts";
import {
  inputChannels,
  socketCenter,
  toggleChannel,
} from "../src/components/Gpio/gpioLayout.ts";
import { signalColors, FLIPPER_ORANGE, ACCENT_PRESETS } from "../src/lib/theme.ts";

test("physical socket labels, RPC targets and the gap match the two header banks", () => {
  assert.deepEqual(
    HEADER_PINS.map((p) => p.number),
    Array.from({ length: 18 }, (_, i) => i + 1),
  );
  assert.equal(
    HEADER_PINS.map((p) => p.label).join(" "),
    "5V A7 A6 A4 B3 B2 C3 GND 3V3 SWC GND SIO TX RX C1 C0 1W GND",
  );
  assert.equal(
    HEADER_PINS.map((p) => p.name).join(" "),
    "5V PA7 PA6 PA4 PB3 PB2 PC3 GND 3V3 PA14 GND PA13 PB6 PB7 PC1 PC0 PB14 GND",
  );
  const rpc = HEADER_PINS.filter((p) => p.kind === "gpio");
  assert.deepEqual(
    rpc.map((p) => p.number),
    [2, 3, 4, 5, 6, 7, 15, 16],
  );
  assert.deepEqual(rpc.map((p) => p.name).sort(), [...RPC_GPIO_PINS].sort());
  assert.equal(socketCenter(1), 210);
  for (let i = 2; i <= 18; i++) {
    assert.ok(Math.abs(socketCenter(i) - socketCenter(i - 1) - (i === 9 ? 7 : 1) * 26.6) < 0.001);
  }
});

test("watching is limited to three inputs, keeps selection order and respects removal on refresh", () => {
  const pins = {
    PA7: { mode: "input" },
    PB3: { mode: "output" },
    PC1: { mode: "other" },
    PC0: { mode: "input" },
    PA6: { mode: "input" },
  };
  assert.deepEqual(inputChannels(pins, null), ["PA7"]);
  assert.deepEqual(inputChannels(pins, []), []);
  let watched = ["PC0", "PA6"];
  watched = toggleChannel(watched, "PA7");
  assert.deepEqual(watched, ["PC0", "PA6", "PA7"]);
  assert.equal(toggleChannel(watched, "PC3"), watched);
  assert.deepEqual(toggleChannel(watched, "PA6"), ["PC0", "PA7"]);
  pins.PA6.mode = "output";
  assert.deepEqual(inputChannels(pins, watched), ["PC0", "PA7"]);
});

test("traces use digital steps, count edges and never invent a level on missing data", () => {
  assert.deepEqual(sampleTrace([]), { path: "", changes: 0 });
  assert.deepEqual(sampleTrace([0]), { path: "M0 39", changes: 0 });
  assert.deepEqual(sampleTrace([1, 1, 0, 0, 1]), {
    path: "M0 5H70.00H140.00V39H210.00H280.00V5",
    changes: 2,
  });
});

test("reported shell color wins over a name, unknown finishes fall back to ivory", () => {
  assert.equal(shellFor("1"), "Black");
  assert.equal(shellFor("2", "Transparent"), "Ivory");
  assert.equal(shellFor("3"), "Transparent");
  assert.equal(shellFor(undefined, "Flipper Black"), "Black");
  assert.equal(shellFor(undefined, "Unknown"), "Ivory");
});

test("the signal stays orange by default and readable for presets and extreme accents", () => {
  const luminance = (hex) => {
    const [r, g, b] = hex
      .slice(1)
      .match(/../g)
      .map((d) => parseInt(d, 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  assert.equal(signalColors(FLIPPER_ORANGE).bright, FLIPPER_ORANGE);
  for (const hex of [
    ...ACCENT_PRESETS.map((p) => p.hex),
    "#000000",
    "#ffffff",
    "#0b0013",
    "#fffcc0",
    "#0000ff",
  ]) {
    const { bright, ink } = signalColors(hex);
    assert.ok((luminance(bright) + 0.05) / (luminance("#242628") + 0.05) >= 4.5, hex);
    assert.ok((luminance("#eeeae2") + 0.05) / (luminance(ink) + 0.05) >= 4.5, hex);
  }
});
