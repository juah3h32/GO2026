// src/lib/notify.js
// Notificaciones WhatsApp para nuevos candidatos — mismo estilo blanco que los reportes
import { readCandidateNotifications, touchCandidateNotifLastSent, getWagoConfig } from './analytics-db.js';

// User-Agent de navegador: el WAF de WAHooks (Cloudflare) bloquea fetch sin UA
// desde IPs de datacenter (Vercel). Sin esto, los envíos fallan en producción.
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
import { existsSync, readFileSync } from 'fs';
import { join }     from 'path';
import { createHash } from 'crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

// ── Reporte ejecutivo en PDF con pdf-lib (serverless — sin navegador) ─────────
// Genera resumen o comparativo con la misma data del panel. Diseño limpio propio.
export async function generateExecutiveReportPDF({ report_type, periodMeta, data, prevData, scData, analysis, logoBase64 }) {
  const rgbHex = (h) => { const n = h.replace('#',''); return rgb(parseInt(n.slice(0,2),16)/255, parseInt(n.slice(2,4),16)/255, parseInt(n.slice(4,6),16)/255); };
  const C = { orange: rgbHex('#FB670B'), orangeD: rgbHex('#D4530A'), black: rgbHex('#262626'), gray: rgbHex('#6B6B60'), grayL: rgbHex('#9A9A8C'), line: rgbHex('#E2E0D4'), bg: rgbHex('#F4F3EB'), white: rgbHex('#FFFFFF') };
  const comparativo = report_type === 'comparativo';

  const doc = await PDFDocument.create();
  const font  = await doc.embedFont(StandardFonts.Helvetica);
  const fontB = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28, H = 841.89; // A4
  const page = doc.addPage([W, H]);
  const M = 44;
  let y = H - M;

  const text = (s, x, yy, { size = 11, bold = false, color = C.black, maxW } = {}) => {
    let str = String(s ?? '');
    const f = bold ? fontB : font;
    if (maxW) { while (str && f.widthOfTextAtSize(str, size) > maxW) str = str.slice(0, -1); }
    page.drawText(str, { x, y: yy, size, font: f, color });
  };
  const rectFill = (x, yy, w, h, color) => page.drawRectangle({ x, y: yy, width: w, height: h, color });

  // Header naranja
  rectFill(0, H - 88, W, 88, C.orange);
  if (logoBase64) {
    try { const png = await doc.embedPng(logoBase64); page.drawImage(png, { x: M, y: H - 70, width: 38, height: 38 }); } catch {}
  }
  text('GRUPO ORTIZ — BotGO', M + (logoBase64 ? 50 : 0), H - 38, { size: 9, bold: true, color: C.white });
  text(comparativo ? 'REPORTE COMPARATIVO' : 'REPORTE RESUMEN', M + (logoBase64 ? 50 : 0), H - 58, { size: 19, bold: true, color: C.white });
  const periodo = `${periodMeta?.from || ''} a ${periodMeta?.to || ''}`;
  text(periodo, M + (logoBase64 ? 50 : 0), H - 76, { size: 10, color: C.white });
  y = H - 88 - 32;

  // Métricas principales (grid 2x2 o con comparativa)
  const metrics = [
    ['Sesiones', data?.totalSessions || 0, prevData?.totalSessions],
    ['Mensajes', data?.totalMessages || 0, prevData?.totalMessages],
    ['WhatsApp', data?.totalWhatsApp || 0, prevData?.totalWhatsApp],
    ['PDFs', data?.totalPDFs || 0, prevData?.totalPDFs],
  ];
  text('MÉTRICAS DEL PERÍODO', M, y, { size: 11, bold: true, color: C.orangeD }); y -= 18;
  const colW = (W - 2*M - 12) / 2;
  for (let i = 0; i < metrics.length; i++) {
    const [label, val, prev] = metrics[i];
    const col = i % 2, row = Math.floor(i / 2);
    const bx = M + col * (colW + 12), by = y - row * 62 - 54;
    page.drawRectangle({ x: bx, y: by, width: colW, height: 54, color: C.white, borderColor: C.line, borderWidth: 1 });
    text(label.toUpperCase(), bx + 12, by + 36, { size: 8, bold: true, color: C.grayL });
    text(String(val), bx + 12, by + 14, { size: 22, bold: true, color: C.black });
    if (comparativo && prev != null) {
      const delta = val - prev;
      const pct = prev > 0 ? Math.round((delta / prev) * 100) : (val > 0 ? 100 : 0);
      const up = delta >= 0;
      text(`${up ? '+' : ''}${pct}% vs ${prev}`, bx + 12 + 64, by + 18, { size: 9, bold: true, color: up ? rgbHex('#2E7D32') : rgbHex('#C62828') });
    }
  }
  y -= 2 * 62 + 14;

  // Search Console
  if (scData?.ok) {
    text('POSICIONAMIENTO (GOOGLE SEARCH CONSOLE)', M, y, { size: 11, bold: true, color: C.orangeD }); y -= 18;
    const sc = [
      ['Impresiones', scData.totalImpressions || 0],
      ['Clics', scData.totalClicks || 0],
      ['CTR', `${((scData.avgCtr || 0) * 100).toFixed(1)}%`],
    ];
    let sx = M;
    const scW = (W - 2*M - 24) / 3;
    for (const [l, v] of sc) {
      page.drawRectangle({ x: sx, y: y - 46, width: scW, height: 46, color: C.white, borderColor: C.line, borderWidth: 1 });
      text(l.toUpperCase(), sx + 10, y - 16, { size: 8, bold: true, color: C.grayL });
      text(String(v), sx + 10, y - 38, { size: 17, bold: true, color: C.black });
      sx += scW + 12;
    }
    y -= 46 + 16;
  }

  // Top intenciones / consultas
  const intents = Array.isArray(data?.intents) ? data.intents.slice(0, 5) : [];
  if (intents.length) {
    text('TOP INTENCIONES', M, y, { size: 11, bold: true, color: C.orangeD }); y -= 16;
    for (const it of intents) {
      const label = it.intent || it.label || it.name || '—';
      const count = it.count ?? it.value ?? '';
      text(`• ${label}`, M + 4, y, { size: 10, color: C.black, maxW: W - 2*M - 60 });
      text(String(count), W - M - 40, y, { size: 10, bold: true, color: C.gray });
      y -= 15;
    }
    y -= 8;
  }

  // Análisis IA
  if (analysis) {
    text('ANÁLISIS EJECUTIVO', M, y, { size: 11, bold: true, color: C.orangeD }); y -= 16;
    const words = String(analysis).replace(/\*+/g, '').split(/\s+/);
    let line = '';
    const maxW = W - 2*M;
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (font.widthOfTextAtSize(test, 10) > maxW) { text(line, M, y, { size: 10, color: C.gray }); y -= 14; line = w; if (y < M + 30) break; }
      else line = test;
    }
    if (line && y >= M + 30) { text(line, M, y, { size: 10, color: C.gray }); y -= 14; }
  }

  // Footer
  text('Generado por BotGO — Grupo Ortiz', M, M - 10, { size: 8, color: C.grayL });

  const bytes = await doc.save();
  return Buffer.from(bytes);
}

// ── Paleta idéntica a ReportGenerator.jsx ────────────────────────────────────
const ORANGE      = '#FB670B';
const BLACK       = '#262626';
const GRAY_D      = '#535353';
const CREAM       = '#ECEBE0';
const WHITE       = '#FFFFFF';
const GRAY_MID    = '#8A8A7A';
const GRAY_LIGHT  = '#C4C3B5';
const CREAM_DARK  = '#D8D6C5';
const BG          = '#F4F3EB';
const ORANGE_DARK = '#D4530A';

