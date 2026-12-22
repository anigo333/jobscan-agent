import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  camofoxRuntimeDoctor,
  installCamofoxRuntime,
  removeCamofoxRuntime,
} from "../src/browser/runtime-manager.js";
import { CamofoxBridgeTransport } from "../src/browser/camoufox-bridge.js";

async function missing(file: string) {
  try {
    await access(file);
    return false;
  } catch {
    return true;
  }
}

test("managed Camoufox runtime installs privately with checksum provenance, diagnoses, and removes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-runtime-"));
  const source = path.join(home, "synthetic-worker.py");
  await writeFile(source, "print('synthetic')\n", { mode: 0o600 });
  const installed = await installCamofoxRuntime(home, {
    version: "0.4.11",
    sourceWorker: source,
    python: process.execPath,
  });
  assert.equal(installed.available, true);
  assert.equal(installed.manifest.version, "0.4.11");
  assert.match(installed.manifest.sha256, /^[a-f0-9]{64}$/);
  assert.equal(installed.manifest.provenance, "pypi:camoufox@0.4.11");
  assert.equal((await stat(path.join(home, "runtime"))).mode & 0o777, 0o700);
  assert.equal((await stat(installed.workerPath)).mode & 0o777, 0o600);
  assert.equal(
    (await stat(path.join(home, "runtime", "camofox", "manifest.json"))).mode &
      0o777,
    0o600,
  );
  assert.deepEqual(await camofoxRuntimeDoctor(home), {
    available: false,
    detail: "managed Camoufox environment is missing",
  });
  const serialized = await readFile(
    path.join(home, "runtime", "camofox", "manifest.json"),
    "utf8",
  );
  assert.equal(serialized.includes(home), false);
  assert.equal(serialized.includes("token"), false);
  await removeCamofoxRuntime(home);
  assert.equal(await missing(path.join(home, "runtime", "camofox")), true);
});

test("managed Camoufox runtime cleans interrupted staging and never publishes a partial runtime", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-runtime-interrupt-"));
  const source = path.join(home, "synthetic-worker.py");
  await writeFile(source, "print('synthetic')\n");
  await assert.rejects(
    () =>
      installCamofoxRuntime(home, {
        version: "0.4.11",
        sourceWorker: source,
        python: path.join(home, "missing-python"),
      }),
    /python runtime is unavailable/i,
  );
  assert.equal(await missing(path.join(home, "runtime", "camofox")), true);
  assert.equal(
    await missing(path.join(home, "runtime", ".camofox-installing")),
    true,
  );
  assert.deepEqual(await camofoxRuntimeDoctor(home), {
    available: false,
    detail: "managed Camoufox runtime is not installed",
  });
});

test("managed Camoufox provisioning reports bounded subprocess diagnostics", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-runtime-diagnostic-"));
  const source = path.join(home, "synthetic-worker.py");
  const python = path.join(home, "synthetic-python");
  await writeFile(source, "print('synthetic')\n");
  await writeFile(
    python,
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then exit 0; fi\nprintf 'synthetic install detail: disk exhausted\\n' >&2\nexit 23\n",
    { mode: 0o700 },
  );

  await assert.rejects(
    () =>
      installCamofoxRuntime(home, {
        version: "0.5.11",
        sourceWorker: source,
        python,
        provision: true,
      }),
    (error: Error) => {
      assert.match(error.message, /managed Camoufox installation command failed/i);
      assert.match(error.message, /exit 23/i);
      assert.match(error.message, /synthetic install detail: disk exhausted/i);
      return true;
    },
  );
  assert.equal(await missing(path.join(home, "runtime", "camofox")), true);
});

