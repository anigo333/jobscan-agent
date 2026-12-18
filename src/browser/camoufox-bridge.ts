import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { BrowserTransport, PageSnapshot } from "./runtime.js";
import {
  pageControlObservationSchema,
  pageObservationSchema,
  screenshotCaptureSchema,
  stableLocatorSchema,
  uploadedFileReadbackSchema,
  type PageControlObservation,
  type PageObservation,
  type ScreenshotCapture,
  type StableLocator,
  type UploadedFileReadback,
} from "./transport-protocol.js";

const responseSchema = z
  .object({
    id: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.string().min(1), message: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();
const openResultSchema = z.object({ available: z.literal(true) }).strict();
const emptyResultSchema = z.object({}).strict();
const readResultSchema = z.object({ value: z.string().nullable() }).strict();
const snapshotResultSchema = z
  .object({
    snapshot: z
      .object({
        url: z.string().min(1).max(2048),
        title: z.string().max(512),
        text: z.string().max(20_000),
        controls: z
          .array(
            z
              .object({ selector: z.string().min(1), value: z.string() })
              .strict(),
          )
          .max(1000),
      })
      .strict(),
  })
  .strict();
const controlsResultSchema = z.object({ controls: z.unknown() }).strict();
const observationResultSchema = z.object({ observation: z.unknown() }).strict();
const screenshotResultSchema = z
  .object({ name: z.string(), bytesBase64: z.string() })
  .strict();
const uploadResultSchema = z.object({ file: z.unknown().nullable() }).strict();
const challengeResultSchema = z.object({ solved: z.boolean() }).strict();

type BridgeOptions = Readonly<{
  command: string;
  workerPath: string;
  attemptId: string;
  timeoutMs: number;
  onSpawn?: (argv: string[]) => void;
}>;

type Pending = {
  op: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

function redactText(value: string) {
  return value
    .replace(
      /(?:token|secret|password|cookie|authorization)\s*[=:]\s*\S+/gi,
      "$1=[REDACTED]",
    )
    .replace(/(?:path|file)\s*[=:]\s*\S+/gi, "$1=[REDACTED]")
    .slice(0, 1000);
}

export class CamofoxBridgeError extends Error {}

export class CamofoxBridgeTransport implements BrowserTransport {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, Pending>();
  #sequence = 0;
  #closed = false;
  #stderr = "";

  private constructor(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ) {
    this.#child = child;
    this.#timeoutMs = timeoutMs;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = redactText(`${this.#stderr}${chunk}`);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.#receive(line));
    child.once("exit", (code, signal) => {
      if (this.#closed) return;
      this.#fail(
        new CamofoxBridgeError(
          `Camoufox worker exited ${code ?? signal ?? "without status"}${this.#stderr ? `: ${this.#stderr}` : ""}`,
        ),
      );
    });
    child.once("error", (error) =>
      this.#fail(
        new CamofoxBridgeError(
          `Camoufox worker spawn failed: ${error.message}`,
        ),
      ),
    );
  }

  static async open(options: BridgeOptions) {
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1)
      throw new TypeError("timeoutMs must be a positive integer");
    const argv = [options.command, options.workerPath];
    options.onSpawn?.(argv);
    const child = spawn(options.command, [options.workerPath], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    const bridge = new CamofoxBridgeTransport(child, options.timeoutMs);
    try {
      openResultSchema.parse(
        await bridge.#request("open", { attemptId: options.attemptId }),
      );
      return bridge;
    } catch (error) {
      await bridge.#terminate();
      throw error;
    }
  }

  get pid() {
    return this.#child.pid;
  }

  #receive(line: string) {
    let response: z.infer<typeof responseSchema>;
    try {
      response = responseSchema.parse(JSON.parse(line));
    } catch {
      this.#fail(
        new CamofoxBridgeError(
          "Camoufox worker emitted malformed JSON response",
        ),
      );
      return;
    }
    const pending = this.#pending.get(response.id);
    if (!pending) {
      this.#fail(
        new CamofoxBridgeError(
          "Camoufox worker returned an unknown request id",
        ),
      );
      return;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(response.id);
    if (!response.ok) {
      pending.reject(
        new CamofoxBridgeError(
          `Camoufox ${pending.op} failed: ${redactText(response.error?.message ?? "unknown error")}`,
        ),
      );
      return;
    }
    if (response.error !== undefined) {
      pending.reject(
        new CamofoxBridgeError("Camoufox success response contained an error"),
      );
      return;
    }
    pending.resolve(response.result);
  }

  #fail(error: Error) {
    if (!this.#closed) this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#child.kill("SIGKILL");
  }

  #request(
    op: string,
    payload: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (this.#closed)
      return Promise.reject(
        new CamofoxBridgeError("Camoufox bridge is closed"),
      );
    const id = `${process.pid}-${++this.#sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        const error = new CamofoxBridgeError(`Camoufox ${op} timed out`);
        reject(error);
        this.#fail(error);
      }, this.#timeoutMs);
      this.#pending.set(id, { op, resolve, reject, timer });
      this.#child.stdin.write(
        `${JSON.stringify({ id, op, ...payload })}\n`,
        (error) => {
          if (error)
            this.#fail(new CamofoxBridgeError("Camoufox worker stdin failed"));
        },
      );
    });
  }

  async #empty(op: string, payload: Record<string, unknown> = {}) {
    emptyResultSchema.parse(await this.#request(op, payload));
  }

  async navigate(url: string) {
    await this.#empty("navigate", { url });
  }
  async waitFor(selector: string) {
    await this.#empty("wait", { selector });
  }
  async fill(selector: string, value: string) {
    await this.#empty("fill", { selector, value });
  }
  async select(selector: string, value: string) {
    await this.#empty("select", { selector, value });
  }
  async selectListboxOption(selector: string, label: string) {
    await this.#empty("select_listbox_option", { selector, label });
  }
  async check(selector: string, checked: boolean) {
    await this.#empty("check", { selector, checked });
  }
  async read(selector: string) {
    return readResultSchema.parse(await this.#request("read", { selector }))
      .value;
  }
  async upload(selector: string, filePath: string) {
    await this.#empty("upload", { selector, filePath });
  }
  async click(selector: string) {
    await this.#empty("click", { selector });
  }
  async snapshot(): Promise<PageSnapshot> {
    return snapshotResultSchema.parse(await this.#request("snapshot")).snapshot;
  }
  async discoverControls(): Promise<readonly PageControlObservation[]> {
    const result = controlsResultSchema.parse(await this.#request("discover"));
    return pageControlObservationSchema.array().parse(result.controls);
  }
  async observePage(): Promise<PageObservation> {
    const result = observationResultSchema.parse(
      await this.#request("observe"),
    );
    return pageObservationSchema.parse(result.observation);
  }
  async captureScreenshot(name: string): Promise<ScreenshotCapture> {
    const result = screenshotResultSchema.parse(
      await this.#request("screenshot", { name }),
    );
    return screenshotCaptureSchema.parse({
      name: result.name,
      bytes: Buffer.from(result.bytesBase64, "base64"),
    });
  }
  async readUploadedFile(
    locator: StableLocator,
  ): Promise<UploadedFileReadback | null> {
    const result = uploadResultSchema.parse(
      await this.#request("read_upload", {
        locator: stableLocatorSchema.parse(locator),
      }),
    );
    return result.file === null
      ? null
      : uploadedFileReadbackSchema.parse(result.file);
  }
  async solveChallenge() {
    return challengeResultSchema.parse(await this.#request("challenge_state"))
      .solved;
  }
  async cancel() {
    if (this.#closed) return;
    await this.#empty("cancel").catch(() => undefined);
    await this.#terminate();
  }
  async close() {
    if (this.#closed) return;
    await this.#empty("close").catch(() => undefined);
    await this.#terminate();
  }
  async #terminate() {
    if (this.#closed && this.#child.exitCode !== null) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CamofoxBridgeError("Camoufox bridge closed"));
    }
    this.#pending.clear();
    this.#child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (this.#child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        this.#child.kill("SIGKILL");
        resolve();
      }, 100);
      this.#child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
