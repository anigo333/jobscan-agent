import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";

test("hosted CI provisions sandbox-capable Playwright before validation", async () => {
  const workflow = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(
    workflow,
    /validate:[\s\S]*?runs-on: ubuntu-22\.04\s*\n\s+steps:/,
    "Ubuntu 22.04 must be explicit so downloaded Chromium can use user namespaces without Ubuntu 24.04 AppArmor restrictions",
  );
  const install = workflow.indexOf("npx playwright install --with-deps chromium");
  const validate = workflow.indexOf("npm run validate");
  assert.ok(install >= 0, "CI must install the lockfile-matched Chromium and OS dependencies");
  assert.ok(install < validate, "Chromium must be provisioned before validation");
  assert.doesNotMatch(workflow, /--no-sandbox|chromiumSandbox:\s*false/);
});

test("hosted CI gives only Compose config a synthetic authentication token", async () => {
  const workflow = parse(
    await readFile(".github/workflows/ci.yml", "utf8"),
  ) as {
    jobs: {
      validate: {
        env?: Record<string, string>;
        steps: Array<{
          run?: string;
          env?: Record<string, string>;
        }>;
      };
    };
  };
  const validate = workflow.jobs.validate;
  assert.equal(validate.env, undefined, "the token must not be job-scoped");
  const composeStep = validate.steps.find(
    ({ run }) => run === "docker compose config --quiet",
  );
  assert.ok(composeStep, "CI must validate the Compose configuration");
  assert.deepEqual(composeStep.env, {
    JOBSCAN_AUTH_TOKEN: "compose-config-ci-synthetic-token",
  });
  assert.equal(
    validate.steps.filter(({ env }) => env?.JOBSCAN_AUTH_TOKEN !== undefined)
      .length,
    1,
    "only Compose config validation may receive the synthetic token",
  );
});

test("standalone release ships a non-root Compose control plane without Hermes", async () => {
  const compose = await readFile("compose.yaml", "utf8");
  const dockerfile = await readFile("Dockerfile", "utf8");
  const readme = await readFile("README.md", "utf8");
  const architecture = await readFile("docs/ARCHITECTURE.md", "utf8");
  assert.match(compose, /127\.0\.0\.1:3210:3210/);
  assert.match(compose, /application.*enabled.*false/is);
  assert.match(compose, /healthcheck:/);
  assert.match(compose, /PLAYWRIGHT_BROWSERS_PATH: \/ms-playwright/);
  assert.match(
    compose,
    /seccomp:deploy\/playwright-seccomp\.json/,
    "Compose must permit Chromium to create its sandbox user namespace",
  );
  assert.match(dockerfile, /USER jobscan/);
  assert.match(dockerfile, /playwright install --with-deps chromium/);
  assert.match(
    dockerfile,
    /playwright install --with-deps chromium\s*\\?\s*\n\s*&& chown -R jobscan:jobscan \/ms-playwright/,
    "the preinstalled browser cache must remain writable by the non-root first-run setup",
  );
  assert.match(dockerfile, /browser install camofox/);
  assert.match(dockerfile, /FROM runtime AS release/);
  const packSmoke = await readFile("scripts/pack-smoke.sh", "utf8");
  const composeSmoke = await readFile("scripts/compose-smoke.sh", "utf8");
  assert.match(packSmoke, /--backend playwright/);
  assert.match(packSmoke, /py_compile.*camoufox_worker\.py/);
  assert.match(composeSmoke, /browser doctor/);
  assert.doesNotMatch(dockerfile, /--no-sandbox/);
  assert.doesNotMatch(compose + dockerfile, /hermes/i);
  assert.match(readme, /Hermes is not required/i);
  assert.match(readme, /fixture-tested/i);
  assert.match(readme, /not production-ready/i);
  assert.doesNotMatch(architecture, /→ Hermes runner|Hermes is launched/i);
  assert.match(architecture, /built-in agent\/browser runtime/i);
});

test("third-party release includes support, security, contribution, change, and example guidance", async () => {
  const [contributing, security, changelog, example] = await Promise.all([
    readFile("CONTRIBUTING.md", "utf8"),
    readFile("SECURITY.md", "utf8"),
    readFile("CHANGELOG.md", "utf8"),
    readFile("examples/config.example.yaml", "utf8"),
  ]);
  assert.match(contributing, /npm run validate/);
  assert.match(contributing, /security/i);
  assert.match(security, /privately/i);
  assert.match(security, /supported versions/i);
  assert.match(changelog, /0\.1\.0/);
  assert.match(changelog, /not production-ready/i);
  assert.match(example, /enabled: false/);
  assert.match(example, /env:[A-Z][A-Z0-9_]+/);
});

test("Compose sandbox profile permits Chromium namespaces without broadening the runtime", async () => {
  const profile = JSON.parse(
    await readFile("deploy/playwright-seccomp.json", "utf8"),
  ) as {
    defaultAction: string;
    syscalls: Array<{ action: string; names: string[] }>;
  };
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
  const namespaceRule = profile.syscalls.find(
    ({ action, names }) =>
      action === "SCMP_ACT_ALLOW" &&
      ["clone", "setns", "unshare", "chroot"].every((name) =>
        names.includes(name),
      ),
  );
  assert.ok(
    namespaceRule,
    "Chromium user-namespace and sandbox chroot syscalls must be explicitly allowed",
  );
});

test("managed Camoufox image declares its GTK launch dependency", async () => {
  const dockerfile = await readFile("Dockerfile", "utf8");
  assert.match(
    dockerfile,
    /apt-get install[\s\S]*libgtk-3-0[\s\S]*browser install camofox/,
    "the image must install GTK before provisioning probes the managed Camoufox runtime",
  );
});

test(
  "browser-ready container launches both packaged runtimes as non-root",
  { skip: process.env.JOBSCAN_TEST_DOCKER_BROWSER !== "1" },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const image = `jobscan-browser-test:${process.pid}`;
    const built = spawnSync("docker", ["build", "-t", image, "."], {
      encoding: "utf8",
      timeout: 600_000,
    });
    assert.equal(built.status, 0, built.stderr);
    try {
      const checked = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--entrypoint",
          "node",
          image,
          "/app/dist/cli.js",
          "--home",
          "/data",
          "browser",
          "doctor",
        ],
        { encoding: "utf8", timeout: 120_000 },
      );
      assert.equal(checked.status, 0, checked.stderr);
      const report = JSON.parse(checked.stdout);
      assert.equal(report.playwright.ready, true);
      assert.equal(report.camofox.available, true);
    } finally {
      spawnSync("docker", ["image", "rm", "-f", image]);
    }
  },
);
