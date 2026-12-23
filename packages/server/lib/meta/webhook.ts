import { createHash, randomUUID } from 'node:crypto';

import { getKVStore } from '@nangohq/kvstore';
import { connectionService, getProvider } from '@nangohq/shared';
import { getLogger } from '@nangohq/utils';

import { validateHmacSignature } from '../webhook/signature.js';
import { forwardToWebhooks, onConnectionStatus } from '../whatsapp/events.js';
import { putGatewayMedia } from '../whatsapp/gateway.js';
import { saveSessionStatus } from '../whatsapp/status.js';
import { CHANNEL_TYPE_OF_META, META_CHANNEL_OF_PROVIDER, metaTargetOf } from './channels.js';
import { graphDownload, graphRequest } from './graph.js';
import { parseMetaWebhook } from './parse.js';
import { messageCost } from './pricing.js';
import { sentMessageIdOf } from './sent.js';
import { touchWindow, windowOf } from './window.js';

import type { WhatsAppConnection } from '../whatsapp/connections.js';
import type { GatewayEvent, StatusPayload } from '../whatsapp/events.js';
import type { MetaChannelKind, MetaChannelTarget } from './channels.js';
import type { ParsedEvent, PendingMedia, RoutedEvents } from './parse.js';
import type { Config } from '@nangohq/shared';
import type { DBEnvironment, DBTeam } from '@nangohq/types';

const logger = getLogger('Meta.Webhook');

/** Meta retries a webhook for days; an event seen within this window is not forwarded again. */
const DEDUPE_TTL_MS = 7 * 24 * 3600 * 1000;
const MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** X-Hub-Signature-256: sha256=<hex HMAC of the raw body with the app secret>. */
export function verifyMetaSignature({
    appSecret,
    rawBody,
    header
}: {
    appSecret: string | null | undefined;
    rawBody: string;
    header: string | undefined;
}): boolean {
    if (!appSecret || !header || !header.startsWith('sha256=')) {
        return false;
    }
    return validateHmacSignature({ secret: appSecret, rawBody, signature: header, algorithm: 'sha256', digest: 'hex', prefix: 'sha256=' });
}

/** Claims an event for forwarding; false when it was already forwarded (Meta delivers at least once). */
export async function claimEvent(channelKey: string, providerEventId: string): Promise<boolean> {
    const kv = await getKVStore();
    try {
        await kv.set(`meta:event:${channelKey}:${providerEventId}`, '1', { canOverride: false, ttlMs: DEDUPE_TTL_MS });
        return true;
    } catch {
        return false;
    }
}

async function releaseEvent(channelKey: string, providerEventId: string): Promise<void> {
    const kv = await getKVStore();
    await kv.delete(`meta:event:${channelKey}:${providerEventId}`);
}

interface MetaWebhookContext {
    account: DBTeam;
    environment: DBEnvironment;
    integration: Config;
}

/** The connections of an integration a routed event belongs to: the number (WhatsApp), the WABA, or the Instagram account. */
async function findTargets(ctx: MetaWebhookContext, routed: RoutedEvents): Promise<{ connection: WhatsAppConnection; target: MetaChannelTarget }[]> {
    const kind = META_CHANNEL_OF_PROVIDER[ctx.integration.provider];
    const provider = getProvider(ctx.integration.provider);
    if (!kind || !provider) {
        return [];
    }
    const connections =
        (await connectionService.findConnectionsByConnectionConfigValue(routed.routeBy, routed.value, ctx.environment.id, ctx.integration.id ?? undefined)) ??
        [];

    const found: { connection: WhatsAppConnection; target: MetaChannelTarget }[] = [];
    for (const connection of connections) {
        const target = metaTargetOf(connection, kind);
        if (target.isErr()) {
            continue;
        }
        found.push({
            connection: {
                account: ctx.account,
                environment: ctx.environment,
                connection,
                config: ctx.integration,
                provider,
                sessionId: target.value.sessionId,
                gateway: 'whatsapp',
                meta: kind
            },
            target: target.value
        });
    }
    return found;
}

/**
 * Handles a verified Meta webhook: each event becomes a contract event, forwarded once to the webhooks of the
 * connection it belongs to. Throws when an event could not be handled, so Meta retries the delivery.
 */
export async function handleMetaWebhook(ctx: MetaWebhookContext, body: unknown): Promise<{ forwarded: number }> {
    let forwarded = 0;
    for (const routed of parseMetaWebhook(body)) {
        const targets = await findTargets(ctx, routed);
        if (targets.length === 0) {
            logger.info(`Meta webhook for ${routed.routeBy}=${routed.value} matches no connection of ${ctx.integration.unique_key}`);
            continue;
        }
        for (const { connection, target } of targets) {
            for (const event of routed.events) {
                if (!(await claimEvent(target.sessionId, event.providerEventId))) {
                    continue;
                }
                try {
                    if (await handleEvent(connection, target, event)) {
                        forwarded += 1;
                    }
                } catch (err) {
                    await releaseEvent(target.sessionId, event.providerEventId);
                    throw err;
                }
            }
        }
    }
    return { forwarded };
}

