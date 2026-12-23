import { getKVStore } from '@nangohq/kvstore';

import type { MetaChannelKind } from './channels.js';
import type { ChannelWindow } from '@nangohq/types';

/** Free-form messages are allowed for 24 h after the contact's last message; templates (WhatsApp) at any time. */
export const SERVICE_WINDOW_MS = 24 * 3600 * 1000;
/** Instagram's HUMAN_AGENT tag lets a person answer for 7 days after the contact's last message. */
export const HUMAN_AGENT_WINDOW_MS = 7 * 24 * 3600 * 1000;

const key = (sessionId: string, externalId: string) => `meta:window:${sessionId}:${externalId}`;

/** Remembers the last message a contact sent, which opens (or extends) its window. */
export async function touchWindow({ sessionId, externalId, at }: { sessionId: string; externalId: string; at: Date }): Promise<void> {
    const kv = await getKVStore();
    const current = await kv.get(key(sessionId, externalId));
    if (current && new Date(current).getTime() >= at.getTime()) {
        return;
    }
    await kv.set(key(sessionId, externalId), at.toISOString(), { canOverride: true, ttlMs: HUMAN_AGENT_WINDOW_MS });
}

export function windowOf({
    kind,
    externalId,
    lastInboundAt,
    now = new Date()
}: {
    kind: MetaChannelKind;
    externalId: string;
    lastInboundAt: Date | null;
    now?: Date;
}): ChannelWindow {
    const expiresAt = lastInboundAt ? new Date(lastInboundAt.getTime() + SERVICE_WINDOW_MS) : null;
    const window: ChannelWindow = {
        externalId,
        open: expiresAt !== null && expiresAt.getTime() > now.getTime(),
        lastInboundAt: lastInboundAt?.toISOString() ?? null,
        expiresAt: expiresAt?.toISOString() ?? null
    };
    if (kind === 'instagram-direct') {
        window.humanAgentExpiresAt = lastInboundAt ? new Date(lastInboundAt.getTime() + HUMAN_AGENT_WINDOW_MS).toISOString() : null;
    }
    return window;
}

export async function getWindow({ kind, sessionId, externalId }: { kind: MetaChannelKind; sessionId: string; externalId: string }): Promise<ChannelWindow> {
    const kv = await getKVStore();
    const raw = await kv.get(key(sessionId, externalId));
    return windowOf({ kind, externalId, lastInboundAt: raw ? new Date(raw) : null });
}
