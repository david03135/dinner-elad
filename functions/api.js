/**
 * Cloudflare Pages Functions API — Dinner Campaign & Live Display Controller
 * Handles R2 strongly-consistent state storage, KV backup, binary streaming uploads,
 * role-based authentication (Admin & Operators), audit logging, undo history,
 * and Atmosphere Banners (scheduled + manual trigger with pledge preemption).
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password, X-File-Name, X-Action, X-Font-Target',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
};

const LIMITS = {
  MAX_POPUP_QUEUE: 25,
  MAX_LOGS: 500,
  MAX_UNDO: 60,
  MAX_BANNERS: 40,
  MIN_HIGH_THRESHOLD: 1000
};

const MAX_CONCURRENCY_RETRIES = 4;

const OPERATOR_ALLOWED_ACTIONS = new Set([
  'auth',
  'poll_admin',
  'update_pledge',
  'save_fundraiser',
  'undo_last_action',
  'trigger_banner',
  'stop_banners',
  'report_banner_state'
]);

const UPLOAD_PROFILES = {
  upload_logo_binary: {
    allowedExt: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'],
    defaultName: 'logo.png',
    errorExt: 'פורמט קובץ לא נתמך (מותרים: PNG, JPG, WEBP, SVG, GIF)',
    mimeMap: {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      gif: 'image/gif'
    }
  },
  upload_font_binary: {
    allowedExt: ['woff2', 'woff', 'ttf', 'otf'],
    defaultName: 'font.woff2',
    errorExt: 'פורמט פונט לא נתמך (מותרים: WOFF2, WOFF, TTF, OTF)',
    mimeMap: {
      woff2: 'font/woff2',
      woff: 'font/woff',
      ttf: 'font/ttf',
      otf: 'font/otf'
    }
  },
  upload_media_binary: {
    allowedExt: ['mp4', 'webm', 'mov', 'm4v'],
    defaultName: 'presentation.mp4',
    errorExt: 'פורמט וידאו לא נתמך (מותרים: MP4, WEBM, MOV)',
    mimeMap: {
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      m4v: 'video/x-m4v'
    }
  },
  upload_banner_binary: {
    allowedExt: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'],
    defaultName: 'banner.png',
    errorExt: 'פורמט תמונה לא נתמך לכרזה (מותרים: PNG, JPG, WEBP, SVG, GIF)',
    mimeMap: {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      gif: 'image/gif'
    }
  }
};

const SETTINGS_SNAPSHOT_KEYS = [
  'title',
  'subtitle',
  'globalGoal',
  'highAmountThreshold',
  'logoUrl',
  'bgUrl',
  'fontDataUrl',
  'headingFontFamily',
  'headingFontUrl',
  'donorFontFamily',
  'donorFontUrl',
  'cardOpacity',
  'primaryColor',
  'accentColor'
];

/* ==========================================================================
   Default Factories & Helpers
   ========================================================================== */
function createDefaultPopup() {
  return {
    id: 0,
    type: 'pledge',
    badge: '',
    title: '',
    amount: 0,
    note: '',
    imageUrl: '',
    duration: 7,
    timestamp: 0
  };
}

function createDefaultMedia() {
  return {
    active: false,
    sourceType: 'local',
    targetMode: 'main_only',
    url: '',
    playing: false,
    position: 0,
    updatedAt: 0,
    volume: 1,
    muted: false,
    allowPopupsOverVideo: true,
    commandId: 0
  };
}

function createDefaultBanners() {
  return {
    autoEnabled: false,
    intervalMinutes: 5,
    playFullOnPledge: false,
    currentIndex: 0,
    isPlayingNow: false,
    playingStartedAt: 0,
    playingEndsAt: 0,
    stopCommandId: 0,
    items: [
      {
        id: 'bnr_default_1',
        badge: 'כרזת אווירה',
        title: 'יחד בונים את בית המדרש!',
        subtitle: 'כל שותפות מקרבת אותנו אל היעד הגדול',
        imageUrl: '',
        duration: 8
      }
    ]
  };
}

function createDefaultData() {
  return {
    title: 'קרן הבניין • והראנו בבנינו',
    subtitle: 'קהילת תורת חסד אלעד',
    globalGoal: 1000000,
    highAmountThreshold: 25000,
    logoUrl: '',
    bgUrl: '',
    fontDataUrl: '',
    headingFontFamily: 'Heebo',
    headingFontUrl: '',
    donorFontFamily: 'Heebo',
    donorFontUrl: '',
    cardOpacity: 82,
    primaryColor: '#0b142e',
    accentColor: '#e2be65',
    autoGoal: false,
    autoPopupOnAdd: true,
    pledgers: [],
    popup: createDefaultPopup(),
    popupQueue: [],
    banners: createDefaultBanners(),
    operators: [],
    logs: [],
    undoHistory: [],
    timer: {
      active: false,
      label: 'שעת ההכפלה',
      endTime: 0,
      durationSec: 900
    },
    standby: {
      active: false,
      title: 'ברוכים הבאים',
      subtitle: 'הדינר המרכזי יחל בעוד מספר רגעים'
    },
    media: createDefaultMedia()
  };
}

function clamp(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify({ ...payload, serverTime: Date.now() }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS
    }
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ status: 'error', message }, status);
}

/* ==========================================================================
   Storage Service (R2 Primary with ETag Optimistic Locking + KV Backup)
   ========================================================================== */
function mergeWithDefaults(raw) {
  const defaults = createDefaultData();
  const safe = raw && typeof raw === 'object' ? raw : {};
  const rawBanners = safe.banners && typeof safe.banners === 'object' ? safe.banners : {};
  return {
    ...defaults,
    ...safe,
    revision: Number(safe.revision) || 1,
    timer: { ...defaults.timer, ...(safe.timer || {}) },
    standby: { ...defaults.standby, ...(safe.standby || {}) },
    media: { ...defaults.media, ...(safe.media || {}) },
    banners: {
      ...defaults.banners,
      ...rawBanners,
      items: Array.isArray(rawBanners.items) ? rawBanners.items : defaults.banners.items
    },
    pledgers: Array.isArray(safe.pledgers) ? safe.pledgers : [],
    popupQueue: Array.isArray(safe.popupQueue) ? safe.popupQueue : [],
    operators: Array.isArray(safe.operators) ? safe.operators : [],
    logs: Array.isArray(safe.logs) ? safe.logs : [],
    undoHistory: Array.isArray(safe.undoHistory) ? safe.undoHistory : []
  };
}

async function readStateWithMeta(env) {
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;

  if (bucket) {
    try {
      const obj = await bucket.get('campaign_state.json');
      if (obj) {
        const parsed = await obj.json();
        if (parsed && typeof parsed === 'object') {
          return { data: mergeWithDefaults(parsed), etag: obj.etag || null };
        }
      }
    } catch (e) {
      // Fallback to KV below
    }
  }

  if (kv) {
    const raw = await kv.get('campaign_state', { type: 'json' });
    if (raw && typeof raw === 'object') {
      const merged = mergeWithDefaults(raw);
      return { data: merged, etag: null };
    }
  }

  const defaults = createDefaultData();
  defaults.revision = 1;
  await persistState(env, defaults, null);
  return { data: defaults, etag: null };
}

async function loadData(env) {
  const { data } = await readStateWithMeta(env);
  return data;
}

async function persistState(env, data, expectedEtag = null) {
  data.revision = (Number(data.revision) || 0) + 1;
  const serialized = JSON.stringify(data);
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;

  if (bucket) {
    const putOptions = {
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    };
    if (expectedEtag) {
      putOptions.onlyIf = { etagMatches: expectedEtag };
    }
    const putResult = await bucket.put('campaign_state.json', serialized, putOptions);
    if (!putResult) {
      const conflictErr = new Error('CONCURRENT_WRITE_CONFLICT');
      conflictErr.isConflict = true;
      throw conflictErr;
    }
  }

  if (kv) {
    await kv.put('campaign_state', serialized);
  }
}

async function saveData(env, data) {
  await persistState(env, data, null);
}

/**
 * Atomic read-modify-write helper with optimistic concurrency retry.
 * Prevents two operators from overwriting each other's simultaneous entries.
 */
async function mutateState(env, mutatorFn) {
  for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
    const { data, etag } = await readStateWithMeta(env);
    const result = await mutatorFn(data);
    if (result && result.skipSave) {
      return { data, result };
    }
    try {
      await persistState(env, data, etag);
      return { data, result };
    } catch (err) {
      if (err && err.isConflict && attempt < MAX_CONCURRENCY_RETRIES - 1) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('השרת עמוס כעת, אנא נסה שוב בעוד רגע');
}

async function removeOldLogos(bucket) {
  if (!bucket) return;
  const exts = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'];
  await Promise.all(exts.map(ext => bucket.delete(`logo.${ext}`).catch(() => {})));
}

/* ==========================================================================
   Audit, Popup & Undo Services
   ========================================================================== */
function buildPopup(type, title, amount, note, duration = 7, badge = '', imageUrl = '') {
  return {
    id: Date.now() + Math.floor(Math.random() * 1000),
    type,
    badge: String(badge || '').trim(),
    title: String(title || '').trim(),
    amount: Math.max(0, Number(amount) || 0),
    note: String(note || '').trim(),
    imageUrl: String(imageUrl || '').trim(),
    duration: clamp(duration, 3, 45, 7),
    timestamp: Math.floor(Date.now() / 1000)
  };
}

function pushPopup(data, popupObj) {
  data.popup = popupObj;
  if (!Array.isArray(data.popupQueue)) data.popupQueue = [];
  data.popupQueue.push(popupObj);
  if (data.popupQueue.length > LIMITS.MAX_POPUP_QUEUE) {
    data.popupQueue = data.popupQueue.slice(-LIMITS.MAX_POPUP_QUEUE);
  }
}

function addLog(data, authUser, category, action, summary, revertData = null) {
  if (!Array.isArray(data.logs)) data.logs = [];
  data.logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    actor: authUser ? (authUser.displayName || authUser.username) : 'מערכת',
    username: authUser ? authUser.username : 'system',
    role: authUser ? authUser.role : 'admin',
    category: String(category || 'system'),
    action: String(action || ''),
    summary: String(summary || ''),
    revertData: revertData || null,
    revertedAt: 0
  });
  if (data.logs.length > LIMITS.MAX_LOGS) {
    data.logs = data.logs.slice(0, LIMITS.MAX_LOGS);
  }
}

