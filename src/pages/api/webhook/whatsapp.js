/*!
 * GO2026 — Sitio Web Oficial de Grupo Ortiz
 * Copyright (c) 2026 JUAN PABLO CORONA CORONA — Desarrollador Web.
 * Todos los derechos reservados. Licencia propietaria (ver LICENSE).
 * Prohibida su copia, modificacion o distribucion sin autorizacion escrita.
 */
// src/pages/api/webhook/whatsapp.js
// Recibe mensajes de WAGO/WAHA.
// - Números autorizados (wa_authorized) → motor de comandos privados
// - Resto → chatbot BotGO de clientes
export const prerender = false;

import { createHmac, timingSafeEqual } from 'node:crypto';

// Comparación en tiempo constante — evita timing attacks al verificar firmas.
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// Rechaza webhooks con timestamp fuera de ±5 min (anti-replay).
const MAX_SKEW_SEC = 300;
function freshTimestamp(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return false;
  // acepta segundos o milisegundos
  const sec = n > 1e12 ? Math.floor(n / 1000) : n;
  const now = Math.floor(Date.now() / 1000);
  return Math.abs(now - sec) <= MAX_SKEW_SEC;
}
import { existsSync, readFileSync } from 'node:fs';
import { join }       from 'node:path';
import { claimWAIncoming, resetWAReply, updateWAIncomingReply, getWAAuthorizedByPhone, getWagoConfig, getConfig, setConfig, countRecentBotReplies, getRecentWAHistory, stageWACv, logSystemEvent, getCandidateCV, getWARhScope } from '../../../lib/analytics-db.js';
import { parseCatalogIntent, validateCatalogChange } from '../../../lib/wa-catalog-parser.js';
import { applyCatalogChange } from '../../../lib/wa-catalog-sync.js';
import { handleCatalogCommand } from '../../../lib/wa-catalog-handler.js';
import { sendWAText, sendWAPDF, sendWADocumentRaw, generateReportPDF, sendTyping, transcribeAudio, toWhatsAppJid, downloadWAMedia } from '../../../lib/notify.js';
import { ejecutarComando } from '../../../lib/wa-commands.js';
import { ejecutarAsistente } from '../../../lib/wa-assistant.js';

function getLogoBase64() {
  try {
    const p = join(process.cwd(), 'public/images/logo/logoN.png');
    if (!existsSync(p)) return null;
    return `data:image/png;base64,${readFileSync(p).toString('base64')}`;
  } catch { return null; }
}

// ── Pausa del bot por número (handoff humano + anti-loop bot-contra-bot) ─────
// Reutiliza global_config (key/value) con una key por telefono — sin tocar esquema.
const HUMAN_PAUSE_MS = 60 * 60 * 1000; // 1 hora: el bot calla si un humano escribio a mano en ese chat (se renueva con cada mensaje manual)
const FLOOD_WINDOW_MIN  = 3;  // ventana para contar auto-respuestas seguidas a un mismo numero
const FLOOD_MAX_REPLIES = 6;  // mas de esto en la ventana = probable loop con otro bot

function pauseKey(id) {
  return `wa_pause_${String(id || '').replace(/[^a-zA-Z0-9]/g, '')}`;
}

// Identificadores del chat: numero real + chatId (@lid). Se pausan/consultan ambos
// porque un mismo cliente puede llegar como numero real en un evento y como @lid en otro.
function chatIds(msg) {
  const ids = new Set();
  if (msg?.phone) ids.add(String(msg.phone));
  const c = cleanPhone(String(msg?.chatId || ''));
  if (c) ids.add(c);
  return [...ids];
}

// Marca el chat como "en pausa" (humano atendiendo o loop detectado) por HUMAN_PAUSE_MS.
async function pauseBotFor(msgOrPhone) {
  const ids = typeof msgOrPhone === 'object' ? chatIds(msgOrPhone) : [String(msgOrPhone || '')].filter(Boolean);
  const until = String(Date.now() + HUMAN_PAUSE_MS);
  await Promise.all(ids.map(id => setConfig(pauseKey(id), until).catch(() => {})));
}

// true si el chat sigue dentro de la ventana de pausa. Si la DB falla, LANZA el
// error: el caller aplica fail-safe (tratar como pausado), nunca "responder de mas".
async function isBotPausedFor(msg) {
  for (const id of chatIds(msg)) {
    const until = Number(await getConfig(pauseKey(id))) || 0;
    if (until > Date.now()) return true;
  }
  return false;
}

// ── Eco del propio bot ────────────────────────────────────────────────────────
// Con el evento "message.any" WhatsApp tambien reporta lo que el BOT envio
// (fromMe:true). Eso NO es un humano: no debe pausar. Se distingue por
// payload.source==='api' (WAHA) o, si no viene, comparando contra los ultimos
// textos que el bot mando a ese chat (registrados ANTES de enviar).
const BOT_ECHO_WINDOW_MS = 5 * 60 * 1000;
function botSentKey(id) { return `wa_botsent_${String(id || '').replace(/[^a-zA-Z0-9]/g, '')}`; }
function normText(t) { return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300); }

async function recordBotSent(msg, text) {
  const n = normText(text);
  if (!n) return;
  const now = Date.now();
  await Promise.all(chatIds(msg).map(async id => {
    try {
      let list = [];
      try { list = JSON.parse(await getConfig(botSentKey(id)) || '[]'); } catch {}
      list = (Array.isArray(list) ? list : []).filter(e => now - e.t < BOT_ECHO_WINDOW_MS).slice(-9);
      list.push({ t: now, x: n });
      await setConfig(botSentKey(id), JSON.stringify(list));
    } catch {}
  }));
}

async function isBotEcho(msg) {
  if (msg?.source === 'api' || msg?.isApiSend) return true;
  const n = normText(msg?.body);
  if (!n) return false; // sin texto (sticker/foto manual) → lo trata como humano
  const now = Date.now();
  for (const id of chatIds(msg)) {
    try {
      const list = JSON.parse(await getConfig(botSentKey(id)) || '[]');
      if (Array.isArray(list) && list.some(e => now - e.t < BOT_ECHO_WINDOW_MS && e.x === n)) return true;
    } catch {}
  }
  return false;
}

