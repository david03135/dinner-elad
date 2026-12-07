const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password, X-File-Name, X-Action',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
};

function getDefaultPopup() {
  return {
    id: 0,
    type: 'pledge',
    title: '',
    amount: 0,
    note: '',
    duration: 7,
    timestamp: 0
  };
}

function getDefaultData() {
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
    popup: getDefaultPopup(),
    popupQueue: [],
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
    media: {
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
    }
  };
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

async function loadData(env) {
  const defaults = getDefaultData();
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;

  const mergeWithDefaults = (raw) => ({
    ...defaults,
    ...raw,
    timer: { ...defaults.timer, ...(raw.timer || {}) },
    standby: { ...defaults.standby, ...(raw.standby || {}) },
    media: { ...defaults.media, ...(raw.media || {}) },
    popupQueue: Array.isArray(raw.popupQueue) ? raw.popupQueue : [],
    operators: Array.isArray(raw.operators) ? raw.operators : [],
    logs: Array.isArray(raw.logs) ? raw.logs : [],
    undoHistory: Array.isArray(raw.undoHistory) ? raw.undoHistory : []
  });

  if (bucket) {
    try {
      const obj = await bucket.get('campaign_state.json');
      if (obj) {
        const parsed = await obj.json();
        if (parsed && typeof parsed === 'object') {
          return mergeWithDefaults(parsed);
        }
      }
    } catch (e) {}
  }

  if (kv) {
    const raw = await kv.get('campaign_state', { type: 'json' });
    if (raw && typeof raw === 'object') {
      const merged = mergeWithDefaults(raw);
      if (bucket) {
        await bucket.put('campaign_state.json', JSON.stringify(merged), {
          httpMetadata: { contentType: 'application/json; charset=utf-8' }
        }).catch(() => {});
      }
      return merged;
    }
  }

  await saveData(env, defaults);
  return defaults;
}

async function saveData(env, data) {
  const serialized = JSON.stringify(data);
  const bucket = env['dinner-assets'];
  const kv = env.DINNER_KV;
  const tasks = [];

  if (bucket) {
    tasks.push(
      bucket.put('campaign_state.json', serialized, {
        httpMetadata: { contentType: 'application/json; charset=utf-8' }
      })
    );
  }
  if (kv) {
    tasks.push(kv.put('campaign_state', serialized));
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

function buildPopup(type, title, amount, note, duration = 7) {
  return {
    id: Date.now() + Math.floor(Math.random() * 1000),
    type,
    title: String(title || '').trim(),
    amount: Math.max(0, Number(amount) || 0),
    note: String(note || '').trim(),
    duration: Math.max(3, Math.min(30, Number(duration) || 7)),
    timestamp: Math.floor(Date.now() / 1000)
  };
}

function pushPopup(data, popupObj) {
  data.popup = popupObj;
  if (!Array.isArray(data.popupQueue)) data.popupQueue = [];
  data.popupQueue.push(popupObj);
  if (data.popupQueue.length > 25) {
    data.popupQueue = data.popupQueue.slice(-25);
  }
}

function addLog(data, authUser, category, action, summary) {
  if (!Array.isArray(data.logs)) data.logs = [];
  data.logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    actor: authUser ? (authUser.displayName || authUser.username) : 'מערכת',
    username: authUser ? authUser.username : 'system',
    role: authUser ? authUser.role : 'admin',
    category: String(category || 'system'),
    action: String(action || ''),
    summary: String(summary || '')
  });
  if (data.logs.length > 500) {
    data.logs = data.logs.slice(0, 500);
  }
}

