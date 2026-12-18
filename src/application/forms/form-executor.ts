import { createHash } from "node:crypto";
import type { FactResolution } from "../answers.js";
import type { AtsAdapter, NormalizedControl } from "../adapters/types.js";
import type { BrowserTransport } from "../../browser/runtime.js";
import type { StableLocator } from "../../browser/transport-protocol.js";
import { discoverNormalizedControls } from "./discovery.js";

export type FormExecutionTransport = BrowserTransport;
export type ExecutableFieldPlan = Readonly<{
  control: NormalizedControl;
  authorityKey: string;
  ruleId: string;
  resolution: FactResolution;
  evidenceIds?: readonly string[];
}>;
type AuditAction = "fill" | "select-option" | "autocomplete-option" | "radio-option" | "checkbox" | "checkbox-group";
export type RedactedAnswerAudit = Readonly<{
  answerKey: string;
  provenance: string;
  evidenceIds: readonly string[];
  action: AuditAction;
  result: "committed";
  locatorIdentity: string;
  valueDigest: string;
}>;
type BlockCode = "unresolved_answer" | "disabled_control" | "stale_locator" | "ambiguous_rediscovery" | "readback_mismatch" | "unsupported_required_control" | "unsupported_browser_mechanic" | "ungrounded_option";
export type FormExecutionResult =
  | Readonly<{ status: "executed"; audit: readonly RedactedAnswerAudit[]; revalidate(signal?: AbortSignal): Promise<FormExecutionResult> }>
  | Readonly<{ status: "blocked"; code: BlockCode; audit: readonly RedactedAnswerAudit[]; answerKey: string; provenance?: string; evidenceIds: readonly string[]; locatorIdentity: string }>
  | Readonly<{ status: "cancelled"; audit: readonly RedactedAnswerAudit[] }>;

