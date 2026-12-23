import { describe, expect, it } from 'vitest';

import * as f from './fixtures.js';
import { instagramErrorCode, parseMetaWebhook, whatsappErrorCode } from './parse.js';

describe('parseMetaWebhook (WhatsApp)', () => {
    it('turns a text message into message.received, routed by the phone number id', () => {
        const [routed] = parseMetaWebhook(f.waTextMessage);
        expect(routed).toMatchObject({ routeBy: 'phone_number_id', value: f.PHONE_NUMBER_ID });
        expect(routed!.events).toEqual([
            {
                type: 'message.received',
                providerEventId: 'received:wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=',
                occurredAt: new Date(1749416383 * 1000).toISOString(),
                providerMessageId: 'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=',
                chat: { type: 'contact', externalId: '5511999990000' },
                from: { externalId: '5511999990000', phone: '5511999990000', name: 'Sheena Nelson' },
                fromMe: false,
                content: { kind: 'text', text: 'Does it come in another color?' },
                quotedProviderMessageId: null,
                media: null
            }
        ]);
    });

    it('keeps the media id, caption and quoted message of an image', () => {
        const event = parseMetaWebhook(f.waImageMessage)[0]!.events[0]!;
        expect(event).toMatchObject({
            content: { kind: 'image', text: 'This one' },
            quotedProviderMessageId: 'wamid.QUOTED',
            media: { id: '1003383421387256', mimeType: 'image/jpeg', fileName: null }
        });
    });

    it('reads a button reply as text with what was picked', () => {
        const event = parseMetaWebhook(f.waButtonReply)[0]!.events[0]!;
        expect(event).toMatchObject({ content: { kind: 'text', text: 'Confirmar' }, interactive: { type: 'button_reply', id: 'confirm', title: 'Confirmar' } });
    });

    it('turns a status into message.status, with the callback data and the pricing', () => {
        const event = parseMetaWebhook(f.waStatusSent)[0]!.events[0]!;
        expect(event).toMatchObject({
            type: 'message.status',
            providerEventId: 'status:wamid.SENT1:SENT',
            status: 'SENT',
            callbackData: '0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e',
            recipientExternalId: '5511999990000',
            pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }
        });
    });

    it('maps a failed status to the contract error code', () => {
        const event = parseMetaWebhook(f.waStatusFailed)[0]!.events[0]!;
        expect(event).toMatchObject({ status: 'FAILED', errorCode: 'CHANNEL_SEND_RESTRICTED' });
        expect((event as { errorMessage: string }).errorMessage).toContain('131047 Re-engagement message: Message failed to send');
    });

    it('routes template updates by WABA', () => {
        const [routed] = parseMetaWebhook(f.waTemplateApproved);
        expect(routed).toMatchObject({ routeBy: 'waba_id', value: f.WABA_ID });
        expect(routed!.events[0]).toMatchObject({
            type: 'template.status',
            payload: { templateId: '1689556908129832', name: 'order_confirmation', language: 'pt_BR', status: 'APPROVED', reason: null }
        });
    });

    it('turns a WABA ban into a BANNED channel.status', () => {
        const event = parseMetaWebhook(f.waAccountBanned)[0]!.events[0]!;
        expect(event).toMatchObject({ type: 'channel.status', payload: { status: 'BANNED', reason: 'BANNED', metaEvent: 'DISABLED_UPDATE' } });
    });

    it('turns a coexistence echo into a fromMe message of the contact chat', () => {
        const event = parseMetaWebhook(f.waSmbEcho)[0]!.events[0]!;
        expect(event).toMatchObject({
            type: 'message.received',
            fromMe: true,
            chat: { type: 'contact', externalId: '5511999990000' },
            content: { kind: 'text', text: 'Sent from the app' }
        });
    });

    it('ignores other objects and unknown fields', () => {
        expect(parseMetaWebhook({ object: 'page', entry: [{ id: '1', messaging: [] }] })).toEqual([]);
        expect(parseMetaWebhook({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'security', value: {} }] }] })).toEqual([]);
        expect(parseMetaWebhook(null)).toEqual([]);
    });
});

describe('parseMetaWebhook (Instagram)', () => {
    it('turns a DM into message.received, routed by the Instagram account id', () => {
        const [routed] = parseMetaWebhook(f.igTextMessage);
        expect(routed).toMatchObject({ routeBy: 'ig_user_id', value: f.IG_USER_ID });
        expect(routed!.events[0]).toMatchObject({
            type: 'message.received',
            chat: { type: 'contact', externalId: '1234567890123456' },
            from: { externalId: '1234567890123456', phone: null },
            content: { kind: 'text', text: 'Oi, tem disponível?' },
            fromMe: false,
            media: null
        });
    });

    it('keeps the CDN URL of an attachment', () => {
        const event = parseMetaWebhook(f.igImageMessage)[0]!.events[0]!;
        expect(event).toMatchObject({ content: { kind: 'image', text: null }, media: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1' } });
    });

    it('marks an echo as fromMe, in the chat of its recipient', () => {
        const event = parseMetaWebhook(f.igEcho('IGSENT1'))[0]!.events[0]!;
        expect(event).toMatchObject({ fromMe: true, chat: { externalId: '1234567890123456' }, providerMessageId: 'IGSENT1' });
    });

    it('turns a read into a READ message.status', () => {
        const event = parseMetaWebhook(f.igRead)[0]!.events[0]!;
        expect(event).toMatchObject({ type: 'message.status', status: 'READ', providerMessageId: 'IGSENT1', providerEventId: 'status:IGSENT1:READ' });
    });

    it('turns a reaction into a reaction message quoting its target', () => {
        const event = parseMetaWebhook(f.igReaction)[0]!.events[0]!;
        expect(event).toMatchObject({ content: { kind: 'reaction', text: '❤️' }, quotedProviderMessageId: 'IGSENT1' });
    });
});

describe('error codes', () => {
    it('maps the Cloud API codes', () => {
        expect(whatsappErrorCode(131047)).toBe('CHANNEL_SEND_RESTRICTED');
        expect(whatsappErrorCode(131026)).toBe('NOT_ON_WHATSAPP');
        expect(whatsappErrorCode(132001)).toBe('INVALID_COMMAND');
        expect(whatsappErrorCode(190)).toBe('CHANNEL_NOT_CONNECTED');
        expect(whatsappErrorCode(999999)).toBe('PROVIDER_ERROR');
    });

    it('maps the Instagram codes', () => {
        expect(instagramErrorCode(10, 2018278)).toBe('CHANNEL_SEND_RESTRICTED');
        expect(instagramErrorCode(551, null)).toBe('INVALID_RECIPIENT');
        expect(instagramErrorCode(1, null)).toBe('PROVIDER_ERROR');
    });
});
