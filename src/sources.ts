export type DiscoveryMode = "public-api" | "html" | "browser";
export type SourceCapabilities = {
  discoveryMode: DiscoveryMode;
  stability: "documented" | "undocumented" | "dom-dependent";
  supportsCanonicalDetail: boolean;
  supportsCompensation: boolean;
  supportsPostedAt: boolean;
  supportsApplication: string | null;
  requiredDomains: string[];
  browserRequired: boolean;
};
export type NormalizedJob = {
  id: string;
  provider: string;
  sourceKey: string;
  title: string;
  company: string;
  canonicalUrl: string;
  requisition?: string;
  description: string;
  locations: Array<{
    country?: string;
    region?: string;
    city?: string;
    remote?: boolean;
  }>;
  postedAt?: string;
  compensation?: { currency: string; minimum?: number; maximum?: number };
  active?: boolean;
};
export type SourceAdapter = {
  name: string;
  capabilities: SourceCapabilities;
  fetch(
    source: { key: string; options: Record<string, unknown> },
    ctx: { fetch: typeof fetch },
  ): Promise<NormalizedJob[]>;
  parse(
    payload: unknown,
    source: { key: string; options: Record<string, unknown> },
  ): NormalizedJob[];
};
type Definition = readonly [
  string,
  DiscoveryMode,
  "documented" | "undocumented" | "dom-dependent",
  string,
  string | null,
];
const definitions: Definition[] = [
  [
    "greenhouse",
    "public-api",
    "documented",
    "boards-api.greenhouse.io",
    "greenhouse",
  ],
  ["ashby", "public-api", "documented", "api.ashbyhq.com", "ashby"],
  ["lever", "public-api", "documented", "api.lever.co", "lever"],
  ["workday", "html", "undocumented", "myworkdayjobs.com", "workday"],
  ["oracle-hcm", "html", "undocumented", "oraclecloud.com", "oracle-hcm"],
  ["google-careers", "browser", "dom-dependent", "google.com", "custom"],
  ["amazon-jobs", "html", "undocumented", "amazon.jobs", "amazon-jobs"],
  ["apple-jobs", "browser", "dom-dependent", "jobs.apple.com", "custom"],
  ["netflix-careers", "html", "undocumented", "jobs.netflix.com", "custom"],
  ["shopify-careers", "html", "undocumented", "shopify.com", "custom"],
  ["yc-jobs", "html", "undocumented", "ycombinator.com", "custom"],
  [
    "hacker-news-who-is-hiring",
    "public-api",
    "documented",
    "hn.algolia.com",
    null,
  ],
  ["builtin", "browser", "dom-dependent", "builtin.com", "custom"],
];
const supportedPublic = new Set([
  "greenhouse",
  "ashby",
  "lever",
  "hacker-news-who-is-hiring",
]);
function text(value: unknown): string {
  return value == null ? "" : String(value);
}
function identity(provider: string, sourceKey: string, externalId: unknown) {
  return `${provider}:${sourceKey}:${text(externalId)}`;
}
function location(value: unknown) {
  const city = text(value);
  return [{ city, remote: /remote/i.test(city) }];
}
function plainText(value: unknown) {
  return text(value)
    .replace(/<p\b[^>]*>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
}
function parseHackerNewsHit(
  r: any,
  source: { key: string; options: Record<string, unknown> },
): NormalizedJob {
  const description = plainText(r.comment_text ?? r.story_text);
  const heading = description.split("\n", 1)[0] ?? "";
  const fields = heading
    .split("|")
    .map((field) => field.trim())
    .filter(Boolean);
  const company = fields[0] || text(source.options.company ?? source.key);
  const title = fields[1] || heading || "Unspecified role";
  const place = fields.slice(2).join(" | ");
  return {
    id: identity("hacker-news-who-is-hiring", source.key, r.objectID),
    provider: "hacker-news-who-is-hiring",
    sourceKey: source.key,
    title,
    company,
    canonicalUrl: `https://news.ycombinator.com/item?id=${text(r.objectID)}`,
    requisition: text(r.objectID),
    description,
    locations: location(place),
    postedAt: r.created_at,
  };
}
function parseProvider(
  name: string,
  payload: any,
  source: { key: string; options: Record<string, unknown> },
): NormalizedJob[] {
  const company = text(source.options.company ?? source.key);
  if (name === "greenhouse")
    return (Array.isArray(payload?.jobs) ? payload.jobs : []).map((r: any) => ({
      id: identity(name, source.key, r.id),
      provider: name,
      sourceKey: source.key,
      title: text(r.title),
      company,
      canonicalUrl: text(r.absolute_url),
      requisition:
        r.requisition_id == null ? undefined : text(r.requisition_id),
      description: text(r.content),
      locations: location(r.location?.name),
      postedAt: r.updated_at,
    }));
  if (name === "ashby")
    return (Array.isArray(payload?.jobs) ? payload.jobs : []).map((r: any) => ({
      id: identity(name, source.key, r.id ?? r.jobUrl),
      provider: name,
      sourceKey: source.key,
      title: text(r.title),
      company,
      canonicalUrl: text(r.jobUrl ?? r.applyUrl),
      requisition: r.id == null ? undefined : text(r.id),
      description: text(r.descriptionHtml ?? r.descriptionPlain),
      locations: location(r.location),
      postedAt: r.publishedAt,
    }));
  if (name === "lever")
    return (Array.isArray(payload) ? payload : []).map((r: any) => ({
      id: identity(name, source.key, r.id),
      provider: name,
      sourceKey: source.key,
      title: text(r.text),
      company,
      canonicalUrl: text(r.hostedUrl ?? r.applyUrl),
      requisition: r.id == null ? undefined : text(r.id),
      description: text(r.descriptionPlain ?? r.description),
      locations: location(r.categories?.location),
      postedAt:
        typeof r.createdAt === "number"
          ? new Date(r.createdAt).toISOString()
          : r.createdAt,
    }));
  if (name === "hacker-news-who-is-hiring")
    return (Array.isArray(payload?.hits) ? payload.hits : []).map((r: any) =>
      parseHackerNewsHit(r, source),
    );
  throw new Error(`ADAPTER_NOT_IMPLEMENTED:${name}`);
}
function adapter([
  name,
  mode,
  stability,
  domain,
  application,
]: Definition): SourceAdapter {
  const capabilities: SourceCapabilities = {
    discoveryMode: mode,
    stability,
    supportsCanonicalDetail: supportedPublic.has(name),
    supportsCompensation: false,
    supportsPostedAt: supportedPublic.has(name),
    supportsApplication: application,
    requiredDomains: [domain],
    browserRequired: mode === "browser",
  };
  return {
    name,
    capabilities,
    parse(payload, source) {
      return parseProvider(name, payload, source);
    },
    async fetch(source, ctx) {
      if (mode === "browser")
        throw new Error(`BROWSER_WORKER_REQUIRED:${name}`);
      if (mode === "html") throw new Error(`HTML_WORKER_REQUIRED:${name}`);
      if (!supportedPublic.has(name))
        throw new Error(`ADAPTER_NOT_IMPLEMENTED:${name}`);
      const url = text(source.options.url);
      if (!url) throw new Error(`SOURCE_URL_REQUIRED:${name}`);
      const parsed = new URL(url);
      if (
        !capabilities.requiredDomains.some(
          (d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`),
        )
      )
        throw new Error(`SOURCE_DOMAIN_NOT_ALLOWED:${name}`);
      const res = await ctx.fetch(url);
      if (!res.ok) throw new Error(`HTTP_${res.status}:${name}`);
      return parseProvider(name, await res.json(), source);
    },
  };
}
export const sourceRegistry = new Map<string, SourceAdapter>(
  definitions.map((definition) => [definition[0], adapter(definition)]),
);