type Selection = Readonly<{ id: string; label: string }>;
function locatorIdentity(locator: StableLocator): string {
  return `${locator.frame ? `${locator.frame}>>` : ""}${locator.strategy}:${locator.value}`;
}
function valueDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function attribute(name: string, value: string): string {
  return `[${name}=${JSON.stringify(value)}]`;
}
function selector(locator: StableLocator): string | undefined {
  const local = locator.strategy === "css" ? locator.value
    : locator.strategy === "id" ? attribute("id", locator.value)
      : locator.strategy === "name" ? attribute("name", locator.value)
        : locator.strategy === "aria" ? attribute("aria-label", locator.value)
          : locator.strategy === "test-id" ? attribute("data-testid", locator.value)
            : undefined;
  return local ? (locator.frame ? `${locator.frame} >> ${local}` : local) : undefined;
}
function sameLogicalControl(left: NormalizedControl, right: NormalizedControl): boolean {
  return left.kind === right.kind && left.label === right.label && left.groupId === right.groupId
    && left.semantic === right.semantic && left.widget === right.widget;
}
function rediscover(previous: NormalizedControl, controls: readonly NormalizedControl[]) {
  const exact = controls.filter(({ locator }) => locatorIdentity(locator) === locatorIdentity(previous.locator));
  if (exact.length === 1) return { control: exact[0] };
  if (exact.length > 1) return { code: "ambiguous_rediscovery" as const };
  const logical = controls.filter((candidate) => sameLogicalControl(previous, candidate));
  if (logical.length === 1) return { control: logical[0] };
  return { code: logical.length === 0 ? "stale_locator" as const : "ambiguous_rediscovery" as const };
}
function groundedOption(control: NormalizedControl, value: unknown): Selection | undefined {
  const options = control.options ?? [];
  if (typeof value === "boolean") {
    const pattern = value ? /^(?:yes|true)$/i : /^(?:no|false)$/i;
    const matches = options.filter(({ id, label }) => pattern.test(label.trim()) || pattern.test(id.trim()));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const intended = String(value);
  const matches = options.filter(({ id, label }) => id === intended || label === intended);
  return matches.length === 1 ? matches[0] : undefined;
}
function optionLocator(optionId: string): StableLocator | undefined {
  const separator = optionId.indexOf(":");
  if (separator < 1) return undefined;
  const strategy = optionId.slice(0, separator);
  if (!["test-id", "id", "name", "aria", "role", "css"].includes(strategy)) return undefined;
  return { strategy: strategy as StableLocator["strategy"], value: optionId.slice(separator + 1) };
}
function blocked(code: BlockCode, field: ExecutableFieldPlan, audit: readonly RedactedAnswerAudit[], control = field.control): FormExecutionResult {
  return {
    status: "blocked",
    code,
    audit,
    answerKey: field.authorityKey,
    ...(field.resolution.status === "resolved"
      ? { provenance: field.resolution.answer.provenance }
      : {}),
    evidenceIds: [...(field.evidenceIds ?? [])],
    locatorIdentity: locatorIdentity(control.locator),
  };
}
async function discovered(transport: FormExecutionTransport, adapter: AtsAdapter, prior: NormalizedControl) {
  return rediscover(prior, await discoverNormalizedControls(transport, adapter));
}

async function committedReadback(transport: FormExecutionTransport, adapter: AtsAdapter, field: ExecutableFieldPlan, prior: NormalizedControl, signal?: AbortSignal) {
  const committed = await discovered(transport, adapter, prior);
  if (signal?.aborted) return { cancelled: true as const, control: prior };
  if (!committed.control) return { code: committed.code!, control: prior };
  const control = committed.control;
  if (control.disabled || !control.visible) return { code: "disabled_control" as const, control };
  const value = field.resolution.status === "resolved" ? field.resolution.answer.value : undefined;
  let matches = false;
  if (control.kind === "radio") {
    const option = groundedOption(control, value);
    matches = Boolean(option && control.options?.find(({ id }) => id === option.id)?.selected);
  } else if (control.kind === "checkbox-group" && control.groupId && control.options) {
    const intended = new Set(value as readonly string[]);
    matches = control.options.every((option) => option.selected === (intended.has(option.id) || intended.has(option.label)));
  } else if (control.kind === "checkbox-group") matches = control.checked === value;
  else if ((control.kind === "select" || control.widget === "react-select") && control.options) {
    const option = groundedOption(control, value);
    matches = Boolean(option && control.options.find(({ id }) => id === option.id)?.selected);
  } else {
    const target = selector(control.locator);
    if (!target) return { code: "unsupported_browser_mechanic" as const, control };
    if (signal?.aborted) return { cancelled: true as const, control };
    try { matches = (await transport.read(target)) === String(value); }
    catch { return signal?.aborted ? { cancelled: true as const, control } : { code: "stale_locator" as const, control }; }
    if (signal?.aborted) return { cancelled: true as const, control };
  }
  return matches ? { control } : { code: "readback_mismatch" as const, control };
}

export async function executeGroundedFields(options: Readonly<{
  transport: FormExecutionTransport;
  adapter: AtsAdapter;
  fields: readonly ExecutableFieldPlan[];
  signal?: AbortSignal;
}>): Promise<FormExecutionResult> {
  const audit: RedactedAnswerAudit[] = [];
  for (const field of options.fields) {
    if (options.signal?.aborted) return { status: "cancelled", audit };
    if (field.resolution.status !== "resolved") return blocked("unresolved_answer", field, audit);
    const initial = await discovered(options.transport, options.adapter, field.control);
    if (options.signal?.aborted) return { status: "cancelled", audit };
    if (!initial.control) return blocked(initial.code!, field, audit);
    let control = initial.control;
    if (control.disabled || !control.visible) return blocked("disabled_control", field, audit, control);
    const value = field.resolution.answer.value;
    let action: AuditAction;
    try {
      if (options.signal?.aborted) return { status: "cancelled", audit };
      if (control.kind === "text" || control.kind === "textarea") {
        if (control.widget === "react-select" && control.options) {
          const option = groundedOption(control, value);
          const target = selector(control.locator);
          if (!option) return blocked("ungrounded_option", field, audit, control);
          if (!target || !options.transport.selectListboxOption) return blocked("unsupported_browser_mechanic", field, audit, control);
          await options.transport.selectListboxOption(target, option.label);
          action = "autocomplete-option";
        } else {
          const target = selector(control.locator);
          if (!target || !["string", "number", "boolean"].includes(typeof value)) return blocked("unsupported_required_control", field, audit, control);
          await options.transport.fill(target, String(value));
          action = "fill";
        }
      } else if (control.kind === "select") {
        const option = groundedOption(control, value);
        const target = selector(control.locator);
        if (!option) return blocked("ungrounded_option", field, audit, control);
        if (!target || !options.transport.select) return blocked("unsupported_browser_mechanic", field, audit, control);
        await options.transport.select(target, option.id);
        action = "select-option";
      } else if (control.kind === "radio") {
        const option = groundedOption(control, value);
        const optionTarget = option && optionLocator(option.id);
        const target = optionTarget && selector({ ...optionTarget, ...(control.locator.frame ? { frame: control.locator.frame } : {}) });
        if (!option) return blocked("ungrounded_option", field, audit, control);
        if (!target || !options.transport.check) return blocked("unsupported_browser_mechanic", field, audit, control);
        await options.transport.check(target, true);
        action = "radio-option";
      } else if (control.kind === "checkbox-group") {
        if (control.groupId && control.options) {
          if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return blocked("ungrounded_option", field, audit, control);
          const selected = new Set(value);
          if (selected.size !== value.length || value.some((item) => !groundedOption(control, item))) return blocked("ungrounded_option", field, audit, control);
          if (!options.transport.check) return blocked("unsupported_browser_mechanic", field, audit, control);
          for (const option of control.options) {
            if (options.signal?.aborted) return { status: "cancelled", audit };
            const optionTarget = optionLocator(option.id);
            const target = optionTarget && selector({ ...optionTarget, ...(control.locator.frame ? { frame: control.locator.frame } : {}) });
            if (!target) return blocked("unsupported_browser_mechanic", field, audit, control);
            await options.transport.check(target, selected.has(option.label) || selected.has(option.id));
          }
          action = "checkbox-group";
        } else {
          const target = selector(control.locator);
          if (typeof value !== "boolean") return blocked("ungrounded_option", field, audit, control);
          if (!target || !options.transport.check) return blocked("unsupported_browser_mechanic", field, audit, control);
          await options.transport.check(target, value);
          action = "checkbox";
        }
      } else return blocked("unsupported_required_control", field, audit, control);
    } catch {
      if (options.signal?.aborted) return { status: "cancelled", audit };
      return blocked("stale_locator", field, audit, control);
    }
    if (options.signal?.aborted) return { status: "cancelled", audit };
    const committed = await committedReadback(options.transport, options.adapter, field, control, options.signal);
    if (committed.cancelled) return { status: "cancelled", audit };
    if (committed.code) return blocked(committed.code, field, audit, committed.control);
    control = committed.control;
    audit.push({ answerKey: field.authorityKey, provenance: field.resolution.answer.provenance, evidenceIds: [...(field.evidenceIds ?? [])], action, result: "committed", locatorIdentity: locatorIdentity(control.locator), valueDigest: valueDigest(value) });
  }
  const revalidate = async (signal = options.signal): Promise<FormExecutionResult> => {
    for (const field of options.fields) {
      if (signal?.aborted) return { status: "cancelled", audit };
      const committed = await committedReadback(options.transport, options.adapter, field, field.control, signal);
      if (committed.cancelled || signal?.aborted) return { status: "cancelled", audit };
      if (committed.code) return blocked(committed.code, field, audit, committed.control);
    }
    return { status: "executed", audit, revalidate };
  };
  return revalidate();
}
