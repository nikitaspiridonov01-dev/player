/*
 * End-to-end check of the extension in Chromium (Playwright).
 *
 * Chromium has no AirPlay API, so the content script's AirPlay adapter runs in simulation
 * (settings.simulate, settable only through extension storage): the picker call is observable as the
 * `airplay-any:picker` DOM event and the test flips the "wireless" state with `airplay-any:sim`.
 * Everything else is real: MSE and progressive playback, seeking, the hook, Resource Timing, the UI.
 * The actual device picker and receiver are exercised on a real Safari (see README).
 */
import { createRequire } from 'node:module';
// Resolve playwright with CommonJS rules so a globally installed copy (NODE_PATH) works too.
const { chromium } = createRequire(import.meta.url)('playwright');
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const results = [];
function step(name, fn) {
  return (async () => {
    try { await fn(); results.push(['ok', name]); console.log('  ✓', name); }
    catch (e) { results.push(['fail', name, e]); console.log('  ✗', name, '\n    ', String((e && e.stack) || e).split('\n').slice(0, 5).join('\n     ')); }
  })();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 8000, interval = 100, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch (e) { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('timeout waiting for ' + label);
    await sleep(interval);
  }
}

const { server, origin, hits } = await startServer(0);
const userDir = await mkdtemp(path.join(os.tmpdir(), 'apa-'));
const context = await chromium.launchPersistentContext(userDir, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--autoplay-policy=no-user-gesture-required'],
  viewport: { width: 1100, height: 900 },
});
let sw = context.serviceWorkers()[0];
if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
const extId = new URL(sw.url()).host;
console.log('extension id', extId);
const setSettings = (patch) => sw.evaluate(async (patch) => {
  const cur = (await chrome.storage.local.get('settings')).settings || {};
  await chrome.storage.local.set({ settings: Object.assign({}, cur, patch) });
}, patch);
await setSettings({ simulate: true });

const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
await page.goto(origin + '/index.html');
const loadedAt = Date.now();
await page.waitForFunction(() => window.__ready === true && window.__mseReady === true);

const host = page.locator('airplay-any-host');
const remote = host.locator('.apa-remote');
const panel = host.locator('.apa-panel');
const U = (p) => origin + p;
const inPage = (fn, arg) => page.evaluate(fn, arg);
const video = (id) => ({
  paused: () => inPage((id) => document.getElementById(id).paused, id),
  time: () => inPage((id) => document.getElementById(id).currentTime, id),
});
const remoteState = () => remote.evaluate((el) => (el.style.display === 'none' ? 'hidden' : el.getAttribute('data-state'))).catch(() => 'absent');
const remoteStatus = () => remote.getAttribute('data-status');
const remoteVideo = (fn) => remote.locator('video').evaluate(fn);
const pickerCalls = () => inPage(() => (window.__pickerCalls || []).map((c) => c.src));
const sim = (detail) => inPage((d) => window.__sim(d), detail);

// Badges only exist for videos that are on screen (IntersectionObserver), so scroll the video into view first.
const badgeFor = async (id) => {
  await inPage((id) => { const v = document.getElementById(id); if (v) v.scrollIntoView({ block: 'center' }); }, id);
  await sleep(250);
  return inPage((id) => {
    const v = document.getElementById(id);
    const host = document.querySelector('airplay-any-host');
    if (!v || !host) return null;
    const r = v.getBoundingClientRect();
    for (const b of host.shadowRoot.querySelectorAll('.apa-badge')) {
      if (b.style.display === 'none') continue;
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(b.style.transform || '');
      if (m && +m[1] >= r.left && +m[1] <= r.right && +m[2] >= r.top && +m[2] <= r.bottom) return b.getAttribute('data-apa-id');
    }
    return null;
  }, id);
};
const openPanelFor = async (id) => {
  if (await panel.count()) { await page.keyboard.press('Escape'); await waitFor(async () => (await panel.count()) === 0, { label: 'panel closed' }); }
  const badgeId = await waitFor(() => badgeFor(id), { label: 'badge for ' + id });
  await host.locator(`.apa-badge[data-apa-id="${badgeId}"]`).click();
  await panel.waitFor({ timeout: 5000 });
};
const openStreams = async () => {
  if (!(await panel.locator('.apa-row').count())) await panel.locator('[data-apa-action="streams"]').click();
  await panel.locator('.apa-row').first().waitFor();
};
let tabId = null;
const frameState = () => sw.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { type: 'getState' }, { frameId: 0 }), tabId);

