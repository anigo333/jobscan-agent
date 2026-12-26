import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { AtsAdapter, NormalizedControl } from "../src/application/adapters/types.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import {
  executeGroundedFields,
  type ExecutableFieldPlan,
  type FormExecutionTransport,
} from "../src/application/forms/form-executor.js";
import { discoverNormalizedControls } from "../src/application/forms/discovery.js";
import { normalizeGenericControls } from "../src/browser/controls.js";
import { createPlaywrightTransport } from "../src/browser/playwright-transport.js";
import type { PageSnapshot } from "../src/browser/runtime.js";
import type { PageControlObservation } from "../src/browser/transport-protocol.js";

const locator = (value: string) => ({ strategy: "id" as const, value });

function observed(
  id: string,
  label: string,
  kind: PageControlObservation["kind"],
  overrides: Partial<PageControlObservation> = {},
): PageControlObservation {
  return {
    kind,
    locator: locator(id),
    label,
    required: true,
    visible: true,
    disabled: false,
    ...overrides,
  };
}

function normalized(raw: PageControlObservation[]): NormalizedControl[] {
  return [...normalizeGenericControls(raw)];
}

function plan(
  control: NormalizedControl,
  value: unknown,
  authorityKey = `application.${control.locator.value}`,
): ExecutableFieldPlan {
  return {
    control,
    authorityKey,
    ruleId: `synthetic-${control.locator.value}`,
    resolution: {
      status: "resolved",
      answer: {
        kind: "fact",
        key: authorityKey,
        value,
        provenance: "synthetic-profile-v1",
      },
    },
  };
}

class SyntheticTransport implements FormExecutionTransport {
  controls: PageControlObservation[];
  readonly actions: string[] = [];
  readonly committed = new Map<string, string>();
  mismatch = false;
  afterAction?: (transport: SyntheticTransport) => void;

  constructor(controls: PageControlObservation[]) {
    this.controls = structuredClone(controls);
  }

  async navigate() {}
  async waitFor() {}
  async upload() {}
  async solveChallenge() { return false; }
  async close() {}
  async snapshot(): Promise<PageSnapshot> {
    return { url: "https://ats.example.test/apply", title: "Synthetic", text: "", controls: [] };
  }
  async discoverControls() { return structuredClone(this.controls); }

  #bySelector(selector: string) {
    const id = /^\[id=(.*)\]$/.exec(selector)?.[1];
    const decoded = id === undefined ? undefined : JSON.parse(id) as string;
    return this.controls.find((control) =>
      (control.locator.strategy === "id" && control.locator.value === decoded)
      || (control.locator.strategy === "css" && control.locator.value === selector));
  }

  async fill(selector: string, value: string) {
    this.actions.push(`fill:${selector}`);
    const control = this.#bySelector(selector);
    if (!control) throw new Error("synthetic stale selector");
    this.committed.set(control.locator.value, value);
    this.afterAction?.(this);
  }

  async select(selector: string, value: string) {
    this.actions.push(`select:${selector}`);
    const control = this.#bySelector(selector);
    if (!control) throw new Error("synthetic stale selector");
    control.options = control.options?.map((option) => ({ ...option, selected: option.id === value }));
    this.committed.set(control.locator.value, value);
    this.afterAction?.(this);
  }

  async selectListboxOption(selector: string, label: string) {
    this.actions.push(`select-listbox:${selector}`);
    const control = this.#bySelector(selector);
    if (!control) throw new Error("synthetic stale selector");
    control.options = control.options?.map((option) => ({ ...option, selected: option.label === label }));
    this.committed.set(control.locator.value, label);
    this.afterAction?.(this);
  }

  async check(selector: string, checked: boolean) {
    this.actions.push(`check:${selector}:${checked}`);
    const control = this.#bySelector(selector);
    if (!control) throw new Error("synthetic stale selector");
    control.checked = checked;
    if (checked && control.kind === "radio" && control.groupName)
      for (const candidate of this.controls)
        if (candidate !== control && candidate.kind === "radio" && candidate.groupName === control.groupName)
          candidate.checked = false;
    this.afterAction?.(this);
  }

  async click(selector: string) { this.actions.push(`click:${selector}`); }

  async read(selector: string) {
    const control = this.#bySelector(selector);
    if (!control) throw new Error("synthetic stale selector");
    if (control.kind === "radio" || control.kind === "checkbox-group")
      return String(control.checked ?? false);
    if (this.mismatch) return "synthetic-wrong-committed-value";
    return this.committed.get(control.locator.value) ?? null;
  }
}