function pushUndoEntry(data, entry) {
  if (!Array.isArray(data.undoHistory)) data.undoHistory = [];
  data.undoHistory.unshift({
    id: `undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    ...entry
  });
  if (data.undoHistory.length > LIMITS.MAX_UNDO) {
    data.undoHistory = data.undoHistory.slice(0, LIMITS.MAX_UNDO);
  }
}

/* ==========================================================================
   Authentication & Sanitization
   ========================================================================== */
function authenticateUser(env, data, username, password) {
  const adminPass = String(env.ADMIN_PASSWORD || '').trim();
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '').trim();

  if (!cleanPass) return null;

  if ((!cleanUser || cleanUser.toLowerCase() === 'admin') && cleanPass === adminPass) {
    return { role: 'admin', username: 'admin', displayName: 'מנהל ראשי' };
  }

  const operators = Array.isArray(data.operators) ? data.operators : [];
  const matchedOp = operators.find(op =>
    op &&
    op.active !== false &&
    String(op.username || '').trim().toLowerCase() === cleanUser.toLowerCase() &&
    String(op.password || '').trim() === cleanPass
  );

  if (matchedOp) {
    return {
      role: 'operator',
      username: matchedOp.username,
      displayName: matchedOp.displayName || matchedOp.username
    };
  }

  return null;
}

function sanitizeForPublic(data) {
  const { operators, logs, undoHistory, ...publicSafe } = data;
  return publicSafe;
}

function sanitizeForRole(data, authUser) {
  if (authUser.role === 'admin') return data;
  return {
    ...data,
    operators: [],
    logs: (data.logs || [])
      .filter(l => l.category === 'pledge' || l.category === 'fundraiser' || l.category === 'popup')
      .slice(0, 20),
    undoHistory: (data.undoHistory || [])
      .filter(u => u.username === authUser.username)
      .slice(0, 15)
  };
}

/* ==========================================================================
   Unified Binary Upload Handler (Streaming Zero-Copy to R2)
   ========================================================================== */
async function handleBinaryUpload(headerAction, request, env, adminPass) {
  const headerPass = String(request.headers.get('x-admin-password') || '').trim();
  if (headerPass !== adminPass) {
    return errorResponse('סיסמת ניהול שגויה', 401);
  }

  const bucket = env['dinner-assets'];
  const publicBase = String(env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!bucket) return errorResponse('חיבור אחסון R2 בשם dinner-assets חסר', 500);
  if (!publicBase) return errorResponse('משתנה סביבה R2_PUBLIC_URL חסר', 500);
  if (!request.body) return errorResponse('לא התקבל גוף קובץ להעלאה', 400);

  const profile = UPLOAD_PROFILES[headerAction];
  const rawName = decodeURIComponent(request.headers.get('x-file-name') || profile.defaultName);
  const extMatch = rawName.toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : profile.allowedExt[0];

  if (!profile.allowedExt.includes(ext)) {
    return errorResponse(profile.errorExt, 400);
  }

  const contentType = request.headers.get('content-type') || profile.mimeMap[ext] || 'application/octet-stream';
  const adminActor = { role: 'admin', username: 'admin', displayName: 'מנהל ראשי' };
  const fontTarget = request.headers.get('x-font-target') === 'donor' ? 'donor' : 'heading';

  let objectKey = '';
  if (headerAction === 'upload_logo_binary') {
    await removeOldLogos(bucket);
    objectKey = `logo.${ext}`;
  } else if (headerAction === 'upload_font_binary') {
    objectKey = `font_${fontTarget}.${ext}`;
  } else if (headerAction === 'upload_banner_binary') {
    objectKey = `banners/banner_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  } else {
    objectKey = `presentation.${ext}`;
  }

  const putResult = await bucket.put(objectKey, request.body, {
    httpMetadata: {
      contentType,
      cacheControl: 'public, max-age=31536000'
    }
  });

  if (!putResult || !putResult.size) {
    return errorResponse('הקובץ שנשמר ב-R2 ריק (0 בתים)', 500);
  }

  const data = await loadData(env);
  const fullUrl = `${publicBase}/${objectKey}?v=${Date.now()}`;

  if (headerAction === 'upload_logo_binary') {
    data.logoUrl = fullUrl;
    addLog(data, adminActor, 'settings', 'upload_logo', `הועלה לוגו חדש (${rawName})`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', logoUrl: fullUrl, size: putResult.size, data });
  }

  if (headerAction === 'upload_font_binary') {
    if (fontTarget === 'donor') data.donorFontUrl = fullUrl;
    else data.headingFontUrl = fullUrl;
    addLog(data, adminActor, 'settings', 'upload_font', `הועלה פונט מותאם (${fontTarget === 'donor' ? 'מתרימים' : 'כותרות'}): ${rawName}`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', fontUrl: fullUrl, target: fontTarget, size: putResult.size, data });
  }

  if (headerAction === 'upload_banner_binary') {
    const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
    if (!Array.isArray(bannersCfg.items)) bannersCfg.items = [];
    if (bannersCfg.items.length >= LIMITS.MAX_BANNERS) {
      return errorResponse('הגעת למקסימום הכרזות המותר', 400);
    }
    const cleanTitle = decodeURIComponent(request.headers.get('x-banner-title') || '').trim() || rawName.replace(/\.[^.]+$/, '');
    const cleanSubtitle = decodeURIComponent(request.headers.get('x-banner-subtitle') || '').trim();
    const cleanBadge = decodeURIComponent(request.headers.get('x-banner-badge') || '').trim() || 'כרזת אווירה';
    const duration = clamp(request.headers.get('x-banner-duration'), 3, 45, 8);

    bannersCfg.items.push({
      id: `bnr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      badge: cleanBadge,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      imageUrl: fullUrl,
      duration
    });
    data.banners = bannersCfg;
    addLog(data, adminActor, 'popup', 'upload_banner', `הועלתה כרזת אווירה מקובץ (${rawName})`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', bannerUrl: fullUrl, size: putResult.size, data });
  }

  data.media = {
    ...createDefaultMedia(),
    ...(data.media || {}),
    sourceType: 'online',
    url: fullUrl,
    position: 0,
    updatedAt: Date.now(),
    commandId: Date.now()
  };
  addLog(data, adminActor, 'media', 'upload_media', `הועלה קובץ מצגת/וידאו לענן (${rawName})`);
  await saveData(env, data);
  return jsonResponse({ status: 'ok', mediaUrl: fullUrl, size: putResult.size, data });
}

/* ==========================================================================
   JSON Action Handlers Dispatch Table
   ========================================================================== */
const ACTION_HANDLERS = {
  async auth({ data, authUser }) {
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async poll_admin({ data, authUser }) {
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async update_settings({ req, env, data, authUser }) {
    const prevSnapshot = {};
    SETTINGS_SNAPSHOT_KEYS.forEach(k => {
      prevSnapshot[k] = data[k];
    });

    if (req.title !== undefined) data.title = String(req.title).trim();
    if (req.subtitle !== undefined) data.subtitle = String(req.subtitle).trim();
    if (req.globalGoal !== undefined) data.globalGoal = Math.max(0, Number(req.globalGoal) || 0);
    if (req.highAmountThreshold !== undefined) {
const OPERATOR_ALLOWED_ACTIONS = new Set([
  'auth',
  'poll_admin',
  'update_pledge',
  'save_fundraiser',
  'undo_last_action',
  'trigger_banner',
  'stop_banners',
  'report_banner_state'
]);

const MAX_CONCURRENCY_RETRIES = 4;


    if (req.cardOpacity !== undefined) {
      data.cardOpacity = clamp(req.cardOpacity, 0, 100, 82);
    }
    if (typeof req.primaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.primaryColor)) {
      data.primaryColor = req.primaryColor;
    }
    if (typeof req.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.accentColor)) {
      data.accentColor = req.accentColor;
    }

    addLog(
      data,
      authUser,
      'settings',
      'update_settings',
      `עודכנו הגדרות קמפיין / מיתוג (יעד: ₪${Number(data.globalGoal).toLocaleString('he-IL')})`,
      { type: 'settings_snapshot', snapshot: prevSnapshot }
    );
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async manage_banners({ req, env, data, authUser }) {
    const prevBanners = JSON.parse(JSON.stringify(data.banners || createDefaultBanners()));
    const current = { ...createDefaultBanners(), ...(data.banners || {}) };
    if (!Array.isArray(current.items)) current.items = [];

    const bannerAction = String(req.bannerAction || 'save_settings');

    if (bannerAction === 'save_settings') {
      if (req.autoEnabled !== undefined) current.autoEnabled = Boolean(req.autoEnabled);
      if (req.intervalMinutes !== undefined) current.intervalMinutes = clamp(req.intervalMinutes, 1, 60, 5);
      if (req.playFullOnPledge !== undefined) current.playFullOnPledge = Boolean(req.playFullOnPledge);
      addLog(
        data,
        authUser,
        'popup',
        'update_banner_settings',
        `עודכנו הגדרות כרזות אווירה (אוטומטי: ${current.autoEnabled ? `כל ${current.intervalMinutes} דק׳` : 'כבוי'}, ${current.playFullOnPledge ? 'הצגה במלואה בזמן תרומה' : 'תרומה מחליפה מיד'})`,
        { type: 'banners_snapshot', banners: prevBanners }
      );
    } else if (bannerAction === 'add_item') {
      const title = String(req.title || '').trim();
      const subtitle = String(req.subtitle || '').trim();
      const badge = String(req.badge || 'כרזת אווירה').trim();
      const imageUrl = String(req.imageUrl || '').trim();
      const duration = clamp(req.duration, 3, 45, 8);
      if (!title && !imageUrl) return errorResponse('חובה להזין כותרת או קובץ תמונה לכרזת האווירה', 400);
      if (current.items.length >= LIMITS.MAX_BANNERS) return errorResponse('הגעת למקסימום הכרזות המותר', 400);

      current.items.push({
        id: `bnr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        badge,
        title: title || 'כרזת אווירה',
        subtitle,
        imageUrl,
        duration
      });
      addLog(
        data,
        authUser,
        'popup',
        'add_banner',
        `נוספה כרזת אווירה חדשה: "${title || 'כרזת תמונה'}"`,
        { type: 'banners_snapshot', banners: prevBanners }
      );
    } else if (bannerAction === 'delete_item') {
      const bannerId = String(req.bannerId || '');
      const removed = current.items.find(b => b.id === bannerId);
      current.items = current.items.filter(b => b.id !== bannerId);
      if (removed) {
        addLog(
          data,
          authUser,
          'popup',
          'delete_banner',
          `נמחקה כרזת אווירה: "${removed.title}"`,
          { type: 'banners_snapshot', banners: prevBanners }
        );
      }
    }

    data.banners = current;
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async trigger_banner({ req, env, data, authUser }) {
    const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
    const items = Array.isArray(bannersCfg.items) ? bannersCfg.items : [];
    const requestedId = String(req.bannerId || '').trim();
    const triggerAll = Boolean(req.triggerAll) || requestedId === '__ALL__';

    if (items.length === 0) {
      return errorResponse('אין כרזות אווירה מוגדרות במערכת', 400);
    }

    if (triggerAll) {
      bannersCfg.isPlayingNow = true;
      data.banners = bannersCfg;
      items.forEach((item, idx) => {
        const pop = buildPopup(
          'banner',
          item.title,
          0,
          item.subtitle || '',
          item.duration || 8,
          item.badge || `כרזת אווירה #${idx + 1}`,
          item.imageUrl || ''
        );
        pushPopup(data, pop);
      });
      addLog(data, authUser, 'popup', 'trigger_all_banners', `שוגר רצף של כל ${items.length} כרזות האווירה לפי המספור`);
      await saveData(env, data);
      return jsonResponse({
        status: 'ok',
        user: authUser,
        bannerTitle: `רצף כל הכרזות (${items.length})`,
        data: sanitizeForRole(data, authUser)
      });
    }

    let chosen = null;
    if (requestedId) {
      chosen = items.find(b => b.id === requestedId) || null;
    } else {
      const idx = Math.abs(Number(bannersCfg.currentIndex) || 0) % items.length;
      chosen = items[idx];
      bannersCfg.currentIndex = (idx + 1) % items.length;
    }

    if (!chosen) {
      return errorResponse('כרזת האווירה המבוקשת לא נמצאה', 404);
    }

    bannersCfg.isPlayingNow = true;
    data.banners = bannersCfg;

    const pop = buildPopup(
      'banner',
      chosen.title,
      0,
      chosen.subtitle || '',
      chosen.duration || 8,
      chosen.badge || 'כרזת אווירה',
      chosen.imageUrl || ''
    );
    pushPopup(data, pop);
    addLog(data, authUser, 'popup', 'trigger_banner', `שוגרה כרזת אווירה: "${chosen.title}"`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, bannerTitle: chosen.title, data: sanitizeForRole(data, authUser) });
  },

  async stop_banners({ env, data, authUser }) {
    const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
    bannersCfg.isPlayingNow = false;
    bannersCfg.stopCommandId = Date.now();
    data.banners = bannersCfg;

    if (Array.isArray(data.popupQueue)) {
      data.popupQueue = data.popupQueue.filter(item => item && item.type !== 'banner');
    }
    if (data.popup && data.popup.type === 'banner') {
      data.popup = createDefaultPopup();
    }

    addLog(data, authUser, 'popup', 'stop_banners', 'הצגת כרזות האווירה הופסקה מיידית');
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async manage_operators({ req, env, data, authUser }) {
    const opAction = String(req.opAction || '');
    if (!Array.isArray(data.operators)) data.operators = [];

    if (opAction === 'add') {
      const username = String(req.opUsername || '').trim();
      const password = String(req.opPassword || '').trim();
      const displayName = String(req.opDisplayName || '').trim() || username;

      if (!username || !password) return errorResponse('חובה להזין שם משתמש וסיסמה למקליד', 400);
      if (username.toLowerCase() === 'admin') return errorResponse('שם המשתמש admin שמור למנהל הראשי', 400);
      if (data.operators.some(o => String(o.username).toLowerCase() === username.toLowerCase())) {
        return errorResponse('שם משתמש זה כבר קיים במערכת', 400);
      }

      const newId = `op_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      data.operators.push({
        id: newId,
        username,
        password,
        displayName,
        active: true,
        createdAt: Date.now()
      });
      addLog(
        data,
        authUser,
        'system',
        'add_operator',
        `נוצר חשבון מקליד חדש: ${displayName} (${username})`,
        { type: 'delete_operator', opId: newId, displayName, username }
      );
    } else if (opAction === 'toggle') {
      const opId = String(req.opId || '');
      let targetName = '';
      let prevActive = true;
      let nextActive = false;
      data.operators = data.operators.map(o => {
        if (o.id !== opId) return o;
        targetName = o.displayName || o.username;
        prevActive = o.active !== false;
        nextActive = !prevActive;
        return { ...o, active: nextActive };
      });
      if (targetName) {
        addLog(
          data,
          authUser,
          'system',
          'toggle_operator',
          `חשבון המקליד ${targetName} ${nextActive ? 'הופעל' : 'הושבת'}`,
          { type: 'set_operator_active', opId, targetName, active: prevActive }
        );
      }
    } else if (opAction === 'delete') {
      const opId = String(req.opId || '');
      const found = data.operators.find(o => o.id === opId);
      data.operators = data.operators.filter(o => o.id !== opId);
      if (found) {
        addLog(
          data,
          authUser,
          'system',
          'delete_operator',
          `נמחק חשבון המקליד: ${found.displayName || found.username}`,
          { type: 'restore_operator', operator: { ...found } }
        );
      }
    }

    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_timer({ req, env, data, authUser }) {
    const prevTimer = { ...(data.timer || {}) };
    const active = Boolean(req.active);
    const label = String(req.label || 'שעת ההכפלה').trim();
    const durationSec = clamp(req.durationSec, 10, 86400, 900);
    data.timer = {
      active,
      label,
      durationSec,
      endTime: active ? (Date.now() + durationSec * 1000) : 0
    };
    addLog(
      data,
      authUser,
      'settings',
      'control_timer',
      active ? `הופעל טיימר "${label}" ל-${Math.round(durationSec / 60)} דקות` : 'טיימר הבונוס הופסק',
      { type: 'timer_snapshot', timer: prevTimer }
    );
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_standby({ req, env, data, authUser }) {
    const prevStandby = { ...(data.standby || {}) };
    const active = Boolean(req.active);
    const title = String(req.title || data.standby?.title || 'ברוכים הבאים').trim();
    const subtitle = String(req.subtitle || data.standby?.subtitle || '').trim();
    data.standby = { active, title, subtitle };
    addLog(
      data,
      authUser,
      'settings',
      'control_standby',
      active ? `הופעל מצב המתנה / פתיחה ("${title}")` : 'מצב המתנה כובה — חזרה ללוח התורמים',
      { type: 'standby_snapshot', standby: prevStandby }
    );
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async clear_logs({ env, data, authUser }) {
    data.logs = [];
    addLog(data, authUser, 'system', 'clear_logs', 'יומן הפעולות נוקה על ידי המנהל הראשי');
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async restore_backup({ req, env, authUser }) {
    const backup = req.backupData;
    if (!backup || typeof backup !== 'object' || !Array.isArray(backup.pledgers)) {
      return errorResponse('קובץ הגיבוי אינו תקין', 400);
    }
    const merged = mergeWithDefaults(backup);
    addLog(merged, authUser, 'system', 'restore_backup', `שוחזר גיבוי מלא (${merged.pledgers.length} מתרימים)`);
    await saveData(env, merged);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(merged, authUser) });
  },

  async reset_fundraisers({ req, env, data, authUser, adminPass }) {
    if (String(req.confirmPassword || '').trim() !== adminPass) {
      return errorResponse('סיסמת הניהול לאימות איפוס שגויה', 403);
    }
    const resetMode = String(req.resetMode || 'zero_goals');
    if (resetMode === 'delete_all') {
      data.pledgers = [];
      addLog(data, authUser, 'system', 'reset_delete_all', 'בוצעה מחיקה מלאה של כל המתרימים במערכת');
    } else {
      const now = Math.floor(Date.now() / 1000);
      data.pledgers = data.pledgers.map(p => ({ ...p, pledged: 0, note: '', updatedAt: now }));
      addLog(data, authUser, 'system', 'reset_zero_goals', 'כל יעדי המתרימים אופסו ל-₪0');
    }
    data.popup = createDefaultPopup();
    data.popupQueue = [];
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async save_fundraiser({ req, env, data, authUser }) {
    const origCode = String(req.origCode || '').trim();
    const code = String(req.code || '').trim();
    const name = String(req.name || '').trim();
    const initialAmount = req.pledged !== undefined ? Math.max(0, Number(req.pledged) || 0) : 0;
    const initialNote = req.note !== undefined ? String(req.note).trim() : '';
    const triggerPopup = Boolean(req.triggerPopup);

    if (!code || !name) return errorResponse('חובה להזין מספר מתרים ושם מלא', 400);

    const duplicate = data.pledgers.some(item => String(item.code) === code && code !== origCode);
    if (duplicate) return errorResponse('מספר מתרים זה כבר קיים במערכת', 400);

    const now = Math.floor(Date.now() / 1000);
    let found = false;

    if (origCode) {
      data.pledgers = data.pledgers.map(p => {
        if (String(p.code) !== origCode) return p;
        found = true;
        const prevCode = String(p.code);
        const prevName = String(p.name);
        addLog(
          data,
          authUser,
          'fundraiser',
          'edit_fundraiser',
          `עודכנו פרטי מתרים #${origCode} -> #${code} (${name})`,
          { type: 'revert_edit_fundraiser', currentCode: code, prevCode, prevName }
        );
        return { ...p, code, name, updatedAt: now };
      });
    }

    if (!found) {
      data.pledgers.push({
        id: `fr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        code,
        name,
        pledged: initialAmount,
        note: initialNote,
        updatedAt: now
      });

      pushUndoEntry(data, {
        username: authUser.username,
        actor: authUser.displayName,
        code,
        name,
        prevExists: false,
        prevPledged: 0,
        prevNote: ''
      });

      addLog(
        data,
        authUser,
        initialAmount > 0 ? 'pledge' : 'fundraiser',
        'add_fundraiser',
        `נוסף מתרים חדש #${code} ${name}${initialAmount > 0 ? ` עם התחייבות ₪${initialAmount.toLocaleString('he-IL')}` : ''}`,
        { type: 'remove_added_fundraiser', code, name }
      );

      if (triggerPopup && initialAmount > 0) {
        pushPopup(data, buildPopup('pledge', name, initialAmount, initialNote || 'שותף לבניית הבניין!', 7));
      }
    }

    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async import_fundraisers({ req, env, data, authUser }) {
    const rows = Array.isArray(req.rows) ? req.rows : [];
    const includeGoals = Boolean(req.includeGoals);
    if (rows.length === 0) return errorResponse('לא נמצאו שורות תקינות בקובץ', 400);

    const indexMap = new Map();
    data.pledgers.forEach((item, idx) => indexMap.set(String(item.code), idx));

    let added = 0;
    let updated = 0;
    const now = Math.floor(Date.now() / 1000);

    rows.forEach(row => {
      const code = String(row.code || '').trim();
      const name = String(row.name || '').trim();
      if (!code || !name) return;

      const hasPledged = includeGoals && row.pledged !== undefined && !isNaN(Number(row.pledged));
      const pledgedVal = hasPledged ? Math.max(0, Number(row.pledged)) : 0;
      const noteVal = includeGoals && row.note ? String(row.note).trim() : '';

      if (indexMap.has(code)) {
        const idx = indexMap.get(code);
        data.pledgers[idx].name = name;
        if (hasPledged) data.pledgers[idx].pledged = pledgedVal;
        if (includeGoals && noteVal !== '') data.pledgers[idx].note = noteVal;
        data.pledgers[idx].updatedAt = now;
        updated++;
      } else {
        data.pledgers.push({
          id: `fr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          code,
          name,
          pledged: hasPledged ? pledgedVal : 0,
          note: includeGoals ? noteVal : '',
          updatedAt: now
        });
        indexMap.set(code, data.pledgers.length - 1);
        added++;
      }
    });

    const summaryText = `נוספו ${added} מתרימים חדשים, עודכנו ${updated} קיימים${includeGoals ? ' (כולל יעדים)' : ''}`;
    addLog(data, authUser, 'fundraiser', 'import_csv', `ייבוא CSV: ${summaryText}`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser), summary: summaryText });
  },

  async update_pledge({ req, env, data, authUser }) {
    const code = String(req.code || '').trim();
    const mode = String(req.mode || 'set');
    const amount = Number(req.amount) || 0;
    const note = String(req.note || '').trim();
    const triggerPopup = Boolean(req.triggerPopup);

    if (!code) return errorResponse('נא לבחור מתרים', 400);
    if (authUser.role !== 'admin' && amount === 0 && mode === 'set') {
      return errorResponse('רק מנהל ראשי יכול לאפס יעד ל-₪0', 403);
    }

    let found = false;
    const now = Math.floor(Date.now() / 1000);

    data.pledgers = data.pledgers.map(p => {
      if (String(p.code) !== code) return p;
      found = true;

      const prev = Number(p.pledged) || 0;
      const prevNote = p.note || '';
      const newVal = mode === 'add' ? Math.max(0, prev + amount) : Math.max(0, amount);
      const popupSum = mode === 'add'
        ? (amount > 0 ? amount : newVal)
        : (newVal - prev > 0 ? newVal - prev : newVal);
      const updatedNote = note !== '' ? note : (req.clearNote ? '' : prevNote);

      pushUndoEntry(data, {
        username: authUser.username,
        actor: authUser.displayName,
        code: p.code,
        name: p.name,
        prevExists: true,
        prevPledged: prev,
        prevNote
      });

      const modeText = mode === 'add'
        ? `הוסיף ₪${amount.toLocaleString('he-IL')} (סה״כ ₪${newVal.toLocaleString('he-IL')})`
        : `עדכן מ-₪${prev.toLocaleString('he-IL')} ל-₪${newVal.toLocaleString('he-IL')}`;
      addLog(
        data,
        authUser,
        'pledge',
        'update_pledge',
        `#${p.code} ${p.name}: ${modeText}${note ? ` • "${note}"` : ''}`,
        { type: 'pledge_snapshot', code: String(p.code), name: p.name, prevPledged: prev, prevNote }
      );

      if (triggerPopup && newVal > 0) {
        const displayNote = note !== ''
          ? note
          : (mode === 'add' && amount > 0
            ? `סה״כ יעד אישי מעודכן: ₪${Math.round(newVal).toLocaleString('he-IL')}`
            : 'שותף לבניית הבניין!');
        pushPopup(data, buildPopup('pledge', p.name, popupSum, displayNote, 7));
      }

      return { ...p, pledged: newVal, note: updatedNote, updatedAt: now };
    });

    if (!found) return errorResponse('המתרים לא נמצא', 404);

    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async undo_last_action({ env, data, authUser }) {
    const list = Array.isArray(data.undoHistory) ? data.undoHistory : [];
    const idx = authUser.role === 'admin'
      ? 0
      : list.findIndex(u => u.username === authUser.username);

    if (idx === -1 || !list[idx]) {
      return errorResponse('אין פעולה אחרונה זמינה לביטול', 400);
    }

    const target = list.splice(idx, 1)[0];
    const now = Math.floor(Date.now() / 1000);

    if (!target.prevExists) {
      data.pledgers = data.pledgers.filter(p => String(p.code) !== String(target.code));
      addLog(data, authUser, 'pledge', 'undo', `בוטלה הוספת המתרים החדש #${target.code} ${target.name}`);
    } else {
      data.pledgers = data.pledgers.map(p => {
        if (String(p.code) !== String(target.code)) return p;
        return { ...p, pledged: Number(target.prevPledged) || 0, note: target.prevNote || '', updatedAt: now };
      });
      addLog(data, authUser, 'pledge', 'undo', `בוטל עדכון עבור #${target.code} ${target.name} (הוחזר ל-₪${Number(target.prevPledged || 0).toLocaleString('he-IL')})`);
    }

    data.undoHistory = list;
    await saveData(env, data);
    return jsonResponse({
      status: 'ok',
      user: authUser,
      undoneSummary: `#${target.code} ${target.name}`,
      data: sanitizeForRole(data, authUser)
    });
  },

  async revert_log_entry({ req, env, data, authUser }) {
    const logId = String(req.logId || '');
    if (!logId) return errorResponse('מזהה רשומת לוג חסר', 400);

    const logs = Array.isArray(data.logs) ? data.logs : [];
    const entry = logs.find(l => l.id === logId);
    if (!entry || !entry.revertData) {
      return errorResponse('פעולה זו אינה ניתנת לביטול ישיר', 400);
    }
    if (entry.revertedAt) {
      return errorResponse('פעולה זו כבר בוטלה בעבר', 400);
    }

    const rev = entry.revertData;
    const nowSec = Math.floor(Date.now() / 1000);
    let revertDescription = `בוטלה הפעולה: ${entry.summary}`;

    if (rev.type === 'pledge_snapshot') {
      data.pledgers = data.pledgers.map(p => {
        if (String(p.code) !== String(rev.code)) return p;
        return { ...p, pledged: Number(rev.prevPledged) || 0, note: rev.prevNote || '', updatedAt: nowSec };
      });
      revertDescription = `בוטל עדכון עבור #${rev.code} ${rev.name} (שוחזר ל-₪${Number(rev.prevPledged || 0).toLocaleString('he-IL')})`;
    } else if (rev.type === 'remove_added_fundraiser') {
      data.pledgers = data.pledgers.filter(p => String(p.code) !== String(rev.code));
      revertDescription = `בוטלה הוספת המתרים #${rev.code} ${rev.name}`;
    } else if (rev.type === 'revert_edit_fundraiser') {
      data.pledgers = data.pledgers.map(p => {
        if (String(p.code) !== String(rev.currentCode)) return p;
        return { ...p, code: rev.prevCode, name: rev.prevName, updatedAt: nowSec };
      });
      revertDescription = `בוטלה עריכת מתרים ושוחזר ל-#${rev.prevCode} ${rev.prevName}`;
    } else if (rev.type === 'delete_pledger_snapshot' && rev.pledger) {
      const exists = data.pledgers.some(p => String(p.code) === String(rev.pledger.code));
      if (!exists) {
        data.pledgers.push({ ...rev.pledger, updatedAt: nowSec });
      }
      revertDescription = `שוחזר מתרים שנמחק: #${rev.pledger.code} ${rev.pledger.name}`;
    } else if (rev.type === 'settings_snapshot' && rev.snapshot) {
      SETTINGS_SNAPSHOT_KEYS.forEach(k => {
        if (rev.snapshot[k] !== undefined) data[k] = rev.snapshot[k];
      });
      revertDescription = 'בוטל שינוי ההגדרות / מיתוג ושוחזר המצב הקודם';
    } else if (rev.type === 'banners_snapshot' && rev.banners) {
      data.banners = JSON.parse(JSON.stringify(rev.banners));
      revertDescription = 'בוטל שינוי בכרזות האווירה ושוחזר המצב הקודם';
    } else if (rev.type === 'timer_snapshot' && rev.timer) {
      data.timer = { ...rev.timer };
      revertDescription = 'בוטל שינוי טיימר הבונוס ושוחזר המצב הקודם';
    } else if (rev.type === 'standby_snapshot' && rev.standby) {
      data.standby = { ...rev.standby };
      revertDescription = 'בוטל שינוי מצב ההמתנה ושוחזר המצב הקודם';
    } else if (rev.type === 'media_snapshot' && rev.media) {
      data.media = { ...rev.media, updatedAt: Date.now(), commandId: Date.now() };
      revertDescription = 'בוטל שינוי המצגת/וידאו ושוחזר המצב הקודם';
    } else if (rev.type === 'delete_operator') {
      data.operators = (data.operators || []).filter(o => o.id !== rev.opId);
      revertDescription = `בוטלה הנפקת מקליד: ${rev.displayName} (${rev.username})`;
    } else if (rev.type === 'set_operator_active') {
      data.operators = (data.operators || []).map(o => o.id === rev.opId ? { ...o, active: Boolean(rev.active) } : o);
      revertDescription = `בוטל שינוי סטטוס למקליד ${rev.targetName}`;
    } else if (rev.type === 'restore_operator' && rev.operator) {
      const ops = Array.isArray(data.operators) ? data.operators : [];
      if (!ops.some(o => o.id === rev.operator.id)) {
        data.operators = [...ops, { ...rev.operator }];
      }
      revertDescription = `שוחזר חשבון מקליד שנמחק: ${rev.operator.displayName || rev.operator.username}`;
    } else {
      return errorResponse('סוג ביטול לא נתמך עבור פעולה זו', 400);
    }

    entry.revertedAt = Date.now();
    addLog(data, authUser, entry.category || 'system', 'revert_log', revertDescription);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, revertDescription, data: sanitizeForRole(data, authUser) });
  },

  async delete_pledger({ req, env, data, authUser }) {
    const code = String(req.code || '').trim();
    const found = data.pledgers.find(item => String(item.code) === code);
    data.pledgers = data.pledgers.filter(item => String(item.code) !== code);
    if (found) {
      addLog(
        data,
        authUser,
        'fundraiser',
        'delete_pledger',
        `נמחק מתרים #${found.code} ${found.name}`,
        { type: 'delete_pledger_snapshot', pledger: { ...found } }
      );
    }
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async trigger_popup({ req, env, data, authUser }) {
    const pop = buildPopup('custom', req.title || 'הודעה מיוחדת', req.amount, req.note, req.duration || 8);
    pushPopup(data, pop);
    addLog(data, authUser, 'popup', 'trigger_popup', `שוגרה הודעה כללית: "${pop.title}"${pop.amount > 0 ? ` (₪${pop.amount.toLocaleString('he-IL')})` : ''}`);
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_media({ req, env, data, authUser }) {
    const nowMs = Date.now();
    const currentMedia = { ...createDefaultMedia(), ...(data.media || {}) };
    const incoming = req.media || {};

    let resolvedPos = Number(currentMedia.position) || 0;
    if (currentMedia.playing && currentMedia.updatedAt) {
      resolvedPos += Math.max(0, (nowMs - Number(currentMedia.updatedAt)) / 1000);
    }
    if (typeof incoming.position === 'number' && Number.isFinite(incoming.position)) {
      resolvedPos = Math.max(0, incoming.position);
    }

    const nextMedia = {
      active: incoming.active !== undefined ? Boolean(incoming.active) : Boolean(currentMedia.active),
      sourceType: incoming.sourceType || currentMedia.sourceType || 'local',
      targetMode: incoming.targetMode || currentMedia.targetMode || 'main_only',
      url: incoming.url !== undefined ? String(incoming.url).trim() : (currentMedia.url || ''),
      playing: incoming.playing !== undefined ? Boolean(incoming.playing) : Boolean(currentMedia.playing),
      position: Math.round(resolvedPos * 100) / 100,
      updatedAt: nowMs,
      volume: incoming.volume !== undefined ? clamp(incoming.volume, 0, 1, 1) : clamp(currentMedia.volume, 0, 1, 1),
      muted: incoming.muted !== undefined ? Boolean(incoming.muted) : Boolean(currentMedia.muted),
      allowPopupsOverVideo: incoming.allowPopupsOverVideo !== undefined
        ? Boolean(incoming.allowPopupsOverVideo)
        : (currentMedia.allowPopupsOverVideo !== false),
      commandId: nowMs
    };

    if (nextMedia.active !== currentMedia.active) {
      addLog(
        data,
        authUser,
        'media',
        'media_visibility',
        nextMedia.active ? 'מצגת/וידאו הועלתה לשידור' : 'מצגת/וידאו נסגרה',
        { type: 'media_snapshot', media: { ...currentMedia } }
      );
    } else if (nextMedia.playing !== currentMedia.playing) {
      addLog(
        data,
        authUser,
        'media',
        'media_playback',
        nextMedia.playing ? 'ניגון המצגת חודש' : 'ניגון המצגת הושהה',
        { type: 'media_snapshot', media: { ...currentMedia } }
      );
    }

    data.media = nextMedia;
    await saveData(env, data);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  }
};

/* ==========================================================================
   Storage Service (R2 Primary with ETag Optimistic Locking + KV Backup)
   ========================================================================== */
function mergeWithDefaults(raw) {
  const defaults = createDefaultData();
  const safe = raw && typeof raw === 'object' ? raw : {};
  const rawBanners = safe.banners && typeof safe.banners === 'object' ? safe.banners : {};
  return {
    ...defaults,
    ...safe,
    revision: Number(safe.revision) || 1,
    timer: { ...defaults.timer, ...(safe.timer || {}) },
    standby: { ...defaults.standby, ...(safe.standby || {}) },
    media: { ...defaults.media, ...(safe.media || {}) },
    banners: {
      ...defaults.banners,
      ...rawBanners,
      items: Array.isArray(rawBanners.items) ? rawBanners.items : defaults.banners.items
    },
    pledgers: Array.isArray(safe.pledgers) ? safe.pledgers : [],
    popupQueue: Array.isArray(safe.popupQueue) ? safe.popupQueue : [],
    operators: Array.isArray(safe.operators) ? safe.operators : [],
    logs: Array.isArray(safe.logs) ? safe.logs : [],
    undoHistory: Array.isArray(safe.undoHistory) ? safe.undoHistory : []
  };
}

async function readStateWithMeta(env) {
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;

  if (bucket) {
    try {
      const obj = await bucket.get('campaign_state.json');
      if (obj) {
        const parsed = await obj.json();
        if (parsed && typeof parsed === 'object') {
          return { data: mergeWithDefaults(parsed), etag: obj.etag || null };
        }
      }
    } catch (e) {
      // Fallback to KV below
    }
  }

  if (kv) {
    const raw = await kv.get('campaign_state', { type: 'json' });
    if (raw && typeof raw === 'object') {
      const merged = mergeWithDefaults(raw);
      return { data: merged, etag: null };
    }
  }

  const defaults = createDefaultData();
  defaults.revision = 1;
  await persistState(env, defaults, null);
  return { data: defaults, etag: null };
}

async function loadData(env) {
  const { data } = await readStateWithMeta(env);
  return data;
}

async function persistState(env, data, expectedEtag = null) {
  data.revision = (Number(data.revision) || 0) + 1;
  const serialized = JSON.stringify(data);
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;

  if (bucket) {
    const putOptions = {
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    };
    if (expectedEtag) {
      putOptions.onlyIf = { etagMatches: expectedEtag };
    }
    const putResult = await bucket.put('campaign_state.json', serialized, putOptions);
    if (!putResult) {
      const conflictErr = new Error('CONCURRENT_WRITE_CONFLICT');
      conflictErr.isConflict = true;
      throw conflictErr;
    }
  }

  if (kv) {
    await kv.put('campaign_state', serialized);
  }
}

async function saveData(env, data) {
  await persistState(env, data, null);
}

/**
 * Atomic read-modify-write helper with optimistic concurrency retry.
 * Prevents two operators from overwriting each other's simultaneous entries.
 */
async function mutateState(env, mutatorFn) {
  for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
    const { data, etag } = await readStateWithMeta(env);
    const result = await mutatorFn(data);
    if (result && result.skipSave) {
      return { data, result };
    }
    try {
      await persistState(env, data, etag);
      return { data, result };
    } catch (err) {
      if (err && err.isConflict && attempt < MAX_CONCURRENCY_RETRIES - 1) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('השרת עמוס כעת, אנא נסה שוב בעוד רגע');
}

/* ==========================================================================
   JSON Action Handlers Dispatch Table
   ========================================================================== */
const ACTION_HANDLERS = {
  async auth({ env, authUser }) {
    const data = await loadData(env);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async poll_admin({ env, authUser }) {
    const data = await loadData(env);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async update_settings({ req, env, authUser }) {
    if (req.logoUrl !== undefined && String(req.logoUrl).trim() === '') {
      await removeOldLogos(env['dinner-assets']);
    }

    const { data } = await mutateState(env, data => {
      const prevSnapshot = {};
      SETTINGS_SNAPSHOT_KEYS.forEach(k => {
        prevSnapshot[k] = data[k];
      });

      if (req.title !== undefined) data.title = String(req.title).trim();
      if (req.subtitle !== undefined) data.subtitle = String(req.subtitle).trim();
      if (req.globalGoal !== undefined) data.globalGoal = Math.max(0, Number(req.globalGoal) || 0);
      if (req.highAmountThreshold !== undefined) {
        data.highAmountThreshold = Math.max(LIMITS.MIN_HIGH_THRESHOLD, Number(req.highAmountThreshold) || 25000);
      }

      ['logoUrl', 'bgUrl', 'fontDataUrl', 'headingFontFamily', 'headingFontUrl', 'donorFontFamily', 'donorFontUrl'].forEach(field => {
        if (req[field] !== undefined) data[field] = String(req[field]).trim();
      });

      if (req.cardOpacity !== undefined) {
        data.cardOpacity = clamp(req.cardOpacity, 0, 100, 82);
      }
      if (typeof req.primaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.primaryColor)) {
        data.primaryColor = req.primaryColor;
      }
      if (typeof req.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.accentColor)) {
        data.accentColor = req.accentColor;
      }

      addLog(
        data,
        authUser,
        'settings',
        'update_settings',
        `עודכנו הגדרות קמפיין / מיתוג (יעד: ₪${Number(data.globalGoal).toLocaleString('he-IL')})`,
        { type: 'settings_snapshot', snapshot: prevSnapshot }
      );
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async manage_banners({ req, env, authUser }) {
    const bannerAction = String(req.bannerAction || 'save_settings');
    const { data } = await mutateState(env, data => {
      const prevBanners = JSON.parse(JSON.stringify(data.banners || createDefaultBanners()));
      const current = { ...createDefaultBanners(), ...(data.banners || {}) };
      if (!Array.isArray(current.items)) current.items = [];

      if (bannerAction === 'save_settings') {
        if (req.autoEnabled !== undefined) current.autoEnabled = Boolean(req.autoEnabled);
        if (req.intervalMinutes !== undefined) current.intervalMinutes = clamp(req.intervalMinutes, 1, 60, 5);
        if (req.playFullOnPledge !== undefined) current.playFullOnPledge = Boolean(req.playFullOnPledge);
        addLog(
          data,
          authUser,
          'popup',
          'update_banner_settings',
          `עודכנו הגדרות כרזות אווירה (אוטומטי: ${current.autoEnabled ? `כל ${current.intervalMinutes} דק׳` : 'כבוי'}, ${current.playFullOnPledge ? 'הצגה במלואה בזמן תרומה' : 'תרומה מחליפה מיד'})`,
          { type: 'banners_snapshot', banners: prevBanners }
        );
      } else if (bannerAction === 'add_item') {
        const title = String(req.title || '').trim();
        const subtitle = String(req.subtitle || '').trim();
        const badge = String(req.badge || 'כרזת אווירה').trim();
        const imageUrl = String(req.imageUrl || '').trim();
        const duration = clamp(req.duration, 3, 45, 8);
        if (!title && !imageUrl) throw new Error('חובה להזין כותרת או קובץ תמונה לכרזת האווירה');
        if (current.items.length >= LIMITS.MAX_BANNERS) throw new Error('הגעת למקסימום הכרזות המותר');

        current.items.push({
          id: `bnr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          badge,
          title: title || 'כרזת אווירה',
          subtitle,
          imageUrl,
          duration
        });
        addLog(
          data,
          authUser,
          'popup',
          'add_banner',
          `נוספה כרזת אווירה חדשה: "${title || 'כרזת תמונה'}"`,
          { type: 'banners_snapshot', banners: prevBanners }
        );
      } else if (bannerAction === 'delete_item') {
        const bannerId = String(req.bannerId || '');
        const removed = current.items.find(b => b.id === bannerId);
        current.items = current.items.filter(b => b.id !== bannerId);
        if (removed) {
          addLog(
            data,
            authUser,
            'popup',
            'delete_banner',
            `נמחקה כרזת אווירה: "${removed.title}"`,
            { type: 'banners_snapshot', banners: prevBanners }
          );
        }
      }

      data.banners = current;
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async trigger_banner({ req, env, authUser }) {
    const requestedId = String(req.bannerId || '').trim();
    const triggerAll = Boolean(req.triggerAll) || requestedId === '__ALL__';

    const { data, result } = await mutateState(env, data => {
      const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
      const items = Array.isArray(bannersCfg.items) ? bannersCfg.items : [];

      if (items.length === 0) {
        throw new Error('אין כרזות אווירה מוגדרות במערכת');
      }

      const nowMs = Date.now();
      if (triggerAll) {
        const totalSec = items.reduce((acc, it) => acc + Math.max(3, Number(it.duration) || 8), 0);
        bannersCfg.isPlayingNow = true;
        bannersCfg.playingStartedAt = nowMs;
        bannersCfg.playingEndsAt = nowMs + (totalSec + 2) * 1000;
        data.banners = bannersCfg;

        items.forEach((item, idx) => {
          const pop = buildPopup(
            'banner',
            item.title,
            0,
            item.subtitle || '',
            item.duration || 8,
            item.badge || `כרזת אווירה #${idx + 1}`,
            item.imageUrl || ''
          );
          pushPopup(data, pop);
        });
        addLog(data, authUser, 'popup', 'trigger_all_banners', `שוגר רצף של כל ${items.length} כרזות האווירה לפי המספור`);
        return { bannerTitle: `רצף כל הכרזות (${items.length})` };
      }

      let chosen = null;
      if (requestedId) {
        chosen = items.find(b => b.id === requestedId) || null;
      } else {
        const idx = Math.abs(Number(bannersCfg.currentIndex) || 0) % items.length;
        chosen = items[idx];
        bannersCfg.currentIndex = (idx + 1) % items.length;
      }

      if (!chosen) {
        throw new Error('כרזת האווירה המבוקשת לא נמצאה');
      }

      const durSec = Math.max(3, Number(chosen.duration) || 8);
      bannersCfg.isPlayingNow = true;
      bannersCfg.playingStartedAt = nowMs;
      bannersCfg.playingEndsAt = nowMs + (durSec + 2) * 1000;
      data.banners = bannersCfg;

      const pop = buildPopup(
        'banner',
        chosen.title,
        0,
        chosen.subtitle || '',
        durSec,
        chosen.badge || 'כרזת אווירה',
        chosen.imageUrl || ''
      );
      pushPopup(data, pop);
      addLog(data, authUser, 'popup', 'trigger_banner', `שוגרה כרזת אווירה: "${chosen.title}"`);
      return { bannerTitle: chosen.title };
    });

    return jsonResponse({ status: 'ok', user: authUser, bannerTitle: result.bannerTitle, data: sanitizeForRole(data, authUser) });
  },

  async stop_banners({ env, authUser }) {
    const { data } = await mutateState(env, data => {
      const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
      bannersCfg.isPlayingNow = false;
      bannersCfg.playingStartedAt = 0;
      bannersCfg.playingEndsAt = 0;
      bannersCfg.stopCommandId = Date.now();
      data.banners = bannersCfg;

      if (Array.isArray(data.popupQueue)) {
        data.popupQueue = data.popupQueue.filter(item => item && item.type !== 'banner');
      }
      if (data.popup && data.popup.type === 'banner') {
        data.popup = createDefaultPopup();
      }

      addLog(data, authUser, 'popup', 'stop_banners', 'הצגת כרזות האווירה הופסקה מיידית');
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async manage_operators({ req, env, authUser }) {
    const opAction = String(req.opAction || '');
    const { data } = await mutateState(env, data => {
      if (!Array.isArray(data.operators)) data.operators = [];

      if (opAction === 'add') {
        const username = String(req.opUsername || '').trim();
        const password = String(req.opPassword || '').trim();
        const displayName = String(req.opDisplayName || '').trim() || username;

        if (!username || !password) throw new Error('חובה להזין שם משתמש וסיסמה למקליד');
        if (username.toLowerCase() === 'admin') throw new Error('שם המשתמש admin שמור למנהל הראשי');
        if (data.operators.some(o => String(o.username).toLowerCase() === username.toLowerCase())) {
          throw new Error('שם משתמש זה כבר קיים במערכת');
        }

        const newId = `op_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        data.operators.push({
          id: newId,
          username,
          password,
          displayName,
          active: true,
          createdAt: Date.now()
        });
        addLog(
          data,
          authUser,
          'system',
          'add_operator',
          `נוצר חשבון מקליד חדש: ${displayName} (${username})`,
          { type: 'delete_operator', opId: newId, displayName, username }
        );
      } else if (opAction === 'toggle') {
        const opId = String(req.opId || '');
        let targetName = '';
        let prevActive = true;
        let nextActive = false;
        data.operators = data.operators.map(o => {
          if (o.id !== opId) return o;
          targetName = o.displayName || o.username;
          prevActive = o.active !== false;
          nextActive = !prevActive;
          return { ...o, active: nextActive };
        });
        if (targetName) {
          addLog(
            data,
            authUser,
            'system',
            'toggle_operator',
            `חשבון המקליד ${targetName} ${nextActive ? 'הופעל' : 'הושבת'}`,
            { type: 'set_operator_active', opId, targetName, active: prevActive }
          );
        }
      } else if (opAction === 'delete') {
        const opId = String(req.opId || '');
        const found = data.operators.find(o => o.id === opId);
        data.operators = data.operators.filter(o => o.id !== opId);
        if (found) {
          addLog(
            data,
            authUser,
            'system',
            'delete_operator',
            `נמחק חשבון המקליד: ${found.displayName || found.username}`,
            { type: 'restore_operator', operator: { ...found } }
          );
        }
      }
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_timer({ req, env, authUser }) {
    const { data } = await mutateState(env, data => {
      const prevTimer = { ...(data.timer || {}) };
      const active = Boolean(req.active);
      const label = String(req.label || 'שעת ההכפלה').trim();
      const durationSec = clamp(req.durationSec, 10, 86400, 900);
      data.timer = {
        active,
        label,
        durationSec,
        endTime: active ? (Date.now() + durationSec * 1000) : 0
      };
      addLog(
        data,
        authUser,
        'settings',
        'control_timer',
        active ? `הופעל טיימר "${label}" ל-${Math.round(durationSec / 60)} דקות` : 'טיימר הבונוס הופסק',
        { type: 'timer_snapshot', timer: prevTimer }
      );
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_standby({ req, env, authUser }) {
    const { data } = await mutateState(env, data => {
      const prevStandby = { ...(data.standby || {}) };
      const active = Boolean(req.active);
      const title = String(req.title || data.standby?.title || 'ברוכים הבאים').trim();
      const subtitle = String(req.subtitle || data.standby?.subtitle || '').trim();
      data.standby = { active, title, subtitle };
      addLog(
        data,
        authUser,
        'settings',
        'control_standby',
        active ? `הופעל מצב המתנה / פתיחה ("${title}")` : 'מצב המתנה כובה — חזרה ללוח התורמים',
        { type: 'standby_snapshot', standby: prevStandby }
      );
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async clear_logs({ env, authUser }) {
    const { data } = await mutateState(env, data => {
      data.logs = [];
      addLog(data, authUser, 'system', 'clear_logs', 'יומן הפעולות נוקה על ידי המנהל הראשי');
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async restore_backup({ req, env, authUser }) {
    const backup = req.backupData;
    if (!backup || typeof backup !== 'object' || !Array.isArray(backup.pledgers)) {
      return errorResponse('קובץ הגיבוי אינו תקין', 400);
    }
    const merged = mergeWithDefaults(backup);
    addLog(merged, authUser, 'system', 'restore_backup', `שוחזר גיבוי מלא (${merged.pledgers.length} מתרימים)`);
    await saveData(env, merged);
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(merged, authUser) });
  },

  async reset_fundraisers({ req, env, authUser, adminPass }) {
    if (String(req.confirmPassword || '').trim() !== adminPass) {
      return errorResponse('סיסמת הניהול לאימות איפוס שגויה', 403);
    }
    const resetMode = String(req.resetMode || 'zero_goals');
    const { data } = await mutateState(env, data => {
      if (resetMode === 'delete_all') {
        data.pledgers = [];
        addLog(data, authUser, 'system', 'reset_delete_all', 'בוצעה מחיקה מלאה של כל המתרימים במערכת');
      } else {
        const now = Math.floor(Date.now() / 1000);
        data.pledgers = data.pledgers.map(p => ({ ...p, pledged: 0, note: '', updatedAt: now }));
        addLog(data, authUser, 'system', 'reset_zero_goals', 'כל יעדי המתרימים אופסו ל-₪0');
      }
      data.popup = createDefaultPopup();
      data.popupQueue = [];
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async import_fundraisers({ req, env, authUser }) {
    const rows = Array.isArray(req.rows) ? req.rows : [];
    const includeGoals = Boolean(req.includeGoals);
    if (rows.length === 0) return errorResponse('לא נמצאו שורות תקינות בקובץ', 400);

    const { data, result } = await mutateState(env, data => {
      const indexMap = new Map();
      data.pledgers.forEach((item, idx) => indexMap.set(String(item.code), idx));

      let added = 0;
      let updated = 0;
      const now = Math.floor(Date.now() / 1000);

      rows.forEach(row => {
        const code = String(row.code || '').trim();
        const name = String(row.name || '').trim();
        if (!code || !name) return;

        const hasPledged = includeGoals && row.pledged !== undefined && !isNaN(Number(row.pledged));
        const pledgedVal = hasPledged ? Math.max(0, Number(row.pledged)) : 0;
        const noteVal = includeGoals && row.note ? String(row.note).trim() : '';

        if (indexMap.has(code)) {
          const idx = indexMap.get(code);
          data.pledgers[idx].name = name;
          if (hasPledged) data.pledgers[idx].pledged = pledgedVal;
          if (includeGoals && noteVal !== '') data.pledgers[idx].note = noteVal;
          data.pledgers[idx].updatedAt = now;
          updated++;
        } else {
          data.pledgers.push({
            id: `fr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            code,
            name,
            pledged: hasPledged ? pledgedVal : 0,
            note: includeGoals ? noteVal : '',
            updatedAt: now
          });
          indexMap.set(code, data.pledgers.length - 1);
          added++;
        }
      });

      const summaryText = `נוספו ${added} מתרימים חדשים, עודכנו ${updated} קיימים${includeGoals ? ' (כולל יעדים)' : ''}`;
      addLog(data, authUser, 'fundraiser', 'import_csv', `ייבוא CSV: ${summaryText}`);
      return { summaryText };
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser), summary: result.summaryText });
  },

  async save_fundraiser({ req, env, authUser }) {
    const origCode = String(req.origCode || '').trim();
    const code = String(req.code || '').trim();
    const name = String(req.name || '').trim();
    const initialAmount = req.pledged !== undefined ? Math.max(0, Number(req.pledged) || 0) : 0;
    const initialNote = req.note !== undefined ? String(req.note).trim() : '';
    const triggerPopup = Boolean(req.triggerPopup);

    if (!code || !name) return errorResponse('חובה להזין מספר מתרים ושם מלא', 400);

    const { data } = await mutateState(env, data => {
      const duplicate = data.pledgers.some(item => String(item.code) === code && code !== origCode);
      if (duplicate) throw new Error('מספר מתרים זה כבר קיים במערכת');

      const now = Math.floor(Date.now() / 1000);
      let found = false;

      if (origCode) {
        data.pledgers = data.pledgers.map(p => {
          if (String(p.code) !== origCode) return p;
          found = true;
          const prevCode = String(p.code);
          const prevName = String(p.name);
          addLog(
            data,
            authUser,
            'fundraiser',
            'edit_fundraiser',
            `עודכנו פרטי מתרים #${origCode} -> #${code} (${name})`,
            { type: 'revert_edit_fundraiser', currentCode: code, prevCode, prevName }
          );
          return { ...p, code, name, updatedAt: now };
        });
      }

      if (!found) {
        data.pledgers.push({
          id: `fr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          code,
          name,
          pledged: initialAmount,
          note: initialNote,
          updatedAt: now
        });

        pushUndoEntry(data, {
          username: authUser.username,
          actor: authUser.displayName,
          code,
          name,
          prevExists: false,
          prevPledged: 0,
          prevNote: ''
        });

        addLog(
          data,
          authUser,
          initialAmount > 0 ? 'pledge' : 'fundraiser',
          'add_fundraiser',
          `נוסף מתרים חדש #${code} ${name}${initialAmount > 0 ? ` עם התחייבות ₪${initialAmount.toLocaleString('he-IL')}` : ''}`,
          { type: 'remove_added_fundraiser', code, name }
        );

        if (triggerPopup && initialAmount > 0) {
          pushPopup(data, buildPopup('pledge', name, initialAmount, initialNote || 'שותף לבניית הבניין!', 7));
        }
      }
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async update_pledge({ req, env, authUser }) {
    const code = String(req.code || '').trim();
    const mode = String(req.mode || 'set');
    const amount = Number(req.amount) || 0;
    const note = String(req.note || '').trim();
    const triggerPopup = Boolean(req.triggerPopup);

    if (!code) return errorResponse('נא לבחור מתרים', 400);
    if (authUser.role !== 'admin' && amount === 0 && mode === 'set') {
      return errorResponse('רק מנהל ראשי יכול לאפס יעד ל-₪0', 403);
    }

    const { data } = await mutateState(env, data => {
      let found = false;
      const now = Math.floor(Date.now() / 1000);

      data.pledgers = data.pledgers.map(p => {
        if (String(p.code) !== code) return p;
        found = true;

        const prev = Number(p.pledged) || 0;
        const prevNote = p.note || '';
        const newVal = mode === 'add' ? Math.max(0, prev + amount) : Math.max(0, amount);
        const popupSum = mode === 'add'
          ? (amount > 0 ? amount : newVal)
          : (newVal - prev > 0 ? newVal - prev : newVal);
        const updatedNote = note !== '' ? note : (req.clearNote ? '' : prevNote);

        pushUndoEntry(data, {
          username: authUser.username,
          actor: authUser.displayName,
          code: p.code,
          name: p.name,
          prevExists: true,
          prevPledged: prev,
          prevNote
        });

        const modeText = mode === 'add'
          ? `הוסיף ₪${amount.toLocaleString('he-IL')} (סה״כ ₪${newVal.toLocaleString('he-IL')})`
          : `עדכן מ-₪${prev.toLocaleString('he-IL')} ל-₪${newVal.toLocaleString('he-IL')}`;
        addLog(
          data,
          authUser,
          'pledge',
          'update_pledge',
          `#${p.code} ${p.name}: ${modeText}${note ? ` • "${note}"` : ''}`,
          { type: 'pledge_snapshot', code: String(p.code), name: p.name, prevPledged: prev, prevNote }
        );

        if (triggerPopup && newVal > 0) {
        const displayNote = note !== ''
          ? note
          : (mode === 'add' && amount > 0
            ? `סה״כ יעד אישי מעודכן: ₪${Math.round(newVal).toLocaleString('he-IL')}`
            : 'שותף לבניית הבניין!');
        pushPopup(data, buildPopup('pledge', p.name, popupSum, displayNote, 7));

        const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
        if (!bannersCfg.playFullOnPledge && bannersCfg.isPlayingNow) {
          bannersCfg.isPlayingNow = false;
          bannersCfg.playingStartedAt = 0;
          bannersCfg.playingEndsAt = 0;
          data.banners = bannersCfg;
        }
      }

      return { ...p, pledged: newVal, note: updatedNote, updatedAt: now };
    });

    if (!found) {
        throw new Error('המתרים לא נמצא');
      }
    });

    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async undo_last_action({ env, authUser }) {
    const { data, result } = await mutateState(env, data => {
      const list = Array.isArray(data.undoHistory) ? data.undoHistory : [];
      const idx = authUser.role === 'admin'
        ? 0
        : list.findIndex(u => u.username === authUser.username);

      if (idx === -1 || !list[idx]) {
        throw new Error('אין פעולה אחרונה זמינה לביטול');
      }

      const target = list.splice(idx, 1)[0];
      const now = Math.floor(Date.now() / 1000);

      if (!target.prevExists) {
        data.pledgers = data.pledgers.filter(p => String(p.code) !== String(target.code));
        addLog(data, authUser, 'pledge', 'undo', `בוטלה הוספת המתרים החדש #${target.code} ${target.name}`);
      } else {
        data.pledgers = data.pledgers.map(p => {
          if (String(p.code) !== String(target.code)) return p;
          return { ...p, pledged: Number(target.prevPledged) || 0, note: target.prevNote || '', updatedAt: now };
        });
        addLog(data, authUser, 'pledge', 'undo', `בוטל עדכון עבור #${target.code} ${target.name} (הוחזר ל-₪${Number(target.prevPledged || 0).toLocaleString('he-IL')})`);
      }

      data.undoHistory = list;
      return { undoneSummary: `#${target.code} ${target.name}` };
    });

    return jsonResponse({
      status: 'ok',
      user: authUser,
      undoneSummary: result.undoneSummary,
      data: sanitizeForRole(data, authUser)
    });
  },

  async revert_log_entry({ req, env, authUser }) {
    const logId = String(req.logId || '');
    if (!logId) return errorResponse('מזהה רשומת לוג חסר', 400);

    const { data, result } = await mutateState(env, data => {
      const logs = Array.isArray(data.logs) ? data.logs : [];
      const entry = logs.find(l => l.id === logId);
      if (!entry || !entry.revertData) {
        throw new Error('פעולה זו אינה ניתנת לביטול ישיר');
      }
      if (entry.revertedAt) {
        throw new Error('פעולה זו כבר בוטלה בעבר');
      }

      const rev = entry.revertData;
      const nowSec = Math.floor(Date.now() / 1000);
      let revertDescription = `בוטלה הפעולה: ${entry.summary}`;

      if (rev.type === 'pledge_snapshot') {
        data.pledgers = data.pledgers.map(p => {
          if (String(p.code) !== String(rev.code)) return p;
          return { ...p, pledged: Number(rev.prevPledged) || 0, note: rev.prevNote || '', updatedAt: nowSec };
        });
        revertDescription = `בוטל עדכון עבור #${rev.code} ${rev.name} (שוחזר ל-₪${Number(rev.prevPledged || 0).toLocaleString('he-IL')})`;
      } else if (rev.type === 'remove_added_fundraiser') {
        data.pledgers = data.pledgers.filter(p => String(p.code) !== String(rev.code));
        revertDescription = `בוטלה הוספת המתרים #${rev.code} ${rev.name}`;
      } else if (rev.type === 'revert_edit_fundraiser') {
        data.pledgers = data.pledgers.map(p => {
          if (String(p.code) !== String(rev.currentCode)) return p;
          return { ...p, code: rev.prevCode, name: rev.prevName, updatedAt: nowSec };
        });
        revertDescription = `בוטלה עריכת מתרים ושוחזר ל-#${rev.prevCode} ${rev.prevName}`;
      } else if (rev.type === 'delete_pledger_snapshot' && rev.pledger) {
        const exists = data.pledgers.some(p => String(p.code) === String(rev.pledger.code));
        if (!exists) {
          data.pledgers.push({ ...rev.pledger, updatedAt: nowSec });
        }
        revertDescription = `שוחזר מתרים שנמחק: #${rev.pledger.code} ${rev.pledger.name}`;
      } else if (rev.type === 'settings_snapshot' && rev.snapshot) {
        SETTINGS_SNAPSHOT_KEYS.forEach(k => {
          if (rev.snapshot[k] !== undefined) data[k] = rev.snapshot[k];
        });
        revertDescription = 'בוטל שינוי ההגדרות / מיתוג ושוחזר המצב הקודם';
      } else if (rev.type === 'banners_snapshot' && rev.banners) {
        data.banners = JSON.parse(JSON.stringify(rev.banners));
        revertDescription = 'בוטל שינוי בכרזות האווירה ושוחזר המצב הקודם';
      } else if (rev.type === 'timer_snapshot' && rev.timer) {
        data.timer = { ...rev.timer };
        revertDescription = 'בוטל שינוי טיימר הבונוס ושוחזר המצב הקודם';
      } else if (rev.type === 'standby_snapshot' && rev.standby) {
        data.standby = { ...rev.standby };
        revertDescription = 'בוטל שינוי מצב ההמתנה ושוחזר המצב הקודם';
      } else if (rev.type === 'media_snapshot' && rev.media) {
        data.media = { ...rev.media, updatedAt: Date.now(), commandId: Date.now() };
        revertDescription = 'בוטל שינוי המצגת/וידאו ושוחזר המצב הקודם';
      } else if (rev.type === 'delete_operator') {
        data.operators = (data.operators || []).filter(o => o.id !== rev.opId);
        revertDescription = `בוטלה הנפקת מקליד: ${rev.displayName} (${rev.username})`;
      } else if (rev.type === 'set_operator_active') {
        data.operators = (data.operators || []).map(o => o.id === rev.opId ? { ...o, active: Boolean(rev.active) } : o);
        revertDescription = `בוטל שינוי סטטוס למקליד ${rev.targetName}`;
      } else if (rev.type === 'restore_operator' && rev.operator) {
        const ops = Array.isArray(data.operators) ? data.operators : [];
        if (!ops.some(o => o.id === rev.operator.id)) {
          data.operators = [...ops, { ...rev.operator }];
        }
        revertDescription = `שוחזר חשבון מקליד שנמחק: ${rev.operator.displayName || rev.operator.username}`;
      } else {
        throw new Error('סוג ביטול לא נתמך עבור פעולה זו');
      }

      entry.revertedAt = Date.now();
      addLog(data, authUser, entry.category || 'system', 'revert_log', revertDescription);
      return { revertDescription };
    });

    return jsonResponse({ status: 'ok', user: authUser, revertDescription: result.revertDescription, data: sanitizeForRole(data, authUser) });
  },

  async delete_pledger({ req, env, authUser }) {
    const code = String(req.code || '').trim();
    const { data } = await mutateState(env, data => {
      const found = data.pledgers.find(item => String(item.code) === code);
      data.pledgers = data.pledgers.filter(item => String(item.code) !== code);
      if (found) {
        addLog(
          data,
          authUser,
          'fundraiser',
          'delete_pledger',
          `נמחק מתרים #${found.code} ${found.name}`,
          { type: 'delete_pledger_snapshot', pledger: { ...found } }
        );
      }
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async trigger_popup({ req, env, authUser }) {
    const { data } = await mutateState(env, data => {
      const pop = buildPopup('custom', req.title || 'הודעה מיוחדת', req.amount, req.note, req.duration || 8);
      pushPopup(data, pop);
      addLog(data, authUser, 'popup', 'trigger_popup', `שוגרה הודעה כללית: "${pop.title}"${pop.amount > 0 ? ` (₪${pop.amount.toLocaleString('he-IL')})` : ''}`);
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  },

  async control_media({ req, env, authUser }) {
    const { data } = await mutateState(env, data => {
      const nowMs = Date.now();
      const currentMedia = { ...createDefaultMedia(), ...(data.media || {}) };
      const incoming = req.media || {};

      let resolvedPos = Number(currentMedia.position) || 0;
      if (currentMedia.playing && currentMedia.updatedAt) {
        resolvedPos += Math.max(0, (nowMs - Number(currentMedia.updatedAt)) / 1000);
      }
      if (typeof incoming.position === 'number' && Number.isFinite(incoming.position)) {
        resolvedPos = Math.max(0, incoming.position);
      }

      const nextMedia = {
        active: incoming.active !== undefined ? Boolean(incoming.active) : Boolean(currentMedia.active),
        sourceType: incoming.sourceType || currentMedia.sourceType || 'local',
        targetMode: incoming.targetMode || currentMedia.targetMode || 'main_only',
        url: incoming.url !== undefined ? String(incoming.url).trim() : (currentMedia.url || ''),
        playing: incoming.playing !== undefined ? Boolean(incoming.playing) : Boolean(currentMedia.playing),
        position: Math.round(resolvedPos * 100) / 100,
        updatedAt: nowMs,
        volume: incoming.volume !== undefined ? clamp(incoming.volume, 0, 1, 1) : clamp(currentMedia.volume, 0, 1, 1),
        muted: incoming.muted !== undefined ? Boolean(incoming.muted) : Boolean(currentMedia.muted),
        allowPopupsOverVideo: incoming.allowPopupsOverVideo !== undefined
          ? Boolean(incoming.allowPopupsOverVideo)
          : (currentMedia.allowPopupsOverVideo !== false),
        commandId: nowMs
      };

      if (nextMedia.active !== currentMedia.active) {
        addLog(
          data,
          authUser,
          'media',
          'media_visibility',
          nextMedia.active ? 'מצגת/וידאו הועלתה לשידור' : 'מצגת/וידאו נסגרה',
          { type: 'media_snapshot', media: { ...currentMedia } }
        );
      } else if (nextMedia.playing !== currentMedia.playing) {
        addLog(
          data,
          authUser,
          'media',
          'media_playback',
          nextMedia.playing ? 'ניגון המצגת חודש' : 'ניגון המצגת הושהה',
          { type: 'media_snapshot', media: { ...currentMedia } }
        );
      }

      data.media = nextMedia;
    });
    return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
  }
};

/* ==========================================================================
   Cloudflare Pages HTTP Entry Points
   ========================================================================== */
export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet({ env }) {
  try {
    const data = await loadData(env);
    return jsonResponse({ status: 'ok', data: sanitizeForPublic(data) });
  } catch (err) {
    return errorResponse('שגיאה בקריאת נתונים מהשרת: ' + err.message, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const headerAction = request.headers.get('x-action') || '';
    if (headerAction === 'report_banner_state') {
      let req = {};
      try { req = await request.json(); } catch (e) {}
      const nextPlaying = Boolean(req.isPlayingNow);
      const durationMs = Math.max(0, Number(req.durationMs) || 0);
      await mutateState(env, data => {
        const bannersCfg = { ...createDefaultBanners(), ...(data.banners || {}) };
        if (!nextPlaying && !bannersCfg.isPlayingNow) {
          return { skipSave: true };
        }
        bannersCfg.isPlayingNow = nextPlaying;
        if (nextPlaying) {
          bannersCfg.playingStartedAt = Date.now();
          bannersCfg.playingEndsAt = durationMs > 0 ? (Date.now() + durationMs + 1500) : (Date.now() + 60000);
        } else {
          bannersCfg.playingStartedAt = 0;
          bannersCfg.playingEndsAt = 0;
        }
        data.banners = bannersCfg;
      });
      return jsonResponse({ status: 'ok' });
    }

    const adminPass = String(env.ADMIN_PASSWORD || '').trim();
    if (!adminPass) {
      return errorResponse('משתנה סביבה ADMIN_PASSWORD לא הוגדר בשרת', 500);
    }

    if (UPLOAD_PROFILES[headerAction]) {
      return await handleBinaryUpload(headerAction, request, env, adminPass);
    }

    let req;
    try {
      req = await request.json();
    } catch (e) {
      return errorResponse('מבנה בקשת JSON לא תקין', 400);
    }

    if (!req || typeof req !== 'object') {
      return errorResponse('בקשה ריקה', 400);
    }

    if (!env.DINNER_KV && !env['dinner-assets']) {
      return errorResponse('חיבור מסד נתונים DINNER_KV או R2 חסר בהגדרות הפרויקט', 500);
    }

    const initialData = await loadData(env);
    const authUser = authenticateUser(env, initialData, req.username, req.password);
    if (!authUser) {
      return errorResponse('שם משתמש או סיסמה שגויים', 401);
    }

    const action = String(req.action || '');
    if (authUser.role !== 'admin' && !OPERATOR_ALLOWED_ACTIONS.has(action)) {
      return errorResponse('אין לך הרשאה לביצוע פעולה זו (מיועד למנהל ראשי בלבד)', 403);
    }

    
    const handler = ACTION_HANDLERS[action];
    if (!handler) {
      return errorResponse('פעולה לא מוכרת', 400);
    }

    return await handler({ req, env, data: initialData, authUser, adminPass });
  } catch (err) {
    return errorResponse(err.message || 'שגיאת שרת פנימית', 400);
  }
}