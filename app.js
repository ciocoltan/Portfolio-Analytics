// Portfolio Analytics - Frontend Application

const API_BASE = window.API_BASE || '/api';

// Auth State
let authToken = localStorage.getItem('authToken');
let currentUser = null;

// State
let currentPortfolioId = null;
let portfolios = [];
let holdings = [];
let transactions = [];
let stats = {};
let yearlyStats = [];
let dividendAnalytics = null;
let symbolSearchTimeout = null;
let selectedBenchmarks = [{ symbol: 'QQQ', name: 'NASDAQ 100', color: '#f59e0b' }];
let performanceBenchmarkActive = false;
let isLoading = false;
const BENCHMARK_PRESETS = [
    { symbol: 'QQQ',  name: 'NASDAQ 100' },
    { symbol: 'SPY',  name: 'S&P 500' },
    { symbol: 'DIA',  name: 'Dow Jones' },
    { symbol: 'IWM',  name: 'Russell 2000' },
    { symbol: 'GLD',  name: 'Gold' },
    { symbol: 'TLT',  name: 'US Bonds 20Y' },
];
const BENCHMARK_COLORS = ['#f59e0b', '#10b981', '#a855f7', '#06b6d4', '#ef4444', '#ec4899'];

// Holdings pagination and sorting state
let holdingsCurrentPage = 1;
let holdingsPageSize = 5;
let holdingsSortColumn = 'value';
let holdingsSortDirection = 'desc';
let holdingsSearchTerm = '';
let showSoldHoldings = false;

// Loading overlay management
function showLoading(message = 'Loading...') {
    isLoading = true;
    let overlay = document.querySelector('.loading-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'loading-overlay';
        overlay.innerHTML = '<div class="loading-spinner"><div class="spinner"></div><span class="spinner-text"></span></div>';
        document.body.appendChild(overlay);
    }
    overlay.querySelector('.spinner-text').textContent = message;
    requestAnimationFrame(() => overlay.classList.add('active'));
}

function hideLoading() {
    isLoading = false;
    const overlay = document.querySelector('.loading-overlay');
    if (overlay) overlay.classList.remove('active');
}

// DOM Elements
const elements = {
    portfolioSelector: document.getElementById('portfolio-selector'),
    portfolioName: document.getElementById('portfolio-name'),
    holdingsBody: document.getElementById('holdings-body'),
    transactionsBody: document.getElementById('transactions-body'),
    transactionFilter: document.getElementById('transaction-filter')
};

// ============ Auth Functions ============

function showAuthScreen() {
    document.getElementById('auth-screen').style.display = 'flex';
    document.getElementById('app-header').style.display = 'none';
    document.getElementById('app-content').style.display = 'none';
    document.getElementById('app-main').style.display = 'none';
}

function showApp() {
    document.getElementById('auth-screen').style.display = 'none';
    document.getElementById('app-header').style.display = '';
    document.getElementById('app-content').style.display = '';
    document.getElementById('app-main').style.display = '';

    // Update user menu
    if (currentUser) {
        document.getElementById('user-display-name').textContent = currentUser.display_name;
        document.getElementById('user-avatar').textContent = currentUser.display_name.charAt(0).toUpperCase();
        document.getElementById('user-role-badge').textContent = currentUser.role.replace('_', ' ');
        document.getElementById('user-role-badge').className = `role-badge ${currentUser.role}`;

        // Show/hide admin features
        const manageBtn = document.getElementById('btn-manage-users');
        if (manageBtn) {
            manageBtn.style.display = (currentUser.role === 'super_admin' || currentUser.role === 'admin') ? '' : 'none';
        }
    }
}

function handleLogout() {
    authToken = null;
    currentUser = null;
    localStorage.removeItem('authToken');
    showAuthScreen();
}

let pending2FAToken = null;

async function handleLogin(email, password) {
    const errorEl = document.getElementById('login-error');
    const btn = document.getElementById('login-btn');
    errorEl.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Signing in...';

    try {
        const response = await fetch(`${API_BASE}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Login failed');

        if (data.requires_2fa) {
            pending2FAToken = data.temp_token;
            showAuthForm('totp-form');
            document.getElementById('totp-code').value = '';
            document.getElementById('totp-code').focus();
            return;
        }

        authToken = data.token;
        currentUser = data.user;
        localStorage.setItem('authToken', authToken);
        showApp();
        await initApp();
    } catch (err) {
        errorEl.textContent = err.message;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Sign In';
    }
}

async function handle2FAVerify() {
    const code = document.getElementById('totp-code').value.trim();
    const errorEl = document.getElementById('totp-error');
    const btn = document.getElementById('totp-btn');
    errorEl.textContent = '';

    if (!code || code.length !== 6) {
        errorEl.textContent = 'Enter a 6-digit code';
        return;
    }

    btn.disabled = true;
    btn.textContent = 'Verifying...';

    try {
        const response = await fetch(`${API_BASE}/auth/2fa/validate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ temp_token: pending2FAToken, totp_code: code })
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Verification failed');

        pending2FAToken = null;
        authToken = data.token;
        currentUser = data.user;
        localStorage.setItem('authToken', authToken);
        showApp();
        await initApp();
    } catch (err) {
        errorEl.textContent = err.message;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Verify';
    }
}

// ============ User Management ============

async function loadUsers() {
    try {
        const users = await api('/auth/users');
        const container = document.getElementById('users-list');
        const countEl = document.getElementById('users-count');
        const isSuperAdmin = currentUser.role === 'super_admin';
        const isAdmin = currentUser.role === 'admin';

        if (countEl) countEl.textContent = `${users.length} user${users.length !== 1 ? 's' : ''}`;

        container.innerHTML = users.map(u => {
            const isSelf = u.id === currentUser.id;
            const canChangeRole = !isSelf && (isSuperAdmin || (isAdmin && u.role === 'user'));
            const initial = u.display_name.charAt(0).toUpperCase();

            let roleHtml;
            if (canChangeRole) {
                const options = isSuperAdmin
                    ? ['user', 'admin', 'super_admin']
                    : ['user'];
                roleHtml = `<select class="role-select" onchange="changeUserRole(${u.id}, this.value)">
                    ${options.map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.replace('_', ' ')}</option>`).join('')}
                </select>`;
            } else {
                roleHtml = `<span class="role-badge ${u.role}">${u.role.replace('_', ' ')}</span>`;
            }

            const statusClass = u.is_active ? 'active' : 'inactive';
            const toggleBtn = !isSelf ? `
                <button class="um-action-btn ${u.is_active ? 'danger' : 'success'}" onclick="toggleUserActive(${u.id}, ${!u.is_active})" title="${u.is_active ? 'Deactivate user' : 'Activate user'}">
                    ${u.is_active
                        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg> Deactivate'
                        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Activate'}
                </button>` : '';

            return `<div class="um-card ${!u.is_active ? 'um-inactive' : ''}">
                <div class="um-card-left">
                    <div class="um-avatar ${u.role}">${initial}</div>
                    <div class="um-info">
                        <div class="um-name-row">
                            <span class="um-name">${u.display_name}</span>
                            ${isSelf ? '<span class="um-you-badge">You</span>' : ''}
                            <span class="status-dot ${statusClass}"></span>
                        </div>
                        <span class="um-email">${u.email}</span>
                    </div>
                </div>
                <div class="um-card-right">
                    ${roleHtml}
                    ${toggleBtn}
                </div>
            </div>`;
        }).join('');
    } catch (err) {
        showToast('Failed to load users', 'error');
    }
}

async function toggleUserActive(userId, isActive) {
    try {
        await api(`/auth/users/${userId}`, {
            method: 'PUT',
            body: JSON.stringify({ is_active: isActive })
        });
        await loadUsers();
        showToast(`User ${isActive ? 'activated' : 'deactivated'}`, 'success');
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function changeUserRole(userId, newRole) {
    try {
        await api(`/auth/users/${userId}`, {
            method: 'PUT',
            body: JSON.stringify({ role: newRole })
        });
        await loadUsers();
        showToast(`Role updated to ${newRole.replace('_', ' ')}`, 'success');
    } catch (err) {
        showToast(err.message, 'error');
        await loadUsers(); // revert select to actual value
    }
}

async function createUser() {
    const email = document.getElementById('new-user-email').value.trim();
    const display_name = document.getElementById('new-user-name').value.trim();
    const password = document.getElementById('new-user-password').value;
    const role = document.getElementById('new-user-role').value;
    const errorEl = document.getElementById('add-user-error');
    errorEl.textContent = '';

    if (!email || !display_name || !password) {
        errorEl.textContent = 'All fields are required';
        return;
    }

    try {
        await api('/auth/register', {
            method: 'POST',
            body: JSON.stringify({ email, display_name, password, role })
        });
        document.getElementById('add-user-form').style.display = 'none';
        document.getElementById('new-user-email').value = '';
        document.getElementById('new-user-name').value = '';
        document.getElementById('new-user-password').value = '';
        await loadUsers();
        showToast('User created successfully', 'success');
    } catch (err) {
        errorEl.textContent = err.message;
    }
}

async function changePassword() {
    const current = document.getElementById('current-password').value;
    const newPw = document.getElementById('new-password').value;
    const confirm = document.getElementById('confirm-password').value;
    const errorEl = document.getElementById('password-error');
    errorEl.textContent = '';

    if (!current || !newPw || !confirm) {
        errorEl.textContent = 'All fields are required';
        return;
    }
    if (newPw !== confirm) {
        errorEl.textContent = 'Passwords do not match';
        return;
    }
    if (newPw.length < 6) {
        errorEl.textContent = 'Password must be at least 6 characters';
        return;
    }

    try {
        await api('/auth/change-password', {
            method: 'PUT',
            body: JSON.stringify({ current_password: current, new_password: newPw })
        });
        document.getElementById('password-modal').classList.remove('active');
        document.getElementById('current-password').value = '';
        document.getElementById('new-password').value = '';
        document.getElementById('confirm-password').value = '';
        showToast('Password changed successfully', 'success');
    } catch (err) {
        errorEl.textContent = err.message;
    }
}

// ============ 2FA Setup ============

async function open2FAModal() {
    const setupView = document.getElementById('tfa-setup-view');
    const enabledView = document.getElementById('tfa-enabled-view');
    document.getElementById('tfa-setup-error').textContent = '';
    document.getElementById('tfa-disable-error').textContent = '';
    document.getElementById('tfa-verify-code').value = '';
    document.getElementById('tfa-disable-code').value = '';

    // Check current 2FA status
    const me = await api('/auth/me');
    currentUser.totp_enabled = me.totp_enabled;

    if (me.totp_enabled) {
        setupView.style.display = 'none';
        enabledView.style.display = '';
    } else {
        enabledView.style.display = 'none';
        setupView.style.display = '';
        // Generate new secret + QR
        try {
            const data = await api('/auth/2fa/setup', { method: 'POST' });
            document.getElementById('tfa-qr-img').src = data.qr;
            document.getElementById('tfa-secret-code').textContent = data.secret;
        } catch (err) {
            document.getElementById('tfa-setup-error').textContent = err.message;
        }
    }

    openModal('modal-2fa');
}

async function enable2FA() {
    const code = document.getElementById('tfa-verify-code').value.trim();
    const errorEl = document.getElementById('tfa-setup-error');
    errorEl.textContent = '';

    if (!code || code.length !== 6) {
        errorEl.textContent = 'Enter a 6-digit code';
        return;
    }

    try {
        await api('/auth/2fa/verify-setup', {
            method: 'POST',
            body: JSON.stringify({ totp_code: code })
        });
        closeModal('modal-2fa');
        currentUser.totp_enabled = true;
        showToast('Two-factor authentication enabled', 'success');
    } catch (err) {
        errorEl.textContent = err.message;
    }
}

async function disable2FA() {
    const code = document.getElementById('tfa-disable-code').value.trim();
    const errorEl = document.getElementById('tfa-disable-error');
    errorEl.textContent = '';

    if (!code || code.length !== 6) {
        errorEl.textContent = 'Enter a 6-digit code';
        return;
    }

    try {
        await api('/auth/2fa/disable', {
            method: 'POST',
            body: JSON.stringify({ totp_code: code })
        });
        closeModal('modal-2fa');
        currentUser.totp_enabled = false;
        showToast('Two-factor authentication disabled', 'success');
    } catch (err) {
        errorEl.textContent = err.message;
    }
}

// ============ App Init ============

async function initApp() {
    initTabs();
    initModals();
    initEventListeners();
    initSymbolSearch();
    initHoldingsControls();
    initAuthListeners();
    await loadPortfolios();

    Chart.defaults.color = '#a1a1aa';
    Chart.defaults.borderColor = '#27274a';
    Chart.defaults.font.family = "'Fira Sans', system-ui, sans-serif";

    // Auto-refresh prices + dividends every 5 minutes
    const REFRESH_INTERVAL = 5 * 60 * 1000;
    let lastRefresh = Date.now();

    setInterval(() => {
        const elapsed = Date.now() - lastRefresh;
        const remaining = Math.max(0, REFRESH_INTERVAL - elapsed);
        const minutes = Math.floor(remaining / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        const timerEl = document.getElementById('refresh-timer');
        if (timerEl) timerEl.textContent = `Next refresh: ${minutes}:${seconds.toString().padStart(2, '0')}`;
    }, 1000);

    setInterval(async () => {
        if (holdings.length > 0) {
            await autoUpdatePortfolio();
            lastRefresh = Date.now();
        }
    }, REFRESH_INTERVAL);

    // Auto-update prices + dividends immediately on load (2 second delay for UI to render)
    setTimeout(async () => {
        if (currentPortfolioId) {
            await autoUpdatePortfolio();
            lastRefresh = Date.now();
        }
    }, 2000);

    // Connection status monitoring
    function updateConnectionStatus(online) {
        const dot = document.getElementById('connection-dot');
        const text = document.getElementById('connection-text');
        if (dot && text) {
            dot.className = `connection-dot ${online ? '' : 'disconnected'}`;
            text.textContent = online ? 'Connected' : 'Offline';
        }
    }

    window.addEventListener('online', () => updateConnectionStatus(true));
    window.addEventListener('offline', () => updateConnectionStatus(false));
    updateConnectionStatus(navigator.onLine);
}

function initAuthListeners() {
    // Mobile menu toggle
    const mobileToggle = document.getElementById('mobile-menu-toggle');
    const headerActions = document.getElementById('header-actions');
    if (mobileToggle && headerActions) {
        mobileToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            headerActions.classList.toggle('mobile-open');
            // Toggle hamburger to X
            const isOpen = headerActions.classList.contains('mobile-open');
            mobileToggle.innerHTML = isOpen
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
                : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>';
        });
    }

    // User menu dropdown toggle
    const menuBtn = document.getElementById('user-menu-btn');
    const dropdown = document.getElementById('user-dropdown');
    if (menuBtn) {
        menuBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            dropdown.classList.toggle('active');
        });
        document.addEventListener('click', (e) => {
            dropdown.classList.remove('active');
            // Close mobile menu when clicking outside
            if (headerActions && !headerActions.contains(e.target) && !mobileToggle?.contains(e.target)) {
                headerActions.classList.remove('mobile-open');
                if (mobileToggle) {
                    mobileToggle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>';
                }
            }
        });
    }

    // Logout
    document.getElementById('btn-logout')?.addEventListener('click', handleLogout);

    // Manage users
    document.getElementById('btn-manage-users')?.addEventListener('click', () => {
        document.getElementById('users-modal').classList.add('active');
        loadUsers();
    });

    // Add user form
    document.getElementById('btn-add-user')?.addEventListener('click', () => {
        const form = document.getElementById('add-user-form');
        form.style.display = form.style.display === 'none' ? 'block' : 'none';
        // Restrict role options for admin
        const roleSelect = document.getElementById('new-user-role');
        if (currentUser.role === 'admin') {
            roleSelect.innerHTML = '<option value="user">User</option>';
        }
    });

    // Save user
    document.getElementById('btn-save-user')?.addEventListener('click', createUser);

    // Change password
    document.getElementById('btn-change-password')?.addEventListener('click', () => {
        document.getElementById('password-modal').classList.add('active');
    });
    document.getElementById('btn-save-password')?.addEventListener('click', changePassword);

    // 2FA
    document.getElementById('btn-2fa-setup')?.addEventListener('click', open2FAModal);
    document.getElementById('btn-tfa-enable')?.addEventListener('click', enable2FA);
    document.getElementById('btn-tfa-disable')?.addEventListener('click', disable2FA);

}

// ============ Auth Form Switching ============

function showAuthForm(formId) {
    document.querySelectorAll('.auth-form').forEach(f => f.classList.remove('active'));
    document.getElementById(formId).classList.add('active');
    document.querySelectorAll('.auth-error, .auth-success').forEach(el => el.textContent = '');
}

async function handleRegister(name, email, password) {
    const errorEl = document.getElementById('register-error');
    const btn = document.getElementById('register-btn');
    errorEl.textContent = '';

    if (!name || !email || !password) { errorEl.textContent = 'All fields are required'; return; }
    if (name.trim().length < 2) { errorEl.textContent = 'Display name must be at least 2 characters'; return; }
    if (password.length < 6) { errorEl.textContent = 'Password must be at least 6 characters'; return; }

    btn.disabled = true;
    btn.textContent = 'Creating account...';

    try {
        const response = await fetch(`${API_BASE}/auth/signup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, display_name: name })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Registration failed');

        authToken = data.token;
        currentUser = data.user;
        localStorage.setItem('authToken', authToken);
        showApp();
        await initApp();
    } catch (err) {
        errorEl.textContent = err.message;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Create Account';
    }
}

async function handleForgotPassword(email) {
    const errorEl = document.getElementById('forgot-error');
    const successEl = document.getElementById('forgot-success');
    const btn = document.getElementById('forgot-btn');
    errorEl.textContent = '';
    successEl.textContent = '';

    if (!email) { errorEl.textContent = 'Please enter your email address'; return; }

    btn.disabled = true;
    btn.textContent = 'Sending...';

    try {
        const response = await fetch(`${API_BASE}/auth/forgot-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Request failed');

        successEl.textContent = data.message || 'If an account with that email exists, a reset link has been sent.';
        document.getElementById('forgot-email').value = '';
    } catch (err) {
        errorEl.textContent = err.message;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Send Reset Link';
    }
}

// Reset password token (stored when URL has ?reset_token=...)
let pendingResetToken = null;

async function handleResetPassword(password, confirm) {
    const errorEl = document.getElementById('reset-error');
    const successEl = document.getElementById('reset-success');
    const btn = document.getElementById('reset-btn');
    errorEl.textContent = '';
    successEl.textContent = '';

    if (!password || !confirm) { errorEl.textContent = 'All fields are required'; return; }
    if (password.length < 6) { errorEl.textContent = 'Password must be at least 6 characters'; return; }
    if (password !== confirm) { errorEl.textContent = 'Passwords do not match'; return; }

    if (!pendingResetToken) { errorEl.textContent = 'Invalid or missing reset token. Please request a new link.'; return; }

    btn.disabled = true;
    btn.textContent = 'Resetting...';

    try {
        const response = await fetch(`${API_BASE}/auth/reset-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: pendingResetToken, new_password: password })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Reset failed');

        successEl.textContent = data.message || 'Password has been reset. You can now sign in.';
        document.getElementById('reset-password').value = '';
        document.getElementById('reset-confirm').value = '';
        pendingResetToken = null;

        // Clean the URL
        window.history.replaceState({}, document.title, window.location.pathname);

        // Auto-switch to login after 3 seconds
        setTimeout(() => showAuthForm('login-form'), 3000);
    } catch (err) {
        errorEl.textContent = err.message;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Set New Password';
    }
}

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
    // Login form
    document.getElementById('login-form').addEventListener('submit', (e) => {
        e.preventDefault();
        handleLogin(document.getElementById('login-email').value, document.getElementById('login-password').value);
    });

    // Register form
    document.getElementById('register-form').addEventListener('submit', (e) => {
        e.preventDefault();
        handleRegister(
            document.getElementById('reg-name').value,
            document.getElementById('reg-email').value,
            document.getElementById('reg-password').value
        );
    });

    // Forgot password form (email only — sends reset link)
    document.getElementById('forgot-form').addEventListener('submit', (e) => {
        e.preventDefault();
        handleForgotPassword(document.getElementById('forgot-email').value);
    });

    // Reset password form (token-based — from email link)
    document.getElementById('reset-form').addEventListener('submit', (e) => {
        e.preventDefault();
        handleResetPassword(
            document.getElementById('reset-password').value,
            document.getElementById('reset-confirm').value
        );
    });

    // 2FA login form
    document.getElementById('totp-form').addEventListener('submit', (e) => {
        e.preventDefault();
        handle2FAVerify();
    });
    document.getElementById('totp-back-to-login').addEventListener('click', () => {
        pending2FAToken = null;
        showAuthForm('login-form');
    });

    // Auth form switching
    document.getElementById('show-forgot').addEventListener('click', () => showAuthForm('forgot-form'));
    document.getElementById('show-register').addEventListener('click', () => showAuthForm('register-form'));
    document.getElementById('show-login-from-reg').addEventListener('click', () => showAuthForm('login-form'));
    document.getElementById('show-login-from-forgot').addEventListener('click', () => showAuthForm('login-form'));
    document.getElementById('show-login-from-reset').addEventListener('click', () => {
        pendingResetToken = null;
        window.history.replaceState({}, document.title, window.location.pathname);
        showAuthForm('login-form');
    });

    // Password visibility toggles
    document.querySelectorAll('.password-toggle').forEach(btn => {
        btn.addEventListener('click', () => {
            const input = btn.parentElement.querySelector('input');
            const isPassword = input.type === 'password';
            input.type = isPassword ? 'text' : 'password';
            btn.querySelector('.eye-open').style.display = isPassword ? 'none' : '';
            btn.querySelector('.eye-closed').style.display = isPassword ? '' : 'none';
            btn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
        });
    });

    // Check for password reset token in URL (?reset_token=...)
    const urlParams = new URLSearchParams(window.location.search);
    const resetToken = urlParams.get('reset_token');
    if (resetToken) {
        // Validate the token before showing the form
        try {
            const res = await fetch(`${API_BASE}/auth/reset-password/${resetToken}`);
            const data = await res.json();
            if (data.valid) {
                pendingResetToken = resetToken;
                showAuthScreen();
                showAuthForm('reset-form');
                return;
            } else {
                showAuthScreen();
                showAuthForm('login-form');
                const loginError = document.getElementById('login-error');
                loginError.textContent = data.error || 'Invalid or expired reset link.';
                window.history.replaceState({}, document.title, window.location.pathname);
                return;
            }
        } catch {
            showAuthScreen();
            showAuthForm('login-form');
            window.history.replaceState({}, document.title, window.location.pathname);
            return;
        }
    }

    // Check for existing auth token
    if (authToken) {
        try {
            currentUser = await api('/auth/me');
            showApp();
            await initApp();
        } catch {
            showAuthScreen();
        }
    } else {
        showAuthScreen();
    }
});

