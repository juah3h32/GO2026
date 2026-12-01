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
