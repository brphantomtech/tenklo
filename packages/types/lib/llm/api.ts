import type { ApiEndpoint, ApiError } from '../api.js';
import type { NoAudit } from '../audit-trail/event.js';

/** A turn of the conversation sent to the model. The system prompt goes apart, in `system`. */
export interface LlmMessage {
    role: 'user' | 'assistant';
    content: string;
}

/** Why the model stopped: it finished, it hit `maxTokens`, or anything else the provider reported. */
export type LlmStopReason = 'end' | 'max_tokens' | 'other';

export interface LlmUsage {
    inputTokens: number;
    outputTokens: number;
}

/**
 * One completion from a model, through an LLM connection (anthropic, openai). The caller speaks one shape whatever the
 * provider behind the connection: the dialect is picked from the integration's provider.
 */
export type PostPublicLlmMessage = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'POST';
    Path: '/llm/messages';
    Headers: { 'provider-config-key': string; 'connection-id': string };
    Body: {
        model: string;
        system?: string | undefined;
        messages: LlmMessage[];
        /** Default 1024. */
        maxTokens?: number | undefined;
        temperature?: number | undefined;
    };
    Success: {
        provider: string;
        model: string;
        text: string;
        stopReason: LlmStopReason;
        usage: LlmUsage;
    };
    Error:
        | ApiError<'invalid_headers'>
        | ApiError<'invalid_body'>
        | ApiError<'invalid_query_params'>
        | ApiError<'unknown_connection'>
        | ApiError<'unsupported_provider'>
        | ApiError<'llm_upstream_error'>
        | ApiError<'llm_unavailable'>;
}>;
