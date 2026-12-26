import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type {
  AtsAdapter,
  NormalizedControl,
} from "../src/application/adapters/types.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import type {
  ExecutableFieldPlan,
  FormExecutionResult,
} from "../src/application/forms/form-executor.js";
import { executeGroundedFields } from "../src/application/forms/form-executor.js";
import { validateApplicationForm } from "../src/application/forms/validation.js";
import { normalizeGenericControls } from "../src/browser/controls.js";
import { createPlaywrightTransport } from "../src/browser/playwright-transport.js";
import type { BrowserTransport, PageSnapshot } from "../src/browser/runtime.js";
import type {
  PageControlObservation,
  PageObservation,
} from "../src/browser/transport-protocol.js";

const locator = (value: string) => ({ strategy: "id" as const, value });
function observed(
  id: string,
  label: string | null,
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
function field(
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
const providerNeutralAdapter: AtsAdapter = {
  ...greenhouseAdapter,
  id: "synthetic",
  async normalizeControls(controls) {
    return controls.map((control) => ({
      ...control,
      ...(/privacy/i.test(control.label ?? "")
        ? { semantic: "privacy" as const }
        : {}),
      ...(/terms|legal/i.test(control.label ?? "")
        ? { semantic: "consent" as const }
        : {}),
      ...(control.locator.value === "captcha"
        ? { semantic: "captcha" as const }
        : {}),
    }));
  },
};

class ValidationTransport implements BrowserTransport {
  controls: PageControlObservation[];
  values = new Map<string, string>();
  actions: string[] = [];
  validationErrors: string[] = [];
  afterDiscover?: () => void;
  afterObserve?: () => void;
  rejectDiscoveryAfterAbort = false;
  rejectObservationAfterAbort = false;
  constructor(controls: PageControlObservation[]) {
    this.controls = structuredClone(controls);
  }
  async navigate() {}
  async waitFor() {}
  async upload() {}
  async solveChallenge() {
    return false;
  }
  async close() {}
  async snapshot(): Promise<PageSnapshot> {
    return {
      url: "https://ats.example.test/apply",
      title: "Synthetic",
      text: "",
      controls: [],
    };
  }
  async discoverControls() {
    const result = structuredClone(this.controls);
    this.afterDiscover?.();
    if (this.rejectDiscoveryAfterAbort)
      throw new Error("synthetic aborted discovery");
    return result;
  }
  async observePage(): Promise<PageObservation> {
    const result = {
      url: "https://ats.example.test/apply",
      title: "Synthetic",
      redactedText: "[REDACTED]",
      formPresent: true,
      submitControlPresent: true,
      validationErrors: [...this.validationErrors],
      network: [],
      screenshots: [],
      uploadedFiles: [],
    };
    this.afterObserve?.();
    if (this.rejectObservationAfterAbort)
      throw new Error("synthetic aborted observation");
    return result;
  }
  #id(selector: string) {
    const raw = /^\[id=(.*)\]$/.exec(selector)?.[1];
    return raw === undefined ? undefined : (JSON.parse(raw) as string);
  }
  async fill(selector: string, value: string) {
    this.actions.push(`fill:${selector}`);
    this.values.set(this.#id(selector)!, value);
  }
  async select(selector: string, value: string) {
    this.actions.push(`select:${selector}`);
    const control = this.controls.find(
      ({ locator }) => locator.value === this.#id(selector),
    );
    if (!control) throw new Error("stale");
    control.options = control.options?.map((option) => ({
      ...option,
      selected: option.id === value,
    }));
  }
  async check(selector: string, checked: boolean) {
    this.actions.push(`check:${selector}:${checked}`);
    const id = this.#id(selector);
    const control = this.controls.find(({ locator }) => locator.value === id);
    if (!control) throw new Error("stale");
    control.checked = checked;
  }
  async read(selector: string) {
    this.actions.push(`read:${selector}`);
    return this.values.get(this.#id(selector)!) ?? null;
  }
}

async function executed(
  transport: ValidationTransport,
  fields: readonly ExecutableFieldPlan[],
): Promise<Extract<FormExecutionResult, { status: "executed" }>> {
  const result = await executeGroundedFields({
    transport,
    adapter: providerNeutralAdapter,
    fields,
  });
  assert.equal(result.status, "executed", JSON.stringify(result));
  return result as Extract<FormExecutionResult, { status: "executed" }>;
}
async function setup(
  raw: PageControlObservation[],
  values: unknown[],
  keys?: string[],
) {
  const transport = new ValidationTransport(raw);
  const controls = normalized(raw);
  const fields = controls.map((control, index) =>
    field(control, values[index], keys?.[index]),
  );
  const committedFields = await executed(transport, fields);
  return { transport, fields, committedFields };
}
async function validate(
  state: Awaited<ReturnType<typeof setup>>,
  extra: Partial<Parameters<typeof validateApplicationForm>[0]> = {},
) {
  return validateApplicationForm({
    transport: state.transport,
    adapter: providerNeutralAdapter,
    fields: state.fields,
    committedFields: state.committedFields,
    ...extra,
  });
}

test("required checkbox group is satisfied by group membership rather than every or last checkbox", async () => {
  const raw = [
    observed("weekday", "Weekday", "checkbox-group", {
      groupName: "availability",
      groupLabel: "Availability",
      checked: false,
    }),
    observed("weekend", "Weekend", "checkbox-group", {
      groupName: "availability",
      groupLabel: "Availability",
      checked: false,
      required: false,
    }),
  ];
  const state = await setup(raw, [["Weekday"]]);
  const result = await validate(state);
  assert.equal(result.status, "validated", JSON.stringify(result));
});

test("empty required checkbox group fails closed", async () => {
  const raw = [
    observed("weekday", "Weekday", "checkbox-group", {
      groupName: "availability",
      groupLabel: "Availability",
      checked: false,
    }),
  ];
  const state = await setup(raw, [[]]);
  const result = await validate(state);
  assert.deepEqual(result, {
    status: "blocked",
    code: "required_unresolved",
    controlIdentity: "id:weekday",
    repairAttempts: 0,
  });
});

test("privacy select and each communication channel are checked against their own policy", async () => {
  const raw = [
    observed("privacy", "Privacy notice", "select", {
      options: [
        { id: "accept", label: "Accept", selected: false },
        { id: "decline", label: "Decline", selected: false },
      ],
    }),
    observed("email", "Receive recruiting email updates", "checkbox-group", {
      checked: false,
      required: false,
    }),
    observed("sms", "Receive recruiting SMS updates", "checkbox-group", {
      checked: false,
      required: false,
    }),
  ];
  const keys = [
    "application.privacy_consent",
    "application.communication.email_opt_in",
    "application.communication.sms_opt_in",
  ];
  const state = await setup(raw, ["accept", true, false], keys);
  const ok = await validate(state);
  assert.equal(ok.status, "validated", JSON.stringify(ok));
  state.transport.controls[1]!.checked = false;
  state.transport.controls[2]!.checked = true;
  const drift = await validate(state);
  assert.equal(drift.status, "blocked");
  if (drift.status === "blocked") assert.equal(drift.code, "policy_mismatch");
});

test("unchecked legal acknowledgement is not repaired or ignored", async () => {
  const raw = observed("terms", "I agree to the terms", "checkbox-group", {
    checked: false,
  });
  const state = await setup([raw], [true], ["application.terms_consent"]);
  state.transport.controls[0]!.checked = false;
  let repairs = 0;
  const result = await validate(state, {
    repair: async () => {
      repairs += 1;
      return { committedFields: state.committedFields };
    },
  });
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.code, "policy_mismatch");
  assert.equal(repairs, 0);
});

test("unknown visible required control fails without exposing its label", async () => {
  const state = await setup(
    [observed("name", "Name", "text")],
    ["Synthetic Person"],
  );
  state.transport.controls.push(
    observed("secret", "RAW-SENSITIVE-LABEL", "text"),
  );
  const result = await validate(state);
  assert.deepEqual(result, {
    status: "blocked",
    code: "unknown_required",
    controlIdentity: "id:secret",
    repairAttempts: 0,
  });
  assert.equal(JSON.stringify(result).includes("RAW-SENSITIVE"), false);
});

test("required resume upload is validated by committed upload authority, not field mapping", async () => {
  const state = await setup([], []);
  state.transport.controls.push(
    observed("resume", "Resume", "file", { inputType: "file" }),
  );
  const committedUploads = {
    status: "uploaded" as const,
    audit: [
      {
        role: "resume" as const,
        artifactHash: "synthetic-hash",
        uploadedName: "resume.pdf",
        uploadedSize: 1,
      },
    ],
    async revalidate() {
      return this;
    },
  };
  const adapter: AtsAdapter = {
    ...providerNeutralAdapter,
    async normalizeControls(controls) {
      return controls.map((control) => ({
        ...control,
        semantic: "resume" as const,
      }));
    },
  };
  const result = await validateApplicationForm({
    transport: state.transport,
    adapter,
    fields: state.fields,
    committedFields: state.committedFields,
    committedUploads,
  });
  assert.equal(result.status, "validated", JSON.stringify(result));
});

test("required resume upload without committed upload authority still fails closed", async () => {
  const state = await setup([], []);
  state.transport.controls.push(
    observed("resume", "Resume", "file", { inputType: "file" }),
  );
  const adapter: AtsAdapter = {
    ...providerNeutralAdapter,
    async normalizeControls(controls) {
      return controls.map((control) => ({
        ...control,
        semantic: "resume" as const,
      }));
    },
  };
  const result = await validateApplicationForm({
    transport: state.transport,
    adapter,
    fields: state.fields,
    committedFields: state.committedFields,
  });
  assert.deepEqual(result, {
    status: "blocked",
    code: "unknown_required",
    controlIdentity: "id:resume",
    repairAttempts: 0,
  });
});

test("genuinely non-applicable hidden input is ignored but hidden required, legal, and challenge controls block", async () => {
  const state = await setup(
    [observed("name", "Name", "text")],
    ["Synthetic Person"],
  );
  state.transport.controls.push(
    observed("csrf", null, "hidden", { required: false, visible: false }),
  );
  assert.equal((await validate(state)).status, "validated");
  for (const [control, code] of [
    [
      observed("required-hidden", null, "hidden", {
        required: true,
        visible: false,
      }),
      "hidden_required",
    ],
    [
      observed("legal-hidden", "Legal attestation", "hidden", {
        required: false,
        visible: false,
      }),
      "hidden_legal",
    ],
    [
      observed("captcha", null, "hidden", { required: false, visible: false }),
      "challenge_present",
    ],
  ] as const) {
    state.transport.controls = [
      ...state.transport.controls.filter(
        ({ locator }) => locator.value === "name" || locator.value === "csrf",
      ),
      control,
    ];
    const result = await validate(state);
    assert.equal(result.status, "blocked");
    if (result.status === "blocked") assert.equal(result.code, code);
  }
});

test("native and custom validation messages fail closed without retaining message text", async () => {
  const state = await setup(
    [observed("name", "Name", "text")],
    ["Synthetic Person"],
  );
  for (const message of [
    "Please fill out this field.",
    "RAW-CUSTOM-REACT-ERROR",
  ]) {
    state.transport.validationErrors = [message];
    const result = await validate(state);
    assert.equal(result.status, "blocked");
    if (result.status === "blocked")
      assert.equal(result.code, "page_validation_error");
    assert.equal(JSON.stringify(result).includes(message), false);
  }
});

test("disabled, stale, and ambiguous planned controls fail closed", async () => {
  for (const expected of [
    "disabled_control",
    "stale_locator",
    "ambiguous_rediscovery",
  ] as const) {
    const state = await setup(
      [observed("name", "Name", "text")],
      ["Synthetic Person"],
    );
    if (expected === "disabled_control")
      state.transport.controls[0]!.disabled = true;
    else if (expected === "stale_locator") state.transport.controls = [];
    else
      state.transport.controls = [
        observed("new-a", "Name", "text"),
        observed("new-b", "Name", "text"),
      ];
    const result = await validate(state);
    assert.equal(result.status, "blocked");
    if (result.status === "blocked") assert.equal(result.code, expected);
  }
});

test("one bounded repair restores reactive text/select/radio/checkbox state then final whole-plan validation runs", async () => {
  const raw = [
    observed("name", "Name", "text"),
    observed("privacy", "Privacy", "select", {
      options: [{ id: "accept", label: "Accept", selected: false }],
    }),
    observed("email", "Email updates", "checkbox-group", {
      checked: false,
      required: false,
    }),
    observed("no", "No", "radio", {
      groupName: "sponsor",
      groupLabel: "Sponsorship",
      checked: false,
    }),
  ];
  const state = await setup(
    raw,
    ["Synthetic Person", "accept", true, false],
    [
      "identity.name",
      "application.privacy_consent",
      "application.communication.email_opt_in",
      "application.sponsorship",
    ],
  );
  state.transport.values.set("name", "");
  let repairs = 0;
  const result = await validate(state, {
    repair: async () => {
      repairs += 1;
      const committedFields = await executed(state.transport, state.fields);
      state.transport.validationErrors = ["reset after repair"];
      return { committedFields };
    },
  });
  assert.equal(repairs, 1, JSON.stringify(result));
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") {
    assert.equal(result.code, "page_validation_error");
    assert.equal(result.repairAttempts, 1);
  }
});

test("file reset can use the same single repair budget and a second reset blocks", async () => {
  const state = await setup(
    [observed("name", "Name", "text")],
    ["Synthetic Person"],
  );
  let uploadChecks = 0;
  const committedUploads = {
    status: "uploaded" as const,
    audit: [],
    async revalidate() {
      uploadChecks += 1;
      return uploadChecks <= 2
        ? {
            status: "blocked" as const,
            code: "missing_readback" as const,
            audit: [],
            role: "resume" as const,
          }
        : this;
    },
  };
  let repairs = 0;
  const result = await validate(state, {
    committedUploads,
    repair: async () => {
      repairs += 1;
      return { committedFields: state.committedFields, committedUploads };
    },
  });
  assert.equal(repairs, 1);
  assert.equal(result.status, "blocked");
  if (result.status === "blocked")
    assert.equal(result.code, "committed_state_reset");
});

test("CAPTCHA and unsupported controls never consume the repair budget", async () => {
  for (const control of [
    observed("captcha", null, "hidden", { visible: false, required: false }),
    observed("mystery", "Mystery", "submit", { required: true }),
  ]) {
    const state = await setup(
      [observed("name", "Name", "text")],
      ["Synthetic Person"],
    );
    state.transport.controls.push(control);
    let repairs = 0;
    const result = await validate(state, {
      repair: async () => {
        repairs += 1;
        return { committedFields: state.committedFields };
      },
    });
    assert.equal(result.status, "blocked");
    assert.equal(repairs, 0);
  }
});

test("abort before and after each awaited validation boundary is terminal and stops later observations", async () => {
  for (const boundary of [
    "discover",
    "field-readback",
    "page-observation",
  ] as const) {
    const state = await setup(
      [observed("name", "Name", "text")],
      ["Synthetic Person"],
    );
    const controller = new AbortController();
    let observations = 0;
    const originalObserve = state.transport.observePage.bind(state.transport);
    state.transport.observePage = async () => {
      observations += 1;
      const value = await originalObserve();
      if (boundary === "page-observation") controller.abort();
      return value;
    };
    if (boundary === "discover")
      state.transport.afterDiscover = () => controller.abort();
    if (boundary === "field-readback") {
      const original = state.committedFields.revalidate;
      state.committedFields.revalidate = async () => {
        const value = await original();
        controller.abort();
        return value;
      };
    }
    const result = await validate(state, { signal: controller.signal });
    assert.equal(result.status, "cancelled");
    if (boundary !== "page-observation") assert.equal(observations, 0);
  }
});

test("abort immediately after discovery prevents committed-state readback", async () => {
  const transport = new ValidationTransport([]);
  const controller = new AbortController();
  transport.afterDiscover = () => controller.abort();
  let readbacks = 0;
  const committedFields = {
    status: "executed" as const,
    audit: [],
    async revalidate() {
      readbacks += 1;
      return this;
    },
  };
  const result = await validateApplicationForm({
    transport,
    adapter: providerNeutralAdapter,
    fields: [],
    committedFields,
    signal: controller.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(readbacks, 0);
});

test("abort inside committed-field rediscovery prevents its later transport read", async () => {
  const state = await setup(
    [observed("name", "Name", "text")],
    ["Synthetic Person"],
  );
  const controller = new AbortController();
  let validationDiscoveries = 0;
  state.transport.actions.length = 0;
  state.transport.afterDiscover = () => {
    validationDiscoveries += 1;
    if (validationDiscoveries === 2) controller.abort();
  };
  const result = await validate(state, { signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.equal(validationDiscoveries, 2);
  assert.deepEqual(state.transport.actions, []);
});

test("abort-and-reject at validation awaits remains terminal cancellation", async () => {
  for (const boundary of ["discovery", "page-observation", "repair"] as const) {
    const state = await setup(
      [observed("name", "Name", "text")],
      ["Synthetic Person"],
    );
    const controller = new AbortController();
    if (boundary === "discovery") {
      state.transport.afterDiscover = () => controller.abort();
      state.transport.rejectDiscoveryAfterAbort = true;
    } else if (boundary === "page-observation") {
      state.transport.afterObserve = () => controller.abort();
      state.transport.rejectObservationAfterAbort = true;
    } else {
      state.transport.values.set("name", "");
    }
    const result = await validate(state, {
      signal: controller.signal,
      ...(boundary === "repair"
        ? {
            repair: async () => {
              controller.abort();
              throw new Error("synthetic aborted repair");
            },
          }
        : {}),
    });
    assert.equal(result.status, "cancelled", boundary);
  }
});

async function validationFixture(): Promise<{
  server: Server;
  origin: string;
}> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      `<!doctype html><form><label for="name">Name</label><input id="name" required value="Synthetic Person"><div role="alert">Custom React validation error</div><button type="button" id="reset">Reset</button><button type="submit">Submit</button><script>document.querySelector('#reset').addEventListener('click',()=>{document.querySelector('#name').value=''})</script></form>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("fixture server did not bind");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

test("production Playwright exposes native and custom React validation errors and reset state", async () => {
  const fixture = await validationFixture();
  let transport:
    Awaited<ReturnType<typeof createPlaywrightTransport>> | undefined;
  try {
    transport = await createPlaywrightTransport({ headless: true });
    await transport.navigate(fixture.origin);
    let observation = await transport.observePage!();
    assert.ok(
      observation.validationErrors.includes("Custom React validation error"),
    );
    await transport.click!('[id="reset"]');
    observation = await transport.observePage!();
    assert.ok(
      observation.validationErrors.some((message) => message.length > 0),
    );
    assert.equal(await transport.read('[id="name"]'), "");
  } finally {
    await transport?.close().catch(() => undefined);
    await new Promise<void>((resolve, reject) =>
      fixture.server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
