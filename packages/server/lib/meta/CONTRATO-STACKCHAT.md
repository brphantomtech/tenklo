# Contrato Tenklo ↔ StackChat: WhatsApp Cloud API e Instagram Direct

Este documento é a especificação para o lado StackChat consumir os dois conectores oficiais da Meta no Tenklo. A regra geral: **o contrato é o mesmo do WhatsApp não oficial (`whatsapp-web`)**. Mesmos endpoints, mesmo envelope de webhook, mesmos tipos de evento. Campanhas e gatilhos só trocam o transporte (a conexão). O que muda está listado abaixo.

Referência pública (inglês): `docs/api-integrations/whatsapp-cloud.mdx` e `docs/api-integrations/instagram-direct.mdx`.

## 1. Itens de catálogo

| Provider (Tenklo)          | `channelType` nos eventos | Conexão                                                             | Uso                                                         |
| -------------------------- | ------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------- |
| `whatsapp-web` (existente) | `WHATSAPP`                | QR code                                                             | Não oficial. Não muda nada.                                 |
| `whatsapp-cloud` (novo)    | `WHATSAPP_OFC`            | Embedded Signup da Meta                                             | WhatsApp oficial, com templates (HSM) e custo por mensagem. |
| `instagram-direct` (novo)  | `INSTAGRAM`               | OAuth do Facebook (Página ligada a conta profissional do Instagram) | DMs do Instagram.                                           |

Cada integração é criada uma vez por ambiente no Tenklo (Integrations → Configure New Integration), com o app ID e o app secret do app da Meta da Tenklo. Os clientes da StackChat só criam conexões.

`connection_config` de cada conexão:

- `whatsapp-cloud`: `session_id`, `waba_id`, `phone_number_id`, `display_phone_number`, `verified_name`, `business_id`, `coexistence` (`"true"`/`"false"`).
- `instagram-direct`: `session_id`, `page_id`, `page_name`, `ig_user_id`, `ig_username`.

`session_id` é o `channelId` dos eventos, igual ao `whatsapp-web`.

## 2. Fluxo do Connect UI

A StackChat cria uma connect session como hoje (`POST /connect/sessions`, com `allowed_integrations` e `tags`/`end_user`) e abre o Connect UI.

### WhatsApp Cloud (`whatsapp-cloud`)

1. O Connect UI busca `GET /auth/meta-embedded-signup/whatsapp-cloud?connect_session_token=…`, que devolve `{ app_id, config_id, graph_version, feature_type }`.
2. Ele carrega o SDK JS do Facebook e chama `FB.login` com o `config_id` (Embedded Signup v4). No popup da Meta o cliente entra no Facebook, escolhe ou cria o portfólio, a WABA e o número, e verifica o número por SMS ou ligação.
3. O popup manda o evento `WA_EMBEDDED_SIGNUP` (com `waba_id` e `phone_number_id`) e o `code`. O Connect UI envia tudo para `POST /auth/meta-embedded-signup/whatsapp-cloud`.
4. O Tenklo troca o code pelo token de negócio, inscreve o app nos webhooks da WABA, registra o número na Cloud API (pula esse passo em coexistência) e cria a conexão.
5. O Connect UI termina com o sucesso normal (o evento `connect` do SDK frontend, com `connectionId`), e chegam os webhooks `auth` (`operation: creation`) e `channel.status` `CONNECTED`.

**Coexistência** (cliente continua usando o app WhatsApp Business no mesmo número): é ligada na integração (`featureType = whatsapp_business_app_onboarding`). Nesse caso o número não é registrado de novo, e o Tenklo pede à Meta os contatos e o histórico do app. Eles chegam como `contacts.synced` e `history.synced`. Mensagens que o atendente manda pelo celular chegam como `message.received` com `fromMe: true`.

**Reconectar**: use uma connect session de reconexão (`POST /connect/sessions/reconnect`), como no `whatsapp-web`. O `session_id` é mantido.

### Instagram Direct (`instagram-direct`)

1. O Connect UI faz o OAuth do Facebook normal (popup). O cliente compartilha a Página ligada à conta profissional do Instagram.
2. O Tenklo troca o token por um de longa duração e escolhe a Página. É a primeira com conta do Instagram, ou a de `connection_config.page_id`, se a StackChat passar `page_id` na connect session. Depois inscreve o app na Página e guarda o token da Página, que não expira.
3. Chegam `auth` (`creation`) e `channel.status` `CONNECTED`.

