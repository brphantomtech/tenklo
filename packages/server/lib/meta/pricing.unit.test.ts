import { describe, expect, it } from 'vitest';

import { getRateCard, marketOf, messageCost, normalizeCategory } from './pricing.js';

const card = getRateCard(
    JSON.stringify({
        currency: 'USD',
        markets: { BR: { marketing: 0.0625, utility: 0.0068, authentication: 0.0068 } },
        default: { marketing: 0.0604, utility: 0.0077 }
    })
);

describe('marketOf', () => {
    it('takes the longest calling code', () => {
        expect(marketOf('5511999990000')).toBe('BR');
        expect(marketOf('351912345678')).toBe('PT');
        expect(marketOf('14155550123')).toBe('US');
        expect(marketOf('')).toBeNull();
        expect(marketOf(null)).toBeNull();
    });
});

describe('messageCost', () => {
    it("takes the market's rate for a billable message, as is", () => {
        expect(
            messageCost({ pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }, recipientWaId: '5511999990000', card })
        ).toEqual({
            billable: true,
            pricingModel: 'PMP',
            category: 'marketing',
            pricingType: 'regular',
            market: 'BR',
            currency: 'USD',
            amount: 0.0625,
            conversationId: null
        });
    });

    it('costs nothing for a free message', () => {
        const cost = messageCost({
            pricing: { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service' },
            recipientWaId: '5511999990000',
            card
        });
        expect(cost).toMatchObject({ billable: false, amount: 0 });
    });

    it("falls back to the card's default, and has no amount without a rate", () => {
        expect(messageCost({ pricing: { type: 'regular', category: 'utility' }, recipientWaId: '4915112345678', card }).amount).toBe(0.0077);
        expect(messageCost({ pricing: { type: 'regular', category: 'authentication' }, recipientWaId: '4915112345678', card }).amount).toBeNull();
        expect(messageCost({ pricing: { type: 'regular', category: 'marketing' }, recipientWaId: '5511999990000', card: null }).amount).toBeNull();
    });

    it('normalizes the hyphenated categories', () => {
        expect(normalizeCategory('authentication-international')).toBe('authentication_international');
    });

    it('ignores an invalid rate card', () => {
        expect(getRateCard('{"currency":"US"}')).toBeNull();
        expect(getRateCard('not json')).toBeNull();
    });
});
