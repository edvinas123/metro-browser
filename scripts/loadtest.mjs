#!/usr/bin/env node
// Manual load driver for the Metro Browser gateway. Not part of the test suite.
// Usage: node scripts/loadtest.mjs --url http://127.0.0.1:3000 --key mb_dev --conc 20 --secs 30

function parseArgs(argv) {
  const args = { url: "http://127.0.0.1:3000", key: "", conc: 20, secs: 30, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--url") args.url = argv[++i];
    else if (a === "--key") args.key = argv[++i];
    else if (a === "--conc") args.conc = Number(argv[++i]);
    else if (a === "--secs") args.secs = Number(argv[++i]);
  }
  return args;
}

const USAGE = `Metro Browser load test
Usage: node scripts/loadtest.mjs [--url URL] [--key KEY] [--conc N] [--secs N]
  --url   gateway base URL (default http://127.0.0.1:3000)
  --key   API key sent as Authorization: Bearer <key>
  --conc  concurrent workers (default 20)
  --secs  duration in seconds (default 30)`;

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); process.exit(0); }

  const headers = { "content-type": "application/json" };
  if (args.key) headers["authorization"] = `Bearer ${args.key}`;
  const deadline = Date.now() + args.secs * 1000;
  const latencies = [];
  let ok = 0;
  let failed = 0;

  const worker = async () => {
    while (Date.now() < deadline) {
      const start = Date.now();
      try {
        const res = await fetch(`${args.url}/scrape`, {
          method: "POST",
          headers,
          body: JSON.stringify({ url: "data:text/html,<title>load</title><body>ok</body>" }),
        });
        latencies.push(Date.now() - start);
        if (res.ok) ok++; else failed++;
        await res.text();
      } catch {
        failed++;
        latencies.push(Date.now() - start);
      }
    }
  };

  const started = Date.now();
  await Promise.all(Array.from({ length: args.conc }, () => worker()));
  const elapsed = (Date.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const total = ok + failed;

  console.log(JSON.stringify({
    url: args.url, conc: args.conc, secs: args.secs,
    total, ok, failed,
    throughputPerSec: Math.round(total / elapsed),
    p50ms: pct(latencies, 50), p95ms: pct(latencies, 95),
    errorRate: total ? Number((failed / total).toFixed(4)) : 0,
  }, null, 2));
}

main();
