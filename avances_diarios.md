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
