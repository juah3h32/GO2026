// src/lib/wa-commands.js
// Motor de comandos para el bot privado de WhatsApp
import { readAllData, readRecruitmentLeads, readVacantes, readLeads, getWAIncoming } from './analytics-db.js';

// ── Permisos disponibles ──────────────────────────────────────────────────────
export const PERMISSIONS = {
  reports:      'Reportes y estadísticas',
  candidates:   'Candidatos y reclutamiento',
  mantenimiento:'Activar/desactivar mantenimiento de páginas',
  vacantes:     'Vacantes publicadas',
  distribuidores: 'Contactos distribuidores',
  messages:     'Historial de mensajes del bot',
  vacantes_write: 'Crear/publicar/cerrar vacantes, beneficios y push',
  candidates_write: 'Cambiar estatus de candidatos',
  distribuidores_write: 'Cambiar estatus de distribuidores',
};

// ── Meses en español → número ─────────────────────────────────────────────────
const MESES = {
  enero:1, ene:1, jan:1,
  febrero:2, feb:2,
  marzo:3, mar:3,
  abril:4, abr:4, apr:4,
  mayo:5, may:5,
  junio:6, jun:6,
  julio:7, jul:7,
  agosto:8, ago:8, aug:8,
  septiembre:9, sep:9, sept:9,
  octubre:10, oct:10,
  noviembre:11, nov:11,
  diciembre:12, dic:12, dec:12,
};

function parseMes(texto) {
  const norm = texto.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  for (const [nombre, num] of Object.entries(MESES)) {
    if (norm.includes(nombre)) return num;
  }
  // "11/2024" o "11"
  const m = norm.match(/\b(1[0-2]|[1-9])\b/);
  return m ? parseInt(m[1]) : null;
}

function parseAnio(texto) {
  const m = texto.match(/\b(202[0-9]|20[3-9][0-9])\b/);
  return m ? parseInt(m[1]) : new Date().getFullYear();
}

// ── Formatear números ─────────────────────────────────────────────────────────
function fmt(n) { return Number(n || 0).toLocaleString('es-MX'); }

