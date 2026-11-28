import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import worker from '../src/worker.js';
import { envWith, get, origin } from './helpers.mjs';
import { botConfig, botMessage, faqAnswer } from '../src/support.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

const BOT = 'https://proofstream-support.example.com';
const SECRET = 's'.repeat(40);

// A stand-in for the eve agent's session API on Vercel.
const bot = {
  calls: [],
  createStatus: 200,
  sessionId: 'wrun_test1',
  // NDJSON lines served by the stream, one array per read (a lease ends a read).
  reads: [],
  ended: [],
};
const reply = text => [
  JSON.stringify({ at: 't', facts: [{ type: 'turn.started', data: { turnId: 'turn_0' } }] }),
  JSON.stringify({ progress: { type: 'content.delta', data: { partId: 'p1', delta: 'ignored' } } }),
  JSON.stringify({ at: 't', facts: [{ type: 'content.completed', data: { partId: 'p0', kind: 'text', phase: 'narration', value: 'Looking that up.' } }] }),
  JSON.stringify({ at: 't', facts: [{ type: 'content.completed', data: { partId: 'p1', kind: 'text', phase: 'reply', value: text } }] }),
  JSON.stringify({ at: 't', facts: [{ type: 'turn.settled', data: { turnId: 'turn_0', outcome: 'completed', reply: ['p1'] } }] }),
];
const reset = () => {
  bot.calls.length = 0; bot.ended.length = 0; bot.createStatus = 200; bot.sessionId = 'wrun_test1';
  bot.reads = [reply('Sign up at proofstreamapp.com/register with Google or email.')];
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.startsWith(BOT)) return realFetch(url, init);
  const headers = new Headers(init.headers);
  const call = { url: u, method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : null };
  bot.calls.push(call);
  const path = new URL(u).pathname;
  if (path === '/eve/v1/session' && call.method === 'POST') {
    if (bot.createStatus !== 200) return Response.json({ ok: false, code: 'unauthorized' }, { status: bot.createStatus });
    return Response.json({ ok: true, sessionId: bot.sessionId, deliveryId: 'd_1' });
  }
  if (path.endsWith('/stream')) {
    const lines = bot.reads.shift();
    if (!lines) return new Response('', { status: 200 });
    return new Response(lines.join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } });
  }
  if (path.endsWith('/end')) {
    bot.ended.push(path);
    return Response.json({ ok: true });
  }
  return new Response('not found', { status: 404 });
};

const chat = messages => new Request(origin + '/api/support/chat', {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
  body: JSON.stringify({ messages }),
});
const ask = question => [{ role: 'user', content: question }];
const withBot = (extra = {}) => envWith({ SUPPORT_CHAT_ENABLED: 'true', SUPPORT_BOT_URL: BOT, SUPPORT_BOT_SECRET: SECRET, ...extra });

test('the bot is used only with an https base URL and a long secret', () => {
  assert.equal(botConfig({}), null);
  assert.equal(botConfig({ SUPPORT_BOT_URL: BOT, SUPPORT_BOT_SECRET: 'short' }), null);
  assert.equal(botConfig({ SUPPORT_BOT_URL: 'http://proofstream-support.example.com', SUPPORT_BOT_SECRET: SECRET }), null);
  assert.equal(botConfig({ SUPPORT_BOT_URL: BOT + '/eve', SUPPORT_BOT_SECRET: SECRET }), null);
  assert.equal(botConfig({ SUPPORT_BOT_URL: 'https://user:pw@proofstream-support.example.com', SUPPORT_BOT_SECRET: SECRET }), null);
  assert.equal(botConfig({ SUPPORT_BOT_URL: 'not a url', SUPPORT_BOT_SECRET: SECRET }), null);
  const config = botConfig({ SUPPORT_BOT_URL: BOT + '/', SUPPORT_BOT_SECRET: SECRET, SUPPORT_BOT_BYPASS: 'bypass123' });
  assert.equal(config.origin, BOT);
  assert.equal(config.headers.authorization, 'Bearer ' + SECRET);
  assert.equal(config.headers['x-vercel-protection-bypass'], 'bypass123');
});

test('with the bot configured the widget is told the AI assistant is on', async () => {
  const env = await withBot();
  assert.equal((await (await worker.fetch(get('/api/session'), env)).json()).supportChat, 'assistant');
});

