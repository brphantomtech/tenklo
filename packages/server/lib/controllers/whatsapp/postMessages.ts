import { randomUUID } from 'node:crypto';

import * as z from 'zod';

import { pubsub } from '@nangohq/shared';
import { getLogger, requireEmptyQuery, zodErrorToHTTP } from '@nangohq/utils';

import { CHANNEL_TYPE_OF_META, metaTargetOf } from '../../meta/channels.js';
import { MetaSendError, MetaUnsupportedError, sendMetaMessage } from '../../meta/send.js';
import { asyncWrapperWithEnvironment } from '../../utils/asyncWrapper.js';
import { belongsToSession, resolveConnectionFromHeaders } from '../../whatsapp/connections.js';
import { forwardToWebhooks } from '../../whatsapp/events.js';
import { GatewayInvalidCommandError, sendGatewayCommand } from '../../whatsapp/gateway.js';
import { sendGatewayUnavailable, sendWhatsAppApiError } from './utils.js';

import type { MetaChannelKind } from '../../meta/channels.js';
import type { MetaSendInput } from '../../meta/send.js';
import type { WhatsAppConnection } from '../../whatsapp/connections.js';
import type { GatewayEvent } from '../../whatsapp/events.js';
import type { DBEnvironment, DBTeam, PostPublicWhatsAppMessage } from '@nangohq/types';

const logger = getLogger('WhatsApp.Messages');

// The contract's message.send limits, checked here so the caller gets a 400 with the field instead of a gateway error.
const recipientSchema = z.strictObject({ kind: z.enum(['contact', 'group']), externalId: z.string().min(1).max(128) });
const mediaSchema = z.strictObject({
    objectKey: z.string().min(1).max(512),
    mimeType: z.string().min(3).max(255),
    fileName: z.string().min(1).max(255).optional(),
    sizeBytes: z.number().int().positive().optional()
});
const templateSchema = z.strictObject({
    name: z.string().min(1).max(512),
    language: z.string().min(2).max(15),
    bodyParameters: z.array(z.string().min(1).max(32768)).max(100).optional(),
    headerText: z.string().min(1).max(60).optional(),
    headerMedia: mediaSchema.extend({ kind: z.enum(['image', 'video', 'document']) }).optional(),
    buttonParameters: z
        .array(
            z.strictObject({ index: z.number().int().min(0).max(9), subType: z.enum(['url', 'quick_reply', 'copy_code']), value: z.string().min(1).max(2000) })
        )
        .max(10)
        .optional(),
    components: z.array(z.record(z.string(), z.unknown())).max(20).optional()
});
// A WhatsApp poll. The votes arrive encrypted in poll.vote webhooks; messageSecret (32 random bytes, base64) is their key.
const pollSchema = z
    .strictObject({
        name: z.string().min(1).max(255),
        options: z
            .array(z.string().min(1).max(100))
            .min(2)
            .max(12)
            .refine((options) => new Set(options).size === options.length, 'options must be unique'),
        selectableCount: z.number().int().min(0).max(12),
        messageSecret: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'messageSecret must be 32 bytes in base64')
    })
    .refine((poll) => poll.selectableCount <= poll.options.length, {
        message: 'selectableCount cannot exceed the number of options',
        path: ['selectableCount']
    });
const contentSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(65536) }),
    z.strictObject({ kind: z.enum(['image', 'video', 'audio', 'document']), media: mediaSchema, caption: z.string().max(1024).optional() }),
    // whatsapp-cloud only: the one kind allowed outside the 24 h window.
    z.strictObject({ kind: z.literal('template'), template: templateSchema }),
    // whatsapp-web only.
    z.strictObject({ kind: z.literal('poll'), poll: pollSchema })
]);
const bodySchema = z.strictObject({
    messageId: z.uuid().optional(),
    to: recipientSchema,
    content: contentSchema,
    // Meta channels only.
    replyTo: z.string().min(1).max(256).optional(),
    tag: z.literal('HUMAN_AGENT').optional()
});

