/**
 * Minimal client for a local Ollama server (free, runs on this PC, no key). Uses /api/chat with a
 * JSON schema in `format`, so the model must answer in that shape.
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  /** Base64 images for vision models. */
  images?: string[];
}

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  /** JSON schema the answer must follow. */
  schema?: object;
  temperature?: number;
  /** Context window; prompts longer than the default 4096 tokens are cut silently otherwise. */
  numCtx?: number;
  timeoutMs?: number;
}

export interface ChatResult {
  content: string;
  evalMs: number;
  promptTokens: number;
  outputTokens: number;
}

export class OllamaError extends Error {
  override name = "OllamaError";
}

export interface LlmClient {
  chat(options: ChatOptions): Promise<ChatResult>;
}

export class Ollama implements LlmClient {
  readonly baseUrl: string;

  constructor(baseUrl = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434") {
    this.baseUrl = baseUrl.startsWith("http") ? baseUrl : `http://${baseUrl}`;
  }

  async chat(options: ChatOptions): Promise<ChatResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 300_000);
    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: options.model,
          messages: options.messages,
          stream: false,
          think: false,
          format: options.schema,
          keep_alive: "10m",
          options: { temperature: options.temperature ?? 0, num_ctx: options.numCtx ?? 8192 },
        }),
      });
      const text = await res.text();
      if (!res.ok) throw new OllamaError(`Ollama answered ${res.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as {
        message?: { content?: string };
        eval_duration?: number;
        total_duration?: number;
        prompt_eval_count?: number;
        eval_count?: number;
      };
      return {
        content: body.message?.content ?? "",
        evalMs: Math.round((body.total_duration ?? 0) / 1e6),
        promptTokens: body.prompt_eval_count ?? 0,
        outputTokens: body.eval_count ?? 0,
      };
    } catch (err) {
      if (err instanceof OllamaError) throw err;
      if ((err as Error).name === "AbortError")
        throw new OllamaError("Ollama took too long to answer.");
      throw new OllamaError(
        `Couldn't reach Ollama at ${this.baseUrl}. Is it running? (${(err as Error).message})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Installed model names. */
  async models(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`);
    if (!res.ok) throw new OllamaError(`Ollama answered ${res.status}`);
    const body = (await res.json()) as { models?: { name: string }[] };
    return (body.models ?? []).map((m) => m.name);
  }
}
