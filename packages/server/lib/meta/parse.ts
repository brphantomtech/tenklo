import type { StatusPricing } from './pricing.js';

/**
 * Turns Meta webhooks (the whatsapp_business_account and instagram objects) into the events of the StackChat channel
 * contract, before they are routed to a connection. Pure: what needs the connection (media download, the messageId of
 * a sent message, the cost) is described here and resolved by the handler.
 */

export type ContentKind = 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'location' | 'contact' | 'reaction' | 'other';

/** A file of a received message, still at Meta. */
export interface PendingMedia {
    /** WhatsApp: the media id, resolved to a URL with the token. */
    id?: string | undefined;
    /** Instagram: the CDN URL. */
    url?: string | undefined;
    mimeType: string | null;
    fileName: string | null;
}

export interface ReceivedMessage {
    type: 'message.received';
    providerEventId: string;
    occurredAt: string;
    providerMessageId: string;
    chat: { type: 'contact'; externalId: string };
    from: { externalId: string; phone: string | null; name: string | null };
    content: { kind: ContentKind; text: string | null };
    quotedProviderMessageId: string | null;
    fromMe: boolean;
    media: PendingMedia | null;
    /** Buttons, lists and postbacks: what the contact picked. */
    interactive?: { type: string; id: string | null; title: string | null } | undefined;
    location?: { latitude: number; longitude: number; name: string | null; address: string | null } | undefined;
    referral?: Record<string, unknown> | undefined;
}

export interface MessageStatusUpdate {
    type: 'message.status';
    providerEventId: string;
    occurredAt: string;
    providerMessageId: string;
    status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
    /** WhatsApp: the messageId Tenklo sent in biz_opaque_callback_data. */
    callbackData: string | null;
    recipientExternalId: string | null;
    errorCode?: string | undefined;
    errorMessage?: string | undefined;
    pricing: StatusPricing | null;
    conversationId: string | null;
}

/** Events about the account rather than a message, forwarded with their own type. */
export interface AccountEvent {
    type: 'channel.status' | 'template.status' | 'template.category' | 'template.quality' | 'channel.quality' | 'history.synced' | 'contacts.synced';
    providerEventId: string;
    occurredAt: string;
    payload: Record<string, unknown>;
}

export type ParsedEvent = ReceivedMessage | MessageStatusUpdate | AccountEvent;

/** Where a parsed event goes: the connection(s) whose connection_config holds this value. */
export interface RoutedEvents {
    routeBy: 'phone_number_id' | 'waba_id' | 'ig_user_id';
    value: string;
    events: ParsedEvent[];
}

type Json = Record<string, any>;

const isoFromSeconds = (seconds: unknown): string => {
    const n = Number(seconds);
    return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date().toISOString();
};
const isoFromMs = (ms: unknown): string => {
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : new Date().toISOString();
};
const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const truncate = (text: string | null): string | null => (text && text.length > 4096 ? text.slice(0, 4096) : text);

// ---------------------------------------------------------------- WhatsApp

/** Error codes of the Cloud API, mapped to the contract's ErrorCode. https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes */
export function whatsappErrorCode(code: number | null | undefined): string {
    switch (code) {
        case 131047: // re-engagement: more than 24 h since the contact's last message
        case 131048: // spam rate limit
        case 131056: // pair rate limit
        case 130429: // throughput
        case 131031: // account locked
        case 368:
        case 131049: // not delivered to keep ecosystem engagement healthy (marketing limits)
            return 'CHANNEL_SEND_RESTRICTED';
        case 131026: // undeliverable: not on WhatsApp, old version, or did not accept the terms
            return 'NOT_ON_WHATSAPP';
        case 131030: // not in the test number's allowed list
        case 131021: // sender and recipient are the same
            return 'INVALID_RECIPIENT';
        case 131052:
        case 131053:
            return 'MEDIA_NOT_FOUND';
        case 131051:
            return 'UNSUPPORTED_CONTENT';
        case 190:
        case 133010: // number not registered
        case 131045: // incorrect certificate
            return 'CHANNEL_NOT_CONNECTED';
        case 100:
        case 131008:
        case 131009:
        case 132000:
        case 132001:
        case 132005:
        case 132007:
        case 132012:
        case 132015:
        case 132016:
        case 132068:
        case 132069:
            return 'INVALID_COMMAND';
        default:
            return 'PROVIDER_ERROR';
    }
}

