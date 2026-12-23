import * as z from 'zod';

import { accountService, configService, connectionService, getProvider } from '@nangohq/shared';
import { Err, Ok, zodErrorToHTTP } from '@nangohq/utils';

import { connectionIdSchema, providerConfigKeySchema } from '../helpers/validation.js';
import { META_CHANNEL_OF_PROVIDER } from '../meta/channels.js';
import { GATEWAY_OF_PROVIDER, gatewayConfig } from './gateway.js';

import type { MetaChannelKind } from '../meta/channels.js';
import type { GatewayKind } from './gateway.js';
import type { Config } from '@nangohq/shared';
import type { DBConnectionDecrypted, DBEnvironment, DBTeam, Provider } from '@nangohq/types';
import type { Result } from '@nangohq/utils';

/** A channel connection (whatsapp-web or telegram-channel) with everything the events and the public API need around it. */
export interface WhatsAppConnection {
    account: DBTeam;
    environment: DBEnvironment;
    connection: DBConnectionDecrypted;
    config: Config;
    provider: Provider;
    sessionId: string;
    /** The gateway that holds its session; for a Meta channel, the one whose media bucket it uses. */
    gateway: GatewayKind;
    /** Set on the Meta channels (whatsapp-cloud, instagram-direct): the server talks to Meta itself, without a gateway. */
    meta?: MetaChannelKind | undefined;
}

/** An HTTP error the public API answers with. */
export class WhatsAppApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: 'invalid_headers' | 'unknown_connection' | 'invalid_connection' | 'whatsapp_gateway_unavailable' | 'unsupported_by_channel',
        message?: string,
        readonly errors?: ReturnType<typeof zodErrorToHTTP>
    ) {
        super(message ?? code);
    }
}

const headersSchema = z.object({
    'provider-config-key': providerConfigKeySchema,
    'connection-id': connectionIdSchema
});

/** Resolves the connection a public /channels (or /whatsapp) request is about, from its Connection-Id and Provider-Config-Key headers. */
export async function resolveConnectionFromHeaders({
    headers,
    account,
    environment
}: {
    headers: unknown;
    account: DBTeam;
    environment: DBEnvironment;
}): Promise<Result<WhatsAppConnection, WhatsAppApiError>> {
    const val = headersSchema.safeParse(headers);
    if (!val.success) {
        return Err(new WhatsAppApiError(400, 'invalid_headers', undefined, zodErrorToHTTP(val.error)));
    }
    const providerConfigKey = val.data['provider-config-key'];
    const connectionId = val.data['connection-id'];

    const config = await configService.getProviderConfig(providerConfigKey, environment.id);
    const found = await connectionService.getConnection(connectionId, providerConfigKey, environment.id);
    if (!config || !found.success || !found.response) {
        return Err(new WhatsAppApiError(404, 'unknown_connection', 'Unknown connection'));
    }

    const provider = getProvider(config.provider);
    const sessionId: unknown = found.response.connection_config['session_id'];

    const meta = META_CHANNEL_OF_PROVIDER[config.provider];
    if (meta) {
        if (!provider || typeof sessionId !== 'string') {
            return Err(new WhatsAppApiError(400, 'invalid_connection', 'The connection has not finished its onboarding with Meta: connect it again'));
        }
        // Media go through the WhatsApp gateway's bucket; the rest needs no gateway.
        return Ok({ account, environment, connection: found.response, config, provider, sessionId, gateway: 'whatsapp', meta });
    }

    const gateway = GATEWAY_OF_PROVIDER[config.provider];
    if (!gateway || !provider || typeof sessionId !== 'string') {
        return Err(
            new WhatsAppApiError(
                400,
                'invalid_connection',
                `The connection is not a messaging channel (${[...Object.keys(GATEWAY_OF_PROVIDER), ...Object.keys(META_CHANNEL_OF_PROVIDER)].join(', ')})`
            )
        );
    }
    if (!gatewayConfig(gateway)) {
        return Err(new WhatsAppApiError(503, 'whatsapp_gateway_unavailable', `The ${gateway} gateway is not configured on this Tenklo instance`));
    }

    return Ok({ account, environment, connection: found.response, config, provider, sessionId, gateway });
}

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { value: WhatsAppConnection | null; expiresAt: number }>();

/**
 * Finds the connection a gateway session belongs to. Events arrive for every message, so the lookup is cached for a
 * short while; null when the session belongs to no connection (a pairing in progress, or an orphan).
 */
export async function findConnectionBySession({ tenantId, sessionId }: { tenantId: string; sessionId: string }): Promise<WhatsAppConnection | null> {
    const cacheKey = `${tenantId}:${sessionId}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
    }

    const value = await lookupConnectionBySession({ tenantId, sessionId });
    // A miss is not cached: the connection of a pairing is created right after its CONNECTED event.
    if (value) {
        if (cache.size > 5_000) {
            cache.clear();
        }
        cache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    }
    return value;
}

export function forgetSession({ tenantId, sessionId }: { tenantId: string; sessionId: string }): void {
    cache.delete(`${tenantId}:${sessionId}`);
}

async function lookupConnectionBySession({ tenantId, sessionId }: { tenantId: string; sessionId: string }): Promise<WhatsAppConnection | null> {
    const context = await accountService.getAccountContext({ environmentUuid: tenantId });
    if (!context) {
        return null;
    }
    const { account, environment } = context;

    const connections = await connectionService.findConnectionsByConnectionConfigValue('session_id', sessionId, environment.id);
    const connection = connections?.[0];
    if (!connection) {
        return null;
    }

    const config = await configService.getProviderConfig(connection.provider_config_key, environment.id);
    const provider = config ? getProvider(config.provider) : null;
    const gateway = config ? GATEWAY_OF_PROVIDER[config.provider] : undefined;
    if (!config || !provider || !gateway) {
        return null;
    }

    return { account, environment, connection, config, provider, sessionId, gateway };
}

/** Media of a connection's session live under these prefixes; nothing outside them is served or sent for it. */
export function mediaPrefixes({ tenantId, sessionId }: { tenantId: string; sessionId: string }): string[] {
    return [`tenants/${tenantId}/inbox/${sessionId}/`, `tenants/${tenantId}/media/${sessionId}/`];
}

export function outboundMediaKey({ tenantId, sessionId, name }: { tenantId: string; sessionId: string; name: string }): string {
    // The contract's MediaRef only accepts keys under tenants/<tenantId>/media/.
    return `tenants/${tenantId}/media/${sessionId}/${name}`;
}

export function belongsToSession(objectKey: string, target: { tenantId: string; sessionId: string }): boolean {
    return mediaPrefixes(target).some((prefix) => {
        const name = objectKey.slice(prefix.length);
        return objectKey.startsWith(prefix) && name.length > 0 && !name.includes('/');
    });
}
