import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { AtsAdapter, NormalizedControl } from "../adapters/types.js";
import type { BrowserTransport } from "../../browser/runtime.js";
import type { StableLocator } from "../../browser/transport-protocol.js";
import type { ResumeStore } from "../../resume/artifacts.js";
import { discoverNormalizedControls } from "./discovery.js";

export type UploadArtifactTransport = BrowserTransport;
export type ArtifactBinding = Readonly<{
  jobId: string;
  attemptId: string;
  profileId: string;
  profileSlug: string;
  profileVersion: number;
}>;
export type CoverLetterArtifact = Readonly<{
  path: string;
  sha256: string;
  provenance: string;
  binding: ArtifactBinding;
}>;
export type UploadedArtifactAudit = Readonly<{
  role: "resume" | "cover-letter";
  artifactHash: string;
  provenance: string;
  binding: ArtifactBinding;
  locatorIdentity: string;
}>;
type BlockCode =
  | "unauthorized_artifact"
  | "ambiguous_control"
  | "missing_control"
  | "disabled_control"
  | "stale_locator"
  | "unsupported_browser_mechanic"
  | "missing_readback"
  | "readback_mismatch";
export type UploadResult =
  | Readonly<{ status: "uploaded"; audit: readonly UploadedArtifactAudit[]; revalidate(signal?: AbortSignal): Promise<UploadResult> }>
  | Readonly<{ status: "blocked"; code: BlockCode; audit: readonly UploadedArtifactAudit[]; role: "resume" | "cover-letter"; locatorIdentity?: string }>
  | Readonly<{ status: "cancelled"; audit: readonly UploadedArtifactAudit[] }>;

type AuthorizedArtifact = Readonly<{
  role: "resume" | "cover-letter";
  filePath: string;
  hash: string;
  size: number;
  provenance: string;
  binding: ArtifactBinding;
}>;

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const identity = (locator: StableLocator) =>
  `${locator.frame ? `${locator.frame}>>` : ""}${locator.strategy}:${locator.value}`;
const sameBinding = (left: ArtifactBinding, right: ArtifactBinding) =>
  left.jobId === right.jobId && left.attemptId === right.attemptId
  && left.profileId === right.profileId && left.profileSlug === right.profileSlug
  && left.profileVersion === right.profileVersion;
const selector = (locator: StableLocator) => {
  const attributes: Partial<Record<StableLocator["strategy"], string>> = {
    id: "id", name: "name", aria: "aria-label", "test-id": "data-testid",
  };
  const local = locator.strategy === "css" ? locator.value
    : attributes[locator.strategy] ? `[${attributes[locator.strategy]}=${JSON.stringify(locator.value)}]`
      : undefined;
  return local && locator.frame ? `${locator.frame} >> ${local}` : local;
};
const blocked = (
  code: BlockCode,
  role: AuthorizedArtifact["role"],
  audit: readonly UploadedArtifactAudit[],
  locator?: StableLocator,
): UploadResult => ({
  status: "blocked",
  code,
  role,
  audit,
  ...(locator ? { locatorIdentity: identity(locator) } : {}),
});

async function authorizeResume(
  store: ResumeStore,
  resumePath: string,
  expected: ArtifactBinding,
): Promise<AuthorizedArtifact | undefined> {
  if (path.basename(resumePath) !== "resume.pdf") return undefined;
  const directory = path.dirname(resumePath);
  if (!(await store.verify(directory)).valid) return undefined;
  try {
    const manifest = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8")) as {
      kind?: string;
      artifactHash?: string;
      attemptId?: string;
      job?: { id?: string };
      profile?: { id?: string; slug?: string; version?: number };
      files?: Record<string, string>;
    };
    const binding = {
      jobId: manifest.job?.id ?? "",
      attemptId: manifest.attemptId ?? "",
      profileId: manifest.profile?.id ?? "",
      profileSlug: manifest.profile?.slug ?? "",
      profileVersion: manifest.profile?.version ?? 0,
    };
    const bytes = await readFile(resumePath);
    const hash = sha256(bytes);
    if (manifest.kind !== "exact-job" || !sameBinding(binding, expected)
      || manifest.files?.["resume.pdf"] !== hash || !manifest.artifactHash) return undefined;
    return {
      role: "resume",
      filePath: resumePath,
      hash,
      size: bytes.byteLength,
      provenance: manifest.artifactHash,
      binding,
    };
  } catch { return undefined; }
}

async function authorizeCoverLetter(
  cover: CoverLetterArtifact,
  expected: ArtifactBinding,
): Promise<AuthorizedArtifact | undefined> {
  try {
    const bytes = await readFile(cover.path);
    const hash = sha256(bytes);
    if (!sameBinding(cover.binding, expected) || cover.sha256 !== hash || !cover.provenance)
      return undefined;
    return { role: "cover-letter", filePath: cover.path, hash, size: bytes.byteLength, provenance: cover.provenance, binding: cover.binding };
  } catch { return undefined; }
}

function exactControl(
  role: AuthorizedArtifact["role"],
  controls: readonly NormalizedControl[],
) {
  const matches = controls.filter((control) => control.kind === "file" && control.semantic === role);
  return matches.length === 1 ? { control: matches[0] }
    : { code: matches.length ? "ambiguous_control" as const : "missing_control" as const };
}

