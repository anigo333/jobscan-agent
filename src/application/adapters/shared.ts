import type {
  ApplicationSurface,
  AtsAdapter,
  DetectionInput,
  JobIdentity,
  NormalizedControl,
  TargetObservation,
} from "./types.js";
import type { PageControlObservation } from "../../browser/transport-protocol.js";

const missingGates = [
  "stage4-field-execution",
  "stage4-upload-readback",
  "stage4-required-field-validation",
  "live-receipt-canary",
  "authoritative-reconciliation",
  "restart-deduplication-canary",
] as const;

type AdapterDefinition = Readonly<{
  id: string;
  hosts: readonly RegExp[];
  marker: RegExp;
  locate(input: DetectionInput): ApplicationSurface;
  normalize(control: PageControlObservation): NormalizedControl;
}>;

function hostMatches(url: string, patterns: readonly RegExp[]) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return patterns.some((pattern) => pattern.test(hostname));
  } catch {
    return false;
  }
}

function normalizedUrl(value: string) {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

function verifyExactTarget(
  observation: TargetObservation,
  expected: JobIdentity,
  hosts: readonly RegExp[],
) {
  if (!observation.active)
    return { status: "inactive" as const, reason: "job is archived or closed" };
  if (!observation.formPresent || !observation.applyControlPresent)
    return {
      status: "missing-apply-control" as const,
      reason: "application form or Apply control is absent",
    };
  for (const [label, actual, wanted] of [
    ["company", observation.company, expected.company],
    ["title", observation.title, expected.title],
    ["requisition", observation.requisition, expected.requisition],
  ] as const)
    if (actual !== wanted)
      return {
        status: "mismatch" as const,
        reason: `${label} identity mismatch`,
      };
  try {
    if (!hostMatches(observation.finalUrl, hosts))
      return {
        status: "mismatch" as const,
        reason: "final origin is not the selected ATS",
      };
    if (
      normalizedUrl(observation.finalUrl) !==
      normalizedUrl(expected.canonicalUrl)
    )
      return {
        status: "mismatch" as const,
        reason: "canonical job URL mismatch",
      };
  } catch {
    return { status: "mismatch" as const, reason: "canonical URL is invalid" };
  }
  return {
    status: "verified" as const,
    identity: expected,
    finalUrl: observation.finalUrl,
  };
}

export function fixtureTestedAdapter(
  definition: AdapterDefinition,
): AtsAdapter {
  return {
    id: definition.id,
    readiness: {
      tier: "fixture-tested",
      evidence: ["neutral-synthetic-fixture", "shared-registry-conformance"],
      missingGates: [...missingGates],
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
    async detect(input) {
      const providerUrl = [input.url, ...input.dom.frameUrls].find((url) =>
        hostMatches(url, definition.hosts),
      );
      const marker = input.dom.markers.find((value) =>
        definition.marker.test(value),
      );
      const matched = providerUrl !== undefined && marker !== undefined;
      return {
        matched,
        confidence: matched ? "url-and-dom" : "none",
        evidence: matched
          ? [
              providerUrl === input.url
                ? `${definition.id}-url`
                : `${definition.id}-frame`,
              "bounded-dom-marker",
            ]
          : [],
      };
    },
    async locateApplication(input) {
      if (!(await this.detect(input)).matched)
        return {
          status: "unsupported",
          reason: `${definition.id} surface was not verified`,
        };
      return definition.locate(input);
    },
    async verifyTarget(observation, expected) {
      return verifyExactTarget(observation, expected, definition.hosts);
    },
    async normalizeControls(controls) {
      return controls.map(definition.normalize);
    },
    async classifyChallenge(observation) {
      const signals = observation.textSignals.join(" ");
      if (/anti.?spam|bot defense|rate limit/i.test(signals))
        return { kind: "anti_spam" };
      if (/captcha/i.test(signals)) return { kind: "captcha" };
      if (/verification code|one[ -]?time code|security code/i.test(signals))
        return { kind: "verification_code" };
      if (
        /sign[ -]?in|log[ -]?in|authentication|password|passkey/i.test(signals)
      )
        return { kind: "authentication" };
      if (/signature|sign electronically/i.test(signals))
        return { kind: "signature" };
      if (/legal|attest|consent required|certif/i.test(signals))
        return { kind: "consent_legal" };
      if (/required control|unsupported required|required field/i.test(signals))
        return { kind: "unknown_required" };
      return { kind: "none" };
    },
    async classifySubmission(observation) {
      if (!observation.submitClicked) return { kind: "not-submitted" };
      if (
        observation.textSignals.some((signal) =>
          /anti.?spam|rejected|not accepted/i.test(signal),
        )
      )
        return {
          kind: "rejected",
          reason: "provider rejection signal observed",
        };
      if (
        !observation.formPresent &&
        !observation.submitControlPresent &&
        observation.textSignals.some((signal) =>
          /application (?:was )?(?:received|submitted)|thank you for applying/i.test(
            signal,
          ),
        )
      )
        return { kind: "receipt-candidate" };
      return {
        kind: "uncertain",
        reason: "authoritative receipt not yet validated",
      };
    },
    async observeReceipt() {
      return undefined;
    },
    async reconcile() {
      return {
        status: "unsupported",
        reason: `authoritative ${definition.id} reconciliation is not implemented`,
      };
    },
  };
}

export function appendApplicationPath(
  input: DetectionInput,
  suffix: string,
  kind: "direct" | "embedded" | "branded-wrapper" = "direct",
): ApplicationSurface {
  const embedded = input.dom.frameUrls[0];
  const source = embedded ?? input.url;
  const url = new URL(source);
  url.search = "";
  url.hash = "";
  const base = url.pathname
    .replace(/\/$/, "")
    .replace(new RegExp(`${suffix.replace("/", "\\/")}$`), "");
  url.pathname = `${base}${suffix}`;
  return {
    status: "located",
    url: url.toString().replace(/\/$/, ""),
    kind: embedded ? "embedded" : kind,
    finalOrigin: url.origin,
  };
}

export function samePage(
  input: DetectionInput,
  kind: "direct" | "embedded" | "branded-wrapper" = "direct",
): ApplicationSurface {
  const embedded = input.dom.frameUrls[0];
  const url = embedded ?? input.url;
  return {
    status: "located",
    url,
    kind: embedded ? "embedded" : kind,
    finalOrigin: new URL(url).origin,
  };
}

export function nativeControl(
  control: PageControlObservation,
): NormalizedControl {
  return { ...control, widget: control.widget ?? "native" };
}
