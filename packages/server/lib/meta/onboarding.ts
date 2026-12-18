import { randomUUID } from 'node:crypto';

import { connectionService, getProvider } from '@nangohq/shared';
import { Err, getLogger, Ok } from '@nangohq/utils';

import { forgetSession } from '../whatsapp/connections.js';
import { forwardToWebhooks } from '../whatsapp/events.js';
import { saveSessionStatus } from '../whatsapp/status.js';
import { CHANNEL_TYPE_OF_META, INSTAGRAM_DIRECT_PROVIDER, META_CHANNEL_OF_PROVIDER } from './channels.js';
import { graphRequest } from './graph.js';
import { onboardWhatsAppNumber, webhookOverride } from './signup.js';

import type { WhatsAppConnection } from '../whatsapp/connections.js';
import type { Config } from '@nangohq/shared';
import type { DBConnection, DBConnectionDecrypted, DBEnvironment, DBTeam, OAuth2Credentials } from '@nangohq/types';
import type { Result } from '@nangohq/utils';

const logger = getLogger('Meta.Onboarding');

/** The Page webhook fields Instagram messaging needs the app subscribed to (the instagram object's fields are set on the app). */
const PAGE_FIELDS = 'messages,messaging_postbacks,message_reactions,message_reads';

interface Page {
    id: string;
    name?: string;
    access_token?: string;
    instagram_business_account?: { id: string; username?: string; name?: string };
}

export class InstagramOnboardingError extends Error {}

/**
 * Makes a fresh instagram-direct connection usable: trades the Facebook Login token for a long-lived one, picks the
 * Page linked to an Instagram professional account (connection_config.page_id when set), subscribes the app to it and
 * keeps the Page access token (which does not expire) as the connection's token.
 */
export async function onboardInstagram({
    connection,
    config
}: {
    connection: DBConnectionDecrypted;
    config: Pick<Config, 'oauth_client_id' | 'oauth_client_secret'>;
}): Promise<Result<DBConnectionDecrypted>> {
    const credentials = connection.credentials as OAuth2Credentials;
    if (credentials.type !== 'OAUTH2' || !credentials.access_token) {
        return Err(new InstagramOnboardingError('The connection has no Facebook token'));
    }
    if (connection.connection_config['page_token'] === 'true' && connection.connection_config['ig_user_id']) {
        return Ok(connection);
    }

    let userToken = credentials.access_token;
    if (config.oauth_client_id && config.oauth_client_secret) {
        const longLived = await graphRequest<{ access_token?: string }>({
            path: '/oauth/access_token',
            query: {
                grant_type: 'fb_exchange_token',
                client_id: config.oauth_client_id,
                client_secret: config.oauth_client_secret,
                fb_exchange_token: userToken
            }
        });
        if (longLived.isOk() && longLived.value.access_token) {
            userToken = longLived.value.access_token;
        } else {
            logger.warning('could not trade the Facebook token for a long-lived one', longLived.isErr() ? longLived.error : 'no token');
        }
    }

    const pages = await graphRequest<{ data?: Page[] }>({
        path: '/me/accounts',
        token: userToken,
        query: { fields: 'id,name,access_token,instagram_business_account{id,username,name}', limit: 100 }
    });
    if (pages.isErr()) {
        return Err(new InstagramOnboardingError(`Meta did not list the Facebook Pages: ${pages.error.message}`));
    }
    const wanted = connection.connection_config['page_id'];
    const page = (pages.value.data ?? []).find((p) => p.instagram_business_account && p.access_token && (!wanted || p.id === wanted));
    if (!page || !page.access_token || !page.instagram_business_account) {
        return Err(
            new InstagramOnboardingError(
                wanted
                    ? `The Page ${String(wanted)} is not linked to an Instagram professional account, or was not shared`
                    : 'No shared Facebook Page is linked to an Instagram professional account'
            )
        );
    }

    let subscribed = await graphRequest({
        method: 'POST',
        path: `/${page.id}/subscribed_apps`,
        token: page.access_token,
        query: { subscribed_fields: PAGE_FIELDS }
    });
    if (subscribed.isErr()) {
        subscribed = await graphRequest({
            method: 'POST',
            path: `/${page.id}/subscribed_apps`,
            token: page.access_token,
            query: { subscribed_fields: 'messages' }
        });
    }
    if (subscribed.isErr()) {
        return Err(new InstagramOnboardingError(`Meta did not subscribe the app to the Page: ${subscribed.error.message}`));
    }

    const previousSession: unknown = connection.connection_config['session_id'];
    const ig = page.instagram_business_account;
    const updated: DBConnectionDecrypted = {
        ...connection,
        // A Page token derived from a long-lived user token does not expire: nothing to refresh.
        credentials: { type: 'OAUTH2', access_token: page.access_token, raw: { page_id: page.id } },
        credentials_expires_at: null,
        connection_config: {
            ...connection.connection_config,
            session_id: typeof previousSession === 'string' && previousSession ? previousSession : randomUUID(),
            page_id: page.id,
            ...(page.name ? { page_name: page.name } : {}),
            ig_user_id: ig.id,
            ...(ig.username ? { ig_username: ig.username } : {}),
            page_token: 'true'
        },
        updated_at: new Date()
    };
    const saved = await connectionService.updateConnection(updated);
    if (!saved) {
        return Err(new InstagramOnboardingError('The connection disappeared during its onboarding'));
    }
    return Ok(saved);
}

