import type { FactResolution, AuthoritativeAnswers } from "../answers.js";
import type { NormalizedControl } from "../adapters/types.js";

export type FieldMappingRule = Readonly<{
  id: string;
  source: "generic";
  specificity: number;
  authorityKey: string;
  safety: "ordinary" | "protected";
  matches(control: Readonly<{ label: string | null; semantic?: NormalizedControl["semantic"] }>): boolean;
}>;

export type EmployerFieldMappingRule = Readonly<{
  id: string;
  source: "employer";
  specificity: number;
  authorityKey: string;
  matches(control: Readonly<{ label: string | null; semantic?: NormalizedControl["semantic"] }>): boolean;
}>;

export type FieldMappingDecision =
  | Readonly<{
      status: "mapped";
      authorityKey: string;
      ruleId: string;
      resolution: FactResolution;
    }>
  | Readonly<{
      status: "blocked_unknown_required";
      code: "unknown_required_field";
      control: ControlDiagnostic;
    }>
  | Readonly<{
      status: "skipped_unknown_optional";
      code: "unknown_optional_field";
      control: ControlDiagnostic;
    }>
  | Readonly<{
      status: "blocked_policy_conflict";
      code: "generic_safety_policy_conflict";
      genericAuthorityKey: string;
      employerRuleId: string;
    }>;

type ControlDiagnostic = Readonly<{
  kind: NormalizedControl["kind"];
  label: string | null;
  required: boolean;
}>;

const normalizedLabel = (label: string | null) => label?.replace(/\s+/g, " ").trim() ?? "";
const labelMatches = (pattern: RegExp) => (control: { label: string | null }) =>
  pattern.test(normalizedLabel(control.label));

export const genericFieldMappingRules: readonly FieldMappingRule[] = [
  {
    id: "sponsorship-explanation",
    source: "generic",
    specificity: 1000,
    authorityKey: "legal.sponsorship_explanation",
    safety: "protected",
    matches: labelMatches(/\b(?:explain|describe|details?|additional information)\b[\s\S]*\bsponsor(?:ship|ed)?\b|\bsponsor(?:ship|ed)?\b[\s\S]*\b(?:explain|describe|details?|additional information|why)\b/i),
  },
  {
    id: "work-authorized-country",
    source: "generic",
    specificity: 990,
    authorityKey: "legal.work_authorized.ca",
    safety: "protected",
    matches: labelMatches(/\b(?:authorized|authorised|right|eligible)\b[\s\S]*\bwork\b[\s\S]*\b(?:canada|canadian)\b|\b(?:canada|canadian)\b[\s\S]*\b(?:authorized|authorised|right|eligible)\b[\s\S]*\bwork\b/i),
  },
  {
    id: "pronouns-free-text",
    source: "generic",
    specificity: 980,
    authorityKey: "eeo.pronouns",
    safety: "protected",
    matches: labelMatches(/^\s*(?:preferred\s+)?pronouns?(?:\s*\(\s*free\s*text\s*\))?\s*$/i),
  },
  {
    id: "privacy-consent",
    source: "generic",
    specificity: 970,
    authorityKey: "application.privacy_consent",
    safety: "protected",
    matches: ({ label, semantic }) =>
      semantic === "privacy" ||
      /^(?:i\s+)?(?:consent|agree|acknowledge)(?:\s+to)?\s+(?:the\s+)?(?:collection|processing|use|retention|storage|transfer)?\s*(?:of\s+)?(?:my\s+)?(?:personal\s+data|personal\s+information|privacy\s+(?:policy|notice))\.?$/i.test(normalizedLabel(label)),
  },
  {
    id: "terms-consent",
    source: "generic",
    specificity: 960,
    authorityKey: "application.terms_consent",
    safety: "protected",
    matches: labelMatches(/^(?:i\s+)?(?:consent|agree|acknowledge)(?:\s+to)?\s+(?:the\s+)?terms(?:\s+and\s+conditions)?\.?$/i),
  },
  {
    id: "communication-email-opt-in",
    source: "generic",
    specificity: 950,
    authorityKey: "application.communication.email_opt_in",
    safety: "ordinary",
    matches: labelMatches(/\b(?:email|e-mail)\b[\s\S]*\b(?:job|career|recruit(?:ing|er)?|message|update|notification)s?\b[\s\S]*\b(?:opt[ -]?in|consent|agree|receive|subscribe)\b|\b(?:opt[ -]?in|consent|agree|receive|subscribe)\b[\s\S]*\b(?:email|e-mail)\b[\s\S]*\b(?:job|career|recruit(?:ing|er)?|message|update|notification)s?\b/i),
  },
  {
    id: "communication-sms-opt-in",
    source: "generic",
    specificity: 940,
    authorityKey: "application.communication.sms_opt_in",
    safety: "ordinary",
    matches: labelMatches(/\b(?:sms|text(?:\s+message)?s?|mobile)\b[\s\S]*\b(?:job|career|recruit(?:ing|er)?|message|update|notification)s?\b[\s\S]*\b(?:opt[ -]?in|consent|agree|receive|subscribe)\b|\b(?:opt[ -]?in|consent|agree|receive|subscribe)\b[\s\S]*\b(?:sms|text(?:\s+message)?s?|mobile)\b[\s\S]*\b(?:job|career|recruit(?:ing|er)?|message|update|notification)s?\b/i),
  },
  {
    id: "current-company",
    source: "generic",
    specificity: 930,
    authorityKey: "application.current_company",
    safety: "ordinary",
    matches: labelMatches(/^(?:current|present)\s+(?:company|employer|organization|organisation)$/i),
  },
  {
    id: "requires-sponsorship",
    source: "generic",
    specificity: 900,
    authorityKey: "legal.requires_sponsorship",
    safety: "protected",
    matches: labelMatches(/\b(?:require|need|requiring|needing)\b[\s\S]*\b(?:visa|immigration|employment)?\s*sponsor(?:ship|ed)?\b|\bsponsor(?:ship|ed)?\b[\s\S]*\b(?:now|future|require|need)\b/i),
  },
  {
    id: "work-authorized-generic",
    source: "generic",
    specificity: 890,
    authorityKey: "legal.work_authorized",
    safety: "protected",
    matches: labelMatches(/\b(?:authorized|authorised|right|eligible)\b[\s\S]*\bwork\b|\blegally\s+work\b/i),
  },
  {
    id: "eeo-gender",
    source: "generic",
    specificity: 880,
    authorityKey: "eeo.gender",
    safety: "protected",
    matches: labelMatches(/\b(?:gender|sex)\b/i),
  },
  {
    id: "compensation-expectation",
    source: "generic",
    specificity: 870,
    authorityKey: "application.compensation_expectation",
    safety: "protected",
    matches: labelMatches(/\b(?:desired|expected|expectation|requirement|target)\b[\s\S]*\b(?:salary|compensation|pay)\b|\b(?:salary|compensation|pay)\b[\s\S]*\b(?:desired|expected|expectation|requirement|target)\b/i),
  },
];

