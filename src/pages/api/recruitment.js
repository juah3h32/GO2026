// src/pages/api/recruitment.js
import { notifyNewVacante, notifyCandidateEspera, notifyCandidateRadarSeguimiento } from '../../lib/notify.js';
import { verifyAdminToken } from '../../lib/verifyAdminToken.ts';
import {
  saveRecruitmentLead,
  readRecruitmentLeads,
  updateRecruitmentStatus,
  updateRecruitmentLead,
  deleteRecruitmentLead,
  resetRecruitmentLeads,
  addRecruiterNote,
  getRecruiterNotes,
  deleteRecruiterNote,
  readVacantes,
  markNotificadosVacante,
  saveSubscriber,
  getLeadOwner,
  getNoteCandidateOwner,
  getCandidateCV,
  getConfig,
  setConfig,
  saveRadarReferencia,
  claimRadarSend,
  releaseRadarSend,
  supersedeSessionLeads,
  attachCvToSessionLead,
  stageWACv,
  getLeadById,
  setLeadRadarEtapa,
  getVacanteById,
} from '../../lib/analytics-db.js';
import { esVacanteGoRadar, enviarPostulacionAGoRadar, matchVacante, esFalloTransitorio } from '../../lib/go-radar.js';
import { radarUpsertPostulante, radarSetEtapa, radarDeletePostulante, SITE_STATUS_TO_RADAR_ETAPA } from '../../lib/go-radar-v1.js';

// Auto-suscribe al candidato a novedades/promociones con los datos que ya dio
// en la conversación — evita pedirle de nuevo su correo con la subscribe-card.
function autoSuscribirCandidato(nombre, email) {
  if (!email) return;
  saveSubscriber({ nombre, email, source: 'reclutamiento' })
    .catch(e => console.warn('⚠️ auto-suscripción de candidato falló:', e.message));
}

