import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyRequirements,
  resolveEvidenceClaim,
  selectResumeEvidence,
} from "../src/resume/evidence.js";
import type { ProfileFact } from "../src/onboarding/profiles.js";

const verified = (overrides: Partial<ProfileFact>): ProfileFact => ({
  id: "service-scope",
  field: "resume.experience",
  value: "Led four synthetic services.",
  authority: "verified",
  provenance: "owner:synthetic",
  ownership: { profile: "platform" },
  allowedVariants: ["Directed four synthetic services."],
  prohibitedInferences: ["global"],
  ...overrides,
});

test("evidence selection is deterministic and resolves only verified owned bounded claims", () => {
  const facts: ProfileFact[] = [
    verified({ id: "z-owned" }),
    verified({
      id: "a-owned",
      value: "Built a synthetic control plane.",
      allowedVariants: [],
    }),
    verified({ id: "staged", authority: "staged" }),
    verified({ id: "foreign", ownership: { profile: "security" } }),
    verified({ id: "unowned", ownership: undefined }),
    verified({ id: "non-resume", field: "answer.authorization" }),
  ];

  const forward = selectResumeEvidence("platform", facts);
  const reverse = selectResumeEvidence("platform", [...facts].reverse());
  assert.deepEqual(
    forward.map((fact) => fact.id),
    ["a-owned", "z-owned"],
  );
  assert.deepEqual(reverse, forward);

  assert.equal(
    resolveEvidenceClaim("platform", facts, {
      evidenceId: "z-owned",
      text: "Led four synthetic services.",
    }).boundary,
    "exact",
  );
  assert.equal(
    resolveEvidenceClaim("platform", facts, {
      evidenceId: "z-owned",
      text: "Directed four synthetic services.",
    }).boundary,
    "permitted_variant",
  );
  for (const [evidenceId, text] of [
    ["missing", "Led four synthetic services."],
    ["staged", "Led four synthetic services."],
    ["foreign", "Led four synthetic services."],
    ["unowned", "Led four synthetic services."],
    ["z-owned", "Led four global synthetic services."],
  ] as const) {
    assert.throws(
      () => resolveEvidenceClaim("platform", facts, { evidenceId, text }),
      /evidence|claim wording/,
    );
  }

  assert.deepEqual(
    classifyRequirements("platform", facts, [
      "Directed four synthetic services.",
      "global platform leadership",
      "Kubernetes",
    ]),
    [
      {
        requirement: "Directed four synthetic services.",
        classification: "supported",
        evidenceIds: ["z-owned"],
        boundary: "permitted_variant",
      },
      {
        requirement: "global platform leadership",
        classification: "prohibited_inference",
        evidenceIds: [],
      },
      {
        requirement: "Kubernetes",
        classification: "unsupported",
        evidenceIds: [],
      },
    ],
  );
});
