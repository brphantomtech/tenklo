import { getKVStore } from '@nangohq/kvstore';

/** Read receipts and echoes can come long after the send; past this they report Meta's id instead of the messageId. */
const SENT_TTL_MS = 30 * 24 * 3600 * 1000;

const key = (sessionId: string, providerMessageId: string) => `meta:sent:${sessionId}:${providerMessageId}`;

/** Remembers the messageId of a message Tenklo sent, for the statuses and echoes Meta reports with its own id. */
export async function rememberSentMessage(sessionId: string, providerMessageId: string, messageId: string): Promise<void> {
    const kv = await getKVStore();
    await kv.set(key(sessionId, providerMessageId), messageId, { canOverride: true, ttlMs: SENT_TTL_MS });
}

export async function sentMessageIdOf(sessionId: string, providerMessageId: string): Promise<string | null> {
    const kv = await getKVStore();
    return await kv.get(key(sessionId, providerMessageId));
}