export const DEFAULT_CAPTION =
  'Hola {name}, nuevo candidato para *{puesto}*: *{candidato}*.\n\n' +
  'Te comparto el perfil en el archivo adjunto. Puedes agregar notas y actualizar su estatus desde el panel.';

// ── Logo desde el filesystem ──────────────────────────────────────────────────
function getLogoBase64() {
  try {
    const p = join(process.cwd(), 'public/images/logo/logoN.png');
    if (!existsSync(p)) return null;
    return `data:image/png;base64,${readFileSync(p).toString('base64')}`;
  } catch { return null; }
}
export function getLogoBase64Safe() { return getLogoBase64(); }

// ── Configuración de Chrome (mismo que send-now.js) ───────────────────────────
const LOCAL_CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
async function getBrowserConfig() {
  const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (isServerless) {
    // chromium no disponible en este entorno
    throw new Error("PDF generation not available in production");
  }
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && existsSync(fromEnv)) return { executablePath: fromEnv, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
  for (const p of LOCAL_CHROME) {
    if (existsSync(p)) return { executablePath: p, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
  }
  throw new Error('Chrome no encontrado. Define CHROME_PATH o instala Google Chrome.');
}

// ── Generar PDF con Puppeteer ─────────────────────────────────────────────────
async function generatePDF(html) {
  const { executablePath, args } = await getBrowserConfig();
  let puppeteer;
  try { puppeteer = (await import('puppeteer-core')).default; }
  catch { throw new Error('puppeteer-core no disponible en este entorno'); }
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath, args, headless: true });
    const page = await browser.newPage();
    await page.setViewport({ width: 900, height: 1200, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'networkidle2', timeout: 45_000 });
    const pdf = await page.pdf({
      preferCSSPageSize: true, printBackground: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
    });
    return Buffer.from(pdf);
  } finally {
    await browser?.close();
  }
}

