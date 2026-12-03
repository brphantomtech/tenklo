# Tenklo production deploy

Pushing to `master` deploys it: `.github/workflows/deploy-tenklo.yml` builds `ghcr.io/brphantomtech/tenklo-server:<sha>` and `tenklo-docs:<sha>` on a GitHub-hosted runner and pushes them to GHCR, then runs `deploy.sh` on the self-hosted runner installed on the production host, which pulls them.

Never build images on the production host. It also runs StackChat production, with no swap: on 2026-12-02 a build there left a `next build` running for 13 hours after the job was cancelled, held the memory and made the host reread its disk at 3 GB/s.

| File                 | What it is                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `docker-compose.yml` | The stack: Postgres, Redis, server, WhatsApp and Telegram gateways, their S3 (RustFS) and the docs site. No secrets. |
| `deploy.sh`          | Pull, write the `.env` from the environment, `docker compose up`, health checks, media bucket, image pruning.        |

## Configuration

Set in the GitHub `production` environment (Settings → Environments), never in the repository:

- Variables: `TENKLO_API_URL`, `TENKLO_APP_URL`, `TENKLO_CONNECT_URL`, `TENKLO_BIND_IP` (the host's private address the reverse proxy reaches), optionally `TENKLO_PORT_API` (8094), `TENKLO_PORT_CONNECT` (8095) and `TENKLO_PORT_DOCS` (8096).
- Secrets: `DB_PASSWORD`, `ENCRYPTION_KEY`, `SESSION_SECRET`, `RESEND_API_KEY` (sending access, for `noreply@tenklo.dev`), `WHATSAPP_GATEWAY_SECRET`, `WHATSAPP_SESSION_ENCRYPTION_KEY`, `WHATSAPP_S3_ACCESS_KEY`, `WHATSAPP_S3_SECRET_KEY`, `TELEGRAM_GATEWAY_SECRET`.

`deploy.sh` writes them to `/opt/tenklo/deploy/.env` (mode 600) on every deploy, so a change takes effect on the next run.

Rotating `SESSION_SECRET` signs everyone out of the dashboard and voids pending password-reset links; nothing else.

Do not rotate `ENCRYPTION_KEY` or `WHATSAPP_SESSION_ENCRYPTION_KEY` casually: the first encrypts the stored credentials, the second the WhatsApp sessions (every number would have to scan its QR code again).

## Host

`STV-STACKCHAT-1` (`10.15.0.120`, private network), shared with StackChat production.

- Docker (`docker.io`) and Compose v2. The deploy runs as `edson-websofter`, in the `docker` group, and owns `/opt/tenklo`.
- The GitHub Actions runner in `/opt/tenklo/actions-runner` as a systemd service, label `tenklo-production`.
- Nginx Proxy Manager runs on another host (`10.15.0.103`, public `201.182.97.22`). Its proxy hosts send `api.tenklo.dev` and `app.tenklo.dev` to `http://10.15.0.120:8094`, `connect.tenklo.dev` to `:8095` and `docs.tenklo.dev` to `:8096` (Let's Encrypt, Force SSL, Websockets on). The `tenklo.dev` DNS (Cloudflare) points those names to the public address.

## Manual deploy

From a checkout on the host, with the configuration exported:

```bash
bash deploy/tenklo/deploy.sh
```
