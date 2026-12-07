'use strict';

(() => {
  const $ = id => document.getElementById(id);

  const state = {
    config: null,
    order: null,          // response of /api/salesorder
    reasonCache: {},      // company -> [{code, description}]
    subReasonCache: {},   // company|reasonCode1 -> [{code, description}]
    busy: false
  };

  // ---------------- helpers ----------------
  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, ok: res.ok, data };
  }

  function show(el, visible = true) { el.classList.toggle('hidden', !visible); }

  function message(text, kind = 'info') {
    const m = $('message');
    m.textContent = text || '';
    m.className = `msg ${kind}`;
    show(m, !!text);
  }

  function el(tag, props = {}, children = []) {
    const e = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else e[k] = v;
    });
    children.forEach(c => e.appendChild(c));
    return e;
  }

  function fmt(n, dp = 2) {
    return Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp });
  }

  function currentType() {
    const checked = document.querySelector('input[name="refundType"]:checked');
    if (!checked) return null;
    return state.config.refundTypes.find(t => t.value === checked.value) || null;
  }

  function setBusy(b) {
    state.busy = b;
    $('searchBtn').disabled = b;
    $('submitBtn').disabled = b;
  }

  // ---------------- init ----------------
  async function init() {
    const r = await api('/api/config');
    if (!r.ok) { show($('app')); message(r.data?.message || 'Could not load configuration.', 'error'); return; }

    state.config = r.data;
    $('agentName').textContent = r.data.agent;
    $('roleBadge').textContent = r.data.role || (r.data.isAdmin ? 'Admin' : r.data.canSubmit ? 'Agent' : 'Viewer');
    window.HBPortal = { config: r.data, el, show };
    if (r.data.isAdmin) document.dispatchEvent(new CustomEvent('hb:admin'));
    document.body.classList.toggle('view-only', !r.data.canSubmit);
    show($('viewOnlyNote'), !r.data.canSubmit);

    const typesBox = $('refundTypes');
    r.data.refundTypes.forEach((t, i) => {
      const input = el('input', { type: 'radio', name: 'refundType', value: t.value, id: `rt_${i}` });
      input.addEventListener('change', applyTypeMode);
      typesBox.appendChild(el('label', { class: 'radio', htmlFor: `rt_${i}` }, [input, document.createTextNode(' ' + t.label)]));
    });

    $('searchForm').addEventListener('submit', onSearch);
    document.addEventListener('change', e => { if (e.target.id === 'reasonCode1') loadSubReasons(); });
    $('submitBtn').addEventListener('click', onSubmit);
    $('selectAll').addEventListener('change', e => {
      document.querySelectorAll('.line-check').forEach(cb => {
        if (!cb.disabled) { cb.checked = e.target.checked; syncRow(cb); }
      });
      updateSummary();
    });

    show($('app'));
    $('salesId').focus();
  }

  // ---------------- search ----------------
  async function onSearch(e) {
    e.preventDefault();
    if (state.busy) return;

    const salesId = $('salesId').value.trim();
    if (!salesId) return;

    message('');
    show($('orderPanel'), false);
    setBusy(true);
    try {
      const order = await api(`/api/salesorder?salesId=${encodeURIComponent(salesId)}`);
      if (!order.ok) { message(order.data?.message || 'Sales order lookup failed.', 'error'); return; }
      state.order = order.data;
      await loadReasonCodes(state.order.company); // company identified by D365
      renderOrder();
    } finally {
      setBusy(false);
    }
  }

  async function loadReasonCodes(company) {
    if (!state.reasonCache[company]) {
      const r = await api(`/api/reasoncodes?company=${encodeURIComponent(company)}`);
      state.reasonCache[company] = r.ok && Array.isArray(r.data) ? r.data : [];
    }
    fillReasonSelect('reasonCode1', state.reasonCache[company]);
    resetSubReasons('Select reason code 1 first');
  }

  // ---- Reason code 2: LTSubReasonCodeTable, filtered by reason code 1 ----
  function resetSubReasons(placeholder) {
    const sel = $('reasonCode2');
    sel.replaceChildren(el('option', { value: '', text: placeholder }));
    sel.disabled = true;
  }

  async function loadSubReasons() {
    const rc1 = ($('reasonCode1').value || '').trim();
    if (!state.order || !rc1) { resetSubReasons('Select reason code 1 first'); return; }

    const key = `${state.order.company}|${rc1}`;
    resetSubReasons('Loading...');
    if (!state.subReasonCache[key]) {
      const r = await api(`/api/subreasoncodes?company=${encodeURIComponent(state.order.company)}&reasonCode1=${encodeURIComponent(rc1)}`);
      if (!r.ok) { resetSubReasons(`Could not load reason code 2 (${r.data?.message || 'HTTP ' + r.status})`); return; }
      state.subReasonCache[key] = Array.isArray(r.data) ? r.data : [];
    }
    if (($('reasonCode1').value || '').trim() !== rc1) return; // selection changed while loading

    const codes = state.subReasonCache[key];
    const sel = $('reasonCode2');
    sel.replaceChildren(el('option', { value: '', text: codes.length ? '-- select --' : 'No sub reasons for this code' }));
    codes.forEach(c => sel.appendChild(el('option', { value: c.code, text: c.description ? `${c.code} - ${c.description}` : c.code })));
    sel.disabled = codes.length === 0;
  }

  // Falls back to a free-text input if reason codes cannot be loaded
  function fillReasonSelect(id, codes) {
    let current = $(id);
    if (codes.length === 0) {
      if (current.tagName !== 'INPUT') {
        const input = el('input', { id, type: 'text', maxLength: 255 });
        current.replaceWith(input);
      }
      return;
    }
    if (current.tagName !== 'SELECT') {
      const sel = el('select', { id });
      current.replaceWith(sel);
      current = sel;
    }
    current.replaceChildren(el('option', { value: '', text: '-- select --' }));
    codes.forEach(c => current.appendChild(el('option', { value: c.code, text: c.description ? `${c.code} - ${c.description}` : c.code })));
  }

  // ---------------- render ----------------
  function renderOrder() {
    const o = state.order;
    $('orderTitle').textContent = `Sales order ${o.salesId}`;
    $('orderMeta').textContent = `${o.company} · ${o.salesStatus}`;

    renderCustomerHistory(o);

    const existing = o.existingRefundIds || [];
    $('existingIds').textContent = existing.join(', ');
    $('confirmExisting').checked = false;
    show($('existingWarn'), existing.length > 0);

    const body = $('linesBody');
    body.replaceChildren();
    (o.lines || []).forEach((l, idx) => {
      const cb = el('input', { type: 'checkbox', class: 'line-check' });
      cb.dataset.idx = idx;
      cb.addEventListener('change', () => { syncRow(cb); updateSummary(); });

      const qty = el('input', { type: 'number', class: 'qty', min: '0', step: 'any', max: String(l.salesQty), value: String(l.salesQty), disabled: true });
      qty.dataset.idx = idx;
      qty.addEventListener('input', updateSummary);

      body.appendChild(el('tr', {}, [
        el('td', { class: 'c edit-only' }, [cb]),
        el('td', { text: l.itemId }),
        el('td', { text: l.itemName || '' }),
        el('td', { class: 'r', text: fmt(l.salesQty, 0) }),
        el('td', { class: 'r edit-only' }, [qty])
      ]));
    });

    // reset form
    document.querySelectorAll('input[name="refundType"]').forEach(r => { r.checked = false; });
    ['reasonFreeText', 'csRemarks', 'appeasementSku'].forEach(id => { $(id).value = ''; });
    $('physicalReturn').checked = false;
    $('reasonCode1').value = '';
    resetSubReasons('Select reason code 1 first');
    $('selectAll').checked = false;

    applyTypeMode();
    show($('orderPanel'));
  }

  // Refunds for the same customer in the last 12 months (from D365)
  function renderCustomerHistory(o) {
    const count = Number(o.customerRefundCount || 0);
    const recent = Array.isArray(o.customerRecentRefunds) ? o.customerRecentRefunds : [];
    const box = $('customerHistory');

    box.classList.toggle('has-refunds', count > 0);
    $('historyTitle').textContent = count === 0
      ? 'No refunds for this customer in the last 12 months.'
      : `This customer has ${count} refund${count === 1 ? '' : 's'} in the last 12 months` +
        (count > recent.length ? ` (latest ${recent.length} shown).` : '.');

    const body = $('historyBody');
    body.replaceChildren();
    recent.forEach(r => body.appendChild(el('tr', {}, [
      el('td', { text: r.refundId }),
      el('td', { text: r.salesId }),
      el('td', { text: r.createdDate || '' }),
      el('td', { text: r.refundType || '' }),
      el('td', { text: [r.reasonCode1, r.reasonCode2].filter(Boolean).join(' / ') }),
      el('td', { text: r.refundStatus || '' })
    ])));
    show($('historyTable'), recent.length > 0);
    show(box, true);
  }

  function syncRow(cb) {
    const qty = document.querySelector(`.qty[data-idx="${cb.dataset.idx}"]`);
    const partial = currentType()?.mode === 'partial';
    qty.disabled = !(partial && cb.checked);
    cb.closest('tr').classList.toggle('selected', partial && cb.checked);
  }

  // Full / Shipping => lines locked; Partial => line selection enabled
  function applyTypeMode() {
    const type = currentType();
    const partial = type?.mode === 'partial';

    document.querySelectorAll('.line-check').forEach(cb => {
      cb.disabled = !partial;
      if (!partial) cb.checked = false;
      syncRow(cb);
    });
    $('selectAll').disabled = !partial;
    if (!partial) $('selectAll').checked = false;
    $('linesTable').classList.toggle('locked', !partial);

    const hints = {
      full: 'Full refund: the whole order is refunded. Line selection is disabled.',
      shipping: 'Shipping only refund: only shipping charges are refunded. Line selection is disabled.',
      partial: 'Partial refund: tick the lines to refund and adjust the refund qty if needed.'
    };
    $('linesHint').textContent = type ? hints[type.mode] || '' : 'Choose a refund type.';
    updateSummary();
  }

  function selectedLines() {
    const lines = [];
    document.querySelectorAll('.line-check:checked').forEach(cb => {
      const l = state.order.lines[Number(cb.dataset.idx)];
      const qty = Number(document.querySelector(`.qty[data-idx="${cb.dataset.idx}"]`).value);
      lines.push({ itemId: l.itemId, qty, salesQty: l.salesQty });
    });
    return lines;
  }

  function updateSummary() {
    const type = currentType();
    if (!state.order || !type) { $('summary').textContent = ''; return; }
    if (type.mode !== 'partial') { $('summary').textContent = type.label; return; }

    const lines = selectedLines();
    const units = lines.reduce((s, l) => s + (l.qty || 0), 0);
    $('summary').textContent = lines.length
      ? `${lines.length} line(s) · ${fmt(units, 0)} unit(s) to refund`
      : 'No lines selected';
  }

  // ---------------- submit ----------------
  function validate(type) {
    if (!type) return 'Choose a refund type.';
    if (!$('reasonCode1').value.trim()) return 'Reason code 1 is mandatory.';
    const rc2 = $('reasonCode2');
    if (rc2.disabled && rc2.options[0]?.text === 'Loading...') return 'Please wait for reason code 2 to load.';
    if (!rc2.disabled && !rc2.value) return 'Reason code 2 is mandatory.';
    if (rc2.disabled && /Could not load/.test(rc2.options[0]?.text || '')) return 'Reason code 2 could not be loaded. Please retry reason code 1.';
    if (state.order.existingRefundIds?.length && !$('confirmExisting').checked) {
      return 'Please confirm you have checked the existing refund(s) on this order.';
    }
    if (type.mode === 'partial') {
      const lines = selectedLines();
      if (!lines.length) return 'Select at least one line for a partial refund.';
      for (const l of lines) {
        if (!(l.qty > 0)) return `Refund qty for ${l.itemId} must be greater than zero.`;
        if (l.qty > l.salesQty) return `Refund qty for ${l.itemId} cannot exceed the sales qty (${l.salesQty}).`;
      }
    }
    return null;
  }

  async function onSubmit() {
    if (state.busy || !state.order || !state.config.canSubmit) return;
    const type = currentType();
    const err = validate(type);
    if (err) { message(err, 'error'); return; }

    const payload = {
      salesId: state.order.salesId,
      refundType: type.value,
      reasonCode1: $('reasonCode1').value,
      reasonCode2: $('reasonCode2').value,
      reasonFreeText: $('reasonFreeText').value,
      csRemarks: $('csRemarks').value,
      appeasementSku: $('appeasementSku').value,
      confirmExisting: $('confirmExisting').checked,
      physicalReturn: $('physicalReturn').checked,
      lines: type.mode === 'partial' ? selectedLines().map(l => ({ itemId: l.itemId, qty: l.qty })) : []
    };

    setBusy(true);
    message('Submitting refund to D365...', 'info');
    try {
      const r = await api('/api/refund', { method: 'POST', body: JSON.stringify(payload) });

      if (r.status === 409 && r.data?.requiresConfirmation) {
        state.order.existingRefundIds = r.data.existingRefundIds || [];
        $('existingIds').textContent = state.order.existingRefundIds.join(', ');
        show($('existingWarn'));
        message(r.data.message, 'warn');
        return;
      }
      if (r.status === 403) {
        message(r.data?.message || 'You do not have permission to raise refunds.', 'error');
        return;
      }
      if (!r.ok || !r.data?.success) {
        message(r.data?.message || 'Refund could not be created.', 'error');
        return;
      }

      message(r.data.message || `Refund ${r.data.refundId} created.`, 'success');
      show($('orderPanel'), false);
      state.order = null;
      $('salesId').value = '';
      $('salesId').focus();
    } finally {
      setBusy(false);
    }
  }

  init().catch(e => { show($('app')); message('Failed to start the portal. ' + e.message, 'error'); });
})();
