import test from "node:test";
import assert from "node:assert/strict";
import { sourceRegistry } from "../src/sources.js";

test("source adapters use representative payloads, namespaced identities, and reject unsupported HTML acquisition", async () => {
  const fixtures: Record<string, unknown> = {
    greenhouse: {
      jobs: [
        {
          id: 1,
          title: "Engineering Manager",
          absolute_url: "https://boards.greenhouse.io/example/jobs/1",
          content: "Lead systems",
          location: { name: "Remote - US" },
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    },
    ashby: {
      jobs: [
        {
          id: "1",
          title: "Engineering Manager",
          jobUrl: "https://jobs.ashbyhq.com/example/1",
          descriptionHtml: "Lead systems",
          location: "Remote - US",
          publishedAt: "2026-12-01T00:00:00Z",
        },
      ],
    },
    lever: [
      {
        id: "1",
        text: "Engineering Manager",
        hostedUrl: "https://jobs.lever.co/example/1",
        descriptionPlain: "Lead systems",
        categories: { location: "Remote - US" },
        createdAt: 1764547200000,
      },
    ],
    "hacker-news-who-is-hiring": {
      hits: [
        {
          objectID: "1",
          story_title: "Example Corp | Engineering Manager | Remote",
          story_url: "https://news.ycombinator.com/item?id=1",
          comment_text: "Lead systems",
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
    },
  };
  for (const [name, payload] of Object.entries(fixtures)) {
    const adapter = sourceRegistry.get(name)!;
    const [job] = adapter.parse(payload, {
      key: "board-a",
      options: { company: "Example Corp" },
    });
    assert.ok(job, `${name} returned no representative fixture job`);
    assert.equal(job.id, `${name}:board-a:1`);
    assert.match(job.canonicalUrl, /^https:\/\//);
  }
  for (const [name, adapter] of sourceRegistry) {
    if (adapter.capabilities.discoveryMode === "html")
      await assert.rejects(
        adapter.fetch(
          { key: "fixture", options: { url: "https://example.invalid" } },
          { fetch },
        ),
        new RegExp(`HTML_WORKER_REQUIRED:${name}`),
      );
  }
});

test("same external id from different boards cannot collide", () => {
  const adapter = sourceRegistry.get("greenhouse")!;
  const payload = {
    jobs: [
      {
        id: 7,
        title: "Engineering Manager",
        absolute_url: "https://boards.greenhouse.io/example/jobs/7",
        content: "Lead systems",
        location: { name: "Remote" },
      },
    ],
  };
  const first = adapter.parse(payload, {
    key: "board-a",
    options: { company: "Example A" },
  })[0]!;
  const second = adapter.parse(payload, {
    key: "board-b",
    options: { company: "Example B" },
  })[0]!;
  assert.notEqual(first.id, second.id);
});

test("Hacker News comments derive job identity from the comment, not the shared thread", () => {
  const adapter = sourceRegistry.get("hacker-news-who-is-hiring")!;
  const [job] = adapter.parse(
    {
      hits: [
        {
          objectID: "987",
          story_title: "Ask HN: Who is hiring? (December 2026)",
          story_url: "https://news.ycombinator.com/item?id=123",
          comment_text:
            "Acme | Senior Backend Engineer | Remote<p>Build distributed systems.",
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
    },
    { key: "hn-dec", options: {} },
  );
  assert.ok(job);
  assert.equal(job.company, "Acme");
  assert.equal(job.title, "Senior Backend Engineer");
  assert.deepEqual(job.locations, [{ city: "Remote", remote: true }]);
  assert.equal(job.canonicalUrl, "https://news.ycombinator.com/item?id=987");
});

test("browser sources fail visibly instead of silently returning zero", async () => {
  for (const adapter of sourceRegistry.values()) {
    if (adapter.capabilities.browserRequired)
      await assert.rejects(
        adapter.fetch({ key: "fixture", options: {} }, { fetch }),
        /BROWSER_WORKER_REQUIRED/,
      );
  }
});
