// src/lib/analytics-db.js
import { createClient } from '@libsql/client';
import crypto from 'crypto';
import { encryptField, decryptFieldSafe } from './secure-store.js';

const url       = process.env.TURSO_DATABASE_URL || import.meta.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN   || import.meta.env.TURSO_AUTH_TOKEN;

const db = createClient({ url, authToken });
let isInitialized        = false;
let recruitmentReady     = false;

async function ensureInit() {
  if (isInitialized) return;

  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0);
    INSERT OR IGNORE INTO counters (key, value) VALUES ('totalSessions', 0), ('totalMessages', 0), ('totalWhatsApp', 0), ('totalPDFs', 0);

    CREATE TABLE IF NOT EXISTS daily (date TEXT PRIMARY KEY, sessions INTEGER NOT NULL DEFAULT 0, messages INTEGER NOT NULL DEFAULT 0, wa INTEGER NOT NULL DEFAULT 0, pdf INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS hourly (hour INTEGER PRIMARY KEY CHECK (hour >= 0 AND hour <= 23), count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS products (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS keywords (word TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 1);

    CREATE TABLE IF NOT EXISTS intents (intent TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
    INSERT OR IGNORE INTO intents (intent, count) VALUES ('compra',0),('pdf',0),('info',0),('reclutamiento',0),('otro',0);

    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL DEFAULT (datetime('now')), user_msg TEXT NOT NULL DEFAULT '', bot_reply TEXT, lang TEXT NOT NULL DEFAULT 'es', intent TEXT NOT NULL DEFAULT 'otro', product TEXT);

    CREATE TABLE IF NOT EXISTS closing_signals (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         TEXT NOT NULL DEFAULT (datetime('now')),
      product    TEXT,
      msg        TEXT NOT NULL DEFAULT '',
      qty        TEXT,
      lang       TEXT NOT NULL DEFAULT 'es',
      session_id TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_messages_ts      ON messages(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_daily_date        ON daily(date DESC);
    CREATE INDEX IF NOT EXISTS idx_products_count    ON products(count DESC);
    CREATE INDEX IF NOT EXISTS idx_keywords_count    ON keywords(count DESC);
    CREATE INDEX IF NOT EXISTS idx_closing_ts        ON closing_signals(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_closing_product   ON closing_signals(product);
  `);

  const hourInitQueries = [];
  for (let i = 0; i < 24; i++) {
    hourInitQueries.push({ sql: 'INSERT OR IGNORE INTO hourly (hour, count) VALUES (?, 0)', args: [i] });
  }
  await db.batch(hourInitQueries, 'write');

  isInitialized = true;

  // Safe migration: add session_id to existing messages table if missing
  try { await db.execute(`ALTER TABLE messages ADD COLUMN session_id TEXT NOT NULL DEFAULT ''`); } catch {}
  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id)`); } catch {}

  // Pre-poblar todas las líneas de producto conocidas con count=0 si no existen aún
  const knownProducts = ['rafia','cuerdas','sacos','arpillas','esquineros','flexible','stretch','bolsas','acolchado','charola'];
  // Migrar naturizable → charola si existe como entrada separada
  try {
    const nat = await db.execute({ sql: 'SELECT count FROM products WHERE name=?', args: ['naturizable'] });
    if (nat.rows.length > 0) {
      const natCount = nat.rows[0].count || 0;
      await db.execute({ sql: 'UPDATE products SET count = count + ? WHERE name=?', args: [natCount, 'charola'] });
      await db.execute({ sql: 'DELETE FROM products WHERE name=?', args: ['naturizable'] });
    }
  } catch {}
  for (const p of knownProducts) {
    try { await db.execute({ sql: 'INSERT OR IGNORE INTO products (name, count) VALUES (?, 0)', args: [p] }); } catch {}
  }

  // WhatsApp entrantes via webhook
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS wa_incoming (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        ts        TEXT    NOT NULL DEFAULT (datetime('now')),
        phone     TEXT    NOT NULL DEFAULT '',
        body      TEXT    NOT NULL DEFAULT '',
        bot_reply TEXT,
        msg_id    TEXT    NOT NULL DEFAULT ''
      )
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_wa_ts ON wa_incoming(ts DESC)`);
    // Dedup por msg_id (mantiene el id más alto) + índice único parcial.
    // Necesario para el claim atómico que evita respuestas duplicadas.
    try {
      await db.execute(`DELETE FROM wa_incoming WHERE msg_id != '' AND id NOT IN (
        SELECT MAX(id) FROM wa_incoming WHERE msg_id != '' GROUP BY msg_id)`);
      await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_msgid ON wa_incoming(msg_id) WHERE msg_id != ''`);
    } catch {}
  } catch {}

  // Logs de sistema — errores, advertencias, seguridad y actividad importante.
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS system_logs (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        ts       TEXT    NOT NULL DEFAULT (datetime('now')),
        level    TEXT    NOT NULL DEFAULT 'info',   -- info | warn | error | critical | security
        category TEXT    NOT NULL DEFAULT 'app',    -- frontend | api | security | video | auth | rate-limit ...
        source   TEXT    NOT NULL DEFAULT '',       -- ruta/página/endpoint
        message  TEXT    NOT NULL DEFAULT '',
        meta     TEXT,                              -- JSON con detalle (ip, ua, etc.)
        ip       TEXT    NOT NULL DEFAULT '',
        seen     INTEGER NOT NULL DEFAULT 0
      )
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_logs_ts ON system_logs(ts DESC)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_logs_level ON system_logs(level)`);
  } catch {}
  // limpieza: conservar últimos ~5000 logs
  try { await db.execute(`DELETE FROM system_logs WHERE id NOT IN (SELECT id FROM system_logs ORDER BY id DESC LIMIT 5000)`); } catch {}

  // Configuración WAGO — credenciales almacenadas en DB (no en .env)
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS wago_config (
        id             INTEGER PRIMARY KEY CHECK (id = 1),
        wago_url       TEXT    NOT NULL DEFAULT '',
        wago_token     TEXT    NOT NULL DEFAULT '',
        connection_id  TEXT    NOT NULL DEFAULT '',
        webhook_secret TEXT    NOT NULL DEFAULT '',
        updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
      )
    `);
  } catch {}

  // Teléfonos autorizados para comandos privados
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS wa_authorized (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        phone       TEXT    UNIQUE NOT NULL,
        name        TEXT    NOT NULL DEFAULT '',
        permissions TEXT    NOT NULL DEFAULT '[]',
        active      INTEGER NOT NULL DEFAULT 1,
        created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
      )
    `);
  } catch {}

  // Numeros de WhatsApp para pulseras NFC + numero principal de /redes
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS redes_numbers (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        slug        TEXT    UNIQUE NOT NULL,
        label       TEXT    NOT NULL DEFAULT '',
        phone       TEXT    NOT NULL,
        active      INTEGER NOT NULL DEFAULT 1,
        is_default  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
      )
    `);
  } catch {}
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function getTodayKey()    { return new Date().toISOString().split('T')[0]; }
function getCurrentHour() { return new Date().getHours(); }

const KEYWORD_LIST = [
  'precio','cotizar','cotización','presupuesto','comprar','pedido',
  'rafia','stretch','cuerdas','sacos','arpillas','esquineros','flexible',
  'bolsas','acolchado','naturizable','charola','charolas','charola naturizable',
  'catálogo','pdf','ficha','envíame','descargar',
  'empleo','trabajo','vacante','cv',
  'certificación','calidad','entrega','medidas','colores',
];

// canonical → variantes que detecta en el texto del chat
const PRODUCT_MAP = [
  { canonical: 'rafia',        variants: ['rafia'] },
  { canonical: 'cuerdas',      variants: ['cuerdas','cuerda'] },
  { canonical: 'sacos',        variants: ['sacos','saco'] },
  { canonical: 'arpillas',     variants: ['arpillas','arpilla'] },
  { canonical: 'esquineros',   variants: ['esquineros','esquinero'] },
  { canonical: 'flexible',     variants: ['flexible','empaque','empaques','empaques flexibles'] },
  { canonical: 'stretch',      variants: ['stretch','stretch film'] },
  { canonical: 'bolsas',       variants: ['bolsas','bolsa'] },
  { canonical: 'acolchado',    variants: ['acolchado'] },
  { canonical: 'charola',      variants: ['charola','charolas','naturizable','charola naturizable'] },
];

export function detectKeywords(text) {
  const lower = text.toLowerCase();
  return KEYWORD_LIST.filter(kw => lower.includes(kw));
}

export function detectProduct(text) {
  const lower = text.toLowerCase();
  const match = PRODUCT_MAP.find(p => p.variants.some(v => lower.includes(v)));
  return match ? match.canonical : null;
}

// Detecta señales de cierre: cantidades, unidades, intención de compra concreta
export function detectClosingSignal(text) {
  const lower = text.toLowerCase();
  const qtyMatch = lower.match(/\d[\d,\.]*\s*(ton(?:eladas?)?|tonelaje|kg|kilos?|kgs?|pallets?|costales?|bultos?|piezas?|rollos?|metros?|m²|unidades?|sacos?)/i);
  if (qtyMatch) return { detected: true, qty: qtyMatch[0].trim() };
  if (/me\s+d[aá][ns]?\b|d[eé]me\b|dame\b|ponme\b|quiero\s+\d|necesito\s+\d|pedir\s+\d|hacer\s+pedido|cuánto\s+cuesta|cu[aá]nto\s+vale|precio\s+por\s+ton|precio\s+kilo/.test(lower)) {
    return { detected: true, qty: null };
  }
  return { detected: false, qty: null };
}

export function detectIntent(text, accionWA, accionPDF) {
  if (accionWA)  return 'compra';
  if (accionPDF) return 'pdf';
  const lower = text.toLowerCase();
  if (/empleo|trabajo|vacante|cv|currículum/.test(lower)) return 'reclutamiento';
  if (/qué|cómo|para qué|qué es|cuál|tipo|tienen/.test(lower)) return 'info';
  return 'otro';
}

// ─── WRITE ───────────────────────────────────────────────────────────────────
export async function logInteraction({
  userMessage  = '',
  botReply     = '',
  accionWA     = false,
  accionPDF    = null,
  isNewSession = false,
  language     = 'es',
  sessionId    = '',
}) {
  await ensureInit();

  const today    = getTodayKey();
  const hour     = getCurrentHour();
  const intent   = detectIntent(userMessage, accionWA, accionPDF);
  const product  = detectProduct(userMessage) || accionPDF || null;
  const keywords = detectKeywords(userMessage);
  const closing  = detectClosingSignal(userMessage);

  const stmts = [];
  stmts.push({ sql: 'UPDATE counters SET value = value + ? WHERE key = ?', args: [1, 'totalMessages'] });
  if (isNewSession) stmts.push({ sql: 'UPDATE counters SET value = value + ? WHERE key = ?', args: [1, 'totalSessions'] });
  if (accionWA)     stmts.push({ sql: 'UPDATE counters SET value = value + ? WHERE key = ?', args: [1, 'totalWhatsApp'] });
  if (accionPDF)    stmts.push({ sql: 'UPDATE counters SET value = value + ? WHERE key = ?', args: [1, 'totalPDFs'] });

  stmts.push({
    sql: `INSERT INTO daily (date, sessions, messages, wa, pdf) VALUES (?, ?, 1, ?, ?)
          ON CONFLICT(date) DO UPDATE SET
            sessions = sessions + excluded.sessions,
            messages = messages + 1,
            wa       = wa  + excluded.wa,
            pdf      = pdf + excluded.pdf`,
    args: [today, isNewSession ? 1 : 0, accionWA ? 1 : 0, accionPDF ? 1 : 0],
  });

  stmts.push({ sql: 'UPDATE hourly SET count = count + 1 WHERE hour = ?', args: [hour] });

  for (const kw of keywords) {
    stmts.push({ sql: 'INSERT INTO keywords (word,count) VALUES (?,1) ON CONFLICT(word) DO UPDATE SET count=count+1', args: [kw] });
  }
  if (product) {
    stmts.push({ sql: 'INSERT INTO products (name,count) VALUES (?,1) ON CONFLICT(name) DO UPDATE SET count=count+1', args: [product] });
  }
  stmts.push({ sql: 'UPDATE intents SET count = count + 1 WHERE intent = ?', args: [intent] });
  stmts.push({
    sql:  "INSERT INTO messages (ts,user_msg,bot_reply,lang,intent,product,session_id) VALUES (datetime('now'),?,?,?,?,?,?)",
    args: [userMessage.substring(0,400), botReply?.substring(0,600) || null, language, intent, product, sessionId||''],
  });

  if (closing.detected) {
    stmts.push({
      sql:  "INSERT INTO closing_signals (ts,product,msg,qty,lang,session_id) VALUES (datetime('now'),?,?,?,?,?)",
      args: [product, userMessage.substring(0,400), closing.qty || null, language, sessionId||''],
    });
  }

  await db.batch(stmts, 'write');
}

// ── Clic en botón Cotizar por WhatsApp → señal de cierre directa ────────────
export async function logWAClick(product = null, lang = 'es', sessionId = '') {
  await ensureInit();
  const today = getTodayKey();
  await db.batch([
    { sql: "INSERT INTO closing_signals (ts,product,msg,qty,lang,session_id) VALUES (datetime('now'),?,?,?,?,?)",
      args: [product, 'Click botón Cotizar por WhatsApp', null, lang, sessionId] },
    { sql: 'INSERT INTO daily (date,wa) VALUES (?,1) ON CONFLICT(date) DO UPDATE SET wa=wa+1', args: [today] },
  ], 'write');
}

// ── Señales de cierre — mensajes con cantidad/pedido concreto ────────────────
export async function getClosingSignals({ limit = 50 } = {}) {
  await ensureInit();
  const r = await db.execute({ sql: `SELECT ts, product, msg, qty, lang FROM closing_signals ORDER BY ts DESC LIMIT ?`, args: [limit] });
  return r.rows.map(x => ({ ts: x.ts, product: x.product, msg: x.msg, qty: x.qty, lang: x.lang }));
}

// ── Mensajes por división (count de products table + desglose intent) ─────────
export async function mensajesPorDivision() {
  await ensureInit();
  const r = await db.execute(`
    SELECT product, COUNT(*) AS total,
      SUM(CASE WHEN intent='compra' THEN 1 ELSE 0 END) AS compra,
      SUM(CASE WHEN intent='pdf'    THEN 1 ELSE 0 END) AS pdf
    FROM messages
    WHERE product IS NOT NULL AND product != ''
    GROUP BY product ORDER BY total DESC
  `);
  return r.rows.map(x => ({ product: x.product, total: Number(x.total), compra: Number(x.compra), pdf: Number(x.pdf) }));
}

