import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import worker from '../src/worker.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

// Mirrors Workers static assets html_handling "auto-trailing-slash": /labels serves labels.html.
const assets = {
  async fetch(req) {
    let path = new URL(req.url).pathname;
    if (path !== '/' && !path.includes('.')) path += '.html';
    try {
      const body = await readFile(new URL('../public' + path, import.meta.url));
      const type = path.endsWith('.xml') ? 'application/xml; charset=utf-8' : path.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
      return new Response(body, { headers: { 'content-type': type } });
    } catch {
      return new Response('Not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  },
};

test('homepage uses the approved hero, audience row, caption, FAQ and same-site buttons', () => {
  const html = read('public/landing.html');
  assert.match(html, /FOR INDEPENDENT CREATORS/);
  assert.match(html, /Fingerprint every draft<br>on your device\.<br><em>Keep the proof\.<\/em>/);
  assert.match(html, /For musicians, designers, writers, filmmakers and developers\./);
  assert.match(html, /Free during preview\. Your first project opens next\./);
  assert.equal((html.match(/Create a free account/g) || []).length, 3);
  assert.match(html, /WHO IT'S FOR/);
  assert.match(html, /Built for independent creators\./);
  assert.match(html, /That's ProofShark, ProofStream's mascot\./);
  assert.match(html, /id="faq"/);
  assert.match(html, /href="#faq">FAQ</);
  assert.match(html, /Questions, answered\./);
  for (const question of [
    'Is ProofStream free?',
    'Are my files uploaded?',
    'What is a fingerprint?',
    'Is this proof of legal ownership or copyright?',
    'Does ProofStream issue ISRCs?',
    'what is Sepolia?',
    'Who is behind ProofStream?',
    'How do I delete my data?',
    'How do I get support?',
    'Do you work with labels and catalogs?',
  ]) assert.ok(html.includes(question), question);
  assert.match(html, /Start with a free account\./);
  assert.match(html, /href="\/terms">Terms of Use</);
  assert.doesNotMatch(html, /A home for your creative process/);
  assert.doesNotMatch(html, /Start a project/);
  assert.doesNotMatch(html, /Start your first project/);
  assert.doesNotMatch(html, /↗/);
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /verify\.proofstreamapp\.com/);
});

test('terms page matches the privacy page and omits draft notes', () => {
  const terms = read('public/terms.html');
  const privacy = read('public/privacy.html');
  assert.match(terms, /<title>Terms of Use — ProofStream<\/title>/);
  assert.match(terms, /href="https:\/\/proofstreamapp\.com\/terms"/);
  assert.match(terms, /class="landing-main legal"/);
  assert.match(terms, /PROOFSTREAM · LEGAL/);
  assert.match(terms, /Effective 22 November 2026 · Last updated 22 November 2026/);
  assert.match(terms, /30 N Gould St, Ste R, Sheridan, WY 82801/);
  assert.match(terms, /US \$100/);
  assert.match(terms, /state and federal courts located in Wyoming/);
  assert.match(privacy, /href="\/terms">Terms of Use</);
  assert.match(read('public/landing.html'), /href="\/terms">Terms of Use</);
  assert.match(read('public/index.html'), /href="\/terms">Terms of Use</);
  assert.match(read('public/register.html'), /href="\/terms">Terms of Use</);
  assert.match(read('public/sitemap.xml'), /https:\/\/proofstreamapp\.com\/terms</);
  for (const banned of [
    'Draft for legal review',
    'NOTE TO LEGAL',
    'NOTICE PERIOD DURING PREVIEW',
    'OPTIONAL ARBITRATION',
    'Placeholders and legal notes',
    'verify.proofstreamapp.com',
    'DRAFT FOR LEGAL',
  ]) assert.equal(terms.includes(banned), false, banned);
  assert.doesNotMatch(terms, /style=/);
  assert.doesNotMatch(terms, /<script/);
  assert.doesNotMatch(terms, /↗/);
  assert.doesNotMatch(privacy, /↗/);
});

test('register copy follows the mode and the start=project landing', () => {
  const html = read('public/register.html');
  const js = read('public/register.js');
  assert.match(html, /<title>Create your account — ProofStream<\/title>/);
  assert.match(html, /id="register-subline"/);
  assert.match(js, /Create a free account\./);
  assert.match(js, /Your first project opens next\. Files stay on your device\./);
  assert.match(js, /document\.title = copy\[2\]/);
  assert.match(js, /Create your account \\u2014 ProofStream/);
  assert.match(js, /Sign in \\u2014 ProofStream/);
  assert.match(js, /Reset your password \\u2014 ProofStream/);
  assert.match(js, /Welcome back\./);
  assert.doesNotMatch(js, /↗/);
});

test('labels route is a noindex preview and is left out of the sitemap and site chrome', async () => {
  const response = await worker.fetch(new Request('https://proofstreamapp.com/labels'), { ASSETS: assets });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(html, /Proof before you publish\./);
  assert.match(html, /Record the ISRC you already have, check that every split adds up to 100%, and verify it against your split sheet or distributor statement\./);
  assert.match(html, /Each verified release gets a public on-chain record anyone can look up by ISRC\./);
  assert.match(html, /href="\/register">Request Label Audit</);
  assert.match(html, /href="#plans">See plans</);
  assert.match(html, /You only commit after you've seen the work\./);
  assert.match(html, /ProofStream does not issue ISRCs; SoundExchange and IFPI-authorised agencies do\. Evidence is fingerprinted on your device and never uploaded\./);
  assert.match(html, /\[PRICE\] per release/);
  assert.match(html, /\[PRICE\]\/month/);
  assert.match(html, /Up to \[NUMBER\] releases a month/);
  assert.match(html, /Volume above \[NUMBER\] releases/);
  assert.equal((html.match(/Most Popular/g) || []).length, 1);
  assert.doesNotMatch(html, /style=/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /verify\.proofstreamapp\.com/);
  const cards = [...html.matchAll(/<article class="(plan-card(?: plan-featured)?)">([\s\S]*?)<\/article>/g)];
  assert.deepEqual(cards.map(card => card[1]), ['plan-card', 'plan-card plan-featured', 'plan-card']);
  for (const card of cards) assert.equal((card[2].match(/<a class="primary"/g) || []).length, 1, card[1]);
  assert.match(cards[0][2], /Single Release Audit/);
  assert.match(cards[0][2], /href="\/register">Request Audit</);
  assert.match(cards[1][2], />Label</);
  assert.match(cards[1][2], /href="\/register">Request Audit</);
  assert.match(cards[2][2], /Catalog/);
  assert.match(cards[2][2], /href="\/register">Request Label Access</);
  assert.equal((html.match(/<a class="primary"/g) || []).length, 4);

  const sitemap = await worker.fetch(new Request('https://proofstreamapp.com/sitemap.xml'), { ASSETS: assets });
  assert.equal(sitemap.status, 200);
  const xml = await sitemap.text();
  assert.doesNotMatch(xml, /labels/i);
  assert.match(xml, /https:\/\/proofstreamapp\.com\/</);

  for (const page of ['public/landing.html', 'public/index.html', 'public/privacy.html', 'public/terms.html']) {
    assert.doesNotMatch(read(page), /href="\/labels/, page);
  }
});
