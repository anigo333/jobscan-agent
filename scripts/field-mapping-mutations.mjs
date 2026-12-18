import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";
import process from "node:process";
import { Console } from "node:console";

const output = new Console({ stdout: process.stdout, stderr: process.stderr });

const sourcePath = new URL("../src/application/forms/field-mapping.ts", import.meta.url);
const original = readFileSync(sourcePath, "utf8");
const mutations = [
  {
    id: "broad-sponsorship-before-explanation",
    from: "const generic = genericFieldMappingRules.find((rule) => rule.matches(observed));",
    to: "const generic = [...genericFieldMappingRules].reverse().find((rule) => rule.matches(observed));",
  },
  {
    id: "last-checkbox-fallback",
    from: "const selected = generic ?? employer;",
    to: `const selected = generic ?? employer ?? (control.kind === "checkbox-group" ? {
    id: "unsafe-last-checkbox-fallback",
    authorityKey: "application.communication.email_opt_in",
  } : undefined);`,
  },
  {
    id: "employer-overrides-legal-safety",
    from: "if (generic?.safety === \"protected\" && employer && employer.authorityKey !== generic.authorityKey)",
    to: "if (false && generic?.safety === \"protected\" && employer && employer.authorityKey !== generic.authorityKey)",
  },
];

let failed = false;
try {
  for (const mutation of mutations) {
    if (!original.includes(mutation.from)) throw new Error(`mutation target not found: ${mutation.id}`);
    writeFileSync(sourcePath, original.replace(mutation.from, mutation.to));
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "tests/field-mapping.test.ts"], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    });
    const combined = `${result.stdout}${result.stderr}`;
    const failedTests = combined.match(/# fail (\d+)/)?.[1] ?? "unknown";
    const killed = result.status !== 0;
    output.log(`${mutation.id}: ${killed ? "KILLED" : "SURVIVED"} exit=${result.status} fail=${failedTests}`);
    if (!killed) failed = true;
    writeFileSync(sourcePath, original);
  }
} finally {
  writeFileSync(sourcePath, original);
}
if (failed) process.exitCode = 1;
