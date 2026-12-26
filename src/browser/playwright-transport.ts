import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type Frame,
  type Locator,
  type Page,
} from "playwright";
import type { BrowserDiagnostic } from "./backends.js";
import type { BrowserTransport, PageSnapshot } from "./runtime.js";
import {
  sanitizeDiagnosticUrl,
  type PageControlObservation,
  type PageObservation,
  type ScreenshotCapture,
  type StableLocator,
  type UploadedFileReadback,
} from "./transport-protocol.js";

export type PlaywrightTransport = Omit<BrowserTransport, "waitFor"> &
  Readonly<{
    select(selector: string, value: string): Promise<void>;
    selectListboxOption(selector: string, label: string): Promise<void>;
    check(selector: string, checked: boolean): Promise<void>;
    waitFor(selector: string, signal?: AbortSignal): Promise<void>;
  }>;

type Options = Readonly<{ headless: boolean; executablePath?: string }>;
type InstallOptions = Readonly<{
  install?: () => Promise<void>;
  diagnose?: () => Promise<BrowserDiagnostic>;
}>;

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/executable|browser.*not found|doesn't exist/i.test(message))
    return "Playwright Chromium browser executable is missing; run `jobscan browser install playwright`";
  return "Playwright Chromium launch failed";
}

export async function installPlaywrightChromium(options: InstallOptions = {}) {
  const packageRoot = dirname(fileURLToPath(import.meta.resolve("playwright")));
  const install =
    options.install ??
    (() =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [join(packageRoot, "cli.js"), "install", "chromium"],
          { shell: false, stdio: "inherit" },
        );
        child.once("error", reject);
        child.once("exit", (code) =>
          code === 0
            ? resolve()
            : reject(new Error("Playwright Chromium installation failed")),
        );
      }));
  await install();
  const diagnostic = await (options.diagnose ?? diagnosePlaywright)();
  return {
    installed: true as const,
    backend: "playwright" as const,
    diagnostic,
  };
}

export async function diagnosePlaywright(
  options: Partial<Options> = {},
): Promise<BrowserDiagnostic> {
  if (options.executablePath) {
    try {
      await access(options.executablePath);
    } catch {
      return {
        ready: false,
        detail: "Playwright browser executable is missing",
      };
    }
  }
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      chromiumSandbox: true,
      headless: options.headless ?? true,
      executablePath: options.executablePath,
    });
    return {
      ready: true,
      detail: "Playwright Chromium launched with sandbox enabled",
    };
  } catch (error) {
    return { ready: false, detail: safeError(error) };
  } finally {
    await browser?.close();
  }
}

function locatorFor(page: Page, selector: string): Locator {
  const separator = " >> ";
  const position = selector.indexOf(separator);
  if (position < 0) return page.locator(selector);
  return page
    .frameLocator(selector.slice(0, position))
    .locator(selector.slice(position + separator.length));
}

function attributeSelector(name: string, value: string) {
  return `[${name}=${JSON.stringify(value)}]`;
}

function locatorFromStable(page: Page, locator: StableLocator): Locator {
  const scope = locator.frame ? page.frameLocator(locator.frame) : page;
  switch (locator.strategy) {
    case "test-id":
      return scope.getByTestId(locator.value);
    case "id":
      return scope.locator(attributeSelector("id", locator.value));
    case "name":
      return scope.locator(attributeSelector("name", locator.value));
    case "aria":
      return scope.getByLabel(locator.value);
    case "role": {
      const [role, name] = locator.value.split(":", 2);
      return scope.getByRole(role as never, name ? { name } : undefined);
    }
    case "css":
      return scope.locator(locator.value);
  }
}

