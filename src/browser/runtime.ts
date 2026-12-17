import { access } from "node:fs/promises";
import type { AttemptContext } from "../agent/runtime.js";
import type {
  PageControlObservation,
  PageObservation,
  ScreenshotCapture,
  StableLocator,
  UploadedFileReadback,
} from "./transport-protocol.js";

export type BrowserSession = Readonly<{
  attemptId: string;
  backend: string;
}>;

export type PageControl = Readonly<{
  selector: string;
  value: string;
}>;

export type PageSnapshot = Readonly<{
  url: string;
  title: string;
  text: string;
  controls: readonly PageControl[];
}>;

export type BrowserAction =
  | Readonly<{ type: "navigate"; url: string }>
  | Readonly<{
      type: "fill";
      selector: string;
      value: string;
      identity?: boolean;
      waitFor?: string;
    }>
  | Readonly<{ type: "read"; selector: string }>
  | Readonly<{ type: "upload"; selector: string; path: string }>
  | Readonly<{ type: "click"; selector: string }>
  | Readonly<{ type: "challenge"; text: string }>;

export type BrowserResult = Readonly<{
  ok: boolean;
  observed?: string | null;
  status?: "automation_blocked";
  challenge?: ChallengeKind;
  attempts?: number;
}>;

export type ChallengeKind =
  "captcha" | "authentication" | "legal_control" | "unknown";
export type ChallengeClassification = Readonly<{
  kind: ChallengeKind;
  supported: boolean;
}>;

export function classifyChallenge(text: string): ChallengeClassification {
  const normalized = text.toLowerCase();
  if (/captcha|recaptcha|hcaptcha/.test(normalized))
    return { kind: "captcha", supported: true };
  if (/mfa|passkey|one[- ]time|password|log[ -]?in/.test(normalized))
    return { kind: "authentication", supported: false };
  if (/signature|attestation|legal|certif/.test(normalized))
    return { kind: "legal_control", supported: false };
  return { kind: "unknown", supported: false };
}

export interface BrowserTransport {
  navigate(url: string): Promise<void>;
  waitFor(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  read(selector: string): Promise<string | null>;
  upload(selector: string, filePath: string): Promise<void>;
  click?(selector: string): Promise<void>;
  snapshot(): Promise<PageSnapshot>;
  discoverControls?(): Promise<readonly PageControlObservation[]>;
  observePage?(): Promise<PageObservation>;
  captureScreenshot?(name: string): Promise<ScreenshotCapture>;
  readUploadedFile?(
    locator: StableLocator,
  ): Promise<UploadedFileReadback | null>;
  solveChallenge(): Promise<boolean>;
  close(): Promise<void>;
}

export type BrowserTransportFactory = (
  context: AttemptContext,
) => Promise<BrowserTransport>;

export class BrowserWorker {
  readonly #backend: string;
  readonly #openTransport: BrowserTransportFactory;
  readonly #maxChallengeAttempts: number;
  #transport?: BrowserTransport;
  #session?: BrowserSession;

  constructor(options: {
    backend: string;
    openTransport: BrowserTransportFactory;
    maxChallengeAttempts: number;
  }) {
    if (
      !Number.isInteger(options.maxChallengeAttempts) ||
      options.maxChallengeAttempts < 0
    )
      throw new TypeError(
        "maxChallengeAttempts must be a non-negative integer",
      );
    this.#backend = options.backend;
    this.#openTransport = options.openTransport;
    this.#maxChallengeAttempts = options.maxChallengeAttempts;
  }

  async openAttempt(context: AttemptContext): Promise<BrowserSession> {
    if (this.#transport) throw new Error("browser attempt is already open");
    this.#transport = await this.#openTransport(context);
    this.#session = Object.freeze({
      attemptId: context.attemptId,
      backend: this.#backend,
    });
    return this.#session;
  }

  #active(): BrowserTransport {
    if (!this.#transport || !this.#session)
      throw new Error("browser attempt is not open");
    return this.#transport;
  }

  async execute(action: BrowserAction): Promise<BrowserResult> {
    const transport = this.#active();
    switch (action.type) {
      case "navigate":
        await transport.navigate(action.url);
        return { ok: true };
      case "fill": {
        if (action.waitFor) await transport.waitFor(action.waitFor);
        await transport.fill(action.selector, action.value);
        const observed = await transport.read(action.selector);
        if (observed !== action.value)
          throw new Error(`field readback mismatch for ${action.selector}`);
        return { ok: true, observed };
      }
      case "read":
        return { ok: true, observed: await transport.read(action.selector) };
      case "upload":
        await access(action.path);
        await transport.upload(action.selector, action.path);
        return { ok: true };
      case "click":
        if (!transport.click)
          throw new Error("browser backend does not support click");
        await transport.click(action.selector);
        return { ok: true };
      case "challenge": {
        const challenge = classifyChallenge(action.text);
        if (!challenge.supported)
          return {
            ok: false,
            status: "automation_blocked",
            challenge: challenge.kind,
            attempts: 0,
          };
        for (
          let attempts = 1;
          attempts <= this.#maxChallengeAttempts;
          attempts += 1
        ) {
          if (await transport.solveChallenge())
            return { ok: true, challenge: challenge.kind, attempts };
        }
        return {
          ok: false,
          status: "automation_blocked",
          challenge: challenge.kind,
          attempts: this.#maxChallengeAttempts,
        };
      }
    }
  }

  async snapshot(): Promise<PageSnapshot> {
    return this.#active().snapshot();
  }

  async discoverControls(): Promise<readonly PageControlObservation[]> {
    const transport = this.#active();
    if (!transport.discoverControls)
      throw new Error("browser backend does not support control discovery");
    return transport.discoverControls();
  }

  async observePage(): Promise<PageObservation> {
    const transport = this.#active();
    if (!transport.observePage)
      throw new Error("browser backend does not support page observation");
    return transport.observePage();
  }

  async captureScreenshot(name: string): Promise<ScreenshotCapture> {
    const transport = this.#active();
    if (!transport.captureScreenshot)
      throw new Error("browser backend does not support screenshots");
    return transport.captureScreenshot(name);
  }

  async readUploadedFile(
    locator: StableLocator,
  ): Promise<UploadedFileReadback | null> {
    const transport = this.#active();
    if (!transport.readUploadedFile)
      throw new Error(
        "browser backend does not support uploaded-file readback",
      );
    return transport.readUploadedFile(locator);
  }

  async close(): Promise<void> {
    const transport = this.#transport;
    this.#transport = undefined;
    this.#session = undefined;
    if (transport) await transport.close();
  }
}