/** Sends a message from a channel connection (a gateway's or a Meta one). The outcome arrives in message.status webhooks. */
export const postPublicWhatsAppMessage = asyncWrapperWithEnvironment<PostPublicWhatsAppMessage>(async (req, res) => {
    const emptyQuery = requireEmptyQuery(req);
    if (emptyQuery) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(emptyQuery.error) } });
        return;
    }

    const { account, environment } = res.locals;
    const resolved = await resolveConnectionFromHeaders({ headers: req.headers, account, environment });
    if (resolved.isErr()) {
        sendWhatsAppApiError(res, resolved.error);
        return;
    }

    const val = bodySchema.safeParse(req.body);
    if (!val.success) {
        res.status(400).send({ error: { code: 'invalid_body', errors: zodErrorToHTTP(val.error) } });
        return;
    }
    const { to, content, replyTo, tag } = val.data;
    const messageId = val.data.messageId ?? randomUUID();

    const target = { tenantId: environment.uuid, sessionId: resolved.value.sessionId };
    const mediaKey = 'media' in content ? content.media.objectKey : content.kind === 'template' ? (content.template.headerMedia?.objectKey ?? null) : null;
    if (mediaKey && !belongsToSession(mediaKey, target)) {
        res.status(404).send({ error: { code: 'unknown_media', message: 'Unknown media: upload it with POST /whatsapp/media for this connection' } });
        return;
    }

    if (resolved.value.meta) {
        if (content.kind === 'poll') {
            res.status(400).send({ error: { code: 'unsupported_by_channel', message: 'Polls are only available on whatsapp-web connections' } });
            return;
        }
        const result = await sendThroughMeta(resolved.value, { messageId, to, content, replyTo, tag });
        if (result.kind === 'unsupported') {
            res.status(400).send({ error: { code: 'unsupported_by_channel', message: result.message } });
            return;
        }
        if (result.kind === 'unavailable') {
            res.status(503).send({ error: { code: 'meta_api_error', message: 'Meta could not be reached, retry later' } });
            return;
        }
        publishUsage(res.locals, resolved.value);
        res.status(202).send({
            messageId,
            commandId: result.commandId,
            ...(result.kind === 'sent'
                ? { providerMessageId: result.providerMessageId }
                : { status: 'FAILED' as const, errorCode: result.errorCode, errorMessage: result.errorMessage })
        });
        return;
    }

    if (content.kind === 'template' || replyTo || tag) {
        res.status(400).send({
            error: {
                code: 'unsupported_by_channel',
                message: 'Templates, replyTo and tag are only available on the Meta channels (whatsapp-cloud, instagram-direct)'
            }
        });
        return;
    }

    const sent = await sendGatewayCommand(
        { tenantId: environment.uuid, channelId: resolved.value.sessionId, gateway: resolved.value.gateway },
        { type: 'message.send', payload: { messageId, to, content } }
    );
    if (sent.isErr()) {
        if (sent.error instanceof GatewayInvalidCommandError) {
            res.status(400).send({ error: { code: 'invalid_body', message: sent.error.message } });
            return;
        }
        logger.error('failed to hand a WhatsApp message to the gateway', sent.error);
        sendGatewayUnavailable(res);
        return;
    }

    publishUsage(res.locals, resolved.value);

    res.status(202).send({ messageId, commandId: sent.value.commandId });
});

function publishUsage({ account, environment }: { account: DBTeam; environment: DBEnvironment }, target: WhatsAppConnection): void {
    void pubsub.publisher.publish({
        subject: 'usage',
        type: 'usage.channel_messages',
        payload: {
            value: 1,
            properties: {
                accountId: account.id,
                environmentId: environment.id,
                environmentName: environment.name,
                integrationId: target.config.unique_key,
                connectionId: target.connection.connection_id,
                provider: target.config.provider
            }
        }
    });
}

type MetaSendOutcome =
    | { kind: 'sent'; commandId: string; providerMessageId: string }
    | { kind: 'failed'; commandId: string; errorCode: string; errorMessage: string }
    | { kind: 'unsupported'; message: string }
    | { kind: 'unavailable' };

/**
 * Sends through the Graph API right away. As with a gateway, the outcome also reaches the webhooks: Meta reports SENT,
 * DELIVERED and READ itself (Instagram only READ, so its SENT is reported here), and a refusal becomes a FAILED status.
 */
async function sendThroughMeta(connection: WhatsAppConnection, input: MetaSendInput): Promise<MetaSendOutcome> {
    const kind = connection.meta!;
    const target = metaTargetOf(connection.connection, kind);
    if (target.isErr()) {
        return { kind: 'unsupported', message: 'The connection has not finished its onboarding with Meta: connect it again' };
    }

    const commandId = randomUUID();
    const sent = await sendMetaMessage(target.value, input);
    if (sent.isErr()) {
        if (sent.error instanceof MetaUnsupportedError) {
            return { kind: 'unsupported', message: sent.error.message };
        }
        if (!(sent.error instanceof MetaSendError)) {
            logger.error('failed to send a message through Meta', sent.error);
            return { kind: 'unavailable' };
        }
        await forwardToWebhooks(
            connection,
            statusEvent(connection, kind, commandId, `failed:${input.messageId}`, {
                messageId: input.messageId,
                status: 'FAILED',
                errorCode: sent.error.errorCode,
                errorMessage: sent.error.message
            })
        );
        return { kind: 'failed', commandId, errorCode: sent.error.errorCode, errorMessage: sent.error.message };
    }

    if (kind === 'instagram-direct') {
        await forwardToWebhooks(
            connection,
            statusEvent(connection, kind, commandId, `status:${sent.value.providerMessageId}:SENT`, {
                messageId: input.messageId,
                status: 'SENT',
                providerMessageId: sent.value.providerMessageId,
                recipientExternalId: input.to.externalId
            })
        );
    }
    return { kind: 'sent', commandId, providerMessageId: sent.value.providerMessageId };
}

function statusEvent(
    connection: WhatsAppConnection,
    kind: MetaChannelKind,
    correlationId: string,
    providerEventId: string,
    payload: Record<string, unknown>
): GatewayEvent {
    return {
        version: 1,
        eventId: randomUUID(),
        correlationId,
        tenantId: connection.environment.uuid,
        channelId: connection.sessionId,
        channelType: CHANNEL_TYPE_OF_META[kind],
        type: 'message.status',
        providerEventId,
        payload,
        occurredAt: new Date().toISOString()
    };
}
