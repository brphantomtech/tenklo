import { describe, expect, it } from 'vitest';

import { dialectOf, LLM_PROVIDERS } from './dialects.js';

import type { LlmDialect } from './dialects.js';

function dialect(provider: string): LlmDialect {
    const found = dialectOf(provider);
    if (!found) {
        throw new Error(`no dialect for ${provider}`);
    }
    return found;
}

const request = {
    model: 'claude-haiku-5-5',
    system: 'Be brief.',
    messages: [
        { role: 'user' as const, content: 'Hi' },
        { role: 'assistant' as const, content: 'Hello' },
        { role: 'user' as const, content: 'Price?' }
    ],
    maxTokens: 300,
    temperature: 0.2
};

describe('LLM dialects', () => {
    it('knows anthropic and openai only', () => {
        expect(LLM_PROVIDERS).toEqual(['anthropic', 'openai']);
        expect(dialectOf('slack')).toBeNull();
    });

    describe('anthropic', () => {
        const anthropic = dialect('anthropic');

        it('writes the Messages API body with the system prompt apart', () => {
            expect(anthropic.endpoint).toBe('/v1/messages');
            expect(anthropic.headers['anthropic-version']).toBe('2023-06-01');
            expect(anthropic.toBody(request)).toEqual({
                model: 'claude-haiku-5-5',
                max_tokens: 300,
                system: 'Be brief.',
                temperature: 0.2,
                messages: request.messages
            });
        });

        it('leaves out system and temperature when not given', () => {
            const body = anthropic.toBody({ model: 'm', messages: [{ role: 'user', content: 'x' }], maxTokens: 10 });
            expect(body).not.toHaveProperty('system');
            expect(body).not.toHaveProperty('temperature');
        });

        it('reads text blocks, stop reason and usage', () => {
            const completion = anthropic.fromBody(
                {
                    model: 'claude-haiku-5-5-20261001',
                    content: [
                        { type: 'text', text: 'It costs ' },
                        { type: 'tool_use', id: 'x' },
                        { type: 'text', text: '10.' }
                    ],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 42, output_tokens: 7 }
                },
                'fallback'
            );
            expect(completion).toEqual({
                model: 'claude-haiku-5-5-20261001',
                text: 'It costs 10.',
                stopReason: 'end',
                usage: { inputTokens: 42, outputTokens: 7 }
            });
        });

        it('maps max_tokens and rejects other shapes', () => {
            expect(anthropic.fromBody({ content: [], stop_reason: 'max_tokens' }, 'm')?.stopReason).toBe('max_tokens');
            expect(anthropic.fromBody({ content: [], stop_reason: 'refusal' }, 'm')?.stopReason).toBe('other');
            expect(anthropic.fromBody({ error: { type: 'overloaded' } }, 'm')).toBeNull();
            expect(anthropic.fromBody('nope', 'm')).toBeNull();
        });
    });

    describe('openai', () => {
        const openai = dialect('openai');

        it('writes Chat Completions with the system prompt as the first message', () => {
            expect(openai.endpoint).toBe('/v1/chat/completions');
            expect(openai.toBody(request)).toEqual({
                model: 'claude-haiku-5-5',
                max_completion_tokens: 300,
                temperature: 0.2,
                messages: [{ role: 'system', content: 'Be brief.' }, ...request.messages]
            });
        });

        it('reads the first choice, finish reason and usage', () => {
            const completion = openai.fromBody(
                {
                    model: 'gpt-x',
                    choices: [{ message: { role: 'assistant', content: 'Ten.' }, finish_reason: 'length' }],
                    usage: { prompt_tokens: 12, completion_tokens: 3 }
                },
                'fallback'
            );
            expect(completion).toEqual({ model: 'gpt-x', text: 'Ten.', stopReason: 'max_tokens', usage: { inputTokens: 12, outputTokens: 3 } });
        });

        it('falls back to the asked model and zero usage', () => {
            expect(openai.fromBody({ choices: [{ message: { content: null }, finish_reason: 'stop' }] }, 'asked')).toEqual({
                model: 'asked',
                text: '',
                stopReason: 'end',
                usage: { inputTokens: 0, outputTokens: 0 }
            });
            expect(openai.fromBody({ error: {} }, 'm')).toBeNull();
        });
    });
});
