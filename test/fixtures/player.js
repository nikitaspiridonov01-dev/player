/* Test page behaviour: stands in for the players the extension meets in the wild. */
(async () => {
  document.addEventListener('airplay-any:picker', (e) => { (window.__pickerCalls = window.__pickerCalls || []).push(e.detail); });
  document.addEventListener('airplay-any:native', (e) => { (window.__nativeCalls = window.__nativeCalls || []).push(e.detail); });
  window.__sim = (detail) => document.dispatchEvent(new CustomEvent('airplay-any:sim', { detail }));

  // --- MSE player (what hls.js does on Safari: remote playback disabled, blob: source, HLS fetched by script) ---
  const mse = document.getElementById('mse');
  mse.muted = true;
  mse.disableRemotePlayback = true;
  mse.setAttribute('x-webkit-airplay', 'deny');
  const ms = new MediaSource();
  mse.src = URL.createObjectURL(ms);
  ms.addEventListener('sourceopen', async () => {
    try {
      const sb = ms.addSourceBuffer('video/webm; codecs="vp8"');
      const data = await fetch('/media/movie.webm').then((r) => r.arrayBuffer());
      sb.addEventListener('updateend', () => { try { ms.endOfStream(); } catch (e) {} window.__mseReady = true; }, { once: true });
      sb.appendBuffer(data);
    } catch (e) { window.__mseError = String(e); }
  }, { once: true });
  await fetch('/hls/master.m3u8').then((r) => r.text());
  await fetch('/hls/1080p/index.m3u8').then((r) => r.text());
  await fetch('/hls/1080p/seg0.ts').then((r) => r.arrayBuffer());
  // a progressive file the page touches without playing it in a <video>
  await fetch('/media/movie.mp4', { headers: { Range: 'bytes=0-99' } }).then((r) => r.arrayBuffer());
  // a playlist that only the Resource Timing API can see (no fetch/XHR): needs a lazy probe
  new Image().src = '/hls/other/plain.m3u8';
  mse.play().catch(() => {});

  // --- DASH player simulation via XHR (dash.js style) ---
  const dash = document.getElementById('dash');
  const ms2 = new MediaSource();
  dash.src = URL.createObjectURL(ms2);
  await new Promise((resolve) => { const x = new XMLHttpRequest(); x.open('GET', '/dash/manifest.mpd'); x.onloadend = resolve; x.send(); });

  // --- a video added later by the page ---
  setTimeout(() => {
    const v = document.createElement('video');
    v.id = 'late';
    v.src = '/media/late.mp4';
    v.setAttribute('controls', '');
    document.body.appendChild(v);
  }, 600);
  // --- a video inside an open shadow root, attached and filled later (web-component players) ---
  setTimeout(() => {
    const hostEl = document.createElement('x-player');
    hostEl.id = 'shadow-host';
    hostEl.style.cssText = 'display:block;width:640px;height:360px;margin:16px 0';
    document.body.appendChild(hostEl);
    setTimeout(() => {
      const root = hostEl.attachShadow({ mode: 'open' });
      const v = document.createElement('video');
      v.id = 'sv';
      v.src = '/media/shadow.mp4';
      v.style.cssText = 'width:640px;height:360px;background:#444;display:block';
      root.appendChild(v);
    }, 400);
  }, 800);
  // the page moves on to another video in the same document (next episode)
  window.__nextEpisode = () => fetch('/hls2/hls.m3u8').then((r) => r.text());
  window.__ready = true;
})();
