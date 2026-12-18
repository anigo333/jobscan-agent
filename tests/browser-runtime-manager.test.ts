import assert from "node:assert/strict";
import { access, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  camofoxRuntimeDoctor,
  installCamofoxRuntime,
  removeCamofoxRuntime,
} from "../src/browser/runtime-manager.js";

async function missing(file: string) {
  try { await access(file); return false; } catch { return true; }
}

test("managed Camoufox runtime installs privately with checksum provenance, diagnoses, and removes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-runtime-"));
  const source = path.join(home, "synthetic-worker.py");
  await writeFile(source, "print('synthetic')\n", { mode: 0o600 });
  const installed = await installCamofoxRuntime(home, {
    version: "0.4.11",
    sourceWorker: source,
    provenance: "pypi:camoufox@0.4.11",
    python: process.execPath,
  });
  assert.equal(installed.available, true);
  assert.equal(installed.manifest.version, "0.4.11");
  assert.match(installed.manifest.sha256, /^[a-f0-9]{64}$/);
  assert.equal(installed.manifest.provenance, "pypi:camoufox@0.4.11");
  assert.equal((await stat(path.join(home, "runtime"))).mode & 0o777, 0o700);
  assert.equal((await stat(installed.workerPath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(home, "runtime", "camofox", "manifest.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await camofoxRuntimeDoctor(home), {
    available: true,
    version: "0.4.11",
    provenance: "pypi:camoufox@0.4.11",
    checksumVerified: true,
  });
  const serialized = await readFile(path.join(home, "runtime", "camofox", "manifest.json"), "utf8");
  assert.equal(serialized.includes(home), false);
  assert.equal(serialized.includes("token"), false);
  await removeCamofoxRuntime(home);
  assert.equal(await missing(path.join(home, "runtime", "camofox")), true);
});

test("managed Camoufox runtime cleans interrupted staging and never publishes a partial runtime", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-runtime-interrupt-"));
  const source = path.join(home, "synthetic-worker.py");
  await writeFile(source, "print('synthetic')\n");
  await assert.rejects(() => installCamofoxRuntime(home, {
    version: "0.4.11",
    sourceWorker: source,
    provenance: "pypi:camoufox@0.4.11",
    python: path.join(home, "missing-python"),
  }), /python runtime is unavailable/i);
  assert.equal(await missing(path.join(home, "runtime", "camofox")), true);
  assert.equal(await missing(path.join(home, "runtime", ".camofox-installing")), true);
  assert.deepEqual(await camofoxRuntimeDoctor(home), {
    available: false,
    detail: "managed Camoufox runtime is not installed",
  });
});

test("managed Camoufox provisioning verifies the installed worker can open a page", async (context) => {
  if (process.env.JOBSCAN_TEST_LIVE_CAMOUFOX !== "1") {
    context.skip("set JOBSCAN_TEST_LIVE_CAMOUFOX=1 for the networked runtime canary");
    return;
  }
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-camofox-provision-"));
  const installed = await installCamofoxRuntime(home, {
    version: "0.5.11",
    provenance: "pypi:camoufox@0.5.11",
    sourceWorker: path.resolve("src/browser/workers/camoufox_worker.py"),
    python: "python3",
    provision: true,
  });
  assert.equal(installed.available, true);
  assert.equal((await camofoxRuntimeDoctor(home)).available, true);
});
