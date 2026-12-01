// src/pages/api/catalogo-pdf.js
// Genera el PDF del catalogo digital con Puppeteer.
// HTML compartido viene de catalogo-builder.js (no importar como modulo junto con GET/POST).
export const prerender = false;
export const config = { maxDuration: 90 };

import { existsSync } from 'fs';
import { getCatalog } from '../../lib/catalog-store.js';
import { getCatalogMeta, CATALOGS } from '../../lib/catalogs.js';
import { verifyAdminToken } from '../../lib/verifyAdminToken.ts';
import { buildHTML, preloadImages, pageSize, normLayout, normLang } from '../../lib/catalogo-builder.js';

// ── Chromium (igual que send-now.js) ──────────────────────────────────────────
const LOCAL_CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const CHROMIUM_PACK_URL = process.env.CHROMIUM_PACK_URL
  || 'https://github.com/Sparticuz/chromium/releases/download/v131.0.1/chromium-v131.0.1-pack.tar';

async function getBrowserConfig() {
  const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (isServerless) {
    const chromium = (await import('@sparticuz/chromium-min')).default;
    return {
      executablePath: await chromium.executablePath(CHROMIUM_PACK_URL),
      args: [...chromium.args, '--no-sandbox', '--disable-setuid-sandbox'],
      headless: chromium.headless,
    };
  }
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && existsSync(fromEnv)) return { executablePath: fromEnv, args: ['--no-sandbox', '--disable-setuid-sandbox'], headless: true };
  for (const p of LOCAL_CHROME) if (existsSync(p)) return { executablePath: p, args: ['--no-sandbox', '--disable-setuid-sandbox'], headless: true };
  throw new Error('Chrome no encontrado. Define CHROME_PATH o instala Google Chrome.');
}

