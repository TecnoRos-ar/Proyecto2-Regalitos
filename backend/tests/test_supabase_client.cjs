const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'supabase-client.js'),
  'utf8'
);

function createHarness(configured = true) {
  const calls = [];
  let session = null;
  let sharedState = null;
  const user = { id: 'user-1', email: 'taller@example.com' };
  const client = {
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      getUser: async () => ({ data: { user: session ? user : null }, error: null }),
      signInWithPassword: async (credentials) => {
        calls.push(['signInWithPassword', credentials]);
        session = { access_token: 'access-token' };
        return { data: { user, session }, error: null };
      },
      signUp: async (credentials) => {
        calls.push(['signUp', credentials]);
        return { data: { user, session: null }, error: null };
      },
      signOut: async () => ({ data: {}, error: null }),
      resetPasswordForEmail: async (email, options) => {
        calls.push(['resetPasswordForEmail', email, options]);
        return { data: {}, error: null };
      },
      updateUser: async (updates) => {
        calls.push(['updateUser', updates]);
        return { data: { user }, error: null };
      }
    },
    from: (table) => ({
      select: (columns) => {
        calls.push(['select', table, columns]);
        return {
          eq: (column, value) => {
            calls.push(['eq', column, value]);
            return {
              maybeSingle: async () => ({
                data: sharedState === null ? null : { data: sharedState },
                error: null
              })
            };
          }
        };
      },
      upsert: async (row, options) => {
        calls.push(['upsert', table, row, options]);
        sharedState = row.data;
        return { data: null, error: null };
      }
    })
  };
  const window = {
    REGALITOS_SUPABASE_CONFIG: configured ? {
      url: 'https://demo-ref.supabase.co',
      anonKey: 'sb_publishable_test-key-123456789012345'
    } : {},
    supabase: {
      createClient: (...args) => {
        calls.push(['createClient', ...args]);
        return client;
      }
    }
  };
  vm.runInNewContext(source, {
    window,
    location: { origin: 'https://regalitos.example' },
    fetch: async () => ({ ok: true, json: async () => ({}) })
  });
  return { api: window.regalitosSupabase, calls, user };
}

async function main() {
  const { api, calls, user } = createHarness();
  assert.equal(await api.getUser(), null);

  const login = await api.signIn('taller@example.com', 'password123');
  assert.equal(login.user.email, user.email);
  assert.equal((await api.getUser()).id, user.id);

  assert.equal(await api.getSharedState(), null);
  const state = { materiales: [], productos: [], config: {} };
  await api.saveSharedState(state);
  assert.deepEqual(calls.find((call) => call[0] === 'upsert')[2].data, state);
  assert.equal(calls.find((call) => call[0] === 'upsert')[2].updated_by, user.id);
  assert.deepEqual(await api.getSharedState(), state);

  const unconfigured = createHarness(false);
  await assert.rejects(
    unconfigured.api.getUser(),
    /Falta configurar la URL y la clave pública/
  );
  console.log('Supabase client tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
