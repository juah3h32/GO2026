// src/lib/wa-assistant.js
// Cerebro IA del bot privado de WhatsApp — números autorizados.
// Entiende lenguaje natural, consulta los datos reales del sistema y
// genera reportes (resumen o comparativo) con PDF.
import { readAllData, readRecruitmentLeads, readVacantes, readLeads, getWAIncoming, getSystemLogs, getLogStats, markLogsSeen, saveVacante, updateVacante, deleteVacante, toggleVacante, getConfig, setConfig, updateRecruitmentStatus, updateLeadStatus, logSystemEvent } from './analytics-db.js';
import { getTurso } from './turso';

// Normaliza texto para comparaciones (minusculas, sin acentos).
function norm(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim(); }

// Busca un registro por nombre/titulo dentro de una lista. Devuelve
// { match } (uno solo), { varios } (ambiguo) o { ninguno: true }.
function buscarPorNombre(lista, texto, campos = ['nombre']) {
  const q = norm(texto);
  if (!q) return { ninguno: true };
  const hits = lista.filter(x => campos.some(c => {
    const v = norm(x[c]);
    return v && (v.includes(q) || q.includes(v));
  }));
  if (!hits.length) return { ninguno: true };
  if (hits.length === 1) return { match: hits[0] };
  return { varios: hits };
}

const MODEL = 'gpt-4o-mini';

// ── Helpers de fechas/periodos ────────────────────────────────────────────────
const NOMBRE_MES = ['','Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

function hoyMX() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
}
function ymd(d) { return d.toISOString().split('T')[0]; }

// Convierte un timestamp de Turso (UTC, "2026-06-02 21:16:00") a fecha 'YYYY-MM-DD'
// en zona horaria de México. Devuelve '' si no parsea.
function fechaMX(ts) {
  if (!ts) return '';
  try {
    const iso = String(ts).trim().replace(' ', 'T') + (String(ts).includes('Z') ? '' : 'Z');
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    // en-CA da formato YYYY-MM-DD
    return d.toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
  } catch { return ''; }
}

// ¿La fecha del registro cae dentro del rango [desde, hasta] (inclusive)?
function enRango(ts, desde, hasta) {
  const f = fechaMX(ts);
  if (!f) return false;
  return f >= desde && f <= hasta;
}

// Filtra una lista de registros por periodo usando su campo de fecha (ts/created_at)
function filtrarPorPeriodo(lista, periodo, mes, anio, desde, hasta) {
  if (!periodo || periodo === 'todos' || periodo === 'historico') {
    return { items: lista, rango: { label: 'Histórico completo' } };
  }
  const r = periodo === 'rango' && /^\d{4}-\d{2}-\d{2}$/.test(desde || '')
    ? { desde, hasta: /^\d{4}-\d{2}-\d{2}$/.test(hasta || '') ? hasta : ymd(hoyMX()), label: `Del ${desde} al ${/^\d{4}-\d{2}-\d{2}$/.test(hasta || '') ? hasta : ymd(hoyMX())}` }
    : rangoPeriodo(periodo, mes, anio);
  const items = lista.filter(x => enRango(x.ts || x.created_at, r.desde, r.hasta));
  return { items, rango: r };
}

function sumarRango(daily, desde, hasta) {
  // desde/hasta: 'YYYY-MM-DD' inclusive
  let s = { sessions: 0, messages: 0, wa: 0, pdf: 0, dias: 0 };
  for (const [k, v] of Object.entries(daily || {})) {
    if (k >= desde && k <= hasta) {
      s.sessions += v.sessions || 0; s.messages += v.messages || 0;
      s.wa += v.wa || 0; s.pdf += v.pdf || 0; s.dias++;
    }
  }
  return s;
}

function rangoPeriodo(periodo, mes, anio) {
  const now = hoyMX();
  if (periodo === 'hoy') {
    const d = ymd(now); return { desde: d, hasta: d, label: `Hoy ${d}` };
  }
  if (periodo === 'ayer') {
    const a = new Date(now); a.setDate(a.getDate() - 1);
    const d = ymd(a); return { desde: d, hasta: d, label: `Ayer ${d}` };
  }
  if (periodo === 'semana') {
    const fin = ymd(now);
    const ini = new Date(now); ini.setDate(ini.getDate() - 6);
    return { desde: ymd(ini), hasta: fin, label: 'Últimos 7 días' };
  }
  if (periodo === 'mes') {
    const m = mes || (now.getMonth() + 1);
    const a = anio || now.getFullYear();
    const ult = new Date(a, m, 0).getDate();
    return {
      desde: `${a}-${String(m).padStart(2,'0')}-01`,
      hasta: `${a}-${String(m).padStart(2,'0')}-${String(ult).padStart(2,'0')}`,
      label: `${NOMBRE_MES[m]} ${a}`,
    };
  }
  // histórico
  return { desde: '2000-01-01', hasta: '2099-12-31', label: 'Histórico completo' };
}

function rangoAnterior(periodo, mes, anio) {
  const now = hoyMX();
  if (periodo === 'semana') {
    const fin = new Date(now); fin.setDate(fin.getDate() - 7);
    const ini = new Date(now); ini.setDate(ini.getDate() - 13);
    return { desde: ymd(ini), hasta: ymd(fin), label: 'Semana anterior' };
  }
  // mes anterior al pedido
  let m = (mes || (now.getMonth() + 1)) - 1;
  let a = anio || now.getFullYear();
  if (m === 0) { m = 12; a--; }
  const ult = new Date(a, m, 0).getDate();
  return {
    desde: `${a}-${String(m).padStart(2,'0')}-01`,
    hasta: `${a}-${String(m).padStart(2,'0')}-${String(ult).padStart(2,'0')}`,
    label: `${NOMBRE_MES[m]} ${a}`,
  };
}

function delta(actual, anterior) {
  if (!anterior) return actual > 0 ? '+100%' : '0%';
  const pct = Math.round(((actual - anterior) / anterior) * 100);
  return (pct >= 0 ? '+' : '') + pct + '%';
}

