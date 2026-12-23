import * as z from 'zod';

import { accountService, configService } from '@nangohq/shared';
import { getLogger, metrics, report, stringTimingSafeEqual, zodErrorToHTTP } from '@nangohq/utils';

import { providerConfigKeySchema } from '../../helpers/validation.js';
import { META_CHANNEL_OF_PROVIDER } from '../../meta/channels.js';
import { metaIntegrationConfig } from '../../meta/signup.js';
import { handleMetaWebhook, verifyMetaSignature } from '../../meta/webhook.js';
import { asyncWrapper } from '../../utils/asyncWrapper.js';

import type { GetPublicMetaWebhook, PostPublicMetaWebhook } from '@nangohq/types';

const logger = getLogger('Meta.Webhook');

const paramsValidation = z.object({ environmentUuid: z.uuid(), providerConfigKey: providerConfigKeySchema }).strict();

/** The Meta channel integration a webhook URL points at. */
async function findIntegration(params: unknown) {
    const val = paramsValidation.safeParse(params);
    if (!val.success) {
        return { error: 'invalid_uri_params' as const, errors: zodErrorToHTTP(val.error) };
    }
    const context = await accountService.getAccountContext({ environmentUuid: val.data.environmentUuid });
    if (!context) {
        return { error: 'unknown_provider_config' as const };
    }
    const integration = await configService.getProviderConfig(val.data.providerConfigKey, context.environment.id);
    if (!integration || !META_CHANNEL_OF_PROVIDER[integration.provider]) {
        return { error: 'unknown_provider_config' as const };
    }
    return { ...context, integration };
}

/** Meta checks a callback URL by sending the verify token: the challenge is echoed only when it matches the integration's. */
export const getPublicMetaWebhook = asyncWrapper<GetPublicMetaWebhook>(async (req, res) => {
    const found = await findIntegration(req.params);
    if ('error' in found) {
        res.status(found.error === 'invalid_uri_params' ? 400 : 404).send({ error: { code: found.error } });
        return;
    }
    const expected = metaIntegrationConfig(found.integration.custom).webhookVerifyToken;
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode !== 'subscribe' || !expected || typeof token !== 'string' || typeof challenge !== 'string' || !stringTimingSafeEqual(token, expected)) {
        res.status(403).send({ error: { code: 'forbidden' } });
        return;
    }
    res.type('text/plain').status(200).send(challenge);
});

/**
 * A Meta webhook for a whatsapp-cloud or instagram-direct integration. Signed with the app secret (X-Hub-Signature-256);
 * answers 200 once its events are forwarded, so Meta retries what failed.
 */
export const postPublicMetaWebhook = asyncWrapper<PostPublicMetaWebhook>(async (req, res) => {
    const found = await findIntegration(req.params);
    if ('error' in found) {
        res.status(found.error === 'invalid_uri_params' ? 400 : 404).send({ error: { code: found.error } });
        return;
    }
    const { account, environment, integration } = found;

    metrics.increment(metrics.Types.WEBHOOK_INCOMING_RECEIVED, 1, {
        accountId: account.id,
        provider: integration.provider,
        providerConfigKey: integration.unique_key
    });
    const signed = verifyMetaSignature({ appSecret: integration.oauth_client_secret, rawBody: req.rawBody ?? '', header: req.get('x-hub-signature-256') });
    if (!signed) {
        res.status(401).send({ error: { code: 'invalid_signature' } });
        return;
    }
    if (!req.body || typeof req.body !== 'object') {
        res.status(400).send({ error: { code: 'invalid_body' } });
        return;
    }

    try {
        await handleMetaWebhook({ account, environment, integration }, req.body);
    } catch (err) {
        logger.error(`error handling a Meta webhook for ${integration.unique_key}`, err);
        report(new Error('meta_webhook_failed', { cause: err }), { providerConfigKey: integration.unique_key });
        res.status(500).send({ error: { code: 'server_error', message: 'The webhook could not be handled, Meta will retry it' } });
        return;
    }
    res.status(200).send({ success: true });
});
