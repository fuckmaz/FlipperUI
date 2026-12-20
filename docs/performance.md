# FlipperUI performance checks

These tools run locally on demand. They add no runtime instrumentation or app dependencies.

## Frontend

Build with `npm run build`. Use a local Chrome installation and Playwright Core. If Playwright Core is installed outside this repository, point `PLAYWRIGHT_CORE` at its absolute index.mjs path. For example, from the project root on macOS, with npm dependencies already installed, run the following in a shell.

```sh
tools_dir="$(mktemp -d)"
npm install --prefix "$tools_dir" --no-save playwright-core
export PLAYWRIGHT_CORE="$tools_dir/node_modules/playwright-core/index.mjs"
RUNS=10 node scripts/profile-ui.mjs dist --check-views
```

The runner serves the production output over loopback, mocks Tauri commands, and uses 1,000 files on a simulated USB connection. No firmware or real device participates. Use a fresh browser context for each cold visit, then reload for a warm visit. The dashboard time ends at the next animation frame after Connect becomes usable. File Explorer ends at the first draggable row. Reconnect is a manual click after disconnect. These measurements include browser scheduling and exclude native startup, physical transport and the splash. The optional view checks exercise the draft dialog and a last-position exact match in 10,000 rows after timing. They also check the three GPIO finishes, channel selection, manual sampling and reset cancellation. Omit the flag for older builds.

### 15 December 2026 comparison

Local 0.4.7 at 598bf98 with pending recovery work. Both frontend builds include A01–A06. Before is the baseline immediately ahead of the launch, library and screen work. The original review measured 607,963 initial JavaScript bytes before the correctness changes. macOS arm64, Darwin 27.2.0, Chrome 159.0.8154.59, 1024 × 615. The index SHA-256 prefixes identify the measured production builds.

| Metric | Before 16bda62a787a | After 9ee7ad60a576 |
| --- | ---: | ---: |
| Initial JavaScript, uncompressed bytes | 614,041 | 327,026 |
| Disconnected port enumerations in 12.1 s | 7 | 4 |
| Cold dashboard, median / p95 ms | 52.7 / 70.3 | 54.8 / 77.3 |
| Warm dashboard | 31.2 / 161.4 | 31.8 / 32.0 |
| First Settings | 14.4 / 15.7 | 15.8 / 17.1 |
| Back to Dashboard | 21.9 / 25.0 | 24.1 / 25.3 |
| Connect | 31.9 / 32.8 | 32.6 / 33.2 |
| First folder | 31.6 / 32.6 | 32.4 / 32.7 |
| Disconnect | 32.4 / 33.4 | 32.6 / 33.4 |
| Reconnect | 31.4 / 33.7 | 32.3 / 33.3 |

Ten runs per build. Nearest-rank p95 is the slowest sample at this count. The byte reduction and fewer idle calls are clear. Dashboard medians do not establish a speedup. An intermediate Suspense implementation took 332 ms to show the first folder when opening panes quickly. Keep the rapid Settings → Dashboard → Connect → Files sequence as a regression check.

## macOS app and WebKit

Build with `npm run tauri build -- --ci --bundles app`. Use the same release profile and signing method for comparisons. Launch the built app. In Activity Monitor identify FlipperUI and the WebKit content, GPU and networking processes associated with that instance. To sample counters without interacting with the app, pass their numeric PIDs to the following command, replacing the shell variables with your values.

```sh
python3 scripts/profile-native.py --seconds 60 \
  --label "0.4.7 disconnected dashboard, empty cache, no firmware" \
  "$app_pid" "$content_pid" "$gpu_pid" "$network_pid"
```

Repeat separately for disconnected, USB and BLE sessions. Record firmware, dataset, transport, cache state, foreground status and interval. Keep the window visible and leave it idle. Repeat with the same host and workload before comparing median and p95. The script reports each executable UUID, resident bytes, physical footprint and wakeup deltas from macOS rusage_info_v0. Summed RSS can double count shared pages. Exclude runs where a process restarted or an unrelated WebView was included.

A single disconnected smoke run per build used isolated empty homes, a six-second settling period and 15 seconds of sampling. The earlier native bundle precedes all three workstreams. The four measured processes were the app and its own WebKit content, GPU and networking helpers.

| Native sample | Earlier f198e0b2 | Updated d2b9099e |
| --- | ---: | ---: |
| Summed resident MiB | 239.25 | 227.89 |
| Summed footprint MiB | 93.74 | 92.58 |
| Package idle wakeups | 48 | 39 |
| Interrupt wakeups | 237 | 145 |

The two samples are too short to establish a trend. No physical USB or Bluetooth measurements were available.

## Screen and libraries

- One 128 × 64 frame carries 1,024 packed bytes or 1,368 base64 characters. The old RGBA payload required 43,692 characters. Sixty seconds at 30 changing frames per second uses 1.76 MiB of sample data. The maximum is 2.93 MiB at 50 samples per second, excluding metadata, the encoder and output.
- A Chrome smoke test of the production worker encoded 1,800 synthetic frames in 94 ms with 45 progress messages, nine timer ticks and zero observed main-thread tasks of 50 ms or more. A two-frame recording decoded in order with the expected black and amber pixels and final hold. An isolated macOS WKWebView with a tauri scheme handler and the app CSP returned GIF89a for an 80-frame fixture.
- In the 100-app simulated viewport test the initial 12 automatic icon reads produced one save. A large app used manual loading. Returning to the view issued no extra reads. Whole-file speculative reads are limited to 256 KiB for USB and 64 KiB for BLE. Check these limits on hardware.
- For release qualification, repeat on USB and BLE. Check rapid replug, initial frame latency, held-button releases, slow icon reads during foreground actions, and recovery after disconnect. Compare native CPU and allocations with Instruments under identical screen workloads.
