import Anthropic from "@anthropic-ai/sdk";
import { IncompleteAnswerError, type AiProvider, type ChatMessage, type StreamHandlers } from "../types.js";

/** Room for a whole app. Current models also think within this limit; every Claude model since 4.5 allows it. */
const MAX_TOKENS = 64_000;

export class AnthropicProvider implements AiProvider {
  readonly name = "anthropic";
  private client: Anthropic;
  private model: string;

  constructor(apiKey: string, model = "claude-sonnet-5") {
    this.client = new Anthropic({ apiKey });
    this.model = model;
  }

  async chat(messages: ChatMessage[], handlers?: StreamHandlers): Promise<string> {
    const system = messages.find((m) => m.role === "system")?.content;
    const rest = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    const stream = this.client.messages.stream({
      model: this.model,
      max_tokens: MAX_TOKENS,
      system,
      messages: rest,
    });

    let full = "";
    stream.on("text", (chunk) => {
      full += chunk;
      handlers?.onToken?.(chunk);
    });
    // A string: the API has more stop reasons than this SDK version knows ("refusal", for example).
    const stop: string | null = (await stream.finalMessage()).stop_reason;
    if (stop !== "end_turn" && stop !== "stop_sequence") throw new IncompleteAnswerError(stop ?? "no stop reason");
    return full;
  }
}
