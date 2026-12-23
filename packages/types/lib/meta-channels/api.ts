import type { ApiEndpoint, ApiError } from '../api.js';
import type { AuditPolicy, NoAudit } from '../audit-trail/event.js';
import type { AuthErrors, ConnectionQueryString } from '../auth/http.api.js';
import type { WhatsAppMediaRef } from '../whatsapp/api.js';

// The Meta channels (whatsapp-cloud and instagram-direct) answer the same /channels API and send the same contract
// events as whatsapp-web, plus what only the Cloud API has: templates, the customer service window and costs.

/** A template message (HSM) of the WhatsApp Cloud API: the only kind a business may send outside the 24 h window. */
export interface WhatsAppTemplateMessage {
    /** The template name, as created on the WABA. */
    name: string;
    /** The template language code, e.g. pt_BR. */
    language: string;
    /** Values of the body variables ({{1}}, {{2}}, ...), in order. */
    bodyParameters?: string[] | undefined;
    /** The value of a text header variable. */
    headerText?: string | undefined;
    /** The file of an image, video or document header, uploaded with POST /channels/media. */
    headerMedia?: (WhatsAppMediaRef & { kind: 'image' | 'video' | 'document' }) | undefined;
    /** Dynamic suffixes of URL buttons, and payloads of quick reply buttons, by button index. */
    buttonParameters?: { index: number; subType: 'url' | 'quick_reply' | 'copy_code'; value: string }[] | undefined;
    /** Advanced: the Graph API `components` array, sent as is. Takes the place of the fields above. */
    components?: Record<string, unknown>[] | undefined;
}

export interface ChannelTemplateContent {
    kind: 'template';
    template: WhatsAppTemplateMessage;
}

/** Meta's pricing categories of a message. */
export type MetaPricingCategory =
    | 'marketing'
    | 'marketing_lite'
    | 'utility'
    | 'authentication'
    | 'authentication_international'
    | 'service'
    | 'referral_conversion'
    | 'group_marketing'
    | 'group_utility'
    | 'group_service'
    | (string & {});

/**
 * What a sent message costs, passed on to the customer at cost (no markup). `amount` is Meta's rate for the
 * category in the recipient's market, from the rate card configured on Tenklo; Meta bills the same rate, and
 * GET /channels/costs answers what it actually billed.
 */
export interface MetaMessageCost {
    billable: boolean;
    /** PMP (per message) since July 2025; CBP (per conversation) before. */
    pricingModel: string | null;
    category: MetaPricingCategory | null;
    /** regular, free_customer_service, free_entry_point, ... */
    pricingType: string | null;
    /** The market the rate was taken from (ISO 3166 alpha-2, or a Meta region), null when unknown. */
    market: string | null;
    currency: string;
    /** 0 when not billable; null when the rate card has no rate for the market and category. */
    amount: number | null;
    /** The conversation Meta counted the message in, for conversation-based pricing. */
    conversationId: string | null;
}

export interface WhatsAppTemplate {
    id: string;
    name: string;
    language: string;
    /** APPROVED, PENDING, REJECTED, PAUSED, DISABLED, IN_APPEAL, ... */
    status: string;
    category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION' | (string & {});
    components: Record<string, unknown>[];
    rejectedReason: string | null;
    qualityScore: string | null;
}

/** When the customer service window of a contact closes: free-form messages are allowed until then. */
export interface ChannelWindow {
    externalId: string;
    open: boolean;
    /** The last message received from the contact. */
    lastInboundAt: string | null;
    /** When the 24 h window closes. */
    expiresAt: string | null;
    /** Instagram only: until when a human agent may still answer with the HUMAN_AGENT tag (7 days). */
    humanAgentExpiresAt?: string | null | undefined;
}

interface ChannelConnectionHeaders {
    'provider-config-key': string;
    'connection-id': string;
}

type MetaChannelError =
    | ApiError<'invalid_headers'>
    | ApiError<'unknown_connection'>
    | ApiError<'invalid_connection'>
    | ApiError<'unsupported_by_channel'>
    | ApiError<'meta_api_error'>;

export type GetPublicChannelTemplates = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'GET';
    Path: '/channels/templates';
    Headers: ChannelConnectionHeaders;
    Querystring: { status?: string | undefined; name?: string | undefined };
    Success: { templates: WhatsAppTemplate[] };
    Error: MetaChannelError | ApiError<'invalid_query_params'>;
}>;

export type PostPublicChannelTemplate = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'POST';
    Path: '/channels/templates';
    Headers: ChannelConnectionHeaders;
    /** Submitted to Meta for review right away; the outcome arrives in a template.status webhook. */
    Body: {
        name: string;
        language: string;
        category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
        components: Record<string, unknown>[];
        allowCategoryChange?: boolean | undefined;
    };
    Success: { id: string; status: string; category: string };
    Error: MetaChannelError | ApiError<'invalid_body'>;
}>;

