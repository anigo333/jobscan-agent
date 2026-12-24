import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  CamofoxBridgeTransport,
  CamofoxBridgeError,
} from "../src/browser/camoufox-bridge.js";

const packagedWorker = path.resolve("src/browser/workers/camoufox_worker.py");

async function worker(source: string) {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-camofox-fake-"));
  const file = path.join(root, "worker.mjs");
  await writeFile(file, source);
  return file;
}

const echoWorker = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const request = JSON.parse(line);
  if (request.op === 'open') process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { available: true } }) + '\\n');
  else if (request.op === 'read') setTimeout(() => process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { value: request.selector } }) + '\\n'), request.selector === '#slow' ? 30 : 1);
  else process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: {} }) + '\\n');
});`;

test("Camoufox bridge uses exact argv, correlates responses, and isolates one process per attempt", async () => {
  const script = await worker(echoWorker);
  const spawns: string[][] = [];
  const first = await CamofoxBridgeTransport.open({
    command: process.execPath,
    workerPath: script,
    attemptId: "attempt-one",
    timeoutMs: 200,
    onSpawn: (argv) => spawns.push(argv),
  });
  const second = await CamofoxBridgeTransport.open({
    command: process.execPath,
    workerPath: script,
    attemptId: "attempt-two",
    timeoutMs: 200,
    onSpawn: (argv) => spawns.push(argv),
  });
  assert.deepEqual(spawns, [
    [process.execPath, script],
    [process.execPath, script],
  ]);
  assert.notEqual(first.pid, second.pid);
  assert.deepEqual(
    await Promise.all([first.read("#slow"), first.read("#fast")]),
    ["#slow", "#fast"],
  );
  await first.close();
  await second.close();
});

test("Camoufox bridge spawns directly without a command shell", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-camofox-shell-"));
  const command = path.join(root, "node runtime with spaces");
  await copyFile(process.execPath, command);
  await chmod(command, 0o700);
  const script = await worker(echoWorker);
  const transport = await CamofoxBridgeTransport.open({
    command,
    workerPath: script,
    attemptId: "direct-spawn",
    timeoutMs: 500,
  });
  assert.equal(await transport.read("#direct"), "#direct");
  await transport.close();
});

test("Camoufox bridge fails closed on malformed output, process exit, timeout, cancellation, and private metadata", async (t) => {
  await t.test("malformed JSON", async () => {
    const script = await worker(
      `process.stdin.once('data', () => process.stdout.write('not-json\\n'));`,
    );
    await assert.rejects(
      () =>
        CamofoxBridgeTransport.open({
          command: process.execPath,
          workerPath: script,
          attemptId: "malformed",
          timeoutMs: 200,
        }),
      /malformed JSON/i,
    );
  });
  await t.test("process exit", async () => {
    const script = await worker(
      `process.stdin.once('data', () => process.exit(7));`,
    );
    await assert.rejects(
      () =>
        CamofoxBridgeTransport.open({
          command: process.execPath,
          workerPath: script,
          attemptId: "exit",
          timeoutMs: 200,
        }),
      /exited.*7/i,
    );
  });
  await t.test("timeout", async () => {
    const script = await worker(`process.stdin.resume();`);
    await assert.rejects(
      () =>
        CamofoxBridgeTransport.open({
          command: process.execPath,
          workerPath: script,
          attemptId: "timeout",
          timeoutMs: 30,
        }),
      /timed out/i,
    );
  });
  await t.test("cancellation", async () => {
    const script = await worker(echoWorker);
    const transport = await CamofoxBridgeTransport.open({
      command: process.execPath,
      workerPath: script,
      attemptId: "cancel",
      timeoutMs: 200,
    });
    await transport.cancel();
    await assert.rejects(() => transport.snapshot(), /closed|cancel/i);
  });
  await t.test("strict response and redacted stderr", async () => {
    const script = await worker(
      `process.stdin.once('data', data => { const r=JSON.parse(data); process.stderr.write('token=private-token path=/private/resume.pdf'); process.stdout.write(JSON.stringify({id:r.id,ok:true,result:{available:true},submitted:true})+'\\n'); });`,
    );
    let error: unknown;
    try {
      await CamofoxBridgeTransport.open({
        command: process.execPath,
        workerPath: script,
        attemptId: "strict",
        timeoutMs: 200,
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof CamofoxBridgeError);
    assert.equal(error.message.includes("private-token"), false);
    assert.equal(error.message.includes("/private/resume.pdf"), false);
  });
});

test("packaged Camoufox worker reports unavailable when the ambient Python can import camoufox", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-camofox-unavailable-"),
  );
  const packageRoot = path.join(root, "camoufox");
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, "__init__.py"), "");
  await writeFile(
    path.join(packageRoot, "sync_api.py"),
    `class Camoufox:
    def __init__(self, **kwargs):
        raise RuntimeError("ambient camoufox must be isolated")
`,
  );
  const launcher = path.join(root, "worker.py");
  await writeFile(
    launcher,
    `import importlib.abc, runpy, sys
class BlockCamoufox(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path, target=None):
        if fullname == "camoufox" or fullname.startswith("camoufox."):
            raise ModuleNotFoundError("camoufox blocked by unavailable-path fixture")
        return None
sys.meta_path.insert(0, BlockCamoufox())
runpy.run_path(${JSON.stringify(packagedWorker)}, run_name="__main__")
`,
  );
  const priorPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = [root, priorPythonPath]
    .filter(Boolean)
    .join(path.delimiter);
  let error: unknown;
  try {
    await CamofoxBridgeTransport.open({
      command: "python3",
      workerPath: launcher,
      attemptId: "synthetic-unavailable",
      timeoutMs: 2_000,
    });
  } catch (caught) {
    error = caught;
  } finally {
    if (priorPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = priorPythonPath;
  }
  assert.ok(error instanceof CamofoxBridgeError);
  assert.match(error.message, /camoufox.*unavailable/i);
});

test("packaged Camoufox worker returns one correlated response for every successful native select", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-camofox-select-"));
  const moduleRoot = path.join(root, "modules");
  const packageRoot = path.join(moduleRoot, "camoufox");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(path.join(packageRoot, "__init__.py"), "");
  await writeFile(
    path.join(packageRoot, "sync_api.py"),
    `class Locator:
    def select_option(self, value):
        return None

class Page:
    def on(self, event, callback):
        return None
    def locator(self, selector):
        return Locator()

class Browser:
    def new_page(self):
        return Page()

class Camoufox:
    def __init__(self, **kwargs):
        pass
    def __enter__(self):
        return Browser()
    def __exit__(self, exc_type, exc, traceback):
        return None
`,
  );
  const launcher = path.join(root, "worker.py");
  await writeFile(
    launcher,
    `import runpy, sys
sys.path.insert(0, ${JSON.stringify(moduleRoot)})
runpy.run_path(${JSON.stringify(packagedWorker)}, run_name="__main__")
`,
  );

  const transport = await CamofoxBridgeTransport.open({
    command: "python3",
    workerPath: launcher,
    attemptId: "native-select-response",
    timeoutMs: 500,
  });
  await transport.select("#country", "ca");
  await transport.select("#country", "us");
  await transport.close();
});
