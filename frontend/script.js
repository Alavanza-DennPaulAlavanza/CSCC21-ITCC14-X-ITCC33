'use strict';

window.ACS_API_BASE = window.ACS_API_BASE || 'http://localhost:3000';
window.ACS_TOKEN_KEY = window.ACS_TOKEN_KEY || 'acs_access_token';
window.ACS_REFRESH_KEY = window.ACS_REFRESH_KEY || 'acs_refresh_token';
window.ACS_USER_KEY = window.ACS_USER_KEY || 'acs_user';

function showSection(sectionId, clickedEl) {
  document.querySelectorAll('.section-pane').forEach(section => {
    section.classList.remove('active');
    section.style.display = 'none';
  });
  const target = document.getElementById(`${sectionId}-section`);
  if (target) {
    target.classList.add('active');
    target.style.display = 'block';
  }
  document.querySelectorAll('.nav-item').forEach(item => item.classList.remove('active'));
  clickedEl?.classList.add('active');
  if (typeof window.loadStaffSection === 'function') window.loadStaffSection(sectionId);
}

function openModal(id) { document.getElementById(id)?.classList.add('active'); }
function closeModal(id) { document.getElementById(id)?.classList.remove('active'); }

function showLoginError(message) {
  let node = document.getElementById('login-api-message');
  if (!node) {
    node = document.createElement('p');
    node.id = 'login-api-message';
    node.setAttribute('role', 'alert');
    node.style.cssText = 'color:#b91c1c;font-size:.9rem;margin:.75rem 0;text-align:center';
    document.querySelector('.login-form')?.appendChild(node);
  }
  node.textContent = message;
}

function clearSession() {
  localStorage.removeItem(ACS_TOKEN_KEY);
  localStorage.removeItem(ACS_REFRESH_KEY);
  localStorage.removeItem(ACS_USER_KEY);
}

// The shared staff/admin sign-in page now authenticates against Supabase through the API.
document.addEventListener('DOMContentLoaded', () => {
  const dateElement = document.getElementById('current-date-str');
  if (dateElement) dateElement.textContent = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const togglePwdBtn = document.querySelector('.toggle-password');
  togglePwdBtn?.addEventListener('click', () => {
    const input = togglePwdBtn.parentElement?.querySelector('input');
    const icon = togglePwdBtn.querySelector('i');
    if (!input) return;
    input.type = input.type === 'password' ? 'text' : 'password';
    icon?.classList.toggle('fa-eye');
    icon?.classList.toggle('fa-eye-slash');
  });

  const loginForm = document.querySelector('.login-form');
  loginForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const email = (loginForm.querySelector('[name="email"]')?.value || '').trim().toLowerCase();
    const password = loginForm.querySelector('[name="password"]')?.value || '';
    if (!email || !password) return showLoginError('Enter your email and password.');
    const submit = loginForm.querySelector('[type="submit"]');
    if (submit) { submit.disabled = true; submit.dataset.originalText ||= submit.textContent; submit.textContent = 'Signing in…'; }
    try {
      const response = await fetch(`${ACS_API_BASE}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.success === false) throw new Error(payload.message || `Sign-in failed (${response.status}).`);
      const user = payload.user || payload.data?.user;
      const accessToken = payload.access_token || payload.session?.access_token;
      const refreshToken = payload.refresh_token || payload.session?.refresh_token;
      if (!user || !accessToken) throw new Error('The API did not return a valid user session.');
      if (!['staff', 'admin'].includes(user.role)) throw new Error('This sign-in page is for Staff and Admin accounts. Use the Customer portal for customer accounts.');
      localStorage.setItem(ACS_TOKEN_KEY, accessToken);
      if (refreshToken) localStorage.setItem(ACS_REFRESH_KEY, refreshToken);
      localStorage.setItem(ACS_USER_KEY, JSON.stringify(user));
      window.location.href = user.role === 'admin' ? './admin-dashboard.html' : './staff-dashboard.html';
    } catch (error) {
      showLoginError(error.message || 'Unable to sign in.');
    } finally {
      if (submit) { submit.disabled = false; submit.textContent = submit.dataset.originalText || 'Sign In'; }
    }
  });
});