## 3. Endpoints

Todos usam a API key do ambiente (escopo `environment:whatsapp`) e os headers `Connection-Id` e `Provider-Config-Key`. `/channels/*` e `/whatsapp/*` são o mesmo endpoint.

| Endpoint                                      | `whatsapp-web` | `whatsapp-cloud`             | `instagram-direct`           |
| --------------------------------------------- | -------------- | ---------------------------- | ---------------------------- |
| `POST /channels/messages`                     | sim            | sim (+ template, `replyTo`)  | sim (+ `tag`)                |
| `POST /channels/media`, `GET /channels/media` | sim            | sim                          | sim                          |
| `GET /channels/status`                        | sim            | sim                          | sim                          |
| `POST /channels/groups/sync`                  | sim            | `400 unsupported_by_channel` | `400 unsupported_by_channel` |
| `GET/POST/DELETE /channels/templates`         | `400`          | sim                          | `400`                        |
| `GET /channels/window?external_id=`           | `400`          | sim                          | sim                          |
| `GET /channels/costs?start=&end=`             | `400`          | sim                          | `400`                        |

### 3.1 `POST /channels/messages`

O corpo é o mesmo do `whatsapp-web`, com três campos novos opcionais:

```json
{
    "messageId": "0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e",
    "to": { "kind": "contact", "externalId": "5511999990000" },
    "content": { "kind": "text", "text": "Olá" },
    "replyTo": "wamid.HBgM...",
    "tag": "HUMAN_AGENT"
}
```

- `replyTo`: `providerMessageId` de uma mensagem a citar. Só funciona nos conectores Meta.
- `tag: "HUMAN_AGENT"`: só funciona no Instagram (ver 3.4).
- No `whatsapp-web`, `template`, `replyTo` e `tag` respondem `400 invalid_body`. Os payloads antigos continuam válidos sem mudança.

**Resposta (diferença importante)**: nos conectores Meta o envio é síncrono, feito direto na Graph API.

```json
// 202 enviado
{ "messageId": "0d7a…", "commandId": "0d7a…", "providerMessageId": "wamid.HBgM..." }

// 202 recusado pela Meta (erro definitivo: não reenviar igual)
{ "messageId": "0d7a…", "commandId": "0d7a…", "status": "FAILED", "errorCode": "CHANNEL_SEND_RESTRICTED", "errorMessage": "131047 Re-engagement message: …" }
```

- Recusa definitiva: além da resposta, chega o webhook `message.status` `FAILED` com o mesmo `errorCode`. A StackChat pode tratar só o webhook, como faz hoje.
- `503 meta_api_error`: erro transitório (rede, 5xx, rate limit). O envio pode ser repetido com o mesmo `messageId`.
- `400 unsupported_by_channel`: conteúdo que o canal não aceita (grupo, template no Instagram, legenda no Instagram).

**WhatsApp Cloud**:

- `to.externalId` é o telefone com DDI (só dígitos). JID é aceito e só os dígitos são usados. Grupos não existem.
- Fora da janela de 24 h, só template é entregue. O resto falha com `CHANNEL_SEND_RESTRICTED` (código Meta 131047).

### 3.2 Templates (HSM)

Enviar:

```json
{
    "to": { "kind": "contact", "externalId": "5511999990000" },
    "content": {
        "kind": "template",
        "template": {
            "name": "confirmacao_pedido",
            "language": "pt_BR",
            "headerText": "Pedido #123",
            "headerMedia": { "kind": "document", "objectKey": "tenants/…", "mimeType": "application/pdf", "fileName": "pedido.pdf" },
            "bodyParameters": ["Maria", "#123"],
            "buttonParameters": [{ "index": 0, "subType": "url", "value": "abc123" }]
        }
    }
}
```

`headerText` e `headerMedia` são exclusivos (o template tem um tipo de cabeçalho). Para templates fora desse formato (carrossel, LTO, etc.), mande `template.components` com o array da Graph API como está. A mídia do cabeçalho é enviada antes com `POST /channels/media`, igual à mídia de mensagem.

Gerenciar:

