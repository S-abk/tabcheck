# tabcheck

**Audit live webpages for real-world keyboard & focus accessibility failures with Playwright—and visualize every Tab stop in an annotated Focus Map PNG.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)
[![Powered by Playwright](https://img.shields.io/badge/Playwright-Chromium-2EAD33.svg)](https://playwright.dev/)

Unlike static DOM linters that only inspect markup, `tabcheck` drives real `Tab`, `Shift+Tab`, `Enter`, and `Escape` keys in headless Chromium, performs scroll-invariant before/after pixel diffs on focus rings, pierces Shadow DOM & `<slot>` projections, and outputs `focus-map.png`, `report.json`, and PR-ready `report.md`.

### Before vs. After Focus Map ([LumiStudio 3D](https://s-abk.github.io/photobooth/))

| Before — 13 Errors, 1 Warning (`FAIL`) | After — 0 Errors, 0 Warnings (`PASS`) |
| --- | --- |
| ![LumiStudio 3D Focus Map before accessibility fixes](docs/images/lumistudio-before.png) | ![LumiStudio 3D Focus Map after accessibility fixes](docs/images/lumistudio-after.png) |
| Catches `outline: none` sliders (`NO FOCUS`), unlabeled sidebar sliders (`NO FOCUS / NAME`), and missing skip link while respecting multi-column LTR layout. | Clean skip link at stop `#1`, visible amber `:focus-visible` rings on every slider, and associated `<label>` names across all 57 stops. |

---

## Quick Start (CLI)

Requires **Node.js 18+**. Install Playwright's Chromium binary once before your first run:

```bash
npx playwright install chromium
```

Run `tabcheck` against any live URL or local HTML file:

```bash
npx @sao-abk/tabcheck https://example.com
npx @sao-abk/tabcheck https://example.com --out ./tabcheck-report --fail-on error
npx @sao-abk/tabcheck ./dist/index.html --viewport 1440x900 --fail-on warning
```

Or install it as a dev dependency in your project:

```bash
npm install -D @sao-abk/tabcheck
npx tabcheck https://example.com
```

### CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `--out <dir>` | `./tabcheck-report` | Output directory for `focus-map.png`, `report.json`, and `report.md` |
| `--max-steps <n>` | `150` | Maximum Tab stops to walk before stopping |
| `--viewport <WxH>` | `1280x800` | Browser viewport size (`WxH`) |
| `--fail-on <severity>` | `error` | Exit with code `1` on `error`, `warning`, or `none` |
| `--skip-screenshot` | `false` | Skip `focus-map.png` generation for faster CI runs |
| `-V, --version` | — | Print CLI version |
| `-h, --help` | — | Show help |

### Programmatic API

```ts
import { runAudit } from '@sao-abk/tabcheck';

const { report, outputFiles } = await runAudit({
  target: 'https://example.com',
  outDir: './tabcheck-report',
  maxSteps: 150,
  viewport: { width: 1280, height: 800 },
  failOn: 'error',
  skipScreenshot: false,
});

console.log(report.summary, outputFiles);
```

---

## GitHub Action

Drop `S-abk/tabcheck@v0.1.1` into any PR workflow to audit preview URLs, upload `focus-map.png` / `report.json` / `report.md` as workflow artifacts, and post or update a single **sticky PR comment** (`<!-- tabcheck-report -->`) with a direct link to download the Focus Map.

Grant `pull-requests: write` so the action can post comments (if omitted, `tabcheck` logs a warning without crashing the job):

```yaml
name: Keyboard Accessibility Audit

on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  tabcheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Run tabcheck
        id: a11y
        uses: S-abk/tabcheck@v0.1.1
        with:
          url: https://your-preview-url.example.com
          fail-on: error
          max-steps: '100'
          viewport: 1280x800
          out-dir: tabcheck-report
          comment-on-pr: 'true'
          upload-artifact: 'true'
          artifact-name: tabcheck-report

      - name: Inspect outputs
        if: always()
        run: |
          echo "Exit: ${{ steps.a11y.outputs.exit-code }} | Errors: ${{ steps.a11y.outputs.errors }} | Warnings: ${{ steps.a11y.outputs.warnings }}"
          echo "Focus Map: ${{ steps.a11y.outputs.focus-map }}"
```

### Action Inputs & Outputs

| Input | Default | Description |
| --- | --- | --- |
| `url` *(required)* | — | Target URL or local HTML file path |
| `fail-on` | `error` | Failure threshold (`error`, `warning`, or `none`) |
| `max-steps` | `100` | Maximum Tab stops to walk |
| `viewport` | `1280x800` | Browser viewport size (`WxH`) |
| `out-dir` | `tabcheck-report` | Directory for generated reports |
| `comment-on-pr` | `true` | Post/update a sticky PR comment with `report.md` |
| `upload-artifact` | `true` | Upload `focus-map.png`, `report.json`, and `report.md` |
| `artifact-name` | `tabcheck-report` | Uploaded workflow artifact name |
| `node-version` | `20` | Node.js version to set up |
| `github-token` | `${{ github.token }}` | Token for posting PR comments |

**Outputs:** `exit-code`, `errors`, `warnings`, `report-json`, `report-md`, `focus-map`. See [`.github/workflows/tabcheck-example.yml`](.github/workflows/tabcheck-example.yml) for a full workflow template.

---

## What `tabcheck` Checks

| Check | Rule ID | Severity | WCAG | What It Tests |
| --- | --- | --- | --- | --- |
| **Keyboard Trap** | `trap` | `error` | WCAG 2.1.2 | Detects 1–3 element focus cycles while other interactive elements remain unvisited, then tests `Shift+Tab` reversal and `Escape` breakout. |
| **Invisible Focus Indicator** | `invisible-focus` | `error` | WCAG 2.4.7 | Compares unfocused vs. focused computed styles **and** performs a scroll-invariant before/after bounding-box pixel diff to catch `outline: none` and invisible focus rings. |
| **Missing Accessible Name** | `missing-name` | `error` | WCAG 4.1.2 | Flags focusable controls with an empty accessible name under ACCNAME 1.2 (missing `<label>`, `aria-label`, `aria-labelledby`, `img[alt]`, `<input type="image" alt>`, or text). |
| **Focus Order & Positive Tabindex** | `focus-order` | `warning` | WCAG 2.4.3 | Flags `tabindex > 0` and severe same-column/leftward upward visual jumps (`> 350px`) while allowing natural multi-column left-to-right transitions. |
| **Skip Link Verification** | `skip-link` | `warning` | WCAG 2.4.1 | Verifies a skip link within the first 2 stops (or up to 6 stops when preceded solely by a cookie banner), presses `Enter` on a clean pass, and confirms focus lands inside `<main>` or the target anchor. |
| **Unreachable Clickables** | `unreachable` | `warning` | WCAG 2.1.1 | Scans visible `[onclick]`, `[role="button"]`, and `[role="link"]` elements never reached during the Tab walk. |

### Real-World Web Support

- **Open Shadow DOM & `<slot>` piercing:** Recursively resolves `shadowRoot.activeElement` (building `host >>> inner` selectors) and flattens `slot.assignedNodes({ flatten: true })` so slotted web-component labels resolve cleanly under ACCNAME 1.2.
- **`<iframe>` & native `<video controls>` handling:** Pierces same-origin iframes with coordinate offsets, raises the 1-element trap threshold for cross-origin iframes and native media players, and avoids false outer-host focus errors while still requiring `<iframe>` titles.
- **Scroll-invariant pixel diffing:** Captures focused and blurred bounding-box crops at the exact same scroll offset (`blur()` → screenshot → `focus({ preventScroll: true })`) so scrollable sidebars never mask `outline: none` bugs.
- **Transition-aware settling:** Runs with `reducedMotion: 'reduce'` and waits up to `220ms` on active short CSS transitions/animations (e.g., sliding skip links and floating focus overlays) before sampling visibility and pixels.
- **Peer-styled `opacity: 0` checkboxes & radios:** Detects hidden inputs paired with `:focus-visible + label` rings and measures the focus pixel diff directly on the associated `<label>`.

---

## 12-Site Real-World Benchmark (`--max-steps 80`)

Verified across gold-standard accessible sites, canonical W3C/UW/Deque before-and-after demos, and complex production web apps:

| Site | Category | Stops Walked | Errors | Warnings | Result |
| --- | --- | ---: | ---: | ---: | --- |
| `gov-uk` (`gov.uk`) | Gold-Standard | 80 | 0 | 0 | **PASS** |
| `w3c-wai` (`w3.org/WAI`) | Gold-Standard | 74 | 0 | 0 | **PASS** |
| `uswds` (`designsystem.digital.gov`) | Gold-Standard | 43 | 0 | 0 | **PASS** |
| `webaim` (`webaim.org`) | Gold-Standard | 46 | 0 | 0 | **PASS** |
| `au-before` (`uw.edu/au/before.html`) | Before & After Demo | 30 | 22 | 1 | **FAIL** |
| `au-after` (`uw.edu/au/after.html`) | Before & After Demo | 46 | 0 | 0 | **PASS** |
| `bad-before` (`WAI/demos/bad/before`) | Before & After Demo | 14 | 1 | 0 | **FAIL** |
| `bad-after` (`WAI/demos/bad/after`) | Before & After Demo | 57 | 0 | 0 | **PASS** |
| `deque-mars` (`dequeuniversity.com/demo/mars`) | Before & After Demo | 80 | 30 | 5 | **FAIL** |
| `github` (`github.com/S-abk/photobooth`) | Complex Real-World | 80 | 0 | 0 | **PASS** |
| `mdn` (`developer.mozilla.org/.../Accessibility`) | Complex Real-World | 80 | 0 | 1 | **PASS** |
| `wikipedia` (`en.wikipedia.org/.../Web_accessibility`) | Complex Real-World | 80 | 2 | 1 | **FAIL** |

---

## Development

```bash
npm install
npx playwright install chromium
npm run typecheck
npm run build
npm test
```

---

## Part of the `@sao-abk` Accessibility Suite

| Tool | CLI | What It Audits |
| --- | --- | --- |
| **[tabcheck](https://github.com/S-abk/tabcheck) (this tool)** | **`npx @sao-abk/tabcheck`** | **Keyboard traps, focus indicators, tab order, skip links & accessible names (`focus-map.png`)** |
| [reflowcheck](https://github.com/S-abk/reflowcheck) | `npx @sao-abk/reflowcheck` | 320px low-vision reflow, WCAG 1.4.12 text spacing, overlap & locked zoom (`reflow-map.png`) |
| [motioncheck](https://github.com/S-abk/motioncheck) | `npx @sao-abk/motioncheck` | Unreduced animations, autoplay carousels/video & flash hazards (`motion-map.png`) |

---

## License

[MIT](LICENSE) © 2026 S-abk
