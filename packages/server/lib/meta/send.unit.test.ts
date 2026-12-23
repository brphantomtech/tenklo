import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Ok } from '@nangohq/utils';

import { instagramPayload, MetaSendError, MetaUnsupportedError, sendMetaMessage, whatsappPayload } from './send.js';
import { sentMessageIdOf } from './sent.js';

import type { MetaChannelTarget } from './channels.js';
import type { MetaSendInput } from './send.js';

const mocks = vi.hoisted(() => ({ openGatewayMedia: vi.fn() }));
vi.mock('../whatsapp/gateway.js', () => ({ openGatewayMedia: mocks.openGatewayMedia }));

const MESSAGE_ID = '0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e';
const upload = vi.fn(() => Promise.resolve(Ok('media-id-1')));
const media = { objectKey: 'tenants/t/media/s/file', mimeType: 'application/pdf', fileName: 'invoice.pdf' };

function waTarget(): MetaChannelTarget {
    return {
        kind: 'whatsapp-cloud',
        sessionId: randomUUID(),
        token: 'business-token',
        wabaId: '1',
        phoneNumberId: '106540352242922',
        pageId: null,
        igUserId: null
    };
}
function igTarget(): MetaChannelTarget {
    return {
        kind: 'instagram-direct',
        sessionId: randomUUID(),
        token: 'page-token',
        wabaId: null,
        phoneNumberId: null,
        pageId: '1122334455',
        igUserId: '178414'
    };
}
const input = (content: MetaSendInput['content'], extra: Partial<MetaSendInput> = {}): MetaSendInput => ({
    messageId: MESSAGE_ID,
    to: { kind: 'contact', externalId: '5511999990000@s.whatsapp.net' },
    content,
    ...extra
});

describe('whatsappPayload', () => {
    it('sends text to the digits of the recipient, with the messageId as callback data', async () => {
        const payload = await whatsappPayload(input({ kind: 'text', text: 'Olá https://tenklo.dev' }, { replyTo: 'wamid.Q' }), upload);
        expect(payload.unwrap()).toEqual({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: '5511999990000',
            biz_opaque_callback_data: MESSAGE_ID,
            context: { message_id: 'wamid.Q' },
            type: 'text',
            text: { body: 'Olá https://tenklo.dev', preview_url: true }
        });
    });

    it('uploads a document and sends it by id, with its caption and file name', async () => {
        const payload = await whatsappPayload(input({ kind: 'document', media, caption: 'Sua fatura' }), upload);
        expect(payload.unwrap()).toMatchObject({ type: 'document', document: { id: 'media-id-1', caption: 'Sua fatura', filename: 'invoice.pdf' } });
        expect(upload).toHaveBeenCalledWith(media);
    });

    it('builds the components of a template from the simplified fields', async () => {
        const payload = await whatsappPayload(
            input({
                kind: 'template',
                template: {
                    name: 'order_confirmation',
                    language: 'pt_BR',
                    headerMedia: { ...media, kind: 'document' },
                    bodyParameters: ['Maria', '#123'],
                    buttonParameters: [{ index: 0, subType: 'url', value: 'abc123' }]
                }
            }),
            upload
        );
        expect(payload.unwrap()).toMatchObject({
            type: 'template',
            template: {
                name: 'order_confirmation',
                language: { code: 'pt_BR' },
                components: [
                    { type: 'header', parameters: [{ type: 'document', document: { id: 'media-id-1', filename: 'invoice.pdf' } }] },
                    {
                        type: 'body',
                        parameters: [
                            { type: 'text', text: 'Maria' },
                            { type: 'text', text: '#123' }
                        ]
                    },
                    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'abc123' }] }
                ]
            }
        });
    });

    it('sends raw components as they are', async () => {
        const components = [{ type: 'body', parameters: [{ type: 'currency', currency: { fallback_value: 'R$10', code: 'BRL', amount_1000: 10000 } }] }];
        const payload = await whatsappPayload(input({ kind: 'template', template: { name: 'promo', language: 'pt_BR', components } }), upload);
        expect((payload.unwrap() as any).template.components).toBe(components);
    });

    it('refuses groups', async () => {
        const payload = await whatsappPayload(input({ kind: 'text', text: 'x' }, { to: { kind: 'group', externalId: '123@g.us' } }), upload);
        expect(payload.isErr() && payload.error).toBeInstanceOf(MetaUnsupportedError);
    });
});

