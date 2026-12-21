import {
  chmod,
  lstat,
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { diagnosticJson } from "../browser/transport-protocol.js";

const segment = z
  .string()
  .regex(/^[A-Za-z0-9._:-]+$/)
  .refine((value) => value !== "." && value !== "..");

const bindingSchema = z
  .object({
    profileId: segment,
    profileSlug: segment,
    profileVersion: z.number().int().positive(),
    jobId: segment,
    jobContentHash: segment,
    evaluationId: z.number().int().positive(),
    attemptId: segment,
    leaseId: segment,
  })
  .strict();

const jsonArtifactSchema = z.enum([
  "job.json",
  "evaluation.json",
  "answers.json",
  "audit.json",
  "receipt.json",
]);

export type AttemptArtifactBinding = z.infer<typeof bindingSchema>;
export type AttemptJsonArtifact = z.infer<typeof jsonArtifactSchema>;

async function privateDirectory(directory: string) {
  try {
    const existing = await lstat(directory);
    if (existing.isSymbolicLink())
      throw new Error(`artifact path contains symlink: ${directory}`);
    if (!existing.isDirectory())
      throw new Error(`artifact path is not a directory: ${directory}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(directory, { mode: 0o700 });
  }
  if (process.platform !== "win32") await chmod(directory, 0o700);
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class AttemptArtifactStore {
  private constructor(
    readonly directory: string,
    readonly binding: AttemptArtifactBinding,
  ) {}

  static async open(jobscanHome: string, rawBinding: AttemptArtifactBinding) {
    let binding: AttemptArtifactBinding;
    try {
      binding = bindingSchema.parse(rawBinding);
    } catch (error) {
      const field =
        rawBinding.jobId !== segment.safeParse(rawBinding.jobId).data
          ? "job id"
          : "attempt id";
      throw new Error(`invalid ${field}`, { cause: error });
    }

    await privateDirectory(jobscanHome);
    const root = await realpath(jobscanHome);
    const applications = path.join(root, "applications");
    const jobDirectory = path.join(applications, binding.jobId);
    const directory = path.join(jobDirectory, binding.attemptId);
    for (const candidate of [applications, jobDirectory, directory])
      await privateDirectory(candidate);

    const resolved = await realpath(directory);
    const expectedPrefix = `${path.join(root, "applications")}${path.sep}`;
    if (!resolved.startsWith(expectedPrefix))
      throw new Error(
        "artifact path escapes JOBSCAN_HOME applications directory",
      );
    const bindingPath = path.join(resolved, ".attempt-binding.json");
    try {
      await writeFile(bindingPath, `${JSON.stringify(binding)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      await syncDirectory(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let existing: AttemptArtifactBinding;
      try {
        existing = bindingSchema.parse(
          JSON.parse(await readFile(bindingPath, "utf8")),
        );
      } catch (cause) {
        throw new Error("attempt artifact binding is invalid", { cause });
      }
      if (JSON.stringify(existing) !== JSON.stringify(binding))
        throw new Error("attempt artifact binding mismatch");
    }
    return new AttemptArtifactStore(resolved, binding);
  }

  async #write(relativePath: string, bytes: Buffer): Promise<string> {
    const destination = path.join(this.directory, relativePath);
    const parent = path.dirname(destination);
    const relative = path.relative(this.directory, destination);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("artifact path escapes attempt directory");
    await privateDirectory(parent);
    const parentReal = await realpath(parent);
    const attemptPrefix = `${this.directory}${path.sep}`;
    if (parentReal !== this.directory && !parentReal.startsWith(attemptPrefix))
      throw new Error(
        "artifact path escapes attempt directory through symlink",
      );

    const temporary = path.join(
      parent,
      `.${path.basename(destination)}.${process.pid}.${Date.now()}.tmp`,
    );
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== "win32") await chmod(temporary, 0o600);
    try {
      await link(temporary, destination);
      await syncDirectory(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(`immutable artifact already exists: ${relativePath}`, {
          cause: error,
        });
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    return destination;
  }

  async writeJson(name: AttemptJsonArtifact, value: unknown): Promise<string> {
    const artifact = jsonArtifactSchema.parse(name);
    const document = { schemaVersion: 1, binding: this.binding, data: value };
    return this.#write(
      artifact,
      Buffer.from(`${JSON.stringify(document, null, 2)}\n`),
    );
  }

  async writeAudit(events: readonly unknown[]): Promise<string> {
    const document = {
      schemaVersion: 1,
      binding: this.binding,
      events,
    };
    return this.#write(
      "audit.json",
      Buffer.from(`${diagnosticJson(document)}\n`),
    );
  }

  async writeAuditBytes(bytes: Buffer): Promise<string> {
    return this.#write("audit.json", bytes);
  }

  async writeResume(bytes: Buffer): Promise<string> {
    return this.#write("resume.pdf", bytes);
  }

  async writeScreenshot(name: string, bytes: Buffer): Promise<string> {
    if (!/^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)$/i.test(name))
      throw new Error("invalid screenshot name");
    return this.#write(path.join("screenshots", name), bytes);
  }

  async writeReview(value: unknown): Promise<string> {
    return this.#write(
      "pre-submit-review.json",
      Buffer.from(`${JSON.stringify(value, null, 2)}\n`),
    );
  }
}