// ============ Stock API Functions ============

async function searchSymbols(query) {
    if (!query || query.length < 1) return [];
    try {
        const data = await api(`/stocks/search?q=${encodeURIComponent(query)}`);
        return data.results || [];
    } catch (error) {
        console.error('Symbol search error:', error);
        return [];
    }
}

async function getStockQuote(symbol) {
    try {
        return await api(`/stocks/quote/${symbol}`);
    } catch (error) {
        console.error('Quote error:', error);
        return null;
    }
}

function initSymbolSearch() {
    const symbolInput = document.getElementById('tx-symbol');
    const dropdown = document.getElementById('symbol-dropdown');
    if (!symbolInput || !dropdown) return;

    symbolInput.addEventListener('input', (e) => {
        const query = e.target.value.trim();
        if (symbolSearchTimeout) clearTimeout(symbolSearchTimeout);
        if (query.length < 1) { dropdown.classList.remove('active'); return; }

        symbolSearchTimeout = setTimeout(async () => {
            dropdown.innerHTML = '<div class="symbol-dropdown-loading">Searching...</div>';
            dropdown.classList.add('active');
            const results = await searchSymbols(query);

            if (results.length === 0) {
                dropdown.innerHTML = '<div class="symbol-dropdown-loading">No results found</div>';
                return;
            }

            dropdown.innerHTML = results.map(r => `
                <div class="symbol-dropdown-item" data-symbol="${r.symbol}" data-name="${r.name}">
                    <span class="symbol">${r.symbol}</span>
                    <span class="name">${r.name}</span>
                    <span class="exchange">${r.exchange || r.type || ''}</span>
                </div>
            `).join('');

            dropdown.querySelectorAll('.symbol-dropdown-item').forEach(item => {
                item.addEventListener('click', async () => {
                    document.getElementById('tx-symbol').value = item.dataset.symbol;
                    document.getElementById('tx-name').value = item.dataset.name;
                    dropdown.classList.remove('active');
                    const quote = await getStockQuote(item.dataset.symbol);
                    if (quote) {
                        document.getElementById('tx-current-price').value = quote.price.toFixed(2);
                        document.getElementById('tx-currency').value = quote.currency || 'USD';
                        if (!document.getElementById('tx-price').value) {
                            document.getElementById('tx-price').value = quote.price.toFixed(2);
                            updateTransactionTotal();
                        }
                    }
                });
            });
        }, 300);
    });

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.symbol-search-group')) dropdown.classList.remove('active');
    });
    symbolInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') dropdown.classList.remove('active');
    });
}

// ============ API Functions ============

async function api(endpoint, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000); // 30s timeout

    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

    try {
        const response = await fetch(`${API_BASE}${endpoint}`, {
            headers,
            signal: controller.signal,
            ...options
        });
        clearTimeout(timeout);

        if (response.status === 401) {
            handleLogout();
            throw new Error('Session expired. Please login again.');
        }

        if (response.status === 429) {
            showToast('Too many requests. Please wait a moment.', 'warning');
            throw new Error('Rate limited');
        }

        if (!response.ok) {
            let error;
            try { error = await response.json(); } catch { error = { error: 'Server error' }; }
            throw new Error(error.error || `HTTP ${response.status}`);
        }
        return response.json();
    } catch (err) {
        clearTimeout(timeout);
        if (err.name === 'AbortError') {
            throw new Error('Request timed out. Please check your connection.');
        }
        throw err;
    }
}

async function loadPortfolios() {
    showLoading('Loading portfolios...');
    try {
        portfolios = await api('/portfolios');
        renderPortfolioSelector();
        currentPortfolioId = 'all';
        elements.portfolioSelector.value = 'all';
        await loadPortfolioData();
    } catch (error) {
        showToast('Failed to load portfolios', 'error');
        console.error(error);
    } finally {
        hideLoading();
    }
}

async function loadPortfolioData() {
    if (!currentPortfolioId) return;
    const isAll = currentPortfolioId === 'all';

    try {
        const includeSold = showSoldHoldings ? '?includeSold=true' : '';
        let portfolioData, holdingsData, statsData, transactionsData, yearlyData, divAnalytics;

        if (isAll) {
            let overviewData;
            [holdingsData, statsData, yearlyData, divAnalytics, overviewData] = await Promise.all([
                api(`/portfolios/all/holdings${includeSold}`),
                api('/portfolios/all/stats'),
                api('/portfolios/yearly-stats/all'),
                api('/portfolios/all/dividend-analytics'),
                api('/portfolios/overview'),
            ]);
            renderPortfoliosOverview(overviewData);
            portfolioData = { name: 'All Portfolios' };
            transactionsData = [];
            for (const p of portfolios) {
                const txs = await api(`/transactions/portfolio/${p.id}`);
                transactionsData.push(...txs);
            }
        } else {
            const overviewCard = document.getElementById('portfolios-overview-card');
            if (overviewCard) overviewCard.style.display = 'none';
            [portfolioData, holdingsData, statsData, transactionsData, yearlyData, divAnalytics] = await Promise.all([
                api(`/portfolios/${currentPortfolioId}`),
                api(`/portfolios/${currentPortfolioId}/holdings${includeSold}`),
                api(`/portfolios/${currentPortfolioId}/stats`),
                api(`/transactions/portfolio/${currentPortfolioId}`),
                api(`/portfolios/yearly-stats/${currentPortfolioId}`),
                api(`/portfolios/${currentPortfolioId}/dividend-analytics`)
            ]);
        }

        holdings = holdingsData;
        stats = statsData;
        transactions = transactionsData;
        yearlyStats = yearlyData?.yearlyStats || [];
        dividendAnalytics = divAnalytics;

        elements.portfolioName.textContent = portfolioData.name;
        updateStats();
        renderHoldingsTable();
        renderTransactionsTable();
        renderYearlyStatsTable();
        renderIncomeByStock();
        updateMetrics();
        updateIncomeStats();
        initCharts();
        // Reload cash tab if it's currently active
        if (document.querySelector('.tab[data-tab="cash"]')?.classList.contains('active')) {
            loadCashTab();
        }
        // Reload invested tab if it's currently active
        if (document.querySelector('.tab[data-tab="invested"]')?.classList.contains('active')) {
            loadInvestedTab();
        }
    } catch (error) {
        showToast('Failed to load portfolio data', 'error');
        console.error(error);
    }
}

// ============ Render Functions ============

function renderPortfolioSelector() {
    const allOption = '<option value="all">All Portfolios</option>';
    const portfolioOptions = portfolios.map(p =>
        `<option value="${p.id}">${p.name}</option>`
    ).join('');
    elements.portfolioSelector.innerHTML = allOption + portfolioOptions;
}

function updateStats() {
    // Header stats
    document.getElementById('stat-total-value').textContent = formatCurrency(stats.totalValue || 0);

    const totalReturn = stats.totalReturn || 0;
    const totalReturnPct = stats.totalReturnPercent || 0;

    const gainEl = document.getElementById('stat-total-gain');
    gainEl.textContent = `${totalReturn >= 0 ? '+' : ''}${formatCurrency(totalReturn)} (${totalReturn >= 0 ? '+' : ''}${totalReturnPct.toFixed(2)}%)`;
    gainEl.className = `stat-value ${totalReturn >= 0 ? 'positive' : 'negative'}`;

    document.getElementById('stat-dividend-yield').textContent = `${(stats.dividendYield || 0).toFixed(2)}%`;

    const unrealizedGain = stats.totalGain || 0;
    const unrealizedGainPct = stats.totalGainPercent || 0;
    const unrealEl = document.getElementById('stat-unrealized-gain');
    if (unrealEl) {
        unrealEl.textContent = `${unrealizedGain >= 0 ? '+' : ''}${formatCurrency(unrealizedGain)} (${unrealizedGain >= 0 ? '+' : ''}${unrealizedGainPct.toFixed(2)}%)`;
        unrealEl.className = `stat-value ${unrealizedGain >= 0 ? 'positive' : 'negative'}`;
    }

    const realizedGain = stats.realizedGain || 0;
    const realizedEl = document.getElementById('stat-realized-gain');
    if (realizedEl) {
        realizedEl.textContent = `${realizedGain >= 0 ? '+' : ''}${formatCurrency(realizedGain)}`;
        realizedEl.className = `stat-value ${realizedGain >= 0 ? 'positive' : 'negative'}`;
    }

    // Main stats cards
    setText('card-portfolio-value', formatCurrency(stats.totalValue || 0));

    // Invested
    const totalInvested = stats.totalInvested || 0;
    setText('card-invested', `${formatCurrency(totalInvested)} invested`);

    // Total profit
    const profitEl = document.getElementById('card-total-profit');
    if (profitEl) {
        profitEl.textContent = `${totalReturn >= 0 ? '+' : ''}${formatCurrency(totalReturn)}`;
        profitEl.className = totalReturn >= 0 ? 'positive' : 'negative';
    }

    const profitPctEl = document.getElementById('card-profit-pct');
    if (profitPctEl) {
        profitPctEl.textContent = `${totalReturnPct >= 0 ? '▲' : '▼'} ${Math.abs(totalReturnPct).toFixed(1)}%`;
        profitPctEl.className = `stat-badge ${totalReturnPct >= 0 ? 'positive' : 'negative'}`;
    }

    // Daily change (sub-line of Total profit card)
    const dailyChange = stats.dailyChange || 0;
    const dailyChangePct = stats.dailyChangePct || 0;
    const dailyEl = document.getElementById('card-daily-change');
    if (dailyEl) {
        dailyEl.innerHTML = `<span class="${dailyChange < 0 ? 'negative' : 'positive'}">${dailyChange >= 0 ? '+' : '-'}${formatCurrency(Math.abs(dailyChange))}</span> <span class="${dailyChangePct < 0 ? 'negative' : 'positive'}">${dailyChangePct >= 0 ? '▲' : '▼'} ${Math.abs(dailyChangePct).toFixed(2)}%</span> daily`;
    }

    // Unrealized G/L card
    const cardUnrealEl = document.getElementById('card-unrealized-gain');
    if (cardUnrealEl) {
        cardUnrealEl.textContent = `${unrealizedGain >= 0 ? '+' : ''}${formatCurrency(unrealizedGain)}`;
        cardUnrealEl.className = unrealizedGain >= 0 ? 'positive' : 'negative';
    }
    const cardUnrealPctEl = document.getElementById('card-unrealized-pct');
    if (cardUnrealPctEl) {
        cardUnrealPctEl.textContent = `${unrealizedGainPct >= 0 ? '▲' : '▼'} ${Math.abs(unrealizedGainPct).toFixed(1)}%`;
        cardUnrealPctEl.className = `stat-badge ${unrealizedGainPct >= 0 ? 'positive' : 'negative'}`;
    }

    // Realized G/L card
    const cardRealEl = document.getElementById('card-realized-gain');
    if (cardRealEl) {
        cardRealEl.textContent = `${realizedGain >= 0 ? '+' : ''}${formatCurrency(realizedGain)}`;
        cardRealEl.className = realizedGain >= 0 ? 'positive' : 'negative';
    }

    // IRR
    const irr = stats.irr || 0;
    setText('card-irr', `${irr.toFixed(2)}%`);
    const holdingsIrr = stats.holdingsIrr || irr;
    setText('card-holdings-irr', `${holdingsIrr.toFixed(2)}% current holdings`);

    // Passive income
    const divYield = stats.dividendYield || 0;
    setText('card-div-yield', `${divYield.toFixed(2)}%`);

    const divChangeEl = document.getElementById('card-div-change');
    if (divChangeEl) {
        const divChange = stats.dividendYieldChange || 0;
        divChangeEl.textContent = `${divChange >= 0 ? '▲' : '▼'} ${Math.abs(divChange).toFixed(1)}%`;
        divChangeEl.className = `stat-badge ${divChange >= 0 ? 'positive' : 'negative'}`;
    }

    setText('card-annual-income', formatCurrency(stats.annualDividends || 0));

    renderPortfolioBreakdown();
}

// Helper to safely set text
function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

let portfolioDonutChart = null;

// Strip common exchange suffixes to get the base ticker (e.g. NVO.DE → NVO)
function getBaseSymbol(symbol) {
    return symbol.replace(/\.(DE|L|PA|TO|AS|MI|MC|SW|BR|CO|ST|HE|HK|T|AX|KL|SI|OL|LS|VI|WA|F|BE|MX|BA|SN|US|NL|AT|PR|BU|RO)$/i, '').toUpperCase();
}

// Normalize a company name for grouping (merges NVO + NOV.DE, ORCL + ORC.DE, etc.)
function getNameGroupKey(name) {
    return name
        .toLowerCase()
        .replace(/\ba[\/\.]?s\.?\b/gi, '')           // remove A/S, AS
        .replace(/[-\/\.]/g, ' ')
        .replace(/\b(corporation|incorporated|limited|corp|inc|ltd|plc|ag|se|nv|bv|co)\b/gi, '')
        .replace(/\s+[rn]\s*$/i, '')                  // trailing share class letters (R, N)
        .replace(/[^a-z0-9\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function renderPortfolioBreakdown() {
    const tbody = document.getElementById('portfolio-breakdown-body');
    const canvas = document.getElementById('portfolio-donut-chart');
    if (!tbody || !canvas) return;

    if (holdings.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="empty-state">No data available</td></tr>';
        if (portfolioDonutChart) { portfolioDonutChart.destroy(); portfolioDonutChart = null; }
        return;
    }

    const palette = ['#8b5cf6','#06b6d4','#f59e0b','#10b981','#ef4444','#6366f1','#ec4899','#14b8a6','#f97316','#84cc16','#a855f7','#0ea5e9','#d946ef','#22d3ee','#fb923c'];
    const getColor = (i) => palette[i % palette.length];

    // Merge holdings with the same company name (handles NVO+NOV.DE, ORCL+ORC.DE, etc.)
    const groupMap = new Map();
    holdings.forEach(h => {
        const key = getNameGroupKey(h.name);
        const cb = h.shares * h.avgCost;
        if (groupMap.has(key)) {
            const g = groupMap.get(key);
            g.value += h.value;
            g.costBasis += cb;
            g.symbols.push(h.symbol);
        } else {
            groupMap.set(key, { symbol: h.symbol, name: h.name, value: h.value, costBasis: cb, symbols: [h.symbol] });
        }
    });
    const grouped = [...groupMap.values()].sort((a, b) => b.value - a.value);
    const totalValue = grouped.reduce((sum, g) => sum + g.value, 0);

    tbody.innerHTML = grouped.map((g, i) => {
        const gain = g.value - g.costBasis;
        const gainPct = g.costBasis > 0 ? (gain / g.costBasis) * 100 : 0;
        const allocation = totalValue > 0 ? (g.value / totalValue) * 100 : 0;
        const color = getColor(i);
        const initials = g.symbol.substring(0, 2).toUpperCase();
        const symbolLabel = g.symbols.length > 1 ? g.symbols.join(' + ') : g.symbol;
        return `
            <tr>
                <td class="category-cell" style="border-left: 3px solid ${color}">
                    <div class="breakdown-logo-wrap">
                        <img src="https://assets.parqet.com/logos/symbol/${g.symbol}?format=jpg"
                             class="breakdown-logo-img"
                             onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"
                             alt="${g.symbol}">
                        <div class="breakdown-logo-fallback" style="background:${color};display:none">${initials}</div>
                    </div>
                    <div class="category-info">
                        <span class="category-name">${symbolLabel}</span>
                        <span class="category-count">${g.name}</span>
                    </div>
                </td>
                <td class="value-cell">
                    <span class="value-main">${formatCurrency(g.value)}</span>
                    <span class="value-sub">${formatCurrency(g.costBasis)}</span>
                </td>
                <td class="value-cell ${gain >= 0 ? 'gain-positive' : 'gain-negative'}">
                    <span class="value-main">${gain >= 0 ? '+' : ''}${formatCurrency(gain)}</span>
                    <span class="value-sub">${gain >= 0 ? '▲' : '▼'} ${Math.abs(gainPct).toFixed(2)}%</span>
                </td>
                <td class="value-cell">
                    <span class="value-main">${allocation.toFixed(2)}%</span>
                </td>
            </tr>
        `;
    }).join('');

    // Donut chart using merged groups
    const ctx = canvas.getContext('2d');
    const chartLabels = grouped.map(g => g.symbols.length > 1 ? g.symbols.join('+') : g.symbol);
    const chartColors = grouped.map((_, i) => getColor(i));

    if (portfolioDonutChart) {
        portfolioDonutChart.data.labels = chartLabels;
        portfolioDonutChart.data.datasets[0].data = grouped.map(g => g.value);
        portfolioDonutChart.data.datasets[0].backgroundColor = chartColors;
        portfolioDonutChart.update();
    } else {
        portfolioDonutChart = new Chart(ctx, {
            type: 'doughnut',
            data: { labels: chartLabels, datasets: [{ data: grouped.map(g => g.value), backgroundColor: chartColors, borderWidth: 0, hoverOffset: 8 }] },
            options: {
                responsive: true, maintainAspectRatio: false, cutout: '65%',
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: (c) => `${c.label}: ${formatCurrency(c.raw)} (${((c.raw / c.chart.data.datasets[0].data.reduce((a, b) => a + b, 0)) * 100).toFixed(1)}%)` } }
                }
            }
        });
    }
}

