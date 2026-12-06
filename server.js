const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);

// ================= GÜVENLİK: CORS =================
const ALLOWED_ORIGINS = new Set([
  'https://yutepia.com',
  'https://www.yutepia.com',
  ...(process.env.EXTRA_ORIGINS ? process.env.EXTRA_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : [])
]);
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.has(origin) || /^https:\/\/[a-z0-9-]+\.yutepia\.workers\.dev$/i.test(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
    return cb(null, false);
  }
}));
app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 55 * 1024 * 1024 } });
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const voiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const MAX_USER_QUOTA_BYTES = 50 * 1024 * 1024;
const DEFAULT_BIO = 'No bio yet.';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

// Başlangıçta anahtarın rolünü logla (anahtarın kendisi loglanmaz)
try {
  const payload = JSON.parse(Buffer.from(String(process.env.SUPABASE_KEY || '').split('.')[1] || '', 'base64').toString('utf8'));
  console.log(`[guvenlik] SUPABASE_KEY rolü: ${payload.role || 'bilinmiyor'}`);
} catch (e) {
  console.log('[guvenlik] SUPABASE_KEY rolü: JWT değil (yeni tip anahtar olabilir)');
}

const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY, secretAccessKey: process.env.R2_SECRET_KEY }
});
const R2_PUBLIC_URL = String(process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');

const knownProfileUsers = new Set();
const gifSearchCache = new Map();
const groupLastReadCache = new Map();
let onlineUsersCache = { data: null, expires: 0 };

// ================= YARDIMCILAR =================
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const isPosInt = (v) => /^\d{1,12}$/.test(String(v ?? ''));

function cleanFileName(name) { return (name || 'dosya').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120); }
function cleanText(str, max) {
  return String(str ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}
function defaultAvatar(name) {
  return `https://api.dicebear.com/9.x/lorelei/svg?seed=${encodeURIComponent(name || 'Uye')}&backgroundColor=72c7ff`;
}
function isAllowedImage(file) { return file && /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(file.mimetype); }
function isAllowedAudio(file) { return file && /^audio\//i.test(file.mimetype) && !/svg|html|xml/i.test(file.mimetype); }

async function fetchWithTimeout(url, options = {}, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

function deleteR2(key) {
  if (!key) return Promise.resolve();
  return s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key })).catch(() => {});
}

// ================= GÜVENLİK: BASİT HIZ SINIRLAYICI =================
const rateBuckets = new Map();
function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    const key = `${name}|${req.userId || req.ip}`;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > max) return res.status(429).json({ error: 'Too many requests, please wait a moment.' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, b] of rateBuckets) if (now > b.reset) rateBuckets.delete(k); }, 60000).unref();

// ================= GÜVENLİK: KİMLİK DOĞRULAMA =================
const tokenCache = new Map();
async function resolveUser(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  const cached = tokenCache.get(token);
  if (cached && Date.now() < cached.expires) return cached.user;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    tokenCache.set(token, { user: data.user, expires: Date.now() + 60000 });
    if (tokenCache.size > 5000) tokenCache.clear();
    return data.user;
  } catch (e) { return null; }
}
async function requireAuth(req, res, next) {
  const user = await resolveUser(req);
  if (!user) return res.status(401).json({ error: 'Session invalid, please log in again.' });
  req.user = user; req.userId = user.id;
  next();
}
async function optionalAuth(req, res, next) {
  const user = await resolveUser(req);
  if (user) { req.user = user; req.userId = user.id; }
  next();
}

async function areFriends(a, b) {
  if (!isUuid(a) || !isUuid(b)) return false;
  const { data } = await supabase.from('friendships').select('id')
    .eq('status', 'accepted')
    .or(`and(sender_id.eq.${a},receiver_id.eq.${b}),and(sender_id.eq.${b},receiver_id.eq.${a})`)
    .limit(1);
  return Boolean(data && data.length);
}
async function isGroupMember(userId, groupId) {
  if (!isUuid(userId) || !isPosInt(groupId)) return false;
  const { data } = await supabase.from('chat_group_members').select('user_id').eq('group_id', groupId).eq('user_id', userId).limit(1);
  return Boolean(data && data.length);
}

// ================= MÜZİK VE KOTA =================
app.get('/songs', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('songs')
    .select('id, user_id, title, url, file_key, file_size, sort_order')
    .eq('user_id', req.userId)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true });
  if (error) return res.status(500).json({ error: 'Could not load songs.' });
  const totalBytes = (data || []).reduce((acc, item) => acc + (Number(item.file_size) || 0), 0);
  res.json({ songs: data || [], totalBytes, maxBytes: MAX_USER_QUOTA_BYTES });
});

app.post('/upload', requireAuth, rateLimit('upload', 20, 10 * 60000), upload.single('music'), async (req, res) => {
  const userId = req.userId;
  if (!req.file) return res.status(400).json({ error: 'No file selected.' });
  if (!isAllowedAudio(req.file)) return res.status(400).json({ error: 'Only audio files can be uploaded.' });
  try {
    const { data: existingSongs } = await supabase.from('songs').select('file_size, sort_order').eq('user_id', userId);
    const usedBytes = (existingSongs || []).reduce((acc, s) => acc + (Number(s.file_size) || 0), 0);
    if (usedBytes + req.file.size > MAX_USER_QUOTA_BYTES) return res.status(400).json({ error: '50 MB limit reached!' });

    const maxOrder = (existingSongs && existingSongs.length > 0)
      ? Math.max(...existingSongs.map(s => Number(s.sort_order) || 0)) + 1
      : 0;
    const fileKey = `music/${userId}/${Date.now()}-${cleanFileName(req.file.originalname)}`;

    await s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: fileKey, Body: req.file.buffer, ContentType: req.file.mimetype }));
    const publicUrl = `${R2_PUBLIC_URL}/${fileKey}`;

    const { data, error } = await supabase
      .from('songs')
      .insert([{ title: cleanText(req.file.originalname, 150) || 'Song', url: publicUrl, user_id: userId, file_key: fileKey, file_size: req.file.size, sort_order: maxOrder }])
      .select();
    if (error) throw error;
    res.json({ message: 'Uploaded!', song: data[0] });
  } catch (err) { res.status(500).json({ error: 'Upload failed.' }); }
});