test("managed Camoufox provisioning verifies the installed worker can open a page", async (context) => {
  if (process.env.JOBSCAN_TEST_LIVE_CAMOUFOX !== "1") {
    context.skip(
      "set JOBSCAN_TEST_LIVE_CAMOUFOX=1 for the networked runtime canary",
    );
    return;
  }
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-camofox-provision-"));
  const cachedHome = process.env.JOBSCAN_TEST_CAMOUFOX_HOME;
  const installed = cachedHome
    ? {
        available: true as const,
        workerPath: path.join(
          cachedHome,
          "runtime",
          "camofox",
          "camoufox_worker.py",
        ),
        pythonPath: path.join(
          cachedHome,
          "runtime",
          "camofox",
          "venv",
          "bin",
          "python",
        ),
      }
    : await installCamofoxRuntime(home, {
        version: "0.5.11",
        sourceWorker: path.resolve("src/browser/workers/camoufox_worker.py"),
        python: "python3",
        provision: true,
      });
  assert.equal(installed.available, true);
  if (!cachedHome)
    assert.deepEqual(await camofoxRuntimeDoctor(home), {
      available: true,
      version: "0.5.11",
      provenance: "pypi:camoufox@0.5.11",
      checksumVerified: true,
      launchVerified: true,
    });

  const server = createServer((request, response) => {
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end('<textarea id="frame-note"></textarea>');
      return;
    }
    if (request.url === "/storage") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<input id="cookie"><input id="storage"><script>
        document.querySelector('#cookie').value = document.cookie;
        document.querySelector('#storage').value = localStorage.getItem('attempt') || '';
      </script>`);
      return;
    }
    if (request.url?.startsWith("/observe")) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Synthetic Camoufox</title><form>
      <label>Name <input data-testid="candidate" id="name" name="name" required></label>
      <label>Region <select id="region"><option value="">Choose</option><option value="wa">Washington</option></select></label>
      <input id="consent" type="checkbox"><input name="mode" type="radio" value="remote">
      <input data-testid="resume-test" id="resume" name="resume" type="file" aria-label="Resume"><button type="submit">Submit</button>
      </form><iframe id="details" name="details" src="/frame"></iframe><script>
      document.cookie='attempt_cookie=one'; localStorage.setItem('attempt','one');
      setTimeout(() => { const e=document.createElement('input'); e.id='late'; e.required=true; document.querySelector('form').append(e); }, 50);
      fetch('/observe?candidate=private-value');</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const upload = path.join(home, "synthetic-resume.txt");
  await writeFile(upload, "synthetic resume");
  let first: CamofoxBridgeTransport | undefined;
  let second: CamofoxBridgeTransport | undefined;
  let fixtureCompleted = false;
  let canaryError: unknown;
  try {
    first = await CamofoxBridgeTransport.open({
      command: installed.pythonPath,
      workerPath: installed.workerPath,
      attemptId: "fixture-one",
      timeoutMs: 45_000,
    });
    await first.navigate(`${origin}/apply`);
    await first.waitFor("#late");
    await first.fill("#name", "Example Candidate");
    await first.fill("#details >> #frame-note", "Frame text");
    assert.equal(await first.read("#name"), "Example Candidate");
    assert.equal(await first.read("#details >> #frame-note"), "Frame text");
    await first.select("#region", "wa");
    await first.check("#consent", true);
    await first.check('input[name="mode"]', true);
    await first.upload("#resume", upload);
    assert.equal(await first.read("#region"), "wa");
    assert.equal(await first.read("#consent"), "true");
    assert.equal(await first.read('input[name="mode"]'), "true");
    const expectedUpload = {
      name: "synthetic-resume.txt",
      size: 16,
      sha256:
        "6a5c5b7838b3f7a7bf24b7e9ca49141f10ee68b2e14c9ee43eba3fdecf7173cc",
    };
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "test-id", value: "resume-test" }),
      expectedUpload,
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "id", value: "resume" }),
      expectedUpload,
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "name", value: "resume" }),
      expectedUpload,
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "aria", value: "Resume" }),
      expectedUpload,
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "role", value: "button:Resume" }),
      expectedUpload,
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "css", value: "#resume" }),
      expectedUpload,
    );
    const controls = await first.discoverControls();
    assert.ok(
      controls.some(
        (control) =>
          control.locator.strategy === "id" && control.locator.value === "name",
      ),
    );
    assert.ok(
      controls.some(
        (control) => control.kind === "checkbox-group" && control.checked,
      ),
    );
    assert.ok(
      controls.some((control) => control.kind === "radio" && control.checked),
    );
    assert.ok(
      controls.some(
        (control) =>
          control.kind === "select" &&
          control.options?.some(
            (option) => option.id === "wa" && option.selected,
          ),
      ),
    );
    assert.ok(controls.every((control) => control.locator.value.length > 0));
    const screenshot = await first.captureScreenshot("camoufox.png");
    assert.ok(screenshot.bytes.length > 100);
    const observation = await first.observePage();
    assert.equal(observation.formPresent, true);
    assert.equal(observation.submitControlPresent, true);
    assert.ok(observation.validationErrors.length > 0);
    assert.ok(
      observation.uploadedFiles.some(
        (file) => file.name === "synthetic-resume.txt",
      ),
    );
    assert.ok(
      observation.network.some((entry) =>
        entry.redactedUrl.endsWith("/observe?[REDACTED]"),
      ),
    );
    assert.equal(JSON.stringify(observation).includes("private-value"), false);
    assert.ok(observation.network.length <= 50);
    assert.ok(observation.screenshots.includes("camoufox.png"));
    assert.ok(
      (await first.snapshot()).controls.some(
        (control) => control.selector === "#name",
      ),
    );
    await first.close();
    await assert.rejects(() => first!.snapshot(), /closed/i);
    first = undefined;

    second = await CamofoxBridgeTransport.open({
      command: installed.pythonPath,
      workerPath: installed.workerPath,
      attemptId: "fixture-two",
      timeoutMs: 45_000,
    });
    await second.navigate(`${origin}/storage`);
    const isolated = await second.snapshot();
    assert.ok(isolated.controls.every((control) => control.value === ""));
    await second.cancel();
    await assert.rejects(() => second!.snapshot(), /closed/i);
    second = undefined;
    fixtureCompleted = true;
  } catch (error) {
    canaryError = error;
  } finally {
    await first?.cancel();
    await second?.cancel();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!fixtureCompleted) await rm(home, { recursive: true, force: true });
  }
  if (canaryError) throw canaryError;

  if (cachedHome) {
    await rm(home, { recursive: true, force: true });
    return;
  }
  const manifestPath = path.join(home, "runtime", "camofox", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(installed.workerPath, `${await readFile(installed.workerPath, "utf8")}\n# tampered\n`);
  assert.match(
    (await camofoxRuntimeDoctor(home)).detail ?? "",
    /worker checksum mismatch/i,
  );
  const packagedWorker = await readFile(
    path.resolve("src/browser/workers/camoufox_worker.py"),
  );
  await writeFile(installed.workerPath, "raise RuntimeError('synthetic launch failure')\n");
  const brokenWorkerSha256 = createHash("sha256")
    .update(await readFile(installed.workerPath))
    .digest("hex");
  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, sha256: brokenWorkerSha256 }),
  );
  assert.match(
    (await camofoxRuntimeDoctor(home)).detail ?? "",
    /runtime launch probe failed/i,
  );
  await writeFile(installed.workerPath, packagedWorker);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      version: "9.9.9",
      provenance: "pypi:camoufox@9.9.9",
    }),
  );
  assert.match(
    (await camofoxRuntimeDoctor(home)).detail ?? "",
    /installed version.*does not match/i,
  );
  await writeFile(manifestPath, JSON.stringify(manifest));
  await rm(installed.pythonPath);
  assert.match(
    (await camofoxRuntimeDoctor(home)).detail ?? "",
    /environment.*missing/i,
  );
  await rm(home, { recursive: true, force: true });
});