// ── Conteo de productos por rango de fechas (full-scan, no limitado a 100) ───
export async function getProductCountsFiltered({ from = null, to = null } = {}) {
  await ensureInit();
  let sql = `SELECT product, COUNT(*) AS c FROM messages WHERE product IS NOT NULL AND product != ''`;
  const args = [];
  if (from) { sql += ` AND ts >= ?`; args.push(from + 'T00:00:00'); }
  if (to)   { sql += ` AND ts <= ?`; args.push(to   + 'T23:59:59'); }
  sql += ` GROUP BY product ORDER BY c DESC`;
  const r = await db.execute({ sql, args });
  return Object.fromEntries(r.rows.map(x => [x.product, Number(x.c)]));
}

// ── Ranking de PDFs enviados por producto (intent='pdf' en messages) ──────────
// Fechas en zona MX: ts es UTC, CDMX es UTC-6 fijo (sin horario de verano).
export async function pdfsEnviadosPorProducto({ desde = null, hasta = null, limit = 10 } = {}) {
  await ensureInit();
  let sql = `SELECT product, COUNT(*) AS c FROM messages WHERE intent='pdf' AND product IS NOT NULL AND product != ''`;
  const args = [];
  if (desde) { sql += ` AND date(ts, '-6 hours') >= ?`; args.push(desde); }
  if (hasta) { sql += ` AND date(ts, '-6 hours') <= ?`; args.push(hasta); }
  sql += ` GROUP BY product ORDER BY c DESC LIMIT ?`;
  args.push(limit);
  const r = await db.execute({ sql, args });
  return r.rows.map(x => ({ producto: x.product, enviados: Number(x.c) }));
}

// ─── RESET ───────────────────────────────────────────────────────────────────
export async function resetData() {
  await ensureInit();
  await db.batch([
    { sql: 'UPDATE counters SET value = 0', args: [] },
    { sql: 'DELETE FROM daily',             args: [] },
    { sql: 'UPDATE hourly SET count = 0',   args: [] },
    { sql: 'DELETE FROM products',          args: [] },
    { sql: 'DELETE FROM keywords',          args: [] },
    { sql: 'UPDATE intents SET count = 0',  args: [] },
    { sql: 'DELETE FROM messages',          args: [] },
  ], 'write');
}

// ─── READ ─────────────────────────────────────────────────────────────────────
export async function readAllData() {
  await ensureInit();

  const countersRes = await db.execute('SELECT key, value FROM counters');
  const counters    = Object.fromEntries(countersRes.rows.map(r => [r.key, r.value]));

  const dailyRes = await db.execute('SELECT date,sessions,messages,wa,pdf FROM daily ORDER BY date DESC LIMIT 90');
  const daily    = {};
  for (const r of dailyRes.rows) daily[r.date] = { sessions: r.sessions, messages: r.messages, wa: r.wa, pdf: r.pdf };

  const hourlyRes = await db.execute('SELECT hour, count FROM hourly ORDER BY hour');
  const hourly    = Array(24).fill(0);
  for (const r of hourlyRes.rows) hourly[r.hour] = r.count;

  const productsRes = await db.execute('SELECT name, count FROM products ORDER BY count DESC LIMIT 20');
  const products    = Object.fromEntries(productsRes.rows.map(r => [r.name, r.count]));

  const keywordsRes = await db.execute('SELECT word, count FROM keywords ORDER BY count DESC LIMIT 30');
  const keywords    = Object.fromEntries(keywordsRes.rows.map(r => [r.word, r.count]));

  const intentsRes = await db.execute('SELECT intent, count FROM intents');
  const intents    = { compra: 0, pdf: 0, info: 0, reclutamiento: 0, otro: 0 };
  for (const r of intentsRes.rows) intents[r.intent] = r.count;

  const messagesRes = await db.execute(`
    SELECT ts, user_msg as user, bot_reply as bot, lang, intent, product as prod
    FROM messages ORDER BY id DESC LIMIT 100
  `);
  const lastMessages = messagesRes.rows.reverse();

  const catalogDownloads = await readCatalogDownloads().catch(() => ({ total: 0, today: 0, bySlug: [], byLang: {} }));

  return {
    totalSessions: counters.totalSessions || 0,
    totalMessages: counters.totalMessages || 0,
    totalWhatsApp: counters.totalWhatsApp || 0,
    totalPDFs:     counters.totalPDFs     || 0,
    daily, hourly, products, keywords, intents, lastMessages,
    catalogDownloads,
  };
}

export async function readConversations({ limit = 50, offset = 0, search = '' } = {}) {
  await ensureInit();

  // Get unique sessions with their stats
  const sessionsRes = await db.execute({
    sql: `
      SELECT
        session_id,
        MIN(ts) as started_at,
        MAX(ts) as last_ts,
        COUNT(*) as msg_count,
        GROUP_CONCAT(DISTINCT intent) as intents,
        GROUP_CONCAT(DISTINCT product) as products
      FROM messages
      WHERE session_id != ''
      GROUP BY session_id
      ORDER BY last_ts DESC
      LIMIT ? OFFSET ?
    `,
    args: [limit, offset],
  });

  const sessions = sessionsRes.rows.map(r => ({
    session_id: r.session_id,
    started_at: r.started_at,
    last_ts:    r.last_ts,
    msg_count:  r.msg_count,
    intents:    r.intents ? r.intents.split(',').filter(Boolean) : [],
    products:   r.products ? r.products.split(',').filter(Boolean) : [],
  }));

  return { sessions };
}

export async function readSessionMessages(sessionId) {
  await ensureInit();
  const res = await db.execute({
    sql: `SELECT id, ts, user_msg, bot_reply, intent, product FROM messages WHERE session_id = ? ORDER BY id ASC`,
    args: [sessionId],
  });
  return res.rows;
}

// ─── VOICE CALLS ──────────────────────────────────────────────────────────────
async function ensureVoiceCallsTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         TEXT NOT NULL DEFAULT (datetime('now')),
      lang       TEXT NOT NULL DEFAULT 'es',
      duration   INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      transcript TEXT NOT NULL DEFAULT '[]',
      products   TEXT
    )
  `);
  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_vc_ts ON voice_calls(ts DESC)`); } catch {}
}

export async function saveVoiceCall({ lang = 'es', duration = 0, turns = [] }) {
  await ensureVoiceCallsTable();
  const products = [...new Set(turns.map(t => detectProduct(t.text)).filter(Boolean))].join(',') || null;
  await db.execute({
    sql: `INSERT INTO voice_calls (lang, duration, turn_count, transcript, products) VALUES (?, ?, ?, ?, ?)`,
    args: [lang, duration, turns.length, JSON.stringify(turns.slice(0, 120)), products],
  });
}

export async function readVoiceCalls({ limit = 60, offset = 0 } = {}) {
  await ensureVoiceCallsTable();
  const res = await db.execute({
    sql: `SELECT id, ts, lang, duration, turn_count, transcript, products FROM voice_calls ORDER BY id DESC LIMIT ? OFFSET ?`,
    args: [limit, offset],
  });
  const countRes = await db.execute('SELECT COUNT(*) as n FROM voice_calls');
  return {
    calls: res.rows.map(r => ({
      id: r.id, ts: r.ts, lang: r.lang,
      duration: r.duration, turn_count: r.turn_count,
      transcript: (() => { try { return JSON.parse(r.transcript || '[]'); } catch { return []; } })(),
      products: r.products ? r.products.split(',').filter(Boolean) : [],
    })),
    total: countRes.rows[0]?.n || 0,
  };
}

// ─── DISTRIBUIDOR LEADS ───────────────────────────────────────────────────────
async function ensureLeadsTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS distribuidor_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      nombre TEXT NOT NULL DEFAULT '', empresa TEXT NOT NULL DEFAULT '',
      whatsapp TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
      productos TEXT NOT NULL DEFAULT '', comentarios TEXT NOT NULL DEFAULT ''
    )
  `);
  try { await db.execute(`ALTER TABLE distribuidor_leads ADD COLUMN comentarios TEXT NOT NULL DEFAULT ''`); } catch {}
  try { await db.execute(`ALTER TABLE distribuidor_leads ADD COLUMN status TEXT NOT NULL DEFAULT 'pendiente'`); } catch {}
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_leads_ts ON distribuidor_leads(ts DESC)`);
}

export async function saveLead({ nombre, empresa, whatsapp, email, productos, comentarios = '' }) {
  await ensureInit(); await ensureLeadsTable();
  await db.execute({ sql: `INSERT INTO distribuidor_leads (nombre, empresa, whatsapp, email, productos, comentarios) VALUES (?, ?, ?, ?, ?, ?)`, args: [nombre||'', empresa||'', whatsapp||'', email||'', productos||'', comentarios||''] });
}
export async function getDistribuidorLeadsCountThisMonth() {
  await ensureInit(); await ensureLeadsTable();
  const res = await db.execute(
    `SELECT COUNT(*) as cnt FROM distribuidor_leads WHERE ts >= date('now','start of month')`
  );
  return Number(res.rows?.[0]?.cnt || 0);
}
export async function readLeads() {
  await ensureInit(); await ensureLeadsTable();
  const res = await db.execute(`SELECT id, ts, nombre, empresa, whatsapp, email, productos, comentarios, status FROM distribuidor_leads ORDER BY id DESC LIMIT 500`);
  return res.rows;
}
export async function updateLeadStatus(id, status) {
  await ensureInit(); await ensureLeadsTable();
  const VALID = ['pendiente','revisado','enviado'];
  if (!VALID.includes(status)) throw new Error('Status inválido');
  await db.execute({ sql: `UPDATE distribuidor_leads SET status = ? WHERE id = ?`, args: [status, id] });
}
export async function resetLeads() {
  await ensureInit(); await ensureLeadsTable();
  await db.execute({ sql: 'DELETE FROM distribuidor_leads', args: [] });
}

// ─── SUSCRIPTORES (bot — novedades/contenido exclusivo por correo) ────────────
async function ensureSubscribersTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      nombre TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
      lang TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'botgo'
    )
  `);
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_subscribers_email ON subscribers(email)`);
  for (const sql of [
    `ALTER TABLE subscribers ADD COLUMN gopulse_status    TEXT DEFAULT 'pending'`,
    `ALTER TABLE subscribers ADD COLUMN gopulse_synced_at TEXT`,
  ]) {
    try { await db.execute(sql); } catch { /* columna ya existe */ }
  }
}

export async function saveSubscriber({ nombre, email, lang = '', source = 'botgo' }) {
  await ensureInit(); await ensureSubscribersTable();
  await db.execute({
    sql: `INSERT INTO subscribers (nombre, email, lang, source) VALUES (?, ?, ?, ?)
          ON CONFLICT(email) DO UPDATE SET nombre = excluded.nombre, lang = excluded.lang`,
    args: [nombre || '', email || '', lang || '', source || 'botgo'],
  });

  // Sync a GO Pulse — se espera para poder catalogar el resultado (synced/failed)
  // en el dashboard. No rompe el guardado local si falla.
  const clean = String(email || '').trim().toLowerCase();
  let gopulseOk = false;
  try {
    const { syncSubscriberToGoPulse } = await import('./gopulse.js');
    const r = await syncSubscriberToGoPulse(email, nombre, source || 'botgo');
    gopulseOk = !!r?.ok;
  } catch { /* gopulseOk queda false */ }

  if (clean) {
    try {
      await db.execute({
        sql: `UPDATE subscribers SET gopulse_status = ?, gopulse_synced_at = datetime('now') WHERE email = ?`,
        args: [gopulseOk ? 'synced' : 'failed', clean],
      });
    } catch { /* no crítico para el guardado local */ }
  }
}
export async function readSubscribers() {
  await ensureInit(); await ensureSubscribersTable();
  const res = await db.execute(`SELECT id, ts, nombre, email, lang, source, gopulse_status, gopulse_synced_at FROM subscribers ORDER BY id DESC LIMIT 1000`);
  return res.rows;
}

// ════════════════════════════════════════════════════════════════════════════
//  RECRUITMENT LEADS — con soporte completo de CV (base64 + tipo)
// ════════════════════════════════════════════════════════════════════════════