app.post('/songs/reorder', requireAuth, async (req, res) => {
  const { orderedIds } = req.body;
  if (!Array.isArray(orderedIds) || orderedIds.length > 500 || !orderedIds.every(isPosInt)) return res.status(400).json({ error: 'Invalid data.' });
  try {
    await Promise.all(orderedIds.map((songId, index) => supabase.from('songs').update({ sort_order: index }).eq('id', songId).eq('user_id', req.userId)));
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Could not save the order.' }); }
});

app.delete('/songs/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!isPosInt(id)) return res.status(400).json({ error: 'Invalid ID' });
  try {
    const { data: song } = await supabase.from('songs').select('id, file_key').eq('id', id).eq('user_id', req.userId).maybeSingle();
    if (!song) return res.status(404).json({ error: 'Not found' });
    await Promise.all([
      deleteR2(song.file_key),
      supabase.from('songs').delete().eq('id', id).eq('user_id', req.userId)
    ]);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: 'Could not delete.' }); }
});

// ================= PROFİL YÖNETİMİ =================
app.get('/profile-settings', requireAuth, async (req, res) => {
  const userId = req.userId;
  try {
    const [{ data }, { data: prof }] = await Promise.all([
      supabase.from('user_backgrounds').select('*').eq('user_id', userId).maybeSingle(),
      supabase.from('profiles').select('id, display_name, bio').eq('user_id', userId).maybeSingle()
    ]);
    if (prof) knownProfileUsers.add(userId);
    res.json({
      displayName: prof?.display_name || null,
      profileId: prof?.id || null,
      bio: prof?.bio || '',
      bgUrl: data?.bg_url || null,
      chatBgUrl: data?.chat_bg_url || null,
      avatarUrl: data?.avatar_url || null,
      panelColor: data?.panel_color || '#73c8fa',
      panelOpacity: data?.panel_opacity !== null && data?.panel_opacity !== undefined ? Number(data.panel_opacity) : 0.48,
      bgOpacity: data?.bg_opacity !== null && data?.bg_opacity !== undefined ? Number(data.bg_opacity) : 1.0,
      bgBlur: data?.bg_blur !== null && data?.bg_blur !== undefined ? Number(data.bg_blur) : 0,
      autoPlay: data?.auto_play === true
    });
  } catch (err) { res.json({}); }
});

app.post('/profile/bio', requireAuth, rateLimit('bio', 20, 60000), async (req, res) => {
  const cleanBio = cleanText(req.body.bio, 300);
  try {
    const finalBio = cleanBio || DEFAULT_BIO;
    const { error } = await supabase.from('profiles').update({ bio: finalBio }).eq('user_id', req.userId);
    if (error) throw error;
    res.json({ success: true, bio: finalBio });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

const USERNAME_RE = /^[\p{L}\p{N}_.\- ]{3,20}$/u;
app.post('/username', requireAuth, rateLimit('username', 10, 60000), async (req, res) => {
  const cleanName = cleanText(req.body.username, 40);
  if (!cleanName) return res.status(400).json({ error: 'Username cannot be empty.' });
  if (cleanName.length < 3 || cleanName.length > 20) return res.status(400).json({ error: 'Must be between 3 and 20 characters.' });
  if (!USERNAME_RE.test(cleanName)) return res.status(400).json({ error: 'Only letters, numbers, spaces, _ . - are allowed.' });

  try {
    const pattern = cleanName.replace(/[\\%_]/g, m => '\\' + m);
    const { data: existing } = await supabase.from('profiles').select('user_id, display_name').ilike('display_name', pattern);
    const isTaken = existing && existing.some(p => p.user_id !== req.userId && p.display_name && p.display_name.toLowerCase() === cleanName.toLowerCase());
    if (isTaken) return res.status(400).json({ error: 'This username is already taken!' });

    const { error } = await supabase.from('profiles').update({ display_name: cleanName }).eq('user_id', req.userId);
    if (error) throw error;
    onlineUsersCache.expires = 0;
    res.json({ success: true, displayName: cleanName });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

app.post('/background', requireAuth, rateLimit('img', 30, 10 * 60000), imageUpload.single('background'), async (req, res) => {
  const userId = req.userId;
  if (!req.file) return res.status(400).json({ error: 'No file selected.' });
  if (!isAllowedImage(req.file)) return res.status(400).json({ error: 'Only image files can be uploaded.' });
  try {
    const { data: oldData } = await supabase.from('user_backgrounds').select('file_key').eq('user_id', userId).maybeSingle();
    const fileKey = `backgrounds/${userId}/${Date.now()}-${cleanFileName(req.file.originalname)}`;
    await Promise.all([
      deleteR2(oldData?.file_key),
      s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: fileKey, Body: req.file.buffer, ContentType: req.file.mimetype }))
    ]);
    const publicUrl = `${R2_PUBLIC_URL}/${fileKey}`;
    await supabase.from('user_backgrounds').upsert({ user_id: userId, bg_url: publicUrl, file_key: fileKey }, { onConflict: 'user_id' });
    res.json({ bgUrl: publicUrl });
  } catch (err) { res.status(500).json({ error: 'Could not upload.' }); }
});

app.post('/avatar', requireAuth, rateLimit('img', 30, 10 * 60000), imageUpload.single('avatar'), async (req, res) => {
  const userId = req.userId;
  if (!req.file) return res.status(400).json({ error: 'No file selected.' });
  if (!isAllowedImage(req.file)) return res.status(400).json({ error: 'Only image files can be uploaded.' });
  try {
    const { data: oldData } = await supabase.from('user_backgrounds').select('avatar_key').eq('user_id', userId).maybeSingle();
    const avatarKey = `avatars/${userId}/${Date.now()}-${cleanFileName(req.file.originalname)}`;
    await Promise.all([
      deleteR2(oldData?.avatar_key),
      s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: avatarKey, Body: req.file.buffer, ContentType: req.file.mimetype }))
    ]);
    const publicUrl = `${R2_PUBLIC_URL}/${avatarKey}`;
    await supabase.from('user_backgrounds').upsert({ user_id: userId, avatar_url: publicUrl, avatar_key: avatarKey }, { onConflict: 'user_id' });
    onlineUsersCache.expires = 0;
    res.json({ avatarUrl: publicUrl });
  } catch (err) { res.status(500).json({ error: 'Could not upload.' }); }
});

