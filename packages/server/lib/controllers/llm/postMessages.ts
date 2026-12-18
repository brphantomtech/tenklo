import * as z from 'zod';

import { configService } from '@nangohq/shared';
import { getLogger, requireEmptyQuery, zodErrorToHTTP } from '@nangohq/utils';

import { connectionIdSchema, providerConfigKeySchema } from '../../helpers/validation.js';
import { dialectOf, LLM_PROVIDERS } from '../../llm/dialects.js';
import proxyService from '../../services/proxy.service.js';
import { asyncWrapperWithEnvironment } from '../../utils/asyncWrapper.js';
import { handleProxyServiceErrorResponse } from '../proxy/allProxy.js';

import type { PostPublicLlmMessage } from '@nangohq/types';
import type { Readable } from 'node:stream';

const logger = getLogger('Llm.Messages');

const DEFAULT_MAX_TOKENS = 1024;
/** An answer bigger than this is not a chat completion: it is not buffered. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const headersSchema = z.object({
    'provider-config-key': providerConfigKeySchema,
    'connection-id': connectionIdSchema
});

const bodySchema = z.strictObject({
    model: z.string().min(1).max(200),
    system: z.string().max(200_000).optional(),
    messages: z
        .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(200_000) }))
        .min(1)
        .max(500),
    maxTokens: z.number().int().min(1).max(64_000).optional(),
    temperature: z.number().min(0).max(2).optional()
});

/**
 * One completion through an LLM connection (an anthropic or openai integration with an API key). The request goes through
 * the proxy service, so the key never leaves Tenklo and the call shows in the connection's logs; the answer comes back
 * in one shape whatever the provider.
 */
export const postPublicLlmMessage = asyncWrapperWithEnvironment<PostPublicLlmMessage>(async (req, res, next) => {
    const emptyQuery = requireEmptyQuery(req);
    if (emptyQuery) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(emptyQuery.error) } });
        return;
    }

    const headers = headersSchema.safeParse(req.headers);
    if (!headers.success) {
        res.status(400).send({ error: { code: 'invalid_headers', errors: zodErrorToHTTP(headers.error) } });
        return;
    }

    const body = bodySchema.safeParse(req.body);
    if (!body.success) {
        res.status(400).send({ error: { code: 'invalid_body', errors: zodErrorToHTTP(body.error) } });
        return;
    }

    const { account, environment, plan } = res.locals;
    const providerConfigKey = headers.data['provider-config-key'];
    const connectionId = headers.data['connection-id'];

    const config = await configService.getProviderConfig(providerConfigKey, environment.id);
    if (!config) {
        res.status(404).send({ error: { code: 'unknown_connection', message: 'Unknown integration' } });
        return;
    }

    const dialect = dialectOf(config.provider);
    if (!dialect) {
        res.status(400).send({
            error: { code: 'unsupported_provider', message: `The integration is not an LLM provider (${LLM_PROVIDERS.join(', ')})` }
        });
        return;
    }

    const request = { ...body.data, maxTokens: body.data.maxTokens ?? DEFAULT_MAX_TOKENS };
    try {
        const execution = await proxyService.request({
            account,
            environment,
            plan,
            method: 'POST',
            endpoint: dialect.endpoint,
            integrationId: providerConfigKey,
            connectionId,
            headers: dialect.headers,
            body: dialect.toBody(request)
        });
        if (execution.result.isErr()) {
            if (execution.result.error.code === 'internal_error') {
                const cause = execution.result.error.cause;
                throw cause instanceof Error ? cause : execution.result.error;
            }
            handleProxyServiceErrorResponse(res, execution.result.error);
            return;
        }

        const upstream = execution.result.value;
        let raw: string;
        try {
            raw = await readBody(upstream.body);
            void upstream.complete();
        } catch (err) {
            void upstream.complete(err instanceof Error ? err : new Error(String(err)));
            res.status(502).send({ error: { code: 'llm_unavailable', message: 'The provider answer could not be read' } });
            return;
        }

        const parsed = parseJson(raw);
        if (upstream.outcome !== 'success') {
            // The provider's own error (rate limit, invalid model...) goes back as is, under our code.
            res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).send({
                error: { code: 'llm_upstream_error', message: upstreamMessage(parsed) ?? `The provider answered ${upstream.status}`, payload: parsed }
            });
            return;
        }

        const completion = dialect.fromBody(parsed, request.model);
        if (!completion) {
            logger.warning('LLM provider answered with an unexpected shape', { provider: config.provider });
            res.status(502).send({ error: { code: 'llm_upstream_error', message: 'The provider answer is not a completion' } });
            return;
        }

        res.status(200).send({ provider: config.provider, ...completion });
    } catch (err) {
        next(err);
    }
});

async function readBody(stream: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += buffer.length;
        if (size > MAX_RESPONSE_BYTES) {
            throw new Error('LLM response too large');
        }
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}

function parseJson(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

function upstreamMessage(body: unknown): string | null {
    if (typeof body !== 'object' || body === null) {
        return null;
    }
    const error = (body as Record<string, unknown>)['error'];
    if (typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>)['message'] === 'string') {
        return (error as Record<string, string>)['message'] ?? null;
    }
    return null;
}