// Mensaje fromMe: si lo escribio un humano (no es eco del bot) → pausar el chat.
async function handleOwnMessage(msg) {
  if (!msg?.fromMe) return;
  if (await isBotEcho(msg)) return;
  await pauseBotFor(msg);
  console.log('[webhook/wa] Mensaje manual detectado — bot en pausa 1h para', chatIds(msg).join(','));
}

// Envio del bot: registra el texto (para reconocer su eco) y luego envia.
async function sendBot(msg, text) {
  await recordBotSent(msg, text);
  return sendWAText(msg.chatId || msg.phone, text);
}

// ── Detección de handoff humano cuando el admin contesta DESDE el dashboard de
// WAHooks (no desde su celular). Ahí WAHooks no siempre manda el webhook "fromMe"
// que usa pauseBotFor arriba, así que antes de que BotGO conteste al público
// revisamos directo en WAHooks si alguien (humano) ya escribió en ese chat hace
// poco. Si el texto coincide con algo que EL BOT ya mandó (guardado en
// wa_incoming), es nuestro propio eco — no cuenta como intervención humana.
const HUMAN_TAKEOVER_WINDOW_SEC = 10 * 60; // 10 min
const WA_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function humanRepliedRecently(phone, chatId) {
  const cfg = await getWagoConfig().catch(() => null);
  if (!cfg?.url || !cfg?.token || !cfg?.connectionId) return false;
  const base = `${cfg.url.replace(/\/$/, '')}/api/connections/${cfg.connectionId}`;
  const jid  = chatId || toWhatsAppJid(phone);

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  let msgs;
  try {
    const res = await fetch(`${base}/chats/${encodeURIComponent(jid)}/messages?limit=5`, {
      headers: { Authorization: `Bearer ${cfg.token}`, 'User-Agent': WA_UA, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return false;
    msgs = await res.json();
  } catch { return false; } finally { clearTimeout(t); }
  if (!Array.isArray(msgs)) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  const recientesFromMe = msgs.filter(m => m?.fromMe && (nowSec - Number(m?.timestamp || 0)) < HUMAN_TAKEOVER_WINDOW_SEC);
  if (!recientesFromMe.length) return false;

  const historial  = await getRecentWAHistory(phone, 6).catch(() => []);
  const textosBot  = new Set(historial.filter(h => h.role === 'assistant').map(h => String(h.content || '').trim()));
  return recientesFromMe.some(m => {
    const texto = String(m?.body || m?.text || '').trim();
    return texto && !textosBot.has(texto);
  });
}

// Cooldown del aviso "solo entiendo texto/audio" — si alguien manda varios
// stickers/videos/fotos seguidos, antes el bot contestaba el mismo mensaje
// cada vez (se veia como loop/spam). Ahora se manda UNA vez por ventana y
// despues se calla (solo registra) hasta que la ventana expire.
const UNSUPPORTED_ACK_COOLDOWN_MS = 10 * 60 * 1000; // 10 min
function unsupportedAckKey(phone) {
  return `wa_unsupported_ack_${String(phone || '').replace(/[^a-zA-Z0-9]/g, '')}`;
}
async function shouldSendUnsupportedAck(phone) {
  if (!phone) return true;
  try {
    const until = Number(await getConfig(unsupportedAckKey(phone))) || 0;
    if (until > Date.now()) return false;
    await setConfig(unsupportedAckKey(phone), String(Date.now() + UNSUPPORTED_ACK_COOLDOWN_MS));
    return true;
  } catch { return true; }
}

async function resolveWebhookSecret() {
  try {
    const cfg = await getWagoConfig();
    if (cfg?.webhookSecret) return cfg.webhookSecret;
  } catch {}
  return process.env.WAGO_WEBHOOK_SECRET || null;
}

// GET — verificación de plataforma (challenge)
export async function GET({ url }) {
  const challenge = url.searchParams.get('challenge') || url.searchParams.get('hub.challenge');
  if (challenge) return new Response(challenge, { status: 200 });
  return new Response(JSON.stringify({ ok: true, endpoint: 'BotGO WhatsApp Webhook' }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// POST — mensajes entrantes
export async function POST({ request }) {
  const secret = await resolveWebhookSecret();
  // WAHA (motor directo) no firma con HMAC. Si está configurado WAHA_URL,
  // confiamos en el origen (red local Docker→host) y saltamos verificación.
  const usingWaha = !!(process.env.WAHA_URL || import.meta.env?.WAHA_URL);
  let body;

  // WAGO y WAHooks usan el mismo esquema: sha256=HMAC(secret, "${timestamp}.${rawBody}")
  const wagoSig  = request.headers.get('x-wago-signature') || request.headers.get('x-wahooks-signature');
  const wahaHmac = request.headers.get('x-webhook-hmac');

  if (secret && wagoSig) {
    const wagoTs = request.headers.get('x-wago-timestamp') || request.headers.get('x-wahooks-timestamp') || '';
    // Anti-replay: exige timestamp fresco (la firma incluye el timestamp).
    if (!freshTimestamp(wagoTs)) return new Response('Unauthorized', { status: 401 });

    let rawText;
    try { rawText = await request.text(); }
    catch { return new Response('Bad Request', { status: 400 }); }

    const expected = 'sha256=' + createHmac('sha256', secret)
      .update(`${wagoTs}.${rawText}`)
      .digest('hex');

    if (!safeEqual(wagoSig, expected)) return new Response('Unauthorized', { status: 401 });

    try { body = JSON.parse(rawText); }
    catch { return new Response('Bad Request', { status: 400 }); }
  } else if (secret && wahaHmac) {
    // WAHA HMAC: x-webhook-hmac = HMAC(key, rawBody) en hex.
    // Algoritmo en x-webhook-hmac-algorithm (default sha512).
    const algo = (request.headers.get('x-webhook-hmac-algorithm') || 'sha512').toLowerCase();
    if (!['sha256', 'sha512'].includes(algo)) return new Response('Unauthorized', { status: 401 });

    let rawText;
    try { rawText = await request.text(); }
    catch { return new Response('Bad Request', { status: 400 }); }

    const expected = createHmac(algo, secret).update(rawText).digest('hex');
    if (!safeEqual(wahaHmac, expected)) return new Response('Unauthorized', { status: 401 });

    try { body = JSON.parse(rawText); }
    catch { return new Response('Bad Request', { status: 400 }); }
  } else if (secret && !usingWaha) {
    // Fallback: header simple. Igualdad exacta en tiempo constante (no .includes — evita bypass).
    const hdr = request.headers.get('x-webhook-secret')
             || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!safeEqual(hdr, secret)) return new Response('Unauthorized', { status: 401 });
    try { body = await request.json(); }
    catch { return new Response('Bad Request', { status: 400 }); }
  } else {
    try { body = await request.json(); }
    catch { return new Response('Bad Request', { status: 400 }); }
  }

  const msg = parseIncoming(body);
  if (msg?.fromMe) {
    // Un humano contestó a mano desde la app de WhatsApp: pausamos el bot para
    // este chat, para que no responda encima. Con await: en Vercel la función
    // puede congelarse al devolver la Response y la escritura se perdía.
    await handleOwnMessage(msg).catch(() => {});
  }
  // "message.any" duplica TODOS los entrantes que ya llegan por "message". Solo se
  // usa para detectar mensajes propios (fromMe, arriba); los entrantes se ignoran
  // aqui para no procesar dos veces (doble Whisper, doble descarga de CV).
  const evtName = body?.event || body?.eventType || '';
  if (!msg || msg.fromMe || evtName === 'message.any') {
    return new Response(JSON.stringify({ ok: true, ignored: true }), { headers: { 'Content-Type': 'application/json' } });
  }

  const host     = request.headers.get('host') || 'localhost:4321';
  const protocol = host.includes('localhost') ? 'http' : 'https';
  let   origin   = process.env.PUBLIC_SITE_URL || `${protocol}://${host}`;
  const portMatch = host.match(/:(\d+)$/);
  if (portMatch && !process.env.PUBLIC_SITE_URL) origin = `http://127.0.0.1:${portMatch[1]}`;

  await handleIncomingMessage(msg, origin);
  return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
}

// ── Procesa un mensaje entrante: guarda, responde (IA/chatbot), envía, reportes ──
// Reutilizado por el webhook (push) y por wa-poll (pull, fallback si WAHooks no entrega).
// Dedup INTELIGENTE: salta solo si el mensaje YA tiene respuesta. Si quedó sin
// responder (fallo/timeout previo), lo reintenta — así no se pierde ninguna respuesta.
// Devuelve un string de estado para diagnóstico.
export async function handleIncomingMessage(msg, origin, opts = {}) {
  // Límite para mandar adjuntos antes de que Vercel corte (maxDuration 60s).
  const deadline = Number(opts.deadline) || (Date.now() + 50_000);
  if (msg?.fromMe) await handleOwnMessage(msg).catch(() => {});
  if (!msg || msg.fromMe) return 'ignored';

  // Pausa por humano / global para el PUBLICO: se decide ANTES de cualquier envío
  // (acuse de CV, aviso "solo texto", "escribiendo…"), no solo antes de la IA.
  // Los números autorizados (admins) nunca se pausan.
  const authorizedEarly = await getWAAuthorizedByPhone(msg.phone).catch(() => null);
  if (!authorizedEarly) {
    // FAIL-SAFE: si la DB falla, se trata como pausado (no contestar encima de un humano).
    const pausaGlobal = await getConfig('bot_general_paused').catch(() => '1');
    const enPausa = pausaGlobal === '1' || pausaGlobal === 1 || pausaGlobal === true
      || await isBotPausedFor(msg).catch(() => true);
    if (enPausa) {
      // Se registra el mensaje (visible en el panel) y se marca como atendido por
      // humano para que ningún reintento lo conteste después de la pausa.
      const c = await claimWAIncoming({ phone: msg.phone, body: msg.body || '[no-texto]', msgId: msg.msgId })
        .catch(() => ({ id: null, claimed: false }));
      if (c.claimed && c.id) await updateWAIncomingReply(c.id, '[pausado-humano]').catch(() => {});
      console.log('[webhook/wa] Chat en pausa (humano atendiendo / pausa global) — no se responde a', msg.phone);
      return 'paused';
    }
  }

  // Nota de voz: transcribir a texto y continuar como si fuera un mensaje escrito.
  if (!msg.body && msg.isAudio && msg.mediaUrl) {
    const transcript = await transcribeAudio(msg.mediaUrl, msg.mediaMime).catch(() => '');
    if (transcript) msg.body = transcript;
  }

  // CV adjunto por WhatsApp (PDF/imagen mandado como documento, con o sin caption).
  // Se descarga y se deja "en espera" por teléfono — cuando el PASO 9 guarde el
  // registro (chat.js), lo recoge y lo adjunta, igual que ya pasa en el flujo web.
  //
  // OJO: cualquier PDF/imagen (catálogo, factura, meme) matchea isDocument — antes
  // se etiquetaba TODO como CV sin revisar nada, y el bot contestaba "Recibí tu CV...
  // seguimos con tu registro" aunque fuera un catálogo reenviado. Ahora solo se trata
  // como CV si el nombre del archivo lo sugiere o si la conversación reciente ya
  // venía de reclutamiento/vacantes.
  if (msg.isDocument && (msg.mediaUrl || msg.mediaBase64)) {
    const filename = String(msg.mediaFileName || msg.docCaption || '').toLowerCase();
    const RE_CV_FILENAME    = /\bcv\b|curricul|resume|hoja\s*de\s*vida/i;
    // OJO: "trabaj" solo (sin registrar) es DEMASIADO ancho — matchea "factura para
    // mi trabajo" y etiqueta cualquier PDF como CV. Solo términos específicos de
    // reclutamiento.
    const RE_RECLUTAMIENTO  = /vacante|reclutamiento|postul|empleo|\bpuesto\b|contratac|entrevista/i;
    let esCV = RE_CV_FILENAME.test(filename) || RE_RECLUTAMIENTO.test(msg.body || '');
    if (!esCV) {
      const historialDoc = await getRecentWAHistory(msg.phone, 6).catch(() => []);
      esCV = historialDoc.some(m => RE_RECLUTAMIENTO.test(m.content || ''));
    }

    // Se guarda SIEMPRE (TTL 30 min, solo se adjunta si el PASO 9 de chat.js
    // realmente completa un registro de reclutamiento) — así nunca se pierde un
    // CV real por un heurístico de palabras que no detectó el contexto (ej. el
    // adjunto llega en medio del flujo sin que la conversación reciente mencione
    // "vacante"/"empleo" otra vez). El heurístico `esCV` solo decide el TEXTO del
    // ack, no si se guarda.
    try {
      const MAX_CV_BYTES = 6 * 1024 * 1024; // mismo límite que el resto del sitio
      let buf = null;
      if (msg.mediaBase64) {
        buf = Buffer.from(msg.mediaBase64, 'base64');
      } else {
        buf = await downloadWAMedia(msg.mediaUrl, MAX_CV_BYTES);
      }
      if (buf && buf.length > 0 && buf.length <= MAX_CV_BYTES) {
        console.log(`[webhook/wa] CV guardado en espera (${msg.phone}): ${msg.mediaFileName || 's/n'} ${(buf.length/1024).toFixed(0)} KB`);
        await stageWACv(msg.phone, {
          cvBase64: buf.toString('base64'),
          cvTipo:   msg.mediaMime || 'application/octet-stream',
          cvNombre: msg.mediaFileName || msg.docCaption || `cv_whatsapp_${msg.phone}.pdf`,
        }).catch(() => {});
      }
    } catch (e) { console.error('[webhook/wa] CV download error:', e.message); }

    // Si lo mandó sin caption de texto, confirmamos recepción aquí mismo (no lo
    // dejamos "ignorado" en silencio) y seguimos esperando el resto del flujo.
    if (!msg.body) {
      const claimCV = await claimWAIncoming({ phone: msg.phone, body: esCV ? '[cv-adjunto]' : '[archivo-adjunto]', msgId: msg.msgId })
        .catch(() => ({ id: null, claimed: false }));
      if (!claimCV.claimed) return 'busy-or-done';
      const ack = esCV
        ? 'Recibí tu CV, gracias 📎 En un momento seguimos con tu registro.'
        : 'Recibí tu archivo, gracias 📎 ¿En qué puedo ayudarte?';
      try {
        await sendBot(msg, ack);
        if (claimCV.id) await updateWAIncomingReply(claimCV.id, ack).catch(() => {});
      } catch (e) { console.error('[webhook/wa] CV ack error:', e.message); }
      return esCV ? 'cv-staged' : 'doc-ack-generic';
    }
  }

  // Sticker / reacción / imagen-video sin texto / etc. — no se calla: se avisa que
  // solo entendemos texto o notas de voz, para que la conversación no "se pierda".
  if (!msg.body && msg.isUnsupported) {
    const claimUn = await claimWAIncoming({ phone: msg.phone, body: '[no-texto]', msgId: msg.msgId })
      .catch(() => ({ id: null, claimed: false }));
    if (!claimUn.claimed) return 'busy-or-done';
    // Si manda varios stickers/videos/fotos seguidos, el mismo aviso una y otra
    // vez se siente como el bot "enloquecido" — se manda una vez y se calla.
    const puedeAvisar = await shouldSendUnsupportedAck(msg.phone);
    if (!puedeAvisar) {
      if (claimUn.id) await updateWAIncomingReply(claimUn.id, '[no-texto-silenciado]').catch(() => {});
      return 'unsupported-silenced';
    }
    const friendly = 'Por aquí solo puedo leer texto o notas de voz 🙂 ¿me escribes lo que necesitas?';
    try {
      await sendBot(msg, friendly);
      if (claimUn.id) await updateWAIncomingReply(claimUn.id, friendly).catch(() => {});
      return 'sent-fallback-unsupported';
    } catch (e) {
      console.error('[webhook/wa] Fallback no-texto error:', e.message);
      if (claimUn.id) await resetWAReply(claimUn.id).catch(() => {});
      return 'send-failed';
    }
  }

  if (!msg.body) return 'ignored';

  // CLAIM ATÓMICO: solo UN proceso responde cada mensaje. Si otro poll/cron ya lo
  // tiene (o ya respondió), salimos sin reenviar. Elimina respuestas duplicadas.
  const claim = await claimWAIncoming({ phone: msg.phone, body: msg.body, msgId: msg.msgId })
    .catch(() => ({ id: null, claimed: false }));
  if (!claim.claimed) return 'busy-or-done';
  const savedId = claim.id;

  // Comportamiento humano: mostrar "escribiendo…" mientras procesa
  sendTyping(msg.chatId || msg.phone, true).catch(() => {});

  // Verificar si es número autorizado
  const authorized = await getWAAuthorizedByPhone(msg.phone).catch(() => null);

  let replyText = null;
  let replyPdfData = null;
  let replyReportRequest = null;
  let replyDocuments = [];

  if (authorized) {
    // ── Menu de funciones: directo, sin pasar por la IA ───────────────────────
    // "menu", "ayuda", "comandos", "que puedes hacer" → manual completo.
    const secretCmd = (process.env.WA_SECRET_COMMAND || '.jp').toLowerCase();
    const bodyNorm  = String(msg.body).trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^[¿¡\s]+/, '');
    const esMenu    = bodyNorm === secretCmd
      || /^(menu|ayuda|help|comandos|funciones|opciones)[?!.]*$/.test(bodyNorm)
      || /^(que puedes hacer|que sabes hacer|que puedo pedirte|que haces)[?!.]*$/.test(bodyNorm);
    if (esMenu) {
      sendTyping(msg.chatId || msg.phone, false).catch(() => {});
      const manual = buildCapabilitiesManual(authorized);
      try {
        await sendBot(msg, manual);
        if (savedId) await updateWAIncomingReply(savedId, manual).catch(() => {});
      } catch (e) { console.error('[webhook/wa] manual:', e.message); }
      return 'manual';
    }

    // ── Catálogos: edición remota vía WhatsApp ────────────────────────────────
    const hasPermCatalog = Array.isArray(authorized?.permissions)
      ? (authorized.permissions.includes('*') || authorized.permissions.includes('catalogo_write'))
      : false;
    console.log('[webhook/catalog] phone:', msg.phone, 'hasPerm:', hasPermCatalog, 'perms:', JSON.stringify(authorized?.permissions));
    if (hasPermCatalog) {
      try {
        const catalogResult = await handleCatalogCommand(msg.phone, msg.body);
        console.log('[webhook/catalog] result:', catalogResult?.action, !!catalogResult?.message);
        if (catalogResult?.message) {
          replyText = catalogResult.message;
        }
      } catch (e) {
        console.error('[webhook/catalog] ERROR:', e.message, e.stack);
      }
    }

    // ── Asistente IA (cerebro) para números autorizados ──────────────────────
    // Solo corre si catálogos no manejaron el mensaje
    if (!replyText) try {
      let result = null;
      // Alcance de candidatos (RH vinculado → solo los suyos, igual que el panel).
      // Fail-closed: si truena, sin acceso a candidatos de otros.
      let rhScope = null;
      try { rhScope = await getWARhScope(authorized.id, authorized.permissions); }
      catch (e) { console.error('[webhook/wa] getWARhScope:', e.message); rhScope = [-1]; }

      // 1. Asistente IA — entiende lenguaje natural y consulta datos reales
      try {
        result = await ejecutarAsistente(msg.body, authorized.permissions, msg.phone, { rhScope });
      } catch (e) { console.error('[webhook/wa] Asistente IA:', e.message); }

      // 2. Fallback: motor de comandos rígidos si la IA no responde
      if (!result) {
        result = await ejecutarComando(msg.body, authorized.permissions, { rhScope });
      }

      if (result && typeof result === 'object') {
        replyText          = result.text          || null;
        replyPdfData       = result.pdfData       || null;
        replyReportRequest = result.reportRequest || null;
        replyDocuments     = Array.isArray(result.documents) ? result.documents : [];
      } else {
        replyText = String(result || '');
      }
    } catch (e) {
      console.error('[webhook/wa] Comando error:', e.message);
      replyText = 'Error al procesar el comando. Intenta de nuevo.';
    }
  } else {
    // ── BotGO (chatbot de clientes) ──────────────────────────────────────────
    // Pausa global: si esta activada, el bot NO responde a numeros del publico
    // (no autorizados). El mensaje igual queda registrado para verlo en el panel.
    // FAIL-SAFE: si getConfig truena (blip de Turso/red), default a PAUSADO — un
    // fallo silencioso NUNCA debe traducirse en "mandar de mas" cuando el admin
    // explicitamente apago la automatizacion.
    let pausado;
    try { pausado = await getConfig('bot_general_paused'); }
    catch (e) { console.error('[webhook/wa] getConfig(bot_general_paused) fallo — fail-safe a pausado:', e.message); pausado = '1'; }
    let pausadoPorNumero;
    try { pausadoPorNumero = await isBotPausedFor(msg); }
    catch (e) { console.error('[webhook/wa] isBotPausedFor fallo — fail-safe a pausado:', e.message); pausadoPorNumero = true; }
    if (pausado === '1' || pausado === 1 || pausado === true) {
      console.log('[webhook/wa] Automatizacion pausada — no se responde a', msg.phone);
    } else if (pausadoPorNumero) {
      console.log('[webhook/wa] Numero en pausa (humano atendiendo o loop detectado) — no se responde a', msg.phone);
    } else if (await humanRepliedRecently(msg.phone, msg.chatId).catch(() => false)) {
      // El admin ya escribió a mano en este chat (ej. desde el dashboard de WAHooks,
      // no desde su celular) — no llegó el webhook "fromMe" pero el mensaje SÍ está
      // en el historial del chat. Nos callamos y dejamos la pausa activa 1 hora.
      console.log('[webhook/wa] Humano ya respondió manual en el chat — pausando', msg.phone);
      await pauseBotFor(msg);
    } else {
      // Anti-loop: si le respondimos demasiadas veces seguidas a este numero en
      // poco tiempo, probablemente del otro lado tambien hay un bot auto-respondiendo
      // (ping-pong infinito). Nos detenemos y pausamos el numero para revision manual.
      const recientes = await countRecentBotReplies(msg.phone, FLOOD_WINDOW_MIN).catch(() => 0);
      if (recientes >= FLOOD_MAX_REPLIES) {
        console.log('[webhook/wa] Posible loop bot-contra-bot con', msg.phone, `(${recientes} respuestas en ${FLOOD_WINDOW_MIN} min) — pausando`);
        await pauseBotFor(msg.phone);
        logSystemEvent({
          level: 'warn', category: 'whatsapp', source: 'webhook/flood',
          message: `Posible loop de bot con ${msg.phone}: ${recientes} auto-respuestas en ${FLOOD_WINDOW_MIN} min. Se pausó el número.`,
        }).catch(() => {});
      } else {
        try {
          // Reconstruye el historial real de la conversación (WhatsApp solo manda el
          // último mensaje por request) para que el bot NO pierda el flujo de
          // reclutamiento ni el contexto de producto entre un mensaje y el siguiente.
          const historial = await getRecentWAHistory(msg.phone, 12).catch(() => []);
          const chatRes = await fetch(`${origin}/api/chat`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messages:  [...historial, { role: 'user', content: msg.body }],
              sessionId: `wa_${msg.phone}`,
              lang:      'es',
            }),
          });
          if (chatRes.ok) {
            const d   = await chatRes.json();
            // Limpiar tags de acción del chat antes de enviar por WhatsApp
            replyText = (d.reply || '').replace(/\[ACCION:[^\]]+\]/g, '').trim();
          }
        } catch (e) { console.error('[webhook/wa] Chat error:', e.message); }
      }
    }
  }

  // Detener "escribiendo…" antes de enviar la respuesta
  sendTyping(msg.chatId || msg.phone, false).catch(() => {});

  // Enviar respuesta de texto.
  // CLAVE: enviar PRIMERO y marcar en DB SOLO si el envío tuvo éxito. Si falla,
  // bot_reply queda vacío y el siguiente poll lo reintenta (no se pierde la respuesta).
  // No enviar mensajes vacíos / solo espacios (causaba "mensajes en blanco").
  if (replyText && !String(replyText).trim()) replyText = null;

  let sendStatus = 'no-reply';
  if (replyText) {
    try {
      await sendBot(msg, replyText);
      sendStatus = 'sent';
      if (savedId) await updateWAIncomingReply(savedId, replyText).catch(() => {});
    } catch (e) {
      console.error('[webhook/wa] Send error:', e.message);
      sendStatus = `send-failed: ${e.message}`;
      logSystemEvent({ level: 'error', category: 'whatsapp', source: 'webhook/send', message: `Fallo al enviar respuesta WhatsApp: ${e.message}` }).catch(() => {});
      // Liberar el claim para reintentar en el siguiente poll.
      if (savedId) await resetWAReply(savedId).catch(() => {});
    }
  } else {
    // No se generó respuesta de texto y no hay reporte/PDF → liberar el claim.
    if (savedId && !replyReportRequest && !replyPdfData && !replyDocuments.length) await resetWAReply(savedId).catch(() => {});
  }

  // ── Reporte ejecutivo COMPLETO (mismo PDF del panel) ────────────────────────
  // Se genera vía /api/reports/send-now (mismo HTML del dashboard, render Chromium)
  // y se ENVÍA EL PDF COMO ARCHIVO directo por WhatsApp (base64). SIN Cloudinary.
  if (replyReportRequest && authorized) {
    try {
      const secret   = process.env.CRON_SECRET_EXTERNAL || import.meta.env?.CRON_SECRET_EXTERNAL || '';

      // send-now genera el PDF y lo manda como documento (base64) a este número.
      // OJO: send-now.js arma el chatId a mano (solo dígitos + "@s.whatsapp.net"),
      // NO es @lid-safe como toWhatsAppJid — aquí SÍ debe ir msg.phone (el número
      // real), nunca el chatId/@lid, o el envío se rompe.
      const r = await fetch(`${origin}/api/reports/send-now`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'x-cron-secret': secret },
        body:    JSON.stringify({ ...replyReportRequest, phones: [msg.phone || msg.chatId] }),
      });
      const d = await r.json();
      const enviado = d.ok && Array.isArray(d.results) && d.results.some(x => x.ok);
      if (!enviado) {
        throw new Error(d.error || d.results?.find(x => !x.ok)?.error || 'no se pudo enviar el PDF');
      }
    } catch (e) {
      console.error('[webhook/wa] Reporte error:', e.message);
      logSystemEvent({ level: 'error', category: 'reportes', source: 'webhook/reporte', message: `Fallo al generar/enviar reporte PDF: ${e.message}` }).catch(() => {});
      await sendBot(msg, `No pude generar el PDF.\nDetalle: ${e.message}`).catch(() => {});
    }
  }

  // Fallback simple (comando rígido sin IA): genera PDF compacto con pdf-lib y lo
  // manda directo por WhatsApp (base64). SIN Cloudinary. Si falla → reporte como texto.
  else if (replyPdfData && authorized) {
    try {
      const logoBase64 = getLogoBase64();
      const { buffer, filename } = await generateReportPDF(replyPdfData, logoBase64);
      let docOk = false;
      for (let i = 0; i < 3 && !docOk; i++) {
        try { await sendWAPDF(msg.chatId || msg.phone, buffer, filename); docOk = true; }
        catch (e) { console.error(`[webhook/wa] sendWAPDF(pdfData) intento ${i + 1}:`, e.message); }
      }
      if (!docOk) await sendBot(msg, 'No pude enviar el PDF. Pídemelo de nuevo, por favor.');
    } catch (e) {
      console.error('[webhook/wa] PDF error:', e.message, '— enviando reporte como texto');
      try {
        const p = replyPdfData;
        const lines = [
          `*${p.titulo || 'Reporte'}*`,
          p.periodo ? `_${p.periodo}_` : null,
          '',
          ...(p.stats || []).map(s => `- ${s.label}: *${s.value}*`),
        ];
        if (p.extra)  lines.push('', p.extra);
        if (p.extra2) lines.push('', p.extra2);
        await sendBot(msg, lines.filter(l => l !== null).join('\n'));
      } catch (e2) { console.error('[webhook/wa] Fallback texto error:', e2.message); }
    }
  }

  // ── Adjuntos del asistente (CVs / PDF lista de candidatos) ──────────────────
  // Solo si el texto salió OK: si falló, el poll reintenta todo y se duplicarían.
  if (replyDocuments.length && authorized && sendStatus === 'sent') {
    const to = msg.chatId || msg.phone;
    const EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
      'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx' };
    let ok = 0, fail = 0, pendientes = [];
    for (let i = 0; i < replyDocuments.length; i++) {
      const d = replyDocuments[i];
      // Sin tiempo suficiente para otro archivo → avisar en vez de cortarse a medias.
      if (Date.now() > deadline - 6000) { pendientes = replyDocuments.slice(i); break; }
      try {
        if (d.buffer) {
          await sendWADocumentRaw(to, d.buffer, d.filename, d.mimetype || 'application/pdf');
        } else if (d.cvId != null) {
          const cv = await getCandidateCV(d.cvId);
          if (!cv?.cv_base64) throw new Error('CV vacío');
          const tipo = String(cv.cv_tipo || '').toLowerCase() || 'application/pdf';
          const ext  = (cv.cv_nombre || '').match(/\.[a-z0-9]{2,5}$/i)?.[0]?.toLowerCase() || EXT[tipo] || '.pdf';
          const safe = String(d.nombre || 'Candidato').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 40);
          await sendWADocumentRaw(to, Buffer.from(cv.cv_base64, 'base64'), `CV_${safe}${ext}`, tipo);
        }
        ok++;
      } catch (e) {
        fail++;
        console.error(`[webhook/wa] adjunto ${i + 1}/${replyDocuments.length}:`, e.message);
      }
      // pausa humana entre archivos (anti-baneo)
      if (i < replyDocuments.length - 1) await new Promise(r => setTimeout(r, 800 + Math.floor(Math.random() * 700)));
    }
    if (pendientes.length) {
      const nombres = pendientes.filter(d => d.nombre).map(d => d.nombre);
      await sendBot(msg, `Envié ${ok} de ${replyDocuments.length} archivos (límite de tiempo).` +
        (nombres.length ? `\nFaltaron: ${nombres.join(', ')}.\nPídeme "el CV de [nombre]" para cada uno.` : '\nPídemelo de nuevo.')).catch(() => {});
    } else if (fail) {
      await sendBot(msg, `Envié ${ok} de ${replyDocuments.length} archivos. ${fail} fallaron; pídemelos de nuevo.`).catch(() => {});
    }
  }

  return sendStatus;
}