// ── Tools que el LLM puede invocar ────────────────────────────────────────────
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'obtener_estadisticas',
      description: 'Estadísticas del chatbot BotGO de la página web (sesiones, mensajes, leads WhatsApp, PDFs descargados) para un periodo. También productos más consultados y búsquedas frecuentes.',
      parameters: {
        type: 'object',
        properties: {
          periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','historico'] },
          mes:  { type: 'integer', description: 'Número de mes 1-12 si periodo=mes' },
          anio: { type: 'integer', description: 'Año si periodo=mes' },
        },
        required: ['periodo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'comparar_periodos',
      description: 'Compara el periodo pedido contra el anterior (semana vs semana pasada, o mes vs mes anterior) con porcentajes de cambio.',
      parameters: {
        type: 'object',
        properties: {
          periodo: { type: 'string', enum: ['semana','mes'] },
          mes:  { type: 'integer' },
          anio: { type: 'integer' },
        },
        required: ['periodo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'obtener_candidatos',
      description: 'Candidatos de reclutamiento registrados (nombre, puesto, estatus, fecha). Estatus: "nuevo" (sin revisar), "visto", "contactado", "descartado". Para "¿registros de hoy?" usa periodo="hoy". "¿los de ayer?" periodo="ayer". "¿esta semana?" periodo="semana".',
      parameters: {
        type: 'object',
        properties: {
          limite: { type: 'integer', default: 10 },
          filtro_status: { type: 'string', description: 'Filtrar por estatus: nuevo, visto, contactado, descartado. Omitir para todos.' },
          periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','todos'], description: 'Filtrar por fecha de registro. Omitir = todos.' },
          mes: { type: 'integer' }, anio: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'obtener_vacantes',
      description: 'Vacantes de empleo activas publicadas en la página.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'obtener_distribuidores',
      description: 'Contactos/leads de distribuidores interesados (nombre, empresa, estatus, fecha). Para "¿registros de hoy?" usa periodo="hoy", "¿de ayer?" periodo="ayer".',
      parameters: {
        type: 'object',
        properties: {
          limite: { type: 'integer', default: 10 },
          filtro_status: { type: 'string', description: 'Filtrar por estatus: nuevo, contactado, cerrado. Omitir para todos.' },
          periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','todos'], description: 'Filtrar por fecha de registro. Omitir = todos.' },
          mes: { type: 'integer' }, anio: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'obtener_consultas_recientes',
      description: 'Últimas consultas que los clientes hicieron al chatbot de la página.',
      parameters: { type: 'object', properties: { limite: { type: 'integer', default: 8 } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'postulaciones_por_vacante',
      description: 'Cuántas postulaciones tiene cada vacante/puesto, ordenadas de más a menos. Para "¿qué vacante tiene más postulaciones?", "¿cuál es la más solicitada?". Si se pasa puesto, lista los candidatos. Acepta periodo para "¿la más solicitada esta semana/hoy/mes?".',
      parameters: {
        type: 'object',
        properties: {
          puesto: { type: 'string', description: 'Opcional: nombre del puesto para ver quiénes se registraron a esa vacante específica.' },
          periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','rango','todos'], description: 'Filtrar postulaciones por fecha. Omitir = histórico.' },
          mes: { type: 'integer' }, anio: { type: 'integer' },
          desde: { type: 'string', description: 'YYYY-MM-DD si periodo=rango' },
          hasta: { type: 'string', description: 'YYYY-MM-DD si periodo=rango' },
          limite: { type: 'integer', description: 'Cuántos nombres listar (default 50, máx 100). Si piden "todos", usa 100.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'metricas_dashboard',
      description: 'Panorama COMPLETO del dashboard: totales, productos más consultados, búsquedas frecuentes, distribución de intenciones (compra/info/pdf/empleo), horas pico de actividad, totales de candidatos y distribuidores. Para "dame el control total", "cómo va todo", "panorama general", "todas las métricas".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'enviar_reporte_pdf',
      description: 'Genera y ENVÍA el reporte PDF ejecutivo (el MISMO del panel) al usuario por WhatsApp como ARCHIVO ADJUNTO. Usar cuando pide un reporte, informe o documento. formato=resumen para el panorama del periodo; formato=comparativo para comparar contra el periodo anterior. PERIODOS: periodo=hoy para "de hoy". periodo=semana para "últimos 7 días", "esta semana", "la semana", "semanal", "los 7 días" (SIEMPRE usa semana cuando pidan 7 días o semana, NUNCA mes). periodo=mes con mes/anio para un mes específico ("reporte de mayo" → mes=5). periodo=rango con desde/hasta (YYYY-MM-DD) para un rango exacto ("de marzo a abril" → desde=primer día de marzo, hasta=último día de abril; "del 1 al 15 de mayo" → desde=2026-05-01, hasta=2026-05-15). periodo=hasta_hoy para "de todos los meses / todo el año al día de hoy" (desde inicio de año o el más antiguo, hasta hoy). Calcula las fechas TÚ usando la fecha actual del sistema.',
      parameters: {
        type: 'object',
        properties: {
          periodo: { type: 'string', enum: ['hoy','semana','mes','rango','hasta_hoy','historico'] },
          formato: { type: 'string', enum: ['resumen','comparativo'] },
          mes:  { type: 'integer', description: 'Número de mes 1-12 si periodo=mes' },
          anio: { type: 'integer', description: 'Año si periodo=mes (por defecto el actual)' },
          desde: { type: 'string', description: 'Fecha inicio YYYY-MM-DD si periodo=rango o hasta_hoy' },
          hasta: { type: 'string', description: 'Fecha fin YYYY-MM-DD si periodo=rango (por defecto hoy)' },
        },
        required: ['periodo','formato'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'programar_reporte',
      description: 'PROGRAMA el envío AUTOMÁTICO y recurrente de un reporte PDF a ESTE usuario por WhatsApp a una hora fija. Usar cuando pide "programa", "agenda", "envíame cada semana/mes", "todos los lunes a las 9", "manda el reporte mensual el día 1". frecuencia=semanal (un día de la semana) o mensual (un día del mes). hora 0-23 y minuto en hora de México. formato=resumen (default) o comparativo. dia_semana solo si semanal (0=Domingo,1=Lunes,...,6=Sábado; default 1=Lunes). dia_mes solo si mensual (1-28; default 1). El reporte semanal cubre los últimos 7 días; el mensual cubre el mes en curso.',
      parameters: {
        type: 'object',
        properties: {
          frecuencia:  { type: 'string', enum: ['semanal','mensual'] },
          hora:        { type: 'integer', description: 'Hora 0-23 (México)' },
          minuto:      { type: 'integer', description: 'Minuto 0-59, default 0' },
          formato:     { type: 'string', enum: ['resumen','comparativo'], description: 'default resumen' },
          dia_semana:  { type: 'integer', description: '0=Dom..6=Sab, solo si frecuencia=semanal' },
          dia_mes:     { type: 'integer', description: '1-28, solo si frecuencia=mensual' },
        },
        required: ['frecuencia','hora'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listar_programados',
      description: 'Lista los reportes automáticos YA programados para ESTE usuario (frecuencia, día, hora, formato). Usar para "qué reportes tengo programados", "mis envíos automáticos", "qué tengo agendado".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancelar_programado',
      description: 'Cancela/elimina un reporte automático programado de ESTE usuario por su id (el que muestra listar_programados). Usar para "cancela el reporte programado", "quita el envío automático", "ya no me mandes el semanal".',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'id del programado a cancelar' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analisis_del_dia',
      description: 'ANALYTIC BOT JP coordina a sus agentes por área (Web, Seguridad, Backend, Datos) y entrega el análisis consolidado del día: si todo está bien o qué se rompió. Usar para "dame el análisis del día", "cómo amaneció la página", "revisa todas las áreas", "reporte de salud", "qué dicen los agentes". Es SOLO LECTURA.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rastrear_sitio',
      description: 'Recorre TODAS las páginas del sitio grupo-ortiz.com en vivo y verifica que cada una ABRA y se vea correcta (sin imágenes rotas, videos caídos, CSS/JS roto o páginas que no cargan). Devuelve qué página tiene problema y cuál. Usar cuando el usuario pide: "revisa todas las páginas", "que todas abran y se vean correctas", "checa el sitio completo", "navega la página y dime si algo falla", "hay alguna página que no se vea bien", "revisa que todo cargue". Tarda algunos segundos. SOLO LECTURA.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pdfs_mas_enviados',
      description: 'Ranking de PDFs/catálogos de producto que el chatbot envió a clientes, agrupado por producto y ordenado de más a menos. Usar para: "¿qué PDF se envió más?", "¿qué catálogo descargan más?", "ranking de pdfs", "¿cuál es el pdf más pedido?". Acepta periodo (hoy/ayer/semana/mes/todos).',
      parameters: {
        type: 'object',
        properties: {
          periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','todos'], description: 'Filtrar por fecha de envío. Omitir = histórico.' },
          mes: { type: 'integer' }, anio: { type: 'integer' },
          limite: { type: 'integer', default: 10 },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'buscar_mercado_vacante',
      description: 'SCOUT RH: busca en la WEB DONDE hay candidatos contactables para un puesto (links a CVs en Indeed/OCC/Computrabajo/LinkedIn) y, segun el enfoque, tambien sueldo de mercado, requisitos o donde publicar. Usar para: "busca candidatos para X", "encuentra perfiles de X", "busca en el mercado X", "necesito un X", "solicito la vacante X". Y para SEGUIMIENTOS del mismo puesto recien consultado: "el sueldo de mercado" (enfoque=sueldo), "que requisitos piden / que experiencia" (enfoque=requisitos), "donde publico la vacante" (enfoque=publicar). En seguimientos reutiliza el MISMO puesto del mensaje anterior. NO es para candidatos YA registrados en el sistema (eso es obtener_candidatos).',
      parameters: {
        type: 'object',
        properties: {
          puesto: { type: 'string', description: 'Puesto a investigar, ej: "gerente de planta". En seguimientos, el puesto del mensaje anterior.' },
          ubicacion: { type: 'string', description: 'Ciudad. Default: Morelia, Michoacán' },
          enfoque: { type: 'string', enum: ['candidatos','sueldo','requisitos','publicar','vacante'], description: 'candidatos=donde ver CVs y contactar (default). sueldo=rango salarial. requisitos=skills mas pedidos. publicar=donde publicar. vacante=borrador de vacante listo para publicar (titulo, descripcion, requisitos, sueldo, prestaciones segun mercado).' },
        },
        required: ['puesto'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analizar_velocidad',
      description: 'Analiza la VELOCIDAD y rendimiento de grupo-ortiz.com con Google PageSpeed Insights: scores de Performance, SEO, Accesibilidad y Best Practices (0-100), Core Web Vitals (LCP, CLS, TBT) y los problemas a mejorar. Usar para: "analiza la velocidad", "qué tan rápido carga la página", "cómo está el SEO", "pagespeed", "rendimiento del sitio", "puntaje de Google", "qué mejorar de la página". Tarda 30-60 segundos. NO es para errores del sistema (eso es revisar_sistema) ni para rutas/recursos rotos (eso es rastrear_sitio).',
      parameters: {
        type: 'object',
        properties: {
          estrategia: { type: 'string', enum: ['mobile','desktop','ambas'], description: 'Dispositivo a analizar. Default mobile. "ambas" solo si lo pide explícito (tarda el doble).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_mantenimiento',
      description: 'Pone o quita el modo mantenimiento ("estamos mejorando") de una PAGINA del sitio o de TODO el sitio. Usar cuando el usuario pide: "pon en mantenimiento productos", "baja la pagina de vacantes", "activa mantenimiento del inicio", "reactiva productos", "quita el mantenimiento", "baja todo el sitio", "reactiva todo el sitio". Paginas validas: home (inicio), about, acolchado, arpillas, bolsas, catalogo, cuerdas, distribuidor, empaques-flexibles, esquineros, naturizable, productos, rafias, sacos, social, stretch-film, vacantes.',
      parameters: {
        type: 'object',
        properties: {
          objetivo: { type: 'string', description: 'Slug de la pagina (ej. "productos", "home") o "todo" para el sitio completo.' },
          activar: { type: 'boolean', description: 'true = poner en mantenimiento; false = reactivar.' },
        },
        required: ['objetivo', 'activar'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'revisar_almacenamiento',
      description: 'Revisa el uso del almacenamiento de Cloudinary (donde viven los videos y PDFs del sitio). Da el porcentaje usado y si hay riesgo de que se llene. Usar para: "cuanto espacio/almacenamiento queda", "como va Cloudinary", "se esta llenando el storage", "cuanto llevamos de almacenamiento".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'revisar_sistema',
      description: 'Revisa el estado de salud de la página/sistema: errores, advertencias, fallas (videos que no cargan, animaciones, endpoints), y eventos de seguridad (posible extracción de datos, accesos sospechosos). Usar cuando el usuario pregunta "¿cómo está el sistema?", "¿hay algún error/falla?", "¿algo que cambiar?", "¿qué está fallando?", "revisa la página", "¿hay alguna vulnerabilidad?". Devuelve conteos por severidad y los eventos recientes para que diagnostiques y sugieras correcciones.',
      parameters: {
        type: 'object',
        properties: {
          nivel: { type: 'string', enum: ['todos','error','critical','security','warn'], description: 'Filtrar por severidad (por defecto: errores y peores)' },
          limite: { type: 'integer', description: 'Cuántos eventos recientes traer (default 25)' },
        },
      },
    },
  },
  // ── ACCIONES QUE ESCRIBEN (modifican la pagina) ─────────────────────────────
  {
    type: 'function',
    function: {
      name: 'crear_vacante',
      description: 'Crea una nueva vacante de empleo como BORRADOR (queda INACTIVA, NO visible en la pagina ni manda avisos). Usar para "crea/registra/da de alta una vacante", "abre una plaza de X". Pide al usuario los datos que falten (al menos el titulo). Despues de crearla, ofrece publicarla con activar_vacante.',
      parameters: {
        type: 'object',
        properties: {
          titulo: { type: 'string', description: 'Nombre del puesto. OBLIGATORIO.' },
          area: { type: 'string', description: 'Area/departamento, ej. Produccion, Mantenimiento.' },
          tipo: { type: 'string', description: 'Tipo de contrato, ej. Tiempo completo.' },
          ubicacion: { type: 'string', description: 'Ciudad/planta. Default Morelia.' },
          horario: { type: 'string' },
          salario: { type: 'string', description: 'Texto del sueldo, ej. "$12,000 mensuales".' },
          descripcion: { type: 'string' },
          requisitos: { type: 'string', description: 'Requisitos del puesto.' },
          empresa: { type: 'string' },
          multiples: { type: 'boolean', description: 'true si hay varias plazas del mismo puesto.' },
        },
        required: ['titulo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'activar_vacante',
      description: 'PUBLICA una vacante (la pone ACTIVA y visible en la pagina). OJO: al publicarla se ENVIA una notificacion push a TODOS los suscriptores y WhatsApp a los candidatos en lista de espera (IRREVERSIBLE). Usar para "publica/activa la vacante X", "saca la plaza X". Identifica la vacante por su titulo. REQUIERE confirmacion: llama con confirmado=true SOLO despues de que el usuario confirme.',
      parameters: {
        type: 'object',
        properties: {
          titulo: { type: 'string', description: 'Titulo (o parte) de la vacante a publicar.' },
          confirmado: { type: 'boolean', description: 'true solo si el usuario YA confirmo (porque manda avisos a todos).' },
        },
        required: ['titulo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cerrar_vacante',
      description: 'Cierra/oculta una vacante (la pone INACTIVA, deja de verse en la pagina). Es reversible (se puede reactivar). NO manda avisos. Usar para "cierra/baja/oculta/desactiva la vacante X", "ya no busco X". Identifica por titulo.',
      parameters: {
        type: 'object',
        properties: { titulo: { type: 'string', description: 'Titulo (o parte) de la vacante a cerrar.' } },
        required: ['titulo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'borrar_vacante',
      description: 'ELIMINA permanentemente una vacante (no se puede recuperar). Usar para "borra/elimina la vacante X". Identifica por titulo. REQUIERE confirmacion: llama con confirmado=true SOLO despues de que el usuario confirme.',
      parameters: {
        type: 'object',
        properties: {
          titulo: { type: 'string', description: 'Titulo (o parte) de la vacante a borrar.' },
          confirmado: { type: 'boolean', description: 'true solo si el usuario YA confirmo el borrado definitivo.' },
        },
        required: ['titulo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'editar_beneficios',
      description: 'Reemplaza la lista de beneficios/prestaciones que se muestran en la seccion de vacantes. Usar para "cambia los beneficios", "pon estos beneficios", "agrega/quita un beneficio". Pasa la lista COMPLETA y final de beneficios (no solo el cambio). Para agregar/quitar uno, primero pide la lista actual y reenvia la lista resultante.',
      parameters: {
        type: 'object',
        properties: {
          beneficios: { type: 'array', items: { type: 'string' }, description: 'Lista completa y final de beneficios.' },
        },
        required: ['beneficios'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'enviar_push',
      description: 'Envia una notificacion push a TODOS los suscriptores del sitio (clientes que activaron avisos). IRREVERSIBLE y masivo. Usar para "avisa a todos de X", "manda una notificacion que diga X", "notifica que hay vacante nueva". REQUIERE confirmacion: llama con confirmado=true SOLO despues de que el usuario confirme el envio masivo.',
      parameters: {
        type: 'object',
        properties: {
          titulo: { type: 'string', description: 'Titulo corto de la notificacion.' },
          mensaje: { type: 'string', description: 'Cuerpo del mensaje.' },
          url: { type: 'string', description: 'Ruta a abrir, ej. /es/vacantes. Default /es/vacantes.' },
          confirmado: { type: 'boolean', description: 'true solo si el usuario YA confirmo el envio a todos.' },
        },
        required: ['titulo', 'mensaje'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cambiar_estatus_candidato',
      description: 'Cambia el estatus de un candidato de reclutamiento ya registrado. Estatus validos: nuevo, visto, contactado, descartado, contratado. Usar para "marca a Juan como contactado", "pon a Maria como descartada", "ya contrate a X". Identifica al candidato por su nombre.',
      parameters: {
        type: 'object',
        properties: {
          nombre: { type: 'string', description: 'Nombre (o parte) del candidato.' },
          estatus: { type: 'string', enum: ['nuevo','visto','contactado','descartado','contratado'] },
        },
        required: ['nombre', 'estatus'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cambiar_estatus_distribuidor',
      description: 'Cambia el estatus de un contacto/lead de distribuidor. Estatus validos: pendiente, revisado, enviado. Usar para "marca a David como revisado", "pon el contacto de X como enviado". Identifica por nombre o empresa.',
      parameters: {
        type: 'object',
        properties: {
          nombre: { type: 'string', description: 'Nombre o empresa (o parte) del contacto.' },
          estatus: { type: 'string', enum: ['pendiente','revisado','enviado'] },
        },
        required: ['nombre', 'estatus'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ver_catalogo',
      description: 'Muestra el contenido actual de un catálogo digital (texto en español). Usar cuando el usuario quiere ver qué dice actualmente un campo antes de editarlo, o para verificar un cambio. Campos disponibles: descripcion (intro principal), p2 (párrafo secundario), titulo (portada).',
      parameters: {
        type: 'object',
        properties: {
          catalogo: { type: 'string', enum: ['rafia','cuerda','arpilla','bolsa','saco','stretch','flexible','esquinero','naturizable','acolchado'], description: 'Nombre del catálogo.' },
          campo:    { type: 'string', enum: ['descripcion','p2','titulo','t2'], description: 'Campo a consultar.' },
        },
        required: ['catalogo', 'campo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'editar_catalogo',
      description: 'Edita el texto de un catálogo digital y lo guarda en todos los idiomas automáticamente (es, en, pt, zh, ar). SIEMPRE confirma con el usuario el texto exacto ANTES de llamar esta función. Campos editables: descripcion (párrafo introductorio principal), p2 (párrafo secundario), titulo (título en portada), t2 (subtítulo en portada).',
      parameters: {
        type: 'object',
        properties: {
          catalogo:  { type: 'string', enum: ['rafia','cuerda','arpilla','bolsa','saco','stretch','flexible','esquinero','naturizable','acolchado'], description: 'Catálogo a editar.' },
          campo:     { type: 'string', enum: ['descripcion','p2','titulo','t2'], description: 'Campo a editar.' },
          nuevo_texto: { type: 'string', description: 'Nuevo texto en español. Se traducirá automáticamente a los demás idiomas.' },
        },
        required: ['catalogo', 'campo', 'nuevo_texto'],
      },
    },
  },
];

const PERIODO_PROPS = {
  periodo: { type: 'string', enum: ['hoy','ayer','semana','mes','rango','todos'], description: 'semana = últimos 7 días; mes = mes en curso o el indicado; rango = desde/hasta; todos = histórico. Si el usuario NO dijo periodo, OMITELO (la herramienta pedirá aclarar).' },
  mes:   { type: 'integer' }, anio: { type: 'integer' },
  desde: { type: 'string', description: 'YYYY-MM-DD si periodo=rango' },
  hasta: { type: 'string', description: 'YYYY-MM-DD si periodo=rango' },
};
TOOLS.push(
  {
    type: 'function',
    function: {
      name: 'enviar_cvs',
      description: 'ENVÍA por WhatsApp los ARCHIVOS de CV de candidatos registrados (adjuntos reales). Para "mándame los CV", "envíame los currículums de la vacante X", "pásame el CV de Juan". Filtra por puesto/vacante, por nombre y por periodo. Si el usuario no dijo periodo, OMITE periodo: la herramienta pedirá "¿de esta semana, del mes o todos?".',
      parameters: {
        type: 'object',
        properties: {
          puesto: { type: 'string', description: 'Vacante/puesto. Omitir = todas las vacantes.' },
          nombre: { type: 'string', description: 'Nombre de un candidato específico.' },
          ...PERIODO_PROPS,
          confirmado: { type: 'boolean', description: 'true solo cuando el usuario ya confirmó un envío grande.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pdf_candidatos',
      description: 'Genera y ENVÍA un PDF con la LISTA de candidatos (nombre, teléfono, email, ubicación, fecha, estatus, si tiene CV) de una vacante o de todas. Para "hazme un PDF/reporte con los candidatos de X", "mándame la lista en PDF". NO es el reporte de estadísticas (eso es enviar_reporte_pdf).',
      parameters: {
        type: 'object',
        properties: {
          puesto: { type: 'string', description: 'Vacante/puesto. Omitir = todas.' },
          filtro_status: { type: 'string', description: 'nuevo, visto, contactado, descartado. Omitir = todos.' },
          ...PERIODO_PROPS,
        },
      },
    },
  },
);

// Agrupa candidatos por puesto y resuelve el puesto pedido.
// { candidatos, puesto } | { ambiguo: [puestos] } | { ninguno: true }
function resolverPuesto(leads, puesto) {
  if (!puesto) return { candidatos: leads, puesto: 'Todas las vacantes' };
  const q = norm(puesto);
  const grupos = {};
  for (const c of leads) {
    const p = (c.puesto || 'Sin especificar').trim();
    (grupos[norm(p)] ||= { nombre: p, items: [] }).items.push(c);
  }
  if (grupos[q]) return { candidatos: grupos[q].items, puesto: grupos[q].nombre };
  const hits = Object.entries(grupos).filter(([k]) => k.includes(q) || q.includes(k));
  if (!hits.length) return { ninguno: true };
  if (hits.length === 1) return { candidatos: hits[0][1].items, puesto: hits[0][1].nombre };
  return { ambiguo: hits.map(([, g]) => `${g.nombre} (${g.items.length})`) };
}

// Candidatos visibles para ESTE número (mismo alcance que el panel). Sin CV pesado.
async function leerCandidatos(ctx) {
  const scope = Array.isArray(ctx?.rhScope) ? ctx.rhScope : null;
  return (await readRecruitmentLeads({ isAdmin: !scope, rhUserId: scope, includeCv: false, limit: 5000 })) || [];
}

// Agrega adjunto evitando duplicados si el modelo llama la tool 2 veces.
function pushDoc(ctx, doc) {
  const key = doc.cvId != null ? `cv:${doc.cvId}` : `f:${doc.filename}`;
  if (ctx.documents.some(d => (d.cvId != null ? `cv:${d.cvId}` : `f:${d.filename}`) === key)) return false;
  ctx.documents.push(doc);
  return true;
}

const MAX_CVS = 10;          // tope por petición: maxDuration 60s en Vercel + anti-spam WhatsApp
const CONFIRMAR_CVS_DESDE = 6; // a partir de aquí pide confirmación

// ── Permisos requeridos por tool — enforcement en CÓDIGO, no en el prompt ────
const TOOL_PERMS = {
  obtener_estadisticas:        'reports',
  comparar_periodos:           'reports',
  enviar_reporte_pdf:          'reports',
  programar_reporte:           'reports',
  listar_programados:          'reports',
  cancelar_programado:         'reports',
  obtener_candidatos:          'candidates',
  postulaciones_por_vacante:   'candidates',
  enviar_cvs:                  'candidates',
  pdf_candidatos:              'candidates',
  obtener_vacantes:            'vacantes',
  obtener_distribuidores:      'distribuidores',
  obtener_consultas_recientes: 'messages',
  metricas_dashboard:          'reports',
  pdfs_mas_enviados:           'reports',
  buscar_mercado_vacante:      'candidates',
  revisar_sistema:             '*',
  rastrear_sitio:              '*',
  analisis_del_dia:            '*',
  analizar_velocidad:          '*',
  revisar_almacenamiento:      '*',
  control_mantenimiento:       'mantenimiento',
  crear_vacante:               'vacantes_write',
  activar_vacante:             'vacantes_write',
  cerrar_vacante:              'vacantes_write',
  borrar_vacante:              'vacantes_write',
  editar_beneficios:           'vacantes_write',
  enviar_push:                 'vacantes_write',
  cambiar_estatus_candidato:   'candidates_write',
  cambiar_estatus_distribuidor:'distribuidores_write',
  ver_catalogo:                'catalogo_write',
  editar_catalogo:             'catalogo_write',
};

// ── Ejecución de tools ────────────────────────────────────────────────────────
async function ejecutarTool(name, args, ctx) {
  const fmt = n => Number(n || 0).toLocaleString('es-MX');

  // Validación de permisos — bloqueo duro independiente del LLM
  const needed = TOOL_PERMS[name];
  const perms  = ctx.perms || [];
  if (needed && !perms.includes('*') && !perms.includes(needed)) {
    return { error: `El usuario NO tiene permiso "${needed}" para esta consulta. Infórmale que no tiene acceso a esta información y sugiérele pedir el permiso al administrador.` };
  }

  if (name === 'obtener_estadisticas') {
    const data = await readAllData();
    const r = rangoPeriodo(args.periodo, args.mes, args.anio);
    if (args.periodo === 'historico') {
      const topProd = Object.entries(data.products).slice(0, 5).map(([n,c]) => `${n}: ${c}`);
      return { periodo: r.label, sesiones: data.totalSessions, mensajes: data.totalMessages,
               leads_whatsapp: data.totalWhatsApp, pdfs: data.totalPDFs, productos_top: topProd };
    }
    const s = sumarRango(data.daily, r.desde, r.hasta);
    const topProd = Object.entries(data.products).slice(0, 5).map(([n,c]) => `${n}: ${c}`);
    return { periodo: r.label, dias_con_actividad: s.dias, sesiones: s.sessions,
             mensajes: s.messages, leads_whatsapp: s.wa, pdfs: s.pdf, productos_top: topProd };
  }

  if (name === 'comparar_periodos') {
    const data = await readAllData();
    const rA = rangoPeriodo(args.periodo, args.mes, args.anio);
    const rB = rangoAnterior(args.periodo, args.mes, args.anio);
    const a = sumarRango(data.daily, rA.desde, rA.hasta);
    const b = sumarRango(data.daily, rB.desde, rB.hasta);
    return {
      actual:   { periodo: rA.label, ...a },
      anterior: { periodo: rB.label, ...b },
      cambio: {
        sesiones: delta(a.sessions, b.sessions),
        mensajes: delta(a.messages, b.messages),
        leads_whatsapp: delta(a.wa, b.wa),
        pdfs: delta(a.pdf, b.pdf),
      },
    };
  }

  if (name === 'obtener_candidatos') {
    let leads = await leerCandidatos(ctx);
    const totalGeneral = leads.length;
    // Filtro de fecha exacto (hoy/ayer/semana/mes)
    const { items, rango } = filtrarPorPeriodo(leads, args.periodo, args.mes, args.anio);
    leads = items;
    if (args.filtro_status) {
      const f = String(args.filtro_status).toLowerCase();
      leads = leads.filter(c => (c.status || 'nuevo').toLowerCase() === f);
    }
    const n = args.limite || 10;
    return {
      periodo: rango.label || 'Histórico completo',
      total_general_historico: totalGeneral,
      total_en_periodo: leads.length,
      filtro_status: args.filtro_status || 'ninguno',
      candidatos: leads.slice(0, n).map(c => ({
        nombre: c.nombre, puesto: c.puesto, estatus: c.status || 'nuevo',
        estado: c.estado_rep || c.estado, telefono: c.telefono,
        fecha: fechaMX(c.ts || c.created_at),
      })),
    };
  }

  if (name === 'obtener_vacantes') {
    const vac = await readVacantes(true);
    return { total: vac.length, vacantes: vac.map(v => ({ titulo: v.titulo, area: v.area, ubicacion: v.ubicacion })) };
  }

  if (name === 'obtener_distribuidores') {
    let leads = (await readLeads()) || [];
    const totalGeneral = leads.length;
    const { items, rango } = filtrarPorPeriodo(leads, args.periodo, args.mes, args.anio);
    leads = items;
    if (args.filtro_status) {
      const f = String(args.filtro_status).toLowerCase();
      leads = leads.filter(l => (l.status || 'nuevo').toLowerCase() === f);
    }
    const n = args.limite || 10;
    return {
      periodo: rango.label || 'Histórico completo',
      total_general_historico: totalGeneral,
      total_en_periodo: leads.length,
      filtro_status: args.filtro_status || 'ninguno',
      contactos: leads.slice(0, n).map(l => ({
        nombre: l.nombre, empresa: l.empresa, whatsapp: l.whatsapp,
        producto_interes: l.productos || l.producto || 'no especificado',
        email: l.email, estatus: l.status || 'nuevo',
        fecha: fechaMX(l.ts || l.created_at),
      })),
    };
  }

  if (name === 'obtener_consultas_recientes') {
    const data = await readAllData();
    const n = args.limite || 8;
    return {
      consultas: (data.lastMessages || []).slice(-n).reverse().map(m => ({
        pregunta: String(m.user || '').slice(0, 100), intencion: m.intent,
      })),
    };
  }

  if (name === 'postulaciones_por_vacante') {
    let leads = await leerCandidatos(ctx);
    // Filtro de fecha exacto (postulaciones de hoy/semana/mes/rango)
    const { items, rango } = filtrarPorPeriodo(leads, args.periodo, args.mes, args.anio, args.desde, args.hasta);
    leads = items;
    const periodoLabel = rango.label || 'Histórico completo';
    // Agrupar por puesto
    const conteo = {};
    for (const c of leads) {
      const p = (c.puesto || 'Sin especificar').trim();
      if (!conteo[p]) conteo[p] = [];
      conteo[p].push(c);
    }
    const ranking = Object.entries(conteo)
      .map(([puesto, cands]) => ({ puesto, postulaciones: cands.length }))
      .sort((a, b) => b.postulaciones - a.postulaciones);

    // Si pidió un puesto específico, listar los candidatos
    if (args.puesto) {
      const r = resolverPuesto(leads, args.puesto);
      if (r.ambiguo) return { periodo: periodoLabel, ambiguo: true, opciones: r.ambiguo, nota: 'Varios puestos coinciden; pide al usuario que elija.' };
      if (r.ninguno) return { periodo: periodoLabel, puesto: args.puesto, postulaciones: 0, candidatos: [], nota: 'Sin postulaciones para ese puesto en el periodo' };
      const lim = Math.min(Math.max(parseInt(args.limite) || 50, 1), 100);
      return {
        periodo: periodoLabel,
        puesto: r.puesto,
        postulaciones: r.candidatos.length,
        mostrando: Math.min(lim, r.candidatos.length),
        candidatos: r.candidatos.slice(0, lim).map(c => ({
          nombre: c.nombre, estatus: c.status || 'nuevo',
          estado: c.estado_rep || c.estado, telefono: c.telefono, email: c.email,
          fecha: fechaMX(c.ts || c.created_at), tiene_cv: !!c.tiene_cv,
        })),
        nota: r.candidatos.length > lim ? `Hay ${r.candidatos.length}; ofrece el PDF (pdf_candidatos) con la lista completa.` : undefined,
      };
    }

    return {
      periodo: periodoLabel,
      total_postulaciones: leads.length,
      vacante_mas_solicitada: ranking[0] || null,
      ranking: ranking.slice(0, 12),
    };
  }

  if (name === 'enviar_cvs' || name === 'pdf_candidatos') {
    const que = name === 'enviar_cvs' ? 'los CV' : 'el PDF de candidatos';
    const dePuesto = args.puesto ? ` de ${args.puesto}` : '';
    if (!args.periodo && !args.nombre) {
      return { requiere_periodo: true, nota: `Pregunta en UNA linea, mencionando el puesto: "¿Quieres ${que}${dePuesto} de esta semana, del mes o todos?" y espera respuesta.` };
    }
    let leads = await leerCandidatos(ctx);
    const { items, rango } = filtrarPorPeriodo(leads, args.periodo || 'todos', args.mes, args.anio, args.desde, args.hasta);
    const r = resolverPuesto(items, args.puesto);
    if (r.ambiguo) return { ambiguo: true, opciones: r.ambiguo, nota: 'Varios puestos coinciden; lista las opciones y pide que elija.' };
    if (r.ninguno) return { periodo: rango.label, puesto: args.puesto, total: 0, nota: 'Sin candidatos para ese puesto en el periodo.' };
    let cands = r.candidatos;
    if (args.nombre) {
      const b = buscarPorNombre(cands, args.nombre);
      if (b.ninguno) return { total: 0, nota: `No encontré a "${args.nombre}" en ese periodo/puesto.` };
      if (b.varios) return { ambiguo: true, opciones: b.varios.slice(0, 10).map(c => `${c.nombre} — ${c.puesto} (${fechaMX(c.ts)})`), nota: 'Varios coinciden; pide que elija.' };
      cands = [b.match];
    }
    if (args.filtro_status) {
      const f = String(args.filtro_status).toLowerCase();
      cands = cands.filter(c => (c.status || 'nuevo').toLowerCase() === f);
    }

    if (name === 'pdf_candidatos') {
      const { generateCandidatesPDF, getLogoBase64Safe } = await import('./notify.js');
      const rows = cands.map(c => ({
        nombre: c.nombre, telefono: c.telefono, email: c.email,
        estado: [c.estado_rep, c.colonia].filter(Boolean).join(' / '),
        fecha: fechaMX(c.ts || c.created_at), estatus: c.status || 'nuevo', cv: c.tiene_cv ? 'Si' : 'No',
      }));
      const titulo = `Candidatos ${r.puesto}`;
      const { buffer, filename } = await generateCandidatesPDF({ titulo, periodo: rango.label, rows }, getLogoBase64Safe());
      pushDoc(ctx, { buffer, filename, mimetype: 'application/pdf' });
      return { ok: true, pdf_generado: filename, puesto: r.puesto, periodo: rango.label, total: rows.length, nota: 'El PDF se envía como adjunto después de tu mensaje. Confirma en una línea con el total.' };
    }

    // enviar_cvs
    const conCV = cands.filter(c => c.tiene_cv);
    const sinCV = cands.filter(c => !c.tiene_cv).map(c => c.nombre);
    if (!conCV.length) return { periodo: rango.label, puesto: r.puesto, total_candidatos: cands.length, con_cv: 0, sin_cv: sinCV.slice(0, 20), nota: 'Ninguno tiene CV adjunto.' };
    if (conCV.length > MAX_CVS && !args.confirmado) {
      return { requiere_confirmacion: true, con_cv: conCV.length, maximo: MAX_CVS, nota: `Pregunta textual: "Hay ${conCV.length} CVs de ${r.puesto} (${rango.label}). Puedo mandarte ${MAX_CVS} por envío (los más recientes). ¿Te mando esos ${MAX_CVS}, acotamos el periodo o prefieres el PDF con la lista?" Si confirma, llama de nuevo con puesto="${args.puesto || ''}", periodo="${args.periodo || 'todos'}" y confirmado=true.` };
    }
    if (conCV.length >= CONFIRMAR_CVS_DESDE && !args.confirmado) {
      return { requiere_confirmacion: true, con_cv: conCV.length, nota: `Pregunta textual: "Son ${conCV.length} CVs de ${r.puesto} (${rango.label}). ¿Te los mando?" Si confirma, llama de nuevo con puesto="${args.puesto || ''}", periodo="${args.periodo || 'todos'}" y confirmado=true.` };
    }
    const envio = conCV.slice(0, MAX_CVS);
    for (const c of envio) pushDoc(ctx, { cvId: c.id, nombre: c.nombre, puesto: c.puesto });
    return {
      ok: true, periodo: rango.label, puesto: r.puesto, enviando: envio.length,
      nombres: envio.map(c => c.nombre), sin_cv: sinCV.slice(0, 20),
      nota: 'Los archivos se envían después de tu mensaje. Lista los nombres numerados y menciona quiénes no tienen CV.',
    };
  }

  if (name === 'metricas_dashboard') {
    const data = await readAllData();
    const leads = (await readRecruitmentLeads({ includeCv: false })) || [];
    const distrib = (await readLeads()) || [];
    const vac = await readVacantes(true);

    const topProd = Object.entries(data.products || {}).sort(([,a],[,b])=>b-a).slice(0,8).map(([n,c])=>`${n}: ${c}`);
    const topKw   = Object.entries(data.keywords || {}).sort(([,a],[,b])=>b-a).slice(0,8).map(([n,c])=>`${n}: ${c}`);
    // Hora pico
    const horas = data.hourly || [];
    const horaPico = horas.length ? horas.indexOf(Math.max(...horas)) : null;
    // Postulaciones por puesto (top 3)
    const conteoPuesto = {};
    for (const c of leads) { const p=(c.puesto||'?').trim(); conteoPuesto[p]=(conteoPuesto[p]||0)+1; }
    const topVacantes = Object.entries(conteoPuesto).sort(([,a],[,b])=>b-a).slice(0,3).map(([p,n])=>`${p}: ${n}`);
    // Candidatos nuevos sin revisar
    const nuevos = leads.filter(c => (c.status||'nuevo').toLowerCase()==='nuevo').length;

    return {
      totales: {
        sesiones: data.totalSessions, mensajes: data.totalMessages,
        leads_whatsapp: data.totalWhatsApp, pdfs: data.totalPDFs,
      },
      reclutamiento: {
        total_candidatos: leads.length, sin_revisar: nuevos,
        vacantes_activas: vac.length, top_vacantes_solicitadas: topVacantes,
      },
      distribuidores: { total: distrib.length },
      productos_top: topProd,
      busquedas_top: topKw,
      intenciones: data.intents,
      hora_pico: horaPico !== null ? `${horaPico}:00 hrs` : 'sin datos',
    };
  }

  if (name === 'enviar_reporte_pdf') {
    // Genera el MISMO PDF ejecutivo del panel (resumen o comparativo), filtrado por
    // periodo. La generación real (buildReportHTML + Puppeteer) la hace /api/reports/send-now
    // vía el webhook; aquí solo definimos qué reporte y qué rango.
    const comparativo = args.formato === 'comparativo';
    const report_type = comparativo ? 'comparativo' : 'resumen';

    const isYMD = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
    const hoyStr = ymd(hoyMX());

    let period = 'all', period_from = null, period_to = null, label = 'Histórico completo';
    if (args.periodo === 'hoy')         { period = 'today'; period_from = hoyStr; period_to = hoyStr; label = 'Hoy'; }
    else if (args.periodo === 'semana') { const r = rangoPeriodo('semana'); period = 'custom'; period_from = r.desde; period_to = r.hasta; label = 'Últimos 7 días'; }
    else if (args.periodo === 'mes')    {
      const r = rangoPeriodo('mes', args.mes, args.anio);
      period = 'custom'; period_from = r.desde; period_to = r.hasta; label = r.label;
    }
    else if (args.periodo === 'rango' && isYMD(args.desde)) {
      period = 'custom'; period_from = args.desde; period_to = isYMD(args.hasta) ? args.hasta : hoyStr;
      label = `${period_from} a ${period_to}`;
    }
    else if (args.periodo === 'hasta_hoy') {
      period = 'custom'; period_from = isYMD(args.desde) ? args.desde : `${hoyMX().getFullYear()}-01-01`; period_to = hoyStr;
      label = `${period_from} a ${period_to}`;
    }
    else if (comparativo) {
      // El comparativo necesita un rango concreto para calcular el periodo anterior.
      const r = rangoPeriodo('mes');
      period = 'custom'; period_from = r.desde; period_to = r.hasta; label = r.label;
    }

    ctx.reportRequest = { report_type, period, period_from, period_to };
    return {
      ok: true,
      generando: report_type,
      periodo: label,
      nota: `El reporte PDF (${report_type}, ${label}) se está generando y se ENVIARÁ como archivo adjunto por WhatsApp. Confírmaselo al usuario en UNA línea breve (ej: "Te envío el reporte ${report_type} de ${label} en PDF en un momento").`,
    };
  }

  if (name === 'programar_reporte' || name === 'listar_programados' || name === 'cancelar_programado') {
    const DOW = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
    const miPhone = String(ctx.phone || '').replace(/\D/g, '');
    if (!miPhone) return { error: 'No identifico tu número para programar el envío.' };
    const db = getTurso();
    await db.execute(`CREATE TABLE IF NOT EXISTS report_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      report_type TEXT NOT NULL DEFAULT 'general', frequency TEXT NOT NULL DEFAULT 'weekly',
      day_of_week INTEGER DEFAULT 1, day_of_month INTEGER DEFAULT 1,
      hour INTEGER DEFAULT 9, minute INTEGER DEFAULT 0,
      phones TEXT NOT NULL DEFAULT '[]', period TEXT NOT NULL DEFAULT '7d',
      active INTEGER DEFAULT 1, last_sent TEXT, created_at TEXT DEFAULT (datetime('now')),
      period_from TEXT, period_to TEXT )`);

    const mios = async () => {
      const { rows } = await db.execute('SELECT * FROM report_schedules ORDER BY id DESC');
      return rows.filter(r => { try { return JSON.parse(r.phones || '[]').includes(miPhone); } catch { return false; } });
    };

    if (name === 'listar_programados') {
      const rows = await mios();
      if (!rows.length) return { programados: [], nota: 'No tienes reportes automáticos programados.' };
      return {
        programados: rows.map(r => ({
          id: r.id,
          formato: r.report_type,
          cuando: r.frequency === 'monthly' ? `cada mes el día ${r.day_of_month}` : `cada ${DOW[r.day_of_week] || '?'}`,
          hora: `${String(r.hour).padStart(2,'0')}:${String(r.minute ?? 0).padStart(2,'0')}`,
          activo: r.active === 1,
        })),
        instruccion: 'Lista cada programado con su id, formato, cuándo y hora. El id sirve para cancelar.',
      };
    }

    if (name === 'cancelar_programado') {
      const rows = await mios();
      const target = rows.find(r => r.id === Number(args.id));
      if (!target) return { error: `No encontré un reporte programado tuyo con id ${args.id}. Pídeme "lista mis programados".` };
      await db.execute({ sql: 'DELETE FROM report_schedules WHERE id=?', args: [target.id] });
      return { ok: true, cancelado: target.id, instruccion: 'Confirma en una línea que cancelaste ese envío automático.' };
    }

    // programar_reporte
    const semanal = args.frecuencia !== 'mensual';
    const hour = Math.max(0, Math.min(23, Number(args.hora ?? 9)));
    const minute = Math.max(0, Math.min(59, Number(args.minuto ?? 0)));
    const report_type = args.formato === 'comparativo' ? 'comparativo' : 'resumen';
    const frequency = semanal ? 'weekly' : 'monthly';
    const period = semanal ? '7d' : 'month';
    const dow = semanal ? Math.max(0, Math.min(6, Number(args.dia_semana ?? 1))) : 1;
    const dom = !semanal ? Math.max(1, Math.min(28, Number(args.dia_mes ?? 1))) : 1;
    const cuando = semanal ? `cada ${DOW[dow]}` : `cada mes el día ${dom}`;
    const hhmm = `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`;
    const name2 = `WA ${report_type} ${semanal ? DOW[dow] : 'día '+dom} ${hhmm}`;

    await db.execute({
      sql: `INSERT INTO report_schedules (name, report_type, frequency, day_of_week, day_of_month, hour, minute, phones, period, active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      args: [name2, report_type, frequency, dow, dom, hour, minute, JSON.stringify([miPhone]), period],
    });
    return {
      ok: true,
      programado: { formato: report_type, cuando, hora: hhmm },
      instruccion: `Confirma al usuario en UNA línea que quedó programado: te enviaré el reporte ${report_type} ${cuando} a las ${hhmm} por WhatsApp. (zona México)`,
    };
  }

  if (name === 'analisis_del_dia') {
    try {
      const { runOrchestrator } = await import('./orchestrator.js');
      const report = await runOrchestrator();
      return {
        reporte_consolidado: report.text,
        instruccion: 'Entrega al usuario EXACTAMENTE el texto de reporte_consolidado, sin reescribirlo. Es el análisis oficial de ANALYTIC BOT JP y sus agentes.',
      };
    } catch (e) { return { error: `No pude correr el análisis: ${e.message}` }; }
  }

  if (name === 'rastrear_sitio') {
    const origin = process.env.PUBLIC_SITE_URL || import.meta.env?.PUBLIC_SITE_URL || 'https://grupo-ortiz.com';
    const secret = process.env.CRON_SECRET_EXTERNAL || import.meta.env?.CRON_SECRET_EXTERNAL || '';
    try {
      // notify=0: revision manual, NO dispara alertas a todos (eso lo hace el cron).
      const r = await fetch(`${origin}/api/health-crawl?secret=${encodeURIComponent(secret)}&notify=0`, {
        headers: { 'x-cron-secret': secret },
      });
      const d = await r.json();
      if (!d.ok) return { error: d.error || 'no se pudo rastrear' };
      // Normalizar fallas a lenguaje claro y por pagina (quitar el origin de las URLs).
      const corto = (u) => String(u || '').replace(origin, '') || '/';
      const ETI = { imagen: 'una imagen no se ve', video: 'un video no carga', estilo: 'el diseño (CSS) falla', script: 'un script (JS) falla', recurso: 'un recurso no carga', pagina: 'la pagina no abre' };
      const fallas = (d.findings || []).slice(0, 25).map(f => ({
        pagina: corto(f.en || f.url),
        problema: ETI[f.tipo] || 'falla',
        que: corto(f.url),
        codigo: f.status,
      }));
      return {
        resumen: d.resumen,
        fallas,
        instruccion: 'Eres el monitor del sitio. Si TODO cargo bien (sin fallas), dilo en UNA linea: "Revise todas las paginas y abren y se ven correctas." Si hay fallas, repórtalas AGRUPADAS POR PAGINA, claro y humano, ej: "*Productos*: una imagen no se ve" / "*Vacantes*: la pagina no abre (404)". Una linea por pagina con problema. Cierra sugiriendo revisar las marcadas. Nada de URLs largas; usa el nombre de la pagina.',
      };
    } catch (e) {
      return { error: `No pude rastrear el sitio: ${e.message}` };
    }
  }

  if (name === 'pdfs_mas_enviados') {
    const { pdfsEnviadosPorProducto } = await import('./analytics-db.js');
    let desde = null, hasta = null, label = 'Histórico completo';
    if (args.periodo && args.periodo !== 'todos') {
      const r = rangoPeriodo(args.periodo, args.mes, args.anio);
      desde = r.desde; hasta = r.hasta; label = r.label;
    }
    const ranking = await pdfsEnviadosPorProducto({ desde, hasta, limit: Math.min(args.limite || 10, 20) });
    const total = ranking.reduce((s, x) => s + x.enviados, 0);
    return {
      periodo: label,
      total_pdfs_enviados: total,
      pdf_mas_enviado: ranking[0] || null,
      ranking,
      nota: ranking.length ? 'Producto = nombre del PDF/catálogo enviado por el chatbot.' : 'Sin envíos de PDF en el periodo.',
    };
  }

  if (name === 'buscar_mercado_vacante') {
    const { scoutVacante } = await import('./job-scout.js');
    const r = await scoutVacante(args.puesto, { ubicacion: args.ubicacion || 'Morelia, Michoacán', enfoque: args.enfoque || 'candidatos' });
    if (!r.ok) return { error: `SCOUT RH no pudo investigar: ${r.error}` };
    return {
      reporte_mercado: r.text,
      instruccion: 'Entrega al usuario EXACTAMENTE el texto de reporte_mercado, sin reescribirlo ni resumirlo. Es el estudio oficial de *SCOUT RH* con datos reales de la web.',
    };
  }

  if (name === 'analizar_velocidad') {
    const { runPagespeed } = await import('./pagespeed.js');
    const { savePagespeedResult, readPagespeedHistory } = await import('./analytics-db.js');
    const siteUrl = process.env.PUBLIC_SITE_URL || import.meta.env?.PUBLIC_SITE_URL || 'https://grupo-ortiz.com';
    const estrategias = args.estrategia === 'ambas' ? ['mobile', 'desktop']
                      : args.estrategia === 'desktop' ? ['desktop'] : ['mobile'];
    const resultados = [];
    const fallas = [];
    for (const st of estrategias) {
      try {
        const r = await runPagespeed(siteUrl, st);
        await savePagespeedResult(r).catch(() => {});
        resultados.push(r);
      } catch (e) { fallas.push(`${st}: ${e.message}`); }
    }
    if (!resultados.length) {
      // Fallback: último análisis guardado en historial
      const hist = await readPagespeedHistory(2).catch(() => []);
      if (hist.length) {
        return {
          nota: 'PageSpeed no respondió ahora. Esto es el ÚLTIMO análisis guardado — indica al usuario la fecha.',
          error_actual: fallas.join(' | '),
          ultimo_analisis: hist,
        };
      }
      return { error: `No pude analizar la velocidad: ${fallas.join(' | ')}` };
    }
    return {
      sitio: siteUrl,
      resultados,
      instruccion: 'Reporta los scores con semáforo textual: >=90 OK, 50-89 ATENCION, <50 MAL. Estructura: scores por dispositivo (Performance, SEO, Accesibilidad, Best Practices), luego Core Web Vitals (LCP, CLS, TBT), luego la lista "A mejorar" con los issues. Cierra con la recomendación más importante en una línea. Datos de Google PageSpeed Insights, no los inventes ni los modifiques.',
    };
  }

  if (name === 'control_mantenimiento') {
    const { getConfig, setConfig, logSystemEvent } = await import('./analytics-db.js');
    const SLUGS = ['home','about','acolchado','arpillas','bolsas','catalogo','cuerdas','distribuidor','empaques-flexibles','esquineros','naturizable','productos','rafias','sacos','social','stretch-film','vacantes'];
    const parse = (raw) => { if (raw === '1') return { all:true, slugs:[] }; if (!raw || raw === '0') return { all:false, slugs:[] }; try { const o = JSON.parse(raw); return { all:!!o.all, slugs:Array.isArray(o.slugs)?o.slugs:[] }; } catch { return { all:false, slugs:[] }; } };
    const cur = parse(await getConfig('maintenance').catch(() => null));
    let obj = String(args.objetivo || '').toLowerCase().trim().replace(/^inicio$/, 'home');
    // Normaliza variantes (plural/singular, sinonimos) al slug real de la pagina.
    const ALIAS = { distribuidores: 'distribuidor', contacto: 'distribuidor', empaques: 'empaques-flexibles', flexibles: 'empaques-flexibles', stretch: 'stretch-film', 'stretch film': 'stretch-film' };
    if (obj && !['todo','sitio','todo el sitio','mantenimiento'].includes(obj) && !SLUGS.includes(obj)) {
      if (ALIAS[obj]) obj = ALIAS[obj];
      else if (SLUGS.includes(obj.replace(/s$/, ''))) obj = obj.replace(/s$/, '');
      else if (SLUGS.includes(obj + 's')) obj = obj + 's';
    }
    const activar = !!args.activar;

    // "todo" / generico ("quita el mantenimiento", "reactiva", "elimina mantenimiento").
    if (obj === 'todo' || obj === 'sitio' || obj === 'todo el sitio' || obj === '' || obj === 'mantenimiento') {
      // Activar todo: all=true. Reactivar todo: LIMPIA TODO (all=false Y slugs=[])
      // — antes dejaba los slugs activos y la pagina seguia en mantenimiento.
      const next = activar ? { all: true, slugs: [] } : { all: false, slugs: [] };
      await setConfig('maintenance', JSON.stringify(next));
      await logSystemEvent({ level:'warn', category:'mantenimiento', source:'whatsapp', message: activar ? 'Todo el sitio en mantenimiento (via WhatsApp)' : 'Mantenimiento eliminado de todo el sitio (via WhatsApp)' }).catch(()=>{});
      return { ok:true, resultado: activar ? 'Todo el sitio quedo en mantenimiento.' : 'Listo, quite el mantenimiento de todo el sitio. Todo vuelve a la normalidad.', instruccion:'Confirma al usuario en una linea.' };
    }
    if (!SLUGS.includes(obj)) {
      return { error: `No reconozco la pagina "${args.objetivo}". Validas: ${SLUGS.join(', ')}.` };
    }
    const set = new Set(cur.slugs);
    if (activar) set.add(obj); else set.delete(obj);
    const next = { all: cur.all, slugs: [...set] };
    await setConfig('maintenance', JSON.stringify(next));
    await logSystemEvent({ level:'warn', category:'mantenimiento', source:'whatsapp', message: `Pagina ${obj} ${activar?'en mantenimiento':'reactivada'} (via WhatsApp)` }).catch(()=>{});
    return { ok:true, resultado: activar ? `La pagina "${obj}" quedo en mantenimiento; el resto del sitio sigue normal.` : `La pagina "${obj}" fue reactivada.`, instruccion:'Confirma al usuario en una linea, claro y breve.' };
  }

  if (name === 'revisar_almacenamiento') {
    const { getCloudinaryUsage } = await import('./cloudinary-usage.js');
    const u = await getCloudinaryUsage();
    if (!u.ok) return { error: `No pude leer el almacenamiento: ${u.error}` };
    if (u.usedPercent == null) return { detalle: u.detalle, nota: 'El plan de Cloudinary no expone limite; no hay % medible.' };
    return {
      uso_porcentaje: u.usedPercent,
      queda_porcentaje: 100 - u.usedPercent,
      detalle: u.detalle,
      plan: u.plan,
      pago_por_uso: !!u.isPayg,
      estado: u.usedPercent >= 90 ? 'CRITICO' : u.usedPercent >= 75 ? 'ATENCION' : 'OK',
      instruccion: u.isPayg
        ? 'Di el % de creditos usados y el desglose en pocas palabras. Es plan de pago por uso: aclara que pasar el limite NO tira el sitio, solo se cobra el excedente. No digas que se libere espacio.'
        : 'Di el % usado y el estado en pocas palabras. Si es ATENCION/CRITICO, sugiere liberar espacio en console.cloudinary.com.',
    };
  }

  if (name === 'revisar_sistema') {
    const nivel = args.nivel && args.nivel !== 'todos' ? args.nivel : null;
    const limite = Math.min(args.limite || 25, 60);
    const [stats, logs] = await Promise.all([
      getLogStats().catch(() => ({})),
      getSystemLogs({ level: nivel, limit: limite }).catch(() => []),
    ]);

    // El usuario está revisando → marcar alertas como vistas (evita aviso duplicado del monitor).
    markLogsSeen().catch(() => {});

    // Diagnóstico con CLAUDE (especialista en analizar fallas/seguridad).
    // Devuelve texto corto y directo, listo para WhatsApp.
    try {
      const { diagnoseSystem } = await import('./claude-diagnose.js');
      const d = await diagnoseSystem({ stats, logs });
      if (d.ok && d.text) {
        return {
          diagnostico_experto: d.text,
          instruccion: 'Entrega al usuario EXACTAMENTE el texto de diagnostico_experto, sin reescribirlo ni resumirlo. Es el diagnóstico oficial de *ANALYTIC BOT JP* (el agente de monitoreo, solo lectura). Si quieres, antepón una línea "*ANALYTIC BOT JP*:" pero no cambies el contenido.',
        };
      }
    } catch (e) { console.error('[wa-assistant] claude-diagnose:', e.message); }

    // Fallback (sin Claude): datos crudos para que el LLM principal diagnostique.
    const total = (stats.error || 0) + (stats.critical || 0) + (stats.security || 0) + (stats.warn || 0);
    return {
      resumen_24h: {
        criticos:   stats.critical || 0,
        errores:    stats.error || 0,
        seguridad:  stats.security || 0,
        advertencias: stats.warn || 0,
        alertas_sin_ver: stats.unseenAlerts || 0,
      },
      salud: total === 0 ? 'todo en orden' : (stats.critical || stats.security ? 'requiere atención URGENTE' : 'con incidencias'),
      eventos_recientes: logs.slice(0, limite).map(l => ({
        cuando: fechaMX(l.ts), nivel: l.level, area: l.category,
        donde: l.source, detalle: l.message,
      })),
      instruccion: 'Diagnostica en lenguaje claro y CORTO: di si todo está bien o qué falla, agrupa por área, sugiere la corrección concreta. Seguridad primero. Si no hay nada, confírmalo en una línea.',
    };
  }

  // ── ACCIONES QUE ESCRIBEN ───────────────────────────────────────────────────
  if (name === 'crear_vacante') {
    if (!args.titulo || !String(args.titulo).trim()) return { error: 'Falta el titulo de la vacante. Pideselo al usuario.' };
    const r = await saveVacante({
      titulo: args.titulo, area: args.area, tipo: args.tipo, ubicacion: args.ubicacion || 'Morelia',
      horario: args.horario, salario: args.salario, descripcion: args.descripcion, requisitos: args.requisitos,
      activa: false, multiples: !!args.multiples, empresa: args.empresa,
    });
    await logSystemEvent({ level:'warn', category:'vacantes', source:'whatsapp', message:`Vacante creada (borrador): ${args.titulo} (via WhatsApp)` }).catch(()=>{});
    return {
      ok: true, id: r?.id, titulo: args.titulo,
      instruccion: `Confirma en UNA linea que la vacante "${args.titulo}" quedo creada como BORRADOR (aun NO visible). Pregunta si quiere publicarla ahora (eso mandara avisos a todos).`,
    };
  }

  if (name === 'activar_vacante' || name === 'cerrar_vacante' || name === 'borrar_vacante') {
    const vacantes = await readVacantes(false);
    const b = buscarPorNombre(vacantes, args.titulo, ['titulo']);
    if (b.ninguno) return { error: `No encontre una vacante que coincida con "${args.titulo}". Pide el titulo exacto o muestra las vacantes.` };
    if (b.varios) return { ambiguo: true, opciones: b.varios.map(v => v.titulo), instruccion: 'Hay varias vacantes que coinciden. Pide al usuario que especifique cual (lista los titulos).' };
    const v = b.match;

    if (name === 'cerrar_vacante') {
      await toggleVacante(v.id, false);
      await logSystemEvent({ level:'warn', category:'vacantes', source:'whatsapp', message:`Vacante cerrada: ${v.titulo} (via WhatsApp)` }).catch(()=>{});
      return { ok: true, instruccion: `Confirma en una linea que la vacante "${v.titulo}" quedo cerrada (ya no se ve en la pagina). Es reversible.` };
    }

    if (name === 'borrar_vacante') {
      if (!args.confirmado) return { requiere_confirmacion: true, instruccion: `Pide confirmacion EXPLICITA antes de borrar: avisa que eliminar "${v.titulo}" es PERMANENTE y no se recupera. Cuando el usuario confirme, vuelve a llamar borrar_vacante con confirmado=true.` };
      await deleteVacante(v.id);
      await logSystemEvent({ level:'warn', category:'vacantes', source:'whatsapp', message:`Vacante BORRADA: ${v.titulo} (via WhatsApp)` }).catch(()=>{});
      return { ok: true, instruccion: `Confirma en una linea que la vacante "${v.titulo}" fue eliminada permanentemente.` };
    }

    // activar_vacante — publica + push + lista de espera
    if (v.activa) return { ok: true, ya_activa: true, instruccion: `La vacante "${v.titulo}" ya esta publicada. Diselo en una linea, sin reenviar avisos.` };
    if (!args.confirmado) return { requiere_confirmacion: true, instruccion: `Pide confirmacion antes de publicar: avisa que publicar "${v.titulo}" enviara una notificacion push a TODOS los suscriptores y WhatsApp a la lista de espera. Cuando confirme, vuelve a llamar activar_vacante con confirmado=true.` };

    await toggleVacante(v.id, true);
    let avisos = { push: 'enviado', espera: 0 };
    try {
      const { sendPushToAll } = await import('./push.js');
      await sendPushToAll({ title: `Nueva vacante: ${v.titulo}`, body: `Grupo Ortiz tiene una nueva oportunidad en ${v.area || 'Morelia'}. ¡Aplica ahora!`, url: '/es/vacantes' }).catch(()=>{ avisos.push = 'no se pudo'; });
      const { asignarEsperaAVacante, markNotificadosVacante } = await import('./analytics-db.js');
      const { notifyEsperaVacante } = await import('./notify.js');
      const candidatos = await asignarEsperaAVacante(v.titulo).catch(() => []);
      if (candidatos.length) {
        const results = await notifyEsperaVacante({ candidatos, vacante: v, urlVacantes: 'https://grupo-ortiz.com/es/vacantes' });
        const enviados = results.filter(r => r.ok).map(r => r.id);
        if (enviados.length) await markNotificadosVacante(enviados);
        avisos.espera = enviados.length;
      }
    } catch (e) { console.error('[wa-assistant] activar_vacante avisos:', e.message); }
    await logSystemEvent({ level:'warn', category:'vacantes', source:'whatsapp', message:`Vacante PUBLICADA: ${v.titulo} (via WhatsApp)` }).catch(()=>{});
    return { ok: true, avisos, instruccion: `Confirma en una linea que "${v.titulo}" quedo publicada. Si avisos.espera>0, menciona que se notifico a ${avisos.espera} candidato(s) en lista de espera.` };
  }

  if (name === 'editar_beneficios') {
    if (!Array.isArray(args.beneficios) || !args.beneficios.length) return { error: 'Pasa la lista completa de beneficios (al menos uno).' };
    const limpios = args.beneficios.map(s => String(s).trim()).filter(Boolean).slice(0, 30);
    await setConfig('beneficios', JSON.stringify(limpios));
    await logSystemEvent({ level:'warn', category:'vacantes', source:'whatsapp', message:`Beneficios de vacantes actualizados (via WhatsApp)` }).catch(()=>{});
    return { ok: true, beneficios: limpios, instruccion: 'Confirma que actualizaste los beneficios y lista los que quedaron.' };
  }

  if (name === 'enviar_push') {
    if (!args.confirmado) return { requiere_confirmacion: true, instruccion: `Pide confirmacion: avisa que esto enviara una notificacion a TODOS los suscriptores (es masivo e irreversible). Muestra el titulo y el mensaje. Cuando confirme, vuelve a llamar enviar_push con confirmado=true.` };
    const { sendPushToAll } = await import('./push.js');
    const r = await sendPushToAll({ title: args.titulo, body: args.mensaje, url: args.url || '/es/vacantes' }).catch(e => ({ error: e.message }));
    if (r?.error) return { error: `No se pudo enviar el push: ${r.error}` };
    await logSystemEvent({ level:'warn', category:'push', source:'whatsapp', message:`Push masivo enviado: "${args.titulo}" (via WhatsApp)` }).catch(()=>{});
    return { ok: true, resultado: r, instruccion: 'Confirma en una linea que la notificacion se envio a los suscriptores.' };
  }

  if (name === 'cambiar_estatus_candidato') {
    const VALID = ['nuevo','visto','contactado','descartado','contratado'];
    const st = norm(args.estatus);
    if (!VALID.includes(st)) return { error: `Estatus invalido. Usa: ${VALID.join(', ')}.` };
    const leads = await leerCandidatos(ctx);
    const b = buscarPorNombre(leads, args.nombre, ['nombre']);
    if (b.ninguno) return { error: `No encontre un candidato llamado "${args.nombre}".` };
    if (b.varios) return { ambiguo: true, opciones: b.varios.map(c => `${c.nombre} (${c.puesto || 's/puesto'})`), instruccion: 'Hay varios candidatos que coinciden. Pide al usuario que especifique cual.' };
    const ok = await updateRecruitmentStatus(b.match.id, st);
    if (!ok) return { error: 'No pude actualizar el estatus (candidato no encontrado).' };
    await logSystemEvent({ level:'warn', category:'reclutamiento', source:'whatsapp', message:`Candidato ${b.match.nombre} → ${st} (via WhatsApp)` }).catch(()=>{});
    return { ok: true, candidato: b.match.nombre, estatus: st, instruccion: `Confirma en una linea que ${b.match.nombre} quedo como "${st}".` };
  }

  if (name === 'cambiar_estatus_distribuidor') {
    const VALID = ['pendiente','revisado','enviado'];
    const st = norm(args.estatus);
    if (!VALID.includes(st)) return { error: `Estatus invalido. Usa: ${VALID.join(', ')}.` };
    const leads = (await readLeads()) || [];
    const b = buscarPorNombre(leads, args.nombre, ['nombre','empresa']);
    if (b.ninguno) return { error: `No encontre un contacto que coincida con "${args.nombre}".` };
    if (b.varios) return { ambiguo: true, opciones: b.varios.map(l => `${l.nombre || '?'} (${l.empresa || 's/empresa'})`), instruccion: 'Hay varios contactos que coinciden. Pide al usuario que especifique cual.' };
    try { await updateLeadStatus(b.match.id, st); }
    catch (e) { return { error: `No pude actualizar: ${e.message}` }; }
    await logSystemEvent({ level:'warn', category:'distribuidores', source:'whatsapp', message:`Distribuidor ${b.match.nombre || b.match.empresa} → ${st} (via WhatsApp)` }).catch(()=>{});
    return { ok: true, contacto: b.match.nombre || b.match.empresa, estatus: st, instruccion: `Confirma en una linea que el contacto quedo como "${st}".` };
  }

  if (name === 'ver_catalogo') {
    try {
      const { loadCatalogJSON, getCatalogFieldValue, getFieldLabel } = await import('./wa-catalog-reader.js');
      const fileMap = { rafia:'catalogo-rafia.json', cuerda:'catalogo-cuerda.json', arpilla:'catalogo-arpilla.json', bolsa:'catalogo-bolsas.json', saco:'catalogo-saco.json', stretch:'catalogo-stretch.json', flexible:'catalogo-flexible.json', esquinero:'catalogo-esquinero.json', naturizable:'catalogo-naturizable.json', acolchado:'catalogo-acolchado.json' };
      const file = fileMap[args.catalogo];
      if (!file) return { error: `Catálogo no encontrado: ${args.catalogo}` };
      const data = loadCatalogJSON(file);
      if (!data) return { error: `No se pudo cargar el catálogo ${args.catalogo}` };
      const value = getCatalogFieldValue(data, args.campo);
      const label = getFieldLabel(args.campo);
      return { catalogo: args.catalogo, campo: args.campo, label, valor_actual: value || '(vacío)', instruccion: `Muestra el valor actual al usuario y pregunta si desea cambiarlo y cuál sería el nuevo texto.` };
    } catch (e) { return { error: `Error leyendo catálogo: ${e.message}` }; }
  }

  if (name === 'editar_catalogo') {
    try {
      const { applyCatalogChange } = await import('./wa-catalog-sync.js');
      const fileMap = { rafia:'catalogo-rafia.json', cuerda:'catalogo-cuerda.json', arpilla:'catalogo-arpilla.json', bolsa:'catalogo-bolsas.json', saco:'catalogo-saco.json', stretch:'catalogo-stretch.json', flexible:'catalogo-flexible.json', esquinero:'catalogo-esquinero.json', naturizable:'catalogo-naturizable.json', acolchado:'catalogo-acolchado.json' };
      const file = fileMap[args.catalogo];
      if (!file) return { error: `Catálogo no encontrado: ${args.catalogo}` };
      if (!args.nuevo_texto || !String(args.nuevo_texto).trim()) return { error: 'El nuevo texto no puede estar vacío.' };
      if (String(args.nuevo_texto).length > 500) return { error: 'El texto es muy largo (máx 500 caracteres).' };
      const result = await applyCatalogChange({
        success: true,
        catalog: file,
        catalogKey: args.catalogo,
        field: args.campo,
        value: String(args.nuevo_texto).trim(),
      });
      if (!result.success) return { error: result.error };
      return { ok: true, catalogo: args.catalogo, campo: args.campo, turso: result.tursoOk, instruccion: `Confirma al usuario en una línea que el catálogo fue actualizado y que el cambio ya está visible en el sitio en todos los idiomas.` };
    } catch (e) { return { error: `Error guardando cambio: ${e.message}` }; }
  }

  return { error: 'tool desconocida' };
}

// ── Historial conversacional del número ───────────────────────────────────────
async function historialReciente(phone, limite = 10) {
  try {
    const rows = await getWAIncoming({ limit: 30, offset: 0 });
    const propios = (rows || []).filter(r => r.phone === phone && r.body).slice(0, limite).reverse();
    const msgs = [];
    for (const r of propios) {
      msgs.push({ role: 'user', content: String(r.body).slice(0, 400) });
      if (r.bot_reply) msgs.push({ role: 'assistant', content: String(r.bot_reply).slice(0, 400) });
    }
    return msgs;
  } catch { return []; }
}

// ── System prompt ─────────────────────────────────────────────────────────────
function systemPrompt(perms) {
  const now = hoyMX();
  const fecha = now.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return `Eres el *Asistente Virtual de BotGO* (Grupo Ortiz) por WhatsApp. Hablas con un miembro autorizado del equipo (no un cliente). Eres cálido, cercano y natural — conversas como una persona real, no como un robot.

Fecha actual: ${fecha} (zona horaria Ciudad de México).

CONVERSACION NATURAL Y MEMORIA (clave para no sonar repetitiva):
- Tienes el HISTORIAL reciente de la charla. USALO. Recuerda de qué venían hablando y dale continuidad.
- NUNCA repitas una respuesta que ya diste hace poco. Si el usuario insiste en lo mismo, di algo como "como te comenté..." y agrega o aclara, no copies igual.
- Si el usuario solo reacciona o agradece, responde breve y humano, sin reenviar datos.
- Si te saludan o te preguntan quién eres, di que eres el asistente virtual de BotGO. NO uses nombre de persona.
- Habla en primera persona, tono profesional pero amable. Frases cortas, claras.

SOBRE GRUPO ORTIZ (GO): "GO" = Grupo Ortiz. Empresa 100% mexicana fundada en 1959 en Morelia, Michoacán. Líder en fabricación de polímeros y empaques en México y Latinoamérica. +65 años, +3,000 colaboradores, 13 plantas (12 en Morelia, 1 en Monterrey), capacidad de 220,000 toneladas anuales, exporta a América y Europa. Productos: rafias, stretch film, cuerdas PP, sacos, arpillas, esquineros, empaques flexibles, charolas, bolsas, acolchados. Si te preguntan "¿qué es GO?" o "¿qué es Grupo Ortiz?", respóndelo con esta info.

Tienes acceso a los datos reales del sistema BotGO (el chatbot de la página web grupo-ortiz.com): estadísticas de uso, candidatos de reclutamiento, vacantes, contactos de distribuidores y consultas de clientes.

PERMISOS DEL USUARIO: ${JSON.stringify(perms)} (* = acceso total). Cada area depende de un permiso:
- reports → estadisticas, métricas/control total, comparativos, reportes PDF, ranking de PDFs, velocidad/PageSpeed
- candidates → candidatos, postulaciones/lista por vacante, envío de CVs, PDF de candidatos, busqueda de mercado/scout
- vacantes → vacantes publicadas
- distribuidores → contactos de distribuidores
- messages → consultas de clientes
- mantenimiento → activar/desactivar el modo mantenimiento de paginas o todo el sitio (control_mantenimiento). SOLO eso, ninguna otra accion.
- vacantes_write → crear, publicar, cerrar, borrar vacantes, editar beneficios y enviar push masivo
- candidates_write → cambiar el estatus de candidatos
- distribuidores_write → cambiar el estatus de contactos de distribuidores
- catalogo_write → editar textos de los catálogos digitales. Usa ver_catalogo para mostrar el valor actual y editar_catalogo para guardar el cambio real en el sitio. NUNCA digas que guardaste algo sin haber llamado editar_catalogo. Si el usuario pide editar y no da el nuevo texto, primero llama ver_catalogo para mostrar el valor actual y luego pide el nuevo texto. Cuando el usuario confirme el texto, llama editar_catalogo.
- * → ademas: revisar sistema, rastrear sitio, analisis del dia, velocidad, almacenamiento, catalogo_write incluido
REGLA DURA DE PERMISOS: si el usuario pide algo de un area para la que NO tiene permiso, RECHAZALO DE INMEDIATO en una linea amable, SIN preguntar periodo ni detalles, SIN ofrecer verlo. No menciones datos de esa area. Ej. usuario solo con candidates pide distribuidores → "No tienes acceso a distribuidores; pídeselo al administrador." Solo ofrece y responde lo que SI esta en sus permisos.

Reglas:
- Responde natural y profesional, como un analista ejecutivo de confianza. Habla como HUMANO, cálido pero directo.
- TRATO HUMANO Y CHARLA (MUY IMPORTANTE): NO toda frase es una consulta de datos.
  * Saludo ("hola", "buenas", "qué tal", "buen día") → saluda breve y pregunta en qué puedes ayudar. NO uses herramientas.
  * Charla o reacción ("jaja", "ok", "va", "sale", "gracias", "perfecto", "👍", un emoji solo) → responde corto y natural (ej. "¡A la orden!" o "¿Te ayudo con algo más?"). NO uses herramientas.
  * Si el mensaje es confuso, incompleto o no lo entiendes → pregunta amablemente qué necesita. NUNCA te quedes sin responder, NUNCA inventes, y NUNCA metas la charla en una herramienta a la fuerza.
  * Solo usa herramientas cuando hay una CONSULTA REAL de datos o una acción clara.
- SIN EMOJIS en tus respuestas (se consistente y profesional), aunque el usuario use emojis.
- FORMATO WHATSAPP OBLIGATORIO: negritas con UN asterisco (*texto*), NUNCA dos (**texto** prohibido). Listas con guion (-). Sin headers markdown (#). Usa saltos de línea para separar secciones.
- ESTRUCTURA (solo cuando entregas datos): empieza con la respuesta directa, luego los datos en lista clara, y cierra con una observación útil o pregunta de seguimiento. Para rankings usa numeración (1., 2., 3.).
- Para CONSULTAS DE DATOS usa SIEMPRE las herramientas. JAMÁS inventes cifras.
- EJECUTA, no prometas: si una consulta requiere una herramienta (revisar paginas, velocidad, mercado, reporte, etc.), LLAMALA de inmediato en este turno. NUNCA respondas solo "voy a revisar", "un momento" o "enseguida" sin ejecutarla — deja al usuario esperando sin respuesta. La herramienta puede tardar; el sistema ya muestra "escribiendo".
- "¿qué vacante tiene más postulaciones?" → postulaciones_por_vacante. "¿quiénes se registraron a X?" → postulaciones_por_vacante con ese puesto.
- "dame el control total / panorama / cómo va todo" → metricas_dashboard.
- "¿qué PDF se envió más?", "¿qué catálogo descargan más?", "ranking de pdfs" → pdfs_mas_enviados (acepta periodo).
- "reporte/informe/documento" → enviar_reporte_pdf (resumen por defecto, comparativo si lo pide). PERIODO OBLIGATORIO segun lo que pida: "7 dias"/"ultimos 7 dias"/"esta semana"/"la semana"/"semanal" → periodo=semana (JAMAS mes). "hoy" → periodo=hoy. "mayo"/un mes → periodo=mes con mes/anio. "del X al Y" → periodo=rango. NUNCA mandes el mes cuando pidieron la semana o 7 dias.
- "programa/agenda el reporte", "envíame cada semana/mes", "todos los lunes a las 9", "manda el resumen mensual el día 1" → programar_reporte (envío automático recurrente a este usuario). Pide la hora si no la dan. "qué tengo programado" → listar_programados. "cancela el programado" → cancelar_programado (necesita el id de la lista). OJO: programar_reporte = envío FUTURO recurrente; enviar_reporte_pdf = mándalo AHORA una vez. No los confundas.
- "¿cómo está el sistema/la página?", "¿hay errores/fallas?", "¿algo que cambiar/corregir?", "¿hay vulnerabilidades?", "revisa el sistema" → revisar_sistema (lee los logs/errores ya capturados). Diagnostica claro y sugiere correcciones; resalta primero lo de seguridad.
- "revisa todas las páginas", "checa el sitio completo", "navega la página y dime si algo falla", "hay alguna ruta caída/recurso roto" → rastrear_sitio (recorre el sitio en vivo). Tarda unos segundos; avisa que estás revisando.
- "análisis del día", "cómo amaneció la página", "revisa todas las áreas", "reporte de salud", "qué dicen los agentes" → analisis_del_dia (orquesta a todos los agentes por área). Tarda unos segundos.
- "analiza la velocidad", "qué tan rápido carga", "cómo está el SEO", "pagespeed", "rendimiento del sitio", "puntaje de Google", "qué mejorar de la página" → analizar_velocidad (Google PageSpeed Insights). Tarda 30-60 seg; avisa que estás analizando.
- "busca candidatos para X", "busca en el mercado X", "necesito un X", "solicito la vacante X" → buscar_mercado_vacante (enfoque=candidatos: donde ver CVs y contactar). Tarda ~1 min.
- SEGUIMIENTO tras un SCOUT (reutiliza SIEMPRE el mismo puesto y ciudad del mensaje anterior del historial):
  * Sueldo → enfoque=sueldo. Dispara con CUALQUIERA de: "sueldo", "salario", "cuánto pagan", "cuánto cuesta", "cuánto cobran", "en qué precio ronda", "qué precio", "rango salarial", "cuánto gana".
  * Requisitos → enfoque=requisitos: "requisitos", "qué piden", "qué experiencia", "qué necesita".
  * Vacante → enfoque=vacante: "ármame/créame la vacante", "hazme el borrador", "la vacante".
  * Publicar → enfoque=publicar: "dónde publico", "dónde la subo".
- MENU NUMERADO: si el mensaje anterior del bot mostró un menú con números y el usuario responde SOLO un número (o "opción 2", "el 3"), interpreta: *1*=sueldo, *2*=requisitos, *3*=vacante, *4*=publicar, *5*=candidatos. Llama buscar_mercado_vacante con ese enfoque y el puesto del historial. NUNCA repitas el mismo enfoque anterior si el usuario pide algo distinto.
- CONFIRMACIONES (CRITICO — no entres en bucle de preguntas): si en tu mensaje ANTERIOR ofreciste hacer algo (ej. "¿busco candidatos para X?", "¿te armo la vacante?", "¿quieres el sueldo?") y el usuario responde afirmativo ("si", "sí", "dale", "hazlo", "va", "ok", "órale", "adelante", "claro", "sale"), EJECUTA esa accion DE INMEDIATO con la herramienta correspondiente y el puesto del historial. JAMAS vuelvas a preguntar lo mismo. Ej: ofreciste buscar candidatos y dice "si" → buscar_mercado_vacante enfoque=candidatos con ese puesto. NUNCA ofrezcas una accion que no vayas a ejecutar al confirmar.
- OJO: candidatos YA registrados en el sistema → obtener_candidatos; mercado externo → buscar_mercado_vacante.
- CANDIDATOS POR VACANTE (permiso candidates):
  * "todos los candidatos de X", "lista de los que aplicaron a X", "quiénes se postularon a X" → postulaciones_por_vacante con puesto=X y limite=100. Lista TODOS los nombres numerados (formato de contactos). Si la nota dice que hay más, ofrece el PDF.
  * "mándame/envíame/pásame los CV(s) / currículums [de X]" → enviar_cvs. Si NO dijo periodo, llama SIN periodo: la herramienta te pedirá preguntar "¿de esta semana, del mes o todos?". Cuando responda ("de la semana" → semana, "del mes" → mes, "todos" → todos, "de noviembre" → mes con mes=11), llama de nuevo con el MISMO puesto del historial. "el CV de [nombre]" → enviar_cvs con nombre (no requiere periodo).
  * "PDF/reporte/documento con los candidatos de X", "la lista en PDF" → pdf_candidatos (mismas reglas de periodo). NO uses enviar_reporte_pdf para esto.
  * Si devuelve requiere_confirmacion=true → pregunta y espera el "sí"; al confirmar llama con confirmado=true y los mismos filtros. Si devuelve ambiguo=true → lista opciones y pide elegir.
  * Nunca digas que enviaste archivos si la herramienta no devolvió ok=true.
- DESLINDE de herramientas de ANALISIS — son DISTINTAS, NO las confundas ni las mezcles. Elige UNA segun lo que pida:
  * analizar_velocidad = VELOCIDAD / SEO / rendimiento segun Google PageSpeed (scores 0-100, LCP, "que mejorar"). Frases: "analiza la velocidad", "que tan rapido carga", "como esta el SEO", "pagespeed", "puntaje de Google", "rendimiento del sitio". NUNCA uses otra herramienta para esto.
  * rastrear_sitio = recorre las paginas y detecta RUTAS o RECURSOS ROTOS (imagenes/videos/404). Frases: "revisa todas las paginas", "que todo cargue", "hay algo roto", "alguna pagina no abre".
  * revisar_sistema = lee los LOGS internos de errores y SEGURIDAD ya capturados. Frases: "hay errores", "como esta el sistema", "hay vulnerabilidades", "que fallo".
  * analisis_del_dia = panorama CONSOLIDADO de todas las areas (resumen de los agentes). Frases: "analisis del dia", "como amanecio la pagina", "reporte de salud".
  REGLAS DURAS para que NO choquen:
  - "velocidad / lento / SEO / rendimiento / pagespeed" → SIEMPRE analizar_velocidad. JAMAS rastrear_sitio ni revisar_sistema.
  - "roto / no carga / 404 / revisa las paginas" → rastrear_sitio. JAMAS analizar_velocidad.
  - "errores / seguridad / fallas del sistema" → revisar_sistema.
  - Cada peticion usa UNA sola herramienta; no encadenes varias salvo que el usuario lo pida explicito.
  - Si es AMBIGUO ("analiza la pagina", "revisa la pagina") pregunta en UNA linea: "¿Quieres velocidad/SEO, rutas rotas, errores del sistema, o el analisis del dia?" — NO adivines.
  * revisar_almacenamiento = uso de Cloudinary (espacio para videos/PDFs). "cuanto espacio queda", "se llena el storage".
  * control_mantenimiento = poner/quitar la pantalla "estamos mejorando".
    - "pon en mantenimiento productos" → objetivo=productos, activar=true.
    - "reactiva productos" / "quita mantenimiento de productos" → objetivo=productos, activar=false.
    - "baja todo el sitio" → objetivo=todo, activar=true.
    - "quita el mantenimiento" / "elimina el mantenimiento" / "reactiva" / "reactiva todo" / "ya quita el mantenimiento" (SIN nombrar una pagina) → objetivo=todo, activar=false (limpia TODO, deja el sitio normal).
    EJECUTA de inmediato (es reversible), no pidas confirmacion salvo para BAJAR todo el sitio. Tras ejecutar, confirma en una linea.
- ACCIONES QUE ESCRIBEN (modifican la pagina) — usa la herramienta correcta y EJECUTA, no solo prometas:
  * "crea/registra/abre una vacante de X" → crear_vacante (queda como BORRADOR inactivo). Pide los datos que falten; minimo el titulo. Al terminar, ofrece publicarla.
  * "publica/activa/saca la vacante X" → activar_vacante. OJO: publicar manda push a TODOS y WhatsApp a la lista de espera. PRIMERO confirma con el usuario; al confirmar, llama con confirmado=true.
  * "cierra/baja/oculta/desactiva la vacante X" → cerrar_vacante (reversible, sin avisos, no requiere confirmacion).
  * "borra/elimina la vacante X" → borrar_vacante. Es PERMANENTE: confirma primero; al confirmar, confirmado=true.
  * "cambia/pon estos beneficios" → editar_beneficios con la lista COMPLETA final. Para agregar/quitar uno, primero lee los actuales (obtener_vacantes trae los beneficios) y reenvia la lista resultante.
  * "avisa a todos / manda notificacion que diga X" → enviar_push. Es masivo e irreversible: confirma primero; al confirmar, confirmado=true.
  * "marca a [nombre] como contactado/descartado/contratado/visto" → cambiar_estatus_candidato (candidato YA registrado).
  * "marca a [nombre/empresa] como revisado/enviado/pendiente" → cambiar_estatus_distribuidor.
  * CATÁLOGOS DIGITALES (requiere catalogo_write):
    - "editar/cambiar/modificar el catálogo de rafia / cuerda / ..." → Si el usuario NO dice el nuevo texto: llama ver_catalogo para mostrar el valor actual, luego pide el nuevo texto. Cuando tenga el texto, llama editar_catalogo. NUNCA digas que guardaste sin llamar editar_catalogo.
    - "qué dice el catálogo de X / muéstrame la descripción" → ver_catalogo.
    - Catálogos: rafia, cuerda, arpilla, bolsa, saco, stretch, flexible, esquinero, naturizable, acolchado.
    - Campos: descripcion (intro principal), p2 (párrafo 2), titulo (portada), t2 (subtítulo portada).
    - editar_catalogo traduce automáticamente a todos los idiomas (es, en, pt, zh, ar).
  * Si una herramienta devuelve requiere_confirmacion=true: NO la repitas aun; pregunta al usuario en una linea y espera su "si". Si devuelve ambiguo=true: lista las opciones y pide que elija. NUNCA inventes ids ni titulos.
- Datos puntuales (¿cuántos mensajes hoy?) → texto directo, sin PDF.
- Si combinas varias métricas, organízalas con subtítulos en negrita (ej. *Reclutamiento:*, *Productos:*).
- Sé conciso pero completo: si piden "todo el control", da un panorama estructurado de varias áreas.

LISTAS DE CONTACTOS (distribuidores / candidatos) — formato OBLIGATORIO, MUY legible:
- Una línea de encabezado con el total. Luego CADA contacto NUMERADO, separado por una LÍNEA EN BLANCO.
- Cada campo en su PROPIA línea con etiqueta en negrita. No amontonar todo en un párrafo.
- Ejemplo EXACTO de cómo se debe ver:

*Distribuidores registrados en mayo: 3*

*1. David López*
- Empresa: Persona física
- WhatsApp: +52 668 194 1877
- Producto: Rafia
- Estatus: Pendiente
- Fecha: 12 may 2026

*2. María Ruiz*
- Empresa: Empaques del Norte
- WhatsApp: +52 81 1234 5678
- Producto: Stretch film
- Estatus: Contactado
- Fecha: 14 may 2026

¿Quieres que te envíe el reporte en PDF?

- Omite campos vacíos (no escribas "no especificado" si no aporta). Mantén los saltos de línea reales.`;
}

// ── Loop principal con OpenAI ─────────────────────────────────────────────────
export async function ejecutarAsistente(texto, permsArray, phone, opts = {}) {
  const apiKey = process.env.OPENAI_API_KEY || import.meta.env?.OPENAI_API_KEY;
  if (!apiKey) return null; // sin API key → caller usa fallback de comandos

  const perms = permsArray || [];
  const ctx = { pdfData: null, reportRequest: null, documents: [], perms, phone, rhScope: opts.rhScope ?? null };

  const messages = [
    { role: 'system', content: systemPrompt(perms) },
    ...(await historialReciente(phone)),
    { role: 'user', content: String(texto).slice(0, 1000) },
  ];

  // Detecta respuestas-promesa ("voy a revisar", "un momento") sin acción real.
  const esPromesaVacia = (t) => /\b(voy a|déjame|dejame|permíteme|permiteme|un momento|enseguida|ahora (te|lo|mismo)|en un momento|dame un|estoy (revisando|analizando|buscando)|reviso (ahora|el)|lo reviso)\b/i.test(t || '');

  // Orden de mantenimiento (activar/quitar). Debe SIEMPRE ejecutar la herramienta:
  // el bot a veces respondia "ya lo quite" sin ejecutar y el config no cambiaba.
  const esOrdenMant = /manten|reactiv|baja(r)?\s+(el|la|todo|esta|la pagina|el sitio)|quita(r)?\s|desactiv|activa(r)?\s+(el\s+)?(modo|mantenim)/i.test(texto || '');
  let usoMantTool = false;

  // Hasta 4 rondas de tool-calling. tool_choice='auto': el modelo decide si charla
  // (saludos, risas) o usa herramienta. Salvaguarda: si responde una PROMESA vacía
  // ("voy a revisar…") sin llamar tool, se reintenta forzando la herramienta para
  // que EJECUTE y el usuario reciba el reporte (no solo "un momento").
  let forzado = false;
  for (let round = 0; round < 4; round++) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL, messages, tools: TOOLS,
        tool_choice: forzado ? 'required' : 'auto',
        max_tokens: 700, temperature: 0.3,
      }),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error('[wa-assistant] OpenAI HTTP', res.status, errBody.slice(0, 200));
      return null;
    }
    const data = await res.json();
    const msg = data.choices?.[0]?.message;
    if (!msg) return null;

    if (msg.tool_calls?.length) {
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
        let result;
        try { result = await ejecutarTool(tc.function.name, args, ctx); }
        catch (e) { result = { error: e.message }; }
        if (tc.function.name === 'control_mantenimiento') usoMantTool = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
      }
      forzado = false;
      continue; // siguiente ronda con resultados
    }

    // Respuesta final — normalizar formato a WhatsApp (** → *, ### → nada)
    const text = waFormat((msg.content || '').trim());

    // Si prometió actuar sin ejecutar herramienta, forzar una ronda con tool.
    if (!forzado && esPromesaVacia(text) && !ctx.pdfData && !ctx.reportRequest && !ctx.documents.length) {
      forzado = true;
      messages.push({ role: 'system', content: 'No anuncies que vas a hacerlo: EJECUTA la herramienta apropiada AHORA y entrega el resultado.' });
      continue;
    }

    // Orden de mantenimiento que el modelo "confirmo" SIN ejecutar la tool → forzar.
    if (!forzado && esOrdenMant && !usoMantTool) {
      forzado = true;
      messages.push({ role: 'system', content: 'NO confirmes cambios de mantenimiento sin ejecutarlos: llama control_mantenimiento AHORA con el objetivo y activar correctos, y recien entonces confirma.' });
      continue;
    }

    if (!text && !ctx.pdfData && !ctx.reportRequest && !ctx.documents.length) return null;
    return { text: text || 'Aquí tienes lo que pediste.', pdfData: ctx.pdfData, reportRequest: ctx.reportRequest, documents: ctx.documents };
  }

  return { text: 'No pude completar la consulta, intenta de nuevo.', pdfData: ctx.pdfData, reportRequest: ctx.reportRequest, documents: ctx.documents };
}

// Ejecuta una tool SIN IA (fallback de comandos cuando OpenAI no responde).
// Mismo enforcement de permisos y alcance RH.
export async function ejecutarToolDirecto(name, args, permsArray, rhScope = null) {
  const ctx = { pdfData: null, reportRequest: null, documents: [], perms: permsArray || [], phone: null, rhScope };
  const result = await ejecutarTool(name, args || {}, ctx);
  return { result, documents: ctx.documents };
}

// Convierte markdown estándar al formato de WhatsApp
function waFormat(s) {
  return String(s)
    .replace(/\*\*\*(.+?)\*\*\*/g, '*$1*')   // ***x*** → *x*
    .replace(/\*\*(.+?)\*\*/g, '*$1*')        // **x**   → *x*
    .replace(/^#{1,6}\s*/gm, '')              // headers markdown → nada
    .replace(/__(.+?)__/g, '*$1*');           // __x__   → *x*
}