const HEX_RE = /^#[0-9a-f]{6}$/i;
const clampNum = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
app.post('/theme', requireAuth, async (req, res) => {
  const { panelColor, panelOpacity, bgOpacity, bgBlur, autoPlay } = req.body;
  const updatePayload = {
    user_id: req.userId,
    panel_color: HEX_RE.test(panelColor || '') ? panelColor : '#73c8fa',
    panel_opacity: clampNum(panelOpacity, 0, 1, 0.48),
    bg_opacity: clampNum(bgOpacity, 0, 1, 1.0),
    bg_blur: clampNum(bgBlur, 0, 25, 0)
  };
  if (autoPlay !== undefined) updatePayload.auto_play = Boolean(autoPlay);
  const { error } = await supabase.from('user_backgrounds').upsert(updatePayload, { onConflict: 'user_id' });
  if (error) return res.status(500).json({ error: 'Could not save.' });
  res.json({ success: true });
});

function defaultNameFor(user) {
  const base = cleanText(String(user?.email || '').split('@')[0], 20).replace(/[^\p{L}\p{N}_.\-]/gu, '');
  return base.length >= 3 ? base : 'Member';
}

app.get('/my-profile-id', requireAuth, async (req, res) => {
  const userId = req.userId;
  let { data } = await supabase.from('profiles').select('id, display_name').eq('user_id', userId).maybeSingle();
  if (!data) {
    const { data: inserted } = await supabase.from('profiles').insert([{ user_id: userId, display_name: defaultNameFor(req.user) }]).select('id, display_name').maybeSingle();
    data = inserted;
  }
  if (!data) return res.status(404).json({ error: 'Not found' });
  knownProfileUsers.add(userId);
  res.json({ profileId: data.id, displayName: data.display_name });
});

app.get('/user-profile/:id', optionalAuth, async (req, res) => {
  const shortId = req.params.id;
  if (!isPosInt(shortId)) return res.status(400).json({ error: 'Invalid ID' });
  const viewerId = req.userId || null;

  const { data: profile } = await supabase.from('profiles').select('id, user_id, display_name, bio, created_at').eq('id', shortId).maybeSingle();
  if (!profile) return res.status(404).json({ error: 'Not found' });
  const realUserId = profile.user_id;

  const queries = [
    supabase.from('user_backgrounds').select('avatar_url, bg_url, panel_color, panel_opacity, bg_opacity, bg_blur, auto_play').eq('user_id', realUserId).maybeSingle(),
    supabase.from('songs').select('id, title, url, file_size, sort_order').eq('user_id', realUserId).order('sort_order', { ascending: true }).order('id', { ascending: true })
  ];

  if (viewerId) {
    queries.push(supabase.from('user_backgrounds').select('auto_play').eq('user_id', viewerId).maybeSingle());
    if (viewerId !== realUserId && isUuid(realUserId)) {
      queries.push(supabase.from('friendships').select('status').or(`and(sender_id.eq.${viewerId},receiver_id.eq.${realUserId}),and(sender_id.eq.${realUserId},receiver_id.eq.${viewerId})`).limit(1).maybeSingle());
    }
  }

  const results = await Promise.all(queries);
  const settings = results[0]?.data || null;
  const songs = results[1]?.data || [];
  const viewerSettings = viewerId ? results[2]?.data : null;
  const rel = (viewerId && viewerId !== realUserId) ? results[3]?.data : null;

  res.json({
    realUserId,
    isOwner: Boolean(viewerId && viewerId === realUserId),
    displayName: profile.display_name,
    createdAt: profile.created_at,
    bio: profile.bio || DEFAULT_BIO,
    friendshipStatus: (rel && rel.status) ? rel.status : 'none',
    viewerAutoPlay: viewerSettings?.auto_play === true,
    ownerAutoPlay: settings?.auto_play === true,
    avatarUrl: settings?.avatar_url || defaultAvatar(profile.display_name || 'Anon'),
    bgUrl: settings?.bg_url || '/arkaplan.jpg',
    panelColor: settings?.panel_color || '#73c8fa',
    panelOpacity: settings?.panel_opacity !== null && settings?.panel_opacity !== undefined ? Number(settings.panel_opacity) : 0.48,
    bgOpacity: settings?.bg_opacity !== null && settings?.bg_opacity !== undefined ? Number(settings.bg_opacity) : 1.0,
    bgBlur: settings?.bg_blur !== null && settings?.bg_blur !== undefined ? Number(settings.bg_blur) : 0,
    songs
  });
});

// ================= ARKADAŞLIK VE AKTİFLİK =================
app.post('/ping', requireAuth, async (req, res) => {
  const userId = req.userId;
  const nowIso = new Date().toISOString();
  if (knownProfileUsers.has(userId)) {
    await supabase.from('profiles').update({ last_seen: nowIso }).eq('user_id', userId);
    return res.json({ success: true });
  }

  const defaultName = defaultNameFor(req.user);
  const { data: existingProf } = await supabase.from('profiles').select('id, display_name').eq('user_id', userId).maybeSingle();
  if (!existingProf) {
    await supabase.from('profiles').insert([{ user_id: userId, display_name: defaultName, last_seen: nowIso }]);
  } else {
    const updateObj = { last_seen: nowIso };
    if (!existingProf.display_name) updateObj.display_name = defaultName;
    await supabase.from('profiles').update(updateObj).eq('user_id', userId);
  }
  knownProfileUsers.add(userId);
  res.json({ success: true });
});

app.post('/logout', requireAuth, async (req, res) => {
  const pastDate = new Date(Date.now() - 10 * 60000).toISOString();
  await supabase.from('profiles').update({ last_seen: pastDate }).eq('user_id', req.userId);
  onlineUsersCache.expires = 0;
  res.json({ success: true });
});

app.get('/online-users', async (req, res) => {
  if (onlineUsersCache.data && Date.now() < onlineUsersCache.expires) return res.json(onlineUsersCache.data);
  const twoMinsAgo = new Date(Date.now() - 2 * 60000).toISOString();
  const { data: profiles } = await supabase.from('profiles').select('user_id, display_name, id').gte('last_seen', twoMinsAgo).limit(80);
  if (!profiles || profiles.length === 0) {
    onlineUsersCache = { data: [], expires: Date.now() + 8000 };
    return res.json([]);
  }
  const userIds = profiles.map(p => p.user_id);
  const { data: bgs } = await supabase.from('user_backgrounds').select('user_id, avatar_url').in('user_id', userIds);
  const bgMap = {}; (bgs || []).forEach(b => { bgMap[b.user_id] = b.avatar_url; });
  const result = profiles.map(p => ({ ...p, avatar_url: bgMap[p.user_id] || defaultAvatar(p.display_name) }));
  onlineUsersCache = { data: result, expires: Date.now() + 8000 };
  res.json(result);
});