// ── HTML del perfil — paleta blanca igual que los reportes ───────────────────
function esc(s) {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function buildCandidateProfileHTML(c, logoBase64) {
  const logoHtml = logoBase64
    ? `<img src="${logoBase64}" alt="Logo" style="width:30px;height:30px;object-fit:contain;">`
    : `<span style="font-family:'Barlow Condensed',Helvetica,sans-serif;font-size:20px;font-weight:900;color:${ORANGE};letter-spacing:-0.05em;">GO</span>`;

  const estado = [c.estado || c.estado_rep, c.colonia].filter(Boolean).join(' / ') || '—';
  const nota   = c.comentarios || c.mensaje || '';
  const cvName = c.cvNombre || c.cv_nombre || '';

  const now = new Date().toLocaleString('es-MX', {
    timeZone: 'America/Mexico_City',
    day: '2-digit', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });

  // Campo con etiqueta + valor
  const field = (label, value, mono = false) => `
    <div style="display:flex;flex-direction:column;gap:3px;">
      <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:7.5px;font-weight:700;
        letter-spacing:0.22em;text-transform:uppercase;color:${GRAY_LIGHT};">${esc(label)}</div>
      <div style="font-family:${mono ? "'Courier New',monospace" : "'Barlow',Helvetica,sans-serif"};
        font-size:13px;font-weight:600;color:${value ? BLACK : GRAY_LIGHT};
        font-style:${value ? 'normal' : 'italic'};">
        ${esc(value) || 'No proporcionado'}
      </div>
    </div>`;

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Perfil · ${esc(c.nombre)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Barlow:wght@300;400;500;600;700;800&family=Barlow+Condensed:wght@700;800;900&display=swap" rel="stylesheet">
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    @page{size:A4;margin:0}
    body{
      font-family:'Barlow',Helvetica,sans-serif;
      background:${BG};
      min-height:100vh;
      padding:32px;
    }
  </style>
</head>
<body>

  <!-- HEADER — blanco y limpio, acento naranja solo como detalle -->
  <div style="background:${WHITE};border-radius:16px;border:1px solid ${CREAM_DARK};
    border-top:4px solid ${ORANGE};padding:22px 26px;display:flex;align-items:center;
    justify-content:space-between;gap:20px;margin-bottom:14px;
    box-shadow:0 1px 4px rgba(38,38,38,0.04);">
    <div style="display:flex;align-items:center;gap:16px;">
      <div style="width:52px;height:52px;background:rgba(251,103,11,0.10);
        border-radius:12px;display:flex;align-items:center;justify-content:center;
        flex-shrink:0;overflow:hidden;">
        ${logoHtml}
      </div>
      <div>
        <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:700;
          letter-spacing:0.28em;text-transform:uppercase;color:${ORANGE};
          margin-bottom:4px;">Nuevo Perfil de Candidato</div>
        <div style="font-family:'Barlow Condensed',Helvetica,sans-serif;font-size:32px;
          font-weight:800;color:${BLACK};letter-spacing:-0.02em;line-height:1;
          text-transform:uppercase;">${esc(c.nombre) || 'Sin nombre'}</div>
        <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:13px;
          color:${GRAY_D};font-weight:500;margin-top:3px;">
          ${esc(c.puesto) || 'Puesto no especificado'}
        </div>
      </div>
    </div>
    <div style="background:${ORANGE};border-radius:20px;padding:7px 16px;flex-shrink:0;">
      <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:9px;font-weight:700;
        letter-spacing:0.16em;text-transform:uppercase;color:${WHITE};">Nuevo</div>
    </div>
  </div>

  <!-- INFO PERSONAL -->
  <div style="background:${WHITE};border-radius:14px;border:1px solid ${CREAM_DARK};
    padding:22px 24px;margin-bottom:12px;box-shadow:0 1px 4px rgba(38,38,38,0.04);">
    <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:700;
      letter-spacing:0.28em;text-transform:uppercase;color:${GRAY_LIGHT};
      margin-bottom:18px;padding-bottom:10px;border-bottom:1px solid ${CREAM};">
      Información del Candidato
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px 28px;">
      ${field('Edad',     c.edad)}
      ${field('Estado / Colonia', estado)}
      ${field('Correo electrónico', c.email, true)}
      ${field('Teléfono / WhatsApp', c.whatsapp || c.telefono, true)}
    </div>
  </div>

  ${cvName ? `
  <!-- CV -->
  <div style="background:${WHITE};border-radius:14px;border:1px solid ${CREAM_DARK};
    padding:18px 24px;margin-bottom:12px;display:flex;align-items:center;gap:16px;
    box-shadow:0 1px 4px rgba(38,38,38,0.04);">
    <div style="width:40px;height:40px;background:#F0FDF4;border:1px solid #BBF7D0;
      border-radius:10px;display:flex;align-items:center;justify-content:center;
      font-size:20px;flex-shrink:0;">📎</div>
    <div>
      <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:700;
        letter-spacing:0.22em;text-transform:uppercase;color:${GRAY_LIGHT};margin-bottom:4px;">
        Currículum Vitae adjunto</div>
      <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:13px;font-weight:600;
        color:${BLACK};">${esc(cvName)}</div>
      <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:11px;color:#16A34A;
        font-weight:500;margin-top:2px;">Disponible en el sistema</div>
    </div>
  </div>` : ''}

  ${nota ? `
  <!-- NOTA -->
  <div style="background:${WHITE};border-radius:14px;border:1px solid ${CREAM_DARK};
    padding:18px 24px;margin-bottom:12px;box-shadow:0 1px 4px rgba(38,38,38,0.04);">
    <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:700;
      letter-spacing:0.28em;text-transform:uppercase;color:${GRAY_LIGHT};margin-bottom:12px;">
      Nota del candidato</div>
    <div style="font-family:'Barlow',Helvetica,sans-serif;font-size:13px;color:${GRAY_D};
      line-height:1.7;white-space:pre-wrap;border-left:3px solid ${ORANGE};
      padding-left:14px;">${esc(nota)}</div>
  </div>` : ''}

  <!-- FOOTER -->
  <div style="display:flex;align-items:center;justify-content:space-between;
    padding:14px 4px 0;">
    <span style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:600;
      letter-spacing:0.14em;text-transform:uppercase;color:${GRAY_LIGHT};">
      BotGO · Grupo Ortiz · Reclutamiento
    </span>
    <span style="font-family:'Barlow',Helvetica,sans-serif;font-size:8px;font-weight:600;
      color:${GRAY_LIGHT};">${esc(now)}</span>
  </div>

</body>
</html>`;
}

// ── Nombre de archivo PDF ─────────────────────────────────────────────────────
function buildFilename(nombre, puesto) {
  const safe = s => (s || '').replace(/[^a-zA-Z0-9À-ÿ]/g, '_').replace(/_+/g, '_').slice(0, 28);
  return `Perfil_${safe(nombre)}_${safe(puesto)}.pdf`;
}

// ── Hex → rgb() de pdf-lib ────────────────────────────────────────────────────
function hexRgb(h) {
  const n = parseInt(String(h).replace('#', ''), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// Quita caracteres fuera de WinAnsi (emoji, CJK) que romperían pdf-lib.
function winAnsi(s) {
  return String(s || '').replace(/[^\x09\x0A\x0D\x20-\xFF]/g, '');
}

// Ajuste de texto a un ancho máximo, respetando saltos de línea existentes.
function wrapText(text, font, size, maxW) {
  const out = [];
  for (const raw of winAnsi(text).split('\n')) {
    const words = raw.split(' ');
    let line = '';
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (line && font.widthOfTextAtSize(test, size) > maxW) { out.push(line); line = w; }
      else line = test;
    }
    out.push(line);
  }
  return out;
}

// ── Generar PDF de reporte BotGO (pdf-lib, sin Chrome → corre en serverless) ──
export async function generateReportPDF(pdfData, logoBase64) {
  const { titulo, periodo, stats = [], extra = '', extra2 = '' } = pdfData;

  const now = new Date().toLocaleString('es-MX', {
    timeZone: 'America/Mexico_City', day:'2-digit', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit',
  });

  const doc  = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]); // A4
  const { width, height } = page.getSize();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);

  const M = 40;
  let y = height - M;

  // ── Header naranja ──
  const headH = 88;
  page.drawRectangle({ x: M, y: y - headH, width: width - 2*M, height: headH, color: hexRgb(ORANGE) });

  let textX = M + 18;
  if (logoBase64 && logoBase64.startsWith('data:image/png')) {
    try {
      const img = await doc.embedPng(Buffer.from(logoBase64.split(',')[1], 'base64'));
      const s = 46;
      page.drawImage(img, { x: M + 18, y: y - headH/2 - s/2, width: s, height: s });
      textX = M + 18 + s + 14;
    } catch { /* sin logo */ }
  }

  page.drawText('BOTGO - GRUPO ORTIZ', { x: textX, y: y - 24, size: 7, font: bold, color: rgb(1,1,1) });
  page.drawText(winAnsi(titulo || 'Reporte').toUpperCase(), { x: textX, y: y - 48, size: 20, font: bold, color: rgb(1,1,1) });
  if (periodo) page.drawText(winAnsi(periodo), { x: textX, y: y - 66, size: 10, font, color: rgb(1,1,1) });
  const dw = font.widthOfTextAtSize(winAnsi(now), 8);
  page.drawText(winAnsi(now), { x: width - M - 14 - dw, y: y - 24, size: 8, font, color: rgb(1,1,1) });

  y -= headH + 26;

  // ── Tarjetas de métricas (grid hasta 3 columnas) ──
  const cols  = Math.min(stats.length || 1, 3);
  const gap   = 12;
  const cardW = (width - 2*M - gap*(cols-1)) / cols;
  const cardH = 60;
  stats.forEach((s, i) => {
    const col = i % cols, row = Math.floor(i / cols);
    const cx  = M + col*(cardW+gap);
    const cy  = y - row*(cardH+gap);
    page.drawRectangle({ x: cx, y: cy - cardH, width: cardW, height: cardH, color: hexRgb(CREAM), borderColor: hexRgb(CREAM_DARK), borderWidth: 1 });
    page.drawText(winAnsi(s.label).toUpperCase().slice(0,26), { x: cx + 12, y: cy - 21, size: 7, font: bold, color: hexRgb(GRAY_MID) });
    page.drawText(winAnsi(s.value).slice(0,18),               { x: cx + 12, y: cy - 46, size: 17, font: mono, color: hexRgb(BLACK) });
  });
  const rows = Math.ceil((stats.length || 0) / cols) || 0;
  y -= rows*(cardH+gap) + 14;

  // ── Bloques de texto extra ──
  const drawBlock = (title, body) => {
    if (!body) return;
    const lines  = wrapText(body, font, 11, width - 2*M - 28);
    const blockH = 32 + lines.length*15 + 10;
    page.drawRectangle({ x: M, y: y - blockH, width: width - 2*M, height: blockH, color: rgb(1,1,1), borderColor: hexRgb(CREAM_DARK), borderWidth: 1 });
    page.drawText(winAnsi(title).toUpperCase(), { x: M + 14, y: y - 20, size: 7, font: bold, color: hexRgb(GRAY_MID) });
    let ly = y - 38;
    for (const ln of lines) { page.drawText(ln, { x: M + 14, y: ly, size: 11, font, color: hexRgb(GRAY_D) }); ly -= 15; }
    y -= blockH + 12;
  };
  drawBlock('Productos top', extra);
  drawBlock('Busquedas frecuentes', extra2);

  // ── Footer ──
  page.drawText('BotGO - Grupo Ortiz - Reporte automatico', { x: M, y: M, size: 7, font, color: hexRgb(GRAY_LIGHT) });

  const bytes    = await doc.save();
  const safe     = s => (s||'').replace(/[^a-zA-Z0-9]/g,'_').slice(0,20);
  const filename = `Reporte_${safe(titulo)}.pdf`;
  return { buffer: Buffer.from(bytes), filename };
}

// ── PDF: lista de candidatos (tabla multipágina, pdf-lib) ────────────────────
// rows = [{ nombre, telefono, email, estado, fecha, estatus, cv }]
export async function generateCandidatesPDF({ titulo, periodo, rows = [] }, logoBase64) {
  const now = new Date().toLocaleString('es-MX', {
    timeZone: 'America/Mexico_City', day:'2-digit', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit',
  });
  const doc  = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logo = null;
  if (logoBase64 && logoBase64.startsWith('data:image/png')) {
    try { logo = await doc.embedPng(Buffer.from(logoBase64.split(',')[1], 'base64')); } catch { logo = null; }
  }

  const W = 841.89, H = 595.28, M = 32; // A4 horizontal
  const COLS = [
    { key: 'n',        label: '#',          w: 24 },
    { key: 'nombre',   label: 'Nombre',     w: 170 },
    { key: 'telefono', label: 'Teléfono',   w: 95 },
    { key: 'email',    label: 'Email',      w: 170 },
    { key: 'estado',   label: 'Ubicación',  w: 105 },
    { key: 'fecha',    label: 'Fecha',      w: 66 },
    { key: 'estatus',  label: 'Estatus',    w: 78 },
    { key: 'cv',       label: 'CV',         w: 30 },
  ];
  const ROW_H = 18, SIZE = 8;
  const clip = (s, w, f = font) => {
    let t = winAnsi(s);
    if (f.widthOfTextAtSize(t, SIZE) <= w - 8) return t;
    while (t.length && f.widthOfTextAtSize(t + '...', SIZE) > w - 8) t = t.slice(0, -1);
    return t + '...';
  };

  let page, y, pageNum = 0;
  const newPage = () => {
    page = doc.addPage([W, H]); pageNum++;
    y = H - M;
    const headH = pageNum === 1 ? 70 : 34;
    page.drawRectangle({ x: M, y: y - headH, width: W - 2*M, height: headH, color: hexRgb(ORANGE) });
    let tx = M + 14;
    if (pageNum === 1) {
      if (logo) { page.drawImage(logo, { x: M + 14, y: y - headH/2 - 20, width: 40, height: 40 }); tx = M + 66; }
      page.drawText('BOTGO - GRUPO ORTIZ', { x: tx, y: y - 20, size: 7, font: bold, color: rgb(1,1,1) });
      page.drawText(winAnsi(titulo || 'Candidatos').toUpperCase().slice(0, 70), { x: tx, y: y - 40, size: 16, font: bold, color: rgb(1,1,1) });
      page.drawText(winAnsi(`${periodo || ''} · ${rows.length} candidato(s)`), { x: tx, y: y - 56, size: 9, font, color: rgb(1,1,1) });
      const dw = font.widthOfTextAtSize(winAnsi(now), 8);
      page.drawText(winAnsi(now), { x: W - M - 14 - dw, y: y - 20, size: 8, font, color: rgb(1,1,1) });
    } else {
      page.drawText(winAnsi(`${titulo || 'Candidatos'} (cont.)`).slice(0, 90), { x: tx, y: y - 22, size: 10, font: bold, color: rgb(1,1,1) });
    }
    y -= headH + 14;
    // encabezado de tabla
    let x = M;
    page.drawRectangle({ x: M, y: y - ROW_H, width: W - 2*M, height: ROW_H, color: hexRgb(CREAM_DARK) });
    for (const c of COLS) {
      page.drawText(winAnsi(c.label).toUpperCase(), { x: x + 4, y: y - 12, size: 7, font: bold, color: hexRgb(GRAY_D) });
      x += c.w;
    }
    y -= ROW_H;
    page.drawText(winAnsi(`BotGO - Grupo Ortiz - Lista de candidatos - Pag. ${pageNum}`), { x: M, y: M - 14, size: 7, font, color: hexRgb(GRAY_LIGHT) });
  };

  newPage();
  if (!rows.length) {
    page.drawText('Sin candidatos en el periodo.', { x: M + 4, y: y - 16, size: 10, font, color: hexRgb(GRAY_D) });
  }
  rows.forEach((r, i) => {
    if (y - ROW_H < M + 6) newPage();
    if (i % 2 === 1) page.drawRectangle({ x: M, y: y - ROW_H, width: W - 2*M, height: ROW_H, color: hexRgb(CREAM) });
    let x = M;
    const vals = { ...r, n: String(i + 1) };
    for (const c of COLS) {
      const f = c.key === 'nombre' ? bold : font;
      page.drawText(clip(vals[c.key] ?? '', c.w, f), { x: x + 4, y: y - 12, size: SIZE, font: f, color: hexRgb(BLACK) });
      x += c.w;
    }
    y -= ROW_H;
  });

  const bytes = await doc.save();
  const safe  = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_').slice(0, 40);
  return { buffer: Buffer.from(bytes), filename: `${safe(titulo) || "Candidatos"}.pdf` };
}

// ── Subir PDF a Cloudinary (raw) y devolver link directo ─────────────────────
// Alternativa al envío de documento por WAGO (función de pago).
// Requiere: PUBLIC_CLOUDINARY_CLOUD_NAME, PUBLIC_CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET.
export async function uploadPDFToCloudinary(buffer, filename) {
  const cloudName = process.env.PUBLIC_CLOUDINARY_CLOUD_NAME || import.meta.env?.PUBLIC_CLOUDINARY_CLOUD_NAME;
  const apiKey    = process.env.PUBLIC_CLOUDINARY_API_KEY    || import.meta.env?.PUBLIC_CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET        || import.meta.env?.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) throw new Error('Cloudinary no configurado');

  const publicId  = (filename || 'reporte').replace(/\.pdf$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  const folder    = 'botgo-reportes';
  const timestamp = Math.floor(Date.now() / 1000);

  // Firma: params a firmar en orden alfabético (sin file/api_key/resource_type), + api_secret → SHA1
  const toSign    = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`;
  const signature = createHash('sha1').update(toSign + apiSecret).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), `${publicId}.pdf`);
  form.append('api_key',   apiKey);
  form.append('timestamp', String(timestamp));
  form.append('public_id', publicId);
  form.append('folder',    folder);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/raw/upload`, {
    method: 'POST',
    body:   form,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Cloudinary HTTP ${res.status}: ${body.slice(0, 160)}`);
  }
  const data = await res.json();
  return data.secure_url;
}

