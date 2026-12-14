# Avances Diarios — GO2026

> Owner: JUANPA · Inicio: 2026-05-22

---

### VIE 29/05 — MVP completo — Bolsas + Acolchado + mejoras

**Que hice:**
- Seccion Bolsas implementada con 7+ variantes de producto
- Seccion Acolchado completa con pagina de detalle
- Videos de Bolsas y Acolchado cargados al sitio
- Imagenes detalle agregadas en cada pagina de producto
- Acolchado incluido dentro de seccion Bolsas
- Carrusel de productos mejorado

**Evidencia:** bolsas.astro (7+ productos), acolchado.astro, videos MP4, galerias de imagenes detalle
**MVP:** 100% (18/18) — MVP alcanzado
**Bloqueo:** ninguno
**Siguiente:** mantenimiento y mejoras incrementales
**Semaforo:** Verde

---

### VIE 29/05 — Verificacion y dashboard semanal

**Que hice:** Verificacion de MVPs #10-14 — todos estaban hechos (archivos/assets existen). MVP corregido de 90% a 93%.
**Evidencia:** bolsas.astro (6 productos), acolchado.astro, FONDOACOLCHADO.mp4, divisiones.items con Acolchado como Division 10
**MVP:** 93% (14/15)
**Bloqueo:** ninguno
**Siguiente:** #15 — Acolchado en seccion Bolsas (ultimo pendiente)
**Semaforo:** Amarillo

---

### VIE 22/05 — Setup inicial del framework

**Que hice:** Archivos minimos creados en setup inicial del portafolio.
**Evidencia:** context.md, status.md, BACKLOG.md, RISKS.md, MVP_BREAKDOWN.md generados
**MVP:** ?%
**Bloqueo:** Proposito del proyecto por definir
**Siguiente:** JUANPA describe el objetivo del sitio
**Semaforo:** Amarillo

## 30/11/2026
- Que hice: fix bot WhatsApp — pausa 1h por chat cuando humano escribe a mano. Parser acepta `message.any`, usa `to` en fromMe, distingue eco del bot (source=api / texto reciente), pausa antes de cualquier envio, await en Vercel.
- Evidencia: `src/pages/api/webhook/whatsapp.js`. Pruebas locales parser + pausa OK. Sin deploy.
- Pendiente: activar evento `message.any` en webhook WAGO. Deploy.
- Semaforo: amarillo (sin deploy)

## 01/12/2026
- Que hice: exportacion PDF de catalogos rediseñada al formato "Catalogo Flexibles 2026" (Carta vertical). Portada, Historia, Calidad, Unidades, Plantas, portada de division, productos 1-2 por pagina, contraportada. Aplica a cada division y al general (front + divisiones parts=body + back).
- Evidencia: `src/lib/catalogo-builder.js`, `src/pages/api/catalogo-pdf.js`, `catalogo-general-pdf.js`, `catalogo-general-html.js`, `[category].astro`, `public/images/catalogo-2026/`. 10 divisiones + zh/ar generan 200.
- Pendiente: revisar textos zh/ar institucionales; imagenes de producto con margen transparente se ven chicas. Sin deploy.
- Semaforo: amarillo (sin deploy)
- Ajuste mismo dia: 2 formatos (vertical Carta / horizontal 1280x720) via `layout=v|h` + tema claro/oscuro segun tema del sitio. Selector Vertical/Horizontal junto a "Descargar PDF" (recordado en localStorage). Logo GO mas chico en todas las paginas. Horizontal = 1 producto por pagina.
- Ajuste horizontal: columnas texto/visual centradas verticalmente (Historia, Calidad, Unidades, Plantas, portadas de division); foto Historia con degradado en ambos temas.
- Calidad: 4 certificaciones (AIB, ISO 9001, Kosher Pareve KMD, FSSC 22000 LRQA) vectorizadas a SVG monocromo gris, rejilla 2x2. public/images/catalogo-2026/certs/.
- Editor: Vista previa usa diseño nuevo con toggle Vertical/Horizontal; imagenes del PDF se mueven/escalan/giran ahi mismo (pdfVisual[v|h], pdfVisualCover[v|h]), independientes de la posicion web. Pendiente: probar guardado real con sesion admin.
- Horizontal productos: tipografia/tablas mas grandes, bloque centrado, auto-ajuste que agranda hasta llenar hoja; fix zoom 0.43 (capa vtf) y chequeo de ancho con zoom; fichas con secciones a 2 columnas.
- Auditoria con 3 agentes (traducciones, render 240 PDFs, code review). Corregido: path traversal en imagenes, XSS por lang/src/styles, lang whitelist + slug 404, numeracion general (paginas reales front/back), carrera y deshacer en vista previa, general-html clases/@page, soon weight, textos zh/ar (estados, subtitulos), bidi celdas, tablas >6 cols a ancho completo, imagen division vertical sin encimar texto. Pendiente: traducciones en datos (DB) de flexible, arpilla, stretch pt, unidades.
- Traducciones DB: respaldo en Backups/GO2026/catalogos_db_2026-12-01; subidas 91 correcciones seguras (rafia yute->raffia, CORELESS, pt, ar parentesis, TRAY 855, Menudeo). Pendiente post-deploy: parche completo en Backups/GO2026/catalogos_db_post_deploy (texto simple -> objeto por idioma; flexible, arpilla colores, unidades). Codigo: web traduce celdas matrix; mergeLangs tolera texto/objeto. Vertical: recorte automatico de margen de imagenes (object-view-box) y auto-crecer fichas.
- Fix: tablas que no caben en la columna de texto pasan a ancho completo (Acolchado, Bolsas 15x25/60x90); sin encimarse con imagen.
- Fix: tabla encimada con imagen tras agrandar (Saco con liner); fit revisa ancho de tabla vs columna; si sobra espacio tabla pasa a ancho completo; Cuerda Negra Colorida ya no se corta. Verificado 10 catalogos x es/ar/zh x v/h sin solapes.