const providerNeutralAdapter: AtsAdapter = {
  ...greenhouseAdapter,
  id: "synthetic",
  async normalizeControls(controls) { return controls; },
};

async function execute(raw: PageControlObservation[], values: unknown[], options: { transport?: SyntheticTransport; signal?: AbortSignal } = {}) {
  const transport = options.transport ?? new SyntheticTransport(raw);
  const controls = normalized(raw);
  const result = await executeGroundedFields({
    transport,
    adapter: providerNeutralAdapter,
    fields: controls.map((control, index) => plan(control, values[index])),
    signal: options.signal,
  });
  return { result, transport };
}

for (const [kind, label, value] of [
  ["text", "Full name", "Synthetic Person"],
  ["textarea", "Leadership evidence", "Synthetic evidence"],
] as const) {
  test(`${kind} values are committed and reread`, async () => {
    const { result } = await execute([observed(kind, label, kind)], [value]);
    assert.equal(result.status, "executed", JSON.stringify(result));
    assert.equal(result.audit[0]?.result, "committed");
  });
}

test("phone mechanics preserve a grounded zero value", async () => {
  const raw = observed("phone", "Phone", "text", { inputType: "tel" });
  const control = { ...normalized([raw])[0]!, semantic: "phone" as const };
  const transport = new SyntheticTransport([raw]);
  const result = await executeGroundedFields({ transport, adapter: providerNeutralAdapter, fields: [plan(control, 0)] });
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.deepEqual(transport.actions, ['fill:[id="phone"]']);
});

