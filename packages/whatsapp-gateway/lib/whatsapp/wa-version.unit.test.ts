import { describe, expect, it, vi } from 'vitest';

import { WaVersionSource } from './wa-version.js';

import type { Logger } from '../logger.js';
import type { WAVersion } from 'baileys';

const DEFAULT: WAVersion = [2, 3000, 1];
const WEB: WAVersion = [2, 3000, 300];
const REPO: WAVersion = [2, 3000, 200];

const ok = (version: WAVersion) => vi.fn(() => Promise.resolve({ version }));
const failed = () => vi.fn(() => Promise.resolve({ version: DEFAULT, error: new Error('offline') }));

function source(fetchers: ReturnType<typeof vi.fn>[], clock = { t: 1_000_000 }) {
    const log = { warn: vi.fn() } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
    return { src: new WaVersionSource(log, fetchers as never, () => clock.t), log, clock };
}

describe('WaVersionSource', () => {
    it('usa a versão do WhatsApp Web e só busca de novo depois de 6h', async () => {
        const web = ok(WEB);
        const { src, clock } = source([web, ok(REPO)]);
        expect(await src.get()).toEqual(WEB);
        clock.t += 5 * 3600_000;
        expect(await src.get()).toEqual(WEB);
        expect(web).toHaveBeenCalledTimes(1);
        clock.t += 2 * 3600_000;
        await src.get();
        expect(web).toHaveBeenCalledTimes(2);
    });

    it('cai para o repositório da Baileys quando o WhatsApp Web falha', async () => {
        const { src } = source([failed(), ok(REPO)]);
        expect(await src.get()).toEqual(REPO);
    });

    it('busca que falha nunca devolve a versão padrão da Baileys', async () => {
        const { src, log } = source([failed(), failed()]);
        expect(await src.get()).toBeUndefined();
        expect(log.warn).toHaveBeenCalledTimes(1);
    });

    it('segue com a última versão boa quando a renovação falha, e espera 1 min para tentar de novo', async () => {
        const web = vi
            .fn()
            .mockResolvedValueOnce({ version: WEB })
            .mockResolvedValue({ version: DEFAULT, error: new Error('offline') });
        const repo = failed();
        const { src, clock } = source([web, repo]);
        await src.get();
        clock.t += 7 * 3600_000;
        expect(await src.get()).toEqual(WEB);
        expect(await src.get()).toEqual(WEB);
        expect(web).toHaveBeenCalledTimes(2);
        clock.t += 60_000;
        await src.get();
        expect(web).toHaveBeenCalledTimes(3);
    });

    it('chamadas ao mesmo tempo esperam a mesma busca e recebem a versão', async () => {
        const web = ok(WEB);
        const { src } = source([web]);
        expect(await Promise.all([src.get(), src.get(), src.get()])).toEqual([WEB, WEB, WEB]);
        expect(web).toHaveBeenCalledTimes(1);
    });
});
