# Samarth Pharmacy Distributor Procurement Architecture

## 1. System Topology

```
+-----------------------------------------------------------------------------------+
|                                  HOST (macOS / Windows)                           |
|                                                                                   |
|  [Admin Panel: index.html] <---> [WhatsApp & Procurement Gateway (Node.js :3001)] |
|     - Business Profile              - whatsapp-web.js (LocalAuth + Chrome + @lid)   |
|     - QR Scanner & WA Control       - SQLite DB (data/pharmacy.sqlite)            |
|     - Samarth CSV/XLSX/TSV/XLS      - Deterministic Lowest-Cost PO & Profit Engine|
|     - Folder Auto-Watch (30s / 8PM) - Serialized Anti-Ban Cooldown Queue          |
|     - SKU Mappings & MOQ Warnings   - Pharmarack Extension + Background Auto-Sync |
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
   - Evaluates multi-tier schemes (`5+1,10+3`, `6+16.67%`), `HiddenPTR`, `TD%`, `CD%`, fuzzy + saved SKU mappings, and `available_qty` caps, ranking by lowest `effective_unit_cost`.
   - Flags pack-size mismatches and distributors below `min_order_inr`.
3. **Save-Only Default & Option A Cart / Optional Auto-Dispatch**:
   - `auto_dispatch_po` defaults to `false` (save draft only; never places an order automatically).
   - With Pharmarack Chrome Extension (`Option A`), `background.js` (or 1-click from Admin Panel / popup) syncs mapped stores & live rates, adds winning items to Pharmarack Cart without placing an order, and notifies `owner_whatsapp` with the exact added/skipped/failed breakdown.
   - When `auto_dispatch_po` is explicitly enabled and WhatsApp is `CONNECTED`, dispatches per-distributor WhatsApp POs, writes CSVs to `data/po_sheets/`, logs rows in `distributor_orders_log`, and sends an owner summary.
4. **Inbound Distributor WhatsApp Handling**:
   - Active distributors sending `.csv`/`.xlsx` rate sheets on WhatsApp automatically update `distributor_offers`.
   - Active distributors replying to POs (`CONFIRMED`, `DISPATCHED`, `DELIVERED`, `OOS`) update `distributor_orders_log`.
   - Customer online medicine booking is disabled.
