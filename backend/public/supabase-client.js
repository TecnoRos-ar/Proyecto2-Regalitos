(function () {
  const config = window.REGALITOS_SUPABASE_CONFIG || {};
  const url = String(config.url || '').replace(/\/+$/, '');
  const anonKey = String(config.anonKey || '');

  function requireClient() {
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url) ||
        anonKey.length <= 20 || anonKey.includes('YOUR_')) {
      throw new Error('Falta configurar la URL y la clave pública de Supabase en supabase-config.js.');
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      throw new Error('No se pudo cargar el cliente de Supabase. Revisá la conexión a internet y volvé a intentar.');
    }
    if (!window.regalitosSupabaseClient) {
      window.regalitosSupabaseClient = window.supabase.createClient(url, anonKey, {
        auth: {
          flowType: 'implicit',
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          storageKey: 'regalitos-supabase-session-v1'
        }
      });
      if (typeof window.regalitosSupabaseClient.auth.onAuthStateChange === 'function') {
        window.regalitosSupabaseClient.auth.onAuthStateChange(function (_event, session) {
          setTimeout(function () {
            syncPhotoSession(session).catch(function (error) {
              console.error('No se pudo sincronizar la sesión con el servidor:', error);
            });
          }, 0);
        });
      }
    }
    return window.regalitosSupabaseClient;
  }

  function unwrap(result) {
    if (result.error) {
      const error = new Error(result.error.message || 'Error de Supabase.');
      error.status = result.error.status || (result.error.code ? 400 : 0);
      throw error;
    }
    return result.data;
  }

  async function syncPhotoSession(session) {
    if (!session) {
      await fetch('/api/auth/session', { method: 'DELETE', credentials: 'same-origin' });
      return;
    }
    const response = await fetch('/api/auth/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: session.access_token, expires_in: session.expires_in })
    });
    if (!response.ok) {
      const result = await response.json().catch(function () { return {}; });
      throw new Error(result.error || 'No se pudo sincronizar la sesión con el servidor.');
    }
  }

  window.regalitosSupabase = {
    getUser: async function () {
      const client = requireClient();
      const session = unwrap(await client.auth.getSession()).session;
      if (!session) return null;
      const result = await client.auth.getUser();
      const user = unwrap(result).user;
      await syncPhotoSession(session);
      return user;
    },
    getAccessToken: async function () {
      const session = unwrap(await requireClient().auth.getSession()).session;
      if (!session) return null;
      await syncPhotoSession(session);
      return session.access_token;
    },
    signIn: async function (email, password) {
      const result = unwrap(await requireClient().auth.signInWithPassword({ email: email, password: password }));
      if (result.session) await syncPhotoSession(result.session);
      return result;
    },
    signUp: async function (email, password, name) {
      const result = unwrap(await requireClient().auth.signUp({
        email: email,
        password: password,
        options: {
          data: { name: name },
          emailRedirectTo: location.origin + '/'
        }
      }));
      if (result.session) await syncPhotoSession(result.session);
      return result;
    },
    signOut: async function () {
      unwrap(await requireClient().auth.signOut());
      await syncPhotoSession(null);
    },
    requestPasswordReset: async function (email) {
      unwrap(await requireClient().auth.resetPasswordForEmail(email, {
        redirectTo: location.origin + '/reset'
      }));
    },
    updatePassword: async function (password) {
      unwrap(await requireClient().auth.updateUser({ password: password }));
    },
    getSharedState: async function () {
      const result = await requireClient()
        .from('app_state')
        .select('data')
        .eq('id', 1)
        .maybeSingle();
      const row = unwrap(result);
      return row ? row.data : null;
    },
    saveSharedState: async function (data) {
      const client = requireClient();
      const user = unwrap(await client.auth.getUser()).user;
      if (!user) throw new Error('Tu sesión venció. Volvé a ingresar.');
      unwrap(await client.from('app_state').upsert({
        id: 1,
        data: data,
        updated_by: user.id,
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' }));
    }
  };
})();
