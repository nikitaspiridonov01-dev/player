// Static checks: JS syntax, JSON validity, manifest references.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const js = ['background.js', 'common/streams.js', 'content/content.js', 'content/page-hook.js', 'popup/popup.js'];
for (const f of js) execFileSync(process.execPath, ['--check', path.join(EXT, f)], { stdio: 'inherit' });

const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
for (const loc of ['en', 'ru']) {
  const m = JSON.parse(readFileSync(path.join(EXT, '_locales', loc, 'messages.json'), 'utf8'));
  if (!m.extName || !m.extDescription) throw new Error('locale ' + loc + ' missing name/description');
}
const refs = [
  ...Object.values(manifest.icons || {}),
  ...Object.values((manifest.action && manifest.action.default_icon) || {}),
  manifest.action && manifest.action.default_popup,
  manifest.background && manifest.background.service_worker,
  ...(manifest.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  ...(manifest.web_accessible_resources || []).flatMap((w) => w.resources || []),
].filter(Boolean);
for (const r of refs) if (!existsSync(path.join(EXT, r))) throw new Error('manifest references missing file: ' + r);
// every UI string referenced from code must exist in both locales, and every locale key must be used
const locales = Object.fromEntries(['en', 'ru'].map((l) => [l, JSON.parse(readFileSync(path.join(EXT, '_locales', l, 'messages.json'), 'utf8'))]));
const required = new Set(); // keys passed straight to t('…') or data-i18n
const mentioned = new Set(); // any quoted identifier in the sources (covers keys chosen by expressions)
for (const f of ['content/content.js', 'popup/popup.js', 'common/streams.js']) {
  const src = readFileSync(path.join(EXT, f), 'utf8');
  for (const m of src.matchAll(/\bt\('([A-Za-z0-9]+)'/g)) required.add(m[1]);
  for (const m of src.matchAll(/'([a-z][A-Za-z0-9]+)'/g)) mentioned.add(m[1]);
}
for (const m of readFileSync(path.join(EXT, 'popup/popup.html'), 'utf8').matchAll(/data-i18n="([A-Za-z0-9]+)"/g)) { required.add(m[1]); mentioned.add(m[1]); }
for (const [name, msgs] of Object.entries(locales)) {
  const missing = [...required].filter((key) => !msgs[key]);
  if (missing.length) throw new Error('locale ' + name + ' misses: ' + missing.join(', '));
}
const unused = Object.keys(locales.en).filter((key) => !mentioned.has(key) && !key.startsWith('ext'));
if (unused.length) throw new Error('unused locale keys: ' + unused.join(', '));
if (Object.keys(locales.en).sort().join() !== Object.keys(locales.ru).sort().join()) throw new Error('en and ru locales have different keys');
const used = required;
console.log('check: ok (' + used.size + ' UI strings, ' + js.length + ' scripts, ' + refs.length + ' manifest references)');