const WA_STATUS: Record<string, MessageStatusUpdate['status']> = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' };

function whatsappContent(message: Json): Pick<ReceivedMessage, 'content' | 'media' | 'quotedProviderMessageId' | 'interactive' | 'location' | 'referral'> {
    const type = str(message['type']) ?? 'unknown';
    const quoted = str(message['context']?.['id']);
    const base = {
        quotedProviderMessageId: quoted,
        media: null as PendingMedia | null,
        ...(message['referral'] ? { referral: message['referral'] as Json } : {})
    };

    switch (type) {
        case 'text':
            return { ...base, content: { kind: 'text', text: truncate(str(message['text']?.['body'])) } };
        case 'image':
        case 'video':
        case 'audio':
        case 'document':
        case 'sticker': {
            const media = message[type] ?? {};
            return {
                ...base,
                content: { kind: type, text: truncate(str(media['caption'])) },
                media: { id: str(media['id']) ?? undefined, mimeType: str(media['mime_type']), fileName: str(media['filename']) }
            };
        }
        case 'location': {
            const loc = message['location'] ?? {};
            const name = str(loc['name']);
            const address = str(loc['address']);
            return {
                ...base,
                content: { kind: 'location', text: [name, address].filter(Boolean).join(' - ') || null },
                location: { latitude: Number(loc['latitude']), longitude: Number(loc['longitude']), name, address }
            };
        }
        case 'contacts': {
            const names = ((message['contacts'] as Json[] | undefined) ?? []).map((c) => str(c['name']?.['formatted_name'])).filter(Boolean);
            return { ...base, content: { kind: 'contact', text: names.join(', ') || null } };
        }
        case 'reaction':
            return {
                ...base,
                content: { kind: 'reaction', text: str(message['reaction']?.['emoji']) },
                quotedProviderMessageId: str(message['reaction']?.['message_id'])
            };
        case 'button':
            return {
                ...base,
                content: { kind: 'text', text: truncate(str(message['button']?.['text'])) },
                interactive: { type: 'button', id: str(message['button']?.['payload']), title: str(message['button']?.['text']) }
            };
        case 'interactive': {
            const interactive = message['interactive'] ?? {};
            const reply = interactive['button_reply'] ?? interactive['list_reply'] ?? interactive['nfm_reply'] ?? {};
            const title = str(reply['title']) ?? str(reply['body']);
            return {
                ...base,
                content: { kind: 'text', text: truncate(title) },
                interactive: { type: str(interactive['type']) ?? 'interactive', id: str(reply['id']), title }
            };
        }
        default:
            return { ...base, content: { kind: 'other', text: null } };
    }
}

