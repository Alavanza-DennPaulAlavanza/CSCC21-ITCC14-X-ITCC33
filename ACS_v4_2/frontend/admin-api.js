




'use strict';

(() => {
  const API_BASE = window.ACS_API_BASE || 'http://localhost:3000';
  const TOKEN_KEY = 'acs_access_token';
  const REFRESH_KEY = 'acs_refresh_token';
  const USER_KEY = 'acs_user';

  const state = {
    user: null,
    staff: [],
    auditPage: 1,
    auditLimit: 25,
    auditTotal: 0,
    loaded: new Set()
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
  const money = value => Number(value || 0).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });
  const shortId = value => String(value || '').slice(0, 8).toUpperCase();
  const token = () => localStorage.getItem(TOKEN_KEY) || '';

  function showMessage(text, kind = '') {
    const node = $('#admin-message');
    if (!node) return;
    node.textContent = text;
    node.className = `staff-message show ${kind}`;
    clearTimeout(showMessage.timer);
    showMessage.timer = setTimeout(() => { node.className = 'staff-message'; }, 6000);
  }

  let refreshInFlight = null;
  async function refreshAccessToken() {
    if (refreshInFlight) return refreshInFlight;
    const refreshToken = localStorage.getItem(REFRESH_KEY);
    if (!refreshToken) return false;

    refreshInFlight = (async () => {
      try {
        const response = await fetch(`${API_BASE}/api/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.access_token) return false;
        localStorage.setItem(TOKEN_KEY, payload.access_token);
        if (payload.refresh_token) localStorage.setItem(REFRESH_KEY, payload.refresh_token);
        return true;
      } catch (_) {
        return false;
      } finally {
        refreshInFlight = null;
      }
    })();

    return refreshInFlight;
  }

  function clearLocalAuth() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(REFRESH_KEY);
    localStorage.removeItem(USER_KEY);
  }

  async function api(path, options = {}, allowRefresh = true) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (token()) headers.Authorization = `Bearer ${token()}`;

    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, { ...options, headers });
    } catch (_) {
      throw new Error(`Cannot reach ${API_BASE}. Make sure the backend server is running.`);
    }

    if (response.status === 401 && allowRefresh && await refreshAccessToken()) {
      return api(path, options, false);
    }

    const payload = await response.json().catch(() => ({}));
    if (response.status === 401) {
      clearLocalAuth();
      window.location.href = './index.html';
      throw new Error('Your session expired. Please sign in again.');
    }

    if (!response.ok || payload.success === false) {
      throw new Error(payload.message || `Request failed (${response.status}).`);
    }
    return payload;
  }

  // 1. Session Verification & Logout
  async function verifyAdminSession() {
    if (!token()) {
      window.location.href = './index.html';
      return false;
    }

    try {
      const sessionRes = await api('/api/auth/session');
      const user = sessionRes.user || sessionRes.data?.user || JSON.parse(localStorage.getItem(USER_KEY) || 'null');
      if (!user || user.role !== 'admin') {
        alert('Administrator access is required for this page.');
        window.location.href = user?.role === 'staff' ? './staff-dashboard.html' : './index.html';
        return false;
      }
      state.user = user;
      localStorage.setItem(USER_KEY, JSON.stringify(user));

      const nameEl = $('#admin-user-name');
      const roleEl = $('#admin-user-role');
      if (nameEl) nameEl.textContent = user.full_name || 'Admin Manager';
      if (roleEl) roleEl.textContent = 'System Administrator';
      return true;
    } catch (err) {
      showMessage(err.message, 'error');
      return false;
    }
  }

  async function handleLogout() {
    try {
      await api('/api/auth/logout', { method: 'POST' }, false);
    } catch (_) {
      // Proceed with local sign-out even if token was already expired
    } finally {
      clearLocalAuth();
      openModal('logout-modal');
    }
  }

  // 2. Executive Analytics (Overview, Revenue, Services)
  async function loadAnalytics(force = false) {
    if (state.loaded.has('analytics') && !force) return;

    try {
      const [overviewRes, revenueRes, servicesRes] = await Promise.all([
        api('/api/analytics/overview'),
        api('/api/analytics/revenue'),
        api('/api/analytics/services')
      ]);

      const overview = overviewRes.data || {};
      $('#kpi-monthly-revenue').textContent = money(overview.monthly_revenue || 0);
      $('#kpi-active-orders').textContent = Number(overview.active_orders || 0);
      $('#kpi-total-clients').textContent = Number(overview.total_customers || 0);
      $('#kpi-completed-orders').textContent = Number(overview.completed_orders || 0);

      // Render Monthly Revenue Trend Bars
      const revenueList = revenueRes.data || [];
      const barsContainer = $('#revenue-bars-container');
      if (barsContainer) {
        if (!revenueList.length) {
          barsContainer.innerHTML = '<p class="small-muted">No verified revenue records yet.</p>';
        } else {
          const maxRev = Math.max(...revenueList.map(r => Number(r.revenue || 0)), 1);
          const fills = ['cyan-fill', 'blue-fill', 'purple-fill'];
          barsContainer.innerHTML = revenueList.slice(-6).map((item, idx) => {
            const pct = Math.min(100, Math.round((Number(item.revenue || 0) / maxRev) * 100));
            return `
              <div class="revenue-bar-item">
                <div class="bar-label">
                  <span><i class="fa-solid fa-calendar text-cyan"></i> ${esc(item.month)}</span>
                  <strong>${money(item.revenue)}</strong>
                </div>
                <div class="bar-track"><div class="bar-fill ${fills[idx % fills.length]}" style="width: ${pct}%;"></div></div>
              </div>
            `;
          }).join('');
        }
      }

      // Render Service Performance Breakdown
      const servicesList = servicesRes.data || [];
      const sourcesList = servicesRes.transaction_sources || [];
      const breakdownEl = $('#service-breakdown-list');
      if (breakdownEl) {
        const serviceItems = servicesList.map(s =>
          `<li><span>${esc(s.service || 'Other')} Orders:</span> <strong>${Number(s.total_orders || 0)}</strong></li>`
        );
        const sourceItems = sourcesList.map(src =>
          `<li><span>Source (${esc(src.source)}):</span> <strong>${Number(src.total || 0)}</strong></li>`
        );
        const stockItems = [
          `<li><span>Low Stock Items:</span> <strong>${Number(overview.low_stock_items || 0)}</strong></li>`,
          `<li><span>Out of Stock Items:</span> <strong>${Number(overview.out_of_stock_items || 0)}</strong></li>`
        ];
        breakdownEl.innerHTML = [...serviceItems, ...sourceItems, ...stockItems].join('') || '<li>No service data available.</li>';
      }

      state.loaded.add('analytics');
    } catch (err) {
      showMessage(err.message, 'error');
    }
  }

  // 3. Staff Management (View, Create, Edit, Activate/Deactivate)
  async function loadStaff(force = false) {
    if (state.loaded.has('staff-mgmt') && !force) return;
    const tbody = $('#staff-table-body');
    if (tbody) tbody.innerHTML = '<tr><td colspan="6">Loading staff accounts…</td></tr>';

    try {
      let res;
      try {
        res = await api('/api/users?role=staff');
      } catch (_) {
        res = await api('/api/users/staff');
      }
      state.staff = res.data || [];
      renderStaffTable();
      state.loaded.add('staff-mgmt');
    } catch (err) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="6">${esc(err.message)}</td></tr>`;
    }
  }

  function renderStaffTable() {
    const tbody = $('#staff-table-body');
    if (!tbody) return;

    if (!state.staff.length) {
      tbody.innerHTML = '<tr><td colspan="6">No staff accounts found. Click "Add Staff Account" to invite one.</td></tr>';
      return;
    }

    tbody.innerHTML = state.staff.map(member => {
      const isActive = member.is_active !== false;
      return `
        <tr>
          <td><strong>${esc(shortId(member.id))}</strong></td>
          <td>${esc(member.full_name || '—')}</td>
          <td>${esc(member.email || '—')}</td>
          <td>
            ${esc(member.phone || 'No phone')}<br>
            <span class="status-badge in-progress">${esc(member.role || 'staff')}</span>
          </td>
          <td>
            <span class="status-badge ${isActive ? 'ready' : 'cancelled'}">
              ${isActive ? 'Active' : 'Deactivated'}
            </span>
          </td>
          <td>
            <div style="display:flex; gap:0.4rem;">
              <button type="button" class="action-btn secondary sm edit-staff-btn" data-id="${esc(member.id)}">
                Edit
              </button>
              <button type="button" class="action-btn ${isActive ? 'secondary' : 'primary'} sm toggle-staff-btn"
                data-id="${esc(member.id)}" data-active="${isActive ? 'true' : 'false'}">
                ${isActive ? 'Deactivate' : 'Activate'}
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  async function handleCreateStaff(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submitBtn = form.querySelector('[type="submit"]');
    const formData = new FormData(form);

    const payload = {
      full_name: String(formData.get('full_name') || '').trim(),
      email: String(formData.get('email') || '').trim().toLowerCase(),
      phone: String(formData.get('phone') || '').trim() || null
    };

    if (submitBtn) submitBtn.disabled = true;
    try {
      await api('/api/users/staff', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      form.reset();
      closeModal('new-staff-modal');
      showMessage(`Staff invitation sent to ${payload.email}.`, 'success');
      await loadStaff(true);
    } catch (err) {
      showMessage(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  function openEditStaffModal(staffId) {
    const member = state.staff.find(s => s.id === staffId);
    if (!member) return;
    $('#edit-staff-id').value = member.id;
    $('#edit-staff-email').value = member.email || '';
    $('#edit-staff-name').value = member.full_name || '';
    $('#edit-staff-phone').value = member.phone || '';
    openModal('edit-staff-modal');
  }

  async function handleUpdateStaff(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submitBtn = form.querySelector('[type="submit"]');
    const id = $('#edit-staff-id').value;
    const payload = {
      full_name: $('#edit-staff-name').value.trim(),
      phone: $('#edit-staff-phone').value.trim() || null
    };

    if (submitBtn) submitBtn.disabled = true;
    try {
      await api(`/api/users/staff/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      closeModal('edit-staff-modal');
      showMessage('Staff account updated successfully.', 'success');
      await loadStaff(true);
    } catch (err) {
      showMessage(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  async function handleToggleStaffStatus(staffId, currentlyActive) {
    const actionLabel = currentlyActive ? 'deactivate' : 'activate';
    if (!confirm(`Are you sure you want to ${actionLabel} this staff account?`)) return;

    try {
      await api(`/api/users/${encodeURIComponent(staffId)}`, {
        method: 'PUT',
        body: JSON.stringify({ is_active: !currentlyActive })
      });
      showMessage(`Staff account ${currentlyActive ? 'deactivated' : 'activated'}.`, 'success');
      await loadStaff(true);
    } catch (err) {
      showMessage(err.message, 'error');
    }
  }

  // 4. System Audit Logs
  async function loadAuditLogs(page = 1) {
    const tbody = $('#audit-logs-table-body');
    if (tbody) tbody.innerHTML = '<tr><td colspan="5">Loading audit logs…</td></tr>';

    try {
      const res = await api(`/api/audit-logs?page=${page}&limit=${state.auditLimit}`);
      const logs = res.data || [];
      state.auditPage = res.page || page;
      state.auditTotal = res.total || 0;

      if (tbody) {
        tbody.innerHTML = logs.length ? logs.map(log => {
          const timestamp = log.created_at ? new Date(log.created_at).toLocaleString() : '—';
          const actor = log.user?.full_name || log.user?.email || (log.user_id ? shortId(log.user_id) : 'System');
          const details = log.details ? (typeof log.details === 'string' ? log.details : JSON.stringify(log.details)) : '—';
          return `
            <tr>
              <td>${esc(timestamp)}</td>
              <td><strong>${esc(actor)}</strong></td>
              <td>${esc(log.action || '—')}</td>
              <td><span class="status-badge in-progress">${esc(log.module || 'general')}</span></td>
              <td><small>${esc(details)}</small></td>
            </tr>
          `;
        }).join('') : '<tr><td colspan="5">No audit logs recorded yet.</td></tr>';
      }

      const totalPages = Math.max(1, Math.ceil(state.auditTotal / state.auditLimit));
      const infoEl = $('#audit-pagination-info');
      if (infoEl) infoEl.textContent = `Page ${state.auditPage} of ${totalPages} (${state.auditTotal} total logs)`;
      const prevBtn = $('#audit-prev-btn');
      const nextBtn = $('#audit-next-btn');
      if (prevBtn) prevBtn.disabled = state.auditPage <= 1;
      if (nextBtn) nextBtn.disabled = state.auditPage >= totalPages;

      state.loaded.add('audit-logs');
    } catch (err) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="5">${esc(err.message)}</td></tr>`;
    }
  }

  // Hook into showSection() from script.js
  window.loadStaffSection = sectionId => {
    if (sectionId === 'analytics') loadAnalytics();
    if (sectionId === 'staff-mgmt') loadStaff();
    if (sectionId === 'audit-logs') loadAuditLogs(state.auditPage);
  };
  window.loadAnalytics = loadAnalytics;
  window.loadAuditLogs = loadAuditLogs;

  document.addEventListener('DOMContentLoaded', async () => {
    $('#admin-logout-btn')?.addEventListener('click', handleLogout);
    $('#new-staff-form')?.addEventListener('submit', handleCreateStaff);
    $('#edit-staff-form')?.addEventListener('submit', handleUpdateStaff);

    $('#staff-table-body')?.addEventListener('click', event => {
      const editBtn = event.target.closest('.edit-staff-btn');
      if (editBtn) return openEditStaffModal(editBtn.dataset.id);

      const toggleBtn = event.target.closest('.toggle-staff-btn');
      if (toggleBtn) {
        return handleToggleStaffStatus(toggleBtn.dataset.id, toggleBtn.dataset.active === 'true');
      }
    });

    $('#audit-prev-btn')?.addEventListener('click', () => {
      if (state.auditPage > 1) loadAuditLogs(state.auditPage - 1);
    });
    $('#audit-next-btn')?.addEventListener('click', () => {
      loadAuditLogs(state.auditPage + 1);
    });

    const ok = await verifyAdminSession();
    if (ok) {
      await loadAnalytics(true);
    }
  });
})();