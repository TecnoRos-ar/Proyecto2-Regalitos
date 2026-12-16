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
  const shared = { row: null };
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
    // Imita la tabla app_state: una sola fila, con su marca de último guardado (updated_at).
    from: (table) => {
      const filters = {};
      let op = 'select';
      let payload = null;
      const run = async () => {
        if (op === 'select') {
          return { data: shared.row, error: null };
        }
        if (op === 'insert') {
          if (shared.row) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          shared.row = { ...payload };
          return { data: [{ updated_at: shared.row.updated_at }], error: null };
        }
        const matches = shared.row && Object.keys(filters).every((key) => shared.row[key] === filters[key]);
        if (!matches) return { data: [], error: null };
        shared.row = { ...shared.row, ...payload };
        return { data: [{ updated_at: shared.row.updated_at }], error: null };
      };
      const builder = {
        select: (columns) => { calls.push(['select', table, columns]); return builder; },
        eq: (column, value) => { calls.push(['eq', column, value]); filters[column] = value; return builder; },
        insert: (row) => { calls.push(['insert', table, row]); op = 'insert'; payload = row; return builder; },
        update: (row) => { calls.push(['update', table, row]); op = 'update'; payload = row; return builder; },
        maybeSingle: run,
        then: (resolve, reject) => run().then(resolve, reject)
      };
      return builder;
    }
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
  return { api: window.regalitosSupabase, calls, user, shared };
}

async function main() {
  const { api, calls, user, shared } = createHarness();
  assert.equal(await api.getUser(), null);

  const login = await api.signIn('taller@example.com', 'password123');
  assert.equal(login.user.email, user.email);
  assert.equal((await api.getUser()).id, user.id);

  // Sin datos todavía: no hay versión y el primer guardado crea la fila.
  assert.equal(await api.getSharedState(), null);
  assert.deepEqual({ ...(await api.fetchSharedState()) }, { data: null, version: null });
  const state = { materiales: [], productos: [{ id: 'p1', stock: 3 }], config: {} };
  const v1 = await api.saveSharedState(state, null);
  assert.deepEqual(calls.find((call) => call[0] === 'insert')[2].data, state);
  assert.equal(calls.find((call) => call[0] === 'insert')[2].updated_by, user.id);
  assert.deepEqual(await api.getSharedState(), state);
  assert.equal((await api.fetchSharedState()).version, v1);
  assert.equal(await api.getSharedVersion(), v1);

  // Dos dispositivos leyeron la versión v1. El primero vende 2 y guarda: entra.
  const web = { materiales: [], productos: [{ id: 'p1', stock: 1 }], config: {} };
  const v2 = await api.saveSharedState(web, v1);
  assert.notEqual(v2, v1);
  // El segundo todavía tiene v1 a la vista: su guardado NO pisa al primero.
  const celular = { materiales: [], productos: [{ id: 'p1', stock: 2 }], config: {} };
  await assert.rejects(api.saveSharedState(celular, v1), (error) => error.conflict === true && error.status === 409);
  assert.deepEqual(await api.getSharedState(), web);
  // Con la versión al día sí guarda.
  const v3 = await api.saveSharedState({ materiales: [], productos: [{ id: 'p1', stock: 0 }], config: {} }, v2);
  assert.equal(shared.row.data.productos[0].stock, 0);
  assert.equal(await api.getSharedVersion(), v3);
  // Crear la fila cuando otro ya la creó también es un conflicto, no un pisotón.
  await assert.rejects(api.saveSharedState(celular, null), (error) => error.conflict === true);
  assert.equal(shared.row.data.productos[0].stock, 0);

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
