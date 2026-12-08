import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractInject, type ContractRequest } from '../helpers/contract.ts';

/** A deliberately wrong server: proves the harness rejects responses that break the contract. */
describe('contract harness rejects violations [ADR-0010]', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    app.get('/health/live', () => ({ status: 'fine' }));
    app.get('/health/ready', (_request, reply) => reply.code(418).send({ status: 'ok' }));
    app.get('/v1/undocumented', () => ({ ok: true }));
    // With both caching headers, so that this 404 is wrong in its body alone (the harness checks the headers too).
    app.get('/health/teapot', (_request, reply) =>
      reply
        .code(404)
        .headers({ 'cache-control': 'no-store', pragma: 'no-cache' })
        .send({ message: 'not a problem document' }),
    );
    app.post('/health/live', (_request, reply) => reply.code(200).type('text/plain').send('ok'));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects a body that does not match the schema', async () => {
    await expect(contractInject(app, { method: 'GET', url: '/health/live' })).rejects.toThrow(/healthLive 200 body/);
  });

  it('rejects an undocumented status code', async () => {
    await expect(contractInject(app, { method: 'GET', url: '/health/ready' })).rejects.toThrow(
      /healthReady 418: status is not documented/,
    );
  });

  it('rejects a route that is not in the contract', async () => {
    await expect(contractInject(app, { method: 'GET', url: '/v1/undocumented' })).rejects.toThrow(
      /undocumented route GET \/v1\/undocumented answered 200/,
    );
  });

  it('rejects a 404 that is not a problem document', async () => {
    await expect(contractInject(app, { method: 'GET', url: '/health/teapot' })).rejects.toThrow(/\(404\)/);
  });

  it('rejects an undocumented route even when it answers successfully', async () => {
    await expect(contractInject(app, { method: 'POST', url: '/health/live' })).rejects.toThrow(/undocumented route/);
  });
});

/**
 * A server that is right in all but the caching headers: it sends `Cache-Control` and `Pragma` only as the query
 * asks. Proves that the harness refuses a response that a cache may keep, whatever else is right about it.
 */
describe('contract harness requires the caching headers on every response [I-07, R-TLS-02]', () => {
  const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };
  const PROBLEM = {
    type: 'urn:questline:problem:not-found',
    title: 'Not found',
    status: 404,
    request_id: '6f1c2b1e-5d0a-4a57-9a3e-2f0d6c1b7e42',
  };
  let app: FastifyInstance;

  /** A request whose query names the caching headers that the server is to send. */
  const sending = (url: string, headers: Record<string, string>): ContractRequest => ({
    method: 'GET',
    url: `${url}?${new URLSearchParams(headers).toString()}`,
  });

  beforeAll(async () => {
    app = Fastify();
    app.get('/health/live', (request, reply) =>
      reply.headers(request.query as Record<string, string>).send({ status: 'ok' }),
    );
    app.get('/v1/nowhere', (request, reply) =>
      reply
        .code(404)
        .headers(request.query as Record<string, string>)
        .type('application/problem+json')
        .send(PROBLEM),
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts a documented response that carries both headers [I-07, R-TLS-02]', async () => {
    const response = await contractInject(app, sending('/health/live', NO_STORE));

    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject(NO_STORE);
  });

  it.each([
    ['without Pragma', { 'cache-control': 'no-store' }, /healthLive 200: header Pragma is missing.*R-TLS-02/],
    ['without Cache-Control', { pragma: 'no-cache' }, /healthLive 200: header Cache-Control is missing.*R-TLS-02/],
    [
      'with a Cache-Control that allows storing',
      { 'cache-control': 'private, max-age=60', pragma: 'no-cache' },
      /healthLive 200: header Cache-Control is "private, max-age=60".*R-TLS-02/,
    ],
    [
      'with a Cache-Control that names no-store among other directives',
      { 'cache-control': 'no-store, max-age=60', pragma: 'no-cache' },
      /healthLive 200: header Cache-Control is "no-store, max-age=60".*R-TLS-02/,
    ],
    [
      'with a Pragma other than no-cache',
      { 'cache-control': 'no-store', pragma: 'cache' },
      /healthLive 200: header Pragma is "cache".*R-TLS-02/,
    ],
  ])('rejects an otherwise documented response %s [I-07, R-TLS-02]', async (_label, headers, message) => {
    await expect(contractInject(app, sending('/health/live', headers))).rejects.toThrow(message);
  });

  it('accepts the 404 problem of a route outside the contract that carries both headers [I-07, R-TLS-02]', async () => {
    const response = await contractInject(app, sending('/v1/nowhere', NO_STORE));

    expect(response.statusCode).toBe(404);
    expect(response.headers).toMatchObject(NO_STORE);
  });

  it.each([
    ['without either header', {}, /GET \/v1\/nowhere \(404\): header Cache-Control is missing.*R-TLS-02/],
    [
      'without Pragma',
      { 'cache-control': 'no-store' },
      /GET \/v1\/nowhere \(404\): header Pragma is missing.*R-TLS-02/,
    ],
    [
      'without Cache-Control',
      { pragma: 'no-cache' },
      /GET \/v1\/nowhere \(404\): header Cache-Control is missing.*R-TLS-02/,
    ],
  ])(
    'rejects the 404 problem of a route outside the contract %s [I-07, R-TLS-02]',
    async (_label, headers, message) => {
      await expect(contractInject(app, sending('/v1/nowhere', headers))).rejects.toThrow(message);
    },
  );
});
