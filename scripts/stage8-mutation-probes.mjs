/* global console, process */
import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

const root = process.cwd();
const probes = [
  [
    "playwright-chromium-sandbox",
    "src/browser/playwright-transport.ts",
    "      chromiumSandbox: true,\n",
    "",
    "tests/browser-playwright-transport.test.ts",
  ],
  [
    "fixture-existing-home",
    "src/release/standalone-fixture-smoke.ts",
    '    if ((error as NodeJS.ErrnoException).code === "EEXIST")\n      throw new Error("fixture smoke home must not already exist");',
    '    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;',
    "tests/stage8-packaging.test.ts",
  ],
  [
    "canary-expiry",
    "scripts/package-canary.sh",
    "if (expires <= now) throw new Error('manifest authorization is expired');",
    "true; // mutation bypasses expiry",
    "tests/stage8-packaging.test.ts",
  ],
  [
    "canary-canonical-time",
    "scripts/package-canary.sh",
    "    !canonicalUtc.test(value.issuedAtUtc) || !canonicalUtc.test(value.expiresAtUtc) ||\n    new Date(issued).toISOString() !== value.issuedAtUtc || new Date(expires).toISOString() !== value.expiresAtUtc",
    "    false",
    "tests/stage8-packaging.test.ts",
  ],
  [
    "checkout-leakage",
    "scripts/pack-smoke.sh",
    'cli="$installed/dist/cli.js"',
    'cli="$root/dist/cli.js"',
  ],
  [
    "hermes-dependency",
    "scripts/pack-smoke.sh",
    '[[ ! -e "$tmp/no-hermes-bin/hermes" ]]',
    "false # mutation requires Hermes",
  ],
  [
    "no-submit-default",
    "scripts/package-canary.sh",
    '[[ "$authorized_digest" =~ ^[a-f0-9]{64}$ ]] || { echo "explicit --authorize-exact-target manifest digest is required" >&2; exit 65; }',
    "true # mutation bypass",
  ],
  [
    "exact-target-mismatch",
    "scripts/package-canary.sh",
    '[[ "$actual_manifest_digest" == "$authorized_digest" ]] || { echo "exact-target authorization digest mismatch" >&2; exit 67; }',
    'true # mutation bypasses exact-target authorization digest',
  ],
  [
    "canary-manifest-reread",
    "scripts/package-canary.sh",
    'validation=$(node - "$manifest_snapshot" "$manifest_dir" <<\'NODE\'',
    'validation=$(node - "$manifest" "$manifest_dir" <<\'NODE\'',
  ],
  [
    "receipt-validation",
    "src/release/standalone-fixture-smoke.ts",
    "greenhouse: { receiptValidated: true, receiptHash },",
    "greenhouse: { receiptValidated: false, receiptHash },",
  ],
  [
    "receipt-hash",
    "src/release/standalone-fixture-smoke.ts",
    "greenhouse: { receiptValidated: true, receiptHash },",
    'greenhouse: { receiptValidated: true, receiptHash: "invalid" },',
  ],
  [
    "restart-dedupe",
    "src/release/standalone-fixture-smoke.ts",
    "jobsAfter: after.jobs,",
    "jobsAfter: after.jobs + 1,",
  ],
  [
    "private-permissions",
    "src/release/standalone-fixture-smoke.ts",
    "permissions: { private: await privateTree(home) },",
    "permissions: { private: false },",
  ],
  ["non-root", "Dockerfile", "USER jobscan\nRUN node", "RUN node"],
  [
    "sandbox",
    "Dockerfile",
    "EXPOSE 3210",
    "RUN echo --no-sandbox\nEXPOSE 3210",
  ],
  [
    "persistence",
    "compose.yaml",
    "      - jobscan-data:/data",
    "      # persistence removed by mutation",
  ],
];
let failed = false;
for (const [name, relative, before, after, testFile = "tests/stage8-packaging.test.ts"] of probes) {
  const file = path.join(root, relative);
  const original = await readFile(file, "utf8");
  if (!original.includes(before)) {
    console.log(`${name}: INVALID target absent`);
    failed = true;
    continue;
  }
  try {
    await writeFile(file, original.replace(before, after));
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "--test-concurrency=1",
        testFile,
      ],
      { cwd: root, encoding: "utf8" },
    );
    const status = run.status === 0 ? "SURVIVED" : "KILLED";
    console.log(`${name}: ${status}`);
    if (status !== "KILLED") failed = true;
  } finally {
    await writeFile(file, original);
  }
}
process.exitCode = failed ? 1 : 0;
