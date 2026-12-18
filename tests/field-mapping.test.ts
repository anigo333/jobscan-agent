import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { AuthoritativeAnswers } from "../src/application/answers.js";
import type { NormalizedControl } from "../src/application/adapters/types.js";
import {
  assertFieldMappingRules,
  genericFieldMappingRules,
  mapNormalizedControl,
  type EmployerFieldMappingRule,
} from "../src/application/forms/field-mapping.js";
import { ProfileStore } from "../src/onboarding/profiles.js";

function control(
  label: string,
  required = true,
  kind: NormalizedControl["kind"] = "text",
): NormalizedControl {
  return {
    kind,
    locator: { strategy: "name", value: `synthetic-${label.length}` },
    label,
    required,
    visible: true,
    disabled: false,
  };
}

function authority(facts: ConstructorParameters<typeof AuthoritativeAnswers>[0]["facts"] = {}) {
  return new AuthoritativeAnswers({ facts, evidence: {} });
}

function mappedKey(label: string, kind: NormalizedControl["kind"] = "text") {
  const decision = mapNormalizedControl(control(label, true, kind), authority());
  assert.equal(decision.status, "mapped");
  return decision.authorityKey;
}

test("ordered rules put sponsorship explanation before broad sponsorship yes/no", () => {
  assert.equal(mappedKey("Please explain your future sponsorship needs", "textarea"), "legal.sponsorship_explanation");
  assert.equal(mappedKey("Will you now or in the future require sponsorship?", "radio"), "legal.requires_sponsorship");
});

test("Current Company never matches compensation shorthand", () => {
  assert.equal(mappedKey("Current Company"), "application.current_company");
  assert.equal(mappedKey("Desired compensation"), "application.compensation_expectation");
});

test("country-specific right-to-work precedes generic authorization", () => {
  assert.equal(mappedKey("Are you legally authorized to work in Canada?", "radio"), "legal.work_authorized.ca");
  assert.equal(mappedKey("Are you legally authorized to work?", "radio"), "legal.work_authorized");
});

test("pronoun free text precedes broad EEO gender matching", () => {
  assert.equal(mappedKey("Pronouns (free text)"), "eeo.pronouns");
  assert.equal(mappedKey("Gender identity", "select"), "eeo.gender");
});

test("consent and privacy rules require exact semantics", () => {
  assert.equal(mappedKey("I consent to the privacy policy", "checkbox-group"), "application.privacy_consent");
  assert.equal(mappedKey("I agree to the terms and conditions", "checkbox-group"), "application.terms_consent");
  const unrelated = mapNormalizedControl(control("I agree that my favorite color is blue", false, "checkbox-group"), authority());
  assert.deepEqual(unrelated, {
    status: "skipped_unknown_optional",
    code: "unknown_optional_field",
    control: { kind: "checkbox-group", label: "I agree that my favorite color is blue", required: false },
  });
});

test("communication opt-ins map individually with no positional checkbox fallback", () => {
  assert.equal(mappedKey("Email job updates opt in", "checkbox-group"), "application.communication.email_opt_in");
  assert.equal(mappedKey("SMS recruiting messages opt in", "checkbox-group"), "application.communication.sms_opt_in");
  const lastCheckbox = mapNormalizedControl(control("Remember this device", false, "checkbox-group"), authority());
  assert.equal(lastCheckbox.status, "skipped_unknown_optional");
});

test("unknown required fields block with a typed redacted outcome", () => {
  const decision = mapNormalizedControl(control("Synthetic unclassified required fact"), authority());
  assert.deepEqual(decision, {
    status: "blocked_unknown_required",
    code: "unknown_required_field",
    control: { kind: "text", label: "Synthetic unclassified required fact", required: true },
  });
  assert.equal(JSON.stringify(decision).includes("locator"), false);
});

test("unknown optional fields are auditable and skipped", () => {
  const decision = mapNormalizedControl(control("Synthetic optional note", false), authority());
  assert.deepEqual(decision, {
    status: "skipped_unknown_optional",
    code: "unknown_optional_field",
    control: { kind: "text", label: "Synthetic optional note", required: false },
  });
});

test("employer rules cannot override generic legal safety policy", () => {
  const employerRule: EmployerFieldMappingRule = {
    id: "synthetic-employer-sponsorship",
    source: "employer",
    specificity: 1000,
    authorityKey: "application.employer_sponsorship_preference",
    matches: ({ label }) => /sponsor/i.test(label ?? ""),
  };
  const decision = mapNormalizedControl(
    control("Will you require sponsorship?", true, "radio"),
    authority(),
    { employerRules: [employerRule] },
  );
  assert.deepEqual(decision, {
    status: "blocked_policy_conflict",
    code: "generic_safety_policy_conflict",
    genericAuthorityKey: "legal.requires_sponsorship",
    employerRuleId: "synthetic-employer-sponsorship",
  });
});

test("rule assertions reject specificity inversions and ambiguous collisions", () => {
  assert.doesNotThrow(() => assertFieldMappingRules(genericFieldMappingRules));
  assert.throws(
    () => assertFieldMappingRules([genericFieldMappingRules[1]!, genericFieldMappingRules[0]!]),
    /specificity order/i,
  );
  const collision = {
    ...genericFieldMappingRules[0]!,
    id: "synthetic-collision",
    authorityKey: "application.synthetic_collision",
  };
  assert.throws(
    () => assertFieldMappingRules([genericFieldMappingRules[0]!, collision]),
    /collision/i,
  );
});

test("mapping resolves only semantic keys through exact frozen profile-version authority and preserves false and zero", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-field-mapping-example.test-"));
  const profiles = new ProfileStore(root);
  profiles.create("synthetic", "Synthetic Role");
  const frozen = profiles.setAnswers("synthetic", {
    "legal.requires_sponsorship": { value: false, provenance: "synthetic-owner" },
    "application.compensation_expectation": { value: 0, provenance: "synthetic-owner" },
  }).version;
  profiles.setAnswers("synthetic", {
    "legal.requires_sponsorship": { value: true, provenance: "synthetic-owner" },
    "application.compensation_expectation": { value: 10, provenance: "synthetic-owner" },
  });
  const answers = new AuthoritativeAnswers({
    facts: profiles.answersForVersion("synthetic", frozen),
    evidence: {},
  });

  const sponsorship = mapNormalizedControl(control("Will you require sponsorship?", true, "radio"), answers);
  const compensation = mapNormalizedControl(control("Desired compensation"), answers);
  assert.equal(sponsorship.status, "mapped");
  assert.equal(compensation.status, "mapped");
  if (sponsorship.status === "mapped" && compensation.status === "mapped") {
    assert.equal(sponsorship.resolution.status, "resolved");
    assert.equal(compensation.resolution.status, "resolved");
    if (sponsorship.resolution.status === "resolved") assert.equal(sponsorship.resolution.answer.value, false);
    if (compensation.resolution.status === "resolved") assert.equal(compensation.resolution.answer.value, 0);
  }
  profiles.close();
});
