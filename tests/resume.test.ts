import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ProfileStore } from "../src/onboarding/profiles.js";
import { buildResumeModel, ResumeStore } from "../src/resume/artifacts.js";
import type { ProfileFact } from "../src/onboarding/profiles.js";

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

test("resume models deterministically derive bounded exact-job claims from the master", () => {
  const facts: ProfileFact[] = [
    {
      id: "scope",
      field: "resume.experience",
      value: "Led a synthetic service in four test regions.",
      authority: "verified",
      provenance: "review:synthetic",
      ownership: { profile: "platform" },
      allowedVariants: [
        "Directed a synthetic service across four test regions.",
      ],
      prohibitedInferences: ["global"],
    },
    {
      id: "name",
      field: "identity.name",
      value: "Synthetic Candidate",
      authority: "verified",
      provenance: "owner:synthetic",
      ownership: { profile: "platform" },
    },
  ];
  const master = buildResumeModel("platform", facts);
  const job = {
    id: "synthetic-job-model",
    title: "Platform Director",
    company: "Synthetic Systems",
    contentHash: sha256("synthetic model job"),
    requirements: [
      "Directed a synthetic service across four test regions.",
      "global ownership",
      "Kubernetes",
    ],
  };
  const tailored = buildResumeModel("platform", [...facts].reverse(), job);
  assert.deepEqual(buildResumeModel("platform", facts, job), tailored);
  assert.deepEqual(
    master.claims.map((claim) => [
      claim.evidenceIds,
      claim.text,
      claim.boundary,
    ]),
    [
      [["name"], "Synthetic Candidate", "exact"],
      [["scope"], "Led a synthetic service in four test regions.", "exact"],
    ],
  );
  assert.deepEqual(
    tailored.claims.map((claim) => [
      claim.evidenceIds,
      claim.text,
      claim.boundary,
    ]),
    [
      [["name"], "Synthetic Candidate", "exact"],
      [
        ["scope"],
        "Directed a synthetic service across four test regions.",
        "permitted_variant",
      ],
    ],
  );
  assert.deepEqual(tailored.omissions, [
    { requirement: "global ownership", reason: "prohibited_inference" },
    { requirement: "Kubernetes", reason: "unsupported" },
  ]);
  assert.equal(
    facts[0]!.value,
    "Led a synthetic service in four test regions.",
  );
});

test("master and exact-job artifacts remain evidence-grounded, immutable, and verifiable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-resume-"));
  const profiles = new ProfileStore(root);
  profiles.create("platform", "Platform Director");
  profiles.addFact("platform", {
    id: "candidate-name",
    field: "identity.name",
    value: "Synthetic Candidate",
    authority: "verified",
    provenance: "owner:synthetic",
    ownership: { profile: "platform" },
  });
  profiles.addFact("platform", {
    id: "platform-scope",
    field: "resume.experience",
    value: "Led a synthetic platform serving 40 test regions.",
    authority: "verified",
    provenance: "review:synthetic",
    ownership: { profile: "platform" },
    allowedVariants: ["Directed a synthetic platform across 40 test regions."],
    prohibitedInferences: ["global"],
  });
  profiles.addFact("platform", {
    id: "foreign-claim",
    field: "resume.experience",
    value: "Owned a synthetic security program.",
    authority: "verified",
    provenance: "owner:synthetic",
    ownership: { profile: "security" },
  });

  const resumes = new ResumeStore(root, profiles);
  const master = await resumes.buildMaster("platform");
  const masterMarkdown = await readFile(master.markdownPath, "utf8");
  const masterPdf = await readFile(master.pdfPath);
  const masterManifestBefore = await readFile(master.manifestPath, "utf8");
  assert.match(masterMarkdown, /Synthetic Candidate/);
  assert.match(masterMarkdown, /40 test regions/);
  assert.doesNotMatch(masterMarkdown, /security program/);
  assert.equal(masterPdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal((await resumes.verify(master.directory)).valid, true);

  const tailored = await resumes.tailor(
    "platform",
    {
      id: "synthetic-job-1",
      title: "Platform Director",
      company: "Synthetic Systems",
      contentHash: sha256("synthetic job revision 1"),
      requirements: [
        "Directed a synthetic platform across 40 test regions.",
        "global platform leadership",
        "Kubernetes",
      ],
    },
    "attempt-001",
  );
  const audit = JSON.parse(await readFile(tailored.claimAuditPath, "utf8"));
  const omissions = JSON.parse(await readFile(tailored.omissionsPath, "utf8"));
  assert.deepEqual(
    audit.claims.map((claim: { evidenceIds: string[] }) => claim.evidenceIds),
    [["candidate-name"], ["platform-scope"]],
  );
  assert.deepEqual(
    audit.claims.map(
      (claim: { ownership: { profile: string }; boundary: string }) => [
        claim.ownership.profile,
        claim.boundary,
      ],
    ),
    [
      ["platform", "exact"],
      ["platform", "permitted_variant"],
    ],
  );
  assert.match(
    await readFile(tailored.markdownPath, "utf8"),
    /Directed a synthetic platform across 40 test regions\./,
  );
  assert.equal(await readFile(master.markdownPath, "utf8"), masterMarkdown);
  assert.equal(
    await readFile(master.manifestPath, "utf8"),
    masterManifestBefore,
  );
  assert.deepEqual(omissions.omissions, [
    {
      requirement: "global platform leadership",
      reason: "prohibited_inference",
    },
    { requirement: "Kubernetes", reason: "unsupported" },
  ]);
  assert.equal((await resumes.verify(tailored.manifestPath)).valid, true);

  profiles.amendFact(
    "platform",
    "platform-scope",
    "Led a changed synthetic platform.",
  );
  assert.equal(
    await readFile(master.manifestPath, "utf8"),
    masterManifestBefore,
  );
  assert.match(await readFile(master.markdownPath, "utf8"), /40 test regions/);
  await writeFile(master.manifestPath, "{}\n");
  assert.deepEqual(await resumes.verify(master.directory), {
    valid: false,
    invalidFiles: ["manifest.json"],
  });
  await writeFile(tailored.markdownPath, "tampered\n");
  const invalid = await resumes.verify(tailored.directory);
  assert.equal(invalid.valid, false);
  assert.deepEqual(invalid.invalidFiles, ["resume.md"]);
  profiles.close();
});

