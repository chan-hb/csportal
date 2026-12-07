'use strict';
const { app } = require('@azure/functions');
const {
  REFUND_SERVICE, refundTypes, callD365,
  SALES_ID_RE, ITEM_ID_RE, COMPANY_RE, EMAIL_RE, cleanText, json, handleError
} = require('../lib/common');
const {
  ASSIGNABLE_ROLES, listUsers, setUserRole, requireUser, requireSubmit, requireAdmin
} = require('../lib/roles');

// =====================================================================
// Access model (roles maintained in the portal, stored in Azure Table Storage):
//   any signed-in tenant user  -> Viewer  (look up orders)
//   Agent                      -> Viewer + raise refunds
//   Admin                      -> Agent  + manage users
//   d365admin@hudabeauty.com   -> break-glass Admin, always
// Roles are read on every protected call, so changes apply immediately.
// =====================================================================

// ---------------------------------------------------------------------
// UI configuration + the caller's access
// ---------------------------------------------------------------------
app.http('config', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'config',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireUser(request);
      if (auth.error) return auth.error;
      return json(200, {
        agent: auth.principal.userDetails,
        role: auth.access.role,
        canSubmit: auth.access.canSubmit,
        isAdmin: auth.access.isAdmin,
        refundTypes: refundTypes()
      });
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});

// ---------------------------------------------------------------------
// Sales order lookup (viewers allowed) - D365 resolves the company
// GET /api/salesorder?salesId=SO-0001
// ---------------------------------------------------------------------
app.http('salesorder', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'salesorder',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireUser(request);
      if (auth.error) return auth.error;
      const salesId = (request.query.get('salesId') || '').trim();
      if (!SALES_ID_RE.test(salesId)) return json(400, { message: 'Invalid sales order number.' });

      const data = await callD365(REFUND_SERVICE, 'getSalesOrder', { _salesId: salesId }, context);
      if (!data || !data.found) return json(404, { message: `Sales order ${salesId} not found.` });
      data.company = String(data.company || '').toUpperCase();

      // Prices are not shown in the portal: strip them before they reach the browser
      data.lines = (data.lines || []).map(({ lineNum, itemId, itemName, salesQty }) => ({ lineNum, itemId, itemName, salesQty }));
      delete data.currencyCode;

      return json(200, data);
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});

// ---------------------------------------------------------------------
// Reason codes for the company D365 returned with the order
// GET /api/reasoncodes?company=HBUS   (D365 validates the company)
// ---------------------------------------------------------------------
app.http('reasoncodes', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'reasoncodes',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireUser(request);
      if (auth.error) return auth.error;
      const company = (request.query.get('company') || '').toUpperCase();
      if (!COMPANY_RE.test(company)) return json(400, { message: 'Invalid company.' });

      const data = await callD365(REFUND_SERVICE, 'getReasonCodes', { _company: company }, context);
      return json(200, Array.isArray(data) ? data : []);
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});

// ---------------------------------------------------------------------
// Reason code 2 (LTSubReasonCodeTable), filtered by reason code 1
// GET /api/subreasoncodes?company=HBUS&reasonCode1=DMG
// ---------------------------------------------------------------------
const REASON_RE = /^[^<>"'`\u0000-\u001F]{1,255}$/;   // any printable code

app.http('subreasoncodes', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'subreasoncodes',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireUser(request);
      if (auth.error) return auth.error;

      const company = (request.query.get('company') || '').toUpperCase();
      const reasonCode1 = (request.query.get('reasonCode1') || '').trim();
      if (!COMPANY_RE.test(company)) return json(400, { message: 'Invalid company.' });
      if (!REASON_RE.test(reasonCode1)) return json(400, { message: 'Invalid reason code 1.' });

      const data = await callD365(REFUND_SERVICE, 'getSubReasonCodes', { _company: company, _reasonCode1: reasonCode1 }, context);
      return json(200, Array.isArray(data) ? data : []);
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});