function renderHoldingsTable() {
    const totalPortfolioValue = holdings.reduce((sum, h) => sum + h.value, 0);

    let filteredHoldings = holdings;
    if (holdingsSearchTerm) {
        const term = holdingsSearchTerm.toLowerCase();
        filteredHoldings = holdings.filter(h => h.name.toLowerCase().includes(term) || h.symbol.toLowerCase().includes(term));
    }

    const sortedHoldings = [...filteredHoldings].sort((a, b) => {
        let aVal, bVal;
        switch (holdingsSortColumn) {
            case 'name': aVal = a.name.toLowerCase(); bVal = b.name.toLowerCase(); break;
            case 'shares': aVal = a.shares; bVal = b.shares; break;
            case 'costBasis': aVal = a.shares * a.avgCost; bVal = b.shares * b.avgCost; break;
            case 'value': aVal = a.value; bVal = b.value; break;
            case 'dividends': aVal = (a.dividendYield / 100) * a.value; bVal = (b.dividendYield / 100) * b.value; break;
            case 'divYield': aVal = a.dividendYield; bVal = b.dividendYield; break;
            case 'divGrowth': aVal = a.totalDividendsReceived || 0; bVal = b.totalDividendsReceived || 0; break;
            case 'profit': aVal = a.gain; bVal = b.gain; break;
            case 'realized': aVal = a.realizedGain || 0; bVal = b.realizedGain || 0; break;
            case 'irr': aVal = a.gainPercent; bVal = b.gainPercent; break;
            case 'share': aVal = a.value; bVal = b.value; break;
            default: aVal = a.name; bVal = b.name;
        }
        if (typeof aVal === 'string') return holdingsSortDirection === 'asc' ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
        return holdingsSortDirection === 'asc' ? aVal - bVal : bVal - aVal;
    });

    const totalItems = sortedHoldings.length;
    const totalPages = Math.ceil(totalItems / holdingsPageSize);
    holdingsCurrentPage = Math.min(holdingsCurrentPage, Math.max(1, totalPages));
    const startIdx = (holdingsCurrentPage - 1) * holdingsPageSize;
    const endIdx = Math.min(startIdx + holdingsPageSize, totalItems);
    const pageHoldings = sortedHoldings.slice(startIdx, endIdx);

    if (pageHoldings.length === 0) {
        elements.holdingsBody.innerHTML = `<tr class="empty-row"><td colspan="11">${holdingsSearchTerm ? 'No holdings match your search.' : 'No holdings yet. Add your first transaction!'}</td></tr>`;
        updatePaginationUI(0, 0, 0);
        return;
    }

    elements.holdingsBody.innerHTML = pageHoldings.map(h => {
        const costBasis = h.shares * h.avgCost;
        const annualDividend = (h.dividendYield / 100) * h.value;
        const perShareDiv = h.shares > 0 ? annualDividend / h.shares : 0;
        const shareInPortfolio = totalPortfolioValue > 0 ? (h.value / totalPortfolioValue) * 100 : 0;
        const totalDivReceived = h.totalDividendsReceived || 0;
        const initials = h.symbol.substring(0, 2).toUpperCase();

        return `
        <tr onclick="editHolding('${h.symbol}')" style="cursor: pointer;">
            <td>
                <div class="holding-cell">
                    <div class="holding-logo">
                        <img src="https://assets.parqet.com/logos/symbol/${h.symbol}?format=jpg"
                             alt="${h.symbol}"
                             onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
                        <span class="holding-logo-fallback" style="display:none">${initials}</span>
                    </div>
                    <div class="holding-info">
                        <span class="holding-name">${h.name}</span>
                        <span class="holding-symbol">${h.symbol}</span>
                    </div>
                </div>
            </td>
            <td class="text-right">${h.shares.toFixed(h.shares % 1 === 0 ? 0 : 2)}</td>
            <td class="text-right">
                <div class="dual-value"><span class="main-val">${formatCurrency(costBasis, h.currency)}</span><span class="sub-val">${formatCurrency(h.avgCost, h.currency)}</span></div>
            </td>
            <td class="text-right">
                <div class="dual-value"><span class="main-val">${formatCurrency(h.value, h.currency)}</span><span class="sub-val">${formatCurrency(h.currentPrice, h.currency)}</span></div>
            </td>
            <td class="text-right">
                <div class="dual-value"><span class="main-val">${formatCurrency(annualDividend, h.currency)}</span><span class="sub-val">${formatCurrency(perShareDiv, h.currency)}</span></div>
            </td>
            <td class="text-right">
                <div class="dual-value"><span class="main-val">${h.dividendYield.toFixed(2)}%</span><span class="sub-val">${formatCurrency(totalDivReceived, h.currency)}</span></div>
            </td>
            <td class="text-right">
                <div class="dual-value"><span class="main-val">${formatCurrency(totalDivReceived, h.currency)}</span><span class="sub-val">&nbsp;</span></div>
            </td>
            <td class="text-right">
                <div class="profit-cell ${h.gain >= 0 ? 'positive' : 'negative'}">
                    <span class="profit-amount">${h.gain >= 0 ? '+' : ''}${formatCurrency(h.gain, h.currency)}</span>
                    <span class="profit-pct">${h.gain >= 0 ? '▲' : '▼'} ${Math.abs(h.gainPercent).toFixed(2)}%</span>
                </div>
            </td>
            <td class="text-right">
                ${(h.realizedGain || 0) === 0
                    ? `<span class="text-muted">—</span>`
                    : `<div class="profit-cell ${h.realizedGain >= 0 ? 'positive' : 'negative'}">
                        <span class="profit-amount">${h.realizedGain >= 0 ? '+' : ''}${formatCurrency(h.realizedGain, h.currency)}</span>
                        <span class="profit-pct">${h.realizedGain >= 0 ? '▲' : '▼'} ${Math.abs(h.realizedGainPercent).toFixed(2)}%</span>
                       </div>`
                }
            </td>
            <td class="text-right">
                <div class="irr-cell ${h.gainPercent >= 0 ? 'positive' : 'negative'}">
                    <span class="arrow">${h.gainPercent >= 0 ? '▲' : '▼'}</span>
                    <span>${Math.abs(h.gainPercent).toFixed(2)}%</span>
                </div>
            </td>
            <td class="text-right">
                <div class="share-cell">
                    <span class="share-pct">${shareInPortfolio.toFixed(2)}%</span>
                </div>
            </td>
        </tr>
    `;
    }).join('');

    // Calculate totals across ALL holdings (not just current page)
    const allHoldings = filteredHoldings;
    const totShares = allHoldings.reduce((s, h) => s + h.shares, 0);
    const totCostBasis = allHoldings.reduce((s, h) => s + h.shares * h.avgCost, 0);
    const totValue = allHoldings.reduce((s, h) => s + h.value, 0);
    const totAnnualDiv = allHoldings.reduce((s, h) => s + (h.dividendYield / 100) * h.value, 0);
    const totDivReceived = allHoldings.reduce((s, h) => s + (h.totalDividendsReceived || 0), 0);
    const totGain = allHoldings.reduce((s, h) => s + h.gain, 0);
    const totGainPct = totCostBasis > 0 ? (totGain / totCostBasis) * 100 : 0;
    const avgDivYield = totValue > 0 ? (totAnnualDiv / totValue) * 100 : 0;
    const totRealized = allHoldings.reduce((s, h) => s + (h.realizedGain || 0), 0);
    const totRealizedCostBasis = allHoldings.reduce((s, h) => s + (h.realizedCostBasis || 0), 0);
    const totRealizedPct = totRealizedCostBasis > 0 ? (totRealized / totRealizedCostBasis) * 100 : 0;

    elements.holdingsBody.innerHTML += `
        <tr class="holdings-total-row">
            <td><strong>Total</strong></td>
            <td class="text-right"><strong>${totShares.toFixed(totShares % 1 === 0 ? 0 : 2)}</strong></td>
            <td class="text-right"><strong>${formatCurrency(totCostBasis)}</strong></td>
            <td class="text-right"><strong>${formatCurrency(totValue)}</strong></td>
            <td class="text-right"><strong>${formatCurrency(totAnnualDiv)}</strong></td>
            <td class="text-right"><strong>${avgDivYield.toFixed(2)}%</strong></td>
            <td class="text-right"><strong>${formatCurrency(totDivReceived)}</strong></td>
            <td class="text-right">
                <div class="profit-cell ${totGain >= 0 ? 'positive' : 'negative'}">
                    <strong>${totGain >= 0 ? '+' : ''}${formatCurrency(totGain)}</strong>
                    <span class="profit-pct">${totGain >= 0 ? '▲' : '▼'} ${Math.abs(totGainPct).toFixed(2)}%</span>
                </div>
            </td>
            <td class="text-right">
                ${totRealized === 0
                    ? `<span class="text-muted">—</span>`
                    : `<div class="profit-cell ${totRealized >= 0 ? 'positive' : 'negative'}">
                        <strong>${totRealized >= 0 ? '+' : ''}${formatCurrency(totRealized)}</strong>
                        <span class="profit-pct">${totRealized >= 0 ? '▲' : '▼'} ${Math.abs(totRealizedPct).toFixed(2)}%</span>
                       </div>`
                }
            </td>
            <td class="text-right">
                <div class="irr-cell ${totGainPct >= 0 ? 'positive' : 'negative'}">
                    <span class="arrow">${totGainPct >= 0 ? '▲' : '▼'}</span>
                    <strong>${Math.abs(totGainPct).toFixed(2)}%</strong>
                </div>
            </td>
            <td class="text-right"><strong>100%</strong></td>
        </tr>
    `;

    updatePaginationUI(startIdx + 1, endIdx, totalItems);
    updateSortIndicators();
}

function updatePaginationUI(start, end, total) {
    setText('pagination-info', total > 0 ? `See ${start}-${end} from ${total}` : 'No items');
    const prevBtn = document.getElementById('page-prev');
    const nextBtn = document.getElementById('page-next');
    if (prevBtn) prevBtn.disabled = holdingsCurrentPage <= 1;
    if (nextBtn) nextBtn.disabled = holdingsCurrentPage >= Math.ceil(total / holdingsPageSize);
}

function updateSortIndicators() {
    document.querySelectorAll('.sortable').forEach(th => {
        th.classList.remove('active', 'asc', 'desc');
        if (th.dataset.sort === holdingsSortColumn) th.classList.add('active', holdingsSortDirection);
    });
}

function sortHoldings(column) {
    if (holdingsSortColumn === column) holdingsSortDirection = holdingsSortDirection === 'asc' ? 'desc' : 'asc';
    else { holdingsSortColumn = column; holdingsSortDirection = 'asc'; }
    holdingsCurrentPage = 1;
    renderHoldingsTable();
}

function initHoldingsControls() {
    const pageSizeSelect = document.getElementById('page-size');
    if (pageSizeSelect) pageSizeSelect.addEventListener('change', (e) => { holdingsPageSize = parseInt(e.target.value); holdingsCurrentPage = 1; renderHoldingsTable(); });

    const prevBtn = document.getElementById('page-prev');
    const nextBtn = document.getElementById('page-next');
    if (prevBtn) prevBtn.addEventListener('click', () => { if (holdingsCurrentPage > 1) { holdingsCurrentPage--; renderHoldingsTable(); } });
    if (nextBtn) nextBtn.addEventListener('click', () => { holdingsCurrentPage++; renderHoldingsTable(); });

    const searchInput = document.getElementById('holdings-search');
    if (searchInput) searchInput.addEventListener('input', (e) => { holdingsSearchTerm = e.target.value; holdingsCurrentPage = 1; renderHoldingsTable(); });

    document.querySelectorAll('.sortable').forEach(th => {
        th.addEventListener('click', () => { if (th.dataset.sort) sortHoldings(th.dataset.sort); });
    });
}

function editHolding(symbol) {
    const tx = transactions.find(t => t.symbol === symbol && t.type === 'buy');
    if (tx) editTransaction(tx.id);
    else showToast('No buy transaction found for ' + symbol, 'error');
}

function confirmDeleteHolding(symbol) {
    const symbolTxs = transactions.filter(t => t.symbol === symbol);
    deleteTarget = { type: 'holding', symbol, count: symbolTxs.length };
    document.getElementById('confirm-message').textContent = `Are you sure you want to delete all ${symbolTxs.length} transactions for ${symbol}?`;
    openModal('modal-confirm');
}

// Transaction table state
let txSortField = 'date';
let txSortAsc = false;
let txCurrentPage = 1;
let txSearchQuery = '';

function buildTxProfitMap() {
    // Walk all transactions in chronological order, computing realized gain per sell tx
    const sorted = [...transactions].sort((a, b) => {
        const d = (a.date || '').localeCompare(b.date || '');
        return d !== 0 ? d : (a.id - b.id);
    });
    const symbolCosts = {}; // symbol → { totalCost, totalShares }
    const profitMap = {};   // tx.id → { profitAmt, profitPct }
    sorted.forEach(tx => {
        const shares = parseFloat(tx.shares) || 0;
        const price  = parseFloat(tx.price)  || 0;
        const comm   = parseFloat(tx.commission) || 0;
        if (!symbolCosts[tx.symbol]) symbolCosts[tx.symbol] = { totalCost: 0, totalShares: 0 };
        const sc = symbolCosts[tx.symbol];
        if (tx.type === 'buy') {
            sc.totalCost   += shares * price + comm;
            sc.totalShares += shares;
        } else if (tx.type === 'sell') {
            const avgCost    = sc.totalShares > 0 ? sc.totalCost / sc.totalShares : 0;
            const costBasis  = avgCost * shares;
            const profitAmt  = shares * price - comm - costBasis;
            const profitPct  = costBasis > 0 ? (profitAmt / costBasis) * 100 : 0;
            profitMap[tx.id] = { profitAmt, profitPct };
            // Update running cost basis
            sc.totalCost   -= costBasis;
            sc.totalShares -= shares;
            if (sc.totalShares < 0.0001) { sc.totalCost = 0; sc.totalShares = 0; }
        }
    });
    return profitMap;
}

function renderTransactionsTable(filter = 'all') {
    // Precompute realized gain for every sell tx based on weighted avg cost
    const txProfitMap = buildTxProfitMap();

    // Filter by type
    let filtered = filter === 'all' ? [...transactions] : transactions.filter(t => t.type === filter);

    // Filter by search
    if (txSearchQuery) {
        const q = txSearchQuery.toLowerCase();
        filtered = filtered.filter(t =>
            t.symbol.toLowerCase().includes(q) ||
            t.name.toLowerCase().includes(q) ||
            t.type.toLowerCase().includes(q) ||
            (t.date || '').includes(q)
        );
    }

    // Sort
    filtered.sort((a, b) => {
        let va, vb;
        if (txSortField === 'date') { va = a.date || ''; vb = b.date || ''; }
        else if (txSortField === 'symbol') { va = a.symbol; vb = b.symbol; }
        else if (txSortField === 'price') { va = a.price; vb = b.price; }
        else { va = a.date || ''; vb = b.date || ''; }
        if (va < vb) return txSortAsc ? -1 : 1;
        if (va > vb) return txSortAsc ? 1 : -1;
        return 0;
    });

    // Pagination
    const pageSize = parseInt(document.getElementById('tx-page-size')?.value || 25);
    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    if (txCurrentPage > totalPages) txCurrentPage = totalPages;
    const startIdx = (txCurrentPage - 1) * pageSize;
    const paged = filtered.slice(startIdx, startIdx + pageSize);

    // Update pagination info
    const pageInfo = document.getElementById('tx-page-info');
    if (pageInfo) {
        const from = totalItems === 0 ? 0 : startIdx + 1;
        const to = Math.min(startIdx + pageSize, totalItems);
        pageInfo.textContent = `See ${from}-${to} from ${totalItems}`;
    }

    if (paged.length === 0) {
        elements.transactionsBody.innerHTML = '<tr class="empty-row"><td colspan="8">No transactions yet.</td></tr>';
        return;
    }

    elements.transactionsBody.innerHTML = paged.map(tx => {
        const cost = tx.type === 'dividend' ? tx.price : (tx.shares || 0) * tx.price + (tx.commission || 0);
        const currentVal = (tx.shares || 0) * (tx.current_price || tx.price);
        let profitPct = 0;
        let profitAmt = 0;
        if (tx.type === 'buy' && cost > 0) {
            // Unrealized gain: current market value vs buy cost
            profitAmt = currentVal - cost;
            profitPct = (profitAmt / cost) * 100;
        } else if (tx.type === 'sell') {
            // Realized gain: sell proceeds vs weighted-avg cost basis at time of sell
            const pm = txProfitMap[tx.id];
            if (pm) { profitAmt = pm.profitAmt; profitPct = pm.profitPct; }
        }
        const isPositive = profitAmt >= 0;
        const profitClass = tx.type === 'dividend' ? '' : (isPositive ? 'positive' : 'negative');
        const profitArrow = tx.type === 'dividend' ? '' : (isPositive ? '&#9650;' : '&#9660;');
        const formattedDate = tx.date ? tx.date.split('-').join('/').replace(/^(\d{4})\/(\d{2})\/(\d{2})$/, '$2/$3/$1') : '-';

        return `
            <tr onclick="editTransaction(${tx.id})" class="tx-row-clickable">
                <td><span class="tx-op ${tx.type}">${tx.type.charAt(0).toUpperCase() + tx.type.slice(1)}</span></td>
                <td class="tx-holding-cell">
                    <span class="tx-holding-name">${tx.name}</span>
                    <span class="tx-holding-symbol">${tx.symbol}</span>
                </td>
                <td class="tx-date-cell mono">${formattedDate}</td>
                <td class="text-center mono">${tx.shares ? tx.shares.toLocaleString('en-US', {minimumFractionDigits: 0, maximumFractionDigits: 4}) : '-'}</td>
                <td class="text-right mono">${formatCurrency(tx.price, tx.currency)}</td>
                <td class="text-right mono">${formatCurrency(tx.commission || 0, tx.currency)}</td>
                <td class="text-right mono">${formatCurrency(cost, tx.currency)}</td>
                <td class="text-right tx-profit-cell ${profitClass}">
                    ${tx.type === 'dividend' ? '<span class="tx-profit-na">-</span>' : `
                    <span class="tx-profit-pct">${profitArrow} ${Math.abs(profitPct).toFixed(2)}%</span>
                    <span class="tx-profit-amt">${isPositive ? '+' : '-'}${formatCurrency(Math.abs(profitAmt), tx.currency)}</span>
                    `}
                </td>
            </tr>
        `;
    }).join('');
}

function computeMonthlyStats() {
    const sorted = [...transactions].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const monthly = {};
    const txByMonth = {};
    const symbolCosts = {};

    sorted.forEach(tx => {
        const month = (tx.date || '').substring(0, 7); // YYYY-MM
        if (!month || month.length < 7) return;

        if (!monthly[month]) {
            monthly[month] = { invested: 0, sold: 0, dividends: 0, realizedGain: 0, transactions: 0 };
        }
        if (!txByMonth[month]) txByMonth[month] = [];
        txByMonth[month].push(tx);
        monthly[month].transactions++;

        if (tx.type === 'buy') {
            const total = (tx.shares || 0) * (tx.price || 0);
            const comm = tx.commission || 0;
            monthly[month].invested += total + comm;
            if (!symbolCosts[tx.symbol]) symbolCosts[tx.symbol] = { totalCost: 0, totalShares: 0 };
            symbolCosts[tx.symbol].totalCost += total;
            symbolCosts[tx.symbol].totalShares += (tx.shares || 0);
        } else if (tx.type === 'sell') {
            const total = (tx.shares || 0) * (tx.price || 0);
            const comm = tx.commission || 0;
            monthly[month].sold += total - comm;
            if (!symbolCosts[tx.symbol]) symbolCosts[tx.symbol] = { totalCost: 0, totalShares: 0 };
            const avgCost = symbolCosts[tx.symbol].totalShares > 0
                ? symbolCosts[tx.symbol].totalCost / symbolCosts[tx.symbol].totalShares : 0;
            const costBasis = avgCost * (tx.shares || 0);
            monthly[month].realizedGain += total - costBasis;
            symbolCosts[tx.symbol].totalCost -= costBasis;
            symbolCosts[tx.symbol].totalShares -= (tx.shares || 0);
        } else if (tx.type === 'dividend') {
            monthly[month].dividends += tx.price || 0;
        }
    });

    return { monthly, txByMonth };
}

