import type { LlmMessage, LlmStopReason, LlmUsage } from '@nangohq/types';

/** What the caller asks for, whatever the provider. */
export interface LlmRequest {
    model: string;
    system?: string | undefined;
    messages: LlmMessage[];
    maxTokens: number;
    temperature?: number | undefined;
}

/** What the caller gets back, whatever the provider. */
export interface LlmCompletion {
    model: string;
    text: string;
    stopReason: LlmStopReason;
    usage: LlmUsage;
}

/**
 * How one provider's API is spoken: where the completion lives, how the request is written and how the answer is read.
 * The call itself goes through the proxy service, so credentials, base URL and retries come from the provider config.
 */
export interface LlmDialect {
    endpoint: string;
    headers: Record<string, string>;
    toBody(request: LlmRequest): Record<string, unknown>;
    /** Null when the answer is not the provider's completion shape. */
    fromBody(body: unknown, fallbackModel: string): LlmCompletion | null;
}

const ANTHROPIC_VERSION = '2023-06-01';

const anthropic: LlmDialect = {
    endpoint: '/v1/messages',
    // The provider config sends anthropic-version from the connection config; this covers connections created without it.
    headers: { 'anthropic-version': ANTHROPIC_VERSION },
    toBody: (request) => ({
        model: request.model,
        max_tokens: request.maxTokens,
        ...(request.system ? { system: request.system } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages: request.messages.map((m) => ({ role: m.role, content: m.content }))
    }),
    fromBody: (body, fallbackModel) => {
        if (!isRecord(body) || !Array.isArray(body['content'])) {
            return null;
        }
        const text = body['content']
            .filter((block): block is { type: 'text'; text: string } => isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string')
            .map((block) => block.text)
            .join('');
        const usage = isRecord(body['usage']) ? body['usage'] : {};
        const stop = body['stop_reason'];
        return {
            model: typeof body['model'] === 'string' ? body['model'] : fallbackModel,
            text,
            stopReason: stop === 'end_turn' || stop === 'stop_sequence' ? 'end' : stop === 'max_tokens' ? 'max_tokens' : 'other',
            usage: { inputTokens: count(usage['input_tokens']), outputTokens: count(usage['output_tokens']) }
        };
    }
};

const openai: LlmDialect = {
    endpoint: '/v1/chat/completions',
    headers: {},
    toBody: (request) => ({
        model: request.model,
        max_completion_tokens: request.maxTokens,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        messages: [
            ...(request.system ? [{ role: 'system', content: request.system }] : []),
            ...request.messages.map((m) => ({ role: m.role, content: m.content }))
        ]
    }),
    fromBody: (body, fallbackModel) => {
        if (!isRecord(body) || !Array.isArray(body['choices'])) {
            return null;
        }
        const choice: unknown = body['choices'][0];
        const message = isRecord(choice) && isRecord(choice['message']) ? choice['message'] : {};
        const finish = isRecord(choice) ? choice['finish_reason'] : undefined;
        const usage = isRecord(body['usage']) ? body['usage'] : {};
        return {
            model: typeof body['model'] === 'string' ? body['model'] : fallbackModel,
            text: typeof message['content'] === 'string' ? message['content'] : '',
            stopReason: finish === 'stop' ? 'end' : finish === 'length' ? 'max_tokens' : 'other',
            usage: { inputTokens: count(usage['prompt_tokens']), outputTokens: count(usage['completion_tokens']) }
        };
    }
};

/** Providers (providers.yaml keys) the LLM connector speaks. Another OpenAI-compatible provider is one line here. */
const DIALECTS: Record<string, LlmDialect> = { anthropic, openai };

export const LLM_PROVIDERS = Object.keys(DIALECTS);

export function dialectOf(provider: string): LlmDialect | null {
    return DIALECTS[provider] ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
