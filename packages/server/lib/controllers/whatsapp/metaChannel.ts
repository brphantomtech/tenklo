import * as z from 'zod';

import { getLogger, zodErrorToHTTP } from '@nangohq/utils';

import { metaTargetOf } from '../../meta/channels.js';
import { MetaApiError } from '../../meta/graph.js';
import { createTemplate, deleteTemplate, listTemplates, pricingAnalytics } from '../../meta/templates.js';
import { getWindow } from '../../meta/window.js';
import { asyncWrapperWithEnvironment } from '../../utils/asyncWrapper.js';
import { resolveConnectionFromHeaders } from '../../whatsapp/connections.js';
import { sendWhatsAppApiError } from './utils.js';

import type { MetaChannelKind, MetaChannelTarget } from '../../meta/channels.js';
import type { RequestLocalsWithEnvironment } from '../../utils/express.js';
import type {
    DeletePublicChannelTemplate,
    GetPublicChannelCosts,
    GetPublicChannelTemplates,
    GetPublicChannelWindow,
    PostPublicChannelTemplate
} from '@nangohq/types';
import type { Request, Response } from 'express';

const logger = getLogger('Meta.Channel');

/** The Meta target of the request's connection, or the error already answered. `only` restricts it to one channel. */
async function resolveMetaTarget(req: Request, res: Response<any, RequestLocalsWithEnvironment>, only?: MetaChannelKind): Promise<MetaChannelTarget | null> {
    const { account, environment } = res.locals;
    const resolved = await resolveConnectionFromHeaders({ headers: req.headers, account, environment });
    if (resolved.isErr()) {
        sendWhatsAppApiError(res, resolved.error);
        return null;
    }
    const kind = resolved.value.meta;
    if (!kind || (only && kind !== only)) {
        res.status(400).send({
            error: {
                code: 'unsupported_by_channel',
                message: only ? `Only ${only} connections have this` : 'Only the Meta channels (whatsapp-cloud, instagram-direct) have this'
            }
        });
        return null;
    }
    const target = metaTargetOf(resolved.value.connection, kind);
    if (target.isErr()) {
        res.status(400).send({ error: { code: 'invalid_connection', message: 'The connection has not finished its onboarding with Meta: connect it again' } });
        return null;
    }
    return target.value;
}

function sendMetaError(res: Response, err: Error): void {
    if (err instanceof MetaApiError) {
        res.status(err.status >= 500 ? 502 : 400).send({
            error: { code: 'meta_api_error', message: `${err.code ?? ''} ${err.message}${err.details ? `: ${err.details}` : ''}`.trim() }
        });
        return;
    }
    logger.error('Meta could not be reached', err);
    res.status(503).send({ error: { code: 'meta_api_error', message: 'Meta could not be reached, retry later' } });
}

const listQuery = z.strictObject({ status: z.string().min(1).max(50).optional(), name: z.string().min(1).max(512).optional() });

/** The templates of a whatsapp-cloud connection's WABA, with their approval status, for campaigns and triggers. */
export const getPublicChannelTemplates = asyncWrapperWithEnvironment<GetPublicChannelTemplates>(async (req, res) => {
    const query = listQuery.safeParse(req.query);
    if (!query.success) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(query.error) } });
        return;
    }
    const target = await resolveMetaTarget(req, res, 'whatsapp-cloud');
    if (!target) {
        return;
    }
    const templates = await listTemplates(target, query.data);
    if (templates.isErr()) {
        sendMetaError(res, templates.error);
        return;
    }
    res.status(200).send({ templates: templates.value });
});

const createBody = z.strictObject({
    name: z
        .string()
        .min(1)
        .max(512)
        .regex(/^[a-z0-9_]+$/, 'lowercase letters, digits and underscores'),
    language: z.string().min(2).max(15),
    category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
    components: z.array(z.record(z.string(), z.unknown())).min(1).max(20),
    allowCategoryChange: z.boolean().optional()
});

/** Creates a template and submits it to Meta's review. */
export const postPublicChannelTemplate = asyncWrapperWithEnvironment<PostPublicChannelTemplate>(async (req, res) => {
    const body = createBody.safeParse(req.body);
    if (!body.success) {
        res.status(400).send({ error: { code: 'invalid_body', errors: zodErrorToHTTP(body.error) } });
        return;
    }
    const target = await resolveMetaTarget(req, res, 'whatsapp-cloud');
    if (!target) {
        return;
    }
    const created = await createTemplate(target, body.data);
    if (created.isErr()) {
        sendMetaError(res, created.error);
        return;
    }
    res.status(201).send(created.value);
});

const deleteQuery = z.strictObject({ name: z.string().min(1).max(512), id: z.string().regex(/^\d+$/).optional() });

export const deletePublicChannelTemplate = asyncWrapperWithEnvironment<DeletePublicChannelTemplate>(async (req, res) => {
    const query = deleteQuery.safeParse(req.query);
    if (!query.success) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(query.error) } });
        return;
    }
    const target = await resolveMetaTarget(req, res, 'whatsapp-cloud');
    if (!target) {
        return;
    }
    const deleted = await deleteTemplate(target, query.data);
    if (deleted.isErr()) {
        sendMetaError(res, deleted.error);
        return;
    }
    res.status(200).send({ success: true });
});

const windowQuery = z.strictObject({ external_id: z.string().min(1).max(128) });

/** Whether a contact's customer service window is open: free-form messages until it closes, templates after (WhatsApp). */
export const getPublicChannelWindow = asyncWrapperWithEnvironment<GetPublicChannelWindow>(async (req, res) => {
    const query = windowQuery.safeParse(req.query);
    if (!query.success) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(query.error) } });
        return;
    }
    const target = await resolveMetaTarget(req, res);
    if (!target) {
        return;
    }
    const externalId = target.kind === 'whatsapp-cloud' ? query.data.external_id.split('@')[0]!.replace(/\D/g, '') : query.data.external_id;
    res.status(200).send(await getWindow({ kind: target.kind, sessionId: target.sessionId, externalId }));
});

const MAX_COST_RANGE_MS = 90 * 24 * 3600 * 1000;
const costsQuery = z
    .strictObject({ start: z.iso.date().or(z.iso.datetime()), end: z.iso.date().or(z.iso.datetime()) })
    .refine((q) => new Date(q.end).getTime() > new Date(q.start).getTime(), { message: 'end must be after start', path: ['end'] })
    .refine((q) => new Date(q.end).getTime() - new Date(q.start).getTime() <= MAX_COST_RANGE_MS, { message: 'at most 90 days', path: ['end'] });

/** What Meta billed the connection's WABA, by day, country and category: the cost to pass on, as is. */
export const getPublicChannelCosts = asyncWrapperWithEnvironment<GetPublicChannelCosts>(async (req, res) => {
    const query = costsQuery.safeParse(req.query);
    if (!query.success) {
        res.status(400).send({ error: { code: 'invalid_query_params', errors: zodErrorToHTTP(query.error) } });
        return;
    }
    const target = await resolveMetaTarget(req, res, 'whatsapp-cloud');
    if (!target) {
        return;
    }
    const costs = await pricingAnalytics(target, { start: new Date(query.data.start), end: new Date(query.data.end) });
    if (costs.isErr()) {
        sendMetaError(res, costs.error);
        return;
    }
    res.status(200).send(costs.value);
});