async function readback(
  transport: UploadArtifactTransport,
  artifact: AuthorizedArtifact,
  prior: NormalizedControl,
  controls: readonly NormalizedControl[],
  audit: readonly UploadedArtifactAudit[],
  signal?: AbortSignal,
): Promise<UploadResult | undefined> {
  const exact = controls.filter((control) => identity(control.locator) === identity(prior.locator));
  const semantic = controls.filter((control) => control.kind === "file" && control.semantic === artifact.role);
  const exactSemantic = exact.filter((control) => control.kind === "file" && control.semantic === artifact.role);
  const control = exactSemantic.length === 1 ? exactSemantic[0]
    : exact.length === 0 && semantic.length === 1 ? semantic[0]
      : undefined;
  if (!control) return blocked(exact.length > 1 || semantic.length > 1 ? "ambiguous_control" : "stale_locator", artifact.role, audit, prior.locator);
  if (!control.visible || control.disabled) return blocked("disabled_control", artifact.role, audit, control.locator);
  if (!transport.readUploadedFile) return blocked("unsupported_browser_mechanic", artifact.role, audit, control.locator);
  if (signal?.aborted) return { status: "cancelled", audit };
  let observed;
  try { observed = await transport.readUploadedFile(control.locator); }
  catch { return signal?.aborted ? { status: "cancelled", audit } : blocked("stale_locator", artifact.role, audit, control.locator); }
  if (signal?.aborted) return { status: "cancelled", audit };
  if (!observed) return blocked("missing_readback", artifact.role, audit, control.locator);
  if (observed.name !== path.basename(artifact.filePath) || observed.size !== artifact.size || observed.sha256 !== artifact.hash)
    return blocked("readback_mismatch", artifact.role, audit, control.locator);
  return undefined;
}

export async function uploadApplicationArtifacts(options: Readonly<{
  transport: UploadArtifactTransport;
  adapter: AtsAdapter;
  resumeStore: ResumeStore;
  resumePath: string;
  expected: ArtifactBinding;
  coverLetter?: CoverLetterArtifact;
  signal?: AbortSignal;
}>): Promise<UploadResult> {
  const audit: UploadedArtifactAudit[] = [];
  if (options.signal?.aborted) return { status: "cancelled", audit };
  const resume = await authorizeResume(options.resumeStore, options.resumePath, options.expected);
  if (options.signal?.aborted) return { status: "cancelled", audit };
  if (!resume) return blocked("unauthorized_artifact", "resume", audit);
  const artifacts: AuthorizedArtifact[] = [resume];
  if (options.coverLetter) {
    const cover = await authorizeCoverLetter(options.coverLetter, options.expected);
    if (options.signal?.aborted) return { status: "cancelled", audit };
    if (!cover) return blocked("unauthorized_artifact", "cover-letter", audit);
    artifacts.push(cover);
  }
  const committed: Array<{ artifact: AuthorizedArtifact; control: NormalizedControl }> = [];
  for (const artifact of artifacts) {
    if (options.signal?.aborted) return { status: "cancelled", audit };
    const controls = await discoverNormalizedControls(options.transport, options.adapter);
    if (options.signal?.aborted) return { status: "cancelled", audit };
    const found = exactControl(artifact.role, controls);
    if (!found.control) return blocked(found.code!, artifact.role, audit);
    const control = found.control;
    if (!control.visible || control.disabled) return blocked("disabled_control", artifact.role, audit, control.locator);
    const target = selector(control.locator);
    if (!target || !options.transport.readUploadedFile)
      return blocked("unsupported_browser_mechanic", artifact.role, audit, control.locator);
    if (options.signal?.aborted) return { status: "cancelled", audit };
    try { await options.transport.upload(target, artifact.filePath); }
    catch { return blocked("stale_locator", artifact.role, audit, control.locator); }
    if (options.signal?.aborted) return { status: "cancelled", audit };
    const rediscovered = await discoverNormalizedControls(options.transport, options.adapter);
    if (options.signal?.aborted) return { status: "cancelled", audit };
    const failure = await readback(options.transport, artifact, control, rediscovered, audit, options.signal);
    if (failure) return failure;
    audit.push({ role: artifact.role, artifactHash: artifact.hash, provenance: artifact.provenance, binding: artifact.binding, locatorIdentity: identity(control.locator) });
    committed.push({ artifact, control });
  }
  const revalidate = async (signal = options.signal): Promise<UploadResult> => {
    if (signal?.aborted) return { status: "cancelled", audit };
    const controls = await discoverNormalizedControls(options.transport, options.adapter);
    if (signal?.aborted) return { status: "cancelled", audit };
    for (const entry of committed) {
      if (signal?.aborted) return { status: "cancelled", audit };
      let bytes: Buffer;
      try { bytes = await readFile(entry.artifact.filePath); }
      catch { return signal?.aborted ? { status: "cancelled", audit } : blocked("unauthorized_artifact", entry.artifact.role, audit); }
      if (signal?.aborted) return { status: "cancelled", audit };
      if (sha256(bytes) !== entry.artifact.hash || bytes.byteLength !== entry.artifact.size)
        return blocked("unauthorized_artifact", entry.artifact.role, audit);
      const failure = await readback(options.transport, entry.artifact, entry.control, controls, audit, signal);
      if (failure) return failure;
    }
    return { status: "uploaded", audit, revalidate };
  };
  return revalidate();
}