// ── Nombre del mes ────────────────────────────────────────────────────────────
const NOMBRE_MES = ['','Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

// ── Resumen de un período de días ─────────────────────────────────────────────
function resumenPeriodo(daily, prefix) {
  const dias = Object.entries(daily).filter(([d]) => d.startsWith(prefix));
  const sum  = dias.reduce((a,[,v])=>({ sessions: a.sessions+v.sessions, messages: a.messages+v.messages, wa: a.wa+v.wa, pdf: a.pdf+v.pdf }), { sessions:0, messages:0, wa:0, pdf:0 });
  return { ...sum, dias: dias.length };
}

// ── Petición de candidatos por vacante (sin IA) ──────────────────────────────
// "manda los cv de ayudante general de la semana" / "pdf candidatos almacenista mes"
// "lista de candidatos de operador" → { cmd, puesto, periodo, mes, anio, nombre }
function parsePeticionCandidatos(t) {
  const esCV   = /\b(cv|cvs|curriculum|curriculums|curricula|curriculos?)\b/.test(t);
  const esPDF  = /\bpdf\b/.test(t) && /candidat|postulant/.test(t);
  const esLista = /(todos|lista|nombres).*(candidat|postulant)|(candidat|postulant)\w* (de|para|a) (la )?(vacante )?\w/.test(t);
  if (!esCV && !esPDF && !esLista) return null;
  // Preguntas de conteo ("cuántos cv llegaron hoy") no son pedidos de envío.
  if (/\bcuant[oa]s?\b/.test(t)) return null;
  const cmd = esCV ? 'enviar_cvs' : esPDF ? 'pdf_candidatos' : 'lista_candidatos';

  let periodo = null, mes, anio;
  if (/\bhoy\b/.test(t)) periodo = 'hoy';
  else if (/\bayer\b/.test(t)) periodo = 'ayer';
  else if (/semana|7 dias/.test(t)) periodo = 'semana';
  else if (/\b(todos|todas|historico|siempre)\b/.test(t) && !esLista) periodo = 'todos';
  else {
    for (const [n, num] of Object.entries(MESES)) {
      if (n.length >= 4 && new RegExp(`\\b${n}\\b`).test(t)) { periodo = 'mes'; mes = num; anio = parseAnio(t); break; }
    }
    if (!periodo && /\bmes\b/.test(t)) periodo = 'mes';
  }

  // "el cv de juan perez" → nombre
  const mNom = esCV && t.match(/\b(?:el )cv (?:de|del) ([a-zñ ]{3,60})$/);
  // Puesto: lo que sigue a "de/para/a la vacante", sin palabras de periodo/relleno
  let puesto = '';
  const mP = t.match(/(?:candidat\w*|postulant\w*|cvs?|curricul\w*|vacante)\s+(?:de la vacante |de |del |para |a la vacante |a )?(?:la vacante )?(.+)$/);
  if (mP) {
    puesto = mP[1]
      .replace(/\b(de|del|en|la|el|los|las|esta|este|ultim[oa]s?|mes|semana|hoy|ayer|todos|todas|historico|pdf|por favor|porfa|\d{4}|7 dias|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/g, ' ')
      .replace(/\s+/g, ' ').trim();
    if (/^(candidat|postulant|vacante|cv)/.test(puesto)) puesto = '';
  }
  // Lista sin vacante ("candidatos de hoy") → comando genérico de candidatos.
  if (cmd === 'lista_candidatos' && !puesto) return null;
  // "el cv de X": X puede ser persona o vacante → el handler prueba primero como nombre.
  return { cmd, puesto: puesto || null, periodo, mes, anio, nombreAlt: mNom ? mNom[1].trim() : null };
}

// ── Detectar intención del mensaje ────────────────────────────────────────────
function detectarComando(texto) {
  const t = texto.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

  if (/\bayuda\b|\bcomandos\b|\bhelp\b|que puedes|que puedo/.test(t)) return { cmd: 'ayuda' };

  // Estudio de mercado laboral — "busca en el mercado gerente de planta"
  const mMercado = t.match(/busca(?:r)?(?: en)?(?: el)? mercado (.+)/);
  if (mMercado) return { cmd: 'mercado', puesto: mMercado[1].trim() };

  // Candidatos por vacante: CVs / PDF / lista (antes de velocidad, ranking pdfs y "candidatos")
  const pc = parsePeticionCandidatos(t);
  if (pc) return pc;

  if (/velocidad|pagespeed|page speed|rendimiento|performance|lighthouse|\bseo\b/.test(t)) return { cmd: 'velocidad' };

  // Ranking de PDFs — patron estricto para no robar "resumen en pdf" (eso es reporte)
  if (/(que|cual).*pdf|pdf.*(mas|ranking)|ranking.*(pdf|catalogo)|catalogo.*mas/.test(t)) return { cmd: 'pdfs' };

  if (/candidato|reclutamiento|postulante|cv|solicitud/.test(t)) return { cmd: 'candidatos' };
  if (/vacante|empleo|puesto|trabajo|plaza/.test(t)) return { cmd: 'vacantes' };
  if (/distribuidor|lead|contacto|cliente/.test(t)) return { cmd: 'distribuidores' };
  if (/mensaje|chat|bot|conversacion/.test(t)) return { cmd: 'mensajes' };

  if (/hoy|dia de hoy|hoy como/.test(t)) return { cmd: 'hoy' };
  if (/esta semana|semana|7 dias/.test(t)) return { cmd: 'semana' };

  if (/reporte|informe|resumen|estadistica|como estuvo|como fue|como va|como vamos/.test(t)) {
    const mes  = parseMes(t);
    const anio = parseAnio(t);
    if (mes) return { cmd: 'reporte_mes', mes, anio };
    return { cmd: 'resumen' };
  }

  // Solo mencionar el mes
  const mes = parseMes(t);
  if (mes) return { cmd: 'reporte_mes', mes, anio: parseAnio(t) };

  return { cmd: 'desconocido' };
}

// ── Verificar si el número tiene permiso para el comando ─────────────────────
function tienePermiso(perms, cmd) {
  if (perms.includes('*')) return true;
  const MAP = {
    resumen:      'reports',
    hoy:          'reports',
    semana:       'reports',
    reporte_mes:  'reports',
    candidatos:   'candidates',
    vacantes:     'vacantes',
    distribuidores: 'distribuidores',
    mensajes:     'messages',
    pdfs:         'reports',
    mercado:      'candidates',
    enviar_cvs:   'candidates',
    pdf_candidatos: 'candidates',
    lista_candidatos: 'candidates',
    velocidad:    '*', // monitoreo — solo admins totales
    ayuda:        null, // siempre permitido
  };
  const needed = MAP[cmd];
  if (!needed) return true;
  return perms.includes(needed);
}

// ── Resultado: { text, pdfData? } ────────────────────────────────────────────
// pdfData = { titulo, stats, extra } → notify.js lo convierte en PDF

// ── Ejecutar comando y generar respuesta ──────────────────────────────────────
export async function ejecutarComando(texto, permsArray, opts = {}) {
  const perms = permsArray || [];
  const det = detectarComando(texto);
  const { cmd, mes, anio, puesto } = det;

  if (!tienePermiso(perms, cmd)) {
    return { text: `No tienes permiso para ese comando.\nEscribe *ayuda* para ver los disponibles.` };
  }

  if (cmd === 'ayuda') {
    const lineas = ['*BotGO — Comandos disponibles:*', ''];
    if (perms.includes('reports') || perms.includes('*')) {
      lineas.push('📊 *hoy* → estadísticas de hoy');
      lineas.push('📅 *semana* → últimos 7 días');
      lineas.push('📆 *noviembre* (cualquier mes) → reporte del mes + PDF');
      lineas.push('📋 *resumen* → totales históricos + PDF');
    }
    if (perms.includes('candidates') || perms.includes('*')) lineas.push('👥 *candidatos* → últimos postulantes');
    if (perms.includes('candidates') || perms.includes('*')) lineas.push('*candidatos de [vacante]* → lista de nombres');
    if (perms.includes('candidates') || perms.includes('*')) lineas.push('*cv [vacante] semana|mes|todos* → envía los CV (máx 10)');
    if (perms.includes('candidates') || perms.includes('*')) lineas.push('*pdf candidatos [vacante] semana|mes|todos* → PDF con la lista');
    if (perms.includes('candidates') || perms.includes('*')) lineas.push('*busca en el mercado [puesto]* → estudio de mercado laboral');
    if (perms.includes('vacantes') || perms.includes('*')) lineas.push('💼 *vacantes* → vacantes activas');
    if (perms.includes('distribuidores') || perms.includes('*')) lineas.push('🏢 *distribuidores* → últimos contactos');
    if (perms.includes('messages') || perms.includes('*')) lineas.push('💬 *mensajes* → últimas consultas del bot');
    if (perms.includes('*')) lineas.push('*velocidad* → PageSpeed del sitio (SEO y rendimiento)');
    return { text: lineas.join('\n') };
  }

  if (cmd === 'enviar_cvs' || cmd === 'pdf_candidatos' || cmd === 'lista_candidatos') {
    const { ejecutarToolDirecto } = await import('./wa-assistant.js');
    const args = { puesto: det.puesto || undefined, periodo: det.periodo || undefined, mes: det.mes, anio: det.anio };
    if (cmd === 'lista_candidatos') {
      if (!args.puesto) return { text: 'Dime la vacante. Ej: *candidatos de ayudante general*' };
      const { result: r } = await ejecutarToolDirecto('postulaciones_por_vacante', { ...args, limite: 100 }, perms, opts.rhScope);
      if (r.error) return { text: 'No tienes acceso a candidatos.' };
      if (r.ambiguo) return { text: `Varias vacantes coinciden:\n${r.opciones.map(o => `- ${o}`).join('\n')}\nEscribe el nombre completo.` };
      if (!r.postulaciones) return { text: `Sin candidatos para *${args.puesto}* (${r.periodo}).` };
      const L = [`*Candidatos de ${r.puesto}* (${r.periodo}): ${r.postulaciones}`, ''];
      r.candidatos.forEach((c, i) => L.push(`${i + 1}. *${c.nombre || '—'}* — ${c.fecha || ''}${c.tiene_cv ? ' · CV' : ''}`));
      if (r.postulaciones > r.candidatos.length) L.push('', `Mostrando ${r.candidatos.length}. Pide *pdf candidatos ${r.puesto} todos* para la lista completa.`);
      return { text: L.join('\n') };
    }
    // "el cv de X": probar primero como persona; si no existe, seguir como vacante.
    if (cmd === 'enviar_cvs' && det.nombreAlt) {
      const { result: rn, documents: dn } = await ejecutarToolDirecto('enviar_cvs', { nombre: det.nombreAlt, periodo: 'todos', confirmado: true }, perms, opts.rhScope);
      if (rn.error) return { text: 'No tienes acceso a candidatos.' };
      if (rn.ok) return { text: `Te envío el CV de *${rn.nombres[0]}*.`, documents: dn };
      if (rn.ambiguo) return { text: `Varias personas coinciden:\n${rn.opciones.map(o => `- ${o}`).join('\n')}\nEscribe el nombre completo.` };
      if (rn.con_cv === 0) return { text: `${det.nombreAlt} no tiene CV adjunto.` };
    }
    // Sin IA no hay conversación: si falta periodo, pedirlo en el mismo mensaje.
    if (!args.periodo && !args.nombre) {
      const q = cmd === 'enviar_cvs' ? 'cv' : 'pdf candidatos';
      return { text: `¿De qué periodo? Escribe por ejemplo:\n- *${q} ${args.puesto || '[vacante]'} semana*\n- *${q} ${args.puesto || '[vacante]'} mes*\n- *${q} ${args.puesto || '[vacante]'} todos*` };
    }
    // Sin IA no hay ida y vuelta para confirmar: el comando explícito ya es la confirmación (tope MAX_CVS igual aplica).
    const { result: r, documents } = await ejecutarToolDirecto(cmd, { ...args, confirmado: true }, perms, opts.rhScope);
    if (r.error) return { text: 'No tienes acceso a candidatos.' };
    if (r.ambiguo) return { text: `Varias coinciden:\n${r.opciones.map(o => `- ${o}`).join('\n')}\nEscribe el nombre completo.` };
    if (cmd === 'pdf_candidatos') {
      if (!r.ok) return { text: r.nota || 'No pude generar el PDF.' };
      return { text: `PDF de *${r.puesto}* (${r.periodo}): ${r.total} candidato(s). Te lo envío.`, documents };
    }
    if (!r.ok) {
      const sin = r.sin_cv?.length ? `\nSin CV: ${r.sin_cv.join(', ')}` : '';
      return { text: `${r.nota || 'No hay CVs para enviar.'}${sin}` };
    }
    const L = [`Te envío ${r.enviando} CV(s) de *${r.puesto}* (${r.periodo}):`, ''];
    r.nombres.forEach((n, i) => L.push(`${i + 1}. ${n}`));
    if (r.sin_cv?.length) L.push('', `Sin CV: ${r.sin_cv.join(', ')}`);
    return { text: L.join('\n'), documents };
  }

  if (cmd === 'mercado') {
    if (!puesto) return { text: 'Dime el puesto. Ej: *busca en el mercado gerente de planta*' };
    try {
      const { scoutVacante } = await import('./job-scout.js');
      const r = await scoutVacante(puesto);
      if (!r.ok) return { text: `SCOUT RH no pudo investigar.\nError: ${String(r.error).slice(0, 120)}` };
      return { text: r.text };
    } catch (e) {
      return { text: `SCOUT RH no disponible: ${String(e.message).slice(0, 120)}` };
    }
  }

  if (cmd === 'pdfs') {
    const { pdfsEnviadosPorProducto } = await import('./analytics-db.js');
    const ranking = await pdfsEnviadosPorProducto({ limit: 10 });
    if (!ranking.length) return { text: 'Sin envíos de PDF registrados.' };
    const total = ranking.reduce((s, x) => s + x.enviados, 0);
    const lineas = [`*PDFs más enviados* (histórico, total ${fmt(total)}):`, ''];
    ranking.forEach((x, i) => lineas.push(`${i + 1}. *${x.producto}* — ${fmt(x.enviados)}`));
    return { text: lineas.join('\n') };
  }

  if (cmd === 'velocidad') {
    try {
      const { runPagespeed, buildWAReport } = await import('./pagespeed.js');
      const { savePagespeedResult } = await import('./analytics-db.js');
      const siteUrl = process.env.PUBLIC_SITE_URL || import.meta.env?.PUBLIC_SITE_URL || 'https://grupo-ortiz.com';
      const mobile = await runPagespeed(siteUrl, 'mobile');
      await savePagespeedResult(mobile).catch(() => {});
      return { text: buildWAReport({ mobile, siteUrl }) };
    } catch (e) {
      return { text: `No pude analizar la velocidad ahora.\nError: ${String(e.message).slice(0, 120)}\nIntenta de nuevo en unos minutos.` };
    }
  }

  if (cmd === 'hoy') {
    const data  = await readAllData();
    const today = new Date().toISOString().split('T')[0];
    const d     = data.daily[today] || { sessions:0, messages:0, wa:0, pdf:0 };
    return {
      text: `*📊 Hoy — ${today}*\n\nSesiones: ${fmt(d.sessions)}\nMensajes: ${fmt(d.messages)}\nLeads WA: ${fmt(d.wa)}\nPDFs: ${fmt(d.pdf)}`,
    };
  }

  if (cmd === 'semana') {
    const data = await readAllData();
    const keys = Object.keys(data.daily).sort().slice(-7);
    const sum  = keys.reduce((a,k)=>{ const v=data.daily[k]||{}; return { sessions:a.sessions+(v.sessions||0), messages:a.messages+(v.messages||0), wa:a.wa+(v.wa||0), pdf:a.pdf+(v.pdf||0) }; },{ sessions:0, messages:0, wa:0, pdf:0 });
    return {
      text: `*📅 Últimos 7 días*\n\nSesiones: ${fmt(sum.sessions)}\nMensajes: ${fmt(sum.messages)}\nLeads WA: ${fmt(sum.wa)}\nPDFs: ${fmt(sum.pdf)}`,
    };
  }

  if (cmd === 'resumen') {
    const data    = await readAllData();
    const topProd = Object.entries(data.products).sort(([,a],[,b])=>b-a).slice(0,5).map(([n,c])=>`${n}: ${c}`).join('\n');
    const topKw   = Object.entries(data.keywords||{}).sort(([,a],[,b])=>b-a).slice(0,5).map(([n,c])=>`${n}: ${c}`).join('\n');
    return {
      text: `*📋 Resumen General BotGO*\n\nSesiones: ${fmt(data.totalSessions)}\nMensajes: ${fmt(data.totalMessages)}\nLeads WhatsApp: ${fmt(data.totalWhatsApp)}\nPDFs enviados: ${fmt(data.totalPDFs)}\n\n🏆 Productos top:\n${topProd || 'sin datos'}`,
      pdfData: {
        titulo: 'Resumen General',
        periodo: 'Histórico completo',
        stats: [
          { label: 'Sesiones totales', value: fmt(data.totalSessions) },
          { label: 'Mensajes totales', value: fmt(data.totalMessages) },
          { label: 'Leads WhatsApp',  value: fmt(data.totalWhatsApp) },
          { label: 'PDFs enviados',   value: fmt(data.totalPDFs) },
        ],
        extra: topProd ? `Productos top:\n${topProd}` : '',
        extra2: topKw  ? `Búsquedas top:\n${topKw}` : '',
      },
    };
  }

  if (cmd === 'reporte_mes') {
    const data   = await readAllData();
    const prefix = `${anio}-${String(mes).padStart(2,'0')}`;
    const { sessions, messages, wa, pdf, dias } = resumenPeriodo(data.daily, prefix);
    const nombre = NOMBRE_MES[mes];
    if (dias === 0) return { text: `No hay datos para ${nombre} ${anio}.` };
    const prom = Math.round(messages / dias);
    return {
      text: `*📆 ${nombre} ${anio}* (${dias} días con actividad)\n\nSesiones: ${fmt(sessions)}\nMensajes: ${fmt(messages)}\nLeads WA: ${fmt(wa)}\nPDFs: ${fmt(pdf)}\n\nPromedio: ${prom} msg/día`,
      pdfData: {
        titulo: `Reporte ${nombre} ${anio}`,
        periodo: `${nombre} ${anio} · ${dias} días con actividad`,
        stats: [
          { label: 'Sesiones',        value: fmt(sessions) },
          { label: 'Mensajes',        value: fmt(messages) },
          { label: 'Leads WhatsApp',  value: fmt(wa) },
          { label: 'PDFs enviados',   value: fmt(pdf) },
          { label: 'Promedio diario', value: `${prom} msg/día` },
        ],
        extra: '',
      },
    };
  }

  if (cmd === 'candidatos') {
    const leads     = await readRecruitmentLeads();
    const recientes = (leads || []).slice(0, 5);
    if (!recientes.length) return { text: 'Sin candidatos registrados.' };
    const lineas = ['*👥 Últimos candidatos:*', ''];
    for (const c of recientes) lineas.push(`• *${c.nombre || '—'}* → ${c.puesto || '—'} (${c.status || 'nuevo'})`);
    lineas.push(`\nTotal: ${leads.length}`);
    return { text: lineas.join('\n') };
  }

  if (cmd === 'vacantes') {
    const vac = await readVacantes(true);
    if (!vac.length) return { text: 'Sin vacantes activas.' };
    const lineas = ['*💼 Vacantes activas:*', ''];
    for (const v of vac) lineas.push(`• *${v.titulo}* — ${v.area || ''} ${v.ubicacion ? `(${v.ubicacion})` : ''}`);
    return { text: lineas.join('\n') };
  }

  if (cmd === 'distribuidores') {
    const leads     = await readLeads();
    const recientes = (leads || []).slice(0, 5);
    if (!recientes.length) return { text: 'Sin contactos de distribuidores.' };
    const lineas = ['*🏢 Últimos contactos:*', ''];
    for (const l of recientes) lineas.push(`• *${l.nombre || '—'}* — ${l.empresa || '—'} (${l.status || '—'})`);
    lineas.push(`\nTotal: ${leads.length}`);
    return { text: lineas.join('\n') };
  }

  if (cmd === 'mensajes') {
    const data      = await readAllData();
    const recientes = (data.lastMessages || []).slice(-5).reverse();
    if (!recientes.length) return { text: 'Sin mensajes recientes.' };
    const lineas = ['*💬 Últimas consultas:*', ''];
    for (const m of recientes) lineas.push(`• "${String(m.user||'').slice(0,60)}" _(${m.intent||''})_`);
    return { text: lineas.join('\n') };
  }

  return { text: `No entendí ese comando.\nEscribe *ayuda* para ver los disponibles.` };
}