function renderPortfoliosOverview(overviewData) {
    const card = document.getElementById('portfolios-overview-card');
    const tbody = document.getElementById('portfolios-overview-body');
    if (!card || !tbody) return;

    card.style.display = '';

    if (!overviewData || overviewData.length === 0) {
        tbody.innerHTML = '<tr class="empty-row"><td colspan="8">No portfolios found.</td></tr>';
        return;
    }

    const fmt = (val, currency) => {
        const sym = currency === 'EUR' ? '€' : '$';
        return val === null ? '—' : `${sym}${Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };
    const fmtPct = val => val === null ? '' : `${val >= 0 ? '+' : ''}${val.toFixed(2)}%`;
    const cc = val => val === null ? '' : val >= 0 ? 'positive' : 'negative';
    const sign = val => val !== null && val >= 0 ? '+' : '';

    tbody.innerHTML = overviewData.map(p => `
        <tr class="overview-portfolio-row" style="cursor:pointer" onclick="switchToPortfolio(${p.id})">
            <td class="overview-drag-handle">⠿</td>
            <td class="overview-name-cell">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="14" height="14" style="opacity:0.5;margin-right:6px;flex-shrink:0"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>
                ${p.name}
            </td>
            <td class="text-right">${p.symbolCount}</td>
            <td class="text-right">${fmt(p.costBasis, p.currency)}</td>
            <td class="text-right">${fmt(p.marketValue, p.currency)}</td>
            <td class="text-right ${cc(p.dayChange)}">
                ${p.dayChange === null ? '—' : `<div>${sign(p.dayChange)}${fmt(p.dayChange, p.currency)}</div><div class="sub-pct">${fmtPct(p.dayChangePct)}</div>`}
            </td>
            <td class="text-right ${cc(p.unrealizedGain)}">
                ${p.unrealizedGain === null ? '—' : `<div>${sign(p.unrealizedGain)}${fmt(p.unrealizedGain, p.currency)}</div><div class="sub-pct">${fmtPct(p.unrealizedGainPct)}</div>`}
            </td>
            <td class="text-right ${cc(p.realizedGain)}">
                ${p.realizedGain === null ? '—' : `<div>${sign(p.realizedGain)}${fmt(p.realizedGain, p.currency)}</div><div class="sub-pct">${fmtPct(p.realizedGainPct)}</div>`}
            </td>
        </tr>
    `).join('');
}

function switchToPortfolio(id) {
    const sel = document.getElementById('portfolio-selector');
    if (!sel) return;
    sel.value = id;
    sel.dispatchEvent(new Event('change'));
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

function renderYearlyStatsTable() {
    const tbody = document.getElementById('yearly-stats-body');
    if (!tbody) return;

    if (yearlyStats.length === 0) {
        tbody.innerHTML = '<tr class="empty-row"><td colspan="7">No yearly data available.</td></tr>';
        return;
    }

    const cc = v => v >= 0 ? 'positive' : 'negative';
    const { monthly, txByMonth } = computeMonthlyStats();

    // Group months by year
    const monthsByYear = {};
    Object.keys(monthly).sort().forEach(m => {
        const year = m.substring(0, 4);
        if (!monthsByYear[year]) monthsByYear[year] = [];
        monthsByYear[year].push(m);
    });

    let html = '';

    yearlyStats.forEach(y => {
        const netInvested = y.invested - y.sold;
        const realizedGain = y.realizedGain || 0;
        const realizedPct = y.realizedGainPercent || 0;

        // Year row
        html += `
            <tr class="yearly-row" data-year="${y.year}">
                <td class="mono"><span class="expand-icon">&#9654;</span> ${y.year}</td>
                <td class="text-right mono">${formatCurrency(y.invested)}</td>
                <td class="text-right mono ${cc(y.sold)}">${formatCurrency(y.sold)}</td>
                <td class="text-right mono ${cc(netInvested)}">${netInvested >= 0 ? '' : '-'}${formatCurrency(Math.abs(netInvested))}</td>
                <td class="text-right mono ${cc(realizedGain)}">${realizedGain >= 0 ? '+' : '-'}${formatCurrency(Math.abs(realizedGain))} (${realizedPct >= 0 ? '+' : ''}${realizedPct.toFixed(2)}%)</td>
                <td class="text-right mono ${y.dividends > 0 ? 'positive' : ''}">${formatCurrency(y.dividends)}</td>
                <td class="text-right mono">${y.transactions}</td>
            </tr>
        `;

        // Month rows for this year
        const months = (monthsByYear[y.year] || []).sort().reverse();
        months.forEach(m => {
            const ms = monthly[m];
            const mNet = ms.invested - ms.sold;
            const mRealPct = ms.invested > 0 ? (ms.realizedGain / ms.invested) * 100 : 0;
            const monthIdx = parseInt(m.substring(5, 7)) - 1;
            const monthName = MONTH_NAMES[monthIdx] || m;

            html += `
                <tr class="monthly-row" data-year="${y.year}" data-month="${m}" style="display: none;">
                    <td class="mono" style="padding-left: 2.5rem;"><span class="expand-icon">&#9654;</span> ${monthName}</td>
                    <td class="text-right mono">${formatCurrency(ms.invested)}</td>
                    <td class="text-right mono ${cc(ms.sold)}">${formatCurrency(ms.sold)}</td>
                    <td class="text-right mono ${cc(mNet)}">${mNet >= 0 ? '' : '-'}${formatCurrency(Math.abs(mNet))}</td>
                    <td class="text-right mono ${cc(ms.realizedGain)}">${ms.realizedGain >= 0 ? '+' : '-'}${formatCurrency(Math.abs(ms.realizedGain))} (${mRealPct >= 0 ? '+' : ''}${mRealPct.toFixed(2)}%)</td>
                    <td class="text-right mono ${ms.dividends > 0 ? 'positive' : ''}">${formatCurrency(ms.dividends)}</td>
                    <td class="text-right mono">${ms.transactions}</td>
                </tr>
            `;

            // Transaction rows for this month
            const txs = (txByMonth[m] || []).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
            txs.forEach(tx => {
                const txTotal = tx.type === 'dividend' ? (tx.price || 0) : ((tx.shares || 0) * (tx.price || 0));
                const txClass = tx.type === 'buy' ? '' : (tx.type === 'sell' ? 'positive' : 'positive');
                const typeLabel = tx.type.charAt(0).toUpperCase() + tx.type.slice(1);
                html += `
                    <tr class="transaction-row" data-month="${m}" data-tx-id="${tx.id}" style="display: none; cursor: pointer;" title="Click to edit">
                        <td class="mono" style="padding-left: 4.5rem;">${tx.date}</td>
                        <td><span class="tx-type ${tx.type}">${typeLabel}</span></td>
                        <td class="mono">${tx.symbol}</td>
                        <td class="text-right mono">${tx.shares ? tx.shares + ' @ ' + formatCurrency(tx.price, tx.currency) : formatCurrency(tx.price, tx.currency)}</td>
                        <td class="text-right mono">${formatCurrency(tx.commission || 0, tx.currency)}</td>
                        <td class="text-right mono ${txClass}">${formatCurrency(txTotal, tx.currency)}</td>
                        <td></td>
                    </tr>
                `;
            });
        });
    });

    // Totals row
    const totInvested = yearlyStats.reduce((s, y) => s + y.invested, 0);
    const totSold = yearlyStats.reduce((s, y) => s + y.sold, 0);
    const totNet = totInvested - totSold;
    const totRealized = yearlyStats.reduce((s, y) => s + (y.realizedGain || 0), 0);
    const totRealizedPct = totInvested > 0 ? (totRealized / totInvested) * 100 : 0;
    const totDividends = yearlyStats.reduce((s, y) => s + y.dividends, 0);
    const totTransactions = yearlyStats.reduce((s, y) => s + y.transactions, 0);

    html += `
        <tr class="holdings-total-row">
            <td class="mono"><strong>Total</strong></td>
            <td class="text-right mono"><strong>${formatCurrency(totInvested)}</strong></td>
            <td class="text-right mono ${cc(totSold)}"><strong>${formatCurrency(totSold)}</strong></td>
            <td class="text-right mono ${cc(totNet)}"><strong>${totNet >= 0 ? '' : '-'}${formatCurrency(Math.abs(totNet))}</strong></td>
            <td class="text-right mono ${cc(totRealized)}"><strong>${totRealized >= 0 ? '+' : '-'}${formatCurrency(Math.abs(totRealized))} (${totRealizedPct >= 0 ? '+' : ''}${totRealizedPct.toFixed(2)}%)</strong></td>
            <td class="text-right mono ${totDividends > 0 ? 'positive' : ''}"><strong>${formatCurrency(totDividends)}</strong></td>
            <td class="text-right mono"><strong>${totTransactions}</strong></td>
        </tr>
    `;

    tbody.innerHTML = html;

    // Year row click handlers
    tbody.querySelectorAll('.yearly-row').forEach(row => {
        row.addEventListener('click', () => {
            const year = row.dataset.year;
            const icon = row.querySelector('.expand-icon');
            const monthRows = tbody.querySelectorAll(`.monthly-row[data-year="${year}"]`);
            const isExpanded = icon.classList.contains('expanded');

            icon.classList.toggle('expanded');

            monthRows.forEach(mr => {
                mr.style.display = isExpanded ? 'none' : '';
                if (isExpanded) {
                    // Collapse month's transactions too
                    const mIcon = mr.querySelector('.expand-icon');
                    if (mIcon) mIcon.classList.remove('expanded');
                    const month = mr.dataset.month;
                    tbody.querySelectorAll(`.transaction-row[data-month="${month}"]`).forEach(tr => {
                        tr.style.display = 'none';
                    });
                }
            });
        });
    });

    // Month row click handlers
    tbody.querySelectorAll('.monthly-row').forEach(row => {
        row.addEventListener('click', (e) => {
            e.stopPropagation();
            const month = row.dataset.month;
            const icon = row.querySelector('.expand-icon');
            const txRows = tbody.querySelectorAll(`.transaction-row[data-month="${month}"]`);
            const isExpanded = icon.classList.contains('expanded');

            icon.classList.toggle('expanded');
            txRows.forEach(tr => {
                tr.style.display = isExpanded ? 'none' : '';
            });
        });
    });

    // Transaction row click handlers — open edit modal
    tbody.querySelectorAll('.transaction-row').forEach(row => {
        row.addEventListener('click', (e) => {
            e.stopPropagation();
            const txId = parseInt(row.dataset.txId);
            if (txId) editTransaction(txId);
        });
    });
}

function renderIncomeByStock() {
    const tbody = document.getElementById('income-by-stock-body');
    if (!tbody || holdings.length === 0) {
        if (tbody) tbody.innerHTML = '<tr class="empty-row"><td colspan="6">No holdings yet.</td></tr>';
        return;
    }

    const totalAnnual = holdings.reduce((sum, h) => sum + (h.value * h.dividendYield / 100), 0);

    tbody.innerHTML = holdings.filter(h => h.dividendYield > 0).map(h => {
        const annualIncome = h.value * h.dividendYield / 100;
        const pctOfTotal = totalAnnual > 0 ? (annualIncome / totalAnnual * 100).toFixed(1) : 0;
        return `
            <tr>
                <td class="symbol">${h.symbol}</td>
                <td>${h.name}</td>
                <td class="text-right mono">${h.shares.toFixed(2)}</td>
                <td class="text-right mono">${h.dividendYield.toFixed(2)}%</td>
                <td class="text-right mono">${formatCurrency(annualIncome, h.currency)}</td>
                <td class="text-right mono">${pctOfTotal}%</td>
            </tr>
        `;
    }).join('');
}

function updateMetrics() {
    setText('metric-total-value', formatCurrency(stats.totalValue || 0));
    setText('metric-cost-basis', formatCurrency(stats.totalCost || 0));

    const gain = stats.totalGain || 0;
    const gainEl = document.getElementById('metric-unrealized-gain');
    if (gainEl) {
        gainEl.textContent = `${gain >= 0 ? '+' : ''}${formatCurrency(gain)}`;
        gainEl.className = `metric-value ${gain >= 0 ? 'positive' : 'negative'}`;
    }

    const badgeEl = document.getElementById('metric-gain-badge');
    if (badgeEl) {
        badgeEl.textContent = gain >= 0 ? 'Profit' : 'Loss';
        badgeEl.className = `metric-badge ${gain >= 0 ? 'good' : 'bad'}`;
    }

    const returnPct = stats.totalGainPercent || 0;
    const returnEl = document.getElementById('metric-return-pct');
    if (returnEl) {
        returnEl.textContent = `${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%`;
        returnEl.className = `metric-value ${returnPct >= 0 ? 'positive' : 'negative'}`;
    }

    setText('metric-div-yield', `${(stats.dividendYield || 0).toFixed(2)}%`);
    setText('metric-annual-income', formatCurrency(stats.annualDividends || 0));
    setText('metric-holdings-count', stats.holdingsCount || 0);
    setText('metric-monthly-income', formatCurrency((stats.annualDividends || 0) / 12));
}

function updateIncomeStats() {
    const dividendTxs = transactions.filter(t => t.type === 'dividend');
    const totalReceived = dividendTxs.reduce((sum, d) => sum + d.price, 0);
    setText('income-total-received', formatCurrency(totalReceived));
    setText('income-total-count', `${dividendTxs.length} payments`);
    setText('income-projected-annual', formatCurrency(stats.annualDividends || 0));
}

// ============ Event Listeners ============

function initEventListeners() {
    elements.portfolioSelector.addEventListener('change', async (e) => {
        currentPortfolioId = e.target.value === 'all' ? 'all' : parseInt(e.target.value);
        await loadPortfolioData();
    });

    document.getElementById('btn-new-portfolio').addEventListener('click', () => {
        document.getElementById('portfolio-name-input').value = '';
        document.getElementById('modal-portfolio-title').textContent = 'Create Portfolio';
        document.getElementById('btn-submit-portfolio').textContent = 'Create Portfolio';
        document.getElementById('portfolio-edit-id').value = '';
        openModal('modal-portfolio');
    });

    document.getElementById('btn-edit-portfolio').addEventListener('click', () => {
        if (currentPortfolioId === 'all') { showToast('Cannot edit All Portfolios view', 'error'); return; }
        const portfolio = portfolios.find(p => p.id === currentPortfolioId);
        if (portfolio) {
            document.getElementById('portfolio-name-input').value = portfolio.name;
            document.getElementById('modal-portfolio-title').textContent = 'Edit Portfolio';
            document.getElementById('btn-submit-portfolio').textContent = 'Save Changes';
            document.getElementById('portfolio-edit-id').value = currentPortfolioId;
            openModal('modal-portfolio');
        }
    });

    document.getElementById('btn-delete-portfolio').addEventListener('click', async () => {
        if (currentPortfolioId === 'all') { showToast('Cannot delete All Portfolios view', 'error'); return; }
        const portfolio = portfolios.find(p => p.id === currentPortfolioId);
        if (!portfolio) return;
        if (confirm(`Are you sure you want to delete "${portfolio.name}"?\n\nThis will also delete all transactions.`)) {
            try {
                await api(`/portfolios/${currentPortfolioId}`, { method: 'DELETE' });
                showToast('Portfolio deleted!', 'success');
                await loadPortfolios();
            } catch (error) { showToast(error.message, 'error'); }
        }
    });

    // Clone portfolio
    const cloneBtn = document.getElementById('btn-clone-portfolio');
    if (cloneBtn) {
        cloneBtn.addEventListener('click', async () => {
            if (currentPortfolioId === 'all') { showToast('Select a specific portfolio to clone', 'error'); return; }
            const portfolio = portfolios.find(p => p.id === currentPortfolioId);
            if (!portfolio) return;
            const newName = prompt('Enter name for cloned portfolio:', `${portfolio.name} (Copy)`);
            if (!newName?.trim()) return;
            try {
                const newPortfolio = await api('/portfolios', { method: 'POST', body: JSON.stringify({ name: newName.trim() }) });
                const txToCopy = transactions.filter(t => t.portfolio_id === currentPortfolioId);
                for (const tx of txToCopy) {
                    await api('/transactions', { method: 'POST', body: JSON.stringify({ portfolio_id: newPortfolio.id, symbol: tx.symbol, name: tx.name, type: tx.type, shares: tx.shares, price: tx.price, commission: tx.commission || 0, date: tx.date, dividend_yield: tx.dividend_yield || 0, current_price: tx.current_price || tx.price }) });
                }
                portfolios.push(newPortfolio);
                renderPortfolioSelector();
                elements.portfolioSelector.value = newPortfolio.id;
                currentPortfolioId = newPortfolio.id;
                await loadPortfolioData();
                showToast(`Cloned "${newName}" with ${txToCopy.length} transactions!`, 'success');
            } catch (error) { showToast(error.message, 'error'); }
        });
    }

    // Show sold toggle
    const showSoldToggle = document.getElementById('show-sold-toggle');
    if (showSoldToggle) {
        showSoldToggle.addEventListener('change', async () => {
            showSoldHoldings = showSoldToggle.checked;
            await loadPortfolioData();
        });
    }

    document.getElementById('btn-add-transaction').addEventListener('click', () => openTransactionModal());
    document.getElementById('btn-add-transaction-2').addEventListener('click', () => openTransactionModal());

    document.getElementById('btn-refresh-prices').addEventListener('click', async () => {
        const btn = document.getElementById('btn-refresh-prices');
        btn.disabled = true;
        try { await refreshLivePrices(); }
        finally {
            btn.disabled = false;
            btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`;
        }
    });

    elements.transactionFilter.addEventListener('change', (e) => { txCurrentPage = 1; renderTransactionsTable(e.target.value); });

    // Transaction search
    const txSearchInput = document.getElementById('tx-search-input');
    if (txSearchInput) {
        txSearchInput.addEventListener('input', (e) => {
            txSearchQuery = e.target.value;
            txCurrentPage = 1;
            renderTransactionsTable(elements.transactionFilter.value);
        });
    }

    // Transaction sort
    document.querySelectorAll('.tx-sortable').forEach(th => {
        th.addEventListener('click', () => {
            const field = th.dataset.sort;
            if (txSortField === field) { txSortAsc = !txSortAsc; } else { txSortField = field; txSortAsc = true; }
            // Update sort icons
            document.querySelectorAll('.tx-sortable').forEach(el => el.classList.remove('active', 'asc'));
            th.classList.add('active');
            if (txSortAsc) th.classList.add('asc');
            renderTransactionsTable(elements.transactionFilter.value);
        });
    });

    // Transaction page size
    const txPageSize = document.getElementById('tx-page-size');
    if (txPageSize) {
        txPageSize.addEventListener('change', () => { txCurrentPage = 1; renderTransactionsTable(elements.transactionFilter.value); });
    }

    // Export button
    const btnExport = document.getElementById('btn-export');
    if (btnExport) {
        btnExport.addEventListener('click', () => exportPortfolio());
    }

    // CSV Import button -> open modal
    const btnImportCsv = document.getElementById('btn-import-csv');
    if (btnImportCsv) {
        btnImportCsv.addEventListener('click', () => {
            if (currentPortfolioId === 'all') {
                showToast('Select a specific portfolio to import into', 'error');
                return;
            }
            // Reset modal state
            const fileInput = document.getElementById('csv-file-input');
            if (fileInput) fileInput.value = '';
            setText('csv-file-name', '');
            const preview = document.getElementById('csv-preview');
            if (preview) preview.style.display = 'none';
            const confirmBtn = document.getElementById('btn-confirm-import');
            if (confirmBtn) confirmBtn.disabled = true;
            openModal('modal-csv-import');
        });
    }

    // CSV file input change
    const csvFileInput = document.getElementById('csv-file-input');
    if (csvFileInput) {
        csvFileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) handleCSVFileSelected(file);
        });
    }

    // CSV upload area drag and drop
    const csvUploadArea = document.getElementById('csv-upload-area');
    if (csvUploadArea) {
        csvUploadArea.addEventListener('dragover', (e) => { e.preventDefault(); csvUploadArea.classList.add('drag-over'); });
        csvUploadArea.addEventListener('dragleave', () => csvUploadArea.classList.remove('drag-over'));
        csvUploadArea.addEventListener('drop', (e) => {
            e.preventDefault();
            csvUploadArea.classList.remove('drag-over');
            const file = e.dataTransfer.files[0];
            if (file && file.name.endsWith('.csv')) handleCSVFileSelected(file);
            else showToast('Please drop a .csv file', 'error');
        });
    }

    // CSV confirm import
    const btnConfirmImport = document.getElementById('btn-confirm-import');
    if (btnConfirmImport) {
        btnConfirmImport.addEventListener('click', async () => {
            const fileInput = document.getElementById('csv-file-input');
            if (fileInput?.files[0]) {
                await importCSV(fileInput.files[0]);
                closeModal('modal-csv-import');
            }
        });
    }

    // Portfolio form
    document.getElementById('form-portfolio').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = document.getElementById('portfolio-name-input').value.trim();
        const editId = document.getElementById('portfolio-edit-id').value;
        if (!name) return;
        try {
            if (editId) {
                await api(`/portfolios/${editId}`, { method: 'PUT', body: JSON.stringify({ name }) });
                const portfolio = portfolios.find(p => p.id === parseInt(editId));
                if (portfolio) portfolio.name = name;
                renderPortfolioSelector();
                elements.portfolioSelector.value = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
                elements.portfolioName.textContent = name;
                await loadPortfolioData();
                showToast('Portfolio updated!', 'success');
            } else {
                const portfolio = await api('/portfolios', { method: 'POST', body: JSON.stringify({ name }) });
                portfolios.push(portfolio);
                renderPortfolioSelector();
                elements.portfolioSelector.value = portfolio.id;
                currentPortfolioId = portfolio.id;
                await loadPortfolioData();
                showToast('Portfolio created!', 'success');
            }
            closeModal('modal-portfolio');
        } catch (error) { showToast(error.message, 'error'); }
    });

    document.getElementById('form-transaction').addEventListener('submit', handleTransactionSubmit);
    document.getElementById('form-update-price').addEventListener('submit', handleUpdatePrice);

    document.getElementById('tx-type').addEventListener('change', updateTransactionTotal);
    ['tx-shares', 'tx-price', 'tx-commission'].forEach(id => {
        document.getElementById(id).addEventListener('input', updateTransactionTotal);
    });

    // Time filters for growth charts
    document.querySelectorAll('.time-filter').forEach(btn => {
        btn.addEventListener('click', async () => {
            const parent = btn.closest('.chart-controls-row');
            if (parent) parent.querySelectorAll('.time-filter').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            const period = btn.dataset.period;
            const card = btn.closest('.growth-card');
            if (card) {
                const canvas = card.querySelector('canvas');
                if (canvas?.id === 'portfolio-value-chart') await renderPortfolioValueChart(period);
                else if (canvas?.id === 'portfolio-performance-chart') await renderPortfolioPerformanceChart(period);
            }
        });
    });

    // Calendar date range pickers
    document.querySelectorAll('.btn-calendar').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showDateRangePicker(btn);
        });
    });

    // Benchmark selector button
    document.querySelector('.btn-select-benchmark')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBenchmarkPicker();
    });

    // Compare/Disable button for performance chart
    document.getElementById('btn-compare-benchmark')?.addEventListener('click', () => {
        performanceBenchmarkActive = !performanceBenchmarkActive;
        document.getElementById('btn-compare-benchmark').textContent = performanceBenchmarkActive ? 'Disable' : 'Compare';
        const active = document.querySelector('#portfolio-performance-chart')?.closest('.growth-card')?.querySelector('.time-filter.active[data-period]');
        renderPortfolioPerformanceChart(active?.dataset.period || '1y');
    });
}

function updateTransactionTotal() {
    const shares = parseFloat(document.getElementById('tx-shares').value) || 0;
    const price = parseFloat(document.getElementById('tx-price').value) || 0;
    const commission = parseFloat(document.getElementById('tx-commission').value) || 0;
    const cur = document.getElementById('tx-currency').value || 'USD';
    document.getElementById('tx-total').textContent = formatCurrency((shares * price) + commission, cur);
}

// ============ Modal Functions ============

function initModals() {
    document.querySelectorAll('[data-close-modal]').forEach(btn => {
        btn.addEventListener('click', () => { const modal = btn.closest('.modal'); if (modal) modal.classList.remove('active'); });
    });
    document.querySelectorAll('.modal').forEach(modal => {
        modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
    });
}

function openModal(id) { document.getElementById(id).classList.add('active'); }
function closeModal(id) { document.getElementById(id).classList.remove('active'); }

function openTransactionModal(type = 'buy') {
    document.getElementById('tx-id').value = '';
    document.getElementById('modal-transaction-title').textContent = 'Add Transaction';
    document.getElementById('btn-submit-tx').textContent = 'Add Transaction';
    document.getElementById('tx-type').value = type;
    document.getElementById('tx-date').value = new Date().toISOString().split('T')[0];
    document.getElementById('tx-symbol').value = '';
    document.getElementById('tx-name').value = '';
    document.getElementById('tx-shares').value = '';
    document.getElementById('tx-shares').disabled = false;
    document.getElementById('tx-price').value = '';
    document.getElementById('tx-current-price').value = '';
    document.getElementById('tx-commission').value = '';
    document.getElementById('tx-dividend-yield').value = '';
    document.getElementById('tx-currency').value = 'USD';
    document.getElementById('tx-price-label').textContent = 'Price per Share';
    document.getElementById('tx-total').textContent = '$0.00';
    document.getElementById('btn-delete-tx').style.display = 'none';
    document.getElementById('tx-portfolio-row').style.display = 'none';
    openModal('modal-transaction');
}

async function editTransaction(id) {
    const tx = transactions.find(t => t.id === id);
    if (!tx) return;
    document.getElementById('tx-id').value = id;
    document.getElementById('modal-transaction-title').textContent = 'Edit Transaction';
    document.getElementById('btn-submit-tx').textContent = 'Save Changes';
    document.getElementById('tx-type').value = tx.type;
    document.getElementById('tx-date').value = tx.date;
    document.getElementById('tx-symbol').value = tx.symbol;
    document.getElementById('tx-name').value = tx.name;
    document.getElementById('tx-shares').value = tx.shares || '';
    document.getElementById('tx-shares').disabled = tx.type === 'dividend';
    document.getElementById('tx-price').value = tx.price;
    document.getElementById('tx-current-price').value = tx.current_price || '';
    document.getElementById('tx-commission').value = tx.commission || '';
    document.getElementById('tx-dividend-yield').value = tx.dividend_yield || '';
    document.getElementById('tx-currency').value = tx.currency || 'USD';
    document.getElementById('tx-price-label').textContent = tx.type === 'dividend' ? 'Amount' : 'Price per Share';
    updateTransactionTotal();
    const deleteBtn = document.getElementById('btn-delete-tx');
    deleteBtn.style.display = '';
    deleteBtn.onclick = () => { closeModal('modal-transaction'); confirmDeleteTransaction(id); };
    // Populate portfolio selector
    if (portfolios.length > 1) {
        const portfolioSelect = document.getElementById('tx-portfolio');
        portfolioSelect.innerHTML = portfolios.map(p =>
            `<option value="${p.id}" ${p.id === tx.portfolio_id ? 'selected' : ''}>${p.name}</option>`
        ).join('');
        document.getElementById('tx-portfolio-row').style.display = '';
    } else {
        document.getElementById('tx-portfolio-row').style.display = 'none';
    }
    openModal('modal-transaction');
}

