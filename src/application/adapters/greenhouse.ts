import type { AtsAdapter, DetectionInput } from "./types.js";

function greenhouseHost(url: string) {
  const hostname = new URL(url).hostname.toLowerCase();
  return (
    hostname === "boards.greenhouse.io" ||
    hostname === "job-boards.greenhouse.io" ||
    hostname.endsWith(".greenhouse.io")
  );
}

function boundedEvidence(input: DetectionInput) {
  const providerUrls = [input.url, ...input.dom.frameUrls].filter(
    greenhouseHost,
  );
  const markers = input.dom.markers.filter((marker) =>
    /greenhouse|form#application/i.test(marker),
  );
  return { providerUrls, markers };
}

function normalizedPath(url: URL) {
  return url.pathname.replace(/\/$/, "");
}

function providerJobId(url: URL) {
  return (
    url.searchParams.get("job_id") ??
    url.pathname.match(/\/jobs\/([^/?#]+)/)?.[1]
  );
}

function confirmationText(signals: readonly string[]) {
  return signals.find((signal) =>
    /(?:thank you for applying|thanks for taking the time to apply to|application (?:was )?submitted|application received)/i.test(
      signal,
    ),
  );
}

export const greenhouseAdapter: AtsAdapter = {
  id: "greenhouse",
  readiness: {
    tier: "browser-exercised",
    evidence: [
      "synthetic-direct-playwright",
      "synthetic-embedded-playwright",
      "control-discovery-browser-exercised",
    ],
    missingGates: [
      "stage4-field-execution",
      "stage4-upload-readback",
      "stage4-required-field-validation",
      "live-receipt-canary",
      "authoritative-reconciliation",
      "restart-deduplication-canary",
    ],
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
    const { providerUrls, markers } = boundedEvidence(input);
    const matched = providerUrls.length > 0 && markers.length > 0;
    return {
      matched,
      confidence: matched ? "url-and-dom" : "none",
      evidence: matched
        ? [
            providerUrls[0] === input.url
              ? "greenhouse-url"
              : "greenhouse-frame",
            "bounded-dom-marker",
          ]
        : [],
    };
  },
  async locateApplication(input) {
    const detection = await this.detect(input);
    if (!detection.matched)
      return {
        status: "unsupported",
        reason: "Greenhouse surface was not verified",
      };
    const embedded = input.dom.frameUrls.find(greenhouseHost);
    const surfaceUrl = embedded ?? input.url;
    return {
      status: "located",
      url: surfaceUrl,
      kind: embedded ? "embedded" : "direct",
      finalOrigin: new URL(surfaceUrl).origin,
    };
  },
  async verifyTarget(observation, expected) {
    if (!observation.active)
      return { status: "inactive", reason: "job is archived or closed" };
    if (!observation.formPresent)
      return {
        status: "missing-apply-control",
        reason: "application form is absent",
      };
    if (!observation.applyControlPresent)
      return {
        status: "missing-apply-control",
        reason: "Apply control is absent",
      };
    if (observation.company !== expected.company)
      return { status: "mismatch", reason: "company identity mismatch" };
    if (observation.title !== expected.title)
      return { status: "mismatch", reason: "title identity mismatch" };
    if (observation.requisition !== expected.requisition)
      return { status: "mismatch", reason: "requisition identity mismatch" };

    let finalUrl: URL;
    let providerUrl: URL;
    try {
      finalUrl = new URL(observation.finalUrl);
      providerUrl = new URL(expected.providerUrl ?? expected.canonicalUrl);
    } catch {
      return { status: "mismatch", reason: "canonical URL is invalid" };
    }
    if (!greenhouseHost(finalUrl.toString()))
      return { status: "mismatch", reason: "final origin is not Greenhouse" };
    if (normalizedPath(finalUrl) !== normalizedPath(providerUrl))
      return { status: "mismatch", reason: "canonical job path mismatch" };
    const expectedProviderJobId =
      expected.providerJobId ?? providerJobId(providerUrl);
    if (
      !expectedProviderJobId ||
      providerJobId(finalUrl) !== expectedProviderJobId ||
      (observation.providerJobId !== undefined &&
        observation.providerJobId !== expectedProviderJobId)
    )
      return { status: "mismatch", reason: "provider job ID mismatch" };
    return {
      status: "verified",
      identity: expected,
      finalUrl: observation.finalUrl,
    };
  },
  async normalizeControls(controls) {
    return controls.map((control) => {
      const searchable = `${control.label ?? ""} ${control.placeholder ?? ""} ${control.inputType ?? ""}`;
      if (
        /g-recaptcha-response|recaptcha/i.test(
          `${control.locator.value} ${searchable}`,
        )
      )
        return { ...control, semantic: "captcha" as const };
      if (control.kind === "file" && /cover.?letter/i.test(searchable))
        return { ...control, semantic: "cover-letter" as const };
      if (control.kind === "file" && /resume|résumé|cv/i.test(searchable))
        return { ...control, semantic: "resume" as const };
      if (/phone|tel/i.test(searchable))
        return { ...control, semantic: "phone" as const };
      if (control.kind === "select" && /privacy/i.test(searchable))
        return { ...control, semantic: "privacy" as const };
      if (
        control.kind === "checkbox-group" &&
        /consent|agree|acknowledge/i.test(searchable)
      )
        return { ...control, semantic: "consent" as const };
      return control;
    });
  },
  async classifyChallenge(observation) {
    const signals = observation.textSignals.join(" ");
    if (/anti.?spam|bot defense|rate limit/i.test(signals))
      return { kind: "anti_spam" };
    if (/captcha/i.test(signals)) return { kind: "captcha" };
    if (/verification code|one[ -]?time code|security code/i.test(signals))
      return { kind: "verification_code" };
    if (/sign[ -]?in|log[ -]?in|authentication|password|passkey/i.test(signals))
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
      observation.submitActionObserved &&
      !observation.formPresent &&
      !observation.submitControlPresent &&
      confirmationText(observation.textSignals)
    )
      return { kind: "receipt-candidate" };
    return {
      kind: "uncertain",
      reason: "authoritative receipt not yet validated",
    };
  },
  async observeReceipt(observation) {
    const confirmation = confirmationText(observation.textSignals);
    if (
      !confirmation ||
      observation.formPresent ||
      observation.submitControlPresent
    )
      return undefined;
    return {
      surface: "page",
      confirmationText: confirmation,
      receiptUrl: observation.url,
    };
  },
  async reconcile() {
    return {
      status: "unsupported",
      reason: "authoritative Greenhouse reconciliation is not implemented",
    };
  },
};
