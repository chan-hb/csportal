'use strict';

// Admin-only "User roles" screen. Activated by app.js when the signed-in user is a portal admin.
// The server re-checks admin rights on every call; hiding the tab is only a convenience.
(() => {
  const $ = id => document.getElementById(id);
  let loaded = false;
  let busy = false;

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

  function message(text, kind = 'info') {
    const m = $('userMessage');
    m.textContent = text || '';
    m.className = `msg ${kind}`;
    m.classList.toggle('hidden', !text);
  }

  function switchTab(id) {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === id));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('hidden', v.id !== id));
    if (id === 'usersView' && !loaded) loadUsers();
  }

  async function loadUsers() {
    const { el } = window.HBPortal;
    const body = $('usersBody');
    body.replaceChildren(el('tr', {}, [el('td', { class: 'muted', text: 'Loading...', colSpan: 6 })]));

    const r = await api('/api/manage/users');
    if (!r.ok) {
      body.replaceChildren();
      message(r.data?.message || `Could not load users (HTTP ${r.status}).`, 'error');
      return;
    }
    loaded = true;
    render(Array.isArray(r.data) ? r.data : []);
  }

  function render(users) {
    const { el, config } = window.HBPortal;
    const me = String(config.agent || '').toLowerCase();
    const body = $('usersBody');
    body.replaceChildren();

    if (!users.length) {
      body.appendChild(el('tr', {}, [el('td', { class: 'muted', text: 'No users with roles yet.', colSpan: 6 })]));
      return;
    }

    users.forEach(u => {
      const isFixed = u.source === 'Break-glass';
      let roleCell;
      let actionCell;

      if (isFixed) {
        roleCell = el('td', { text: u.role });
        actionCell = el('td', { class: 'r muted small', text: 'Always admin' });
      } else {
        const sel = el('select', {}, ['Agent', 'Admin'].map(v => el('option', { value: v, text: v, selected: v === u.role })));
        sel.addEventListener('change', () => setRole(u.email, sel.value, u.email === me));   // keeps agent code
        roleCell = el('td', {}, [sel]);

        const edit = el('button', { type: 'button', class: 'btn small', text: 'Edit' });
        edit.addEventListener('click', () => {
          $('userEmail').value = u.email;
          $('userAgentCode').value = u.agentCode || '';
          $('userRole').value = u.role;
          $('userAgentCode').focus();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        });
        const remove = el('button', { type: 'button', class: 'btn small danger', text: 'Remove' });
        remove.addEventListener('click', () => setRole(u.email, 'None', u.email === me));
        actionCell = el('td', { class: 'r actions-cell' }, [edit, remove]);
      }

      const changed = u.modifiedDateTime ? `${new Date(u.modifiedDateTime).toLocaleString()}${u.modifiedBy ? ' by ' + u.modifiedBy : ''}` : '';

      body.appendChild(el('tr', {}, [
        el('td', { text: u.email }),
        el('td', { text: u.agentCode || '' }),
        roleCell,
        el('td', {}, [el('span', { class: `pill ${isFixed ? 'd365' : ''}`, text: isFixed ? 'Break-glass' : 'Portal' })]),
        el('td', { class: 'muted small', text: changed }),
        actionCell
      ]));
    });
  }

  async function setRole(email, role, isSelf, agentCode) {
    if (busy) return;
    if (isSelf && role !== 'Admin' &&
        !window.confirm('You are changing your own role and will lose admin access. Continue?')) {
      loadUsers();
      return;
    }

    busy = true;
    $('userSaveBtn').disabled = true;
    message('Saving...', 'info');
    try {
      const payload = { email, role };
      if (agentCode !== undefined) payload.agentCode = agentCode;   // omitted = keep current code
      const r = await api('/api/manage/users', { method: 'POST', body: JSON.stringify(payload) });
      if (!r.ok) {
        message(r.data?.message || `Could not update the role (HTTP ${r.status}).`, 'error');
      } else {
        message(r.data?.message || 'Saved.', 'success');
      }
      await loadUsers();
    } finally {
      busy = false;
      $('userSaveBtn').disabled = false;
    }
  }

  document.addEventListener('hb:admin', () => {
    $('tabs').classList.remove('hidden');
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    $('userForm').addEventListener('submit', e => {
      e.preventDefault();
      const email = $('userEmail').value.trim().toLowerCase();
      if (!email) return;
      setRole(email, $('userRole').value, false, $('userAgentCode').value.trim())
        .then(() => { $('userEmail').value = ''; $('userAgentCode').value = ''; });
    });
  });
})();