function parseWhatsAppChange(wabaId: string, change: Json): RoutedEvents[] {
    const field = str(change['field']);
    const value: Json = change['value'] ?? {};
    const phoneNumberId = str(value['metadata']?.['phone_number_id']);

    if ((field === 'messages' || field === 'smb_message_echoes') && phoneNumberId) {
        const events: ParsedEvent[] = [];
        const names = new Map<string, string>();
        for (const contact of (value['contacts'] as Json[] | undefined) ?? []) {
            const waId = str(contact['wa_id']);
            const name = str(contact['profile']?.['name']);
            if (waId && name) {
                names.set(waId, name);
            }
        }

        for (const message of (value['messages'] as Json[] | undefined) ?? []) {
            const id = str(message['id']);
            const from = str(message['from']);
            if (!id || !from || message['type'] === 'system') {
                continue;
            }
            events.push({
                type: 'message.received',
                providerEventId: `received:${id}`,
                occurredAt: isoFromSeconds(message['timestamp']),
                providerMessageId: id,
                chat: { type: 'contact', externalId: from },
                from: { externalId: from, phone: from, name: names.get(from) ?? null },
                fromMe: false,
                ...whatsappContent(message)
            });
        }

        // Coexistence: what the business sent from the WhatsApp Business app.
        for (const echo of (value['message_echoes'] as Json[] | undefined) ?? []) {
            const id = str(echo['id']);
            const to = str(echo['to']);
            const from = str(echo['from']);
            if (!id || !to) {
                continue;
            }
            events.push({
                type: 'message.received',
                providerEventId: `received:${id}`,
                occurredAt: isoFromSeconds(echo['timestamp']),
                providerMessageId: id,
                chat: { type: 'contact', externalId: to },
                from: { externalId: from ?? phoneNumberId, phone: from, name: null },
                fromMe: true,
                ...whatsappContent(echo)
            });
        }

        for (const status of (value['statuses'] as Json[] | undefined) ?? []) {
            const id = str(status['id']);
            const mapped = WA_STATUS[str(status['status']) ?? ''];
            if (!id || !mapped) {
                continue;
            }
            const error = ((status['errors'] as Json[] | undefined) ?? [])[0];
            events.push({
                type: 'message.status',
                providerEventId: `status:${id}:${mapped}`,
                occurredAt: isoFromSeconds(status['timestamp']),
                providerMessageId: id,
                status: mapped,
                callbackData: str(status['biz_opaque_callback_data']),
                recipientExternalId: str(status['recipient_id']),
                ...(error
                    ? {
                          errorCode: whatsappErrorCode(Number(error['code'])),
                          errorMessage:
                              `${String(error['code'] ?? '')} ${str(error['title']) ?? ''}${error['error_data']?.['details'] ? `: ${String(error['error_data']['details'])}` : ''}`.trim()
                      }
                    : {}),
                pricing: (status['pricing'] as StatusPricing | undefined) ?? null,
                conversationId: str(status['conversation']?.['id'])
            });
        }
        return events.length > 0 ? [{ routeBy: 'phone_number_id', value: phoneNumberId, events }] : [];
    }

    const now = new Date().toISOString();
    const at = (seconds: unknown) => (seconds ? isoFromSeconds(seconds) : now);

    switch (field) {
        case 'message_template_status_update':
            return [
                {
                    routeBy: 'waba_id',
                    value: wabaId,
                    events: [
                        {
                            type: 'template.status',
                            providerEventId: `template.status:${String(value['message_template_id'])}:${String(value['event'])}:${String(value['reason'] ?? '')}`,
                            occurredAt: now,
                            payload: {
                                templateId: String(value['message_template_id'] ?? ''),
                                name: str(value['message_template_name']),
                                language: str(value['message_template_language']),
                                status: str(value['event']),
                                reason: str(value['reason']) === 'NONE' ? null : str(value['reason']),
                                ...(value['other_info'] ? { otherInfo: value['other_info'] } : {})
                            }
                        }
                    ]
                }
            ];
        case 'template_category_update':
            return [
                {
                    routeBy: 'waba_id',
                    value: wabaId,
                    events: [
                        {
                            type: 'template.category',
                            providerEventId: `template.category:${String(value['message_template_id'])}:${String(value['new_category'])}`,
                            occurredAt: now,
                            payload: {
                                templateId: String(value['message_template_id'] ?? ''),
                                name: str(value['message_template_name']),
                                language: str(value['message_template_language']),
                                previousCategory: str(value['previous_category']),
                                category: str(value['new_category'])
                            }
                        }
                    ]
                }
            ];
        case 'message_template_quality_update':
            return [
                {
                    routeBy: 'waba_id',
                    value: wabaId,
                    events: [
                        {
                            type: 'template.quality',
                            providerEventId: `template.quality:${String(value['message_template_id'])}:${String(value['new_quality_score'])}`,
                            occurredAt: now,
                            payload: {
                                templateId: String(value['message_template_id'] ?? ''),
                                name: str(value['message_template_name']),
                                language: str(value['message_template_language']),
                                previousQuality: str(value['previous_quality_score']),
                                quality: str(value['new_quality_score'])
                            }
                        }
                    ]
                }
            ];
        case 'phone_number_quality_update':
            return [
                {
                    routeBy: 'waba_id',
                    value: wabaId,
                    events: [
                        {
                            type: 'channel.quality',
                            providerEventId: `channel.quality:${String(value['display_phone_number'])}:${String(value['event'])}:${String(value['current_limit'] ?? '')}`,
                            occurredAt: now,
                            payload: {
                                phone: str(value['display_phone_number']),
                                event: str(value['event']),
                                messagingLimit: str(value['current_limit']) ?? str(value['old_limit'])
                            }
                        }
                    ]
                }
            ];
        case 'account_update': {
            const event = str(value['event']);
            const banned = event === 'DISABLED_UPDATE' || str(value['ban_info']?.['waba_ban_state']) === 'DISABLE';
            const removed = event === 'PARTNER_REMOVED' || event === 'ACCOUNT_OFFBOARDED';
            const restrictions = (value['restriction_info'] as Json[] | undefined) ?? [];
            if (!banned && !removed && restrictions.length === 0 && event !== 'ACCOUNT_RESTRICTION') {
                return [];
            }
            const status = banned ? 'BANNED' : removed ? 'DISCONNECTED' : 'CONNECTED';
            const restriction = restrictions[0];
            return [
                {
                    routeBy: 'waba_id',
                    value: wabaId,
                    events: [
                        {
                            type: 'channel.status',
                            providerEventId: `account_update:${wabaId}:${event}:${String(value['ban_info']?.['waba_ban_date'] ?? restriction?.['expiration'] ?? '')}`,
                            occurredAt: now,
                            payload: {
                                status,
                                ...(banned ? { reason: 'BANNED' } : removed ? { reason: 'LOGGED_OUT' } : {}),
                                ...(status === 'CONNECTED'
                                    ? {
                                          sendRestriction: {
                                              active: true,
                                              ...(restriction?.['expiration'] ? { until: String(restriction['expiration']) } : {}),
                                              ...(restriction?.['restriction_type'] ? { enforcementType: String(restriction['restriction_type']) } : {})
                                          }
                                      }
                                    : {}),
                                metaEvent: event
                            }
                        }
                    ]
                }
            ];
        }
        case 'history':
        case 'smb_app_state_sync': {
            if (!phoneNumberId) {
                return [];
            }
            const type = field === 'history' ? 'history.synced' : 'contacts.synced';
            return [
                {
                    routeBy: 'phone_number_id',
                    value: phoneNumberId,
                    events: [
                        {
                            type,
                            providerEventId: `${type}:${phoneNumberId}:${at(value['timestamp'])}:${JSON.stringify(value).length}`,
                            occurredAt: now,
                            payload: value
                        }
                    ]
                }
            ];
        }
        default:
            return [];
    }
}