async function onboardWhatsAppFromToken({
    connection,
    config,
    environment
}: {
    connection: DBConnectionDecrypted;
    config: Config;
    environment: DBEnvironment;
}): Promise<Result<DBConnectionDecrypted>> {
    const credentials = connection.credentials as OAuth2Credentials;
    if (credentials.type !== 'OAUTH2' || !credentials.access_token || !config.oauth_client_id || !config.oauth_client_secret) {
        return Err(new Error('meta_connection_without_token'));
    }
    const cfg = connection.connection_config;
    const onboarded = await onboardWhatsAppNumber({
        appId: config.oauth_client_id,
        appSecret: config.oauth_client_secret,
        token: credentials.access_token,
        input: {
            wabaId: typeof cfg['waba_id'] === 'string' ? cfg['waba_id'] : undefined,
            phoneNumberId: typeof cfg['phone_number_id'] === 'string' ? cfg['phone_number_id'] : undefined
        },
        webhook: webhookOverride(environment.uuid, connection.provider_config_key, config.custom)
    });
    if (onboarded.isErr()) {
        return Err(onboarded.error);
    }
    const previousSession: unknown = cfg['session_id'];
    const updated = await connectionService.updateConnectionConfig(connection, {
        ...onboarded.value,
        session_id: typeof previousSession === 'string' && previousSession ? previousSession : randomUUID()
    });
    return Ok({ ...connection, connection_config: updated });
}

/**
 * Runs when a Meta channel connection is created or reconnected, before the customer hears of it: onboards an
 * instagram-direct one, then tells the connection's webhooks the channel is CONNECTED, as a gateway does.
 */
export async function onMetaConnectionCreated({
    account,
    environment,
    config,
    connection: created
}: {
    account: DBTeam;
    environment: DBEnvironment;
    config: Config;
    connection: Pick<DBConnection, 'connection_id' | 'provider_config_key' | 'environment_id'>;
}): Promise<Result<void>> {
    const kind = META_CHANNEL_OF_PROVIDER[config.provider];
    const provider = getProvider(config.provider);
    if (!kind || !provider) {
        return Ok(undefined);
    }
    const found = await connectionService.getConnection(created.connection_id, created.provider_config_key, created.environment_id);
    if (!found.response) {
        return Err(new Error('meta_connection_not_found'));
    }
    let connection = found.response;

    if (config.provider === INSTAGRAM_DIRECT_PROVIDER) {
        const onboarded = await onboardInstagram({ connection, config });
        if (onboarded.isErr()) {
            return Err(onboarded.error);
        }
        connection = onboarded.value;
    } else if (!connection.connection_config['phone_number_id'] || !connection.connection_config['session_id']) {
        // Created by the plain OAuth redirect rather than the Embedded Signup: the number is found and onboarded with the token.
        const onboarded = await onboardWhatsAppFromToken({ connection, config, environment });
        if (onboarded.isErr()) {
            return Err(onboarded.error);
        }
        connection = onboarded.value;
    }

    const cfg = connection.connection_config;
    const sessionId = cfg['session_id'];
    if (typeof sessionId !== 'string') {
        return Err(new Error('meta_connection_without_session'));
    }
    forgetSession({ tenantId: environment.uuid, sessionId });

    const accountInfo =
        kind === 'whatsapp-cloud'
            ? {
                  externalId: String(cfg['phone_number_id']),
                  ...(cfg['display_phone_number'] ? { phone: String(cfg['display_phone_number']).replace(/\D/g, '') } : {}),
                  ...(cfg['verified_name'] ? { name: String(cfg['verified_name']) } : {})
              }
            : {
                  externalId: String(cfg['ig_user_id']),
                  ...(cfg['ig_username'] ? { username: String(cfg['ig_username']), name: String(cfg['ig_username']) } : {})
              };
    const occurredAt = new Date().toISOString();
    await saveSessionStatus(sessionId, { status: 'CONNECTED', reason: null, account: accountInfo, sendRestriction: null, updatedAt: occurredAt });

    const target: WhatsAppConnection = { account, environment, connection, config, provider, sessionId, gateway: 'whatsapp', meta: kind };
    await forwardToWebhooks(target, {
        version: 1,
        eventId: randomUUID(),
        correlationId: randomUUID(),
        tenantId: environment.uuid,
        channelId: sessionId,
        channelType: CHANNEL_TYPE_OF_META[kind],
        type: 'channel.status',
        providerEventId: `connected:${sessionId}:${occurredAt}`,
        payload: { status: 'CONNECTED', account: accountInfo },
        occurredAt
    });
    return Ok(undefined);
}

/**
 * Stops Meta's webhooks for a connection that is going away: the WABA (unless another connection still uses it) or the
 * Page. Best effort: the customer can also remove the app from their business settings.
 */
export async function offboardMetaConnection({
    connection: deleting,
    provider
}: {
    connection: Pick<DBConnection, 'connection_id' | 'provider_config_key' | 'environment_id'>;
    provider: string;
}): Promise<Result<void>> {
    const kind = META_CHANNEL_OF_PROVIDER[provider];
    const found = await connectionService.getConnection(deleting.connection_id, deleting.provider_config_key, deleting.environment_id);
    const connection = found.response;
    if (!kind || !connection) {
        return Ok(undefined);
    }
    const credentials = connection.credentials as OAuth2Credentials;
    if (credentials.type !== 'OAUTH2' || !credentials.access_token) {
        return Ok(undefined);
    }
    const key = kind === 'whatsapp-cloud' ? 'waba_id' : 'page_id';
    const id = connection.connection_config[key];
    if (typeof id !== 'string' || !id) {
        return Ok(undefined);
    }
    const others = (await connectionService.findConnectionsByConnectionConfigValue(key, id, connection.environment_id)) ?? [];
    if (others.some((other) => other.id !== connection.id)) {
        return Ok(undefined);
    }
    const removed = await graphRequest({ method: 'DELETE', path: `/${id}/subscribed_apps`, token: credentials.access_token });
    return removed.isErr() ? Err(removed.error) : Ok(undefined);
}