app.post('/friends/request', requireAuth, rateLimit('friendreq', 30, 10 * 60000), async (req, res) => {
  const senderId = req.userId;
  const { receiverId } = req.body;
  if (!isUuid(receiverId)) return res.status(400).json({ error: 'Missing information.' });
  if (senderId === receiverId) return res.status(400).json({ error: 'You cannot send a request to yourself.' });

  const { data: target } = await supabase.from('profiles').select('user_id').eq('user_id', receiverId).maybeSingle();
  if (!target) return res.status(404).json({ error: 'User not found.' });

  const { data: existing } = await supabase.from('friendships').select('id, status').or(`and(sender_id.eq.${senderId},receiver_id.eq.${receiverId}),and(sender_id.eq.${receiverId},receiver_id.eq.${senderId})`);
  const record = existing && existing.length > 0 ? existing[0] : null;

  if (record) {
    if (record.status === 'pending') return res.status(400).json({ error: 'There is already a pending request.' });
    if (record.status === 'accepted') return res.status(400).json({ error: 'You are already friends.' });
    if (record.status === 'rejected') await supabase.from('friendships').delete().eq('id', record.id);
  }
  const { error } = await supabase.from('friendships').insert({ sender_id: senderId, receiver_id: receiverId, status: 'pending' });
  if (error) return res.status(500).json({ error: 'Could not send the request.' });
  res.json({ success: true });
});

