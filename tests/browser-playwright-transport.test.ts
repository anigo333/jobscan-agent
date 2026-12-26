import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  createPlaywrightTransport,
  diagnosePlaywright,
  installPlaywrightChromium,
} from "../src/browser/playwright-transport.js";

async function fixtureServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<meta property="og:site_name" content="Synthetic Data Systems">
        <h1>Director of Synthetic Infrastructure</h1>
        <span data-requisition-id="SYN-42"></span>
        <form id="application"><label>Frame note <textarea id="frame-note"></textarea></label>
        <button type="submit">Submit application</button></form>`);
      return;
    }
    if (request.url === "/confirmation-frame") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        "<main>Thank you for applying to Synthetic Data Systems. Application submitted.</main>",
      );
      return;
    }
    if (request.url === "/framed") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<title>Careers</title><iframe id="details" src="/frame"></iframe>',
      );
      return;
    }
    if (request.url === "/confirmed") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<title>Careers</title><iframe id="details" src="/confirmation-frame"></iframe>',
      );
      return;
    }
    if (request.url === "/observe") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.url === "/storage") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<output id="cookie"></output><output id="storage"></output><script>
        document.querySelector('#cookie').textContent = document.cookie;
        document.querySelector('#storage').textContent = localStorage.getItem('attempt_storage') || '';
      </script>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Synthetic application</title>
      <form id="application">
        <label>Full name <input id="name" name="name" required></label>
        <label>Region <select id="region"><option value="">Choose</option><option value="wa">Washington</option></select></label>
        <fieldset><legend>Mode</legend><label><input type="radio" name="mode" value="remote">Remote</label></fieldset>
        <label><input id="consent" type="checkbox"> Consent</label>
        <label>Resume <input id="resume" type="file" required></label>
        <button id="submit" type="submit">Submit</button>
      </form>
      <iframe id="details" src="/frame"></iframe>
      <script>
        document.cookie = 'attempt_cookie=one; SameSite=Lax';
        localStorage.setItem('attempt_storage', 'one');
        setTimeout(() => {
          const input = document.createElement('input');
          input.id = 'late-control'; input.setAttribute('aria-label', 'Late control');
          document.querySelector('form').append(input);
        }, 50);
        fetch('/observe?candidate=private-value');
      </script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("fixture server did not bind");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test("Playwright transport drives isolated real-browser controls, frames, artifacts, observations, cancellation, and shutdown", async () => {
  const fixture = await fixtureServer();
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-playwright-"));
  const upload = path.join(root, "synthetic-resume.txt");
  await writeFile(upload, "synthetic resume");
  let first: Awaited<ReturnType<typeof createPlaywrightTransport>> | undefined;
  let second: Awaited<ReturnType<typeof createPlaywrightTransport>> | undefined;
  try {
    first = await createPlaywrightTransport({ headless: true });
    await first.navigate(`${fixture.origin}/apply`);
    await first.waitFor("#late-control");
    await first.fill("#name", "Example Candidate");
    await first.fill("iframe#details >> #frame-note", "Frame text");
    await first.select("#region", "wa");
    await first.check("#consent", true);
    await first.check('input[name="mode"][value="remote"]', true);
    await first.upload("#resume", upload);

    assert.equal(await first.read("#name"), "Example Candidate");
    assert.equal(
      await first.read("iframe#details >> #frame-note"),
      "Frame text",
    );
    assert.equal(await first.read("#region"), "wa");
    assert.equal(await first.read("#consent"), "true");
    assert.equal(
      await first.read('input[name="mode"][value="remote"]'),
      "true",
    );
    assert.deepEqual(
      await first.readUploadedFile({ strategy: "id", value: "resume" }),
      {
        name: "synthetic-resume.txt",
        size: 16,
        sha256:
          "6a5c5b7838b3f7a7bf24b7e9ca49141f10ee68b2e14c9ee43eba3fdecf7173cc",
      },
    );

    const controls = await first.discoverControls();
    assert.ok(
      controls.some((control) => control.locator.value === "late-control"),
    );
    assert.ok(controls.some((control) => control.kind === "file"));
    const page = await first.observePage();
    assert.equal(page.formPresent, true);
    assert.equal(page.submitControlPresent, true);
    assert.ok(
      page.network.some((entry) =>
        entry.redactedUrl.endsWith("/observe?[REDACTED]"),
      ),
    );
    assert.equal(JSON.stringify(page).includes("private-value"), false);
    const screenshot = await first.captureScreenshot("synthetic.png");
    assert.equal(screenshot.name, "synthetic.png");
    assert.ok(screenshot.bytes.length > 100);

    const snapshot = await first.snapshot();
    assert.equal(snapshot.title, "Synthetic application");
    assert.ok(
      snapshot.controls.some((control) => control.selector === "#name"),
    );
    await first.close();
    await assert.rejects(() => first.snapshot(), /closed/i);

    second = await createPlaywrightTransport({ headless: true });
    await second.navigate(`${fixture.origin}/storage`);
    assert.equal(await second.read("#cookie"), "");
    assert.equal(await second.read("#storage"), "");
    const abort = new AbortController();
    const pending = second.waitFor("#never", abort.signal);
    abort.abort();
    await assert.rejects(() => pending, /abort/i);
    await assert.rejects(() => second.snapshot(), /closed/i);
  } finally {
    await second?.close().catch(() => undefined);
    await first?.close().catch(() => undefined);
    await closeServer(fixture.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("Playwright diagnostic reports an exact missing executable gate", async () => {
  const result = await diagnosePlaywright({
    executablePath: path.join(tmpdir(), "missing-jobscan-chromium"),
  });
  assert.equal(result.ready, false);
  assert.match(result.detail, /browser executable is missing/i);
  assert.equal(result.detail.includes(tmpdir()), false);
});

test("Playwright installation reports a failed sandbox diagnostic without misreporting installation failure", async () => {
  const result = await installPlaywrightChromium({
    install: async () => undefined,
    diagnose: async () => ({
      ready: false,
      detail: "Playwright Chromium launch failed",
    }),
  });
  assert.equal(result.installed, true);
  assert.deepEqual(result.diagnostic, {
    ready: false,
    detail: "Playwright Chromium launch failed",
  });
});

test("Playwright target, form, submit, and confirmation observations include stable frames", async () => {
  const fixture = await fixtureServer();
  let transport:
    Awaited<ReturnType<typeof createPlaywrightTransport>> | undefined;
  try {
    transport = await createPlaywrightTransport({ headless: true });
    await transport.navigate(`${fixture.origin}/framed`);
    await transport.waitFor("iframe#details >> form#application");
    const application = await transport.observePage();
    assert.equal(application.formPresent, true);
    assert.equal(application.submitControlPresent, true);
    assert.deepEqual(application.target, {
      company: "Synthetic Data Systems",
      title: "Director of Synthetic Infrastructure",
      requisition: "SYN-42",
      providerJobId: null,
      active: true,
      surfaceKind: "branded-wrapper",
    });

    await transport.navigate(`${fixture.origin}/confirmed`);
    await transport.waitFor("iframe#details >> main");
    const confirmation = await transport.observePage();
    assert.equal(confirmation.formPresent, false);
    assert.equal(confirmation.submitControlPresent, false);
    assert.ok(
      confirmation.confirmationSignals?.some((signal) =>
        /thank you for applying/i.test(signal),
      ) ?? false,
    );
  } finally {
    await transport?.close().catch(() => undefined);
    await closeServer(fixture.server);
  }
});

test("Playwright diagnostic and transport preserve the Chromium sandbox at the real launch seam", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-playwright-launch-"));
  const executable = path.join(root, "chromium-probe");
  const argumentsFile = path.join(root, "arguments.txt");
  await writeFile(
    executable,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(argumentsFile)}\nexit 1\n`,
  );
  await chmod(executable, 0o700);
  try {
    const diagnostic = await diagnosePlaywright({ executablePath: executable });
    assert.equal(diagnostic.ready, false);
    await assert.rejects(() =>
      createPlaywrightTransport({ headless: true, executablePath: executable }),
    );
    const launchArguments = await readFile(argumentsFile, "utf8");
    assert.equal(launchArguments.match(/--user-data-dir=/g)?.length, 2);
    assert.doesNotMatch(launchArguments, /--no-sandbox/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
