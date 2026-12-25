import { inspect } from 'util';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import axios, { AxiosError } from 'axios';
import axiosist from 'axiosist';
import express from 'express';
import { HttpRequestError } from 'viem';

import errorHandler from '../../src/middleware/errorHandler';
import { ValidationError } from '../../src/util/ValidationError';

const SECRET = 'FAKE_SECRET';
const UPSTREAM_URL = `https://user:${SECRET}@upstream.example/api/items?key=${SECRET}#${SECRET}`;

function createClient(getError: () => unknown, { isStreaming = false } = {}) {
  const app = express();
  app.use(express.json({ limit: 100 }));
  app.use(express.urlencoded({ extended: false }));
  app.all('/fail', (_req, res, next) => {
    if (isStreaming) res.write('partial');
    next(getError());
  });
  app.use(errorHandler);
  return axiosist(app);
}

function createAxiosError(config = {}) {
  return new AxiosError(
    'Request failed with status code 401',
    'ERR_BAD_REQUEST',
    {
      method: 'post',
      url: UPSTREAM_URL,
      params: { token: SECRET },
      data: JSON.stringify({ text: SECRET }),
      headers: { Authorization: `Bearer ${SECRET}` },
      ...config,
    } as any,
    { path: SECRET },
    { status: 401, data: SECRET, headers: { 'set-cookie': SECRET } } as any,
  );
}

