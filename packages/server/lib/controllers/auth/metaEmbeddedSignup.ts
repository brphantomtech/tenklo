import { randomUUID } from 'node:crypto';

import * as z from 'zod';

import db from '@nangohq/database';
import { defaultOperationExpiration, endUserToMeta, logContextGetter } from '@nangohq/logs';
import {
    configService,
    ConnectionCreationCappedError,
    connectionService,
    errorManager,
    ErrorSourceEnum,
    getProvider,
    LogActionEnum,
    syncEndUserToConnection
} from '@nangohq/shared';
import { metrics, zodErrorToHTTP } from '@nangohq/utils';

import { connectionConfigParamsSchema, connectionCredential, connectionIdSchema, providerConfigKeySchema } from '../../helpers/validation.js';
import { connectionCreated as connectionCreatedHook } from '../../hooks/hooks.js';
import { WHATSAPP_CLOUD_PROVIDER } from '../../meta/channels.js';
import { graphVersion } from '../../meta/graph.js';
import { completeEmbeddedSignup, metaIntegrationConfig, MetaSignupError, webhookOverride } from '../../meta/signup.js';
import { asyncWrapperWithEnvironment } from '../../utils/asyncWrapper.js';
import { errorRestrictConnectionId, isIntegrationAllowed, resolveConnectionConfig, resolveOutboundWebhookUrlOverride } from '../../utils/auth.js';
import { hmacCheck } from '../../utils/hmac.js';

import type { LogContext } from '@nangohq/logs';
import type { Config } from '@nangohq/shared';
import type { GetPublicMetaEmbeddedSignup, OAuth2Credentials, PostPublicMetaEmbeddedSignup } from '@nangohq/types';
import type { NextFunction, Response } from 'express';

const queryStringValidation = z
    .object({
        connection_id: connectionIdSchema.optional(),
        params: connectionConfigParamsSchema,
        user_scope: z.string().optional()
    })
    .and(connectionCredential);

const paramsValidation = z.object({ providerConfigKey: providerConfigKeySchema }).strict();

const metaId = z.string().regex(/^\d{1,32}$/);
const bodyValidation = z.strictObject({
    code: z.string().min(1).max(4096),
    waba_id: metaId.optional(),
    phone_number_id: metaId.optional(),
    business_id: metaId.optional(),
    event: z.string().max(100).optional()
});

/** The whatsapp-cloud integration and its Meta app, or why the Embedded Signup cannot run with it. */
async function signupIntegration(
    providerConfigKey: string,
    environmentId: number
): Promise<
    { config: Config; appId: string; appSecret: string; configId: string } | { error: 'unknown_provider_config' | 'invalid_auth_mode' | 'missing_meta_app' }
> {
    const config = await configService.getProviderConfig(providerConfigKey, environmentId);
    if (!config) {
        return { error: 'unknown_provider_config' };
    }
    if (config.provider !== WHATSAPP_CLOUD_PROVIDER) {
        return { error: 'invalid_auth_mode' };
    }
    const { configId } = metaIntegrationConfig(config.custom);
    if (!config.oauth_client_id || !config.oauth_client_secret || !configId) {
        return { error: 'missing_meta_app' };
    }
    return { config, appId: config.oauth_client_id, appSecret: config.oauth_client_secret, configId };
}

const SIGNUP_ERROR_STATUS = { unknown_provider_config: 404, invalid_auth_mode: 400, missing_meta_app: 400 } as const;
const SIGNUP_ERROR_MESSAGE = {
    unknown_provider_config: 'Unknown integration',
    invalid_auth_mode: 'The Embedded Signup is only for whatsapp-cloud integrations',
    missing_meta_app: "The integration needs the Meta app's ID and secret and the Embedded Signup configuration ID"
} as const;

function sendSignupError(res: Response, code: keyof typeof SIGNUP_ERROR_STATUS): void {
    res.status(SIGNUP_ERROR_STATUS[code]).send({ error: { code, message: SIGNUP_ERROR_MESSAGE[code] } });
}