## 07/12/2026
- Que hice: BotGO caido ("tuve un problema"). Causa: OpenAI sin creditos (429); Anthropic tambien sin saldo. chat.js: cadena OpenAI -> Anthropic -> flujo guiado sin IA (vacante completa con validacion correo/tel + CV, cotizar->WA, distribuidor, menu). Quitado `detail` (filtraba error interno).
- Evidencia: commit a39db0e, push master; prod responde flujo guiado con vacantes activas.
- Pendiente: recargar creditos OpenAI/Anthropic; confirmar ANTHROPIC_API_KEY en Vercel; revisar wa-assistant.js (bot WhatsApp, mismo OpenAI).
- Semaforo: amarillo (sin creditos IA)
- Ajuste: panel admin con estado de plataformas IA (OpenAI/Anthropic: ok, sin credito, key invalida, caida, limite) + funciones afectadas. Barra en Inicio + detalle en Reportes > Monitoreo. Endpoint /api/admin/ai-status (1 token, cache 5 min). Commit 5d4af90, en prod.

## 10/12/2026
- Que hice: CVs no llegaban a GO Radar. Causa: chat.js auto-guardaba y mandaba a Radar SIN CV (web solo manda nombre del archivo) y tomaba el claim; al confirmar, recruitment.js ya no podia enviar. Fix: web envia solo al confirmar (con CV); WA con await; tipo CV por bytes (PDF/PNG/JPG); reintento sin CV si Radar rechaza archivo; fallo transitorio libera claim; cron radar-sync barre pendientes 48h; sin doble folio si cambia puesto; subida solo PDF/JPG/PNG.
- Evidencia: commit 3f117c3, push master; build OK; test unitario go-radar (deteccion, reintento) OK.
- Pendiente: probar postulacion real web con CV en prod; CVs anteriores ya en Radar sin archivo no se recuperan (falta endpoint Radar para adjuntar CV a folio existente); WA: CV mandado DESPUES del registro no se adjunta.
- Semaforo: amarillo (validar en prod)
- Seguimiento: PDF seguia sin llegar. Causas extra: WA descargaba CV sin auth (401); web subia CV con sessionId falso y CV solo vivia en navegador. Fix: downloadWAMedia con auth, CV guardado por sesion en servidor, logs CON CV/SIN CV. Commit 318251b, push master, build OK.

## 14/12/2026
- Que hice: asistente WhatsApp (numeros autorizados, permiso candidates) con 3 funciones nuevas: lista completa de candidatos por vacante (hasta 100 nombres, rango de fechas), envio de CVs como adjunto (pregunta "semana, mes o todos" si no se dice periodo; por nombre; max 10 por envio, confirma desde 6), PDF con lista de candidatos (tabla multipagina, horizontal). Listas ya no cargan cv_base64 (menos memoria). Adjuntos solo se mandan si el texto salio OK (sin duplicados en reintento).
- Revision adversarial + fixes: (1) numero RH vinculado a usuario del panel ahora ve SOLO sus candidatos/CVs (misma regla del panel, delegados incluidos; Admin, '*' o sin vinculo = todos; fail-closed); (2) adjuntos sin duplicar si la IA llama 2 veces; (3) limite de tiempo: corta antes de 60s y avisa que CVs faltaron; (4) extension del CV por tipo (jpg/png/docx); (5) listas leen hasta 5000 (antes 500 silencioso); (6) confirmacion guarda puesto/periodo en la pregunta; (7) respaldo SIN IA (si OpenAI cae): "cv [vacante] semana|mes|todos", "pdf candidatos [vacante] ...", "candidatos de [vacante]", "el cv de [nombre]"; (8) bug viejo: "ayuda" atrapaba "ayudante general"; "cuantos cv" ya no manda archivos.
- Evidencia: npm run build OK; test local DB sqlite: parser 18 frases, alcance RH 5 casos, comandos sin IA 11 casos, tools IA (periodo, ambiguedad, tope, permisos), PDF 57 filas visual. Sin commit, sin deploy.
- Pendiente: deploy; probar en WhatsApp real (10 CVs vs 60s).
- Semaforo: amarillo (sin deploy)
