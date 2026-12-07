/*!
 * GO2026 — Sitio Web Oficial de Grupo Ortiz
 * Copyright (c) 2026 JUAN PABLO CORONA CORONA — Desarrollador Web.
 * Todos los derechos reservados. Licencia propietaria (ver LICENSE).
 */
// src/pages/api/admin/ai-status.js
// Estado de las plataformas de IA (OpenAI, Anthropic): ok / sin credito /
// key invalida / limite / caida. Hace una llamada minima (1 token) a cada una,
// porque listar modelos NO detecta falta de credito. Cache 5 min por instancia
// para no gastar en cada carga del panel; ?force=1 la salta. Solo admin.
import { verifyAdminToken } from '../../../lib/verifyAdminToken.ts';

export const prerender = false;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const CACHE_MS = 5 * 60 * 1000;
let cache = null; // { ts, data }

// Que funciones del sitio dependen de cada plataforma
const AFECTA = {
  openai: [
    { f: 'Bot web (BotGO)',               respaldo: 'Anthropic, luego flujo guiado sin IA' },
    { f: 'Bot de WhatsApp',               respaldo: null },
    { f: 'Voz del bot (audio)',           respaldo: 'Google TTS' },
    { f: 'Llamadas IA en vivo',           respaldo: null },
    { f: 'Transcripcion de audios WhatsApp', respaldo: null },
    { f: 'Analisis de CV',                respaldo: null },
    { f: 'Vacantes con IA',               respaldo: null },
    { f: 'Traducciones del admin',        respaldo: null },
    { f: 'Descripciones de biblioteca',   respaldo: null },
    { f: 'Reporte de reclutamiento IA',   respaldo: null },
  ],
  anthropic: [
    { f: 'Respaldo del bot web',          respaldo: 'Flujo guiado sin IA' },
    { f: 'Diagnostico de salud / alertas', respaldo: 'OpenAI' },
    { f: 'Scout RH (mercado laboral)',    respaldo: null },
    { f: 'Traduccion sync catalogo WhatsApp', respaldo: null },
  ],
};

function clasificar(status, text) {
  const t = String(text || '').toLowerCase();
  if (/credit|quota|billing|insufficient|balance/.test(t)) return { estado: 'sin_credito', mensaje: 'Sin creditos — recargar saldo' };
  if (status === 401 || status === 403 || /invalid.*(api|x-api)?.*key|authentication|unauthorized/.test(t)) return { estado: 'key_invalida', mensaje: 'API key invalida o revocada' };
  if (status === 429) return { estado: 'limite', mensaje: 'Limite de uso alcanzado (rate limit)' };
  if (status >= 500 || status === 529) return { estado: 'caida', mensaje: `Servicio con fallas (HTTP ${status})` };
  return { estado: 'error', mensaje: `Error HTTP ${status}` };
}

async function probar(nombre, fn) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fn(controller.signal);
    const ms = Date.now() - t0;
    if (res.ok) return { estado: 'ok', mensaje: 'Operando normal', ms };
    const body = await res.text().catch(() => '');
    return { ...clasificar(res.status, body), ms };
  } catch (e) {
    const ms = Date.now() - t0;
    if (e.name === 'AbortError') return { estado: 'caida', mensaje: 'Sin respuesta (timeout 12 s)', ms };
    return { estado: 'caida', mensaje: `Sin conexion: ${String(e.message).slice(0, 80)}`, ms };
  } finally {
    clearTimeout(timer);
  }
}

async function checkOpenAI() {
  const key = process.env.OPENAI_API_KEY || import.meta.env.OPENAI_API_KEY;
  if (!key) return { estado: 'sin_key', mensaje: 'OPENAI_API_KEY no configurada', ms: 0 };
  return probar('openai', (signal) => fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'gpt-4.1-mini', messages: [{ role: 'user', content: 'ok' }], max_tokens: 1 }),
  }));
}

async function checkAnthropic() {
  const key = process.env.ANTHROPIC_API_KEY || import.meta.env.ANTHROPIC_API_KEY;
  if (!key) return { estado: 'sin_key', mensaje: 'ANTHROPIC_API_KEY no configurada', ms: 0 };
  return probar('anthropic', (signal) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'ok' }], max_tokens: 1 }),
  }));
}

export async function GET({ request, url }) {
  const role = await verifyAdminToken(request).catch(() => null);
  if (!role || !role.canDownload) return json({ ok: false, error: 'No autorizado' }, 401);

  const force = url.searchParams.get('force') === '1';
  if (!force && cache && Date.now() - cache.ts < CACHE_MS) return json({ ok: true, cached: true, ...cache.data });

  const [openai, anthropic] = await Promise.all([checkOpenAI(), checkAnthropic()]);
  const data = {
    checkedAt: new Date().toISOString(),
    plataformas: [
      { id: 'openai',    nombre: 'OpenAI',    modelo: 'gpt-4.1-mini',     billing: 'https://platform.openai.com/settings/organization/billing', ...openai,    afecta: AFECTA.openai },
      { id: 'anthropic', nombre: 'Anthropic', modelo: 'claude-haiku-5-5', billing: 'https://console.anthropic.com/settings/billing',           ...anthropic, afecta: AFECTA.anthropic },
    ],
  };
  cache = { ts: Date.now(), data };
  return json({ ok: true, cached: false, ...data });
}
