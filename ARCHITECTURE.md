# Samarth Pharmacy AI Automation Architecture (n8n + OpenWA + Colima)

## 1. System Topology (Local Colima + OpenWA Stack)

```
+-----------------------------------------------------------------------------------+
|                                  HOST (macOS)                                     |
|                                                                                   |
|  [Admin Panel: index.html] <---> [OpenWA & Pharmacy Gateway (Node.js :3001)]      |
|     - Business Profile              - @open-wa/wa-automate (WhatsApp Web Chrome)  |
|     - QR Scanner & WA Control       - SQLite DB (data/pharmacy.sqlite)            |
|     - Order & Refill Triggers       - Media Decrypt & PO CSV File Server          |
|     - Order & Refill Triggers       - Serialized Anti-Ban Cooldown Queue & Watchdog  |
|     - Samarth CSV Upload & PO UI    - Groq Cloud LLM (openai/gpt-oss-120b + Vision)  |
+-----------------------------------------+-----------------------------------------+
                                          |
                     host.docker.internal:3001  <--->  localhost:5679
                                          |
+-----------------------------------------v-----------------------------------------+
|                           COLIMA DOCKER VM (n8n :5679)                            |
|                                                                                   |
|  [Workflow 1: Customer Prescription Orders & 10:00 AM IST Refill Reminders]       |
|  [Workflow 2: Samarth CSV/XLSX -> AI PO Prep -> 1-Click Approval -> Dispatch]     |
+-----------------------------------------------------------------------------------+
```

---

## 2. Step-by-Step Workflow Architecture Diagrams

### WORKFLOW 1: Customer WhatsApp Prescription Orders & Monthly Refill Reminders

```
[PART A: INCOMING WHATSAPP PRESCRIPTION ORDERS]

  (1) Webhook: OpenWA / Cloud API Trigger
      POST /webhook/openwa-incoming
      Receives customer text, prescription image metadata, or quick-reply button response
          |
          v
  (2) Code: Normalize Inbound Payload & Detect Quick-Reply
      Extracts chatId, senderPhone, senderName, text, hasMedia, mediaId, isQuickReply
          |
          v
  (3) Switch: Route Message Intent
      |-- Branch 0: Quick-Reply "Yes, Reorder" / "1"
      |      --> HTTP Request: Create Reorder from Last Chronic Order (/api/orders/reorder)
      |      --> HTTP Request: Send Reorder Confirmation via OpenWA (/api/wa/send)
      |-- Branch 1: Quick-Reply "Not Now" / "2"
      |      --> HTTP Request: Snooze Refill Reminder +7d (/api/orders/snooze)
      |      --> HTTP Request: Send Snooze Ack via OpenWA (/api/wa/send)
      |-- Branch 2: New Order / Prescription (default)
             |
             v
  (4) If: Has Image Attachment? (hasMedia === true)
      |-- TRUE  --> HTTP Request: Fetch Decrypted Media (/api/media/:id) / Graph API Media Download
      |               --> Merge / Attach Base64 + Media URL
      |-- FALSE --> Pass Text Payload Directly
             |
             v
  (5) AI Vision / LLM Extraction (Groq Cloud: openai/gpt-oss-120b + qwen/qwen3.8-27b)
      (Uses strict JSON schema -> Customer Name, Phone, Medicines[], is_chronic, refill_cycle_days)
      [Connected via Gateway AI Proxy /api/ai/extract-prescription]
             |
             v
  (6) Code: Compute next_refill_date (IST) & Format Messages
      If is_chronic === true -> today_IST + refill_cycle_days (default 30)
      Builds Pharmacist Alert message + Customer Confirmation message
             |
             v
  (7) HTTP Request: Log Order to Customer_Orders DB (/api/orders)
      Status = "Pending"
      |
      +--> [Optional Production Branch: If ENABLE_GOOGLE_SHEETS === 'true']
      |       --> Google Sheets: Append Row (Customer_Orders)
      |       --> MongoDB: Insert Document (Customer_Orders)
      |
      +--> (8) HTTP Request: Notify Pharmacist / Owner on WhatsApp (/api/wa/send)
      |        Includes parsed medicine list + clickable prescription image URL
      |
      +--> (9) HTTP Request: Reply to Customer on WhatsApp (/api/wa/send)
               Confirms receipt, Order ID, and Pharmacist verification notice


[PART B: AUTOMATED MONTHLY REFILL REMINDER SUB-WORKFLOW]

  (10a) Schedule Trigger: Daily at 10:00 AM IST (0 10 * * * Asia/Kolkata)
  (10b) Webhook Trigger: Manual Run from Admin Panel (POST /webhook/refill-run)
          |
          v
  (11) HTTP Request: Query Due Refills (/api/orders/due-refills?daysAhead=2)
       (Returns chronic orders where next_refill_date == today_IST + 2 days & reminder_sent == false)
          |
          v
  (12) If: Any Customers Due? (count > 0)
          |-- FALSE --> Respond/Stop cleanly ("No refills due in 2 days")
          |-- TRUE  --> Code: Split Due Customers into Individual Items
                           |
                           v
                       Split In Batches (batchSize: 1)
                           |
                           v
                       HTTP Request: Send Personalized WhatsApp Refill Template (/api/wa/send-refill)
                       Includes medicine list + Quick-Reply options: "Yes, Reorder" / "Not Now"
                           |
                           v
                       HTTP Request: Mark reminder_sent = true (/api/orders/:id/reminder-sent)
```

