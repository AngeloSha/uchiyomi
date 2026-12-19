// Cloudflare Tunnel sends bodiless POSTs chunked, no Content-Type (#525).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { acceptEmptyChunkedBody } from '../src/lib/emptyBody';

async function app() {
  const a = Fastify();
  acceptEmptyChunkedBody(a);
  a.post('/auth/refresh', async (req) => ({ hasBody: req.body !== undefined, body: req.body ?? null }));
  await a.ready();
  return a;
}

const chunked = (parts: string[]) => ({ payload: Readable.from(parts), headers: { 'transfer-encoding': 'chunked' } });

test('an empty chunked POST with no Content-Type reaches the route with no body', async () => {
  const a = await app();
  const r = await a.inject({ method: 'POST', url: '/auth/refresh', ...chunked([]) });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { hasBody: false, body: null });
  await a.close();
});

test('bodiless POSTs without chunking still reach the route', async () => {
  const a = await app();
  const bare = await a.inject({ method: 'POST', url: '/auth/refresh' });
  const zero = await a.inject({ method: 'POST', url: '/auth/refresh', headers: { 'content-length': '0' } });
  assert.equal(bare.statusCode, 200, bare.body);
  assert.equal(zero.statusCode, 200, zero.body);
  await a.close();
});

test('JSON bodies are still parsed', async () => {
  const a = await app();
  const r = await a.inject({ method: 'POST', url: '/auth/refresh', payload: { a: 1 } });
  assert.deepEqual(r.json(), { hasBody: true, body: { a: 1 } });
  await a.close();
});

test('an unknown Content-Type is still 415, with or without a body', async () => {
  const a = await app();
  const withBody = await a.inject({ method: 'POST', url: '/auth/refresh', payload: '<a/>', headers: { 'content-type': 'text/xml' } });
  const empty = await a.inject({ method: 'POST', url: '/auth/refresh', ...chunked([]), headers: { 'content-type': 'text/xml', 'transfer-encoding': 'chunked' } });
  assert.equal(withBody.statusCode, 415);
  assert.equal(withBody.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
  assert.equal(empty.statusCode, 415);
  await a.close();
});

test('a chunked body with bytes and no Content-Type is still 415', async () => {
  const a = await app();
  const r = await a.inject({ method: 'POST', url: '/auth/refresh', ...chunked(['', 'a=1']) });
  assert.equal(r.statusCode, 415);
  assert.equal(r.json().code, 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
  await a.close();
});

test('a declared length with no Content-Type is 415 without reading the body', async () => {
  const a = await app();
  const r = await a.inject({ method: 'POST', url: '/auth/refresh', headers: { 'content-length': '10' } });
  assert.equal(r.statusCode, 415);
  await a.close();
});

test('a chunked body that breaks mid-stream is a 400, not a 500', async () => {
  const a = await app();
  const broken = new Readable({ read() { this.destroy(new Error('aborted')); } });
  const r = await a.inject({ method: 'POST', url: '/auth/refresh', payload: broken, headers: { 'transfer-encoding': 'chunked' } });
  assert.equal(r.statusCode, 400, r.body);
  await a.close();
});

test('a gzip-encoded chunked body is decompressed before the empty check', { timeout: 5000 }, async () => {
  // @fastify/compress (server.ts) hands parsers a paused decompression stream.
  const a = Fastify();
  acceptEmptyChunkedBody(a);
  await a.register((await import('@fastify/compress')).default, { threshold: 1024, encodings: ['br', 'gzip', 'deflate'] });
  a.post('/auth/refresh', async (req) => ({ hasBody: req.body !== undefined }));
  await a.ready();
  const send = (raw: string) => a.inject({
    method: 'POST', url: '/auth/refresh', payload: Readable.from([gzipSync(raw)]),
    headers: { 'transfer-encoding': 'chunked', 'content-encoding': 'gzip' },
  });
  const empty = await send('');
  const full = await send('a=1');
  assert.equal(empty.statusCode, 200, empty.body);
  assert.equal(full.statusCode, 415);
  await a.close();
});

test('an unknown route with an unknown Content-Type is still 404', async () => {
  const a = await app();
  const r = await a.inject({ method: 'POST', url: '/nope', payload: '<a/>', headers: { 'content-type': 'text/xml' } });
  assert.equal(r.statusCode, 404);
  await a.close();
});
