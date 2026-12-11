# Samarth Pharmacy Distributor Procurement Automation

Production gateway + admin control panel that connects **Samarth Pharmacy Software** low-stock exports with **lowest-cost distributor selection**, **scheme/discount profit optimization**, **OpenWA** (`@open-wa/wa-automate`), and **n8n** workflows.

- `server.js` — HTTP gateway, SQLite store (`node:sqlite`), lowest-cost PO & profit engine, OpenWA session manager, admin API.
- `index.html` — admin control panel (single page, served by the gateway).
- `workflows/` — n8n workflow JSON (`workflow2_distributor_po.json`).
- `pharmarack-extension/` — Chrome extension to sync live Pharmarack Web distributor quotes/schemes.

See `ARCHITECTURE.md` for the full data flow.

## Requirements

- Node.js **22.5+** (uses the built-in `node:sqlite` module; tested on Node 26).
- Google Chrome (used by OpenWA for WhatsApp Web).
- Docker + Colima/Docker Desktop for n8n (optional; native folder watch + auto-dispatch work standalone).
- A WhatsApp number dedicated to the pharmacy for sending POs and receiving distributor rate sheets.

## 1. Configure

```bash
cp .env.example .env
openssl rand -hex 32        # paste the output into GATEWAY_API_SECRET
```

Then set pharmacy details (`STORE_NAME`, `OWNER_WHATSAPP`, `DRUG_LICENSE_NO`, ...) if you want to skip the in-app setup step.

The gateway **refuses to start** if `GATEWAY_API_SECRET` is missing, shorter than 24 characters,
or a known default. The same value must reach n8n — `docker-compose.yml` passes it as
`GATEWAY_API_SECRET`, and the workflow sends it in the `x-samarth-secret` header.

## 2. Start

```bash
npm install
npm start            # gateway + admin panel on http://localhost:3001
npm test             # self-contained smoke test (uses a throwaway data directory)
docker compose up -d # optional n8n on http://localhost:5679
```

## 3. First run checklist

1. Open <http://localhost:3001>. The amber banner stays until the pharmacy profile is saved.
2. **Settings** → store name, owner WhatsApp, drug licence, GSTIN, address, Samarth export path, and auto-dispatch preferences → **Save**.
3. **WhatsApp** → *Start session* → scan the QR with the pharmacy phone. Wait for `CONNECTED`.
4. **Distributors & Rates** → add the real distributor master (name, WhatsApp, GSTIN, payment terms) and competing PTR/TD%/CD%/scheme quotes (or import CSV/XLSX, or let distributors send rate sheets on WhatsApp).
5. **Auto-PO & Comparison** → upload a Samarth low-stock CSV/XLSX export (columns must include `medicine_name`, `current_stock`, `min_reorder_level`) or point **Samarth Export Path** to your auto-export folder.
   - The engine picks the **lowest effective landed cost** in-stock distributor per medicine, calculates **savings & expected retail profit**, and **auto-dispatches WhatsApp POs** (when `Auto-Dispatch POs` is enabled and WhatsApp is connected).

A brand-new install starts **completely empty**: no demo distributors, quotes, or POs.

## Production behaviour

- Messages are only ever sent through a live, connected WhatsApp session. If the session is down, manual sends return HTTP 503 `WA_NOT_CONNECTED` and auto-dispatch pauses cleanly without faking sends.
- Anti-ban guardrails: global + per-recipient cooldowns with jitter, hourly/daily caps, duplicate suppression, inbound spam limiting, watchdog auto-reconnect with backoff, circuit breaker.
- Only registered active distributors' inbound WhatsApp messages (rate sheets & PO replies) are processed; customer online medicine booking is disabled.
- Every mutation is validated: CSVs/XLSXs are checked for required columns, inactive distributors are excluded, and `available_qty` caps automatically split orders across the next-cheapest in-stock distributor.
- API access requires either a loopback request from the admin panel origin or the `x-samarth-secret` header. Sandboxed (`Origin: null`) and cross-site pages are refused.
- All times are IST.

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
