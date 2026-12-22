import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";

const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    runtime: z.literal("camofox"),
    version: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
    provenance: z.string().regex(/^[A-Za-z0-9._:+@/-]{1,256}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    python: z.string().regex(/^[A-Za-z0-9._+-]{1,128}$/),
  })
  .strict();
type Manifest = z.infer<typeof manifestSchema>;
const CAMOUFOX_DISTRIBUTION = "camoufox";

const runtimeRoot = (home: string) => path.join(path.resolve(home), "runtime");
const finalRoot = (home: string) => path.join(runtimeRoot(home), "camofox");
const stagingRoot = (home: string) =>
  path.join(runtimeRoot(home), ".camofox-installing");

async function hash(file: string) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function probePython(command: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, ["--version"], {
      shell: false,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error("python runtime is unavailable")),
    );
  }).catch(() => {
    throw new Error("python runtime is unavailable");
  });
}

async function run(command: string, args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let diagnostic = "";
    const capture = (chunk: Buffer | string) => {
      diagnostic = `${diagnostic}${chunk.toString()}`.slice(-4096);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `managed Camoufox installation command failed (exit ${code ?? "unknown"})${diagnostic.trim() ? `: ${diagnostic.trim()}` : ""}`,
            ),
          ),
    );
  });
}

async function runOutput(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output = `${output}${chunk}`.slice(0, 1024);
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error("managed Camoufox inspection command failed")),
    );
  });
}

async function installedVersion(python: string) {
  return runOutput(python, [
    "-c",
    `import importlib.metadata; print(importlib.metadata.version(${JSON.stringify(CAMOUFOX_DISTRIBUTION)}))`,
  ]);
}

async function probeRuntime(python: string, workerPath: string) {
  const { CamofoxBridgeTransport } = await import("./camoufox-bridge.js");
  const probe = await CamofoxBridgeTransport.open({
    command: python,
    workerPath,
    attemptId: "runtime-health-probe",
    timeoutMs: 30_000,
  });
  await probe.close();
}

export async function installCamofoxRuntime(
  home: string,
  options: Readonly<{
    version: string;
    sourceWorker: string;
    python: string;
    provision?: boolean;
  }>,
) {
  const root = runtimeRoot(home);
  const staging = stagingRoot(home);
  const target = finalRoot(home);
  await rm(staging, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  try {
    await access(options.sourceWorker);
    await probePython(options.python);
    await mkdir(staging, { mode: 0o700 });
    const workerPath = path.join(staging, "camoufox_worker.py");
    await copyFile(options.sourceWorker, workerPath);
    await chmod(workerPath, 0o600);
    if (options.provision) {
      const environment = path.join(staging, "venv");
      await run(options.python, ["-m", "venv", environment]);
      const environmentPython = path.join(environment, "bin", "python");
      await run(environmentPython, [
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        `camoufox==${options.version}`,
      ]);
      await run(environmentPython, ["-m", "camoufox", "fetch"]);
      try {
        const actualVersion = await installedVersion(environmentPython);
        if (actualVersion !== options.version)
          throw new Error("installed version does not match requested version");
        await probeRuntime(environmentPython, workerPath);
      } catch {
        throw new Error("managed Camoufox runtime probe failed");
      }
    }
    const manifest = manifestSchema.parse({
      schemaVersion: 1,
      runtime: "camofox",
      version: options.version,
      provenance: `pypi:${CAMOUFOX_DISTRIBUTION}@${options.version}`,
      sha256: await hash(workerPath),
      python: path.basename(options.python),
    });
    await writeFile(
      path.join(staging, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    await chmod(target, 0o700);
    return {
      available: true as const,
      manifest,
      workerPath: path.join(target, "camoufox_worker.py"),
      pythonPath: options.provision
        ? path.join(target, "venv", "bin", "python")
        : options.python,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function camofoxRuntimeDoctor(home: string) {
  const root = finalRoot(home);
  let manifest: Manifest;
  try {
    manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8")),
    );
  } catch (error) {
    try {
      await access(root);
    } catch {
      return {
        available: false as const,
        detail: "managed Camoufox runtime is not installed",
      };
    }
    return {
      available: false as const,
      detail: `managed Camoufox manifest is invalid: ${error instanceof Error ? error.name : "unknown error"}`,
    };
  }
  const worker = path.join(root, "camoufox_worker.py");
  let checksumVerified = false;
  try {
    checksumVerified = (await hash(worker)) === manifest.sha256;
  } catch {
    return {
      available: false as const,
      detail: "managed Camoufox worker is missing",
    };
  }
  if (!checksumVerified)
    return {
      available: false as const,
      detail: "managed Camoufox worker checksum mismatch",
    };
  const python = path.join(root, "venv", "bin", "python");
  try {
    await access(python);
  } catch {
    return {
      available: false as const,
      detail: "managed Camoufox environment is missing",
    };
  }
  try {
    const actualVersion = await installedVersion(python);
    const actualProvenance = `pypi:${CAMOUFOX_DISTRIBUTION}@${actualVersion}`;
    if (
      actualVersion !== manifest.version ||
      actualProvenance !== manifest.provenance
    )
      return {
        available: false as const,
        detail:
          "installed version or provenance does not match managed manifest",
      };
    await probeRuntime(python, worker);
  } catch {
    return {
      available: false as const,
      detail: "managed Camoufox runtime launch probe failed",
    };
  }
  return {
    available: true as const,
    version: manifest.version,
    provenance: manifest.provenance,
    checksumVerified,
    launchVerified: true as const,
  };
}

export async function removeCamofoxRuntime(home: string) {
  await rm(finalRoot(home), { recursive: true, force: true });
  await rm(stagingRoot(home), { recursive: true, force: true });
}

export async function managedCamofoxRuntimeDoctor(home: string) {
  const report = await camofoxRuntimeDoctor(home);
  return report.available
    ? {
        ready: true as const,
        detail: "managed Camoufox runtime launch verified",
      }
    : { ready: false as const, detail: report.detail };
}

export function managedCamofoxRuntimePaths(home: string) {
  const root = finalRoot(home);
  return {
    command: path.join(root, "venv", "bin", "python"),
    workerPath: path.join(root, "camoufox_worker.py"),
  };
}
