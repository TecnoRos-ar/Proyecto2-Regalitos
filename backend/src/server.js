import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_PHOTO_BYTES = 600 * 1024;

function clientsFromEnv(env = process.env) {
  const url = env.SUPABASE_URL;
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !publishableKey) {
    throw new Error('SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY son obligatorias.');
  }

  const authOptions = { auth: { autoRefreshToken: false, persistSession: false } };
  const publicClient = createClient(url, publishableKey, authOptions);
  const secretKey = env.SUPABASE_SECRET_KEY;
  const adminClient = secretKey ? createClient(url, secretKey, authOptions) : null;
  return { publicClient, adminClient };
}

function fail(res, error, fallback = 'Error de Supabase.') {
  if (!error) return false;
  const status = Number(error.status) || ({
    '23505': 409,
    '23503': 409,
    '23514': 400,
    '22P02': 400
  }[error.code] ?? 500);
  res.status(status >= 400 && status < 600 ? status : 500).json({
    error: error.message || fallback
  });
  return true;
}

function createApp({ publicClient, adminClient, env = process.env }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY === '1' ? 1 : false);
  app.use('/api/photos', express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: MAX_PHOTO_BYTES }));
  app.use(express.json({ limit: MAX_STATE_BYTES }));
  app.use(express.static(publicDir));

  const requireService = (req, res, next) => {
    if (!adminClient) return res.status(503).json({ error: 'Falta configurar SUPABASE_SECRET_KEY en backend/.env.' });
    next();
  };
  const secureCookie = req => env.NODE_ENV === 'production' || req.secure;
  const photoSession = req => req.headers.cookie?.match(/(?:^|;\s*)regalitos_photo_session=([^;]+)/)?.[1];
  const requireUser = async (req, res, next) => {
    const token = req.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] ||
      (req.path.startsWith('/photos/') ? photoSession(req) : null);
    if (!token) return res.status(401).json({ error: 'Sesión requerida.' });
    const { data: { user }, error } = await publicClient.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Sesión inválida o vencida.' });
    const { data: profile, error: profileError } = await adminClient
      .from('profiles').select('id,name,role,active').eq('id', user.id).maybeSingle();
    if (profileError) return fail(res, profileError);
    if (!profile || !profile.active) return res.status(403).json({ error: 'Usuario deshabilitado.' });
    req.authToken = token;
    req.authUser = user;
    req.profile = profile;
    req.db = adminClient;
    next();
  };
  const requireAdmin = (req, res, next) => req.profile.role === 'admin'
    ? next()
    : res.status(403).json({ error: 'Permisos insuficientes.' });

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get(['/login', '/admin', '/forgot', '/reset', '/register', '/account'], (req, res) => {
    const page = req.path === '/login' ? 'login.html' : `${req.path.slice(1)}.html`;
    res.sendFile(path.join(publicDir, page));
  });
  app.get('/api/auth/options', (_req, res) => res.json({ mail: true }));
  app.post('/api/auth/session', async (req, res) => {
    const token = req.body?.access_token;
    if (typeof token !== 'string') return res.status(400).json({ error: 'Sesión inválida.' });
    const { data: { user }, error } = await publicClient.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Sesión inválida o vencida.' });
    const maxAge = Math.min(Math.max(Number(req.body.expires_in) || 3600, 60), 86400);
    res.cookie('regalitos_photo_session', token, {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(req),
      path: '/api/photos', maxAge: maxAge * 1000
    });
    res.status(204).end();
  });
  app.delete('/api/auth/session', (_req, res) => {
    res.clearCookie('regalitos_photo_session', {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(_req), path: '/api/photos'
    });
    res.status(204).end();
  });
  app.get('/api/auth/me', requireService, requireUser, (req, res) => res.json({
    id: req.authUser.id, email: req.authUser.email, name: req.profile.name, role: req.profile.role
  }));
  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie('regalitos_photo_session', {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(_req), path: '/api/photos'
    });
    res.json({ ok: true });
  });
  app.post('/api/auth/login', requireService, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email y contraseña son obligatorios.' });
    }
    const loginClient = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data, error } = await loginClient.auth.signInWithPassword({
      email: email.trim().toLowerCase(), password
    });
    if (error || !data.session) return res.status(401).json({ error: 'Credenciales inválidas.' });
    const { data: profile, error: profileError } = await adminClient.from('profiles')
      .select('name,role,active').eq('id', data.user.id).maybeSingle();
    if (fail(res, profileError)) return;
    if (!profile || !profile.active) return res.status(403).json({ error: 'Usuario deshabilitado.' });
    res.cookie('regalitos_photo_session', data.session.access_token, {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(req),
      path: '/api/photos', maxAge: data.session.expires_in * 1000
    });
    res.json({ user: { id: data.user.id, email: data.user.email, name: profile.name, role: profile.role } });
  });
  app.post('/api/auth/register', requireService, async (req, res) => {
    if (env.ALLOW_REGISTRATION === 'false') return res.status(403).json({ error: 'El registro está deshabilitado.' });
    const { email, password, name = '' } = req.body ?? {};
    if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' ||
        password.length < 8 || password.length > 256 || typeof name !== 'string' || name.length > 120) {
      return res.status(400).json({ error: 'Email, contraseña (mín. 8) o nombre inválidos.' });
    }
    const { data, error } = await adminClient.auth.admin.createUser({
      email: email.trim().toLowerCase(), password, email_confirm: true,
      user_metadata: { name: name.trim() }
    });
    if (error) return fail(res, error);
    return res.status(202).json({ ok: true, id: data.user.id });
  });
  app.post('/api/auth/password/forgot', async (req, res) => {
    const email = req.body?.email;
    if (typeof email !== 'string' || !email.includes('@')) return res.status(400).json({ error: 'Email inválido.' });
    const { error } = await publicClient.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo: `${env.APP_URL || ''}/reset`
    });
    if (fail(res, error)) return;
    res.json({ ok: true, message: 'Si el email está registrado, recibirás un enlace para cambiar la contraseña.' });
  });
  app.post('/api/auth/password/change', requireService, requireUser, async (req, res) => {
    const { current_password: currentPassword, new_password: newPassword } = req.body ?? {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ error: 'La contraseña actual es obligatoria.' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256 ||
        newPassword.trim().length === 0 || currentPassword === newPassword) {
      return res.status(400).json({ error: 'La contraseña nueva debe tener al menos 8 caracteres y ser distinta.' });
    }
    const verifyClient = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const { error: verifyError } = await verifyClient.auth.signInWithPassword({
      email: req.authUser.email, password: currentPassword
    });
    if (verifyError) return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
    const { error } = await adminClient.auth.admin.updateUserById(req.authUser.id, { password: newPassword });
    if (fail(res, error)) return;
    res.json({ ok: true });
  });
  app.post('/api/auth/password/recover', (_req, res) => res.status(410).json({
    error: 'Los códigos antiguos fueron reemplazados por recuperación de contraseña de Supabase.'
  }));
  app.post('/api/auth/recovery-code', (_req, res) => res.status(410).json({
    error: 'Los códigos antiguos fueron reemplazados por recuperación de contraseña de Supabase.'
  }));

  app.get('/api/admin/users', requireService, requireUser, requireAdmin, async (_req, res) => {
    const [{ data: profiles, error }, { data: authUsers, error: authError }] = await Promise.all([
      adminClient.from('profiles').select('id,name,role,active').order('created_at'),
      adminClient.auth.admin.listUsers({ perPage: 1000 })
    ]);
    if (fail(res, error) || fail(res, authError)) return;
    const byId = new Map(authUsers.users.map(user => [user.id, user]));
    res.json(profiles.map(profile => ({
      ...profile, email: byId.get(profile.id)?.email ?? '',
      last_login_at: byId.get(profile.id)?.last_sign_in_at ?? ''
    })));
  });
  app.post('/api/admin/users', requireService, requireUser, requireAdmin, async (req, res) => {
    const { email, password, name = '', role = 'employee' } = req.body ?? {};
    if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' ||
        password.length < 8 || !['admin', 'employee'].includes(role)) {
      return res.status(400).json({ error: 'Email, contraseña (mín. 8) y rol válidos son obligatorios.' });
    }
    const { data, error } = await adminClient.auth.admin.createUser({
      email: email.trim().toLowerCase(), password, email_confirm: true,
      user_metadata: { name: String(name).slice(0, 120) }
    });
    if (error) return fail(res, error);
    const { error: updateError } = await adminClient.from('profiles')
      .update({ name: String(name).trim() || null, role }).eq('id', data.user.id);
    if (updateError) return fail(res, updateError);
    res.status(201).json({ id: data.user.id, email: data.user.email, role });
  });
  app.put('/api/admin/users/:id', requireService, requireUser, requireAdmin, async (req, res) => {
    const body = req.body ?? {};
    if (req.params.id === req.authUser.id && ('role' in body || 'active' in body)) {
      return res.status(400).json({ error: 'No podés cambiar tu propio rol o estado.' });
    }
    const patch = {};
    if ('role' in body) {
      if (!['admin', 'employee'].includes(body.role)) return res.status(400).json({ error: 'Rol inválido.' });
      patch.role = body.role;
    }
    if ('active' in body) {
      if (typeof body.active !== 'boolean') return res.status(400).json({ error: 'Estado inválido.' });
      patch.active = body.active;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No hay cambios válidos.' });
    const { data, error } = await adminClient.from('profiles').update(patch).eq('id', req.params.id).select('id').maybeSingle();
    if (fail(res, error)) return;
    if (!data) return res.status(404).json({ error: 'No existe.' });
    res.json({ ok: true });
  });
  app.post('/api/admin/users/:id/reset-link', requireService, requireUser, requireAdmin, async (req, res) => {
    const { data: { user }, error: findError } = await adminClient.auth.admin.getUserById(req.params.id);
    if (fail(res, findError)) return;
    if (!user) return res.status(404).json({ error: 'No existe.' });
    const { data, error } = await adminClient.auth.admin.generateLink({
      type: 'recovery', email: user.email,
      options: { redirectTo: `${env.APP_URL || ''}/reset` }
    });
    if (fail(res, error)) return;
    res.json({ link: data.properties.action_link });
  });
  app.delete('/api/admin/users/:id', requireService, requireUser, requireAdmin, async (req, res) => {
    if (req.params.id === req.authUser.id) return res.status(400).json({ error: 'No te podés borrar a vos mismo.' });
    const { error } = await adminClient.auth.admin.deleteUser(req.params.id);
    if (fail(res, error)) return;
    res.status(204).end();
  });

  app.get('/api/state', requireService, requireUser, async (_req, res) => {
    const { data, error } = await adminClient.from('app_state').select('data').eq('id', 1).maybeSingle();
    if (fail(res, error)) return;
    res.json({ data: data?.data ?? null });
  });
  app.put('/api/state', requireService, requireUser, async (req, res) => {
    const state = req.body;
    if (!state || !Array.isArray(state.materiales) || !Array.isArray(state.productos)) {
      return res.status(400).json({ error: 'Estado inválido.' });
    }
    const { error } = await adminClient.from('app_state').upsert({
      id: 1, data: state, updated_by: req.authUser.id
    });
    if (fail(res, error)) return;
    res.json({ ok: true });
  });
  app.get('/api/state/history', requireService, requireUser, requireAdmin, async (_req, res) => {
    const [{ data, error }, { data: authUsers, error: authError }] = await Promise.all([
      adminClient.from('state_history')
      .select('id,created_at,saved_by,reason,value').order('id', { ascending: false }).limit(100),
      adminClient.auth.admin.listUsers({ perPage: 1000 })
    ]);
    if (fail(res, error) || fail(res, authError)) return;
    const emailById = new Map(authUsers.users.map(user => [user.id, user.email || '']));
    res.json(data.map(row => ({
      id: row.id, created_at: row.created_at, saved_by: emailById.get(row.saved_by) || '',
      reason: row.reason, materiales: row.value?.materiales?.length ?? 0,
      productos: row.value?.productos?.length ?? 0
    })));
  });
  app.post('/api/state/history/:id/restore', requireService, requireUser, requireAdmin, async (req, res) => {
    const { data, error } = await adminClient.from('state_history').select('value')
      .eq('id', req.params.id).maybeSingle();
    if (fail(res, error)) return;
    if (!data) return res.status(404).json({ error: 'Versión inexistente.' });
    const { error: updateError } = await adminClient.from('app_state')
      .upsert({ id: 1, data: data.value, updated_by: req.authUser.id });
    if (fail(res, updateError)) return;
    res.json({ ok: true });
  });

  app.get('/api/materials', requireService, requireUser, async (_req, res) => {
    const { data, error } = await adminClient.from('materials').select('*').order('name');
    if (fail(res, error)) return;
    res.json(data.map(row => ({ ...row, unit_cost: row.last_purchase_qty > 0 ? row.last_purchase_price / row.last_purchase_qty : 0 })));
  });
  app.post('/api/materials', requireService, requireUser, async (req, res) => {
    const { name, unit = 'un', current_stock = 0, last_purchase_price = 0, last_purchase_qty = 1 } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 || !['m', 'un', 'g'].includes(unit) ||
        ![current_stock, last_purchase_price, last_purchase_qty].every(Number.isFinite) ||
        current_stock < 0 || last_purchase_price < 0 || last_purchase_qty <= 0) {
      return res.status(400).json({ error: 'Datos del material inválidos.' });
    }
    const { data, error } = await adminClient.from('materials').insert({
      name: name.trim(), unit, current_stock, last_purchase_price, last_purchase_qty
    }).select('*').single();
    if (fail(res, error)) return;
    res.status(201).json({ ...data, unit_cost: data.last_purchase_price / data.last_purchase_qty });
  });
  app.put('/api/materials/:id', requireService, requireUser, async (req, res) => {
    const body = req.body ?? {};
    const patch = Object.fromEntries(['name', 'unit', 'current_stock', 'last_purchase_price', 'last_purchase_qty']
      .filter(key => key in body).map(key => [key, body[key]]));
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No hay cambios válidos.' });
    if (('name' in patch && (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.trim().length > 120)) ||
        ('unit' in patch && !['m', 'un', 'g'].includes(patch.unit)) ||
        ['current_stock', 'last_purchase_price', 'last_purchase_qty'].some(key =>
          key in patch && (!Number.isFinite(patch[key]) || patch[key] < 0 || (key === 'last_purchase_qty' && patch[key] === 0)))) {
      return res.status(400).json({ error: 'Datos del material inválidos.' });
    }
    const { data, error } = await adminClient.rpc('update_material_with_movement', {
      p_id: req.params.id, p_patch: patch
    });
    if (fail(res, error)) return;
    if (!data) return res.status(404).json({ error: 'No existe.' });
    res.json({ ...data, unit_cost: data.last_purchase_qty > 0 ? data.last_purchase_price / data.last_purchase_qty : 0 });
  });
  app.delete('/api/materials/:id', requireService, requireUser, async (req, res) => {
    const { error } = await adminClient.from('materials').delete().eq('id', req.params.id);
    if (fail(res, error)) return;
    res.status(204).end();
  });

  app.get('/api/products', requireService, requireUser, async (_req, res) => {
    const { data: products, error } = await adminClient.from('products').select('*').order('name');
    if (fail(res, error)) return;
    const { data: recipes, error: recipeError } = await adminClient.from('recipe_items')
      .select('product_id,material_id,quantity,materials(name,unit)');
    if (fail(res, recipeError)) return;
    res.json(products.map(product => ({
      ...product, recipe: recipes.filter(item => item.product_id === product.id).map(item => ({
        material_id: item.material_id, quantity: item.quantity,
        name: item.materials.name, unit: item.materials.unit
      }))
    })));
  });
  app.post('/api/products', requireService, requireUser, async (req, res) => {
    const input = req.body;
    if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 120 ||
        !['pct', 'fixed'].includes(input.profit_type ?? 'pct') ||
        ['labor_cost', 'other_cost', 'profit_value'].some(key =>
          key in input && (!Number.isFinite(input[key]) || input[key] < 0)) ||
        (input.recipe !== undefined && (!Array.isArray(input.recipe) || input.recipe.some(item =>
          !item || typeof item.material_id !== 'string' ||
          !/^[0-9a-f-]{36}$/i.test(item.material_id) ||
          !Number.isFinite(item.quantity) || item.quantity <= 0)))) {
      return res.status(400).json({ error: 'Datos de producto o receta inválidos.' });
    }
    const { data, error } = await adminClient.rpc('create_product_with_recipe', { p_input: input });
    if (fail(res, error)) return;
    res.status(201).json(data);
  });
  app.post('/api/production', requireService, requireUser, async (req, res) => {
    const { product_id, quantity } = req.body ?? {};
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000000) {
      return res.status(400).json({ error: 'quantity debe ser un entero entre 1 y 1000000.' });
    }
    const { data, error } = await adminClient.rpc('produce_product', {
      p_product_id: product_id, p_quantity: quantity, p_user_id: req.authUser.id
    });
    if (fail(res, error)) return;
    if (data?.error) return res.status(data.error === 'Producto inexistente' ? 404 : 409).json({ error: data.error });
    res.status(201).json({ produced: quantity });
  });
  app.get('/api/movements', requireService, requireUser, async (_req, res) => {
    const { data, error } = await adminClient.from('stock_movements')
      .select('*,materials(name)').order('created_at', { ascending: false }).limit(200);
    if (fail(res, error)) return;
    res.json(data.map(row => ({ ...row, material_name: row.materials.name })));
  });

  app.post('/api/photos', requireService, requireUser, async (req, res) => {
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
      return res.status(400).json({ error: 'La foto tiene que ser JPEG.' });
    }
    const { count, error: countError } = await adminClient.from('photos')
      .select('id', { count: 'exact', head: true });
    if (fail(res, countError)) return;
    if (count >= 1000) return res.status(409).json({ error: 'Hay demasiadas fotos guardadas.' });
    const id = crypto.randomUUID();
    const objectPath = `${req.authUser.id}/${id}.jpg`;
    const { error: uploadError } = await adminClient.storage.from('photos')
      .upload(objectPath, data, { contentType: 'image/jpeg', upsert: false });
    if (fail(res, uploadError)) return;
    const { error } = await adminClient.from('photos').insert({ id, object_path: objectPath, uploaded_by: req.authUser.id });
    if (fail(res, error)) return;
    res.status(201).json({ id });
  });
  app.get('/api/photos/:id', requireService, requireUser, async (req, res) => {
    const { data: photo, error } = await adminClient.from('photos').select('object_path').eq('id', req.params.id).maybeSingle();
    if (fail(res, error)) return;
    if (!photo) return res.status(404).end();
    const { data, error: downloadError } = await adminClient.storage.from('photos').download(photo.object_path);
    if (fail(res, downloadError)) return;
    res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' });
    res.send(Buffer.from(await data.arrayBuffer()));
  });

  app.use((err, _req, res, _next) => {
    console.error('Request failed:', err);
    const status = err.status || 500;
    const message = status === 413 ? 'Solicitud demasiado grande.' :
      status < 500 ? 'Solicitud inválida.' : 'Error interno.';
    res.status(status).json({ error: message });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const app = createApp({ ...clientsFromEnv() });
    const port = Number(process.env.PORT || 8080);
    app.listen(port, () => console.log(`Regalitos Express escuchando en :${port}`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

export { clientsFromEnv, createApp };
