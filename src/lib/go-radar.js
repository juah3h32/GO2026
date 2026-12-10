// src/lib/go-radar.js
// Integración con GO Radar (responsable: Damián Morales). Toda postulación que
// registra el bot se reenvía a Radar — con vacante_id si matchea una vacante
// publicada por Radar, o sin él si no hay vacante (Radar la guarda en SU
// propia lista de espera) — para que Radar le cree folio y, si aplica, clave
// de seguimiento, y maneje ahí el aviso de privacidad.
// Doc: API_Radar_Postulaciones_del_Bot_07_11_26 (2).md (v5, 2026-11-12)
//
// v5 — qué cambió respecto a v3: solo `nombre` es obligatorio. `vacante_id`
// ya puede faltar — si falta, está vacío, dice "todas", es de una vacante
// que Radar no conoce o ya cerrada, la persona YA NO SE RECHAZA: Radar la
// guarda en su "Lista de espera" (responde 201 con lista_espera:true,
// referencia que empieza con "LE-", clave:null, seguimiento_url:null — ahí
// no hay clave que mostrar ni link de seguimiento todavía). Por eso ahora
// SIEMPRE se manda la postulación, tenga o no vacante de Radar que matchee.
// Nuevo campo opcional `interes` (alias `puesto`): lo que la persona busca,
// útil para que reclutamiento la asigne luego desde la lista de espera.
//
// Config en .env: GO_RADAR_API_KEY (llave "gor_..." que entrega Damián desde
// Radar → Administración → Grupo Ortiz oficial → "Llaves para el bot de la
// página oficial"). Nunca exponerla en código de navegador.

const RADAR_BASE_URL = process.env.GO_RADAR_BASE_URL || import.meta.env?.GO_RADAR_BASE_URL || 'https://go-radar.com.mx';

// Una vacante es de Radar si trae link_externo — misma regla que ya usa la
// página de vacantes para redirigir al botón "Postular" (ver VacantesPage.jsx).
// Ya no decide si se manda o no a Radar (ahora TODO se manda) — solo decide
// si se incluye vacante_id en el envío.
export function esVacanteGoRadar(vacante) {
  return !!(vacante && vacante.link_externo);
}

const CODIGOS_AMIGABLES = {
  falta_nombre:           'Falta el nombre.',
  dato_demasiado_largo:   'Algún dato es demasiado largo.',
  solicitud_invalida:     'Identificador de solicitud inválido.',
  cv_rechazado:           'El archivo del CV no es válido (usa PDF, PNG o JPG de hasta 5 MB).',
  ya_postulado:           'Ya hay una postulación registrada con estos datos para esa vacante.',
  envio_demasiado_grande: 'El CV es demasiado pesado.',
  lista_espera_llena:     'La lista de espera de GO Radar está llena por ahora, inténtalo más tarde.',
};

// Busca, entre las vacantes activas, la que corresponde al "puesto" del
// candidato. Prioriza match EXACTO y, si no hay, el título más largo que
// contenga al puesto (ver historia en recruitment.js). Compartida por
// recruitment.js y el barrido de pendientes del cron radar-sync.
export function matchVacante(puesto, vacantesActivas) {
  if (!puesto || !vacantesActivas?.length) return null;
  const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const pLow = norm(puesto);
  if (!pLow) return null;
  const exacto = vacantesActivas.find(v => norm(v.titulo) === pLow);
  if (exacto) return exacto;
  let mejor = null, mejorLen = -1;
  for (const v of vacantesActivas) {
    const vLow = norm(v.titulo);
    if (!vLow) continue;
    if (vLow.includes(pLow) || pLow.includes(vLow)) {
      if (vLow.length > mejorLen) { mejor = v; mejorLen = vLow.length; }
    }
  }
  return mejor;
}

// Radar solo acepta PDF, PNG o JPG de hasta 5 MB. El tipo que declara el
// navegador/WhatsApp no es confiable (WhatsApp manda 'application/octet-stream',
// algunos navegadores mandan '' o 'image/jpg'), así que se decide por los
// bytes reales. DOC/DOCX u otro formato → null (no se adjunta: Radar rechaza
// la postulación COMPLETA si el archivo no es válido).
const RADAR_CV_MAX = 5 * 1024 * 1024;
export function detectarTipoCv(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return { mime: 'application/pdf', ext: 'pdf' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mime: 'image/jpeg', ext: 'jpg' };
  return null;
}

function nombreCvSeguro(nombre, ext) {
  const base = String(nombre || 'cv').replace(/[\\/]/g, '_').replace(/\.[a-z0-9]{1,5}$/i, '').slice(0, 80) || 'cv';
  return `${base}.${ext}`;
}

// Fallo que vale la pena reintentar más tarde (red caída, Radar 5xx o 429).
// Un 4xx de datos NO se reintenta: mandaría lo mismo y fallaría igual.
export function esFalloTransitorio(r) {
  if (!r || r.ok) return false;
  if (r.codigo === 'sin_configurar') return true;
  return r.status === 0 || r.status === 429 || r.status >= 500;
}