async function ensureRecruitmentTable() {
  if (recruitmentReady) return;

  // Tabla base
  await db.execute(`
    CREATE TABLE IF NOT EXISTS recruitment_leads (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts         TEXT NOT NULL DEFAULT (datetime('now')),
      nombre     TEXT NOT NULL DEFAULT '',
      email      TEXT NOT NULL DEFAULT '',
      telefono   TEXT NOT NULL DEFAULT '',
      puesto     TEXT NOT NULL DEFAULT '',
      mensaje    TEXT NOT NULL DEFAULT '',
      sessionId  TEXT NOT NULL DEFAULT '',
      estado     TEXT NOT NULL DEFAULT 'nuevo'
    )
  `);

  // ✅ Migraciones — incluye cv_base64 y cv_tipo
  const migraciones = [
    `ALTER TABLE recruitment_leads ADD COLUMN edad        TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN estado_rep  TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN colonia     TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN cv_nombre   TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN cv_base64   TEXT    DEFAULT ''`,  // ✅ NUEVO
    `ALTER TABLE recruitment_leads ADD COLUMN cv_tipo     TEXT    DEFAULT ''`,  // ✅ NUEVO
    `ALTER TABLE recruitment_leads ADD COLUMN status      TEXT    DEFAULT 'nuevo'`,
    `ALTER TABLE recruitment_leads ADD COLUMN created_at  TEXT    DEFAULT (datetime('now'))`,
    `ALTER TABLE recruitment_leads ADD COLUMN comentarios       TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN en_lista_espera   INTEGER DEFAULT 0`,
    `ALTER TABLE recruitment_leads ADD COLUMN notificado_vacante INTEGER DEFAULT 0`,
    `ALTER TABLE recruitment_leads ADD COLUMN prioridad          INTEGER DEFAULT 0`,
    `ALTER TABLE recruitment_leads ADD COLUMN rh_user_id         INTEGER DEFAULT NULL`,
    // Folio con el que Radar registró esta postulación (NUNCA la clave — es de
    // un solo uso para la persona, ver API_Radar_Postulaciones_del_Bot.md §4).
    // Le sirve a RH para dar seguimiento desde Radar.
    `ALTER TABLE recruitment_leads ADD COLUMN radar_referencia   TEXT    DEFAULT ''`,
    // Espejo GO Radar — ultima etapa de Radar que el sitio vio (base para
    // detectar conflicto en ambos sentidos) y quien la movio alla, solo
    // para mostrar (ver Espejo_Radar_GO_Oficial_Guia_Completa_13_11_26.md §8.2/8.5).
    `ALTER TABLE recruitment_leads ADD COLUMN radar_etapa          TEXT    DEFAULT ''`,
    `ALTER TABLE recruitment_leads ADD COLUMN radar_actualizado_por TEXT   DEFAULT ''`,
  ];
  for (const sql of migraciones) {
    try { await db.execute(sql); } catch { /* columna ya existe */ }
  }

  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_recruitment_ts ON recruitment_leads(ts DESC)`); } catch {}

  recruitmentReady = true;
}

// ── Guardar candidato ─────────────────────────────────────────────────────────
export async function saveRecruitmentLead({
  nombre          = '',
  email           = '',
  telefono        = '',
  puesto          = '',
  edad            = '',
  estado_rep      = '',
  colonia         = '',
  cvNombre        = '',
  cvBase64        = '',
  cvTipo          = '',
  mensaje         = '',
  comentarios     = '',
  sessionId       = '',
  en_lista_espera = 0,
  rh_user_id      = null,
  origin          = 'local',
}) {
  await ensureInit();
  await ensureRecruitmentTable();

  // ── Anti-duplicados ───────────────────────────────────────────────────────
  // Solo bloquea si misma persona (email o teléfono) Y mismo puesto.
  // Permite que la misma persona se registre para vacantes distintas.
  try {
    const contactConditions = [];
    const contactArgs       = [];

    if (email && email.trim()) {
      contactConditions.push(`(LOWER(TRIM(email)) = LOWER(TRIM(?)))`);
      contactArgs.push(email.trim());
    }
    if (telefono && telefono.trim()) {
      // Últimos 10 dígitos — ignora separadores y prefijos de país/trunk
      // (+52, 52, 044, 1, paréntesis). Comparación EXACTA, no substring:
      // un LIKE '%tel%' hacía que un candidato distinto, cuyo número quedaba
      // contenido dentro de un número viejo guardado con otro formato,
      // se marcara como "duplicado" y su registro nunca llegara a RH/Radar.
      const telDigits = telefono.replace(/\D/g, '').slice(-10);
      if (telDigits.length === 10) {
        contactConditions.push(`(SUBSTR(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(telefono,' ',''),'-',''),'(',''),')',''),'+',''),'.',''), -10) = ?)`);
        contactArgs.push(telDigits);
      }
    }

    if (contactConditions.length > 0) {
      // Requiere que coincida el contacto Y el puesto para considerar duplicado
      const puestoNorm = (puesto || '').trim().toLowerCase();
      const { rows } = await db.execute({
        sql:  `SELECT id, nombre, email, telefono, puesto, cv_base64, cv_nombre, radar_referencia FROM recruitment_leads WHERE (${contactConditions.join(' OR ')}) AND LOWER(TRIM(COALESCE(puesto,''))) = ? LIMIT 1`,
        args: [...contactArgs, puestoNorm],
      });
      if (rows.length > 0) {
        const existing = rows[0];
        // Si el duplicado no tiene CV y el nuevo intento sí trae CV → actualizar
        if (cvBase64 && !existing.cv_base64) {
          try {
            await db.execute({
              sql:  `UPDATE recruitment_leads SET cv_nombre=?, cv_base64=?, cv_tipo=? WHERE id=?`,
              args: [cvNombre || existing.cv_nombre || '', cvBase64, cvTipo || '', Number(existing.id)],
            });
            console.log(`📎 CV actualizado en duplicado #${existing.id}: ${cvNombre}`);
          } catch (cvErr) {
            console.warn('⚠️ No se pudo actualizar CV en duplicado:', cvErr.message);
          }
        }
        console.log(`⚠️ Duplicado: #${existing.id} — ${existing.nombre} ya registrado para "${existing.puesto}"`);
        return {
          id: Number(existing.id), duplicate: true,
          existingNombre: existing.nombre, existingPuesto: existing.puesto,
          existingRadarReferencia: existing.radar_referencia || null,
        };
      }
    }
  } catch (dupErr) {
    console.warn('⚠️ Verificación de duplicado falló, continuando:', dupErr.message);
  }

  let result;

  // ── Intento 1: INSERT completo con CV ──
  try {
    result = await db.execute({
      sql: `
        INSERT INTO recruitment_leads
          (nombre, email, telefono, puesto, edad, estado_rep, colonia,
           cv_nombre, cv_base64, cv_tipo, mensaje, comentarios, sessionId, en_lista_espera)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [nombre, email, telefono, puesto, edad, estado_rep, colonia,
             cvNombre, cvBase64, cvTipo, mensaje, comentarios, sessionId, en_lista_espera ? 1 : 0],
    });
  } catch (err1) {
    console.error(`⚠️ INSERT completo falló (CV ${cvNombre || 's/n'}, ${cvBase64.length} bytes b64):`, err1.code || '', err1.message);

    // ── Intento 2: sin cv_base64/cv_tipo (columnas pueden no existir aún) ──
    try {
      result = await db.execute({
        sql: `
          INSERT INTO recruitment_leads
            (nombre, email, telefono, puesto, edad, estado_rep, colonia,
             cv_nombre, mensaje, sessionId)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        args: [nombre, email, telefono, puesto, edad, estado_rep, colonia,
               cvNombre, mensaje, sessionId],
      });

      // El INSERT chico funcionó → probar CV por separado en UPDATE aislado.
      // No lo tiramos solo porque el INSERT grande falló.
      if (cvBase64) {
        const newId = Number(result.lastInsertRowid);
        try {
          await db.execute({
            sql:  `UPDATE recruitment_leads SET cv_base64=?, cv_tipo=? WHERE id=?`,
            args: [cvBase64, cvTipo, newId],
          });
        } catch (cvErr) {
          console.error(`⚠️ UPDATE de CV aislado también falló para #${newId} — CV se perderá:`, cvErr.code || '', cvErr.message);
        }
      }
    } catch (err2) {
      console.warn('⚠️ INSERT sin CV falló, usando mínimo:', err2.message);

      // ── Intento 3: mínimo absoluto ──
      const intentos = [
        { sql: `INSERT INTO recruitment_leads (nombre, email, telefono, puesto, mensaje, estado) VALUES (?, ?, ?, ?, ?, 'nuevo')`, args: [nombre, email, telefono, puesto, mensaje] },
        { sql: `INSERT INTO recruitment_leads (nombre, email, telefono, puesto, estado) VALUES (?, ?, ?, ?, 'nuevo')`, args: [nombre, email, telefono, puesto] },
        { sql: `INSERT INTO recruitment_leads (nombre, puesto) VALUES (?, ?)`, args: [nombre || 'Sin nombre', puesto || 'Sin puesto'] },
      ];

      let lastErr = null;
      for (const intento of intentos) {
        try { result = await db.execute(intento); lastErr = null; break; }
        catch (e) { lastErr = e; }
      }
      if (lastErr) throw lastErr;

      // UPDATE para agregar campos tras INSERT mínimo
      const newId = Number(result.lastInsertRowid);
      try { await db.execute({ sql: `UPDATE recruitment_leads SET sessionId=? WHERE id=?`, args: [sessionId, newId] }); } catch {}
      try { await db.execute({ sql: `UPDATE recruitment_leads SET edad=?, estado_rep=?, colonia=?, cv_nombre=? WHERE id=?`, args: [edad, estado_rep, colonia, cvNombre, newId] }); } catch {}
      try { await db.execute({ sql: `UPDATE recruitment_leads SET cv_base64=?, cv_tipo=? WHERE id=?`, args: [cvBase64, cvTipo, newId] }); } catch {}
    }
  }

  const id = Number(result.lastInsertRowid);
  if (rh_user_id != null) {
    try { await db.execute({ sql: `UPDATE recruitment_leads SET rh_user_id=? WHERE id=?`, args: [rh_user_id, id] }); }
    catch (e) { console.warn('⚠️ No se pudo asignar rh_user_id:', e.message); }
  }
  console.log(`💾 Candidato #${id} guardado → ${nombre} | ${puesto} | ${estado_rep} | CV: ${cvNombre || 'sin CV'} | RH: ${rh_user_id ?? 'general'}`);
  await logRadarChange('postulante', id, origin).catch(() => {});
  return { id };
}

// ── Verificación anticipada de duplicado por teléfono ────────────────────────
export async function checkDuplicateByPhone(telefono) {
  if (!telefono) return null;
  const clean = String(telefono).replace(/\D/g, '');
  if (clean.length < 7) return null;
  const suffix = clean.slice(-10);
  await ensureInit();
  await ensureRecruitmentTable();
  const { rows } = await db.execute({
    sql: `SELECT id, nombre, puesto, radar_referencia FROM recruitment_leads
          WHERE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(telefono,' ',''),'-',''),'(',''),')',''),'+','')
          LIKE ? LIMIT 1`,
    args: [`%${suffix}%`],
  });
  return rows.length > 0 ? rows[0] : null;
}
// Para "¿cómo va mi postulación?" — a diferencia de checkDuplicateByPhone (LIMIT 1,
// solo para detectar duplicado durante el registro), esta trae TODAS las
// postulaciones de ese teléfono con su estatus real (radar_etapa lo mantiene al
// día el cron de sync cada 15 min — ver src/pages/api/cron/radar-sync.js).
export async function getCandidatosByPhone(telefono, limit = 5) {
  const clean = String(telefono || '').replace(/\D/g, '');
  if (clean.length < 7) return [];
  const suffix = clean.slice(-10);
  await ensureInit();
  await ensureRecruitmentTable();
  const { rows } = await db.execute({
    sql: `SELECT id, puesto, ts, status, radar_etapa, radar_referencia, en_lista_espera
          FROM recruitment_leads
          WHERE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(telefono,' ',''),'-',''),'(',''),')',''),'+','')
          LIKE ? ORDER BY ts DESC LIMIT ?`,
    args: [`%${suffix}%`, Number(limit) || 5],
  });
  return rows;
}
// ── Verificación anticipada de duplicado por email ────────────────────────────
export async function checkDuplicateByEmail(email) {
  if (!email || !email.includes('@')) return null;
  const clean = email.trim().toLowerCase();
  await ensureInit();
  await ensureRecruitmentTable();
  const { rows } = await db.execute({
    sql: `SELECT id, nombre, puesto, radar_referencia FROM recruitment_leads
          WHERE LOWER(TRIM(email)) = ? LIMIT 1`,
    args: [clean],
  });
  return rows.length > 0 ? rows[0] : null;
}

// ── Leer candidatos — incluye cv_base64 y cv_tipo ────────────────────────────
// opts.isAdmin=true (default) → sin filtro, ve todo (uso interno/legacy).
// opts.isAdmin=false → SOLO candidatos de rhUserId; sin rhUserId → [] (fail-closed).
// includeCv=false evita traer cv_base64 (puede pesar varios MB por candidato) —
// la vista de lista del admin no necesita el archivo, solo saber si existe.
// El panel lo pide completo (getCandidateCV) solo al momento de descargarlo.
export async function readRecruitmentLeads({ isAdmin = true, rhUserId = null, includeCv = true, limit = 500 } = {}) {
  await ensureInit();
  await ensureRecruitmentTable();

  const cvCols = includeCv
    ? `cv_base64, cv_tipo,`
    : `(CASE WHEN cv_base64 IS NOT NULL AND cv_base64 != '' THEN 1 ELSE 0 END) AS tiene_cv,`;

  // Nota: "created_at" no se incluye — su ALTER TABLE nunca pudo aplicarse
  // (SQLite no permite DEFAULT no-constante en ADD COLUMN), así que la columna
  // nunca existió de verdad; "ts" siempre fue el valor real usado en la práctica.
  let sql  = `SELECT id, ts, nombre, email, telefono, puesto, edad, estado_rep, colonia,
    cv_nombre, ${cvCols} mensaje, comentarios, sessionId, status, estado, en_lista_espera,
    notificado_vacante, prioridad, rh_user_id, radar_referencia, radar_etapa, radar_actualizado_por
    FROM recruitment_leads`;
  const args = [];
  if (!isAdmin) {
    // rhUserId acepta un id solo o un arreglo (acceso delegado a varios RH a la vez).
    const ids = (Array.isArray(rhUserId) ? rhUserId : [rhUserId]).filter(v => v != null);
    if (!ids.length) return [];
    sql += ` WHERE rh_user_id IN (${ids.map(() => '?').join(',')})`;
    args.push(...ids);
  }
  // Con CV (base64 pesado) el tope se queda en 500; sin CV se permite más (asistente WA).
  const lim = Math.min(Math.max(parseInt(limit) || 500, 1), includeCv ? 500 : 5000);
  sql += ` ORDER BY id DESC LIMIT ${lim}`;

  const res = await db.execute({ sql, args });

  return res.rows.map(r => ({
    id:         r.id         ?? null,
    ts:         r.ts         ?? '',
    created_at: r.ts         ?? '',
    nombre:     r.nombre     ?? '',
    email:      r.email      ?? '',
    telefono:   r.telefono   ?? '',
    puesto:     r.puesto     ?? '',
    edad:       r.edad       ?? '',
    estado_rep: r.estado_rep ?? '',
    colonia:    r.colonia    ?? '',
    cv_nombre:  r.cv_nombre  ?? '',
    ...(includeCv
      ? { cv_base64: r.cv_base64 ?? '', cv_tipo: r.cv_tipo ?? '' }
      : { tiene_cv: !!r.tiene_cv, cv_tipo: '' }),
    mensaje:     r.mensaje     ?? '',
    comentarios: r.comentarios ?? '',
    session_id:  r.sessionId   ?? r.session_id ?? '',
    status:              r.status              ?? r.estado ?? 'nuevo',
    estado:              r.estado              ?? r.status ?? 'nuevo',
    en_lista_espera:     r.en_lista_espera     ? 1 : 0,
    notificado_vacante:  r.notificado_vacante  ? 1 : 0,
    prioridad:           r.prioridad           ? 1 : 0,
    rh_user_id:          r.rh_user_id          ?? null,
    radar_referencia:    r.radar_referencia    ?? '',
    radar_etapa:            r.radar_etapa            ?? '',
    radar_actualizado_por:  r.radar_actualizado_por  ?? '',
  }));
}

// Trae el CV completo (cv_base64) de UN candidato — bajo demanda, para no
// cargarlo en la lista general del admin.
export async function getCandidateCV(id) {
  await ensureInit();
  await ensureRecruitmentTable();
  const res = await db.execute({
    sql: `SELECT cv_nombre, cv_base64, cv_tipo FROM recruitment_leads WHERE id = ?`,
    args: [id],
  });
  const r = res.rows[0];
  if (!r) return null;
  return { cv_nombre: r.cv_nombre ?? '', cv_base64: r.cv_base64 ?? '', cv_tipo: r.cv_tipo ?? '' };
}