// ---------------------------------------------------------------- Instagram

const IG_ATTACHMENT_KIND: Record<string, ContentKind> = { image: 'image', video: 'video', audio: 'audio', file: 'document', ig_reel: 'video', reel: 'video' };

/** Error codes of the Instagram messaging API, mapped to the contract's ErrorCode. */
export function instagramErrorCode(code: number | null | undefined, subcode: number | null | undefined): string {
    if (subcode === 2018278 || subcode === 2534022 || code === 10) {
        // outside the allowed window (24 h, or 7 days with HUMAN_AGENT)
        return 'CHANNEL_SEND_RESTRICTED';
    }
    if (code === 551 || subcode === 2018001 || subcode === 2534014) {
        return 'INVALID_RECIPIENT';
    }
    if (code === 190) {
        return 'CHANNEL_NOT_CONNECTED';
    }
    if (code === 100) {
        return 'INVALID_COMMAND';
    }
    if (code === 4 || code === 613) {
        return 'CHANNEL_SEND_RESTRICTED';
    }
    return 'PROVIDER_ERROR';
}

function instagramMessaging(igUserId: string, item: Json): ParsedEvent | null {
    const sender = str(item['sender']?.['id']);
    const recipient = str(item['recipient']?.['id']);
    const occurredAt = isoFromMs(item['timestamp']);
    if (!sender || !recipient) {
        return null;
    }

    const message: Json | undefined = item['message'];
    if (message) {
        const mid = str(message['mid']);
        if (!mid || message['is_deleted']) {
            return null;
        }
        const fromMe = message['is_echo'] === true || sender === igUserId;
        const contact = fromMe ? recipient : sender;
        const attachment = ((message['attachments'] as Json[] | undefined) ?? [])[0];
        const kind: ContentKind = attachment ? (IG_ATTACHMENT_KIND[str(attachment['type']) ?? ''] ?? 'other') : message['is_unsupported'] ? 'other' : 'text';
        const url = attachment ? str(attachment['payload']?.['url']) : null;
        const quickReply = message['quick_reply'];
        return {
            type: 'message.received',
            providerEventId: `received:${mid}`,
            occurredAt,
            providerMessageId: mid,
            chat: { type: 'contact', externalId: contact },
            from: { externalId: sender, phone: null, name: null },
            content: { kind, text: truncate(str(message['text'])) },
            quotedProviderMessageId: str(message['reply_to']?.['mid']),
            fromMe,
            media: url && kind !== 'other' ? { url, mimeType: null, fileName: null } : null,
            ...(quickReply ? { interactive: { type: 'quick_reply', id: str(quickReply['payload']), title: str(message['text']) } } : {}),
            ...(attachment && kind === 'other' ? { referral: { attachmentType: str(attachment['type']), url } } : {})
        };
    }

    const read: Json | undefined = item['read'];
    if (read) {
        const mid = str(read['mid']);
        if (!mid) {
            return null;
        }
        return {
            type: 'message.status',
            providerEventId: `status:${mid}:READ`,
            occurredAt,
            providerMessageId: mid,
            status: 'READ',
            callbackData: null,
            recipientExternalId: sender,
            pricing: null,
            conversationId: null
        };
    }

    const reaction: Json | undefined = item['reaction'];
    if (reaction) {
        const mid = str(reaction['mid']);
        if (!mid) {
            return null;
        }
        const removed = reaction['action'] === 'unreact';
        return {
            type: 'message.received',
            providerEventId: `reaction:${mid}:${sender}:${String(item['timestamp'])}`,
            occurredAt,
            providerMessageId: `reaction:${mid}:${String(item['timestamp'])}`,
            chat: { type: 'contact', externalId: sender === igUserId ? recipient : sender },
            from: { externalId: sender, phone: null, name: null },
            content: { kind: 'reaction', text: removed ? '' : (str(reaction['emoji']) ?? str(reaction['reaction'])) },
            quotedProviderMessageId: mid,
            fromMe: sender === igUserId,
            media: null
        };
    }

    const postback: Json | undefined = item['postback'];
    if (postback) {
        const mid = str(postback['mid']) ?? `postback:${sender}:${String(item['timestamp'])}`;
        return {
            type: 'message.received',
            providerEventId: `received:${mid}`,
            occurredAt,
            providerMessageId: mid,
            chat: { type: 'contact', externalId: sender },
            from: { externalId: sender, phone: null, name: null },
            content: { kind: 'text', text: truncate(str(postback['title'])) },
            quotedProviderMessageId: null,
            fromMe: false,
            media: null,
            interactive: { type: 'postback', id: str(postback['payload']), title: str(postback['title']) }
        };
    }

    return null;
}