app.post('/friends/remove', requireAuth, async (req, res) => {
  const userId = req.userId;
  const { friendId } = req.body;
  if (!isUuid(friendId)) return res.status(400).json({ error: 'Missing information.' });
  try {
    await Promise.all([
      supabase.from('friendships').delete().eq('sender_id', userId).eq('receiver_id', friendId),
      supabase.from('friendships').delete().eq('sender_id', friendId).eq('receiver_id', userId)
    ]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Something went wrong.' }); }
});

app.get('/friends/requests/:userId', requireAuth, async (req, res) => {
  const userId = req.userId;
  const { data, error } = await supabase.from('friendships').select('id, sender_id').eq('receiver_id', userId).eq('status', 'pending');
  if (error || !data || data.length === 0) return res.json([]);

  const senderIds = data.map(d => d.sender_id);
  const [{ data: profiles }, { data: bgs }] = await Promise.all([
    supabase.from('profiles').select('user_id, display_name').in('user_id', senderIds),
    supabase.from('user_backgrounds').select('user_id, avatar_url').in('user_id', senderIds)
  ]);
  const profMap = {}; (profiles || []).forEach(p => { profMap[p.user_id] = p.display_name; });
  const bgMap = {}; (bgs || []).forEach(b => { bgMap[b.user_id] = b.avatar_url; });

  res.json(data.map(reqItem => ({
    id: reqItem.id,
    sender_id: reqItem.sender_id,
    display_name: profMap[reqItem.sender_id] || 'Mystery Member',
    avatar_url: bgMap[reqItem.sender_id] || defaultAvatar('Anon')
  })));
});

app.post('/friends/respond', requireAuth, async (req, res) => {
  const { requestId, status } = req.body;
  if (!isPosInt(requestId) || !['accepted', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid request.' });
  const { data: fr } = await supabase.from('friendships').select('id, receiver_id, status').eq('id', requestId).maybeSingle();
  if (!fr || fr.receiver_id !== req.userId || fr.status !== 'pending') return res.status(403).json({ error: 'You cannot respond to this request.' });

  const { error } = status === 'rejected'
    ? await supabase.from('friendships').delete().eq('id', requestId)
    : await supabase.from('friendships').update({ status: 'accepted' }).eq('id', requestId);
  if (error) return res.status(500).json({ error: 'Something went wrong.' });
  res.json({ success: true });
});

// Tanıyor olabileceğin kişiler: en az 1 ortak arkadaş, çoktan aza sıralı.
app.get('/friends-suggestions', requireAuth, rateLimit('suggest', 30, 60000), async (req, res) => {
  const me = req.userId;
  try {
    const { data: mine } = await supabase.from('friendships').select('sender_id, receiver_id, status').or(`sender_id.eq.${me},receiver_id.eq.${me}`);
    const myFriends = new Set(); const pendingWith = {};
    (mine || []).forEach(r => {
      const other = r.sender_id === me ? r.receiver_id : r.sender_id;
      if (r.status === 'accepted') myFriends.add(other);
      else if (r.status === 'pending') pendingWith[other] = r.sender_id === me ? 'sent' : 'received';
    });
    if (myFriends.size === 0) return res.json([]);
    const ids = [...myFriends];
    const [{ data: a }, { data: b }] = await Promise.all([
      supabase.from('friendships').select('sender_id, receiver_id').eq('status', 'accepted').in('sender_id', ids),
      supabase.from('friendships').select('sender_id, receiver_id').eq('status', 'accepted').in('receiver_id', ids)
    ]);
    const counts = {}; const seen = new Set();
    [...(a || []), ...(b || [])].forEach(r => {
      const key = r.sender_id + '|' + r.receiver_id; if (seen.has(key)) return; seen.add(key);
      [[r.sender_id, r.receiver_id], [r.receiver_id, r.sender_id]].forEach(([friend, cand]) => {
        if (!myFriends.has(friend) || cand === me || myFriends.has(cand)) return;
        counts[cand] = (counts[cand] || 0) + 1;
      });
    });
    const candIds = Object.keys(counts).sort((x, y) => counts[y] - counts[x]).slice(0, 100);
    if (candIds.length === 0) return res.json([]);
    const [{ data: profiles }, { data: bgs }] = await Promise.all([
      supabase.from('profiles').select('user_id, display_name, id').in('user_id', candIds),
      supabase.from('user_backgrounds').select('user_id, avatar_url').in('user_id', candIds)
    ]);
    const profMap = {}; (profiles || []).forEach(p => { profMap[p.user_id] = p; });
    const bgMap = {}; (bgs || []).forEach(x => { bgMap[x.user_id] = x.avatar_url; });
    res.json(candIds.filter(id => profMap[id]).map(id => ({
      user_id: id,
      profile_id: profMap[id].id,
      display_name: profMap[id].display_name || 'Member',
      avatar_url: bgMap[id] || defaultAvatar(profMap[id].display_name),
      mutual_count: counts[id],
      pending: pendingWith[id] || null
    })));
  } catch (e) { res.status(500).json({ error: 'Could not load suggestions.' }); }
});

// Kendi listen: okunmamış sayıları dahil. Başkasının listesi: sadece herkese açık bilgiler.
app.get('/friends/:userId', optionalAuth, async (req, res) => {
  const { userId } = req.params;
  if (!isUuid(userId)) return res.json([]);
  const isSelf = req.userId === userId;

  const { data } = await supabase.from('friendships').select('sender_id, receiver_id').eq('status', 'accepted').or(`sender_id.eq.${userId},receiver_id.eq.${userId}`);
  if (!data || data.length === 0) return res.json([]);

  const friendIds = data.map(d => d.sender_id === userId ? d.receiver_id : d.sender_id);

  const [{ data: profiles }, { data: bgs }, msgRes] = await Promise.all([
    supabase.from('profiles').select('user_id, display_name, id, last_seen').in('user_id', friendIds),
    supabase.from('user_backgrounds').select('user_id, avatar_url').in('user_id', friendIds),
    isSelf
      ? supabase.from('messages').select('sender_id, receiver_id, group_id, created_at, is_read').is('group_id', null).or(`sender_id.eq.${userId},receiver_id.eq.${userId}`).order('created_at', { ascending: false }).limit(400)
      : Promise.resolve({ data: [] })
  ]);
  const recentMsgs = msgRes?.data || [];

  const lastMsgMap = {}; const unreadFromMap = {};
  for (const m of recentMsgs) {
    if (m.group_id) continue;
    const otherId = m.sender_id === userId ? m.receiver_id : m.sender_id;
    if (otherId && !lastMsgMap[otherId]) lastMsgMap[otherId] = m.created_at;
    if (m.receiver_id === userId && m.is_read === false) unreadFromMap[m.sender_id] = (unreadFromMap[m.sender_id] || 0) + 1;
  }

  const profMap = {}; (profiles || []).forEach(p => { profMap[p.user_id] = p; });
  const bgMap = {}; (bgs || []).forEach(b => { bgMap[b.user_id] = b.avatar_url; });
  const twoMinsAgo = new Date(Date.now() - 2 * 60000).toISOString();

  res.json(friendIds.map(fid => {
    const prof = profMap[fid];
    if (!prof) return null;
    return {
      user_id: fid,
      profile_id: prof.id,
      display_name: prof.display_name || 'Member',
      avatar_url: bgMap[fid] || defaultAvatar(prof.display_name),
      is_online: prof.last_seen > twoMinsAgo,
      last_message_at: isSelf ? (lastMsgMap[fid] || null) : null,
      unread_count: isSelf ? (unreadFromMap[fid] || 0) : 0
    };
  }).filter(Boolean));
});

// ================= ÇOK KATMANLI GIF MOTORU =================
app.get('/chat/gifs', rateLimit('gif', 60, 60000), async (req, res) => {
  const q = cleanText(req.query.q, 60).toLowerCase();
  const cacheKey = q || '__trending__';
  const cached = gifSearchCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) return res.json({ gifs: cached.gifs });

  const collectedUrls = [];
  const addUniqueUrl = (u) => {
    if (u && typeof u === 'string' && isAllowedGifUrl(u) && !collectedUrls.includes(u)) collectedUrls.push(u);
  };

  try {
    const tenorApiUrl = q
      ? `https://g.tenor.com/v1/search?q=${encodeURIComponent(q)}&key=LIVDSRZULELA&limit=28&media_filter=minimal`
      : `https://g.tenor.com/v1/trending?key=LIVDSRZULELA&limit=28&media_filter=minimal`;
    const tRes = await fetchWithTimeout(tenorApiUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, 2800);
    if (tRes.ok) {
      const tJson = await tRes.json();
      (tJson.results || []).forEach(item => {
        const media = item.media && item.media[0];
        if (media) addUniqueUrl(media.tinygif?.url || media.gif?.url || media.nanogif?.url);
      });
    }
  } catch (e) {}

  if (collectedUrls.length < 6) {
    try {
      const searchSlug = q ? encodeURIComponent(q.replace(/\s+/g, '-')) : 'anime-happy';
      const webRes = await fetchWithTimeout(`https://tenor.com/search/${searchSlug}-gifs`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml' }
      }, 3500);
      if (webRes.ok) {
        const html = await webRes.text();
        (html.match(/https:\/\/media1?\.tenor\.com\/(?:m|images)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+\.gif/g) || []).forEach(addUniqueUrl);
      }
    } catch (e) {}
  }

  if (collectedUrls.length < 6 && process.env.GIPHY_API_KEY && process.env.GIPHY_API_KEY !== 'dc6zaTOxFJmzC') {
    try {
      const giphyKey = process.env.GIPHY_API_KEY;
      const giphyUrl = q
        ? `https://api.giphy.com/v1/gifs/search?api_key=${giphyKey}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13`
        : `https://api.giphy.com/v1/gifs/trending?api_key=${giphyKey}&limit=24&rating=pg-13`;
      const gRes = await fetchWithTimeout(giphyUrl, {}, 2800);
      if (gRes.ok) {
        const gJson = await gRes.json();
        (gJson.data || []).forEach(item => addUniqueUrl(item.images?.fixed_height_small?.url || item.images?.fixed_height?.url || item.images?.original?.url));
      }
    } catch (e) {}
  }

  const finalGifs = collectedUrls.slice(0, 30);
  if (finalGifs.length > 0) {
    gifSearchCache.set(cacheKey, { gifs: finalGifs, expires: Date.now() + 5 * 60000 });
    if (gifSearchCache.size > 500) gifSearchCache.clear();
  }
  res.json({ gifs: finalGifs });
});

// ================= SOHBET VE GRUP SİSTEMİ =================
function isAllowedGifUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    return /(^|\.)giphy\.com$/i.test(url.hostname) || /(^|\.)tenor\.com$/i.test(url.hostname);
  } catch (e) { return false; }
}
function isOwnR2Url(u, prefix) {
  if (!R2_PUBLIC_URL || typeof u !== 'string') return false;
  return u.startsWith(`${R2_PUBLIC_URL}/${prefix}`) && !/["'<>\s\\]/.test(u);
}

app.post('/chat/mark-read', requireAuth, async (req, res) => {
  const { senderId } = req.body;
  if (!isUuid(senderId)) return res.json({ success: false });
  try {
    await supabase.from('messages').update({ is_read: true }).eq('receiver_id', req.userId).eq('sender_id', senderId).eq('is_read', false);
  } catch (err) {}
  res.json({ success: true });
});

app.post('/chat/groups/create', requireAuth, rateLimit('groupcreate', 10, 10 * 60000), async (req, res) => {
  const creatorId = req.userId;
  const { name, memberIds } = req.body;
  const cleanName = cleanText(name, 35);
  if (!cleanName) return res.status(400).json({ error: 'Group name is required.' });
  const avatarUrl = `https://api.dicebear.com/9.x/shapes/svg?seed=${encodeURIComponent(cleanName)}&backgroundColor=72c7ff`;

  try {
    // Sadece kabul edilmiş arkadaşlar gruba eklenebilir
    const requested = Array.from(new Set((Array.isArray(memberIds) ? memberIds : []).filter(isUuid))).slice(0, 100);
    let allowed = [];
    if (requested.length > 0) {
      const { data: fr } = await supabase.from('friendships').select('sender_id, receiver_id').eq('status', 'accepted').or(`sender_id.eq.${creatorId},receiver_id.eq.${creatorId}`);
      const friendSet = new Set((fr || []).map(f => f.sender_id === creatorId ? f.receiver_id : f.sender_id));
      allowed = requested.filter(id => friendSet.has(id));
    }

    const { data: group, error: gErr } = await supabase.from('chat_groups').insert([{ name: cleanName, avatar_url: avatarUrl, created_by: creatorId }]).select().single();
    if (gErr) throw gErr;
    const allMembers = Array.from(new Set([creatorId, ...allowed]));
    const nowIso = new Date().toISOString();
    const memberRows = allMembers.map(uid => {
      groupLastReadCache.set(`${uid}_${group.id}`, nowIso);
      return { group_id: group.id, user_id: uid };
    });
    await supabase.from('chat_group_members').insert(memberRows);
    res.json({ success: true, group });
  } catch (err) { res.status(500).json({ error: 'Could not create the group.' }); }
});

app.post('/chat/groups/mark-read', requireAuth, async (req, res) => {
  const { groupId } = req.body;
  if (!isPosInt(groupId)) return res.json({ success: false });
  const nowIso = new Date().toISOString();
  groupLastReadCache.set(`${req.userId}_${groupId}`, nowIso);
  try {
    await supabase.from('chat_group_members').update({ last_read_at: nowIso }).eq('user_id', req.userId).eq('group_id', groupId);
  } catch (err) {}
  res.json({ success: true });
});

app.get('/chat/groups/:userId', requireAuth, async (req, res) => {
  const userId = req.userId;
  try {
    const { data: memberships } = await supabase.from('chat_group_members').select('*').eq('user_id', userId);
    if (!memberships || memberships.length === 0) return res.json([]);

    const groupIds = memberships.map(m => m.group_id);
    const lastReadMap = {};
    memberships.forEach(m => {
      const cachedRead = groupLastReadCache.get(`${userId}_${m.group_id}`);
      const dbRead = m.last_read_at || m.joined_at || new Date(0).toISOString();
      lastReadMap[m.group_id] = (cachedRead && new Date(cachedRead) > new Date(dbRead)) ? cachedRead : dbRead;
    });

    const [{ data: groups }, { data: allMembers }, { data: recentGroupMsgs }] = await Promise.all([
      supabase.from('chat_groups').select('id, name, avatar_url, created_by, created_at').in('id', groupIds),
      supabase.from('chat_group_members').select('group_id, user_id').in('group_id', groupIds),
      supabase.from('messages').select('group_id, sender_id, created_at').in('group_id', groupIds).order('created_at', { ascending: false }).limit(300)
    ]);

    const lastGroupMsgMap = {};
    const unreadCountMap = {};
    for (const gm of (recentGroupMsgs || [])) {
      if (!gm.group_id) continue;
      if (!lastGroupMsgMap[gm.group_id]) lastGroupMsgMap[gm.group_id] = gm.created_at;
      if (gm.sender_id !== userId && new Date(gm.created_at) > new Date(lastReadMap[gm.group_id])) {
        unreadCountMap[gm.group_id] = (unreadCountMap[gm.group_id] || 0) + 1;
      }
    }

    const memberCountMap = {};
    (allMembers || []).forEach(m => { memberCountMap[m.group_id] = (memberCountMap[m.group_id] || 0) + 1; });

    const result = (groups || []).map(g => ({
      ...g,
      member_count: memberCountMap[g.id] || 1,
      last_message_at: lastGroupMsgMap[g.id] || g.created_at,
      unread_count: unreadCountMap[g.id] || 0
    }));
    result.sort((a, b) => new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime());
    res.json(result);
  } catch (err) { res.json([]); }
});

app.get('/chat/groups/:groupId/members', requireAuth, async (req, res) => {
  const { groupId } = req.params;
  if (!(await isGroupMember(req.userId, groupId))) return res.status(403).json({ error: 'You are not a member of this group.' });
  const { data: members } = await supabase.from('chat_group_members').select('user_id, joined_at').eq('group_id', groupId);
  if (!members) return res.json([]);
  const ids = members.map(m => m.user_id);

  const [{ data: profs }, { data: bgs }] = await Promise.all([
    supabase.from('profiles').select('user_id, display_name').in('user_id', ids),
    supabase.from('user_backgrounds').select('user_id, avatar_url').in('user_id', ids)
  ]);
  res.json(members.map(m => {
    const p = profs?.find(x => x.user_id === m.user_id);
    const b = bgs?.find(x => x.user_id === m.user_id);
    return {
      user_id: m.user_id,
      display_name: p?.display_name || 'Member',
      joined_at: m.joined_at,
      avatar_url: b?.avatar_url || defaultAvatar(p?.display_name)
    };
  }));
});

app.post('/chat/groups/:groupId/avatar', requireAuth, rateLimit('img', 30, 10 * 60000), imageUpload.single('avatar'), async (req, res) => {
  const { groupId } = req.params;
  if (!isPosInt(groupId)) return res.status(400).json({ error: 'Invalid group.' });
  if (!req.file) return res.status(400).json({ error: 'No file selected.' });
  if (!isAllowedImage(req.file)) return res.status(400).json({ error: 'Only image files can be uploaded.' });

  const { data: group } = await supabase.from('chat_groups').select('id, created_by, avatar_key').eq('id', groupId).maybeSingle();
  if (!group || group.created_by !== req.userId) return res.status(403).json({ error: 'Only the group admin can change the picture.' });

  try {
    await deleteR2(group.avatar_key);
    const avatarKey = `groups/${groupId}/${Date.now()}-${cleanFileName(req.file.originalname)}`;
    await s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: avatarKey, Body: req.file.buffer, ContentType: req.file.mimetype }));
    const publicUrl = `${R2_PUBLIC_URL}/${avatarKey}`;
    await supabase.from('chat_groups').update({ avatar_url: publicUrl, avatar_key: avatarKey }).eq('id', groupId);
    res.json({ success: true, avatarUrl: publicUrl });
  } catch (e) { res.status(500).json({ error: 'Could not upload.' }); }
});