function envelope(
    connection: WhatsAppConnection,
    kind: MetaChannelKind,
    event: { type: string; providerEventId: string; occurredAt: string },
    payload: Record<string, unknown>
): GatewayEvent {
    return {
        version: 1,
        eventId: randomUUID(),
        correlationId: randomUUID(),
        tenantId: connection.environment.uuid,
        channelId: connection.sessionId,
        channelType: CHANNEL_TYPE_OF_META[kind],
        type: event.type,
        providerEventId: event.providerEventId,
        payload,
        occurredAt: event.occurredAt
    };
}

/** Builds and forwards the contract event of a parsed one. false when nothing is forwarded (the echo of a message Tenklo sent). */
async function handleEvent(connection: WhatsAppConnection, target: MetaChannelTarget, event: ParsedEvent): Promise<boolean> {
    const kind = target.kind;

    if (event.type === 'message.received') {
        // Instagram echoes what the API sent: those come back as message.status instead.
        if (event.fromMe && (await sentMessageIdOf(target.sessionId, event.providerMessageId))) {
            return false;
        }
        if (!event.fromMe) {
            await touchWindow({ sessionId: target.sessionId, externalId: event.chat.externalId, at: new Date(event.occurredAt) });
        }
        const media = event.media ? await storeInboundMedia(connection, target, event.providerMessageId, event.media) : null;
        const window = windowOf({ kind, externalId: event.chat.externalId, lastInboundAt: event.fromMe ? null : new Date(event.occurredAt) });
        const payload: Record<string, unknown> = {
            providerMessageId: event.providerMessageId,
            chat: event.chat,
            from: event.from,
            sentAt: event.occurredAt,
            content: event.content,
            quotedProviderMessageId: event.quotedProviderMessageId,
            fromMe: event.fromMe,
            media,
            ...(event.interactive ? { interactive: event.interactive } : {}),
            ...(event.location ? { location: event.location } : {}),
            ...(event.referral ? { referral: event.referral } : {}),
            ...(event.fromMe ? {} : { windowExpiresAt: window.expiresAt })
        };
        await forwardToWebhooks(connection, envelope(connection, kind, event, payload));
        return true;
    }

    if (event.type === 'message.status') {
        const messageId = event.callbackData ?? (await sentMessageIdOf(target.sessionId, event.providerMessageId)) ?? event.providerMessageId;
        const payload: Record<string, unknown> = {
            messageId,
            status: event.status,
            providerMessageId: event.providerMessageId,
            ...(event.recipientExternalId ? { recipientExternalId: event.recipientExternalId } : {}),
            ...(event.errorCode ? { errorCode: event.errorCode } : {}),
            ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
            ...(event.pricing
                ? { cost: messageCost({ pricing: event.pricing, conversationId: event.conversationId, recipientWaId: event.recipientExternalId }) }
                : {})
        };
        await forwardToWebhooks(connection, envelope(connection, kind, event, payload));
        return true;
    }

    if (event.type === 'channel.status') {
        const status = event.payload as StatusPayload;
        await saveSessionStatus(target.sessionId, {
            status: status.status,
            reason: status.reason ?? null,
            account: null,
            sendRestriction: status.sendRestriction ?? null,
            updatedAt: event.occurredAt
        });
        await onConnectionStatus(connection, status);
    }

    await forwardToWebhooks(connection, envelope(connection, kind, event, event.payload));
    return true;
}

/**
 * Copies a received file into the media bucket, where GET /channels/media serves it like a whatsapp-web one. null when
 * it cannot be fetched or stored: the message is forwarded without it.
 */
async function storeInboundMedia(connection: WhatsAppConnection, target: MetaChannelTarget, providerMessageId: string, media: PendingMedia) {
    let url = media.url;
    let mimeType = media.mimeType;
    let token: string | undefined;
    if (media.id) {
        const info = await graphRequest<{ url?: string; mime_type?: string }>({ path: `/${media.id}`, token: target.token });
        if (info.isErr() || !info.value.url) {
            logger.warning(`could not resolve the Meta media ${media.id}`, info.isErr() ? info.error : 'no url');
            return null;
        }
        url = info.value.url;
        mimeType = mimeType ?? info.value.mime_type ?? null;
        token = target.token;
    }
    if (!url) {
        return null;
    }

    const downloaded = await graphDownload({ url, token, maxBytes: MEDIA_MAX_BYTES });
    if (downloaded.isErr()) {
        logger.warning(`could not download a Meta media of ${providerMessageId}`, downloaded.error);
        return null;
    }
    const contentType = mimeType ?? downloaded.value.contentType;
    // The bucket only takes [A-Za-z0-9._-] names: Meta's ids carry other characters.
    const name = createHash('sha256').update(providerMessageId).digest('hex').slice(0, 40);
    const objectKey = `tenants/${connection.environment.uuid}/inbox/${target.sessionId}/${name}`;
    const stored = await putGatewayMedia({ objectKey, body: downloaded.value.body, contentType, gateway: 'whatsapp' });
    if (stored.isErr()) {
        logger.warning(`could not store a Meta media of ${providerMessageId}`, stored.error);
        return null;
    }
    return { objectKey, contentType, fileName: media.fileName, sizeBytes: downloaded.value.body.length };
}
