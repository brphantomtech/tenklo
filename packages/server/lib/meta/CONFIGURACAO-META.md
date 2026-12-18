# Configuração na Meta (passo a passo)

O que o dono precisa fazer na Meta para os conectores `whatsapp-cloud` e `instagram-direct` funcionarem. A conta Meta Business já existe e está verificada. Falta criar o app.

Valores usados abaixo:

- `<API>`: a URL pública do Tenklo (o `NANGO_SERVER_URL` de produção). Precisa ser `https`.
- `<ENV>`: o UUID do ambiente no Tenklo (Environment Settings).
- `<CONNECT-UI>`: o domínio do Connect UI.
- `<VERIFY-TOKEN>`: uma string aleatória longa, gerada por você. É a mesma na Meta e na integração do Tenklo.

## 1. Criar o app

1. Em [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Criar app** → caso de uso **Outro** → tipo **Empresa** (Business). Vincule ao portfólio empresarial verificado.
2. Em **Configurações do app → Básico**, preencha:
    - URL da política de privacidade, URL dos termos e URL de exclusão de dados (obrigatórias para a revisão).
    - Ícone e categoria.
    - **Domínios do app**: `<CONNECT-UI>` e o domínio de `<API>`.
3. Anote o **ID do app** e a **Chave secreta do app**.

## 2. WhatsApp (Cloud API + Embedded Signup)

1. **Adicionar produto → WhatsApp**. Escolha o portfólio verificado.
2. **Adicionar produto → Login do Facebook para Empresas**.
3. Em **Login do Facebook para Empresas → Configurações**:
    - **URIs de redirecionamento do OAuth válidos**: `https://<CONNECT-UI>/` e `<API>/oauth/callback`.
    - **Domínios permitidos para o SDK do JavaScript**: `https://<CONNECT-UI>`.
    - Login do OAuth do cliente, Login do OAuth na Web e "Impor HTTPS": ligados.
4. Em **Login do Facebook para Empresas → Configurações (Configurations)** → **Criar configuração**:
    - Variação de login: **Cadastro incorporado do WhatsApp** (WhatsApp Embedded Signup).
    - Ativos: contas do WhatsApp Business.
    - Permissões: `whatsapp_business_management`, `whatsapp_business_messaging` e `business_management`.
    - Anote o **ID da configuração** (`config_id`).
5. **Webhook**: em **WhatsApp → Configuração**:
    - URL de callback: `<API>/meta/webhook/<ENV>/whatsapp-cloud`.
    - Token de verificação: `<VERIFY-TOKEN>`.
    - Assine os campos `messages`, `message_template_status_update`, `template_category_update`, `message_template_quality_update`, `phone_number_quality_update` e `account_update`.
    - Com coexistência, assine também `smb_message_echoes`, `history` e `smb_app_state_sync`.

    O Tenklo também aponta cada WABA conectada para essa URL (`override_callback_uri`). A URL do app vale como padrão.

6. **Tech Provider**: em **WhatsApp → Início/Configurações**, conclua o onboarding de **Provedor de Tecnologia** (Tech Provider). A verificação da empresa já está feita. Na mesma tela aparece o limite de clientes; ele sobe depois da revisão do app.
7. **Coexistência** (opcional): a Meta libera o onboarding do app WhatsApp Business no Embedded Signup para Tech Providers. Se ela estiver disponível para o app, ligue a opção na integração do Tenklo.

## 3. Instagram (Direct)

1. **Adicionar produto → Instagram** → configuração da API **com Login do Facebook** (Instagram Messaging via Messenger Platform), não a do "Login do Instagram".
2. Em **Login do Facebook → Configurações** (o produto Login do Facebook clássico, que o Instagram adiciona), coloque `<API>/oauth/callback` nos **URIs de redirecionamento do OAuth válidos**.
3. **Webhook**: em **Instagram → Webhooks** (objeto `instagram`):
    - URL de callback: `<API>/meta/webhook/<ENV>/instagram-direct`.
    - Token de verificação: `<VERIFY-TOKEN>`.
    - Assine `messages`, `messaging_seen`, `message_reactions` e `messaging_postbacks`.

    O Instagram aceita **uma URL de callback por app**, então este app atende um único ambiente do Tenklo.

4. Em **Messenger → Configurações do Instagram**, confira se a opção "Permitir acesso às mensagens" pode ser ligada pelas contas conectadas. O dono de cada conta do Instagram também precisa ativar **Configurações → Privacidade → Mensagens → Ferramentas conectadas → Permitir acesso às mensagens** no app do Instagram.

## 4. Revisão do app (Acesso Avançado)

Peça **Acesso Avançado** para:

| Permissão                      | Para quê                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------- |
| `whatsapp_business_management` | Ler a WABA, os números e os templates; criar templates; inscrever o webhook. |
| `whatsapp_business_messaging`  | Enviar mensagens.                                                            |
| `business_management`          | Embedded Signup (portfólio do cliente).                                      |
| `instagram_basic`              | Ler a conta profissional do Instagram.                                       |
| `instagram_manage_messages`    | Receber e responder DMs.                                                     |
| `pages_show_list`              | Listar as Páginas do cliente.                                                |
| `pages_manage_metadata`        | Inscrever o app na Página (webhook).                                         |
| `pages_messaging`              | Só se a revisão pedir (não está nos escopos padrão).                         |
| Human Agent (`human_agent`)    | Opcional: responder no Instagram até 7 dias com a tag `HUMAN_AGENT`.         |

Para cada permissão, a revisão pede um vídeo do fluxo completo. Para o WhatsApp: conectar pelo Connect UI, enviar uma mensagem e um template, e mostrar o recebimento. Para o Instagram: conectar, receber uma DM e responder. Até a aprovação, só contas com papel no app (administradores, desenvolvedores e testadores) conseguem conectar.

Depois da aprovação, coloque o app em **Modo ativo** (Live).

## 5. Tenklo

1. **Integrations → Configure New Integration → WhatsApp (Cloud API)**:
    - Preencha o Client ID (ID do app), o Client Secret (chave secreta), o **Config ID** (`config_id` do passo 2.4) e o **Webhook verify token** (`<VERIFY-TOKEN>`).
    - Coexistência: `featureType = whatsapp_business_app_onboarding`.
    - Use a chave de integração `whatsapp-cloud`, ou troque a chave na URL do webhook.
2. **Integrations → Configure New Integration → Instagram Direct (messaging channel)**: mesmo ID do app, mesma chave secreta e mesmo `<VERIFY-TOKEN>`, com a chave `instagram-direct`.
3. Variáveis de ambiente do servidor:
    - `NANGO_SERVER_URL`: `https`.
    - `META_GRAPH_API_VERSION`: opcional, padrão `v24.0`.
    - `META_WHATSAPP_RATE_CARD`: a tabela de preços da Meta, para gravar o custo de cada mensagem. Exemplo: `{"currency":"USD","markets":{"BR":{"marketing":0.0625,"utility":0.0068,"authentication":0.0068}}}`, com valores copiados de [developers.facebook.com/docs/whatsapp/pricing](https://developers.facebook.com/docs/whatsapp/pricing). Sem margem.
    - `WHATSAPP_GATEWAY_URL` / `WHATSAPP_GATEWAY_SECRET`: já configuradas para o `whatsapp-web`. A mídia dos conectores Meta usa o mesmo bucket.

## 6. Testar antes da revisão

1. Em **WhatsApp → Configuração da API**, use o número de teste da Meta, ou conecte um número real seu pelo Connect UI com uma conta que tenha papel no app.
2. Mande uma mensagem do seu celular para o número. Deve chegar o webhook `message.received` na StackChat.
3. Responda pelo `/channels/messages`, depois envie o template `hello_world` (`language: en_US`).
4. No Instagram, conecte uma conta profissional sua ligada a uma Página. Mande uma DM de outra conta e responda pela API.
5. Pontos ainda não confirmados pela documentação da Meta, que este teste valida:
    - envio no Instagram por `POST /{page-id}/messages`;
    - upload por `/{page-id}/message_attachments`;
    - nomes dos campos do webhook do Instagram;
    - fallback do Embedded Signup por `debug_token` quando o evento `WA_EMBEDDED_SIGNUP` não chega.
