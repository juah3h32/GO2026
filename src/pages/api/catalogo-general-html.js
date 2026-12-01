// src/pages/api/catalogo-general-html.js
// HTML combinado con TODAS las divisiones — para impresion cliente (window.print).
// Sin Puppeteer. El navegador del cliente renderiza y genera el PDF.
export const prerender = false;

import { CATALOGS, getDivTitle, DIVISION_WORD } from '../../lib/catalogs.js';
import { buildHTML, buildGeneralPartHTML, normLang } from '../../lib/catalogo-builder.js';
import { getCatalog } from '../../lib/catalog-store.js';

// ── Portada ──
const COVER_LABELS = {
  es: { title: 'CATÁLOGO GENERAL', subtitle: 'TODAS LAS DIVISIONES GRUPO ORTIZ', footer: 'Soluciones en Polímeros Plásticos' },
  en: { title: 'GENERAL CATALOG', subtitle: 'ALL DIVISIONS GRUPO ORTIZ', footer: 'Plastic Polymer Solutions' },
  pt: { title: 'CATÁLOGO GERAL', subtitle: 'TODAS AS DIVISÕES GRUPO ORTIZ', footer: 'Soluções em Polímeros Plásticos' },
  zh: { title: '总目录', subtitle: '所有部门 · Grupo Ortiz', footer: '塑料聚合物解决方案' },
  ar: { title: 'الكتالوج العام', subtitle: 'جميع الأقسام · Grupo Ortiz', footer: 'حلول البوليمرات البلاستيكية' }
};

export async function GET({ url }) {
  try {
    const lang = normLang(url.searchParams.get('lang') || 'es');
    const theme = url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
    const isRTL = lang === 'ar';
    const layout = url.searchParams.get('layout') === 'h' ? 'h' : 'v';

    // Google Fonts pedido con &text= = solo trae los glifos realmente usados (subset on-the-fly).
    let fontLink = '';
    if (lang === 'zh' || lang === 'ar') {
      const l = COVER_LABELS[lang];
      const divisionWord = DIVISION_WORD[lang] || DIVISION_WORD.es;
      const textChars = [...new Set([l.title, l.subtitle, l.footer, divisionWord,
        ...CATALOGS.map(c => getDivTitle(c.slug, lang))].join(''))]
        .filter(ch => ch.charCodeAt(0) > 0x2000)
        .join('');
      fontLink = lang === 'zh'
        ? `<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700;800&text=${encodeURIComponent(textChars)}&display=block" rel="stylesheet">`
        : `<link href="https://fonts.googleapis.com/css2?family=Noto+Naskh+Arabic:wght@400;700&text=${encodeURIComponent(textChars)}&display=block" rel="stylesheet">`;
    }

    // Construir todas las divisiones en paralelo
    const catJobs = await Promise.all(CATALOGS.map(async (cat) => {
      try {
        const raw = await getCatalog(cat.slug);
        if (!raw.coverImg) raw.coverImg = cat.coverImgFolder + '/portada.webp';
        if (!raw.cover) raw.cover = { t1: { es: cat.title }, t2: { es: '' }, division: { es: cat.division } };
        if (!raw.intro) raw.intro = { p1: { es: '' }, bioTitle: { es: '' }, p2: { es: '' } };
        if (!raw.styles) raw.styles = {};
        return buildHTML(theme, lang, raw, cat.imgFolder, cat.coverImgFolder, { front: false, back: false, layout });
      } catch (e) {
        console.error('[catalogo-general-html] Build error ' + cat.slug, e);
        return null;
      }
    }));

    // Combinar HTMLs
    const bodies = [];
    const styles = [];

    const stripScripts = (h) => h.replace(/<script[\s\S]*?<\/script>/gi, '');
    const parts = [buildGeneralPartHTML(lang, 'front', theme, layout), ...catJobs.filter(Boolean), buildGeneralPartHTML(lang, 'back', theme, layout)];
    const fitScript = (parts[0].match(/<script[\s\S]*?<\/script>/i) || [''])[0];

    for (const html of parts) {
      const bm = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
      const sm = html.match(/<style[^>]*>([\s\S]*)<\/style>/i);
      if (bm) bodies.push(stripScripts(bm[1]));
      if (sm) styles.push(sm[1].replace(/@page\s*\{[^}]*\}/g, ''));
    }

    const uniqueCSS = [...new Set(styles)].join('\n');
    const extraCSS = '.pg:last-child{page-break-after:auto}';

    const combinedHTML = `<!doctype html><html lang="${lang}" dir="${isRTL ? 'rtl' : 'ltr'}" class="th-${theme} lay-${layout}">
<head><meta charset="utf-8">
<link rel="preconnect" href="https://res.cloudinary.com" crossorigin>
${fontLink}
<style>@page { size: ${layout === 'h' ? '1280px 720px' : '816px 1056px'}; margin: 0; } ${uniqueCSS} ${extraCSS}</style>
<style>@media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }</style>
</head>
<body>${bodies.join('')}
${fitScript}
<script>window.addEventListener('load',function(){setTimeout(function(){if(window.__catFit)window.__catFit();window.print();},900);});</script>
</html>`;

    return new Response(combinedHTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[catalogo-general-html]', err);
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}