export type DeletePublicChannelTemplate = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'DELETE';
    Path: '/channels/templates';
    Headers: ChannelConnectionHeaders;
    /** Every language of the template, or only the one with this id. */
    Querystring: { name: string; id?: string | undefined };
    Success: { success: true };
    Error: MetaChannelError | ApiError<'invalid_query_params'>;
}>;

export type GetPublicChannelWindow = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'GET';
    Path: '/channels/window';
    Headers: ChannelConnectionHeaders;
    Querystring: { external_id: string };
    Success: ChannelWindow;
    Error: MetaChannelError | ApiError<'invalid_query_params'>;
}>;

export interface ChannelCostLine {
    /** Start of the day (UTC). */
    start: string;
    end: string;
    country: string | null;
    category: string | null;
    pricingType: string | null;
    volume: number;
    cost: number;
}

/** What Meta billed the WABA, from its pricing analytics: the real cost to pass on. */
export type GetPublicChannelCosts = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'GET';
    Path: '/channels/costs';
    Headers: ChannelConnectionHeaders;
    /** ISO dates; at most 90 days apart. */
    Querystring: { start: string; end: string };
    Success: { currency: string | null; total: number; lines: ChannelCostLine[] };
    Error: MetaChannelError | ApiError<'invalid_query_params'>;
}>;

/** What the Connect UI needs to open Meta's Embedded Signup with the integration's app. */
export interface MetaEmbeddedSignupConfig {
    app_id: string;
    config_id: string;
    graph_version: string;
    /** whatsapp_business_app_onboarding for coexistence with the WhatsApp Business app, null otherwise. */
    feature_type: string | null;
}

type EmbeddedSignupErrors =
    | AuthErrors
    | ApiError<'invalid_uri_params'>
    | ApiError<'missing_meta_app'>
    | ApiError<'meta_signup_failed'>
    | ApiError<'resource_capped'>
    | ApiError<'invalid_hmac'>
    | ApiError<'missing_hmac'>;

export type GetPublicMetaEmbeddedSignup = ApiEndpoint<{
    Audit: NoAudit<'reads-public-app-config'>;
    Method: 'GET';
    Querystring: ConnectionQueryString;
    Params: { providerConfigKey: string };
    Path: '/auth/meta-embedded-signup/:providerConfigKey';
    Error: EmbeddedSignupErrors;
    Success: MetaEmbeddedSignupConfig;
}>;

/** Ends an Embedded Signup: exchanges the code and creates the whatsapp-cloud connection of the WABA's number. */
export type PostPublicMetaEmbeddedSignup = ApiEndpoint<{
    Audit: AuditPolicy<'connection', 'created', 'environment'>;
    Method: 'POST';
    Querystring: ConnectionQueryString;
    Params: { providerConfigKey: string };
    Path: '/auth/meta-embedded-signup/:providerConfigKey';
    Body: {
        /** The code of the FB.login callback (valid 5 minutes). */
        code: string;
        /** From the WA_EMBEDDED_SIGNUP message event; looked up with the token when missing. */
        waba_id?: string | undefined;
        phone_number_id?: string | undefined;
        business_id?: string | undefined;
        /** The event that ended the flow: FINISH, FINISH_ONLY_WABA or FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING. */
        event?: string | undefined;
    };
    Error: EmbeddedSignupErrors;
    Success: { providerConfigKey: string; connectionId: string };
}>;

/** Meta's webhook verification request (hub.challenge). */
export type GetPublicMetaWebhook = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'GET';
    Path: '/meta/webhook/:environmentUuid/:providerConfigKey';
    Params: { environmentUuid: string; providerConfigKey: string };
    Querystring: { 'hub.mode'?: string; 'hub.verify_token'?: string; 'hub.challenge'?: string };
    Success: any;
    Error: ApiError<'invalid_uri_params'> | ApiError<'unknown_provider_config'> | ApiError<'forbidden'>;
}>;

/** A Meta webhook (whatsapp_business_account or instagram object), signed with the app secret (X-Hub-Signature-256). */
export type PostPublicMetaWebhook = ApiEndpoint<{
    Audit: NoAudit;
    Method: 'POST';
    Path: '/meta/webhook/:environmentUuid/:providerConfigKey';
    Params: { environmentUuid: string; providerConfigKey: string };
    Body: Record<string, unknown>;
    Success: any;
    Error: ApiError<'invalid_uri_params'> | ApiError<'unknown_provider_config'> | ApiError<'invalid_signature'> | ApiError<'invalid_body'>;
}>;
