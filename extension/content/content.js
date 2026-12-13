/*
 * AirPlay Any Video — content script (isolated world, runs in every frame).
 *
 * Responsibilities
 *  1. Find every <video> on the page (including inside open shadow roots) and keep watching for new ones.
 *  2. Learn which real media URL backs each player: the element's own sources, the Resource Timing
 *     API, and messages from the MAIN-world hook (fetch/XHR responses + playlist bodies). Nothing is
 *     fetched on the extension's own initiative while the page plays; playlists are probed only when
 *     the user opens the panel.
 *  3. Unblock AirPlay on players that disable it — but only on players with a direct (http) source.
 *     MSE / ManagedMediaSource players are never touched: Safari refuses to open a ManagedMediaSource
 *     unless remote playback is disabled on the element, so "unblocking" one stalls the page player.
 *  4. Draw a small AirPlay badge over each video; the badge opens a panel. A tap there is a real user
 *     gesture inside the frame, which Safari (iOS especially) requires for the AirPlay device picker.
 *  5. For MSE (blob:) players, load the captured HLS/MP4 URL into our own small <video> (the "remote")
 *     and show the picker for it: the receiver then fetches the stream itself at full quality.
 *
 * One playback at a time:
 *   arming     the remote holds the stream, paused; the page player is untouched; picker is open
 *   connected  AirPlay is active: the remote drives it, the page player is paused and kept paused
 *   (AirPlay ends or Stop is pressed)  → the page player is moved to the same position and stays paused
 * The remote never plays through the phone/Mac speakers on its own, and it never restarts or ends a
 * session on its own judgement: a stalled stream gets a notice and a restart button, nothing more.
 */
