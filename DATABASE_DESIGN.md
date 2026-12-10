# StockRoom – Database Design

**Project:** Greenkettle Pharmacy Group Stock Control System  
**Document:** Database Design – Company-Scoped Schema and Immutable Stock Movement Ledger  
**Version:** 1.0  
**Status:** Draft for mentor/client review  
**Prepared by:** StockRoom Development Team  
**Last updated:** 10 December 2026

---

## 1. Purpose

This document describes the proposed PostgreSQL database design for StockRoom. It focuses on:

- Company-scoped data isolation.
- Product, site, batch and expiry information.
- An immutable stock movement ledger.
- Accurate stock-on-hand and available-stock calculations.
- Receiving, transfers, stock counts and supplier returns.
- Schedule H1 record-keeping.

The design follows the requirements provided in the Business Requirements Document (BRD) and incorporates the decisions confirmed by the client. It is a logical design for review; implementation details may be refined during development without changing the agreed business rules.

## 2. Technology

The planned database and data-access stack is:

- **Database:** PostgreSQL
- **ORM:** Prisma
- **Backend:** Node.js 22 with TypeScript
- **Frontend:** React 18 with TypeScript

PostgreSQL transactions and constraints will be used to protect stock consistency. Prisma will provide typed database access.

## 3. Core design principles

1. **Company isolation:** Every business record belongs to a company. Queries and writes must be scoped to the authenticated user's company.
2. **Site-level stock:** Stock is tracked separately for each company, site, item and batch.
3. **Batch and expiry tracking:** Stock is recorded against batches. Expiry is stored as a date.
4. **FEFO allocation:** When stock is issued, eligible batches are selected by earliest expiry first. If expiry dates are equal, the earliest received batch is selected first.
5. **Immutable ledger:** A posted stock movement is never edited or deleted. A correction is represented by a new compensating movement with a reference to the original movement.
6. **No negative stock:** A transaction must not reduce available physical stock below zero.
7. **Auditability:** Important actions record who performed them, when they occurred, and the relevant reason or reference.
8. **Inactive instead of deleted:** Items, users and sites are deactivated rather than physically deleted where historical records depend on them.
9. **Transactional updates:** A business action and its related ledger movements/reservation changes must commit together or roll back together.

## 4. Company-scoped data model

### 4.1 Tenant and access tables

| Table | Purpose | Important fields |
|---|---|---|
| `companies` | A customer organisation using StockRoom | `id`, `name`, `status`, `created_at` |
| `sites` | A pharmacy/store or central warehouse belonging to a company | `id`, `company_id`, `name`, `site_type`, `address`, `is_active` |
| `users` | User login and profile information | `id`, `email`, `password_hash`, `name`, `is_active`, `created_at` |
| `company_memberships` | Connects users to companies and assigns their role | `id`, `company_id`, `user_id`, `role`, `is_active` |

A user can be associated with a company through `company_memberships`. Roles should be checked by the backend for each protected operation. Site-level access restrictions can be added to the membership model if required.

### 4.2 Item and supplier tables

| Table | Purpose | Important fields |
|---|---|---|
| `items` | Product/item master | `id`, `company_id`, `item_code`, `name`, `generic_name`, `barcode`, `schedule`, `base_unit`, `is_active` |
| `suppliers` | Supplier master | `id`, `company_id`, `supplier_code`, `name`, `contact_details`, `is_active` |
| `item_suppliers` | Optional mapping of items to their suppliers | `id`, `company_id`, `item_id`, `supplier_id`, `supplier_item_code` |

Item identifiers and supplier identifiers must be unique within the relevant company where the business rules require uniqueness. Barcode quality issues in the legacy export must be handled during data cleansing; a barcode should not be assumed globally unique until the client confirms the rule.

**Schedule H1 classification:** Do not classify any item as H1 until Dr. Deshpande provides the confirmed list of approximately 40 items. The `schedule` field should support the approved classification once that list is received.

### 4.3 Batch table

| Table | Purpose | Important fields |
|---|---|---|
| `batches` | Batch-level details for an item | `id`, `company_id`, `item_id`, `batch_number`, `expiry_date`, `received_at`, `cost_per_base_unit` |

