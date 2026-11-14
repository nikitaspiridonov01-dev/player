import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../extension/common/streams.js');

test('HLS master / media / unknown classification', () => {
  assert.equal(S.classify('https://c/v/master.m3u8').kind, S.KIND.HLS_MASTER);
  assert.equal(S.classify('https://c/v/chunklist_w1.m3u8').kind, S.KIND.HLS_MEDIA);
  assert.equal(S.classify('https://c/v/720p/index.m3u8').kind, S.KIND.HLS_MEDIA);
  assert.equal(S.classify('https://c/v/abc.m3u8?token=1').kind, S.KIND.HLS);
  const master = S.classify('https://c/v/abc.m3u8', { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\na.m3u8\n' });
  assert.equal(master.kind, S.KIND.HLS_MASTER);
  assert.equal(S.formatResolution(master.detail), '1080p');
  const media = S.classify('https://c/v/abc.m3u8', { body: '#EXTM3U\n#EXTINF:6.0,\nseg.ts\n' });
  assert.equal(media.kind, S.KIND.HLS_MEDIA);
  assert.equal(media.detail.isLive, true);
  const enc = S.classify('https://c/v/abc.m3u8', { body: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:6.0,\nseg.ts\n#EXT-X-ENDLIST\n' });
  assert.equal(enc.encrypted, true);
  assert.equal(enc.detail.isLive, false);
  assert.equal(S.classify('https://c/x', { contentType: 'application/vnd.apple.mpegurl' }).kind, S.KIND.HLS);
});

test('progressive files vs segments', () => {
  assert.equal(S.classify('https://c/v/clip.mp4').kind, S.KIND.MP4);
  assert.equal(S.classify('https://c/v/clip.mov').kind, S.KIND.MP4);
  assert.equal(S.classify('https://c/v/seg-12.m4s').kind, S.KIND.SEGMENT);
  assert.equal(S.classify('https://c/v/init.mp4').kind, S.KIND.SEGMENT);
  assert.equal(S.classify('https://c/v/segment_1.ts').kind, S.KIND.SEGMENT);
  assert.equal(S.classify('https://r.googlevideo.com/videoplayback?itag=137&range=0-9&mime=video%2Fmp4').kind, S.KIND.SEGMENT);
  assert.equal(S.classify('https://r.googlevideo.com/videoplayback?itag=18&mime=video%2Fmp4').kind, S.KIND.MP4);
  assert.equal(S.classify('https://c/v/x', { contentType: 'video/mp4' }).kind, S.KIND.MP4);
});

test('unplayable kinds', () => {
  assert.equal(S.classify('https://c/v/manifest.mpd').playable, false);
  assert.equal(S.classify('https://c/v/manifest.mpd').kind, S.KIND.DASH);
  assert.equal(S.classify('https://c/v/a.webm').kind, S.KIND.WEBM);
  assert.equal(S.classify('blob:https://site/uuid').kind, S.KIND.BLOB);
  assert.equal(S.classify('https://c/v/audio.m4a').playable, false);
  assert.equal(S.classify('javascript:alert(1)').kind, S.KIND.UNKNOWN);
});

test('element sources', () => {
  const d = S.classify('https://c/stream?token=abc', { isElementSource: true });
  assert.equal(d.kind, S.KIND.DIRECT);
  assert.equal(d.playable, true);
  const w = S.classify('https://c/a.webm', { isElementSource: true });
  assert.equal(w.playable, false);
});

test('ranking: playable, then kind, then most recently used', () => {
  const list = [
    { url: 'a', kind: S.KIND.SEGMENT, playable: false, score: 0, usedAt: 5 },
    { url: 'b', kind: S.KIND.MP4, playable: true, score: 70, usedAt: 1 },
    { url: 'c', kind: S.KIND.HLS_MASTER, playable: true, score: 100, usedAt: 0 },
    { url: 'd', kind: S.KIND.MP4, playable: true, score: 70, usedAt: 9 },
  ];
  assert.deepEqual(S.rank(list).map((x) => x.url), ['c', 'd', 'b', 'a']);
});

test('ranking: the stream of the video now on the page beats a better-scored one from an earlier video', () => {
  const T = 1_000_000, W = S.FRESH_WINDOW_MS;
  const oldMaster = { url: 'old-master', kind: S.KIND.HLS_MASTER, playable: true, score: 104.5, usedAt: T };
  const newUnknown = { url: 'new-playlist', kind: S.KIND.HLS, playable: true, score: 90, usedAt: T + W + 60000 };
  assert.deepEqual(S.rank([oldMaster, newUnknown]).map((x) => x.url), ['new-playlist', 'old-master']);
  // equal scores and equal timestamps must not fall back to insertion order of the old one
  const newMaster = { url: 'new-master', kind: S.KIND.HLS_MASTER, playable: true, score: 104.5, usedAt: T + W + 60000 };
  assert.equal(S.rank([oldMaster, newMaster])[0].url, 'new-master');
  // two masters loaded close together: the later one wins even with a lower resolution bonus
  const quickNext = { url: 'quick-next', kind: S.KIND.HLS_MASTER, playable: true, score: 103, usedAt: T + 5000 };
  assert.equal(S.rank([oldMaster, quickNext])[0].url, 'quick-next');
  // two masters set up at the same moment (main + preview): the better one wins, not the later by milliseconds
  const twin = { url: 'twin', kind: S.KIND.HLS_MASTER, playable: true, score: 102, usedAt: T + 120 };
  assert.equal(S.rank([twin, oldMaster])[0].url, 'old-master');
  // within one video (fetched close together) the kind still decides: master over its variant
  const variant = { url: 'variant', kind: S.KIND.HLS_MEDIA, playable: true, score: 80, usedAt: T + 3000 };
  assert.equal(S.rank([variant, oldMaster])[0].url, 'old-master');
  // a recently fetched file of another kind (a preview clip) does not make the playlist stale
  const clip = { url: 'clip', kind: S.KIND.MP4, playable: true, score: 70, usedAt: T + 10 * W };
  assert.equal(S.rank([clip, oldMaster])[0].url, 'old-master');
  // but once a newer playlist exists, the stale one drops below everything current
  assert.deepEqual(S.rank([oldMaster, clip, newUnknown]).map((x) => x.url), ['new-playlist', 'clip', 'old-master']);
});

test('looksLikeMedia pre-filter and helpers', () => {
  assert.equal(S.looksLikeMedia('https://c/app.js'), false);
  assert.equal(S.looksLikeMedia('https://c/v.m3u8?x=1'), true);
  assert.equal(S.looksLikeMedia('https://c/api', 'video/mp4'), true);
  assert.equal(S.dedupeKey('https://c/v.m3u8?x=1#frag'), 'https://c/v.m3u8?x=1');
  assert.equal(S.isTextManifest('https://c/v.m3u8'), true);
  assert.equal(S.isTextManifest('https://c/v', 'application/dash+xml'), true);
  assert.equal(S.isTextManifest('https://c/v.mp4'), false);
});

test('master playlist variants: absolute URLs, one option per resolution, best first', () => {
  const body = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
    '',
    '360/index.m3u8?t=1',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
    '/abs/1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080',
    'https://other.cdn/1080b.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"',
    'audio-only.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,RESOLUTION=1920x1080,URI="iframes.m3u8"',
  ].join('\n');
  const c = S.classify('https://cdn.x/a/b/hls.m3u8?sig=9', { body });
  assert.equal(c.kind, S.KIND.HLS_MASTER);
  assert.equal(c.detail.separateAudio, false);
  assert.deepEqual(S.qualityOptions(c).map((o) => [o.label, o.url]), [
    ['1080p', 'https://cdn.x/abs/1080.m3u8'],
    ['360p', 'https://cdn.x/a/b/360/index.m3u8?t=1'],
  ]);
});

test('no fixed quality when audio is a separate rendition, or for non-master playlists', () => {
  const demuxed = S.classify('https://cdn.x/hls.m3u8', { body: [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ru",DEFAULT=YES,URI="audio/ru.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
    'video/1080.m3u8',
  ].join('\n') });
  assert.equal(demuxed.detail.separateAudio, true);
  assert.deepEqual(S.qualityOptions(demuxed), []);
  // an audio group without its own URI is muxed into the variants: fixed quality is safe
  const muxed = S.classify('https://cdn.x/hls.m3u8', { body: [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ru",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
    'video/1080.m3u8',
  ].join('\n') });
  assert.equal(S.qualityOptions(muxed).length, 1);
  assert.deepEqual(S.qualityOptions(S.classify('https://cdn.x/v.m3u8', { body: '#EXTM3U\n#EXTINF:6,\ns.ts\n' })), []);
  assert.deepEqual(S.qualityOptions(S.classify('https://cdn.x/master.m3u8')), [], 'unparsed master');
  assert.deepEqual(S.qualityOptions(null), []);
});

test('short labels and host helper', () => {
  assert.equal(S.kindShortKey(S.KIND.HLS_MASTER), 'kindShortHlsMaster');
  assert.equal(S.kindShortKey('nonsense'), 'kindShortUnknown');
  assert.equal(S.heightLabel(2160), '4K');
  assert.equal(S.heightLabel(720), '720p');
  assert.equal(S.hostOf('https://cdn.example.com:8443/a/b.m3u8'), 'cdn.example.com:8443');
  assert.equal(S.hostOf('nope'), '');
});
