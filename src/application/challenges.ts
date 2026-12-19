import type { AtsAdapter, ChallengeClassification, PageClassificationObservation } from "./adapters/types.js";
import type { Store } from "../store.js";

export type VerificationCodeRequest = Readonly<{
  attemptId: string;
  employer: string;
  after: string;
  timeoutMs: number;
}>;
export type VerificationCodeResult =
  | Readonly<{ status: "received"; code: string }>
  | Readonly<{ status: "unavailable" | "timeout" }>;
export interface VerificationCodeProvider {
  waitForCode(request: VerificationCodeRequest): Promise<VerificationCodeResult>;
}

export class NoneVerificationCodeProvider implements VerificationCodeProvider {
  async waitForCode(): Promise<VerificationCodeResult> {
    return { status: "unavailable" };
  }
}

export type ChallengeObservation = PageClassificationObservation & Readonly<{
  tokenPresent: boolean;
  applicationPostObserved: boolean;
  responseStatus?: number;
  formReset: boolean;
  receiptVisible: boolean;
}>;

type ChallengeAuthority = Readonly<{
  applicationId: number;
  jobId: string;
  attemptId: string;
  leaseId: string;
  leaseUntil: string;
  worker: string;
}>;

type Handoff = Readonly<{
  applicationId: number;
  attemptId: string;
  leaseId: string;
  worker: string;
  sessionHandle: string;
  url: string;
  screenshotPath: string;
  completedControls: string[];
  expiresAt: string;
  challengeKind: string;
  requiredUserAction: string;
}>;

export type ChallengeDecision =
  | Readonly<{ status: "needs_human"; handoff: Handoff }>
  | Readonly<{ status: "challenge_retry"; rediscover: true; revalidate: true }>
  | Readonly<{ status: "automation_blocked" | "failed_retryable" | "submission_uncertain"; reason: string }>
  | Readonly<{ status: "receipt_candidate" | "cancelled" }>;

const requiredAction: Record<Exclude<ChallengeClassification["kind"], "none" | "anti_spam">, string> = {
  captcha: "Complete the CAPTCHA in the preserved browser session",
  authentication: "Complete authentication in the preserved browser session",
  verification_code: "Enter the verification code in the preserved browser session",
  signature: "Review and provide the required signature in the preserved browser session",
  consent_legal: "Review and complete the legal or consent control in the preserved browser session",
  unknown_required: "Review and complete the unknown required control in the preserved browser session",
};

function cancelled(signal: AbortSignal) {
  return signal.aborted ? ({ status: "cancelled" } as const) : undefined;
}

export class ChallengeEngine {
  constructor(
    readonly store: Store,
    readonly options: Readonly<{
      maxRediscoveryAttempts: number;
      verificationCodeProvider: VerificationCodeProvider;
      verificationTimeoutMs?: number;
    }>,
  ) {
    if (!Number.isInteger(options.maxRediscoveryAttempts) || options.maxRediscoveryAttempts < 0)
      throw new TypeError("maxRediscoveryAttempts must be a non-negative integer");
  }