await step('badges appear for the big videos and the late one; none for the tiny one', async () => {
  await waitFor(() => host.count(), { label: 'host' });
  await waitFor(async () => (await badgeFor('native')) && (await badgeFor('mse')) && (await badgeFor('dash')), { label: 'badges' });
  await waitFor(() => badgeFor('late'), { label: 'late badge' });
  assert.equal(await badgeFor('tiny'), null, 'tiny video must not get a badge');
});

await step('AirPlay is unblocked on the direct-source player only; the MSE player is left exactly as the page set it', async () => {
  await waitFor(() => inPage(() => { const v = document.getElementById('native'); return !v.hasAttribute('disableremoteplayback') && v.getAttribute('x-webkit-airplay') === 'allow' && v.disableRemotePlayback === false; }), { label: 'native unblocked' });
  await sleep(600);
  const mse = await inPage(() => { const v = document.getElementById('mse'); return { drp: v.disableRemotePlayback, attr: v.hasAttribute('disableremoteplayback'), wk: v.getAttribute('x-webkit-airplay') }; });
  assert.deepEqual(mse, { drp: true, attr: true, wk: 'deny' }, 'remote playback must stay disabled on an MSE element');
  assert.equal(await inPage(() => document.getElementById('late').getAttribute('x-webkit-airplay')), null, 'unrestricted players are not modified');
});

await step('streams are captured without any extra request; master playlist parsed (1080p) and ranked first', async () => {
  tabId = await sw.evaluate(async () => { const tabs = await chrome.tabs.query({}); const t = tabs.find((x) => x.url && x.url.includes('/index.html')); return t ? t.id : null; });
  assert.ok(tabId != null, 'tab id');
  const rep = await waitFor(async () => {
    const r = await frameState();
    if (!r || !r.hookAlive) return null;
    const master = r.streams.find((s) => s.url === U('/hls/master.m3u8'));
    return master && master.kind === 'hls-master' && master.resolution === '1080p' ? r : null;
  }, { label: 'state with parsed master', timeout: 10000 });
  assert.equal(rep.streams[0].url, U('/hls/master.m3u8'), 'master ranks first');
  const byPath = Object.fromEntries(rep.streams.map((s) => [s.url.replace(origin, ''), s]));
  assert.deepEqual(byPath['/hls/master.m3u8'].qualities.map((q) => q.label), ['1080p', '720p']);
  assert.equal(byPath['/hls/1080p/index.m3u8'].kind, 'hls-media');
  assert.equal(byPath['/dash/manifest.mpd'].kind, 'dash');
  assert.equal(byPath['/hls/1080p/seg0.ts'].kind, 'segment');
  assert.equal(byPath['/media/movie.mp4'].kind, 'mp4');
  assert.equal(byPath['/hls/other/plain.m3u8'].resolution, '', 'a playlist seen only by Resource Timing is not read yet');
  const mse = rep.videos.find((v) => v.isBlob && v.best && v.best.url === U('/hls/master.m3u8'));
  assert.ok(mse && mse.strategy === 'proxy' && mse.unblocked === false, 'blob video plans the remote and is not unblocked');
  const native = rep.videos.find((v) => v.directUrl === U('/media/clip.mp4'));
  assert.ok(native.strategy === 'element' && native.unblocked === true);
  await sleep(700);
  assert.equal(hits['/hls/master.m3u8'], 1, 'master fetched by the page only');
  assert.equal(hits['/hls/other/plain.m3u8'], 1, 'no background probe before the user opens the panel');
});