async function generatePDF(html, layout = 'v') {
  const { w: PAGE_W, h: PAGE_H } = pageSize(normLayout(layout));
  const { executablePath, args, headless } = await getBrowserConfig();
  let browser;
  try {
    const puppeteer = (await import('puppeteer-core')).default;
    browser = await puppeteer.launch({ executablePath, args, headless });
    const page = await browser.newPage();
    await page.setViewport({ width: PAGE_W, height: PAGE_H, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    // Wait for fonts (needed for CJK/AR) without blocking hard if unavailable
    try { await Promise.race([page.evaluate(() => document.fonts.ready), new Promise(r => setTimeout(r, 6000))]); } catch (_) {}
    // Esperar que todas las imagenes base64 esten decodificadas (max 10s por img)
    await page.evaluate(() => Promise.all(
      Array.from(document.images).filter(img => !img.complete).map(img =>
        new Promise(resolve => {
          const t = setTimeout(resolve, 10_000);
          const done = () => { clearTimeout(t); resolve(); };
          img.onload = done; img.onerror = done;
        })
      )
    ));
    // Ajuste de titulos/bloques (script embebido en el HTML del builder).
    await page.evaluate(() => (window.__catFit ? window.__catFit() : null));
    const pdf = await page.pdf({ width: PAGE_W + 'px', height: PAGE_H + 'px', printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    return Buffer.from(pdf);
  } finally {
    await browser?.close();
  }
}

// PDF FIEL: captura cada slide del deck tal cual se ve en la web y los une.
const SHOT_W = 1440, SHOT_H = 1280;
async function generatePDFFromSlides(target) {
  const { executablePath, args, headless } = await getBrowserConfig();
  let browser;
  try {
    const puppeteer = (await import('puppeteer-core')).default;
    browser = await puppeteer.launch({ executablePath, args, headless });
    const page = await browser.newPage();
    await page.setViewport({ width: SHOT_W, height: SHOT_H, deviceScaleFactor: 3 });
    await page.goto(target, { waitUntil: 'networkidle2', timeout: 60_000 });
    try { await Promise.race([page.evaluate(() => document.fonts.ready), new Promise(r => setTimeout(r, 6000))]); } catch (e) {}

    const n = await page.evaluate(() => window.__cdN || 0);
    if (!n) throw new Error('modo captura no disponible');

    const shots = [];
    for (let i = 0; i < n; i++) {
      await page.evaluate(async (j) => {
        window.__cdGo(j);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        var slide = document.querySelectorAll('.cd-slide')[j];
        var imgs = slide ? Array.prototype.slice.call(slide.querySelectorAll('img')) : [];
        await Promise.all(imgs.map(function (im) { return im.complete ? null : new Promise(function (res) { im.addEventListener('load', res); im.addEventListener('error', res); }); }));
      }, i);
      await new Promise(r => setTimeout(r, 300));
      const b64 = await page.screenshot({ type: 'png', encoding: 'base64', clip: { x: 0, y: 0, width: SHOT_W, height: SHOT_H } });
      shots.push(b64);
    }

    const pages = shots.map(b => `<div class="p"><img src="data:image/png;base64,${b}"/></div>`).join('');
    const doc = `<!doctype html><html><head><style>
      @page { size: ${SHOT_W}px ${SHOT_H}px; margin: 0; }
      * { margin: 0; padding: 0; }
      .p { width: ${SHOT_W}px; height: ${SHOT_H}px; page-break-after: always; overflow: hidden; }
      .p:last-child { page-break-after: auto; }
      .p img { width: ${SHOT_W}px; height: ${SHOT_H}px; display: block; }
    </style></head><body>${pages}</body></html>`;
    await page.setContent(doc, { waitUntil: 'load' });
    const pdf = await page.pdf({ width: `${SHOT_W}px`, height: `${SHOT_H}px`, printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    return Buffer.from(pdf);
  } finally {
    await browser?.close();
  }
}

export async function GET({ url }) {
  try {
    const theme = url.searchParams.get('theme') || 'dark';
    const lang = normLang(url.searchParams.get('lang') || 'es');
    const slug = url.searchParams.get('catalog') || 'digital-stretch-film';
    if (!CATALOGS.some(c => c.slug === slug)) return new Response(JSON.stringify({ ok: false, error: 'Catalogo no encontrado' }), { status: 404, headers: { 'Content-Type': 'application/json' } });

    const meta = getCatalogMeta(slug);
    const rawData = await getCatalog(slug);
    const data = await preloadImages(rawData, meta.imgFolder, meta.coverImgFolder);
    const bodyOnly = url.searchParams.get('parts') === 'body';
    const layout = normLayout(url.searchParams.get('layout'));
    const html = buildHTML(theme, lang, data, meta.imgFolder, meta.coverImgFolder, { front: !bodyOnly, back: !bodyOnly, layout });
    if (url.searchParams.get('debug') === 'html') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const pdf = await generatePDF(html, layout);

    const cleanTitle = (meta.title || 'Productos').replace(/\s+/g, '-');
    const filename = `Catalogo-${cleanTitle}-Grupo-Ortiz.pdf`;

    return new Response(pdf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    });
  } catch (err) {
    console.error('[catalogo-pdf]', err);
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}

// POST: vista previa del PDF con datos en vivo del editor (SIN guardar en Turso).
// Solo admin. body: { slug, lang, theme, data, format } — format 'html' (rapido) o 'pdf'.
export async function POST({ request }) {
  try {
    const role = await verifyAdminToken(request).catch(() => null);
    const ok = role && (role.isAdminRole || (Array.isArray(role.tabs) && role.tabs.includes('catalogo')));
    if (!ok) return new Response(JSON.stringify({ ok: false, error: 'No autorizado' }), { status: 401, headers: { 'Content-Type': 'application/json' } });

    const body = await request.json();
    const theme = body.theme || 'dark';
    const lang = normLang(body.lang || 'es');
    const slug = body.slug || 'digital-stretch-film';
    if (!CATALOGS.some(c => c.slug === slug)) return new Response(JSON.stringify({ ok: false, error: 'Catalogo no encontrado' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    const rawData = body.data || await getCatalog(slug);

    const meta = getCatalogMeta(slug);
    const data = await preloadImages(rawData, meta.imgFolder, meta.coverImgFolder);
    const layout = normLayout(body.layout);
    const html = buildHTML(theme, lang, data, meta.imgFolder, meta.coverImgFolder, { layout });
    if ((body.format || 'html') === 'html') {
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    const pdf = await generatePDF(html, layout);
    return new Response(pdf, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[catalogo-pdf POST]', err);
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}
