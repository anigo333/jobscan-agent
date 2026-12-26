import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import * as YAML from "yaml";

test("public quickstart is executable without Hermes and keeps applications disabled", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-public-quickstart-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const python = path.join(bin, "python3");
  await writeFile(
    python,
    `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  mkdir -p "$3/bin"
  cp "$0" "$3/bin/python"
  exit 0
fi
if [ "$1" = "-m" ]; then exit 0; fi
if [ "$1" = "-c" ]; then printf '0.5.11\\n'; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
  case "$line" in
    *'"op":"open"'*) printf '{"id":"%s","ok":true,"result":{"available":true}}\\n' "$id" ;;
    *'"op":"close"'*) printf '{"id":"%s","ok":true,"result":{}}\\n' "$id"; exit 0 ;;
  esac
done
`,
    { mode: 0o700 },
  );
  const readme = await readFile("README.md", "utf8");
  const quickstart = [
    "jobscan setup --non-interactive",
    "jobscan doctor --evaluation",
    "jobscan scan",
    "jobscan apply --dry-run",
  ];
  let position = -1;
  for (const command of quickstart) {
    const next = readme.indexOf(command, position + 1);
    assert.ok(next > position, `README quickstart must include ${command} in order`);
    position = next;
  }

  const env = {
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: process.cwd(),
      encoding: "utf8",
      env,
    });
  for (const args of [
    ["setup", "--non-interactive"],
    ["doctor", "--evaluation"],
    ["scan"],
    ["apply", "--dry-run"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  }

  const config = YAML.parse(
    await readFile(path.join(home, ".jobscan", "config.yaml"), "utf8"),
  );
  assert.equal(config.application.enabled, false);
  assert.equal(config.integrations.hermes.enabled, false);
});

test("evaluation doctor cannot waive readiness outside a local disabled evaluation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-evaluation-doctor-"));
  const initialized = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, "init"],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(initialized.status, 0, initialized.stderr);
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.application.enabled = true;
  await writeFile(configPath, YAML.stringify(config), { mode: 0o600 });

  const checked = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, "doctor", "--evaluation"],
    { cwd: process.cwd(), encoding: "utf8" },
  );

  assert.equal(checked.status, 1, checked.stdout);
  assert.match(checked.stdout, /evaluation doctor requires applications to remain disabled/);

  config.application.enabled = false;
  config.sources = [{ provider: "greenhouse", key: "synthetic" }];
  await writeFile(configPath, YAML.stringify(config), { mode: 0o600 });
  const sourced = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, "doctor", "--evaluation"],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(sourced.status, 1, sourced.stdout);
  assert.match(sourced.stdout, /evaluation doctor requires sources to remain unconfigured/);
});