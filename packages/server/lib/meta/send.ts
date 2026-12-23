import { Err, Ok } from '@nangohq/utils';

import { openGatewayMedia } from '../whatsapp/gateway.js';
import { waIdOf } from './channels.js';
import { graphRequest, MetaApiError } from './graph.js';
import { instagramErrorCode, whatsappErrorCode } from './parse.js';
import { rememberSentMessage } from './sent.js';

import type { MetaChannelTarget } from './channels.js';
import type { ChannelTemplateContent, WhatsAppMediaRef, WhatsAppMessageContent, WhatsAppTemplateMessage } from '@nangohq/types';
import type { Result } from '@nangohq/utils';

/** Polls are whatsapp-web only: the controller refuses them on the Meta channels. */
export type MetaMessageContent = Exclude<WhatsAppMessageContent, { kind: 'poll' }> | ChannelTemplateContent;

export interface MetaSendInput {
    messageId: string;
    to: { kind: 'contact' | 'group'; externalId: string };
    content: MetaMessageContent;
    replyTo?: string | undefined;
    tag?: 'HUMAN_AGENT' | undefined;
}

/** A send Meta refused: reported as a FAILED message.status, with the contract's error code. */
export class MetaSendError extends Error {
    constructor(
        readonly errorCode: string,
        message: string
    ) {
        super(message);
    }
}

/** A request the channel cannot carry at all (a group, a template on Instagram, ...): a 400 for the caller. */
export class MetaUnsupportedError extends Error {}

/** Uploads a file of the media bucket to Meta, which answers the id to send it with. */
export type MediaUploader = (media: WhatsAppMediaRef) => Promise<Result<string>>;

/** The id to send a WhatsApp file with: uploaded to the number's media (kept 30 days by Meta). */
export function whatsappMediaUploader(target: MetaChannelTarget): MediaUploader {
    return async (media) => {
        const file = await readMedia(media);
        if (file.isErr()) {
            return Err(file.error);
        }
        const form = new FormData();
        form.set('messaging_product', 'whatsapp');
        form.set('type', media.mimeType);
        form.set('file', new Blob([new Uint8Array(file.value)], { type: media.mimeType }), media.fileName ?? 'file');
        const uploaded = await graphRequest<{ id: string }>({
            method: 'POST',
            path: `/${target.phoneNumberId}/media`,
            token: target.token,
            form,
            timeoutMs: 120_000
        });
        return uploaded.isErr() ? Err(uploaded.error) : Ok(uploaded.value.id);
    };
}

const IG_ATTACHMENT_TYPE: Record<string, string> = { image: 'image', video: 'video', audio: 'audio', document: 'file' };

/** The attachment id to send an Instagram file with, from the Page's attachment upload API. */
export function instagramMediaUploader(target: MetaChannelTarget): MediaUploader {
    return async (media) => {
        const file = await readMedia(media);
        if (file.isErr()) {
            return Err(file.error);
        }
        const type = IG_ATTACHMENT_TYPE[mediaKindOf(media.mimeType)] ?? 'file';
        const form = new FormData();
        form.set('platform', 'instagram');
        form.set('message', JSON.stringify({ attachment: { type, payload: { is_reusable: false } } }));
        form.set('filedata', new Blob([new Uint8Array(file.value)], { type: media.mimeType }), media.fileName ?? 'file');
        const uploaded = await graphRequest<{ attachment_id: string }>({
            method: 'POST',
            path: `/${target.pageId}/message_attachments`,
            token: target.token,
            form,
            timeoutMs: 120_000
        });
        return uploaded.isErr() ? Err(uploaded.error) : Ok(uploaded.value.attachment_id);
    };
}

function mediaKindOf(mimeType: string): 'image' | 'video' | 'audio' | 'document' {
    const top = mimeType.split('/')[0];
    return top === 'image' || top === 'video' || top === 'audio' ? top : 'document';
}

async function readMedia(media: WhatsAppMediaRef): Promise<Result<Buffer>> {
    const opened = await openGatewayMedia(media.objectKey, 'whatsapp');
    if (opened.isErr()) {
        return Err(opened.error);
    }
    if (!opened.value) {
        return Err(new MetaSendError('MEDIA_NOT_FOUND', 'The media is not in the bucket anymore'));
    }
    return Ok(Buffer.from(await opened.value.arrayBuffer()));
}

/** The components of a template message, from the simplified fields or the raw ones. */
export async function templateComponents(template: WhatsAppTemplateMessage, upload: MediaUploader): Promise<Result<Record<string, unknown>[]>> {
    if (template.components) {
        return Ok(template.components);
    }
    const components: Record<string, unknown>[] = [];
    if (template.headerMedia) {
        const id = await upload(template.headerMedia);
        if (id.isErr()) {
            return Err(id.error);
        }
        const kind = template.headerMedia.kind;
        components.push({
            type: 'header',
            parameters: [
                {
                    type: kind,
                    [kind]: { id: id.value, ...(kind === 'document' && template.headerMedia.fileName ? { filename: template.headerMedia.fileName } : {}) }
                }
            ]
        });
    } else if (template.headerText !== undefined) {
        components.push({ type: 'header', parameters: [{ type: 'text', text: template.headerText }] });
    }
    if (template.bodyParameters && template.bodyParameters.length > 0) {
        components.push({ type: 'body', parameters: template.bodyParameters.map((text) => ({ type: 'text', text })) });
    }
    for (const button of template.buttonParameters ?? []) {
        const parameter =
            button.subType === 'quick_reply'
                ? { type: 'payload', payload: button.value }
                : button.subType === 'copy_code'
                  ? { type: 'coupon_code', coupon_code: button.value }
                  : { type: 'text', text: button.value };
        components.push({ type: 'button', sub_type: button.subType, index: String(button.index), parameters: [parameter] });
    }
    return Ok(components);
}

