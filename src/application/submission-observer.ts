import { sanitizeDiagnosticUrl } from "../browser/transport-protocol.js";
import type {
  AtsAdapter,
  ChallengeClassification,
  PageClassificationObservation,
  ReceiptObservation,
  SubmitObservation,
} from "./adapters/types.js";

export type SubmissionAuthority = Readonly<{
  attemptId: string;
  leaseId: string;
}>;

export type FinalSubmissionObservation = Readonly<{
  authority: SubmissionAuthority;
  reviewDigest: string;
  submitActionId: string;
  submittedAt: string;
  initialUrl: string;
  finalUrl: string;
  formPresent: boolean;
  submitControlPresent: boolean;
  validationErrors: readonly string[];
  challengeKind: ChallengeClassification["kind"];
  finalPost?: Readonly<{ status?: number; redactedUrl: string }>;
  diagnostics: readonly string[];
}>;

export type SubmissionObservationResult =
  | Readonly<{
      status: "receipt_candidate";
      observation: FinalSubmissionObservation;
      receipt: ReceiptObservation;
    }>
  | Readonly<{
      status:
        | "not_submitted"
        | "rejected"
        | "submission_uncertain"
        | "automation_blocked"
        | "duplicate_blocked";
      reason: string;
    }>
  | Readonly<{ status: "cancelled" }>;

const actionClaims = new Set<string>();

export function resetSubmissionObserverForTests() {
  actionClaims.clear();
}

const cancelled = (signal?: AbortSignal) => signal?.aborted === true;
const sameAuthority = (
  expected: SubmissionAuthority,
  observed: SubmissionAuthority | undefined,
) =>
  observed?.attemptId === expected.attemptId &&
  observed.leaseId === expected.leaseId;

function bounded(values: readonly string[] | undefined) {
  return (values ?? []).slice(0, 20).map((value) => value.slice(0, 500));
}

function finalPost(observation: PageClassificationObservation) {
  const posts = (observation.network ?? []).filter(
    (item) => item.method.toUpperCase() === "POST",
  );
  const candidate = posts.at(-1);
  if (!candidate) return undefined;
  return {
    ...(candidate.status === undefined ? {} : { status: candidate.status }),
    redactedUrl: sanitizeDiagnosticUrl(candidate.redactedUrl),
  };
}

export async function observeFinalSubmission(options: Readonly<{
  authority: SubmissionAuthority;
  reviewDigest: string;
  verifyImmutableReview(): Promise<boolean>;
  reserveFinalSubmit(
    authority: SubmissionAuthority,
    reviewDigest: string,
  ): Promise<string | undefined>;
  observeAuthority(): Promise<SubmissionAuthority | undefined>;
  observePage(): Promise<PageClassificationObservation>;
  clickFinalSubmit(): Promise<void>;
  adapter: AtsAdapter;
  signal?: AbortSignal;
  now?: () => Date;
}>): Promise<SubmissionObservationResult> {
  const key = `${options.authority.attemptId}:${options.authority.leaseId}`;
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (actionClaims.has(key))
    return { status: "duplicate_blocked", reason: "final submit already claimed" };

  const authorityBeforeReview = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, authorityBeforeReview))
    return { status: "automation_blocked", reason: "submit authority is stale" };
  if (!(await options.verifyImmutableReview()))
    return { status: "automation_blocked", reason: "pre-submit review is invalid" };
  if (cancelled(options.signal)) return { status: "cancelled" };

  const before = await options.observePage();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!before.formPresent || !before.submitControlPresent)
    return { status: "not_submitted", reason: "final submit surface is absent" };
  const authorityBeforeAction = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, authorityBeforeAction))
    return { status: "automation_blocked", reason: "submit authority changed" };

  // Claim in-process before the first await, then require a durable authority reservation.
  actionClaims.add(key);
  const submitActionId = await options.reserveFinalSubmit(
    options.authority,
    options.reviewDigest,
  );
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!submitActionId)
    return { status: "duplicate_blocked", reason: "final submit already reserved" };
  const authorityAfterReservation = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, authorityAfterReservation))
    return {
      status: "automation_blocked",
      reason: "authority changed during submit reservation",
    };
  await options.clickFinalSubmit();
  if (cancelled(options.signal)) return { status: "cancelled" };
  const authorityAfterAction = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, authorityAfterAction))
    return { status: "submission_uncertain", reason: "authority changed after submit" };

  const after = await options.observePage();
  if (cancelled(options.signal)) return { status: "cancelled" };
  const challenge = await options.adapter.classifyChallenge(after);
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (
    challenge.kind === "none" &&
    (after.formPresent || after.submitControlPresent)
  )
    return {
      status: "submission_uncertain",
      reason: "final submit form or control remains present",
    };
  const submittedAt = (options.now?.() ?? new Date()).toISOString();
  const adapterInput: SubmitObservation = {
    ...after,
    submitClicked: true,
    submitActionObserved: true,
    initialUrl: before.url,
    submittedAt,
    challengeKind: challenge.kind,
    responseStatus: finalPost(after)?.status,
  };
  const classification = await options.adapter.classifySubmission(adapterInput);
  if (cancelled(options.signal)) return { status: "cancelled" };
  const authorityAfterAdapter = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, authorityAfterAdapter))
    return { status: "submission_uncertain", reason: "authority changed during classification" };
  if (classification.kind !== "receipt-candidate")
    return {
      status:
        classification.kind === "rejected"
          ? "rejected"
          : classification.kind === "not-submitted"
            ? "not_submitted"
            : "submission_uncertain",
      reason: classification.reason ?? classification.kind,
    };

  const receipt = await options.adapter.observeReceipt(after);
  if (cancelled(options.signal)) return { status: "cancelled" };
  const finalAuthority = await options.observeAuthority();
  if (cancelled(options.signal)) return { status: "cancelled" };
  if (!sameAuthority(options.authority, finalAuthority))
    return { status: "submission_uncertain", reason: "authority changed during receipt observation" };
  if (!receipt)
    return { status: "submission_uncertain", reason: "authoritative receipt not observed" };
  return {
    status: "receipt_candidate",
    observation: {
      authority: options.authority,
      reviewDigest: options.reviewDigest,
      submitActionId,
      submittedAt,
      initialUrl: before.url,
      finalUrl: after.url,
      formPresent: after.formPresent,
      submitControlPresent: after.submitControlPresent,
      validationErrors: bounded(after.validationErrors),
      challengeKind: challenge.kind,
      finalPost: finalPost(after),
      diagnostics: bounded(after.diagnostics),
    },
    receipt,
  };
}
