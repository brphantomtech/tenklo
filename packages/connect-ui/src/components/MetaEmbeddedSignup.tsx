import { LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { AuthError } from '@nangohq/frontend';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';

import type Nango from '@nangohq/frontend';
import type { AuthErrorType, AuthResult, MetaEmbeddedSignupConfig, MetaEmbeddedSignupResult } from '@nangohq/frontend';

interface FacebookSdk {
    init: (params: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }) => void;
    login: (callback: (response: { authResponse?: { code?: string } | null; status?: string }) => void, options: Record<string, unknown>) => void;
}

declare global {
    interface Window {
        FB?: FacebookSdk;
        fbAsyncInit?: () => void;
    }
}

const SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';
/** The session info (WA_EMBEDDED_SIGNUP) can reach the page a moment after the FB.login callback. */
const SESSION_INFO_GRACE_MS = 3000;

/** Loads Meta's JS SDK once, initialised with the integration's app. */
function loadFacebookSdk(config: MetaEmbeddedSignupConfig): Promise<FacebookSdk> {
    return new Promise((resolve, reject) => {
        const init = () => {
            const fb = window.FB;
            if (!fb) {
                reject(new Error('The Facebook SDK did not load'));
                return;
            }
            fb.init({ appId: config.app_id, autoLogAppEvents: true, xfbml: false, version: config.graph_version });
            resolve(fb);
        };
        if (window.FB) {
            init();
            return;
        }
        window.fbAsyncInit = init;
        const script = document.createElement('script');
        script.src = SDK_URL;
        script.async = true;
        script.defer = true;
        script.crossOrigin = 'anonymous';
        script.onerror = () => reject(new Error('The Facebook SDK could not be loaded'));
        document.body.appendChild(script);
    });
}

interface Props {
    nango: Nango | null;
    providerConfigKey: string;
    isPreview: boolean;
    onSuccess: (result: AuthResult) => void;
    onError: (type: AuthErrorType, message: string) => void;
}

/**
 * Connects a WhatsApp Business number with Meta's Embedded Signup: Meta's own popup creates or picks the business,
 * the WhatsApp Business Account and the number, then Tenklo exchanges the code and onboards the number.
 */
export const MetaEmbeddedSignup: React.FC<Props> = ({ nango, providerConfigKey, isPreview, onSuccess, onError }) => {
    const { t } = useI18n();
    const [config, setConfig] = useState<MetaEmbeddedSignupConfig | null>(null);
    const [sdk, setSdk] = useState<FacebookSdk | null>(null);
    const [busy, setBusy] = useState(false);

    const session = useRef<Omit<MetaEmbeddedSignupResult, 'code'>>({});
    const onSuccessRef = useRef(onSuccess);
    const onErrorRef = useRef(onError);
    onSuccessRef.current = onSuccess;
    onErrorRef.current = onError;

    useEffect(() => {
        if (isPreview || !nango) {
            return;
        }
        let stopped = false;
        void (async () => {
            try {
                const loaded = await nango.metaEmbeddedSignupConfig(providerConfigKey);
                const fb = await loadFacebookSdk(loaded);
                if (!stopped) {
                    setConfig(loaded);
                    setSdk(fb);
                }
            } catch (err) {
                if (!stopped) {
                    const type = err instanceof AuthError ? err.type : 'unknown_error';
                    onErrorRef.current(
                        type,
                        type === 'missing_meta_app' ? t('metaSignup.notConfigured') : err instanceof Error ? err.message : t('metaSignup.failed')
                    );
                }
            }
        })();
        return () => {
            stopped = true;
        };
    }, [nango, providerConfigKey, isPreview, t]);

    // Meta posts the WABA and number picked in its popup to this window.
    useEffect(() => {
        const listener = (event: MessageEvent) => {
            if (!event.origin.endsWith('facebook.com')) {
                return;
            }
            let data: { type?: string; event?: string; data?: Record<string, string> };
            try {
                data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
            } catch {
                return;
            }
            if (data?.type !== 'WA_EMBEDDED_SIGNUP') {
                return;
            }
            if (data.event?.startsWith('FINISH')) {
                session.current = {
                    event: data.event,
                    waba_id: data.data?.['waba_id'],
                    phone_number_id: data.data?.['phone_number_id'],
                    business_id: data.data?.['business_id']
                };
            } else if (data.event === 'CANCEL' || data.event === 'ERROR') {
                session.current = { event: data.event };
            }
        };
        window.addEventListener('message', listener);
        return () => window.removeEventListener('message', listener);
    }, []);

    const start = () => {
        if (!sdk || !config || !nango) {
            return;
        }
        setBusy(true);
        session.current = {};
        sdk.login(
            (response) => {
                const code = response.authResponse?.code;
                if (!code) {
                    setBusy(false);
                    onErrorRef.current('meta_signup_cancelled', t('metaSignup.cancelled'));
                    return;
                }
                void (async () => {
                    const deadline = Date.now() + SESSION_INFO_GRACE_MS;
                    while (!session.current.event && Date.now() < deadline) {
                        await new Promise((r) => setTimeout(r, 200));
                    }
                    try {
                        const { event, waba_id, phone_number_id, business_id } = session.current;
                        const result = await nango.metaEmbeddedSignupComplete(providerConfigKey, {
                            code,
                            ...(event ? { event } : {}),
                            ...(waba_id ? { waba_id } : {}),
                            ...(phone_number_id ? { phone_number_id } : {}),
                            ...(business_id ? { business_id } : {})
                        });
                        onSuccessRef.current(result);
                    } catch (err) {
                        setBusy(false);
                        onErrorRef.current(err instanceof AuthError ? err.type : 'unknown_error', err instanceof Error ? err.message : t('metaSignup.failed'));
                    }
                })();
            },
            {
                config_id: config.config_id,
                response_type: 'code',
                override_default_response_type: true,
                extras: { setup: {}, sessionInfoVersion: '3', ...(config.feature_type ? { featureType: config.feature_type } : {}) }
            }
        );
    };

    const ready = isPreview || (sdk !== null && config !== null);
    const steps = [t('metaSignup.step1'), t('metaSignup.step2'), t('metaSignup.step3')];

    return (
        <div className="flex flex-col gap-5">
            <div className="flex w-full flex-col gap-3 rounded-xl border border-hairline bg-elevated p-4">
                <p className="text-body font-medium text-text-primary">{t('metaSignup.title')}</p>
                <ol className="flex flex-col gap-2.5">
                    {steps.map((step, index) => (
                        <li key={index} className="flex items-start gap-2.5 text-body-sm text-text-secondary">
                            <span
                                aria-hidden="true"
                                className="mt-px grid size-5 shrink-0 place-items-center rounded-full bg-ov-3 text-[11px] font-semibold text-text-primary tabular-nums"
                            >
                                {index + 1}
                            </span>
                            <span>{step}</span>
                        </li>
                    ))}
                </ol>
            </div>
            {ready ? (
                <Button className="w-full" disabled={isPreview} loading={busy} size="lg" onClick={start}>
                    {busy ? t('metaSignup.connecting') : t('metaSignup.button')}
                </Button>
            ) : (
                <p className="flex items-center justify-center gap-2 text-body-sm text-text-tertiary">
                    <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                    {t('metaSignup.loading')}
                </p>
            )}
        </div>
    );
};