app.post('/chat/groups/:groupId/transfer', requireAuth, async (req, res) => {
  const { groupId } = req.params;
  const { newAdminId } = req.body;
  if (!isPosInt(groupId) || !isUuid(newAdminId)) return res.status(400).json({ error: 'Invalid request.' });

  const { data: group } = await supabase.from('chat_groups').select('created_by').eq('id', groupId).maybeSingle();
  if (!group || group.created_by !== req.userId) return res.status(403).json({ error: 'You are not authorized.' });
  if (!(await isGroupMember(newAdminId, groupId))) return res.status(400).json({ error: 'This person is not a member of the group.' });

  await supabase.from('chat_groups').update({ created_by: newAdminId }).eq('id', groupId);
  res.json({ success: true });
});

app.post('/chat/groups/:groupId/leave', requireAuth, async (req, res) => {
  const { groupId } = req.params;
  const userId = req.userId;
  const { targetId } = req.body;
  if (!isPosInt(groupId)) return res.status(400).json({ error: 'Invalid group.' });
  const target = targetId ? targetId : userId;
  if (!isUuid(target)) return res.status(400).json({ error: 'Invalid user.' });

  const { data: group } = await supabase.from('chat_groups').select('id, created_by, avatar_key').eq('id', groupId).maybeSingle();
  if (!group) return res.status(404).json({ error: 'Group not found' });

  if (target !== userId && group.created_by !== userId) {
    return res.status(403).json({ error: 'Only the group admin can remove members.' });
  }
  if (!(await isGroupMember(target, groupId))) return res.status(404).json({ error: 'Member not found.' });

  await supabase.from('chat_group_members').delete().eq('group_id', groupId).eq('user_id', target);
  groupLastReadCache.delete(`${target}_${groupId}`);

  const { data: remaining } = await supabase.from('chat_group_members').select('user_id').eq('group_id', groupId).order('joined_at', { ascending: true });

  if (!remaining || remaining.length === 0) {
    const { data: grpMsgs } = await supabase.from('messages').select('attachment_key').eq('group_id', groupId);
    await Promise.all([deleteR2(group.avatar_key), ...(grpMsgs || []).map(m => deleteR2(m.attachment_key))]);
    await supabase.from('messages').delete().eq('group_id', groupId);
    await supabase.from('chat_groups').delete().eq('id', groupId);
    return res.json({ success: true, deleted: true });
  }

  if (group.created_by === target) {
    await supabase.from('chat_groups').update({ created_by: remaining[0].user_id }).eq('id', groupId);
  }
  res.json({ success: true, deleted: false });
});

