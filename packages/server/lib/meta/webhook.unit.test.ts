import { createHmac, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as f from './fixtures.js';
import { rememberSentMessage } from './sent.js';
import { handleMetaWebhook, verifyMetaSignature } from './webhook.js';
import { getWindow } from './window.js';

const mocks = vi.hoisted(() => ({
    findConnections: vi.fn(),
    forwardToWebhooks: vi.fn(),
    onConnectionStatus: vi.fn(),
    putGatewayMedia: vi.fn()
}));
vi.mock('@nangohq/shared', () => ({
    connectionService: { findConnectionsByConnectionConfigValue: mocks.findConnections },
    getProvider: (name: string) => ({ display_name: name, auth_mode: 'OAUTH2' })
}));
vi.mock('../whatsapp/events.js', () => ({ forwardToWebhooks: mocks.forwardToWebhooks, onConnectionStatus: mocks.onConnectionStatus }));
vi.mock('../whatsapp/gateway.js', () => ({ putGatewayMedia: mocks.putGatewayMedia }));

const APP_SECRET = 'app-secret-of-the-meta-app';
const TENANT = '7d0c3a52-4f7e-4d55-9b6e-2f7f4c1a9e01';

function context(provider: 'whatsapp-cloud' | 'instagram-direct') {
    return {
        account: { id: 1 },
        environment: { id: 2, uuid: TENANT },
        integration: { id: 3, unique_key: provider, provider, oauth_client_secret: APP_SECRET }
    } as any;
}

function waConnection(sessionId: string) {
    return {
        id: 10,
        connection_id: 'conn-wa',
        provider_config_key: 'whatsapp-cloud',
        connection_config: { session_id: sessionId, waba_id: f.WABA_ID, phone_number_id: f.PHONE_NUMBER_ID },
        credentials: { type: 'OAUTH2', access_token: 'business-token' }
    };
}

function igConnection(sessionId: string) {
    return {
        id: 11,
        connection_id: 'conn-ig',
        provider_config_key: 'instagram-direct',
        connection_config: { session_id: sessionId, page_id: '1122334455', ig_user_id: f.IG_USER_ID },
        credentials: { type: 'OAUTH2', access_token: 'page-token' }
    };
}

const forwarded = () =>
    mocks.forwardToWebhooks.mock.calls.map((call) => call[1] as { type: string; channelType: string; channelId: string; payload: Record<string, any> });

describe('verifyMetaSignature', () => {
    const body = JSON.stringify(f.waTextMessage);
    const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

    it('accepts the HMAC of the raw body with the app secret', () => {
        expect(verifyMetaSignature({ appSecret: APP_SECRET, rawBody: body, header: sign(APP_SECRET) })).toBe(true);
    });

    it('rejects another secret, a tampered body, a missing header or a missing secret', () => {
        expect(verifyMetaSignature({ appSecret: APP_SECRET, rawBody: body, header: sign('another-secret') })).toBe(false);
        expect(verifyMetaSignature({ appSecret: APP_SECRET, rawBody: `${body} `, header: sign(APP_SECRET) })).toBe(false);
        expect(verifyMetaSignature({ appSecret: APP_SECRET, rawBody: body, header: undefined })).toBe(false);
        expect(verifyMetaSignature({ appSecret: null, rawBody: body, header: sign(APP_SECRET) })).toBe(false);
        expect(verifyMetaSignature({ appSecret: APP_SECRET, rawBody: body, header: sign(APP_SECRET).replace('sha256=', 'sha1=') })).toBe(false);
    });
});

describe('handleMetaWebhook', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.putGatewayMedia.mockResolvedValue({ isErr: () => false });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('forwards a received message once, however many times Meta delivers it', async () => {
        const sessionId = randomUUID();
        mocks.findConnections.mockResolvedValue([waConnection(sessionId)]);

        // A fresh message id per run: the dedupe store outlives a test.
        const body = structuredClone(f.waTextMessage);
        const id = `wamid.${randomUUID()}`;
        (body.entry[0]!.changes[0]!.value as any).messages[0].id = id;

        expect(await handleMetaWebhook(context('whatsapp-cloud'), body)).toEqual({ forwarded: 1 });
        expect(await handleMetaWebhook(context('whatsapp-cloud'), body)).toEqual({ forwarded: 0 });

        expect(mocks.findConnections).toHaveBeenCalledWith('phone_number_id', f.PHONE_NUMBER_ID, 2, 3);
        expect(forwarded()).toHaveLength(1);
        const [event] = forwarded();
        expect(event).toMatchObject({
            type: 'message.received',
            channelType: 'WHATSAPP_OFC',
            channelId: sessionId,
            tenantId: TENANT,
            providerEventId: `received:${id}`,
            payload: { providerMessageId: id, chat: { type: 'contact', externalId: '5511999990000' }, content: { kind: 'text' }, fromMe: false, media: null }
        });
        expect(event!.payload['windowExpiresAt']).toBe(new Date(1749416383 * 1000 + 24 * 3600 * 1000).toISOString());

        const window = await getWindow({ kind: 'whatsapp-cloud', sessionId, externalId: '5511999990000' });
        expect(window.lastInboundAt).toBe(new Date(1749416383 * 1000).toISOString());
    });

    it('reports a status with the caller messageId and the cost of the message', async () => {
        const sessionId = randomUUID();
        mocks.findConnections.mockResolvedValue([waConnection(sessionId)]);

        await handleMetaWebhook(context('whatsapp-cloud'), f.waStatusSent);

        expect(forwarded()[0]).toMatchObject({
            type: 'message.status',
            payload: {
                messageId: '0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e',
                status: 'SENT',
                providerMessageId: 'wamid.SENT1',
                recipientExternalId: '5511999990000',
                cost: { billable: true, pricingModel: 'PMP', category: 'marketing', pricingType: 'regular', market: 'BR' }
            }
        });
    });

    it('stores a received file in the media bucket', async () => {
        const sessionId = randomUUID();
        mocks.findConnections.mockResolvedValue([waConnection(sessionId)]);
        const fetchMock = vi.fn((url: URL | string, _init?: RequestInit) => {
            if (String(url).includes('/1003383421387256')) {
                return Promise.resolve(
                    new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'image/jpeg' }))
                );
            }
            return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } }));
        });
        vi.stubGlobal('fetch', fetchMock);

        const body = structuredClone(f.waImageMessage);
        (body.entry[0]!.changes[0]!.value as any).messages[0].id = `wamid.${randomUUID()}`;
        await handleMetaWebhook(context('whatsapp-cloud'), body);

        // The media URL needs the business token.
        expect(fetchMock.mock.calls[1]![1]).toMatchObject({ headers: { authorization: 'Bearer business-token' } });
        const stored = mocks.putGatewayMedia.mock.calls[0]![0] as { objectKey: string; contentType: string };
        expect(stored.objectKey).toMatch(new RegExp(`^tenants/${TENANT}/inbox/${sessionId}/[0-9a-f]{40}$`));
        expect(stored.contentType).toBe('image/jpeg');
        expect(forwarded()[0]!.payload['media']).toEqual({ objectKey: stored.objectKey, contentType: 'image/jpeg', fileName: null, sizeBytes: 3 });
    });

    it('flags the connection when Meta bans the WABA', async () => {
        const sessionId = randomUUID();
        mocks.findConnections.mockResolvedValue([waConnection(sessionId)]);

        await handleMetaWebhook(context('whatsapp-cloud'), f.waAccountBanned);

        expect(mocks.findConnections).toHaveBeenCalledWith('waba_id', f.WABA_ID, 2, 3);
        expect(mocks.onConnectionStatus).toHaveBeenCalledWith(
            expect.objectContaining({ meta: 'whatsapp-cloud', sessionId }),
            expect.objectContaining({ status: 'BANNED' })
        );
        expect(forwarded()[0]).toMatchObject({ type: 'channel.status', payload: { status: 'BANNED' } });
    });

    it('forwards template status updates', async () => {
        mocks.findConnections.mockResolvedValue([waConnection(randomUUID())]);
        await handleMetaWebhook(context('whatsapp-cloud'), f.waTemplateApproved);
        expect(forwarded()[0]).toMatchObject({ type: 'template.status', payload: { name: 'order_confirmation', status: 'APPROVED' } });
    });

    it('ignores what matches no connection', async () => {
        mocks.findConnections.mockResolvedValue(null);
        expect(await handleMetaWebhook(context('whatsapp-cloud'), f.waTextMessage)).toEqual({ forwarded: 0 });
        expect(mocks.forwardToWebhooks).not.toHaveBeenCalled();
    });

    it('lets Meta retry an event whose forwarding failed', async () => {
        mocks.findConnections.mockResolvedValue([waConnection(randomUUID())]);
        const body = structuredClone(f.waTextMessage);
        (body.entry[0]!.changes[0]!.value as any).messages[0].id = `wamid.${randomUUID()}`;

        mocks.forwardToWebhooks.mockRejectedValueOnce(new Error('db down'));
        await expect(handleMetaWebhook(context('whatsapp-cloud'), body)).rejects.toThrow('db down');
        expect(await handleMetaWebhook(context('whatsapp-cloud'), body)).toEqual({ forwarded: 1 });
    });

    it('skips the Instagram echo of a message Tenklo sent, and reports its read with the messageId', async () => {
        const sessionId = randomUUID();
        mocks.findConnections.mockResolvedValue([igConnection(sessionId)]);
        await rememberSentMessage(sessionId, 'IGSENT1', 'my-message-id');

        expect(await handleMetaWebhook(context('instagram-direct'), f.igEcho('IGSENT1'))).toEqual({ forwarded: 0 });
        await handleMetaWebhook(context('instagram-direct'), f.igRead);

        expect(mocks.findConnections).toHaveBeenCalledWith('ig_user_id', f.IG_USER_ID, 2, 3);
        expect(forwarded()).toHaveLength(1);
        expect(forwarded()[0]).toMatchObject({ type: 'message.status', channelType: 'INSTAGRAM', payload: { messageId: 'my-message-id', status: 'READ' } });
    });

    it('forwards an Instagram message sent from the app as fromMe', async () => {
        mocks.findConnections.mockResolvedValue([igConnection(randomUUID())]);
        await handleMetaWebhook(context('instagram-direct'), f.igEcho(`IGAPP-${randomUUID()}`));
        expect(forwarded()[0]).toMatchObject({ type: 'message.received', payload: { fromMe: true, chat: { externalId: '1234567890123456' } } });
        expect(forwarded()[0]!.payload).not.toHaveProperty('windowExpiresAt');
    });
});