// Envía una postulación a Radar. Solo `nombre` es obligatorio — todo lo demás
// (vacante_id, interes, correo, teléfono, edad, estado, colonia, cv) se manda
// solo si el candidato lo dio; un campo opcional sin valor nunca se incluye.
// Sin vacanteId, Radar guarda a la persona en su lista de espera (no es error).
// Devuelve:
//   postulación normal → { ok:true, listaEspera:false, referencia, clave, repetida, seguimiento_url, preguntas_pendientes, mensaje, advertencias, sinCv }
//   lista de espera     → { ok:true, listaEspera:true,  referencia, clave:null, seguimiento_url:null, motivo, mensaje }
//   error                → { ok:false, status, codigo, mensaje }
export async function enviarPostulacionAGoRadar({
  vacanteId, nombre, puesto, edad, estado, colonia, telefono, correo,
  cvBuffer, cvNombre, cvTipo, solicitudId,
}) {
  const apiKey = process.env.GO_RADAR_API_KEY || import.meta.env?.GO_RADAR_API_KEY;
  if (!apiKey) {
    console.warn('[go-radar] GO_RADAR_API_KEY no configurada — postulación NO enviada a Radar.');
    return { ok: false, status: 0, codigo: 'sin_configurar', mensaje: 'GO Radar no está configurado todavía.' };
  }
  if (!nombre || !String(nombre).trim()) {
    return { ok: false, status: 0, codigo: 'falta_nombre', mensaje: CODIGOS_AMIGABLES.falta_nombre };
  }

  // CV: solo se adjunta si es PDF/PNG/JPG real y cabe en 5 MB.
  let cvOmitido = null; // null | 'formato' | 'tamano' | 'rechazado_radar'
  let cvInfo = null;
  if (cvBuffer && cvBuffer.length) {
    cvInfo = detectarTipoCv(cvBuffer);
    if (!cvInfo) cvOmitido = 'formato';
    else if (cvBuffer.length > RADAR_CV_MAX) { cvOmitido = 'tamano'; cvInfo = null; }
    if (cvOmitido) console.warn(`[go-radar] CV "${cvNombre || 's/n'}" (${cvTipo || 's/tipo'}, ${cvBuffer.length} B) no se adjunta: ${cvOmitido}.`);
  }

  const base = { vacanteId, nombre, puesto, edad, estado, colonia, telefono, correo, solicitudId };
  let r = await postPostulacion(apiKey, base, cvInfo ? { buf: cvBuffer, info: cvInfo, nombre: cvNombre } : null);

  // Radar rechaza la postulación ENTERA si no le gusta el archivo — antes la
  // persona se quedaba fuera de Radar por un CV raro. Se reintenta sin CV
  // para que al menos exista el folio; el CV queda en el panel del sitio.
  if (!r.ok && cvInfo && (r.codigo === 'cv_rechazado' || r.codigo === 'envio_demasiado_grande' || r.status === 413)) {
    console.warn(`[go-radar] Radar rechazó el CV (${r.codigo || r.status}) — reintentando sin CV.`);
    cvOmitido = 'rechazado_radar';
    r = await postPostulacion(apiKey, base, null);
  }
  if (r.ok) {
    r.sinCv = !cvInfo || cvOmitido === 'rechazado_radar'; r.cvOmitido = cvOmitido;
    const cvLog = r.sinCv
      ? `SIN CV${cvOmitido ? ` (${cvOmitido})` : ' (no se recibió archivo)'}`
      : `CON CV ${cvInfo.mime} ${(cvBuffer.length / 1024).toFixed(0)} KB`;
    console.log(`[go-radar] Enviado ${r.referencia || 's/ref'}${r.listaEspera ? ' (lista espera)' : ''} — ${cvLog}${r.advertencias?.length ? ` — advertencias: ${JSON.stringify(r.advertencias)}` : ''}`);
  }
  return r;
}

async function postPostulacion(apiKey, { vacanteId, nombre, puesto, edad, estado, colonia, telefono, correo, solicitudId }, cv) {
  const form = new FormData();
  form.set('nombre', String(nombre));
  if (vacanteId)   form.set('vacante_id', String(vacanteId));
  if (puesto)      form.set('interes', String(puesto));
  if (correo)      form.set('correo', String(correo));
  if (telefono)    form.set('telefono', String(telefono));
  if (edad)        form.set('edad', String(edad));
  if (estado)      form.set('estado', String(estado));
  if (colonia)     form.set('colonia', String(colonia));
  if (solicitudId) form.set('solicitud_id', String(solicitudId));
  if (cv) form.set('cv', new Blob([cv.buf], { type: cv.info.mime }), nombreCvSeguro(cv.nombre, cv.info.ext));

  try {
    const res  = await fetch(`${RADAR_BASE_URL}/api/integraciones/postulaciones`, {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: form,
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok) {
      const listaEspera = !!data.lista_espera;
      return {
        ok: true,
        listaEspera,
        referencia: data.referencia || null,
        clave: listaEspera ? null : (data.clave ?? null),
        repetida: !!data.repetida,
        motivo: data.motivo || null,
        seguimiento_url: listaEspera ? null : (data.seguimiento_url || `${RADAR_BASE_URL}/seguimiento`),
        preguntas_pendientes: data.preguntas_pendientes || 0,
        mensaje: data.mensaje || '',
        advertencias: data.advertencias || [],
      };
    }

    const codigo  = data?.detail?.codigo || (res.status === 401 ? 'llave_invalida' : '');
    const mensaje = data?.detail?.mensaje || CODIGOS_AMIGABLES[codigo] || `GO Radar respondió ${res.status}`;
    console.warn(`[go-radar] Postulación rechazada (${res.status} ${codigo || 's/c'}):`, mensaje);
    return { ok: false, status: res.status, codigo, mensaje };
  } catch (e) {
    console.error('[go-radar] Error de red enviando postulación:', e.message);
    return { ok: false, status: 0, codigo: 'error_red', mensaje: 'No se pudo contactar a GO Radar, inténtalo de nuevo.' };
  }
}
