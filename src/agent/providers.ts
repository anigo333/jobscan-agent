import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  NormalizedToolCall,
} from "./runtime.js";

type ProviderOptions = {
  baseUrl: string;
  model: string;
  apiKey: string;
  fetch?: typeof fetch;
};
export class ProviderHttpError extends Error {
  constructor(readonly status: number) {
    super(`Provider HTTP ${status}`);
    this.name = "ProviderHttpError";
  }
}
function endpoint(base: string, path: string): string {
  return `${base.replace(/\/$/, "")}/${path}`;
}
async function post(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new ProviderHttpError(response.status);
  try {
    return await response.json();
  } catch {
    throw new Error("Malformed provider response");
  }
}
function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object")
    throw new Error("Malformed provider response");
  return value as Record<string, any>;
}
function array(value: unknown): any[] {
  if (!Array.isArray(value)) throw new Error("Malformed provider response");
  return value;
}
function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Malformed ${label} response`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Malformed ${label} response`);
  }
}

function parseToolResult(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new Error("Malformed tool result");
  }
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly #options: ProviderOptions;
  constructor(options: ProviderOptions) {
    this.#options = options;
  }
  async complete(request: ModelRequest): Promise<ModelResponse> {
    const data = object(
      await post(
        this.#options.fetch ?? fetch,
        endpoint(this.#options.baseUrl, "chat/completions"),
        { authorization: `Bearer ${this.#options.apiKey}` },
        {
          model: this.#options.model,
          messages: [
            { role: "system", content: request.system },
            ...request.messages.map((m) => {
              if (m.role === "tool")
                return {
                  role: "tool",
                  tool_call_id: m.toolCallId,
                  content: m.content,
                };
              if (m.role === "assistant" && m.toolCalls?.length)
                return {
                  role: "assistant",
                  content: m.content || null,
                  tool_calls: m.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.input),
                    },
                  })),
                };
              return { role: m.role, content: m.content };
            }),
          ],
          tools: request.tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          })),
        },
        request.signal,
      ),
    );
    try {
      const message = object(object(array(data.choices)[0]).message);
      const toolCalls = (
        message.tool_calls === undefined ? [] : array(message.tool_calls)
      ).map((raw): NormalizedToolCall => {
        const call = object(raw);
        const fn = object(call.function);
        return {
          id: String(call.id),
          name: String(fn.name),
          input: parseJson(fn.arguments, "OpenAI-compatible"),
        };
      });
      const usage = object(data.usage ?? {});
      return {
        content:
          message.content === null || message.content === undefined
            ? null
            : String(message.content),
        toolCalls,
        usage: {
          inputTokens: Number(usage.prompt_tokens ?? 0),
          outputTokens: Number(usage.completion_tokens ?? 0),
        },
      };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Malformed OpenAI-compatible")
      )
        throw error;
      throw new Error("Malformed OpenAI-compatible response");
    }
  }
}

export class AnthropicProvider implements ModelProvider {
  readonly #options: ProviderOptions;
  constructor(options: ProviderOptions) {
    this.#options = options;
  }
  async complete(request: ModelRequest): Promise<ModelResponse> {
    const data = object(
      await post(
        this.#options.fetch ?? fetch,
        endpoint(this.#options.baseUrl, "v1/messages"),
        {
          "x-api-key": this.#options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        {
          model: this.#options.model,
          max_tokens: 4096,
          system: request.system,
          messages: request.messages.map((m) => {
            if (m.role === "tool")
              return {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: m.toolCallId,
                    content: m.content,
                  },
                ],
              };
            if (m.role === "assistant" && m.toolCalls?.length)
              return {
                role: "assistant",
                content: [
                  ...(m.content ? [{ type: "text", text: m.content }] : []),
                  ...m.toolCalls.map((call) => ({
                    type: "tool_use",
                    id: call.id,
                    name: call.name,
                    input: call.input,
                  })),
                ],
              };
            return { role: m.role, content: m.content };
          }),
          tools: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        },
        request.signal,
      ),
    );
    try {
      const parts = array(data.content);
      const texts: string[] = [];
      const toolCalls: NormalizedToolCall[] = [];
      for (const raw of parts) {
        const part = object(raw);
        if (part.type === "text") texts.push(String(part.text));
        else if (part.type === "tool_use")
          toolCalls.push({
            id: String(part.id),
            name: String(part.name),
            input: part.input,
          });
      }
      const usage = object(data.usage ?? {});
      return {
        content: texts.length ? texts.join("\n") : null,
        toolCalls,
        usage: {
          inputTokens: Number(usage.input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
        },
      };
    } catch {
      throw new Error("Malformed Anthropic response");
    }
  }
}

export class GeminiProvider implements ModelProvider {
  readonly #options: ProviderOptions;
  constructor(options: ProviderOptions) {
    this.#options = options;
  }
  async complete(request: ModelRequest): Promise<ModelResponse> {
    const url = endpoint(
      this.#options.baseUrl,
      `models/${encodeURIComponent(this.#options.model)}:generateContent`,
    );
    const data = object(
      await post(
        this.#options.fetch ?? fetch,
        url,
        { "x-goog-api-key": this.#options.apiKey },
        {
          systemInstruction: { parts: [{ text: request.system }] },
          contents: request.messages.map((m) => {
            if (m.role === "assistant")
              return {
                role: "model",
                parts: [
                  ...(m.content ? [{ text: m.content }] : []),
                  ...(m.toolCalls ?? []).map((call) => ({
                    functionCall: { name: call.name, args: call.input },
                  })),
                ],
              };
            if (m.role === "tool") {
              const call = request.messages
                .flatMap((message) => message.toolCalls ?? [])
                .find((candidate) => candidate.id === m.toolCallId);
              if (!call) throw new Error("Malformed tool result");
              return {
                role: "user",
                parts: [
                  {
                    functionResponse: {
                      name: call.name,
                      response: parseToolResult(m.content),
                    },
                  },
                ],
              };
            }
            return { role: "user", parts: [{ text: m.content }] };
          }),
          tools: [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.inputSchema,
              })),
            },
          ],
        },
        request.signal,
      ),
    );
    try {
      const parts = array(
        object(object(array(data.candidates)[0]).content).parts,
      );
      const texts: string[] = [];
      const toolCalls: NormalizedToolCall[] = [];
      for (const [index, raw] of parts.entries()) {
        const part = object(raw);
        if (part.text !== undefined) texts.push(String(part.text));
        if (part.functionCall !== undefined) {
          const call = object(part.functionCall);
          toolCalls.push({
            id: `gemini-${index - texts.length}`,
            name: String(call.name),
            input: call.args ?? {},
          });
        }
      }
      const usage = object(data.usageMetadata ?? {});
      return {
        content: texts.length ? texts.join("\n") : null,
        toolCalls,
        usage: {
          inputTokens: Number(usage.promptTokenCount ?? 0),
          outputTokens: Number(usage.candidatesTokenCount ?? 0),
        },
      };
    } catch {
      throw new Error("Malformed Gemini response");
    }
  }
}