/** The body of a POST /{phone-number-id}/messages. */
export async function whatsappPayload(input: MetaSendInput, upload: MediaUploader): Promise<Result<Record<string, unknown>>> {
    if (input.to.kind !== 'contact') {
        return Err(new MetaUnsupportedError('The WhatsApp Cloud API connection sends to contacts only'));
    }
    const to = waIdOf(input.to.externalId);
    if (!to) {
        return Err(new MetaUnsupportedError('to.externalId must be a phone number with its country code'));
    }
    const base: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        // Echoed in the status webhooks, so they report the caller's messageId.
        biz_opaque_callback_data: input.messageId,
        ...(input.replyTo ? { context: { message_id: input.replyTo } } : {})
    };

    const { content } = input;
    switch (content.kind) {
        case 'text':
            return Ok({ ...base, type: 'text', text: { body: content.text, preview_url: /https?:\/\//.test(content.text) } });
        case 'template': {
            const components = await templateComponents(content.template, upload);
            if (components.isErr()) {
                return Err(components.error);
            }
            return Ok({
                ...base,
                type: 'template',
                template: {
                    name: content.template.name,
                    language: { code: content.template.language },
                    ...(components.value.length > 0 ? { components: components.value } : {})
                }
            });
        }
        default: {
            const id = await upload(content.media);
            if (id.isErr()) {
                return Err(id.error);
            }
            const media: Record<string, unknown> = { id: id.value };
            if (content.caption && content.kind !== 'audio') {
                media['caption'] = content.caption;
            }
            if (content.kind === 'document' && content.media.fileName) {
                media['filename'] = content.media.fileName;
            }
            return Ok({ ...base, type: content.kind, [content.kind]: media });
        }
    }
}

/** The body of a POST /{page-id}/messages for Instagram. */
export async function instagramPayload(input: MetaSendInput, upload: MediaUploader): Promise<Result<Record<string, unknown>>> {
    if (input.to.kind !== 'contact') {
        return Err(new MetaUnsupportedError('Instagram Direct sends to contacts only'));
    }
    const base: Record<string, unknown> = {
        recipient: { id: input.to.externalId },
        ...(input.tag ? { messaging_type: 'MESSAGE_TAG', tag: input.tag } : { messaging_type: 'RESPONSE' })
    };
    const { content } = input;
    switch (content.kind) {
        case 'text':
            return Ok({ ...base, message: { text: content.text } });
        case 'template':
            return Err(new MetaUnsupportedError('Templates are a WhatsApp Cloud API feature: Instagram only answers within the conversation window'));
        default: {
            if (content.caption) {
                return Err(new MetaUnsupportedError('Instagram attachments have no caption: send the text as its own message'));
            }
            const id = await upload(content.media);
            if (id.isErr()) {
                return Err(id.error);
            }
            return Ok({ ...base, message: { attachment: { type: IG_ATTACHMENT_TYPE[content.kind] ?? 'file', payload: { attachment_id: id.value } } } });
        }
    }
}

/**
 * Sends a message through Meta right away. Ok carries Meta's id of the message; a MetaSendError is a refusal to report
 * as FAILED; a MetaUnsupportedError is the caller's mistake; any other error is transient (Meta or the bucket unreachable).
 */
export async function sendMetaMessage(target: MetaChannelTarget, input: MetaSendInput): Promise<Result<{ providerMessageId: string }>> {
    const isWhatsApp = target.kind === 'whatsapp-cloud';
    const upload = isWhatsApp ? whatsappMediaUploader(target) : instagramMediaUploader(target);
    const payload = isWhatsApp ? await whatsappPayload(input, upload) : await instagramPayload(input, upload);
    if (payload.isErr()) {
        return Err(toSendError(payload.error, isWhatsApp));
    }

    const path = isWhatsApp ? `/${target.phoneNumberId}/messages` : `/${target.pageId}/messages`;
    const sent = await graphRequest<{ messages?: { id: string }[]; message_id?: string }>({ method: 'POST', path, token: target.token, json: payload.value });
    if (sent.isErr()) {
        return Err(toSendError(sent.error, isWhatsApp));
    }
    const providerMessageId = isWhatsApp ? sent.value.messages?.[0]?.id : sent.value.message_id;
    if (!providerMessageId) {
        return Err(new MetaSendError('PROVIDER_ERROR', 'Meta accepted the message without an id'));
    }
    await rememberSentMessage(target.sessionId, providerMessageId, input.messageId);
    return Ok({ providerMessageId });
}

function toSendError(err: Error, isWhatsApp: boolean): Error {
    if (err instanceof MetaSendError || err instanceof MetaUnsupportedError) {
        return err;
    }
    if (err instanceof MetaApiError) {
        const code = isWhatsApp ? whatsappErrorCode(err.code) : instagramErrorCode(err.code, err.subcode);
        return new MetaSendError(code, `${err.code ?? ''} ${err.message}${err.details ? `: ${err.details}` : ''}`.trim());
    }
    // Meta or the media bucket unreachable: transient, the caller retries.
    return err;
}