// ── Dueño actual de un candidato (para checks de ownership) ──────────────────
export async function getLeadOwner(id) {
  await ensureInit();
  await ensureRecruitmentTable();
  const r = await db.execute({ sql: `SELECT rh_user_id FROM recruitment_leads WHERE id = ?`, args: [id] });
  if (!r.rows.length) return undefined;
  return r.rows[0].rh_user_id ?? null;
}

// ── Dueño del candidato al que pertenece una nota (para checks de ownership) ──
export async function getNoteCandidateOwner(noteId) {
  await ensureInit();
  await ensureNotesTable();
  await ensureRecruitmentTable();
  const r = await db.execute({
    sql:  `SELECT rl.rh_user_id AS owner, n.candidate_id AS candidate_id
           FROM recruiter_notes n JOIN recruitment_leads rl ON rl.id = n.candidate_id
           WHERE n.id = ?`,
    args: [noteId],
  });
  if (!r.rows.length) return undefined;
  return { owner: r.rows[0].owner ?? null, candidateId: r.rows[0].candidate_id };
}

// ── Lista de espera: candidatos sin vacante activa al momento de registrarse ──
export async function getListaEspera(puestoFilter = null) {
  await ensureInit();
  await ensureRecruitmentTable();
  let sql  = `SELECT id, nombre, telefono, email, puesto, ts, created_at, notificado_vacante
              FROM recruitment_leads WHERE en_lista_espera = 1`;
  const args = [];
  if (puestoFilter && puestoFilter.trim()) {
    sql += ` AND LOWER(TRIM(puesto)) LIKE ?`;
    args.push(`%${puestoFilter.trim().toLowerCase()}%`);
  }
  sql += ` ORDER BY id DESC LIMIT 300`;
  const { rows } = await db.execute({ sql, args });
  return rows.map(r => ({
    id:                 Number(r.id),
    nombre:             r.nombre             ?? '',
    telefono:           r.telefono           ?? '',
    email:              r.email              ?? '',
    puesto:             r.puesto             ?? '',
    ts:                 r.ts                 ?? r.created_at ?? '',
    notificado_vacante: r.notificado_vacante ? 1 : 0,
  }));
}

// ── Asignar candidatos de espera a una vacante recién abierta ────────────────
// Busca candidatos con en_lista_espera=1 cuyo puesto coincida con el título
// de la vacante. Los saca de espera y les pone prioridad=1.
// Devuelve la cantidad de candidatos promovidos.
export async function asignarEsperaAVacante(vacanteTitle) {
  await ensureInit();
  await ensureRecruitmentTable();
  try {
    const { rows } = await db.execute({
      sql:  `SELECT id, nombre, telefono, puesto FROM recruitment_leads WHERE en_lista_espera = 1`,
      args: [],
    });
    const titulo = (vacanteTitle || '').toLowerCase().trim();
    const words  = titulo.split(/\s+/).filter(w => w.length > 3);

    const matching = rows.filter(r => {
      const p = (r.puesto || '').toLowerCase().trim();
      if (!p) return false;
      return titulo.includes(p) || p.includes(titulo) || words.some(w => p.includes(w));
    });

    if (!matching.length) return [];

    const ids = matching.map(r => r.id);
    const placeholders = ids.map(() => '?').join(',');
    await db.execute({
      sql:  `UPDATE recruitment_leads SET en_lista_espera = 0, prioridad = 1 WHERE id IN (${placeholders})`,
      args: ids,
    });
    console.log(`[asignarEsperaAVacante] ${ids.length} candidato(s) promovidos a prioridad para "${vacanteTitle}"`);
    return matching.map(r => ({ id: r.id, nombre: r.nombre ?? '', telefono: r.telefono ?? '', puesto: r.puesto ?? '' }));
  } catch (e) {
    console.warn('[asignarEsperaAVacante] error:', e.message);
    return [];
  }
}

