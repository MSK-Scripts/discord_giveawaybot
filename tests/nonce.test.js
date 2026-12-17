/**
 * Every message the bot creates carries an enforced nonce.
 *
 * Without it, a REST retry after a timeout posts the same message twice (seen
 * live: a giveaway and a reroll notice, each twice and 15 seconds apart). The
 * source scan guards the call sites: a new `.send(` without `withNonce` would
 * bring the duplicates back without any other test noticing.
 *
 * No database, runs everywhere.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { MessagePayload, REST, Routes } from 'discord.js';
import { withNonce } from '../src/utils/nonce.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'generated' ? [] : sourceFiles(full);
    return e.name.endsWith('.js') ? [full] : [];
  });
}

test('withNonce adds an enforced nonce and keeps the options', () => {
  const opts = { content: 'hi', allowedMentions: { parse: [] } };
  const out = withNonce(opts);
  assert.equal(out.content, 'hi');
  assert.deepEqual(out.allowedMentions, { parse: [] });
  assert.equal(out.enforceNonce, true);
  assert.equal(typeof out.nonce, 'string');
  assert.ok(out.nonce.length > 0 && out.nonce.length <= 25, 'Discord accepts at most 25 characters');
  assert.equal(opts.nonce, undefined, 'the input stays untouched');
});

test('each call gets its own nonce', () => {
  const nonces = new Set(Array.from({ length: 50 }, () => withNonce({}).nonce));
  assert.equal(nonces.size, 50);
});

test('discord.js puts nonce and enforce_nonce into the request body', () => {
  const target = { client: { options: { enforceNonce: false, jsonTransformer: (o) => o } } };
  const opts = withNonce({ content: 'hi' });
  const { body } = new MessagePayload(target, opts).resolveBody();
  assert.equal(body.nonce, opts.nonce);
  assert.equal(body.enforce_nonce, true);
});

test('a REST retry after a timeout sends the same nonce again', async () => {
  // First attempt hangs until the REST timeout aborts it, like the live case
  // where Discord had created the message but the answer did not arrive. The
  // retry must carry the same nonce, otherwise Discord posts a second message.
  const bodies = [];
  const makeRequest = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      await new Promise((_, reject) => init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }));
    }
    return new Response(JSON.stringify({ id: '1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const rest = new REST({ timeout: 50, retries: 1, makeRequest }).setToken('test');
  const target = { client: { options: { enforceNonce: false, jsonTransformer: (o) => o } } };
  const { body } = new MessagePayload(target, withNonce({ content: 'hi' })).resolveBody();

  await rest.post(Routes.channelMessages('123'), { body });

  assert.equal(bodies.length, 2, 'the timeout led to exactly one retry');
  assert.equal(bodies[1].nonce, bodies[0].nonce);
  assert.equal(bodies[1].enforce_nonce, true);
});

test('every .send( in src goes through withNonce', () => {
  const offenders = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\.send\((?!\s*withNonce\()/g)) {
      const line = text.slice(0, m.index).split('\n').length;
      offenders.push(`${relative(SRC, file)}:${line}`);
    }
  }
  assert.deepEqual(offenders, [], `send without withNonce: ${offenders.join(', ')}`);
});
