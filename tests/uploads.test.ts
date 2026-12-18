import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AtsAdapter } from "../src/application/adapters/types.js";
import {
  uploadApplicationArtifacts,
  type UploadArtifactTransport,
} from "../src/application/forms/uploads.js";
import { ProfileStore } from "../src/onboarding/profiles.js";
import { ResumeStore } from "../src/resume/artifacts.js";
import type { PageSnapshot } from "../src/browser/runtime.js";
import type {
  PageControlObservation,
  StableLocator,
  UploadedFileReadback,
} from "../src/browser/transport-protocol.js";

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const locator = (value: string): StableLocator => ({ strategy: "id", value });
const fileControl = (
  id: string,
  label: string,
  role: "resume" | "cover-letter",
): PageControlObservation => ({
  kind: "file",
  locator: locator(id),
  label,
  required: role === "resume",
  visible: true,
  disabled: false,
});

const adapter: AtsAdapter = {
  id: "synthetic",
  readiness: {
    tier: "fixture-tested",
    evidence: [],
    missingGates: [],
    operations: {
      detection: true,
      applicationSurface: true,
      targetVerification: true,
      controlNormalization: true,
      challengeClassification: true,
      submissionClassification: true,
      receiptObservation: false,
      reconciliation: false,
    },
  },
  async detect() { return { matched: true, confidence: "url-and-dom", evidence: [] }; },
  async locateApplication() { return { status: "unsupported", reason: "not used" }; },
  async verifyTarget() { return { status: "unsupported", reason: "not used" }; },
  async normalizeControls(controls) {
    return controls.map((control) => {
      const label = control.label ?? "";
      if (control.kind === "file" && /cover/i.test(label))
        return { ...control, semantic: "cover-letter" as const };
      if (control.kind === "file" && /resume|résumé|cv/i.test(label))
        return { ...control, semantic: "resume" as const };
      return control;
    });
  },
  async classifyChallenge() { return { kind: "none" }; },
  async classifySubmission() { return { kind: "not-submitted" }; },
  async observeReceipt() { return undefined; },
  async reconcile() { return { status: "unsupported", reason: "not used" }; },
};

class UploadTransport implements UploadArtifactTransport {
  controls: PageControlObservation[];
  readonly actions: string[] = [];
  readonly selected = new Map<string, UploadedFileReadback>();
  readbackOverride?: (locator: StableLocator, selected: UploadedFileReadback | undefined) => UploadedFileReadback | null;
  afterUpload?: (transport: UploadTransport) => void;
  afterDiscover?: (transport: UploadTransport) => void;
  afterReadback?: (transport: UploadTransport) => void;

  constructor(controls: PageControlObservation[]) { this.controls = structuredClone(controls); }
  async navigate() {}
  async waitFor() {}
  async fill() {}
  async select() {}
  async check() {}
  async read() { return null; }
  async click() {}
  async solveChallenge() { return false; }
  async close() {}
  async snapshot(): Promise<PageSnapshot> {
    return { url: "https://example.test", title: "Synthetic", text: "", controls: [] };
  }
  async discoverControls() {
    const controls = structuredClone(this.controls);
    this.afterDiscover?.(this);
    return controls;
  }
  async upload(selector: string, filePath: string) {
    this.actions.push(`upload:${selector}`);
    const id = JSON.parse(/^\[id=(.*)\]$/.exec(selector)?.[1] ?? '""') as string;
    const bytes = await readFile(filePath);
    this.selected.set(id, {
      name: path.basename(filePath),
      size: bytes.byteLength,
      sha256: digest(bytes),
    });
    this.afterUpload?.(this);
  }
  async readUploadedFile(stable: StableLocator) {
    this.actions.push(`read:${stable.value}`);
    const selected = this.selected.get(stable.value);
    const observed = this.readbackOverride
      ? this.readbackOverride(stable, selected)
      : selected ?? null;
    this.afterReadback?.(this);
    return observed;
  }
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-uploads-"));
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
  const paths = await resumes.tailor(
    "platform",
    {
      id: "synthetic-job",
      title: "Platform Director",
      company: "Synthetic Systems",
      contentHash: digest("synthetic job"),
      requirements: [],
    },
    "attempt-1",
  );
  const manifest = JSON.parse(await readFile(paths.manifestPath, "utf8"));
  const expected = {
    jobId: "synthetic-job",
    attemptId: "attempt-1",
    profileId: manifest.profile.id as string,
    profileSlug: "platform",
    profileVersion: manifest.profile.version as number,
  };
  return { root, profiles, resumes, paths, manifest, expected };
}

