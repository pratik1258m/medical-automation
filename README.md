# Samarth Pharmacy WhatsApp Automation Gateway

Production gateway + admin control panel that connects **Samarth Pharmacy Software** inventory exports and
customer WhatsApp prescriptions to **n8n** workflows, **OpenWA** (`@open-wa/wa-automate`) and a cloud LLM.

- `server.js` — HTTP gateway, SQLite store (`node:sqlite`), OpenWA session manager, AI proxy, admin API.
- `index.html` — admin control panel (single page, served by the gateway).
- `workflows/` — n8n workflow JSON (import into n8n).
- `scripts/`, `bin/` — prescription image OCR preprocessing helpers.

See `ARCHITECTURE.md` for the full data flow.

## Requirements

- Node.js **22.5+** (uses the built-in `node:sqlite` module; tested on Node 26).
- Google Chrome (used by OpenWA for WhatsApp Web).
- Docker + Colima/Docker Desktop for n8n (optional but expected).
- A WhatsApp number dedicated to the pharmacy.
- A Groq API key (or Gemini/OpenAI) — required for prescription reading and PO planning.

## 1. Configure

```bash
cp .env.example .env
openssl rand -hex 32        # paste the output into GATEWAY_API_SECRET
```

Then set `GROQ_API_KEY` and, if you want to skip the in-app setup step, the pharmacy details
(`STORE_NAME`, `OWNER_WHATSAPP`, `DRUG_LICENSE_NO`, ...).

The gateway **refuses to start** if `GATEWAY_API_SECRET` is missing, shorter than 24 characters,
or a known default. The same value must reach n8n — `docker-compose.yml` passes it as
`GATEWAY_API_SECRET`, and the workflows send it in the `x-samarth-secret` header.

## 2. Start

```bash
npm install
npm start            # gateway + admin panel on http://localhost:3001
npm test             # self-contained smoke test (uses a throwaway data directory)
docker compose up -d # n8n on http://localhost:5679
```

## 3. First run checklist

1. Open <http://localhost:3001>. The amber banner stays until the pharmacy profile is saved.
2. **Settings** → store name, owner WhatsApp, drug licence, GSTIN, address, Samarth export path → **Save**.
3. **Settings → AI** → paste the Groq key. Without a key, prescription reading and PO planning return
   `AI_NOT_CONFIGURED` instead of guessing.
4. **WhatsApp** → *Start session* → scan the QR with the pharmacy phone. Wait for `CONNECTED`.
5. **Distributors** → add the real distributor master (name, WhatsApp, GSTIN, payment terms).
6. Import `workflows/workflow1_whatsapp_orders_refills.json` and
   `workflows/workflow2_distributor_po.json` into n8n, then publish them.
7. **Samarth PO** → upload a real Samarth low-stock CSV export (columns must include
   `medicine_name`, `current_stock`, `min_reorder_level`). The file becomes the live catalog used for
   stock/price answers and PO planning.

A brand-new install starts **completely empty**: no demo customers, distributors, orders or inventory.

## Production behaviour

- Messages are only ever sent through a live, connected WhatsApp session. If the session is down the API
  returns HTTP 503 `WA_NOT_CONNECTED` — messages are never faked.
- Anti-ban guardrails: global + per-recipient cooldowns with jitter, hourly/daily caps, duplicate
  suppression, inbound spam limiting, watchdog auto-reconnect with backoff, circuit breaker.
- Every mutation is validated: orders need a phone and at least one medicine, duplicate order ids return
  `409`, unknown statuses return `400`, CSVs are checked for required columns.
- API access requires either a loopback request from the admin panel origin or the
  `x-samarth-secret` header. Sandboxed (`Origin: null`) and cross-site pages are refused.
- All times are IST. Chronic orders get their `next_refill_date` computed server-side when missing.

## Backups

Everything that matters lives in `SAMARTH_DATA_DIR` (default `./data`):

- `pharmacy.sqlite` (orders, distributors, PO log, activity log) — use `sqlite3 ... ".backup"` or stop the
  gateway before copying, since WAL is enabled.
- `media/` — customer prescription images.
- `po_sheets/` — generated purchase-order CSVs.
- `wa-sessions/` — WhatsApp credentials. Treat as a secret; never commit or share it.

Back up that folder nightly; keep the last 14 days.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `FATAL: GATEWAY_API_SECRET ...` | Set a 24+ character secret in `.env` (`openssl rand -hex 32`). |
| Panel loads but every call shows "Unauthorized request" | Gateway port changed — open the panel on the same port, or send `x-samarth-secret`. |
| `WA_NOT_CONNECTED` on replies | Scan the QR on the WhatsApp page; restart the session if the phone was unpaired. |
| `AI_NOT_CONFIGURED` | Add a provider key in Settings → AI. |
| Stock/price replies are empty | No Samarth export uploaded yet (PO Automation → upload CSV). |
| n8n cannot reach the gateway | Keep `GATEWAY_HOST=0.0.0.0` and confirm `host.docker.internal:3001` resolves inside the container. |