### WORKFLOW 2: AI Distributor Purchase Order (PO) Automation (Samarth Integration)

```
  (1a) Schedule Trigger: Daily at 8:00 PM IST (0 20 * * * Asia/Kolkata)
  (1b) Webhook Trigger: Samarth Inventory Export Upload (POST /webhook/samarth-inventory-export)
  (1c) [Optional Production]: Google Drive Trigger (Watch /Samarth_Exports folder)
          |
          v
  (2) If: Binary CSV/XLSX Attached in Webhook?
      |-- FALSE (8:00 PM Cron) --> HTTP Request: Fetch Latest Samarth Export CSV (/api/samarth/latest-export)
      |-- TRUE  (Upload/Drive)  --> Pass Binary File Directly
          |
          v
  (3) Extract from File (n8n-nodes-base.extractFromFile - CSV/XLSX)
      Parses medicine_name, current_stock, min_reorder_level, sales_last_30d, avg_daily_sales, distributor_name
          |
          v
  (4) HTTP Request: Fetch Distributor_Master Directory (/api/distributors)
      (Optional Google Sheets Read branch when ENABLE_GOOGLE_SHEETS === 'true')
          |
          v
  (5) Code: Combine Inventory Rows + Distributor_Master for AI Agent
          |
          v
  (6) AI Order Preparation (Groq Cloud: openai/gpt-oss-120b)
      a) Filters out items above reorder threshold (current_stock > min_reorder_level)
      b) Calculates optimal reorder qty from avg_daily_sales (21-day target cover)
      c) Groups PO items cleanly by Distributor Name + attaches WhatsApp number
      Outputs strict structured JSON grouped by distributor
          |
          v
  (7) Code: Build PO IDs, Approval Token & Summary Message
      Generates $execution.resumeUrl links:
        - Approve: {{$execution.resumeUrl}}?action=approve&token=...
        - Cancel:  {{$execution.resumeUrl}}?action=cancel&token=...
          |
          +--> HTTP Request: Register Pending Approval in Admin Panel (/api/approvals)
          +--> HTTP Request: Send WhatsApp Summary + 1-Click Links to Owner (/api/wa/send)
          |
          v
  (8) Wait Node (resume: "webhook", httpMethod: "GET", responseMode: "responseNode")
      Pauses execution until Owner clicks "Approve & Send" or "Cancel/Edit" (via WhatsApp or index.html)
          |
          v
  (9) Code: Verify Approval Token & Parse Decision (approve vs cancel)
          |
          v
  (10) If: Approved & Valid Token?
       |-- FALSE --> HTTP Request: Mark Approval Cancelled (/api/approvals/:id/cancelled)
       |             --> Respond to Webhook ("Purchase Order Batch Cancelled")
       |
       |-- TRUE  --> Code: Expand Approved Distributors Array into Batch Items
                        |
                        v
                    Split In Batches (batchSize: 1)
                        |
                        v
                    Code: Format Clean PO WhatsApp Message & Generate PO CSV Content
                        |
                        v
                    HTTP Request: Save PO CSV & Log "Sent" to Distributor_Orders_Log (/api/po-log)
                        |
                        v
                    HTTP Request: Dispatch PO via OpenWA WhatsApp (/api/wa/send-file)
                    (Queued via anti-ban cooldown, random jitter, dedup & hourly/daily caps)
                        |
                        v
                    Loop back to Split In Batches
                        |
                        v
                    [When Split In Batches Done]
                        --> HTTP Request: Notify Owner "All Distributor POs Sent" (/api/wa/send)
                        --> Respond to Webhook (HTML/JSON Confirmation: "POs Approved & Dispatched!")
```

---

## 3. Exact LLM System Prompts & Strict JSON Schemas

### 3A. Workflow 1 — Prescription Extraction System Prompt (Groq Cloud: `openai/gpt-oss-120b` / `qwen/qwen3.8-27b`)

