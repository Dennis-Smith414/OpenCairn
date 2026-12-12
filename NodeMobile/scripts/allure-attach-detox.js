#!/usr/bin/env node
// Attach Detox artifacts (screenshots, video, device log) to the matching
// Allure results. Detox writes artifacts after a test finishes, too late for
// an in-test attachment, so this runs between the suite and `allure generate`.
// Usage: node scripts/allure-attach-detox.js [artifactsDir] [allureResultsDir]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const artifactsRoot = path.resolve(process.argv[2] || 'artifacts');
const resultsDir = path.resolve(process.argv[3] || 'allure-results');

const TYPES = {
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.log': 'text/plain',
  '.json': 'application/json',
};

function latestRun(root) {
  if (!fs.existsSync(root)) return null;
  const runs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ dir: path.join(root, e.name), mtime: fs.statSync(path.join(root, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return runs.length ? runs[0].dir : null;
}

// "✗ suite test (2)" -> { base: "suite test", attempt: 2 }
function parseDirName(name) {
  const m = name.match(/^[✓✗]\s+(.*?)(?:\s+\((\d+)\))?$/u);
  return m ? { base: m[1], attempt: m[2] ? Number(m[2]) : 1 } : null;
}

const run = latestRun(artifactsRoot);
if (!run || !fs.existsSync(resultsDir)) {
  console.log(`No Detox artifacts (${run}) or Allure results (${resultsDir}); nothing to attach.`);
  process.exit(0);
}

const attemptsByTest = new Map();
for (const e of fs.readdirSync(run, { withFileTypes: true })) {
  if (!e.isDirectory()) continue;
  const parsed = parseDirName(e.name);
  if (!parsed) continue;
  if (!attemptsByTest.has(parsed.base)) attemptsByTest.set(parsed.base, []);
  attemptsByTest.get(parsed.base).push({ attempt: parsed.attempt, dir: path.join(run, e.name) });
}
for (const list of attemptsByTest.values()) list.sort((a, b) => a.attempt - b.attempt);

const resultsByTest = new Map();
for (const f of fs.readdirSync(resultsDir).filter((n) => n.endsWith('-result.json'))) {
  const file = path.join(resultsDir, f);
  const result = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = (result.fullName || '').split('#').pop();
  if (!attemptsByTest.has(base)) continue;
  if (!resultsByTest.has(base)) resultsByTest.set(base, []);
  resultsByTest.get(base).push({ file, result });
}

let attached = 0;
for (const [base, entries] of resultsByTest) {
  entries.sort((a, b) => a.result.start - b.result.start);
  const attempts = attemptsByTest.get(base);
  // If Allure kept fewer results than Detox ran attempts, the results are the
  // last attempts.
  const offset = Math.max(0, attempts.length - entries.length);
  entries.forEach(({ file, result }, i) => {
    const { attempt, dir } = attempts[offset + i];
    const label = attempts.length > 1 ? ` (attempt ${attempt})` : '';
    result.attachments = result.attachments || [];
    for (const name of fs.readdirSync(dir).sort()) {
      const src = path.join(dir, name);
      if (!fs.statSync(src).isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      const source = `${crypto.randomUUID()}-attachment${ext}`;
      fs.copyFileSync(src, path.join(resultsDir, source));
      result.attachments.push({
        name: `${path.basename(name, ext)}${label}`,
        source,
        type: TYPES[ext] || 'application/octet-stream',
      });
      attached++;
    }
    fs.writeFileSync(file, JSON.stringify(result));
  });
}
console.log(`Attached ${attached} Detox artifact(s) to ${resultsByTest.size} Allure test(s) from ${run}.`);
