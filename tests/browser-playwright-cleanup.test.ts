import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

for (const [file, pattern] of [
  ["browser-playwright-transport.test.ts", "target, form, submit"],
  ["form-executor.test.ts", "production Playwright grounds"],
  ["greenhouse-discovery.test.ts", "production Playwright discovery"],
  ["validation.test.ts", "production Playwright exposes"],
] as const) {
  test(`${file} releases every fixture when browser launch fails`, async () => {
    const home = await mkdtemp(path.join(tmpdir(), "jobscan-no-playwright-"));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          path.resolve("node_modules/tsx/dist/loader.mjs"),
          "--test",
          "--test-concurrency=1",
          `--test-name-pattern=${pattern}`,
          path.resolve("tests", file),
        ],
        {
          cwd: home,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            NODE_TEST_CONTEXT: undefined,
            PLAYWRIGHT_BROWSERS_PATH: path.join(home, "missing-browsers"),
          },
          timeout: 5_000,
        },
      );

      assert.equal(
        result.error?.code,
        undefined,
        `${file} leaked a fixture after failed launch`,
      );
      assert.equal(
        result.signal,
        null,
        "failed launch was terminated externally",
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /Executable doesn't exist/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}