// ── Subir IMAGEN (PNG) a Cloudinary y devolver link ──────────────────────────
export async function uploadImageToCloudinary(buffer, filename = 'imagen') {
  const cloudName = process.env.PUBLIC_CLOUDINARY_CLOUD_NAME || import.meta.env?.PUBLIC_CLOUDINARY_CLOUD_NAME;
  const apiKey    = process.env.PUBLIC_CLOUDINARY_API_KEY    || import.meta.env?.PUBLIC_CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET        || import.meta.env?.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) throw new Error('Cloudinary no configurado');

  const publicId  = (filename || 'imagen').replace(/\.(png|jpe?g)$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  const folder    = 'botgo-img';
  const timestamp = Math.floor(Date.now() / 1000);
  const toSign    = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`;
  const signature = createHash('sha1').update(toSign + apiSecret).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'image/png' }), `${publicId}.png`);
  form.append('api_key',   apiKey);
  form.append('timestamp', String(timestamp));
  form.append('public_id', publicId);
  form.append('folder',    folder);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, { method: 'POST', body: form });
  if (!res.ok) { const b = await res.text(); throw new Error(`Cloudinary img HTTP ${res.status}: ${b.slice(0, 160)}`); }
  const data = await res.json();
  return data.secure_url;
}

// ── Enviar IMAGEN por WhatsApp (foto inline si el proveedor lo soporta) ───────
export async function sendWAImage(phone, url, caption = '') {
  const creds = await resolveWagoCredentials();
  if (!creds?.url || !creds?.token || !creds?.connectionId) throw new Error('WAGO no configurado');
  const chatId = String(phone).includes('@') ? String(phone) : toWhatsAppJid(phone);
  // Intenta enviar como imagen (foto inline).
  try {
    const res = await fetch(`${creds.url}/api/connections/${creds.connectionId}/send-image`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${creds.token}` },
      body:    JSON.stringify({ chatId, url, ...(caption ? { caption } : {}) }),
    });
    if (res.ok) return;
  } catch { /* cae a documento */ }
  // Fallback: como documento (archivo imagen) si send-image no esta disponible.
  await sendWADocument(phone, url, 'historial.png', caption);
}

