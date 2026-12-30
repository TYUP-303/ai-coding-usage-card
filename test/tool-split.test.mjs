// Offline end-to-end test: fake npx/gh executables + a stubbed fetch, --dry-run only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const day = (period, models) => {
  const modelBreakdowns = Object.entries(models).map(([modelName, cost]) => ({ modelName, cost, inputTokens: 10 }));
  return { period, totalTokens: 10 * modelBreakdowns.length, inputTokens: 10 * modelBreakdowns.length,
    totalCost: Object.values(models).reduce((a, b) => a + b, 0), modelBreakdowns };
};
const totals = (daily) => ({ totalTokens: daily.reduce((n, d) => n + d.totalTokens, 0), totalCost: daily.reduce((n, d) => n + d.totalCost, 0) });

const run = (devices, localDaily) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-card-'));
  // ccusage per-agent commands key their rows by `date`, the combined report by `period`.
  writeFileSync(join(dir, 'npx.mjs'), `#!${process.execPath}
const a = process.argv.join(' ');
const codex = [{ date: '2026-01-02', costUSD: 30 }, { date: '2026-01-03', costUSD: 50 }];
console.log(JSON.stringify(a.includes(' codex ') ? { daily: codex } : / (gemini|copilot) /.test(a) ? { daily: [] } : { daily: ${JSON.stringify(localDaily)} }));
`);
  writeFileSync(join(dir, 'gh.mjs'), `#!${process.execPath}\nconsole.log('fake-token');\n`);
  chmodSync(join(dir, 'npx.mjs'), 0o755);
  chmodSync(join(dir, 'gh.mjs'), 0o755);
  writeFileSync(join(dir, 'stub.mjs'), `
const devices = ${JSON.stringify(devices)};
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
globalThis.fetch = async (url, opts = {}) => {
  if (opts.method) throw new Error('dry run must not write: ' + url);
  if (url.includes('open.er-api.com')) return ok({ rates: { KRW: 1000, EUR: 1, CNY: 7 } });
  if (url.includes('/git/ref/')) return ok({ object: { sha: 'c0' } });
  if (url.includes('/git/commits/')) return ok({ tree: { sha: 't0' } });
  if (url.includes('/git/trees/')) return ok({ tree: devices.map((d, i) => ({ type: 'blob', path: 'cards/devices/' + d.device + '.json', sha: 'b' + i })) });
  const m = url.match(/blobs\\/b(\\d+)$/);
  if (m) return ok({ content: Buffer.from(JSON.stringify(devices[m[1]])).toString('base64') });
  throw new Error('unexpected fetch ' + url);
};`);
  const out = execFileSync(process.execPath, ['--import', pathToFileURL(join(dir, 'stub.mjs')).href, resolve('usage-card.mjs'), '--dry-run'], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, USAGE_CARD_REPO: 'me/me', USAGE_CARD_DEVICE: 'laptop', NPX_PATH: join(dir, 'npx.mjs'), GH_PATH: join(dir, 'gh.mjs') },
  });
  return { out, snapshot: JSON.parse(readFileSync(join(dir, 'out/laptop.json'), 'utf8')) };
};

const localDaily = [
  day('2026-01-02', { 'claude-opus-5': 100, 'gpt-6': 30 }),
  day('2026-01-03', { 'claude-opus-5': 100, 'gpt-6': 50, 'gemini-4-neon': 7, 'gpt-oss-120b-medium': 1 }),
];
// History only the ledger still has (local logs pruned), broken by the old `undefined` key.
const laptopDaily = [day('2025-12-01', { 'claude-opus-5': 100, 'gpt-5-codex': 20 })];
const labDaily = [day('2025-12-02', { 'claude-opus-5': 100, 'gpt-6': 40, 'gemini-3.1-pro': 3 })];
const devices = [
  { version: 2, device: 'laptop', totals: totals(laptopDaily), daily: laptopDaily, toolDaily: { Codex: { undefined: 20 }, Gemini: {} }, toolLegacy: {} },
  { version: 2, device: 'lab', totals: totals(labDaily), daily: labDaily, toolDaily: { Codex: { undefined: 9 } }, toolLegacy: {} },
];

test('tool costs cover every day, all devices and pruned history', () => {
  const { out } = run(devices, localDaily);
  assert.match(out, /Codex \$140\b/);          // 30 + 50 + 20 + 40
  assert.match(out, /Gemini \$11\.00/);        // 7 + 1 (gpt-oss via Antigravity) + 3
  assert.match(out, /Claude Code \$400\b/);
});

test('snapshot stores tool costs per real date, no "undefined" key', () => {
  const { snapshot } = run(devices, localDaily);
  assert.deepEqual(snapshot.toolDaily.Codex, { '2025-12-01': 20, '2026-01-02': 30, '2026-01-03': 50 });
  assert.deepEqual(snapshot.toolDaily.Gemini, { '2026-01-03': 8 });
});

test('ledger identity and all-time totals are untouched', () => {
  const { snapshot, out } = run(devices, localDaily);
  assert.equal(snapshot.device, 'laptop');
  assert.deepEqual(snapshot.daily.map((d) => d.period), ['2025-12-01', '2026-01-02', '2026-01-03']);
  assert.equal(snapshot.totals.totalCost, 408);
  assert.match(out, /\| \$551 \|/);
});
