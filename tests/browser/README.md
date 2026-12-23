# Isolated browser parity check

Run from the repository root after building the frontend. These scripts never start or connect to the dashboard backend. Playwright reserves an ephemeral loopback port **without listening**, intercepts page requests, serves only the selected revision’s templates/assets and fixed synthetic JSON, rejects non-GET requests, and blocks other origins. Each scenario uses a fresh browser context. No private configuration is read, no SSH probes run, and no tasks or sessions are created.

Install `playwright` and `pillow` in a test-only Python environment; install a browser with `python -m playwright install chromium` or pass `--browser` with a local Chromium executable to both captures. Use two **fresh scratch directories outside the repository**. Use the same browser, operating system, viewport and fonts for visual comparison.

```sh
python tests/browser/capture.py --ref 187d254 --out /tmp/fl-ui-original
python tests/browser/capture.py --out /tmp/fl-ui-react
python tests/browser/compare.py /tmp/fl-ui-original /tmp/fl-ui-react
```

`--ref` reads tracked files directly from Git and does not check out or overwrite any working files. Without it, `--web` selects the built frontend (default: the working tree). Use `--width 390` to check narrower layouts or `--pages devices public-devices chat` for selected cases. Run each width into a separate directory.

The capture checks all 11 templates, public/read-only states, the session list, and a direct conversation. It also opens device details, searches a session, types an **unsent** draft, and checks that the conversation does not fetch the fleet or workflow list. Screenshots cover the viewport, not off-screen content. These fixtures exercise a representative subset, not every production state or the real gateway’s authorization policy.

The capture saves one PNG per successful scenario plus a JSON report of titles, visible text, requested API paths and page errors. A page error or failed assertion produces a nonzero exit; the remaining scenarios still run. The original revision has known errors during bootstrap of the task and overview templates: keep its nonzero result for comparison, then run the candidate **separately**. A candidate must pass on its own. The comparison prints exact changed-pixel percentages (including antialiasing), not perceptual similarity; inspect the images for the reason. Do not commit generated screenshots or reports.