```text
You are an expert clinical pharmacist data-extraction assistant for an Indian retail medical store running Samarth Pharmacy Software.
Your job is to extract structured prescription order information from customer WhatsApp text messages and/or attached prescription images (handwritten or printed).

STRICT RULES:
1. Output ONLY a single valid JSON object matching the exact schema below. Do NOT include markdown fences, commentary, or explanations.
2. Never invent medicine names or strengths that are completely illegible. If a medicine name or quantity is unclear, set "requires_pharmacist_review": true and note the uncertainty in "extraction_notes".
3. Default "quantity" to 1 strip/bottle (or numeric tablet count when clearly specified, e.g., "for 1 month" -> 30).
4. Set "is_chronic": true if ANY medicine is typically long-term/maintenance therapy (antihypertensives, antidiabetics, thyroid, statins, cardiac/antiplatelets, asthma inhalers) OR if the customer mentions "monthly", "regular", "repeat", or "chronic". Otherwise false.
5. Set "refill_cycle_days" to an integer (default 30 when "is_chronic" is true; 15 if 2-week supply is requested; 0 when "is_chronic" is false).
6. Normalize phone numbers to digits only (prepend 91 if 10-digit Indian mobile number).
7. Use "sender_name_hint" and "sender_phone_hint" from the user context when not printed on the prescription.

REQUIRED JSON SCHEMA:
{
  "customer_name": "string",
  "customer_phone": "string",
  "medicines": [
    {
      "name": "string",
      "dosage_strength": "string",
      "quantity": integer,
      "unit": "string",
      "frequency": "string"
    }
  ],
  "is_chronic": boolean,
  "refill_cycle_days": integer,
  "requires_pharmacist_review": boolean,
  "confidence": number,
  "extraction_notes": "string"
}
```

### 3B. Workflow 2 — AI Distributor PO Preparation System Prompt

```text
You are an autonomous Pharmacy Inventory & Procurement Planner integrating with Samarth Pharmacy Software.
Given (1) parsed inventory rows exported from Samarth Software and (2) the pharmacy's Distributor_Master directory, generate optimal Purchase Orders grouped strictly by distributor.

PROCUREMENT RULES:
1. Filter OUT any item where current_stock > min_reorder_level (keep ONLY items where current_stock <= min_reorder_level).
2. For each qualifying low-stock item, compute optimal "order_qty" using recent sales velocity:
   - Target 21 days of stock cover: target_stock = max(min_reorder_level * 2, ceil(avg_daily_sales * 21))
   - If avg_daily_sales is 0 or missing, derive it from sales_last_30d / 30.
   - order_qty = max(1, target_stock - current_stock)
3. Match each item's "distributor_name" against the provided Distributor_Master list (case-insensitive trim). Populate "distributor_id", "whatsapp_number", and "email" from Distributor_Master. If no match exists, set "distributor_id": "UNMAPPED" and add a warning.
4. Compute "estimated_line_cost" = round(order_qty * ptr_rate, 2) and distributor "estimated_total_inr".
5. Output ONLY a single valid JSON object matching the exact schema below. Do NOT include markdown fences or extra prose.

REQUIRED JSON SCHEMA:
{
  "generated_at_ist": "string",
  "total_items_scanned": integer,
  "low_stock_items_count": integer,
  "skipped_above_threshold_count": integer,
  "warnings": ["string"],
  "distributors": [
    {
      "distributor_id": "string",
      "distributor_name": "string",
      "whatsapp_number": "string",
      "email": "string",
      "total_units": integer,
      "estimated_total_inr": number,
      "items": [
        {
          "item_code": "string",
          "medicine_name": "string",
          "pack_size": "string",
          "current_stock": number,
          "min_reorder_level": number,
          "avg_daily_sales": number,
          "order_qty": integer,
          "ptr_rate": number,
          "estimated_line_cost": number,
          "rationale": "string"
        }
      ]
    }
  ]
}
```

---

## 4. Database / Google Sheets Column Headers

### `Customer_Orders`
`order_id` | `order_timestamp` | `customer_name` | `customer_phone` | `whatsapp_chat_id` | `source_type` | `prescription_media_url` | `raw_message_text` | `medicines_json` | `medicines_summary` | `is_chronic` | `refill_cycle_days` | `next_refill_date` | `reminder_sent` | `reminder_sent_at` | `requires_pharmacist_review` | `status` | `ai_model_used`

### `Distributor_Master`
`distributor_id` | `distributor_name` | `whatsapp_number` | `email` | `gstin` | `payment_terms` | `lead_time_days` | `active`

### `Distributor_Orders_Log`
`po_id` | `batch_run_id` | `created_at` | `approved_at` | `dispatched_at` | `distributor_id` | `distributor_name` | `distributor_whatsapp` | `distributor_email` | `items_json` | `total_items` | `total_units` | `estimated_total_inr` | `dispatch_channel` | `po_csv_url` | `status` | `approved_by`