/** What the Connect UI needs to open Meta's Embedded Signup: the app id, its Facebook Login for Business configuration, the Graph version. */
export const getPublicMetaEmbeddedSignup = asyncWrapperWithEnvironment<GetPublicMetaEmbeddedSignup>(async (req, res) => {
    const paramsVal = paramsValidation.safeParse(req.params);
    if (!paramsVal.success) {
        res.status(400).send({ error: { code: 'invalid_uri_params', errors: zodErrorToHTTP(paramsVal.error) } });
        return;
    }
    const found = await signupIntegration(paramsVal.data.providerConfigKey, res.locals.environment.id);
    if ('error' in found) {
        sendSignupError(res, found.error);
        return;
    }
    res.status(200).send({
        app_id: found.appId,
        config_id: found.configId,
        graph_version: graphVersion(),
        feature_type: metaIntegrationConfig(found.config.custom).featureType
    });
});

/**
 * Ends an Embedded Signup started by the Connect UI: exchanges the code for the business token, onboards the WABA's
 * number (webhooks, Cloud API registration) and creates the whatsapp-cloud connection.
 */
export const postPublicMetaEmbeddedSignup = asyncWrapperWithEnvironment<PostPublicMetaEmbeddedSignup>(async (req, res, next: NextFunction) => {
    const queryStringVal = queryStringValidation.safeParse(req.query);
    if (!queryStringVal.success) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(queryStringVal.error) } });
        return;
    }
    const paramsVal = paramsValidation.safeParse(req.params);
    if (!paramsVal.success) {
        res.status(400).send({ error: { code: 'invalid_uri_params', errors: zodErrorToHTTP(paramsVal.error) } });
        return;
    }
    const bodyVal = bodyValidation.safeParse(req.body);
    if (!bodyVal.success) {
        res.status(400).send({ error: { code: 'invalid_body', errors: zodErrorToHTTP(bodyVal.error) } });
        return;
    }

    const { account, environment, connectSession } = res.locals;
    const { providerConfigKey } = paramsVal.data;
    const queryString = queryStringVal.data;
    const isConnectSession = res.locals['authType'] === 'connectSession';
    let connectionId = queryString.connection_id || connectionService.generateConnectionId();
    const hmac = 'hmac' in queryString ? queryString.hmac : undefined;

    if (isConnectSession && queryString.connection_id) {
        errorRestrictConnectionId(res);
        return;
    }

    let logCtx: LogContext | undefined;
    try {
        logCtx =
            isConnectSession && connectSession.operationId
                ? logContextGetter.get({ id: connectSession.operationId, accountId: account.id })
                : await logContextGetter.create(
                      {
                          operation: { type: 'auth', action: 'create_connection' },
                          meta: { authType: 'oauth', connectSession: endUserToMeta(res.locals.endUser) },
                          expiresAt: defaultOperationExpiration.auth()
                      },
                      { account, environment }
                  );

        if (!isConnectSession) {
            const checked = await hmacCheck({ environment, logCtx, providerConfigKey, connectionId, hmac, res });
            if (!checked) {
                return;
            }
        }

        const found = await signupIntegration(providerConfigKey, environment.id);
        if ('error' in found) {
            void logCtx.error(SIGNUP_ERROR_MESSAGE[found.error]);
            await logCtx.failed();
            sendSignupError(res, found.error);
            return;
        }
        const { config, appId, appSecret } = found;
        const provider = getProvider(config.provider);
        if (!provider) {
            void logCtx.error('Unknown provider');
            await logCtx.failed();
            res.status(404).send({ error: { code: 'unknown_provider_template' } });
            return;
        }
        if (!(await isIntegrationAllowed({ config, res, logCtx }))) {
            return;
        }
        await logCtx.enrichOperation({ integrationId: config.id!, integrationName: config.unique_key, providerName: config.provider });

        // Reconnect mechanism
        if (isConnectSession && connectSession.connectionId) {
            const connection = await connectionService.getConnectionById(connectSession.connectionId);
            if (!connection) {
                void logCtx.error('Invalid connection');
                await logCtx.failed();
                res.status(400).send({ error: { code: 'invalid_connection' } });
                return;
            }
            connectionId = connection.connection_id;
        }

        const body = bodyVal.data;
        const onboarded = await completeEmbeddedSignup({
            appId,
            appSecret,
            input: { code: body.code, wabaId: body.waba_id, phoneNumberId: body.phone_number_id, businessId: body.business_id, event: body.event },
            webhook: webhookOverride(environment.uuid, providerConfigKey, config.custom)
        });
        if (onboarded.isErr()) {
            const message = onboarded.error instanceof MetaSignupError ? onboarded.error.message : 'Meta could not be reached';
            void logCtx.error('WhatsApp Embedded Signup failed', { error: onboarded.error });
            await logCtx.failed();
            metrics.increment(metrics.Types.AUTH_FAILURE, 1, { auth_mode: 'OAUTH2' });
            res.status(400).send({ error: { code: 'meta_signup_failed', message } });
            return;
        }

        // A reconnect keeps the session id: the conversations of the number stay attached to it.
        const existing = await connectionService.getConnection(connectionId, providerConfigKey, environment.id);
        const previousSession: unknown = existing.response?.connection_config['session_id'];
        const sessionId = typeof previousSession === 'string' && previousSession ? previousSession : randomUUID();

        const credentials: OAuth2Credentials = { type: 'OAUTH2', access_token: onboarded.value.accessToken, raw: onboarded.value.raw };
        const connectionConfig = {
            ...resolveConnectionConfig({ params: queryString.params, connectSession, providerConfigKey }),
            ...onboarded.value.connectionConfig,
            session_id: sessionId
        };

        const [updatedConnection] = await connectionService.upsertConnection({
            connectionId,
            providerConfigKey,
            parsedRawCredentials: credentials,
            connectionConfig,
            webhookUrlOverride: resolveOutboundWebhookUrlOverride({ connectSession }),
            environmentId: environment.id,
            tags: connectSession?.tags
        });
        if (!updatedConnection) {
            void logCtx.error('Failed to create connection');
            await logCtx.failed();
            res.status(500).send({ error: { code: 'server_error', message: 'failed to create connection' } });
            return;
        }

        if (isConnectSession) {
            await syncEndUserToConnection(db.knex, { connectSession, connection: updatedConnection.connection, account, environment });
        }

        await logCtx.enrichOperation({ connectionId: updatedConnection.connection.id, connectionName: updatedConnection.connection.connection_id });
        void logCtx.info('WhatsApp Cloud API connection creation was successful', {
            wabaId: onboarded.value.connectionConfig.waba_id,
            phoneNumberId: onboarded.value.connectionConfig.phone_number_id,
            coexistence: onboarded.value.connectionConfig.coexistence
        });
        await logCtx.success();

        req.audit = {
            ...req.audit,
            connectionUpsert: {
                operation: updatedConnection.operation,
                connectionId: updatedConnection.connection.connection_id,
                providerConfigKey: updatedConnection.connection.provider_config_key,
                account: { id: account.id, uuid: account.uuid },
                environment: { uuid: environment.uuid, name: environment.name },
                endUser: res.locals.endUser
            }
        };

        void connectionCreatedHook(
            {
                connection: updatedConnection.connection,
                environment,
                account,
                auth_mode: 'OAUTH2',
                operation: updatedConnection.operation,
                endUser: res.locals.endUser
            },
            account,
            config,
            logContextGetter,
            undefined
        );

        metrics.increment(metrics.Types.AUTH_SUCCESS, 1, { auth_mode: provider.auth_mode, provider: config.provider, providerConfigKey: config.unique_key });
        res.status(200).send({ providerConfigKey, connectionId: updatedConnection.connection.connection_id });
    } catch (err) {
        if (logCtx) {
            void logCtx.error('Error during the WhatsApp Embedded Signup', { error: err });
            await logCtx.failed();
        }
        errorManager.report(err, {
            source: ErrorSourceEnum.PLATFORM,
            operation: LogActionEnum.AUTH,
            environmentId: environment.id,
            metadata: { providerConfigKey, connectionId }
        });
        if (err instanceof ConnectionCreationCappedError) {
            res.status(err.status).send({ error: { code: 'resource_capped', message: err.message } });
            return;
        }
        next(err);
    }
});
