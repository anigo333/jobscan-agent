import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

test("Playwright framed fixture releases its server when browser launch fails", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-no-playwright-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        path.resolve("node_modules/tsx/dist/loader.mjs"),
        "--test",
        "--test-concurrency=1",
        "--test-name-pattern=target, form, submit",
        path.resolve("tests/browser-playwright-transport.test.ts"),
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
      "failed launch leaked the fixture server",
    );
    assert.equal(result.signal, null, "failed launch was terminated externally");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Executable doesn't exist/i);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