async function handleTransactionSubmit(e) {
    e.preventDefault();
    const id = document.getElementById('tx-id').value;
    const portfolioRow = document.getElementById('tx-portfolio-row');
    const selectedPortfolioId = (id && portfolioRow.style.display !== 'none')
        ? parseInt(document.getElementById('tx-portfolio').value)
        : currentPortfolioId;
    const data = {
        portfolio_id: selectedPortfolioId,
        type: document.getElementById('tx-type').value,
        symbol: document.getElementById('tx-symbol').value.toUpperCase(),
        name: document.getElementById('tx-name').value,
        shares: parseFloat(document.getElementById('tx-shares').value) || null,
        price: parseFloat(document.getElementById('tx-price').value),
        current_price: parseFloat(document.getElementById('tx-current-price').value) || null,
        dividend_yield: parseFloat(document.getElementById('tx-dividend-yield').value) || 0,
        commission: parseFloat(document.getElementById('tx-commission').value) || 0,
        currency: document.getElementById('tx-currency').value || 'USD',
        date: document.getElementById('tx-date').value
    };
    try {
        if (id) { await api(`/transactions/${id}`, { method: 'PUT', body: JSON.stringify(data) }); showToast('Transaction updated!', 'success'); }
        else { await api('/transactions', { method: 'POST', body: JSON.stringify(data) }); showToast('Transaction added!', 'success'); }
        closeModal('modal-transaction');
        await loadPortfolioData();
    } catch (error) { showToast(error.message, 'error'); }
}

function openUpdatePriceModal(symbol, currentPrice, dividendYield) {
    document.getElementById('update-price-symbol').textContent = symbol;
    document.getElementById('update-symbol').value = symbol;
    document.getElementById('update-current-price').value = currentPrice;
    document.getElementById('update-dividend-yield').value = dividendYield;
    openModal('modal-update-price');
}

async function handleUpdatePrice(e) {
    e.preventDefault();
    const symbol = document.getElementById('update-symbol').value;
    const currentPrice = parseFloat(document.getElementById('update-current-price').value);
    const dividendYield = parseFloat(document.getElementById('update-dividend-yield').value) || 0;
    try {
        await api(`/transactions/price/${currentPortfolioId}/${symbol}`, { method: 'PUT', body: JSON.stringify({ current_price: currentPrice, dividend_yield: dividendYield }) });
        closeModal('modal-update-price');
        await loadPortfolioData();
        showToast('Price updated!', 'success');
    } catch (error) { showToast(error.message, 'error'); }
}

let deleteTarget = null;

function confirmDeleteTransaction(id) {
    deleteTarget = { type: 'transaction', id };
    document.getElementById('confirm-message').textContent = 'Are you sure you want to delete this transaction?';
    openModal('modal-confirm');
}

document.getElementById('btn-confirm-delete').addEventListener('click', async () => {
    if (!deleteTarget) return;
    try {
        if (deleteTarget.type === 'transaction') {
            await api(`/transactions/${deleteTarget.id}`, { method: 'DELETE' });
            showToast('Transaction deleted!', 'success');
        } else if (deleteTarget.type === 'holding') {
            const symbolTxs = transactions.filter(t => t.symbol === deleteTarget.symbol);
            for (const tx of symbolTxs) await api(`/transactions/${tx.id}`, { method: 'DELETE' });
            showToast(`Deleted all transactions for ${deleteTarget.symbol}!`, 'success');
        }
        closeModal('modal-confirm');
        deleteTarget = null;
        await loadPortfolioData();
    } catch (error) { showToast(error.message, 'error'); }
});

// ============ Tab Navigation ============

function initTabs() {
    const tabs = document.querySelectorAll('.tab');
    const contents = document.querySelectorAll('.tab-content');
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const targetId = tab.dataset.tab;
            tabs.forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            contents.forEach(c => c.classList.remove('active'));
            document.getElementById(targetId).classList.add('active');
            setTimeout(() => {
                if (targetId === 'diversification') initDiversificationCharts();
                else if (targetId === 'dividends') initDividendCharts();
                else if (targetId === 'growth') initGrowthCharts();
                else if (targetId === 'income') initIncomeChart();
                else if (targetId === 'cash') loadCashTab();
                else if (targetId === 'invested') loadInvestedTab();
            }, 100);
        });
    });
}

// ============ Charts ============

const CHART_COLORS = {
    palette: ['rgba(99,102,241,0.8)', 'rgba(34,197,94,0.8)', 'rgba(168,85,247,0.8)', 'rgba(249,115,22,0.8)', 'rgba(239,68,68,0.8)', 'rgba(234,179,8,0.8)', 'rgba(6,182,212,0.8)', 'rgba(236,72,153,0.8)', 'rgba(20,184,166,0.8)', 'rgba(99,102,241,0.6)', 'rgba(34,197,94,0.6)', 'rgba(168,85,247,0.6)', 'rgba(249,115,22,0.6)', 'rgba(239,68,68,0.6)', 'rgba(234,179,8,0.6)'],
    blue: 'rgba(99,102,241,0.8)',
    green: 'rgba(34,197,94,0.8)',
    orange: 'rgba(249,115,22,0.8)'
};

function destroyChart(canvas) {
    if (!canvas) return;
    const existing = Chart.getChart(canvas);
    if (existing) existing.destroy();
}

function initCharts() {
    initDiversificationCharts();
    initDividendCharts();
    initGrowthCharts();
    initIncomeChart();
}

// ========== DIVERSIFICATION CHARTS ==========

let allHoldingsChart = null;
let categoryChart = null;
let currentDivCategory = 'sectors';
let divSectorMap = {};
let divCountryMap = {};

async function initDiversificationCharts() {
    if (holdings.length === 0) return;
    renderAllHoldingsChart();
    initDivTabs();

    // Fetch sector/country data from backend (also triggers Yahoo Finance fetch+store for missing symbols)
    try {
        const portfolioParam = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
        const divData = await api(`/portfolios/${portfolioParam}/diversification`);
        divSectorMap = {};
        divCountryMap = {};
        (divData.topHoldings || []).forEach(h => {
            if (h.sector)  divSectorMap[h.symbol]  = h.sector;
            if (h.country) divCountryMap[h.symbol] = h.country;
        });
    } catch (e) { /* non-fatal */ }

    renderCategoryChart(currentDivCategory);
}

function renderAllHoldingsChart() {
    // Merge holdings that represent the same company (e.g. NVO + NOV.DE, ORCL + ORC.DE)
    const groupMap = new Map();
    holdings.forEach(h => {
        const key = getNameGroupKey(h.name);
        if (groupMap.has(key)) {
            const g = groupMap.get(key);
            g.value += h.value;
            g.symbols.push(h.symbol);
        } else {
            groupMap.set(key, { symbol: h.symbol, name: h.name, value: h.value, symbols: [h.symbol] });
        }
    });
    const grouped = [...groupMap.values()].sort((a, b) => b.value - a.value);
    const totalValue = grouped.reduce((sum, g) => sum + g.value, 0);
    const colors = CHART_COLORS.palette.slice(0, grouped.length);

    const legendEl = document.getElementById('all-holdings-legend');
    if (legendEl) {
        legendEl.innerHTML = grouped.map((g, i) => {
            const pct = totalValue > 0 ? (g.value / totalValue * 100).toFixed(2) : 0;
            const symbolLabel = g.symbols.length > 1 ? `${g.symbol} <span class="legend-sub-symbols">${g.symbols.join(', ')}</span>` : g.symbol;
            return `<div class="div-legend-item"><span class="div-legend-color" style="background: ${colors[i % colors.length]}"></span><span class="div-legend-symbol">${symbolLabel}</span><span class="div-legend-name">${g.name}</span><span class="div-legend-pct">${pct}%</span></div>`;
        }).join('');
    }

    const canvas = document.getElementById('all-holdings-chart');
    if (!canvas) return;
    if (allHoldingsChart) allHoldingsChart.destroy();

    const chartLabels = grouped.map(g => g.symbols.length > 1 ? `${g.symbol} (${g.symbols.join('+')})` : g.symbol);
    allHoldingsChart = new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: { labels: chartLabels, datasets: [{ data: grouped.map(g => g.value), backgroundColor: colors, borderWidth: 0, hoverOffset: 8 }] },
        options: { responsive: true, maintainAspectRatio: true, cutout: '60%', plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.label}: ${formatCurrency(c.raw)} (${(c.raw / totalValue * 100).toFixed(2)}%)` } } } }
    });
}

function initDivTabs() {
    document.querySelectorAll('.div-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.div-tab').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            currentDivCategory = tab.dataset.category;
            renderCategoryChart(currentDivCategory);
        });
    });

    ['reveal-funds', 'show-buy-in', 'show-holdings-toggle'].forEach(id => {
        document.getElementById(id)?.addEventListener('change', () => renderCategoryChart(currentDivCategory));
    });
}

function renderCategoryChart(category) {
    const revealFunds   = document.getElementById('reveal-funds')?.checked ?? true;
    const showHoldings  = document.getElementById('show-holdings-toggle')?.checked ?? true;
    const showBuyIn     = document.getElementById('show-buy-in')?.checked ?? false;

    const data = getCategoryData(category, { revealFunds });
    const totalValue = data.reduce((sum, item) => sum + item.value, 0);
    const equalTarget = data.length > 0 ? totalValue / data.length : 0;

    const titleMap = { sectors: 'Sectors', classes: 'Asset classes', currencies: 'Currencies', regions: 'Regions', countries: 'Countries' };
    setText('category-title', titleMap[category] || 'Categories');

    const legendEl = document.getElementById('category-legend');
    if (legendEl) {
        legendEl.innerHTML = data.map(item => {
            const pct = totalValue > 0 ? (item.value / totalValue * 100) : 0;

            const chips = showHoldings
                ? `<div class="div-category-chips">${
                    item.holdings.slice(0, 10).map(h => {
                        const hPct = item.value > 0 ? (h.value / item.value * 100).toFixed(1) : 0;
                        return `<span class="div-holding-chip">${h.symbol} ${hPct}%</span>`;
                    }).join('')
                  }</div>`
                : '';

            const buyInAmt = equalTarget - item.value;
            const buyInBadge = showBuyIn && buyInAmt > 1
                ? `<span class="div-buy-in-badge">+${formatCurrency(buyInAmt)}</span>`
                : '';

            return `<div class="div-category-item">
                <span class="div-category-dot" style="background: ${item.color}; margin-top: 3px; flex-shrink: 0;"></span>
                <div class="div-category-main">
                    <div class="div-category-row">
                        <span class="div-category-name">${item.name}</span>
                        <span class="div-category-pct">${pct.toFixed(1)}%${buyInBadge}</span>
                        <div class="div-category-bar"><div class="div-category-bar-fill" style="width: ${pct}%; background: ${item.color}"></div></div>
                    </div>
                    ${chips}
                </div>
            </div>`;
        }).join('');
    }

    const canvas = document.getElementById('category-chart');
    if (!canvas) return;
    if (categoryChart) categoryChart.destroy();

    categoryChart = new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: { labels: data.map(d => d.name), datasets: [{ data: data.map(d => d.value), backgroundColor: data.map(d => d.color), borderWidth: 0, hoverOffset: 8 }] },
        options: { responsive: true, maintainAspectRatio: true, cutout: '60%', plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.label}: ${formatCurrency(c.raw)} (${(c.raw / totalValue * 100).toFixed(1)}%)` } } } }
    });
}

function getCategoryData(category, opts = {}) {
    const { revealFunds = true } = opts;
    const countryToRegion = {
        'United States': 'North America', 'Canada': 'North America', 'Mexico': 'North America',
        'Germany': 'Europe', 'France': 'Europe', 'United Kingdom': 'Europe', 'Denmark': 'Europe',
        'Sweden': 'Europe', 'Netherlands': 'Europe', 'Switzerland': 'Europe', 'Norway': 'Europe',
        'Spain': 'Europe', 'Italy': 'Europe', 'Finland': 'Europe', 'Belgium': 'Europe',
        'Austria': 'Europe', 'Portugal': 'Europe', 'Luxembourg': 'Europe',
        'China': 'Asia', 'Japan': 'Asia', 'South Korea': 'Asia', 'India': 'Asia',
        'Taiwan': 'Asia', 'Hong Kong': 'Asia', 'Singapore': 'Asia', 'Thailand': 'Asia',
        'Australia': 'Asia Pacific', 'New Zealand': 'Asia Pacific',
        'Brazil': 'Latin America', 'Argentina': 'Latin America', 'Chile': 'Latin America',
        'Israel': 'Middle East', 'Saudi Arabia': 'Middle East', 'United Arab Emirates': 'Middle East',
        'South Africa': 'Africa'
    };

    const colorPalettes = {
        sectors:    ['#8b5cf6', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#3b82f6', '#6366f1', '#14b8a6', '#f97316'],
        classes:    ['#8b5cf6', '#06b6d4', '#10b981', '#f59e0b', '#ef4444'],
        currencies: ['#8b5cf6', '#14b8a6', '#f59e0b', '#ef4444', '#06b6d4', '#10b981'],
        regions:    ['#06b6d4', '#8b5cf6', '#10b981', '#f59e0b', '#ef4444', '#ec4899'],
        countries:  ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#ec4899', '#f97316']
    };

    let grouped = {};
    holdings.forEach(h => {
        const isEtfOrFund = h.asset_class === 'ETFs' || h.asset_class === 'Funds';
        if (!revealFunds && isEtfOrFund) return;

        let key;
        const country = divCountryMap[h.symbol] || h.country || null;
        switch (category) {
            case 'sectors':
                key = divSectorMap[h.symbol] || h.sector || 'Other';
                break;
            case 'classes':
                key = h.asset_class || (h.symbol.includes('-USD') ? 'Crypto' : 'Stocks');
                break;
            case 'currencies':
                key = h.currency || 'USD';
                break;
            case 'regions':
                key = countryToRegion[country] || (country ? 'Other' : 'North America');
                break;
            case 'countries':
                key = country || 'Unknown';
                break;
            default: key = 'Other';
        }
        if (!grouped[key]) grouped[key] = { value: 0, holdings: [] };
        grouped[key].value += h.value;
        grouped[key].holdings.push(h);
    });

    return Object.entries(grouped)
        .sort((a, b) => b[1].value - a[1].value)
        .map(([name, g], i) => ({
            name,
            value: g.value,
            color: colorPalettes[category]?.[i % colorPalettes[category].length] || '#6b7280',
            holdings: g.holdings.sort((a, b) => b.value - a.value)
        }));
}

// ========== DIVIDEND CHARTS (using real API data) ==========

function initDividendCharts() {
    if (!dividendAnalytics) return;
    updateDividendStatCards();
    renderYieldPayoutChart();
    renderIncomeDiversificationChart();
    renderAnnualGrowthChart();
    renderFuturePaymentsChart();
    renderDividendsReceivedChart();
    renderDividendsByHoldingChart();
    renderDividendGrowthChart();

    // Populate year options dynamically from available data
    const availableYears = [...new Set((dividendAnalytics.monthly || []).map(m => m.month.substring(0, 4)))].sort().reverse();
    const receivedPeriod = document.getElementById('received-period');
    const growthPeriod = document.getElementById('growth-period');
    availableYears.forEach(year => {
        if (receivedPeriod) {
            const opt = document.createElement('option');
            opt.value = year;
            opt.textContent = year;
            receivedPeriod.appendChild(opt);
        }
        if (growthPeriod) {
            const opt = document.createElement('option');
            opt.value = year;
            opt.textContent = year;
            growthPeriod.appendChild(opt);
        }
    });

    // Wire up selectors
    document.getElementById('received-period')?.addEventListener('change', renderDividendsReceivedChart);
    document.getElementById('received-grouping')?.addEventListener('change', renderDividendsReceivedChart);
    document.getElementById('growth-period')?.addEventListener('change', renderDividendGrowthChart);
}

function updateDividendStatCards() {
    if (!dividendAnalytics) return;
    const s = dividendAnalytics.summary;

    setText('div-yield-value', `${s.portfolioYield.toFixed(2)}%`);
    setText('div-yield-before-tax', `${(s.portfolioYield * 1.15).toFixed(2)}% before tax`);
    setText('div-yield-on-cost', `${s.yieldOnCost.toFixed(2)}% yield on cost`);
    setText('div-annual-total', formatCurrency(s.totalAnnualProjected));
    setText('div-monthly-total', `${formatCurrency(s.monthlyProjected)} monthly`);
    setText('future-12m', formatCurrency(s.totalAnnualProjected));
    setText('future-monthly', formatCurrency(s.monthlyProjected));

    const growthBadge = document.getElementById('div-growth-badge');
    if (growthBadge) {
        growthBadge.textContent = `${s.avgGrowth >= 0 ? '▲' : '▼'} ${Math.abs(s.avgGrowth).toFixed(1)}%`;
        growthBadge.className = `div-stat-badge ${s.avgGrowth >= 0 ? 'positive' : 'negative'}`;
    }
}

function renderYieldPayoutChart() {
    const canvas = document.getElementById('yield-payout-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const divHoldings = dividendAnalytics.holdings.filter(h => h.dividendYield > 0).sort((a, b) => b.dividendYield - a.dividendYield).slice(0, 10);

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels: divHoldings.map(h => h.symbol), datasets: [{ label: 'Yield %', data: divHoldings.map(h => h.dividendYield), backgroundColor: divHoldings.map((_, i) => i < 2 ? '#8b5cf6' : '#06b6d4'), borderRadius: 4 }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.raw.toFixed(2)}%` } } }, scales: { y: { beginAtZero: true, ticks: { callback: v => v + '%' }, grid: { color: 'rgba(255,255,255,0.05)' } }, x: { grid: { display: false } } } }
    });
}

function renderIncomeDiversificationChart() {
    const canvas = document.getElementById('income-diversification-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const divHoldings = dividendAnalytics.holdings.filter(h => h.annualDividend > 0).sort((a, b) => b.annualDividend - a.annualDividend);
    const totalDiv = divHoldings.reduce((sum, h) => sum + h.annualDividend, 0);
    const colors = CHART_COLORS.palette.slice(0, divHoldings.length);

    const legendEl = document.getElementById('income-diversification-legend');
    if (legendEl) {
        legendEl.innerHTML = divHoldings.map((h, i) => {
            const pct = totalDiv > 0 ? (h.annualDividend / totalDiv * 100) : 0;
            return `<div class="div-income-item"><div class="div-income-info"><span class="div-income-color" style="background: ${colors[i % colors.length]}"></span><span class="div-income-name">${h.symbol} - ${h.name}</span></div><span class="div-income-pct">${pct.toFixed(1)}%</span><span class="div-income-amount">(${formatCurrency(h.annualDividend)})</span><div class="div-income-bar"><div class="div-income-bar-fill" style="width: ${pct}%; background: ${colors[i % colors.length]}"></div></div></div>`;
        }).join('');
    }

    new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: { labels: divHoldings.map(h => h.symbol), datasets: [{ data: divHoldings.map(h => h.annualDividend), backgroundColor: colors, borderWidth: 0, hoverOffset: 8 }] },
        options: { responsive: true, maintainAspectRatio: true, cutout: '60%', plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.label}: ${formatCurrency(c.raw)} (${(c.raw / totalDiv * 100).toFixed(1)}%)` } } } }
    });
}

function makeBarTopLabelPlugin(data, formatter) {
    return {
        id: 'barTopLabels_' + Math.random(),
        afterDatasetsDraw(chart) {
            const { ctx } = chart;
            chart.getDatasetMeta(0).data.forEach((bar, i) => {
                const val = data[i];
                if (val == null) return;
                ctx.save();
                ctx.fillStyle = '#9ca3af';
                ctx.font = 'bold 10px sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'bottom';
                ctx.fillText(formatter(val), bar.x, bar.y - 2);
                ctx.restore();
            });
        }
    };
}

function renderAnnualGrowthChart() {
    const canvas = document.getElementById('annual-growth-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const divHoldings = dividendAnalytics.holdings
        .filter(h => h.dividendYield > 0)
        .sort((a, b) => b.dividendYield - a.dividendYield)
        .slice(0, 10);
    const data = divHoldings.map(h => parseFloat(h.dividendYield.toFixed(2)));

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels: divHoldings.map(h => h.symbol), datasets: [{ data, backgroundColor: '#8b5cf6', borderRadius: 4 }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { top: 22 } },
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => c.raw.toFixed(2) + '%' } } },
            scales: {
                y: { beginAtZero: true, ticks: { callback: v => v + '%', color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,0.05)' } },
                x: { grid: { display: false }, ticks: { color: '#9ca3af' } }
            }
        },
        plugins: [makeBarTopLabelPlugin(data, v => v.toFixed(1) + '%')]
    });
}

