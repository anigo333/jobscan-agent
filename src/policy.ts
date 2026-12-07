import type { Candidate, Criteria } from "./config.js";
import type { NormalizedJob } from "./sources.js";
export type Reason = { code: string; message: string };
export type Evaluation = {
  decision: "eligible" | "rejected" | "review";
  reasons: Reason[];
};
const rx = (patterns: string[], value: string) =>
  patterns.some((p) => new RegExp(p, "i").test(value));
export function evaluateJob(
  job: NormalizedJob,
  c: Criteria,
  candidate: Candidate,
  now = new Date(),
): Evaluation {
  const rejected: Reason[] = [];
  const review: Reason[] = [];
  const text = `${job.title} ${job.description}`;
  if (!job.canonicalUrl || !/^https:\/\//.test(job.canonicalUrl))
    rejected.push({
      code: "CANONICAL_URL_INVALID",
      message: "A canonical HTTPS apply URL is required",
    });
  if (job.active === false)
    rejected.push({ code: "JOB_INACTIVE", message: "Posting is inactive" });
  if (c.includeTitles.length && !rx(c.includeTitles, job.title))
    rejected.push({
      code: "TITLE_NOT_INCLUDED",
      message: "Title does not match inclusion policy",
    });
  if (rx(c.excludeTitles, job.title))
    rejected.push({
      code: "TITLE_EXCLUDED",
      message: "Title matches exclusion policy",
    });
  if (
    c.excludedCompanies.some(
      (x) => x.toLowerCase() === job.company.toLowerCase(),
    )
  )
    rejected.push({ code: "COMPANY_EXCLUDED", message: "Company is excluded" });
  if (
    c.requiredKeywords.length &&
    !c.requiredKeywords.every((k) =>
      text.toLowerCase().includes(k.toLowerCase()),
    )
  )
    rejected.push({
      code: "KEYWORD_REQUIRED",
      message: "Required keyword is missing",
    });
  if (
    c.excludedKeywords.some((k) => text.toLowerCase().includes(k.toLowerCase()))
  )
    rejected.push({
      code: "KEYWORD_EXCLUDED",
      message: "Excluded keyword found",
    });
  if (job.postedAt) {
    const age = (now.getTime() - new Date(job.postedAt).getTime()) / 86400000;
    if (age > c.postedWithinDays)
      rejected.push({
        code: "POST_TOO_OLD",
        message: "Posting exceeds age policy",
      });
  } else
    review.push({
      code: "POSTED_AT_UNKNOWN",
      message: "Posting date unavailable",
    });
  const compatible = job.locations.some(
    (l) =>
      (l.remote && c.remote) ||
      !l.country ||
      c.countries.includes(l.country) ||
      c.relocation,
  );
  if (!compatible)
    rejected.push({
      code: "LOCATION_INCOMPATIBLE",
      message: "No compatible location",
    });
  if (c.requireWorkAuthorizationMatch) {
    const countries = job.locations
      .map((l) => l.country)
      .filter(Boolean) as string[];
    if (
      countries.length &&
      !countries.some((x) =>
        candidate.workAuthorization.countries.includes(x),
      ) &&
      candidate.workAuthorization.requiresSponsorship
    )
      rejected.push({
        code: "AUTHORIZATION_INCOMPATIBLE",
        message: "Work authorization is incompatible",
      });
  }
  if (c.minimumBase !== undefined) {
    if (!job.compensation?.minimum)
      review.push({
        code: "COMPENSATION_UNKNOWN",
        message: "Required compensation evidence unavailable",
      });
    else if (
      job.compensation.currency !== c.currency ||
      job.compensation.minimum < c.minimumBase
    )
      rejected.push({
        code: "COMPENSATION_BELOW_MINIMUM",
        message: "Compensation does not pass policy",
      });
  }
  return rejected.length
    ? { decision: "rejected", reasons: [...rejected, ...review] }
    : review.length
      ? { decision: "review", reasons: review }
      : { decision: "eligible", reasons: [] };
}