// ── Resolver credenciales WAGO: DB primero, .env como fallback ───────────────
async function resolveWagoCredentials() {
  try {
    const cfg = await getWagoConfig();
    if (cfg?.url && cfg?.token && cfg?.connectionId) return cfg;
  } catch { /* fallback a .env */ }
  const url          = process.env.WAGO_URL           || import.meta.env?.WAGO_URL;
  const token        = process.env.WAGO_TOKEN         || import.meta.env?.WAGO_TOKEN;
  const connectionId = process.env.WAGO_CONNECTION_ID || import.meta.env?.WAGO_CONNECTION_ID;
  const webhookSecret = process.env.WAGO_WEBHOOK_SECRET || import.meta.env?.WAGO_WEBHOOK_SECRET;
  if (!url || !token || !connectionId) return null;
  return { url, token, connectionId, webhookSecret };
}

// ── Normalizar número mexicano a JID de WhatsApp ─────────────────────────────
// Celulares MX en WhatsApp usan 521 + 10 dígitos. Acepta:
//   10 dígitos        → 521 + 10
//   52 + 10 (12 díg)  → 521 + 10
//   521 + 10 (13 díg) → tal cual
//   otros países      → tal cual
export function toWhatsAppJid(phone) {
  const s = String(phone);
  // Ya es un JID completo (@s.whatsapp.net, @c.us, @lid, @g.us) → usar tal cual.
  // NO mangear: convertir un @lid a dígitos+@s.whatsapp.net rompe el envío.
  if (s.includes('@')) return s;
  let n = s.replace(/\D/g, '');
  if (n.length === 10) n = '521' + n;
  else if (n.length === 12 && n.startsWith('52') && !n.startsWith('521')) n = '521' + n.slice(2);
  return `${n}@s.whatsapp.net`;
}

// ── WAHA directo (motor NOWEB) — endpoint /api/sendText ──────────────────────
// Si WAHA_URL está definido, se usa WAHA en vez de WAGO/Evolution.
function wahaConfig() {
  const url = process.env.WAHA_URL || import.meta.env?.WAHA_URL;
  if (!url) return null;
  const apiKey  = process.env.WAHA_API_KEY  || import.meta.env?.WAHA_API_KEY  || 'devkey';
  const session = process.env.WAHA_SESSION  || import.meta.env?.WAHA_SESSION  || 'default';
  return { url, apiKey, session };
}

// WAHA usa chatId formato 521...@c.us — pero si ya viene un chatId completo
// (@c.us, @g.us o @lid), se usa tal cual para responder al remitente correcto.
function toWahaChatId(phone) {
  const s = String(phone);
  if (s.includes('@')) return s;  // ya es un chatId (incluye @lid de WhatsApp NOWEB)
  let n = s.replace(/\D/g, '');
  if (n.length === 10) n = '521' + n;
  else if (n.length === 12 && n.startsWith('52') && !n.startsWith('521')) n = '521' + n.slice(2);
  return `${n}@c.us`;
}

async function sendViaWaha(cfg, phone, message) {
  const res = await fetch(`${cfg.url}/api/sendText`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': cfg.apiKey },
    body:    JSON.stringify({ session: cfg.session, chatId: toWahaChatId(phone), text: message }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`WAHA texto HTTP ${res.status}: ${body.slice(0, 120)}`);
  }
}

// ── Indicador "escribiendo…" — el usuario ve que el asistente está trabajando ─
export async function sendTyping(phone, on = true) {
  const cfg = wahaConfig();
  if (cfg) {
    const chatId = toWahaChatId(phone);
    const endpoint = on ? 'startTyping' : 'stopTyping';
    try {
      await fetch(`${cfg.url}/api/${endpoint}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': cfg.apiKey },
        body:    JSON.stringify({ session: cfg.session, chatId }),
      });
    } catch { /* no crítico */ }
    return;
  }

  // WAHooks/WAGO: POST /api/connections/{id}/typing | /typing/stop
  const creds = await resolveWagoCredentials();
  if (!creds) return;
  const chatId = String(phone).includes('@') ? String(phone) : toWhatsAppJid(phone);
  const endpoint = on ? 'typing' : 'typing/stop';
  try {
    await fetch(`${creds.url}/api/connections/${creds.connectionId}/${endpoint}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${creds.token}` },
      body:    JSON.stringify({ chatId }),
    });
  } catch { /* no crítico */ }
}

// ── Transcribir nota de voz de WhatsApp (OpenAI Whisper) ─────────────────────
// Descarga el audio (desde la URL de media de WAHooks, con auth+UA) y lo transcribe.
// Descarga un archivo multimedia de WhatsApp (CV, foto) con la MISMA auth que
// el audio: Bearer si la URL es de WAHooks, X-Api-Key si es de WAHA directo.
// Antes el CV se bajaba SIN auth → 401 → nunca se guardaba → nunca llegaba a
// Radar. Devuelve Buffer o null (y deja log del motivo).
export async function downloadWAMedia(mediaUrl, maxBytes = 6 * 1024 * 1024) {
  if (!mediaUrl) return null;
  // URL cifrada de WhatsApp (mmg.whatsapp.net / .enc): los bytes vienen
  // encriptados, no es el PDF. Sin la mediaKey no sirve.
  if (/mmg\.whatsapp\.net|\.enc(\?|$)/i.test(mediaUrl)) {
    console.warn('[wa-media] URL cifrada de WhatsApp, no descargable:', mediaUrl.slice(0, 60));
    return null;
  }
  const headers = { 'User-Agent': BROWSER_UA };
  try {
    const creds = await resolveWagoCredentials();
    if (creds?.token && creds?.url && mediaUrl.includes(new URL(creds.url).host)) headers['Authorization'] = `Bearer ${creds.token}`;
  } catch {}
  const waha = wahaConfig();
  try { if (waha && mediaUrl.includes(new URL(waha.url).host)) headers['X-Api-Key'] = waha.apiKey; } catch {}
  try {
    const r = await fetch(mediaUrl, { headers });
    if (!r.ok) { console.error(`[wa-media] descarga HTTP ${r.status}:`, mediaUrl.slice(0, 80)); return null; }
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) { console.error('[wa-media] archivo vacío'); return null; }
    if (buf.length > maxBytes) { console.warn(`[wa-media] archivo muy grande (${buf.length} B)`); return null; }
    return buf;
  } catch (e) { console.error('[wa-media] descarga error:', e.message); return null; }
}

export async function transcribeAudio(mediaUrl, mimetype = 'audio/ogg') {
  const apiKey = process.env.OPENAI_API_KEY || import.meta.env?.OPENAI_API_KEY;
  if (!apiKey || !mediaUrl) return '';
  const creds = await resolveWagoCredentials();

  // 1. Descargar el audio. Si es URL de WAHooks usa Bearer; si es pública, sin auth.
  const headers = { 'User-Agent': BROWSER_UA };
  if (creds?.token && mediaUrl.includes(new URL(creds.url).host)) headers['Authorization'] = `Bearer ${creds.token}`;
  let audioBuf;
  try {
    const r = await fetch(mediaUrl, { headers });
    if (!r.ok) throw new Error(`media HTTP ${r.status}`);
    audioBuf = Buffer.from(await r.arrayBuffer());
  } catch (e) { console.error('[voice] descarga audio:', e.message); return ''; }
  if (!audioBuf?.length || audioBuf.length > 24 * 1024 * 1024) return '';

  // 2. Transcribir con Whisper (multipart).
  try {
    const ext = /opus|ogg/i.test(mimetype) ? 'ogg' : (/mp4|m4a/i.test(mimetype) ? 'm4a' : (/mpeg|mp3/i.test(mimetype) ? 'mp3' : 'ogg'));
    const fd = new FormData();
    fd.append('file', new Blob([audioBuf], { type: mimetype || 'audio/ogg' }), `audio.${ext}`);
    fd.append('model', 'whisper-1');
    fd.append('language', 'es');
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { 'Authorization': `Bearer ${apiKey}` }, body: fd,
    });
    if (!res.ok) { console.error('[voice] whisper HTTP', res.status, (await res.text()).slice(0, 150)); return ''; }
    const d = await res.json();
    return (d.text || '').trim();
  } catch (e) { console.error('[voice] transcripción:', e.message); return ''; }
}

// ── Enviar un documento PDF directo por su URL (no link de texto) ────────────
// WAHooks /send-document descarga la URL y entrega el PDF como archivo adjunto.
export async function sendWADocument(phone, url, filename = 'Reporte.pdf', caption = '') {
  const creds = await resolveWagoCredentials();
  if (!creds?.url || !creds?.token || !creds?.connectionId) throw new Error('WAGO no configurado');
  const chatId = String(phone).includes('@') ? String(phone) : toWhatsAppJid(phone);
  const res = await fetch(`${creds.url}/api/connections/${creds.connectionId}/send-document`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${creds.token}` },
    body:    JSON.stringify({ chatId, url, filename, mimetype: 'application/pdf', ...(caption ? { caption } : {}) }),
  });
  if (!res.ok) {
    const b = await res.text().catch(() => '');
    throw new Error(`send-document HTTP ${res.status}: ${b.slice(0, 120)}`);
  }
}