export const prerender = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ════════════════════════════════════════════════════════════════
//  POST — maneja subida de CV (multipart) y acciones JSON
// ════════════════════════════════════════════════════════════════
export async function POST({ request }) {
  try {
    const contentType = request.headers.get('content-type') || '';

    // ── Multipart: CV upload suelto  O  save completo con CV ─────────────
    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      const action   = formData.get('action') || '';

      // ── save completo con CV adjunto (viene de handleConfirmarRegistro) ──
      if (action === 'save') {
        const file         = formData.get('cv');
        const nombre       = formData.get('nombre')       || '';
        const email        = formData.get('email')        || '';
        const telefono     = formData.get('telefono')     || '';
        const puesto       = formData.get('puesto')       || '';
        const edad         = formData.get('edad')         || '';
        const estado       = formData.get('estado')       || '';
        const colonia      = formData.get('colonia')      || '';
        const comentarios  = formData.get('comentarios')  || '';
        const sessionId    = formData.get('sessionId')    || '';
        const esListaEspera = formData.get('esListaEspera') === '1';
        const cvNombreForm = formData.get('cvNombre')     || '';

        let cvBase64 = '', cvNombre = cvNombreForm, cvTipo = '', cvBuffer = null;
        if (file && typeof file !== 'string' && file.size > 0) {
          const MAX_SIZE = 5 * 1024 * 1024;
          if (file.size <= MAX_SIZE) {
            cvBuffer = Buffer.from(await file.arrayBuffer());
            cvBase64 = cvBuffer.toString('base64');
            cvNombre = file.name || cvNombreForm;
            cvTipo   = file.type || '';
          }
        }

        console.log(`[recruitment] save multipart: ${nombre || 's/n'} → ${puesto || 's/puesto'} | CV: ${cvBuffer ? `${cvNombre} ${(cvBuffer.length/1024).toFixed(0)} KB ${cvTipo || 's/tipo'}` : (file && typeof file !== 'string' ? `descartado (${file.size} B)` : 'no vino archivo')}`);

        if (!nombre && !email && !telefono) {
          return json({ ok: false, error: 'Datos insuficientes.' }, 400);
        }

        let en_lista_espera = esListaEspera ? 1 : 0;
        let rh_user_id = null;
        let vacanteMatch = null;
        try {
          const vacantesActivas = (await readVacantes(true)) || [];
          if (!esListaEspera) {
            if (!vacantesActivas.length) {
              en_lista_espera = 1;
            } else if (puesto) {
              const pLow = puesto.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'');
              const hay  = vacantesActivas.some(v =>
                (v.titulo||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').includes(pLow) ||
                pLow.includes((v.titulo||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,''))
              );
              if (!hay) en_lista_espera = 1;
            }
          }
          vacanteMatch = matchVacante(puesto, vacantesActivas);
          rh_user_id = vacanteMatch?.rh_user_id ?? null;
        } catch {}

        const saved = await saveRecruitmentLead({
          nombre, email, telefono, puesto, edad,
          estado_rep: estado, colonia,
          cvNombre, cvBase64, cvTipo,
          mensaje: '', comentarios, sessionId,
          en_lista_espera, rh_user_id,
        });
        autoSuscribirCandidato(nombre, email);

        // Duplicado que YA tiene folio Radar → ya se procesó por completo antes.
        if (saved?.duplicate && saved.existingRadarReferencia) {
          return json({ ok: true, id: saved.id, duplicate: true, esListaEspera: !!en_lista_espera, radarReferencia: saved.existingRadarReferencia });
        }

        const candidatoId = saved?.id || null;

        try {
          if (en_lista_espera) {
            // 1. Mensaje al CANDIDATO confirmando envío a RH
            notifyCandidateEspera({ nombre, puesto, telefono }).catch(e => console.warn('notify candidato:', e.message));
            // 2. Avisar a RH por categoría
            const { notifyCategoriaRH } = await import('../../lib/notify.js');
            const rhResult = await notifyCategoriaRH({ nombre, puesto, edad, estado_rep: estado, colonia, telefono, email, cvNombre: cvNombre || '', cvBase64: cvBase64 || '', rh_user_id });
            console.log(`📢 RH notificados: ${rhResult.sent || 0} destinatarios`);
          } else {
            await notifyNewVacante({ nombre, puesto, edad, estado, colonia, telefono, email, cvNombre, cvBase64, cvTipo, sessionId, rh_user_id });
          }
        } catch (e) { console.warn('notify error:', e.message); }

        // Siempre se reenvía a Radar (v5): con vacante_id si matchea una
        // publicada por Radar, o sin él — ahí Radar la guarda en SU lista de
        // espera en vez de rechazarla.
        const radarVacanteId = (vacanteMatch && esVacanteGoRadar(vacanteMatch) && vacanteMatch.radar_id) ? vacanteMatch.radar_id : undefined;
        let radar = null;
        await supersedeSessionLeads(sessionId, candidatoId).catch(() => {});
        if (await claimRadarSend(candidatoId)) {
          radar = await enviarPostulacionAGoRadar({
            vacanteId: radarVacanteId, nombre, edad, estado, colonia, telefono, correo: email, puesto,
            cvBuffer, cvNombre, cvTipo,
            solicitudId: `go2026-${candidatoId}-${vacanteMatch?.id || 'sv'}`,
          });
          if (radar?.ok && radar.referencia) {
            await saveRadarReferencia(candidatoId, radar.referencia).catch(e => console.warn('saveRadarReferencia:', e.message));
            notifyCandidateRadarSeguimiento({ nombre, puesto, telefono, radar }).catch(e => console.warn('notify candidato radar:', e.message));
          } else if (esFalloTransitorio(radar)) {
            await releaseRadarSend(candidatoId).catch(() => {});
          }
        }

        return json({ ok: true, id: candidatoId, esListaEspera: !!en_lista_espera, radar });
      }

      // ── upload de CV suelto (previsualización antes de confirmar) ─────────
      const file      = formData.get('cv');
      const sessionId = formData.get('sessionId') || '';

      if (!file || typeof file === 'string') {
        return json({ ok: false, error: 'No se recibió archivo' }, 400);
      }

      // Solo PDF/JPG/PNG — lo que acepta GO Radar.
      const allowedTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
      const extOk = /\.(pdf|jpe?g|png)$/i.test(file.name || '');
      if (!(allowedTypes.includes(file.type) || (!file.type && extOk))) {
        return json({ ok: false, error: 'Tipo de archivo no permitido. Usa PDF, JPG o PNG.' }, 400);
      }

      const MAX_SIZE = 5 * 1024 * 1024;
      if (file.size > MAX_SIZE) {
        return json({ ok: false, error: 'El archivo excede el límite de 5 MB.' }, 400);
      }

      const arrayBuffer = await file.arrayBuffer();
      const base64      = Buffer.from(arrayBuffer).toString('base64');
      const fileName    = file.name || 'cv_candidato';

      console.log(`📄 CV recibido: ${fileName} (${(file.size / 1024).toFixed(1)} KB) session=${sessionId}`);

      // Guardar el CV del lado del servidor por sesión: si el chat ya
      // auto-guardó el lead se le pega; si no, queda en espera (30 min) para
      // que chat.js lo tome al guardar. Sin esto, si la persona no confirmaba
      // el registro, el CV solo vivía en su navegador y Radar nunca lo recibía.
      if (sessionId) {
        try {
          const cv = { cvBase64: base64, cvNombre: fileName, cvTipo: file.type || '' };
          const pegado = await attachCvToSessionLead(sessionId, cv);
          if (!pegado) await stageWACv(`web_${sessionId}`, cv);
        } catch (e) { console.warn('⚠️ guardar CV por sesión:', e.message); }
      }

      return json({ ok: true, cv: { nombre: fileName, tipo: file.type, base64, tamaño: file.size } });
    }

    // ── Acciones JSON ─────────────────────────────────────────────────────
    const body       = await request.json();
    const { action } = body;

    const ADMIN_ACTIONS = ['list', 'listPending', 'updateStatus', 'updateLead', 'delete', 'reset', 'addNote', 'getNotes', 'deleteNote', 'notificar-espera', 'resend', 'getCv', 'getGoal', 'setGoal', 'create'];
    let isAdmin = false, myIds = [], canDeleteCandidates = false;
    if (ADMIN_ACTIONS.includes(action)) {
      const adminRole = await verifyAdminToken(request);
      if (!adminRole) return json({ ok: false, error: 'No autorizado' }, 401);
      isAdmin = !!adminRole.isAdminRole;
      // scopedRhUserIds: cuenta "delegada" — ve/borra los candidatos de uno o
      // varios OTROS RH (ej. Cindy y Mony a la vez) en vez de los propios.
      // Si no tiene ninguno asignado, se comporta igual que siempre (su id).
      const scoped = Array.isArray(adminRole.scopedRhUserIds) ? adminRole.scopedRhUserIds.filter(v => v != null) : [];
      myIds = scoped.length ? scoped : (adminRole.id != null ? [adminRole.id] : []);
      // Permiso explícito de borrar — por default true para no romper cuentas
      // existentes; el Admin puede apagarlo por usuario desde Usuarios > Permisos.
      canDeleteCandidates = isAdmin || adminRole.canDeleteCandidates !== false;
    }
    const myId = myIds[0] ?? null; // compat: acciones que solo necesitan "un" id propio (ej. notas)

    // Cada RH ve/edita solo sus candidatos (uno o varios si tiene delegados); Admin los ve/edita todos.
    async function checkOwnLead(id) {
      if (isAdmin) return true;
      const owner = await getLeadOwner(id);
      return owner !== undefined && myIds.some(mid => Number(owner) === Number(mid));
    }

    // ── save: guardar candidato completo ──────────────────────────────────
    if (action === 'save') {
      const {
        nombre         = '',
        email          = '',
        telefono       = '',
        puesto         = '',
        edad           = '',
        estado         = '',
        colonia        = '',
        cvNombre       = '',
        cvBase64       = '',
        cvTipo         = '',
        mensaje        = '',
        comentarios    = '',
        sessionId      = '',
        esListaEspera  = false,
      } = body;

      if (!nombre && !email && !telefono) {
        return json({ ok: false, error: 'Datos insuficientes para guardar candidato.' }, 400);
      }

      // Determinar lista de espera: puede venir del frontend o se detecta aquí
      let en_lista_espera = esListaEspera ? 1 : 0;
      let rh_user_id = null;
      let vacanteMatch = null;
      try {
        const vacantesActivas = (await readVacantes(true)) || [];
        if (!esListaEspera) {
          if (!vacantesActivas.length) {
            en_lista_espera = 1;
          } else if (puesto) {
            // Comparación simple: si ninguna vacante activa contiene palabras del puesto → lista espera
            const puestoLower = puesto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const hayMatch = vacantesActivas.some(v =>
              (v.titulo || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(puestoLower) ||
              puestoLower.includes((v.titulo || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
            );
            if (!hayMatch) en_lista_espera = 1;
          }
        }
        vacanteMatch = matchVacante(puesto, vacantesActivas);
        rh_user_id = vacanteMatch?.rh_user_id ?? null;
      } catch { /* si falla la consulta, no forzamos lista espera */ }

      const saved = await saveRecruitmentLead({
        nombre, email, telefono, puesto,
        edad,
        estado_rep: estado,
        colonia,
        cvNombre,
        cvBase64,
        cvTipo,
        mensaje,
        comentarios,
        sessionId,
        rh_user_id,
        en_lista_espera,
      });
      autoSuscribirCandidato(nombre, email);

      // ── Duplicado detectado ────────────────────────────────────────────────
      // Si ya se le había mandado folio de Radar antes, no repetir el envío.
      // Si NO (ej. el chat ya había auto-guardado este mismo candidato antes
      // de llegar aquí a confirmar — ver chat.js), seguir el flujo normal:
      // de lo contrario esta confirmación nunca notificaba a RH ni mandaba a
      // Radar, porque aquí SIEMPRE se cortaba en seco por "duplicado" aunque
      // Radar nunca hubiera recibido nada todavía.
      if (saved?.duplicate && saved.existingRadarReferencia) {
        console.log(`🔁 Solicitud duplicada ignorada — candidato existente #${saved.id}: ${saved.existingNombre}`);
        return json({
          ok:              true,
          duplicate:       true,
          id:              saved.id,
          radarReferencia: saved.existingRadarReferencia,
          message:         'Ya existe un registro con este correo o teléfono. Tu solicitud fue recibida anteriormente.',
        });
      }

      const candidatoId = saved?.id || null;
      console.log(`✅ Candidato #${candidatoId} guardado: ${nombre} → ${puesto} | CV: ${cvNombre || 'sin CV'}`);

      try {
        if (en_lista_espera) {
          notifyCandidateEspera({ nombre, puesto, telefono }).catch(e => console.warn('notify candidato:', e.message));
        }
        await notifyNewVacante({
          nombre, puesto, edad, estado, colonia,
          whatsapp: telefono, email, cvNombre, mensaje: comentarios || mensaje,
          en_lista_espera, rh_user_id,
        });
        console.log('✅ Notificación RH enviada');
      } catch (err) {
        console.error('⚠️ Notificación RH falló:', err.message);
      }

      // Siempre se reenvía a Radar (v5): con vacante_id si matchea una
      // publicada por Radar, o sin él — ahí Radar la guarda en SU lista de
      // espera en vez de rechazarla.
      const cvBuffer = cvBase64 ? Buffer.from(cvBase64, 'base64') : null;
      const radarVacanteId = (vacanteMatch && esVacanteGoRadar(vacanteMatch) && vacanteMatch.radar_id) ? vacanteMatch.radar_id : undefined;
      let radar = null;
      await supersedeSessionLeads(sessionId, candidatoId).catch(() => {});
      if (await claimRadarSend(candidatoId)) {
        radar = await enviarPostulacionAGoRadar({
          vacanteId: radarVacanteId, nombre, edad, estado, colonia, telefono, correo: email, puesto,
          cvBuffer, cvNombre, cvTipo,
          solicitudId: `go2026-${candidatoId}-${vacanteMatch?.id || 'sv'}`,
        });
        if (radar?.ok && radar.referencia) {
          await saveRadarReferencia(candidatoId, radar.referencia).catch(e => console.warn('saveRadarReferencia:', e.message));
          notifyCandidateRadarSeguimiento({ nombre, puesto, telefono, radar }).catch(e => console.warn('notify candidato radar:', e.message));
        } else if (esFalloTransitorio(radar)) {
          await releaseRadarSend(candidatoId).catch(() => {});
        }
      }

      return json({ ok: true, id: candidatoId, en_lista_espera, radar });
    }

    // ── list: listar candidatos ───────────────────────────────────────────
    // filterUserId: solo Admin puede pedir el corte de UN RH especifico (para reportes comparativos)
    if (action === 'list') {
      const { filterUserId } = body;
      const candidates = (isAdmin && filterUserId != null)
        ? await readRecruitmentLeads({ isAdmin: false, rhUserId: Number(filterUserId), includeCv: false })
        : await readRecruitmentLeads({ isAdmin, rhUserId: myIds, includeCv: false });
      const formatted  = candidates.map(c => ({
        ...c,
        statusLabel: STATUS_LABELS[c.status] || c.status || 'Nuevo',
        tsFormatted: formatFecha(c.created_at || c.ts),
      }));
      return json({ ok: true, candidates: formatted });
    }

    // ── updateStatus ──────────────────────────────────────────────────────
    if (action === 'updateStatus') {
      const { id, status: nuevoEstado } = body;
      if (!VALID_STATUSES.includes(nuevoEstado)) {
        return json({ ok: false, error: `Estado inválido. Usa: ${VALID_STATUSES.join(', ')}` }, 400);
      }
      if (!(await checkOwnLead(id))) return json({ ok: false, error: 'No autorizado.' }, 403);
      const ok = await updateRecruitmentStatus(id, nuevoEstado);
      if (!ok) return json({ ok: false, error: 'Candidato no encontrado.' }, 404);

      // Espejo GO Radar — Flujo C: si este candidato tiene folio de Radar,
      // mover también su etapa allá. Nunca bloquea la respuesta al RH.
      let radarConflict = null;
      try {
        const lead = await getLeadById(id);
        if (lead?.radar_referencia) {
          const etapaDeseada = SITE_STATUS_TO_RADAR_ETAPA[nuevoEstado];
          const res = await radarSetEtapa({
            folio: lead.radar_referencia,
            etapa: etapaDeseada,
            etapaActual: lead.radar_etapa || undefined,
            actualizadoPor: adminRole?.name ? `${adminRole.name} (panel del sitio)` : 'Panel del sitio',
          });
          if (res.ok) {
            await setLeadRadarEtapa(id, etapaDeseada, adminRole?.name || '');
          } else if (res.codigo === 'etapa_cambio') {
            const etapaReal = res.detail?.etapa_actual || '';
            await setLeadRadarEtapa(id, etapaReal);
            radarConflict = { etapaReal, mensaje: 'En Radar ya habían movido a este candidato a otra etapa.' };
          }
        }
      } catch (e) {
        console.warn('[updateStatus→radar]', e.message);
      }

      return json({ ok: true, radarConflict });
    }

    // ── updateLead — corrección de campos por el candidato ───────────────
    if (action === 'updateLead') {
      const { id, campo, valor } = body;
      if (!id) return json({ ok: false, error: 'ID requerido.' }, 400);
      const CAMPO_MAP = {
        nombre: 'nombre', puesto: 'puesto', edad: 'edad',
        estado: 'estado_rep', colonia: 'colonia',
        email: 'email', telefono: 'telefono',
      };
      const dbCampo = CAMPO_MAP[campo];
      if (!dbCampo) return json({ ok: false, error: 'Campo no permitido.' }, 400);
      if (!(await checkOwnLead(id))) return json({ ok: false, error: 'No autorizado.' }, 403);
      await updateRecruitmentLead(id, { [dbCampo]: valor });
      return json({ ok: true });
    }

    // ── create: alta manual de un candidato desde el panel (Espejo GO Radar,
    // Flujo B). Distinto de "save" (esa es la del bot/formulario público) —
    // "una postulación nace por una sola puerta", así que esta nunca la toca.
    if (action === 'create') {
      const { nombre = '', email = '', telefono = '', vacanteId, puesto: puestoManual = '', edad = '', colonia = '', mensaje = '' } = body;
      if (!nombre.trim()) return json({ ok: false, error: 'El nombre es obligatorio.' }, 400);
      if (!telefono.trim() && !email.trim()) return json({ ok: false, error: 'Captura teléfono o correo.' }, 400);

      let puesto = puestoManual;
      let vacante = null;
      if (vacanteId) {
        vacante = await getVacanteById(vacanteId);
        if (!vacante) return json({ ok: false, error: 'Vacante no encontrada.' }, 404);
        puesto = vacante.titulo;
      }
      if (!puesto.trim()) return json({ ok: false, error: 'vacanteId o puesto es obligatorio.' }, 400);

      const rh_user_id = isAdmin ? null : myId;
      const saved = await saveRecruitmentLead({ nombre: nombre.trim(), email, telefono, puesto, edad, colonia, mensaje, rh_user_id });
      if (saved?.duplicate) {
        return json({ ok: true, duplicate: true, id: saved.id, message: 'Ya existe un candidato con estos datos para ese puesto.' });
      }

      let radar = null;
      try {
        radar = await radarUpsertPostulante({
          leadId: saved.id,
          vacanteRadarId: vacante?.radar_id || undefined,
          vacanteExternalId: vacante ? `go-web-${vacante.id}` : undefined,
          nombre: nombre.trim(), correo: email, telefono, edad,
        });
        if (radar?.ok && radar.data?.credenciales?.folio) {
          await saveRadarReferencia(saved.id, radar.data.credenciales.folio);
        }
      } catch (e) {
        console.warn('[create→radar]', e.message);
      }

      return json({
        ok: true, id: saved.id,
        radar: radar?.ok
          ? { ok: true, folio: radar.data?.credenciales?.folio || null, clave: radar.data?.credenciales?.clave || null }
          : { ok: false, codigo: radar?.codigo || 'sin_configurar' },
      });
    }

    // ── delete ────────────────────────────────────────────────────────────
    if (action === 'delete') {
      if (!body.id) return json({ ok: false, error: 'ID requerido.' }, 400);
      if (!canDeleteCandidates) return json({ ok: false, error: 'No tienes permiso para eliminar candidatos.' }, 403);
      if (!(await checkOwnLead(body.id))) return json({ ok: false, error: 'No autorizado.' }, 403);
      // Espejo GO Radar — borrado lógico (v3 de la API de Radar, 18/11/26):
      // si este candidato también está en Radar, lo elimina (reversible) allá
      // también, sin bloquear la respuesta. Nunca es borrado definitivo.
      const lead = await getLeadById(body.id);
      if (lead?.radar_referencia) {
        radarDeletePostulante({ folio: lead.radar_referencia }).catch(e => console.warn('[delete→radar]', e.message));
      }
      await deleteRecruitmentLead(body.id);
      return json({ ok: true });
    }

    // ── reset ─────────────────────────────────────────────────────────────
    if (action === 'reset') {
      if (!isAdmin) return json({ ok: false, error: 'Solo Admin puede borrar todo.' }, 403);
      await resetRecruitmentLeads();
      return json({ ok: true });
    }

    // ── addNote ───────────────────────────────────────────────────────────
    if (action === 'addNote') {
      const { candidateId, nota } = body;
      if (!candidateId) return json({ ok: false, error: 'candidateId requerido' }, 400);
      if (!nota?.trim()) return json({ ok: false, error: 'Nota vacía' }, 400);
      if (!(await checkOwnLead(candidateId))) return json({ ok: false, error: 'No autorizado.' }, 403);
      const result = await addRecruiterNote({ candidateId, nota });
      return json({ ok: true, id: result.id });
    }

    // ── getNotes ──────────────────────────────────────────────────────────
    if (action === 'getNotes') {
      const { candidateId } = body;
      if (!candidateId) return json({ ok: false, error: 'candidateId requerido' }, 400);
      if (!(await checkOwnLead(candidateId))) return json({ ok: false, error: 'No autorizado.' }, 403);
      const notes = await getRecruiterNotes(candidateId);
      return json({ ok: true, notes });
    }

    // ── deleteNote ────────────────────────────────────────────────────────
    if (action === 'deleteNote') {
      const { noteId } = body;
      if (!noteId) return json({ ok: false, error: 'noteId requerido' }, 400);
      if (!isAdmin) {
        const info = await getNoteCandidateOwner(noteId);
        const owned = info !== undefined && myIds.some(mid => Number(info.owner) === Number(mid));
        if (!owned) return json({ ok: false, error: 'No autorizado.' }, 403);
      }
      await deleteRecruiterNote(noteId);
      return json({ ok: true });
    }

    // ── list-vacantes ─────────────────────────────────────────────────────
    if (action === 'list-vacantes') {
      const vacantes = await readVacantes(true); // solo activas
      return json({ ok: true, vacantes });
    }

    // ── getGoal: meta mensual de reclutamiento (tab Inicio) ────────────────
    if (action === 'getGoal') {
      const value = await getConfig('recruitment_monthly_goal');
      return json({ ok: true, goal: value ? Number(value) : 0 });
    }

    // ── setGoal: solo Admin ajusta la meta mensual ─────────────────────────
    if (action === 'setGoal') {
      if (!isAdmin) return json({ ok: false, error: 'No autorizado.' }, 403);
      const { goal } = body;
      const n = Number(goal);
      if (!Number.isFinite(n) || n < 0) return json({ ok: false, error: 'Meta invalida.' }, 400);
      await setConfig('recruitment_monthly_goal', String(n));
      return json({ ok: true, goal: n });
    }

    // ── getCv: CV completo de un candidato, bajo demanda (no viaja en la lista) ──
    if (action === 'getCv') {
      const { id } = body;
      if (!id) return json({ ok: false, error: 'ID requerido.' }, 400);
      if (!(await checkOwnLead(id))) return json({ ok: false, error: 'No autorizado.' }, 403);
      const cv = await getCandidateCV(id);
      if (!cv || !cv.cv_base64) return json({ ok: false, error: 'CV no disponible.' }, 404);
      return json({ ok: true, ...cv });
    }

    // ── resend: reenviar notificación + CV si tiene ──
    if (action === 'resend') {
      const { id } = body;
      if (!id) return json({ ok: false, error: 'ID de candidato requerido' }, 400);
      if (!(await checkOwnLead(id))) return json({ ok: false, error: 'No autorizado.' }, 403);

      const candidates = await readRecruitmentLeads();
      const candidate = candidates.find(c => c.id === Number(id));
      if (!candidate) return json({ ok: false, error: 'Candidato no encontrado' }, 404);

      const { notifyCategoriaRH } = await import('../../lib/notify.js');

      // Texto + CV (si tiene) — al RH dueño del candidato (o bolsa general si no tiene dueño)
      const tieneCV = !!(candidate.cv_base64 && candidate.cv_nombre);
      const resultRH = await notifyCategoriaRH({
        nombre: candidate.nombre,
        puesto: candidate.puesto,
        edad: candidate.edad,
        estado_rep: candidate.estado_rep,
        colonia: candidate.colonia,
        telefono: candidate.telefono,
        email: candidate.email,
        cvNombre: candidate.cv_nombre,
        cvBase64: candidate.cv_base64,
        cvTipo: candidate.cv_tipo,
        mensaje: candidate.mensaje || candidate.comentarios,
        rh_user_id: candidate.rh_user_id,
      });

      return json({
        ok: true,
        sent: resultRH.sent || 0,
        tieneCV,
        nota: tieneCV
          ? `Notificación + CV enviados a ${resultRH.sent || 0} destinatario(s)`
          : `Notificación enviada a ${resultRH.sent || 0} destinatario(s) · sin CV`,
      });
    }

    return json({ ok: false, error: 'Acción desconocida.' }, 400);

  } catch (err) {
    console.error('❌ recruitment endpoint error:', err.message);
    return json({ ok: false, error: err.message }, 500);
  }
}

// ════════════════════════════════════════════════════════════════
//  GET
// ════════════════════════════════════════════════════════════════
export async function GET({ request }) {
  try {
    const adminRole = await verifyAdminToken(request);
    if (!adminRole) return json({ ok: false, error: 'No autorizado' }, 401);
    const scopedIds = Array.isArray(adminRole.scopedRhUserIds) ? adminRole.scopedRhUserIds.filter(v => v != null) : [];
    const candidates = await readRecruitmentLeads({ isAdmin: !!adminRole.isAdminRole, rhUserId: scopedIds.length ? scopedIds : (adminRole.id ?? null) });
    const formatted  = candidates.map(c => ({
      ...c,
      statusLabel: STATUS_LABELS[c.status] || c.status || 'Nuevo',
      tsFormatted: formatFecha(c.created_at || c.ts),
    }));
    return json({ ok: true, candidates: formatted });
  } catch (err) {
    console.error('❌ recruitment GET error:', err.message);
    return json({ ok: false, error: err.message }, 500);
  }
}

// ════════════════════════════════════════════════════════════════
//  HELPERS
// ════════════════════════════════════════════════════════════════
const VALID_STATUSES = ['nuevo', 'visto', 'contactado', 'descartado', 'contratado'];

const STATUS_LABELS = {
  nuevo:      'Nuevo',
  visto:      'Visto',
  contactado: 'Contactado',
  descartado: 'Descartado',
  contratado: 'Contratado',
};

function formatFecha(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('es-MX', {
      day: '2-digit', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  } catch { return ts; }
}