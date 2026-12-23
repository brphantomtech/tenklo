import { createHmac } from 'node:crypto';

import { getApiUrl } from '@nangohq/shared';
import { Err, getLogger, Ok } from '@nangohq/utils';

import { envs } from '../env.js';
import { graphRequest } from './graph.js';

import type { Result } from '@nangohq/utils';

const logger = getLogger('Meta.Signup');

/** The integration_config of whatsapp-cloud and instagram-direct (stored in the integration's custom fields). */
export interface MetaIntegrationConfig {
    /** The Facebook Login for Business configuration of the Embedded Signup. */
    configId: string | null;
    /** Answered to Meta's webhook verification (hub.verify_token). */
    webhookVerifyToken: string | null;
    /** whatsapp_business_app_onboarding: coexistence with the WhatsApp Business app. */
    featureType: string | null;
}

export function metaIntegrationConfig(custom: Record<string, string> | null | undefined): MetaIntegrationConfig {
    const str = (key: string) => (custom?.[key] && custom[key].trim() ? custom[key].trim() : null);
    return { configId: str('configId'), webhookVerifyToken: str('webhookVerifyToken'), featureType: str('featureType') };
}

/** Where Meta sends an integration's webhooks: the app's callback URL to set in its dashboard (or per WABA). */
export function metaWebhookUrl(environmentUuid: string, providerConfigKey: string): string {
    return `${getApiUrl()}/meta/webhook/${environmentUuid}/${encodeURIComponent(providerConfigKey)}`;
}

export class MetaSignupError extends Error {}

export interface EmbeddedSignupInput {
    code: string;
    wabaId?: string | undefined;
    phoneNumberId?: string | undefined;
    businessId?: string | undefined;
    event?: string | undefined;
}

export interface EmbeddedSignupResult {
    accessToken: string;
    raw: Record<string, unknown>;
    connectionConfig: {
        waba_id: string;
        phone_number_id: string;
        business_id?: string;
        display_phone_number?: string;
        verified_name?: string;
        coexistence: 'true' | 'false';
    };
}

interface PhoneNumber {
    id: string;
    display_phone_number?: string;
    verified_name?: string;
    platform_type?: string;
    status?: string;
    is_on_biz_app?: boolean;
}

/**
 * The two-step verification PIN a number is registered with. Derived, not stored: the same number always gets the same
 * PIN, so registering it again (after Meta deregistered it) needs nothing kept anywhere.
 */
