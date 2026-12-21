import type { AttemptContext } from "../agent/runtime.js";
import type { BrowserTransport } from "./runtime.js";

export type BrowserDiagnostic = Readonly<{
  ready: boolean;
  detail: string;
}>;

export type BrowserCapabilities = Readonly<{
  autonomousChallengeHandling: boolean;
  reactiveControls: boolean;
  fileUploads: boolean;
  snapshots: boolean;
}>;

export interface BrowserBackend {
  readonly name: string;
  readonly capabilities: BrowserCapabilities;
  diagnose(): Promise<BrowserDiagnostic>;
  open(context: AttemptContext): Promise<BrowserTransport>;
}

type DiagnosticProbe = () => Promise<BrowserDiagnostic>;

export class CamofoxBackend implements BrowserBackend {
  readonly name = "camofox";
  readonly capabilities: BrowserCapabilities = Object.freeze({
    autonomousChallengeHandling: true,
    reactiveControls: true,
    fileUploads: true,
    snapshots: true,
  });
  readonly #diagnostic?: DiagnosticProbe;
  readonly #openTransport: (
    context: AttemptContext,
  ) => Promise<BrowserTransport>;
  readonly #issuedTransports = new WeakSet<BrowserTransport>();

  constructor(options: {
    diagnostic?: DiagnosticProbe;
    openTransport: (context: AttemptContext) => Promise<BrowserTransport>;
  }) {
    this.#diagnostic = options.diagnostic;
    this.#openTransport = options.openTransport;
  }

  async diagnose(): Promise<BrowserDiagnostic> {
    return this.#diagnostic
      ? this.#diagnostic()
      : {
          ready: false,
          detail: "Camofox diagnostic was not configured or run",
        };
  }

  async open(context: AttemptContext): Promise<BrowserTransport> {
    const transport = await this.#openTransport(context);
    if (this.#issuedTransports.has(transport))
      throw new Error("browser transport was reused across attempts");
    this.#issuedTransports.add(transport);
    return transport;
  }
}

export type PlaywrightLaunchOptions = Readonly<{
  headless: boolean;
  sandbox: true;
  isolatedContext: true;
}>;

export class PlaywrightBackend implements BrowserBackend {
  readonly name = "playwright";
  readonly capabilities: BrowserCapabilities = Object.freeze({
    autonomousChallengeHandling: false,
    reactiveControls: true,
    fileUploads: true,
    snapshots: true,
  });
  readonly #diagnostic?: DiagnosticProbe;
  readonly #launch: (
    options: PlaywrightLaunchOptions,
    context: AttemptContext,
  ) => Promise<BrowserTransport>;
  readonly #headless: boolean;
  readonly #issuedTransports = new WeakSet<BrowserTransport>();

  constructor(options: {
    diagnostic?: DiagnosticProbe;
    launch: (
      options: PlaywrightLaunchOptions,
      context: AttemptContext,
    ) => Promise<BrowserTransport>;
    headless: boolean;
  }) {
    this.#diagnostic = options.diagnostic;
    this.#launch = options.launch;
    this.#headless = options.headless;
  }

  async diagnose(): Promise<BrowserDiagnostic> {
    return this.#diagnostic
      ? this.#diagnostic()
      : {
          ready: false,
          detail: "Playwright diagnostic was not configured or run",
        };
  }

  async open(context: AttemptContext): Promise<BrowserTransport> {
    const transport = await this.#launch(
      { headless: this.#headless, sandbox: true, isolatedContext: true },
      context,
    );
    if (this.#issuedTransports.has(transport))
      throw new Error("browser transport was reused across attempts");
    this.#issuedTransports.add(transport);
    return transport;
  }
}

export async function diagnoseBrowserBackends(
  backends: readonly BrowserBackend[],
): Promise<Record<string, BrowserDiagnostic>> {
  const diagnostics = await Promise.all(
    backends.map(async (backend) => {
      try {
        const diagnostic = await backend.diagnose();
        return [
          backend.name,
          {
            ready: diagnostic.ready === true,
            detail:
              diagnostic.ready === true
                ? "browser diagnostic ready"
                : "browser diagnostic unavailable",
          },
        ] as const;
      } catch {
        return [
          backend.name,
          { ready: false, detail: "browser diagnostic unavailable" },
        ] as const;
      }
    }),
  );
  return Object.fromEntries(diagnostics);
}

export async function selectBrowserBackend(
  camofox: CamofoxBackend,
  playwright: PlaywrightBackend,
): Promise<BrowserBackend> {
  const camofoxDiagnostic = await camofox.diagnose();
  if (camofoxDiagnostic.ready) return camofox;
  const playwrightDiagnostic = await playwright.diagnose();
  if (playwrightDiagnostic.ready) return playwright;
  throw new Error(
    `No browser backend is ready: camofox (${camofoxDiagnostic.detail}); playwright (${playwrightDiagnostic.detail})`,
  );
}