test("native select commits the exact grounded option", async () => {
  const raw = observed("country", "Country", "select", {
    options: [{ id: "us", label: "United States", selected: false }, { id: "ca", label: "Canada", selected: false }],
  });
  const { result, transport } = await execute([raw], ["Canada"]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.deepEqual(transport.actions, ['select:[id="country"]']);
});

test("provider-normalized React-like select commits its grounded option", async () => {
  const raw = observed("location", "Location", "select", {
    widget: "react-select",
    options: [{ id: "sea", label: "Seattle", selected: false }, { id: "pdx", label: "Portland", selected: false }],
  });
  const { result } = await execute([raw], ["sea"]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.equal(result.audit[0]?.action, "select-option");
});

test("autocomplete commits only a grounded discovered option", async () => {
  const raw = observed("city", "City", "text", {
    widget: "react-select",
    options: [{ id: "sea", label: "Seattle", selected: false }, { id: "pdx", label: "Portland", selected: false }],
  });
  const { result } = await execute([raw], ["Seattle"]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.equal(result.audit[0]?.action, "autocomplete-option");
});

test("radio commits and rereads the exact grounded option", async () => {
  const raw = [
    observed("no", "No", "radio", { groupName: "sponsor", groupLabel: "Sponsorship", checked: false }),
    observed("yes", "Yes", "radio", { groupName: "sponsor", groupLabel: "Sponsorship", checked: false }),
  ];
  const { result, transport } = await execute(raw, [false]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.deepEqual(transport.actions, ['check:[id="no"]:true']);
});

test("individual checkbox commits and rereads false rather than dropping it", async () => {
  const raw = observed("updates", "Email updates", "checkbox-group", { checked: true });
  const { result, transport } = await execute([raw], [false]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.deepEqual(transport.actions, ['check:[id="updates"]:false']);
});

test("grouped checkboxes commit and reread every grounded membership", async () => {
  const raw = [
    observed("weekday", "Weekday", "checkbox-group", { groupName: "schedule", groupLabel: "Schedule", checked: false }),
    observed("weekend", "Weekend", "checkbox-group", { groupName: "schedule", groupLabel: "Schedule", checked: true }),
  ];
  const { result } = await execute(raw, [["Weekday"]]);
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.equal(result.audit[0]?.result, "committed");
});

test("rerendered controls are rediscovered before committed readback", async () => {
  const raw = observed("old-name", "Full name", "text");
  const transport = new SyntheticTransport([raw]);
  transport.afterAction = (current) => {
    const committed = current.committed.get("old-name");
    if (committed !== undefined) current.committed.set("new-name", committed);
    current.controls = [observed("new-name", "Full name", "text")];
    current.afterAction = undefined;
  };
  const { result } = await execute([raw], ["Synthetic Person"], { transport });
  assert.equal(result.status, "executed", JSON.stringify(result));
  assert.equal(result.audit[0]?.locatorIdentity, "id:new-name");
});

test("a later reactive mutation cannot invalidate an earlier required field", async () => {
  const raw = [observed("first", "First", "text"), observed("second", "Second", "text")];
  const transport = new SyntheticTransport(raw);
  transport.afterAction = (current) => {
    if (current.committed.has("second")) {
      current.committed.set("first", "");
      current.afterAction = undefined;
    }
  };
  const { result } = await execute(raw, ["one", "two"], { transport });
  assert.equal(result.status, "blocked", JSON.stringify(result));
  if (result.status === "blocked") {
    assert.equal(result.code, "readback_mismatch");
    assert.equal(result.answerKey, "application.first");
  }
});

for (const [name, code] of [["disabled controls", "disabled_control"], ["stale locators", "stale_locator"], ["ambiguous rediscovery", "ambiguous_rediscovery"]] as const) {
  test(`${name} fail closed with typed non-success`, async () => {
    const raw = observed("name", "Full name", "text");
    const transport = new SyntheticTransport([raw]);
    if (code === "disabled_control") transport.controls[0]!.disabled = true;
    else transport.afterAction = (current) => {
      if (code === "stale_locator") current.controls.splice(0);
      else {
        current.controls[0]!.locator = locator("changed");
        current.controls.push(observed("duplicate", "Full name", "text"));
      }
      current.afterAction = undefined;
    };
    const { result } = await execute([raw], ["Synthetic Person"], { transport });
    assert.equal(result.status, "blocked");
    if (result.status === "blocked") assert.equal(result.code, code);
  });
}

test("unsupported required controls fail closed", async () => {
  const raw = observed("resume", "Resume", "file");
  const { result, transport } = await execute([raw], ["/private/resume.pdf"]);
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.code, "unsupported_required_control");
  assert.deepEqual(transport.actions, []);
});

test("committed readback mismatch fails the whole execution", async () => {
  const raw = observed("name", "Full name", "text");
  const transport = new SyntheticTransport([raw]);
  transport.mismatch = true;
  const { result } = await execute([raw], ["Synthetic Person"], { transport });
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.code, "readback_mismatch");
});

test("audit and failures redact raw values while retaining authority identities", async () => {
  const sentinel = "RAW-SENSITIVE-VALUE-MUST-NOT-ESCAPE";
  const raw = observed("name", "Full name", "text");
  const transport = new SyntheticTransport([raw]);
  const control = normalized([raw])[0]!;
  const result = await executeGroundedFields({
    transport,
    adapter: providerNeutralAdapter,
    fields: [{ ...plan(control, sentinel, "identity.full_name"), evidenceIds: ["evidence-synthetic-1"] }],
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(sentinel), false);
  assert.equal(result.status, "executed");
  if (result.status === "executed") assert.equal(result.audit[0]?.valueDigest, createHash("sha256").update(JSON.stringify(sentinel)).digest("hex"));
  assert.match(serialized, /identity\.full_name/);
  assert.match(serialized, /synthetic-profile-v1/);
  assert.match(serialized, /evidence-synthetic-1/);
});

test("abort prevents later field actions", async () => {
  const raw = [observed("first", "First", "text"), observed("second", "Second", "text")];
  const transport = new SyntheticTransport(raw);
  const controller = new AbortController();
  transport.afterAction = () => controller.abort();
  const { result } = await execute(raw, ["one", "two"], { transport, signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(transport.actions, ['fill:[id="first"]']);
});

test("one failed field cannot produce a successful execution or later actions", async () => {
  const raw = [observed("first", "First", "text"), observed("second", "Second", "text")];
  const transport = new SyntheticTransport(raw);
  transport.mismatch = true;
  const { result } = await execute(raw, ["one", "two"], { transport });
  assert.equal(result.status, "blocked");
  assert.deepEqual(transport.actions, ['fill:[id="first"]']);
});

async function reactFixture(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><form>
      <div class="field react-select" data-widget="react-select"><label for="location">Location</label><input id="location" role="combobox" aria-controls="location-options" required></div>
      <div id="location-options" role="listbox"><div role="option">Seattle</div>${request.url === "/ambiguous" ? '<div role="option">Seattle</div>' : ""}<div role="option">Portland</div></div>
      <script>
        for (const option of document.querySelectorAll('[role=option]')) option.addEventListener('click', () => {
          document.querySelector('#location').value = option.textContent;
          for (const candidate of document.querySelectorAll('[role=option]')) candidate.setAttribute('aria-selected', String(candidate === option));
        });
      </script>
    </form>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

test("production Playwright grounds and commits React listbox options", async () => {
  const fixture = await reactFixture();
  let transport: Awaited<ReturnType<typeof createPlaywrightTransport>> | undefined;
  try {
    transport = await createPlaywrightTransport({ headless: true });
    await transport.navigate(fixture.origin);
    const [control] = await discoverNormalizedControls(transport, providerNeutralAdapter);
    assert.ok(control);
    const result = await executeGroundedFields({ transport, adapter: providerNeutralAdapter, fields: [plan(control, "Seattle")] });
    assert.equal(result.status, "executed", JSON.stringify(result));
    assert.equal(result.audit[0]?.action, "autocomplete-option");
    assert.equal(await transport.read('[id="location"]'), "Seattle");

    await transport.navigate(fixture.origin);
    const [unknownControl] = await discoverNormalizedControls(transport, providerNeutralAdapter);
    assert.ok(unknownControl);
    const unknown = await executeGroundedFields({ transport, adapter: providerNeutralAdapter, fields: [plan(unknownControl, "Unknown")] });
    assert.equal(unknown.status, "blocked", JSON.stringify(unknown));
    if (unknown.status === "blocked") assert.equal(unknown.code, "ungrounded_option");
    assert.equal(await transport.read('[id="location"]'), "");

    await transport.navigate(`${fixture.origin}/ambiguous`);
    const [ambiguousControl] = await discoverNormalizedControls(transport, providerNeutralAdapter);
    assert.ok(ambiguousControl);
    const ambiguous = await executeGroundedFields({ transport, adapter: providerNeutralAdapter, fields: [plan(ambiguousControl, "Seattle")] });
    assert.equal(ambiguous.status, "blocked", JSON.stringify(ambiguous));
    if (ambiguous.status === "blocked") assert.equal(ambiguous.code, "ungrounded_option");
  } finally {
    await transport?.close().catch(() => undefined);
    await new Promise<void>((resolve, reject) => fixture.server.close((error) => error ? reject(error) : resolve()));
  }
});
