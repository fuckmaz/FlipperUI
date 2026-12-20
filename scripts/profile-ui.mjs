// Run against a Vite production build. All IPC and device data stay synthetic.
import { readFileSync, statSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { platform, arch, release } from "node:os";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
const dist = resolve(process.argv[2] ?? "dist");
const runs = Number(process.env.RUNS ?? 10);
if (!Number.isInteger(runs) || runs < 1) throw new Error("RUNS must be a positive integer");
const server = createServer((req, res) => {
  const name = new URL(req.url, "http://localhost").pathname;
  const file = resolve(dist, "." + name);
  try {
    if (!file.startsWith(dist + sep)) throw new Error();
    const data = readFileSync(file);
    const mime = {
      js: "text/javascript",
      css: "text/css",
      html: "text/html",
      svg: "image/svg+xml",
      png: "image/png",
    };
    res.setHeader("Content-Type", mime[name.split(".").pop()] || "application/octet-stream");
    res.setHeader("Cache-Control", "max-age=600");
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
const metrics = {};
const sample = (name, value) => (metrics[name] ??= []).push(value);
const errors = [];
let idleCalls;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/index.html";
  for (let i = 0; i < runs; i++) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 615 } });
    page.setDefaultTimeout(4000);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") console.error(m.text());
    });
    await page.addInitScript(() => {
      const port = { name: "synthetic", is_flipper: true };
      const capability = { state: "supported" };
      window.calls = [];
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (cmd, args) => {
          window.calls.push(cmd);
          switch (cmd) {
            case "plugin:store|get":
              return [null, false];
            case "plugin:app|version":
              return "0.5.0";
            case "plugin:fs|exists":
              return !!window.viewFixture;
            case "plugin:fs|read_text_file":
              return new TextEncoder().encode(JSON.stringify(window.viewFixture));
            case "gpio_snapshot":
              window.samples = [];
              return {
                otg: false,
                pins: ["PA7", "PA6", "PA4", "PB3", "PB2", "PC3", "PC1", "PC0"].map((pin, i) => ({
                  pin,
                  mode: i === 2 ? "output" : i === 4 ? "other" : "input",
                  value: i === 2 || i === 4 ? null : i % 2,
                })),
              };
            case "gpio_read_pin":
              window.samples.push(args.pin);
              return window.samples.length % 2;
            case "storage_read":
              return btoa("mode=1\n");
            case "app_icon_variants":
              return [];
            case "list_ports":
              return [port];
            case "connect":
              return {
                hardware_name: "Fixture",
                port: port.name,
                hardware_uid: "mock",
                capabilities: {
                  storage: capability,
                  rpc: capability,
                  screen_stream: capability,
                  gpio: capability,
                },
              };
            case "storage_list":
              return args.path === "/int"
                ? window.viewFixture
                  ? [{ name: "fixture.txt", file_type: 0, size: 7 }]
                  : []
                : Array.from({ length: 1000 }, (_, n) => ({
                    name: "fixture-" + n,
                    file_type: 0,
                    size: 42,
                  }));
            case "power_info":
              return { charge: "78" };
            case "storage_info":
              return { free_space: 100, total_space: 200 };
            case "plugin:event|listen":
              return 1;
            default:
              return null;
          }
        },
      };
    });
    for (const phase of ["cold", "warm"]) {
      if (phase === "cold") await page.goto(url);
      else await page.reload();
      // Sample at the next paint opportunity after a usable control appears.
      const duration = await page.evaluate(async () => {
        while (!document.querySelector('[aria-label="Connect"]:enabled')) {
          if (performance.now() > 4000) throw new Error("Dashboard unavailable");
          await new Promise(requestAnimationFrame);
        }
        await new Promise(requestAnimationFrame);
        return performance.now();
      });
      sample(phase + "DashboardMs", duration);
      if (i === 0 && phase === "cold") {
        const paths = await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .map((e) => new URL(e.name).pathname)
            .filter((path) => path.endsWith(".js")),
        );
        sample(
          "initialJsBytes",
          [...new Set(paths)].reduce(
            (sum, path) => sum + statSync(resolve(dist, "." + path)).size,
            0,
          ),
        );
      }
    }
    const timeClick = async (label, selector, name = label) => {
      const duration = await page.evaluate(
        async ([label, selector]) => {
          const start = performance.now();
          document.querySelector('[aria-label="' + label + '"]').click();
          while (!document.querySelector(selector)) {
            if (performance.now() - start > 3500) throw new Error("Missing " + selector);
            await new Promise(requestAnimationFrame);
          }
          await new Promise(requestAnimationFrame);
          return performance.now() - start;
        },
        [label, selector],
      );
      sample(name.replaceAll(" ", "") + "Ms", duration);
    };
    await timeClick("Settings", "h1");
    assert.equal(await page.locator("h1").first().innerText(), "Settings");
    await timeClick("Dashboard", '[aria-label="Open firmware flash tool"]');
    await timeClick("Connect", '[aria-label="Disconnect"]');
    await timeClick("File Explorer", '[draggable="true"]');
    await timeClick("Disconnect", '[aria-label="Connect"]:enabled');
    await timeClick("Connect", '[aria-label="Disconnect"]', "Reconnect");
    await page.setViewportSize({ width: 700, height: 500 });
    const settings = page
      .getByRole("navigation")
      .getByRole("button", { name: "Settings", exact: true });
    const box = await settings.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 500, "Settings clipped");
    if (i === 0) {
      await page.reload();
      await page.waitForTimeout(12100);
      idleCalls = await page.evaluate(() => calls.filter((x) => x === "list_ports").length);
      if (process.argv.includes("--check-views")) await checkViews(page);
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  const summary = Object.fromEntries(
    Object.entries(metrics).map(([name, values]) => {
      values.sort((a, b) => a - b);
      const percentile = (p) => +values[Math.ceil(values.length * p) - 1].toFixed(2);
      return [name, { n: values.length, median: percentile(0.5), p95: percentile(0.95) }];
    }),
  );
  console.log(
    JSON.stringify(
      {
        os: [platform(), arch(), release()],
        browser: browser.version(),
        revision: execFileSync("git", ["rev-parse", "--short", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        build: relative(".", dist),
        indexSha256: createHash("sha256")
          .update(readFileSync(resolve(dist, "index.html")))
          .digest("hex"),
        fixture: "simulated USB, 1000 files, no native transport",
        idlePortCalls12s: idleCalls,
        summary,
      },
      null,
      2,
    ),
  );
} finally {
  server.close();
  await browser.close();
}

// Run after timing and reload to keep this large fixture out of the samples.
async function checkViews(page) {
  await page.setViewportSize({ width: 1024, height: 615 });
  await page.evaluate(() => {
    const apps = {
      scannedAt: 1,
      icons: {},
      entries: Array.from({ length: 10000 }, (_, i) => ({
        name: i === 9999 ? "alpha" : "another alpha " + i,
        root: "/ext/apps",
        path: "/ext/apps/" + i + ".fap",
        size: 100,
        mtime: 1,
      })),
    };
    window.viewFixture = { document: { version: 2, devices: { mock: { families: { apps } } } } };
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("Connect").click();
  await page.locator('[title="/int/fixture.txt"]').click();
  await page.getByText("Raw", { exact: true }).click();
  await page.locator("textarea").fill("mode=2");
  await page.keyboard.press("Escape");
  await button("Keep editing").click();
  assert.equal(await page.locator("textarea").inputValue(), "mode=2");
  await button("Cancel").click();
  await button("Discard").click();
  assert.equal(await page.evaluate(() => window.calls.includes("storage_write")), false);
  await button("Search").click();
  const search = page.getByPlaceholder("Search…");
  await search.fill("alpha");
  const options = page.locator('[role="option"]');
  await options.first().waitFor();
  assert.equal(await options.count(), 6);
  assert.match(await options.first().innerText(), /^alpha/);
  await button("Show more matches").click();
  assert.ok((await options.count()) > 6);
  await search.press("Enter");
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("input")).some(
      (input) => input.value === "/ext/apps/9999.fap",
    ),
  );

  await button("GPIO").click();
  await page.locator(".bench-card").first().waitFor();
  assert.equal(await page.locator(".bench-pin").count(), 18);
  for (const name of ["Black", "Transparent", "Ivory"]) {
    await button(name).click();
    await page.locator(".bench-device img").evaluate((img) => img.decode());
    assert.equal(await button(name).getAttribute("aria-pressed"), "true");
  }
  await page.locator('[data-pin="16"]').click();
  assert.match(await page.innerText(".bench-hint"), /Remove/);
  await button("Remove PC1 from watch").click();
  await page.locator('[data-pin="16"]').click();
  await page.locator('[data-pin="4"]').click();
  await page.locator('[data-pin="13"]').click();
  await button("Step").click();
  await page.waitForFunction(() => window.samples.length === 3);
  assert.deepEqual(await page.evaluate(() => window.samples), ["PA7", "PB3", "PC0"]);
  await button("Reset all").click();
  await button("Cancel").click();
  assert.deepEqual(
    await page.evaluate(() => window.calls.filter((cmd) => cmd.startsWith("gpio_"))),
    ["gpio_snapshot", "gpio_read_pin", "gpio_read_pin", "gpio_read_pin"],
  );
  await checkDashboardPreview(page);
}

// Check the default renderer and the static picture after timing startup.
async function checkDashboardPreview(page) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const toggle = async () => {
    await button("Settings").click();
    const setting = page.getByRole("switch", { name: "3D dashboard device" });
    const checked = await setting.getAttribute("aria-checked");
    await setting.click();
    await page.waitForSelector(
      `[aria-label="3D dashboard device"][aria-checked="${checked !== "true"}"]`,
    );
    await button("Dashboard").click();
  };
  const picture = page.getByAltText("Flipper Zero", { exact: true });
  const canvas = page.locator(".fz-stage canvas");
  const pose = () =>
    canvas.evaluate(async (surface) => {
      // Input schedules a redraw on the next frame, even when idle motion is off.
      await new Promise(requestAnimationFrame);
      const gl = surface.getContext("webgl");
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const uniform = (name) => gl.getUniform(program, gl.getUniformLocation(program, name));
      return { angles: Array.from(uniform("angle")), lift: uniform("projection")[2] };
    });

  await button("Dashboard").click();
  await page.waitForSelector('.fz-stage[style*="--fz-lift"]');
  await toggle();
  const original = await picture.getAttribute("src");
  assert.equal(await canvas.count(), 0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await toggle();
  await page.waitForSelector('.fz-stage[style*="--fz-lift"]');
  const start = await pose();
  assert.deepEqual(start.angles, [0, 0]);
  await page.waitForTimeout(300);
  const hovering = await pose();
  assert.deepEqual(hovering.angles, [0, 0]);
  assert.notEqual(start.lift, hovering.lift);
  assert.equal((await page.locator(".dashboard-device").boundingBox()).height, 158);
  assert.deepEqual(
    await page.locator(".fz-tools button").evaluateAll((buttons) =>
      buttons.map((b) => b.getAttribute("aria-label")),
    ),
    ["Pause motion", "Reset view", "Expand 3D device"],
  );
  await canvas.press("ArrowRight");
  assert.ok((await pose()).angles[0] > 0);
  await button("Reset view").click();
  assert.deepEqual((await pose()).angles, [0, 0]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await button("Resume motion").waitFor();
  await button("Expand 3D device").click();
  await page.waitForSelector('dialog .fz-stage[style*="--fz-lift"]');
  await button("White(default)").click();
  await page.waitForSelector('dialog canvas[aria-label^="White(default) Flipper Zero"]');
  const still = await pose();
  await page.waitForTimeout(150);
  assert.deepEqual(await pose(), still);
  await canvas.press("ArrowRight");
  assert.ok((await pose()).angles[0] > 0);
  await button("Reset view").click();
  assert.deepEqual((await pose()).angles, [0, 0]);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 700, height: 500 });
  const panel = await page.locator(".dashboard-device").boundingBox();
  const actions = await page.locator(".dashboard-actions").boundingBox();
  assert.ok(actions.x + actions.width <= panel.x + panel.width, "Dashboard actions clipped");
  assert.ok(actions.y + actions.height <= panel.y + panel.height, "Dashboard actions clipped");
  await toggle();
  assert.equal(await picture.getAttribute("src"), original);
  assert.equal(await canvas.count(), 0);
}
