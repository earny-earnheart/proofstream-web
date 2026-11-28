'use strict';
// Free field guides: email sign-up, then signed download links (see src/guides.js).
const form = document.getElementById('guides-form');
const error = form.querySelector('.form-error');
const button = document.getElementById('guides-submit');
const done = document.getElementById('guides-done');
const list = document.getElementById('guides-downloads');

const params = new URLSearchParams(location.search);
if (params.get('link') === 'expired') error.textContent = 'That download link has expired. Enter your email again for fresh links.';
// ?source=… tags where a sign-up came from (a post, a campaign); lowercase letters, digits, - and _.
const source = /^[a-z0-9][a-z0-9_-]{0,39}$/.test(params.get('source') || '') ? params.get('source') : 'guides-page';

fetch('/api/guides', { credentials: 'same-origin' }).then(r => r.json()).then(s => {
  if (!s.available) {
    button.disabled = true;
    error.textContent = 'The guides are not available right now. Please check back soon.';
  }
}).catch(() => {});

form.addEventListener('submit', async e => {
  e.preventDefault();
  error.textContent = '';
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const guides = data.getAll('guides');
  if (!guides.length) { error.textContent = 'Choose at least one guide.'; return; }
  if (!data.get('cf-turnstile-response')) { error.textContent = 'Please wait for the bot check to finish, then try again.'; return; }
  button.disabled = true;
  try {
    const response = await fetch('/api/guides/signup', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: data.get('email'),
        guides,
        consent: data.get('consent') === 'on',
        website: data.get('website') || '',
        source,
        'cf-turnstile-response': data.get('cf-turnstile-response'),
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'That did not work. Please try again.');
    list.replaceChildren(...(result.downloads || []).map(d => {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = d.url;
      a.className = 'primary';
      a.textContent = 'Download: ' + d.title;
      li.append(a);
      return li;
    }));
    document.getElementById('guides-done-note').textContent = result.emailed
      ? 'Download them below (these links work for 30 minutes). We also emailed you links that work for 7 days.'
      : 'Download them below. These links work for 30 minutes.';
    form.hidden = true;
    done.hidden = false;
    done.focus?.();
  } catch (err) {
    error.textContent = err.message;
    if (window.turnstile) window.turnstile.reset();
  } finally {
    button.disabled = false;
  }
});

document.getElementById('year').textContent = new Date().getFullYear();
