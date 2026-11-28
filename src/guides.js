// Free field guides behind an email sign-up. A visitor gives an email, picks one or both
// guides and agrees to hear from ProofStream; the Worker records the sign-up in D1
// (guide_signups) and answers with short-lived signed download links. With the EMAIL
// binding it also emails longer-lived links, and the first download from that email
// marks the address confirmed. The PDFs live in a private R2 bucket (binding GUIDES),
// never in public/, so the only way to a file is a signed link.

// Bump CONSENT_VERSION whenever CONSENT_TEXT changes; each sign-up stores the version it agreed to.
export const CONSENT_VERSION = 'guides-v1';
export const CONSENT_TEXT = 'Email me the guides and occasional ProofStream news for creators. Unsubscribe any time.';
const LIST_TAG = 'drm-field-guides';

export const GUIDES = {
  music: {
    title: 'The Creator’s Field Guide to DRM & Metadata',
    key: 'guides/creators-field-guide-drm-metadata.pdf',
    filename: 'ProofStream-Creators-Field-Guide-DRM-Metadata.pdf',
  },
  'visual-written': {
    title: 'The Visual & Written Creator’s Field Guide to DRM & Metadata',
    key: 'guides/visual-written-creators-field-guide-drm-metadata.pdf',
    filename: 'ProofStream-Visual-Written-Creators-Field-Guide-DRM-Metadata.pdf',
  },
};

const PAGE_LINK_TTL = 30 * 60;            // links shown on the page after signing up
const EMAIL_LINK_TTL = 7 * 24 * 60 * 60;  // links in the delivery email
const PER_IP_PER_HOUR = 5;
const PER_EMAIL_PER_HOUR = 3;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const DOWNLOAD_PATH = /^\/guides\/download\/([a-z-]{1,40})$/;

const enc = new TextEncoder();
const nowSeconds = () => Math.floor(Date.now() / 1000);

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(await crypto.subtle.sign('HMAC', key, enc.encode(value)));
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Links are signed with SESSION_SECRET under their own prefix, so a link can never be
// replayed as a session cookie or the other way round. `via` is 'p' (page) or 'e' (email).
const linkPayload = (guide, signup, expires, via) => `guide-download:${guide}.${signup}.${expires}.${via}`;

export async function downloadLink(env, origin, guide, signup, ttl, via) {
  const expires = nowSeconds() + ttl;
  const sig = await hmac(env.SESSION_SECRET, linkPayload(guide, signup, expires, via));
  return `${origin}/guides/download/${guide}?t=${signup}.${expires}.${via}.${sig}`;
}

async function readLink(env, guide, token) {
  const [signup, expires, via, sig, extra] = String(token || '').split('.');
  if (extra !== undefined || !signup || !sig || !/^\d{1,12}$/.test(expires || '') || (via !== 'p' && via !== 'e')) return null;
  if (!sameString(sig, await hmac(env.SESSION_SECRET, linkPayload(guide, signup, expires, via)))) return null;
  if (Number(expires) < nowSeconds()) return null;
  return { signup, via };
}

export const guidesEnabled = env => Boolean(env.DB && env.SESSION_SECRET && env.TURNSTILE_SECRET && env.GUIDES);

function pickGuides(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  const picked = [...new Set(list.map(v => String(v).trim()).filter(Boolean))];
  if (!picked.length || picked.length > Object.keys(GUIDES).length || picked.some(id => !Object.hasOwn(GUIDES, id))) return null;
  return picked;
}

const agreed = value => value === true || value === 'on' || value === 'yes' || value === 'true' || value === '1';