app.get('/chat/messages', requireAuth, async (req, res) => {
  const user1 = req.userId;
  const { user2 } = req.query;
  if (!isUuid(user2)) return res.status(400).json({ error: 'Missing information.' });
  const { data, error } = await supabase.from('messages').select('*').is('group_id', null).or(`and(sender_id.eq.${user1},receiver_id.eq.${user2}),and(sender_id.eq.${user2},receiver_id.eq.${user1})`).order('created_at', { ascending: false }).limit(250);
  if (error) return res.status(500).json({ error: 'Could not load messages.' });
  res.json((data || []).reverse());
});

app.get('/chat/group-messages', requireAuth, async (req, res) => {
  const { groupId } = req.query;
  if (!isPosInt(groupId)) return res.status(400).json({ error: 'Group ID is required.' });
  if (!(await isGroupMember(req.userId, groupId))) return res.status(403).json({ error: 'You are not a member of this group.' });
  try {
    const { data: msgs, error } = await supabase.from('messages').select('*').eq('group_id', groupId).order('created_at', { ascending: false }).limit(250);
    if (error) throw error;
    const ordered = (msgs || []).reverse();
    const senderIds = Array.from(new Set(ordered.map(m => m.sender_id)));
    const nameMap = {};
    if (senderIds.length > 0) {
      const { data: profs } = await supabase.from('profiles').select('user_id, display_name').in('user_id', senderIds);
      (profs || []).forEach(p => { nameMap[p.user_id] = p.display_name; });
    }
    res.json(ordered.map(m => ({ ...m, sender_name: nameMap[m.sender_id] || 'Member' })));
  } catch (err) { res.status(500).json({ error: 'Could not load messages.' }); }
});

app.post('/chat/upload-voice', requireAuth, rateLimit('voice', 30, 10 * 60000), voiceUpload.single('voice'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Voice recording not found.' });
  if (!isAllowedAudio(req.file) && req.file.mimetype !== 'application/octet-stream') return res.status(400).json({ error: 'Invalid audio file.' });
  try {
    const fileKey = `chat_voice/${req.userId}/${Date.now()}-sesli_mesaj.webm`;
    await s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: fileKey, Body: req.file.buffer, ContentType: 'audio/webm' }));
    const publicUrl = `${R2_PUBLIC_URL}/${fileKey}`;
    res.json({ publicUrl, fileKey, fileName: 'Voice Message', fileSize: req.file.size });
  } catch (err) { res.status(500).json({ error: 'Could not upload.' }); }
});

