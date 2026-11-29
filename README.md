# HB Refund Portal

Azure Static Web App for freelance refund agents (Entra sign-in) that creates refunds in D365 F&O through a custom service. Replaces the per-row logic of the `HBRefundUpload` CSV job.

```
Browser (agent, Entra login)
   -> Azure Static Web App  (src/)          static UI, role check
   -> Managed Functions API (api/)          validates input, stamps agent UPN, gets D365 token (client credentials)
   -> D365 custom service HBRefundPortalService (d365/)
        getSalesOrder / getReasonCodes / submitRefund
```

Agents only enter a sales order number. D365 finds the company with a cross-company lookup over HBUS, HBLL, HBDS, HBFR, HBUK (`HBRefundPortalService::portalCompanies()`), and `submitRefund` resolves it again server-side, so the company is never taken from the browser. If the same SalesId exists in more than one of those companies, the service returns an error.

Agents do not need D365 licences. All D365 writes run as the app registration's D365 user; the agent's UPN is written to `RequestCreatedBy`.

## Refund type behaviour

| Type (UI) | HBRefundType symbol | Lines in UI | D365 behaviour |
|---|---|---|---|
| Full refund | `Full` | disabled | `createRefundOrder(salesTable, Full)` + header fields |
| Shipping only | `Shipping` | disabled | `createRefundOrder(salesTable, Shipping)` + header fields |
| Partial | `Partial` | select SKUs + qty | create refund, then per SKU set RefundQty / RefundAmount (same as CSV job) |

The symbols must match your `HBRefundType` enum. Change them in the `REFUND_TYPES` app setting if they differ.

## 1. D365 (X++)

1. Create the classes in `d365/Classes/` in your model (one AxClass per class in `HBRefundPortalContracts.xpp`).
2. **Fix `getReasonCodes`**: it references a placeholder table `HBRefundReasonCode` (`ReasonCode`, `Description`). Point it at your real reason code table. If it returns nothing, the UI falls back to free-text inputs.
3. Add the `d365/AxService`, `d365/AxServiceGroup`, `d365/AxSecurityPrivilege` objects. Add the privilege to a duty/role, e.g. `HBRefundPortalIntegration`.
4. Build, sync, deploy.
5. In D365: System administration > Setup > **Microsoft Entra applications**: add the API app registration's client ID, mapped to a dedicated service user that has the role above (and access to the required companies).

Test from Postman:
```
POST {D365}/api/services/HBRefundPortalServices/HBRefundPortalService/getSalesOrder
{ "_salesId": "SO-000123" }
```

### Differences from HBRefundUpload (intentional)
- Whole refund runs in one `ttsbegin/ttscommit`, so a qty validation error no longer leaves an orphan refund header.
- Requested SKUs are validated against SalesLine before the refund is created.
- Partial: when a SKU is split over several refund lines, the **remaining** qty is used per line (the CSV job applied the full qty to each line, which could over-refund).
- Partial with several SKUs: `RefundQty` = total qty, `RefundSKU` = comma list of SKUs (truncated to field length).
- Full/Shipping: header `RefundQty` / `RefundSKU` are left as `createRefundOrder` sets them.
- Existing non-cancelled refunds: service returns `requiresConfirmation` and the agent must tick a confirmation box.
- `BatchCodes` is not captured by the portal.

## 2. Roles (maintained in the portal, stored in Azure Table Storage)

| Role | Who | Can |
|---|---|---|
| Viewer | Any user in the tenant (members and B2B guests), no setup | Look up orders |
| Agent | Added on the **User management** tab | Look up + raise refunds |
| Admin | Added on the User management tab | Agent + manage users |
| Break-glass admin | `d365admin@hudabeauty.com` (hard-coded in `api/src/lib/roles.js`) + any emails in the optional `PORTAL_ADMINS` setting | Always Admin, cannot be changed or removed in the portal |

- No user list in D365 and no app roles/groups in Entra.
- Storage: table `PortalUsers` (created automatically) in a storage account; one row per email with role, created/modified by and time.
- Roles are read on every protected call, so changes apply immediately.
- Entra: one login app registration (redirect URI `https://<swa-host>/.auth/login/aad/callback`, ID tokens enabled, client secret), **Assignment required = No**.
- App registration B (D365 API): client secret only, mapped in D365 Microsoft Entra applications.

### Storage account
1. Create a storage account (StorageV2, LRS is fine, region UAE North), in the same resource group. Disable public blob access; minimum TLS 1.2.
2. Access keys > copy **Connection string** into the SWA setting `ROLES_STORAGE_CONNECTION` (ideally as a Key Vault reference).
3. First sign-in as `d365admin@hudabeauty.com`, open **User management**, add your agents and admins.

## 3. Static Web App

Standard plan is required (custom Entra provider).

Build settings: `app_location: src`, `api_location: api`, `output_location: ""`.

In `src/staticwebapp.config.json` replace `<TENANT_ID>`.

Application settings:

| Setting | Value |
|---|---|
| `AAD_CLIENT_ID` / `AAD_CLIENT_SECRET` | App registration A |
| `D365_URL` | e.g. `https://hb-prod.operations.dynamics.com` |
| `D365_TENANT_ID` / `D365_CLIENT_ID` / `D365_CLIENT_SECRET` | App registration B (use Key Vault references) |
| `ROLES_STORAGE_CONNECTION` | Storage account connection string (Key Vault reference) |
| `PORTAL_ADMINS` | optional, extra break-glass admin emails, comma separated |
| `REFUND_TYPES` | optional JSON override, see `api/local.settings.sample.json` |

Every tenant user can view; only Agents and Admins can submit, only Admins can manage users. For guests, `RequestCreatedBy` is their sign-in email (home account).

## Security notes
- Agent identity comes from the SWA-injected `x-ms-client-principal` header, never from the browser payload.
- Lookup APIs require sign-in; `/api/refund` requires Agent/Admin and `/api/admin/*` requires Admin, checked live against the roles table (enforced server-side, not just hidden in the UI). Role changes are logged (`event: portal-role-change`). Inputs are validated: sales ID, refund type, SKU and qty. D365 re-validates qty.
- No customer PII is returned to the browser: only order number, status, currency and line item data.
- D365 errors are logged server-side (App Insights); agents see the D365 infolog message for business errors only.
- Each submission is logged (`event: refund-submit`) with agent, company, order and refund ID.

## Local run
```
npm i -g @azure/static-web-apps-cli azure-functions-core-tools@4
cp api/local.settings.sample.json api/local.settings.json   # fill in values
swa start src --api-location api
```