| Endpoint                                        | Corpo / query                                                                                                                               | Resposta                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /channels/templates?status=APPROVED&name=` | filtros opcionais                                                                                                                           | `{ templates: [{ id, name, language, status, category, components, rejectedReason, qualityScore }] }` |
| `POST /channels/templates`                      | `{ name, language, category: "MARKETING" \| "UTILITY" \| "AUTHENTICATION", components, allowCategoryChange? }`. `name` aceita só `a-z0-9_`. | `{ id, status, category }`. Status inicial `PENDING`.                                                 |
| `DELETE /channels/templates?name=&id=`          | `name` obrigatório; com `id`, apaga só aquele idioma                                                                                        | `{ success: true }`                                                                                   |

O resultado da revisão chega pelo webhook `template.status` (ver 4.3). Para sincronizar, o recomendado é um `GET` completo ao conectar e depois manter o estado pelos webhooks.

### 3.3 Janela de 24 h

`GET /channels/window?external_id=5511999990000`:

```json
{ "externalId": "5511999990000", "open": true, "lastInboundAt": "2026-12-18T12:00:00.000Z", "expiresAt": "2026-12-19T12:00:00.000Z" }
```

O Instagram também devolve `humanAgentExpiresAt` (7 dias). O mesmo `expiresAt` chega em `message.received.payload.windowExpiresAt`, então a StackChat pode guardar a janela por contato sem chamar o endpoint. A janela é calculada pelo Tenklo a partir da última mensagem recebida e vale como estimativa. A Meta é quem decide; o erro 131047 é a resposta definitiva.

### 3.4 Instagram: limites de política

- Só é possível **responder**: a empresa não pode iniciar a conversa. O envio é permitido até 24 h depois da última mensagem do contato.
- Com `tag: "HUMAN_AGENT"`, um atendente humano pode responder por até 7 dias. Isso exige a permissão Human Agent aprovada na revisão de app da Meta. Não usar em automação.
- **Campanhas**: só alcançam contatos com janela aberta. A StackChat deve filtrar por `GET /channels/window` (ou pelo `windowExpiresAt` salvo) antes de enfileirar. Mensagem promocional fora da janela é proibida pela Meta e falha com `CHANNEL_SEND_RESTRICTED`.
- **Gatilhos** que respondem a uma mensagem recebida funcionam normalmente.
- Conteúdo: `text`, `image`, `video`, `audio`, `document`, sem legenda (`caption` → `400 unsupported_by_channel`). Mande a legenda como um texto separado. Não há templates nem grupos.
- Status: só `SENT` (quando o Instagram aceita) e `READ`. Não existe `DELIVERED`.

### 3.5 Custos

Ver seção 5.

## 4. Webhooks

O envelope é o mesmo do `whatsapp-web`: webhook `type: "forward"`, com `from` igual ao provider (`whatsapp-cloud` / `instagram-direct`), e `payload` igual ao evento do contrato:

```json
{
    "from": "whatsapp-cloud",
    "type": "forward",
    "providerConfigKey": "whatsapp-cloud",
    "connectionId": "<CONNECTION-ID>",
    "payload": {
        "version": 1,
        "eventId": "5f1c…",
        "correlationId": "9b2e…",
        "tenantId": "<ENVIRONMENT-UUID>",
        "channelId": "<SESSION-ID>",
        "channelType": "WHATSAPP_OFC",
        "type": "message.received",
        "providerEventId": "received:wamid.HBgM...",
        "occurredAt": "2026-12-18T12:00:00.000Z",
        "payload": { "...": "..." }
    }
}
```

O webhook é assinado pelo Tenklo como os demais webhooks do ambiente. **Deduplique por `providerEventId`**. O Tenklo já descarta repetições da Meta por 7 dias, mas um evento pode chegar duas vezes se a entrega para a StackChat falhar e for refeita.

### 4.1 `message.received`

Os campos são os do `whatsapp-web` (`providerMessageId`, `chat`, `from`, `sentAt`, `content`, `quotedProviderMessageId`, `fromMe`, `media`), mais:

- `windowExpiresAt`: fim da janela de 24 h do contato. Ausente quando `fromMe`.
- `interactive`: `{ type, id, title }`, onde `type` é `button`, `button_reply`, `list_reply` ou `nfm_reply` (WhatsApp) e `quick_reply` ou `postback` (Instagram), para respostas de botão ou lista.
- `location`: `{ latitude, longitude, name, address }`.
- `referral`: dados do anúncio "clique para conversar", como a Meta envia.

```json
{
    "providerMessageId": "wamid.HBgM...",
    "chat": { "type": "contact", "externalId": "5511999990000" },
    "from": { "externalId": "5511999990000", "phone": "5511999990000", "name": "Maria" },
    "sentAt": "2026-12-18T12:00:00.000Z",
    "content": { "kind": "image", "caption": "segue" },
    "quotedProviderMessageId": null,
    "fromMe": false,
    "media": { "objectKey": "tenants/<env>/inbox/<session>/…", "contentType": "image/jpeg", "fileName": null, "sizeBytes": 48213 },
    "windowExpiresAt": "2026-12-19T12:00:00.000Z"
}
```

- `chat.externalId` / `from.externalId`: no WhatsApp Cloud é o telefone (só dígitos, **sem** `@s.whatsapp.net`); no Instagram é o IGSID.
- A mídia já vem baixada para o bucket do Tenklo. Baixe com `GET /channels/media?object_key=`, igual ao `whatsapp-web`.
- Reação: `content.kind: "reaction"`, com a mensagem reagida em `quotedProviderMessageId`.
- Instagram: mensagens enviadas pelo app do Instagram chegam com `fromMe: true`. O eco do que a própria API enviou **não** é repassado.

### 4.2 `message.status`

```json
{
    "messageId": "0d7a6c1e-5b8f-4a2d-9c3e-1f2a3b4c5d6e",
    "status": "DELIVERED",
    "providerMessageId": "wamid.HBgM...",
    "recipientExternalId": "5511999990000",
    "cost": {
        "billable": true,
        "pricingModel": "PMP",
        "category": "marketing",
        "pricingType": "regular",
        "market": "BR",
        "currency": "USD",
        "amount": 0.0625,
        "conversationId": null
    }
}
```

- `messageId` é o que a StackChat mandou no envio. Ele volta pelo `biz_opaque_callback_data` da Meta.
- `status` é `SENT`, `DELIVERED`, `READ` ou `FAILED`. Em `FAILED` vêm também `errorCode` e `errorMessage`.
- `cost` só aparece nos status em que a Meta manda `pricing` (WhatsApp Cloud).

Mapa de `errorCode` (código da Meta → contrato):

| `errorCode`               | Códigos Meta                                        | Significado                                                                      |
| ------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `CHANNEL_SEND_RESTRICTED` | 131047, 131048, 131056, 130429, 131031, 368, 131049 | Fora da janela, spam, limite de taxa, conta restrita, ou marketing não entregue. |
| `NOT_ON_WHATSAPP`         | 131026                                              | O número não tem WhatsApp.                                                       |
| `INVALID_RECIPIENT`       | 131030, 131021                                      | Destinatário inválido ou é o próprio número.                                     |
| `MEDIA_NOT_FOUND`         | 131052, 131053                                      | Falha ao baixar ou enviar a mídia.                                               |
| `UNSUPPORTED_CONTENT`     | 131051                                              | Tipo de mensagem não suportado.                                                  |
| `CHANNEL_NOT_CONNECTED`   | 190, 133010, 131045                                 | Token inválido ou número não registrado. Exige reconexão.                        |
| `INVALID_COMMAND`         | 100, 132xxx                                         | Parâmetro inválido ou template inexistente, pausado, ou com parâmetros errados.  |
| `PROVIDER_ERROR`          | outros                                              | Erro genérico da Meta.                                                           |

### 4.3 Eventos novos (só WhatsApp Cloud)

| `type`              | `payload`                                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `template.status`   | `{ templateId, name, language, status: "APPROVED" \| "REJECTED" \| "PENDING" \| "PAUSED" \| "DISABLED" \| …, reason, otherInfo? }` |
| `template.category` | `{ templateId, name, language, previousCategory, category }`                                                                       |
| `template.quality`  | `{ templateId, name, language, previousQuality, quality: "GREEN" \| "YELLOW" \| "RED" \| … }`                                      |
| `channel.quality`   | `{ phone, event: "FLAGGED" \| "UNFLAGGED" \| "UPGRADE" \| "DOWNGRADE" \| …, messagingLimit }`                                      |
| `contacts.synced`   | Coexistência: o `value` cru do campo `smb_app_state_sync` da Meta (contatos do app).                                               |
| `history.synced`    | Coexistência: o `value` cru do campo `history` da Meta (histórico, em lotes).                                                      |

Exemplo `template.status`:

```json
{ "templateId": "1234567890", "name": "confirmacao_pedido", "language": "pt_BR", "status": "REJECTED", "reason": "INVALID_FORMAT" }
```

### 4.4 `channel.status`

Mesmo formato do `whatsapp-web` (`status`, `reason`, `sendRestriction`), mais `metaEvent` com o evento original da Meta.

- `CONNECTED`: ao criar a conexão.
- `CONNECTED` com `sendRestriction: { active: true, until?, enforcementType? }`: a Meta restringiu a conta.
- `BANNED` (`reason: "BANNED"`): a WABA foi desativada.
- `DISCONNECTED` (`reason: "LOGGED_OUT"`): o cliente removeu o app da Tenklo da WABA.

`BANNED` e `LOGGED_OUT` marcam a conexão com erro e disparam o webhook `auth` de falha, como no `whatsapp-web`. A solução é reconectar pelo Connect UI.

## 5. Custo (repasse a preço de custo, sem margem)

Há duas fontes, ambas sem markup. O Tenklo não tem campo de margem.

1. **Por mensagem, em tempo real**: `message.status.payload.cost`.
    - `billable`: se a Meta cobra a mensagem. Mensagens de serviço e de entry point gratuito vêm com `false` e `amount: 0`.
    - `pricingModel`: `PMP` (por mensagem, o modelo atual) ou `CBP` (por conversa, legado).
    - `category`: `marketing`, `utility`, `authentication`, `authentication_international`, `service`, etc.
    - `pricingType`: `regular`, `free_customer_service` ou `free_entry_point`.
    - `market`: país do destinatário (pelo DDI).
    - `amount` e `currency`: a tarifa da Meta para a categoria naquele país, tirada da tabela configurada no Tenklo (`META_WHATSAPP_RATE_CARD`). Vale `null` quando a tabela não tem a tarifa.
    - `conversationId`: só no modelo `CBP`.

    A StackChat deve registrar o `cost` no primeiro status em que ele aparece. Normalmente é o `SENT`; a Meta repete o `pricing` em `DELIVERED`/`READ`, então registre uma vez por `messageId`.

2. **O que a Meta faturou de fato**: `GET /channels/costs?start=2026-12-01&end=2026-12-18` (máx. 90 dias), a partir do `pricing_analytics` da WABA:

```json
{
    "currency": "USD",
    "total": 12.34,
    "lines": [
        {
            "start": "2026-12-01T00:00:00.000Z",
            "end": "2026-12-02T00:00:00.000Z",
            "country": "BR",
            "category": "MARKETING",
            "pricingType": "REGULAR",
            "volume": 120,
            "cost": 7.5
        }
    ]
}
```

Use isto para conciliar a fatura (a fonte 1 é estimativa por mensagem; a fonte 2 é o valor oficial).

O Instagram não tem custo por mensagem.

## 6. Checklist para a StackChat

- [ ] Catálogo: adicionar `whatsapp-cloud` (WHATSAPP_OFC) e `instagram-direct` (INSTAGRAM), com o fluxo de connect session já usado no `whatsapp-web`.
- [ ] Transporte: rotear o envio pelo provider da conexão. O payload é o mesmo, e o template entra como `content.kind = "template"`.
- [ ] Tratar a resposta síncrona `status: "FAILED"` (ou ignorar e usar só o webhook).
- [ ] Contatos do WhatsApp Cloud: `externalId` é o telefone só com dígitos, sem JID.
- [ ] Templates: tela de listar, criar e apagar; atualizar o estado pelos webhooks `template.*`.
- [ ] Campanhas no WhatsApp Cloud: só template fora da janela. No Instagram, filtrar contatos com janela aberta.
- [ ] Guardar `windowExpiresAt` por contato e mostrar a janela no inbox.
- [ ] Custo: gravar `cost` por mensagem e repassar ao cliente sem margem; conciliar com `GET /channels/costs`.
- [ ] Eventos novos: `template.status`, `template.category`, `template.quality`, `channel.quality`, `contacts.synced`, `history.synced`. Os desconhecidos devem ser ignorados sem erro.
