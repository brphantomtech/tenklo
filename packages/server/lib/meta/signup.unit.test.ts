import { afterEach, describe, expect, it, vi } from 'vitest';

import { completeEmbeddedSignup, MetaSignupError, registrationPin } from './signup.js';

type Call = { url: URL; method: string; body: unknown };

/** A fake Graph API: answers by path, records the calls. */
function fakeGraph(routes: Record<string, (call: Call) => unknown>) {
    const calls: Call[] = [];
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
        const call = { url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined };
        calls.push(call);
        const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
        const route = routes[`${call.method} ${path}`];
        if (!route) {
            return Promise.resolve(new Response(JSON.stringify({ error: { message: `no route ${call.method} ${path}`, code: 100 } }), { status: 400 }));
        }
        return Promise.resolve(new Response(JSON.stringify(route(call))));
    });
    return calls;
}

const WEBHOOK = { url: 'https://api.tenklo.dev/meta/webhook/env/whatsapp-cloud', verifyToken: 'verify-me' };

describe('completeEmbeddedSignup', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('exchanges the code, subscribes the WABA to the integration webhook and registers the number', async () => {
        const calls = fakeGraph({
            'GET /oauth/access_token': () => ({ access_token: 'business-token', token_type: 'bearer' }),
            'GET /106540352242922': () => ({
                id: '106540352242922',
                display_phone_number: '+55 11 99999-0000',
                verified_name: 'Loja',
                platform_type: 'NOT_APPLICABLE'
            }),
            'POST /102290129340398/subscribed_apps': () => ({ success: true }),
            'POST /106540352242922/register': () => ({ success: true })
        });

        const result = await completeEmbeddedSignup({
            appId: 'app-id',
            appSecret: 'app-secret',
            input: { code: 'the-code', wabaId: '102290129340398', phoneNumberId: '106540352242922', businessId: '555', event: 'FINISH' },
            webhook: WEBHOOK
        });

        expect(result.unwrap()).toEqual({
            accessToken: 'business-token',
            raw: { access_token: 'business-token', token_type: 'bearer' },
            connectionConfig: {
                waba_id: '102290129340398',
                phone_number_id: '106540352242922',
                business_id: '555',
                display_phone_number: '+55 11 99999-0000',
                verified_name: 'Loja',
                coexistence: 'false'
            }
        });
        expect(calls[0]!.url.searchParams.get('code')).toBe('the-code');
        expect(calls[0]!.url.searchParams.get('client_secret')).toBe('app-secret');
        expect(calls.find((c) => c.url.pathname.endsWith('/subscribed_apps'))!.body).toEqual({ override_callback_uri: WEBHOOK.url, verify_token: 'verify-me' });
        const register = calls.find((c) => c.url.pathname.endsWith('/register'))!;
        expect(register.body).toEqual({ messaging_product: 'whatsapp', pin: expect.stringMatching(/^\d{6}$/) });
    });

    it('with coexistence, keeps the number on the Business app and asks for its contacts and history', async () => {
        const calls = fakeGraph({
            'GET /oauth/access_token': () => ({ access_token: 'business-token' }),
            'GET /106540352242922': () => ({ id: '106540352242922', is_on_biz_app: true, platform_type: 'CLOUD_API' }),
            'POST /102290129340398/subscribed_apps': () => ({ success: true }),
            'POST /106540352242922/smb_app_data': () => ({ success: true })
        });

        const result = await completeEmbeddedSignup({
            appId: 'app-id',
            appSecret: 'app-secret',
            input: { code: 'c', wabaId: '102290129340398', phoneNumberId: '106540352242922', event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' },
            webhook: null
        });

        expect(result.unwrap().connectionConfig.coexistence).toBe('true');
        expect(calls.some((c) => c.url.pathname.endsWith('/register'))).toBe(false);
        expect(calls.filter((c) => c.url.pathname.endsWith('/smb_app_data')).map((c) => (c.body as { sync_type: string }).sync_type)).toEqual([
            'smb_app_state_sync',
            'history'
        ]);
        // Without a webhook override, the app's default callback.
        expect(calls.find((c) => c.url.pathname.endsWith('/subscribed_apps'))!.body).toBeUndefined();
    });

    it('finds the WABA and the number with the token when the session info is missing', async () => {
        fakeGraph({
            'GET /oauth/access_token': () => ({ access_token: 'business-token' }),
            'GET /debug_token': () => ({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['102290129340398'] }] } }),
            'GET /102290129340398/phone_numbers': () => ({ data: [{ id: '106540352242922' }] }),
            'GET /106540352242922': () => ({ id: '106540352242922', platform_type: 'CLOUD_API' }),
            'POST /102290129340398/subscribed_apps': () => ({ success: true })
        });

        const result = await completeEmbeddedSignup({ appId: 'app-id', appSecret: 'app-secret', input: { code: 'c' }, webhook: null });
        expect(result.unwrap().connectionConfig).toMatchObject({ waba_id: '102290129340398', phone_number_id: '106540352242922' });
    });

    it('fails with a readable error when Meta refuses the code', async () => {
        fakeGraph({});
        const result = await completeEmbeddedSignup({ appId: 'app-id', appSecret: 'app-secret', input: { code: 'expired' }, webhook: null });
        expect(result.isErr() && result.error).toBeInstanceOf(MetaSignupError);
    });
});

describe('registrationPin', () => {
    it('is six digits, the same for the same number', () => {
        expect(registrationPin('106540352242922', 'secret')).toMatch(/^\d{6}$/);
        expect(registrationPin('106540352242922', 'secret')).toBe(registrationPin('106540352242922', 'secret'));
        expect(registrationPin('106540352242922', 'secret')).not.toBe(registrationPin('106540352242923', 'secret'));
    });
});