(() => {
  'use strict';
  if (window.__airplayAnyContent) return;
  window.__airplayAnyContent = true;

  const B = globalThis.browser || globalThis.chrome;
  const S = globalThis.AirPlayAny;
  if (!S || !B || !B.runtime) return;

  const HOOK_NS = 'airplay-any:v1';
  const IS_TOP = (() => { try { return window.top === window; } catch (e) { return false; } })();
  const UA = navigator.userAgent || '';
  const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const NATIVE_PICKER = typeof HTMLMediaElement.prototype.webkitShowPlaybackTargetPicker === 'function';
  const HAS_NATIVE_FS = typeof HTMLVideoElement.prototype.webkitEnterFullscreen === 'function';
  const MIN_BADGE_W = 120;
  const MIN_BADGE_H = 70;
  const ARM_TIMEOUT_MS = 120000;     // picker opened but no device chosen → put the remote away
  const DROP_GRACE_MS = 6000;        // the route flag may blink; only a lasting loss ends the session
  const STALL_NOTICE_MS = 6000;      // show "buffering" + restart button

  /** @type {Map<HTMLVideoElement, any>} */
  const entries = new Map();
  /** @type {Map<string, any>} dedupeKey → candidate */
  const streams = new Map();
  let ui = null;     // shadow-DOM overlay
  let panel = null;  // open panel, if any
  let px = null;     // the remote (proxy player) singleton

  // ------------------------------------------------------------------ i18n
  const FALLBACK = {
    badgeTitle: 'AirPlay this video', badgeOnTv: 'On TV', panelTitle: 'AirPlay',
    actionAirPlay: 'Play on TV via AirPlay', actionAirPlayOriginal: 'AirPlay the page player',
    actionFullscreen: 'System player', actionOpenTab: 'Open stream in a new tab', actionCopy: 'Copy stream URL',
    actionHide: 'Hide badge', actionRescan: 'Rescan',
    statusAvailable: 'AirPlay devices available', statusUnavailable: 'No AirPlay devices found yet',
    statusUnknown: 'Looking for AirPlay devices…', statusConnected: 'Playing on AirPlay device',
    statusNoApi: 'No AirPlay API here (use Safari on iPhone/iPad/Mac)',
    sourceDirectBlob: 'The player uses MSE: the real stream URL is needed',
    sourceMediaStream: 'Camera/WebRTC stream: AirPlay cannot play it',
    kindShortHlsMaster: 'HLS · adaptive', kindShortHlsMedia: 'HLS · single quality', kindShortHls: 'HLS',
    kindShortMp4: 'MP4', kindShortDirect: 'Player source', kindShortDash: 'DASH · not supported',
    kindShortWebm: 'WebM · not supported', kindShortSegment: 'Segment', kindShortUnknown: 'Media URL',
    qualityLabel: 'Quality', qualityAuto: 'Auto', qualityAutoUpTo: 'Auto · up to $1',
    qualityHint: 'A fixed quality never switches bitrate mid-stream (fewer artifacts); Auto adapts to a weak network.',
    otherStreams: 'All streams ($1)',
    noStreams: 'No AirPlay-compatible stream found yet. Let the video play for a few seconds and open this panel again.',
    drmHint: 'DRM-protected services (Netflix, Disney+, …) cannot be sent to AirPlay from a browser.',
    copied: 'Copied', upTo: 'up to $1',
    remoteArming: 'Choose an AirPlay device', remotePlaying: 'Playing on TV', remotePaused: 'Paused · AirPlay',
    remoteTapPlay: 'Tap ▶ to start on TV', remoteBuffering: 'Buffering…', remoteRecovering: 'Reconnecting the stream…',
    remoteFailed: 'The stream is not responding', remoteNative: 'System player',
    remoteDevices: 'AirPlay devices', remoteRestart: 'Restart stream', remoteStop: 'Stop', remoteStopLong: 'Stop AirPlay',
    remoteDismiss: 'Close', remoteCollapse: 'Collapse', remoteLost: 'Lost the TV connection…', remoteEnded: 'AirPlay ended',
    actionSwitch: 'Play the video now on the page', actionCopyLog: 'Copy log',
    remoteWhyCode: 'Player error $1', remoteWhyNetwork: 'The stream server does not answer. Check the network or reload the page.',
    remoteWhyHttp: 'The server answered $1: the link has expired or is closed to outside devices. Reload the page and start the video again.',
    remoteWhyPlayable: 'The server serves the stream, but the device could not play it (error $1). Try another quality or another player on the site.',
    panelActiveHint: 'The page player stays paused while AirPlay is on. After you stop, it is at the same position.',
  };
  function t(key, sub) {
    let s = '';
    try { if (B.i18n && B.i18n.getMessage) s = B.i18n.getMessage(key, sub == null ? undefined : [String(sub)]); } catch (e) {}
    if (!s) { s = FALLBACK[key] || key; if (sub != null) s = s.replace('$1', String(sub)); }
    return s;
  }

  // -------------------------------------------------------- AirPlay adapter
  // `sim` is a test double for browsers without the WebKit AirPlay API. It can only be switched on
  // through the extension's own storage (settings.simulate), never by a web page.
  let sim = null;
  let airplayAvailable = null; // learned from any element's availability event
  const hasPicker = () => NATIVE_PICKER || !!sim;
  const isWireless = (v) => (sim ? sim.wireless.has(v) : !!v.webkitCurrentPlaybackTargetIsWireless);
  function enableSim() {
    sim = { wireless: new WeakSet() };
    for (const e of entries.values()) if (e.availability === 'noapi') e.availability = 'unknown';
    document.addEventListener('airplay-any:sim', (ev) => {
      const d = ev.detail || {};
      if (d.availability) { airplayAvailable = d.availability === 'available'; refreshPanel(); }
      if (!('wireless' in d)) return;
      let v = null;
      if (d.target === 'proxy') v = px ? px.video : null;
      else if (d.target) { try { v = document.querySelector(d.target); } catch (e) {} }
      if (!v) return;
      if (d.wireless) sim.wireless.add(v); else sim.wireless.delete(v);
      v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
    });
  }
  function debugEvent(name, detail) {
    // Diagnostic signal for page-level tooling/tests (the page already knows its own stream URLs).
    try { document.dispatchEvent(new CustomEvent('airplay-any:' + name, { detail })); } catch (e) {}
  }
  // ---- diagnostics: a short in-memory journal of what happened to the session (copied on request) ----
  const journal = [];
  function log(event, detail) {
    journal.push([Date.now(), event, detail == null ? '' : String(detail)]);
    if (journal.length > 400) journal.shift();
  }
  function snap(v) {
    let buffered = '';
    try { const b = v.buffered; if (b && b.length) buffered = ' buf=' + b.end(b.length - 1).toFixed(0); } catch (e) {}
    return 't=' + (isFinite(v.currentTime) ? v.currentTime.toFixed(1) : '?') + '/' + (isFinite(v.duration) ? v.duration.toFixed(0) : '?') +
      ' rs=' + v.readyState + ' ns=' + v.networkState + buffered + (v.paused ? ' paused' : '') + (isWireless(v) ? ' wireless' : '');
  }
  // Host and file name only: enough to tell streams apart without publishing a signed URL.
  function brief(url) {
    const u = S.safeUrl(url || '');
    if (!u) return String(url || '').slice(0, 40);
    return u.host + '/…/' + (u.pathname.split('/').pop() || '').slice(-40);
  }
  function journalText() {
    let version = '';
    try { version = B.runtime.getManifest().version; } catch (e) {}
    const pad = (n, w) => String(n).padStart(w || 2, '0');
    const lines = journal.map(([at, event, detail]) => {
      const d = new Date(at);
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3) + ' ' + event + (detail ? ' ' + detail : '');
    });
    return ['AirPlay Any Video ' + version + (IS_TOP ? ' top' : ' frame') + ' ' + location.host, UA,
      'settings ' + JSON.stringify(settings), 'streams ' + rankedStreams().slice(0, 8).map((c) => c.kind + ' ' + brief(c.url)).join(' | '), ''].concat(lines).join('\n');
  }
  document.addEventListener('visibilitychange', () => {
    log('page', document.visibilityState);
    if (px && px.lostAt && document.visibilityState === 'visible') px.lostAt = Date.now(); // judge a lost route only on time spent visible
  });

  function showPicker(video) {
    log('picker', brief(video.src || video.currentSrc));
    debugEvent('picker', { src: video.src || video.currentSrc || '', hasApi: hasPicker() }); // .src first: currentSrc lags behind a fresh load
    if (sim) return true;
    if (!NATIVE_PICKER) { toast(t('statusNoApi')); return false; }
    try { video.webkitShowPlaybackTargetPicker(); return true; } catch (e) { toast(String((e && e.message) || e)); return false; }
  }

  // -------------------------------------------------------------- settings
  const settings = { showBadges: true, autoUnblock: true, pauseOriginal: true, deepCapture: true, fixedQuality: false };
  let hiddenHere = false;
  function applySettings(next) {
    if (next && typeof next === 'object') Object.assign(settings, next);
    if (settings.simulate && !NATIVE_PICKER && !sim) enableSim();
    for (const entry of entries.values()) syncUnblock(entry);
    updateOverlay();
    refreshPanel();
  }
  try {
    const got = B.storage.local.get('settings');
    if (got && got.then) got.then((r) => applySettings(r && r.settings)).catch(() => {});
    B.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) applySettings(changes.settings.newValue);
    });
  } catch (e) {}

  // ------------------------------------------------------- stream capture
  const probed = new Set();
  const mseBlobs = new Set();
  let hookAlive = false;
  const isHlsKind = (k) => k === S.KIND.HLS || k === S.KIND.HLS_MASTER || k === S.KIND.HLS_MEDIA;

  const variantOwner = new Map(); // dedupeKey(variant URL) → dedupeKey(master URL)
  const dirOf = (url) => url.slice(0, url.lastIndexOf('/') + 1);
  /** A variant playlist being fetched means its master is still the stream in use. */
  function touchOwner(key, cand) {
    if (cand.detail && cand.detail.isMaster) {
      for (const v of cand.detail.variants) {
        if (!v.url) continue;
        const vk = S.dedupeKey(v.url);
        variantOwner.set(vk, key);
        const known = streams.get(vk);
        if (known && known.usedAt > cand.usedAt) cand.usedAt = known.usedAt;
      }
      return;
    }
    if (!isHlsKind(cand.kind)) return;
    let owner = streams.get(variantOwner.get(key));
    if (!owner && cand.kind !== S.KIND.HLS_MASTER) {
      // a master we have not read yet: playlists below its directory are taken for its variants
      for (const m of streams.values()) {
        if (m !== cand && !m.detail && m.kind === S.KIND.HLS_MASTER && cand.url.startsWith(dirOf(m.url))) { owner = m; break; }
      }
    }
    if (owner && cand.usedAt > owner.usedAt) owner.usedAt = cand.usedAt;
  }

  /**
   * @param {number} [at] when the page fetched the URL (ms epoch). Omitted: now. 0: this sighting is not
   *   a fetch by the page (a probe, our own player) and must not make the stream look recently used.
   */
  function considerUrl(url, info, source, at) {
    info = info || {};
    if (!info.isElementSource && !S.looksLikeMedia(url, info.contentType)) return null;
    const cand = S.classify(url, info);
    if (cand.kind === S.KIND.BLOB || (cand.kind === S.KIND.UNKNOWN && !info.isElementSource)) return null;
    const key = S.dedupeKey(cand.url);
    const now = Date.now();
    const when = at == null ? now : at;
    let cur = streams.get(key);
    if (!cur) {
      cur = Object.assign(cand, { usedAt: when, firstSeen: now, sources: new Set([source]) });
      streams.set(key, cur);
      if (cur.playable && !cur.isElementSource) log('stream', cur.kind + ' ' + brief(cur.url) + ' via ' + source);
    } else {
      if (when > cur.usedAt) cur.usedAt = when;
      cur.sources.add(source);
      const better = (cand.detail && !cur.detail) || (!cur.detail && cand.score > cur.score) || (cand.isElementSource && !cur.isElementSource);
      if (better) {
        for (const k of ['kind', 'playable', 'score', 'detail', 'guessed', 'encrypted', 'audioOnly', 'note']) {
          if (k in cand) cur[k] = cand[k]; else delete cur[k];
        }
        if (cand.isElementSource) cur.isElementSource = true;
      }
    }
    touchOwner(key, cur);
    onStreamsChanged();
    return cur;
  }

  /**
   * Ask the background to read the best few HLS playlists we know only by URL (master or not? which
   * resolutions?). Runs only on an explicit user action — a second, out-of-band request for a playlist
   * while the page player streams it can upset token-/session-bound CDNs.
   */
  function requestProbes() {
    const list = rankedStreams().filter((c) => c.playable && !c.detail && isHlsKind(c.kind) && !probed.has(S.dedupeKey(c.url)))
      .sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 3); // likely masters first
    for (const cand of list) {
      probed.add(S.dedupeKey(cand.url));
      try {
        const p = B.runtime.sendMessage({ type: 'probe', url: cand.url });
        if (!p || !p.then) continue;
        p.then((res) => {
          if (res && res.ok && res.body) considerUrl(cand.url, { contentType: res.contentType || '', body: res.body }, 'probe', 0);
        }).catch(() => {});
      } catch (e) {}
    }
  }

  // Resource Timing gives the real fetch time, so re-reading the list never makes an old stream look
  // new. Loads started by media elements are ours or a direct page source: they only reveal the URL.
  const ownLoads = new Set(); // URLs our own remote has loaded
  function fromPerf(e) {
    const byMedia = e.initiatorType === 'video' || e.initiatorType === 'audio' || e.initiatorType === 'track' || ownLoads.has(S.dedupeKey(e.name));
    const origin = performance.timeOrigin || (Date.now() - performance.now());
    considerUrl(e.name, {}, 'perf', byMedia ? 0 : Math.round(origin + (e.responseEnd || e.startTime || 0)));
  }
  function drainPerf() {
    try { for (const e of performance.getEntriesByType('resource')) fromPerf(e); } catch (e) {}
  }
  try { performance.setResourceTimingBufferSize(4000); } catch (e) {}
  drainPerf();
  try {
    const po = new PerformanceObserver((list) => { for (const e of list.getEntries()) fromPerf(e); });
    po.observe({ type: 'resource', buffered: true });
  } catch (e) {}

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d.__airplayAny !== HOOK_NS) return;
    switch (d.type) {
      case 'hello':
        hookAlive = true;
        scheduleReport();
        break;
      case 'resource':
        if (typeof d.url === 'string') {
          considerUrl(d.url, {
            contentType: typeof d.contentType === 'string' ? d.contentType : '',
            body: typeof d.body === 'string' ? d.body : undefined,
          }, 'hook');
        }
        break;
      case 'mse':
        if (typeof d.blobUrl === 'string') mseBlobs.add(d.blobUrl);
        for (const entry of entries.values()) refreshElementSource(entry);
        break;
    }
  });
  function postToHook(msg) { try { window.postMessage(Object.assign({ __airplayAny: HOOK_NS }, msg), '*'); } catch (e) {} }
  postToHook({ type: 'ping' });
  // Older Safari without MAIN-world registration: try a plain <script src> (page CSP may block it; harmless).
  setTimeout(() => {
    if (hookAlive || !settings.deepCapture) return;
    try {
      const s = document.createElement('script');
      s.src = B.runtime.getURL('content/page-hook.js');
      s.async = false;
      s.addEventListener('load', () => s.remove());
      s.addEventListener('error', () => s.remove());
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }, 1500);

  let streamsChangedTimer = 0;
  function onStreamsChanged() {
    if (streamsChangedTimer) return;
    streamsChangedTimer = setTimeout(() => {
      streamsChangedTimer = 0;
      refreshPanel(true);
      updateOverlay();
      scheduleReport();
    }, 300);
  }

  function rankedStreams() { return S.rank([...streams.values()]); }
  function bestStreamFor(entry) {
    // Prefer alternative <source> children of this very element (e.g. HLS next to an MSE blob).
    if (entry && entry.altUrls && entry.altUrls.length) {
      for (const u of entry.altUrls) { const c = streams.get(S.dedupeKey(u)); if (c && c.playable) return c; }
    }
    return rankedStreams().find((c) => c.playable && !c.isElementSource) || null;
  }
  function plan(entry) {
    if (entry.directCand && entry.directCand.playable) return { strategy: 'element', cand: entry.directCand, url: entry.directUrl };
    const best = bestStreamFor(entry);
    if (best) return { strategy: 'proxy', cand: best, url: best.url };
    return { strategy: 'none', cand: null, url: null };
  }
  function autoLabel(cand) {
    const res = S.formatResolution(cand.detail);
    if (cand.kind === S.KIND.HLS_MASTER) return res ? t('qualityAutoUpTo', res) : t('qualityAuto');
    return t(S.kindShortKey(cand.kind));
  }
  /** The URL to hand to the receiver for a candidate, honouring the "fixed quality" setting. */
  function chooseStream(cand) {
    const opts = S.qualityOptions(cand);
    if (settings.fixedQuality && opts.length) return { url: opts[0].url, label: opts[0].label, fallbackUrl: cand.url, fallbackLabel: autoLabel(cand) };
    return { url: cand.url, label: autoLabel(cand), fallbackUrl: null, fallbackLabel: '' };
  }

  // ------------------------------------------------------- video discovery
  let nextId = 1;
  function isOurs(el) { return !!(el && el.__airplayAnyProxy); }

  const observedRoots = new WeakSet();
  const MO_OPTS = { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'disableremoteplayback', 'x-webkit-airplay'] };
  let mo = null;
  function observeShadowRoot(root) {
    if (!mo || observedRoots.has(root)) return;
    observedRoots.add(root);
    try { mo.observe(root, MO_OPTS); } catch (e) {}
  }
  function collectVideos() {
    const out = new Set();
    try { document.querySelectorAll('video').forEach((v) => out.add(v)); } catch (e) {}
    try {
      let budget = 6000;
      const walk = (root) => {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          if (budget-- <= 0) return;
          const el = all[i];
          if (el.shadowRoot && !(ui && el === ui.host)) {
            el.shadowRoot.querySelectorAll('video').forEach((v) => out.add(v));
            observeShadowRoot(el.shadowRoot);
            walk(el.shadowRoot);
          }
        }
      };
      walk(document);
    } catch (e) {}
    return out;
  }

  let scanTimer = 0;
  let scanDue = 0;
  function scheduleScan(delay) {
    const ms = delay == null ? 350 : delay;
    const due = Date.now() + ms;
    if (scanTimer) {
      if (due >= scanDue) return;
      clearTimeout(scanTimer);
    }
    scanDue = due;
    scanTimer = setTimeout(() => { scanTimer = 0; scan(); }, ms);
  }
  function scan() {
    if (document.visibilityState === 'hidden' && entries.size === 0) { scheduleScan(2000); return; }
    for (const v of collectVideos()) register(v);
    for (const [el, entry] of entries) if (!el.isConnected) unregister(entry);
    updateOverlay();
  }
  function register(el) {
    if (!(el instanceof HTMLVideoElement) || entries.has(el) || isOurs(el)) return;
    const entry = {
      id: nextId++, el, badge: null, visible: false, rect: null,
      availability: hasPicker() ? 'unknown' : 'noapi', wireless: false,
      directUrl: null, directCand: null, altUrls: [], isBlob: false, isStreamObject: false,
      unblocked: false, saved: null, forced: false,
    };
    entries.set(el, entry);
    const on = (ev, fn) => { try { el.addEventListener(ev, fn, { passive: true }); } catch (e) {} };
    on('webkitplaybacktargetavailabilitychanged', (e) => {
      entry.availability = e.availability === 'available' ? 'available' : 'unavailable';
      airplayAvailable = entry.availability === 'available';
      refreshPanel(); scheduleReport();
    });
    on('webkitcurrentplaybacktargetiswirelesschanged', () => {
      entry.wireless = isWireless(el);
      // On macOS Safari hands the AirPlay route to whichever video starts playing: worth seeing in the journal.
      log('page-player#' + entry.id, 'route ' + (entry.wireless ? 'wireless ' : 'local ') + snap(el));
      refreshPanel(); scheduleReport(); updateOverlay();
    });
    for (const ev of ['playing', 'waiting', 'seeking', 'ended', 'error']) {
      on(ev, () => { if (px && px.state !== 'idle') log('page-player#' + entry.id, ev + ' ' + snap(el)); });
    }
    on('loadstart', () => { refreshElementSource(entry); scheduleReport(); });
    on('loadedmetadata', () => { refreshElementSource(entry); updateOverlay(); scheduleReport(); });
    on('emptied', () => { log('page-player#' + entry.id, 'source changed'); refreshElementSource(entry); scheduleReport(); });
    on('play', () => { log('page-player#' + entry.id, 'play ' + snap(el)); updateOverlay(); scheduleReport(); });
    on('pause', () => { log('page-player#' + entry.id, 'pause ' + snap(el)); scheduleReport(); });
    on('resize', () => updateOverlay());
    refreshElementSource(entry);
    observeVisibility(entry);
    scheduleReport();
  }
  function unregister(entry) {
    entries.delete(entry.el);
    if (entry.badge) { entry.badge.remove(); entry.badge = null; }
    if (io) { try { io.unobserve(entry.el); } catch (e) {} }
    if (panel && panel.entry === entry) closePanel();
    scheduleReport();
  }
  function findEntry(id) { for (const e of entries.values()) if (e.id === id) return e; return null; }

  function refreshElementSource(entry) {
    const el = entry.el;
    const cur = el.currentSrc || '';
    const attr = el.getAttribute('src') || '';
    const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch (e) { return null; } };
    let sources = [];
    try { sources = Array.from(el.querySelectorAll('source')); } catch (e) {}
    const isBlobUrl = (u) => /^blob:/i.test(u) || mseBlobs.has(u);
    // A blob: anywhere (current source, src attribute or a <source> child) means MSE is, or is about
    // to be, attached — even while currentSrc still shows the previous direct URL.
    const blobPending = isBlobUrl(attr) || sources.some((s) => isBlobUrl(s.getAttribute('src') || ''));
    entry.isStreamObject = !!el.srcObject;
    entry.isBlob = isBlobUrl(cur) || blobPending;
    entry.directUrl = null;
    entry.directCand = null;
    entry.altUrls = [];
    if (!entry.isBlob && !entry.isStreamObject) {
      if (/^https?:/i.test(cur)) {
        entry.directUrl = cur;
        entry.directCand = considerUrl(cur, { isElementSource: true }, 'element');
      } else if (!cur && attr && !/^(data|mediastream):/i.test(attr)) {
        const a = abs(attr);
        if (a && /^https?:/i.test(a)) { entry.directUrl = a; entry.directCand = considerUrl(a, { isElementSource: true }, 'element'); }
      }
    }
    for (const s of sources) {
      const src = s.getAttribute('src');
      if (!src || /^(blob|data|mediastream):/i.test(src)) continue;
      const a = abs(src);
      if (!a || !/^https?:/i.test(a) || a === entry.directUrl) continue;
      const cand = considerUrl(a, { isElementSource: true, contentType: s.getAttribute('type') || '' }, 'element');
      if (cand && cand.playable) entry.altUrls.push(a);
    }
    syncUnblock(entry);
  }

  // --------------------------------------------------------------- unblock
  // Only players with a direct source can AirPlay themselves, so only those are unblocked. Everything
  // we change is remembered and put back as soon as the element stops having a direct source: a
  // ManagedMediaSource attached later must find remote playback disabled exactly as the page left it.
  const canUnblock = (entry) => !!entry.directUrl && !entry.isBlob && !entry.isStreamObject;
  function unblock(entry) {
    const el = entry.el;
    try {
      const drp = el.hasAttribute('disableremoteplayback') || ('disableRemotePlayback' in el && !!el.disableRemotePlayback);
      const legacy = el.hasAttribute('x-webkit-wirelessvideoplaybackdisabled');
      const deny = (el.getAttribute('x-webkit-airplay') || '').toLowerCase() === 'deny';
      if (!drp && !legacy && !deny) return;
      if (!entry.saved) entry.saved = { drp, legacy, deny };
      else { entry.saved.drp = entry.saved.drp || drp; entry.saved.legacy = entry.saved.legacy || legacy; entry.saved.deny = entry.saved.deny || deny; }
      if (el.hasAttribute('disableremoteplayback')) el.removeAttribute('disableremoteplayback');
      if ('disableRemotePlayback' in el && el.disableRemotePlayback) el.disableRemotePlayback = false;
      if (legacy) el.removeAttribute('x-webkit-wirelessvideoplaybackdisabled');
      if (deny) el.setAttribute('x-webkit-airplay', 'allow');
      entry.unblocked = true;
    } catch (e) {}
  }
  function reblock(entry) {
    const saved = entry.saved;
    entry.saved = null;
    entry.unblocked = false;
    if (!saved) return;
    const el = entry.el;
    try {
      if (saved.deny) el.setAttribute('x-webkit-airplay', 'deny');
      if (saved.legacy) el.setAttribute('x-webkit-wirelessvideoplaybackdisabled', '');
      if (saved.drp) { if ('disableRemotePlayback' in el) el.disableRemotePlayback = true; else el.setAttribute('disableremoteplayback', ''); }
    } catch (e) {}
  }
  function syncUnblock(entry) {
    const direct = canUnblock(entry);
    if (!direct) entry.forced = false;
    if (direct && (settings.autoUnblock || entry.forced)) unblock(entry);
    else if (entry.unblocked && !isWireless(entry.el)) reblock(entry);
  }

  // ------------------------------------------------------------ visibility
  let io = null;
  function observeVisibility(entry) {
    if (!io) {
      try {
        io = new IntersectionObserver((recs) => {
          for (const r of recs) { const en = entries.get(r.target); if (en) en.visible = r.isIntersecting; }
          updateOverlay();
        }, { threshold: 0 });
      } catch (e) {}
    }
    if (io) { try { io.observe(entry.el); return; } catch (e) {} }
    entry.visible = true;
  }

  // -------------------------------------------------------------------- UI
  const svg = (inner) => '<svg viewBox="0 0 24 24" aria-hidden="true">' + inner + '</svg>';
  const ICON = {
    airplay: svg('<path d="M5 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-1"/><polygon points="12 15 17 21 7 21 12 15" fill="currentColor" stroke="none"/>'),
    play: svg('<polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none"/>'),
    pause: svg('<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>'),
    back: svg('<path d="M3 12a9 9 0 1 0 3-6.7"/><polyline points="3 4 3 9 8 9"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">10</text>'),
    fwd: svg('<path d="M21 12a9 9 0 1 1-3-6.7"/><polyline points="21 4 21 9 16 9"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">10</text>'),
    restart: svg('<polyline points="23 4 23 10 17 10"/><path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10"/>'),
    close: svg('<line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/>'),
    chevron: svg('<polyline points="6 9 12 15 18 9"/>'),
    open: svg('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>'),
    copy: svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  };
  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    button { font: inherit; margin: 0; -webkit-appearance: none; appearance: none; }
    svg { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; display: block; }
    [hidden] { display: none !important; }
    .apa-probe { position: fixed; left: -9px; top: -9px; width: 1px; height: 1px; visibility: hidden; pointer-events: none; }
    .apa-font { font: 14px/1.35 -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, sans-serif; color: #f5f5f7;
      -webkit-font-smoothing: antialiased; letter-spacing: 0; text-align: left; -webkit-text-size-adjust: 100%; }

    /* badge */
    .apa-badge { position: fixed; left: 0; top: 0; pointer-events: auto; display: inline-flex; align-items: center; gap: 6px;
      height: 32px; padding: 0 12px 0 9px; border-radius: 16px; border: 0; background: rgba(10, 132, 255, .95); color: #fff;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 2px 10px rgba(0,0,0,.35); cursor: pointer; will-change: transform; touch-action: manipulation;
      -webkit-tap-highlight-color: transparent; white-space: nowrap; }
    .apa-badge svg { width: 17px; height: 17px; }
    .apa-badge.compact { padding: 0 8px; }
    .apa-badge.compact span { display: none; }
    .apa-badge.on { background: rgba(48, 209, 88, .96); }
    .apa-badge.pulse { animation: apa-pulse .9s ease-in-out 3; }
    @keyframes apa-pulse { 0%, 100% { filter: brightness(1); } 50% { filter: brightness(1.55); } }

    /* shared */
    .apa-surface { background: #1c1c1e; border: 1px solid rgba(255,255,255,.12); box-shadow: 0 14px 44px rgba(0,0,0,.5); }
    .apa-icon-btn { border: 0; background: rgba(255,255,255,.1); color: #fff; width: 32px; height: 32px; border-radius: 16px; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; flex: none; touch-action: manipulation; padding: 0;
      -webkit-tap-highlight-color: transparent; }
    .apa-icon-btn svg { width: 16px; height: 16px; }
    .apa-icon-btn:active { background: rgba(255,255,255,.22); }
    .apa-dot { width: 8px; height: 8px; border-radius: 4px; background: #8e8e93; flex: none; display: inline-block; }
    .apa-dot.ok { background: #30d158; }
    .apa-dot.warn { background: #ff9f0a; }
    .apa-dot.err { background: #ff453a; }

    /* panel */
    .apa-panel { position: fixed; left: 0; top: 0; pointer-events: auto; width: min(380px, calc(100vw - 12px));
      max-height: min(560px, calc(100vh - 12px)); overflow: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain;
      border-radius: 16px; padding: 12px; }
    .apa-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
    .apa-head > svg { width: 20px; height: 20px; color: #0a84ff; }
    .apa-head b { font-size: 15px; font-weight: 600; }
    .apa-avail { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-left: auto; color: #aeaeb2; font-size: 12px; min-width: 0; }
    .apa-avail span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .apa-primary { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 44px; padding: 8px 12px; border: 0;
      border-radius: 12px; background: #0a84ff; color: #fff; font-weight: 600; font-size: 15px; cursor: pointer; touch-action: manipulation;
      -webkit-tap-highlight-color: transparent; }
    .apa-primary svg { width: 18px; height: 18px; }
    .apa-primary.danger { background: #ff453a; }
    .apa-primary.ghost { background: rgba(255,255,255,.12); }
    .apa-primary:active { filter: brightness(1.15); }
    .apa-sub { color: #aeaeb2; font-size: 12px; margin: 7px 2px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .apa-note { color: #aeaeb2; font-size: 12px; margin: 8px 2px 0; }
    .apa-card { background: rgba(255,255,255,.06); border-radius: 12px; padding: 10px 12px; margin-bottom: 8px; }
    .apa-card .apa-note { margin: 6px 0 0; }
    .apa-card-line { display: flex; align-items: center; gap: 8px; font-weight: 600; }
    .apa-stack { display: flex; gap: 8px; }
    .apa-stack > * { flex: 1; }
    .apa-label { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #8e8e93; margin: 12px 2px 6px; }
    .apa-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .apa-chip { border: 1px solid rgba(255,255,255,.16); background: transparent; color: #f5f5f7; padding: 7px 11px; border-radius: 10px;
      font-size: 13px; font-weight: 500; cursor: pointer; touch-action: manipulation; }
    .apa-chip.sel { background: rgba(10,132,255,.24); border-color: #0a84ff; color: #fff; }
    .apa-disclosure { display: flex; align-items: center; gap: 6px; width: 100%; border: 0; background: transparent; color: #aeaeb2; padding: 10px 2px 6px;
      font-size: 12px; cursor: pointer; text-align: left; }
    .apa-disclosure svg { width: 14px; height: 14px; transition: transform .15s; transform: rotate(-90deg); }
    .apa-disclosure.open svg { transform: none; }
    .apa-row { display: flex; align-items: center; gap: 6px; padding: 7px 8px; border-radius: 10px; background: rgba(255,255,255,.06); margin-bottom: 5px; }
    .apa-row.dim { opacity: .5; }
    .apa-row.best { box-shadow: inset 0 0 0 1px #0a84ff; }
    .apa-row-main { flex: 1; min-width: 0; }
    .apa-kind { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
    .apa-url { font-size: 11px; color: #aeaeb2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .apa-tag { font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 4px; background: rgba(255,255,255,.14); color: #e5e5ea; }
    .apa-tag.res { background: rgba(10,132,255,.2); color: #64b0ff; }
    .apa-tag.warn { background: rgba(255,159,10,.2); color: #ff9f0a; }
    .apa-row .apa-icon-btn { border-radius: 9px; }
    .apa-row .apa-icon-btn.go { background: #0a84ff; }
    .apa-foot { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .apa-link { border: 0; background: rgba(255,255,255,.08); color: #e5e5ea; padding: 8px 10px; border-radius: 9px; cursor: pointer; font-size: 12px; touch-action: manipulation; }

    /* remote */
    .apa-remote { position: fixed; left: 0; top: 0; pointer-events: auto; width: min(430px, calc(100vw - 12px)); border-radius: 16px; padding: 8px; }
    .apa-r-row { display: flex; align-items: center; gap: 8px; }
    .apa-r-thumb { width: 64px; height: 36px; border-radius: 7px; overflow: hidden; background: #000; flex: none; }
    .apa-r-thumb video { display: block; width: 100%; height: 100%; object-fit: cover; background: #000; pointer-events: none; }
    .apa-r-info { flex: 1; min-width: 0; }
    .apa-r-status { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; }
    .apa-r-status span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .apa-r-sub { font-size: 11px; color: #aeaeb2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; }
    .apa-r-stop { border: 0; background: rgba(255,69,58,.22); color: #ff6961; height: 32px; padding: 0 12px; border-radius: 16px; font-size: 13px; font-weight: 600;
      cursor: pointer; flex: none; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
    .apa-r-ctl { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
    .apa-r-ctl .apa-icon-btn.main { width: 38px; height: 38px; border-radius: 19px; background: #0a84ff; }
    .apa-r-ctl .apa-icon-btn.main svg { width: 18px; height: 18px; }
    .apa-r-ctl .apa-icon-btn.seek svg { width: 20px; height: 20px; stroke-width: 1.8; }
    .apa-r-time { font-size: 11px; color: #aeaeb2; font-variant-numeric: tabular-nums; flex: none; min-width: 30px; text-align: center; }
    .apa-r-live { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 4px; background: #ff453a; color: #fff; }
    .apa-r-ctl input[type=range] { flex: 1; min-width: 40px; height: 22px; margin: 0; accent-color: #0a84ff; }
    .apa-r-spacer { flex: 1; }
    .apa-remote.collapsed .apa-r-ctl, .apa-remote[data-state="arming"] .apa-r-ctl, .apa-remote[data-state="native"] .apa-r-ctl { display: none; }
    .apa-remote.collapsed .apa-r-sub { display: none; }
    .apa-remote[data-status="remoteFailed"] .apa-r-row { align-items: flex-start; }
    .apa-remote[data-status="remoteFailed"] .apa-r-sub { white-space: normal; color: #ffb4ae; margin-top: 3px; }
    .apa-remote[data-status="remoteFailed"] .apa-r-status span { white-space: normal; }
    .apa-remote.collapsed [data-act="collapse"] svg { transform: rotate(180deg); }

    .apa-toast { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); background: rgba(28,28,30,.96); color: #fff;
      padding: 9px 13px; border-radius: 10px; font: 13px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; pointer-events: none;
      max-width: calc(100vw - 24px); text-align: center; box-shadow: 0 4px 16px rgba(0,0,0,.4); }
    @media (prefers-reduced-motion: reduce) { .apa-badge.pulse { animation: none; } }
  `;

  function ensureUI() {
    if (ui && ui.host.isConnected) return ui;
    if (ui) { try { (document.documentElement || document.body).appendChild(ui.host); } catch (e) {} return ui; }
    const parent = document.documentElement;
    if (!parent) return null;
    const host = document.createElement('airplay-any-host');
    const root = host.attachShadow({ mode: 'open' });
    const probe = document.createElement('i');
    probe.className = 'apa-probe';
    const badges = document.createElement('div');
    const remotes = document.createElement('div');
    const panels = document.createElement('div');
    root.append(probe, badges, remotes, panels);
    parent.appendChild(host);
    // A constructed stylesheet is immune to the page's CSP. If the engine does not apply it to this
    // shadow root, fall back to a <style> element.
    const applied = () => { try { return getComputedStyle(probe).position === 'fixed'; } catch (e) { return false; } };
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {}
    if (!applied()) {
      try { root.adoptedStyleSheets = []; } catch (e) {}
      const st = document.createElement('style');
      st.textContent = CSS;
      root.insertBefore(st, probe);
    }
    ui = { host, root, badges, remotes, panels };
    return ui;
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
  const tap = (fn) => (e) => { e.preventDefault(); e.stopPropagation(); fn(e); };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function fmtTime(s) {
    if (!isFinite(s) || s < 0) return '–:––';
    s = Math.floor(s);
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return (hh ? hh + ':' + String(mm).padStart(2, '0') : String(mm)) + ':' + String(ss).padStart(2, '0');
  }

  // ---- badges ----
  const sessionFor = (entry) => !!(px && px.state !== 'idle' && px.original === entry.el);
  const onTv = (entry) => entry.wireless || (sessionFor(entry) && px.state === 'connected');
  function shouldShowBadge(entry) {
    if (!settings.showBadges || hiddenHere) return false;
    const el = entry.el;
    if (!el.isConnected || !entry.visible) return false;
    const r = el.getBoundingClientRect();
    entry.rect = r;
    if (r.width < MIN_BADGE_W || r.height < MIN_BADGE_H) return false;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) return false;
    } catch (e) {}
    return true;
  }
  function ensureBadge(entry) {
    if (entry.badge) return entry.badge;
    const u = ensureUI();
    if (!u) return null;
    const b = h('button', { class: 'apa-badge', type: 'button', title: t('badgeTitle'), 'aria-label': t('badgeTitle'), 'data-apa-id': entry.id, html: ICON.airplay });
    b.appendChild(h('span', null, 'AirPlay'));
    b.addEventListener('click', tap(() => togglePanel(entry)));
    u.badges.appendChild(b);
    entry.badge = b;
    return b;
  }
  function positionBadge(entry) {
    const r = entry.rect, b = entry.badge;
    const on = onTv(entry);
    const compact = r.width < 300;
    b.classList.toggle('compact', compact);
    b.classList.toggle('on', on);
    const label = b.lastChild;
    const text = on ? t('badgeOnTv') : 'AirPlay';
    if (label.textContent !== text) label.textContent = text;
    const bw = b.offsetWidth || (compact ? 34 : 96), bh = 32;
    let x = Math.min(r.right - bw - 10, innerWidth - bw - 6);
    let y = r.top + 10;
    if (y < 6) y = 6;
    if (y + bh > r.bottom - 4) y = Math.max(6, r.bottom - bh - 4);
    if (x < 6) x = 6;
    b.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }
  let overlayActive = false;
  function updateOverlay() {
    let visible = false;
    for (const entry of entries.values()) {
      if (shouldShowBadge(entry)) {
        const b = ensureBadge(entry);
        if (!b) continue;
        b.style.display = '';
        positionBadge(entry);
        visible = true;
      } else if (entry.badge) {
        entry.badge.style.display = 'none';
      }
    }
    overlayActive = visible || !!panel || !!(px && px.state !== 'idle');
    positionRemote();
    positionPanel();
  }
  let posRaf = 0;
  function requestReposition() {
    if (posRaf || !overlayActive) return;
    posRaf = requestAnimationFrame(() => { posRaf = 0; updateOverlay(); });
  }
  document.addEventListener('scroll', requestReposition, { capture: true, passive: true });
  window.addEventListener('resize', requestReposition, { passive: true });
  window.addEventListener('orientationchange', requestReposition, { passive: true });
  setInterval(() => {
    if (!overlayActive || document.visibilityState !== 'visible') return;
    // The route is also polled: a missed "wireless changed" event must not leave the session stuck.
    if (px && px.state !== 'idle') onProxyWirelessChange(); else updateOverlay();
  }, 700);

  // ---- fullscreen: move our host inside the fullscreen element so the UI stays reachable ----
  function onFsChange() {
    if (!ui) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const usable = fs && fs !== ui.host && !(fs instanceof HTMLVideoElement);
    const target = usable ? fs : document.documentElement;
    if (ui.host.parentNode !== target) { try { target.appendChild(ui.host); } catch (e) {} }
    setTimeout(updateOverlay, 50);
  }
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);

  // ---- toast ----
  let toastTimer = 0;
  function toast(text) {
    const u = ensureUI();
    if (!u) return;
    let el = u.root.querySelector('.apa-toast');
    if (!el) { el = h('div', { class: 'apa-toast' }); u.root.appendChild(el); }
    el.textContent = text;
    el.style.display = '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2200);
  }

  // ------------------------------------------------------------------ panel
  let panelSignature = '';
  let showAllStreams = false;
  function togglePanel(entry) { if (panel && panel.entry === entry) closePanel(); else openPanel(entry); }
  function openPanel(entry) {
    closePanel();
    const u = ensureUI();
    if (!u) return;
    showAllStreams = false;
    const el = buildPanel(entry);
    u.panels.appendChild(el);
    panel = { entry, el };
    updateOverlay();
    document.addEventListener('keydown', onPanelKey, true);
    setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
    requestProbes();
  }
  function closePanel() {
    if (!panel) return;
    panel.el.remove();
    panel = null;
    document.removeEventListener('keydown', onPanelKey, true);
    document.removeEventListener('pointerdown', onOutside, true);
  }
  function onPanelKey(e) { if (e.key === 'Escape') closePanel(); }
  function onOutside(e) {
    if (!panel || !ui) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.includes(panel.el) || (panel.entry.badge && path.includes(panel.entry.badge))) return;
    closePanel();
  }
  function signature(entry) {
    return [entry.directUrl, entry.availability, entry.wireless, airplayAvailable, settings.fixedQuality, showAllStreams,
      px ? px.state + '|' + px.url + '|' + remoteStatus().key : '',
      ...rankedStreams().map((c) => c.url + '|' + c.kind + '|' + (c.detail ? c.detail.maxHeight + ':' + c.detail.variants.length : ''))].join('\n');
  }
  function refreshPanel(onlyIfChanged) {
    if (!panel) return;
    if (onlyIfChanged && panelSignature === signature(panel.entry)) return;
    const scroll = panel.el.scrollTop;
    const fresh = buildPanel(panel.entry);
    panel.el.replaceWith(fresh);
    panel.el = fresh;
    fresh.scrollTop = scroll;
    positionPanel();
  }
  function positionPanel() {
    if (!panel) return;
    const p = panel.el;
    let r = panel.entry.rect;
    try { r = panel.entry.el.getBoundingClientRect(); } catch (e) {}
    if (!r) return;
    const pw = p.offsetWidth || 380, ph = p.offsetHeight || 300;
    const x = clamp(r.right - pw - 10, 6, Math.max(6, innerWidth - pw - 6));
    const y = clamp(r.top + 48, 6, Math.max(6, innerHeight - ph - 6));
    p.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }
  function availability(entry) {
    if (!hasPicker()) return { text: t('statusNoApi'), tone: '' };
    if (onTv(entry)) return { text: t('statusConnected'), tone: 'ok' };
    const a = entry.availability !== 'unknown' ? entry.availability : (airplayAvailable == null ? 'unknown' : (airplayAvailable ? 'available' : 'unavailable'));
    if (a === 'available') return { text: t('statusAvailable'), tone: 'ok' };
    if (a === 'unavailable') return { text: t('statusUnavailable'), tone: 'warn' };
    return { text: t('statusUnknown'), tone: '' };
  }
  function tagsFor(c) {
    const frag = document.createDocumentFragment();
    const res = S.formatResolution(c.detail);
    if (res) frag.append(h('span', { class: 'apa-tag res' }, t('upTo', res)));
    if (c.detail && c.detail.isLive) frag.append(h('span', { class: 'apa-tag' }, 'LIVE'));
    if (c.encrypted) frag.append(h('span', { class: 'apa-tag warn' }, 'AES'));
    return frag;
  }
  function buildPanel(entry) {
    panelSignature = signature(entry);
    const av = availability(entry);
    const pl = plan(entry);
    const active = sessionFor(entry);
    const root = h('div', { class: 'apa-panel apa-surface apa-font', role: 'dialog', 'aria-label': t('panelTitle'), 'data-apa-strategy': pl.strategy });
    const head = h('div', { class: 'apa-head', html: ICON.airplay });
    head.append(h('b', null, t('panelTitle')),
      h('div', { class: 'apa-avail' }, h('i', { class: 'apa-dot ' + av.tone }), h('span', null, av.text)),
      h('button', { class: 'apa-icon-btn', type: 'button', 'aria-label': t('remoteDismiss'), 'data-apa-action': 'close', html: ICON.close, onclick: tap(() => closePanel()) }));
    root.append(head);

    const devicesButton = (video) => {
      const b = h('button', { class: 'apa-primary ghost', type: 'button', 'data-apa-action': 'devices', html: ICON.airplay, onclick: tap(() => showPicker(video)) });
      b.append(h('span', null, t('remoteDevices')));
      return b;
    };
    if (active) {
      const st = remoteStatus();
      root.append(h('div', { class: 'apa-card' },
        h('div', { class: 'apa-card-line' }, h('i', { class: 'apa-dot ' + st.tone }), h('span', null, t(st.key))),
        h('div', { class: 'apa-note' }, t('panelActiveHint'))));
      root.append(h('div', { class: 'apa-stack' }, devicesButton(px.video),
        h('button', { class: 'apa-primary danger', type: 'button', 'data-apa-action': 'stop', onclick: tap(() => stopProxy({ resume: true })) }, t('remoteStopLong'))));
      if (pl.strategy === 'proxy') {
        // The page moved on (next episode) while the receiver still plays the earlier stream.
        const current = new Set([pl.cand.url].concat(S.qualityOptions(pl.cand).map((o) => o.url)));
        if (!current.has(px.url)) {
          const next = h('button', { class: 'apa-primary', type: 'button', 'data-apa-action': 'switch', html: ICON.airplay,
            onclick: tap(() => { const c = chooseStream(pl.cand); startProxy(c.url, entry, c); }) });
          next.append(h('span', null, t('actionSwitch')));
          root.append(h('div', { class: 'apa-note' }), next);
        }
      }
    } else if (entry.wireless) {
      root.append(devicesButton(entry.el));
    } else {
      const primary = h('button', { class: 'apa-primary', type: 'button', 'data-apa-primary': pl.strategy, html: ICON.airplay, onclick: tap(() => doPrimary(entry)) });
      primary.append(h('span', null, pl.strategy === 'element' ? t('actionAirPlayOriginal') : t('actionAirPlay')));
      root.append(primary);
      const sub = h('div', { class: 'apa-sub' });
      if (pl.strategy === 'element') sub.append(t(S.kindShortKey(pl.cand.kind)), ' · ', S.hostOf(pl.url));
      else if (pl.strategy === 'proxy') sub.append(chooseStream(pl.cand).label, ' · ', S.hostOf(pl.url));
      else if (entry.isStreamObject) sub.append(t('sourceMediaStream'));
      else if (entry.isBlob) sub.append(t('sourceDirectBlob'));
      if (sub.textContent) root.append(sub);
      if (pl.strategy === 'none' && !entry.isStreamObject) root.append(h('div', { class: 'apa-note' }, t('noStreams')), h('div', { class: 'apa-note' }, t('drmHint')));
    }

    // quality: the adaptive master vs one fixed variant
    const opts = pl.strategy === 'proxy' && !entry.wireless ? S.qualityOptions(pl.cand) : [];
    if (opts.length) {
      const current = active ? px.url : chooseStream(pl.cand).url;
      const auto = autoLabel(pl.cand);
      const chip = (id, label, url, o) => h('button', {
        class: 'apa-chip' + (current === url ? ' sel' : ''), type: 'button', 'data-apa-quality': id, title: url,
        onclick: tap(() => startProxy(url, entry, o)),
      }, label);
      const chips = h('div', { class: 'apa-chips' }, chip('auto', auto, pl.cand.url, { label: auto }));
      for (const o of opts) chips.append(chip(String(o.height), o.label, o.url, { label: o.label, fallbackUrl: pl.cand.url, fallbackLabel: auto }));
      root.append(h('div', { class: 'apa-label' }, t('qualityLabel')), chips, h('div', { class: 'apa-note' }, t('qualityHint')));
    }

    // every captured stream, collapsed by default
    const list = rankedStreams();
    if (list.length) {
      const toggle = h('button', { class: 'apa-disclosure' + (showAllStreams ? ' open' : ''), type: 'button', 'data-apa-action': 'streams', html: ICON.chevron,
        onclick: tap(() => { showAllStreams = !showAllStreams; refreshPanel(); }) });
      toggle.append(h('span', null, t('otherStreams', list.length)));
      root.append(toggle);
      if (showAllStreams) {
        const box = h('div', { class: 'apa-list' });
        for (const c of list.slice(0, 14)) {
          const row = h('div', { class: 'apa-row' + (c.playable ? '' : ' dim') + (pl.cand === c ? ' best' : ''), 'data-apa-url': c.url, 'data-apa-kind': c.kind });
          row.append(h('div', { class: 'apa-row-main' },
            h('div', { class: 'apa-kind' }, t(S.kindShortKey(c.kind)), tagsFor(c)),
            h('div', { class: 'apa-url', title: c.url }, S.shortName(c.url, 64))));
          if (c.playable) {
            row.append(h('button', { class: 'apa-icon-btn go', type: 'button', title: t('actionAirPlay'), 'aria-label': t('actionAirPlay'), 'data-apa-action': 'play-stream', html: ICON.airplay,
              onclick: tap(() => startProxy(c.url, entry, { label: autoLabel(c) })) }));
          }
          row.append(
            h('button', { class: 'apa-icon-btn', type: 'button', title: t('actionOpenTab'), 'aria-label': t('actionOpenTab'), html: ICON.open, onclick: tap(() => openInTab(c.url)) }),
            h('button', { class: 'apa-icon-btn', type: 'button', title: t('actionCopy'), 'aria-label': t('actionCopy'), html: ICON.copy, onclick: tap(() => copyText(c.url)) }));
          box.append(row);
        }
        root.append(box);
        if (!list.some((c) => c.playable)) root.append(h('div', { class: 'apa-note' }, t('drmHint')));
      }
    }

    const foot = h('div', { class: 'apa-foot' });
    if (HAS_NATIVE_FS && pl.strategy !== 'none' && !active) {
      foot.append(h('button', { class: 'apa-link', type: 'button', 'data-apa-action': 'native', onclick: tap(() => nativePlayer(entry)) }, t('actionFullscreen')));
    }
    foot.append(
      h('button', { class: 'apa-link', type: 'button', 'data-apa-action': 'log', onclick: tap(() => copyText(journalText())) }, t('actionCopyLog')),
      h('button', { class: 'apa-link', type: 'button', 'data-apa-action': 'rescan', onclick: tap(() => { rescan(); toast('…'); }) }, t('actionRescan')),
      h('button', { class: 'apa-link', type: 'button', 'data-apa-action': 'hide', onclick: tap(() => { hiddenHere = true; closePanel(); updateOverlay(); scheduleReport(); }) }, t('actionHide')));
    root.append(foot);
    return root;
  }

  // ------------------------------------------------------- remote (proxy)
  // One small <video> of our own holds the captured stream and is the element AirPlay routes.
  function ensureProxy() {
    const u = ensureUI();
    if (!u) return null;
    if (px && px.wrap.isConnected) return px;
    const video = document.createElement('video');
    video.__airplayAnyProxy = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('x-webkit-airplay', 'allow');
    video.preload = 'auto';
    const dot = h('i', { class: 'apa-dot' });
    const statusText = h('span');
    const sub = h('div', { class: 'apa-r-sub' });
    const btn = (act, icon, label, cls) => h('button', { class: 'apa-icon-btn' + (cls ? ' ' + cls : ''), type: 'button', 'data-act': act, title: label, 'aria-label': label, html: icon });
    const restart = btn('restart', ICON.restart, t('remoteRestart'));
    const devicesTop = btn('devices', ICON.airplay, t('remoteDevices'));
    const collapse = btn('collapse', ICON.chevron, t('remoteCollapse'));
    const stop = h('button', { class: 'apa-r-stop', type: 'button', 'data-act': 'stop', title: t('remoteStopLong') }, t('remoteStop'));
    const dismiss = btn('dismiss', ICON.close, t('remoteDismiss'));
    const toggle = btn('toggle', ICON.play, 'Play/Pause', 'main');
    const back = btn('back', ICON.back, '−10', 'seek');
    const fwd = btn('fwd', ICON.fwd, '+10', 'seek');
    const cur = h('span', { class: 'apa-r-time' }, '0:00');
    const dur = h('span', { class: 'apa-r-time' }, '–:––');
    const range = h('input', { type: 'range', min: '0', max: '1000', step: '1', value: '0', 'aria-label': 'Seek' });
    const live = h('span', { class: 'apa-r-live', hidden: true }, 'LIVE');
    const spacer = h('span', { class: 'apa-r-spacer', hidden: true });
    const devices = btn('devices', ICON.airplay, t('remoteDevices'));
    const wrap = h('div', { class: 'apa-remote apa-surface apa-font', 'data-apa-proxy': '1', 'data-state': 'idle' },
      h('div', { class: 'apa-r-row' },
        h('div', { class: 'apa-r-thumb' }, video),
        h('div', { class: 'apa-r-info' }, h('div', { class: 'apa-r-status' }, dot, statusText), sub),
        restart, devicesTop, collapse, stop, dismiss),
      h('div', { class: 'apa-r-ctl' }, toggle, back, fwd, cur, range, dur, live, spacer, devices));
    wrap.style.display = 'none';
    u.remotes.appendChild(wrap);
    const p = px = {
      wrap, video, els: { dot, statusText, sub, restart, collapse, stop, dismiss, devicesTop, toggle, cur, dur, range, live, spacer, back, fwd },
      state: 'idle', original: null, url: null, label: '', fallbackUrl: null, fallbackLabel: '',
      pendingSeek: null, needsTap: false, buffering: false, recovering: false, failed: false,
      armTimer: 0, watchdog: 0, ticks: 0, lastT: 0, lastAdvanceAt: 0, lostAt: 0, lastWireless: false,
      guard: null, guardCount: 0, mutedOriginal: false, scrubbing: false, collapsed: false, toggleIcon: 'play', why: null, liveSeen: false,
    };
    wrap.addEventListener('click', (e) => {
      const target = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (!target) return;
      e.preventDefault(); e.stopPropagation();
      switch (target.getAttribute('data-act')) {
        case 'stop': case 'dismiss': stopProxy({ resume: true }); break;
        case 'collapse': p.collapsed = !p.collapsed; renderRemote(); updateOverlay(); break;
        case 'devices': showPicker(video); break;
        case 'restart': restartStream(); break;
        case 'toggle': if (video.paused) tryPlay(); else { try { video.pause(); } catch (err) {} } break;
        case 'back': seekBy(-10); break;
        case 'fwd': seekBy(10); break;
      }
    });
    const endScrub = () => setTimeout(() => { p.scrubbing = false; }, 300);
    range.addEventListener('pointerdown', () => { p.scrubbing = true; });
    range.addEventListener('pointerup', endScrub);
    range.addEventListener('pointercancel', endScrub);
    range.addEventListener('input', () => { p.scrubbing = true; if (isFinite(video.duration)) cur.textContent = fmtTime(video.duration * range.value / 1000); });
    range.addEventListener('change', () => {
      if (isFinite(video.duration) && video.duration > 0) { try { video.currentTime = video.duration * range.value / 1000; } catch (e) {} }
      endScrub();
    });
    video.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => { airplayAvailable = e.availability === 'available'; refreshPanel(true); });
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onProxyWirelessChange);
    video.addEventListener('loadedmetadata', () => {
      if (p.pendingSeek != null && isFinite(video.duration) && p.pendingSeek > 0 && p.pendingSeek < video.duration - 2) {
        try { video.currentTime = p.pendingSeek; } catch (e) {}
      }
      p.pendingSeek = null;
      renderRemote();
    });
    video.addEventListener('error', () => {
      if (p.state === 'idle' || !video.error) return;
      log('remote', 'error code=' + video.error.code + ' ' + (video.error.message || '') + ' ' + snap(video));
      if (p.state === 'arming' && p.fallbackUrl && p.fallbackUrl !== p.url) {
        // The fixed variant did not open: use the adaptive playlist before any receiver is involved.
        const url = p.fallbackUrl;
        p.label = p.fallbackLabel || p.label; p.fallbackUrl = null;
        loadInto(url);
      } else {
        p.failed = true; p.recovering = false; // the session is left alone: the user decides (restart button)
        diagnose(video.error.code);
      }
      renderRemote();
    });
    video.addEventListener('playing', () => { p.needsTap = false; p.recovering = false; p.failed = false; renderRemote(); });
    for (const ev of ['play', 'pause', 'durationchange', 'timeupdate', 'seeked', 'ended']) video.addEventListener(ev, () => renderRemote());
    for (const ev of ['loadstart', 'loadedmetadata', 'waiting', 'stalled', 'playing', 'play', 'pause', 'seeking', 'ended', 'emptied', 'ratechange']) {
      video.addEventListener(ev, () => { if (p.state !== 'idle') log('remote', ev + ' ' + snap(video)); });
    }
    const onFsEnd = () => {
      if (p.state !== 'native') return;
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      if (fs === video || video.webkitDisplayingFullscreen) return;
      if (!isWireless(video)) stopProxy({ resume: true });
    };
    video.addEventListener('webkitendfullscreen', onFsEnd);
    document.addEventListener('fullscreenchange', onFsEnd);
    return p;
  }

  function remoteStatus() {
    const p = px;
    if (!p || p.state === 'idle') return { key: 'remoteArming', tone: '' };
    if (p.failed) return { key: 'remoteFailed', tone: 'err' };
    if (p.lostAt) return { key: 'remoteLost', tone: 'warn' };
    if (p.recovering) return { key: 'remoteRecovering', tone: 'warn' };
    if (p.state === 'arming') return { key: 'remoteArming', tone: '' };
    if (p.state === 'native') return { key: 'remoteNative', tone: '' };
    if (p.needsTap) return { key: 'remoteTapPlay', tone: 'warn' };
    if (p.buffering) return { key: 'remoteBuffering', tone: 'warn' };
    if (p.video.paused) return { key: 'remotePaused', tone: '' };
    return { key: 'remotePlaying', tone: 'ok' };
  }
  let lastRemoteKey = '';
  function renderRemote() {
    const p = px;
    if (!p) return;
    const v = p.video, e = p.els;
    const shown = p.state !== 'idle';
    p.wrap.style.display = shown ? '' : 'none';
    p.wrap.setAttribute('data-state', p.state);
    const st = remoteStatus();
    const key = p.state + '|' + st.key + '|' + p.url + '|' + p.collapsed + '|' + (p.why ? p.why.http : '');
    if (shown) {
      p.wrap.setAttribute('data-status', st.key);
      p.wrap.classList.toggle('collapsed', p.collapsed);
      e.dot.className = 'apa-dot ' + st.tone;
      const text = t(st.key);
      if (e.statusText.textContent !== text) e.statusText.textContent = text;
      const subText = (p.failed && failureText()) || [p.label, S.hostOf(p.url)].filter(Boolean).join(' · ');
      if (e.sub.textContent !== subText) e.sub.textContent = subText;
      const connected = p.state === 'connected';
      e.stop.hidden = !connected;
      e.dismiss.hidden = connected;
      e.collapse.hidden = !connected;
      e.devicesTop.hidden = p.state !== 'arming';
      e.restart.hidden = !(p.failed || p.buffering || (connected && p.recovering));
      const icon = v.paused ? 'play' : 'pause';
      if (p.toggleIcon !== icon) { p.toggleIcon = icon; e.toggle.innerHTML = ICON[icon]; }
      const d = v.duration;
      const seekable = isFinite(d) && d > 0;
      e.range.hidden = e.cur.hidden = e.dur.hidden = e.back.hidden = e.fwd.hidden = !seekable;
      // An unknown duration alone is not "live": while a receiver takes over, Safari reports none at all.
      e.live.hidden = seekable || !p.liveSeen;
      e.spacer.hidden = seekable;
      if (seekable && !p.scrubbing) {
        e.cur.textContent = fmtTime(v.currentTime);
        e.dur.textContent = fmtTime(d);
        e.range.value = String(Math.round((v.currentTime / d) * 1000));
      }
    }
    if (key !== lastRemoteKey) {
      lastRemoteKey = key;
      refreshPanel(true);
      scheduleReport();
      updateOverlay();
    }
  }
  function positionRemote() {
    const p = px;
    if (!p || p.state === 'idle') return;
    const w = p.wrap.offsetWidth || 360, hh = p.wrap.offsetHeight || 60;
    let r = null;
    const o = p.original;
    if (o && o.isConnected) { try { r = o.getBoundingClientRect(); } catch (e) {} }
    let x, y;
    // Sit on the lower edge of the page player (it is paused anyway); stay on screen when it scrolls away.
    if (r && r.width > 0 && r.height > 0) { x = r.left + (r.width - w) / 2; y = r.bottom - hh - 8; }
    else { x = (innerWidth - w) / 2; y = innerHeight - hh - 8; }
    x = clamp(x, 6, Math.max(6, innerWidth - w - 6));
    y = clamp(y, 6, Math.max(6, innerHeight - hh - 6));
    p.wrap.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }

  /**
   * After a playback error: what does the stream's server answer a client that, like an AirPlay
   * receiver, has neither the page's cookies nor its Referer? One request for the playlist and, for a
   * master, one for its first variant — enough to tell an expired or protected link from a stream the
   * device cannot decode.
   */
  function diagnose(code) {
    const p = px, url = p.url;
    const why = p.why = { code, http: null };
    const ask = (u) => Promise.resolve(B.runtime.sendMessage({ type: 'probe', url: u, fresh: true }));
    const done = (http, note) => {
      if (px !== p || p.why !== why) return;
      why.http = http;
      log('diagnose', 'error ' + code + ' → ' + (http ? 'HTTP ' + http : 'no answer') + (note ? ' ' + note : ''));
      renderRemote();
    };
    let first;
    try { first = ask(url); } catch (e) { return; }
    first.then((res) => {
      if (!res) return;
      if (!res.ok) return done(res.status || 0, 'playlist');
      const parsed = res.body ? S.parseM3U8(res.body, res.finalUrl || url) : null;
      const variant = parsed && parsed.isMaster ? parsed.variants.find((v) => v.url) : null;
      if (!variant) return done(res.status || 200, 'playlist');
      return ask(variant.url).then((r2) => {
        const media = r2 && r2.ok && r2.body ? S.parseM3U8(r2.body, variant.url) : null;
        const note = 'variant' + (media ? (media.isLive ? ' no-endlist(live)' : ' vod') + (media.hasKey ? ' encrypted' : '') : '');
        done(r2 && r2.ok ? 200 : ((r2 && r2.status) || 0), note);
      });
    }).catch(() => {});
  }
  function failureText() {
    const why = px.why;
    if (!why) return '';
    if (why.http == null) return t('remoteWhyCode', why.code);
    if (why.http >= 200 && why.http < 300) return t('remoteWhyPlayable', why.code);
    return why.http ? t('remoteWhyHttp', why.http) : t('remoteWhyNetwork');
  }
  function loadInto(url) {
    const p = px;
    p.url = url;
    p.why = null;
    p.liveSeen = false;
    ownLoads.add(S.dedupeKey(url));
    log('load', (p.label ? p.label + ' ' : '') + brief(url));
    try { p.video.src = url; p.video.load(); } catch (e) {}
  }
  function tryPlay() {
    const p = px;
    let pr;
    try { pr = p.video.play(); } catch (e) { p.needsTap = true; renderRemote(); return; }
    if (pr && pr.then) {
      pr.then(() => { p.needsTap = false; renderRemote(); }, (err) => {
        // NotAllowedError: the browser wants a tap. AbortError (a reload interrupted it) is not a refusal.
        log('remote', 'play() refused: ' + (err && err.name));
        if (err && err.name === 'NotAllowedError' && p.state === 'connected') { p.needsTap = true; renderRemote(); }
      });
    }
  }
  function seekBy(delta) {
    const v = px.video;
    if (!isFinite(v.duration)) return;
    try { v.currentTime = clamp(v.currentTime + delta, 0, Math.max(0, v.duration - 1)); } catch (e) {}
  }
  function seekProxyTo(time) {
    const p = px, v = p.video;
    if (!isFinite(time) || time <= 1) return;
    if (v.readyState >= 1 && isFinite(v.duration)) { if (time < v.duration - 2) { try { v.currentTime = time; } catch (e) {} } }
    else p.pendingSeek = time;
  }
  function originalPosition(o) {
    try {
      const ct = o.currentTime, d = o.duration;
      if (isFinite(ct) && isFinite(d) && d > 0 && ct > 1) return ct;
    } catch (e) {}
    return null;
  }

  /** Keep the page player silent while the receiver plays (some players try to resume on their own). */
  function holdOriginal() {
    const p = px, o = p.original;
    if (!o || !o.isConnected || !settings.pauseOriginal) return;
    p.guardCount = 0;
    if (!p.guard) {
      p.guard = () => {
        if (px !== p || (p.state !== 'connected' && p.state !== 'native') || !settings.pauseOriginal) return;
        if (p.guardCount++ < 6) { try { o.pause(); } catch (e) {} }
        else if (!o.muted) { o.muted = true; p.mutedOriginal = true; } // a player that keeps restarting itself: silence it instead of fighting
      };
      o.addEventListener('play', p.guard);
    }
    try { o.pause(); } catch (e) {}
  }
  function releaseOriginal() {
    const p = px, o = p.original;
    if (o && p.guard) { try { o.removeEventListener('play', p.guard); } catch (e) {} }
    p.guard = null;
    if (o && p.mutedOriginal) { try { o.muted = false; } catch (e) {} }
    p.mutedOriginal = false;
  }

  function startProxy(url, entry, opts) {
    opts = opts || {};
    const p = ensureProxy();
    if (!p) return { strategy: 'none' };
    const original = entry ? entry.el : null;
    const v = p.video;
    const same = p.state !== 'idle' && p.original === original && !opts.native;
    if (same && p.url === url && !p.failed) {
      // Same stream already armed/playing: the user just wants the device list again.
      if (p.state !== 'native') showPicker(v);
      closePanel();
      return { strategy: 'proxy', url };
    }
    if (same && (p.state === 'connected' || p.state === 'arming')) {
      // Switch quality/stream inside the running session.
      // The user picked something to watch, so a connected session plays it right away.
      const pos = v.currentTime;
      Object.assign(p, { label: opts.label || '', fallbackUrl: opts.fallbackUrl || null, fallbackLabel: opts.fallbackLabel || '', failed: false, recovering: false, buffering: false, needsTap: false });
      if (isFinite(pos) && pos > 1) p.pendingSeek = pos;
      loadInto(url);
      if (p.state === 'connected') { p.lastAdvanceAt = Date.now(); tryPlay(); }
      closePanel(); renderRemote();
      return { strategy: 'proxy', url };
    }
    if (p.state !== 'idle') stopProxy({ resume: false });
    Object.assign(p, {
      original, state: opts.native ? 'native' : 'arming', label: opts.label || '', fallbackUrl: opts.fallbackUrl || null, fallbackLabel: opts.fallbackLabel || '',
      pendingSeek: null, needsTap: false, buffering: false, recovering: false, failed: false, collapsed: false, lostAt: 0, lastWireless: false,
    });
    log('session', (opts.native ? 'native ' : 'arming ') + (original ? 'page-player ' + snap(original) : 'no page player'));
    loadInto(url);
    if (opts.native) {
      const pos = original ? originalPosition(original) : null;
      if (pos != null) p.pendingSeek = pos;
      holdOriginal();
      tryPlay();
    } else {
      // Inside the user's tap: lift the browser's autoplay restrictions for this element without
      // producing sound, so play() works later when the receiver connects.
      try { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); v.pause(); } catch (e) {}
      showPicker(v);
      clearTimeout(p.armTimer);
      p.armTimer = setTimeout(() => { if (px === p && p.state === 'arming') stopProxy({ resume: false }); }, ARM_TIMEOUT_MS);
      if (isWireless(v)) connect(); // the system route was already active
    }
    closePanel();
    renderRemote();
    scheduleReport();
    return { strategy: 'proxy', url };
  }

  /** Called on the element's event and polled while the page is visible (events can be missed). */
  function onProxyWirelessChange() {
    const p = px;
    if (!p || p.state === 'idle') return;
    const v = p.video, w = isWireless(v);
    if (w !== p.lastWireless) { p.lastWireless = w; log('route', (w ? 'wireless ' : 'local ') + snap(v)); }
    if (w) {
      if (p.lostAt) { p.lostAt = 0; renderRemote(); }
      if (p.state !== 'connected') connect();
    } else if (p.state === 'connected') {
      // AirPlay switched off from the system UI, or only a blink of the flag? Nothing is touched until
      // the loss has lasted: ending a live session by mistake is worse than a few seconds of waiting.
      const now = Date.now();
      if (!p.lostAt) { p.lostAt = now; renderRemote(); }
      else if (now - p.lostAt >= DROP_GRACE_MS) {
        log('session', 'ended: route lost for ' + (now - p.lostAt) + ' ms');
        stopProxy({ resume: true });
        toast(t('remoteEnded'));
        return;
      }
    }
    updateOverlay();
  }
  function connect() {
    const p = px, v = p.video, from = p.state;
    p.state = 'connected';
    clearTimeout(p.armTimer);
    const o = p.original;
    let pos = null;
    if (from === 'arming' && o && o.isConnected) {
      pos = originalPosition(o);
      if (pos != null) seekProxyTo(pos);
    }
    log('session', 'connected' + (pos != null ? ' start at ' + pos.toFixed(1) : '') + ' ' + snap(v));
    holdOriginal();
    p.lastT = v.currentTime; p.lastAdvanceAt = Date.now(); p.buffering = false; p.lostAt = 0; p.ticks = 0;
    tryPlay();
    clearInterval(p.watchdog);
    p.watchdog = setInterval(watch, 3000);
    renderRemote();
    scheduleReport();
  }
  /** Observes only: shows "buffering" when playback stops advancing. It never reloads or ends anything. */
  function watch() {
    const p = px;
    if (!p || p.state !== 'connected') return;
    const v = p.video, now = Date.now(), tNow = v.currentTime;
    if (++p.ticks % 10 === 0) log('sample', snap(v));
    if (v.paused || v.ended || v.seeking || tNow !== p.lastT) {
      if (!v.paused && tNow > p.lastT && v.duration === Infinity && !p.liveSeen) { p.liveSeen = true; renderRemote(); }
      p.lastT = tNow; p.lastAdvanceAt = now;
      if (p.buffering || p.recovering) { p.buffering = false; p.recovering = false; log('remote', 'advancing again ' + snap(v)); renderRemote(); }
      return;
    }
    if (now - p.lastAdvanceAt >= STALL_NOTICE_MS && !p.buffering) { p.buffering = true; log('remote', 'not advancing ' + snap(v)); renderRemote(); }
  }
  /** The restart button: reload the stream at the current position (the adaptive playlist after an error). */
  function restartStream() {
    const p = px;
    if (!p || p.state === 'idle') return;
    const v = p.video;
    let url = p.url;
    if (p.failed && p.fallbackUrl && p.fallbackUrl !== url) { url = p.fallbackUrl; p.label = p.fallbackLabel || p.label; p.fallbackUrl = null; }
    const pos = v.currentTime;
    log('restart', 'by user ' + snap(v));
    p.recovering = true; p.failed = false; p.buffering = false; p.lastAdvanceAt = Date.now();
    if (isFinite(pos) && pos > 1) p.pendingSeek = pos;
    loadInto(url);
    if (p.state !== 'arming') tryPlay();
    renderRemote();
  }

  /**
   * End the session. With `resume`, the page player is moved to the position the receiver reached. It
   * is left paused: starting to play something is always the user's own action.
   */
  function stopProxy(opts) {
    const p = px;
    if (!p || p.state === 'idle') return;
    const v = p.video, o = p.original;
    const handOver = !!(opts && opts.resume) && (p.state === 'connected' || p.state === 'native');
    const pos = v.currentTime;
    log('session', 'stop from ' + p.state + ' ' + snap(v));
    clearTimeout(p.armTimer); clearInterval(p.watchdog);
    p.armTimer = p.watchdog = 0;
    p.lostAt = 0;
    releaseOriginal();
    p.state = 'idle';
    p.original = null;
    p.url = null;
    try { v.pause(); } catch (e) {}
    try { v.removeAttribute('src'); v.load(); } catch (e) {}
    if (sim) sim.wireless.delete(v); // a real element stops being wireless once its source is gone
    if (handOver && o && o.isConnected) {
      try {
        if (isFinite(pos) && pos > 1 && isFinite(o.duration) && pos < o.duration && Math.abs(o.currentTime - pos) > 2) o.currentTime = pos;
      } catch (e) {}
    }
    renderRemote();
    refreshPanel();
    updateOverlay();
    scheduleReport();
  }

  // --------------------------------------------------------------- actions
  function doPrimary(entry) {
    const pl = plan(entry);
    if (pl.strategy === 'element') return airplayElement(entry);
    if (pl.strategy === 'proxy') { const c = chooseStream(pl.cand); return startProxy(c.url, entry, c); }
    if (!panel || panel.entry !== entry) openPanel(entry);
    toast(t(entry.isStreamObject ? 'sourceMediaStream' : 'noStreams'));
    return { strategy: 'none' };
  }
  function airplayElement(entry) {
    // The page player has a direct source: it can AirPlay itself, driven by its own controls.
    entry.forced = true;
    unblock(entry);
    if (px && px.state !== 'idle') stopProxy({ resume: false });
    showPicker(entry.el);
    closePanel();
    return { strategy: 'element', url: entry.directUrl };
  }
  function enterNativeFullscreen(video) {
    debugEvent('native', { src: video.src || video.currentSrc || '' });
    const go = () => {
      if (typeof video.webkitEnterFullscreen === 'function') video.webkitEnterFullscreen();
      else if (typeof video.requestFullscreen === 'function') { const pr = video.requestFullscreen(); if (pr && pr.catch) pr.catch(() => {}); }
    };
    try { go(); } catch (e) {
      // iOS refuses until metadata is known; the tap already lifted the gesture requirement.
      video.addEventListener('loadedmetadata', () => { try { go(); } catch (err) { toast(String((err && err.message) || err)); } }, { once: true });
    }
  }
  function nativePlayer(entry) {
    const pl = plan(entry);
    if (pl.strategy === 'element') {
      entry.forced = true;
      unblock(entry);
      try { const pr = entry.el.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
      enterNativeFullscreen(entry.el);
    } else if (pl.strategy === 'proxy') {
      const c = chooseStream(pl.cand);
      startProxy(c.url, entry, Object.assign({ native: true }, c));
      if (px) enterNativeFullscreen(px.video);
    }
    closePanel();
  }
  function openInTab(url) {
    try { const w = window.open(url, '_blank'); if (w) { try { w.opener = null; } catch (e) {} return; } } catch (e) {}
    try { B.runtime.sendMessage({ type: 'openStream', url }); } catch (e) {}
  }
  function copyText(text) {
    const done = () => toast(t('copied'));
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, () => legacyCopy(text) && done()); return; }
    } catch (e) {}
    if (legacyCopy(text)) done();
  }
  function legacyCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      (document.body || document.documentElement).appendChild(ta);
      ta.select(); ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }
  function highlight(entry) {
    hiddenHere = false;
    try { entry.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }); } catch (e) {}
    setTimeout(() => {
      updateOverlay();
      if (entry.badge) { entry.badge.classList.remove('pulse'); void entry.badge.offsetWidth; entry.badge.classList.add('pulse'); }
      openPanel(entry);
    }, 350);
  }
  function rescan() {
    scan();
    drainPerf();
    postToHook({ type: 'harvest' });
    for (const e of entries.values()) refreshElementSource(e);
    requestProbes();
    scheduleReport();
  }

  // ------------------------------------------------------------ reporting
  let reportTimer = 0;
  let firstReport = true;
  function scheduleReport() {
    if (reportTimer) return;
    reportTimer = setTimeout(() => { reportTimer = 0; sendReport(); }, 400);
  }
  function pub(c) {
    return { url: c.url, kind: c.kind, playable: !!c.playable, score: c.score || 0, usedAt: c.usedAt || 0,
      resolution: S.formatResolution(c.detail), encrypted: !!c.encrypted, live: !!(c.detail && c.detail.isLive),
      guessed: !!c.guessed, isElementSource: !!c.isElementSource,
      qualities: S.qualityOptions(c).map((o) => ({ label: o.label, url: o.url })) };
  }
  function buildState() {
    const videos = [];
    for (const entry of entries.values()) {
      if (!entry.el.isConnected) continue;
      let r = { width: 0, height: 0 };
      try { r = entry.el.getBoundingClientRect(); } catch (e) {}
      const pl = plan(entry);
      videos.push({
        id: entry.id, width: Math.round(r.width), height: Math.round(r.height),
        directUrl: entry.directUrl, directKind: entry.directCand ? entry.directCand.kind : null,
        directPlayable: !!(entry.directCand && entry.directCand.playable), isBlob: entry.isBlob, isStreamObject: entry.isStreamObject,
        availability: entry.availability, wireless: onTv(entry), session: sessionFor(entry) ? px.state : null,
        paused: entry.el.paused, currentTime: entry.el.currentTime, duration: entry.el.duration,
        strategy: pl.strategy, best: pl.cand ? pub(pl.cand) : null, playableNow: pl.strategy !== 'none', unblocked: entry.unblocked,
      });
    }
    const active = !!(px && px.state !== 'idle');
    return {
      type: 'report', reset: firstReport,
      frame: { isTop: IS_TOP, url: location.href, title: IS_TOP ? document.title : '' },
      videos, streams: rankedStreams().slice(0, 40).map(pub),
      hookAlive, hasPicker: hasPicker(), hasNativeFullscreen: HAS_NATIVE_FS, isIOS: IS_IOS,
      proxyActive: active, proxyState: active ? px.state : null, proxyUrl: active ? px.url : null,
      proxyStatus: active ? remoteStatus().key : null,
      proxyFor: active && px.original && entries.get(px.original) ? entries.get(px.original).id : null, hiddenHere,
    };
  }
  function sendReport() {
    if (!B.runtime || !B.runtime.id) return;
    try {
      const p = B.runtime.sendMessage(buildState());
      if (p && p.catch) p.catch(() => {});
      firstReport = false;
    } catch (e) {}
  }

  try {
    B.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'ping': sendResponse({ ok: true, frame: location.href }); return;
        case 'getState': sendResponse(buildState()); return;
        case 'rescan': rescan(); setTimeout(() => sendResponse(buildState()), 250); return true;
        case 'airplay': {
          const entry = msg.videoId != null ? findEntry(msg.videoId) : null;
          if (!entry && !msg.url) { sendResponse({ ok: false, error: 'no-video' }); return; }
          const res = msg.url
            ? startProxy(msg.url, entry, { label: msg.label || '', fallbackUrl: msg.fallbackUrl || null, fallbackLabel: msg.fallbackLabel || '' })
            : doPrimary(entry);
          sendResponse(Object.assign({ ok: true }, res)); return;
        }
        case 'nativePlayer': { const entry = findEntry(msg.videoId); if (entry) nativePlayer(entry); sendResponse({ ok: !!entry }); return; }
        case 'highlight': { const entry = findEntry(msg.videoId); if (entry) highlight(entry); sendResponse({ ok: !!entry }); return; }
        case 'stop': stopProxy({ resume: true }); sendResponse({ ok: true }); return;
        case 'setHidden': hiddenHere = !!msg.hidden; updateOverlay(); scheduleReport(); sendResponse({ ok: true }); return;
      }
    });
  } catch (e) {}

  // ----------------------------------------------------------------- boot
  try {
    mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'SOURCE') { const en = n.parentElement && entries.get(n.parentElement); if (en) refreshElementSource(en); continue; }
            if (n.tagName === 'VIDEO' || n.tagName === 'IFRAME' || n.shadowRoot || (n.firstElementChild && n.querySelector('video'))) scheduleScan();
          }
          for (const n of m.removedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'SOURCE') { const en = entries.get(m.target); if (en) refreshElementSource(en); continue; }
            if (n.tagName === 'VIDEO' || (n.firstElementChild && n.querySelector('video'))) scheduleScan();
          }
        } else if (m.type === 'attributes' && m.target) {
          const target = m.target.tagName === 'SOURCE' ? m.target.parentElement : m.target;
          if (!target || target.tagName !== 'VIDEO' || isOurs(target)) continue;
          const en = entries.get(target);
          if (en) refreshElementSource(en); else scheduleScan();
        }
      }
    });
    mo.observe(document, MO_OPTS);
  } catch (e) {}
  for (const ev of ['loadstart', 'loadedmetadata', 'play', 'playing']) {
    document.addEventListener(ev, (e) => { const el = e.target; if (el instanceof HTMLVideoElement && !entries.has(el) && !isOurs(el)) register(el); }, true);
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleScan(100); });
  // Shadow roots attached after insertion produce no mutation we can see: a slow sweep finds them.
  setInterval(() => { if (document.visibilityState === 'visible') scheduleScan(0); }, 8000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => scheduleScan(0));
  else scheduleScan(0);
  window.addEventListener('load', () => { scheduleScan(500); setTimeout(drainPerf, 1500); });
  scheduleReport();
})();