A batch belongs to one company and one item. Stock movements refer to the batch so that quantity, expiry and cost can be traced.

If an expiry is supplied only as month/year, it must be stored as the last calendar day of that month, as specified in the BRD. The original imported value may also be retained in an import-staging or source-data field for traceability.

## 5. Immutable stock movement ledger

### 5.1 `stock_movements`

The `stock_movements` table is the authoritative history of physical stock changes. It records each posted increase or decrease.

Suggested fields:

| Field | Description |
|---|---|
| `id` | Unique movement identifier |
| `company_id` | Owning company |
| `item_id` | Item affected |
| `site_id` | Site where the physical stock change applies |
| `batch_id` | Batch affected |
| `quantity_delta` | Signed quantity change in the smallest stock unit |
| `movement_type` | Type of movement, such as receipt, issue, transfer, count adjustment, supplier return or reversal |
| `reference_type` | Related business record type |
| `reference_id` | Related receipt, issue, transfer, count or return identifier |
| `reason_code` | Standard reason where applicable |
| `reason_note` | Additional explanation, where required |
| `performed_by` | User who performed/confirmed the action |
| `occurred_at` | Time the movement was posted |
| `reverses_movement_id` | Original movement being corrected, when this is a reversal |
| `created_at` | Record creation timestamp |

`quantity_delta` is positive for stock entering a site and negative for stock leaving a site. All quantities use the smallest stock unit, not pack display quantities.

### 5.2 Stock-on-hand calculation

Stock on hand is calculated from the sum of all posted movements for the same company, item, site and batch:

```sql
SELECT
    company_id,
    item_id,
    site_id,
    batch_id,
    SUM(quantity_delta) AS stock_on_hand
FROM stock_movements
GROUP BY company_id, item_id, site_id, batch_id;
```

The calculation must be scoped to the authenticated company. A cached or aggregated balance may be introduced for performance, but the ledger remains the source of truth and the aggregate must be rebuildable from it.

### 5.3 Immutability and correction rules

- Application roles used by normal business workflows must not update or delete posted movement rows.
- A correction must create a new movement rather than changing historical data.
- A reversal should reference the original movement through `reverses_movement_id` and include an audit reason.
- Ledger rows should be created only when the corresponding business action is confirmed.
- Database permissions and, where appropriate, database triggers should reinforce the application-level immutability rule.

### 5.4 Example

If a site receives 100 units of a batch, the ledger contains `+100`. If 12 units are later issued, it contains `-12`.

The stock on hand is:

`100 - 12 = 88 units`

The original receipt row remains unchanged.

## 6. Available stock and reservations

Physical stock and reserved stock must be kept conceptually separate.

**Available stock = Stock on hand − Active reserved quantity**

For example, if a site physically holds 100 units and 30 units are reserved for a pending supplier return:

- Physical stock on hand: 100
- Reserved quantity: 30
- Available to issue/transfer: 70

A reservation does not itself change physical stock and must not create a stock movement.

### 6.1 `stock_reservations`

Suggested fields:

- `id`
- `company_id`
- `item_id`
- `site_id`
- `batch_id`
- `quantity_reserved`
- `source_type`
- `source_id`
- `status` (active/released/consumed)
- `created_by`
- `created_at`
- `released_at`

The application must check active reservations when issuing or transferring stock. Reservation creation, release and consumption must be performed transactionally to prevent the same units from being allocated twice.

## 7. Main workflow tables

The following tables store the operational details behind ledger entries. Exact fields can be expanded as implementation progresses.

| Table | Purpose | Relationship to ledger |
|---|---|---|
| `receipts` / `receipt_items` | Goods received from suppliers | Confirmed receipt creates positive movements |
| `transfers` / `transfer_items` | Movement of stock between sites | Dispatch reduces source-site stock; receipt increases destination-site stock |
| `issues` / `issue_items` | Stock issued/sold/used by a site | Confirmed issue creates negative movements |
| `stock_counts` / `stock_count_items` | Physical stock-count sessions and counted quantities | Approved differences create adjustment movements |
| `supplier_returns` / `supplier_return_items` | Return requests and returned quantities | Physical return confirmation creates negative movements |