await step('panel for the MSE video: remote strategy, quality chips, lazy probe on open, collapsed stream list', async () => {
  await openPanelFor('mse');
  assert.equal(await panel.locator('.apa-primary').getAttribute('data-apa-primary'), 'proxy');
  assert.deepEqual(await panel.locator('.apa-chip').evaluateAll((els) => els.map((e) => e.getAttribute('data-apa-quality'))), ['auto', '1080', '720']);
  assert.ok((await panel.locator('.apa-chip.sel').getAttribute('data-apa-quality')) === 'auto', 'adaptive is the default');
  assert.equal(await panel.locator('.apa-row').count(), 0, 'stream list starts collapsed');
  await openStreams();
  const first = panel.locator('.apa-row').first();
  assert.equal(await first.getAttribute('data-apa-kind'), 'hls-master');
  assert.ok((await first.getAttribute('class')).includes('best'));
  assert.ok((await panel.locator('.apa-row[data-apa-kind="dash"]').getAttribute('class')).includes('dim'));
  await waitFor(() => hits['/hls/other/plain.m3u8'] === 2, { label: 'lazy probe of the unknown playlist' });
  await waitFor(async () => (await panel.locator(`.apa-row[data-apa-url="${U('/hls/other/plain.m3u8')}"] .apa-tag.res`).count()) === 1, { label: 'probed playlist shows its resolution' });
  const box = await panel.boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1100 && box.y + box.height <= 900, 'panel stays inside the viewport');
});

await step('arming: the remote appears, the picker is requested, and the page player keeps playing untouched', async () => {
  assert.equal(await video('mse').paused(), false, 'fixture player is playing');
  await panel.locator('.apa-primary').click();
  await waitFor(async () => (await remoteState()) === 'arming', { label: 'remote arming' });
  assert.equal(await panel.count(), 0, 'panel closes so it never overlaps the remote');
  assert.equal(await remoteVideo((v) => v.getAttribute('src')), U('/hls/master.m3u8'));
  assert.ok((await pickerCalls()).includes(U('/hls/master.m3u8')), 'picker requested for the remote');
  assert.equal(await remoteVideo((v) => v.paused), true, 'the remote itself never plays locally');
  const t0 = await video('mse').time();
  await sleep(600);
  assert.equal(await video('mse').paused(), false, 'page player is not paused before a device is chosen');
  assert.ok((await video('mse').time()) > t0, 'page player keeps advancing');
  assert.equal(await remote.locator('.apa-r-ctl').isVisible(), false, 'no transport controls until connected');
});

await step('connected: the page player is paused and kept paused', async () => {
  await sim({ target: 'proxy', wireless: true });
  await waitFor(async () => (await remoteState()) === 'connected', { label: 'connected' });
  await waitFor(() => video('mse').paused(), { label: 'page player paused' });
  await inPage(() => document.getElementById('mse').play().catch(() => {}));
  await waitFor(() => video('mse').paused(), { label: 'page player paused again by the guard' });
  assert.equal(await remote.locator('[data-act="stop"]').isVisible(), true, 'Stop button is shown');
  const id = await badgeFor('mse');
  await waitFor(() => host.locator(`.apa-badge[data-apa-id="${id}"]`).evaluate((b) => b.classList.contains('on')), { label: 'badge shows On TV' });
});

await step('a stream that cannot be played ends in a clear "not responding" state with a restart button', async () => {
  await waitFor(async () => (await remoteStatus()) === 'remoteFailed', { label: 'failed status', timeout: 15000 });
  assert.equal(await remote.locator('[data-act="restart"]').isVisible(), true);
  assert.equal(await remoteState(), 'connected', 'the session is kept so the user can restart or pick another stream');
  await waitFor(async () => /serves the stream.*error 4/.test(await remote.locator('.apa-r-sub').textContent()), { label: 'reason: server answers, device cannot play it' });
  assert.equal(await remote.locator('.apa-r-live').isVisible(), false, 'an unknown duration is not labelled LIVE');
});