function renderFuturePaymentsChart() {
    const canvas = document.getElementById('future-payments-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyAvg = dividendAnalytics.summary.monthlyProjected;

    // Build pattern indexed by month number (0=Jan)
    const monthlyPattern = new Array(12).fill(monthlyAvg);
    const symbolMonthTotals = {};
    const symbolMonthCounts = {};
    if (dividendAnalytics.monthly && dividendAnalytics.monthly.length > 0) {
        const monthTotals = new Array(12).fill(0);
        const monthCounts = new Array(12).fill(0);
        dividendAnalytics.monthly.forEach(m => {
            const idx = parseInt(m.month.split('-')[1]) - 1;
            monthTotals[idx] += parseFloat(m.total);
            monthCounts[idx]++;
        });
        for (let i = 0; i < 12; i++) {
            if (monthCounts[i] > 0) monthlyPattern[i] = monthTotals[i] / monthCounts[i];
        }
    }

    // Build per-symbol monthly pattern for tooltip breakdown
    if (dividendAnalytics.monthlyBySymbol) {
        dividendAnalytics.monthlyBySymbol.forEach(row => {
            const mi = parseInt(row.month.split('-')[1]) - 1;
            if (!symbolMonthTotals[row.symbol]) {
                symbolMonthTotals[row.symbol] = new Array(12).fill(0);
                symbolMonthCounts[row.symbol] = new Array(12).fill(0);
            }
            symbolMonthTotals[row.symbol][mi] += parseFloat(row.total);
            symbolMonthCounts[row.symbol][mi]++;
        });
    }

    // Start from current month and go 12 months forward
    const now = new Date();
    const startMonth = now.getMonth(); // 0-based
    const labels = [];
    const data = [];
    const colors = [];
    const symbolBreakdowns = [];
    for (let i = 0; i < 12; i++) {
        const mi = (startMonth + i) % 12;
        labels.push(MONTH_NAMES[mi]);
        data.push(parseFloat(monthlyPattern[mi].toFixed(2)));
        colors.push(i === 0 ? '#22d3ee' : '#06b6d4');

        // Per-symbol breakdown for this month
        const breakdown = [];
        for (const [sym, totals] of Object.entries(symbolMonthTotals)) {
            const cnt = symbolMonthCounts[sym][mi];
            if (cnt > 0) breakdown.push({ symbol: sym, amount: totals[mi] / cnt });
        }
        breakdown.sort((a, b) => b.amount - a.amount);
        symbolBreakdowns.push(breakdown);
    }

    const fmtLabel = v => v >= 1000 ? '$' + (v / 1000).toFixed(1) + 'K' : '$' + Math.round(v);

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets: [{ label: 'Estimated', data, backgroundColor: colors, borderRadius: 4 }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { top: 22 } },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title: (items) => `${labels[items[0].dataIndex]}: ${formatCurrency(data[items[0].dataIndex])}`,
                        label: (c) => ` Estimated: ${formatCurrency(c.raw)}`,
                        afterBody: (items) => {
                            const bd = symbolBreakdowns[items[0].dataIndex];
                            if (!bd || bd.length === 0) return [];
                            return ['', ...bd.map(s => ` ${s.symbol}: ${formatCurrency(s.amount)}`)];
                        }
                    }
                }
            },
            scales: {
                y: { beginAtZero: true, ticks: { callback: v => '$' + v, color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,0.05)' } },
                x: { grid: { display: false }, ticks: { color: '#9ca3af' } }
            }
        },
        plugins: [makeBarTopLabelPlugin(data, fmtLabel)]
    });
}

function renderDividendsReceivedChart() {
    const canvas = document.getElementById('dividends-received-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const periodSel = document.getElementById('received-period');
    const groupSel = document.getElementById('received-grouping');
    const periodVal = periodSel ? periodSel.value : '12';
    const grouping = groupSel ? groupSel.value : 'monthly';

    let monthly = (dividendAnalytics.monthly || []).slice();
    if (periodVal === 'ytd') {
        const curYear = new Date().getFullYear().toString();
        monthly = monthly.filter(m => m.month.startsWith(curYear));
    } else if (/^\d{4}$/.test(periodVal)) {
        monthly = monthly.filter(m => m.month.startsWith(periodVal));
    } else if (periodVal !== 'all') {
        const limit = parseInt(periodVal);
        monthly = monthly.slice(-limit);
    }
    const totalReceived = monthly.reduce((sum, m) => sum + m.total, 0);
    setText('total-received', formatCurrency(totalReceived));

    // Build per-symbol breakdown lookup from actual monthly data
    const monthlyBySymbolMap = {};
    if (dividendAnalytics.monthlyBySymbol) {
        dividendAnalytics.monthlyBySymbol.forEach(row => {
            if (!monthlyBySymbolMap[row.month]) monthlyBySymbolMap[row.month] = {};
            monthlyBySymbolMap[row.month][row.symbol] = parseFloat(row.total);
        });
    }

    let labels, data, symbolBreakdowns;
    if (grouping === 'quarterly') {
        const quarters = {};
        const quarterSymbols = {};
        monthly.forEach(m => {
            const [y, mo] = m.month.split('-');
            const q = `Q${Math.ceil(parseInt(mo) / 3)} '${y.slice(2)}`;
            quarters[q] = (quarters[q] || 0) + parseFloat(m.total);
            const symsForMonth = monthlyBySymbolMap[m.month] || {};
            if (!quarterSymbols[q]) quarterSymbols[q] = {};
            for (const [sym, amt] of Object.entries(symsForMonth)) {
                quarterSymbols[q][sym] = (quarterSymbols[q][sym] || 0) + amt;
            }
        });
        labels = Object.keys(quarters);
        data = Object.values(quarters).map(v => parseFloat(v.toFixed(2)));
        symbolBreakdowns = labels.map(q =>
            Object.entries(quarterSymbols[q] || {})
                .map(([symbol, amount]) => ({ symbol, amount }))
                .sort((a, b) => b.amount - a.amount)
        );
    } else {
        labels = monthly.map(m => {
            const [y, mo] = m.month.split('-');
            return `${MONTH_NAMES[parseInt(mo) - 1]} ${y.slice(2)}`;
        });
        data = monthly.map(m => parseFloat(parseFloat(m.total).toFixed(2)));
        symbolBreakdowns = monthly.map(m =>
            Object.entries(monthlyBySymbolMap[m.month] || {})
                .map(([symbol, amount]) => ({ symbol, amount }))
                .sort((a, b) => b.amount - a.amount)
        );
    }

    const fmtLabel = v => v >= 1000 ? '$' + (v / 1000).toFixed(1) + 'K' : '$' + Math.round(v);

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets: [{ label: 'Dividends', data, backgroundColor: '#8b5cf6', borderRadius: 4 }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { top: 22 } },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title: (items) => `${labels[items[0].dataIndex]}: ${formatCurrency(data[items[0].dataIndex])}`,
                        label: (c) => ` Received: ${formatCurrency(c.raw)}`,
                        afterBody: (items) => {
                            const bd = symbolBreakdowns[items[0].dataIndex];
                            if (!bd || bd.length === 0) return [];
                            return ['', ...bd.map(s => ` ${s.symbol}: ${formatCurrency(s.amount)}`)];
                        }
                    }
                }
            },
            scales: {
                y: { beginAtZero: true, grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { callback: v => '$' + v, color: '#9ca3af' } },
                x: { grid: { display: false }, ticks: { color: '#9ca3af' } }
            }
        },
        plugins: [makeBarTopLabelPlugin(data, fmtLabel)]
    });
}

function renderDividendsByHoldingChart() {
    const canvas = document.getElementById('dividends-by-holding-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const bySymbol = (dividendAnalytics.bySymbol || []).slice(0, 10);
    const data = bySymbol.map(d => parseFloat(d.total_received.toFixed(2)));
    const fmtLabel = v => v >= 1000 ? '$' + (v / 1000).toFixed(1) + 'K' : '$' + Math.round(v);

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels: bySymbol.map(d => d.symbol), datasets: [{ label: 'Total Received', data, backgroundColor: '#06b6d4', borderRadius: 4 }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { top: 22 } },
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => formatCurrency(c.raw) } } },
            scales: {
                y: { beginAtZero: true, ticks: { callback: v => v >= 1000 ? (v / 1000).toFixed(0) + 'K' : v, color: '#9ca3af' }, grid: { color: 'rgba(255,255,255,0.05)' } },
                x: { grid: { display: false }, ticks: { color: '#9ca3af' } }
            }
        },
        plugins: [makeBarTopLabelPlugin(data, fmtLabel)]
    });
}

function renderDividendGrowthChart() {
    const canvas = document.getElementById('dividend-growth-chart');
    if (!canvas || !dividendAnalytics) return;
    destroyChart(canvas);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    // Build monthly breakdown per year from raw monthly data
    const yearMonthData = {};
    (dividendAnalytics.monthly || []).forEach(m => {
        const [year, mo] = m.month.split('-');
        if (!yearMonthData[year]) yearMonthData[year] = new Array(12).fill(0);
        yearMonthData[year][parseInt(mo) - 1] = m.total;
    });

    // Build per-symbol lookup for tooltips keyed by "YYYY-MM"
    const monthlyBySymbolMap = {};
    (dividendAnalytics.monthlyBySymbol || []).forEach(row => {
        if (!monthlyBySymbolMap[row.month]) monthlyBySymbolMap[row.month] = {};
        monthlyBySymbolMap[row.month][row.symbol] = parseFloat(row.total);
    });

    const periodSel = document.getElementById('growth-period');
    const selectedPeriod = periodSel ? periodSel.value : 'all';
    const allYears = Object.keys(yearMonthData).sort();
    const years = selectedPeriod === 'all' ? allYears : allYears.filter(y => y === selectedPeriod);
    const yearColors = ['#f59e0b', '#06b6d4', '#8b5cf6', '#10b981', '#ef4444'];
    const datasets = years.map((year, i) => ({
        label: year,
        data: yearMonthData[year],
        backgroundColor: yearColors[i % yearColors.length],
        borderRadius: 3,
        barPercentage: 0.75,
        categoryPercentage: 0.65
    }));

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels: months, datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    display: true,
                    position: 'bottom',
                    labels: {
                        color: '#9ca3af',
                        font: { size: 12 },
                        usePointStyle: true,
                        pointStyle: 'rectRounded',
                        padding: 16,
                        boxWidth: 12,
                        boxHeight: 12
                    }
                },
                tooltip: {
                    callbacks: {
                        label: (c) => ` ${c.dataset.label}: ${formatCurrency(c.raw || 0)}`,
                        afterLabel: (c) => {
                            const year = c.dataset.label;
                            const monthKey = `${year}-${String(c.dataIndex + 1).padStart(2, '0')}`;
                            const syms = monthlyBySymbolMap[monthKey];
                            if (!syms || Object.keys(syms).length === 0) return [];
                            return Object.entries(syms)
                                .sort((a, b) => b[1] - a[1])
                                .map(([sym, amt]) => `   ${sym}: ${formatCurrency(amt)}`);
                        }
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: {
                        callback: v => v >= 1000 ? (v / 1000).toFixed(1) + 'K' : v,
                        color: '#9ca3af'
                    },
                    grid: {
                        color: 'rgba(255,255,255,0.08)',
                        lineWidth: 1,
                        borderDash: [4, 4]
                    }
                },
                x: {
                    grid: { display: false },
                    ticks: { color: '#9ca3af' }
                }
            }
        }
    });

    // Hide the old CSS-based legend since Chart.js legend is now enabled
    const legendContainer = canvas.closest('.div-growth-card')?.querySelector('.div-growth-legend');
    if (legendContainer) legendContainer.style.display = 'none';
}

// ========== GROWTH CHARTS (using real snapshot data) ==========

async function initGrowthCharts() {
    renderBenchmarksBar();
    await renderPortfolioValueChart('1y');
    await renderPortfolioPerformanceChart('1y');
    await renderReturnsDynamicsChart('12m');
    renderHoldingsPerformanceChart();
    initBackfillButton();
}

function renderBenchmarksBar() {
    const bar = document.querySelector('.benchmarks-bar .benchmarks-left');
    if (!bar) return;

    // Rebuild chips
    bar.querySelectorAll('.benchmark-tag').forEach(el => el.remove());
    const selectBtn = bar.querySelector('.btn-select-benchmark');

    selectedBenchmarks.forEach((bm, idx) => {
        const chip = document.createElement('div');
        chip.className = 'benchmark-tag';
        chip.dataset.symbol = bm.symbol;
        chip.innerHTML = `<span style="color:${bm.color}">●</span> ${bm.name} <span class="remove-benchmark" data-symbol="${bm.symbol}">×</span>`;
        chip.querySelector('.remove-benchmark').addEventListener('click', (e) => {
            e.stopPropagation();
            selectedBenchmarks = selectedBenchmarks.filter(b => b.symbol !== bm.symbol);
            renderBenchmarksBar();
            const active = document.querySelector('.growth-card .time-filter.active[data-period]');
            renderPortfolioValueChart(active?.dataset.period || '1y');
        });
        bar.insertBefore(chip, selectBtn);
    });

    // Sync the benchmark tag shown in performance chart sub-controls
    const perfTag = document.getElementById('perf-bm-tag');
    if (perfTag && selectedBenchmarks.length > 0) {
        perfTag.textContent = selectedBenchmarks[0].name;
    }
}

function toggleBenchmarkPicker() {
    let picker = document.getElementById('benchmark-picker');
    if (!picker) {
        picker = document.createElement('div');
        picker.id = 'benchmark-picker';
        picker.style.cssText = `
            position:absolute; background:var(--bg-card); border:1px solid var(--border-color);
            border-radius:var(--radius-md); box-shadow:var(--shadow-lg); z-index:200;
            min-width:180px; overflow:hidden;
        `;
        BENCHMARK_PRESETS.forEach(preset => {
            const item = document.createElement('div');
            item.style.cssText = 'padding:8px 14px; cursor:pointer; font-size:0.875rem; color:var(--text-primary);';
            item.textContent = preset.name;
            item.addEventListener('mouseenter', () => item.style.background = 'var(--bg-card-hover)');
            item.addEventListener('mouseleave', () => item.style.background = '');
            item.addEventListener('click', () => {
                if (!selectedBenchmarks.find(b => b.symbol === preset.symbol)) {
                    const color = BENCHMARK_COLORS[selectedBenchmarks.length % BENCHMARK_COLORS.length];
                    selectedBenchmarks.push({ ...preset, color });
                    renderBenchmarksBar();
                    const active = document.querySelector('.growth-card .time-filter.active[data-period]');
                    renderPortfolioValueChart(active?.dataset.period || '1y');
                }
                picker.remove();
            });
            picker.appendChild(item);
        });
        document.body.addEventListener('click', () => picker.remove(), { once: true });

        const btn = document.querySelector('.btn-select-benchmark');
        const rect = btn.getBoundingClientRect();
        picker.style.top = (rect.bottom + window.scrollY + 4) + 'px';
        picker.style.left = rect.left + 'px';
        document.body.appendChild(picker);
    } else {
        picker.remove();
    }
}

// --- helpers ---

function computeMonthlyReturns(snapshots) {
    const byMonth = {};
    snapshots.forEach(s => {
        const key = s.date.substring(0, 7);
        if (!byMonth[key]) byMonth[key] = [];
        byMonth[key].push(s);
    });
    const months = Object.keys(byMonth).sort();
    const result = [];
    for (let i = 0; i < months.length; i++) {
        const snaps = byMonth[months[i]];
        const endVal = snaps[snaps.length - 1].total_value;
        let startVal;
        if (i === 0) {
            startVal = snaps[0].total_value;
        } else {
            const prev = byMonth[months[i - 1]];
            startVal = prev[prev.length - 1].total_value;
        }
        const returnPct = startVal > 0 ? (endVal - startVal) / startVal * 100 : 0;
        const [year, month] = months[i].split('-').map(Number);
        result.push({ year, month, returnPct });
    }
    return result;
}

// --- Dynamics of Portfolio Returns ---

async function renderReturnsDynamicsChart(period = '12m') {
    const canvas = document.getElementById('returns-dynamics-chart');
    if (!canvas) return;

    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
    let snapshots;
    try {
        snapshots = await api(`/portfolios/${id}/history?period=all`);
    } catch (e) { return; }
    if (!snapshots || snapshots.length < 2) return;

    const allMonths = computeMonthlyReturns(snapshots);
    const years = [...new Set(allMonths.map(m => m.year))].sort((a, b) => b - a);

    // Rebuild period tabs
    const tabsEl = document.getElementById('returns-period-tabs');
    if (tabsEl) {
        tabsEl.innerHTML =
            `<button class="period-tab ${period === 'all' ? 'active' : ''}" data-period="all">all</button>` +
            `<button class="period-tab ${period === '12m' ? 'active' : ''}" data-period="12m">12m</button>` +
            years.map(y => `<button class="period-tab ${period === String(y) ? 'active' : ''}" data-period="${y}">${y}</button>`).join('');
        tabsEl.querySelectorAll('.period-tab').forEach(btn => {
            btn.addEventListener('click', () => renderReturnsDynamicsChart(btn.dataset.period));
        });
    }

    // Filter months
    let filtered;
    if (period === 'all') {
        filtered = allMonths;
    } else if (period === '12m') {
        filtered = allMonths.slice(-12);
    } else {
        filtered = allMonths.filter(m => m.year === parseInt(period));
    }

    const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const labels = filtered.map(m => MONTH_NAMES[m.month - 1] + " '" + String(m.year).slice(2));
    const data = filtered.map(m => parseFloat(m.returnPct.toFixed(2)));
    const colors = data.map(v => v >= 0 ? '#10b981' : '#ef4444');

    destroyChart(canvas);

    // Inline data-label plugin
    const barLabelPlugin = {
        id: 'barLabels',
        afterDatasetsDraw(chart) {
            const { ctx } = chart;
            chart.getDatasetMeta(0).data.forEach((bar, i) => {
                const val = data[i];
                const text = (val >= 0 ? '+' : '') + val.toFixed(1) + '%';
                ctx.save();
                ctx.fillStyle = '#9ca3af';
                ctx.font = 'bold 10px sans-serif';
                ctx.textAlign = 'center';
                if (val >= 0) {
                    ctx.textBaseline = 'bottom';
                    ctx.fillText(text, bar.x, bar.y - 2);
                } else {
                    ctx.textBaseline = 'top';
                    ctx.fillText(text, bar.x, bar.y + 2);
                }
                ctx.restore();
            });
        }
    };

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets: [{ data, backgroundColor: colors, borderRadius: 4 }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: { callbacks: { label: c => (c.parsed.y >= 0 ? '+' : '') + c.parsed.y.toFixed(2) + '%' } }
            },
            scales: {
                x: { grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#9ca3af', font: { size: 11 } } },
                y: {
                    grid: { color: ctx => ctx.tick.value === 0 ? '#6b7280' : 'rgba(255,255,255,0.05)' },
                    ticks: { color: '#9ca3af', callback: v => v.toFixed(1) + '%' }
                }
            },
            layout: { padding: { top: 20 } }
        },
        plugins: [barLabelPlugin]
    });

    // "View details" → open modal
    const viewLink = document.getElementById('returns-view-details');
    if (viewLink) {
        viewLink.onclick = e => {
            e.preventDefault();
            openReturnDetailsModal(period, allMonths);
        };
    }
}

// --- Calendar Date Range Picker ---

function showDateRangePicker(triggerBtn) {
    document.getElementById('date-range-picker')?.remove();

    const picker = document.createElement('div');
    picker.id = 'date-range-picker';
    picker.style.cssText = `
        position:absolute; background:var(--bg-card); border:1px solid var(--border-color);
        border-radius:var(--radius-md); box-shadow:var(--shadow-lg); z-index:300;
        padding:14px 16px; display:flex; flex-direction:column; gap:10px; min-width:220px;
    `;

    const today = new Date().toISOString().split('T')[0];
    const oneYearAgo = new Date(Date.now() - 365 * 86400000).toISOString().split('T')[0];

    picker.innerHTML = `
        <div style="font-size:0.8rem; color:var(--text-secondary); margin-bottom:2px;">Custom date range</div>
        <div style="display:flex; flex-direction:column; gap:6px;">
            <label style="font-size:0.8rem; color:var(--text-secondary);">From</label>
            <input id="drp-from" type="date" value="${oneYearAgo}" max="${today}"
                style="background:var(--bg-tertiary); border:1px solid var(--border-color); border-radius:6px;
                       color:var(--text-primary); padding:5px 8px; font-size:0.85rem; width:100%;">
            <label style="font-size:0.8rem; color:var(--text-secondary);">To</label>
            <input id="drp-to" type="date" value="${today}" max="${today}"
                style="background:var(--bg-tertiary); border:1px solid var(--border-color); border-radius:6px;
                       color:var(--text-primary); padding:5px 8px; font-size:0.85rem; width:100%;">
        </div>
        <button id="drp-apply" style="background:var(--accent-primary); color:#fff; border:none; border-radius:6px;
                padding:6px 12px; font-size:0.85rem; cursor:pointer; margin-top:2px;">Apply</button>
    `;

    // Position below the trigger button
    const rect = triggerBtn.getBoundingClientRect();
    picker.style.top = (rect.bottom + window.scrollY + 6) + 'px';
    picker.style.left = Math.min(rect.left + window.scrollX, window.innerWidth - 260) + 'px';
    document.body.appendChild(picker);

    picker.querySelector('#drp-apply').addEventListener('click', async () => {
        const from = picker.querySelector('#drp-from').value;
        const to   = picker.querySelector('#drp-to').value;
        if (!from || !to || from > to) return;

        // Deactivate all period buttons in the same row
        const row = triggerBtn.closest('.chart-controls-row') || triggerBtn.closest('.time-filters');
        row?.querySelectorAll('.time-filter').forEach(b => b.classList.remove('active'));
        triggerBtn.classList.add('active');

        // Determine which chart this belongs to
        const card = triggerBtn.closest('.growth-card');
        const canvas = card?.querySelector('canvas');
        if (canvas?.id === 'portfolio-value-chart') await renderPortfolioValueChart('custom', from, to);
        else if (canvas?.id === 'portfolio-performance-chart') await renderPortfolioPerformanceChart('custom', from, to);

        picker.remove();
    });

    // Close on outside click
    setTimeout(() => {
        document.addEventListener('click', () => picker.remove(), { once: true });
    }, 0);
}