const DELIVERY = {
  subject: 'Your ProofStream field guides',
  text: links => `Here are the field guides you asked for. Each link works for 7 days.\n\n${links.map(l => `${l.title}\n${l.url}`).join('\n\n')}\n\nYou are getting this because this address asked for the guides at proofstreamapp.com/guides and agreed to occasional ProofStream emails. To stop them, reply "unsubscribe" or write to support@proofstreamapp.com.\n\nProofStream, a product of Pantheon Consulting Group, Inc., 30 N Gould St, Ste R, Sheridan, WY 82801`,
  html: links => `<p>Here are the field guides you asked for. Each link works for 7 days.</p><ul>${links.map(l => `<li><a href="${l.url}">${l.title.replace(/&/g, '&amp;')}</a></li>`).join('')}</ul><p>You are getting this because this address asked for the guides at proofstreamapp.com/guides and agreed to occasional ProofStream emails. To stop them, reply &ldquo;unsubscribe&rdquo; or write to support@proofstreamapp.com.</p><p>ProofStream, a product of Pantheon Consulting Group, Inc., 30 N Gould St, Ste R, Sheridan, WY 82801</p>`,
};

// POST /api/guides/signup. `ctx` carries helpers the front controller owns.
export async function guideSignup(request, env, { json, canonicalOrigin, readSubmission, passedTurnstile, emailFrom }) {
  if (request.headers.get('origin') !== canonicalOrigin) return json({ error: 'Cross-origin requests are not allowed.' }, 403);
  if (!guidesEnabled(env)) return json({ error: 'The guides are not available right now. Please try again later.' }, 503);
  let body;
  try { body = await readSubmission(request); } catch { body = null; }
  if (!body || typeof body !== 'object') return json({ error: 'Send the form as JSON or form data.' }, 400);
  // Honeypot: answer as if it worked, record nothing, hand out nothing.
  if (body.website) return json({ ok: true, downloads: [], emailed: false });

  const email = String(body.email ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return json({ error: 'Enter a valid email address.' }, 400);
  const guides = pickGuides(body.guides);
  if (!guides) return json({ error: 'Choose at least one guide.' }, 400);
  if (!agreed(body.consent)) return json({ error: 'Tick the box to get the guides by email and join the list.' }, 400);
  if (!(await passedTurnstile(request, env, body['cf-turnstile-response']))) {
    return json({ error: 'The bot check did not pass. Please complete it and try again.' }, 403);
  }
  const source = SOURCE_PATTERN.test(String(body.source ?? '')) ? String(body.source) : 'guides-page';

  // Rate limits, per IP (stored only as a keyed hash) and per email.
  const now = nowSeconds();
  const ipHash = await hmac(env.SESSION_SECRET, 'guides-ip:' + (request.headers.get('cf-connecting-ip') || 'unknown'));
  const counts = await env.DB.prepare('SELECT SUM(ip_hash = ?) AS by_ip, SUM(email = ?) AS by_email FROM guide_requests WHERE created_at > ?')
    .bind(ipHash, email, now - 3600).first();
  if ((counts?.by_ip || 0) >= PER_IP_PER_HOUR || (counts?.by_email || 0) >= PER_EMAIL_PER_HOUR) {
    return json({ error: 'Too many requests. Please try again in an hour.' }, 429, { 'retry-after': '3600' });
  }

  const iso = new Date().toISOString();
  const userAgent = (request.headers.get('user-agent') || '').slice(0, 300);
  const country = (request.headers.get('cf-ipcountry') || '').slice(0, 2) || null;
  const existing = await env.DB.prepare('SELECT id, guides FROM guide_signups WHERE email = ?').bind(email).first();
  const allGuides = [...new Set([...(existing ? existing.guides.split(',') : []), ...guides])].filter(id => Object.hasOwn(GUIDES, id)).join(',');
  const id = existing?.id || crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM guide_requests WHERE created_at <= ?').bind(now - 86400),
    env.DB.prepare('INSERT INTO guide_requests (ip_hash, email, created_at) VALUES (?, ?, ?)').bind(ipHash, email, now),
    // Signing up again re-subscribes: the visitor just ticked the consent box.
    env.DB.prepare(`INSERT INTO guide_signups (id, email, guides, source, tags, consent_version, consented_at, first_requested_at, last_requested_at, request_count, user_agent, country)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(email) DO UPDATE SET guides = excluded.guides, consent_version = excluded.consent_version, consented_at = excluded.consented_at,
        unsubscribed_at = NULL, last_requested_at = excluded.last_requested_at, request_count = guide_signups.request_count + 1`)
      .bind(id, email, allGuides, source, LIST_TAG, CONSENT_VERSION, iso, iso, iso, userAgent, country),
  ]);
  const row = await env.DB.prepare('SELECT id FROM guide_signups WHERE email = ?').bind(email).first();

  const downloads = [];
  for (const guide of guides) {
    downloads.push({ id: guide, title: GUIDES[guide].title, url: await downloadLink(env, canonicalOrigin, guide, row.id, PAGE_LINK_TTL, 'p') });
  }
  let emailed = false;
  if (env.EMAIL) {
    const links = [];
    for (const guide of guides) links.push({ title: GUIDES[guide].title, url: await downloadLink(env, canonicalOrigin, guide, row.id, EMAIL_LINK_TTL, 'e') });
    try {
      await env.EMAIL.send({ to: email, from: emailFrom, subject: DELIVERY.subject, text: DELIVERY.text(links), html: DELIVERY.html(links) });
      emailed = true;
    } catch (error) {
      console.error('guide email failed', error?.message);
    }
  }
  return json({ ok: true, downloads, emailed }, existing ? 200 : 201);
}

