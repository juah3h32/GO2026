// src/pages/api/catalogo-general-pdf.js
// Genera portada+institucionales o contraportada del catalogo general (Carta vertical) con Puppeteer.
// El frontend la fusiona con los PDFs individuales via pdf-lib.
export const prerender = false;
export const config = { maxDuration: 60 };

import { existsSync } from 'fs';
import { buildGeneralPartHTML, pageSize, normLayout, normLang } from '../../lib/catalogo-builder.js';

const LOCAL_CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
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
  if (fromEnv && existsSync(fromEnv)) return { executablePath: fromEnv, args: ['--no-sandbox'], headless: true };
  for (const p of LOCAL_CHROME) if (existsSync(p)) return { executablePath: p, args: ['--no-sandbox'], headless: true };
  throw new Error('Chrome no encontrado.');
}

// GET ?part=front (default): portada + paginas institucionales del diseño 2026.
// GET ?part=back: contraportada. El frontend las une con los PDFs por division (parts=body).
export async function GET({ url }) {
  try {
    const lang = normLang((url.searchParams.get('lang') || 'es').toLowerCase());
    const part = url.searchParams.get('part') === 'back' ? 'back' : 'front';
    const theme = url.searchParams.get('theme') || 'dark';
    const layout = normLayout(url.searchParams.get('layout'));
    const { w: PAGE_W, h: PAGE_H } = pageSize(layout);
    const html = buildGeneralPartHTML(lang, part, theme, layout);
    if (url.searchParams.get('debug') === 'html') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    const { executablePath, args, headless } = await getBrowserConfig();
    const puppeteer = (await import('puppeteer-core')).default;
    const browser = await puppeteer.launch({ executablePath, args, headless });
    let pdf;
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: PAGE_W, height: PAGE_H, deviceScaleFactor: 2 });
      await page.setContent(html, { waitUntil: 'load', timeout: 20_000 });
      try { await Promise.race([page.evaluate(() => document.fonts.ready), new Promise(r => setTimeout(r, 6000))]); } catch (_) {}
      await page.evaluate(() => (window.__catFit ? window.__catFit() : null));
      pdf = Buffer.from(await page.pdf({
        width: PAGE_W + 'px', height: PAGE_H + 'px',
        printBackground: true,
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
      }));
    } finally {
      await browser.close();
    }

    return new Response(pdf, {
      status: 200,
      headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[catalogo-general-pdf]', err);
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