  async #handoff(input: Readonly<{
    authority: ChallengeAuthority;
    kind: Exclude<ChallengeClassification["kind"], "none" | "anti_spam">;
    sessionHandle: string;
    screenshotPath: string;
    completedControls: readonly string[];
    expiresAt: string;
    url: string;
    signal: AbortSignal;
  }>): Promise<ChallengeDecision> {
    if (cancelled(input.signal)) return { status: "cancelled" };
    if (input.completedControls.some((control) => !/^[a-z0-9_-]+:sha256:[a-f0-9]{3,64}$/i.test(control)))
      throw new Error("completed control references must be redacted hashes");
    const handoff = this.store.saveChallengeHandoff({
      ...input.authority,
      sessionHandle: input.sessionHandle,
      screenshotPath: input.screenshotPath,
      completedControls: input.completedControls,
      expiresAt: input.expiresAt,
      url: input.url,
      challengeKind: input.kind,
      requiredUserAction: requiredAction[input.kind],
    });
    return { status: "needs_human", handoff };
  }

  async decide(input: Readonly<{
    authority: ChallengeAuthority;
    adapter: AtsAdapter;
    sessionHandle: string;
    screenshotPath: string;
    completedControls: readonly string[];
    expiresAt: string;
    observation: ChallengeObservation;
    signal: AbortSignal;
    consumeVerificationCode?: (code: string) => Promise<void>;
    rediscover?: () => Promise<unknown>;
    revalidate?: () => Promise<boolean>;
  }>): Promise<ChallengeDecision> {
    if (cancelled(input.signal)) return { status: "cancelled" };
    const sessionHandle = input.sessionHandle;
    const assertAuthority = () => {
      if (input.sessionHandle !== sessionHandle) throw new Error("session authority mismatch");
      this.store.assertLiveChallengeAuthority({
        ...input.authority,
        permittedStatuses: ["applying"],
      });
    };
    assertAuthority();
    const challenge = await input.adapter.classifyChallenge(input.observation);
    if (cancelled(input.signal)) return { status: "cancelled" };
    assertAuthority();

    if (challenge.kind === "anti_spam")
      return { status: "failed_retryable", reason: "ATS anti-spam response" };
    if (
      input.observation.applicationPostObserved &&
      (input.observation.responseStatus ?? 0) >= 200 &&
      (input.observation.responseStatus ?? 0) < 300 &&
      input.observation.formPresent &&
      !input.observation.receiptVisible
    )
      return {
        status: "submission_uncertain",
        reason: "application POST succeeded but form remains without receipt",
      };
    if (
      input.observation.receiptVisible &&
      !input.observation.formPresent &&
      !input.observation.submitControlPresent
    )
      return { status: "receipt_candidate" };

    if (input.observation.formReset) {
      if (!input.rediscover || !input.revalidate)
        throw new Error("rediscovery and revalidation callbacks are required");
      const reservation = this.store.reserveChallengeRecovery({
        ...input.authority,
        kind: "reset",
      });
      if (reservation.status === "uncertain")
        return { status: "submission_uncertain", reason: "challenge reset recovery action outcome is uncertain" };
      if (reservation.status !== "reserved")
        return { status: "automation_blocked", reason: "challenge reset recovery exhausted" };
      let finalized = false;
      let actionStarted = false;
      try {
        actionStarted = this.store.beginChallengeRecoveryAction({
          ...input.authority,
          kind: "reset",
          token: reservation.token,
        });
        if (!actionStarted)
          return { status: "automation_blocked", reason: "challenge reset recovery exhausted" };
        await input.rediscover();
        if (cancelled(input.signal)) return { status: "cancelled" };
        assertAuthority();
        const valid = await input.revalidate();
        if (cancelled(input.signal)) return { status: "cancelled" };
        assertAuthority();
        if (!valid) return { status: "automation_blocked", reason: "challenge reset revalidation failed" };
        finalized = this.store.finalizeChallengeRecovery({
          ...input.authority,
          kind: "reset",
          token: reservation.token,
        });
        if (!finalized)
          return { status: "automation_blocked", reason: "challenge reset recovery exhausted" };
        return { status: "challenge_retry", rediscover: true, revalidate: true };
      } finally {
        if (!finalized && !actionStarted)
          this.store.releaseChallengeRecovery({ ...input.authority, kind: "reset", token: reservation.token });
      }
    }

    if (challenge.kind === "verification_code" && input.observation.tokenPresent) {
      const job = this.store.getJob(input.authority.jobId);
      const provider = await this.options.verificationCodeProvider.waitForCode({
        attemptId: input.authority.attemptId,
        employer: job?.company ?? "unknown employer",
        after: new Date().toISOString(),
        timeoutMs: this.options.verificationTimeoutMs ?? 120_000,
      });
      if (cancelled(input.signal)) return { status: "cancelled" };
      assertAuthority();
      if (provider.status === "received" && input.consumeVerificationCode) {
        const reservation = this.store.reserveChallengeRecovery({
          ...input.authority,
          kind: "verification_code",
        });
        if (reservation.status === "uncertain")
          return { status: "submission_uncertain", reason: "verification code recovery action outcome is uncertain" };
        if (reservation.status !== "reserved")
          return { status: "automation_blocked", reason: "verification code recovery exhausted" };
        let finalized = false;
        let actionStarted = false;
        try {
          actionStarted = this.store.beginChallengeRecoveryAction({
            ...input.authority,
            kind: "verification_code",
            token: reservation.token,
          });
          if (!actionStarted)
            return { status: "automation_blocked", reason: "verification code recovery exhausted" };
          await input.consumeVerificationCode(provider.code);
          if (cancelled(input.signal)) return { status: "cancelled" };
          assertAuthority();
          finalized = this.store.finalizeChallengeRecovery({
            ...input.authority,
            kind: "verification_code",
            token: reservation.token,
          });
          if (!finalized)
            return { status: "automation_blocked", reason: "verification code recovery exhausted" };
          return { status: "challenge_retry", rediscover: true, revalidate: true };
        } finally {
          if (!finalized && !actionStarted)
            this.store.releaseChallengeRecovery({ ...input.authority, kind: "verification_code", token: reservation.token });
        }
      }
      return this.#handoff({ ...input, kind: "verification_code", url: input.observation.url });
    }

    if (challenge.kind !== "none")
      return this.#handoff({ ...input, kind: challenge.kind, url: input.observation.url });
    return {
      status: "automation_blocked",
      reason: "challenge token absent and application form remains",
    };
  }

  async resume(input: Readonly<{
    authority: ChallengeAuthority;
    sessionHandle: string;
    signal: AbortSignal;
    rediscover: () => Promise<unknown>;
    revalidate: () => Promise<boolean>;
  }>): Promise<Readonly<{ status: "resumed" | "cancelled" | "automation_blocked" }>> {
    const assertAuthority = () => this.store.assertLiveChallengeAuthority({
      ...input.authority,
      sessionHandle: input.sessionHandle,
      permittedStatuses: ["needs_human"],
      requireHandoff: true,
    });
    assertAuthority();
    if (cancelled(input.signal)) return { status: "cancelled" };
    await input.rediscover();
    if (cancelled(input.signal)) return { status: "cancelled" };
    assertAuthority();
    const valid = await input.revalidate();
    if (cancelled(input.signal)) return { status: "cancelled" };
    assertAuthority();
    if (!valid) return { status: "automation_blocked" };
    assertAuthority();
    this.store.resumeChallengeHandoff({ ...input.authority, sessionHandle: input.sessionHandle });
    return { status: "resumed" };
  }
}