import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import middleware from '../middleware.js';

const originalUsername = process.env.TOOLS_USERNAME;
const originalPassword = process.env.TOOLS_PASSWORD;

beforeEach(() => {
  process.env.TOOLS_USERNAME = 'tools-user';
  process.env.TOOLS_PASSWORD = 'test-password:with-colon';
});

afterEach(() => {
  for (const [key, value] of Object.entries({ TOOLS_USERNAME: originalUsername, TOOLS_PASSWORD: originalPassword })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function request(path = '/', authorization) {
  return new Request(`https://tools.example${path}`, {
    headers: authorization === undefined ? {} : { authorization },
  });
}

function basic(username = process.env.TOOLS_USERNAME, password = process.env.TOOLS_PASSWORD) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function assertUncached(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('vary'), 'Authorization');
}

for (const path of ['/', '/index.html', '/csv.html', '/csv', '/csv-search.js', '/csv-worker.js', '/nested/file.json']) {
  test(`requires authentication for ${path}`, () => {
    const denied = middleware(request(path));
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'), 'Basic realm="Support Tools", charset="UTF-8"');
    assertUncached(denied);

    const allowed = middleware(request(path, basic()));
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('x-middleware-next'), '1');
    assert.equal(allowed.headers.get('www-authenticate'), null);
    assertUncached(allowed);
  });
}

test('rejects incorrect, empty, malformed, and non-Basic credentials', () => {
  for (const authorization of [
    '', 'Basic', 'Basic !!!', 'Basic Zm9v', 'Basic Og==', 'Bearer token',
    basic('wrong-user'), basic('tools-user', 'wrong-password'), basic('', ''),
  ]) {
    const response = middleware(request('/csv.html', authorization));
    assert.equal(response.status, 401, authorization);
    assertUncached(response);
  }
});

test('accepts UTF-8 credentials and case-insensitive Basic scheme', () => {
  process.env.TOOLS_USERNAME = 'pengguna-é';
  process.env.TOOLS_PASSWORD = 'rahasia-🔒:tambahan';
  const response = middleware(request('/', basic().replace('Basic ', 'bAsIc ')));
  assert.equal(response.headers.get('x-middleware-next'), '1');
});

test('fails closed when either environment variable is missing or empty', () => {
  for (const key of ['TOOLS_USERNAME', 'TOOLS_PASSWORD']) {
    const original = process.env[key];
    for (const value of [undefined, '']) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      const response = middleware(request('/', basic('tools-user', 'test-password:with-colon')));
      assert.equal(response.status, 503, `${key}: ${value}`);
      assert.equal(response.headers.get('x-middleware-next'), null);
      assertUncached(response);
    }
    process.env[key] = original;
  }
});

test('fails closed for a username containing the Basic Auth separator', () => {
  process.env.TOOLS_USERNAME = 'invalid:user';
  const response = middleware(request('/', basic()));
  assert.equal(response.status, 503);
  assertUncached(response);
});
