import { Err, Ok } from '@nangohq/utils';

import { envs } from '../env.js';

import type { Result } from '@nangohq/utils';

export const GRAPH_BASE_URL = 'https://graph.facebook.com';

export function graphVersion(): string {
    return envs.META_GRAPH_API_VERSION;
}

/** An error answered by the Graph API, with Meta's code (e.g. 131047: outside the 24 h window). */
export class MetaApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: number | null,
        readonly subcode: number | null,
        readonly details: string | null,
        readonly fbtraceId: string | null
    ) {
        super(message);
    }
}

interface GraphErrorBody {
    error?: {
        message?: string;
        code?: number;
        error_subcode?: number;
        error_data?: { details?: string };
        fbtrace_id?: string;
    };
}

export interface GraphRequest {
    method?: 'GET' | 'POST' | 'DELETE';
    /** Relative to the versioned base, e.g. `/123/messages`; or an absolute https URL (a paging `next`). */
    path: string;
    token?: string | undefined;
    query?: Record<string, string | number | boolean | undefined> | undefined;
    /** Sent as JSON. */
    json?: unknown;
    /** Sent as multipart (media uploads). */
    form?: FormData | undefined;
    timeoutMs?: number;
}

/** Calls the Graph API. A Meta error answers a MetaApiError; a network failure, a plain Error. */
export async function graphRequest<T>({ method = 'GET', path, token, query, json, form, timeoutMs = 20_000 }: GraphRequest): Promise<Result<T>> {
    const url = path.startsWith('https://') ? new URL(path) : new URL(`/${graphVersion()}${path.startsWith('/') ? path : `/${path}`}`, GRAPH_BASE_URL);
    for (const [key, value] of Object.entries(query ?? {})) {
        if (value !== undefined) {
            url.searchParams.set(key, String(value));
        }
    }

    const headers: Record<string, string> = {};
    if (token) {
        headers['authorization'] = `Bearer ${token}`;
    }
    let body: string | FormData | undefined;
    if (form) {
        body = form;
    } else if (json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(json);
    }

    let res: Response;
    try {
        res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        return Err(new Error('meta_graph_unreachable', { cause: err }));
    }

    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = null;
    }

    if (!res.ok) {
        const error = (parsed as GraphErrorBody | null)?.error;
        return Err(
            new MetaApiError(
                error?.message ?? `Graph API answered ${res.status}`,
                res.status,
                error?.code ?? null,
                error?.error_subcode ?? null,
                error?.error_data?.details ?? null,
                error?.fbtrace_id ?? null
            )
        );
    }
    return Ok(parsed as T);
}

/** Downloads a file Meta serves (a WhatsApp media URL needs the token; an Instagram CDN URL does not). */
export async function graphDownload({
    url,
    token,
    maxBytes
}: {
    url: string;
    token?: string | undefined;
    maxBytes: number;
}): Promise<Result<{ body: Buffer; contentType: string }>> {
    try {
        const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(120_000) });
        if (!res.ok) {
            return Err(new Error('meta_media_download_failed', { cause: `${res.status}` }));
        }
        const length = Number(res.headers.get('content-length') ?? '0');
        if (length > maxBytes) {
            return Err(new Error('meta_media_too_large'));
        }
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length > maxBytes) {
            return Err(new Error('meta_media_too_large'));
        }
        return Ok({ body, contentType: res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream' });
    } catch (err) {
        return Err(new Error('meta_media_download_failed', { cause: err }));
    }
}
