/**
 * Synapse / Pulse V3.0 — Neural Mesh Canvas & Global Command Palette (Cmd+K)
 */
(function () {
  // 1. Interactive Neural Mesh Particle Canvas
  function initNeuralCanvas() {
    if (document.getElementById('neural-bg-canvas')) return;
    const canvas = document.createElement('canvas');
    canvas.id = 'neural-bg-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.prepend(canvas);

    const ctx = canvas.getContext('2d');
    let width = (canvas.width = window.innerWidth);
    let height = (canvas.height = window.innerHeight);

    const mouse = { x: -9999, y: -9999 };
    window.addEventListener('mousemove', (e) => {
      mouse.x = e.clientX;
      mouse.y = e.clientY;
    }, { passive: true });

    window.addEventListener('resize', () => {
      width = canvas.width = window.innerWidth;
      height = canvas.height = window.innerHeight;
    }, { passive: true });

    const nodeCount = Math.min(55, Math.floor((width * height) / 26000));
    const nodes = Array.from({ length: nodeCount }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.35,
      vy: (Math.random() - 0.5) * 0.35,
      r: Math.random() * 1.6 + 0.8
    }));

    function draw() {
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n.x += n.vx;
        n.y += n.vy;
        if (n.x < 0 || n.x > width) n.vx *= -1;
        if (n.y < 0 || n.y > height) n.vy *= -1;

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(56, 189, 248, 0.45)';
        ctx.fill();

        for (let j = i + 1; j < nodes.length; j++) {
          const m = nodes[j];
          const dx = n.x - m.x;
          const dy = n.y - m.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 135) {
            ctx.beginPath();
            ctx.moveTo(n.x, n.y);
            ctx.lineTo(m.x, m.y);
            ctx.strokeStyle = `rgba(56, 189, 248, ${(1 - dist / 135) * 0.14})`;
            ctx.lineWidth = 0.8;
            ctx.stroke();
          }
        }

        const mdx = n.x - mouse.x;
        const mdy = n.y - mouse.y;
        const mDist = Math.hypot(mdx, mdy);
        if (mDist < 160) {
          ctx.beginPath();
          ctx.moveTo(n.x, n.y);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.strokeStyle = `rgba(167, 139, 250, ${(1 - mDist / 160) * 0.28})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      requestAnimationFrame(draw);
    }
    requestAnimationFrame(draw);
  }

  // 2. Global Command Palette (Cmd+K / Ctrl+K)
  function initCommandPalette() {
    if (document.getElementById('v3-cmd-palette')) return;

    const actions = [
      { id: 'office', icon: '🏢', label: 'Switch to Virtual Office', hint: 'View', run: () => document.getElementById('nav-office')?.click() || (window.location.href = '/') },
      { id: 'idea', icon: '💡', label: 'Open Idea Studio', hint: 'View', run: () => document.getElementById('nav-idea')?.click() },
      { id: 'build', icon: '🛠️', label: 'Open Build Studio', hint: 'View', run: () => document.getElementById('nav-build')?.click() },
      { id: 'tasks', icon: '📋', label: 'Open Task Board', hint: 'View', run: () => document.getElementById('nav-tasks')?.click() },
      { id: 'v2', icon: '⚡', label: 'Launch Pulse 2.0 Enterprise IDE', hint: 'IDE', run: () => (window.location.href = '/v2/') },
      { id: 'cmd', icon: '🤖', label: 'Focus Agent Command Input', hint: 'Action', run: () => document.getElementById('office-command-input')?.focus() }
    ];

    const overlay = document.createElement('div');
    overlay.id = 'v3-cmd-palette';
    overlay.className = 'v3-cmd-overlay hidden';
    overlay.innerHTML = `
      <div class="v3-cmd-modal" role="dialog" aria-modal="true" aria-label="Command Palette">
        <div class="v3-cmd-header">
          <span class="v3-cmd-icon">⌘</span>
          <input type="text" id="v3-cmd-search" placeholder="Type a command or jump to view..." autocomplete="off" />
          <kbd class="v3-kbd">ESC</kbd>
        </div>
        <div class="v3-cmd-list" id="v3-cmd-list"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    const searchInput = document.getElementById('v3-cmd-search');
    const listEl = document.getElementById('v3-cmd-list');

    function render(filter = '') {
      const q = filter.toLowerCase().trim();
      const filtered = actions.filter((a) => a.label.toLowerCase().includes(q));
      listEl.innerHTML = filtered.map((a, idx) => `
        <button type="button" class="v3-cmd-item ${idx === 0 ? 'active' : ''}" data-idx="${idx}">
          <span class="v3-cmd-item-icon">${a.icon}</span>
          <span class="v3-cmd-item-label">${a.label}</span>
          <span class="v3-cmd-item-hint">${a.hint}</span>
        </button>
      `).join('');

      listEl.querySelectorAll('.v3-cmd-item').forEach((btn, idx) => {
        btn.addEventListener('click', () => {
          filtered[idx].run();
          close();
        });
      });
    }

    function open() {
      overlay.classList.remove('hidden');
      searchInput.value = '';
      render('');
      setTimeout(() => searchInput.focus(), 20);
    }

    function close() {
      overlay.classList.add('hidden');
    }

    searchInput.addEventListener('input', (e) => render(e.target.value));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });

    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        overlay.classList.contains('hidden') ? open() : close();
      } else if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
        close();
      }
    });

    window.openV3CommandPalette = open;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initNeuralCanvas();
      initCommandPalette();
    });
  } else {
    initNeuralCanvas();
    initCommandPalette();
  }
})();

  // 3. 3D Cursor-Tracking Tilt on Agent & Metric Cards
  function init3DTilt() {
    document.addEventListener('mousemove', (e) => {
      if (!(e.target instanceof Element)) return;
      const card = e.target.closest('.agent-card, .metric-card');
      if (!card) return;
      const rect = card.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width - 0.5;
      const y = (e.clientY - rect.top) / rect.height - 0.5;
      card.style.transform = `perspective(900px) rotateX(${(-y * 5).toFixed(2)}deg) rotateY(${(x * 5).toFixed(2)}deg) translateY(-3px)`;
    }, { passive: true });

    document.addEventListener('mouseleave', (e) => {
      const card = e.target.closest?.('.agent-card, .metric-card');
      if (card) card.style.transform = '';
    }, true);
  }

  // 4. Office Lighting Mode Switcher & Celebration Ripple
  window.cycleV3OfficeLighting = function () {
    const modes = ['', 'office-light-aurora', 'office-light-executive'];
    const current = modes.findIndex((m) => m && document.body.classList.contains(m));
    if (current > 0) document.body.classList.remove(modes[current]);
    const next = modes[(current + 1) % modes.length];
    if (next) document.body.classList.add(next);
  };

  window.triggerV3Celebration = function () {
    const ring = document.createElement('div');
    ring.className = 'v3-celebration-ring';
    document.body.appendChild(ring);
    setTimeout(() => ring.remove(), 950);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init3DTilt);
  } else {
    init3DTilt();
  }

  // 5. Live Agent Inspector Drawer & Voice-to-Build Dictation
  function initAgentDrawerAndVoice() {
    if (document.getElementById('v3-agent-drawer')) return;

    const drawerOverlay = document.createElement('div');
    drawerOverlay.id = 'v3-agent-drawer';
    drawerOverlay.className = 'v3-drawer-overlay hidden';
    drawerOverlay.innerHTML = `
      <div class="v3-drawer" role="dialog" aria-label="Agent Inspector">
        <div class="v3-drawer-header">
          <div>
            <div id="v3-drawer-name" style="font-weight:700;font-size:16px;color:#f8fafc;">Agent</div>
            <div id="v3-drawer-role" style="font-size:12px;color:#38bdf8;">Role</div>
          </div>
          <button type="button" class="v3-drawer-close" id="v3-drawer-close">✕</button>
        </div>
        <div class="v3-drawer-body">
          <div id="v3-drawer-status" style="padding:10px;border-radius:10px;background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.2);"></div>
          <label for="v3-drawer-cmd" style="font-weight:600;color:#e2e8f0;">Direct Instruction</label>
          <input id="v3-drawer-cmd" class="v3-drawer-input" type="text" placeholder="Assign a task to this agent..." />
          <button type="button" id="v3-drawer-send" class="v3-ide-pill" style="justify-content:center;">⚡ Dispatch to Agent</button>
        </div>
      </div>
    `;
    document.body.appendChild(drawerOverlay);

    const closeBtn = document.getElementById('v3-drawer-close');
    const sendBtn = document.getElementById('v3-drawer-send');
    const cmdInput = document.getElementById('v3-drawer-cmd');

    closeBtn.addEventListener('click', () => drawerOverlay.classList.add('hidden'));
    drawerOverlay.addEventListener('click', (e) => {
      if (e.target === drawerOverlay) drawerOverlay.classList.add('hidden');
    });

    sendBtn.addEventListener('click', () => {
      const text = cmdInput.value.trim();
      if (!text) return;
      const mainCmd = document.getElementById('office-command-input');
      if (mainCmd) {
        const agentName = document.getElementById('v3-drawer-name').textContent;
        mainCmd.value = `Ask ${agentName}: ${text}`;
        mainCmd.focus();
      }
      cmdInput.value = '';
      drawerOverlay.classList.add('hidden');
    });

    document.addEventListener('click', (e) => {
      if (!(e.target instanceof Element)) return;
      const card = e.target.closest('.agent-card');
      if (!card) return;
      const name = card.querySelector('.agent-name, h4, strong')?.textContent?.trim() || 'AI Engineer';
      const role = card.querySelector('.agent-role, .role-badge')?.textContent?.trim() || 'Autonomous Agent';
      const task = card.querySelector('.agent-task, p')?.textContent?.trim() || 'Ready for assignment';
      document.getElementById('v3-drawer-name').textContent = name;
      document.getElementById('v3-drawer-role').textContent = role;
      document.getElementById('v3-drawer-status').textContent = `Current Focus: ${task}`;
      drawerOverlay.classList.remove('hidden');
    });

    // Voice-to-Build helper
    window.startV3VoiceDictation = function (btnEl) {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRec) {
        alert('Voice dictation requires a browser with Web Speech API support (Chrome/Edge).');
        return;
      }
      const rec = new SpeechRec();
      rec.lang = 'en-US';
      if (btnEl) btnEl.classList.add('v3-voice-active');
      rec.onresult = (event) => {
        const transcript = event.results[0][0].transcript;
        const target = document.getElementById('office-command-input') || document.getElementById('idea-prompt-text');
        if (target) {
          target.value = transcript;
          target.focus();
        }
      };
      rec.onend = () => { if (btnEl) btnEl.classList.remove('v3-voice-active'); };
      rec.start();
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAgentDrawerAndVoice);
  } else {
    initAgentDrawerAndVoice();
  }
