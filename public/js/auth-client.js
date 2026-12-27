/**
 * Synapse / Pulse — Client Auth Session & Fetch Interceptor
 * Adds Bearer token + CSRF header to /api/* requests and renders a matching
 * Sign In / Register modal for AUTH_ENABLED=true production backends.
 */
(function () {
  const TOKEN_KEY = 'synapse_access_token';
  const USER_KEY = 'synapse_user_profile';
  const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const nativeFetch = window.fetch.bind(window);

  let currentUser = null;
  let authRequired = false;
  let refreshInFlight = null;
  let mode = 'login';
  let uiRefs = null;

  try {
    const rawUser = localStorage.getItem(USER_KEY);
    if (rawUser) currentUser = JSON.parse(rawUser);
  } catch (_) {
    currentUser = null;
  }

  function getToken() {
    try {
      return localStorage.getItem(TOKEN_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function setSession(token, user) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);

      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
      else localStorage.removeItem(USER_KEY);
    } catch (_) {}

    currentUser = user || null;
    if (user) authRequired = false;
    updateButtonUI();
    renderModalBody();
    window.dispatchEvent(new CustomEvent('synapse:auth-changed', { detail: { user: currentUser, token: getToken() } }));
  }

  function isApiRequest(input) {
    try {
      const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      if (!urlStr) return false;
      const parsed = new URL(urlStr, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
    } catch (_) {
      return false;
    }
  }

  function isAuthEndpoint(input) {
    try {
      const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      const parsed = new URL(urlStr, window.location.origin);
      return parsed.pathname.startsWith('/api/auth/');
    } catch (_) {
      return false;
    }
  }

  async function tryRefreshToken() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        const res = await nativeFetch('/api/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest'
          },
          credentials: 'same-origin'
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (data && data.accessToken) {
          setSession(data.accessToken, data.user || currentUser);
          return true;
        }
        return false;
      } catch (_) {
        return false;
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  // Wrap fetch to transparently send Bearer token + CSRF header to /api/*
  window.fetch = async function (input, init) {
    if (!isApiRequest(input)) {
      return nativeFetch(input, init);
    }

    const opts = Object.assign({}, init || {});
    const method = (opts.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(opts.headers || (input instanceof Request ? input.headers : undefined));

    const token = getToken();
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (MUTATING_METHODS.has(method) && !headers.has('X-Requested-With')) {
      headers.set('X-Requested-With', 'XMLHttpRequest');
    }

    opts.headers = headers;
    if (!opts.credentials) opts.credentials = 'same-origin';

    const res = await nativeFetch(input, opts);

    if (res.status === 401 && !isAuthEndpoint(input)) {
      let code = '';
      try {
        const clone = await res.clone().json();
        code = clone && clone.code ? clone.code : '';
      } catch (_) {}

      if (code === 'TOKEN_EXPIRED' && await tryRefreshToken()) {
        const retryHeaders = new Headers(opts.headers);
        const newToken = getToken();
        if (newToken) retryHeaders.set('Authorization', `Bearer ${newToken}`);
        return nativeFetch(input, Object.assign({}, opts, { headers: retryHeaders }));
      }

      if (getToken()) {
        setSession('', null);
      }
      authRequired = true;
      updateButtonUI();
    }

    return res;
  };

  function showMessage(text, type) {
    if (!uiRefs || !uiRefs.msg) return;
    if (!text) {
      uiRefs.msg.textContent = '';
      uiRefs.msg.className = 'synapse-auth-message hidden';
      return;
    }
    uiRefs.msg.textContent = text;
    uiRefs.msg.className = `synapse-auth-message ${type === 'success' ? 'success' : 'error'}`;
  }

  function updateButtonUI() {
    if (!uiRefs || !uiRefs.navBtn) return;
    const btn = uiRefs.navBtn;
    btn.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'auth-status-dot';
    btn.appendChild(dot);

    const label = document.createElement('span');
    if (currentUser && currentUser.email) {
      btn.className = 'auth-nav-btn auth-signed-in';
      label.textContent = currentUser.name || currentUser.email.split('@')[0];
      btn.appendChild(label);

      if (currentUser.role) {
        const chip = document.createElement('span');
        chip.className = 'auth-role-chip';
        chip.textContent = currentUser.role;
        btn.appendChild(chip);
      }
      btn.title = `Signed in as ${currentUser.email}`;
    } else if (authRequired) {
      btn.className = 'auth-nav-btn auth-required';
      label.textContent = 'Sign In';
      btn.appendChild(label);
      btn.title = 'Live backend requires authentication — click to sign in or use Demo Sim';
    } else {
      btn.className = 'auth-nav-btn';
      label.textContent = 'Sign In';
      btn.appendChild(label);
      btn.title = 'Sign in to Synapse / Pulse Live Backend';
    }
  }

  function setMode(nextMode) {
    mode = nextMode === 'register' ? 'register' : 'login';
    showMessage('', 'error');
    renderModalBody();
  }

  function openModal(initialMode) {
    if (initialMode) mode = initialMode;
    if (!uiRefs) buildUI();
    showMessage('', 'error');
    renderModalBody();
    uiRefs.overlay.classList.remove('hidden');
    if (!currentUser && uiRefs.emailInput) {
      setTimeout(() => uiRefs.emailInput.focus(), 40);
    }
  }

  function closeModal() {
    if (uiRefs && uiRefs.overlay) {
      uiRefs.overlay.classList.add('hidden');
    }
  }

  function renderModalBody() {
    if (!uiRefs) return;
    if (currentUser) {
      uiRefs.tabs.style.display = 'none';
      uiRefs.form.style.display = 'none';
      uiRefs.accountWrap.style.display = 'block';
      uiRefs.title.textContent = 'Authenticated Session';
      uiRefs.subtitle.textContent = 'Your browser is connected to the live backend with Bearer + CSRF protection.';
      uiRefs.acctEmail.textContent = currentUser.email || 'Signed-in user';
      uiRefs.acctMeta.textContent = `Role: ${currentUser.role || 'DEVELOPER'} · Tenant: ${currentUser.tenantId || 'tenant-default'}`;
    } else {
      uiRefs.accountWrap.style.display = 'none';
      uiRefs.tabs.style.display = 'grid';
      uiRefs.form.style.display = 'block';
      uiRefs.tabLogin.classList.toggle('active', mode === 'login');
      uiRefs.tabRegister.classList.toggle('active', mode === 'register');
      uiRefs.nameField.style.display = mode === 'register' ? 'block' : 'none';
      uiRefs.title.textContent = mode === 'register' ? 'Create Operator Account' : 'Sign In to Live Backend';
      uiRefs.subtitle.textContent = mode === 'register'
        ? 'Register a Developer workspace account or switch to Demo Sim mode anytime.'
        : 'Authenticate to unlock live projects, autonomous builds, and V2 enterprise APIs.';
      uiRefs.submitBtn.textContent = mode === 'register' ? 'Create Account' : 'Sign In';
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    showMessage('', 'error');

    const email = (uiRefs.emailInput.value || '').trim();
    const password = uiRefs.passwordInput.value || '';
    const name = (uiRefs.nameInput.value || '').trim();

    if (!email || !password) {
      showMessage('Please enter both email and password.', 'error');
      return;
    }

    uiRefs.submitBtn.disabled = true;
    try {
      if (mode === 'register') {
        const regRes = await nativeFetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify({ email, password, name: name || email.split('@')[0] })
        });
        const regData = await regRes.json().catch(() => ({}));
        if (!regRes.ok) {
          showMessage(regData.error || `Registration failed (HTTP ${regRes.status})`, 'error');
          return;
        }
      }

      const loginRes = await nativeFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        credentials: 'same-origin',
        body: JSON.stringify({ email, password })
      });
      const loginData = await loginRes.json().catch(() => ({}));
      if (!loginRes.ok || !loginData.accessToken) {
        showMessage(loginData.error || `Sign in failed (HTTP ${loginRes.status})`, 'error');
        return;
      }

      uiRefs.passwordInput.value = '';
      setSession(loginData.accessToken, loginData.user || { email });
      showMessage('Signed in successfully.', 'success');
      setTimeout(() => {
        closeModal();
        if (typeof window.location?.reload === 'function') {
          window.location.reload();
        }
      }, 350);
    } catch (err) {
      showMessage(err && err.message ? err.message : 'Network error while signing in.', 'error');
    } finally {
      uiRefs.submitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      await nativeFetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {})
        },
        credentials: 'same-origin'
      });
    } catch (_) {}
    setSession('', null);
    closeModal();
  }

  function buildUI() {
    const navTarget = document.querySelector('.nav-right') || document.querySelector('.nav-controls');
    const navBtn = document.createElement('button');
    navBtn.type = 'button';
    navBtn.id = 'btn-synapse-auth';
    navBtn.className = 'auth-nav-btn';
    navBtn.addEventListener('click', () => openModal());
    if (navTarget) {
      const buildBtn = document.getElementById('btn-open-build-modal');
      if (buildBtn && buildBtn.parentElement === navTarget) {
        navTarget.insertBefore(navBtn, buildBtn);
      } else {
        navTarget.appendChild(navBtn);
      }
    }

    const overlay = document.createElement('div');
    overlay.className = 'synapse-auth-overlay hidden';
    overlay.id = 'synapse-auth-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'synapse-auth-title');

    const modal = document.createElement('div');
    modal.className = 'synapse-auth-modal';

    const header = document.createElement('div');
    header.className = 'synapse-auth-header';
    const titleWrap = document.createElement('div');
    const title = document.createElement('h3');
    title.id = 'synapse-auth-title';
    title.className = 'synapse-auth-title';
    const subtitle = document.createElement('p');
    subtitle.className = 'synapse-auth-subtitle';
    titleWrap.appendChild(title);
    titleWrap.appendChild(subtitle);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'synapse-auth-close';
    closeBtn.setAttribute('aria-label', 'Close sign in dialog');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeModal);
    header.appendChild(titleWrap);
    header.appendChild(closeBtn);

    const tabs = document.createElement('div');
    tabs.className = 'synapse-auth-tabs';
    const tabLogin = document.createElement('button');
    tabLogin.type = 'button';
    tabLogin.className = 'synapse-auth-tab active';
    tabLogin.textContent = 'Sign In';
    tabLogin.addEventListener('click', () => setMode('login'));
    const tabRegister = document.createElement('button');
    tabRegister.type = 'button';
    tabRegister.className = 'synapse-auth-tab';
    tabRegister.textContent = 'Create Account';
    tabRegister.addEventListener('click', () => setMode('register'));
    tabs.appendChild(tabLogin);
    tabs.appendChild(tabRegister);

    const msg = document.createElement('div');
    msg.className = 'synapse-auth-message hidden';
    msg.setAttribute('role', 'alert');

    const form = document.createElement('form');
    form.addEventListener('submit', handleSubmit);

    const nameField = document.createElement('div');
    nameField.className = 'synapse-auth-field';
    const nameLabel = document.createElement('label');
    nameLabel.setAttribute('for', 'synapse-auth-name');
    nameLabel.textContent = 'Full Name';
    const nameInput = document.createElement('input');
    nameInput.id = 'synapse-auth-name';
    nameInput.type = 'text';
    nameInput.placeholder = 'Your name';
    nameInput.autocomplete = 'name';
    nameField.appendChild(nameLabel);
    nameField.appendChild(nameInput);

    const emailField = document.createElement('div');
    emailField.className = 'synapse-auth-field';
    const emailLabel = document.createElement('label');
    emailLabel.setAttribute('for', 'synapse-auth-email');
    emailLabel.textContent = 'Email';
    const emailInput = document.createElement('input');
    emailInput.id = 'synapse-auth-email';
    emailInput.type = 'email';
    emailInput.required = true;
    emailInput.placeholder = 'you@company.com';
    emailInput.autocomplete = 'email';
    emailField.appendChild(emailLabel);
    emailField.appendChild(emailInput);

    const passwordField = document.createElement('div');
    passwordField.className = 'synapse-auth-field';
    const passwordLabel = document.createElement('label');
    passwordLabel.setAttribute('for', 'synapse-auth-password');
    passwordLabel.textContent = 'Password';
    const passwordInput = document.createElement('input');
    passwordInput.id = 'synapse-auth-password';
    passwordInput.type = 'password';
    passwordInput.required = true;
    passwordInput.placeholder = 'Enter password';
    passwordInput.autocomplete = 'current-password';
    passwordField.appendChild(passwordLabel);
    passwordField.appendChild(passwordInput);

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'synapse-auth-submit';
    submitBtn.textContent = 'Sign In';

    form.appendChild(nameField);
    form.appendChild(emailField);
    form.appendChild(passwordField);
    form.appendChild(submitBtn);

    const accountWrap = document.createElement('div');
    accountWrap.style.display = 'none';
    const accountCard = document.createElement('div');
    accountCard.className = 'synapse-account-card';
    const acctEmail = document.createElement('div');
    acctEmail.className = 'synapse-account-email';
    const acctMeta = document.createElement('div');
    acctMeta.className = 'synapse-account-meta';
    accountCard.appendChild(acctEmail);
    accountCard.appendChild(acctMeta);
    const signOutBtn = document.createElement('button');
    signOutBtn.type = 'button';
    signOutBtn.className = 'synapse-signout-btn';
    signOutBtn.textContent = 'Sign Out';
    signOutBtn.addEventListener('click', handleLogout);
    accountWrap.appendChild(accountCard);
    accountWrap.appendChild(signOutBtn);

    const footer = document.createElement('div');
    footer.className = 'synapse-auth-footer';
    const hasDemoToggle = !!document.getElementById('btn-mode-demo');
    const footerNote = document.createElement('span');
    footerNote.textContent = hasDemoToggle
      ? 'No account? Try Demo Sim in the navbar.'
      : 'No account? Open Virtual Office for Demo Sim.';
    footer.appendChild(footerNote);
    if (hasDemoToggle) {
      const demoBtn = document.createElement('button');
      demoBtn.type = 'button';
      demoBtn.className = 'synapse-auth-link-btn';
      demoBtn.textContent = 'Switch to Demo';
      demoBtn.addEventListener('click', () => {
        closeModal();
        const target = document.getElementById('btn-mode-demo');
        if (target) target.click();
      });
      footer.appendChild(demoBtn);
    } else {
      const officeLink = document.createElement('a');
      officeLink.className = 'synapse-auth-link-btn';
      officeLink.href = '/';
      officeLink.textContent = 'Virtual Office →';
      footer.appendChild(officeLink);
    }

    modal.appendChild(header);
    modal.appendChild(tabs);
    modal.appendChild(msg);
    modal.appendChild(form);
    modal.appendChild(accountWrap);
    modal.appendChild(footer);
    overlay.appendChild(modal);

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
        closeModal();
      }
    });

    document.body.appendChild(overlay);

    uiRefs = {
      navBtn,
      overlay,
      title,
      subtitle,
      tabs,
      tabLogin,
      tabRegister,
      msg,
      form,
      nameField,
      nameInput,
      emailInput,
      passwordInput,
      submitBtn,
      accountWrap,
      acctEmail,
      acctMeta
    };

    updateButtonUI();
    renderModalBody();
  }

  async function verifyExistingSession() {
    if (!getToken()) {
      try {
        const probe = await window.fetch('/api/status');
        if (probe.status === 401) {
          authRequired = true;
          updateButtonUI();
        }
      } catch (_) {}
      return;
    }
    try {
      const res = await window.fetch('/api/auth/me');
      if (res.ok) {
        const data = await res.json();
        if (data && data.user) {
          currentUser = data.user;
          try {
            localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
          } catch (_) {}
          updateButtonUI();
          renderModalBody();
        }
      }
    } catch (_) {}
  }


  // EventSource cannot send a bearer header. Use a fetch stream rather than placing
  // credentials in the URL. Close the old stream immediately on a session change.
  function openEventStream(url) {
    const listeners = new Map();
    const stream = { onmessage: null, onerror: null,
      addEventListener(name, listener) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(listener);
      },
      close() { closed = true; controller?.abort(); clearTimeout(retry); window.removeEventListener('synapse:auth-changed', restart); }
    };
    let closed = false, controller = null, retry = null, attempt = 0;
    async function run() {
      if (closed) return;
      const ownAttempt = ++attempt;
      const local = new AbortController();
      controller = local;
      try {
        const token = getToken();
        const response = await nativeFetch(url, { signal: local.signal, headers: token ? { Authorization: 'Bearer ' + token } : {} });
        if (response.status === 401) return; // resume on the next successful sign-in
        if (!response.ok || !response.body) throw new Error('Stream unavailable');
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (!closed && ownAttempt === attempt) {
          const {value, done} = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, {stream:true});
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0,boundary); buffer = buffer.slice(boundary+2);
            const lines = frame.split('\n'), type = lines.find(l=>l.startsWith('event:'))?.slice(6).trim() || 'message';
            const data = lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const event = {data,type};
            if (type === 'message') stream.onmessage?.(event);
            for (const fn of listeners.get(type) || []) fn(event);
          }
        }
      } catch (err) { if (err.name !== 'AbortError') stream.onerror?.(err); }
      if (!closed && ownAttempt === attempt) retry = setTimeout(run, 4000);
    }
    function restart() { attempt++; controller?.abort(); clearTimeout(retry); run(); }
    window.addEventListener('synapse:auth-changed', restart);
    run();
    return stream;
  }

  window.SynapseAuth = {
    openEventStream,
    openModal,
    closeModal,
    logout: handleLogout,
    getUser: () => currentUser,
    getToken
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      buildUI();
      verifyExistingSession();
    });
  } else {
    buildUI();
    verifyExistingSession();
  }
})();