app.post('/chat/send', requireAuth, rateLimit('send', 60, 60000), async (req, res) => {
  const senderId = req.userId;
  const { receiverId, groupId, content, attachmentUrl, attachmentKey, attachmentType, attachmentSize } = req.body;
  if (!receiverId && !groupId) return res.status(400).json({ error: 'Recipient or group missing.' });

  // Alıcı / grup yetkisi
  if (groupId) {
    if (!(await isGroupMember(senderId, groupId))) return res.status(403).json({ error: 'You are not a member of this group.' });
  } else {
    if (!isUuid(receiverId)) return res.status(400).json({ error: 'Invalid recipient.' });
    if (!(await areFriends(senderId, receiverId))) return res.status(403).json({ error: 'You can only message your friends.' });
  }

  // İçerik ve ek doğrulama
  const cleanContent = cleanText(content, 2000);
  let att = { url: null, key: null, name: null, type: null, size: 0 };
  if (attachmentUrl) {
    if (attachmentType === 'gif' && isAllowedGifUrl(attachmentUrl) && !/["'<>\s\\]/.test(attachmentUrl)) {
      att = { url: attachmentUrl, key: null, name: 'animation.gif', type: 'gif', size: 0 };
    } else if (attachmentType === 'audio/webm' && typeof attachmentKey === 'string' && attachmentKey.startsWith(`chat_voice/${senderId}/`) && /^[\w\/.-]+$/.test(attachmentKey) && attachmentUrl === `${R2_PUBLIC_URL}/${attachmentKey}`) {
      att = { url: attachmentUrl, key: attachmentKey, name: 'Voice Message', type: 'audio/webm', size: Math.max(0, Math.min(Number(attachmentSize) || 0, 20 * 1024 * 1024)) };
    } else {
      return res.status(400).json({ error: 'Invalid attachment.' });
    }
  }
  if (!cleanContent && !att.url) return res.status(400).json({ error: 'Cannot send an empty message.' });

  try {
    const insertPayload = {
      sender_id: senderId,
      receiver_id: groupId ? null : receiverId,
      content: cleanContent,
      attachment_url: att.url,
      attachment_key: att.key,
      attachment_name: att.name,
      attachment_type: att.type,
      attachment_size: att.size,
      is_large_file: false,
      expires_at: null,
      is_expired_deleted: false,
      is_pinned: false,
      is_read: false
    };
    if (groupId) insertPayload.group_id = Number(groupId);
    const { data, error } = await supabase.from('messages').insert([insertPayload]).select().single();
    if (error) throw error;

    if (groupId) {
      const readIso = data?.created_at || new Date().toISOString();
      groupLastReadCache.set(`${senderId}_${groupId}`, readIso);
      supabase.from('chat_group_members').update({ last_read_at: readIso }).eq('user_id', senderId).eq('group_id', groupId).then(() => {}, () => {});
    }
    res.json({ success: true, message: data });
  } catch (err) { res.status(500).json({ error: 'Could not send the message.' }); }
});

app.post('/chat/pin', requireAuth, async (req, res) => {
  const { messageId, isPinned } = req.body;
  if (!isPosInt(messageId)) return res.status(400).json({ error: 'Message ID is required.' });
  try {
    const { data: msg } = await supabase.from('messages').select('id, sender_id, receiver_id, group_id').eq('id', messageId).maybeSingle();
    if (!msg) return res.status(404).json({ error: 'Message not found.' });
    const allowed = msg.group_id
      ? await isGroupMember(req.userId, msg.group_id)
      : (msg.sender_id === req.userId || msg.receiver_id === req.userId);
    if (!allowed) return res.status(403).json({ error: 'You are not authorized.' });

    const { data, error } = await supabase.from('messages').update({ is_pinned: Boolean(isPinned) }).eq('id', messageId).select().single();
    if (error) throw error;
    res.json({ success: true, message: data });
  } catch (err) { res.status(500).json({ error: 'Something went wrong.' }); }
});

app.post('/chat/background', requireAuth, (req, res) => {
  imageUpload.single('chatBg')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Chat background can be at most 10 MB!' : 'Upload error.' });
    const userId = req.userId;
    if (!req.file) return res.status(400).json({ error: 'No file selected.' });
    if (!isAllowedImage(req.file)) return res.status(400).json({ error: 'Only image files can be uploaded.' });

    try {
      const { data: oldData } = await supabase.from('user_backgrounds').select('chat_bg_key').eq('user_id', userId).maybeSingle();
      const fileKey = `chat_backgrounds/${userId}/${Date.now()}-${cleanFileName(req.file.originalname)}`;
      await Promise.all([
        deleteR2(oldData?.chat_bg_key),
        s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: fileKey, Body: req.file.buffer, ContentType: req.file.mimetype }))
      ]);
      const publicUrl = `${R2_PUBLIC_URL}/${fileKey}`;
      await supabase.from('user_backgrounds').upsert({ user_id: userId, chat_bg_url: publicUrl, chat_bg_key: fileKey }, { onConflict: 'user_id' });
      res.json({ chatBgUrl: publicUrl });
    } catch (uploadErr) { res.status(500).json({ error: 'Could not upload.' }); }
  });
});

app.post('/chat/background/reset', requireAuth, async (req, res) => {
  const userId = req.userId;
  try {
    const { data: oldData } = await supabase.from('user_backgrounds').select('chat_bg_key').eq('user_id', userId).maybeSingle();
    await Promise.all([
      deleteR2(oldData?.chat_bg_key),
      supabase.from('user_backgrounds').update({ chat_bg_url: null, chat_bg_key: null }).eq('user_id', userId)
    ]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Something went wrong.' }); }
});

// Katalog ve Çoklu Kaynak Veri Çekme Modülünü Bağla
require('./catalog.js')(app, supabase, fetchWithTimeout);

// Multer ve genel hata yakalayıcı (iç hata detaylarını sızdırmaz)
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File is too large.' });
  console.error('[hata]', err && err.message);
  res.status(500).json({ error: 'Server error.' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Sunucu ${PORT} portunda çalışıyor.`));