test('a question goes to the bot with the secret, the reply comes back, and the session is ended', async () => {
  reset();
  const env = await withBot({ SUPPORT_BOT_BYPASS: 'bypass123' });
  const response = await worker.fetch(chat(ask('How do I sign up?')), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { reply: 'Sign up at proofstreamapp.com/register with Google or email.', source: 'assistant' });

  const [create, stream, end] = bot.calls;
  assert.equal(create.url, BOT + '/eve/v1/session');
  assert.equal(create.method, 'POST');
  assert.deepEqual(create.body, { message: 'How do I sign up?' });
  for (const call of bot.calls) {
    assert.equal(call.headers.get('authorization'), 'Bearer ' + SECRET);
    assert.equal(call.headers.get('x-vercel-protection-bypass'), 'bypass123');
    assert.equal(call.headers.get('cookie'), null, 'visitor cookies are never forwarded');
  }
  assert.equal(stream.url, BOT + '/eve/v1/session/wrun_test1/stream?startIndex=0');
  assert.equal(end.url, BOT + '/eve/v1/session/wrun_test1/end');
  assert.equal(end.method, 'POST');
  assert.deepEqual(bot.ended, ['/eve/v1/session/wrun_test1/end']);
});

test('only reply text is returned, never narration', async () => {
  reset();
  const env = await withBot();
  const data = await (await worker.fetch(chat(ask('How do I sign up?')), env)).json();
  assert.doesNotMatch(data.reply, /Looking that up/);
});

test('follow-up questions carry the earlier turns as a transcript', () => {
  assert.equal(botMessage(ask('Is it free?')), 'Is it free?');
  const message = botMessage([
    { role: 'user', content: 'Is it free?' },
    { role: 'assistant', content: 'Yes, during the preview.' },
    { role: 'user', content: 'Will that change?' },
  ]);
  assert.equal(message, "Conversation so far:\nVisitor: Is it free?\nAssistant: Yes, during the preview.\n\nVisitor's new question: Will that change?");
});

test('a stream lease that ends early is resumed from the next line', async () => {
  reset();
  const lines = reply('Fingerprints are computed in your browser.');
  bot.reads = [
    [...lines.slice(0, 2), JSON.stringify({ $eve: 'heartbeat' }), JSON.stringify({ $eve: 'stream.lease-ended' })],
    lines.slice(2),
  ];
  const env = await withBot();
  const data = await (await worker.fetch(chat(ask('Are my files uploaded?')), env)).json();
  assert.equal(data.reply, 'Fingerprints are computed in your browser.');
  const streams = bot.calls.filter(c => c.url.includes('/stream'));
  assert.deepEqual(streams.map(c => new URL(c.url).searchParams.get('startIndex')), ['0', '2']);
});

test('if the bot is down, refuses the secret or the turn fails, the visitor gets the FAQ answer', async () => {
  const env = await withBot();
  const question = 'Are my files uploaded anywhere?';

  reset();
  bot.createStatus = 401;
  let data = await (await worker.fetch(chat(ask(question)), env)).json();
  assert.deepEqual(data, { reply: faqAnswer(question), source: 'faq' });
  assert.equal(bot.ended.length, 0, 'no session to end');

  reset();
  bot.reads = [[JSON.stringify({ at: 't', facts: [{ type: 'turn.settled', data: { outcome: 'failed' } }] })]];
  data = await (await worker.fetch(chat(ask(question)), env)).json();
  assert.deepEqual(data, { reply: faqAnswer(question), source: 'faq' });
  assert.equal(bot.ended.length, 1, 'the failed session is still ended');

  reset();
  bot.reads = [[JSON.stringify({ $eve: 'stream.ended' })]];
  data = await (await worker.fetch(chat(ask(question)), env)).json();
  assert.equal(data.source, 'faq');

  reset();
  bot.sessionId = '../../admin';
  data = await (await worker.fetch(chat(ask(question)), env)).json();
  assert.equal(data.source, 'faq', 'an odd session id is never put into a URL');
  assert.equal(bot.calls.length, 1);
});

test('the bot is tried before an Anthropic key, and the site guards still apply', async () => {
  reset();
  const env = await withBot({ ANTHROPIC_API_KEY: 'sk-test' });
  const data = await (await worker.fetch(chat(ask('How do I sign up?')), env)).json();
  assert.equal(data.source, 'assistant');
  assert.ok(bot.calls.length >= 1);

  reset();
  const offSite = new Request(origin + '/api/support/chat', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: ask('hi') }),
  });
  assert.equal((await worker.fetch(offSite, env)).status, 403);
  assert.equal(bot.calls.length, 0, 'other sites never reach the bot');
});

test('the bot secret and bypass are secrets, never in wrangler config', () => {
  const config = read('wrangler.jsonc');
  assert.doesNotMatch(config, /SUPPORT_BOT_SECRET|SUPPORT_BOT_BYPASS/);
});