test("resume verification fails closed on malformed integrity data and substituted artifact identities", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-resume-integrity-"));
  const profiles = new ProfileStore(root);
  profiles.create("platform", "Platform Director");
  profiles.addFact("platform", {
    id: "candidate-name",
    field: "identity.name",
    value: "Synthetic Candidate",
    authority: "verified",
    provenance: "owner:synthetic",
    ownership: { profile: "platform" },
  });
  profiles.addFact("platform", {
    id: "platform-scope",
    field: "resume.experience",
    value: "Led a synthetic platform.",
    authority: "verified",
    provenance: "review:synthetic",
    ownership: { profile: "platform" },
  });
  const resumes = new ResumeStore(root, profiles);
  const first = await resumes.tailor(
    "platform",
    {
      id: "synthetic-job-a",
      title: "Platform Director",
      company: "Synthetic Systems",
      contentHash: sha256("synthetic job a"),
      requirements: ["Led a synthetic platform."],
    },
    "attempt-a",
  );
  const second = await resumes.tailor(
    "platform",
    {
      id: "synthetic-job-b",
      title: "Platform Director",
      company: "Synthetic Systems",
      contentHash: sha256("synthetic job b"),
      requirements: ["Led a synthetic platform."],
    },
    "attempt-b",
  );

  const firstManifest = await readFile(first.manifestPath, "utf8");
  const parsed = JSON.parse(firstManifest);
  assert.match(parsed.artifactHash, /^[a-f0-9]{64}$/);
  assert.equal((await resumes.verify(first.directory)).valid, true);

  parsed.profile.slug = "substituted";
  await writeFile(first.manifestPath, JSON.stringify(parsed, null, 2) + "\n");
  assert.deepEqual(await resumes.verify(first.directory), {
    valid: false,
    invalidFiles: ["manifest.json"],
  });

  await writeFile(
    first.manifestPath,
    await readFile(second.manifestPath, "utf8"),
  );
  assert.deepEqual(await resumes.verify(first.directory), {
    valid: false,
    invalidFiles: ["manifest.json"],
  });

  const malformed = JSON.parse(firstManifest);
  malformed.files["resume.pdf"] = "not-a-sha256";
  await writeFile(
    first.manifestPath,
    JSON.stringify(malformed, null, 2) + "\n",
  );
  assert.deepEqual(await resumes.verify(first.directory), {
    valid: false,
    invalidFiles: ["manifest.json"],
  });
  profiles.close();
});

test("resume artifact identity rejects path traversal segments", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-resume-paths-"));
  const profiles = new ProfileStore(root);
  profiles.create("platform", "Platform Director");
  profiles.addFact("platform", {
    id: "candidate-name",
    field: "identity.name",
    value: "Synthetic Candidate",
    authority: "verified",
    provenance: "owner:synthetic",
    ownership: { profile: "platform" },
  });
  const resumes = new ResumeStore(root, profiles);
  const job = {
    id: "synthetic-job",
    title: "Platform Director",
    company: "Synthetic Systems",
    contentHash: sha256("synthetic path test"),
    requirements: [],
  };

  await assert.rejects(
    resumes.tailor("platform", { ...job, id: ".." }, "attempt-a"),
    /invalid job id/,
  );
  await assert.rejects(
    resumes.tailor("platform", job, ".."),
    /invalid attempt id/,
  );
  profiles.close();
});