// ---------------------------------------------------------------- Entry point

/** Parses a Meta webhook body. Unknown objects and fields parse to nothing. */
export function parseMetaWebhook(body: unknown): RoutedEvents[] {
    const root = (body ?? {}) as Json;
    const entries = (root['entry'] as Json[] | undefined) ?? [];
    const routed: RoutedEvents[] = [];

    if (root['object'] === 'whatsapp_business_account') {
        for (const entry of entries) {
            const wabaId = str(entry['id']) ?? '';
            for (const change of (entry['changes'] as Json[] | undefined) ?? []) {
                routed.push(...parseWhatsAppChange(wabaId, change));
            }
        }
        return routed;
    }

    if (root['object'] === 'instagram') {
        for (const entry of entries) {
            const igUserId = str(entry['id']);
            if (!igUserId) {
                continue;
            }
            const items: Json[] = [
                ...((entry['messaging'] as Json[] | undefined) ?? []),
                // The same events, as changes, when the app subscribes to the instagram object's messages field.
                ...((entry['changes'] as Json[] | undefined) ?? []).filter((c) => c['field'] === 'messages' && c['value']).map((c) => c['value'] as Json)
            ];
            const events = items.map((item) => instagramMessaging(igUserId, item)).filter((e): e is ParsedEvent => e !== null);
            if (events.length > 0) {
                routed.push({ routeBy: 'ig_user_id', value: igUserId, events });
            }
        }
    }
    return routed;
}
