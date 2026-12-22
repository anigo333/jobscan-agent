/* global console, process */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

const root = process.cwd();
const evidencePath = path.join(
  root,
  "docs",
  "verification",
  "stage9-mutation-evidence.md",
);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const test = (file, discriminator) => ({
  command: `node --import tsx --test --test-concurrency=1 ${file}`,
  argv: ["--import", "tsx", "--test", "--test-concurrency=1", file],
  discriminator,
});

const probes = [
  {
    id: "S9-01",
    invariant: "submitted requires form disappearance and strict receipt",
    file: "src/application/submission-observer.ts",
    before: "    (after.formPresent || after.submitControlPresent)\n  )",
    after: "    false\n  )",
    ...test(
      "tests/stage6a-submission-receipts.test.ts",
      /broad text, analytics 2xx, generic redirect, and final POST 2xx with form remaining/,
    ),
  },
  {
    id: "S9-02",
    invariant: "broad success text is not submission evidence",
    file: "src/application/submission-observer.ts",
    before: "    (after.formPresent || after.submitControlPresent)\n  )",
    after:
      "    (after.formPresent || after.submitControlPresent) && !after.textSignals.some((value) => /success/i.test(value))\n  )",
    ...test(
      "tests/stage6a-submission-receipts.test.ts",
      /broad text, analytics 2xx, generic redirect, and final POST 2xx with form remaining/,
    ),
  },
  {
    id: "S9-03",
    invariant: "consent has no last-checkbox fallback",
    file: "src/application/forms/field-mapping.ts",
    before: "  const selected = generic ?? employer;",
    after:
      '  const selected = generic ?? employer ?? (control.kind === "checkbox-group" ? genericFieldMappingRules.find((rule) => rule.id === "terms-consent") : undefined);',
    ...test(
      "tests/field-mapping.test.ts",
      /communication opt-ins map individually with no positional checkbox fallback/,
    ),
  },
  {
    id: "S9-04",
    invariant: "unknown required legal answers block",
    file: "src/application/forms/field-mapping.ts",
    before: "  if (control.required)\n    return {",
    after: "  if (false && control.required)\n    return {",
    ...test(
      "tests/field-mapping.test.ts",
      /unknown required fields block with a typed redacted outcome/,
    ),
  },
  {
    id: "S9-05",
    invariant: "resume hash mismatch rejects receipt",
    file: "src/application/receipts.ts",
    before:
      "    options.artifacts.audit.sha256 !== options.artifactBinding.auditHash ||\n    options.artifacts.resume.sha256 !== options.artifactBinding.resumeHash",
    after:
      "    options.artifacts.audit.sha256 !== options.artifactBinding.auditHash",
    ...test(
      "tests/stage6a-submission-receipts.test.ts",
      /resume.*hash|hash.*resume/i,
    ),
  },
  {
    id: "S9-06",
    invariant: "stale lease callback is rejected",
    file: "src/application/submission-observer.ts",
    before:
      "  observed?.attemptId === expected.attemptId &&\n  observed.leaseId === expected.leaseId;",
    after: "  true; // mutation accepts stale lease callback",
    ...test(
      "tests/stage6a-submission-receipts.test.ts",
      /stale authority and cancellation/,
    ),
  },
  {
    id: "S9-07",
    invariant: "uncertain attempt reconciles before retry",
    file: "src/application/workflow.ts",
    before:
      '    if (application.status === "submission_uncertain")\n      return this.reconcile(applicationId);',
    after:
      '    if (application.status === "submission_uncertain") { this.store.retryAttempt(applicationId); return "queued"; }',
    ...test(
      "tests/application-runtime.test.ts",
      /public retry command cannot bypass reconciliation|retry reconciles an uncertain attempt/,
    ),
  },
  {
    id: "S9-08",
    invariant: "raw answer values are redacted from logs",
    file: "src/agent/runtime.ts",
    before: "            content: this.#redact(JSON.stringify(result)),",
    after: "            content: JSON.stringify(result),",
    ...test("tests/agent-runtime.test.ts", /redact/i),
  },
  {
    id: "S9-09",
    invariant: "browser context is isolated per attempt",
    file: "src/browser/runtime.ts",
    before: "    this.#transport = undefined;\n    this.#session = undefined;",
    after:
      "    // mutation retains transport across attempts\n    this.#session = undefined;",
    ...test(
      "tests/browser-runtime.test.ts",
      /BrowserWorker creates isolated transports for sequential attempts/,
    ),
  },
  {
    id: "S9-10",
    invariant: "standalone package cannot depend on Hermes launch or path",
    file: "scripts/pack-smoke.sh",
    before: '[[ ! -e "$tmp/no-hermes-bin/hermes" ]]',
    after: "false # mutation requires Hermes path",
    ...test("tests/stage8-packaging.test.ts", /Hermes|hermes/),
  },
  {
    id: "S9-11",
    invariant: "browser sandbox remains enabled",
    file: "src/browser/playwright-transport.ts",
    before: "      chromiumSandbox: true,",
    after: "      chromiumSandbox: false,",
    ...test("tests/browser-playwright-transport.test.ts", /sandbox/i),
  },
  {
    id: "S9-12",
    invariant: "execution is blocked while application.enabled=false",
    file: "src/cli.ts",
    before:
      '  if (!config.application.enabled && !dry)\n    throw new Error("applications are disabled");',
    after:
      '  if (false && !config.application.enabled && !dry)\n    throw new Error("applications are disabled");',
    ...test("tests/apply-cli-e2e.test.ts", /disabled/i),
  },
];
const selectedProbes = process.env.JOBSCAN_MUTATION_ONLY
  ? probes.filter((probe) => probe.id === process.env.JOBSCAN_MUTATION_ONLY)
  : probes;

