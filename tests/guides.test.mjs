import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';
import { GUIDES, CONSENT_TEXT, CONSENT_VERSION } from '../src/guides.js';
import { origin, envWith, get, post, signUp } from './helpers.mjs';

// A private R2 bucket holding both guides, and a mailbox standing in for the EMAIL binding.
function bucket(keys = Object.values(GUIDES).map(g => g.key)) {
  const reads = [];
  return {
    reads,
    async get(key) {
      reads.push(key);
      if (!keys.includes(key)) return null;
      const bytes = new TextEncoder().encode('%PDF-1.7 ' + key);
      return { body: new Response(bytes).body, size: bytes.byteLength };
    },
  };
}
function mailbox() {
  const sent = [];
  return { sent, async send(message) { sent.push(message); } };
}
const guidesEnv = (overrides = {}) => envWith({ GUIDES: bucket(), ...overrides });
const signup = (body, options) => post('/api/guides/signup', { email: 'ada@example.com', guides: ['music', 'visual-written'], consent: true, ...body }, options);
const rows = env => env.DB.db.prepare('SELECT * FROM guide_signups ORDER BY first_requested_at').all();
const pathOf = link => { const u = new URL(link); return u.pathname + u.search; };

test('a sign-up is stored with consent and gets a signed link for each guide', async () => {
  const env = await guidesEnv();
  const response = await worker.fetch(signup({ source: 'ig-post' }), env);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.emailed, false);
  assert.deepEqual(body.downloads.map(d => d.id), ['music', 'visual-written']);
  for (const d of body.downloads) assert.match(d.url, /^https:\/\/proofstreamapp\.com\/guides\/download\/[a-z-]+\?t=[\w-]+\.\d+\.p\.[\w-]+$/);

  const [row] = rows(env);
  assert.equal(row.email, 'ada@example.com');
  assert.equal(row.guides, 'music,visual-written');
  assert.equal(row.source, 'ig-post');
  assert.equal(row.tags, 'drm-field-guides');
  assert.equal(row.consent_version, CONSENT_VERSION);
  assert.ok(row.consented_at);
  assert.equal(row.confirmed_at, null);
  // The IP is kept only as a keyed hash.
  const [request] = env.DB.db.prepare('SELECT * FROM guide_requests').all();
  assert.notEqual(request.ip_hash, '203.0.113.7');
  assert.ok(!JSON.stringify(rows(env)).includes('203.0.113.7'));

  const download = await worker.fetch(get(pathOf(body.downloads[0].url)), env);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/pdf');
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="ProofStream-Creators-Field-Guide-DRM-Metadata\.pdf"$/);
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  assert.equal(await download.text(), '%PDF-1.7 ' + GUIDES.music.key);
  assert.equal(rows(env)[0].download_count, 1);
  // A download from the page does not confirm the address.
  assert.equal(rows(env)[0].confirmed_at, null);
});

test('signing up again adds guides and re-subscribes instead of duplicating', async () => {
  const env = await guidesEnv();
  assert.equal((await worker.fetch(signup({ guides: ['music'] }), env)).status, 201);
  env.DB.db.prepare("UPDATE guide_signups SET unsubscribed_at = '2026-11-28T00:00:00Z'").run();
  const again = await worker.fetch(signup({ email: 'ADA@example.com', guides: 'visual-written', source: 'other' }), env);
  assert.equal(again.status, 200);
  const all = rows(env);
  assert.equal(all.length, 1);
  assert.equal(all[0].guides, 'music,visual-written');
  assert.equal(all[0].request_count, 2);
  assert.equal(all[0].unsubscribed_at, null);
  assert.equal(all[0].source, 'guides-page'); // where the address first came from is kept
});

test('consent, a valid email, a known guide and the bot check are all required', async () => {
  const env = await guidesEnv();
  const status = async (body, options) => (await worker.fetch(signup(body, options), env)).status;
  assert.equal(await status({ consent: false }), 400);
  assert.equal(await status({ consent: undefined }), 400);
  assert.equal(await status({ email: 'not-an-email' }), 400);
  assert.equal(await status({ guides: [] }), 400);
  assert.equal(await status({ guides: ['music', 'secret'] }), 400);
  assert.equal(await status({}, { token: 'fail' }), 403);
  assert.equal(await status({}, { token: null }), 403);
  assert.equal(await status({}, { origin: 'https://evil.example' }), 403);
  assert.equal(rows(env).length, 0);
});

test('the honeypot answers like success but records and hands out nothing', async () => {
  const env = await guidesEnv();
  const response = await worker.fetch(signup({ website: 'spam.example' }), env);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).downloads, []);
  assert.equal(rows(env).length, 0);
});

test('sign-ups are limited per IP and per email each hour', async () => {
  const env = await guidesEnv();
  for (let i = 0; i < 3; i++) assert.notEqual((await worker.fetch(signup({}), env)).status, 429);
  assert.equal((await worker.fetch(signup({}), env)).status, 429);
  for (let i = 0; i < 2; i++) assert.notEqual((await worker.fetch(signup({ email: `p${i}@example.com` }), env)).status, 429);
  const limited = await worker.fetch(signup({ email: 'later@example.com' }), env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '3600');
  // An hour later the window has passed.
  env.DB.db.prepare('UPDATE guide_requests SET created_at = created_at - 3601').run();
  assert.equal((await worker.fetch(signup({ email: 'later@example.com' }), env)).status, 201);
});