Operational records should retain their status and references even after completion or cancellation, so the history of the workflow remains auditable.

## 8. Transfer handling

Transfers are a two-stage process:

1. **Dispatch:** When the source site dispatches stock, a negative movement is posted at the source site and the quantity is treated as in transit.
2. **Receive:** When the destination site confirms receipt, a positive movement is posted at the destination site for the quantity actually received.

The transfer record must retain dispatched and received quantities. A shortfall greater than 2% requires a note from the Store Manager, as specified in the BRD. The implementation must prevent the same transfer quantity from being dispatched or received more than once.

## 9. Stock count and adjustment controls

A stock count stores the system quantity and the physically counted quantity for each item/batch/site.

The difference is calculated during review. Approval rules from the BRD:

- A difference of up to 1 unit or 0.5% (whichever is larger) may be approved by the Store Manager.
- A larger difference requires Warehouse Manager or Administrator approval.
- A manual adjustment greater than 50 units or Rs. 5,000 in cost requires Administrator approval.

Approved adjustments create new ledger movements. Suggested reason codes are `damaged`, `expired`, `miscount`, `found`, `sample` and `other`. The `other` reason requires a note.

## 10. Supplier return workflow – client confirmed

The client confirmed the following workflow:

1. The Store Manager prepares and submits a supplier return.
2. On submission, the selected quantity is reserved immediately and blocked from issue and transfer.
3. The Warehouse Manager reviews, approves and confirms the return.
4. Partial returns are supported. Accepted quantity and remaining quantity must be tracked separately.
5. Physical stock is reduced only after the physical return is confirmed. This reduction is recorded as a new immutable ledger movement.
6. Supplier credit note number and date are recorded when available for reconciliation.
7. Rejected or cancelled returns release their reservations and retain an audit record.

### 10.1 Suggested supplier-return data

` supplier_returns ` (remove spaces when creating the actual table) may contain:

- `id`, `company_id`, `site_id`, `supplier_id`
- `return_reference`
- `status`
- `created_by`, `submitted_at`
- `reviewed_by`, `reviewed_at`
- `confirmed_by`, `confirmed_at`
- `credit_note_number`, `credit_note_date`
- `cancellation_or_rejection_reason`
- `created_at`, `updated_at`

` supplier_return_items ` may contain:

- `id`, `company_id`, `supplier_return_id`
- `item_id`, `batch_id`
- `requested_quantity`
- `accepted_quantity`
- `remaining_quantity`
- `returned_at` (or a separate return-confirmation record if multiple partial confirmations are needed)

The exact status labels should be agreed during implementation. The workflow must at minimum distinguish draft, submitted/pending, approved, partially returned, completed, rejected and cancelled states as appropriate.

### 10.2 Reservation lifecycle

- Draft: no reservation is required.
- Submitted: reserve the requested quantity.
- Approved: keep the unreturned quantity reserved.
- Partial return: post a negative movement only for the physically returned/accepted quantity; keep the remaining quantity reserved.
- Completed: all accepted return quantities are posted and any remaining reservation is cleared according to the confirmed workflow.
- Rejected/cancelled: release the reservation and record who performed the action and why.

A partial return must not cause the full requested quantity to be deducted from stock. Each physical confirmation posts only the confirmed quantity.

## 11. Schedule H1 register – client confirmed

The client confirmed that Schedule H1 sales require a separate register.

Suggested table: `schedule_h1_register`

| Field | Description |
|---|---|
| `id` | Register entry identifier |
| `company_id` | Owning company |
| `site_id` | Pharmacy/site |
| `patient_name` | Patient name |
| `patient_address` | Patient address |
| `item_id` | Item supplied |
| `batch_id` | Batch supplied |
| `quantity` | Quantity issued in the smallest stock unit |
| `pharmacist_user_id` | Pharmacist responsible for the issue |
| `issue_id` / `issue_reference` | Related issue record/reference |
| `prescription_reference` | Prescription reference |
| `issued_at` | Date and time of issue |
| `created_at` | Register record creation time |