const options = (fx: Awaited<ReturnType<typeof fixture>>, transport: UploadTransport) => ({
  transport,
  adapter,
  resumeStore: fx.resumes,
  resumePath: fx.paths.pdfPath,
  expected: fx.expected,
});

test("uploads the exact verified résumé and rejects browser hash substitution", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Résumé", "resume")]);
  const accepted = await uploadApplicationArtifacts({
    transport,
    adapter,
    resumeStore: fx.resumes,
    resumePath: fx.paths.pdfPath,
    expected: fx.expected,
  });
  assert.equal(accepted.status, "uploaded", JSON.stringify(accepted));
  assert.equal(accepted.audit[0]?.artifactHash, fx.manifest.files["resume.pdf"]);
  assert.deepEqual(transport.actions, [
    'upload:[id="resume"]',
    "read:resume",
    "read:resume",
  ]);
  assert.equal(JSON.stringify(accepted).includes(fx.paths.pdfPath), false);

  const substituted = new UploadTransport([fileControl("resume", "Résumé", "resume")]);
  substituted.readbackOverride = (_locator, selected) =>
    selected ? { ...selected, sha256: digest("different bytes") } : null;
  const rejected = await uploadApplicationArtifacts({
    transport: substituted,
    adapter,
    resumeStore: fx.resumes,
    resumePath: fx.paths.pdfPath,
    expected: fx.expected,
  });
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.code, "readback_mismatch");
  fx.profiles.close();
});

test("rejects wrong path and every exact-job manifest binding before browser action", async () => {
  const changes = [
    { path: true, expected: {} },
    { expected: { jobId: "wrong-job" } },
    { expected: { attemptId: "wrong-attempt" } },
    { expected: { profileId: "wrong-profile" } },
    { expected: { profileSlug: "wrong-slug" } },
    { expected: { profileVersion: 999 } },
  ];
  for (const change of changes) {
    const fx = await fixture();
    const transport = new UploadTransport([fileControl("resume", "Résumé", "resume")]);
    const base = options(fx, transport);
    const result = await uploadApplicationArtifacts({
      ...base,
      resumePath: change.path ? fx.paths.manifestPath : base.resumePath,
      expected: { ...base.expected, ...change.expected },
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.status === "blocked" && result.code, "unauthorized_artifact");
    assert.deepEqual(transport.actions, []);
    fx.profiles.close();
  }
});

test("rejects missing, invalid, tampered, and stale résumé artifacts before upload", async () => {
  for (const mutation of ["manifest", "pdf", "markdown"] as const) {
    const fx = await fixture();
    const transport = new UploadTransport([fileControl("resume", "Résumé", "resume")]);
    if (mutation === "manifest") await writeFile(fx.paths.manifestPath, "{}\n");
    if (mutation === "pdf") await writeFile(fx.paths.pdfPath, "tampered PDF");
    if (mutation === "markdown") await writeFile(fx.paths.markdownPath, "stale source");
    const result = await uploadApplicationArtifacts(options(fx, transport));
    assert.equal(result.status, "blocked");
    assert.equal(result.status === "blocked" && result.code, "unauthorized_artifact");
    assert.deepEqual(transport.actions, []);
    fx.profiles.close();
  }
});

test("semantic roles survive reversed DOM order and cover letter cannot replace résumé", async () => {
  const fx = await fixture();
  const coverPath = path.join(fx.root, "synthetic-cover-letter.pdf");
  const coverBytes = Buffer.from("synthetic cover letter");
  await writeFile(coverPath, coverBytes);
  const transport = new UploadTransport([
    fileControl("cover", "Cover letter", "cover-letter"),
    fileControl("resume", "Résumé / CV", "resume"),
  ]);
  const result = await uploadApplicationArtifacts({
    ...options(fx, transport),
    coverLetter: {
      path: coverPath,
      sha256: digest(coverBytes),
      provenance: "synthetic-cover-v1",
      binding: fx.expected,
    },
  });
  assert.equal(result.status, "uploaded", JSON.stringify(result));
  assert.deepEqual(
    transport.actions.filter((action) => action.startsWith("upload:")),
    ['upload:[id="resume"]', 'upload:[id="cover"]'],
  );
  assert.deepEqual(result.audit.map(({ role }) => role), ["resume", "cover-letter"]);
  fx.profiles.close();
});

test("fails closed for missing, ambiguous, hidden, disabled, stale, and unreadable controls", async () => {
  const cases: Array<{
    name: string;
    controls: PageControlObservation[];
    expected: string;
    alter?: (transport: UploadTransport) => void;
  }> = [
    { name: "missing", controls: [], expected: "missing_control" },
    { name: "ambiguous", controls: [fileControl("a", "Resume", "resume"), fileControl("b", "CV", "resume")], expected: "ambiguous_control" },
    { name: "hidden", controls: [{ ...fileControl("resume", "Resume", "resume"), visible: false }], expected: "disabled_control" },
    { name: "disabled", controls: [{ ...fileControl("resume", "Resume", "resume"), disabled: true }], expected: "disabled_control" },
    { name: "missing readback", controls: [fileControl("resume", "Resume", "resume")], expected: "missing_readback", alter: (transport) => { transport.readbackOverride = () => null; } },
    { name: "chip mismatch", controls: [fileControl("resume", "Resume", "resume")], expected: "readback_mismatch", alter: (transport) => { transport.readbackOverride = (_locator, selected) => selected ? { ...selected, name: "wrong.pdf" } : null; } },
    { name: "parser reset", controls: [fileControl("resume", "Resume", "resume")], expected: "stale_locator", alter: (transport) => { transport.afterUpload = (value) => { value.controls = []; }; } },
  ];
  for (const entry of cases) {
    const fx = await fixture();
    const transport = new UploadTransport(entry.controls);
    entry.alter?.(transport);
    const result = await uploadApplicationArtifacts(options(fx, transport));
    assert.equal(result.status, "blocked", entry.name);
    assert.equal(result.status === "blocked" && result.code, entry.expected, entry.name);
    fx.profiles.close();
  }
});

test("explicit revalidation detects a file cleared or replaced after a later rerender", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const uploaded = await uploadApplicationArtifacts(options(fx, transport));
  assert.equal(uploaded.status, "uploaded", JSON.stringify(uploaded));
  if (uploaded.status !== "uploaded") return;
  transport.selected.clear();
  const cleared = await uploaded.revalidate();
  assert.equal(cleared.status, "blocked");
  assert.equal(cleared.status === "blocked" && cleared.code, "missing_readback");
  transport.selected.set("resume", { name: "resume.pdf", size: 1, sha256: digest("replacement") });
  const replaced = await uploaded.revalidate();
  assert.equal(replaced.status, "blocked");
  assert.equal(replaced.status === "blocked" && replaced.code, "readback_mismatch");
  fx.profiles.close();
});

