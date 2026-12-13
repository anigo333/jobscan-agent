import test from "node:test";
import assert from "node:assert/strict";
import type { ModelRequest } from "../src/agent/runtime.js";
import {
  AnthropicProvider,
  GeminiProvider,
  OpenAICompatibleProvider,
  ProviderHttpError,
} from "../src/agent/providers.js";

const request: ModelRequest = {
  system: "trusted system",
  messages: [
    { role: "user", content: "synthetic job data" },
    {
      role: "assistant",
      content: "working",
      toolCalls: [{ id: "call-0", name: "inspect", input: { page: 0 } }],
    },
    { role: "tool", toolCallId: "call-0", content: '{"ok":true}' },
  ],
  tools: [
    {
      name: "inspect",
      description: "inspect",
      inputSchema: { type: "object" },
    },
  ],
};
function injected(body: unknown, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetcher };
}

test("OpenAI-compatible adapter maps request and normalizes tool calls", async () => {
  const fixture = injected({
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "inspect", arguments: '{"page":1}' },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 4 },
  });
  const provider = new OpenAICompatibleProvider({
    baseUrl: "https://synthetic.test/v1/",
    model: "model-a",
    apiKey: "key",
    fetch: fixture.fetcher,
  });
  assert.deepEqual(await provider.complete(request), {
    content: null,
    toolCalls: [{ id: "c1", name: "inspect", input: { page: 1 } }],
    usage: { inputTokens: 11, outputTokens: 4 },
  });
  const body = JSON.parse(String(fixture.calls[0]!.init!.body));
  assert.equal(
    fixture.calls[0]!.url,
    "https://synthetic.test/v1/chat/completions",
  );
  assert.equal(body.messages[0].role, "system");
  assert.deepEqual(body.messages[2].tool_calls, [
    {
      id: "call-0",
      type: "function",
      function: { name: "inspect", arguments: '{"page":0}' },
    },
  ]);
  assert.equal(body.messages[3].tool_call_id, "call-0");
  assert.equal(body.tools[0].function.name, "inspect");
});

test("Anthropic adapter maps request and normalizes tool calls", async () => {
  const fixture = injected({
    content: [
      { type: "text", text: "working" },
      { type: "tool_use", id: "c2", name: "inspect", input: { page: 2 } },
    ],
    usage: { input_tokens: 9, output_tokens: 5 },
  });
  const provider = new AnthropicProvider({
    baseUrl: "https://synthetic.test/",
    model: "claude-x",
    apiKey: "key",
    fetch: fixture.fetcher,
  });
  assert.deepEqual(await provider.complete(request), {
    content: "working",
    toolCalls: [{ id: "c2", name: "inspect", input: { page: 2 } }],
    usage: { inputTokens: 9, outputTokens: 5 },
  });
  const body = JSON.parse(String(fixture.calls[0]!.init!.body));
  assert.equal(fixture.calls[0]!.url, "https://synthetic.test/v1/messages");
  assert.equal(body.system, "trusted system");
  assert.deepEqual(body.messages[1].content, [
    { type: "text", text: "working" },
    {
      type: "tool_use",
      id: "call-0",
      name: "inspect",
      input: { page: 0 },
    },
  ]);
  assert.deepEqual(body.messages[2].content, [
    {
      type: "tool_result",
      tool_use_id: "call-0",
      content: '{"ok":true}',
    },
  ]);
  assert.equal(body.tools[0].name, "inspect");
});

test("Gemini adapter maps request and normalizes tool calls", async () => {
  const fixture = injected({
    candidates: [
      {
        content: {
          parts: [
            { text: "working" },
            { functionCall: { name: "inspect", args: { page: 3 } } },
          ],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 6 },
  });
  const provider = new GeminiProvider({
    baseUrl: "https://synthetic.test/v1beta/",
    model: "gemini-x",
    apiKey: "key",
    fetch: fixture.fetcher,
  });
  assert.deepEqual(await provider.complete(request), {
    content: "working",
    toolCalls: [{ id: "gemini-0", name: "inspect", input: { page: 3 } }],
    usage: { inputTokens: 7, outputTokens: 6 },
  });
  const body = JSON.parse(String(fixture.calls[0]!.init!.body));
  assert.equal(
    fixture.calls[0]!.url,
    "https://synthetic.test/v1beta/models/gemini-x:generateContent",
  );
  assert.equal(
    new Headers(fixture.calls[0]!.init!.headers).get("x-goog-api-key"),
    "key",
  );
  assert.deepEqual(body.contents[1].parts, [
    { text: "working" },
    { functionCall: { name: "inspect", args: { page: 0 } } },
  ]);
  assert.deepEqual(body.contents[2].parts, [
    {
      functionResponse: {
        name: "inspect",
        response: { ok: true },
      },
    },
  ]);
  assert.equal(body.systemInstruction.parts[0].text, "trusted system");
  assert.equal(body.tools[0].functionDeclarations[0].name, "inspect");
});

test("provider adapters reject HTTP failures and malformed tool arguments", async (t) => {
  await t.test("HTTP", async () => {
    const fixture = injected({ error: "synthetic-secret-value" }, 503);
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://synthetic.test/v1",
      model: "x",
      apiKey: "key",
      fetch: fixture.fetcher,
    });
    await assert.rejects(
      provider.complete(request),
      (e: unknown) =>
        e instanceof ProviderHttpError &&
        e.status === 503 &&
        !e.message.includes("synthetic-secret-value"),
    );
  });
  await t.test("malformed arguments", async () => {
    const fixture = injected({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: "x", function: { name: "inspect", arguments: "{" } },
            ],
          },
        },
      ],
      usage: {},
    });
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://synthetic.test/v1",
      model: "x",
      apiKey: "key",
      fetch: fixture.fetcher,
    });
    await assert.rejects(
      provider.complete(request),
      /Malformed OpenAI-compatible response/,
    );
  });
  await t.test("malformed Anthropic body", async () => {
    const fixture = injected({ content: "not-an-array", usage: {} });
    const provider = new AnthropicProvider({
      baseUrl: "https://synthetic.test/",
      model: "x",
      apiKey: "key",
      fetch: fixture.fetcher,
    });
    await assert.rejects(
      provider.complete(request),
      /Malformed Anthropic response/,
    );
  });
  await t.test("malformed Gemini body", async () => {
    const fixture = injected({ candidates: [], usageMetadata: {} });
    const provider = new GeminiProvider({
      baseUrl: "https://synthetic.test/",
      model: "x",
      apiKey: "key",
      fetch: fixture.fetcher,
    });
    await assert.rejects(
      provider.complete(request),
      /Malformed Gemini response/,
    );
  });
});