// GET /guides/download/<guide>?t=… streams the PDF from the private bucket.
export async function guideDownload(request, env, url) {
  const match = url.pathname.match(DOWNLOAD_PATH);
  const guide = match && Object.hasOwn(GUIDES, match[1]) ? match[1] : null;
  const expired = () => new Response(null, { status: 302, headers: { location: '/guides?link=expired', 'cache-control': 'no-store' } });
  if (!guide || !env.SESSION_SECRET || !env.DB || !env.GUIDES) return expired();
  const link = await readLink(env, guide, url.searchParams.get('t'));
  if (!link) return expired();
  // Deleting a sign-up (for example on request) also kills every link issued to it.
  const signup = await env.DB.prepare('SELECT id FROM guide_signups WHERE id = ?').bind(link.signup).first();
  if (!signup) return expired();
  const object = await env.GUIDES.get(GUIDES[guide].key);
  if (!object) {
    console.error('guide file missing in R2', GUIDES[guide].key);
    return new Response('This guide is not available right now. Please try again later.\n', {
      status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  await env.DB.prepare(`UPDATE guide_signups SET download_count = download_count + 1, last_download_at = ?${link.via === 'e' ? ', confirmed_at = COALESCE(confirmed_at, ?)' : ''} WHERE id = ?`)
    .bind(...(link.via === 'e' ? [new Date().toISOString(), new Date().toISOString()] : [new Date().toISOString()]), signup.id).run();
  const headers = new Headers({
    'content-type': 'application/pdf',
    'content-disposition': `attachment; filename="${GUIDES[guide].filename}"`,
    'cache-control': 'private, no-store',
    'x-robots-tag': 'noindex, nofollow',
  });
  if (object.size !== undefined) headers.set('content-length', String(object.size));
  return new Response(request.method === 'HEAD' ? null : object.body, { status: 200, headers });
}

// GET /api/guides/signups.csv: the list, for admins (ADMIN_EMAILS, verified email).
const CSV_COLUMNS = ['email', 'guides', 'source', 'tags', 'consent_version', 'consented_at', 'confirmed_at', 'unsubscribed_at',
  'first_requested_at', 'last_requested_at', 'request_count', 'download_count', 'country'];

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  // Spreadsheet formula injection: a cell starting with = + - @ is read as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export async function guideSignupsCsv(env) {
  const { results } = await env.DB.prepare(`SELECT ${CSV_COLUMNS.join(', ')} FROM guide_signups ORDER BY first_requested_at`).bind().all();
  const lines = [CSV_COLUMNS.join(','), ...results.map(r => CSV_COLUMNS.map(c => csvCell(r[c])).join(','))];
  return new Response(lines.join('\r\n') + '\r\n', {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="proofstream-guide-signups-${new Date().toISOString().slice(0, 10)}.csv"`,
      'cache-control': 'no-store',
    },
  });
}
