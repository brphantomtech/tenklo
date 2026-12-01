import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from 'baileys';

import type { Logger } from '../logger.js';
import type { WAVersion } from 'baileys';

/** As duas buscas devolvem a versão padrão da Baileys junto com `error` quando falham. */
type VersionFetcher = () => Promise<{ version: WAVersion; error?: unknown }>;

const REFRESH_MS = 6 * 3600_000;
/** Depois de uma falha, espera isto antes de buscar de novo: cada reconexão de cada canal pediria a versão. */
const RETRY_MS = 60_000;

/**
 * Versão do WhatsApp Web que os canais anunciam. O WhatsApp recusa versão desatualizada com 405, e a padrão da Baileys
 * envelhece. Por isso uma busca que falha nunca vira versão: segue a última boa, mesmo vencida, e só sem nenhuma usa a padrão.
 * A fonte principal é o próprio web.whatsapp.com; o arquivo do repositório da Baileys é o reserva.
 */
export class WaVersionSource {
    private good: { version: WAVersion; at: number } | undefined;
    private lastAttempt = 0;
    private inFlight: Promise<void> | undefined;

    constructor(
        private readonly log: Logger,
        private readonly fetchers: VersionFetcher[] = [fetchLatestWaWebVersion, fetchLatestBaileysVersion],
        private readonly now: () => number = Date.now
    ) {}

    async get(): Promise<WAVersion | undefined> {
        const now = this.now();
        const fresh = this.good && now - this.good.at < REFRESH_MS;
        if (!fresh && !this.inFlight && now - this.lastAttempt >= RETRY_MS) {
            this.inFlight = this.refresh().finally(() => (this.inFlight = undefined));
        }
        // Quem chega durante a busca espera por ela: sem versão, a Baileys anunciaria a padrão, recusada com 405.
        if (this.inFlight) await this.inFlight;
        return this.good?.version;
    }

    private async refresh(): Promise<void> {
        this.lastAttempt = this.now();
        const errors: unknown[] = [];
        for (const fetcher of this.fetchers) {
            try {
                const { version, error } = await fetcher();
                if (!error) {
                    this.good = { version, at: this.now() };
                    return;
                }
                errors.push(error);
            } catch (err) {
                errors.push(err);
            }
        }
        this.log.warn(
            { errors: errors.map((e) => (e instanceof Error ? e.message : String(e))), using: this.good?.version ?? 'padrão da Baileys' },
            'não foi possível obter a versão do WhatsApp Web'
        );
    }
}
