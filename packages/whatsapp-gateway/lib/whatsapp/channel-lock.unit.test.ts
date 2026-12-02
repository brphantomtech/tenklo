import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChannelLock, RENEW_LOST, RENEW_RETAKEN } from './channel-lock.js';

import type { Logger } from '../logger.js';
import type { Redis } from 'ioredis';

function setup(renewResult: number) {
    const redis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(renewResult) };
    const logger = { warn: vi.fn() };
    const lock = new ChannelLock(redis as unknown as Redis, 'channel-1', 'instance-a', logger as unknown as Logger);
    return { lock, redis, logger };
}

describe('ChannelLock', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('mantém o canal quando o lock expirou sem outra instância assumir (host parado mais que o TTL)', async () => {
        const { lock, redis, logger } = setup(RENEW_RETAKEN);
        const onLost = vi.fn();
        await lock.acquire(onLost);

        await vi.advanceTimersByTimeAsync(20_000);

        expect(onLost).not.toHaveBeenCalled();
        expect(redis.eval).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalled();
        await lock.release();
    });

    it('fecha o canal quando outra instância é a dona do lock', async () => {
        const { lock, redis } = setup(RENEW_LOST);
        const onLost = vi.fn();
        await lock.acquire(onLost);

        await vi.advanceTimersByTimeAsync(30_000);

        expect(onLost).toHaveBeenCalledTimes(1);
        // O heartbeat para depois de perder o lock.
        expect(redis.eval).toHaveBeenCalledTimes(1);
    });
});