Controls:

- Only an authorised pharmacist may complete a Schedule H issue.
- A prescription reference is required.
- Patient name and address must be recorded.
- Register records must be retained for 3 years, as confirmed by the client.
- The H1 item list is pending from Dr. Deshpande (approximately 40 items). Do not mark items as H1 until the list is received and verified.

The register should be linked to the corresponding issue and stock movement so that the compliance record and physical stock history can be traced together.

## 12. Company data isolation and database constraints

The backend must derive `company_id` from the authenticated user's authorised membership. It must not trust a company ID supplied freely by the client application.

Recommended safeguards:

- Include `company_id` on all tenant-owned business tables.
- Use composite unique constraints where needed, for example `(company_id, id)` and `(company_id, item_code)`.
- Use composite foreign keys or equivalent application/database validation to ensure related records belong to the same company.
- Scope every read, update and delete/deactivation query by `company_id`.
- Return a not-found response when a record from another company is requested, as required by the BRD.
- Consider PostgreSQL Row-Level Security as an additional defence-in-depth measure, subject to the team's connection-pooling and session-context design.
- Add indexes for frequent filters such as `(company_id, item_id, site_id, batch_id)` and foreign-key columns.

## 13. Transactions and consistency

The following operations should run inside database transactions:

- Posting a receipt and its positive stock movements.
- Dispatching or receiving a transfer and posting its movements.
- Confirming an issue and posting its negative movements.
- Approving a count and posting adjustment movements.
- Submitting a supplier return and creating its reservations.
- Confirming a supplier return, posting the confirmed negative movements and updating/releasing reservations.

The service should lock or otherwise safely coordinate the affected stock/reservation rows while validating quantities. This prevents concurrent requests from overselling, over-transferring or reserving the same stock twice.

## 14. Legacy data import considerations

The supplied legacy export contains data-quality cases that must be addressed before production import, including:

- Duplicate or variant item names.
- Blank generic names.
- Missing, repeated or malformed barcodes, including scientific notation.
- Pack-size values stored as free text.
- Inconsistent Schedule values.
- Multiple expiry formats and past expiry dates.
- Negative or decimal stock quantities.
- Zero or blank cost values.
- Supplier naming variations.

The import process should:

1. Load source rows into a staging area before writing production master/stock records.
2. Validate and normalise fields using agreed mapping rules.
3. Produce a row-by-row success/error report.
4. Be idempotent, so rerunning the same import does not duplicate records or opening stock.
5. Preserve source references for traceability.
6. Avoid silently changing negative stock, past-expiry stock or ambiguous item mappings.

Client decisions are required for unresolved legacy cases, particularly negative stock, past-expiry stock, duplicate barcodes and missing/zero cost. These cases should be reported for review rather than guessed during migration.

## 15. Reporting and near-expiry stock

Near-expiry stock should be identified using the configured threshold. The BRD specifies 60 days unless a supplier has a different configured period.

Reports should be calculated from batch-level stock and should account for active reservations where the report is intended to show available stock. Expired or near-expiry quantities must remain traceable by site and batch.

## 16. Open points for review

The following points require confirmation or implementation-level agreement:

1. Final item master rules for duplicate/repeated barcodes and item-code uniqueness.
2. Client-approved treatment of negative stock and past-expiry stock in the legacy import.
3. How missing or zero batch cost values should be handled.
4. Final H1 item list from Dr. Deshpande.
5. Whether supplier return partial confirmations need a separate child table to preserve multiple physical handovers and dates.
6. Final role-to-site permission matrix.
7. Whether PostgreSQL Row-Level Security will be enabled in addition to backend company scoping.
8. Exact status names and permitted transitions for operational workflows.

## 17. Approval and change control

This document is a design proposal for review. The client-confirmed supplier-return rules and Schedule H1 requirements in Sections 10 and 11 are treated as agreed business requirements. Other implementation details and open points remain subject to mentor/team review and client clarification.

Any approved change affecting stock calculations, ledger immutability, company isolation or compliance records should be documented and reviewed before implementation.

---

**End of document**
