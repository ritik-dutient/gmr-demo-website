/* ============================================================================
   GMR / Delhi Duty Free — Live Data Principal Rights (DSR) Module
   Calls the real dpo-assistant-ingestor /api/public/dsar/* API with
   credentials:'include' (dsar_session_customer HttpOnly cookie).
   - Automatically targets http(s)://<hostname>:8090 when served locally.
   - Syncs live Branding, Banners, Portal Layout, Dynamic Intake Forms,
     SLAs, and Email settings from GET /api/public/dsar/portal-config.
   ============================================================================ */
(function () {
  'use strict';

  const STORAGE_API_KEY = 'gmr-dsr-api-base';
  const STORAGE_COMPANY_KEY = 'gmr-dsr-company-id';
  const POLL_MS = 5000;
  const CHAT_POLL_MS = 4000;
  const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024;

  const DATA_SUBJECT_CATEGORIES = [
    {
      value: 'Customers',
      label: 'Customer',
      desc: 'online orders, pre-order, Click & Collect, in-store purchases',
    },
    {
      value: 'Website users',
      label: 'Website or app user',
      desc: 'browsed or created an account',
    },
    {
      value: 'Loyalty member',
      label: 'Loyalty member',
      desc: 'member of the rewards programme',
    },
    {
      value: 'Lost & Found claimant',
      label: 'Lost & Found claimant',
      desc: 'reported or claimed a lost item',
    },
    {
      value: 'Employees',
      label: 'Employee or former employee',
      desc: 'staff of {company}',
    },
  ];

  const DEFAULT_RIGHT_CARDS = [
    {
      k: 'access',
      section: 'SECTION 11',
      label: 'Get a summary of my data',
      desc: 'See what personal data we hold about you and how we use it.',
      on: true,
    },
    {
      k: 'correction',
      section: 'SECTION 12',
      label: 'Correct or update my data',
      desc: 'Fix details that are wrong, incomplete or out of date.',
      on: true,
    },
    {
      k: 'erasure',
      section: 'SECTION 12',
      label: 'Erase my data',
      desc: 'Ask us to delete personal data we no longer need.',
      on: true,
    },
  ];

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function isLocalHost() {
    return (
      location.hostname === 'localhost'
      || location.hostname === '127.0.0.1'
      || location.protocol === 'file:'
    );
  }

  function resolveApiBase() {
    try {
      const qs = new URLSearchParams(location.search);
      const override = qs.get('dsarApi');
      if (override !== null) {
        const clean = override.trim().replace(/\/$/, '');
        sessionStorage.setItem(STORAGE_API_KEY, clean);
        return clean;
      }
      const saved = sessionStorage.getItem(STORAGE_API_KEY);
      if (saved !== null) return saved;
    } catch {
      /* ignore storage errors */
    }
    if (typeof window.__GMR_DSAR_API_BASE__ === 'string' && window.__GMR_DSAR_API_BASE__.trim()) {
      return window.__Gmr_DSAR_API_BASE__ || window.__GMR_DSAR_API_BASE__.trim().replace(/\/$/, '');
    }
    if (isLocalHost()) {
      const proto = location.protocol === 'file:' ? 'http:' : location.protocol;
      const host = location.hostname || 'localhost';
      return `${proto}//${host}:8090`;
    }
    return 'https://backend-oci-stage.dutientlabs.ai';
  }

  const state = {
    booted: false,
    loading: false,
    busy: false,
    error: '',
    notice: '',
    account: null,
    authTab: 'login',
    authStep: 'form',
    authForm: {
      fullName: '',
      email: '',
      mobile: '',
      password: '',
      pendingPassword: '',
      otp: '',
      otpBypassed: false,
      bypassToken: '',
    },
    companies: [],
    companyId: '',
    portalConfig: null,
    portalConfigSig: '',
    portalConfigVersion: 1,
    bannerLang: 'en',
    bannerDismissed: false,
    nominationDriveUrl: '',
    requests: [],
    communications: [],
    chatInbox: [],
    notificationsOpen: false,
    ack: null,
    form: freshForm(),
    pollTimer: null,
    configPollTimer: null,
    chatTimer: null,
    activeChat: null,
    helpers: null,
  };

  function freshForm() {
    return {
      kind: null, // 'access' | 'correction' | 'erasure'
      capacity: 'data-subject', // 'data-subject' | 'nominee'
      categories: ['Customers'],
      description: '',
      channel: 'account', // 'account' | 'sms'
      custom: {}, // key -> string
      customFiles: {}, // key -> { name, size }
      nomineeRelation: '',
      nomineeEmail: '',
      nomineeCodeSent: false,
      nomineeOtp: '',
      nomineeVerified: false,
      nominationUploaded: false,
      captchaOk: false,
      declaration: false,
    };
  }

  function rerender() {
    if (state.helpers && typeof state.helpers.rerender === 'function') {
      state.helpers.rerender();
    }
  }

  function toast(msg) {
    if (state.helpers && typeof state.helpers.toast === 'function') {
      state.helpers.toast(msg, 'ddf');
    }
  }

  async function api(path, opts) {
    const base = resolveApiBase();
    const url = `${base}${path}`;
    let res;
    try {
      res = await fetch(url, {
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        ...(opts || {}),
      });
    } catch {
      throw new Error(
        `Cannot reach DSR backend at ${base || location.origin}. Start dpo-assistant-ingestor (default http://localhost:8090) or pass ?dsarApi=<url>.`,
      );
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      if (res.status === 401) {
        state.account = null;
        stopPolling();
      }
      throw new Error(json.message || `Request failed (${res.status}).`);
    }
    return json;
  }

  function pickDefaultCompany(companies) {
    if (!companies || !companies.length) return '';
    try {
      const qsId = new URLSearchParams(location.search).get('companyId');
      if (qsId && companies.some((c) => c.id === qsId)) return qsId;
    } catch {
      /* ignore */
    }
    try {
      const saved = localStorage.getItem(STORAGE_COMPANY_KEY);
      if (saved && companies.some((c) => c.id === saved)) return saved;
    } catch {
      /* ignore */
    }
    const gmr = companies.find((c) => /gmr|delhi duty free|ddf/i.test(c.name));
    return (gmr || companies[0]).id;
  }

  function selectedCompany() {
    return state.companies.find((c) => c.id === state.companyId) || null;
  }

  function applyBrandCssVars() {
    const pc = state.portalConfig;
    const brand = pc && pc.brand;
    const root = document.documentElement;
    if (!root || !brand) return;
    if (brand.primary) root.style.setProperty('--bp', brand.primary);
    if (brand.secondary) root.style.setProperty('--bs', brand.secondary);
  }

  async function loadPortalConfig(forceRender) {
    try {
      const qs = state.companyId ? `?companyId=${encodeURIComponent(state.companyId)}` : '';
      const payload = await api(`/api/public/dsar/portal-config${qs}`);
      if (!payload || !payload.published) return;
      if (!state.companyId && payload.companyId) {
        state.companyId = payload.companyId;
      }
      const nextSig = JSON.stringify(payload.published);
      const changed = nextSig !== state.portalConfigSig;
      state.portalConfig = payload.published;
      state.portalConfigVersion = payload.publishedVersion || 1;
      state.portalConfigSig = nextSig;
      applyBrandCssVars();
      if (changed || forceRender) {
        rerender();
      }
    } catch {
      /* ignore if backend temporarily unreachable before sign-in */
    }
  }

  function ensureConfigPolling() {
    if (state.configPollTimer) return;
    void loadPortalConfig(false);
    state.configPollTimer = window.setInterval(() => {
      if (!document.hidden) void loadPortalConfig(false);
    }, POLL_MS);
  }

  window.addEventListener('focus', () => {
    void loadPortalConfig(false);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void loadPortalConfig(false);
  });

  async function loadNominationDrive(companyId) {
    if (!state.account) return;
    try {
      const qs = companyId ? `?companyId=${encodeURIComponent(companyId)}` : '';
      const payload = await api(`/api/public/dsar/nomination-drive${qs}`);
      state.nominationDriveUrl = (payload && payload.url) || '';
    } catch {
      state.nominationDriveUrl = '';
    }
  }

  async function loadPortalData(includeCompanies) {
    if (!state.account) return;
    const calls = [
      api('/api/public/dsar/requests'),
      api('/api/public/dsar/communications'),
      api('/api/public/dsar/messages'),
    ];
    if (includeCompanies) calls.push(api('/api/public/dsar/companies'));
    const [reqRes, comRes, msgRes, coRes] = await Promise.all(calls);
    state.requests = (reqRes && reqRes.requests) || [];
    state.communications = (comRes && comRes.communications) || [];
    state.chatInbox = (msgRes && msgRes.inbox) || [];
    if (includeCompanies && coRes) {
      state.companies = coRes.companies || [];
      if (!state.companyId || !state.companies.some((c) => c.id === state.companyId)) {
        state.companyId = pickDefaultCompany(state.companies);
        if (state.companyId) {
          try { localStorage.setItem(STORAGE_COMPANY_KEY, state.companyId); } catch {}
        }
      }
      await Promise.all([
        loadNominationDrive(state.companyId),
        loadPortalConfig(false),
      ]);
    }
  }

  async function ensureSession() {
    if (state.booted || state.loading) return;
    state.loading = true;
    state.error = '';
    try {
      const [session] = await Promise.all([
        api('/api/public/dsar/session?role=customer'),
        loadPortalConfig(false),
      ]);
      state.booted = true;
      if (session && session.signedIn && session.account) {
        state.account = session.account;
        await loadPortalData(true);
      } else {
        state.account = null;
      }
    } catch (err) {
      state.booted = true;
      state.error = err instanceof Error ? err.message : 'Unable to reach DSR service.';
    } finally {
      state.loading = false;
      rerender();
    }
  }

  function startPolling() {
    if (state.pollTimer || !state.account) return;
    state.pollTimer = window.setInterval(() => {
      if (document.hidden || !state.account) return;
      Promise.all([loadPortalData(false), loadPortalConfig(false)])
        .then(() => rerender())
        .catch(() => {});
    }, POLL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    stopChatPolling();
  }

  function stopChatPolling() {
    if (state.chatTimer) {
      window.clearInterval(state.chatTimer);
      state.chatTimer = null;
    }
  }

  function unreadNotifCount() {
    return state.communications.filter((c) => !c.read).length;
  }

  function unreadChatFor(requestId) {
    const row = state.chatInbox.find((r) => r.requestId === requestId);
    return row ? row.unreadCount : 0;
  }

  function looksLikeEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
  }

  /* ================= Published Banner Rendering ================= */
  function shouldShowBannerOnRoute(banner, route) {
    if (!banner || banner.mode === 'off' || state.bannerDismissed) return false;
    if (banner.where === 'all') return true;
    if (banner.where === 'home') return route === 'home';
    if (banner.where === 'rights') return route === 'dsr-rights';
    if (banner.where === 'both') return route === 'home' || route === 'dsr-rights';
    return route === 'home';
  }

  function bannerBgStyle(banner) {
    if (banner.grad && banner.bg1 && banner.bg2) {
      return `background:linear-gradient(125deg,${banner.bg1},${banner.bg2})`;
    }
    return `background:${banner.bg1 || '#1f3b73'}`;
  }

  function renderBannerZone(zone, route) {
    const pc = state.portalConfig;
    if (!pc || !pc.banner) return '';
    const b = pc.banner;
    if (zone === 'langbar') {
      if (!shouldShowBannerOnRoute(b, route) || b.mode === 'bar') return '';
      return `<div class="c-langbar">
        <span>Language:</span>
        <button type="button" id="dsrLangEn" class="${state.bannerLang === 'en' ? 'on' : ''}">EN</button>
        <button type="button" id="dsrLangHi" class="${state.bannerLang === 'hi' ? 'on' : ''}">हिन्दी</button>
      </div>`;
    }
    if (!shouldShowBannerOnRoute(b, route) || b.mode !== zone) return '';

    const lang = state.bannerLang === 'hi' ? 'hi' : 'en';
    const title = (b.title && (b.title[lang] || b.title.en)) || '';
    const msg = (b.msg && (b.msg[lang] || b.msg.en)) || '';
    const cta = (b.cta && (b.cta[lang] || b.cta.en)) || 'Manage my privacy rights';
    const slaDays = pc.types && pc.types.access ? pc.types.access.days : 90;
    const shield = b.icon ? '<span style="font-size:18px;margin-right:8px" aria-hidden="true">🛡</span>' : '';
    const daysPill = b.days ? `<span class="c-badge">${esc(slaDays)}-day response</span>` : '';
    const closeBtn = b.dismiss ? `<button type="button" class="c-close" id="dsrBannerClose" aria-label="Dismiss banner">×</button>` : '';
    const ctaBtn = `<button type="button" class="c-cta" id="dsrBannerCta" style="background:${esc(b.ctaBg || '#fff')};color:${esc(b.ctaText || '#1f3b73')}">${esc(cta)}</button>`;

    if (zone === 'bar') {
      return `<div class="c-top" style="${bannerBgStyle(b)};color:${esc(b.text || '#fff')};border-radius:${Number(b.radius || 0)}px">
        ${shield}<strong>${esc(title)}</strong> <span style="opacity:.92">${esc(msg)}</span> ${daysPill}
        <span style="margin-left:auto;display:flex;align-items:center;gap:10px">${ctaBtn}${closeBtn}</span>
      </div>`;
    }

    if (zone === 'floating') {
      return `<div class="c-float" style="${bannerBgStyle(b)};color:${esc(b.text || '#fff')};border-radius:${Math.max(8, Number(b.radius || 10))}px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          ${shield}<strong style="font-size:14px">${esc(title)}</strong>${closeBtn}
        </div>
        <p style="font-size:12px;line-height:1.45;opacity:.92;margin:0 0 10px">${esc(msg)}</p>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">${ctaBtn}${daysPill}</div>
      </div>`;
    }

    // hero zone
    const alignCss = b.align === 'center' ? 'text-align:center;align-items:center;' : 'text-align:left;align-items:flex-start;';
    const radiusPx = Number(b.radius || 0);
    return `<div class="c-hero" style="${bannerBgStyle(b)};color:${esc(b.text || '#fff')};min-height:${Number(b.height || 150)}px;border-radius:${radiusPx}px;margin:${radiusPx > 0 ? '12px 40px 0' : '0'};${alignCss}">
      ${closeBtn ? `<div style="position:absolute;right:20px;top:14px">${closeBtn}</div>` : ''}
      <div class="c-hero-row">${shield}<h2>${esc(title)}</h2>${daysPill}</div>
      <p>${esc(msg)}</p>
      <div style="margin-top:6px">${ctaBtn}</div>
    </div>`;
  }

  /* ================= Portal Views ================= */
  function accountShell(activeRoute, breadcrumbLabel, innerHtml) {
    const acct = state.account;
    const brandName = (state.portalConfig && state.portalConfig.brand && state.portalConfig.brand.name) || 'Privacy Rights Portal';
    const whoName = acct ? acct.fullName : brandName;
    const whoSub = acct ? acct.email : 'Sign in to manage DSR requests';
    return `<div class="ddf-crumb"><a data-go="home">Home</a> › <a data-go="privacy">My Account</a> › ${esc(breadcrumbLabel)}</div>
    <div class="ddf-acct dsr-wrap">
      <div class="ddf-side">
        <div class="who"><b>${esc(whoName)}</b>${esc(whoSub)}</div>
        <a data-go="home">Store Home</a>
        <a data-go="privacy">Privacy &amp; Consent</a>
        <a class="${activeRoute === 'dsr-rights' ? 'on' : ''}" data-go="dsr-rights">Your privacy rights</a>
        <a class="${activeRoute === 'dsr-requests' ? 'on' : ''}" data-go="dsr-requests">My privacy requests</a>
      </div>
      <div>${innerHtml}</div>
    </div>`;
  }

  function renderContextBar() {
    if (!state.account) return '';
    const unread = unreadNotifCount();
    const companyOpts = state.companies.length
      ? state.companies
        .map((c) => `<option value="${esc(c.id)}" ${c.id === state.companyId ? 'selected' : ''}>${esc(c.name)}</option>`)
        .join('')
      : '<option value="">No active organizations found</option>';
    return `<div class="dsr-ctxbar">
      <div class="dsr-ctx-who">
        <strong>${esc(state.account.fullName)}</strong>
        <span>${esc(state.account.email)}</span>
        <span class="dsr-verified-pill">✓ Verified</span>
      </div>
      <div class="dsr-co-picker">
        <label for="dsrCoSelect">Organization</label>
        <select id="dsrCoSelect" class="dsr-co-select" ${state.companies.length ? '' : 'disabled'}>${companyOpts}</select>
      </div>
      <div class="dsr-ctx-actions">
        <button type="button" class="dsr-icon-btn" id="dsrNotifToggle">
          🔔 Updates${unread > 0 ? `<span class="dsr-badge">${unread}</span>` : ''}
        </button>
        <button type="button" class="dsr-icon-btn" id="dsrSignOutBtn">Sign Out</button>
      </div>
    </div>`;
  }

  function renderNotificationsPanel() {
    if (!state.account || !state.notificationsOpen) return '';
    const items = state.communications;
    return `<div class="dsr-notif-panel">
      <div class="dsr-notif-hd">
        <span>Updates &amp; Communications (${items.length})</span>
        <button type="button" class="dsr-link-btn" id="dsrNotifClose">Close</button>
      </div>
      ${items.length === 0
        ? '<div style="padding:14px 16px;font-size:12.5px;color:#666">No updates yet.</div>'
        : items.map((c) => `<button type="button" class="dsr-notif-item ${c.read ? '' : 'unread'}" data-dsr-comm="${esc(c.id)}">
            ${c.read ? '<span style="width:8px;flex-shrink:0"></span>' : '<span class="dsr-unread-dot"></span>'}
            <div>
              <div style="font-weight:800;color:#222">${esc(c.title)}</div>
              <div style="color:#555;margin-top:2px">${esc(c.body)}</div>
              <div style="font-size:11px;color:#888;margin-top:3px">${esc(c.date || c.createdAt || '')}${c.relatedId ? ` · ${esc(c.relatedId)}` : ''}</div>
            </div>
          </button>`).join('')}
    </div>`;
  }

  function renderBanners() {
    let html = '';
    if (location.protocol === 'file:') {
      html += `<div class="dsr-alert dsr-alert-warn"><strong>Opened via file://</strong> — Browser security blocks session cookies on <code>file://</code>. Serve this folder locally over HTTP (for example <code>npx serve -l 8080</code>) and open <code>http://localhost:8080</code>.</div>`;
    }
    if (state.error) {
      html += `<div class="dsr-alert dsr-alert-err">${esc(state.error)}</div>`;
    }
    if (state.notice) {
      html += `<div class="dsr-alert dsr-alert-ok">${esc(state.notice)}</div>`;
    }
    return html;
  }

  function renderAuthGate() {
    const f = state.authForm;
    const isReg = state.authTab === 'register';
    const localHint = isLocalHost()
      ? `<div class="dsr-dev-hint">
          <span><b>Local dev tip:</b> Seeded customer <code>ritek@dutientlabs.ai</code> / <code>12345678</code> (OTP bypassed) · API <code>${esc(resolveApiBase())}</code></span>
          <button type="button" class="dsr-link-btn" id="dsrFillSeed">Fill seeded credentials</button>
        </div>`
      : '';

    if (state.authStep === 'otp') {
      return `<div class="dsr-auth-card">
        <h3 style="font-size:17px;font-weight:800;margin-bottom:4px">Verify your identity</h3>
        <p class="ddf-sub">${f.otpBypassed ? 'Seeded customer account detected (OTP bypassed for local testing).' : `We sent a 6-digit verification code to ${esc(f.email)}.`}</p>
        ${f.otpBypassed
          ? '<p style="font-size:12.5px;color:#166534;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:10px 12px;margin-top:14px">Click <b>Verify &amp; Continue</b> to open your Data Principal workspace.</p>'
          : `<div class="dsr-field">
              <label for="dsrOtpCode">6-digit email verification code</label>
              <input id="dsrOtpCode" class="dsr-input dsr-otp-input" inputmode="numeric" maxlength="6" placeholder="000000" value="${esc(f.otp)}" />
            </div>`}
        <div class="dsr-actions">
          <button type="button" class="dsr-btn" id="dsrVerifyOtpBtn" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Verifying…' : 'Verify &amp; Continue'}</button>
          <button type="button" class="dsr-btn-o" id="dsrAuthBackBtn" ${state.busy ? 'disabled' : ''}>Back</button>
          ${f.otpBypassed ? '' : `<button type="button" class="dsr-link-btn" id="dsrResendOtpBtn" ${state.busy ? 'disabled' : ''}>Resend code</button>`}
        </div>
      </div>`;
    }

    return `<div class="dsr-auth-card">
      <div class="dsr-auth-tabs">
        <button type="button" class="dsr-auth-tab ${!isReg ? 'on' : ''}" data-dsr-authtab="login">Sign In</button>
        <button type="button" class="dsr-auth-tab ${isReg ? 'on' : ''}" data-dsr-authtab="register">Create Account</button>
      </div>
      <p class="ddf-sub" style="margin-bottom:14px">${isReg
        ? 'Create a verified data principal account to submit and track requests under DPDPA.'
        : 'Sign in to submit requests, upload nominee documents, and message the privacy office.'}</p>
      <form id="dsrAuthForm">
        ${isReg ? `<div class="dsr-field">
          <label for="dsrAuthName">Full Name</label>
          <input id="dsrAuthName" class="dsr-input" placeholder="e.g. Ananya Mehta" value="${esc(f.fullName)}" required />
        </div>` : ''}
        <div class="dsr-field">
          <label for="dsrAuthEmail">Email Address</label>
          <input id="dsrAuthEmail" type="email" class="dsr-input" placeholder="you@example.com" value="${esc(f.email)}" required />
        </div>
        ${isReg ? `<div class="dsr-field">
          <label for="dsrAuthMobile">Mobile Number</label>
          <input id="dsrAuthMobile" type="tel" class="dsr-input" placeholder="+91 98000 00000" value="${esc(f.mobile)}" required />
        </div>` : ''}
        <div class="dsr-field">
          <label for="dsrAuthPass">Password</label>
          <input id="dsrAuthPass" type="password" class="dsr-input" placeholder="Minimum 8 characters" minlength="8" value="${esc(f.password)}" required />
        </div>
        <div class="dsr-actions">
          <button type="submit" class="dsr-btn" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Sending code…' : (isReg ? 'Create Account &amp; Verify' : 'Continue to Verification')}</button>
        </div>
      </form>
      ${localHint}
    </div>`;
  }

  function renderAckCard() {
    const a = state.ack;
    if (!a) return '';
    return `<div class="dsr-ack">
      <h3>Request received</h3>
      <div class="dsr-kv">
        <span>Reference</span><b>${esc(a.id)}</b>
        <span>Type</span><b>${esc(a.typeLabel)}</b>
        <span>Organization</span><b>${esc(a.companyName)}</b>
        <span>Submitted</span><b>${esc(a.submitted)}</b>
        <span>Due date</span><b>${esc(a.deadline)}</b>
      </div>
      <div class="dsr-actions">
        <button type="button" class="dsr-btn" id="dsrAckTrackBtn">Track in My Privacy Requests</button>
        <button type="button" class="dsr-btn-o" id="dsrAckNewBtn">Submit another request</button>
      </div>
    </div>`;
  }

  function renderNomineeSection() {
    const f = state.form;
    const driveUrl = state.nominationDriveUrl;
    return `<div class="dsr-nominee-box">
      <div class="dsr-lbl">Section 14 Nominee Verification</div>
      <p class="dsr-help">Verify the nominee’s email address via one-time code and upload the nomination certificate to the organization’s secure folder.</p>
      <div class="dsr-two">
        <div class="dsr-field" style="margin-top:0">
          <label for="dsrNomRel">Relationship to Data Principal (optional)</label>
          <input id="dsrNomRel" class="dsr-input" placeholder="e.g. Legal Guardian, Spouse, Authorised Nominee" value="${esc(f.nomineeRelation)}" />
        </div>
        <div class="dsr-field" style="margin-top:0">
          <label for="dsrNomEmail">Nominee Email Address</label>
          <div class="dsr-inline-row">
            <input id="dsrNomEmail" type="email" class="dsr-input" style="flex:1" placeholder="nominee@example.com" value="${esc(f.nomineeEmail)}" ${f.nomineeVerified ? 'disabled' : ''} />
            <button type="button" class="dsr-btn-navy dsr-btn-sm" id="dsrSendNomOtpBtn" ${state.busy || f.nomineeVerified ? 'disabled' : ''}>${f.nomineeVerified ? '✓ Verified' : (f.nomineeCodeSent ? 'Resend OTP' : 'Send OTP')}</button>
          </div>
        </div>
      </div>
      ${f.nomineeCodeSent && !f.nomineeVerified ? `<div class="dsr-field">
        <label for="dsrNomOtp">Enter 6-digit OTP sent to ${esc(f.nomineeEmail)}</label>
        <div class="dsr-inline-row">
          <input id="dsrNomOtp" class="dsr-input dsr-otp-input" inputmode="numeric" maxlength="6" placeholder="000000" value="${esc(f.nomineeOtp)}" />
          <button type="button" class="dsr-btn dsr-btn-sm" id="dsrVerifyNomOtpBtn" ${state.busy ? 'disabled' : ''}>Verify Nominee Email</button>
        </div>
      </div>` : ''}
      <div class="dsr-drive-box">
        <div>
          <strong>Nomination Certificate Folder</strong>
          <div style="color:#666;margin-top:2px">Upload your signed nomination certificate before submitting.</div>
        </div>
        ${driveUrl
          ? `<a href="${esc(driveUrl)}" target="_blank" rel="noopener noreferrer" class="dsr-btn-o dsr-btn-sm" style="text-decoration:none">Open Upload Folder ↗</a>`
          : '<span style="color:#92400e;font-weight:700">No Drive link configured yet for this company</span>'}
      </div>
      <label class="dsr-opt ${f.nominationUploaded ? 'on' : ''}" style="margin-top:10px;margin-bottom:0">
        <input type="checkbox" id="dsrNomUploaded" ${f.nominationUploaded ? 'checked' : ''} />
        <span>I have uploaded the nomination certificate to the folder above.</span>
      </label>
    </div>`;
  }

  function effectivePortalTiles() {
    const pc = state.portalConfig;
    const rawTiles = (pc && pc.portal && Array.isArray(pc.portal.tiles) && pc.portal.tiles.length)
      ? pc.portal.tiles
      : DEFAULT_RIGHT_CARDS;
    return rawTiles.filter((t) => ['access', 'correction', 'erasure'].includes(t.k) && t.on !== false);
  }

  function effectiveFormFields(kind) {
    const pc = state.portalConfig;
    const list = pc && pc.form && pc.form.fields && Array.isArray(pc.form.fields[kind])
      ? pc.form.fields[kind]
      : [
          { k: 'as', label: 'Who is this request for?', type: 'builtin', req: false, on: true },
          { k: 'types', label: 'How are you connected to us?', type: 'builtin', req: true, on: true },
          { k: 'note', label: 'Anything we should know? (optional)', type: 'builtin', req: false, on: true },
          { k: 'channel', label: 'Where should we send the reply?', type: 'builtin', req: false, on: true },
        ];
    return list.filter((f) => f.on !== false);
  }

  function renderDynamicField(field, coLabel) {
    const f = state.form;
    const star = field.req ? ' <span style="color:#b91c1c">*</span>' : '';
    if (field.k === 'as') {
      return `<div class="dsr-field">
        <div class="dsr-lbl">${esc(field.label || 'Who is this request for?')}${star}</div>
        <label class="dsr-opt ${f.capacity === 'data-subject' ? 'on' : ''}">
          <input type="radio" name="dsrCap" value="data-subject" ${f.capacity === 'data-subject' ? 'checked' : ''} />
          <span><b>Myself (Data Principal)</b><small>I am exercising my own statutory rights under DPDPA.</small></span>
        </label>
        <label class="dsr-opt ${f.capacity === 'nominee' ? 'on' : ''}">
          <input type="radio" name="dsrCap" value="nominee" ${f.capacity === 'nominee' ? 'checked' : ''} />
          <span><b>Someone who nominated me (Section 14 Nominee)</b><small>Requires nominee email OTP verification and nomination certificate upload.</small></span>
        </label>
        ${f.capacity === 'nominee' ? renderNomineeSection() : ''}
      </div>`;
    }
    if (field.k === 'types') {
      return `<div class="dsr-field">
        <div class="dsr-lbl">${esc(field.label || `How are you connected to ${coLabel}?`)}${star}</div>
        <div class="dsr-help">Select all that apply.</div>
        <div class="dsr-two dsr-cat-grid">
          ${DATA_SUBJECT_CATEGORIES.map((cat) => {
            const checked = f.categories.includes(cat.value);
            const desc = cat.desc.replace('{company}', coLabel);
            return `<label class="dsr-opt dsr-cat-card ${checked ? 'on' : ''}">
              <input type="checkbox" data-dsr-cat="${esc(cat.value)}" ${checked ? 'checked' : ''} />
              <span><b>${esc(cat.label)}</b><small>${esc(desc)}</small></span>
            </label>`;
          }).join('')}
        </div>
      </div>`;
    }
    if (field.k === 'note') {
      return `<div class="dsr-field">
        <label for="dsrDesc">${esc(field.label || 'Anything we should know? (optional)')}${star}</label>
        <div class="dsr-help">Please do not include ID numbers, health or financial details.</div>
        <textarea id="dsrDesc" class="dsr-textarea" maxlength="4000">${esc(f.description)}</textarea>
      </div>`;
    }
    if (field.k === 'channel') {
      return `<div class="dsr-field">
        <div class="dsr-lbl">${esc(field.label || 'Where should we send the reply?')}${star}</div>
        <div class="dsr-two" style="margin-top:6px">
          <label class="dsr-opt ${f.channel === 'account' ? 'on' : ''}" style="margin-bottom:0">
            <input type="radio" name="dsrChannel" value="account" ${f.channel === 'account' ? 'checked' : ''} />
            <span><b>My privacy requests account</b><small>Read securely when signed in.</small></span>
          </label>
          <label class="dsr-opt ${f.channel === 'sms' ? 'on' : ''}" style="margin-bottom:0">
            <input type="radio" name="dsrChannel" value="sms" ${f.channel === 'sms' ? 'checked' : ''} />
            <span><b>SMS alert to registered mobile</b><small>We will also update your portal requests.</small></span>
          </label>
        </div>
      </div>`;
    }

    const val = String(f.custom[field.k] ?? '');
    const idAttr = `dsrCustom_${esc(field.k)}`;
    if (field.type === 'textarea') {
      return `<div class="dsr-field">
        <label for="${idAttr}">${esc(field.label)}${star}</label>
        <textarea id="${idAttr}" data-dsr-custom="${esc(field.k)}" class="dsr-textarea" maxlength="4000">${esc(val)}</textarea>
      </div>`;
    }
    if (field.type === 'select') {
      const opts = String(field.opts || '').split(',').map((s) => s.trim()).filter(Boolean);
      return `<div class="dsr-field">
        <label for="${idAttr}">${esc(field.label)}${star}</label>
        <select id="${idAttr}" data-dsr-custom="${esc(field.k)}" class="dsr-select">
          <option value="">Choose an option…</option>
          ${opts.map((o) => `<option value="${esc(o)}" ${val === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
        </select>
      </div>`;
    }
    if (field.type === 'file') {
      const fileMeta = f.customFiles[field.k];
      return `<div class="dsr-field">
        <label for="${idAttr}">${esc(field.label)}${star}</label>
        <div class="dsr-inline-row">
          <input id="${idAttr}" data-dsr-custom-file="${esc(field.k)}" type="file" accept=".pdf,.png,.jpg,.jpeg,.txt,.csv" style="font-size:12px" />
          ${fileMeta ? `<span style="font-size:12px;color:#15803d;font-weight:700">Selected: ${esc(fileMeta.name)}</span>
            <button type="button" class="dsr-link-btn" data-dsr-clear-file="${esc(field.k)}">Remove</button>` : ''}
        </div>
      </div>`;
    }
    return `<div class="dsr-field">
      <label for="${idAttr}">${esc(field.label)}${star}</label>
      <input id="${idAttr}" data-dsr-custom="${esc(field.k)}" class="dsr-input" value="${esc(val)}" />
    </div>`;
  }

  function renderRightForm() {
    const f = state.form;
    if (!f.kind) return '';
    const pc = state.portalConfig;
    const cfgForm = (pc && pc.form) || {};
    const tiles = effectivePortalTiles();
    const tile = tiles.find((t) => t.k === f.kind) || DEFAULT_RIGHT_CARDS.find((t) => t.k === f.kind);
    const co = selectedCompany();
    const coLabel = co ? co.name : ((pc && pc.brand && pc.brand.name) || 'Organization');
    const typeSla = (pc && pc.types && pc.types[f.kind]) || { days: 90 };
    const fields = effectiveFormFields(f.kind);

    const submitBg = cfgForm.submitBg || ((pc && pc.brand && pc.brand.primary) || '#8a1538');
    const submitText = cfgForm.submitText || '#ffffff';
    const submitLabel = cfgForm.submit || 'SUBMIT REQUEST';
    const showReset = cfgForm.resetShow !== false;
    const resetLabel = cfgForm.reset || 'Cancel';
    const captchaMode = cfgForm.captcha || 'builtin';

    const captchaHtml = captchaMode === 'none'
      ? ''
      : `<div class="dsr-captcha-box">
          <label>
            <input type="checkbox" id="dsrCaptchaCheck" ${f.captchaOk ? 'checked' : ''} />
            <span>I’m not a robot</span>
          </label>
          <span style="font-size:10.5px;font-weight:700;color:#64748b">${captchaMode === 'recaptcha' ? 'reCAPTCHA verified' : 'Portal security check'}</span>
        </div>`;

    return `<form id="dsrSubmitForm" class="dsr-fbox" style="background:${esc(cfgForm.bg || '#ffffff')}">
      ${cfgForm.header ? `<div style="font-size:11px;font-weight:800;letter-spacing:.06em;color:#64748b;text-transform:uppercase;margin-bottom:4px">${esc(cfgForm.header)}</div>` : ''}
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <h3>${esc((tile && tile.label) || cfgForm.title || 'Data principal request')}</h3>
        <span class="dsr-status-tag">${esc(typeSla.days)}-day response limit</span>
      </div>
      ${tile && tile.desc ? `<p class="ddf-sub">${esc(tile.desc)}</p>` : ''}
      <div class="dsr-field">
        <div class="dsr-lbl">Submitting to</div>
        <div class="dsr-idbox"><b>${esc(coLabel)}</b> · Requester: <b>${esc(state.account.fullName)}</b> (${esc(state.account.email)})</div>
      </div>
      ${fields.map((field) => renderDynamicField(field, coLabel)).join('')}
      ${captchaHtml}
      <label class="dsr-opt ${f.declaration ? 'on' : ''}" style="margin-top:14px">
        <input type="checkbox" id="dsrDecl" ${f.declaration ? 'checked' : ''} />
        <span>I confirm that I am the data principal (or an authorised nominee) and that the details submitted are accurate.</span>
      </label>
      <div class="dsr-actions">
        <button type="submit" class="dsr-btn" style="background:${esc(submitBg)};border-color:${esc(submitBg)};color:${esc(submitText)}" ${state.busy || !state.companyId ? 'disabled' : ''}>${state.busy ? 'Submitting…' : esc(submitLabel)}</button>
        ${showReset ? `<button type="button" class="dsr-btn-o" id="dsrCancelFormBtn">${esc(resetLabel)}</button>` : ''}
      </div>
    </form>`;
  }

  function renderRightsView() {
    const pc = state.portalConfig;
    const pCfg = (pc && pc.portal) || {};
    const tiles = effectivePortalTiles();
    const cols = pCfg.layout === 'list' ? 1 : (Number(pCfg.cols) === 3 ? 3 : 2);
    const radius = Number.isFinite(Number(pCfg.radius)) ? Number(pCfg.radius) : 10;

    const intro = `<div class="ddf-eyebrow">DIGITAL PERSONAL DATA PROTECTION ACT, 2023</div>
      <div class="ddf-title">${esc(pCfg.title || 'Your privacy rights')}</div>
      ${pCfg.intro ? `<p class="ddf-sub" style="max-width:760px">${esc(pCfg.intro)}</p>` : ''}`;

    if (state.loading && !state.booted) {
      return accountShell('dsr-rights', 'Your privacy rights', `${intro}<p class="ddf-sub" style="margin-top:18px">Checking session…</p>`);
    }
    if (!state.account) {
      return accountShell('dsr-rights', 'Your privacy rights', `${intro}${renderBanners()}${renderAuthGate()}`);
    }

    const body = state.ack
      ? renderAckCard()
      : `<div class="dsr-rgrid" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">
          ${tiles.map((t) => {
            const typeRule = pc && pc.types && pc.types[t.k];
            const isDisabled = typeRule ? typeRule.on === false : false;
            const days = (typeRule && typeRule.days) || 90;
            const sec = t.k === 'access' ? 'SECTION 11' : 'SECTION 12';
            const cls = `dsr-rcard${state.form.kind === t.k ? ' on' : ''}${isDisabled ? ' disabled' : ''}`;
            return `<button type="button" class="${cls}" style="border-radius:${radius}px" data-dsr-right="${esc(t.k)}" ${isDisabled ? 'disabled aria-disabled="true"' : ''}>
              <div class="dsr-sec">${sec} · ${esc(days)} DAYS</div>
              <h4>${esc(t.label)}</h4>
              <p>${esc(t.desc)}</p>
            </button>`;
          }).join('')}
        </div>
        ${renderRightForm()}`;

    return accountShell(
      'dsr-rights',
      'Your privacy rights',
      `${renderContextBar()}${renderNotificationsPanel()}${renderBanners()}${intro}${body}`,
    );
  }

  function requestTypeLabel(req) {
    if (req.requestType === 'correction') return 'Data Correction (Section 12)';
    if (req.requestType === 'erasure') return 'Data Erasure (Section 12)';
    return 'Right of Access (Section 11)';
  }

  function requestStepProgress(req) {
    if (req.stageKey === 'recorded') return { step: 1, msg: 'Recorded for Phase 2 processing under your active clock.' };
    if (req.status === 'rejected') return { step: 1, msg: `Closed during intake: ${req.rejectionReason || 'Verification not confirmed.'}` };
    if (req.status === 'delivered') return { step: 4, msg: `Response delivered. ${req.releasedCount ?? 0} item(s) disclosed, ${req.withheldCount ?? 0} withheld.` };
    if ((req.stageIndex || 1) >= 5) return { step: 3, msg: 'Response review confirmed and ready.' };
    if ((req.stageIndex || 1) <= 1) return { step: 1, msg: `Stage: ${req.stage}. Verification in progress.` };
    return { step: 2, msg: `Stage: ${req.stage}. Teams are preparing your response.` };
  }

  function renderRequestCard(req) {
    const prog = requestStepProgress(req);
    const steps = ['Intake', 'Verified', 'Being prepared', 'Response ready'];
    const unread = unreadChatFor(req.id);
    const statusCls = req.status === 'delivered' ? 'ok' : req.status === 'rejected' ? 'bad' : req.awaitingClarification ? 'warn' : '';
    const statusText = req.status === 'delivered' ? 'Completed' : req.status === 'rejected' ? 'Rejected' : req.awaitingClarification ? 'Paused · Clarification' : 'In Progress';

    return `<div class="dsr-trk">
      <div class="dsr-trk-th">
        <div>
          <h4>
            ${esc(requestTypeLabel(req))}
            <span class="dsr-status-tag ${statusCls}">${esc(statusText)}</span>
            ${req.requesterCapacity === 'nominee' ? '<span class="dsr-status-tag warn">Nominee</span>' : ''}
            ${req.extensionDays ? `<span class="dsr-status-tag warn">+${esc(req.extensionDays)}d extended</span>` : ''}
          </h4>
          <small><b>${esc(req.id)}</b> · ${esc(req.companyName || 'Organization')} · Submitted ${esc(req.submitted)}</small>
        </div>
        <div class="dsr-trk-right">
          Reply due by<b>${esc(req.deadline)}</b>
          <span style="font-size:11px;color:${req.sla === 'Overdue' ? '#b91c1c' : '#666'}">${esc(req.sla)}</span>
        </div>
      </div>
      <div class="dsr-tsteps">
        ${steps.map((lbl, idx) => `<div class="${idx < prog.step ? 'done' : idx === prog.step ? 'cur' : ''}">
          ${idx < prog.step ? '✓ ' : ''}${lbl}
          <i>${idx === 0 ? esc(req.submitted) : idx === prog.step && req.status === 'active' ? esc(req.stage) : ''}</i>
        </div>`).join('')}
      </div>
      ${req.awaitingClarification ? `<div class="dsr-clarify-bar">
        <span><b>Clarification requested (clock paused):</b> ${esc(req.clarificationNote || 'The privacy office needs more information to continue.')}</span>
        <button type="button" class="dsr-btn-navy dsr-btn-sm" style="margin-left:auto" data-dsr-chat-req="${esc(req.id)}">Reply in Messages</button>
      </div>` : ''}
      ${req.status === 'rejected' && req.rejectionReason ? `<div class="dsr-rej-bar"><b>Reason:</b> ${esc(req.rejectionReason)}</div>` : ''}
      <div class="dsr-trk-tf">
        <span>${esc(prog.msg)}</span>
        <span class="dsr-sp"></span>
        <button type="button" class="dsr-btn-o dsr-btn-sm" data-dsr-req-detail="${esc(req.id)}">View Details</button>
        <button type="button" class="dsr-btn-o dsr-btn-sm" data-dsr-chat-req="${esc(req.id)}">
          Messages${unread > 0 ? ` <span class="dsr-badge">${unread}</span>` : ''}
        </button>
      </div>
    </div>`;
  }

  function renderRequestsView() {
    const intro = `<div class="ddf-eyebrow">PRIVACY REQUESTS</div>
      <div class="ddf-title">My privacy requests</div>
      <p class="ddf-sub">Track every request in real time, reply to clarification prompts, and message the privacy office.</p>`;

    if (state.loading && !state.booted) {
      return accountShell('dsr-requests', 'My privacy requests', `${intro}<p class="ddf-sub" style="margin-top:18px">Checking session…</p>`);
    }
    if (!state.account) {
      return accountShell('dsr-requests', 'My privacy requests', `${intro}${renderBanners()}${renderAuthGate()}`);
    }

    const filterByCo = Boolean(state.companyId);
    const visReqs = filterByCo ? state.requests.filter((r) => r.companyId === state.companyId) : state.requests;
    const coName = selectedCompany() ? selectedCompany().name : 'Selected organization';

    const toolbar = `<div class="dsr-toolbar">
      <div class="dsr-section-title" style="margin:0">Requests (${visReqs.length})</div>
      <button type="button" class="dsr-btn dsr-btn-sm" data-go="dsr-rights">+ New Request</button>
    </div>`;

    const reqHtml = visReqs.length
      ? visReqs.map(renderRequestCard).join('')
      : `<div class="dsr-fbox"><p class="ddf-sub">No data subject requests found${filterByCo ? ` for ${esc(coName)}` : ''}. <button type="button" class="dsr-link-btn" data-go="dsr-rights">Submit a request</button></p></div>`;

    return accountShell(
      'dsr-requests',
      'My privacy requests',
      `${renderContextBar()}${renderNotificationsPanel()}${renderBanners()}${intro}${toolbar}${reqHtml}`,
    );
  }

  /* ================= Modals & Drawers ================= */
  function openDetailsModal(requestId) {
    const openModal = state.helpers.openModal;
    openModal(`<div class="mh"><h3>Request Details · ${esc(requestId)}</h3><button class="x" data-close>×</button></div><div class="mb"><p>Loading details…</p></div>`, 'ddfm');
    api(`/api/public/dsar/requests/${encodeURIComponent(requestId)}`)
      .then((payload) => {
        const r = payload.request;
        const answers = Array.isArray(r.customAnswers) ? r.customAnswers : [];
        const ansRows = answers
          .map((a) => `<tr><td>${esc(a.label || a.key)}</td><td>${esc(a.value || '—')}</td></tr>`)
          .join('');
        openModal(`<div class="mh"><h3>Request Details · ${esc(r.id)}</h3><button class="x" data-close>×</button></div>
          <div class="mb">
            <div class="dsr-kv">
              <span>Request Type</span><b>${esc(requestTypeLabel(r))}</b>
              <span>Organization</span><b>${esc(r.companyName || '—')}</b>
              <span>Current Stage</span><b>${esc(r.stage)}</b>
              <span>Status</span><b>${esc(r.status)}</b>
              <span>Submitted</span><b>${esc(r.submitted)}</b>
              <span>Due Date</span><b>${esc(r.deadline)} (${esc(r.sla)})</b>
              <span>Reply Channel</span><b>${r.responseChannel === 'sms' ? 'SMS alert to mobile' : 'Privacy portal account'}</b>
              <span>Capacity</span><b>${r.requesterCapacity === 'nominee' ? 'Nominee (Section 14)' : 'Data Principal (Self)'}</b>
              ${r.dataSubjectCategories && r.dataSubjectCategories.length ? `<span>Relationship</span><b>${esc(r.dataSubjectCategories.join(', '))}</b>` : ''}
              ${r.status === 'delivered' ? `<span>Disclosure Summary</span><b>${r.releasedCount ?? 0} disclosed · ${r.withheldCount ?? 0} withheld</b>` : ''}
              ${r.rejectionReason ? `<span>Rejection Reason</span><b style="color:#991b1b">${esc(r.rejectionReason)}</b>` : ''}
            </div>
            ${r.description ? `<h4 style="margin-top:16px">Description</h4><p>${esc(r.description)}</p>` : ''}
            ${ansRows ? `<h4 style="margin-top:14px">Additional Answers</h4><table>${ansRows}</table>` : ''}
          </div>
          <div class="mf">
            <button type="button" class="dsr-btn-o dsr-btn-sm" data-close>Close</button>
          </div>`, 'ddfm');
      })
      .catch((err) => {
        openModal(`<div class="mh"><h3>Request Details</h3><button class="x" data-close>×</button></div><div class="mb"><div class="dsr-alert dsr-alert-err">${esc(err.message)}</div></div>`, 'ddfm');
      });
  }

  function renderChatDrawer() {
    const c = state.activeChat;
    if (!c) return;
    const d = document.getElementById('drawer');
    const bg = document.getElementById('drawerBg');
    if (!d || !bg) return;

    d.innerHTML = `<div class="hd">
        <h3>${esc(c.title)}</h3>
        <button id="dsrChatClose">×</button>
      </div>
      <div class="dsr-chat-wrap">
        ${c.error ? `<div class="dsr-alert dsr-alert-err" style="margin:10px 14px 0">${esc(c.error)}</div>` : ''}
        <div class="dsr-chat-list" id="dsrChatList">
          ${c.messages.length === 0
            ? '<div style="font-size:12.5px;color:#666">No messages yet. Write below to message the privacy office or respond to a clarification request.</div>'
            : c.messages.map((m) => {
              const mine = m.senderRole === 'customer';
              return `<div class="dsr-bubble ${mine ? 'dsr-bubble-me' : 'dsr-bubble-them'}">
                <div class="dsr-bubble-body">${esc(m.body)}</div>
                <small>${mine ? 'You' : (m.senderName || 'Privacy Office')} · ${esc(m.createdAt ? new Date(m.createdAt).toLocaleString() : '')}</small>
              </div>`;
            }).join('')}
        </div>
        <form id="dsrChatForm" class="dsr-chat-form">
          <input id="dsrChatInput" class="dsr-input" placeholder="Write a message or clarification reply…" maxlength="4000" value="${esc(c.draft)}" />
          <button type="submit" class="dsr-btn dsr-btn-sm">Send</button>
        </form>
      </div>`;

    d.classList.add('open');
    bg.classList.add('open');
    const list = document.getElementById('dsrChatList');
    if (list) list.scrollTop = list.scrollHeight;

    const closeAll = () => {
      stopChatPolling();
      state.activeChat = null;
      d.classList.remove('open');
      bg.classList.remove('open');
    };
    const closeBtn = document.getElementById('dsrChatClose');
    if (closeBtn) closeBtn.onclick = closeAll;
    bg.onclick = closeAll;

    const inp = document.getElementById('dsrChatInput');
    if (inp) inp.oninput = () => { if (state.activeChat) state.activeChat.draft = inp.value; };
    const form = document.getElementById('dsrChatForm');
    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!state.activeChat) return;
        const body = state.activeChat.draft.trim();
        if (!body) return;
        const path = `/api/public/dsar/requests/${encodeURIComponent(state.activeChat.id)}/messages`;
        try {
          const payload = await api(path, { method: 'POST', body: JSON.stringify({ body }) });
          state.activeChat.draft = '';
          state.activeChat.error = '';
          if (payload && payload.message && !state.activeChat.messages.some((m) => m.id === payload.message.id)) {
            state.activeChat.messages.push(payload.message);
          }
          renderChatDrawer();
          await loadPortalData(false);
          rerender();
        } catch (err) {
          state.activeChat.error = err.message;
          renderChatDrawer();
        }
      };
    }
  }

  async function openChat(id) {
    stopChatPolling();
    state.activeChat = {
      id,
      title: `Messages · ${id}`,
      messages: [],
      draft: '',
      error: '',
    };
    renderChatDrawer();

    const path = `/api/public/dsar/requests/${encodeURIComponent(id)}/messages`;
    const fetchMsgs = async () => {
      if (!state.activeChat || state.activeChat.id !== id) return;
      try {
        const payload = await api(path);
        if (!state.activeChat || state.activeChat.id !== id) return;
        const next = (payload && payload.messages) || [];
        if (next.length !== state.activeChat.messages.length) {
          state.activeChat.messages = next;
          state.activeChat.error = '';
          renderChatDrawer();
        }
      } catch (err) {
        if (state.activeChat && state.activeChat.id === id) {
          state.activeChat.error = err.message;
          renderChatDrawer();
        }
      }
    };
    await fetchMsgs();
    state.chatTimer = window.setInterval(() => {
      if (!document.hidden && state.activeChat) void fetchMsgs();
    }, CHAT_POLL_MS);
  }

  /* ================= Event Wiring ================= */
  function wireGlobal(root, helpers) {
    state.helpers = helpers;
    ensureConfigPolling();

    const enBtn = root.querySelector('#dsrLangEn');
    const hiBtn = root.querySelector('#dsrLangHi');
    if (enBtn) enBtn.onclick = () => { state.bannerLang = 'en'; rerender(); };
    if (hiBtn) hiBtn.onclick = () => { state.bannerLang = 'hi'; rerender(); };

    const cta = root.querySelector('#dsrBannerCta') || document.querySelector('#dsrBannerCta');
    if (cta) cta.onclick = () => { if (helpers && helpers.goRoute) helpers.goRoute('dsr-rights'); };
    const closeBanner = root.querySelector('#dsrBannerClose') || document.querySelector('#dsrBannerClose');
    if (closeBanner) closeBanner.onclick = () => { state.bannerDismissed = true; rerender(); };
  }

  function wire(root, route, helpers) {
    state.helpers = helpers;
    void ensureSession();
    if (state.account) startPolling();

    const coSel = root.querySelector('#dsrCoSelect');
    if (coSel) {
      coSel.onchange = async () => {
        state.companyId = coSel.value;
        try { localStorage.setItem(STORAGE_COMPANY_KEY, state.companyId); } catch {}
        await Promise.all([
          loadNominationDrive(state.companyId),
          loadPortalConfig(true),
        ]);
        rerender();
      };
    }

    const notifBtn = root.querySelector('#dsrNotifToggle');
    if (notifBtn) notifBtn.onclick = () => { state.notificationsOpen = !state.notificationsOpen; rerender(); };
    const notifClose = root.querySelector('#dsrNotifClose');
    if (notifClose) notifClose.onclick = () => { state.notificationsOpen = false; rerender(); };

    root.querySelectorAll('[data-dsr-comm]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.dsrComm;
        const comm = state.communications.find((c) => c.id === id);
        if (comm && !comm.read) {
          try {
            await api(`/api/public/dsar/communications/${encodeURIComponent(id)}/read`, { method: 'POST' });
            comm.read = true;
          } catch {}
        }
        state.notificationsOpen = false;
        rerender();
        if (comm && comm.relatedId && comm.relatedId.startsWith('DSR-')) {
          openDetailsModal(comm.relatedId);
        }
      };
    });

    const signOutBtn = root.querySelector('#dsrSignOutBtn');
    if (signOutBtn) {
      signOutBtn.onclick = async () => {
        try { await api('/api/public/dsar/sign-out?role=customer', { method: 'POST' }); } catch {}
        stopPolling();
        state.account = null;
        state.requests = [];
        state.communications = [];
        state.chatInbox = [];
        state.authStep = 'form';
        state.ack = null;
        state.notice = 'Signed out of Data Principal portal.';
        rerender();
      };
    }

    root.querySelectorAll('[data-dsr-authtab]').forEach((btn) => {
      btn.onclick = () => {
        state.authTab = btn.dataset.dsrAuthtab;
        state.error = '';
        rerender();
      };
    });

    const seedBtn = root.querySelector('#dsrFillSeed');
    if (seedBtn) {
      seedBtn.onclick = () => {
        state.authTab = 'login';
        state.authForm.email = 'ritek@dutientlabs.ai';
        state.authForm.password = '12345678';
        state.error = '';
        rerender();
      };
    }

    const bindInput = (sel, target, key) => {
      const el = root.querySelector(sel);
      if (el) el.oninput = () => { target[key] = el.value; };
    };
    bindInput('#dsrAuthName', state.authForm, 'fullName');
    bindInput('#dsrAuthEmail', state.authForm, 'email');
    bindInput('#dsrAuthMobile', state.authForm, 'mobile');
    bindInput('#dsrAuthPass', state.authForm, 'password');
    bindInput('#dsrOtpCode', state.authForm, 'otp');

    const authForm = root.querySelector('#dsrAuthForm');
    if (authForm) {
      authForm.onsubmit = async (e) => {
        e.preventDefault();
        state.busy = true;
        state.error = '';
        state.notice = '';
        rerender();
        try {
          const f = state.authForm;
          if (state.authTab === 'register') {
            const res = await api('/api/public/dsar/accounts', {
              method: 'POST',
              body: JSON.stringify({
                fullName: f.fullName.trim(),
                email: f.email.trim(),
                mobile: f.mobile.trim(),
                password: f.password,
              }),
            });
            f.email = res.email || f.email.trim();
            f.otpBypassed = false;
            f.bypassToken = '';
          } else {
            const res = await api('/api/public/dsar/sign-in', {
              method: 'POST',
              body: JSON.stringify({
                role: 'customer',
                email: f.email.trim(),
                password: f.password,
              }),
            });
            f.email = res.email || f.email.trim();
            f.otpBypassed = Boolean(res.otpBypassed);
            f.bypassToken = res.bypassToken || '';
          }
          f.pendingPassword = f.password;
          f.otp = '';
          state.authStep = 'otp';
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    const verifyOtpBtn = root.querySelector('#dsrVerifyOtpBtn');
    if (verifyOtpBtn) {
      verifyOtpBtn.onclick = async () => {
        const f = state.authForm;
        if (!f.otpBypassed && f.otp.trim().length < 6) {
          state.error = 'Enter all 6 digits of the verification code.';
          rerender();
          return;
        }
        state.busy = true;
        state.error = '';
        rerender();
        try {
          const res = await api('/api/public/dsar/codes', {
            method: 'POST',
            body: JSON.stringify(f.otpBypassed
              ? { email: f.email, bypassToken: f.bypassToken }
              : { email: f.email, code: f.otp.trim() }),
          });
          state.account = res.account;
          state.authStep = 'form';
          f.password = '';
          f.pendingPassword = '';
          f.otp = '';
          await loadPortalData(true);
          startPolling();
          toast(`✓ Verified as ${state.account.fullName}`);
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    const authBackBtn = root.querySelector('#dsrAuthBackBtn');
    if (authBackBtn) {
      authBackBtn.onclick = () => {
        state.authStep = 'form';
        state.error = '';
        rerender();
      };
    }

    const resendBtn = root.querySelector('#dsrResendOtpBtn');
    if (resendBtn) {
      resendBtn.onclick = async () => {
        state.busy = true;
        state.error = '';
        rerender();
        try {
          await api('/api/public/dsar/sign-in', {
            method: 'POST',
            body: JSON.stringify({ role: 'customer', email: state.authForm.email, password: state.authForm.pendingPassword }),
          });
          state.notice = 'A new 6-digit verification code has been sent.';
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    root.querySelectorAll('[data-dsr-right]').forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        state.form = freshForm();
        state.form.kind = btn.dataset.dsrRight;
        state.ack = null;
        state.error = '';
        state.notice = '';
        rerender();
      };
    });

    root.querySelectorAll('input[name="dsrCap"]').forEach((rad) => {
      rad.onchange = () => {
        state.form.capacity = rad.value;
        rerender();
      };
    });

    root.querySelectorAll('input[name="dsrChannel"]').forEach((rad) => {
      rad.onchange = () => {
        state.form.channel = rad.value;
        rerender();
      };
    });

    root.querySelectorAll('input[data-dsr-cat]').forEach((inp) => {
      inp.onchange = () => {
        const cat = inp.dataset.dsrCat;
        const cur = state.form.categories;
        state.form.categories = inp.checked
          ? (cur.includes(cat) ? cur : [...cur, cat])
          : cur.filter((x) => x !== cat);
        rerender();
      };
    });

    root.querySelectorAll('[data-dsr-custom]').forEach((el) => {
      const k = el.dataset.dsrCustom;
      el.oninput = () => { state.form.custom[k] = el.value; };
      el.onchange = () => { state.form.custom[k] = el.value; };
    });

    root.querySelectorAll('input[data-dsr-custom-file]').forEach((inp) => {
      const k = inp.dataset.dsrCustomFile;
      inp.onchange = () => {
        const file = inp.files && inp.files[0];
        if (!file) return;
        if (file.size > MAX_EVIDENCE_BYTES) {
          state.error = 'File exceeds 2 MB limit.';
          rerender();
          return;
        }
        state.form.customFiles[k] = { name: file.name, size: file.size };
        state.form.custom[k] = file.name;
        rerender();
      };
    });

    root.querySelectorAll('[data-dsr-clear-file]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.dsrClearFile;
        delete state.form.customFiles[k];
        delete state.form.custom[k];
        rerender();
      };
    });

    bindInput('#dsrNomRel', state.form, 'nomineeRelation');
    const nomEmailEl = root.querySelector('#dsrNomEmail');
    if (nomEmailEl) {
      nomEmailEl.oninput = () => {
        state.form.nomineeEmail = nomEmailEl.value;
        state.form.nomineeCodeSent = false;
        state.form.nomineeVerified = false;
      };
    }
    bindInput('#dsrNomOtp', state.form, 'nomineeOtp');
    const nomUpEl = root.querySelector('#dsrNomUploaded');
    if (nomUpEl) nomUpEl.onchange = () => { state.form.nominationUploaded = nomUpEl.checked; rerender(); };

    const sendNomOtp = root.querySelector('#dsrSendNomOtpBtn');
    if (sendNomOtp) {
      sendNomOtp.onclick = async () => {
        if (!looksLikeEmail(state.form.nomineeEmail)) {
          state.error = 'Enter a valid nominee email address.';
          rerender();
          return;
        }
        state.busy = true;
        state.error = '';
        rerender();
        try {
          await api('/api/public/dsar/email-codes', {
            method: 'POST',
            body: JSON.stringify({ email: state.form.nomineeEmail.trim(), purpose: 'nominee' }),
          });
          state.form.nomineeCodeSent = true;
          state.form.nomineeVerified = false;
          state.form.nomineeOtp = '';
          state.notice = `Verification code sent to ${state.form.nomineeEmail.trim()}.`;
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    const verifyNomOtp = root.querySelector('#dsrVerifyNomOtpBtn');
    if (verifyNomOtp) {
      verifyNomOtp.onclick = async () => {
        if (state.form.nomineeOtp.trim().length < 6) {
          state.error = 'Enter all 6 digits of the nominee verification code.';
          rerender();
          return;
        }
        state.busy = true;
        state.error = '';
        rerender();
        try {
          await api('/api/public/dsar/email-codes/verify', {
            method: 'POST',
            body: JSON.stringify({
              email: state.form.nomineeEmail.trim(),
              purpose: 'nominee',
              code: state.form.nomineeOtp.trim(),
            }),
          });
          state.form.nomineeVerified = true;
          state.notice = 'Nominee email verified.';
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    bindInput('#dsrDesc', state.form, 'description');
    const capEl = root.querySelector('#dsrCaptchaCheck');
    if (capEl) capEl.onchange = () => { state.form.captchaOk = capEl.checked; };
    const declEl = root.querySelector('#dsrDecl');
    if (declEl) declEl.onchange = () => { state.form.declaration = declEl.checked; rerender(); };

    const cancelFormBtn = root.querySelector('#dsrCancelFormBtn');
    if (cancelFormBtn) cancelFormBtn.onclick = () => { state.form = freshForm(); state.error = ''; rerender(); };

    const submitForm = root.querySelector('#dsrSubmitForm');
    if (submitForm) {
      submitForm.onsubmit = async (e) => {
        e.preventDefault();
        state.error = '';
        state.notice = '';
        const f = state.form;
        if (!state.companyId) { state.error = 'Select an organization from the picker above.'; rerender(); return; }
        if (!f.declaration) { state.error = 'Confirm the declaration before submitting.'; rerender(); return; }

        const pc = state.portalConfig;
        const captchaMode = (pc && pc.form && pc.form.captcha) || 'builtin';
        if (captchaMode !== 'none' && !f.captchaOk) {
          state.error = 'Complete the security check ("I’m not a robot") before submitting.';
          rerender();
          return;
        }

        if (f.capacity === 'nominee') {
          if (!looksLikeEmail(f.nomineeEmail) || !f.nomineeVerified) {
            state.error = 'Verify the nominee email with the 6-digit OTP before submitting.';
            rerender();
            return;
          }
          if (!f.nominationUploaded) {
            state.error = 'Upload the nomination certificate and confirm the checkbox.';
            rerender();
            return;
          }
        }

        const fields = effectiveFormFields(f.kind);
        const typesField = fields.find((x) => x.k === 'types');
        if (typesField && typesField.req && f.categories.length === 0) {
          state.error = 'Select at least one relationship category.';
          rerender();
          return;
        }
        const noteField = fields.find((x) => x.k === 'note');
        if (noteField && noteField.req && !f.description.trim()) {
          state.error = `Enter ${noteField.label || 'details'}.`;
          rerender();
          return;
        }

        const customAnswers = [];
        const structuredCustom = {};
        for (const field of fields) {
          if (field.k === 'as' || field.k === 'types' || field.k === 'note' || field.k === 'channel') continue;
          const v = String(f.custom[field.k] ?? '').trim();
          if (field.req && !v) {
            state.error = `${field.label || 'This question'} is required.`;
            rerender();
            return;
          }
          if (v) {
            customAnswers.push({ key: field.k, label: field.label, type: field.type, value: v });
            structuredCustom[field.k] = v;
          }
        }

        const fallbackDesc = f.description.trim()
          || customAnswers.map((a) => `${a.label}: ${a.value}`).join(' · ')
          || '';

        const body = {
          companyId: state.companyId,
          requestType: f.kind,
          dataSubjectCategories: f.categories,
          requesterCapacity: f.capacity,
          responseChannel: f.channel,
          customAnswers,
          captchaConfirmed: captchaMode === 'none' ? true : Boolean(f.captchaOk),
          structuredFields: Object.keys(structuredCustom).length ? structuredCustom : undefined,
          description: fallbackDesc || undefined,
          nomineeRelation: f.capacity === 'nominee' && f.nomineeRelation.trim() ? f.nomineeRelation.trim() : undefined,
          nomineeEmail: f.capacity === 'nominee' ? f.nomineeEmail.trim() : undefined,
          nominationCertificateUploaded: f.capacity === 'nominee' ? f.nominationUploaded : undefined,
        };

        const coName = selectedCompany() ? selectedCompany().name : '';
        state.busy = true;
        rerender();
        try {
          const payload = await api('/api/public/dsar/requests', {
            method: 'POST',
            body: JSON.stringify(body),
          });
          const r = payload.request;
          state.ack = {
            kind: 'request',
            id: r.id,
            typeLabel: requestTypeLabel(r),
            companyName: r.companyName || coName,
            submitted: r.submitted,
            deadline: r.deadline,
          };
          state.form = freshForm();
          await loadPortalData(false);
          toast(`✓ Request ${r.id} submitted`);
        } catch (err) {
          state.error = err.message;
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }

    const ackTrack = root.querySelector('#dsrAckTrackBtn');
    if (ackTrack) {
      ackTrack.onclick = () => {
        state.ack = null;
        if (state.helpers && state.helpers.goRoute) state.helpers.goRoute('dsr-requests');
      };
    }
    const ackNew = root.querySelector('#dsrAckNewBtn');
    if (ackNew) {
      ackNew.onclick = () => {
        state.ack = null;
        state.form = freshForm();
        rerender();
      };
    }

    root.querySelectorAll('[data-dsr-req-detail]').forEach((btn) => {
      btn.onclick = () => openDetailsModal(btn.dataset.dsrReqDetail);
    });
    root.querySelectorAll('[data-dsr-chat-req]').forEach((btn) => {
      btn.onclick = () => void openChat(btn.dataset.dsrChatReq);
    });
  }

  ensureConfigPolling();

  window.GmrDsr = {
    isDsrRoute(route) {
      return route === 'dsr-rights' || route === 'dsr-requests';
    },
    getBrand() {
      return (state.portalConfig && state.portalConfig.brand) || null;
    },
    renderBannerZone,
    render(route) {
      if (route === 'dsr-requests') return renderRequestsView();
      return renderRightsView();
    },
    wireGlobal,
    wire,
    stopPolling,
  };
})();