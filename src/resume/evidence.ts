import type { ProfileFact } from "../onboarding/profiles.js";

export type ClaimBoundary = "exact" | "permitted_variant";

export type EvidenceClaim = {
  evidenceId: string;
  text: string;
};

export type ResolvedEvidenceClaim = {
  evidenceId: string;
  text: string;
  fact: ProfileFact;
  boundary: ClaimBoundary;
};

export type RequirementClassification =
  | {
      requirement: string;
      classification: "supported";
      evidenceIds: string[];
      boundary: ClaimBoundary;
    }
  | {
      requirement: string;
      classification: "prohibited_inference" | "unsupported";
      evidenceIds: [];
    };

function claimText(fact: ProfileFact) {
  if (typeof fact.value === "string") return fact.value;
  if (Array.isArray(fact.value)) return fact.value.join(", ");
  return String(fact.value);
}

function normalized(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

function isOwnedResumeEvidence(profile: string, fact: ProfileFact) {
  return (
    fact.authority === "verified" &&
    fact.ownership?.profile === profile &&
    (fact.field === "identity.name" || fact.field.startsWith("resume."))
  );
}

export function selectResumeEvidence(profile: string, facts: ProfileFact[]) {
  return facts
    .filter((fact) => isOwnedResumeEvidence(profile, fact))
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export function resolveEvidenceClaim(
  profile: string,
  facts: ProfileFact[],
  claim: EvidenceClaim,
): ResolvedEvidenceClaim {
  const fact = selectResumeEvidence(profile, facts).find(
    (candidate) => candidate.id === claim.evidenceId,
  );
  if (!fact)
    throw new Error(`evidence is not verified and owned: ${claim.evidenceId}`);

  const text = normalized(claim.text);
  const exact = normalized(claimText(fact));
  const boundary =
    text === exact
      ? "exact"
      : (fact.allowedVariants ?? []).some(
            (variant) => normalized(variant) === text,
          )
        ? "permitted_variant"
        : undefined;
  if (!boundary)
    throw new Error(`claim wording is outside evidence boundary: ${fact.id}`);
  if (
    (fact.prohibitedInferences ?? []).some((inference) =>
      text.includes(normalized(inference)),
    )
  )
    throw new Error(`claim wording uses prohibited inference: ${fact.id}`);
  return { evidenceId: fact.id, text: claim.text, fact, boundary };
}

export function classifyRequirements(
  profile: string,
  facts: ProfileFact[],
  requirements: string[],
): RequirementClassification[] {
  const evidence = selectResumeEvidence(profile, facts);
  return requirements.map((requirement) => {
    const supported = evidence.flatMap((fact) => {
      try {
        return [
          resolveEvidenceClaim(profile, evidence, {
            evidenceId: fact.id,
            text: requirement,
          }),
        ];
      } catch {
        return [];
      }
    });
    if (supported.length)
      return {
        requirement,
        classification: "supported" as const,
        evidenceIds: supported.map((claim) => claim.evidenceId),
        boundary: supported[0]!.boundary,
      };

    const requirementText = normalized(requirement);
    if (
      evidence.some((fact) =>
        (fact.prohibitedInferences ?? []).some((inference) =>
          requirementText.includes(normalized(inference)),
        ),
      )
    )
      return {
        requirement,
        classification: "prohibited_inference" as const,
        evidenceIds: [] as [],
      };
    return {
      requirement,
      classification: "unsupported" as const,
      evidenceIds: [] as [],
    };
  });
}
