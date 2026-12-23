import * as z from 'zod';

import { getLogger } from '@nangohq/utils';

import { envs } from '../env.js';

import type { MetaMessageCost } from '@nangohq/types';

const logger = getLogger('Meta.Pricing');

const rateCardSchema = z.object({
    currency: z.string().min(3).max(3),
    /** Rates by market (ISO 3166 alpha-2) and pricing category. */
    markets: z.record(z.string(), z.record(z.string(), z.number().nonnegative())).default({}),
    /** Rates for a market the card does not list (Meta's "Other" region). */
    default: z.record(z.string(), z.number().nonnegative()).optional()
});
export type RateCard = z.infer<typeof rateCardSchema>;

let cached: { raw: string | undefined; card: RateCard | null } | null = null;

/** The rate card set in META_WHATSAPP_RATE_CARD; null when unset or invalid (costs are then recorded without an amount). */
export function getRateCard(raw: string | undefined = envs.META_WHATSAPP_RATE_CARD): RateCard | null {
    if (cached && cached.raw === raw) {
        return cached.card;
    }
    let card: RateCard | null = null;
    if (raw) {
        try {
            const parsed = rateCardSchema.safeParse(JSON.parse(raw));
            if (parsed.success) {
                card = parsed.data;
            } else {
                logger.error('META_WHATSAPP_RATE_CARD is invalid', parsed.error);
            }
        } catch (err) {
            logger.error('META_WHATSAPP_RATE_CARD is not JSON', err);
        }
    }
    cached = { raw, card };
    return card;
}

// Calling codes of the markets Meta prices separately (the longest prefix wins). Others fall to the card's default.
const MARKET_OF_CALLING_CODE: Record<string, string> = {
    '1': 'US',
    '7': 'RU',
    '20': 'EG',
    '27': 'ZA',
    '31': 'NL',
    '32': 'BE',
    '33': 'FR',
    '34': 'ES',
    '36': 'HU',
    '39': 'IT',
    '40': 'RO',
    '41': 'CH',
    '43': 'AT',
    '44': 'GB',
    '45': 'DK',
    '46': 'SE',
    '47': 'NO',
    '48': 'PL',
    '49': 'DE',
    '51': 'PE',
    '52': 'MX',
    '54': 'AR',
    '55': 'BR',
    '56': 'CL',
    '57': 'CO',
    '58': 'VE',
    '60': 'MY',
    '62': 'ID',
    '63': 'PH',
    '64': 'NZ',
    '65': 'SG',
    '66': 'TH',
    '81': 'JP',
    '82': 'KR',
    '84': 'VN',
    '86': 'CN',
    '90': 'TR',
    '91': 'IN',
    '92': 'PK',
    '93': 'AF',
    '212': 'MA',
    '213': 'DZ',
    '216': 'TN',
    '234': 'NG',
    '254': 'KE',
    '351': 'PT',
    '353': 'IE',
    '358': 'FI',
    '380': 'UA',
    '420': 'CZ',
    '591': 'BO',
    '593': 'EC',
    '595': 'PY',
    '598': 'UY',
    '852': 'HK',
    '880': 'BD',
    '886': 'TW',
    '962': 'JO',
    '965': 'KW',
    '966': 'SA',
    '971': 'AE',
    '972': 'IL',
    '973': 'BH',
    '974': 'QA'
};

/** The market of a WhatsApp id (the recipient's phone digits), from its calling code. */
export function marketOf(waId: string | null | undefined): string | null {
    if (!waId) {
        return null;
    }
    for (const length of [3, 2, 1]) {
        const market = MARKET_OF_CALLING_CODE[waId.slice(0, length)];
        if (market) {
            return market;
        }
    }
    return null;
}

/** Meta writes some categories with a hyphen in `pricing` and an underscore elsewhere. */
export function normalizeCategory(category: string | null | undefined): string | null {
    return category ? category.toLowerCase().replace(/-/g, '_') : null;
}

export interface StatusPricing {
    billable?: boolean | undefined;
    pricing_model?: string | undefined;
    category?: string | undefined;
    type?: string | undefined;
}

/**
 * What a message costs, from the pricing of its status webhook and the rate card. Passed on at cost: no margin is
 * added here or anywhere else.
 */
export function messageCost({
    pricing,
    conversationId,
    recipientWaId,
    card = getRateCard()
}: {
    pricing: StatusPricing;
    conversationId?: string | null | undefined;
    recipientWaId?: string | null | undefined;
    card?: RateCard | null;
}): MetaMessageCost {
    const category = normalizeCategory(pricing.category);
    const pricingType = pricing.type ?? null;
    // `billable` is being deprecated in favour of `type`: anything free_* is not charged.
    const billable = pricingType ? pricingType === 'regular' : pricing.billable !== false;
    const market = marketOf(recipientWaId);

    let amount: number | null = 0;
    if (billable) {
        const rates = (market ? card?.markets[market] : undefined) ?? card?.default;
        amount = category && rates && typeof rates[category] === 'number' ? rates[category] : null;
    }

    return {
        billable,
        pricingModel: pricing.pricing_model ?? null,
        category,
        pricingType,
        market,
        currency: card?.currency ?? 'USD',
        amount,
        conversationId: conversationId ?? null
    };
}
