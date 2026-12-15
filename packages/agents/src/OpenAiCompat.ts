import { Effect, Layer, Option, Stream } from "effect";
import { AiError, LanguageModel, type Prompt, type Response, Tool } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

export interface OpenAiCompatOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly providerName?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly fetcher?: typeof globalThis.fetch | undefined;
}

interface OpenAiToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

interface OpenAiChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_calls?: ReadonlyArray<OpenAiToolCall> | undefined;
  readonly tool_call_id?: string | undefined;
}

interface OpenAiChatCompletionResponse {
  readonly choices?:
    | ReadonlyArray<{
        readonly message?:
          | {
              readonly role?: string | undefined;
              readonly content?: string | null | undefined;
              readonly tool_calls?: ReadonlyArray<OpenAiToolCall> | undefined;
            }
          | undefined;
        readonly finish_reason?: string | null | undefined;
      }>
    | undefined;
}

const mapPromptToOpenAiMessages = (prompt: Prompt.Prompt): ReadonlyArray<OpenAiChatMessage> => {
  const messages: Array<OpenAiChatMessage> = [];
  for (const msg of prompt.content) {
    if (msg.role === "system") {
      messages.push({ role: "system", content: msg.content });
      continue;
    }
    if (msg.role === "user") {
      const text = msg.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .filter((t) => t.length > 0)
        .join("\n");
      messages.push({ role: "user", content: text });
      continue;
    }
    if (msg.role === "assistant") {
      const textParts: Array<string> = [];
      const toolCalls: Array<OpenAiToolCall> = [];
      for (const part of msg.content) {
        if (part.type === "text") {
          textParts.push(part.text);
        } else if (part.type === "tool-call") {
          toolCalls.push({
            id: part.id,
            type: "function",
            function: {
              name: part.name,
              arguments:
                typeof part.params === "string" ? part.params : JSON.stringify(part.params ?? {}),
            },
          });
        }
      }
      messages.push({
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("\n") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type === "tool-result") {
          messages.push({
            role: "tool",
            tool_call_id: part.id,
            content:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? null),
          });
        }
      }
    }
  }
  return messages;
};

const mapToolsToOpenAi = (tools: ReadonlyArray<Tool.Any>) =>
  tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: Tool.getDescription(tool) ?? tool.name,
      parameters: Tool.getJsonSchema(tool),
    },
  }));

const toAiError = (
  moduleName: string,
  method: string,
  message: string,
  cause?: unknown,
): AiError.AiError =>
  AiError.make({
    module: moduleName,
    method,
    reason: new AiError.UnknownError({
      description: message,
      ...(cause !== undefined ? { cause } : {}),
    }),
  });

/**
 * Shared OpenAI-compatible `/chat/completions` -> `effect/ai` `LanguageModel`
 * adapter with full tool-calling support. Works on both Node and Cloudflare
 * Workers with zero Node-only dependencies.
 */
export const makeOpenAiCompatLanguageModel = (
  options: OpenAiCompatOptions,
): Effect.Effect<LanguageModel.LanguageModel> =>
  Effect.gen(function* () {
    const providerName = options.providerName ?? "OpenAiCompat";
    const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const getFetchClient = Effect.gen(function* () {
      return yield* HttpClient.HttpClient;
    }).pipe(Effect.provide(FetchHttpClient.layer));

    const client =
      options.fetcher !== undefined
        ? yield* getFetchClient.pipe(Effect.provideService(FetchHttpClient.Fetch, options.fetcher))
        : Option.isSome(maybeClient)
          ? maybeClient.value
          : yield* getFetchClient;

    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    const endpoint = `${baseUrl}/chat/completions`;

    const buildHeaders = (): Record<string, string> => ({
      "content-type": "application/json",
      authorization: `Bearer ${options.apiKey}`,
      ...options.headers,
    });

    const generateText = (
      providerOptions: LanguageModel.ProviderOptions,
    ): Effect.Effect<Array<Response.PartEncoded>, AiError.AiError> =>
      Effect.gen(function* () {
        const messages = mapPromptToOpenAiMessages(providerOptions.prompt);
        const tools = mapToolsToOpenAi(providerOptions.tools);

        const body: Record<string, unknown> = {
          model: options.model,
          messages,
          ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
        };

        const req = HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders(buildHeaders()),
          HttpClientRequest.bodyJsonUnsafe(body),
        );

        const res = yield* client
          .execute(req)
          .pipe(
            Effect.mapError((err) =>
              toAiError(
                providerName,
                "generateText",
                `${providerName} HTTP request failed: ${String(err)}`,
                err,
              ),
            ),
          );

        if (res.status < 200 || res.status >= 300) {
          const errText = yield* res.text.pipe(Effect.catch(() => Effect.succeed("")));
          return yield* Effect.fail(
            toAiError(
              providerName,
              "generateText",
              `${providerName} returned HTTP ${res.status}${errText ? `: ${errText}` : ""}`,
            ),
          );
        }

        const data = yield* res.json.pipe(
          Effect.map((v) => v as OpenAiChatCompletionResponse),
          Effect.mapError((err) =>
            toAiError(
              providerName,
              "generateText",
              `Invalid JSON from ${providerName}: ${String(err)}`,
              err,
            ),
          ),
        );

        const parts: Array<Response.PartEncoded> = [];
        const message = data.choices?.[0]?.message;

        if (typeof message?.content === "string" && message.content.length > 0) {
          parts.push({ type: "text", text: message.content });
        }

        for (const call of message?.tool_calls ?? []) {
          let parsedParams: unknown = {};
          if (call.function.arguments && call.function.arguments.trim().length > 0) {
            try {
              parsedParams = JSON.parse(call.function.arguments) as unknown;
            } catch {
              parsedParams = { raw: call.function.arguments };
            }
          }
          parts.push({
            type: "tool-call",
            id: call.id,
            name: call.function.name,
            params: parsedParams,
          });
        }

        return parts;
      });

    return yield* LanguageModel.make({
      generateText,
      streamText: (providerOptions) =>
        Stream.fromEffect(generateText(providerOptions)).pipe(
          Stream.flatMap((parts) =>
            Stream.fromIterable(
              parts.flatMap((part): ReadonlyArray<Response.StreamPartEncoded> =>
                part.type === "text"
                  ? [
                      {
                        type: "text-delta",
                        id: `${providerName.toLowerCase()}-text`,
                        delta: part.text,
                      },
                    ]
                  : [],
              ),
            ),
          ),
        ),
    });
  });

export const makeOpenAiCompatLanguageModelLayer = (
  options: OpenAiCompatOptions,
): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.effect(LanguageModel.LanguageModel, makeOpenAiCompatLanguageModel(options));