// ---------------------------------------------------------------------
// Submit refund (agent or admin only)
// POST /api/refund
// ---------------------------------------------------------------------
app.http('refund', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'refund',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireSubmit(request);
      if (auth.error) return auth.error;

      let body;
      try { body = await request.json(); } catch { return json(400, { message: 'Invalid request body.' }); }

      const salesId = String(body.salesId || '').trim();
      const type = refundTypes().find(t => t.value === body.refundType);

      if (!SALES_ID_RE.test(salesId)) return json(400, { message: 'Invalid sales order number.' });
      if (!type) return json(400, { message: 'Invalid refund type.' });
      if (!String(body.reasonCode1 || '').trim()) return json(400, { message: 'Reason code 1 is mandatory.' });

      const lines = [];
      if (type.mode === 'partial') {
        if (!Array.isArray(body.lines) || body.lines.length === 0 || body.lines.length > 200) {
          return json(400, { message: 'Select at least one line for a partial refund.' });
        }
        for (const l of body.lines) {
          const itemId = String(l.itemId || '').trim();
          const qty = Number(l.qty);
          if (!ITEM_ID_RE.test(itemId) || !Number.isFinite(qty) || qty <= 0) {
            return json(400, { message: 'Each selected line needs a valid item and a qty greater than zero.' });
          }
          lines.push({ itemId, qty });
        }
      }

      const d365Request = {
        salesId,
        refundType: type.value,
        // Agent code from User management (falls back to the sign-in email). Never taken from the browser.
        requestCreatedBy: cleanText(auth.access.agentCode || auth.principal.userDetails, 60),
        reasonCode1: cleanText(body.reasonCode1, 255),   // no short cut-off: D365 validates the value
        reasonCode2: cleanText(body.reasonCode2, 255),
        reasonFreeText: cleanText(body.reasonFreeText, 1000),
        csRemarks: cleanText(body.csRemarks, 1000),
        appeasementSku: cleanText(body.appeasementSku, 30),
        confirmExisting: body.confirmExisting === true,
        physicalReturn: body.physicalReturn === true,
        lines
      };

      const result = await callD365(REFUND_SERVICE, 'submitRefund', { _request: d365Request }, context);

      context.log(JSON.stringify({
        event: 'refund-submit',
        user: auth.email,
        agentCode: auth.access.agentCode || null,
        role: auth.access.role,
        company: result?.company || null,
        salesId,
        refundType: type.value,
        physicalReturn: d365Request.physicalReturn,
        success: !!result?.success,
        refundId: result?.refundId || null
      }));

      if (result?.success) return json(200, result);
      if (result?.requiresConfirmation) return json(409, result);
      return json(422, result || { message: 'Refund could not be created.' });
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});

// ---------------------------------------------------------------------
// Admin: user management - ONE function for GET and POST on the same route
// (two functions sharing a route can leave one of them unreachable).
// Route is 'manage/...' because Azure Functions reserves routes starting with 'admin'.
//   GET  /api/manage/users                         -> list users with a role (+ break-glass)
//   POST /api/manage/users  { email, role, agentCode } -> role: "Agent" | "Admin" | "None"
// ---------------------------------------------------------------------
app.http('manageUsers', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'manage/users',
  handler: async (request, context) => {
    let auth;
    try {
      auth = await requireAdmin(request);
      if (auth.error) return auth.error;

      if (request.method === 'GET') {
        return json(200, await listUsers());
      }

      let body;
      try { body = await request.json(); } catch { return json(400, { message: 'Invalid request body.' }); }

      const email = String(body.email || '').trim().toLowerCase();
      const role = [...ASSIGNABLE_ROLES, 'None'].find(r => r === body.role);
      // undefined = keep the current agent code (e.g. role change from the table)
      const agentCode = body.agentCode === undefined ? null : cleanText(body.agentCode, 30);

      if (!EMAIL_RE.test(email)) return json(400, { message: 'Enter a valid email address.' });
      if (!role) return json(400, { message: 'Invalid role.' });
      if (agentCode && !/^[^<>"'`]{1,30}$/.test(agentCode)) return json(400, { message: 'Invalid agent code.' });

      const message = await setUserRole(email, role, auth.email, agentCode);

      context.log(JSON.stringify({ event: 'portal-role-change', by: auth.email, user: email, role, agentCode }));

      return json(200, { message });
    } catch (err) {
      return handleError(err, context, auth?.access?.isAdmin);
    }
  }
});