await step('switching to another stream inside the session plays it; transport controls work', async () => {
  await openPanelFor('mse');
  assert.equal(await panel.locator('[data-apa-action="stop"]').count(), 1, 'panel shows the running session');
  await openStreams();
  await panel.locator(`.apa-row[data-apa-url="${U('/media/movie.mp4')}"] [data-apa-action="play-stream"]`).click();
  await waitFor(async () => (await remoteStatus()) === 'remotePlaying', { label: 'playing status', timeout: 10000 });
  assert.equal(await remoteVideo((v) => v.getAttribute('src')), U('/media/movie.mp4'));
  await waitFor(() => remoteVideo((v) => v.currentTime > 0.3), { label: 'remote advances' });
  await remote.locator('[data-act="fwd"]').click();
  await remote.locator('[data-act="fwd"]').click();
  await waitFor(() => remoteVideo((v) => v.currentTime > 19), { label: 'seek forward' });
  await remote.locator('[data-act="toggle"]').click();
  await waitFor(async () => (await remoteStatus()) === 'remotePaused', { label: 'paused status' });
  await remote.locator('[data-act="toggle"]').click();
  await waitFor(async () => (await remoteStatus()) === 'remotePlaying', { label: 'playing again' });
  assert.equal(await video('mse').paused(), true, 'page player still paused');
  const box = await remote.boundingBox();
  const vbox = await page.locator('#mse').boundingBox();
  assert.ok(box.height < 130, 'remote is compact: ' + box.height);
  assert.ok(box.y + box.height <= vbox.y + vbox.height + 1 && box.y >= vbox.y, 'remote sits on the lower edge of the player');
});

await step('Stop ends the session: the page player is at the same position and stays paused', async () => {
  const pos = await remoteVideo((v) => v.currentTime);
  await remote.locator('[data-act="stop"]').click();
  await waitFor(async () => (await remoteState()) === 'hidden', { label: 'remote hidden' });
  await sleep(700);
  assert.equal(await video('mse').paused(), true, 'nothing starts playing on its own after Stop');
  const t = await video('mse').time();
  assert.ok(Math.abs(t - pos) < 3, `page player moved near ${pos.toFixed(1)}s (is at ${t.toFixed(1)}s)`);
  assert.equal(await remoteVideo((v) => v.getAttribute('src')), null, 'remote released its stream');
});

await step('connect starts from the page position; a blink of the route does not end the session; a lasting loss does', async () => {
  await inPage(() => document.getElementById('mse').play().catch(() => {}));
  await openPanelFor('mse');
  await openStreams();
  await panel.locator(`.apa-row[data-apa-url="${U('/media/movie.mp4')}"] [data-apa-action="play-stream"]`).click();
  await waitFor(async () => (await remoteState()) === 'arming', { label: 'arming' });
  const before = await video('mse').time();
  assert.ok(before > 15, 'page player is well into the video');
  await sim({ target: 'proxy', wireless: true });
  await waitFor(async () => (await remoteStatus()) === 'remotePlaying', { label: 'playing', timeout: 10000 });
  const start = await remoteVideo((v) => v.currentTime);
  assert.ok(start >= before - 1 && start < before + 6, `remote starts near ${before.toFixed(1)}s (is at ${start.toFixed(1)}s)`);

  await sim({ target: 'proxy', wireless: false });
  await waitFor(async () => (await remoteStatus()) === 'remoteLost', { label: 'loss is shown' });
  await sleep(2500);
  await sim({ target: 'proxy', wireless: true });
  await waitFor(async () => (await remoteStatus()) === 'remotePlaying', { label: 'session survives the blink' });
  assert.deepEqual(await remoteVideo((v) => [v.paused, v.muted, v.getAttribute('src')]), [false, false, U('/media/movie.mp4')], 'stream untouched during the blink');

  await sim({ target: 'proxy', wireless: false });
  await sleep(3000);
  assert.equal(await remoteState(), 'connected', 'still waiting inside the grace period');
  await waitFor(async () => (await remoteState()) === 'hidden', { label: 'session ends after a lasting loss', timeout: 9000 });
  assert.equal(await video('mse').paused(), true, 'page player is not started automatically');
});

