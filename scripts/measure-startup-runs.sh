#!/usr/bin/env bash
# Runs measure-startup.cjs several times against the built renderer and prints
# each run plus the median of the numbers that matter.
#   bash scripts/measure-startup-runs.sh [runs]     (needs `npm run build` first)
set -u
cd "$(dirname "$0")/.."
RUNS="${1:-5}"

# The app loads whatever answers on 3001 and hands it the desktop API, so it
# must be the preview server started here and nothing else.
if node -e 'fetch("http://localhost:3001").then(() => process.exit(0), () => process.exit(1))'; then
    echo "port 3001 is already in use - stop what is on it first (npm run dev?)"
    exit 1
fi

# Started with node directly, not npx: stopping the npx wrapper would leave
# the server itself running on 3001.
node node_modules/vite/bin/vite.js preview --port 3001 --strictPort >/dev/null 2>&1 &
PREVIEW_PID=$!
trap 'kill "$PREVIEW_PID" 2>/dev/null' EXIT
npx wait-on -t 20000 http://localhost:3001 || { echo "preview server did not start (is 3001 in use?)"; exit 1; }

OUT="$(mktemp)"
for i in $(seq 1 "$RUNS"); do
    npx electron scripts/measure-startup.cjs 2>/dev/null | grep '^REVID_MEASURE ' | sed 's/^REVID_MEASURE //' | tee -a "$OUT"
done

node -e '
const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !r.error);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const pick = { readyToShowMs: (r) => r.main.readyToShowMs, appReadyMs: (r) => r.main.appReadyMs, didFinishLoadMs: (r) => r.main.didFinishLoadMs, firstContentfulPaintMs: (r) => r.renderer.firstContentfulPaintMs, jsHeapMb: (r) => r.renderer.jsHeapMb, totalMb: (r) => r.memory.totalMb };
const out = { runs: rows.length };
for (const [k, f] of Object.entries(pick)) out[k] = median(rows.map(f));
console.log("MEDIAN " + JSON.stringify(out));
' "$OUT"
rm -f "$OUT"
