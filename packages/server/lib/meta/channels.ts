import { Err, Ok } from '@nangohq/utils';

import type { DBConnectionDecrypted } from '@nangohq/types';
import type { Result } from '@nangohq/utils';

export const WHATSAPP_CLOUD_PROVIDER = 'whatsapp-cloud';
export const INSTAGRAM_DIRECT_PROVIDER = 'instagram-direct';

/**
 * The messaging channels Tenklo serves through Meta's APIs, without a gateway: the server calls the Graph API to send,
 * and Meta's webhooks become the same contract events the gateways send.
 */
export type MetaChannelKind = 'whatsapp-cloud' | 'instagram-direct';

export const META_CHANNEL_OF_PROVIDER: Record<string, MetaChannelKind> = {
    [WHATSAPP_CLOUD_PROVIDER]: 'whatsapp-cloud',
    [INSTAGRAM_DIRECT_PROVIDER]: 'instagram-direct'
};

/** The contract's channelType of each Meta channel's events. */
export const CHANNEL_TYPE_OF_META: Record<MetaChannelKind, 'WHATSAPP_OFC' | 'INSTAGRAM'> = {
    'whatsapp-cloud': 'WHATSAPP_OFC',
    'instagram-direct': 'INSTAGRAM'
};

/** The connection_config key a webhook is routed by: the WhatsApp number id, or the Instagram professional account id. */
export const ROUTING_KEY_OF_META: Record<MetaChannelKind, 'phone_number_id' | 'ig_user_id'> = {
    'whatsapp-cloud': 'phone_number_id',
    'instagram-direct': 'ig_user_id'
};

/** What sending and receiving on a Meta connection needs, read from its connection_config and credentials. */
export interface MetaChannelTarget {
    kind: MetaChannelKind;
    sessionId: string;
    /** The business token (WhatsApp) or the Page access token (Instagram). */
    token: string;
    wabaId: string | null;
    phoneNumberId: string | null;
    pageId: string | null;
    igUserId: string | null;
}

export function metaTargetOf(connection: Pick<DBConnectionDecrypted, 'connection_config' | 'credentials'>, kind: MetaChannelKind): Result<MetaChannelTarget> {
    const config = connection.connection_config;
    const str = (key: string): string | null => {
        const value: unknown = config[key];
        return typeof value === 'string' && value ? value : null;
    };
    const credentials = connection.credentials as { type?: string; access_token?: string };
    const sessionId = str('session_id');
    if (!sessionId || credentials.type !== 'OAUTH2' || !credentials.access_token) {
        return Err(new Error('meta_connection_not_onboarded'));
    }
    const target: MetaChannelTarget = {
        kind,
        sessionId,
        token: credentials.access_token,
        wabaId: str('waba_id'),
        phoneNumberId: str('phone_number_id'),
        pageId: str('page_id'),
        igUserId: str('ig_user_id')
    };
    if (kind === 'whatsapp-cloud' && (!target.phoneNumberId || !target.wabaId)) {
        return Err(new Error('meta_connection_not_onboarded'));
    }
    if (kind === 'instagram-direct' && (!target.pageId || !target.igUserId)) {
        return Err(new Error('meta_connection_not_onboarded'));
    }
    return Ok(target);
}

/** A recipient's WhatsApp id: the digits of a phone number, or of a JID. */
export function waIdOf(externalId: string): string {
    return externalId.split('@')[0]!.split(':')[0]!.replace(/\D/g, '');
}
