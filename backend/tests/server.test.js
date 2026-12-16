import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/server.js';

async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('health endpoint responds without Supabase admin credentials', async () => {
  const app = createApp({ publicClient: { auth: {} }, adminClient: null, env: {} });
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
});

test('Express serves the canonical frontend login page', async () => {
  const app = createApp({ publicClient: { auth: {} }, adminClient: null, env: {} });
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/login`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Regalitos Argentinos/);
  });
});

test('photo session endpoint validates the Supabase token and sets a scoped HttpOnly cookie', async () => {
  const publicClient = {
    auth: { getUser: async token => ({
      data: { user: token === 'valid-token' ? { id: 'auth-user' } : null },
      error: token === 'valid-token' ? null : new Error('Invalid token')
    }) }
  };
  const app = createApp({ publicClient, adminClient: null, env: {} });
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: 'valid-token', expires_in: 3600 })
    });
    assert.equal(response.status, 204);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Path=\/api\/photos/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /regalitos_photo_session=valid-token/);
  });
});

test('privileged API routes fail explicitly when the server secret is missing', async () => {
  const app = createApp({ publicClient: { auth: {} }, adminClient: null, env: {} });
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/admin/users`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /SUPABASE_SECRET_KEY/);
  });
});