// ── Manual de capacidades (comando secreto) ───────────────────────────────────
function buildCapabilitiesManual(authorized) {
  const perms = authorized?.permissions || [];
  const has = (p) => perms.includes('*') || perms.includes(p);
  const L = [];
  L.push('*BotGO — Asistente de Grupo Ortiz*');
  L.push(`Hola ${authorized?.name || ''}. Esto es lo que puedo hacer por ti:`);
  L.push('');

  L.push('*CONSULTAS (escríbeme natural)*');
  if (has('reports')) {
    L.push('- *Métricas:* "cómo va todo", "estadísticas de hoy", "panorama del mes"');
    L.push('- *Comparar:* "compara mayo con abril"');
    L.push('- *PDFs:* "qué pdf se envió más", "ranking de catálogos del mes"');
  }
  if (has('distribuidores')) L.push('- *Distribuidores:* "distribuidores de mayo", "últimos contactos"');
  if (has('candidates'))     L.push('- *Reclutamiento:* "candidatos de hoy", "qué vacante tiene más postulaciones"');
  if (has('candidates'))     L.push('- *Lista por vacante:* "dame todos los candidatos de ayudante general"');
  if (has('candidates'))     L.push('- *CVs:* "mándame los CV de operador de esta semana" (máx 10 por envío)');
  if (has('candidates'))     L.push('- *PDF de candidatos:* "hazme un PDF con los candidatos de almacenista del mes"');
  if (has('candidates'))     L.push('- *Mercado laboral:* "busca en el mercado gerente de planta" — sueldos, vacantes similares y dónde hay candidatos');
  if (has('vacantes'))       L.push('- *Vacantes:* "qué vacantes hay abiertas"');
  if (has('messages'))       L.push('- *Consultas web:* "últimos mensajes de clientes"');

  if (has('catalogo_write') || has('*')) {
    L.push('');
    L.push('*CATÁLOGOS DIGITALES*');
    L.push('- "editar rafia, cambiar descripcion"');
    L.push('- "modificar cuerda titulo"');
    L.push('- Catálogos: rafia, cuerda, arpilla, bolsa, saco, stretch, flexible, esquinero, naturizable, acolchado');
    L.push('- _Muestra valor actual → pide nuevo texto → confirma antes de guardar_');
  }

  if (has('vacantes_write') || has('candidates_write') || has('distribuidores_write')) {
    L.push('');
    L.push('*ACCIONES (modifican la pagina)*');
    if (has('vacantes_write')) {
      L.push('- *Vacantes:* "crea una vacante de operador", "publica la vacante X", "cierra la vacante X", "borra la vacante X"');
      L.push('- *Beneficios:* "cambia los beneficios de vacantes"');
      L.push('- *Push:* "avisa a todos que hay vacante nueva" (notificacion masiva)');
    }
    if (has('candidates_write'))     L.push('- *Candidatos:* "marca a Juan como contactado"');
    if (has('distribuidores_write')) L.push('- *Distribuidores:* "marca a David como revisado"');
    L.push('_Publicar, borrar y push piden tu confirmacion._');
  }

  L.push('');
  L.push('*REPORTES PDF (te llega el archivo)*');
  L.push('- "mándame el reporte resumen de mayo en pdf"');
  L.push('- "el comparativo de marzo a abril en pdf"');
  L.push('- Por mes, rango de fechas o todo el año al día de hoy');

  L.push('');
  L.push('*MONITOREO — ANALYTIC BOT JP (solo lectura)*');
  L.push('- "análisis del día" — revisa Web, Seguridad, Backend y Datos');
  L.push('- "revisa todas las páginas" — busca rutas o recursos rotos');
  L.push('- "¿cómo está el sistema?" — errores y eventos de seguridad');
  L.push('- "analiza la velocidad" — PageSpeed de Google: rendimiento, SEO y qué mejorar');
  L.push('- Te aviso solo si algo se rompe o hay riesgo de seguridad');

  L.push('');
  L.push('*OTROS*');
  L.push('- Entiendo *notas de voz* (las transcribo y respondo)');
  L.push('- Pregúntame "¿qué es GO?" para info de la empresa');
  L.push(`- Escribe *menu* o *${(process.env.WA_SECRET_COMMAND || '.jp')}* para ver este menú`);

  L.push('');
  L.push('_Solo números autorizados acceden a datos internos._');
  L.push('_Sistema desarrollado por Juan Pablo Corona Corona._');
  return L.join('\n');
}