export function assertFieldMappingRules(rules: readonly FieldMappingRule[]): void {
  const ids = new Set<string>();
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]!;
    if (ids.has(rule.id)) throw new TypeError(`field mapping rule id collision: ${rule.id}`);
    ids.add(rule.id);
    const previous = rules[index - 1];
    if (previous && previous.specificity < rule.specificity)
      throw new TypeError(`field mapping specificity order violation: ${previous.id} before ${rule.id}`);
    const collision = rules.slice(0, index).find(
      (candidate) => candidate.specificity === rule.specificity && candidate.matches === rule.matches,
    );
    if (collision)
      throw new TypeError(`field mapping rule collision: ${collision.id} and ${rule.id}`);
  }
}

assertFieldMappingRules(genericFieldMappingRules);

function diagnostic(control: NormalizedControl): ControlDiagnostic {
  return { kind: control.kind, label: control.label, required: control.required };
}

export function mapNormalizedControl(
  control: NormalizedControl,
  answers: AuthoritativeAnswers,
  options: Readonly<{ employerRules?: readonly EmployerFieldMappingRule[] }> = {},
): FieldMappingDecision {
  const observed = { label: control.label, semantic: control.semantic };
  const generic = genericFieldMappingRules.find((rule) => rule.matches(observed));
  const employer = [...(options.employerRules ?? [])]
    .sort((left, right) => right.specificity - left.specificity || left.id.localeCompare(right.id))
    .find((rule) => rule.matches(observed));

  if (generic?.safety === "protected" && employer && employer.authorityKey !== generic.authorityKey)
    return {
      status: "blocked_policy_conflict",
      code: "generic_safety_policy_conflict",
      genericAuthorityKey: generic.authorityKey,
      employerRuleId: employer.id,
    };

  const selected = generic ?? employer;
  if (selected)
    return {
      status: "mapped",
      authorityKey: selected.authorityKey,
      ruleId: selected.id,
      resolution: answers.resolveFact(selected.authorityKey),
    };

  if (control.required)
    return {
      status: "blocked_unknown_required",
      code: "unknown_required_field",
      control: diagnostic(control),
    };
  return {
    status: "skipped_unknown_optional",
    code: "unknown_optional_field",
    control: diagnostic(control),
  };
}