function pushUndoEntry(data, entry) {
  if (!Array.isArray(data.undoHistory)) data.undoHistory = [];
  data.undoHistory.unshift({
    id: `undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    ...entry
  });
  if (data.undoHistory.length > 40) {
    data.undoHistory = data.undoHistory.slice(0, 40);
  }
}

function authenticateUser(env, data, username, password) {
  const adminPass = String(env.ADMIN_PASSWORD || '').trim();
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '').trim();

  if (!cleanPass) return null;

  if ((!cleanUser || cleanUser.toLowerCase() === 'admin') && cleanPass === adminPass) {
    return {
      role: 'admin',
      username: 'admin',
      displayName: 'מנהל ראשי'
    };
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
  if (authUser.role === 'admin') {
    return data;
  }
  const recentPledgeLogs = (data.logs || [])
    .filter(l => l.category === 'pledge' || l.category === 'fundraiser')
    .slice(0, 20);
  const myUndo = (data.undoHistory || []).filter(u => u.username === authUser.username).slice(0, 10);
  return {
    ...data,
    operators: [],
    logs: recentPledgeLogs,
    undoHistory: myUndo
  };
}

async function removeOldLogos(bucket) {
  if (!bucket) return;
  const exts = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'];
  await Promise.all(
    exts.map(ext => bucket.delete(`logo.${ext}`).catch(() => {}))
  );
}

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
    const adminPass = String(env.ADMIN_PASSWORD || '').trim();
    if (!adminPass) {
      return errorResponse('משתנה סביבה ADMIN_PASSWORD לא הוגדר בשרת', 500);
    }

    const headerAction = request.headers.get('x-action') || '';
    const headerPass = String(request.headers.get('x-admin-password') || '').trim();
    const adminActor = { role: 'admin', username: 'admin', displayName: 'מנהל ראשי' };
    if (headerAction === 'upload_logo_binary') {
      if (headerPass !== adminPass) {
        return errorResponse('סיסמת ניהול שגויה', 401);
      }

      const kv = env.DINNER_KV;
      const bucket = env['dinner-assets'];
      const publicBase = String(env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');

      if (!kv) return errorResponse('חיבור מסד נתונים DINNER_KV חסר', 500);
      if (!bucket) return errorResponse('חיבור אחסון R2 בשם dinner-assets חסר', 500);
      if (!publicBase) return errorResponse('משתנה סביבה R2_PUBLIC_URL חסר', 500);
      if (!request.body) return errorResponse('לא התקבל גוף קובץ להעלאה', 400);

      const rawName = decodeURIComponent(request.headers.get('x-file-name') || 'logo.png');
      const extMatch = rawName.toLowerCase().match(/\.([a-z0-9]+)$/);
      const ext = extMatch ? extMatch[1] : 'png';
      const allowedExt = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'];

      if (!allowedExt.includes(ext)) {
        return errorResponse('פורמט קובץ לא נתמך (מותרים: PNG, JPG, WEBP, SVG, GIF)', 400);
      }

      const mimeMap = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        gif: 'image/gif'
      };

      const contentType = request.headers.get('content-type') || mimeMap[ext] || 'image/png';
      await removeOldLogos(bucket);

      const objectKey = `logo.${ext}`;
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
      data.logoUrl = fullUrl;
      addLog(data, adminActor, 'settings', 'upload_logo', `הועלה לוגו חדש (${rawName})`);
      await saveData(env, data);

      return jsonResponse({ status: 'ok', logoUrl: fullUrl, size: putResult.size, data });
    }

    if (headerAction === 'upload_font_binary') {
      if (headerPass !== adminPass) {
        return errorResponse('סיסמת ניהול שגויה', 401);
      }

      const bucket = env['dinner-assets'];
      const publicBase = String(env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');

      if (!bucket) return errorResponse('חיבור אחסון R2 בשם dinner-assets חסר', 500);
      if (!publicBase) return errorResponse('משתנה סביבה R2_PUBLIC_URL חסר', 500);
      if (!request.body) return errorResponse('לא התקבל קובץ פונט להעלאה', 400);

      const rawName = decodeURIComponent(request.headers.get('x-file-name') || 'font.woff2');
      const fontTarget = request.headers.get('x-font-target') === 'donor' ? 'donor' : 'heading';
      const extMatch = rawName.toLowerCase().match(/\.([a-z0-9]+)$/);
      const ext = extMatch ? extMatch[1] : 'woff2';
      const allowedFontExt = ['woff2', 'woff', 'ttf', 'otf'];

      if (!allowedFontExt.includes(ext)) {
        return errorResponse('פורמט פונט לא נתמך (מותרים: WOFF2, WOFF, TTF, OTF)', 400);
      }

      const mimeMap = {
        woff2: 'font/woff2',
        woff: 'font/woff',
        ttf: 'font/ttf',
        otf: 'font/otf'
      };

      const contentType = request.headers.get('content-type') || mimeMap[ext] || 'font/woff2';
      const objectKey = `font_${fontTarget}.${ext}`;
      const putResult = await bucket.put(objectKey, request.body, {
        httpMetadata: {
          contentType,
          cacheControl: 'public, max-age=31536000'
        }
      });

      if (!putResult || !putResult.size) {
        return errorResponse('קובץ הפונט שנשמר ב-R2 ריק', 500);
      }

      const data = await loadData(env);
      const fullUrl = `${publicBase}/${objectKey}?v=${Date.now()}`;
      if (fontTarget === 'donor') {
        data.donorFontUrl = fullUrl;
      } else {
        data.headingFontUrl = fullUrl;
      }
      addLog(data, adminActor, 'settings', 'upload_font', `הועלה פונט מותאם (${fontTarget === 'donor' ? 'מתרימים' : 'כותרות'}): ${rawName}`);
      await saveData(env, data);

      return jsonResponse({ status: 'ok', fontUrl: fullUrl, target: fontTarget, size: putResult.size, data });
    }

    if (headerAction === 'upload_media_binary') {
      if (headerPass !== adminPass) {
        return errorResponse('סיסמת ניהול שגויה', 401);
      }

      const kv = env.DINNER_KV;
      const bucket = env['dinner-assets'];
      const publicBase = String(env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');

      if (!kv) return errorResponse('חיבור מסד נתונים DINNER_KV חסר', 500);
      if (!bucket) return errorResponse('חיבור אחסון R2 בשם dinner-assets חסר', 500);
      if (!publicBase) return errorResponse('משתנה סביבה R2_PUBLIC_URL חסר', 500);
      if (!request.body) return errorResponse('לא התקבל קובץ וידאו להעלאה', 400);

      const rawName = decodeURIComponent(request.headers.get('x-file-name') || 'presentation.mp4');
      const extMatch = rawName.toLowerCase().match(/\.([a-z0-9]+)$/);
      const ext = extMatch ? extMatch[1] : 'mp4';
      const allowedVideoExt = ['mp4', 'webm', 'mov', 'm4v'];

      if (!allowedVideoExt.includes(ext)) {
        return errorResponse('פורמט וידאו לא נתמך (מותרים: MP4, WEBM, MOV)', 400);
      }

      const mimeMap = {
        mp4: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        m4v: 'video/x-m4v'
      };

      const contentType = request.headers.get('content-type') || mimeMap[ext] || 'video/mp4';
      const objectKey = `presentation.${ext}`;
      const putResult = await bucket.put(objectKey, request.body, {
        httpMetadata: {
          contentType,
          cacheControl: 'public, max-age=31536000'
        }
      });

      if (!putResult || !putResult.size) {
        return errorResponse('קובץ הווידאו שנשמר ב-R2 ריק', 500);
      }

      const data = await loadData(env);
      const fullUrl = `${publicBase}/${objectKey}?v=${Date.now()}`;
      data.media = {
        ...(data.media || getDefaultData().media),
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

    let req;
    try {
      req = await request.json();
    } catch (parseErr) {
      return errorResponse('מבנה בקשת JSON לא תקין', 400);
    }

    if (!req || typeof req !== 'object') {
      return errorResponse('בקשה ריקה', 400);
    }

    const kv = env.DINNER_KV;
    if (!kv && !env['dinner-assets']) {
      return errorResponse('חיבור מסד נתונים DINNER_KV או R2 חסר בהגדרות הפרויקט', 500);
    }

    const data = await loadData(env);
    const authUser = authenticateUser(env, data, req.username, req.password);

    if (!authUser) {
      return errorResponse('שם משתמש או סיסמה שגויים', 401);
    }

    const action = String(req.action || '');
    const operatorAllowedActions = new Set([
      'auth',
      'poll_admin',
      'update_pledge',
      'save_fundraiser',
      'undo_last_action'
    ]);

    if (authUser.role !== 'admin' && !operatorAllowedActions.has(action)) {
      return errorResponse('אין לך הרשאה לביצוע פעולה זו (מיועד למנהל ראשי בלבד)', 403);
    }

    if (action === 'auth' || action === 'poll_admin') {
      return jsonResponse({
        status: 'ok',
        user: authUser,
        data: sanitizeForRole(data, authUser)
      });
    }

    if (action === 'update_settings') {
      if (req.title !== undefined) data.title = String(req.title).trim();
      if (req.subtitle !== undefined) data.subtitle = String(req.subtitle).trim();
      if (req.globalGoal !== undefined) data.globalGoal = Math.max(0, Number(req.globalGoal) || 0);
      if (req.highAmountThreshold !== undefined) {
        data.highAmountThreshold = Math.max(1000, Number(req.highAmountThreshold) || 25000);
      }

      ['logoUrl', 'bgUrl', 'fontDataUrl', 'headingFontFamily', 'headingFontUrl', 'donorFontFamily', 'donorFontUrl'].forEach(field => {
        if (req[field] !== undefined) {
          data[field] = String(req[field]).trim();
        }
      });

      if (data.logoUrl === '') {
        await removeOldLogos(env['dinner-assets']);
      }

      if (req.cardOpacity !== undefined) {
        data.cardOpacity = Math.max(0, Math.min(100, Number(req.cardOpacity) || 82));
      }
      if (typeof req.primaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.primaryColor)) {
        data.primaryColor = req.primaryColor;
      }
      if (typeof req.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.accentColor)) {
        data.accentColor = req.accentColor;
      }

      addLog(data, authUser, 'settings', 'update_settings', `עודכנו הגדרות קמפיין / מיתוג (יעד: ₪${Number(data.globalGoal).toLocaleString('he-IL')})`);
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'manage_operators') {
      const opAction = String(req.opAction || '');
      if (!Array.isArray(data.operators)) data.operators = [];

      if (opAction === 'add') {
        const username = String(req.opUsername || '').trim();
        const password = String(req.opPassword || '').trim();
        const displayName = String(req.opDisplayName || '').trim() || username;

        if (!username || !password) {
          return errorResponse('חובה להזין שם משתמש וסיסמה למקליד', 400);
        }
        if (username.toLowerCase() === 'admin') {
          return errorResponse('שם המשתמש admin שמור למנהל הראשי', 400);
        }
        if (data.operators.some(o => String(o.username).toLowerCase() === username.toLowerCase())) {
          return errorResponse('שם משתמש זה כבר קיים במערכת', 400);
        }

        data.operators.push({
          id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          username,
          password,
          displayName,
          active: true,
          createdAt: Date.now()
        });
        addLog(data, authUser, 'system', 'add_operator', `נוצר חשבון מקליד חדש: ${displayName} (${username})`);
      } else if (opAction === 'toggle') {
        const opId = String(req.opId || '');
        let targetName = '';
        let nextActive = false;
        data.operators = data.operators.map(o => {
          if (o.id === opId) {
            targetName = o.displayName || o.username;
            nextActive = !o.active;
            return { ...o, active: nextActive };
          }
          return o;
        });
        if (targetName) {
          addLog(data, authUser, 'system', 'toggle_operator', `חשבון המקליד ${targetName} ${nextActive ? 'הופעל' : 'הושבת'}`);
        }
      } else if (opAction === 'delete') {
        const opId = String(req.opId || '');
        const found = data.operators.find(o => o.id === opId);
        data.operators = data.operators.filter(o => o.id !== opId);
        if (found) {
          addLog(data, authUser, 'system', 'delete_operator', `נמחק חשבון המקליד: ${found.displayName || found.username}`);
        }
      }

      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'control_timer') {
      const active = Boolean(req.active);
      const label = String(req.label || 'שעת ההכפלה').trim();
      const durationSec = Math.max(10, Math.min(86400, Number(req.durationSec) || 900));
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
        active ? `הופעל טיימר "${label}" ל-${Math.round(durationSec / 60)} דקות` : 'טיימר הבונוס הופסק'
      );
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'control_standby') {
      const active = Boolean(req.active);
      const title = String(req.title || data.standby?.title || 'ברוכים הבאים').trim();
      const subtitle = String(req.subtitle || data.standby?.subtitle || '').trim();
      data.standby = { active, title, subtitle };
      addLog(
        data,
        authUser,
        'settings',
        'control_standby',
        active ? `הופעל מצב המתנה / פתיחה ("${title}")` : 'מצב המתנה כובה — חזרה ללוח התורמים'
      );
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'clear_logs') {
      data.logs = [];
      addLog(data, authUser, 'system', 'clear_logs', 'יומן הפעולות נוקה על ידי המנהל הראשי');
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'restore_backup') {
      const backup = req.backupData;
      if (!backup || typeof backup !== 'object' || !Array.isArray(backup.pledgers)) {
        return errorResponse('קובץ הגיבוי אינו תקין', 400);
      }
      const merged = { ...getDefaultData(), ...backup };
      addLog(merged, authUser, 'system', 'restore_backup', `שוחזר גיבוי מלא (${merged.pledgers.length} מתרימים)`);
      await saveData(env, merged);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(merged, authUser) });
    }

    if (action === 'reset_fundraisers') {
      if (String(req.confirmPassword || '').trim() !== adminPass) {
        return errorResponse('סיסמת הניהול לאימות איפוס שגויה', 403);
      }
      const resetMode = String(req.resetMode || 'zero_goals');
      if (resetMode === 'delete_all') {
        data.pledgers = [];
        addLog(data, authUser, 'system', 'reset_delete_all', 'בוצעה מחיקה מלאה של כל המתרימים במערכת');
      } else {
        const now = Math.floor(Date.now() / 1000);
        data.pledgers = data.pledgers.map(p => ({
          ...p,
          pledged: 0,
          note: '',
          updatedAt: now
        }));
        addLog(data, authUser, 'system', 'reset_zero_goals', 'כל יעדי המתרימים אופסו ל-₪0');
      }
      data.popup = getDefaultPopup();
      data.popupQueue = [];
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'save_fundraiser') {
      const origCode = String(req.origCode || '').trim();
      const code = String(req.code || '').trim();
      const name = String(req.name || '').trim();
      const initialAmount = req.pledged !== undefined ? Math.max(0, Number(req.pledged) || 0) : 0;
      const initialNote = req.note !== undefined ? String(req.note).trim() : '';
      const triggerPopup = Boolean(req.triggerPopup);

      if (!code || !name) {
        return errorResponse('חובה להזין מספר מתרים ושם מלא', 400);
      }

      const duplicate = data.pledgers.some(item => String(item.code) === code && code !== origCode);
      if (duplicate) {
        return errorResponse('מספר מתרים זה כבר קיים במערכת', 400);
      }

      const now = Math.floor(Date.now() / 1000);
      let found = false;

      if (origCode) {
        data.pledgers = data.pledgers.map(p => {
          if (String(p.code) === origCode) {
            found = true;
            addLog(data, authUser, 'fundraiser', 'edit_fundraiser', `עודכנו פרטי מתרים #${origCode} -> #${code} (${name})`);
            return { ...p, code, name, updatedAt: now };
          }
          return p;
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
          `נוסף מתרים חדש #${code} ${name}${initialAmount > 0 ? ` עם התחייבות ₪${initialAmount.toLocaleString('he-IL')}` : ''}`
        );

        if (triggerPopup && initialAmount > 0) {
          const displayNote = initialNote !== '' ? initialNote : 'שותף לבניית הבניין!';
          pushPopup(data, buildPopup('pledge', name, initialAmount, displayNote, 7));
        }
      }

      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'import_fundraisers') {
      const rows = Array.isArray(req.rows) ? req.rows : [];
      const includeGoals = Boolean(req.includeGoals);

      if (rows.length === 0) {
        return errorResponse('לא נמצאו שורות תקינות בקובץ', 400);
      }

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

      const goalSuffix = includeGoals ? ' (כולל יעדים)' : '';
      const summaryText = `נוספו ${added} מתרימים חדשים, עודכנו ${updated} קיימים${goalSuffix}`;
      addLog(data, authUser, 'fundraiser', 'import_csv', `ייבוא CSV: ${summaryText}`);
      await saveData(env, data);
      return jsonResponse({
        status: 'ok',
        user: authUser,
        data: sanitizeForRole(data, authUser),
        summary: summaryText
      });
    }

    if (action === 'update_pledge') {
      const code = String(req.code || '').trim();
      const mode = String(req.mode || 'set');
      const amount = Number(req.amount) || 0;
      const note = String(req.note || '').trim();
      const triggerPopup = Boolean(req.triggerPopup);

      if (!code) {
        return errorResponse('נא לבחור מתרים', 400);
      }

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
        let newVal = 0;
        let popupSum = 0;

        if (mode === 'add') {
          newVal = Math.max(0, prev + amount);
          popupSum = amount > 0 ? amount : newVal;
        } else {
          newVal = Math.max(0, amount);
          const diff = newVal - prev;
          popupSum = diff > 0 ? diff : newVal;
        }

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
        addLog(data, authUser, 'pledge', 'update_pledge', `#${p.code} ${p.name}: ${modeText}${note ? ` • "${note}"` : ''}`);

        if (triggerPopup && newVal > 0) {
          const displayNote = note !== ''
            ? note
            : (mode === 'add' && amount > 0
              ? `סה״כ יעד אישי מעודכן: ₪${Math.round(newVal).toLocaleString('he-IL')}`
              : 'שותף לבניית הבניין!');
          pushPopup(data, buildPopup('pledge', p.name, popupSum, displayNote, 7));
        }

        return {
          ...p,
          pledged: newVal,
          note: updatedNote,
          updatedAt: now
        };
      });

      if (!found) {
        return errorResponse('המתרים לא נמצא', 404);
      }

      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'undo_last_action') {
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
          if (String(p.code) === String(target.code)) {
            return {
              ...p,
              pledged: Number(target.prevPledged) || 0,
              note: target.prevNote || '',
              updatedAt: now
            };
          }
          return p;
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
    }

    if (action === 'delete_pledger') {
      const code = String(req.code || '').trim();
      const found = data.pledgers.find(item => String(item.code) === code);
      data.pledgers = data.pledgers.filter(item => String(item.code) !== code);
      if (found) {
        addLog(data, authUser, 'fundraiser', 'delete_pledger', `נמחק מתרים #${found.code} ${found.name}`);
      }
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'trigger_popup') {
      const pop = buildPopup(
        'custom',
        req.title || 'הודעה מיוחדת',
        req.amount,
        req.note,
        req.duration || 8
      );
      pushPopup(data, pop);
      addLog(data, authUser, 'popup', 'trigger_popup', `שוגרה הודעה כללית: "${pop.title}"${pop.amount > 0 ? ` (₪${pop.amount.toLocaleString('he-IL')})` : ''}`);
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    if (action === 'control_media') {
      const nowMs = Date.now();
      const currentMedia = { ...getDefaultData().media, ...(data.media || {}) };
      const incoming = req.media || {};

      let resolvedPos = Number(currentMedia.position) || 0;
      if (currentMedia.playing && currentMedia.updatedAt) {
        resolvedPos += Math.max(0, (nowMs - Number(currentMedia.updatedAt)) / 1000);
      }
      if (typeof incoming.position === 'number' && !isNaN(incoming.position)) {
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
        volume: incoming.volume !== undefined ? Math.max(0, Math.min(1, Number(incoming.volume))) : (Number(currentMedia.volume) ?? 1),
        muted: incoming.muted !== undefined ? Boolean(incoming.muted) : Boolean(currentMedia.muted),
        allowPopupsOverVideo: incoming.allowPopupsOverVideo !== undefined ? Boolean(incoming.allowPopupsOverVideo) : (currentMedia.allowPopupsOverVideo !== false),
        commandId: nowMs
      };

      if (nextMedia.active !== currentMedia.active) {
        addLog(data, authUser, 'media', 'media_visibility', nextMedia.active ? 'מצגת/וידאו הועלתה לשידור' : 'מצגת/וידאו נסגרה');
      } else if (nextMedia.playing !== currentMedia.playing) {
        addLog(data, authUser, 'media', 'media_playback', nextMedia.playing ? 'ניגון המצגת חודש' : 'ניגון המצגת הושהה');
      }

      data.media = nextMedia;
      await saveData(env, data);
      return jsonResponse({ status: 'ok', user: authUser, data: sanitizeForRole(data, authUser) });
    }

    return errorResponse('פעולה לא מוכרת', 400);
  } catch (err) {
    return errorResponse('שגיאת שרת פנימית: ' + err.message, 500);
  }
}