await step('fixed quality: the top variant is used, with automatic fallback to the adaptive playlist; dismissing an armed remote changes nothing', async () => {
  await setSettings({ fixedQuality: true });
  await inPage(() => document.getElementById('mse').play().catch(() => {}));
  await openPanelFor('mse');
  await waitFor(async () => (await panel.locator('.apa-chip.sel').getAttribute('data-apa-quality')) === '1080', { label: '1080p preselected' });
  await inPage(() => { window.__srcLog = []; });
  await panel.locator('.apa-primary').click();
  await waitFor(async () => (await remoteState()) === 'arming', { label: 'arming' });
  assert.ok((await pickerCalls()).includes(U('/hls/1080p/index.m3u8')), 'picker requested for the 1080p variant');
  await waitFor(() => remoteVideo((v) => v.getAttribute('src')).then((s) => s === U('/hls/master.m3u8')), { label: 'fallback to master after the variant failed', timeout: 8000 });
  assert.equal(await video('mse').paused(), false, 'page player untouched while arming');
  await remote.locator('[data-act="dismiss"]').click();
  await waitFor(async () => (await remoteState()) === 'hidden', { label: 'remote dismissed' });
  assert.equal(await video('mse').paused(), false, 'page player still playing');
  await setSettings({ fixedQuality: false });
});

await step('direct-source player AirPlays itself (no remote); switching it to MSE restores the page restrictions', async () => {
  await openPanelFor('native');
  assert.equal(await panel.locator('.apa-primary').getAttribute('data-apa-primary'), 'element');
  assert.equal(await panel.locator('.apa-chip').count(), 0);
  await panel.locator('.apa-primary').click();
  assert.ok((await pickerCalls()).includes(U('/media/clip.mp4')), 'picker requested for the page element');
  assert.equal(await remoteState(), 'hidden');
  await inPage(() => { const v = document.getElementById('native'); v.src = URL.createObjectURL(new MediaSource()); });
  await waitFor(() => inPage(() => { const v = document.getElementById('native'); return v.disableRemotePlayback === true && v.getAttribute('x-webkit-airplay') === 'deny'; }), { label: 'restrictions restored for the MSE source' });
  await sleep(500);
  assert.equal(await inPage(() => document.getElementById('native').disableRemotePlayback), true, 'and they stay restored');
});

await step('video inside a shadow root attached after load gets a badge', async () => {
  await inPage(() => document.getElementById('shadow-host').scrollIntoView({ block: 'center' }));
  await waitFor(() => inPage(() => {
    const hostEl = document.getElementById('shadow-host');
    const v = hostEl && hostEl.shadowRoot && hostEl.shadowRoot.getElementById('sv');
    const h = document.querySelector('airplay-any-host');
    if (!v || !h) return false;
    const r = v.getBoundingClientRect();
    return [...h.shadowRoot.querySelectorAll('.apa-badge')].some((b) => {
      if (b.style.display === 'none') return false;
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(b.style.transform || '');
      return m && +m[1] >= r.left && +m[1] <= r.right && +m[2] >= r.top && +m[2] <= r.bottom;
    });
  }), { label: 'shadow video badge', timeout: 15000 });
});

await step('video inside an iframe gets its own badge', async () => {
  const frame = page.frames().find((f) => f.url().endsWith('/frame.html'));
  assert.ok(frame, 'frame found');
  await inPage(() => document.getElementById('frame').scrollIntoView({ block: 'center' }));
  await waitFor(() => frame.evaluate(() => { const h = document.querySelector('airplay-any-host'); return h && [...h.shadowRoot.querySelectorAll('.apa-badge')].some((b) => b.style.display !== 'none'); }), { label: 'frame badge' });
});