// ── Parsear distintos formatos de webhook ─────────────────────────────────────
export function parseIncoming(body) {
  const evt = body?.event || body?.eventType || '';
  // "message.any" (WAHA) es el UNICO evento que trae los mensajes que TU mandas a
  // mano (fromMe). "message" solo trae los entrantes. SEND_MESSAGE = envio por API (bot).
  const isApiSend = evt === 'SEND_MESSAGE' || evt === 'send.message';

  // WAGA normalizado: { event:'message', payload:{ key:{remoteJid,fromMe}, message:{conversation} } }
  // Formato Evolution API reescrito por WAGO events.controller
  const MSG_EVENTS = ['message', 'message.any', 'message.received', 'MESSAGES_UPSERT', 'messages.upsert', 'SEND_MESSAGE', 'send.message'];
  if (MSG_EVENTS.includes(evt) && body?.payload) {
    const p = body.payload;

    // Evolution API via WAGO (rewritten payload): payload.key.remoteJid, payload.message.conversation
    // Nota: verificado contra el codigo fuente real de WAHA (que es lo que WAHooks
    // hospeda — wahooks.com, confirmado "Usage based hosted WAHA" en su repo) que
    // los webhooks de "message" NUNCA traen `key.remoteJid` — ese shape es de
    // Baileys/Evolution crudo, de un proveedor anterior. Esta rama casi seguro no
    // se activa con el proveedor actual; se deja como fallback defensivo simple.
    if (p?.key?.remoteJid) {
      const fromMe = !!p.key.fromMe || isApiSend;
      const text   = p.message?.conversation
                  || p.message?.extendedTextMessage?.text
                  || p.body || p.text || '';
      if (!text) {
        // Sticker, reacción, imagen/video/ubicación/contacto/encuesta sin texto, etc.
        // Antes esto se descartaba en silencio (return null) — el usuario lo vivía
        // como "el bot se perdió". Si SÍ hay un mensaje reconocible (solo no es texto),
        // se deja pasar marcado isUnsupported para que el bot avise en vez de callar.
        if (!p.message || !Object.keys(p.message).length) return null;
        // Nota: antes se descartaba aqui mismo si fromMe (return null). Ahora se deja
        // pasar con fromMe:true para que el caller pueda detectar que un humano
        // respondio manualmente y pausar el bot para este numero.
        return { phone: cleanPhone(p.key.remoteJid), body: '', fromMe, isApiSend, source: p.source || '', msgId: p.key.id || '', timestamp: p.messageTimestamp || 0, isUnsupported: true };
      }
      return { phone: cleanPhone(p.key.remoteJid), body: String(text), fromMe, isApiSend, source: p.source || '', msgId: p.key.id || '', timestamp: p.messageTimestamp || 0 };
    }

    // WAHA formato original (payload.from, payload.body, payload.media{url,filename,mimetype})
    // — ESTE es el shape real que WAHooks/WAHA entrega para un evento "message"
    // (confirmado contra gateway/WAHA-SHAPES.md del repo de WAHooks: campo plano
    // `from`/`body`/`hasMedia`/`media`, sin "type" — por eso la detección de
    // audio/documento se basa en el mimetype, no en un campo `type` que no existe).
    const text = p.body || p.text || '';
    const mime = p.media?.mimetype || p._data?.message?.audioMessage?.mimetype || p._data?.message?.documentMessage?.mimetype || '';
    const isAudio = (String(p.type || '').match(/audio|ptt|voice/i) || /audio/i.test(mime)) && !p.fromMe;
    // Documento, o foto/imagen que bien puede ser una foto del CV (se excluye webp: es el formato de los stickers).
    const isDoc   = (String(p.type || '').match(/document/i) || /application|pdf|msword|officedocument/i.test(mime) || /^image\/(jpe?g|png)/i.test(mime)) && !p.fromMe;
    const mediaUrl = p.media?.url || p._data?.message?.documentMessage?.url || p._data?.message?.audioMessage?.url || '';
    // docCaption = texto/caption del mensaje (sigue siendo la conversación con el bot).
    // mediaFileName = nombre REAL del archivo (WAHA lo entrega en media.filename) —
    // separado del caption para no pisar la respuesta del usuario con el nombre del PDF.
    const docCaption    = String(p._data?.message?.documentMessage?.caption || p._data?.message?.imageMessage?.caption || text || '');
    const mediaFileName = p.media?.filename || '';
    // WhatsApp NOWEB usa @lid (Linked ID) en vez del número real.
    // El número telefónico real viene en _data.key.remoteJidAlt.
    // En mensajes propios (fromMe) WAHA pone TU numero en `from` y el del cliente
    // en `to` — antes se pausaba tu propio numero y el cliente seguia con bot.
    const fromRaw = (p.fromMe ? (p.to || p._data?.key?.remoteJid) : p.from) || p.from || '';
    const realJid = p._data?.key?.remoteJidAlt || '';
    // phone = número real para identificar admins; chatId = @lid para responder
    const phone = cleanPhone(realJid || fromRaw);
    if (!text && !isAudio && !isDoc) {
      // Sticker/reacción/imagen sin caption/etc. — igual que arriba, no se calla si
      // hay algo reconocible del mensaje (tipo, media o payload crudo).
      if (!p.type && !p.media && !p._data?.message) return null;
      return { phone, chatId: fromRaw || realJid, body: '', fromMe: !!p.fromMe, isApiSend, source: p.source || '', msgId: p.id || '', timestamp: p.timestamp || 0, isUnsupported: true };
    }
    return {
      phone,
      chatId: fromRaw || realJid,     // responder al @lid original
      body: String(isDoc ? docCaption : text), fromMe: !!p.fromMe, isApiSend, source: p.source || '', msgId: p.id || '', timestamp: p.timestamp || 0,
      isAudio: !!isAudio, isDocument: !!isDoc, mediaUrl, mediaMime: mime, docCaption, mediaFileName,
    };
  }

  // Genérico / WAGO directo
  const from = body?.from || body?.sender || body?.message?.from;
  const text = body?.body || body?.text || body?.message?.body || body?.message?.text || '';
  const isDoc = (body?.message?.documentMessage || body?.document) && !body?.fromMe;
  const mediaUrl = body?.message?.documentMessage?.url || body?.media?.url || '';
  const docCaption = body?.message?.documentMessage?.caption || '';
  if (!from) return null;
  if (!text && !isDoc) {
    if (!body?.message) return null;
    return { phone: cleanPhone(String(from)), body: '', fromMe: !!(body?.fromMe || body?.message?.fromMe), msgId: body?.id || '', timestamp: body?.timestamp || 0, isUnsupported: true };
  }
  return { phone: cleanPhone(String(from)), body: String(isDoc ? docCaption || text : text), fromMe: !!(body?.fromMe || body?.message?.fromMe), msgId: body?.id || '', timestamp: body?.timestamp || 0,
    isDocument: !!isDoc, mediaUrl, mediaMime: body?.message?.documentMessage?.mimetype || '', docCaption };
}

export function cleanPhone(raw) {
  return raw.replace('@s.whatsapp.net', '').replace('@c.us', '').replace(/\D/g, '');
}