test('with the EMAIL binding the links are emailed, and using one confirms the address', async () => {
  const EMAIL = mailbox();
  const env = await guidesEnv({ EMAIL });
  const body = await (await worker.fetch(signup({ guides: ['visual-written'] }), env)).json();
  assert.equal(body.emailed, true);
  assert.equal(EMAIL.sent.length, 1);
  const message = EMAIL.sent[0];
  assert.equal(message.to, 'ada@example.com');
  assert.deepEqual(message.from, { email: 'no-reply@proofstreamapp.com', name: 'ProofStream' });
  assert.match(message.text, /unsubscribe/);
  assert.match(message.text, /Sheridan, WY/);
  const link = message.text.match(/https:\/\/proofstreamapp\.com\/guides\/download\/\S+/)[0];
  assert.match(link, /\.e\./);
  assert.equal((await worker.fetch(get(pathOf(link)), env)).status, 200);
  assert.ok(rows(env)[0].confirmed_at);
});

test('a link that is tampered with, expired, for another guide or for a deleted sign-up does not work', async () => {
  const env = await guidesEnv();
  const { downloads } = await (await worker.fetch(signup({}), env)).json();
  const music = pathOf(downloads[0].url);
  const expiredTo = r => { assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/guides?link=expired'); };
  expiredTo(await worker.fetch(get(music.replace('/music?', '/visual-written?')), env));
  expiredTo(await worker.fetch(get(music.slice(0, -2) + 'xx'), env));
  expiredTo(await worker.fetch(get(music.replace(/\.p\./, '.e.')), env));
  expiredTo(await worker.fetch(get('/guides/download/music'), env));
  expiredTo(await worker.fetch(get('/guides/download/nope?t=a.1.p.b'), env));

  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 60 * 1000;
  try { expiredTo(await worker.fetch(get(music), env)); } finally { Date.now = realNow; }

  env.DB.db.prepare('DELETE FROM guide_signups').run();
  expiredTo(await worker.fetch(get(music), env));
});

test('the PDFs are never public files and a missing upload fails cleanly', async () => {
  for (const guide of Object.values(GUIDES)) {
    assert.throws(() => readFileSync(new URL('../public/' + guide.key, import.meta.url)));
  }
  const env = await guidesEnv({ GUIDES: bucket([]) });
  const { downloads } = await (await worker.fetch(signup({}), env)).json();
  assert.equal((await worker.fetch(get(pathOf(downloads[0].url)), env)).status, 503);
});

test('without the bucket or secrets the sign-up switches off', async () => {
  const env = await envWith();
  assert.deepEqual(await (await worker.fetch(get('/api/guides'), env)).json(), { available: false });
  assert.equal((await worker.fetch(signup({}), env)).status, 503);
  const on = await guidesEnv();
  assert.deepEqual(await (await worker.fetch(get('/api/guides'), on)).json(), { available: true });
});

test('admins can export the list as CSV; everyone else gets a 404', async () => {
  const env = await guidesEnv({ ADMIN_EMAILS: 'chief@example.com' });
  await worker.fetch(signup({ email: '=cmd@example.com' }), env);
  assert.equal((await worker.fetch(get('/api/guides/signups.csv'), env)).status, 404);
  const admin = await signUp(env, 'chief@example.com');
  assert.equal((await worker.fetch(get('/api/guides/signups.csv', admin), env)).status, 404); // not verified yet
  env.DB.db.prepare("UPDATE registrations SET email_verified = 1 WHERE email = 'chief@example.com'").run();
  const csv = await worker.fetch(get('/api/guides/signups.csv', admin), env);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /^text\/csv/);
  const lines = (await csv.text()).trim().split('\r\n');
  assert.equal(lines[0], 'email,guides,source,tags,consent_version,consented_at,confirmed_at,unsubscribed_at,first_requested_at,last_requested_at,request_count,download_count,country');
  assert.ok(lines[1].startsWith("'=cmd@example.com,")); // spreadsheet formula injection defused
});

test('the guides page shows the consent wording the server records, and the landing page links to it', () => {
  const html = readFileSync(new URL('../public/guides.html', import.meta.url), 'utf8');
  assert.ok(html.includes(CONSENT_TEXT));
  assert.match(html, /data-sitekey="0x4AAAAAAFxNFLyzIiuPb_D6"/);
  assert.match(html, /name="website"/);
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /\.pdf/);
  const landing = readFileSync(new URL('../public/landing.html', import.meta.url), 'utf8');
  assert.match(landing, /href="\/guides\?source=landing"/);
  assert.match(readFileSync(new URL('../public/sitemap.xml', import.meta.url), 'utf8'), /proofstreamapp\.com\/guides</);
  assert.match(readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8'), /Free guide requests/);
});

test('the guides page and downloads are served with the site security headers', async () => {
  const env = await guidesEnv();
  const page = await worker.fetch(get('/guides'), env);
  assert.ok(page.headers.get('content-security-policy').includes('https://challenges.cloudflare.com'));
  const { downloads } = await (await worker.fetch(signup({}), env)).json();
  const file = await worker.fetch(get(pathOf(downloads[1].url)), env);
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(file.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(origin, 'https://proofstreamapp.com');
});