export function registrationPin(phoneNumberId: string, secret: string): string {
    const digest = createHmac('sha256', secret).update(`meta-whatsapp-pin:${phoneNumberId}`).digest();
    return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

/**
 * Finishes an Embedded Signup for a Tech Provider: exchanges the code for the business token, finds the WABA and its
 * number, subscribes the app to the WABA's webhooks (pointing them at this integration), registers the number for the
 * Cloud API (not with coexistence, where it stays on the WhatsApp Business app) and asks for the app's contacts and
 * history (coexistence only).
 * https://developers.facebook.com/docs/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider
 */
export async function completeEmbeddedSignup({
    appId,
    appSecret,
    input,
    webhook
}: {
    appId: string;
    appSecret: string;
    input: EmbeddedSignupInput;
    webhook: { url: string; verifyToken: string } | null;
}): Promise<Result<EmbeddedSignupResult>> {
    const exchanged = await graphRequest<{ access_token?: string; token_type?: string; expires_in?: number }>({
        path: '/oauth/access_token',
        query: { client_id: appId, client_secret: appSecret, code: input.code }
    });
    if (exchanged.isErr()) {
        return Err(new MetaSignupError(`Meta did not exchange the code: ${exchanged.error.message}`));
    }
    const token = exchanged.value.access_token;
    if (!token) {
        return Err(new MetaSignupError('Meta exchanged the code without an access token'));
    }
    const onboarded = await onboardWhatsAppNumber({ appId, appSecret, token, input, webhook });
    if (onboarded.isErr()) {
        return Err(onboarded.error);
    }
    return Ok({ accessToken: token, raw: exchanged.value as Record<string, unknown>, connectionConfig: onboarded.value });
}

/**
 * Onboards the number a business token was granted: the steps of completeEmbeddedSignup after the code exchange. Also
 * used for a whatsapp-cloud connection created by the plain OAuth redirect, which carries no session info.
 */
export async function onboardWhatsAppNumber({
    appId,
    appSecret,
    token,
    input,
    webhook
}: {
    appId: string;
    appSecret: string;
    token: string;
    input: Omit<EmbeddedSignupInput, 'code'>;
    webhook: { url: string; verifyToken: string } | null;
}): Promise<Result<EmbeddedSignupResult['connectionConfig']>> {
    let wabaId = input.wabaId;
    if (!wabaId) {
        // No session info (the WA_EMBEDDED_SIGNUP message did not reach the page): the token knows the WABAs shared with the app.
        const debug = await graphRequest<{ data?: { granular_scopes?: { scope: string; target_ids?: string[] }[] } }>({
            path: '/debug_token',
            query: { input_token: token, access_token: `${appId}|${appSecret}` }
        });
        wabaId = debug.isOk() ? debug.value.data?.granular_scopes?.find((s) => s.scope === 'whatsapp_business_management')?.target_ids?.[0] : undefined;
        if (!wabaId) {
            return Err(new MetaSignupError('No WhatsApp Business Account was shared during the signup'));
        }
    }

    let phoneNumberId = input.phoneNumberId;
    if (!phoneNumberId) {
        const numbers = await graphRequest<{ data?: PhoneNumber[] }>({ path: `/${wabaId}/phone_numbers`, token, query: { fields: 'id' } });
        phoneNumberId = numbers.isOk() ? numbers.value.data?.[0]?.id : undefined;
        if (!phoneNumberId) {
            return Err(new MetaSignupError('The WhatsApp Business Account has no phone number: add one and connect again'));
        }
    }

    const phone = await graphRequest<PhoneNumber>({
        path: `/${phoneNumberId}`,
        token,
        query: { fields: 'id,display_phone_number,verified_name,platform_type,status,is_on_biz_app' }
    });
    if (phone.isErr()) {
        return Err(new MetaSignupError(`The phone number ${phoneNumberId} is not reachable with the signup token: ${phone.error.message}`));
    }
    const coexistence = input.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' || phone.value.is_on_biz_app === true;

    // The WABA's webhooks go to this integration's URL, whatever the app's default callback is.
    let subscribed = await graphRequest<{ success?: boolean }>({
        method: 'POST',
        path: `/${wabaId}/subscribed_apps`,
        token,
        ...(webhook ? { json: { override_callback_uri: webhook.url, verify_token: webhook.verifyToken } } : {})
    });
    if (subscribed.isErr() && webhook) {
        logger.warning(`Meta refused the callback override of WABA ${wabaId}, subscribing to the app's default callback`, subscribed.error);
        subscribed = await graphRequest<{ success?: boolean }>({ method: 'POST', path: `/${wabaId}/subscribed_apps`, token });
    }
    if (subscribed.isErr()) {
        return Err(new MetaSignupError(`Meta did not subscribe the app to the WABA's webhooks: ${subscribed.error.message}`));
    }

    if (!coexistence && phone.value.platform_type !== 'CLOUD_API') {
        const registered = await graphRequest<{ success?: boolean }>({
            method: 'POST',
            path: `/${phoneNumberId}/register`,
            token,
            json: { messaging_product: 'whatsapp', pin: registrationPin(phoneNumberId, envs.NANGO_ENCRYPTION_KEY || appSecret) }
        });
        if (registered.isErr()) {
            return Err(new MetaSignupError(`Meta did not register the number for the Cloud API: ${registered.error.message}`));
        }
    }

    if (coexistence) {
        // Each sync runs once, within 24 h of the onboarding; what comes back arrives as contacts.synced and history.synced webhooks.
        for (const syncType of ['smb_app_state_sync', 'history']) {
            const synced = await graphRequest({
                method: 'POST',
                path: `/${phoneNumberId}/smb_app_data`,
                token,
                json: { messaging_product: 'whatsapp', sync_type: syncType }
            });
            if (synced.isErr()) {
                logger.warning(`Meta refused the ${syncType} of ${phoneNumberId}`, synced.error);
            }
        }
    }

    return Ok({
        waba_id: wabaId,
        phone_number_id: phoneNumberId,
        ...(input.businessId ? { business_id: input.businessId } : {}),
        ...(phone.value.display_phone_number ? { display_phone_number: phone.value.display_phone_number } : {}),
        ...(phone.value.verified_name ? { verified_name: phone.value.verified_name } : {}),
        coexistence: coexistence ? 'true' : 'false'
    });
}

/** The webhook a WABA is subscribed with: this integration's URL, when Meta can call it (https) and a verify token is set. */
export function webhookOverride(
    environmentUuid: string,
    providerConfigKey: string,
    custom: Record<string, string> | null | undefined
): { url: string; verifyToken: string } | null {
    const { webhookVerifyToken } = metaIntegrationConfig(custom);
    const url = metaWebhookUrl(environmentUuid, providerConfigKey);
    return webhookVerifyToken && url.startsWith('https://') ? { url, verifyToken: webhookVerifyToken } : null;
}