test("explicit revalidation rejects a locator repurposed to another file role", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const uploaded = await uploadApplicationArtifacts(options(fx, transport));
  assert.equal(uploaded.status, "uploaded", JSON.stringify(uploaded));
  if (uploaded.status !== "uploaded") return;
  transport.controls = [fileControl("resume", "Cover letter", "cover-letter")];
  const result = await uploaded.revalidate();
  assert.equal(result.status, "blocked");
  fx.profiles.close();
});

test("cancellation prevents browser actions and returns non-success", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const controller = new AbortController();
  controller.abort();
  const result = await uploadApplicationArtifacts({ ...options(fx, transport), signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(transport.actions, []);
  fx.profiles.close();
});

test("cancellation during control discovery prevents upload and readback", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const controller = new AbortController();
  transport.afterDiscover = () => controller.abort();
  const result = await uploadApplicationArtifacts({
    ...options(fx, transport),
    signal: controller.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(transport.actions, []);
  fx.profiles.close();
});

test("cancellation during initial upload readback rejects valid metadata without success", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const controller = new AbortController();
  transport.afterReadback = () => controller.abort();
  const result = await uploadApplicationArtifacts({
    ...options(fx, transport),
    signal: controller.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.audit, []);
  assert.deepEqual(transport.actions, ['upload:[id="resume"]', "read:resume"]);
  fx.profiles.close();
});

test("cancellation during explicit revalidation readback rejects valid metadata without later success", async () => {
  const fx = await fixture();
  const transport = new UploadTransport([fileControl("resume", "Resume", "resume")]);
  const controller = new AbortController();
  const uploaded = await uploadApplicationArtifacts({
    ...options(fx, transport),
    signal: controller.signal,
  });
  assert.equal(uploaded.status, "uploaded", JSON.stringify(uploaded));
  if (uploaded.status !== "uploaded") return;
  const actionsBeforeRevalidation = [...transport.actions];
  transport.afterReadback = () => controller.abort();
  const result = await uploaded.revalidate();
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.audit, uploaded.audit);
  assert.deepEqual(transport.actions, [...actionsBeforeRevalidation, "read:resume"]);
  fx.profiles.close();
});