async function frameSelector(frame: Frame): Promise<string | undefined> {
  if (frame === frame.page().mainFrame()) return undefined;
  const element = await frame.frameElement();
  const id = await element.getAttribute("id");
  if (id) return `iframe${attributeSelector("id", id)}`;
  const name = await element.getAttribute("name");
  if (name) return `iframe${attributeSelector("name", name)}`;
  throw new Error("embedded application frame requires stable id or name");
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  close: () => Promise<void>,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return close().then(() =>
      Promise.reject(new Error("browser operation aborted")),
    );
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    const abort = () => {
      aborted = true;
      void close().finally(() =>
        reject(new Error("browser operation aborted")),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, (error) => {
        if (!aborted) reject(error);
      })
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function createPlaywrightTransport(
  options: Options,
): Promise<PlaywrightTransport> {
  const browser = await chromium.launch({
    chromiumSandbox: true,
    headless: options.headless,
    executablePath: options.executablePath,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  const network: PageObservation["network"] = [];
  const screenshots: string[] = [];
  let closed = false;
  page.on("response", (response) => {
    if (network.length >= 50) return;
    const request = response.request();
    network.push({
      method: request.method(),
      redactedUrl: sanitizeDiagnosticUrl(response.url()),
      status: response.status(),
    });
  });
  const active = () => {
    if (closed) throw new Error("Playwright transport is closed");
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  };
  return {
    async navigate(url) {
      active();
      await page.goto(url, { waitUntil: "domcontentloaded" });
    },
    async waitFor(selector: string, signal?: AbortSignal) {
      active();
      await raceAbort(
        locatorFor(page, selector).waitFor({ state: "attached" }),
        signal,
        close,
      );
    },
    async fill(selector, value) {
      active();
      await locatorFor(page, selector).fill(value);
    },
    async select(selector, value) {
      active();
      await locatorFor(page, selector).selectOption(value);
    },
    async selectListboxOption(selector, label) {
      active();
      const input = locatorFor(page, selector);
      const controls = await input.getAttribute("aria-controls");
      if (!controls) throw new Error("listbox control has no aria-controls");
      const options = page
        .locator(attributeSelector("id", controls))
        .getByRole("option", { name: label, exact: true });
      if ((await options.count()) !== 1)
        throw new Error("listbox option is missing or ambiguous");
      await options.click();
    },
    async check(selector, checked) {
      active();
      const locator = locatorFor(page, selector);
      if (checked) await locator.check();
      else await locator.uncheck();
    },
    async read(selector) {
      active();
      const locator = locatorFor(page, selector);
      const type = await locator.getAttribute("type");
      if (type === "checkbox" || type === "radio")
        return String(await locator.isChecked());
      const tag = await locator.evaluate((element) =>
        element.tagName.toLowerCase(),
      );
      if (["input", "textarea", "select"].includes(tag))
        return locator.inputValue();
      return locator.textContent();
    },
    async upload(selector, filePath) {
      active();
      await access(filePath);
      await locatorFor(page, selector).setInputFiles(filePath);
    },
    async click(selector) {
      active();
      await locatorFor(page, selector).click();
    },
    async snapshot(): Promise<PageSnapshot> {
      active();
      const controls = await page
        .locator("input,textarea,select,button")
        .evaluateAll((elements) =>
          elements.map((element) => ({
            selector: element.id
              ? `#${element.id}`
              : element.getAttribute("name")
                ? `[name=${JSON.stringify(element.getAttribute("name"))}]`
                : element.tagName.toLowerCase(),
            value:
              element instanceof HTMLInputElement &&
              ["checkbox", "radio"].includes(element.type)
                ? String(element.checked)
                : "value" in element
                  ? String(element.value)
                  : (element.textContent ?? ""),
          })),
        );
      return {
        url: page.url(),
        title: await page.title(),
        text: (await page.locator("body").innerText()).slice(0, 20_000),
        controls,
      };
    },
    async discoverControls(): Promise<readonly PageControlObservation[]> {
      active();
      const observations: PageControlObservation[] = [];
      for (const frame of page.frames()) {
        const frameId = await frameSelector(frame);
        const frameObservations = await frame
          .locator("input,textarea,select,button")
          .evaluateAll((elements) =>
            elements.map((element, index) => {
              const input = element as HTMLInputElement;
              const type = input.type?.toLowerCase();
              const kind =
                element.tagName === "TEXTAREA"
                  ? "textarea"
                  : element.tagName === "SELECT"
                    ? "select"
                    : type === "radio"
                      ? "radio"
                      : type === "checkbox"
                        ? "checkbox-group"
                        : type === "file"
                          ? "file"
                          : type === "hidden"
                            ? "hidden"
                            : type === "submit" || element.tagName === "BUTTON"
                              ? "submit"
                              : "text";
              const id = element.id;
              const name = element.getAttribute("name");
              const aria = element.getAttribute("aria-label");
              const placeholder =
                element.getAttribute("placeholder") ?? undefined;
              const associated = id
                ? document.querySelector(`label[for=${JSON.stringify(id)}]`)
                : undefined;
              const wrapper = element.closest("label,.field");
              const fallbackLabel =
                wrapper?.querySelector("label")?.textContent?.trim() ||
                wrapper?.textContent?.trim() ||
                placeholder ||
                element.textContent?.trim() ||
                null;
              const label =
                aria ?? associated?.textContent?.trim() ?? fallbackLabel;
              const fieldset = element.closest("fieldset");
              const groupLabel = fieldset
                ?.querySelector("legend")
                ?.textContent?.trim();
              return {
                kind,
                locator:
                  name &&
                  (type === "radio" || type === "checkbox") &&
                  input.value
                    ? {
                        strategy: "css",
                        value: `[name=${JSON.stringify(name)}][value=${JSON.stringify(input.value)}]`,
                      }
                    : id
                      ? { strategy: "id", value: id }
                      : name
                        ? { strategy: "name", value: name }
                        : aria
                          ? { strategy: "aria", value: aria }
                          : {
                              strategy: "css",
                              value: `${element.tagName.toLowerCase()}:nth-of-type(${index + 1})`,
                            },
                label,
                required: Boolean(input.required),
                visible: Boolean(element.getClientRects().length),
                disabled: Boolean(input.disabled),
                ...(type ? { inputType: type } : {}),
                ...(name && (type === "radio" || type === "checkbox")
                  ? { groupName: name }
                  : {}),
                ...(groupLabel ? { groupLabel } : {}),
                ...(placeholder ? { placeholder } : {}),
                ...(element.closest(
                  '[data-widget="react-select"],.react-select',
                )
                  ? { widget: "react-select" }
                  : { widget: "native" }),
                ...(type === "radio" || type === "checkbox"
                  ? { checked: input.checked }
                  : {}),
                ...(element instanceof HTMLSelectElement
                  ? {
                      options: [...element.options].map((option) => ({
                        id: option.value || option.text,
                        label: option.text,
                        selected: option.selected,
                      })),
                    }
                  : element.closest(
                        '[data-widget="react-select"],.react-select',
                      ) && input.getAttribute("aria-controls")
                    ? {
                        options: [
                          ...(document
                            .getElementById(
                              input.getAttribute("aria-controls")!,
                            )
                            ?.querySelectorAll('[role="option"]') ?? []),
                        ]
                          .slice(0, 200)
                          .map((option) => ({
                            id: option.textContent?.trim() || "",
                            label: option.textContent?.trim() || "",
                            selected:
                              option.getAttribute("aria-selected") === "true",
                          }))
                          .filter((option) => option.id),
                      }
                    : {}),
              } as PageControlObservation;
            }),
          );
        observations.push(
          ...frameObservations.map((observation) => ({
            ...observation,
            locator: frameId
              ? { ...observation.locator, frame: frameId }
              : observation.locator,
          })),
        );
      }
      return observations;
    },
    async observePage(): Promise<PageObservation> {
      active();
      const validationErrors: string[] = [];
      const uploadedFiles: PageObservation["uploadedFiles"] = [];
      const confirmationSignals: string[] = [];
      let formPresent = false;
      let submitControlPresent = false;
      let target: PageObservation["target"];
      for (const frame of page.frames()) {
        validationErrors.push(
          ...(await frame
            .locator(
              ':invalid,[role="alert"],[aria-live="assertive"],[data-validation-error]',
            )
            .evaluateAll((elements) =>
              elements
                .map(
                  (element) =>
                    (element as HTMLInputElement).validationMessage ||
                    element.textContent?.trim() ||
                    "",
                )
                .filter(Boolean),
            )),
        );
        uploadedFiles.push(
          ...(await frame
            .locator('input[type="file"]')
            .evaluateAll((elements) =>
              elements.flatMap((element) => {
                const input = element as HTMLInputElement;
                return [...(input.files ?? [])].map((file) => ({
                  locatorId: input.id ? `id:${input.id}` : `name:${input.name}`,
                  name: file.name,
                  size: file.size,
                }));
              }),
            )),
        );
        formPresent ||= (await frame.locator("form").count()) > 0;
        submitControlPresent ||=
          (await frame
            .locator('button[type="submit"],input[type="submit"]')
            .count()) > 0;
        const observed = await frame.evaluate(() => {
          const text = document.body?.innerText.slice(0, 20_000) ?? "";
          const requisition =
            document.querySelector<HTMLElement>("[data-requisition-id]")
              ?.dataset.requisitionId ??
            document
              .querySelector("[data-requisition],.requisition-id")
              ?.textContent?.trim() ??
            null;
          const company =
            document.querySelector<HTMLMetaElement>(
              'meta[property="og:site_name"]',
            )?.content ||
            document
              .querySelector("[data-company],.company-name")
              ?.textContent?.trim() ||
            null;
          const title =
            document.querySelector<HTMLMetaElement>('meta[property="og:title"]')
              ?.content ||
            document
              .querySelector("h1,[data-job-title]")
              ?.textContent?.trim() ||
            null;
          const url = new URL(location.href);
          const providerJobId =
            url.searchParams.get("job_id") ??
            url.pathname.match(/\/jobs\/([^/?#]+)/)?.[1] ??
            null;
          const confirmation = text.match(
            /(?:thank you for applying|application (?:was )?submitted|application received)[^\n]*/i,
          )?.[0];
          return {
            confirmation,
            target:
              company && title && requisition
                ? {
                    company,
                    title,
                    requisition,
                    providerJobId,
                    active: !/closed|archived|no longer available/i.test(text),
                  }
                : undefined,
          };
        });
        if (observed.confirmation)
          confirmationSignals.push(observed.confirmation.slice(0, 2000));
        if (observed.target && !target)
          target = {
            ...observed.target,
            surfaceKind:
              frame === page.mainFrame()
                ? "direct"
                : page.url() === frame.url()
                  ? "embedded"
                  : "branded-wrapper",
          };
      }
      const frameUrls = page
        .frames()
        .map((frame) => frame.url())
        .filter((url) => url && url !== page.url())
        .map(sanitizeDiagnosticUrl);
      const providerMarkers = await page.evaluate(() => {
        const markers: string[] = [];
        if (document.querySelector("form#application"))
          markers.push("form#application");
        const generator = document
          .querySelector('meta[name="generator"]')
          ?.getAttribute("content");
        if (generator) markers.push(`meta:${generator}`);
        if (
          document.querySelector(
            '[data-ats="greenhouse"],script[src*="greenhouse"]',
          )
        )
          markers.push("dom:greenhouse");
        return markers;
      });
      return {
        url: sanitizeDiagnosticUrl(page.url()),
        title: await page.title(),
        redactedText: "[REDACTED]",
        confirmationSignals,
        formPresent,
        submitControlPresent,
        validationErrors,
        network: [...network],
        screenshots: [...screenshots],
        uploadedFiles,
        frameUrls,
        providerMarkers,
        target,
      };
    },
    async captureScreenshot(name): Promise<ScreenshotCapture> {
      active();
      const bytes = await page.screenshot({
        type:
          name.toLowerCase().endsWith(".jpg") ||
          name.toLowerCase().endsWith(".jpeg")
            ? "jpeg"
            : "png",
      });
      screenshots.push(name);
      return { name, bytes };
    },
    async readUploadedFile(locator): Promise<UploadedFileReadback | null> {
      active();
      return locatorFromStable(page, locator).evaluate(async (element) => {
        const selected = (element as HTMLInputElement).files?.[0];
        if (!selected) return null;
        const digest = await crypto.subtle.digest(
          "SHA-256",
          await selected.arrayBuffer(),
        );
        return {
          name: selected.name,
          size: selected.size,
          sha256: Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        };
      });
    },
    async solveChallenge() {
      return false;
    },
    close,
  };
}
