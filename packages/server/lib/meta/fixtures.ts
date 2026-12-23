/**
 * Webhook payloads as Meta documents them (WhatsApp Cloud API and Instagram Messaging webhooks references), with the
 * ids replaced. Shared by the unit tests.
 */

export const WABA_ID = '102290129340398';
export const PHONE_NUMBER_ID = '106540352242922';
export const IG_USER_ID = '17841405822304914';

const waEnvelope = (field: string, value: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: WABA_ID, changes: [{ field, value }] }]
});

const metadata = { display_phone_number: '15550783881', phone_number_id: PHONE_NUMBER_ID };

export const waTextMessage = waEnvelope('messages', {
    messaging_product: 'whatsapp',
    metadata,
    contacts: [{ profile: { name: 'Sheena Nelson' }, wa_id: '5511999990000' }],
    messages: [
        {
            from: '5511999990000',
            id: 'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=',
            timestamp: '1749416383',
            type: 'text',
            text: { body: 'Does it come in another color?' }
        }
    ]
});

export const waImageMessage = waEnvelope('messages', {
    messaging_product: 'whatsapp',
    metadata,
    contacts: [{ profile: { name: 'Sheena Nelson' }, wa_id: '5511999990000' }],
    messages: [
        {
            from: '5511999990000',
            id: 'wamid.IMAGE1',
            timestamp: '1749416383',
            type: 'image',
            context: { from: '15550783881', id: 'wamid.QUOTED' },
            image: { caption: 'This one', mime_type: 'image/jpeg', sha256: 'abc', id: '1003383421387256' }
        }
    ]
});

export const waButtonReply = waEnvelope('messages', {
    messaging_product: 'whatsapp',
    metadata,
    contacts: [{ profile: { name: 'Sheena Nelson' }, wa_id: '5511999990000' }],
    messages: [
        {
            from: '5511999990000',
            id: 'wamid.BUTTON1',
            timestamp: '1749416383',
            type: 'interactive',
            interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'Confirmar' } }
        }
    ]
});

export const waStatusSent = waEnvelope('messages', {
    messaging_product: 'whatsapp',
    metadata,
    statuses: [
        {
            id: 'wamid.SENT1',
            status: 'sent',
            timestamp: '1750263773',
            recipient_id: '5511999990000',
            biz_opaque_callback_data: '0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e',
            pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }
        }
    ]
});

export const waStatusFailed = waEnvelope('messages', {
    messaging_product: 'whatsapp',
    metadata,
    statuses: [
        {
            id: 'wamid.FAILED1',
            status: 'failed',
            timestamp: '1750263773',
            recipient_id: '5511999990000',
            errors: [
                {
                    code: 131047,
                    title: 'Re-engagement message',
                    message: 'Re-engagement message',
                    error_data: { details: 'Message failed to send because more than 24 hours have passed since the customer last replied to this number.' }
                }
            ]
        }
    ]
});

export const waTemplateApproved = waEnvelope('message_template_status_update', {
    event: 'APPROVED',
    message_template_id: 1689556908129832,
    message_template_name: 'order_confirmation',
    message_template_language: 'pt_BR',
    reason: 'NONE'
});

export const waAccountBanned = waEnvelope('account_update', {
    phone_number: '15550783881',
    event: 'DISABLED_UPDATE',
    ban_info: { waba_ban_state: 'DISABLE', waba_ban_date: '2026-12-01' }
});

export const waSmbEcho = waEnvelope('smb_message_echoes', {
    messaging_product: 'whatsapp',
    metadata,
    message_echoes: [
        { from: '15550783881', to: '5511999990000', id: 'wamid.ECHO1', timestamp: '1749416383', type: 'text', text: { body: 'Sent from the app' } }
    ]
});

const igEnvelope = (messaging: Record<string, unknown>[]) => ({
    object: 'instagram',
    entry: [{ id: IG_USER_ID, time: 1749416383000, messaging }]
});

export const igTextMessage = igEnvelope([
    {
        sender: { id: '1234567890123456' },
        recipient: { id: IG_USER_ID },
        timestamp: 1749416383000,
        message: { mid: 'aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjE3ODQxNDA1ODIyMzA0OTE0', text: 'Oi, tem disponível?' }
    }
]);

export const igImageMessage = igEnvelope([
    {
        sender: { id: '1234567890123456' },
        recipient: { id: IG_USER_ID },
        timestamp: 1749416383000,
        message: { mid: 'IGIMAGE1', attachments: [{ type: 'image', payload: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1' } }] }
    }
]);

export const igEcho = (mid: string) =>
    igEnvelope([
        { sender: { id: IG_USER_ID }, recipient: { id: '1234567890123456' }, timestamp: 1749416383000, message: { mid, text: 'Sim!', is_echo: true } }
    ]);

export const igRead = igEnvelope([{ sender: { id: '1234567890123456' }, recipient: { id: IG_USER_ID }, timestamp: 1749416390000, read: { mid: 'IGSENT1' } }]);

export const igReaction = igEnvelope([
    {
        sender: { id: '1234567890123456' },
        recipient: { id: IG_USER_ID },
        timestamp: 1749416395000,
        reaction: { mid: 'IGSENT1', action: 'react', reaction: 'love', emoji: '❤️' }
    }
]);
