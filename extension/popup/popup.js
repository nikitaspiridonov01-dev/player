/* AirPlay Any Video — toolbar popup */
(() => {
  'use strict';
  const B = globalThis.browser || globalThis.chrome;
  const S = globalThis.AirPlayAny;
  const UA = navigator.userAgent || '';
  const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const $ = (sel) => document.querySelector(sel);
  if (IS_IOS) document.documentElement.classList.add('ios');

  const ICON = {
    airplay: '<svg viewBox="0 0 24 24"><path d="M5 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1"/><polygon points="12 15 17 21 7 21 12 15" fill="currentColor" stroke="none"/></svg>',
    open: '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24"><polyline points="5 12 10 17 19 7"/></svg>',
  };

  function t(key, sub) {
    let s = '';
    try { s = B.i18n.getMessage(key, sub == null ? undefined : [String(sub)]); } catch (e) {}
    return s || key;
  }
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
    return el;
  }
  function send(msg) {
    return new Promise((resolve, reject) => {
      try {
        const p = B.runtime.sendMessage(msg, (r) => {
          const err = B.runtime.lastError;
          if (err) reject(new Error(err.message)); else resolve(r);
        });
        if (p && p.then) p.then(resolve, reject);
      } catch (e) { reject(e); }
    });
  }

  document.querySelectorAll('[data-i18n]').forEach((el) => { const key = el.getAttribute('data-i18n'); const m = t(key); if (m && m !== key) el.textContent = m; });
  $('#rescan').title = t('popupRescan');
  $('#rescan').setAttribute('aria-label', t('popupRescan'));
  try { $('#version').textContent = 'v' + B.runtime.getManifest().version; } catch (e) {}
  if (IS_IOS) $('#ios-hint').hidden = false;

  let currentTabId = null;
  async function activeTabId() {
    const q = new URLSearchParams(location.search).get('tabId');
    if (q) return Number(q);
    const tabs = await B.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0].id : null;
  }

  // ---- settings ----
  const SETTING_KEYS = ['showBadges', 'autoUnblock', 'pauseOriginal', 'deepCapture', 'fixedQuality'];
  let settings = { showBadges: true, autoUnblock: true, pauseOriginal: true, deepCapture: true, fixedQuality: false };
  function renderSettings() { for (const k of SETTING_KEYS) { const el = $('#s-' + k); if (el) el.checked = !!settings[k]; } }
  for (const k of SETTING_KEYS) {
    const el = $('#s-' + k);
    if (!el) continue;
    el.addEventListener('change', async () => {
      settings[k] = el.checked;
      try { await B.storage.local.set({ settings }); } catch (e) {}
      if (k === 'deepCapture') { try { await send({ type: 'settingsChanged' }); } catch (e) {} }
      setTimeout(() => load(false), 300);
    });
  }

  // ---- render ----
  function tags(c) {
    const f = document.createDocumentFragment();
    if (c.resolution) f.append(h('span', { class: 'tag res' }, t('upTo', c.resolution)));
    if (c.live) f.append(h('span', { class: 'tag' }, 'LIVE'));
    if (c.encrypted) f.append(h('span', { class: 'tag' }, 'AES'));
    return f;
  }
  const kindLabel = (kind) => t(S.kindShortKey(kind));
  function autoLabel(c) {
    if (c.kind === S.KIND.HLS_MASTER) return c.resolution ? t('qualityAutoUpTo', c.resolution) : t('qualityAuto');
    return kindLabel(c.kind);
  }
  function videoLine(v, rep) {
    if (v.session) return { tone: rep.proxyStatus === 'remotePlaying' ? 'ok' : (rep.proxyStatus === 'remoteFailed' ? 'err' : 'warn'), text: t(rep.proxyStatus || 'remoteArming') };
    if (v.wireless) return { tone: 'ok', text: t('statusConnected') };
    if (v.strategy === 'element') return { tone: '', text: kindLabel(v.directKind) + ' · ' + S.hostOf(v.directUrl) };
    if (v.strategy === 'proxy' && v.best) {
      const fixed = settings.fixedQuality && v.best.qualities && v.best.qualities.length ? v.best.qualities[0].label : autoLabel(v.best);
      return { tone: '', text: fixed + ' · ' + S.hostOf(v.best.url) };
    }
    return { tone: '', text: t(v.isStreamObject ? 'sourceMediaStream' : 'popupNotPlayable') };
  }

  function render(state, tabId) {
    const videosBox = $('#videos'), streamsBox = $('#streams');
    videosBox.textContent = ''; streamsBox.textContent = '';
    if (state && state.settings) { settings = Object.assign(settings, state.settings); renderSettings(); }
    const hook = $('#hook'), hookDot = $('#hook-dot');
    if (!state) { hook.textContent = ''; hookDot.className = 'dot'; videosBox.append(h('div', { class: 'empty' }, t('popupNoTab'))); $('#streams-box').hidden = true; return; }
    const hookOn = state.hookMode === 'main';
    hook.textContent = state.hookMode === 'off' ? '' : t(hookOn ? 'popupHookOn' : 'popupHookOff');
    hookDot.className = 'dot' + (state.hookMode === 'off' ? '' : (hookOn ? ' ok' : ' warn'));
    hookDot.hidden = state.hookMode === 'off';

    const frames = state.frames || [];
    let n = 0;
    for (const rep of frames) {
      for (const v of rep.videos || []) {
        n++;
        const cmd = (payload) => send({ type: 'command', tabId, frameId: rep.frameId, payload });
        const after = () => setTimeout(() => load(false), 700);
        const card = h('div', { class: 'card', 'data-video-id': v.id, 'data-frame-id': rep.frameId });
        const title = h('div', { class: 'card-title' }, t('popupVideo') + ' ' + n, h('span', { class: 'tag' }, v.width + '×' + v.height));
        if (!rep.frame.isTop) title.append(h('span', { class: 'tag' }, t('popupFrame')));
        if (v.wireless) title.append(h('span', { class: 'tag on' }, t('badgeOnTv')));
        card.append(title);
        const line = videoLine(v, rep);
        card.append(h('div', { class: 'card-line' }, line.tone ? h('i', { class: 'dot ' + line.tone }) : null, h('span', null, line.text)));

        const btns = h('div', { class: 'btns' });
        const show = h('button', { class: 'btn' + (IS_IOS ? ' primary' : ''), type: 'button', 'data-action': 'highlight',
          onclick: async () => { try { await cmd({ type: 'highlight', videoId: v.id }); } catch (e) {} if (IS_IOS) window.close(); } }, t('popupHighlight'));
        if (v.session) {
          btns.append(h('button', { class: 'btn danger', type: 'button', 'data-action': 'stop', onclick: async () => { try { await cmd({ type: 'stop' }); } catch (e) {} after(); } }, t('popupStop')));
          btns.append(show);
        } else if (IS_IOS) {
          btns.append(show);
        } else {
          const go = h('button', { class: 'btn primary', type: 'button', 'data-action': 'airplay', disabled: !v.playableNow, html: ICON.airplay,
            onclick: async () => { try { await cmd({ type: 'airplay', videoId: v.id }); } catch (e) {} after(); } });
          go.append(h('span', null, t('popupAirPlay')));
          btns.append(go, show);
        }
        card.append(btns);

        // fixed-quality shortcuts (desktop: the picker can be opened from here)
        const qualities = v.strategy === 'proxy' && v.best && v.best.qualities ? v.best.qualities : [];
        if (!IS_IOS && qualities.length) {
          const auto = autoLabel(v.best);
          const current = v.session ? rep.proxyUrl : (settings.fixedQuality ? qualities[0].url : v.best.url);
          const chip = (label, url, extra) => h('button', { class: 'chip' + (current === url ? ' sel' : ''), type: 'button', title: url,
            onclick: async () => { try { await cmd(Object.assign({ type: 'airplay', videoId: v.id, url, label }, extra)); } catch (e) {} after(); } }, label);
          const chips = h('div', { class: 'chips' }, chip(auto, v.best.url, {}));
          for (const q of qualities) chips.append(chip(q.label, q.url, { fallbackUrl: v.best.url, fallbackLabel: auto }));
          card.append(chips);
        }
        videosBox.append(card);
      }
    }
    if (!n) videosBox.append(h('div', { class: 'empty' }, t('popupNoVideos')));

    const seen = new Set();
    const merged = [];
    for (const rep of frames) for (const c of rep.streams || []) { const k = S.dedupeKey(c.url); if (seen.has(k)) continue; seen.add(k); merged.push(Object.assign({ frameId: rep.frameId }, c)); }
    const ranked = S.rank(merged).slice(0, 12);
    $('#streams-box').hidden = !ranked.length;
    $('#streams-title').textContent = t('popupStreams') + ' · ' + merged.length;
    for (const c of ranked) {
      const row = h('div', { class: 'stream' + (c.playable ? '' : ' dim'), 'data-url': c.url },
        h('div', { class: 'main' }, h('div', { class: 'kind' }, kindLabel(c.kind), tags(c)), h('div', { class: 'url', title: c.url }, S.shortName(c.url, 56))));
      if (c.playable && !IS_IOS) {
        row.append(h('button', { class: 'icon-btn go', type: 'button', title: t('popupAirPlay'), 'aria-label': t('popupAirPlay'), html: ICON.airplay,
          onclick: async () => { try { await send({ type: 'command', tabId, frameId: c.frameId, payload: { type: 'airplay', url: c.url, label: autoLabel(c) } }); } catch (e) {} setTimeout(() => load(false), 700); } }));
      }
      row.append(
        h('button', { class: 'icon-btn', type: 'button', title: t('popupOpen'), 'aria-label': t('popupOpen'), html: ICON.open, onclick: () => B.tabs.create({ url: c.url }) }),
        h('button', { class: 'icon-btn', type: 'button', title: t('popupCopy'), 'aria-label': t('popupCopy'), html: ICON.copy, onclick: (e) => copy(c.url, e.currentTarget) }));
      streamsBox.append(row);
    }
  }

  function copy(text, btn) {
    const done = () => { if (!btn) return; btn.innerHTML = ICON.check; setTimeout(() => { btn.innerHTML = ICON.copy; }, 1200); };
    try { navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text) && done()); } catch (e) { if (fallbackCopy(text)) done(); }
  }
  function fallbackCopy(text) {
    try { const ta = document.createElement('textarea'); ta.value = text; document.body.append(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; } catch (e) { return false; }
  }

  async function load(rescan) {
    try {
      if (currentTabId == null) currentTabId = await activeTabId();
      const tabId = currentTabId;
      if (tabId == null) { render(null); return; }
      if (rescan) { try { await send({ type: 'command', tabId, payload: { type: 'rescan' } }); } catch (e) {} }
      const state = await send({ type: 'getTabState', tabId });
      render(state, tabId);
    } catch (e) {
      render(null);
    }
  }
  renderSettings();
  $('#rescan').addEventListener('click', () => load(true));
  load(true);
  setTimeout(() => load(false), 1200);
})();