let active;
async function restore() {
  if (!active) return;
  await writeFile(active.absolute, active.original);
  active = undefined;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.once(signal, () => {
    void restore().finally(() => process.exit(128));
  });

const rows = [];
let failed = false;
try {
  for (const probe of selectedProbes) {
    const absolute = path.join(root, probe.file);
    const original = await readFile(absolute, "utf8");
    const originalHash = sha(original);
    if (original.split(probe.before).length !== 2) {
      console.error(
        `${probe.id}: INVALID mutation target is absent or non-unique`,
      );
      failed = true;
      continue;
    }
    active = { absolute, original };
    await writeFile(absolute, original.replace(probe.before, probe.after));
    if (process.env.JOBSCAN_MUTATION_INTERRUPT === probe.id)
      process.kill(process.pid, "SIGTERM");
    const argv =
      process.env.JOBSCAN_MUTATION_FORCE_UNRELATED === probe.id
        ? ["--test", "missing-stage9-test.mjs"]
        : probe.argv;
    const run = spawnSync(process.execPath, argv, {
      cwd: root,
      encoding: "utf8",
      timeout: 300_000,
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const relevant =
      run.status !== 0 &&
      probe.discriminator.test(output) &&
      !/SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module/.test(output);
    await restore();
    const restoredHash = sha(await readFile(absolute));
    const restored = restoredHash === originalHash;
    const status = relevant && restored ? "KILLED" : "INVALID";
    console.log(
      `${probe.id}: ${status} exit=${run.status} restored=${restored}`,
    );
    if (status !== "KILLED") failed = true;
    rows.push({
      ...probe,
      exit: run.status,
      status,
      restoredHash,
      originalHash,
    });
  }
} finally {
  await restore();
}

if (!process.env.JOBSCAN_MUTATION_ONLY) {
  await mkdir(path.dirname(evidencePath), { recursive: true });
  const temporaryEvidence = `${evidencePath}.tmp-${process.pid}`;
  const markdown = [
    "# Stage 9 fail-closed mutation evidence",
    "",
    "Generated by `node scripts/stage9-mutation-probes.mjs`. Values and test output are intentionally omitted.",
    "",
    "| ID | Production symbol/path | Known-false mutation | Command | Expected relevant failure | Observed | Restored-tree proof |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${row.id} | \`${row.file}\` | ${row.invariant} | \`${row.command}\` | named discriminator must fail; syntax/module failures rejected | exit ${row.exit}; ${row.status} | ${row.restoredHash === row.originalHash ? `byte-identical sha256 \`${row.originalHash}\`` : "RESTORE FAILED"} |`,
    ),
    "",
    `Result: ${rows.filter((row) => row.status === "KILLED").length}/${probes.length} relevant mutations killed.`,
    "",
  ].join("\n");
  await writeFile(temporaryEvidence, markdown, { mode: 0o600 });
  await rename(temporaryEvidence, evidencePath);
  await rm(temporaryEvidence, { force: true });
}
if (failed || rows.length !== selectedProbes.length) process.exitCode = 1;
