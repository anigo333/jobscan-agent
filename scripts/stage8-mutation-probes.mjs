/* global console, process */
import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

const root = process.cwd();
const probes = [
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
for (const [name, relative, before, after] of probes) {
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
        "tests/stage8-packaging.test.ts",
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
