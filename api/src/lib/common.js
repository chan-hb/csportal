'use strict';
const { ClientSecretCredential } = require('@azure/identity');

const SERVICE_GROUP = '/api/services/HBRefundPortalServices';
const REFUND_SERVICE = 'HBRefundPortalService';

const DEFAULT_REFUND_TYPES = [
  { value: 'Full', label: 'Full refund', mode: 'full' },
  { value: 'Shipping', label: 'Shipping only', mode: 'shipping' },
  { value: 'Partial', label: 'Partial (select lines)', mode: 'partial' }
];

// ---------- configuration ----------
function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing app setting ${name}`);
  return v;
}

function refundTypes() {
  try {
    return process.env.REFUND_TYPES ? JSON.parse(process.env.REFUND_TYPES) : DEFAULT_REFUND_TYPES;
  } catch {
    return DEFAULT_REFUND_TYPES;
  }
}

// ---------- D365 ----------
let credential;
function getCredential() {
  if (!credential) {
    credential = new ClientSecretCredential(env('D365_TENANT_ID'), env('D365_CLIENT_ID'), env('D365_CLIENT_SECRET'));
  }
  return credential;
}

/**
 * Calls a D365 custom service operation.
 * D365 business errors (throw error(...) in X++) are surfaced with their message
 * when passThroughErrors is true; otherwise a generic message is returned.
 */
async function callD365(service, operation, body, context, { passThroughErrors = false } = {}) {
  const baseUrl = env('D365_URL').replace(/\/+$/, '');
  const token = await getCredential().getToken(`${baseUrl}/.default`);

  const res = await fetch(`${baseUrl}${SERVICE_GROUP}/${service}/${operation}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000)
  });

  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }

  if (!res.ok) {
    // Log full detail server-side, return a safe message to the browser
    context.error(`D365 ${service}.${operation} failed ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
    const d365Message = data && typeof data === 'object' ? (data.Message || data.ExceptionMessage) : null;
    const err = new Error(passThroughErrors && d365Message ? cleanText(d365Message, 500) : 'D365 service call failed.');
    err.status = passThroughErrors && d365Message ? 400 : 502;
    throw err;
  }
  return data;
}

// ---------- validation & responses ----------
const SALES_ID_RE = /^[A-Za-z0-9\-_/.]{1,30}$/;
const ITEM_ID_RE = /^[A-Za-z0-9\-_/.]{1,30}$/;
const COMPANY_RE = /^[A-Z0-9]{1,4}$/;
const EMAIL_RE = /^[^\s@<>"']{1,100}@[^\s@<>"']{1,150}\.[^\s@<>"']{2,30}$/;

function cleanText(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
}

function json(status, body) {
  return {
    status,
    jsonBody: body,
    headers: { 'Cache-Control': 'no-store' }
  };
}

function handleError(err, context) {
  context.error(err);
  return json(err.status || 500, { message: err.status ? err.message : 'Unexpected error. Please try again.' });
}

module.exports = {
  REFUND_SERVICE,
  refundTypes,
  callD365,
  EMAIL_RE,
  SALES_ID_RE,
  ITEM_ID_RE,
  COMPANY_RE,
  cleanText,
  json,
  handleError
};