// --- Backfill History ---

function initBackfillButton() {
    const btn = document.getElementById('btn-backfill-history');
    if (!btn) return;
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '⏳ Loading…';
        try {
            const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
            const result = await api(`/portfolios/${id}/backfill-snapshots`, { method: 'POST' });
            btn.textContent = `✓ Done (${result.inserted} months)`;
            await renderReturnsDynamicsChart('all');
        } catch (e) {
            btn.textContent = '✗ Failed';
            console.error('Backfill error:', e);
        }
        setTimeout(() => {
            btn.disabled = false;
            btn.innerHTML = '&#128260; Backfill history';
        }, 3000);
    });
}

// --- Returns Details Modal ---

async function openReturnDetailsModal(period, allMonths) {
    const modal = document.getElementById('modal-returns-details');
    if (!modal) return;

    // Compute per-month tx stats (fees, dividends, cash in)
    const txStats = computeMonthlyStats().monthly;

    // Fetch snapshots for dollar profit
    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
    let snapshots;
    try {
        snapshots = await api(`/portfolios/${id}/history?period=all`);
    } catch (e) { snapshots = []; }

    const byMonth = {};
    (snapshots || []).forEach(s => {
        const key = s.date.substring(0, 7);
        if (!byMonth[key]) byMonth[key] = [];
        byMonth[key].push(s);
    });
    const snapshotMonths = Object.keys(byMonth).sort();

    // Build a map of monthKey → dollar profit
    const profitByMonth = {};
    snapshotMonths.forEach((mk, i) => {
        const snaps = byMonth[mk];
        const endVal = snaps[snaps.length - 1].total_value;
        let startVal;
        if (i === 0) {
            startVal = snaps[0].total_value;
        } else {
            const prev = byMonth[snapshotMonths[i - 1]];
            startVal = prev[prev.length - 1].total_value;
        }
        profitByMonth[mk] = endVal - startVal;
    });

    const years = [...new Set(allMonths.map(m => m.year))].sort((a, b) => b - a);

    function buildModal(activePeriod) {
        // Period tabs
        const tabsEl = document.getElementById('returns-modal-period-tabs');
        if (tabsEl) {
            tabsEl.innerHTML =
                `<button class="period-tab ${activePeriod === 'all' ? 'active' : ''}" data-period="all">all</button>` +
                `<button class="period-tab ${activePeriod === '12m' ? 'active' : ''}" data-period="12m">12m</button>` +
                years.map(y => `<button class="period-tab ${activePeriod === String(y) ? 'active' : ''}" data-period="${y}">${y}</button>`).join('');
            tabsEl.querySelectorAll('.period-tab').forEach(btn => {
                btn.addEventListener('click', () => buildModal(btn.dataset.period));
            });
        }

        // Filter months
        let filtered;
        if (activePeriod === 'all') {
            filtered = allMonths;
        } else if (activePeriod === '12m') {
            filtered = allMonths.slice(-12);
        } else {
            filtered = allMonths.filter(m => m.year === parseInt(activePeriod));
        }

        const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const fmt = v => (v >= 0 ? '+' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        const tbody = document.getElementById('returns-details-body');
        if (!tbody) return;
        tbody.innerHTML = filtered.map(m => {
            const mk = String(m.year) + '-' + String(m.month).padStart(2, '0');
            const label = MONTH_NAMES[m.month - 1] + ' ' + String(m.year).slice(2);
            const pct = m.returnPct;
            const profitDollar = profitByMonth[mk] ?? null;
            const stats = txStats[mk] || {};
            const dividends = stats.dividends || 0;
            const fees = stats.invested !== undefined ? (transactions.filter(t => t.date?.startsWith(mk) && (t.type === 'buy' || t.type === 'sell')).reduce((s, t) => s + (t.commission || 0), 0)) : 0;
            const cashIn = stats.invested || 0;

            // Capital gain = profit - dividends
            const capitalGain = profitDollar !== null ? profitDollar - dividends : null;

            const pctClass = pct >= 0 ? 'pos' : 'neg';
            const pctArrow = pct >= 0 ? '▲' : '▼';

            const fmtOrDash = v => (v === null || v === undefined) ? '<span class="val-neutral">-</span>'
                : `<span class="${v >= 0 ? 'val-pos' : 'val-neg'}">${fmt(v)}</span>`;

            return `<tr>
                <td>${label}</td>
                <td class="text-right">
                    <div class="profit-pct ${pctClass}">${pctArrow} ${Math.abs(pct).toFixed(2)}%</div>
                    ${profitDollar !== null ? `<div class="profit-amt ${pctClass}">${fmt(profitDollar)}</div>` : '<div class="profit-amt val-neutral">-</div>'}
                </td>
                <td class="text-right">${fmtOrDash(capitalGain)}</td>
                <td class="text-right">${dividends > 0 ? `<span class="val-pos">${fmt(dividends)}</span>` : '<span class="val-neutral">-</span>'}</td>
                <td class="text-right"><span class="val-neutral">-</span></td>
                <td class="text-right">${fees > 0 ? `<span class="val-neg">-$${fees.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>` : '<span class="val-neutral">-</span>'}</td>
                <td class="text-right">${cashIn > 0 ? `<span class="val-pos">${fmt(cashIn)}</span>` : '<span class="val-neutral">-</span>'}</td>
            </tr>`;
        }).join('');

        // Export to CSV
        document.getElementById('returns-export-csv').onclick = () => {
            const headers = ['Period','Total Profit %','Total Profit $','Capital Gain','Dividends','Taxes','Fees','Cash In'];
            const rows = filtered.map(m => {
                const mk = String(m.year) + '-' + String(m.month).padStart(2, '0');
                const label = MONTH_NAMES[m.month - 1] + ' ' + String(m.year).slice(2);
                const stats = txStats[mk] || {};
                const dividends = stats.dividends || 0;
                const profitDollar = profitByMonth[mk] ?? '';
                const fees = transactions.filter(t => t.date?.startsWith(mk) && (t.type === 'buy' || t.type === 'sell')).reduce((s, t) => s + (t.commission || 0), 0);
                const cashIn = stats.invested || 0;
                const capitalGain = profitDollar !== '' ? profitDollar - dividends : '';
                return [label, m.returnPct.toFixed(2) + '%', profitDollar !== '' ? profitDollar.toFixed(2) : '', capitalGain !== '' ? capitalGain.toFixed(2) : '', dividends.toFixed(2), '', fees.toFixed(2), cashIn.toFixed(2)];
            });
            const csv = [headers, ...rows].map(r => r.join(',')).join('\n');
            const a = document.createElement('a');
            a.href = 'data:text/csv,' + encodeURIComponent(csv);
            a.download = 'portfolio-returns.csv';
            a.click();
        };
    }

    buildModal(period);
    modal.classList.add('active');
}

// --- Holdings Performance ---

async function renderHoldingsPerformanceChart(period) {
    const canvas = document.getElementById('holdings-performance-chart');
    const wrap = document.getElementById('holdings-perf-chart-wrap');
    if (!canvas || !wrap || holdings.length === 0) return;

    if (!period) {
        const activeBtn = document.querySelector('#holdings-perf-filters .time-filter.active');
        period = activeBtn ? activeBtn.dataset.period : 'all';
    }

    // Wire up filter buttons (idempotent — onclick replaces itself)
    document.getElementById('holdings-perf-filters')?.querySelectorAll('.time-filter').forEach(btn => {
        btn.onclick = async () => {
            document.querySelectorAll('#holdings-perf-filters .time-filter').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            await renderHoldingsPerformanceChart(btn.dataset.period);
        };
    });

    // Wire "View details" link
    const viewDetailsLink = document.getElementById('holdings-view-details');
    if (viewDetailsLink) {
        viewDetailsLink.onclick = (e) => {
            e.preventDefault();
            const currentPeriod = document.querySelector('#holdings-perf-filters .time-filter.active')?.dataset.period || 'all';
            openHoldingsDetailsModal(currentPeriod);
        };
    }

    destroyChart(canvas);

    // Fetch performance data from backend for this period
    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
    let perfData = [];
    try {
        perfData = await api(`/portfolios/${id}/holdings-performance?period=${period}`);
    } catch (e) {
        console.error('Holdings performance fetch failed:', e);
        return;
    }
    if (!perfData || perfData.length === 0) return;

    const sorted = [...perfData].sort((a, b) => b.changePct - a.changePct);
    const labels = sorted.map(h => h.symbol);
    const data = sorted.map(h => h.changePct);
    const colors = data.map(v => v >= 0 ? 'rgba(16,185,129,0.85)' : 'rgba(239,68,68,0.85)');

    const barH = 34;
    wrap.style.height = Math.max(180, sorted.length * barH + 60) + 'px';

    const barLabelPlugin = {
        id: 'holdingBarLabels',
        afterDatasetsDraw(chart) {
            const { ctx } = chart;
            chart.getDatasetMeta(0).data.forEach((bar, i) => {
                const val = data[i];
                const text = (val >= 0 ? '+' : '') + val.toFixed(1) + '%';
                ctx.save();
                ctx.fillStyle = '#e5e7eb';
                ctx.font = 'bold 11px sans-serif';
                ctx.textBaseline = 'middle';
                if (val >= 0) { ctx.textAlign = 'left'; ctx.fillText(text, bar.x + 6, bar.y); }
                else { ctx.textAlign = 'right'; ctx.fillText(text, bar.x - 6, bar.y); }
                ctx.restore();
            });
        }
    };

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets: [{ data, backgroundColor: colors, borderRadius: 4, barPercentage: 0.7 }] },
        options: {
            indexAxis: 'y',
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { right: 55 } },
            plugins: {
                legend: { display: false },
                tooltip: { callbacks: { label: c => (c.parsed.x >= 0 ? '+' : '') + c.parsed.x.toFixed(2) + '%' } }
            },
            scales: {
                x: {
                    grid: { color: ctx => ctx.tick.value === 0 ? '#6b7280' : 'rgba(255,255,255,0.05)' },
                    ticks: { color: '#9ca3af', callback: v => v + '%' },
                    border: { display: false }
                },
                y: {
                    grid: { display: false },
                    ticks: { color: '#a78bfa', font: { weight: '700', size: 12 } },
                    border: { display: false }
                }
            }
        },
        plugins: [barLabelPlugin]
    });
}


async function openHoldingsDetailsModal(initialPeriod) {
    const modal = document.getElementById('modal-holdings-details');
    if (!modal) return;

    const loadTable = async (period) => {
        const tbody = document.getElementById('holdings-details-body');
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-secondary)">Loading…</td></tr>';

        const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
        let data = [];
        try {
            data = await api(`/portfolios/${id}/holdings-performance?period=${period}`);
        } catch (e) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--danger)">Failed to load data</td></tr>';
            return;
        }

        data.sort((a, b) => b.changePct - a.changePct);

        const fmtAbs = v => {
            const sign = v >= 0 ? '+' : '-';
            return `${sign}$${Math.abs(v).toFixed(2)}`;
        };
        const cls = v => v >= 0 ? 'val-pos' : 'val-neg';

        tbody.innerHTML = data.map(h => {
            const initials = (h.symbol || '??').substring(0, 2).toUpperCase();
            const name = h.name || h.symbol || '—';
            const changePct = h.changePct ?? 0;
            const changeAbs = h.changeAbs ?? 0;
            const capitalGain = h.capitalGain ?? 0;
            const dividendsReceived = h.dividendsReceived ?? 0;
            const commissions = h.commissions ?? 0;
            const divHtml = dividendsReceived > 0
                ? `<span class="val-pos">${fmtAbs(dividendsReceived)}</span>`
                : `<span class="val-neutral">-</span>`;
            const taxHtml = commissions > 0
                ? `<span class="val-neg">-$${commissions.toFixed(2)}</span>`
                : `<span class="val-neutral">-</span>`;
            const arrow = changePct >= 0 ? '▲' : '▼';
            return `<tr>
                <td>
                    <div class="holding-cell">
                        <div class="holding-logo">
                            <img src="https://assets.parqet.com/logos/symbol/${h.symbol}?format=jpg"
                                 alt="${h.symbol}"
                                 onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
                            <span class="holding-logo-fallback" style="display:none">${initials}</span>
                        </div>
                        <div class="holding-info">
                            <span class="holding-name">${name}</span>
                            <span class="holding-symbol">${h.symbol}</span>
                        </div>
                    </div>
                </td>
                <td class="text-right">
                    <div class="dual-value">
                        <span class="main-val ${cls(changePct)}">${arrow} ${Math.abs(changePct).toFixed(2)}%</span>
                        <span class="sub-val ${cls(changeAbs)}">${fmtAbs(changeAbs)}</span>
                    </div>
                </td>
                <td class="text-right ${cls(capitalGain)}">${fmtAbs(capitalGain)}</td>
                <td class="text-right">${divHtml}</td>
                <td class="text-right">${taxHtml}</td>
            </tr>`;
        }).join('');
    };

    // Wire period tabs
    document.getElementById('holdings-modal-period-tabs')?.querySelectorAll('.period-tab').forEach(btn => {
        btn.onclick = async () => {
            document.querySelectorAll('#holdings-modal-period-tabs .period-tab').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            await loadTable(btn.dataset.period);
        };
    });

    // Set active tab to match chart's current period
    const activePeriod = initialPeriod || '1d';
    document.querySelectorAll('#holdings-modal-period-tabs .period-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.period === activePeriod);
    });

    // Export CSV
    document.getElementById('holdings-export-csv').onclick = async () => {
        const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
        const p = document.querySelector('#holdings-modal-period-tabs .period-tab.active')?.dataset.period || 'all';
        const data = await api(`/portfolios/${id}/holdings-performance?period=${p}`).catch(() => []);
        data.sort((a, b) => b.changePct - a.changePct);
        const headers = ['Symbol', 'Name', 'Change %', 'Change $', 'Capital Gain', 'Dividends Received', 'Commissions'];
        const rows = data.map(h => [
            h.symbol, h.name || h.symbol,
            h.changePct.toFixed(2) + '%',
            (h.changeAbs || 0).toFixed(2),
            (h.capitalGain || 0).toFixed(2),
            (h.dividendsReceived || 0).toFixed(2),
            (h.commissions || 0).toFixed(2)
        ]);
        const csv = [headers, ...rows].map(r => r.join(',')).join('\n');
        const a = document.createElement('a');
        a.href = 'data:text/csv,' + encodeURIComponent(csv);
        a.download = `holdings-performance-${p}.csv`;
        a.click();
    };

    modal.classList.add('active');
    await loadTable(activePeriod);
}

async function renderPortfolioValueChart(period = '1y', fromDate = null, toDate = null) {
    const canvas = document.getElementById('portfolio-value-chart');
    if (!canvas) return;
    destroyChart(canvas);

    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
    let snapshots;
    try {
        const params = fromDate ? `from=${fromDate}${toDate ? '&to=' + toDate : ''}` : `period=${period}`;
        snapshots = await api(`/portfolios/${id}/history?${params}`);
    } catch (e) {
        console.error('Failed to load history:', e);
        return;
    }
    if (!snapshots || snapshots.length === 0) return;

    // Skip leading zero-value snapshots (months before first purchase)
    const firstNonZero = snapshots.findIndex(s => parseFloat(s.total_value) > 0);
    if (firstNonZero > 0) snapshots = snapshots.slice(firstNonZero);

    const portfolioDates = new Set(snapshots.map(s => s.date));
    const portfolioStart = parseFloat(snapshots[0].total_value) || 1;

    // Fetch benchmark history in parallel
    const benchmarkData = await Promise.all(
        selectedBenchmarks.map(async bm => {
            try {
                const res = await api(`/stocks/price-history/${encodeURIComponent(bm.symbol)}?period=${period}`);
                return { bm, history: res.history || [] };
            } catch { return { bm, history: [] }; }
        })
    );

    // Build aligned date labels from portfolio
    const labels = snapshots.map(s => new Date(s.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' }));

    // Build benchmark datasets normalized to portfolio start value
    const bmDatasets = benchmarkData.map(({ bm, history }) => {
        if (history.length === 0) return null;
        const bmStart = history[0].close;
        const scale = portfolioStart / bmStart;
        // Align benchmark to portfolio dates (forward-fill if no data for that date)
        let lastVal = null;
        const byDate = {};
        history.forEach(d => { byDate[d.date] = d.close; });

        const sortedDates = snapshots.map(s => s.date);
        const aligned = sortedDates.map(date => {
            if (byDate[date] != null) lastVal = byDate[date];
            return lastVal != null ? lastVal * scale : null;
        });
        return {
            label: bm.name,
            data: aligned,
            borderColor: bm.color,
            backgroundColor: 'transparent',
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            fill: false,
            _bmSymbol: bm.symbol,
            _bmRawHistory: history,
            _bmColor: bm.color
        };
    }).filter(Boolean);

    // Update stats display
    const card = canvas.closest('.growth-card');
    const statsDisplay = card?.querySelector('.chart-stats-display');
    if (statsDisplay && snapshots.length > 1) {
        const first = snapshots[0];
        const last = snapshots[snapshots.length - 1];
        const sd = new Date(first.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
        const ed = new Date(last.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
        const portfolioChange = last.total_value - first.total_value;

        let html = `<span class="stat-date-range">${sd} - ${ed}</span>`;
        html += `<span class="stat-val" style="color:#0ea5e9">● ${portfolioChange >= 0 ? '+' : ''}${formatCurrency(portfolioChange)}</span>`;

        bmDatasets.forEach(ds => {
            const raw = ds._bmRawHistory;
            if (raw.length < 2) return;
            const bmStartVal = raw[0].close;
            const bmEndVal = raw[raw.length - 1].close;
            const bmChange = (bmEndVal - bmStartVal) / bmStartVal * portfolioStart;
            html += `<span class="stat-val" style="color:${ds._bmColor}">● ${bmChange >= 0 ? '+' : ''}${formatCurrency(bmChange)}</span>`;
        });
        statsDisplay.innerHTML = html;
    }

    // Update comparison box
    const compBox = card?.querySelector('.comparison-box');
    if (compBox) {
        if (bmDatasets.length > 0 && snapshots.length > 1) {
            const portfolioChange = snapshots[snapshots.length - 1].total_value - snapshots[0].total_value;
            const bm = bmDatasets[0];
            const raw = bm._bmRawHistory;
            if (raw.length >= 2) {
                const bmChange = (raw[raw.length - 1].close - raw[0].close) / raw[0].close * portfolioStart;
                const diff = portfolioChange - bmChange;
                const diffPct = Math.abs(bmChange) > 0 ? Math.abs(diff / bmChange * 100) : 0;
                const behind = diff < 0;
                compBox.style.display = '';
                compBox.className = `comparison-box ${behind ? 'negative' : 'positive'}`;
                compBox.innerHTML = `
                    <span class="comparison-checkbox">✓</span>
                    Portfolio is ${behind ? 'behind' : 'ahead of'} ${bm.label} by
                    <span class="comparison-amount">${formatCurrency(Math.abs(diff))} (${diffPct.toFixed(2)}%)</span>
                    over the selected period
                `;
            }
        } else {
            compBox.style.display = 'none';
        }
    }

    // Datasets: Portfolio + benchmarks + Invested
    const datasets = [
        {
            label: 'Portfolio',
            data: snapshots.map(s => s.total_value),
            borderColor: '#0ea5e9',
            backgroundColor: 'rgba(14,165,233,0.12)',
            borderWidth: 2,
            pointRadius: 0,
            pointHoverRadius: 4,
            fill: true
        },
        ...bmDatasets,
        {
            label: 'Invested',
            data: snapshots.map(s => s.total_invested),
            borderColor: '#a855f7',
            borderWidth: 1.5,
            borderDash: [5, 5],
            pointRadius: 0,
            fill: false
        }
    ];

    new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { labels, datasets },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: {
                    display: true,
                    position: 'bottom',
                    labels: {
                        color: '#9ca3af', font: { size: 11 },
                        usePointStyle: true, pointStyle: 'circle',
                        padding: 16, boxWidth: 8, boxHeight: 8
                    }
                },
                tooltip: { callbacks: { label: c => `${c.dataset.label}: ${formatCurrency(c.parsed.y)}` } }
            },
            scales: {
                x: { grid: { color: 'rgba(255,255,255,0.04)', borderDash: [4, 4] }, ticks: { maxTicksLimit: 12, color: '#9ca3af' } },
                y: { grid: { color: 'rgba(255,255,255,0.04)', borderDash: [4, 4] }, ticks: { color: '#9ca3af', callback: v => v >= 1000 ? (v / 1000).toFixed(0) + 'K' : v } }
            }
        }
    });
}