// ── Marcar candidatos de lista de espera como notificados ─────────────────────
export async function markNotificadosVacante(ids) {
  await ensureInit();
  await ensureRecruitmentTable();
  if (!ids || ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  try {
    await db.execute({ sql: `UPDATE recruitment_leads SET notificado_vacante = 1 WHERE id IN (${placeholders})`, args: ids });
  } catch (e) { console.warn('markNotificadosVacante error:', e.message); }
}

// ── Actualizar estado ─────────────────────────────────────────────────────────
// origin: 'local' (un RH lo movio en el panel) o 'radar' (lo aplico el Flujo D
// de ingesta desde GO Radar) — nunca dispara push de vuelta cuando es 'radar'.
// radarEtapa/radarActualizadoPor: solo los manda quien ya sabe la etapa real de
// Radar (Flujo C saliente tras exito, o Flujo D al ingerir un cambio).
export async function updateRecruitmentStatus(id, status, { origin = 'local', radarEtapa = undefined, radarActualizadoPor = undefined } = {}) {
  await ensureInit();
  await ensureRecruitmentTable();
  const VALID = ['nuevo', 'visto', 'contactado', 'descartado', 'contratado'];
  if (!VALID.includes(status)) return false;
  try {
    await db.execute({ sql: 'UPDATE recruitment_leads SET status = ?, estado = ? WHERE id = ?', args: [status, status, id] });
  } catch {
    try { await db.execute({ sql: 'UPDATE recruitment_leads SET estado = ? WHERE id = ?', args: [status, id] }); } catch {}
  }
  if (radarEtapa !== undefined) {
    try { await db.execute({ sql: 'UPDATE recruitment_leads SET radar_etapa = ? WHERE id = ?', args: [radarEtapa || '', id] }); } catch {}
  }
  if (radarActualizadoPor !== undefined) {
    try { await db.execute({ sql: 'UPDATE recruitment_leads SET radar_actualizado_por = ? WHERE id = ?', args: [radarActualizadoPor || '', id] }); } catch {}
  }
  await logRadarChange('postulante', id, origin).catch(() => {});
  return true;
}

// ── Actualizar campos de candidato ────────────────────────────────────────────
export async function updateRecruitmentLead(id, campos, origin = 'local') {
  await ensureInit();
  await ensureRecruitmentTable();
  const ALLOWED = ['nombre', 'email', 'telefono', 'puesto', 'edad', 'estado_rep', 'colonia', 'comentarios'];
  const entries = Object.entries(campos).filter(([k, v]) => ALLOWED.includes(k) && v != null);
  if (!entries.length) return false;
  const setClauses = entries.map(([k]) => `${k} = ?`).join(', ');
  const args = [...entries.map(([, v]) => String(v)), id];
  await db.execute({ sql: `UPDATE recruitment_leads SET ${setClauses} WHERE id = ?`, args });
  await logRadarChange('postulante', id, origin).catch(() => {});
  return true;
}

// Guarda el folio con el que Radar registró la postulación — solo el folio,
// nunca la clave (ver nota en ensureRecruitmentTable). Permite a RH ver desde
// el panel qué candidatos también quedaron en Radar y con qué folio.
export async function saveRadarReferencia(id, referencia) {
  if (!id || !referencia) return false;
  await ensureInit();
  await ensureRecruitmentTable();
  await db.execute({ sql: 'UPDATE recruitment_leads SET radar_referencia = ? WHERE id = ?', args: [referencia, id] });
  return true;
}

// Reclama atómicamente el derecho a mandar ESTE candidato a Radar — evita que
// dos requests casi simultáneos (doble click, retry, dos turnos de chat casi
// seguidos) manden la misma postulación dos veces y generen dos folios
// distintos. El UPDATE con WHERE radar_claimed=0 es atómico: solo un request
// puede ganarlo (rowsAffected=1); el resto ve 0 y no manda nada a Radar.
export async function claimRadarSend(id) {
  if (!id) return false;
  await ensureInit();
  await ensureRecruitmentTable();
  try { await db.execute(`ALTER TABLE recruitment_leads ADD COLUMN radar_claimed INTEGER NOT NULL DEFAULT 0`); } catch {}
  const res = await db.execute({
    sql:  `UPDATE recruitment_leads SET radar_claimed = 1 WHERE id = ? AND radar_claimed = 0`,
    args: [id],
  });
  return Number(res.rowsAffected || 0) === 1;
}

// Suelta el reclamo cuando el envío a Radar falló por algo transitorio (red,
// Radar 5xx/429, llave sin configurar) — así el barrido del cron radar-sync lo
// vuelve a intentar. Antes el reclamo quedaba en 1 para siempre y la persona
// nunca llegaba a Radar.
export async function releaseRadarSend(id) {
  if (!id) return false;
  await ensureInit();
  await ensureRecruitmentTable();
  await db.execute({
    sql:  `UPDATE recruitment_leads SET radar_claimed = 0 WHERE id = ? AND COALESCE(radar_referencia,'') = ''`,
    args: [id],
  });
  return true;
}

// Al confirmar un registro web, el chat pudo haber auto-guardado antes otro
// lead de la MISMA sesión con un puesto escrito distinto (no cuenta como
// duplicado). Ese borrador se marca como ya reclamado para que el barrido
// del cron no lo mande a Radar también (dos folios para la misma persona).
export async function supersedeSessionLeads(sessionId, keepId) {
  if (!sessionId || !keepId || String(sessionId).startsWith('wa_')) return false;
  await ensureInit();
  await ensureRecruitmentTable();
  try { await db.execute(`ALTER TABLE recruitment_leads ADD COLUMN radar_claimed INTEGER NOT NULL DEFAULT 0`); } catch {}
  await db.execute({
    sql:  `UPDATE recruitment_leads SET radar_claimed = 1
           WHERE sessionId = ? AND id != ? AND COALESCE(radar_claimed,0) = 0 AND COALESCE(radar_referencia,'') = ''`,
    args: [sessionId, keepId],
  });
  return true;
}

// Candidatos del bot/formulario (traen sessionId) que todavía no se mandaron a
// Radar: web que nunca confirmó el registro, o envíos que fallaron y se
// soltaron. Solo una ventana reciente (minMin..maxHoras) — nunca barre el
// histórico. Altas manuales del panel y espejos de Radar no traen sessionId,
// así que quedan fuera (esas van por la API v1).
export async function getPendingRadarLeads({ minMinutos = 45, maxHoras = 48, limite = 10 } = {}) {
  await ensureInit();
  await ensureRecruitmentTable();
  try { await db.execute(`ALTER TABLE recruitment_leads ADD COLUMN radar_claimed INTEGER NOT NULL DEFAULT 0`); } catch {}
  const { rows } = await db.execute({
    sql: `SELECT id, nombre, email, telefono, puesto, edad, estado_rep, colonia, cv_nombre, cv_base64, cv_tipo
          FROM recruitment_leads
          WHERE COALESCE(radar_claimed,0) = 0
            AND COALESCE(radar_referencia,'') = ''
            AND COALESCE(sessionId,'') != ''
            AND ts <= datetime('now', ?)
            AND ts >= datetime('now', ?)
          ORDER BY id ASC LIMIT ?`,
    args: [`-${Number(minMinutos)} minutes`, `-${Number(maxHoras)} hours`, Number(limite)],
  });
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

// Solo actualiza lo que el sitio sabe de la etapa de Radar (sin tocar el
// status local ni volver a loguear el changelog) — Flujo C/D, tras confirmar
// con Radar cuál es la etapa real.
export async function setLeadRadarEtapa(id, etapa, actualizadoPor = undefined) {
  if (!id) return false;
  await ensureInit();
  await ensureRecruitmentTable();
  if (actualizadoPor !== undefined) {
    await db.execute({ sql: 'UPDATE recruitment_leads SET radar_etapa = ?, radar_actualizado_por = ? WHERE id = ?', args: [etapa || '', actualizadoPor || '', id] });
  } else {
    await db.execute({ sql: 'UPDATE recruitment_leads SET radar_etapa = ? WHERE id = ?', args: [etapa || '', id] });
  }
  return true;
}

// Un solo candidato completo por id — usada por el espejo con Radar.
export async function getLeadById(id) {
  await ensureInit();
  await ensureRecruitmentTable();
  const r = await db.execute({
    sql: `SELECT id, nombre, email, telefono, puesto, edad, estado_rep, colonia, mensaje,
          status, estado, rh_user_id, radar_referencia, radar_etapa, radar_actualizado_por
          FROM recruitment_leads WHERE id = ?`,
    args: [id],
  });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return {
    id: row.id, nombre: row.nombre ?? '', email: row.email ?? '', telefono: row.telefono ?? '',
    puesto: row.puesto ?? '', edad: row.edad ?? '', estado_rep: row.estado_rep ?? '', colonia: row.colonia ?? '',
    mensaje: row.mensaje ?? '', status: row.status ?? row.estado ?? 'nuevo', rh_user_id: row.rh_user_id ?? null,
    radar_referencia: row.radar_referencia ?? '', radar_etapa: row.radar_etapa ?? '',
    radar_actualizado_por: row.radar_actualizado_por ?? '',
  };
}

// Busca un candidato por su folio de Radar (GO-... o LE-...) — cruce para el
// espejo (PUT estatus entrante, T7) y para Flujo C/D salientes.
export async function getLeadByRadarFolio(folio) {
  if (!folio) return null;
  await ensureInit();
  await ensureRecruitmentTable();
  // Insensible a mayúsculas (pendiente B7, 17/11/26) — el GET de Radar ya
  // compara así del lado de JS; esta es la única función que no lo hacía.
  const r = await db.execute({ sql: `SELECT id FROM recruitment_leads WHERE UPPER(radar_referencia) = UPPER(?) LIMIT 1`, args: [folio] });
  return r.rows.length ? Number(r.rows[0].id) : null;
}

// ── Eliminar candidato ────────────────────────────────────────────────────────
export async function deleteRecruitmentLead(id, origin = 'local') {
  await ensureInit();
  await ensureRecruitmentTable();
  await db.execute({ sql: 'DELETE FROM recruitment_leads WHERE id = ?', args: [id] });
  // Espejo GO Radar — avisa de la baja para que Radar (si tenía a esta
  // persona ligada) la marque retirada de su lado; nunca manda datos
  // personales, solo el id (mismo patrón que baja_postulante de Radar).
  await logRadarChange('baja_postulante', id, origin).catch(() => {});
}

// ════════════════════════════════════════════════════════════════════════════
//  RECRUITER NOTES — notas internas de seguimiento por candidato
// ════════════════════════════════════════════════════════════════════════════

let notesReady = false;

async function ensureNotesTable() {
  if (notesReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS recruiter_notes (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      candidate_id INTEGER NOT NULL,
      nota         TEXT    NOT NULL DEFAULT '',
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_notes_candidate ON recruiter_notes(candidate_id, created_at DESC)`); } catch {}
  notesReady = true;
}

export async function addRecruiterNote({ candidateId, nota }) {
  await ensureInit();
  await ensureNotesTable();
  const result = await db.execute({
    sql:  `INSERT INTO recruiter_notes (candidate_id, nota) VALUES (?, ?)`,
    args: [candidateId, (nota || '').trim()],
  });
  return { id: Number(result.lastInsertRowid) };
}

export async function getRecruiterNotes(candidateId) {
  await ensureInit();
  await ensureNotesTable();
  const res = await db.execute({
    sql:  `SELECT id, nota, created_at FROM recruiter_notes WHERE candidate_id = ? ORDER BY created_at DESC`,
    args: [candidateId],
  });
  return res.rows.map(r => ({ id: r.id, nota: r.nota, created_at: r.created_at }));
}

export async function deleteRecruiterNote(noteId) {
  await ensureInit();
  await ensureNotesTable();
  await db.execute({ sql: `DELETE FROM recruiter_notes WHERE id = ?`, args: [noteId] });
}

// ── Reset total ───────────────────────────────────────────────────────────────
export async function resetRecruitmentLeads() {
  await ensureInit();
  await ensureRecruitmentTable();
  recruitmentReady = false;
  await db.execute({ sql: 'DELETE FROM recruitment_leads', args: [] });
  recruitmentReady = true;
}

// ════════════════════════════════════════════════════════════════════════════
//  CANDIDATE NOTIFICATIONS — configuración de alertas de nuevo candidato
// ════════════════════════════════════════════════════════════════════════════

let candidateNotifReady = false;

async function ensureCandidateNotifTable() {
  if (candidateNotifReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS candidate_notifications (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      name             TEXT    NOT NULL DEFAULT '',
      phones           TEXT    NOT NULL DEFAULT '[]',
      caption_template TEXT    NOT NULL DEFAULT '',
      active           INTEGER NOT NULL DEFAULT 1,
      last_sent        TEXT,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // Migración segura para tablas existentes
  try { await db.execute(`ALTER TABLE candidate_notifications ADD COLUMN caption_template TEXT NOT NULL DEFAULT ''`); } catch {}
  candidateNotifReady = true;
}

export async function saveCandidateNotification({ name, phones = [], caption_template = '', active = true }) {
  await ensureInit();
  await ensureCandidateNotifTable();
  const result = await db.execute({
    sql:  `INSERT INTO candidate_notifications (name, phones, caption_template, active) VALUES (?, ?, ?, ?)`,
    args: [name, JSON.stringify(phones), caption_template, active ? 1 : 0],
  });
  return { id: Number(result.lastInsertRowid) };
}

export async function readCandidateNotifications() {
  await ensureInit();
  await ensureCandidateNotifTable();
  const res = await db.execute(
    `SELECT id, name, phones, caption_template, active, last_sent, created_at FROM candidate_notifications ORDER BY id ASC`
  );
  return res.rows.map(r => ({
    id:               r.id,
    name:             r.name,
    phones:           (() => { try { return JSON.parse(r.phones); } catch { return []; } })(),
    caption_template: r.caption_template || '',
    active:           !!r.active,
    last_sent:        r.last_sent,
    created_at:       r.created_at,
  }));
}

export async function updateCandidateNotification({ id, name, phones, caption_template = '', active }) {
  await ensureInit();
  await ensureCandidateNotifTable();
  await db.execute({
    sql:  `UPDATE candidate_notifications SET name=?, phones=?, caption_template=?, active=? WHERE id=?`,
    args: [name, JSON.stringify(phones), caption_template, active ? 1 : 0, id],
  });
}

export async function deleteCandidateNotification(id) {
  await ensureInit();
  await ensureCandidateNotifTable();
  await db.execute({ sql: `DELETE FROM candidate_notifications WHERE id=?`, args: [id] });
}

export async function touchCandidateNotifLastSent(id) {
  await ensureInit();
  await ensureCandidateNotifTable();
  await db.execute({
    sql:  `UPDATE candidate_notifications SET last_sent=? WHERE id=?`,
    args: [new Date().toISOString(), id],
  });
}

// ════════════════════════════════════════════════════════════════════════════
//  GLOBAL CONFIG — clave/valor para ajustes del sistema (ej: beneficios)
// ════════════════════════════════════════════════════════════════════════════

let configReady = false;
async function ensureConfigTable() {
  if (configReady) return;
  await db.execute(`CREATE TABLE IF NOT EXISTS global_config (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')`);
  configReady = true;
}

export async function getConfig(key) {
  await ensureInit();
  await ensureConfigTable();
  const r = await db.execute({ sql: `SELECT value FROM global_config WHERE key=?`, args: [key] });
  return r.rows[0]?.value ?? null;
}

export async function setConfig(key, value) {
  await ensureInit();
  await ensureConfigTable();
  await db.execute({ sql: `INSERT INTO global_config (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, args: [key, value] });
}

// ════════════════════════════════════════════════════════════════════════════
//  VACANTES — gestión de vacantes publicadas en la página pública
// ════════════════════════════════════════════════════════════════════════════

let vacantesReady = false;

async function ensureVacantesTable() {
  if (vacantesReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS vacantes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      titulo     TEXT    NOT NULL DEFAULT '',
      area       TEXT    NOT NULL DEFAULT '',
      ubicacion  TEXT    NOT NULL DEFAULT 'Morelia, Mich.',
      tags       TEXT    NOT NULL DEFAULT '[]',
      activa     INTEGER NOT NULL DEFAULT 1,
      orden      INTEGER NOT NULL DEFAULT 0,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migraciones: Agregamos SALARIO, TIPO, HORARIO, DESCRIPCION y REQUISITOS
  const migraciones = [
    `ALTER TABLE vacantes ADD COLUMN tipo TEXT DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN horario TEXT DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN salario TEXT DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN descripcion TEXT DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN requisitos TEXT DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN multiples INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE vacantes ADD COLUMN empresa TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE vacantes ADD COLUMN rh_user_id INTEGER DEFAULT NULL`,
    `ALTER TABLE vacantes ADD COLUMN link_externo TEXT NOT NULL DEFAULT ''`,
    // Espejo GO Radar — id de Radar para esta vacante, cruza sin importar
    // quien la creo primero (ver Espejo_Radar_GO_Oficial_Guia_Completa_13_11_26.md §8).
    `ALTER TABLE vacantes ADD COLUMN radar_id TEXT DEFAULT ''`,
  ];

  for (const sql of migraciones) {
    try { await db.execute(sql); } catch { /* La columna ya existe, ignoramos el error */ }
  }

  vacantesReady = true;
}

export async function saveVacante({ titulo, area, tipo = '', ubicacion = 'Morelia, Mich.', horario = '', salario = '', descripcion = '', requisitos = '', activa = true, orden = 0, multiples = false, empresa = '', rh_user_id = null, link_externo = '', radar_id = '', origin = 'local' }) {
  await ensureInit();
  await ensureVacantesTable();
  const result = await db.execute({
    sql:  `INSERT INTO vacantes (titulo, area, tipo, ubicacion, horario, salario, descripcion, requisitos, activa, orden, multiples, empresa, rh_user_id, link_externo, radar_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [titulo, area, tipo, ubicacion, horario, salario, descripcion, requisitos, activa ? 1 : 0, orden, multiples ? 1 : 0, empresa || '', rh_user_id, link_externo || '', radar_id || ''],
  });
  const id = Number(result.lastInsertRowid);
  await logRadarChange('vacante', id, origin).catch(() => {});
  return { id };
}

// opts.isAdmin=true (default) → sin filtro, ve todo (uso interno/legacy/pública).
// opts.isAdmin=false → SOLO vacantes de rhUserId; sin rhUserId → [] (fail-closed).
export async function readVacantes(onlyActive = false, { isAdmin = true, rhUserId = null } = {}) {
  await ensureInit();
  await ensureVacantesTable();

  const where = [];
  const args  = [];
  if (onlyActive) where.push('activa = 1');
  if (!isAdmin) {
    if (!rhUserId) return [];
    where.push('rh_user_id = ?');
    args.push(rhUserId);
  }
  const sql = `SELECT * FROM vacantes${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY orden ASC, id ASC`;

  const res = await db.execute({ sql, args });

  return res.rows.map(r => ({
    id:          r.id,
    titulo:      r.titulo,
    area:        r.area,
    tipo:        r.tipo || '',
    ubicacion:   r.ubicacion || 'Morelia, Mich.',
    horario:     r.horario || '',
    salario:     r.salario || '',
    descripcion: r.descripcion || '',
    requisitos:  r.requisitos || '',
    activa:      !!r.activa,
    multiples:   !!r.multiples,
    empresa:     r.empresa || '',
    rh_user_id:  r.rh_user_id ?? null,
    link_externo: r.link_externo || '',
    radar_id:    r.radar_id || '',
  }));
}

// ── Dueño actual de una vacante (para checks de ownership) ───────────────────
export async function getVacanteOwner(id) {
  await ensureInit();
  await ensureVacantesTable();
  const r = await db.execute({ sql: `SELECT rh_user_id FROM vacantes WHERE id = ?`, args: [id] });
  if (!r.rows.length) return undefined;
  return r.rows[0].rh_user_id ?? null;
}

// Una sola vacante por id — usada por el espejo con Radar (saliente/entrante).
export async function getVacanteById(id) {
  await ensureInit();
  await ensureVacantesTable();
  const r = await db.execute({ sql: `SELECT * FROM vacantes WHERE id = ?`, args: [id] });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return {
    id: row.id, titulo: row.titulo, area: row.area, tipo: row.tipo || '',
    ubicacion: row.ubicacion || 'Morelia, Mich.', horario: row.horario || '',
    salario: row.salario || '', descripcion: row.descripcion || '', requisitos: row.requisitos || '',
    activa: !!row.activa, orden: row.orden || 0, multiples: !!row.multiples, empresa: row.empresa || '',
    rh_user_id: row.rh_user_id ?? null, link_externo: row.link_externo || '', radar_id: row.radar_id || '',
  };
}

// Busca una vacante por el id que le puso Radar — para crear-o-actualizar
// sin duplicar cuando Radar manda la vacante por la API entrante (§9).
export async function getVacanteByRadarId(radarId) {
  await ensureInit();
  await ensureVacantesTable();
  if (!radarId) return null;
  const r = await db.execute({ sql: `SELECT id FROM vacantes WHERE radar_id = ? LIMIT 1`, args: [String(radarId)] });
  return r.rows.length ? Number(r.rows[0].id) : null;
}

export async function setVacanteRadarId(id, radarId) {
  if (!id || !radarId) return false;
  await ensureInit();
  await ensureVacantesTable();
  await db.execute({ sql: `UPDATE vacantes SET radar_id = ? WHERE id = ?`, args: [String(radarId), id] });
  return true;
}

export async function updateVacante({ id, titulo, area, tipo, ubicacion, horario, salario, descripcion, requisitos, activa, orden, multiples = false, empresa = '', link_externo = '', radar_id = undefined, origin = 'local' }) {
  await ensureInit();
  await ensureVacantesTable();
  if (radar_id !== undefined) {
    await db.execute({
      sql:  `UPDATE vacantes SET titulo=?, area=?, tipo=?, ubicacion=?, horario=?, salario=?, descripcion=?, requisitos=?, activa=?, orden=?, multiples=?, empresa=?, link_externo=?, radar_id=? WHERE id=?`,
      args: [titulo, area, tipo || '', ubicacion || 'Morelia, Mich.', horario || '', salario || '', descripcion || '', requisitos || '', activa ? 1 : 0, orden || 0, multiples ? 1 : 0, empresa || '', link_externo || '', radar_id || '', id],
    });
  } else {
    await db.execute({
      sql:  `UPDATE vacantes SET titulo=?, area=?, tipo=?, ubicacion=?, horario=?, salario=?, descripcion=?, requisitos=?, activa=?, orden=?, multiples=?, empresa=?, link_externo=? WHERE id=?`,
      args: [titulo, area, tipo || '', ubicacion || 'Morelia, Mich.', horario || '', salario || '', descripcion || '', requisitos || '', activa ? 1 : 0, orden || 0, multiples ? 1 : 0, empresa || '', link_externo || '', id],
    });
  }
  await logRadarChange('vacante', id, origin).catch(() => {});
}

export async function deleteVacante(id) {
  await ensureInit();
  await ensureVacantesTable();
  await db.execute({ sql: `DELETE FROM vacantes WHERE id=?`, args: [id] });
}

export async function toggleVacante(id, activa, origin = 'local') {
  await ensureInit();
  await ensureVacantesTable();
  await db.execute({ sql: `UPDATE vacantes SET activa=? WHERE id=?`, args: [activa ? 1 : 0, id] });
  await logRadarChange('vacante', id, origin).catch(() => {});
}

// ════════════════════════════════════════════════════════════════════════════
//  API PARTNERS — acceso externo (otros departamentos) por API key
// ════════════════════════════════════════════════════════════════════════════

let apiKeysReady = false;

async function ensureApiKeysTable() {
  if (apiKeysReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      label         TEXT    NOT NULL DEFAULT '',
      key_hash      TEXT    NOT NULL UNIQUE,
      rh_user_id    INTEGER NOT NULL,
      active        INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      last_used_at  TEXT    DEFAULT NULL
    )
  `);
  apiKeysReady = true;
}

// Genera una key nueva, guarda solo su hash (sha256) y regresa la key en texto
// plano UNA sola vez — igual que generatePassword en admin/users.js.
export async function createApiKey({ label = '', rh_user_id }) {
  if (!rh_user_id) throw new Error('rh_user_id requerido para crear una API key');
  await ensureInit();
  await ensureApiKeysTable();
  const rawKey  = `gops_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const result = await db.execute({
    sql:  `INSERT INTO api_keys (label, key_hash, rh_user_id) VALUES (?, ?, ?)`,
    args: [label, keyHash, rh_user_id],
  });
  return { id: Number(result.lastInsertRowid), rawKey };
}

// Verifica una API key recibida en el request. Devuelve { id, label, rh_user_id }
// o null si no existe / esta inactiva. Actualiza last_used_at (best-effort).
export async function verifyApiKey(rawKey) {
  if (!rawKey) return null;
  await ensureInit();
  await ensureApiKeysTable();
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const r = await db.execute({
    sql:  `SELECT id, label, rh_user_id, active FROM api_keys WHERE key_hash = ?`,
    args: [keyHash],
  });
  if (!r.rows.length || !r.rows[0].active) return null;
  const row = r.rows[0];
  db.execute({ sql: `UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?`, args: [row.id] }).catch(() => {});
  return { id: row.id, label: row.label, rh_user_id: Number(row.rh_user_id) };
}

export async function revokeApiKey(id) {
  await ensureInit();
  await ensureApiKeysTable();
  await db.execute({ sql: `UPDATE api_keys SET active = 0 WHERE id = ?`, args: [id] });
}

// ════════════════════════════════════════════════════════════════════════════
//  ESPEJO GO RADAR — ver Espejo_Radar_GO_Oficial_Guia_Completa_13_11_26.md
//
//  radar_keys: la llave maestra que usa RADAR para llamar a ESTE sitio (§9).
//  No tiene rh_user_id — ve y escribe TODO, a diferencia de api_keys (que es
//  por departamento aliado, un rh_user_id fijo cada una).
//
//  radar_changelog: nuestro propio registro de cambios para que Radar haga
//  pull (GET /api/partner/v1/cambios) — espejo de su /api/v1/cambios. Cada
//  mutacion de vacantes/recruitment_leads le agrega una fila. origin='radar'
//  marca un cambio que llego DESDE Radar — nunca se le regresa a su propio
//  /cambios (regla de "no hay rebote").
//
//  radar_sync_state: nuestro cursor hacia el /cambios DE RADAR (Flujo D,
//  lo que este sitio jala de Radar).
// ════════════════════════════════════════════════════════════════════════════

let radarTablesReady = false;

async function ensureRadarTables() {
  if (radarTablesReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS radar_keys (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      label        TEXT    NOT NULL DEFAULT '',
      key_hash     TEXT    NOT NULL UNIQUE,
      active       INTEGER NOT NULL DEFAULT 1,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT    DEFAULT NULL
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS radar_changelog (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      tipo       TEXT    NOT NULL,
      entity_id  INTEGER NOT NULL,
      origin     TEXT    NOT NULL DEFAULT 'local',
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS radar_sync_state (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      cursor        TEXT    DEFAULT NULL,
      last_poll_at  TEXT    DEFAULT NULL,
      last_error    TEXT    DEFAULT NULL
    )
  `);
  radarTablesReady = true;
}

// Registra un cambio local (o aplicado desde Radar) para el feed de /cambios
// que Radar jala de nosotros. Nunca truena una mutacion si esto falla — por
// eso en cada llamada se usa `.catch(() => {})`.
async function logRadarChange(tipo, entityId, origin = 'local') {
  if (!entityId) return;
  await ensureInit();
  await ensureRadarTables();
  await db.execute({
    sql:  `INSERT INTO radar_changelog (tipo, entity_id, origin) VALUES (?, ?, ?)`,
    args: [tipo, entityId, origin],
  });
}

// Pagina el changelog para GET /api/partner/v1/cambios. `desde` es el ultimo
// cursor que el llamador ya proceso (su `siguiente` de la vez pasada).
export async function getRadarChangelogSince(desde = 0, { tipos = null, incluirPropios = false, limite = 100 } = {}) {
  await ensureInit();
  await ensureRadarTables();
  const where = [`id > ?`];
  const args  = [Number(desde) || 0];
  // origin='radar' = Radar nos escribió por su llave; 'radar_sync' = lo
  // jalamos nosotros de su /cambios (cron/radar-sync.js). Las dos son "ya lo
  // sabe Radar", así que las dos se excluyen por default (pendiente C10).
  if (!incluirPropios) where.push(`origin NOT IN ('radar', 'radar_sync')`);
  if (tipos && tipos.length) {
    where.push(`tipo IN (${tipos.map(() => '?').join(',')})`);
    args.push(...tipos);
  }
  const lim = Math.min(Math.max(Number(limite) || 100, 1), 200);
  const r = await db.execute({
    sql:  `SELECT id, tipo, entity_id, origin, created_at FROM radar_changelog WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`,
    args: [...args, lim],
  });
  return r.rows.map(row => ({
    cursor: Number(row.id), tipo: row.tipo, entity_id: Number(row.entity_id),
    origin: row.origin, created_at: row.created_at,
  }));
}

// Genera una llave nueva para Radar y regresa el texto plano UNA sola vez.
export async function createRadarKey(label = 'GO Radar — llave maestra') {
  await ensureInit();
  await ensureRadarTables();
  const rawKey  = `gorv_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const result = await db.execute({
    sql:  `INSERT INTO radar_keys (label, key_hash) VALUES (?, ?)`,
    args: [label, keyHash],
  });
  return { id: Number(result.lastInsertRowid), rawKey };
}

export async function verifyRadarKey(rawKey) {
  if (!rawKey) return null;
  await ensureInit();
  await ensureRadarTables();
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const r = await db.execute({ sql: `SELECT id, label, active FROM radar_keys WHERE key_hash = ?`, args: [keyHash] });
  if (!r.rows.length || !r.rows[0].active) return null;
  const row = r.rows[0];
  db.execute({ sql: `UPDATE radar_keys SET last_used_at = datetime('now') WHERE id = ?`, args: [row.id] }).catch(() => {});
  return { id: row.id, label: row.label };
}

export async function revokeRadarKey(id) {
  await ensureInit();
  await ensureRadarTables();
  await db.execute({ sql: `UPDATE radar_keys SET active = 0 WHERE id = ?`, args: [id] });
}

// Nuestro cursor hacia el /cambios DE RADAR (Flujo D — lo que este sitio jala).
export async function getRadarSyncState() {
  await ensureInit();
  await ensureRadarTables();
  const r = await db.execute(`SELECT cursor, last_poll_at, last_error FROM radar_sync_state WHERE id = 1`);
  if (!r.rows.length) return { cursor: null, last_poll_at: null, last_error: null };
  const row = r.rows[0];
  return { cursor: row.cursor || null, last_poll_at: row.last_poll_at || null, last_error: row.last_error || null };
}

export async function setRadarSyncState({ cursor, lastError = null } = {}) {
  await ensureInit();
  await ensureRadarTables();
  await db.execute({
    sql: `INSERT INTO radar_sync_state (id, cursor, last_poll_at, last_error) VALUES (1, ?, datetime('now'), ?)
          ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor, last_poll_at = excluded.last_poll_at, last_error = excluded.last_error`,
    args: [cursor ?? null, lastError],
  });
}

// ════════════════════════════════════════════════════════════════════════════
//  BIBLIOTECA — videos (testimonios/producto/fabricacion) de la pagina publica
// ════════════════════════════════════════════════════════════════════════════

let bibliotecaReady = false;

async function ensureBibliotecaTable() {
  if (bibliotecaReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS biblioteca_videos (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      categoria     TEXT    NOT NULL DEFAULT 'testimonios',
      cliente       TEXT    NOT NULL DEFAULT '',
      empresa       TEXT    NOT NULL DEFAULT '',
      titulo        TEXT    NOT NULL DEFAULT '',
      cloudinary_id TEXT    NOT NULL DEFAULT '',
      poster        TEXT    NOT NULL DEFAULT '',
      activo        INTEGER NOT NULL DEFAULT 1,
      orden         INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migraciones incrementales (try/catch: ignorar si la columna ya existe)
  try { await db.execute(`ALTER TABLE biblioteca_videos ADD COLUMN ubicacion TEXT DEFAULT ''`); } catch { /* ya existe */ }
  try { await db.execute(`ALTER TABLE biblioteca_videos ADD COLUMN destacado INTEGER NOT NULL DEFAULT 0`); } catch { /* ya existe */ }
  try { await db.execute(`ALTER TABLE biblioteca_videos ADD COLUMN duracion INTEGER NOT NULL DEFAULT 0`); } catch { /* ya existe */ }
  try { await db.execute(`ALTER TABLE biblioteca_videos ADD COLUMN producto TEXT DEFAULT ''`); } catch { /* ya existe */ }
  try { await db.execute(`ALTER TABLE biblioteca_videos ADD COLUMN bunny_video_id TEXT DEFAULT ''`); } catch { /* ya existe */ }

  bibliotecaReady = true;
}

export async function saveBibliotecaVideo({ categoria = 'testimonios', cliente = '', empresa = '', titulo = '', ubicacion = '', producto = '', cloudinaryId = '', bunnyVideoId = '', poster = '', activo = true, destacado = false, duracion = 0, orden = 0 }) {
  await ensureInit();
  await ensureBibliotecaTable();
  const result = await db.execute({
    sql:  `INSERT INTO biblioteca_videos (categoria, cliente, empresa, titulo, ubicacion, producto, cloudinary_id, bunny_video_id, poster, activo, destacado, duracion, orden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [categoria, cliente, empresa, titulo, ubicacion, producto, cloudinaryId, bunnyVideoId, poster, activo ? 1 : 0, destacado ? 1 : 0, duracion || 0, orden],
  });
  return { id: Number(result.lastInsertRowid) };
}

export async function readBibliotecaVideos(onlyActive = false) {
  await ensureInit();
  await ensureBibliotecaTable();
  const sql = onlyActive
    ? `SELECT * FROM biblioteca_videos WHERE activo = 1 ORDER BY orden ASC, id DESC`
    : `SELECT * FROM biblioteca_videos ORDER BY orden ASC, id DESC`;
  const res = await db.execute(sql);
  return res.rows.map(r => ({
    id:           r.id,
    categoria:    r.categoria,
    cliente:      r.cliente,
    empresa:      r.empresa || '',
    titulo:       r.titulo || '',
    ubicacion:    r.ubicacion || '',
    producto:     r.producto || '',
    cloudinaryId: r.cloudinary_id,
    bunnyVideoId: r.bunny_video_id || '',
    poster:       r.poster || '',
    activo:       !!r.activo,
    destacado:    !!r.destacado,
    duracion:     r.duracion || 0,
    orden:        r.orden,
  }));
}

export async function updateBibliotecaVideo({ id, categoria, cliente, empresa, titulo, ubicacion, producto, cloudinaryId, bunnyVideoId, poster, activo, destacado, duracion, orden }) {
  await ensureInit();
  await ensureBibliotecaTable();
  await db.execute({
    sql:  `UPDATE biblioteca_videos SET categoria=?, cliente=?, empresa=?, titulo=?, ubicacion=?, producto=?, cloudinary_id=?, bunny_video_id=?, poster=?, activo=?, destacado=?, duracion=?, orden=? WHERE id=?`,
    args: [categoria, cliente || '', empresa || '', titulo || '', ubicacion || '', producto || '', cloudinaryId || '', bunnyVideoId || '', poster || '', activo ? 1 : 0, destacado ? 1 : 0, duracion || 0, orden || 0, id],
  });
}

export async function deleteBibliotecaVideo(id) {
  await ensureInit();
  await ensureBibliotecaTable();
  await db.execute({ sql: `DELETE FROM biblioteca_videos WHERE id=?`, args: [id] });
}

export async function toggleBibliotecaVideo(id, activo) {
  await ensureInit();
  await ensureBibliotecaTable();
  await db.execute({ sql: `UPDATE biblioteca_videos SET activo=? WHERE id=?`, args: [activo ? 1 : 0, id] });
}

// ════════════════════════════════════════════════════════════════════════════
//  PRODUCT VIDEOS — videos del carrusel de productos (Bunny Stream + respaldo
//  local). Clave = el cloudinary_id original de cada slot (fijo, definido en
//  los i18n), nunca cambia aunque el admin reemplace el video.
// ════════════════════════════════════════════════════════════════════════════

let productVideosReady = false;

async function ensureProductVideosTable() {
  if (productVideosReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS product_videos (
      slot_key        TEXT PRIMARY KEY,
      bunny_video_id  TEXT NOT NULL DEFAULT '',
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  productVideosReady = true;
}

// Nunca debe tumbar una pagina (home/productos/naturizable son SSR y la
// llaman en cada request): si Turso esta caido, se degrada a Cloudinary/local
// (sin overrides) en vez de devolver 500 al visitante.
export async function readProductVideos() {
  try {
    await ensureInit();
    await ensureProductVideosTable();
    const res = await db.execute(`SELECT slot_key, bunny_video_id FROM product_videos`);
    const map = {};
    res.rows.forEach(r => { map[r.slot_key] = r.bunny_video_id; });
    return map;
  } catch (err) {
    console.error('[readProductVideos]', err);
    return {};
  }
}

export async function setProductVideo(slotKey, bunnyVideoId) {
  await ensureInit();
  await ensureProductVideosTable();
  await db.execute({
    sql: `INSERT INTO product_videos (slot_key, bunny_video_id, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(slot_key) DO UPDATE SET bunny_video_id=excluded.bunny_video_id, updated_at=excluded.updated_at`,
    args: [slotKey, bunnyVideoId],
  });
}

// ── WhatsApp entrantes via webhook ────────────────────────────────────────────
export async function saveWAIncoming({ phone, body, msgId = '' }) {
  await ensureInit();
  const r = await db.execute({
    sql:  `INSERT INTO wa_incoming (phone, body, msg_id) VALUES (?,?,?)`,
    args: [encryptField(phone), encryptField(body), msgId],
  });
  return r.lastInsertRowid;
}

// Marcador de "en proceso" — bloquea procesamiento concurrente del mismo mensaje.
const PROC_PREFIX = '__PROC__';
const PROC_STALE_SEC = 150;

// Claim atómico: inserta la fila (si es nueva) y la reclama para procesar.
// Devuelve { id, claimed }. claimed=false si otro proceso ya la tiene o ya respondió.
// Esto evita que polls concurrentes (dashboard + cron) respondan 2-4 veces.
export async function claimWAIncoming({ phone, body, msgId }) {
  await ensureInit();
  const encPhone = encryptField(phone);
  const encBody  = encryptField(body);

  if (!msgId) {
    // Sin msg_id (mensajes cortos como "1", o formatos de WAHooks sin id): generamos
    // un id SINTETICO determinista por ventana de 12s a partir de phone+body. Asi, si el
    // MISMO mensaje llega por push y por poll casi a la vez, ambos generan el mismo id y
    // el indice unico + claim atomico evitan la doble respuesta.
    let h = 0; const s = `${phone}|${body}`;
    for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
    msgId = `syn_${(h >>> 0).toString(36)}_${Math.floor(Date.now() / 12000)}`;
  }

  const mid = String(msgId);
  // Asegurar que la fila exista (el índice único hace que un insert duplicado falle).
  let id = (await db.execute({ sql: `SELECT id FROM wa_incoming WHERE msg_id=? LIMIT 1`, args: [mid] })).rows[0]?.id;
  if (id == null) {
    try {
      const ins = await db.execute({ sql: `INSERT INTO wa_incoming (phone, body, msg_id) VALUES (?,?,?)`, args: [encPhone, encBody, mid] });
      id = ins.lastInsertRowid;
    } catch {
      id = (await db.execute({ sql: `SELECT id FROM wa_incoming WHERE msg_id=? LIMIT 1`, args: [mid] })).rows[0]?.id;
    }
  }
  if (id == null) return { id: null, claimed: false };

  // Claim atómico: solo reclama si está libre (NULL/vacío) o el proc previo está obsoleto.
  const sentinel = PROC_PREFIX + Math.floor(Date.now() / 1000);
  const r = await db.execute({
    sql: `UPDATE wa_incoming SET bot_reply=?
          WHERE id=? AND (
            bot_reply IS NULL OR bot_reply=''
            OR (substr(bot_reply,1,8)=? AND CAST(substr(bot_reply,9) AS INTEGER) < strftime('%s','now') - ?)
          )`,
    args: [sentinel, id, PROC_PREFIX, PROC_STALE_SEC],
  });
  return { id, claimed: r.rowsAffected > 0 };
}

// Libera el claim (deja sin respuesta) para que el siguiente poll reintente.
export async function resetWAReply(id) {
  await ensureInit();
  await db.execute({ sql: `UPDATE wa_incoming SET bot_reply=NULL WHERE id=?`, args: [id] });
}

// CV adjuntado por WhatsApp durante el flujo de reclutamiento (PASO 8, antes de que
// exista el registro — se crea hasta PASO 9). Se deja "en espera" por teléfono
// reusando global_config (sin tabla nueva) y se recoge una sola vez al guardar.
const WA_CV_TTL_MS = 30 * 60 * 1000; // 30 min — evita pegar un CV viejo a un registro posterior
function waCvKey(phone) {
  return `wa_cv_${String(phone || '').replace(/[^a-zA-Z0-9]/g, '')}`;
}

export async function stageWACv(phone, { cvBase64, cvNombre, cvTipo }) {
  if (!phone || !cvBase64) return;
  await setConfig(waCvKey(phone), JSON.stringify({ cvBase64, cvNombre, cvTipo, ts: Date.now() }));
}

// Web: el CV se sube ANTES o DESPUÉS de que el chat auto-guarde el lead. Si el
// lead de esa sesión ya existe y no tiene CV, se le pega aquí (así el barrido
// del cron lo manda CON CV aunque la persona nunca confirme el registro).
// Devuelve el id del lead actualizado o null.
export async function attachCvToSessionLead(sessionId, { cvBase64, cvNombre, cvTipo }) {
  if (!sessionId || !cvBase64) return null;
  await ensureInit();
  await ensureRecruitmentTable();
  const { rows } = await db.execute({
    sql: `SELECT id FROM recruitment_leads
          WHERE sessionId = ? AND COALESCE(cv_base64,'') = '' AND ts >= datetime('now','-2 hours')
          ORDER BY id DESC LIMIT 1`,
    args: [sessionId],
  });
  if (!rows.length) return null;
  const id = Number(rows[0].id);
  await db.execute({
    sql: `UPDATE recruitment_leads SET cv_nombre = ?, cv_base64 = ?, cv_tipo = ? WHERE id = ?`,
    args: [cvNombre || '', cvBase64, cvTipo || '', id],
  });
  return id;
}

export async function takeWACv(phone) {
  if (!phone) return null;
  const key = waCvKey(phone);
  const raw = await getConfig(key);
  if (!raw) return null;
  await setConfig(key, '').catch(() => {}); // consumir una sola vez
  try {
    const data = JSON.parse(raw);
    if (!data || (Date.now() - (data.ts || 0)) > WA_CV_TTL_MS) return null;
    return data;
  } catch { return null; }
}

// `phone` en wa_incoming está cifrado con AES-GCM e IV aleatorio (encryptField):
// el mismo número produce un ciphertext DISTINTO cada vez que se cifra, así que
// un `WHERE phone=?` comparando contra un encryptField(phone) recién calculado
// JAMÁS matchea filas existentes. Por eso estas dos funciones traen un lote
// reciente y comparan desencriptando en JS — no hay forma de indexar esto con
// SQL plano sin agregar una columna de hash determinista aparte.
function sameDigits(phoneA, phoneB) {
  const a = String(phoneA || '').replace(/\D/g, '');
  const b = String(phoneB || '').replace(/\D/g, '');
  return !!a && !!b && a === b;
}
function rowTsMs(ts) {
  const n = Date.parse(String(ts || '').replace(' ', 'T') + 'Z');
  return Number.isFinite(n) ? n : 0;
}

// Reconstruye el historial de conversación de un número de WhatsApp a partir de
// wa_incoming (pares pregunta-usuario/respuesta-bot ya guardados). El webhook de
// WhatsApp solo manda el ÚLTIMO mensaje en cada request — sin esto, el bot pierde
// el contexto del flujo de reclutamiento (y de cualquier conversación) en el
// segundo turno. Excluye la fila actual (bot_reply aún NULL o marcador __PROC__).
// Corte de 2h: evita inyectar una conversación de hace semanas/meses como si
// fuera de ahorita (confundiría al modelo sobre en qué sigue el usuario).
const WA_HISTORY_SCAN_ROWS = 400;
const WA_HISTORY_CUTOFF_MS = 2 * 60 * 60 * 1000;
export async function getRecentWAHistory(phone, limitTurnos = 12) {
  await ensureInit();
  if (!phone) return [];
  const r = await db.execute({
    sql: `SELECT phone, body, bot_reply, ts FROM wa_incoming
          WHERE bot_reply IS NOT NULL AND bot_reply != ''
            AND substr(bot_reply,1,8) != ?
          ORDER BY id DESC LIMIT ?`,
    args: [PROC_PREFIX, WA_HISTORY_SCAN_ROWS],
  });
  const nowMs = Date.now();
  const matched = [];
  for (const row of r.rows) {
    if (nowMs - rowTsMs(row.ts) > WA_HISTORY_CUTOFF_MS) continue;
    if (!sameDigits(decryptFieldSafe(row.phone, ''), phone)) continue;
    matched.push(row);
    if (matched.length >= (Number(limitTurnos) || 12)) break;
  }
  const messages = [];
  for (const row of matched.reverse()) {
    const userMsg = decryptFieldSafe(row.body, '');
    const botMsg  = decryptFieldSafe(row.bot_reply, '');
    if (userMsg) messages.push({ role: 'user', content: userMsg });
    if (botMsg)  messages.push({ role: 'assistant', content: botMsg });
  }
  return messages;
}

// Cuenta cuántas auto-respuestas REALES (no el marcador __PROC__) le mandamos a un
// número en los últimos N minutos. Sirve para detectar loops bot-contra-bot
// (otro número que también es un bot y se contesta en cadena con el nuestro).
export async function countRecentBotReplies(phone, windowMinutes = 3) {
  await ensureInit();
  if (!phone) return 0;
  const r = await db.execute({
    sql: `SELECT phone, ts FROM wa_incoming
          WHERE bot_reply IS NOT NULL AND bot_reply != ''
            AND substr(bot_reply,1,8) != ?
          ORDER BY id DESC LIMIT ?`,
    args: [PROC_PREFIX, 200],
  });
  const cutoffMs = Date.now() - (Number(windowMinutes) || 3) * 60 * 1000;
  let count = 0;
  for (const row of r.rows) {
    if (rowTsMs(row.ts) < cutoffMs) break; // orden DESC: ya salimos de la ventana
    if (sameDigits(decryptFieldSafe(row.phone, ''), phone)) count++;
  }
  return count;
}

// ── Logs de sistema (monitoreo en tiempo real) ───────────────────────────────
const LOG_LEVELS = ['info', 'warn', 'error', 'critical', 'security'];

// Anti-spam: no repetir el mismo evento (level+source+message) en una ventana corta.
const _logDedup = new Map();
function _logKey(level, source, message) { return `${level}|${source}|${String(message).slice(0, 120)}`; }

export async function logSystemEvent({ level = 'info', category = 'app', source = '', message = '', meta = null, ip = '' } = {}) {
  try {
    await ensureInit();
    if (!LOG_LEVELS.includes(level)) level = 'info';
    const key = _logKey(level, source, message);
    const now = Date.now();
    const last = _logDedup.get(key) || 0;
    // mismo evento info/warn dentro de 30s → ignorar (los críticos/seguridad siempre pasan)
    if (now - last < 30000 && level !== 'critical' && level !== 'security') return null;
    _logDedup.set(key, now);
    if (_logDedup.size > 500) _logDedup.clear();

    const r = await db.execute({
      sql: `INSERT INTO system_logs (level, category, source, message, meta, ip) VALUES (?,?,?,?,?,?)`,
      args: [level, String(category).slice(0, 40), String(source).slice(0, 200), String(message).slice(0, 500),
             meta ? JSON.stringify(meta).slice(0, 2000) : null, String(ip).slice(0, 60)],
    });
    return r.lastInsertRowid;
  } catch { return null; }
}

export async function getSystemLogs({ level = null, category = null, limit = 100, offset = 0 } = {}) {
  await ensureInit();
  const where = [];
  const args = [];
  if (level && level !== 'all') { where.push('level = ?'); args.push(level); }
  if (category && category !== 'all') { where.push('category = ?'); args.push(category); }
  const sql = `SELECT id, ts, level, category, source, message, meta, ip, seen FROM system_logs
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY id DESC LIMIT ? OFFSET ?`;
  args.push(limit, offset);
  const r = await db.execute({ sql, args });
  return r.rows.map(row => ({
    id: row[0], ts: row[1], level: row[2], category: row[3], source: row[4],
    message: row[5], meta: (() => { try { return row[6] ? JSON.parse(row[6]) : null; } catch { return null; } })(),
    ip: row[7], seen: row[8] === 1,
  }));
}

export async function getLogStats() {
  await ensureInit();
  const r = await db.execute(`SELECT level, COUNT(*) c FROM system_logs WHERE ts >= datetime('now','-24 hours') GROUP BY level`);
  const stats = { info: 0, warn: 0, error: 0, critical: 0, security: 0 };
  for (const row of r.rows) { if (stats[row[0]] != null) stats[row[0]] = Number(row[1]); }
  const unseen = await db.execute(`SELECT COUNT(*) c FROM system_logs WHERE seen=0 AND level IN ('error','critical','security')`);
  stats.unseenAlerts = Number(unseen.rows[0]?.[0] || 0);
  return stats;
}

export async function markLogsSeen() {
  await ensureInit();
  await db.execute(`UPDATE system_logs SET seen=1 WHERE seen=0`);
}

export async function clearSystemLogs() {
  await ensureInit();
  await db.execute(`DELETE FROM system_logs`);
}

export async function waIncomingExistsByMsgId(msgId) {
  if (!msgId) return false;
  await ensureInit();
  const r = await db.execute({
    sql:  `SELECT 1 FROM wa_incoming WHERE msg_id=? LIMIT 1`,
    args: [String(msgId)],
  });
  return r.rows.length > 0;
}

// Devuelve { id, hasReply } del mensaje (por msg_id) o null si no existe.
// Permite reintentar mensajes guardados que aún no recibieron respuesta.
export async function getWAIncomingByMsgId(msgId) {
  if (!msgId) return null;
  await ensureInit();
  const r = await db.execute({
    sql:  `SELECT id, bot_reply FROM wa_incoming WHERE msg_id=? ORDER BY id DESC LIMIT 1`,
    args: [String(msgId)],
  });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  const reply = row.bot_reply == null ? '' : String(row.bot_reply);
  // El marcador de "en proceso" NO cuenta como respuesta real (permite reintento si quedó colgado).
  const isProc = reply.startsWith(PROC_PREFIX);
  return { id: row.id, hasReply: reply.length > 0 && !isProc };
}

// Reintenta una vez: si este UPDATE falla (blip de red/Turso) justo después de
// que el mensaje YA se mandó por WhatsApp, la fila se queda con el sentinel
// __PROC__ y a los PROC_STALE_SEC se vuelve "reclamable" — el siguiente poll
// reprocesa el mensaje y lo responde DOS veces. Un solo reintento reduce casi
// toda esa ventana sin tocar la lógica de claim.
export async function updateWAIncomingReply(id, botReply) {
  await ensureInit();
  const sql  = `UPDATE wa_incoming SET bot_reply=? WHERE id=?`;
  const args = [encryptField(botReply), id];
  try {
    await db.execute({ sql, args });
  } catch (e) {
    await db.execute({ sql, args });
  }
}

export async function getWAIncoming({ limit = 50, offset = 0 } = {}) {
  await ensureInit();
  const r = await db.execute({
    sql:  `SELECT id, ts, phone, body, bot_reply FROM wa_incoming ORDER BY ts DESC LIMIT ? OFFSET ?`,
    args: [limit, offset],
  });
  return r.rows.map(row => {
    const rawReply = row[4] == null ? null : String(row[4]);
    // Ocultar el marcador "en proceso" en el panel (es transitorio).
    const reply = rawReply && rawReply.startsWith(PROC_PREFIX) ? null : decryptFieldSafe(row[4]);
    return {
      id:        row[0],
      ts:        row[1],
      phone:     decryptFieldSafe(row[2], row[2]),
      body:      decryptFieldSafe(row[3]),
      bot_reply: reply,
    };
  });
}

// ── Teléfonos autorizados ─────────────────────────────────────────────────────
export async function getWAAuthorized() {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN categories TEXT NOT NULL DEFAULT '[]'`); } catch {}
  const r = await db.execute(`SELECT id, phone, name, permissions, active, created_at, categories FROM wa_authorized ORDER BY id DESC`);
  return r.rows.map(row => ({
    id:          row[0],
    phone:       row[1],
    name:        row[2],
    permissions: JSON.parse(row[3] || '[]'),
    active:      row[4] === 1,
    created_at:  row[5],
    categories:  (() => { try { return JSON.parse(row[6] || '[]'); } catch { return []; } })(),
  }));
}

// Categorías de notificación automática: 'rh' (candidatos), 'clientes' (distribuidores)
// Fallback: si nadie tiene la categoría, usa números con permiso '*' o el permiso equivalente
export async function getWAAuthorizedByCategory(categoria) {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN categories TEXT NOT NULL DEFAULT '[]'`); } catch {}
  const PERM_MAP = { rh: 'candidates', clientes: 'distribuidores' };
  const r = await db.execute(`SELECT id, phone, name, permissions, categories FROM wa_authorized WHERE active=1`);
  const out = [];
  for (const row of r.rows) {
    let cats = [];
    let perms = [];
    try { cats  = JSON.parse(row.categories  || '[]'); } catch {}
    try { perms = JSON.parse(row.permissions || '[]'); } catch {}
    if (!Array.isArray(cats))  cats  = [];
    if (!Array.isArray(perms)) perms = [];
    // Match directo por categoría o fallback por permisos
    if (cats.includes(categoria) || perms.includes('*') || perms.includes(PERM_MAP[categoria] || '')) {
      out.push({ id: row.id, phone: row.phone, name: row.name });
    }
  }
  return out;
}

// Teléfono WA vinculado a un usuario RH especifico (users.id) — enrutamiento individual
export async function getWAPhoneByUserId(userId) {
  await ensureInit();
  if (!userId) return null;
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN user_id INTEGER DEFAULT NULL`); } catch {}
  const r = await db.execute({
    sql:  `SELECT phone, name FROM wa_authorized WHERE user_id = ? AND active = 1 LIMIT 1`,
    args: [userId],
  });
  return r.rows[0] ? { phone: r.rows[0].phone, name: r.rows[0].name } : null;
}

// Alcance de candidatos para un número autorizado de WhatsApp — MISMA regla del panel:
// número vinculado a un usuario RH (no Admin) → solo candidatos de ese RH (o de sus
// delegados). Sin vínculo, usuario Admin o permiso '*' → null (ve todos).
// FAIL-CLOSED: si hay vínculo pero falla la consulta del usuario → [userId].
export async function getWARhScope(authorizedId, permissions = []) {
  await ensureInit();
  if (authorizedId == null || (permissions || []).includes('*')) return null;
  let userId = null;
  try {
    const r = await db.execute({ sql: `SELECT user_id FROM wa_authorized WHERE id = ?`, args: [authorizedId] });
    userId = r.rows[0]?.user_id ?? null;
  } catch { return null; } // columna user_id aún no existe → nadie vinculado
  if (userId == null) return null;
  userId = Number(userId);
  try {
    let u;
    try { u = (await db.execute({ sql: `SELECT can_download, scoped_rh_user_ids FROM users WHERE id = ?`, args: [userId] })).rows[0]; }
    catch { u = (await db.execute({ sql: `SELECT can_download FROM users WHERE id = ?`, args: [userId] })).rows[0]; }
    if (!u) return [userId];
    if (Number(u.can_download)) return null; // Admin
    let scoped = [];
    try { const a = JSON.parse(u.scoped_rh_user_ids || '[]'); if (Array.isArray(a)) scoped = a.map(Number).filter(Boolean); } catch {}
    return scoped.length ? scoped : [userId];
  } catch { return [userId]; }
}

// Números con permiso '*' (ven todo, sin importar dueño) — oversight/catch-all
export async function getWAWildcardRecipients() {
  await ensureInit();
  const r = await db.execute(`SELECT phone, name, permissions FROM wa_authorized WHERE active=1`);
  const out = [];
  for (const row of r.rows) {
    let perms = [];
    try { perms = JSON.parse(row.permissions || '[]'); } catch {}
    if (Array.isArray(perms) && perms.includes('*')) out.push({ phone: row.phone, name: row.name });
  }
  return out;
}

// Vincula un numero de wa_authorized a un usuario RH (users.id) — enrutamiento individual
export async function setWAUserLink(waId, userId) {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN user_id INTEGER DEFAULT NULL`); } catch {}
  await db.execute({ sql: `UPDATE wa_authorized SET user_id = ? WHERE id = ?`, args: [userId, waId] });
}

export async function getWAAuthorizedByPhone(phone) {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN categories TEXT NOT NULL DEFAULT '[]'`); } catch {}
  const clean = String(phone).replace(/\D/g, '');
  // Match flexible: WhatsApp manda 521+10 o 52+10 dígitos; el registro puede
  // tener solo los 10. Comparar por los últimos 10 dígitos de ambos lados.
  const last10 = clean.slice(-10);
  const r = await db.execute({
    sql: `SELECT id, phone, name, permissions, active, categories FROM wa_authorized
          WHERE active=1 AND (phone=? OR substr(replace(phone,' ',''),-10)=?)`,
    args: [clean, last10],
  });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  let permissions = [];
  let categories  = [];
  try { permissions = JSON.parse(row[3] || '[]'); } catch {}
  try { categories  = JSON.parse(row[5] || '[]'); } catch {}

  // Las categorías de notificación implican permisos de consulta:
  // rh → puede preguntar por candidatos y vacantes
  // clientes → puede preguntar por distribuidores
  if (categories.includes('rh')) {
    if (!permissions.includes('candidates')) permissions.push('candidates');
    if (!permissions.includes('vacantes'))   permissions.push('vacantes');
  }
  if (categories.includes('clientes')) {
    if (!permissions.includes('distribuidores')) permissions.push('distribuidores');
  }

  return { id: row[0], phone: row[1], name: row[2], permissions, categories, active: row[4] === 1 };
}

export async function addWAAuthorized({ phone, name = '', permissions = [], categories = [] }) {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN categories TEXT NOT NULL DEFAULT '[]'`); } catch {}
  const clean = String(phone).replace(/\D/g, '');
  const r = await db.execute({
    sql:  `INSERT INTO wa_authorized (phone, name, permissions, categories) VALUES (?,?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name, permissions=excluded.permissions, categories=excluded.categories, active=1`,
    args: [clean, name, JSON.stringify(permissions), JSON.stringify(categories)],
  });
  return r.lastInsertRowid;
}

export async function updateWAAuthorized({ id, name, permissions, active, categories = [] }) {
  await ensureInit();
  try { await db.execute(`ALTER TABLE wa_authorized ADD COLUMN categories TEXT NOT NULL DEFAULT '[]'`); } catch {}
  await db.execute({
    sql:  `UPDATE wa_authorized SET name=?, permissions=?, active=?, categories=? WHERE id=?`,
    args: [name, JSON.stringify(permissions), active ? 1 : 0, JSON.stringify(categories), id],
  });
}

export async function deleteWAAuthorized(id) {
  await ensureInit();
  await db.execute({ sql: `DELETE FROM wa_authorized WHERE id=?`, args: [id] });
}

// ── Numeros WhatsApp para pulseras NFC ───────────────────────────────────────
export async function getRedesNumbers() {
  await ensureInit();
  const r = await db.execute(`SELECT id, slug, label, phone, active, is_default, created_at FROM redes_numbers ORDER BY id DESC`);
  return r.rows.map(row => ({
    id:         row[0],
    slug:       row[1],
    label:      row[2],
    phone:      row[3],
    active:     row[4] === 1,
    is_default: row[5] === 1,
    created_at: row[6],
  }));
}

export async function getRedesNumberBySlug(slug) {
  await ensureInit();
  const r = await db.execute({ sql: `SELECT id, slug, label, phone, active FROM redes_numbers WHERE slug=?`, args: [slug] });
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return { id: row[0], slug: row[1], label: row[2], phone: row[3], active: row[4] === 1 };
}

export async function getDefaultRedesNumber() {
  await ensureInit();
  const r = await db.execute(`SELECT id, slug, label, phone FROM redes_numbers WHERE is_default=1 LIMIT 1`);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return { id: row[0], slug: row[1], label: row[2], phone: row[3] };
}

export async function addRedesNumber({ slug, label = '', phone }) {
  await ensureInit();
  const r = await db.execute({
    sql:  `INSERT INTO redes_numbers (slug, label, phone) VALUES (?,?,?)`,
    args: [slug, label, String(phone).replace(/\D/g, '')],
  });
  return r.lastInsertRowid;
}

export async function updateRedesNumber({ id, label, phone, active }) {
  await ensureInit();
  await db.execute({
    sql:  `UPDATE redes_numbers SET label=?, phone=?, active=? WHERE id=?`,
    args: [label, String(phone).replace(/\D/g, ''), active ? 1 : 0, id],
  });
}

export async function deleteRedesNumber(id) {
  await ensureInit();
  await db.execute({ sql: `DELETE FROM redes_numbers WHERE id=?`, args: [id] });
}

export async function setDefaultRedesNumber(id) {
  await ensureInit();
  await db.execute(`UPDATE redes_numbers SET is_default=0`);
  await db.execute({ sql: `UPDATE redes_numbers SET is_default=1 WHERE id=?`, args: [id] });
}

// ── WAGO Config ───────────────────────────────────────────────────────────────
export async function getWagoConfig() {
  await ensureInit();
  const r = await db.execute(`SELECT wago_url, wago_token, connection_id, webhook_secret FROM wago_config WHERE id=1`);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return {
    url: row.wago_url,
    token: decryptFieldSafe(row.wago_token, ''),
    connectionId: row.connection_id,
    webhookSecret: decryptFieldSafe(row.webhook_secret, ''),
  };
}

export async function saveWagoConfig({ url, token, connectionId, webhookSecret }) {
  await ensureInit();
  await db.execute({
    sql: `INSERT INTO wago_config (id, wago_url, wago_token, connection_id, webhook_secret, updated_at)
          VALUES (1, ?, ?, ?, ?, datetime('now'))
          ON CONFLICT(id) DO UPDATE SET
            wago_url=excluded.wago_url, wago_token=excluded.wago_token,
            connection_id=excluded.connection_id, webhook_secret=excluded.webhook_secret,
            updated_at=excluded.updated_at`,
    args: [url, encryptField(token), connectionId, encryptField(webhookSecret)],
  });
}

// ════════════════════════════════════════════════════════════════════════════
//  PAGESPEED — config de notificaciones de sistema + historial de analisis
// ════════════════════════════════════════════════════════════════════════════

let pagespeedReady = false;

async function ensurePagespeedTables() {
  if (pagespeedReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS pagespeed_config (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      phones     TEXT    NOT NULL DEFAULT '[]',
      active     INTEGER NOT NULL DEFAULT 0,
      last_sent  TEXT,
      updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await db.execute(`
    CREATE TABLE IF NOT EXISTS pagespeed_history (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy       TEXT    NOT NULL DEFAULT 'mobile',
      performance    INTEGER,
      seo            INTEGER,
      accessibility  INTEGER,
      best_practices INTEGER,
      lcp            TEXT,
      cls            TEXT,
      tbt            TEXT,
      issues         TEXT    NOT NULL DEFAULT '[]',
      created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    )
  `);
  pagespeedReady = true;
}

export async function getPagespeedConfig() {
  await ensureInit();
  await ensurePagespeedTables();
  const r = await db.execute(`SELECT phones, active, last_sent, updated_at FROM pagespeed_config WHERE id=1`);
  if (!r.rows.length) return { phones: [], active: false, last_sent: null, updated_at: null };
  const row = r.rows[0];
  return {
    phones:     (() => { try { return JSON.parse(row.phones); } catch { return []; } })(),
    active:     !!row.active,
    last_sent:  row.last_sent,
    updated_at: row.updated_at,
  };
}

export async function savePagespeedConfig({ phones = [], active = false }) {
  await ensureInit();
  await ensurePagespeedTables();
  await db.execute({
    sql: `INSERT INTO pagespeed_config (id, phones, active, updated_at)
          VALUES (1, ?, ?, datetime('now'))
          ON CONFLICT(id) DO UPDATE SET
            phones=excluded.phones, active=excluded.active, updated_at=excluded.updated_at`,
    args: [JSON.stringify(phones), active ? 1 : 0],
  });
}

export async function touchPagespeedLastSent() {
  await ensureInit();
  await ensurePagespeedTables();
  await db.execute({
    sql:  `UPDATE pagespeed_config SET last_sent=? WHERE id=1`,
    args: [new Date().toISOString()],
  });
}

export async function savePagespeedResult({ strategy, performance, seo, accessibility, best_practices, lcp, cls, tbt, issues = [] }) {
  await ensureInit();
  await ensurePagespeedTables();
  await db.execute({
    sql:  `INSERT INTO pagespeed_history (strategy, performance, seo, accessibility, best_practices, lcp, cls, tbt, issues)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [strategy, performance, seo, accessibility, best_practices, lcp ?? null, cls ?? null, tbt ?? null, JSON.stringify(issues)],
  });
}

export async function readPagespeedHistory(limit = 20) {
  await ensureInit();
  await ensurePagespeedTables();
  const r = await db.execute({
    sql:  `SELECT id, strategy, performance, seo, accessibility, best_practices, lcp, cls, tbt, issues, created_at
           FROM pagespeed_history ORDER BY id DESC LIMIT ?`,
    args: [limit],
  });
  return r.rows.map(row => ({
    id:             row.id,
    strategy:       row.strategy,
    performance:    row.performance,
    seo:            row.seo,
    accessibility:  row.accessibility,
    best_practices: row.best_practices,
    lcp:            row.lcp,
    cls:            row.cls,
    tbt:            row.tbt,
    issues:         (() => { try { return JSON.parse(row.issues); } catch { return []; } })(),
    created_at:     row.created_at,
  }));
}

// ════════════════════════════════════════════════════════════════════════════
//  CATALOG DOWNLOADS — tracking de descargas de PDF desde la página pública
// ════════════════════════════════════════════════════════════════════════════

let catalogDlReady = false;

async function ensureCatalogDownloadsTable() {
  if (catalogDlReady) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS catalog_downloads (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      ts   TEXT    NOT NULL DEFAULT (datetime('now')),
      slug TEXT    NOT NULL DEFAULT '',
      lang TEXT    NOT NULL DEFAULT 'es',
      type TEXT    NOT NULL DEFAULT 'individual'
    )
  `);
  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_cdl_ts   ON catalog_downloads(ts DESC)`); } catch {}
  try { await db.execute(`CREATE INDEX IF NOT EXISTS idx_cdl_slug ON catalog_downloads(slug)`); } catch {}
  catalogDlReady = true;
}

export async function trackCatalogDownload(slug, lang = 'es', type = 'individual') {
  await ensureInit();
  await ensureCatalogDownloadsTable();
  await db.execute({
    sql:  `INSERT INTO catalog_downloads (slug, lang, type) VALUES (?, ?, ?)`,
    args: [String(slug).slice(0, 80), String(lang).slice(0, 10), type === 'general' ? 'general' : 'individual'],
  });
}

export async function readCatalogDownloads() {
  await ensureInit();
  await ensureCatalogDownloadsTable();

  const today = getTodayKey();

  const [bySlugRes, byLangRes, todayRes, totalRes] = await Promise.all([
    db.execute(`SELECT slug, type, COUNT(*) c FROM catalog_downloads GROUP BY slug, type ORDER BY c DESC`),
    db.execute(`SELECT lang, COUNT(*) c FROM catalog_downloads GROUP BY lang`),
    db.execute({ sql: `SELECT COUNT(*) c FROM catalog_downloads WHERE date(ts) = ?`, args: [today] }),
    db.execute(`SELECT COUNT(*) c FROM catalog_downloads`),
  ]);

  const slugMap = {};
  for (const r of bySlugRes.rows) {
    const slug = r.slug;
    if (!slugMap[slug]) slugMap[slug] = { slug, individual: 0, general: 0, total: 0 };
    const count = Number(r.c);
    if (r.type === 'general') slugMap[slug].general += count;
    else slugMap[slug].individual += count;
    slugMap[slug].total += count;
  }
  const bySlug = Object.values(slugMap).sort((a, b) => b.total - a.total);

  const byLang = { es: 0, en: 0, pt: 0, zh: 0, ar: 0 };
  for (const r of byLangRes.rows) {
    const l = r.lang;
    if (byLang[l] != null) byLang[l] = Number(r.c);
  }

  return {
    total: Number(totalRes.rows[0]?.c || 0),
    today: Number(todayRes.rows[0]?.c || 0),
    bySlug,
    byLang,
  };
}