await step('popup: lays out at a fixed width whatever the viewport, lists videos, starts and stops AirPlay, toggles badges', async () => {
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 900, height: 700 });
  await popup.goto(`chrome-extension://${extId}/popup/popup.html?tabId=${tabId}`);
  await waitFor(async () => (await popup.locator('.card').count()) >= 5, { label: 'popup cards' });
  const width = () => popup.evaluate(() => ({ html: document.documentElement.getBoundingClientRect().width, card: document.querySelector('.card').getBoundingClientRect().width }));
  assert.deepEqual(await width(), { html: 380, card: 352 }, 'fixed layout width');
  await popup.setViewportSize({ width: 40, height: 400 });  // a shrink-wrapping popover offers no width of its own
  assert.deepEqual(await width(), { html: 380, card: 352 }, 'layout does not collapse with the viewport');
  await popup.setViewportSize({ width: 900, height: 700 });
  assert.ok(await popup.locator('#hook').textContent(), 'hook status shown');
  assert.equal(await popup.locator('.card[data-frame-id]:not([data-frame-id="0"])').count(), 1, 'one card from the iframe');
  await popup.locator('#streams-box > summary').click();
  assert.ok((await popup.locator('.stream .url').first().getAttribute('title')).endsWith('/hls/master.m3u8'), 'master playlist first in popup');

  const mseCard = popup.locator('.card').filter({ hasText: 'до 1080p' }).or(popup.locator('.card').filter({ hasText: 'up to 1080p' })).first();
  const before = (await pickerCalls()).length;
  await mseCard.locator('[data-action="airplay"]').click();
  await waitFor(async () => (await pickerCalls()).length > before, { label: 'picker via popup' });
  await sim({ target: 'proxy', wireless: true });
  await waitFor(async () => (await popup.locator('[data-action="stop"]').count()) === 1, { label: 'popup shows the session', timeout: 6000 });
  await popup.locator('[data-action="stop"]').click();
  await waitFor(async () => (await remoteState()) === 'hidden', { label: 'stopped from popup' });

  await popup.locator('#settings-box > summary').click();
  await popup.locator('#s-showBadges + i').click();
  await waitFor(() => inPage(() => { const h = document.querySelector('airplay-any-host'); return [...h.shadowRoot.querySelectorAll('.apa-badge')].every((b) => b.style.display === 'none'); }), { label: 'badges hidden by setting' });
  await popup.locator('#s-showBadges + i').click();
  await waitFor(() => badgeFor('mse'), { label: 'badges back' });
  await popup.close();
});

await step('next episode in the same page: the new stream is chosen, also after a rescan; a running session offers to switch', async () => {
  const best = async () => { const r = await frameState(); return r.videos.find((v) => v.isBlob && v.strategy === 'proxy').best.url; };
  assert.equal(await best(), U('/hls/master.m3u8'));
  await openPanelFor('mse');
  await panel.locator('.apa-primary').click();
  await sim({ target: 'proxy', wireless: true });
  await waitFor(async () => (await remoteState()) === 'connected', { label: 'session on the first video' });

  // a real next episode comes minutes later; here it is enough to be past the freshness window of the first one
  await sleep(Math.max(0, 23000 - (Date.now() - loadedAt)));
  await inPage(() => window.__nextEpisode());
  await waitFor(async () => (await best()) === U('/hls2/hls.m3u8'), { label: 'new stream becomes the best one' });
  await sw.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { type: 'rescan' }, { frameId: 0 }), tabId); // re-reads Resource Timing
  await sleep(500);
  assert.equal(await best(), U('/hls2/hls.m3u8'), 'still the new stream after a rescan');

  await openPanelFor('mse');
  await panel.locator('[data-apa-action="switch"]').click();
  await waitFor(() => remoteVideo((v) => v.getAttribute('src')).then((x) => x === U('/hls2/hls.m3u8')), { label: 'session switched to the new stream' });
  assert.equal(await remoteState(), 'connected');
  await remote.locator('[data-act="stop"]').click();
  await waitFor(async () => (await remoteState()) === 'hidden', { label: 'stopped' });

  await openPanelFor('mse');
  await panel.locator('.apa-primary').click();
  await waitFor(async () => (await remoteState()) === 'arming', { label: 'arming again' });
  assert.equal(await remoteVideo((v) => v.getAttribute('src')), U('/hls2/hls.m3u8'), 'a new session uses the new stream, not the previous one');
  await remote.locator('[data-act="dismiss"]').click();
});

await step('no uncaught errors from the extension on the page', async () => {
  const ours = consoleErrors.filter((e) => /airplay|apa-|content\.js|page-hook/i.test(e));
  assert.deepEqual(ours, []);
});

await context.close();
await rm(userDir, { recursive: true, force: true });
server.close();
const failed = results.filter((r) => r[0] === 'fail');
console.log(`\n${results.length - failed.length}/${results.length} steps passed`);
process.exit(failed.length ? 1 : 0);
