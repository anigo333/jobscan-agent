import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ProfileStore } from "../src/onboarding/profiles.js";
import { ResumeStore } from "../src/resume/artifacts.js";

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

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
  assert.ok(
    audit.claims.every(
      (claim: { ownership: { profile: string }; boundary: string }) =>
        claim.ownership.profile === "platform" && claim.boundary === "exact",
    ),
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
