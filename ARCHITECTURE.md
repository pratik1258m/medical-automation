# Samarth Pharmacy Distributor Procurement Architecture

## 1. System Topology

```
+-----------------------------------------------------------------------------------+
|                                  HOST (macOS / Windows)                           |
|                                                                                   |
|  [Admin Panel: index.html] <---> [OpenWA & Procurement Gateway (Node.js :3001)]   |
|     - Business Profile              - @open-wa/wa-automate (WhatsApp Web Chrome)  |
|     - QR Scanner & WA Control       - SQLite DB (data/pharmacy.sqlite)            |
|     - Samarth CSV/XLSX Upload       - Deterministic Lowest-Cost PO & Profit Engine|
|     - Folder Auto-Watch (30s / 8PM) - Serialized Anti-Ban Cooldown Queue          |
|     - Distributor Rate/Scheme Grid  - Pharmarack CSV/XLSX Export & Extension API  |
+-----------------------------------------+-----------------------------------------+
                                          |
                     host.docker.internal:3001  <--->  localhost:5679
                                          |
+-----------------------------------------v-----------------------------------------+
|                        OPTIONAL COLIMA DOCKER VM (n8n :5679)                      |
|                                                                                   |
|  [Workflow 2: Samarth CSV/XLSX -> Lowest-Cost Selection -> Auto/Approval Dispatch]|
+-----------------------------------------------------------------------------------+
```

## 2. Automated Distributor Procurement Flow

1. **Trigger**:
   - Samarth low-stock CSV/XLSX dropped into `samarth_export_dir` (auto-scanned every 30s & 8:00 PM IST), OR
   - Manual upload in **Auto-PO & Comparison** (`POST /api/workflows/po-upload`), OR
   - n8n Workflow 2 schedule/webhook.
2. **Lowest-Cost & Profit Calculation (`buildOptimizedPoPlan`)**:
   - Filters out items where `current_stock > min_reorder_level`.
   - Computes 21-day target stock (`max(min_reorder_level * 2, ceil(avg_daily_sales * 21))`) and `order_qty`.
   - Optional `auto_unlock_schemes`: bumps `order_qty` slightly (within 30%) if doing so unlocks a free-strip scheme (e.g. `10+1`) and reduces effective unit cost.
   - Evaluates all active, in-stock distributor offers (`PTR`, `TD%`, `CD%`, `scheme`, `available_qty`) and ranks by lowest `effective_unit_cost`.
   - Automatically splits orders across the next-cheapest in-stock distributor if the top distributor has limited `available_qty`.
   - Computes `savings_inr`, `expected_profit_inr` (`MRP * received_units - net_cost`), and `profit_margin_pct`.
3. **Auto-Dispatch (`maybeAutoDispatchDraft` / `dispatchDraftToDistributors`)**:
   - When `auto_dispatch_po` is enabled and OpenWA is `CONNECTED`, automatically sends per-distributor WhatsApp POs, writes PO CSVs to `data/po_sheets/`, logs rows in `distributor_orders_log`, and sends an owner summary with total savings and expected profit.
   - If `auto_dispatch_po` is disabled (or WhatsApp is disconnected), saves the Draft PO for 1-click **Auto-Order All Lowest-Cost**, Excel/Pharmarack CSV export, or n8n approval gate.
4. **Inbound Distributor WhatsApp Handling**:
   - Active distributors sending `.csv`/`.xlsx` rate sheets on WhatsApp automatically update `distributor_offers`.
   - Active distributors replying to POs (`CONFIRMED`, `DISPATCHED`, `DELIVERED`, `OOS`) update `distributor_orders_log`.
   - Customer online medicine booking is disabled.
