import { Err, Ok } from '@nangohq/utils';

import { graphRequest } from './graph.js';

import type { MetaChannelTarget } from './channels.js';
import type { ChannelCostLine, WhatsAppTemplate } from '@nangohq/types';
import type { Result } from '@nangohq/utils';

interface GraphTemplate {
    id: string;
    name: string;
    language: string;
    status: string;
    category: string;
    components?: Record<string, unknown>[];
    rejected_reason?: string;
    quality_score?: { score?: string } | string;
}

export function toTemplate(t: GraphTemplate): WhatsAppTemplate {
    const quality = typeof t.quality_score === 'string' ? t.quality_score : (t.quality_score?.score ?? null);
    return {
        id: t.id,
        name: t.name,
        language: t.language,
        status: t.status,
        category: t.category,
        components: t.components ?? [],
        rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
        qualityScore: quality
    };
}

/** The templates of the connection's WABA, as Meta has them now (status included): every page of them. */
export async function listTemplates(
    target: MetaChannelTarget,
    filter: { status?: string | undefined; name?: string | undefined }
): Promise<Result<WhatsAppTemplate[]>> {
    const templates: WhatsAppTemplate[] = [];
    let path: string | null = `/${target.wabaId}/message_templates`;
    let query: Record<string, string | number | undefined> | undefined = {
        fields: 'id,name,language,status,category,components,rejected_reason,quality_score',
        limit: 100,
        status: filter.status,
        name: filter.name
    };
    for (let page = 0; path && page < 50; page++) {
        const res: Result<{ data?: GraphTemplate[]; paging?: { next?: string } }> = await graphRequest({ path, token: target.token, query });
        if (res.isErr()) {
            return Err(res.error);
        }
        templates.push(...(res.value.data ?? []).map(toTemplate));
        path = res.value.paging?.next ?? null;
        query = undefined;
    }
    return Ok(templates);
}

/** Creates a template on the WABA: Meta reviews it right away; the outcome arrives as a template.status webhook. */
export async function createTemplate(
    target: MetaChannelTarget,
    body: { name: string; language: string; category: string; components: Record<string, unknown>[]; allowCategoryChange?: boolean | undefined }
): Promise<Result<{ id: string; status: string; category: string }>> {
    return await graphRequest<{ id: string; status: string; category: string }>({
        method: 'POST',
        path: `/${target.wabaId}/message_templates`,
        token: target.token,
        json: {
            name: body.name,
            language: body.language,
            category: body.category,
            components: body.components,
            ...(body.allowCategoryChange !== undefined ? { allow_category_change: body.allowCategoryChange } : {})
        }
    });
}

export async function deleteTemplate(target: MetaChannelTarget, { name, id }: { name: string; id?: string | undefined }): Promise<Result<void>> {
    const res = await graphRequest({ method: 'DELETE', path: `/${target.wabaId}/message_templates`, token: target.token, query: { name, hsm_id: id } });
    return res.isErr() ? Err(res.error) : Ok(undefined);
}

interface PricingDataPoint {
    start?: number;
    end?: number;
    country?: string;
    pricing_category?: string;
    pricing_type?: string;
    volume?: number;
    cost?: number;
}

/**
 * What Meta billed the WABA between two dates (its pricing analytics), by day, country, category and pricing type: the
 * real cost to pass on, against the per-message estimates of the status webhooks.
 */
export async function pricingAnalytics(
    target: MetaChannelTarget,
    { start, end }: { start: Date; end: Date }
): Promise<Result<{ currency: string | null; total: number; lines: ChannelCostLine[] }>> {
    const s = Math.floor(start.getTime() / 1000);
    const e = Math.floor(end.getTime() / 1000);
    const res = await graphRequest<{ currency?: string; pricing_analytics?: { data?: { data_points?: PricingDataPoint[] }[] } }>({
        path: `/${target.wabaId}`,
        token: target.token,
        query: {
            fields: `currency,pricing_analytics.start(${s}).end(${e}).granularity(DAILY).dimensions(["PRICING_CATEGORY","PRICING_TYPE","COUNTRY"])`
        }
    });
    if (res.isErr()) {
        return Err(res.error);
    }
    const lines: ChannelCostLine[] = (res.value.pricing_analytics?.data ?? [])
        .flatMap((d) => d.data_points ?? [])
        .map((p) => ({
            start: new Date((p.start ?? s) * 1000).toISOString(),
            end: new Date((p.end ?? e) * 1000).toISOString(),
            country: p.country ?? null,
            category: p.pricing_category ? p.pricing_category.toLowerCase() : null,
            pricingType: p.pricing_type ? p.pricing_type.toLowerCase() : null,
            volume: p.volume ?? 0,
            cost: p.cost ?? 0
        }));
    const total = Math.round(lines.reduce((sum, l) => sum + l.cost, 0) * 1e6) / 1e6;
    return Ok({ currency: res.value.currency ?? null, total, lines });
}