// ── Marcar mensaje como leído (visto azul) — comportamiento humano anti-spam ──
export async function sendSeen(phone, messageId) {
  const cfg = wahaConfig();
  if (!cfg) return;
  try {
    await fetch(`${cfg.url}/api/sendSeen`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': cfg.apiKey },
      body:    JSON.stringify({ session: cfg.session, chatId: toWahaChatId(phone), messageId }),
    });
  } catch { /* no crítico */ }
}

// ── Enviar mensaje de texto — WAHA directo o WAGO/Evolution ──────────────────
export async function sendWAText(phone, message) {
  const waha = wahaConfig();
  if (waha) return sendViaWaha(waha, phone, message);

  const creds = await resolveWagoCredentials();
  const { url, token, connectionId } = creds || {};
  if (!url || !token || !connectionId) throw new Error('WAGO no configurado');

  const chatId = toWhatsAppJid(phone);
  const res = await fetch(
    `${url}/api/connections/${connectionId}/send`,
    {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${token}` },
      body:    JSON.stringify({ chatId, text: message }),
      signal:  AbortSignal.timeout(8000),
    }
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`WAGO texto HTTP ${res.status}: ${body.slice(0, 120)}`);
  }
}

// ── Enviar PDF — WAHA directo o WAGO/Evolution ───────────────────────────────
export async function sendWAPDF(phone, pdfBuffer, filename) {
  const waha = wahaConfig();
  if (waha) {
    const res = await fetch(`${waha.url}/api/sendFile`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': waha.apiKey },
      body:    JSON.stringify({
        session: waha.session, chatId: toWahaChatId(phone),
        file: { mimetype: 'application/pdf', filename, data: pdfBuffer.toString('base64') },
      }),
    });
    if (res.ok) return;
    // Fallback: aviso de texto
    await sendViaWaha(waha, phone, `Reporte PDF disponible: ${filename}`);
    return;
  }

  const creds = await resolveWagoCredentials();
  const { url, token, connectionId } = creds || {};
  if (!url || !token || !connectionId) throw new Error('WAGO no configurado');

  const chatId = toWhatsAppJid(phone);

  // Intenta enviar como documento
  const res = await fetch(
    `${url}/api/connections/${connectionId}/send-document`,
    {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${token}` },
      body:    JSON.stringify({ chatId, data: pdfBuffer.toString('base64'), mimetype: 'application/pdf', filename }),
    }
  );
  if (res.ok) return;

  // Fallback: aviso de texto si send-document no es soportado
  console.warn(`[notify] send-document falló (${res.status}) — enviando aviso de texto`);
  const resTxt = await fetch(`${url}/api/connections/${connectionId}/send`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${token}` },
    body:    JSON.stringify({ chatId, text: `Perfil PDF disponible: ${filename}` }),
  });
  if (!resTxt.ok) {
    const body = await resTxt.text();
    throw new Error(`WAGO fallback HTTP ${resTxt.status}: ${body.slice(0, 120)}`);
  }
}

// ── Enviar documento desde buffer (CV, imágenes, etc.) ─────────────────────────
export async function sendWADocumentRaw(phone, buffer, filename, mimetype = 'application/pdf') {
  const waha = wahaConfig();
  if (waha) {
    const res = await fetch(`${waha.url}/api/sendFile`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': waha.apiKey },
      body:    JSON.stringify({
        session: waha.session, chatId: toWahaChatId(phone),
        file: { mimetype, filename, data: buffer.toString('base64') },
      }),
    });
    if (res.ok) return;
    throw new Error(`WAHA sendFile HTTP ${res.status}`);
  }

  const creds = await resolveWagoCredentials();
  const { url, token, connectionId } = creds || {};
  if (!url || !token || !connectionId) throw new Error('WAGO no configurado');

  const chatId = toWhatsAppJid(phone);
  const res = await fetch(`${url}/api/connections/${connectionId}/send-document`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, 'Authorization': `Bearer ${token}` },
    body:    JSON.stringify({ chatId, data: buffer.toString('base64'), mimetype, filename }),
  });
  if (!res.ok) {
    const b = await res.text().catch(() => '');
    throw new Error(`send-document HTTP ${res.status}: ${b.slice(0, 120)}`);
  }
}

// ── Aplica variables al template de caption ───────────────────────────────────
function buildMessage(template, recipientName, candidato, puesto) {
  return (template || DEFAULT_CAPTION)
    .replace(/\{name\}/gi,      recipientName || '')
    .replace(/\{candidato\}/gi, candidato     || '')
    .replace(/\{puesto\}/gi,    puesto        || '');
}

// ── Notificar nuevo candidato — 1) mensaje personalizado  2) PDF ─────────────
export async function notifyNewVacante(candidate) {
  // Notificación automática a números autorizados con categoría 'rh'
  notifyCategoriaRH(candidate).catch(e => console.warn('notif categoría rh:', e.message));

  const configs = await readCandidateNotifications();
  const active  = configs.filter(c => c.active && c.phones?.length);
  if (active.length === 0) return { sent: 0, results: [] };

  // Generar PDF una sola vez
  const logoBase64 = getLogoBase64();
  const html       = buildCandidateProfileHTML(candidate, logoBase64);
  const filename   = buildFilename(candidate.nombre, candidate.puesto);

  let pdfBuffer = null;
  try {
    pdfBuffer = await generatePDF(html);
    console.log(`[notify] PDF listo: ${(pdfBuffer.length / 1024).toFixed(0)} KB`);
  } catch (pdfErr) {
    console.error('[notify] Error generando PDF (seguimos sin PDF):', pdfErr.message);
    // NO throw — seguimos con notificaciones de texto
  }

  const results = [];

  for (const config of active) {
    for (const entry of config.phones) {
      const phone = typeof entry === 'string' ? entry : entry?.phone;
      const rName = typeof entry === 'string' ? '' : (entry?.name || '');
      if (!phone) continue;

      const message = buildMessage(config.caption_template, rName, candidate.nombre, candidate.puesto);

      try {
        // 1 — texto personalizado primero
        await sendWAText(phone, message);
        // 2 — PDF del perfil (solo si se generó)
        if (pdfBuffer) await sendWAPDF(phone, pdfBuffer, filename);
        // 🔒 LOG SEGURO: no exponer teléfono real, usar hash
        const phoneHash = Buffer.from(phone).toString('base64').slice(0, 8);
        results.push({ config: config.name, phone: `****${phoneHash}`, name: rName, ok: true });
      } catch (err) {
        const phoneHash = Buffer.from(phone).toString('base64').slice(0, 8);
        console.error(`[notify] Error → ****${phoneHash}:`, err.message);
        results.push({ config: config.name, phone: `****${phoneHash}`, name: rName, ok: false, error: err.message });
      }
    }
    try { await touchCandidateNotifLastSent(config.id); } catch {}
  }

  const sent = results.filter(r => r.ok).length;
  console.log(`[notify] Enviadas: ${sent}/${results.length}`);
  return { sent, results };
}

// ── Prueba: perfil ficticio ────────────────────────────────────────────────────
export async function sendTestNotification(phones, captionTemplate, configId) {
  const testCandidate = {
    nombre:      'Juan Pérez (Prueba)',
    puesto:      'Operador de Producción',
    edad:        '28',
    estado_rep:  'Jalisco',
    colonia:     'Centro',
    email:       'jprueba@example.com',
    telefono:    '3312345678',
    cvNombre:    'CV_Juan_Perez.pdf',
    comentarios: 'Esta es una notificación de prueba del sistema BotGO.',
  };

  const logoBase64 = getLogoBase64();
  const html       = buildCandidateProfileHTML(testCandidate, logoBase64);
  const filename   = buildFilename(testCandidate.nombre, testCandidate.puesto);
  const pdfBuffer  = await generatePDF(html);

  const results = [];
  for (const entry of phones) {
    const phone = typeof entry === 'string' ? entry : entry?.phone;
    const rName = typeof entry === 'string' ? '' : (entry?.name || '');
    if (!phone) continue;

    const message = buildMessage(captionTemplate, rName, testCandidate.nombre, testCandidate.puesto);

    try {
      await sendWAText(phone, message);
      await sendWAPDF(phone, pdfBuffer, filename);
      results.push({ phone, name: rName, ok: true });
    } catch (err) {
      results.push({ phone, name: rName, ok: false, error: err.message });
    }
  }

  if (configId) {
    try { await touchCandidateNotifLastSent(configId); } catch {}
  }

  return results;
}

// ── Notificaciones automáticas por categoría ──────────────────────────────────
// Envía a todos los números autorizados con la categoría dada.
// Mensaje personalizado con el nombre de cada destinatario.
async function notifyCategoria(categoria, buildMsg) {
  let subs = [];
  try {
    const { getWAAuthorizedByCategory } = await import('./analytics-db.js');
    subs = await getWAAuthorizedByCategory(categoria);
  } catch (e) { console.error('[notify-cat] DB:', e.message); return { sent: 0 }; }
  if (!subs.length) {
    console.warn(`[notify-cat:${categoria}] Sin destinatarios — verifica que haya números autorizados con categoría "${categoria}" o permiso correspondiente`);
    return { sent: 0 };
  }

  let sent = 0;
  for (let i = 0; i < subs.length; i++) {
    const s = subs[i];
    try {
      await sendWAText(s.phone, buildMsg(s.name || ''));
      sent++;
      // Anti-spam: delay aleatorio humano entre destinatarios (no ráfaga).
      // El primero sale inmediato; entre los siguientes 1.5-3.5s.
      if (i < subs.length - 1) {
        await new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 2000)));
      }
    } catch (e) { console.error(`[notify-cat:${categoria}] →${String(s.phone).slice(-4)}:`, e.message); }
  }
  console.log(`[notify-cat:${categoria}] enviadas ${sent}/${subs.length}`);
  return { sent };
}

// Resuelve a quién avisar de un candidato/vacante según su dueño (rh_user_id):
// 1) el número WA vinculado a ESE RH específico (si existe el link en wa_authorized.user_id)
// 2) números con permiso '*' (ven todo, oversight) — siempre, sin importar dueño
// 3) sin dueño (bolsa general / RH no vinculado aún) → fallback a toda la categoría 'rh'
async function resolveRHRecipients(rhUserId) {
  const { getWAPhoneByUserId, getWAWildcardRecipients, getWAAuthorizedByCategory } = await import('./analytics-db.js');
  const out = [];
  const seen = new Set();
  const add = (r) => { if (r?.phone && !seen.has(r.phone)) { seen.add(r.phone); out.push(r); } };

  if (rhUserId) {
    const owner = await getWAPhoneByUserId(rhUserId).catch(() => null);
    if (owner) add(owner);
  }

  const wildcard = await getWAWildcardRecipients().catch(() => []);
  wildcard.forEach(add);

  if (!rhUserId) {
    const general = await getWAAuthorizedByCategory('rh').catch(() => []);
    general.forEach(add);
  }

  return out;
}

// Nuevo candidato → se enruta al RH dueño de la vacante (c.rh_user_id); sin dueño → bolsa general
export async function notifyCategoriaRH(c) {
  const esEspera = c.en_lista_espera === 1 || c.en_lista_espera === true || c.esListaEspera === true;
  const buildMsg = (nombre) => {
    const tieneCV    = !!(c.cvNombre || c.cv_nombre || c.cvBase64 || c.cv_base64);
    const ubicacion  = [c.estado_rep || c.estado, c.colonia].filter(Boolean).join(' / ');
    const detalle    = [c.puesto || '—', c.edad ? `${c.edad} años` : '', ubicacion].filter(Boolean).join(' · ');
    const contacto   = [c.telefono || c.whatsapp, c.email].filter(Boolean).join(' · ');
    const etiqueta   = esEspera ? 'lista de espera' : 'nuevo candidato';
    const saludo     = nombre ? `${nombre}: ` : '';

    return `${saludo}${etiqueta} — *${c.nombre || '—'}*\n` +
      `${detalle}\n` +
      (contacto ? `${contacto}\n` : '') +
      `${tieneCV ? 'CV adjunto' : 'Sin CV'}` +
      (esEspera ? ' · se avisara cuando abra vacante' : '') +
      `\n\nPanel > Reclutamiento`;
  };

  const subs = await resolveRHRecipients(c.rh_user_id);
  if (!subs.length) {
    console.warn('[notify-rh] Sin destinatarios — ni dueño vinculado ni números con categoría "rh"/"*"');
    return { sent: 0 };
  }

  let sent = 0;
  for (let i = 0; i < subs.length; i++) {
    const s = subs[i];
    try {
      await sendWAText(s.phone, buildMsg(s.name || ''));
      sent++;
      if (i < subs.length - 1) {
        await new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 2000)));
      }
    } catch (e) { console.error(`[notify-rh] →${String(s.phone).slice(-4)}:`, e.message); }
  }

  // Ademas del texto, mandar el archivo real del CV (si vino adjunto) — a los mismos destinatarios.
  const cvBase64 = c.cvBase64 || c.cv_base64 || '';
  const cvNombre = c.cvNombre || c.cv_nombre || '';
  if (cvBase64 && cvNombre) {
    const buffer = Buffer.from(cvBase64, 'base64');
    const cvTipo = c.cvTipo || c.cv_tipo || 'application/pdf';
    for (const s of subs) {
      try {
        await sendWADocumentRaw(s.phone, buffer, cvNombre, cvTipo);
      } catch (e) { console.warn(`[notify-rh] CV → ****${String(s.phone).slice(-4)}:`, e.message); }
    }
  }

  console.log(`[notify-rh] enviadas ${sent}/${subs.length}${c.rh_user_id ? ` (dueño=${c.rh_user_id})` : ' (bolsa general)'}`);
  return { sent };
}

// Nuevo distribuidor → categoría 'clientes'
export async function notifyCategoriaClientes(l) {
  const producto = l.productos || l.producto || '';
  const prodTxt  = Array.isArray(producto) ? producto.join(', ') : producto;
  return notifyCategoria('clientes', (nombre) => {
    const saludo = nombre ? `*${nombre}*, hay` : 'Hay';
    return `${saludo} un nuevo registro de distribuidor, te comparto la info:\n\n` +
      `- Nombre: *${l.nombre || '—'}*\n` +
      (l.empresa ? `- Empresa: ${l.empresa}\n` : '') +
      (l.whatsapp ? `- WhatsApp: ${l.whatsapp}\n` : '') +
      (l.email ? `- Email: ${l.email}\n` : '') +
      // Producto de interés destacado — para enrutar al asesor correcto
      `- *Producto de interés: ${prodTxt || 'no especificado'}*\n` +
      (l.comentarios ? `- Comentario: ${String(l.comentarios).slice(0, 200)}\n` : '') +
      `\nCanaliza este contacto con el asesor del producto. Seguimiento en el panel de Distribuidores.`;
  });
}

// ── Notificar contacto en inglés al número de EE.UU. ─────────────────────────
// Se dispara cuando alguien escribe en inglés y realiza alguna acción clave.
export async function notifyEnglishLead({ nombre, telefono, email, interes, mensaje }) {
  const phone = (import.meta.env.ENGLISH_LEAD_PHONE || '+12104293789').replace(/[\s\-]/g, '');
  const lines = [
    `*New English Contact — Grupo Ortiz*`,
    nombre   ? `Name: ${nombre}`                          : null,
    telefono ? `Phone: ${telefono}`                       : null,
    email    ? `Email: ${email}`                          : null,
    interes  ? `🎯 Interested in: ${interes}`                : null,
    mensaje  ? `💬 Message: ${String(mensaje).slice(0, 300)}` : null,
  ].filter(Boolean).join('\n');
  try {
    await sendWAText(phone, lines);
    console.log('[notify-en] Alerta inglés enviada a', phone);
  } catch (err) {
    console.error('[notify-en] Error:', err.message);
  }
}

// ── Notificar al CANDIDATO que quedó en lista de espera ───────────────────────
// Se llama cuando alguien se registra pero no hay vacante activa que coincida.
export async function notifyCandidateEspera({ nombre, puesto, telefono }) {
  const phone = (telefono || '').replace(/\D/g, '');
  if (!phone || phone.length < 8) return { ok: false, error: 'Sin teléfono válido' };
  const mensaje =
    `--- CONFIRMACION LISTA DE ESPERA ---\n\n` +
    `Hola ${nombre || 'candidato'},\n\n` +
    `Recibimos tu solicitud para *${puesto || 'la vacante'}* y la enviamos a *Recursos Humanos* de Grupo Ortiz.\n\n` +
    `*Que sigue:*\n` +
    `- Tu perfil queda en *lista de espera* prioritaria.\n` +
    `- En cuanto se abra una vacante que coincida, *te contactaremos* por este medio.\n\n` +
    `Si tienes dudas, responde a este mensaje.\n\n` +
    `_Sistema de Reclutamiento Grupo Ortiz._`;
  try {
    await sendWAText(phone, mensaje);
    return { ok: true, phone };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Agrega folio/clave como query params a la URL de seguimiento de Radar —
// mismo criterio que buildRadarSeguimientoUrl() en BotGO.jsx (duplicado a
// propósito: este archivo corre en el servidor, ese en el navegador).
function buildRadarSeguimientoUrl(radar) {
  const base = radar?.seguimiento_url || 'https://go-radar.com.mx/seguimiento';
  if (!radar?.referencia) return base;
  try {
    const url = new URL(base);
    if (!url.searchParams.has('folio')) url.searchParams.set('folio', radar.referencia);
    if (radar.clave && !url.searchParams.has('clave')) url.searchParams.set('clave', radar.clave);
    return url.toString();
  } catch {
    return base;
  }
}

// ── Notificar al CANDIDATO su folio/clave/link de seguimiento de GO Radar ─────
// Se llama justo después de enviarPostulacionAGoRadar(), tenga o no vacante
// que matchee — para que la persona tenga su clave y su link directo en
// WhatsApp, sin depender de que no haya cerrado el chat o perdido el PDF.
export async function notifyCandidateRadarSeguimiento({ nombre, puesto, telefono, radar }) {
  const phone = (telefono || '').replace(/\D/g, '');
  if (!phone || phone.length < 8) return { ok: false, error: 'Sin teléfono válido' };
  if (!radar?.ok || !radar.referencia) return { ok: false, error: 'Sin folio de Radar' };

  const saludo = `Hola ${nombre || 'candidato'},`;

  const mensaje = radar.listaEspera
    ? `${saludo}\n\n` +
      `Guardamos tus datos para *${puesto || 'la vacante'}* también en el sistema de reclutamiento (GO Radar).\n\n` +
      `Folio: *${radar.referencia}*\n` +
      (radar.clave ? `Clave: *${radar.clave}*\n` : '') +
      `\nEntra aquí para ver tu proceso:\n${buildRadarSeguimientoUrl(radar)}\n\n` +
      `Por ahora no hay una vacante exacta para ti ahí — en cuanto abra una que te quede, te contactamos por este medio.`
    : `${saludo}\n\n` +
      `Tu postulación para *${puesto || 'la vacante'}* también quedó registrada en GO Radar.\n\n` +
      `Folio: *${radar.referencia}*\n` +
      (radar.clave ? `Clave: *${radar.clave}*\n` : '') +
      `\nEntra aquí para ver tu proceso:\n${buildRadarSeguimientoUrl(radar)}\n\n` +
      `Guarda tu folio y tu clave, no los compartas.`;

  try {
    await sendWAText(phone, mensaje);
    return { ok: true, phone };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ── Notificar candidatos en lista de espera cuando se publica una vacante ─────
// Envía WhatsApp directo al candidato (no al equipo RH)
export async function notifyEsperaVacante({ candidatos, vacante, urlVacantes = '' }) {
  const results = [];
  for (const c of candidatos) {
    const phone = (c.telefono || '').replace(/\D/g, '');
    if (!phone || phone.length < 8) {
      results.push({ id: c.id, nombre: c.nombre, ok: false, error: 'Sin teléfono' });
      continue;
    }
    const nombre   = c.nombre || 'Candidato';
    const puesto   = vacante.titulo || c.puesto || 'el puesto';
    const empresa  = vacante.empresa || 'Grupo Ortiz';
    const linkLine = urlVacantes ? `\n\nConsulta la vacante aquí: ${urlVacantes}` : '';
    const mensaje  =
      `Hola ${nombre},\n\n` +
      `*${empresa}* acaba de publicar la vacante de *${puesto}* por la que dejaste tus datos en nuestra lista de espera.\n\n` +
      `¿Sigues en búsqueda de empleo? Entra a nuestro chat para postularte de manera rápida.${linkLine}\n\n` +
      `_Este mensaje fue enviado automáticamente por el sistema de reclutamiento de ${empresa}._`;
    try {
      await sendWAText(phone, mensaje);
      results.push({ id: c.id, nombre, ok: true });
    } catch (err) {
      results.push({ id: c.id, nombre, ok: false, error: err.message });
    }
  }
  return results;
}
