import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverNormalizedControls } from "../src/application/forms/discovery.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import { normalizeGenericControls } from "../src/browser/controls.js";
import { createPlaywrightTransport } from "../src/browser/playwright-transport.js";
import type { PageControlObservation } from "../src/browser/transport-protocol.js";
import type { NormalizedControl } from "../src/application/adapters/types.js";

const fixtureRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "ats", "greenhouse");
const rawValueSentinel = "VISIBLE-RAW-VALUE-MUST-NOT-ESCAPE";
const allowedObservationKeys = new Set([
  "checked", "disabled", "groupId", "groupLabel", "groupName", "inputType", "kind",
  "label", "locator", "options", "placeholder", "required", "semantic", "uploadedFile",
  "visible", "widget",
]);

async function server(): Promise<{ server: Server; origin: string }> {
  const direct = await readFile(path.join(fixtureRoot, "direct.html"), "utf8");
  const wrapper = await readFile(path.join(fixtureRoot, "branded-iframe.html"), "utf8");
  const instance = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(request.url === "/greenhouse/direct" ? direct : wrapper);
  });
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  const address = instance.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind");
  return { server: instance, origin: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function shape(controls: readonly PageControlObservation[]) {
  return controls.map(({ kind, label, required, visible, disabled, checked, options, locator }) => ({
    kind, label, required, visible, disabled, checked, options,
    locator: { strategy: locator.strategy, value: locator.value },
  }));
}

test("generic normalization is provider-independent and groups radio/checkbox controls", () => {
  const raw: PageControlObservation[] = [
    { kind: "checkbox-group", locator: { strategy: "id", value: "a" }, label: "Alpha", required: true, visible: true, disabled: false, checked: false, groupName: "skills" },
    { kind: "checkbox-group", locator: { strategy: "id", value: "b" }, label: "Beta", required: true, visible: true, disabled: false, checked: true, groupName: "skills" },
  ];
  const first = normalizeGenericControls(raw);
  const second = normalizeGenericControls(structuredClone(raw));
  assert.deepEqual(first, second);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0]?.options?.map(({ label, selected }) => ({ label, selected })), [
    { label: "Alpha", selected: false }, { label: "Beta", selected: true },
  ]);
  assert.equal(first[0]?.required, true);
});

test("production Playwright discovery normalizes direct and branded-iframe Greenhouse fixtures identically", async () => {
  const fixture = await server();
  try {
    const discovered: Array<readonly NormalizedControl[]> = [];
    for (const route of ["/greenhouse/direct", "/careers/wrapper"]) {
      const transport = await createPlaywrightTransport({ headless: true });
      try {
        await transport.navigate(`${fixture.origin}${route}`);
        await transport.waitFor(route.includes("wrapper") ? "iframe#greenhouse-application >> [name=delayed]" : "[name=delayed]");
        discovered.push(await discoverNormalizedControls(transport, greenhouseAdapter));
      } finally {
        await transport.close();
      }
    }
    assert.deepEqual(shape(discovered[0]!), shape(discovered[1]!));
    assert.equal(discovered[1]!.every(({ locator }) => locator.frame === 'iframe[id="greenhouse-application"]'), true);
    const controls = discovered[0]!;
    const labels = controls.map(({ label }) => label);
    for (const label of ["Full name", "Leadership evidence", "Location", "International phone", "Available schedules", "Privacy preference", "I consent to processing", "Resume", "Cover letter", "Delayed question"])
      assert.ok(labels.includes(label), `missing ${label}`);
    assert.equal(controls.find(({ label }) => label === "Location")?.widget, "react-select");
    assert.equal(controls.find(({ label }) => label === "International phone")?.semantic, "phone");
    assert.equal(controls.find(({ label }) => label === "Privacy preference")?.semantic, "privacy");
    assert.equal(controls.find(({ label }) => label === "I consent to processing")?.semantic, "consent");
    assert.equal(controls.find(({ label }) => label === "Resume")?.semantic, "resume");
    assert.equal(controls.find(({ label }) => label === "Cover letter")?.semantic, "cover-letter");
    const captcha = controls.find(({ semantic }) => semantic === "captcha");
    assert.equal(captcha?.kind, "hidden");
    const serialized = JSON.stringify(controls);
    assert.equal(serialized.includes(rawValueSentinel), false);
    assert.equal(serialized.includes("synthetic-token"), false);
    for (const control of controls)
      assert.deepEqual(
        Object.keys(control).filter((key) => !allowedObservationKeys.has(key)),
        [],
        `unexpected control observation fields for ${control.label ?? control.locator.value}`,
      );
    assert.equal(controls.find(({ label }) => label === "Available schedules")?.options?.length, 2);
    assert.equal(controls.every(({ locator }) => locator.value.length > 0), true);
  } finally {
    await close(fixture.server);
  }
});