async function renderPortfolioPerformanceChart(period = '1y', fromDate = null, toDate = null) {
    const canvas = document.getElementById('portfolio-performance-chart');
    if (!canvas) return;
    destroyChart(canvas);

    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
    let rawSnapshots;
    try {
        const params = fromDate ? `from=${fromDate}${toDate ? '&to=' + toDate : ''}` : `period=${period}`;
        rawSnapshots = await api(`/portfolios/${id}/history?${params}`);
    } catch (e) { return; }
    if (!rawSnapshots || rawSnapshots.length < 2) return;

    // Skip leading snapshots with zero portfolio value (no holdings yet)
    const firstMeaningful = rawSnapshots.findIndex(s => parseFloat(s.total_value) > 0);
    const snapshots = firstMeaningful > 0 ? rawSnapshots.slice(firstMeaningful) : rawSnapshots;
    if (snapshots.length < 2) return;

    const baseValue = parseFloat(snapshots[0].total_value);
    const perfData = snapshots.map(s => parseFloat(s.total_value) - baseValue);
    const labels = snapshots.map(s => new Date(s.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' }));
    const totalGain = perfData[perfData.length - 1];
    const lastValue = parseFloat(snapshots[snapshots.length - 1].total_value);
    const totalPct = baseValue > 0 ? (totalGain / baseValue * 100) : 0;

    // Fetch benchmark history if active
    let bmHistory = null;
    let bmInfo = selectedBenchmarks[0] || { symbol: 'QQQ', name: 'NASDAQ 100', color: '#f59e0b' };
    if (performanceBenchmarkActive) {
        try {
            const res = await api(`/stocks/price-history/${encodeURIComponent(bmInfo.symbol)}?period=${period}`);
            bmHistory = res.history || [];
        } catch { bmHistory = null; }
    }

    // Build benchmark performance data aligned to portfolio's first meaningful date
    let bmPerfData = null;
    let bmTotalGain = null;
    let bmTotalPct = null;
    if (bmHistory && bmHistory.length >= 2) {
        const byDate = {};
        bmHistory.forEach(d => { byDate[d.date] = d.close; });

        // Find benchmark price at/before the portfolio's start date
        const portfolioStartDate = snapshots[0].date;
        let bmStartClose = null;
        for (const d of bmHistory) {
            if (d.date <= portfolioStartDate) bmStartClose = d.close;
            else if (bmStartClose == null) bmStartClose = d.close; // take first if none before
        }
        if (!bmStartClose) bmStartClose = bmHistory[0].close;

        let lastClose = null;
        bmPerfData = snapshots.map(s => {
            const close = byDate[s.date] ?? lastClose;
            if (close != null) lastClose = close;
            return lastClose != null ? (lastClose / bmStartClose - 1) * baseValue : null;
        });
        const bmEndClose = lastClose ?? bmHistory[bmHistory.length - 1].close;
        bmTotalGain = (bmEndClose / bmStartClose - 1) * baseValue;
        bmTotalPct = (bmEndClose / bmStartClose - 1) * 100;
    }

    // Update stats display
    const statsDisplay = document.getElementById('perf-stats-display') || canvas.closest('.growth-card')?.querySelector('.chart-stats-display');
    if (statsDisplay) {
        const sd = new Date(snapshots[0].date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
        const ed = new Date(snapshots[snapshots.length - 1].date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
        let html = `<span class="stat-date-range">${sd} - ${ed}</span>`;
        const portColor = performanceBenchmarkActive ? '#0ea5e9' : (totalGain >= 0 ? '#10b981' : '#ef4444');
        html += `<span class="stat-val" style="color:${portColor}">● ${totalGain >= 0 ? '+' : ''}${formatCurrency(totalGain)} (${totalGain >= 0 ? '▲' : '▼'} ${Math.abs(totalPct).toFixed(2)}%)</span>`;
        if (bmTotalGain != null) {
            const bmColor = bmTotalGain >= 0 ? '#f59e0b' : '#ef4444';
            html += `<span class="stat-val" style="color:${bmColor}">● ${bmTotalGain >= 0 ? '+' : ''}${formatCurrency(bmTotalGain)} (${bmTotalGain >= 0 ? '▲' : '▼'} ${Math.abs(bmTotalPct).toFixed(2)}%)</span>`;
        }
        statsDisplay.innerHTML = html;
    }

    // Build datasets
    const portfolioColor = performanceBenchmarkActive ? '#0ea5e9' : '#10b981';
    const datasets = [
        {
            label: 'Portfolio',
            data: perfData,
            borderColor: portfolioColor,
            backgroundColor: performanceBenchmarkActive ? 'rgba(14,165,233,0.1)' : undefined,
            borderWidth: 2, pointRadius: 0, pointHoverRadius: 4,
            fill: performanceBenchmarkActive ? true : { target: 'origin', above: 'rgba(16,185,129,0.1)', below: 'rgba(239,68,68,0.1)' }
        }
    ];
    if (bmPerfData) {
        datasets.push({
            label: bmInfo.name,
            data: bmPerfData,
            borderColor: '#f59e0b',
            backgroundColor: 'transparent',
            borderWidth: 2, pointRadius: 0, pointHoverRadius: 4,
            fill: false
        });
    }

    new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { labels, datasets },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: {
                    display: performanceBenchmarkActive && bmPerfData != null,
                    position: 'bottom',
                    labels: { color: '#9ca3af', font: { size: 11 }, usePointStyle: true, pointStyle: 'circle', padding: 16 }
                },
                tooltip: {
                    callbacks: {
                        label: c => {
                            const v = c.parsed.y;
                            const pct = baseValue > 0 ? (v / baseValue * 100) : 0;
                            return `${c.dataset.label}: ${v >= 0 ? '+' : ''}${formatCurrency(v)} (${Math.abs(pct).toFixed(1)}%)`;
                        }
                    }
                }
            },
            scales: {
                x: { grid: { color: 'rgba(255,255,255,0.04)', borderDash: [4, 4] }, ticks: { maxTicksLimit: 12, color: '#9ca3af' } },
                y: {
                    grid: { color: c => c.tick.value === 0 ? 'rgba(107,114,128,0.6)' : 'rgba(255,255,255,0.04)', borderDash: [4, 4] },
                    ticks: { color: '#9ca3af', callback: v => Math.abs(v) >= 1000 ? (v >= 0 ? '' : '-') + (Math.abs(v) / 1000).toFixed(0) + 'K' : v }
                }
            }
        }
    });
}

// ========== INCOME CHART ==========

function initIncomeChart() {
    const canvas = document.getElementById('income-chart');
    if (!canvas) return;
    destroyChart(canvas);

    if (!dividendAnalytics || !dividendAnalytics.monthly) return;

    const monthly = dividendAnalytics.monthly;
    const labels = monthly.map(m => {
        const [y, mo] = m.month.split('-');
        return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][parseInt(mo) - 1]} ${y.slice(2)}`;
    });

    new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets: [{ label: 'Dividends Received', data: monthly.map(m => m.total), backgroundColor: CHART_COLORS.blue, borderRadius: 4 }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { callback: v => '$' + v.toFixed(0) } }, x: { grid: { display: false } } } }
    });
}

// ============ Utilities ============

function formatCurrency(value, cur = 'USD') {
    try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', minimumFractionDigits: 2 }).format(value);
    } catch (e) {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(value);
    }
}

function formatPrice(value, cur = 'USD') {
    try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(value);
    } catch (e) {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(value);
    }
}

async function autoUpdatePortfolio() {
    if (!currentPortfolioId) return;
    const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;

    const timerEl = document.getElementById('refresh-timer');
    if (timerEl) {
        timerEl.textContent = 'Refreshing...';
        timerEl.classList.add('refreshing');
    }

    try {
        const result = await api(`/portfolios/${id}/auto-update`, { method: 'POST' });

        const parts = [];
        if (result.pricesUpdated > 0) parts.push(`${result.pricesUpdated} prices updated`);
        if (result.dividendsAdded > 0) parts.push(`${result.dividendsAdded} new dividends added`);

        await loadPortfolioData();
        if (parts.length > 0) {
            showToast(parts.join(', '), 'success');
        }
    } catch (error) {
        console.error('Auto-update failed:', error);
        showToast('Failed to update prices', 'error');
    } finally {
        if (timerEl) timerEl.classList.remove('refreshing');
    }
}

// Keep as alias for refresh button
async function refreshLivePrices() {
    await autoUpdatePortfolio();
}

function showToast(message, type = 'info') {
    let container = document.querySelector('.toast-container');
    if (!container) {
        container = document.createElement('div');
        container.className = 'toast-container';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
        toast.classList.add('toast-fade-out');
        toast.addEventListener('animationend', () => toast.remove());
    }, 3000);
}

// ============ CSV Import/Export ============

async function exportPortfolio() {
    try {
        const id = currentPortfolioId === 'all' ? 'all' : currentPortfolioId;
        const data = await api(`/portfolios/${id}/export`);

        // Convert to CSV
        const headers = ['Date', 'Type', 'Symbol', 'Name', 'Shares', 'Price', 'Commission', 'Total'];
        const rows = data.transactions.map(t => [t.date, t.type, t.symbol, t.name, t.shares || '', t.price, t.commission || 0, t.total.toFixed(2)]);
        const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');

        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `portfolio-export-${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        showToast('Portfolio exported!', 'success');
    } catch (error) {
        showToast('Export failed: ' + error.message, 'error');
    }
}

async function handleCSVFileSelected(file) {
    setText('csv-file-name', file.name);
    try {
        const text = await file.text();
        const lines = text.split('\n').filter(l => l.trim());
        if (lines.length < 2) { showToast('CSV file appears empty', 'error'); return; }

        const headers = lines[0].split(',').map(h => h.trim());
        const previewHead = document.getElementById('csv-preview-head');
        const previewBody = document.getElementById('csv-preview-body');
        if (previewHead) previewHead.innerHTML = `<tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr>`;
        if (previewBody) {
            const previewRows = lines.slice(1, 6); // Show first 5 rows
            previewBody.innerHTML = previewRows.map(line => {
                const vals = line.split(',').map(v => v.trim());
                return `<tr>${vals.map(v => `<td>${v}</td>`).join('')}</tr>`;
            }).join('');
        }

        const rowCount = document.getElementById('csv-row-count');
        if (rowCount) rowCount.textContent = `${lines.length - 1} transactions found`;

        const preview = document.getElementById('csv-preview');
        if (preview) preview.style.display = 'block';

        const confirmBtn = document.getElementById('btn-confirm-import');
        if (confirmBtn) confirmBtn.disabled = false;
    } catch (err) {
        showToast('Failed to read CSV file', 'error');
    }
}

async function importCSV(file) {
    if (currentPortfolioId === 'all') { showToast('Select a specific portfolio to import into', 'error'); return; }

    const text = await file.text();
    const lines = text.split('\n').filter(l => l.trim());
    if (lines.length < 2) { showToast('CSV file is empty', 'error'); return; }

    const headers = lines[0].toLowerCase().split(',').map(h => h.trim());
    const trades = [];

    const errors = [];
    for (let i = 1; i < lines.length; i++) {
        const values = lines[i].split(',').map(v => v.trim());
        const row = {};
        headers.forEach((h, idx) => { row[h] = values[idx]; });

        const date = row.date || row.trade_date || '';
        const type = (row.type || row.action || 'buy').toLowerCase();
        const symbol = (row.symbol || row.ticker || '').toUpperCase();
        const price = parseFloat(row.price || row.cost || 0);

        // Validate each row
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            errors.push(`Row ${i}: Invalid date format "${date}" (expected YYYY-MM-DD)`);
            continue;
        }
        if (!['buy', 'sell', 'dividend'].includes(type)) {
            errors.push(`Row ${i}: Invalid type "${type}"`);
            continue;
        }
        if (!symbol || symbol.length > 20) {
            errors.push(`Row ${i}: Invalid symbol "${symbol}"`);
            continue;
        }
        if (isNaN(price) || price < 0) {
            errors.push(`Row ${i}: Invalid price "${row.price}"`);
            continue;
        }

        trades.push({
            date,
            type,
            symbol,
            name: row.name || row.company || symbol,
            shares: parseFloat(row.shares || row.quantity || 0),
            price,
            commission: parseFloat(row.commission || row.fee || row.fees || 0)
        });
    }

    if (errors.length > 0) {
        showToast(`${errors.length} row(s) skipped due to validation errors`, 'warning');
        console.warn('CSV import validation errors:', errors);
    }

    try {
        const result = await api(`/portfolios/${currentPortfolioId}/import-csv`, { method: 'POST', body: JSON.stringify({ trades }) });
        showToast(`Imported ${result.imported} transactions!`, 'success');
        await loadPortfolioData();
    } catch (error) { showToast('Import failed: ' + error.message, 'error'); }
}

// ============ Cash Tab ============

let cashEntries = [];

async function loadCashTab() {
    if (currentPortfolioId === 'all') {
        document.getElementById('btn-add-cash').style.display = 'none';
        // For "All", aggregate across portfolios — show empty state with note
        document.getElementById('cash-entries-body').innerHTML =
            `<tr class="empty-row"><td colspan="5">Select a specific portfolio to manage cash entries.</td></tr>`;
        setText('cash-total-balance', formatCurrency(stats.cashBalance || 0));
        setText('cash-total-deposited', '—');
        setText('cash-total-withdrawn', '');
        setText('cash-entry-count', '');
        return;
    }
    document.getElementById('btn-add-cash').style.display = '';
    try {
        cashEntries = await api(`/portfolios/${currentPortfolioId}/cash`);
        renderCashEntries();
    } catch (e) {
        showToast('Failed to load cash entries', 'error');
    }
}

function renderCashEntries() {
    const tbody = document.getElementById('cash-entries-body');
    const currency = portfolios.find(p => p.id === currentPortfolioId)?.currency || 'USD';

    let totalDeposited = 0, totalWithdrawn = 0;
    cashEntries.forEach(e => {
        const amt = parseFloat(e.amount) || 0;
        if (e.type === 'deposit') totalDeposited += amt;
        else totalWithdrawn += amt;
    });
    const balance = totalDeposited - totalWithdrawn;

    const balEl = document.getElementById('cash-total-balance');
    balEl.textContent = formatCurrency(balance, currency);
    balEl.className = `stat-card-value large ${balance >= 0 ? 'positive' : 'negative'}`;
    setText('cash-total-deposited', formatCurrency(totalDeposited, currency));
    setText('cash-total-withdrawn', `${formatCurrency(totalWithdrawn, currency)} withdrawn`);
    setText('cash-entry-count', `${cashEntries.length} ${cashEntries.length === 1 ? 'entry' : 'entries'}`);

    if (cashEntries.length === 0) {
        tbody.innerHTML = `<tr class="empty-row"><td colspan="5">No cash entries yet. Click "+ Add Cash" to add one.</td></tr>`;
        return;
    }

    tbody.innerHTML = cashEntries.map(entry => {
        const isDeposit = entry.type === 'deposit';
        const amt = parseFloat(entry.amount) || 0;
        return `<tr>
            <td>
                <span class="tx-type-badge tx-type-${isDeposit ? 'buy' : 'sell'}">
                    ${isDeposit ? '↓ Deposit' : '↑ Withdrawal'}
                </span>
            </td>
            <td>${entry.date}</td>
            <td class="text-right ${isDeposit ? 'positive' : 'negative'}">
                ${isDeposit ? '+' : '-'}${formatCurrency(amt, currency)}
            </td>
            <td class="text-muted">${entry.note || '—'}</td>
            <td class="text-right">
                <button class="btn-icon-sm btn-danger-sm" onclick="deleteCashEntry(${entry.id})" title="Delete">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                        <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>
                    </svg>
                </button>
            </td>
        </tr>`;
    }).join('');
}

async function deleteCashEntry(entryId) {
    if (!confirm('Delete this cash entry?')) return;
    try {
        await api(`/portfolios/${currentPortfolioId}/cash/${entryId}`, { method: 'DELETE' });
        cashEntries = cashEntries.filter(e => e.id !== entryId);
        renderCashEntries();
        await loadPortfolioData();
        showToast('Cash entry deleted', 'success');
    } catch (e) {
        showToast('Failed to delete cash entry', 'error');
    }
}

// Init cash tab button + form
document.getElementById('btn-add-cash').addEventListener('click', () => {
    document.getElementById('cash-date-input').value = new Date().toISOString().split('T')[0];
    document.getElementById('cash-type-input').value = 'deposit';
    document.getElementById('cash-amount-input').value = '';
    document.getElementById('cash-note-input').value = '';
    openModal('modal-cash');
});

document.getElementById('form-cash').addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = document.getElementById('cash-type-input').value;
    const date = document.getElementById('cash-date-input').value;
    const amount = parseFloat(document.getElementById('cash-amount-input').value);
    const note = document.getElementById('cash-note-input').value.trim();
    if (!date || !amount || amount <= 0) return;
    try {
        const entry = await api(`/portfolios/${currentPortfolioId}/cash`, {
            method: 'POST',
            body: JSON.stringify({ type, date, amount, note: note || null })
        });
        cashEntries.unshift(entry);
        renderCashEntries();
        closeModal('modal-cash');
        await loadPortfolioData();
        showToast('Cash entry added!', 'success');
    } catch (err) {
        showToast(err.message, 'error');
    }
});

// ============ Invested Tab ============

let investedEntries = [];

async function loadInvestedTab() {
    // Populate portfolio selector in modal
    const sel = document.getElementById('invested-portfolio-input');
    sel.innerHTML = '<option value="">All Portfolios</option>' +
        portfolios.map(p => `<option value="${p.id}">${p.name}</option>`).join('');

    // Fetch entries filtered by current portfolio (or all)
    const qs = currentPortfolioId !== 'all' ? `?portfolio_id=${currentPortfolioId}` : '';
    try {
        investedEntries = await api(`/portfolios/invested-entries${qs}`);
        renderInvestedEntries();
    } catch (e) {
        showToast('Failed to load investment entries', 'error');
    }
}

function renderInvestedEntries() {
    const tbody = document.getElementById('invested-entries-body');
    let total = 0;
    investedEntries.forEach(e => { total += parseFloat(e.amount) || 0; });

    const totalEl = document.getElementById('invested-total');
    totalEl.textContent = formatCurrency(total);
    totalEl.className = `stat-card-value large ${total >= 0 ? 'positive' : 'negative'}`;
    setText('invested-entry-count', `${investedEntries.length} ${investedEntries.length === 1 ? 'entry' : 'entries'}`);

    if (investedEntries.length > 0) {
        const last = investedEntries[0];
        setText('invested-last-date', last.date);
        setText('invested-last-amount', formatCurrency(parseFloat(last.amount)));
    } else {
        setText('invested-last-date', '—');
        setText('invested-last-amount', '');
    }

    if (investedEntries.length === 0) {
        tbody.innerHTML = `<tr class="empty-row"><td colspan="5">No investment entries yet. Click "+ Add Invested" to add one.</td></tr>`;
        return;
    }

    tbody.innerHTML = investedEntries.map(entry => {
        const amt = parseFloat(entry.amount) || 0;
        const portfolioLabel = entry.portfolio_name
            ? `<span class="tx-type-badge" style="background:rgba(99,102,241,0.15);color:#818cf8">${entry.portfolio_name}</span>`
            : `<span class="text-muted">All Portfolios</span>`;
        return `<tr>
            <td>${entry.date}</td>
            <td>${portfolioLabel}</td>
            <td class="text-right positive">+${formatCurrency(amt)}</td>
            <td class="text-muted">${entry.note || '—'}</td>
            <td class="text-right" style="display:flex;gap:4px;justify-content:flex-end">
                <button class="btn-icon-sm" onclick="editInvestedEntry(${entry.id})" title="Edit" style="color:var(--text-secondary)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                    </svg>
                </button>
                <button class="btn-icon-sm btn-danger-sm" onclick="deleteInvestedEntry(${entry.id})" title="Delete">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                        <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>
                    </svg>
                </button>
            </td>
        </tr>`;
    }).join('');
}

async function deleteInvestedEntry(entryId) {
    if (!confirm('Delete this investment entry?')) return;
    try {
        await api(`/portfolios/invested-entries/${entryId}`, { method: 'DELETE' });
        investedEntries = investedEntries.filter(e => e.id !== entryId);
        renderInvestedEntries();
        showToast('Investment entry deleted', 'success');
    } catch (e) {
        showToast('Failed to delete investment entry', 'error');
    }
}

let investedEditId = null;

function openInvestedModal(entry = null) {
    investedEditId = entry ? entry.id : null;
    document.querySelector('#modal-invested .modal-title').textContent = entry ? 'Edit Investment Entry' : 'Add Investment Entry';
    document.querySelector('#modal-invested [type="submit"]').textContent = entry ? 'Save Changes' : 'Add Entry';
    const sel = document.getElementById('invested-portfolio-input');
    sel.value = entry ? (entry.portfolio_id ? String(entry.portfolio_id) : '') : (currentPortfolioId !== 'all' ? String(currentPortfolioId) : '');
    document.getElementById('invested-date-input').value = entry ? entry.date : new Date().toISOString().split('T')[0];
    document.getElementById('invested-amount-input').value = entry ? parseFloat(entry.amount) : '';
    document.getElementById('invested-note-input').value = entry ? (entry.note || '') : '';
    openModal('modal-invested');
}

function editInvestedEntry(entryId) {
    const entry = investedEntries.find(e => e.id === entryId);
    if (entry) openInvestedModal(entry);
}

document.getElementById('btn-add-invested').addEventListener('click', () => openInvestedModal());

document.getElementById('form-invested').addEventListener('submit', async (e) => {
    e.preventDefault();
    const portfolio_id = document.getElementById('invested-portfolio-input').value || null;
    const date = document.getElementById('invested-date-input').value;
    const amount = parseFloat(document.getElementById('invested-amount-input').value);
    const note = document.getElementById('invested-note-input').value.trim();
    if (!date || !amount || amount <= 0) return;
    try {
        const isEdit = investedEditId !== null;
        const entry = await api(
            isEdit ? `/portfolios/invested-entries/${investedEditId}` : '/portfolios/invested-entries',
            { method: isEdit ? 'PUT' : 'POST', body: JSON.stringify({ date, amount, note: note || null, portfolio_id }) }
        );
        if (isEdit) {
            const idx = investedEntries.findIndex(e => e.id === investedEditId);
            if (idx !== -1) investedEntries[idx] = entry;
        } else {
            investedEntries.unshift(entry);
        }
        renderInvestedEntries();
        closeModal('modal-invested');
        showToast(isEdit ? 'Investment entry updated!' : 'Investment entry added!', 'success');
    } catch (err) {
        showToast(err.message, 'error');
    }
});
