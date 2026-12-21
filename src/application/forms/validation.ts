import type { AtsAdapter, NormalizedControl } from "../adapters/types.js";
import type { BrowserTransport } from "../../browser/runtime.js";
import type { StableLocator } from "../../browser/transport-protocol.js";
import type {
  ExecutableFieldPlan,
  FormExecutionResult,
} from "./form-executor.js";
import type { UploadResult } from "./uploads.js";
import { discoverNormalizedControls } from "./discovery.js";

export type ValidationBlockCode =
  | "unknown_required"
  | "required_unresolved"
  | "policy_mismatch"
  | "disabled_control"
  | "stale_locator"
  | "ambiguous_rediscovery"
  | "hidden_required"
  | "hidden_legal"
  | "challenge_present"
  | "unsupported_required_control"
  | "committed_state_reset"
  | "page_validation_error"
  | "unsupported_browser_mechanic";
export type ValidationResult =
  | Readonly<{ status: "validated"; repairAttempts: 0 | 1 }>
  | Readonly<{
      status: "blocked";
      code: ValidationBlockCode;
      controlIdentity?: string;
      repairAttempts: 0 | 1;
    }>
  | Readonly<{ status: "cancelled"; repairAttempts: 0 | 1 }>;
type CommittedFields = Extract<FormExecutionResult, { status: "executed" }>;
type CommittedUploads = Extract<UploadResult, { status: "uploaded" }>;
type RepairResult = Readonly<{
  committedFields: CommittedFields;
  committedUploads?: CommittedUploads;
}>;
export type ValidationOptions = Readonly<{
  transport: BrowserTransport;
  adapter: AtsAdapter;
  fields: readonly ExecutableFieldPlan[];
  committedFields: CommittedFields;
  committedUploads?: CommittedUploads;
  signal?: AbortSignal;
  repair?: () => Promise<RepairResult>;
}>;

const identity = (locator: StableLocator) =>
  `${locator.frame ? `${locator.frame}>>` : ""}${locator.strategy}:${locator.value}`;
function sameLogicalControl(
  left: NormalizedControl,
  right: NormalizedControl,
): boolean {
  return (
    left.kind === right.kind &&
    left.label === right.label &&
    left.groupId === right.groupId &&
    left.semantic === right.semantic &&
    left.widget === right.widget
  );
}
const intended = (field: ExecutableFieldPlan) =>
  field.resolution.status === "resolved"
    ? field.resolution.answer.value
    : undefined;
const isLegal = (field: ExecutableFieldPlan, control: NormalizedControl) =>
  control.semantic === "consent" ||
  /(?:terms|legal|attest|privacy_consent)/i.test(field.authorityKey);
const isCommunication = (field: ExecutableFieldPlan) =>
  /^application\.communication\.(?:email|sms)_opt_in$/.test(field.authorityKey);
