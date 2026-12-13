import Anthropic from '@anthropic-ai/sdk';
import { ChatProvider, ChatRequest, ChatResult, ProviderError, isRetryableStatus, resolveTemperature } from './chatClient.js';

export interface AnthropicOptions {
  /** Haiku 5.5 thinks by default and spends the whole small budget on it (empty reply): send thinking disabled. */
  disableThinking?: boolean;
  /** Haiku 5.5 rejects any temperature but its default ("`temperature` is deprecated for this model"). */
  omitTemperature?: boolean;
  /** Organisation keys need an anthropic-workspace-id header. */
  workspaceId?: string;
  /** Tokens added to max_tokens for a model that thinks: thinking counts against max_tokens. */
  reasoningHeadroom?: number;
  /** Sonnet 5.5: on a policy decline the API re-runs the request on another model inside the same call. */
  refusalFallback?: boolean;
}

export class AnthropicChatProvider implements ChatProvider {
  readonly name: string;
  readonly model: string;
  readonly supportsJson = false;
  private client: Anthropic;

  constructor(apiKey: string, model = 'claude-haiku-4-5', private readonly options: AnthropicOptions = {}) {
    this.model = model;
    this.name = `Anthropic/${model}`;
    // Retries are ours (llmCall.ts): the SDK must not retry behind our back.
    this.client = new Anthropic({
      apiKey,
      maxRetries: 0,
      defaultHeaders: options.workspaceId ? { 'anthropic-workspace-id': options.workspaceId } : undefined,
    });
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const started = Date.now();
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const turns: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const m of req.messages) {
      if (m.role === 'system') continue;
      const last = turns[turns.length - 1];
      if (last && last.role === m.role) last.content += '\n\n' + m.content;
      else turns.push({ role: m.role as 'user' | 'assistant', content: m.content });
    }
    if (!turns.length) throw new ProviderError(`${this.name}: no user turn`, 400, false);

    try {
      const body: Anthropic.MessageCreateParamsNonStreaming = {
          model: this.model,
          max_tokens: (req.maxTokens ?? 300) + (this.options.reasoningHeadroom ?? 0),
          ...(this.options.omitTemperature ? {} : { temperature: resolveTemperature(req, 1.0, 1) }),
          // The system prompt is stable for a given AI during a game: cache it.
          system: system ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : undefined,
          messages: turns,
          ...(this.options.disableThinking ? { thinking: { type: 'disabled' as const } } : {}),
      };
      const reqOpts = { timeout: req.timeoutMs ?? 8000 };
      // `fallbacks` postdates this SDK's types: sent as given in the request body.
      const response = this.options.refusalFallback
        ? await this.client.beta.messages.create(
            { ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming,
            reqOpts
          )
        : await this.client.messages.create(body, reqOpts);
      // Thinking blocks come first when the model thinks: read the first text block, not the first block.
      const block = response.content.find((b) => b.type === 'text');
      const usage = response.usage;
      return {
        text: block?.type === 'text' ? block.text : '',
        finishReason: response.stop_reason ?? null,
        latencyMs: Date.now() - started,
        provider: this.name,
        model: this.model,
        usage: {
          inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
          outputTokens: usage.output_tokens,
        },
      };
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : null;
      throw new ProviderError(`${this.name}: ${err?.message ?? err}`, status, isRetryableStatus(status));
    }
  }
}
