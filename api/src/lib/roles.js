'use strict';
// =====================================================================
// Portal roles - maintained in the portal, stored in Azure Table Storage.
//
//   any signed-in tenant user   -> Viewer  (no record needed)
//   Agent                       -> Viewer + raise refunds
//   Admin                       -> Agent  + manage users
//   Break-glass admin(s)        -> always Admin, cannot be changed in the portal
//
// Nothing is stored in D365. Roles are read on every protected call, so a
// change on the User management page applies immediately.
// =====================================================================
const { TableClient } = require('@azure/data-tables');
const { json } = require('./common');

const BREAK_GLASS_ADMINS = ['d365admin@hudabeauty.com'];
const TABLE_NAME = process.env.ROLES_TABLE_NAME || 'PortalUsers';
const PARTITION = 'user';
const ASSIGNABLE_ROLES = ['Agent', 'Admin'];

let tableClient;
let tableReady;

function normaliseEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Break-glass list = hard-coded account + optional extra emails in PORTAL_ADMINS (comma separated). */
function breakGlassAdmins() {
  const extra = (process.env.PORTAL_ADMINS || '').split(',').map(normaliseEmail).filter(Boolean);
  return [...new Set([...BREAK_GLASS_ADMINS, ...extra])];
}

function isBreakGlass(email) {
  return breakGlassAdmins().includes(normaliseEmail(email));
}

async function getTable() {
  if (!tableClient) {
    const conn = process.env.ROLES_STORAGE_CONNECTION;
    if (!conn) throw new Error('Missing app setting ROLES_STORAGE_CONNECTION');
    tableClient = TableClient.fromConnectionString(conn, TABLE_NAME);
  }
  if (!tableReady) {
    tableReady = tableClient.createTable().catch(err => {
      if (err?.statusCode !== 409) { tableReady = null; throw err; } // 409 = already exists
    });
  }
  await tableReady;
  return tableClient;
}

// RowKey cannot contain / \ # ? so the email is URI-encoded.
const rowKeyFor = email => encodeURIComponent(normaliseEmail(email));

async function getStoredUser(email) {
  const table = await getTable();
  try {
    const entity = await table.getEntity(PARTITION, rowKeyFor(email));
    return {
      role: ASSIGNABLE_ROLES.includes(entity.role) ? entity.role : null,
      agentCode: entity.agentCode || ''
    };
  } catch (err) {
    if (err?.statusCode === 404) return { role: null, agentCode: '' };
    throw err;
  }
}

async function getAccess(email) {
  const stored = await getStoredUser(email);
  const role = isBreakGlass(email) ? 'Admin' : (stored.role || 'Viewer');
  return {
    role,
    agentCode: stored.agentCode,          // sent to D365 as RequestCreatedBy (falls back to email)
    isAdmin: role === 'Admin',
    canSubmit: role === 'Admin' || role === 'Agent'
  };
}

async function listUsers() {
  const table = await getTable();
  const users = breakGlassAdmins().map(email => ({ email, role: 'Admin', source: 'Break-glass' }));
  const seen = new Set(users.map(u => u.email));

  for await (const e of table.listEntities({ queryOptions: { filter: `PartitionKey eq '${PARTITION}'` } })) {
    if (seen.has(e.email)) continue;
    users.push({
      email: e.email,
      role: e.role,
      agentCode: e.agentCode || '',
      source: 'Portal',
      modifiedBy: e.modifiedBy || '',
      modifiedDateTime: e.modifiedAt || ''
    });
  }
  return users.sort((a, b) =>
    (a.source === b.source ? 0 : a.source === 'Break-glass' ? -1 : 1) || a.email.localeCompare(b.email));
}

/**
 * role: 'Agent' | 'Admin' | 'None' (None = remove, back to Viewer).
 * agentCode: string to set, '' to clear, null/undefined to keep the existing code.
 */
async function setUserRole(email, role, actor, agentCode = null) {
  const target = normaliseEmail(email);
  if (isBreakGlass(target)) {
    const err = new Error(`${target} is a break-glass admin and cannot be changed here.`);
    err.status = 400;
    throw err;
  }

  const table = await getTable();
  if (role === 'None') {
    try {
      await table.deleteEntity(PARTITION, rowKeyFor(target));
    } catch (err) {
      if (err?.statusCode !== 404) throw err;
    }
    return `${target} is now a Viewer.`;
  }

  let createdAt = new Date().toISOString();
  let createdBy = actor;
  let existingCode = '';
  try {
    const existing = await table.getEntity(PARTITION, rowKeyFor(target));
    createdAt = existing.createdAt || createdAt;
    createdBy = existing.createdBy || createdBy;
    existingCode = existing.agentCode || '';
  } catch (err) {
    if (err?.statusCode !== 404) throw err;
  }

  if (agentCode === null || agentCode === undefined) agentCode = existingCode;

  await table.upsertEntity({
    partitionKey: PARTITION,
    rowKey: rowKeyFor(target),
    email: target,
    role,
    agentCode,
    createdBy,
    createdAt,
    modifiedBy: actor,
    modifiedAt: new Date().toISOString()
  }, 'Replace');

  return `${target} is now ${role === 'Admin' ? 'an Admin' : 'an Agent'}${agentCode ? ` (agent code ${agentCode})` : ''}.`;
}

// ---------- request guards ----------
function principalOf(request) {
  const header = request.headers.get('x-ms-client-principal');
  if (!header) return null;
  try { return JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { return null; }
}

/** Any signed-in user (viewer). */
async function requireUser(request) {
  const principal = principalOf(request);
  if (!principal || !principal.userDetails) {
    return { error: json(401, { message: 'Not signed in.' }) };
  }
  const email = normaliseEmail(principal.userDetails);
  return { principal, email, access: await getAccess(email) };
}

/** Agent or Admin. */
async function requireSubmit(request) {
  const auth = await requireUser(request);
  if (auth.error) return auth;
  if (!auth.access.canSubmit) {
    return { error: json(403, { message: 'You have view-only access. Ask a portal admin for the Agent role to raise requests.' }) };
  }
  return auth;
}

/** Admin only. */
async function requireAdmin(request) {
  const auth = await requireUser(request);
  if (auth.error) return auth;
  if (!auth.access.isAdmin) {
    return { error: json(403, { message: 'Only portal admins can manage users.' }) };
  }
  return auth;
}

module.exports = {
  ASSIGNABLE_ROLES,
  isBreakGlass,
  getAccess,
  listUsers,
  setUserRole,
  requireUser,
  requireSubmit,
  requireAdmin
};