function selected(control: NormalizedControl): boolean {
  if (control.kind === "checkbox-group" || control.kind === "radio")
    return control.groupId && control.options
      ? control.options.some((option) => option.selected)
      : control.checked === true;
  if (control.kind === "select" || control.widget === "react-select")
    return control.options?.some((option) => option.selected) === true;
  return true;
}
function block(
  code: ValidationBlockCode,
  repairAttempts: 0 | 1,
  control?: NormalizedControl,
): ValidationResult {
  return {
    status: "blocked",
    code,
    ...(control ? { controlIdentity: identity(control.locator) } : {}),
    repairAttempts,
  };
}
function plannedControls(
  fields: readonly ExecutableFieldPlan[],
  controls: readonly NormalizedControl[],
  committedUploads: CommittedUploads | undefined,
  repairAttempts: 0 | 1,
): ValidationResult | Map<ExecutableFieldPlan, NormalizedControl> {
  const matched = new Map<ExecutableFieldPlan, NormalizedControl>();
  const claimed = new Set<NormalizedControl>();
  for (const field of fields) {
    const exact = controls.filter(
      (control) =>
        identity(control.locator) === identity(field.control.locator),
    );
    const logical = controls.filter((control) =>
      sameLogicalControl(field.control, control),
    );
    if (exact.length > 1 || (exact.length === 0 && logical.length > 1))
      return block("ambiguous_rediscovery", repairAttempts, field.control);
    const control =
      exact.length === 1
        ? exact[0]
        : logical.length === 1
          ? logical[0]
          : undefined;
    if (!control) return block("stale_locator", repairAttempts, field.control);
    if (control.disabled)
      return block("disabled_control", repairAttempts, control);
    if (!control.visible)
      return block(
        isLegal(field, control) ? "hidden_legal" : "hidden_required",
        repairAttempts,
        control,
      );
    if (field.resolution.status !== "resolved")
      return block("required_unresolved", repairAttempts, control);
    if (
      (isLegal(field, control) || isCommunication(field)) &&
      typeof intended(field) === "boolean" &&
      selected(control) !== intended(field)
    )
      return block("policy_mismatch", repairAttempts, control);
    if (control.required && !selected(control))
      return block("required_unresolved", repairAttempts, control);
    matched.set(field, control);
    claimed.add(control);
  }
  for (const control of controls) {
    if (claimed.has(control)) continue;
    if (control.semantic === "captcha")
      return block("challenge_present", repairAttempts, control);
    if (
      control.kind === "file" &&
      (control.semantic === "resume" || control.semantic === "cover-letter") &&
      committedUploads?.audit.some(({ role }) => role === control.semantic)
    )
      continue;
    if (control.kind === "hidden") {
      if (control.semantic === "consent")
        return block("hidden_legal", repairAttempts, control);
      if (control.required)
        return block("hidden_required", repairAttempts, control);
      continue;
    }
    if (control.kind === "submit" && !control.required) continue;
    if (control.required)
      return block(
        control.kind === "submit"
          ? "unsupported_required_control"
          : "unknown_required",
        repairAttempts,
        control,
      );
  }
  return matched;
}
function fieldFailure(
  result: Exclude<FormExecutionResult, { status: "executed" }>,
  fields: readonly ExecutableFieldPlan[],
  repairAttempts: 0 | 1,
): { result: ValidationResult; repairable: boolean } {
  if (result.status === "cancelled")
    return {
      result: { status: "cancelled", repairAttempts },
      repairable: false,
    };
  const field = fields.find(
    (candidate) => candidate.authorityKey === result.answerKey,
  );
  if (field && (isLegal(field, field.control) || isCommunication(field)))
    return {
      result: block("policy_mismatch", repairAttempts, field.control),
      repairable: false,
    };
  const direct: Partial<Record<typeof result.code, ValidationBlockCode>> = {
    disabled_control: "disabled_control",
    stale_locator: "stale_locator",
    ambiguous_rediscovery: "ambiguous_rediscovery",
    unsupported_required_control: "unsupported_required_control",
    unsupported_browser_mechanic: "unsupported_browser_mechanic",
    unresolved_answer: "required_unresolved",
    ungrounded_option: "policy_mismatch",
  };
  const code = direct[result.code] ?? "committed_state_reset";
  return {
    result: block(code, repairAttempts, field?.control),
    repairable: code === "committed_state_reset",
  };
}
async function validatePass(
  options: ValidationOptions,
  committedFields: CommittedFields,
  committedUploads: CommittedUploads | undefined,
  repairAttempts: 0 | 1,
): Promise<{ result: ValidationResult; repairable: boolean }> {
  if (options.signal?.aborted)
    return {
      result: { status: "cancelled", repairAttempts },
      repairable: false,
    };
  let controls: readonly NormalizedControl[];
  try {
    controls = await discoverNormalizedControls(
      options.transport,
      options.adapter,
    );
  } catch {
    return options.signal?.aborted
      ? { result: { status: "cancelled", repairAttempts }, repairable: false }
      : {
          result: block("unsupported_browser_mechanic", repairAttempts),
          repairable: false,
        };
  }
  if (options.signal?.aborted)
    return {
      result: { status: "cancelled", repairAttempts },
      repairable: false,
    };
  const census = plannedControls(
    options.fields,
    controls,
    committedUploads,
    repairAttempts,
  );
  if (!(census instanceof Map)) return { result: census, repairable: false };
  const fieldState = await committedFields.revalidate(options.signal);
  if (options.signal?.aborted)
    return {
      result: { status: "cancelled", repairAttempts },
      repairable: false,
    };
  if (fieldState.status !== "executed")
    return fieldFailure(fieldState, options.fields, repairAttempts);
  if (committedUploads) {
    const uploadState = await committedUploads.revalidate(options.signal);
    if (options.signal?.aborted)
      return {
        result: { status: "cancelled", repairAttempts },
        repairable: false,
      };
    if (uploadState.status === "cancelled")
      return {
        result: { status: "cancelled", repairAttempts },
        repairable: false,
      };
    if (uploadState.status !== "uploaded")
      return {
        result: block("committed_state_reset", repairAttempts),
        repairable: ["missing_readback", "readback_mismatch"].includes(
          uploadState.code,
        ),
      };
  }
  if (!options.transport.observePage)
    return {
      result: block("unsupported_browser_mechanic", repairAttempts),
      repairable: false,
    };
  let page;
  try {
    page = await options.transport.observePage();
  } catch {
    return options.signal?.aborted
      ? { result: { status: "cancelled", repairAttempts }, repairable: false }
      : {
          result: block("unsupported_browser_mechanic", repairAttempts),
          repairable: false,
        };
  }
  if (options.signal?.aborted)
    return {
      result: { status: "cancelled", repairAttempts },
      repairable: false,
    };
  if (page.validationErrors.length > 0)
    return {
      result: block("page_validation_error", repairAttempts),
      repairable: false,
    };
  return { result: { status: "validated", repairAttempts }, repairable: false };
}
export async function validateApplicationForm(
  options: ValidationOptions,
): Promise<ValidationResult> {
  const initial = await validatePass(
    options,
    options.committedFields,
    options.committedUploads,
    0,
  );
  if (
    initial.result.status !== "blocked" ||
    !initial.repairable ||
    !options.repair
  )
    return initial.result;
  if (options.signal?.aborted)
    return { status: "cancelled", repairAttempts: 0 };
  let repaired: RepairResult;
  try {
    repaired = await options.repair();
  } catch (error) {
    if (options.signal?.aborted)
      return { status: "cancelled", repairAttempts: 1 };
    throw error;
  }
  if (options.signal?.aborted)
    return { status: "cancelled", repairAttempts: 1 };
  return (
    await validatePass(
      options,
      repaired.committedFields,
      repaired.committedUploads,
      1,
    )
  ).result;
}
