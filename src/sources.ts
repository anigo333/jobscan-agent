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
const definitions: [
  string,
  DiscoveryMode,
  "documented" | "undocumented" | "dom-dependent",
  string,
  string | null,
][] = [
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
function generic(
  name: string,
  mode: DiscoveryMode,
  stability: any,
  domain: string,
  application: string | null,
): SourceAdapter {
  const capabilities: SourceCapabilities = {
    discoveryMode: mode,
    stability,
    supportsCanonicalDetail: true,
    supportsCompensation: false,
    supportsPostedAt: true,
    supportsApplication: application,
    requiredDomains: [domain],
    browserRequired: mode === "browser",
  };
  return {
    name,
    capabilities,
    parse(payload, source) {
      const rows = Array.isArray(payload)
        ? payload
        : ((payload as any)?.jobs ?? (payload as any)?.results ?? []);
      return rows.map((r: any, i: number) => ({
        id: String(r.id ?? r.jobId ?? r.requisitionId ?? `${source.key}-${i}`),
        provider: name,
        sourceKey: source.key,
        title: String(r.title ?? r.name ?? ""),
        company: String(
          r.company ?? r.organization ?? source.options.company ?? source.key,
        ),
        canonicalUrl: String(
          r.absolute_url ?? r.hostedUrl ?? r.applyUrl ?? r.url ?? "",
        ),
        requisition: r.requisitionId ? String(r.requisitionId) : undefined,
        description: String(r.content ?? r.description ?? r.text ?? ""),
        locations: Array.isArray(r.locations)
          ? r.locations
          : [
              {
                city: r.location?.name ?? r.location,
                remote: /remote/i.test(
                  String(r.location?.name ?? r.location ?? ""),
                ),
              },
            ],
        postedAt: r.updated_at ?? r.publishedAt ?? r.created_at,
        compensation: r.compensation,
      }));
    },
    async fetch(source, ctx) {
      if (capabilities.browserRequired)
        throw new Error(`BROWSER_WORKER_REQUIRED:${name}`);
      const url = String(source.options.url ?? "");
      if (!url) throw new Error(`SOURCE_URL_REQUIRED:${name}`);
      const res = await ctx.fetch(url);
      if (!res.ok) throw new Error(`HTTP_${res.status}:${name}`);
      return this.parse(await res.json(), source);
    },
  };
}
export const sourceRegistry = new Map<string, SourceAdapter>(
  definitions.map((d) => [d[0], generic(...d)]),
);
