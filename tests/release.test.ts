import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("standalone release ships a non-root Compose control plane without Hermes", async () => {
  const compose = await readFile("compose.yaml", "utf8");
  const dockerfile = await readFile("Dockerfile", "utf8");
  const readme = await readFile("README.md", "utf8");
  const architecture = await readFile("docs/ARCHITECTURE.md", "utf8");
  assert.match(compose, /127\.0\.0\.1:3210:3210/);
  assert.match(compose, /application.*enabled.*false/is);
  assert.match(compose, /healthcheck:/);
  assert.match(dockerfile, /USER jobscan/);
  assert.doesNotMatch(compose + dockerfile, /hermes/i);
  assert.match(readme, /Hermes is not required/i);
  assert.match(readme, /fixture-tested/i);
  assert.match(readme, /not production-ready/i);
  assert.doesNotMatch(architecture, /→ Hermes runner|Hermes is launched/i);
  assert.match(architecture, /built-in agent\/browser runtime/i);
});