describe('errorHandler', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    consoleError.mockRestore();
  });

  const getLog = () => consoleError.mock.calls
    .flat()
    .map((arg: unknown) => (typeof arg === 'string' ? arg : inspect(arg, { depth: null })))
    .join('\n');

  async function logOf(getError: () => unknown) {
    const res = await createClient(getError).get(`/fail?token=${SECRET}`);
    expect([res.status, res.data]).toEqual([500, 'Internal Server Error']);
    const log = getLog();
    expect(log).toContain('/fail');
    expect(log).not.toContain(SECRET);
    return log;
  }

  it.each([
    ['malformed JSON', `{"text":"${SECRET}"`, {}, 400, 'BODY_PARSE_FAILED', 'entity.parse.failed'],
    ['JSON that starts with text', `${SECRET}\n    at ${SECRET}`, {}, 400, 'BODY_PARSE_FAILED', 'entity.parse.failed'],
    ['oversized body', JSON.stringify({ text: SECRET.repeat(20) }), {}, 500, 'Internal Server Error', 'entity.too.large'],
    ['unsupported encoding', '{}', { 'Content-Encoding': SECRET }, 500, 'Internal Server Error', 'encoding.unsupported'],
  ])('logs only path, type and status for %s', async (_name, body, headers, status, response, type) => {
    const res = await createClient(() => null).post(`/fail?token=${SECRET}`, body, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}`, ...headers },
      transformRequest: (data) => data,
    });
    expect([res.status, res.data]).toEqual([status, response]);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(JSON.parse(consoleError.mock.calls[0][0] as string)).toEqual({
      path: '/fail',
      type,
      status: expect.any(Number),
    });
  });

  it.each([
    ['absolute URL', {}],
    ['base URL', { baseURL: `https://user:${SECRET}@upstream.example/api/`, url: `/items?key=${SECRET}` }],
  ])('logs an axios error with %s without its request data', async (_name, config) => {
    const log = await logOf(() => createAxiosError(config));
    expect(JSON.parse(log)).toEqual({
      path: '/fail',
      message: 'Request failed with status code 401',
      code: 'ERR_BAD_REQUEST',
      status: 401,
      method: 'POST',
      url: 'https://upstream.example/api/items',
      stack: expect.stringMatching(/^AxiosError: Request failed with status code 401\n\s+at /),
    });
  });

  it('logs a real failed axios request without its request data', async () => {
    let error: unknown;
    try {
      await axios.post(`http://user:${SECRET}@127.0.0.1:1/items?key=${SECRET}`, { text: SECRET }, {
        headers: { 'X-Api-Key': SECRET },
        proxy: false,
      });
    } catch (err) {
      error = err;
    }
    const log = JSON.parse(await logOf(() => error));
    expect(log).toMatchObject({ method: 'POST', url: 'http://127.0.0.1:1/items' });
    expect(log.code).toBeTruthy();
  });

  it('keeps name, message, code and stack of other errors but not extra properties', async () => {
    const log = await logOf(() => Object.assign(new TypeError('Lookup failed'), {
      code: 'E_LOOKUP',
      body: SECRET,
      headers: { Authorization: `Bearer ${SECRET}` },
    }));
    expect(log).toMatch(/TypeError: Lookup failed\n\s+at .*error-handler\.test\.ts/);
    expect(log).toContain('E_LOOKUP');
  });

  it('sanitizes an axios error in a cause chain', async () => {
    const log = await logOf(() => Object.assign(new Error('Upload failed'), {
      cause: Object.assign(new Error('Gateway failed'), { cause: createAxiosError() }),
    }));
    expect(log).toContain('Upload failed');
    expect(log).toContain('Gateway failed');
    expect(log).toContain('https://upstream.example/api/items');
  });

  it('handles a circular cause', async () => {
    const error = Object.assign(new Error('Loop'), { cause: null as unknown });
    error.cause = error;
    expect(await logOf(() => error)).toContain('Loop');
  });

  it.each([
    ['URL', new Error(`GET ${UPSTREAM_URL} failed`), 'GET https://upstream.example/api/items failed'],
    ['relative URL', new Error(`GET /items?key=${SECRET} failed`), 'GET /items failed'],
    ['URL without a slash', new Error(`GET items?key=${SECRET} failed`), 'GET items failed'],
    ['query key without a value', new Error(`GET /items?debug&key=${SECRET} failed`), 'GET /items failed'],
    ['fragment', new Error(`GET /items#${SECRET} failed`), 'GET /items failed'],
    ['quoted query value', new Error(`GET https://upstream.example/items?key="${SECRET}" failed`), 'GET https://upstream.example/items failed'],
    ['quoted query value with a space', new Error(`GET /items?key="prefix ${SECRET}"&a='b ${SECRET}' failed`), 'GET /items failed'],
    ['query key without a value or slash', new Error(`GET items?debug&key=${SECRET} failed`), 'GET items failed'],
    ['fragment without a slash', new Error(`GET items#${SECRET} failed`), 'GET items failed'],
    ['query only', new Error(`Invalid query ?key=${SECRET} in request #123`), 'in request #123'],
    ['URL in brackets', new Error(`Failed (${UPSTREAM_URL})`), 'Failed (https://upstream.example/api/items'],
    ['bearer token', new Error(`"Bearer ${SECRET}" is an invalid header value`), '"Bearer [REDACTED]'],
    ['multiline bearer token', new Error(`"Bearer prefix\n${SECRET}" is an invalid header value`), '"Bearer [REDACTED]'],
    ['thrown string', `GET ${UPSTREAM_URL} failed`, 'GET https://upstream.example/api/items failed'],
    ['viem request', new HttpRequestError({ url: UPSTREAM_URL, body: { text: SECRET }, status: 429 }), 'HTTP request failed.'],
  ])('redacts secrets in the message: %s', async (_name, error, expected) => {
    expect(await logOf(() => error)).toContain(expected);
  });

  it('redacts input quoted by a JSON.parse error', async () => {
    const log = await logOf(() => {
      try {
        return JSON.parse(SECRET);
      } catch (err) {
        return err;
      }
    });
    expect(log).toMatch(/SyntaxError: \[REDACTED\]\n\s+at /);
  });

  it('gives Express a sanitized error once the response has started', async () => {
    // Express prints nothing when NODE_ENV is test.
    vi.stubEnv('NODE_ENV', 'production');
    const error = Object.assign(new Error(`GET ${UPSTREAM_URL} failed`), { body: SECRET });
    await expect(createClient(() => error, { isStreaming: true }).get('/fail')).rejects.toThrow();
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(3));
    expect(consoleError.mock.calls[2][0]).toContain('GET https://upstream.example/api/items failed');
    expect(getLog()).not.toContain(SECRET);
  });

  it('keeps the response and log of a ValidationError', async () => {
    const res = await createClient(() => new ValidationError('INVALID', 409, { id: 1 })).get('/fail');
    expect([res.status, res.data]).toEqual([409, { id: 1, error: 'INVALID' }]);
    expect(getLog()).toBe(JSON.stringify({ message: 'INVALID', path: '/fail' }));
  });
});