describe('instagramPayload', () => {
    it('answers within the window, or with the HUMAN_AGENT tag', async () => {
        const to = { kind: 'contact' as const, externalId: '1234567890123456' };
        expect((await instagramPayload(input({ kind: 'text', text: 'Oi' }, { to }), upload)).unwrap()).toEqual({
            recipient: { id: '1234567890123456' },
            messaging_type: 'RESPONSE',
            message: { text: 'Oi' }
        });
        expect((await instagramPayload(input({ kind: 'text', text: 'Oi' }, { to, tag: 'HUMAN_AGENT' }), upload)).unwrap()).toMatchObject({
            messaging_type: 'MESSAGE_TAG',
            tag: 'HUMAN_AGENT'
        });
    });

    it('sends files by attachment id, and refuses templates', async () => {
        const to = { kind: 'contact' as const, externalId: '1234567890123456' };
        expect((await instagramPayload(input({ kind: 'image', media: { ...media, mimeType: 'image/png' } }, { to }), upload)).unwrap()).toMatchObject({
            message: { attachment: { type: 'image', payload: { attachment_id: 'media-id-1' } } }
        });
        const template = await instagramPayload(input({ kind: 'template', template: { name: 'x', language: 'pt_BR' } }, { to }), upload);
        expect(template.isErr() && template.error).toBeInstanceOf(MetaUnsupportedError);
    });
});

describe('sendMetaMessage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('sends to the number and remembers the messageId of the wamid', async () => {
        const fetchMock = vi.fn(() =>
            Promise.resolve(
                new Response(
                    JSON.stringify({
                        messaging_product: 'whatsapp',
                        contacts: [{ input: '5511999990000', wa_id: '5511999990000' }],
                        messages: [{ id: 'wamid.NEW' }]
                    })
                )
            )
        );
        vi.stubGlobal('fetch', fetchMock);
        const target = waTarget();

        const sent = await sendMetaMessage(target, input({ kind: 'text', text: 'Olá' }));

        expect(sent.unwrap()).toEqual({ providerMessageId: 'wamid.NEW' });
        const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
        expect(url.href).toBe('https://graph.facebook.com/v24.0/106540352242922/messages');
        expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer business-token', 'content-type': 'application/json' } });
        expect(await sentMessageIdOf(target.sessionId, 'wamid.NEW')).toBe(MESSAGE_ID);
    });

    it("turns Meta's refusal into a MetaSendError with the contract code", async () => {
        vi.stubGlobal('fetch', () =>
            Promise.resolve(
                new Response(
                    JSON.stringify({
                        error: { message: 'Re-engagement message', code: 131047, error_data: { details: 'more than 24 hours' }, fbtrace_id: 'x' }
                    }),
                    {
                        status: 400
                    }
                )
            )
        );
        const sent = await sendMetaMessage(waTarget(), input({ kind: 'text', text: 'Olá' }));
        expect(sent.isErr() && sent.error).toBeInstanceOf(MetaSendError);
        expect(sent.isErr() && (sent.error as MetaSendError).errorCode).toBe('CHANNEL_SEND_RESTRICTED');
        expect(sent.isErr() && sent.error.message).toBe('131047 Re-engagement message: more than 24 hours');
    });

    it('reports Meta unreachable as a transient error', async () => {
        vi.stubGlobal('fetch', () => Promise.reject(new Error('ECONNRESET')));
        const sent = await sendMetaMessage(waTarget(), input({ kind: 'text', text: 'Olá' }));
        expect(sent.isErr() && sent.error).not.toBeInstanceOf(MetaSendError);
    });

    it('uploads a WhatsApp file from the bucket to the number before sending it', async () => {
        mocks.openGatewayMedia.mockResolvedValue(Ok(new Response(new Uint8Array([1, 2, 3]))));
        const fetchMock = vi.fn((url: URL) =>
            Promise.resolve(new Response(JSON.stringify(url.href.endsWith('/media') ? { id: 'uploaded-1' } : { messages: [{ id: 'wamid.DOC' }] })))
        );
        vi.stubGlobal('fetch', fetchMock);

        const sent = await sendMetaMessage(waTarget(), input({ kind: 'document', media }));

        expect(sent.unwrap()).toEqual({ providerMessageId: 'wamid.DOC' });
        const [uploadUrl, uploadInit] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
        expect(uploadUrl.href).toBe('https://graph.facebook.com/v24.0/106540352242922/media');
        const form = uploadInit.body as FormData;
        expect(form.get('messaging_product')).toBe('whatsapp');
        expect(form.get('type')).toBe('application/pdf');
        expect(JSON.parse((fetchMock.mock.calls[1] as unknown as [URL, RequestInit])[1].body as string)).toMatchObject({ document: { id: 'uploaded-1' } });
    });

    it('sends Instagram messages through the Page and remembers the mid', async () => {
        const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ recipient_id: '1234567890123456', message_id: 'IGMID1' }))));
        vi.stubGlobal('fetch', fetchMock);
        const target = igTarget();

        const sent = await sendMetaMessage(target, input({ kind: 'text', text: 'Oi' }, { to: { kind: 'contact', externalId: '1234567890123456' } }));

        expect(sent.unwrap()).toEqual({ providerMessageId: 'IGMID1' });
        expect((fetchMock.mock.calls[0] as unknown as [URL])[0].href).toBe('https://graph.facebook.com/v24.0/1122334455/messages');
        expect(await sentMessageIdOf(target.sessionId, 'IGMID1')).toBe(MESSAGE_ID);
    });
});
