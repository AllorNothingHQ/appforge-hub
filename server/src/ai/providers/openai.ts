import OpenAI from "openai";
import { IncompleteAnswerError, type AiProvider, type ChatMessage, type StreamHandlers } from "../types.js";

/**
 * Handles OpenAI proper, and any OpenAI-compatible endpoint (OpenRouter, Groq,
 * LM Studio, vLLM, etc.) by pointing baseURL elsewhere.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly name: string;
  private client: OpenAI;
  private model: string;

  constructor(opts: { apiKey?: string; baseUrl?: string; model: string; label?: string }) {
    this.client = new OpenAI({
      apiKey: opts.apiKey || "not-needed",
      baseURL: opts.baseUrl,
    });
    this.model = opts.model;
    this.name = opts.label || "openai";
  }

  async chat(messages: ChatMessage[], handlers?: StreamHandlers): Promise<string> {
    const stream = await this.client.chat.completions.create({
      model: this.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    });

    let full = "";
    let finish: string | null = null;
    for await (const part of stream) {
      finish = part.choices[0]?.finish_reason ?? finish;
      const token = part.choices[0]?.delta?.content;
      if (token) {
        full += token;
        handlers?.onToken?.(token);
      }
    }
    // Some compatible servers send no finish_reason; parseGeneration still refuses a half file then.
    if (finish === "length" || finish === "content_filter") throw new IncompleteAnswerError(finish);
    return full;
  }
}
