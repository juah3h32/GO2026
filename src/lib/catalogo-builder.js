// src/lib/catalogo-builder.js
// Generacion HTML del catalogo PDF — diseño editorial 2026 (Carta vertical, 816x1056 px).
// Estructura por division: portada, historia, calidad, unidades, plantas,
// portada de division, paginas de producto (1-2 por pagina), contraportada.
// Importado por catalogo-pdf.js, catalogo-general-pdf.js y catalogo-general-html.js.
import { join, resolve, sep } from 'path';
import { readFileSync, existsSync } from 'fs';
import { translations } from '../i18n';

// layout 'v' = Carta vertical (816x1056), 'h' = horizontal 16:9 (1280x720).
export const PAGE_W = 816;
export const PAGE_H = 1056;
export function pageSize(layout = 'v') {
  return layout === 'h' ? { w: 1280, h: 720 } : { w: PAGE_W, h: PAGE_H };
}
export const normLayout = (l) => (l === 'h' || l === 'horizontal') ? 'h' : 'v';
const normTheme = (t) => t === 'dark' ? 'dark' : 'light';

const ORANGE = '#f36f2c';
const DARK = '#1c2023';
const TEXT = '#4c4f50';
const CELL = '#d9dad9';
const BAR = '#babdbd';

export const LANGS = ['es', 'en', 'pt', 'zh', 'ar'];
export const normLang = (l) => LANGS.includes(l) ? l : 'es';
const stripR = (s) => typeof s === 'string' ? s.replace(/®/g, '') : s;
const T = (obj, lang) => {
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const v = Object.prototype.hasOwnProperty.call(obj, lang) ? obj[lang] : undefined;
    if (v !== undefined && v !== null && v !== '') return stripR(v);
    return stripR((obj.es !== undefined && obj.es !== null && obj.es !== '') ? obj.es : (Object.values(obj)[0] || ''));
  }
  return obj == null ? '' : stripR(obj);
};

// ── Cloudinary URL — solo redimensiona, sin perdida de calidad ──────
function optimizeCloudinaryURL(url, maxWidth = 900) {
  if (!url || typeof url !== 'string') return url;
  if (!/res\.cloudinary\.com/.test(url)) return url;
  return url.replace(
    /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload)\/(v\d+\/)?(.+)$/,
    `$1/f_auto,w_${maxWidth},q_100/$2$3`
  );
}

async function batchPromises(tasks, limit = 6) {
  const results = new Array(tasks.length);
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      try { results[i] = await tasks[i](); } catch (e) { results[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

async function urlToBase64(url, maxWidth = 900) {
  if (!url || !/^https?:\/\//.test(url)) return url;
  const optUrl = optimizeCloudinaryURL(url, maxWidth);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(optUrl, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return url;
    const buf = await res.arrayBuffer();
    const mime = res.headers.get('content-type') || 'image/jpeg';
    return `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
  } catch { return url; }
}

function localFromCloudinary(url, folder) {
  if (!url || !/res\.cloudinary\.com/.test(url) || !folder) return '';
  const rawFile = url.split('/').pop()?.split('?')[0] || '';
  if (!rawFile) return '';
  const base = rawFile.replace(/\.[^.]+$/, '');
  for (const [ext, mime] of [['png','image/png'],['webp','image/webp'],['jpg','image/jpeg'],['jpeg','image/jpeg']]) {
    const r = asset(`images/${folder}/${base}.${ext}`, mime);
    if (r) return r;
  }
  const mime = rawFile.endsWith('.webp') ? 'image/webp' : rawFile.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return asset(`images/${folder}/${rawFile}`, mime);
}

// Precarga imagenes externas del data a base64. Local primero, Cloudinary solo si no hay local.
export async function preloadImages(data, imgFolder = '', coverImgFolder = '') {
  const out = {
    ...data,
    fichas: Array.isArray(data.fichas) ? data.fichas.map(f => ({ ...f })) : data.fichas,
  };
  if (out.coverImg && /^https?:\/\//.test(out.coverImg)) {
    const local = localFromCloudinary(out.coverImg, coverImgFolder);
    out.coverImg = local || await urlToBase64(out.coverImg, 1600);
  }
  if (Array.isArray(out.fichas) && out.fichas.length) {
    const tasks = out.fichas.map((f, i) => {
      const url = (f.img && /^https?:\/\//.test(f.img)) ? f.img : null;
      if (!url) return () => Promise.resolve();
      return () => {
        const local = localFromCloudinary(url, imgFolder);
        if (local) { out.fichas[i] = { ...out.fichas[i], img: local }; return Promise.resolve(); }
        return urlToBase64(url, 1000).then(b64 => { out.fichas[i] = { ...out.fichas[i], img: b64 }; });
      };
    });
    await batchPromises(tasks, 8);
  }
  return out;
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', otf: 'font/otf', ttf: 'font/ttf', woff2: 'font/woff2' };
const _assetCache = new Map();
function asset(relPath, mime) {
  const key = relPath;
  if (_assetCache.has(key)) return _assetCache.get(key);
  let out = '';
  try {
    const root = resolve(process.cwd(), 'public');
    const abs = resolve(root, String(relPath));
    // Solo archivos dentro de public/ (bloquea '../.env' y similares)
    if (abs.startsWith(root + sep) && !/(^|[\\/])\.\.([\\/]|$)/.test(String(relPath)) && existsSync(abs)) {
      const ext = relPath.split('.').pop().toLowerCase();
      out = `data:${MIME[ext] || mime};base64,${readFileSync(abs).toString('base64')}`;
    }
  } catch { out = ''; }
  // Solo cachear assets fijos del diseño (fuentes + catalogo-2026); fichas cambian.
  if (/^(fonts\/|images\/catalogo-2026\/)/.test(relPath)) _assetCache.set(key, out);
  return out;
}

function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
const escBr = (s) => esc(s).replace(/\n/g, '<br>');

// ✓/✗ como SVG inline: Chromium serverless no trae esos glifos.
const CHECK_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px"><path d="M20 6 9 17l-5-5"/></svg>';
const X_SVG     = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px"><path d="M18 6 6 18"/><path d="M6 6l12 12"/></svg>';
function matrixCell(c) {
  const s = String(c ?? '').trim();
  if (s === '✓') return CHECK_SVG;
  if (s === '✗') return X_SVG;
  return escBr(c);
}

function styleStr(path, styles) {
  const s = (styles || {})[path]; if (!s) return '';
  const p = [];
  const ok = (v) => typeof v === 'string' || typeof v === 'number' ? /^[#\w.%(), -]{1,40}$/.test(String(v)) : false;
  const push = (k, v) => { if (v && ok(v)) p.push(k + ':' + v); };
  push('font-size', s.fontSize); push('font-weight', s.fontWeight); push('font-style', s.fontStyle);
  push('text-align', s.textAlign); push('color', s.color);
  return p.length ? ` style="${p.join(';')}"` : '';
}
// ── Textos institucionales (paginas fijas) ──────────────────────────
const UNIT_COUNTS = [4, 2, 1, 3, 1, 1, 2, 1, 1, 1];
const INST = {
  es: {
    cat: 'CATÁLOGO', prods: 'DE PRODUCTOS', tag: 'CATÁLOGO 2026',
    histTop: 'NUESTRA', histWord: 'HISTORIA',
    hist: [
      'Grupo Ortiz es un grupo corporativo mexicano líder en soluciones de empaque, con más de 65 años transformando polipropileno y polietileno en productos que protegen y movilizan la producción del país.',
      'Nuestro portafolio incluye sacos, arpillas, cuerdas, rafias, esquineros, stretch film, empaque flexible, bolsa de rollo punteado y charola de papel; soluciones integrales para la agroindustria nacional y el sector de alimentos y bebidas.'
    ],
    qualTop: 'COMPROMETIDOS CON LA', qualWord: 'CALIDAD',
    qual: 'Estamos comprometidos con la fabricación y venta de empaques elaborados a partir de polímeros plásticos, cumpliendo con las normas aplicables de calidad y seguridad alimentaria, los requisitos legales y reglamentarios, así como aquellos acordados con los clientes, mediante la mejora continua, el cumplimiento de los objetivos del sistema de gestión, la comunicación interna y externa, y la competencia de nuestro personal para lograr la satisfacción del cliente y cumplir con las expectativas de las partes interesadas.',
    unitWord: 'UNIDADES', unitSub: 'DE NEGOCIO',
    units: ['4 PLANTAS DE PRODUCCIÓN DE SACOS', '2 PLANTAS DE PRODUCCIÓN DE ARPILLAS', '1 PLANTA DE PRODUCCIÓN DE CUERDA Y RAFIA', '3 PLANTAS DE PRODUCCIÓN DE STRETCH FILM', '1 PLANTA DE EMPAQUE FLEXIBLE', '1 PLANTA DE RECICLAJE', '2 PLANTAS DE PROTECTORES DE ESQUINEROS', '1 PLANTA DE FLETE', '1 PLANTA DE PRODUCTOS DESECHABLES', '1 PLANTA DE PRODUCCIÓN DE BOLSAS'],
    plantTop: 'DISTRIBUCIÓN DE', plantWord: 'PLANTAS', p1: '1 Planta', p12: '12 Plantas', nl: 'NUEVO LEÓN', mi: 'MICHOACÁN', division: 'DIVISIÓN',
  },
  en: {
    cat: 'CATALOG', prods: 'OF PRODUCTS', tag: 'CATALOG 2026',
    histTop: 'OUR', histWord: 'HISTORY',
    hist: [
      'Grupo Ortiz is a leading Mexican corporate group in packaging solutions, with more than 65 years transforming polypropylene and polyethylene into products that protect and move the country\'s production.',
      'Our portfolio includes sacks, mesh bags, ropes, raffia, edge protectors, stretch film, flexible packaging, perforated roll bags and paper trays; comprehensive solutions for national agribusiness and the food and beverage sector.'
    ],
    qualTop: 'COMMITTED TO', qualWord: 'QUALITY',
    qual: 'We are committed to manufacturing and selling packaging made from plastic polymers, complying with applicable quality and food safety standards, legal and regulatory requirements, and those agreed upon with customers, through continuous improvement, meeting the objectives of the management system, internal and external communication, and the competence of our staff to achieve customer satisfaction and meet the expectations of interested parties.',
    unitWord: 'BUSINESS', unitSub: 'UNITS',
    units: ['4 SACK PRODUCTION PLANTS', '2 MESH BAG PRODUCTION PLANTS', '1 ROPE AND RAFFIA PRODUCTION PLANT', '3 STRETCH FILM PRODUCTION PLANTS', '1 FLEXIBLE PACKAGING PLANT', '1 RECYCLING PLANT', '2 EDGE PROTECTOR PLANTS', '1 FREIGHT PLANT', '1 DISPOSABLE PRODUCTS PLANT', '1 BAG PRODUCTION PLANT'],
    plantTop: 'DISTRIBUTION OF', plantWord: 'PLANTS', p1: '1 Plant', p12: '12 Plants', division: 'DIVISION'
  },
  pt: {
    cat: 'CATÁLOGO', prods: 'DE PRODUTOS', tag: 'CATÁLOGO 2026',
    histTop: 'NOSSA', histWord: 'HISTÓRIA',
    hist: [
      'Grupo Ortiz é um grupo corporativo mexicano líder em soluções de embalagem, com mais de 65 anos transformando polipropileno e polietileno em produtos que protegem e movimentam a produção do país.',
      'Nosso portfólio inclui sacos, sacos de ráfia, cordas, ráfias, cantoneiras, stretch film, embalagem flexível, sacos em rolo picotado e bandejas de papel; soluções integrais para o agronegócio nacional e o setor de alimentos e bebidas.'
    ],
    qualTop: 'COMPROMETIDOS COM A', qualWord: 'QUALIDADE',
    qual: 'Estamos comprometidos com a fabricação e venda de embalagens produzidas a partir de polímeros plásticos, cumprindo as normas aplicáveis de qualidade e segurança alimentar, os requisitos legais e regulamentares, bem como aqueles acordados com os clientes, por meio da melhoria contínua, do cumprimento dos objetivos do sistema de gestão, da comunicação interna e externa e da competência de nossa equipe para alcançar a satisfação do cliente e atender às expectativas das partes interessadas.',
    unitWord: 'UNIDADES', unitSub: 'DE NEGÓCIO',
    units: ['4 FÁBRICAS DE SACOS', '2 FÁBRICAS DE SACOS DE RÁFIA', '1 FÁBRICA DE CORDA E RÁFIA', '3 FÁBRICAS DE STRETCH FILM', '1 FÁBRICA DE EMBALAGEM FLEXÍVEL', '1 FÁBRICA DE RECICLAGEM', '2 FÁBRICAS DE CANTONEIRAS', '1 UNIDADE DE FRETE', '1 FÁBRICA DE DESCARTÁVEIS', '1 FÁBRICA DE SACOLAS'],
    plantTop: 'DISTRIBUIÇÃO DE', plantWord: 'FÁBRICAS', p1: '1 Fábrica', p12: '12 Fábricas', division: 'DIVISÃO'
  },
  zh: {
    cat: '产品目录', prods: 'GRUPO ORTIZ', tag: '2026 目录',
    histTop: '我们的', histWord: '历史',
    hist: [
      'Grupo Ortiz 是墨西哥领先的包装解决方案企业集团，65 年来一直将聚丙烯和聚乙烯转化为保护和运输国家生产的产品。',
      '我们的产品组合包括编织袋、网眼袋、绳索、塑料绳、护角、缠绕膜、软包装、点断式卷袋和纸托盘；为国家农业和食品饮料行业提供综合解决方案。'
    ],
    qualTop: '致力于', qualWord: '品质',
    qual: '我们致力于制造和销售以塑料聚合物为原料的包装，遵守适用的质量和食品安全标准、法律法规要求以及与客户约定的要求，通过持续改进、实现管理体系目标、内外部沟通以及员工能力，实现客户满意并满足相关方的期望。',
    unitWord: '业务', unitSub: '单位',
    units: ['4 座编织袋工厂', '2 座网眼袋工厂', '1 座绳索及塑料绳工厂', '3 座缠绕膜工厂', '1 座软包装工厂', '1 座回收工厂', '2 座护角工厂', '1 个物流单位', '1 座一次性用品工厂', '1 座塑料袋工厂'],
    plantTop: '工厂', plantWord: '分布', p1: '1 座工厂', p12: '12 座工厂', nl: '新莱昂州', mi: '米却肯州', division: '部门'
  },
  ar: {
    cat: 'كتالوج', prods: 'المنتجات', tag: 'كتالوج 2026',
    histTop: 'تعرّف على', histWord: 'تاريخنا',
    hist: [
      'Grupo Ortiz مجموعة مؤسسية مكسيكية رائدة في حلول التعبئة والتغليف، بخبرة تزيد على 65 عامًا في تحويل البولي بروبيلين والبولي إيثيلين إلى منتجات تحمي إنتاج البلاد وتنقله.',
      'تشمل محفظتنا الأكياس وأكياس الشبك والحبال والرافيا وحاميات الزوايا وأفلام التغليف المرنة والتغليف المرن وأكياس اللفائف والصواني الورقية؛ حلول متكاملة للصناعات الزراعية وقطاع الأغذية والمشروبات.'
    ],
    qualTop: 'ملتزمون', qualWord: 'بالجودة',
    qual: 'نلتزم بتصنيع وبيع عبوات مصنوعة من البوليمرات البلاستيكية، مع الامتثال لمعايير الجودة وسلامة الغذاء المعمول بها، والمتطلبات القانونية والتنظيمية، وتلك المتفق عليها مع العملاء، من خلال التحسين المستمر وتحقيق أهداف نظام الإدارة والتواصل الداخلي والخارجي وكفاءة موظفينا لتحقيق رضا العملاء وتلبية توقعات الأطراف المعنية.',
    unitWord: 'وحدات', unitSub: 'الأعمال',
    units: ['4 مصانع للأكياس', '2 مصنعان لأكياس الشبك', '1 مصنع للحبال والرافيا', '3 مصانع لأفلام التغليف', '1 مصنع للتغليف المرن', '1 مصنع لإعادة التدوير', '2 مصنعان لحاميات الزوايا', '1 وحدة شحن', '1 مصنع للمنتجات أحادية الاستخدام', '1 مصنع للأكياس'],
    plantTop: 'توزيع', plantWord: 'المصانع', p1: 'مصنع واحد', p12: '12 مصنعًا', nl: 'نويفو ليون', mi: 'ميتشواكان', division: 'قسم'
  }
};

const FACTORY_SVG = `<svg viewBox="0 0 40 30" width="38" height="29" aria-hidden="true"><path fill="currentColor" d="M2 30V3h6v12l9-6v6l9-6v6l9-6v21z"/><rect fill="var(--win)" x="10" y="22" width="4" height="3"/><rect fill="var(--win)" x="17" y="22" width="4" height="3"/><rect fill="var(--win)" x="24" y="22" width="4" height="3"/></svg>`;

// ── Piezas comunes ──────────────────────────────────────────────────
function chrome(L, { logo = 'left', footer = true } = {}) {
  const logoImg = asset('images/catalogo-2026/logo-go.png');
  const lg = logo === 'none' ? '' : `<img class="lg lg-${logo}" src="${logoImg}" alt="Grupo Ortiz">`;
  return `${lg}<div class="tag">${esc(L.tag)}</div>${footer ? '<div class="foot">GRUPO-ORTIZ.COM</div>' : ''}`;
}

function titleBlock(top, word, { topFirst = true, small = false } = {}) {
  const topEl = top ? `<div class="tb-top">${esc(top)}</div>` : '';
  return `<div class="tb${small ? ' tb-sm' : ''}">
    <div class="tb-ghost fitw">${esc(word)}</div>
    ${topFirst ? topEl : ''}
    <div class="tb-word fitw">${esc(word)}</div>
    ${topFirst ? '' : topEl}
  </div>`;
}

function pageCover(L, lay) {
  if (lay === 'h') {
    return `<section class="pg cover cover-h" style="background-image:url('${asset('images/catalogo-2026/portada-bg.jpg')}')">
      <div class="cv-floor"></div>
      <img class="cv-collage" src="${asset('images/catalogo-2026/collage.png')}" alt="">
      <img class="cv-logo" src="${asset('images/catalogo-2026/logo-go.png')}" alt="Grupo Ortiz">
      <div class="cv-cat fitw">${esc(L.cat)}</div>
      ${L.prods ? `<div class="cv-prods">${esc(L.prods)}</div>` : ''}
      <div class="cv-strip"><span>2026</span></div>
      <div class="foot">GRUPO-ORTIZ.COM</div>
    </section>`;
  }
  return `<section class="pg cover" style="background-image:url('${asset('images/catalogo-2026/portada.jpg')}')">
    <img class="cv-logo" src="${asset('images/catalogo-2026/logo-go.png')}" alt="Grupo Ortiz">
    <div class="cv-cat fitw">${esc(L.cat)}</div>
    ${L.prods ? `<div class="cv-prods">${esc(L.prods)}</div>` : ''}
    <div class="cv-year">2026</div>
    <div class="foot foot-w">GRUPO-ORTIZ.COM</div>
  </section>`;
}

function pageHistoria(L) {
  return `<section class="pg inst">
    ${chrome(L)}
    <div class="col-l">
      ${titleBlock(L.histTop, L.histWord)}
      <hr class="inst-hr">
      <div class="inst-txt">${L.hist.map(p => `<p>${esc(p)}</p>`).join('')}</div>
    </div>
    <img class="hist-img" src="${asset('images/catalogo-2026/historia.jpg')}" alt="">
    <div class="hist-fade"></div>
  </section>`;
}

// Certificaciones vigentes (SVG vectorizados, monocromo: color via currentColor).
const CERTS = [
  { file: 'aib.svg',  label: 'AIB International' },
  { file: 'iso.svg',  label: 'ISO 9001' },
  { file: 'kmd.svg',  label: 'Kosher Pareve (KMD México)' },
  { file: 'lrqa.svg', label: 'FSSC 22000 (LRQA)' },
];
const _svgCache = new Map();
function svgInline(relPath) {
  if (_svgCache.has(relPath)) return _svgCache.get(relPath);
  let out = '';
  try {
    const abs = join(process.cwd(), 'public', relPath);
    if (existsSync(abs)) out = readFileSync(abs, 'utf8').replace(/<\?xml[^>]*>/, '').replace('<svg ', '<svg preserveAspectRatio="xMidYMid meet" ');
  } catch { out = ''; }
  _svgCache.set(relPath, out);
  return out;
}

function pageCalidad(L, theme) {
  return `<section class="pg inst">
    ${chrome(L)}
    <div class="col-l">
      ${titleBlock(L.qualTop, L.qualWord, { small: true })}
      <hr class="inst-hr">
      <div class="inst-txt"><p>${esc(L.qual)}</p></div>
    </div>
    <div class="col-r">
      <div class="certs">${CERTS.map(c => `<div class="cert" title="${esc(c.label)}">${svgInline(`images/catalogo-2026/certs/${c.file}`)}</div>`).join('')}</div>
    </div>
  </section>`;
}

function pageUnidades(L) {
  const rows = L.units.map((u, i) => `<div class="un-row">
      <div class="un-ic">${FACTORY_SVG.repeat(UNIT_COUNTS[i] || 1)}</div>
      <div class="un-bar">${esc(u)}</div>
    </div>`).join('');
  return `<section class="pg inst">
    ${chrome(L)}
    <div class="col-l">${titleBlock(L.unitSub, L.unitWord, { topFirst: false })}</div>
    <div class="col-r"><div class="un">${rows}</div></div>
  </section>`;
}

function pagePlantas(L, theme) {
  return `<section class="pg inst">
    ${chrome(L)}
    <div class="col-l">${titleBlock(L.plantTop, L.plantWord, { small: true })}</div>
    <div class="col-r"><div class="map">
      <img src="${asset(`images/catalogo-2026/mapa${theme === 'dark' ? '-dark' : ''}.png`)}" alt="">
      <div class="map-l map-nl"><b>${esc(L.nl)}</b><span>${esc(L.p1)}</span></div>
      <div class="map-l map-mi"><b>${esc(L.mi)}</b><span>${esc(L.p12)}</span></div>
    </div></div>
  </section>`;
}

function pageBack(lay) {
  return `<section class="pg back back-h" style="background-image:url('${asset('images/catalogo-2026/contraportada-bg.jpg')}')">
    <img class="bk-logo" src="${asset('images/catalogo-2026/logo-go.png')}" alt="Grupo Ortiz">
    <div class="foot foot-w">GRUPO-ORTIZ.COM</div>
  </section>`;
}

// ── Tablas de producto ──────────────────────────────────────────────
function tabla(f, t, fi, styles) {
  const { specs = [], single, cols = {} } = f;
  if (single) {
    const head = specs.map((s, j) => `<th class="${j === 0 ? 'o' : 'd'}"${styleStr(`fichas.${fi}.specs.${j}.c`, styles)}>${esc(s.c)}</th>`).join('');
    const body = specs.map((s) => `<td>${esc(s.min)}${s.uni ? (' ' + esc(s.uni)) : ''}</td>`).join('');
    return `<table class="t"><thead><tr>${head}</tr></thead><tbody><tr>${body}</tr></tbody></table>`;
  }
  const rows = specs.map((s, j) => `
    <tr${s.hl ? ' class="hl"' : ''}>
      <td class="c"${styleStr(`fichas.${fi}.specs.${j}.c`, styles)}>${esc(s.c)}</td>
      <td>${esc(s.min)}</td>
      <td>${esc(s.max)}</td>
      ${cols.tol ? `<td>${esc(s.tol)}</td>` : ''}
      ${cols.uni ? `<td>${esc(s.uni)}</td>` : ''}
      ${cols.met ? `<td class="sm">${esc(s.met)}</td>` : ''}
    </tr>`).join('');
  return `<table class="t">
    <thead>
      <tr>
        <th class="o" rowspan="2">${esc(t.characteristics || 'CARACTERÍSTICAS')}</th>
        <th class="d" colspan="2">${esc(t.measurement || 'MEDICIÓN')}</th>
        ${cols.tol ? `<th class="d" rowspan="2">${esc(t.tolerances || 'TOLERANCIAS')}</th>` : ''}
        ${cols.uni ? `<th class="d" rowspan="2">${esc(t.unit || 'UNIDAD')}</th>` : ''}
        ${cols.met ? `<th class="d" rowspan="2">${esc(t.testMethod || 'MÉTODO DE PRUEBA')}</th>` : ''}
      </tr>
      <tr><th class="d">${esc(t.min || 'MÍNIMO')}</th><th class="d">${esc(t.max || 'MÁXIMO')}</th></tr>
    </thead>
    <tbody>${rows}</tbody></table>`;
}

function matrixTabla(m) {
  const nCols = Math.max((m.headers || []).length, 1 + Math.max(0, ...(m.rows || []).map(r => (r.cells || []).length)));
  const head = (m.headers || []).length
    ? `<tr>${m.headers.map((h, hi) => `<th class="${hi === 0 ? 'o' : 'd'}">${escBr(h)}</th>`).join('')}</tr>` : '';
  const title = m.title ? `<tr><th class="d ttl" colspan="${nCols}">${esc(m.title)}</th></tr>` : '';
  // Filas con label vacio se agrupan bajo el label anterior (rowspan), como en el diseño impreso.
  const rows = m.rows || [];
  const spans = rows.map(() => 0);
  let anchor = -1;
  rows.forEach((r, i) => {
    if (String(r.label ?? '').trim() !== '' || anchor < 0) { anchor = i; spans[i] = 1; }
    else spans[anchor]++;
  });
  const body = rows.map((r, i) => {
    const lab = spans[i] ? `<td class="c"${spans[i] > 1 ? ` rowspan="${spans[i]}"` : ''}>${escBr(r.label)}</td>` : '';
    const cells = (r.cells || []).map(c => `<td>${matrixCell(c)}</td>`).join('');
    const pad = Math.max(0, nCols - 1 - (r.cells || []).length);
    return `<tr>${lab}${cells}${'<td></td>'.repeat(r.cells && r.cells.length ? pad : 0)}</tr>`;
  }).join('');
  return `<table class="t">${(title || head) ? `<thead>${title}${head}</thead>` : ''}<tbody>${body}</tbody></table>
    ${m.note ? `<div class="note">${esc(m.note)}</div>` : ''}`;
}

function colorTabla(ct, ctl) {
  const body = (ct.rows || []).map(r => `<tr><td class="c">${esc(r.color)}</td><td>${esc(r.in)}</td><td>${esc(r.yd)}</td></tr>`).join('');
  return `<table class="t"><thead><tr><th class="o">${esc(ctl.color)}</th><th class="d">${esc(ctl.in)}</th><th class="d">${esc(ctl.yd)}</th></tr></thead><tbody>${body}</tbody></table>`;
}

// Peso de un producto: 2 = ocupa pagina completa, 1 = comparte pagina.
function weight(f) {
  if (f.soon) return 1;
  if (Array.isArray(f.sections) && f.sections.length) return 2;
  const rows = (f.specs?.length || 0) + (f.matrix?.rows?.length || 0) + (f.colorTable?.rows?.length || 0);
  return rows > 12 ? 2 : 1;
}

// Tabla ancha (> 8 columnas): se saca de la columna de texto y va a todo el ancho.
function isWide(f) {
  const m = f.matrix;
  const mCols = (m && m.rows && m.rows.length) ? Math.max((m.headers || []).length, 1 + Math.max(0, ...m.rows.map(r => (r.cells || []).length))) : 0;
  const sCols = (f.specs && f.specs.length) ? 3 + ['tol', 'uni', 'met'].filter(k => f.cols?.[k]).length : 0;
  return Math.max(mCols, sCols) > 6;
}

// Imagen con los ajustes del editor (mover %, escalar, girar, zoom, recorte) — misma semantica que la web.
// v = posicion propia del PDF (pdfVisual[layout]); key = id para el editor de la vista previa.
function visualImg(src, v, extraClass = '', key = '') {
  v = v || {};
  const n = (x, d) => (typeof x === 'number' && isFinite(x)) ? x : d;
  const ox = n(v.offsetX, 0), oy = n(v.offsetY, 0), sc = n(v.scale, 1) * n(v.zoom, 1), rot = n(v.rotate, 0);
  const moved = ox || oy || sc !== 1 || rot;
  const tf = moved ? `transform: translate(${ox}%, ${oy}%) scale(${sc}) rotate(${rot}deg);` : '';
  const clip = (v.clipTop || v.clipBottom) ? ` clip-path: inset(${n(v.clipTop, 0)}% 0 ${n(v.clipBottom, 0)}% 0);` : '';
  const st = (tf + clip).trim();
  return `<img src="${esc(src)}" alt=""${key ? ` data-vis="${esc(key)}"` : ''}${extraClass ? ` class="${extraClass}"` : ''}${st ? ` style="${st}"` : ''}>`;
}

function productBlock(f, i, t, ctl, imgFn, styles, full, lay) {
  const hasSections = Array.isArray(f.sections) && f.sections.length > 0;
  const tables = [];
  if (!f.soon) {
    if (f.specs && f.specs.length) tables.push(tabla(f, t, i, styles));
    if (f.colorTable && f.colorTable.rows && f.colorTable.rows.length) tables.push(colorTabla(f.colorTable, ctl));
    if (f.matrix && f.matrix.rows && f.matrix.rows.length) tables.push(matrixTabla(f.matrix));
  }
  const secs = hasSections ? `<div class="secs">${f.sections.map(sec =>
    `<div class="sec"><div class="sec-h">${esc(sec.title)}</div><ul>${(sec.items || []).map(it => `<li>${esc(it)}</li>`).join('')}</ul></div>`).join('')}</div>` : '';
  const soon = f.soon ? `<div class="soon">${esc(t.soon)} · ${esc(t.soonNote)}</div>` : '';
  const img = f.img ? visualImg(imgFn(f.img), f.pdfVisual?.[lay], f.soon ? 'blur' : '', `f${i}`) : '';
  const head = `<h2 class="pb-h fitw" data-cd-path="fichas.${i}.nombre"${styleStr(`fichas.${i}.nombre`, styles)}>${esc(f.nombre)}</h2><hr class="pb-hr">`;
  const desc = f.desc ? `<p class="pb-p" data-cd-path="fichas.${i}.desc"${styleStr(`fichas.${i}.desc`, styles)}>${esc(f.desc)}</p>` : '';
  if (hasSections) {
    // Layout apilado (como "Bolsa alto vacio"): texto + secciones a todo ancho, imagen grande abajo.
    return `<div class="pb pb-stack${full ? ' pb-full' : ''}"><div class="pb-in">
      ${head}${desc}${soon}${secs}${tables.join('')}
      ${img ? `<div class="pb-img">${img}</div>` : ''}
    </div></div>`;
  }
  if (isWide(f)) {
    return `<div class="pb pb-wide${full ? ' pb-full' : ''}"><div class="pb-in">
      <div class="pb-txt">${head}${desc}${soon}</div>
      ${img ? `<div class="pb-img">${img}</div>` : ''}
      <div class="pb-tables">${tables.join('')}</div>
    </div></div>`;
  }
  return `<div class="pb${full ? ' pb-full' : ''}"><div class="pb-in">
    <div class="pb-txt">${head}${desc}${soon}${tables.join('')}</div>
    ${img ? `<div class="pb-img">${img}</div>` : ''}
  </div></div>`;
}

function productPages(fichas, L, t, ctl, imgFn, styles, lay) {
  const pages = [];
  let cur = [], load = 0;
  fichas.forEach((f, i) => {
    const w = lay === 'h' ? 2 : weight(f);   // horizontal: 1 producto por pagina
    if (load + w > 2 && cur.length) { pages.push(cur); cur = []; load = 0; }
    cur.push({ f, i }); load += w;
  });
  if (cur.length) pages.push(cur);
  return pages.map(pg => {
    const full = pg.length === 1;
    const blocks = pg.map(({ f, i }) => productBlock(f, i, t, ctl, imgFn, styles, full, lay)).join('<hr class="sep">');
    return `<section class="pg prod">${chrome(L, { logo: 'center' })}<div class="prod-in">${blocks}</div></section>`;
  }).join('');
}

function pageDivision(L, coverTr, ghost, introTr, coverImgSrc, styles, vc, lay) {
  return `<section class="pg div">
    ${chrome(L, { logo: 'center' })}
    <div class="col-l">
    <div class="dv-head">
    <div class="dv-ghost">${esc(ghost)}</div>
    <h1 class="dv-h fitw"><span class="o"${styleStr('cover.t1', styles)}>${esc(coverTr.t1)}</span>${coverTr.t2 ? ` <span${styleStr('cover.t2', styles)}>${esc(coverTr.t2)}</span>` : ''}</h1>
    </div>
    <div class="dv-div"${styleStr('cover.division', styles)}>${esc(coverTr.division || L.division)}</div>
    <hr class="dv-hr">
    <div class="dv-txt">
      ${introTr.p1 ? `<p${styleStr('intro.p1', styles)}>${esc(introTr.p1)}</p>` : ''}
      ${introTr.bioTitle ? `<p class="dv-bio"${styleStr('intro.bioTitle', styles)}>${esc(introTr.bioTitle)}</p>` : ''}
      ${introTr.p2 ? `<p${styleStr('intro.p2', styles)}>${esc(introTr.p2)}</p>` : ''}
    </div>
    </div>
    ${coverImgSrc ? `<div class="col-r"><div class="dv-img">${visualImg(coverImgSrc, vc, '', 'cover')}</div></div>` : ''}
  </section>`;
}

// ── CSS + script de ajuste ──────────────────────────────────────────
function fontFaces(lang) {
  const helony = asset('fonts/Helony.otf');
  const morg = asset('fonts/MorganitePro-Bold.otf');
  const morgI = asset('fonts/MorganitePro-BoldOblique.otf');
  let css = '';
  if (helony) css += `@font-face{font-family:'Helony';src:url('${helony}') format('opentype');font-weight:400 800;}`;
  if (morg) css += `@font-face{font-family:'Morganite';src:url('${morg}') format('opentype');font-weight:400 800;}`;
  if (morgI) css += `@font-face{font-family:'MorganiteI';src:url('${morgI}') format('opentype');font-weight:400 800;}`;
  if (lang === 'zh') {
    const r = asset('fonts/NotoSansSC-Regular-subset.woff2');
    const b = asset('fonts/NotoSansSC-Bold-subset.woff2');
    if (r) css += `@font-face{font-family:'Noto Sans SC';src:url('${r}') format('woff2');font-weight:400;}`;
    if (b) css += `@font-face{font-family:'Noto Sans SC';src:url('${b}') format('woff2');font-weight:700 800;}`;
  }
  return css;
}

function css(lang, theme = 'light', lay = 'v') {
  const cjk = lang === 'zh' ? "'Noto Sans SC', 'PingFang SC', " : lang === 'ar' ? "'Noto Naskh Arabic', 'Geeza Pro', " : '';
  const BODY = `'Helony', ${cjk}Arial, Helvetica, sans-serif`;
  const DISP = `'Morganite', ${cjk}Impact, sans-serif`;
  const DISPI = `'MorganiteI', 'Morganite', ${cjk}Impact, sans-serif`;
  const { w: PW, h: PH } = pageSize(lay);
  const dark = theme === 'dark';
  // Paleta por tema (claro = PDF original; oscuro = misma estructura sobre carbon).
  const V = dark ? {
    bg: 'radial-gradient(ellipse 75% 60% at 50% 48%, #2a2b2d 0%, #1f2022 55%, #161718 100%)',
    prodBg: '#1b1b1c', ink: '#ffffff', txt: '#c9c9cc', cell: '#2b2d2f', cellInk: '#e4e4e6',
    thd: '#0b0c0d', bar: '#33373a', barInk: '#ffffff', ghost: '#3b3d40', hr: '#5d6163',
    win: '#1b1b1c', logo: 'brightness(0) invert(1)', map: 'none', sep: '#5d6163'
  } : {
    bg: 'radial-gradient(ellipse 75% 60% at 50% 48%, #ffffff 0%, #f6f6f6 55%, #ececec 100%)',
    prodBg: '#ffffff', ink: DARK, txt: TEXT, cell: CELL, cellInk: TEXT,
    thd: DARK, bar: BAR, barInk: DARK, ghost: '#d6d6d6', hr: '#8d9091',
    win: '#ffffff', logo: 'none', map: 'none', sep: DARK
  };
  return `${fontFaces(lang)}
  @page { size: ${PW}px ${PH}px; margin: 0; }
  :root { --ink: ${V.ink}; --txt: ${V.txt}; --cell: ${V.cell}; --cell-ink: ${V.cellInk}; --thd: ${V.thd};
          --bar: ${V.bar}; --bar-ink: ${V.barInk}; --ghost: ${V.ghost}; --hr: ${V.hr}; --win: ${V.win};
          --fade: ${dark ? '#202123' : '#f2f2f2'}; --fade0: ${dark ? 'rgba(32,33,35,0)' : 'rgba(242,242,242,0)'}; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; background: ${V.prodBg}; }
  body { font-family: ${BODY}; color: var(--txt); }
  .pg { position: relative; width: ${PW}px; height: ${PH}px; overflow: hidden; page-break-after: always; break-after: page; background: ${V.bg}; }
  .pg:last-child { page-break-after: auto; break-after: auto; }
  .o { color: ${ORANGE}; }
  hr { border: 0; margin: 0; }
  .fitw { white-space: nowrap; }

  /* chrome */
  .lg { position: absolute; z-index: 5; filter: ${V.logo}; }
  .lg-left { left: 14px; top: 12px; width: 84px; }
  .lg-center { left: 50%; top: 8px; width: 58px; transform: translateX(-50%); }
  .tag { position: absolute; top: 18px; right: 15px; font-size: 9.3px; letter-spacing: .38em; color: var(--ink); z-index: 5; }
  .foot { position: absolute; bottom: 14px; left: 0; right: 0; text-align: center; font-size: 9.3px; letter-spacing: .14em; color: var(--ink); z-index: 5; }
  .foot-w { color: #fff !important; font-size: 12px; }

  /* portada (vertical) */
  .cover, .back { background-size: cover; background-position: center; }
  .cv-cat { position: absolute; left: 58px; top: 96px; width: 600px; font-family: ${DISPI}; font-size: 300px; line-height: 1; color: #fff; letter-spacing: -.005em; }
  .cv-prods { position: absolute; left: 61px; top: 380px; font-size: 48.4px; letter-spacing: .085em; color: #fff; line-height: 1; }
  .cv-logo { position: absolute; top: 24px; right: 30px; width: 96px; filter: brightness(0) invert(1); z-index: 3; }
  .cv-year { position: absolute; left: 64px; top: 466px; font-size: 39.3px; letter-spacing: .08em; color: #fff; line-height: 1; }

  .back-h::before { content: ''; position: absolute; inset: 0; background: rgba(22,24,26,.86); }
  .bk-logo { position: absolute; left: 50%; top: 46%; width: 190px; transform: translate(-50%, -50%); filter: brightness(0) invert(1); opacity: .78; z-index: 1; }

  .col-l, .col-r, .dv-head { display: contents; }

  /* institucionales */
  .tb { position: absolute; top: 58px; left: 40px; right: 40px; height: 270px; text-align: center; }
  .tb-ghost { position: absolute; left: 0; right: 0; top: -8px; font-family: ${DISP}; font-size: 330px; line-height: .9; color: transparent; -webkit-text-stroke: 1.2px var(--ghost); z-index: 0; }
  .tb-top { position: relative; z-index: 1; font-size: 44px; letter-spacing: .12em; color: var(--ink); line-height: 1; margin-top: 30px; }
  .tb-word { position: relative; z-index: 1; font-family: ${DISP}; font-size: 232px; line-height: .86; color: ${ORANGE}; margin-top: 4px; }
  .tb-word + .tb-top { margin-top: -16px; }
  .tb-sm .tb-top { font-size: 26px; letter-spacing: .1em; margin-top: 34px; }
  .tb-sm .tb-word { margin-top: 8px; }
  .inst-hr { position: absolute; top: 349px; left: 136px; width: 544px; height: 1px; background: var(--hr); }
  .inst-txt { position: absolute; z-index: 1; top: 368px; left: 103px; right: 96px; font-size: 17.2px; line-height: 25.3px; text-align: justify; text-align-last: center; color: var(--txt); }
  .inst-txt p { margin: 0 0 25px; }
  .hist-img { position: absolute; left: 0; top: 440px; width: 816px; height: 616px; object-fit: cover; z-index: 0;
              -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 30%); mask-image: linear-gradient(to bottom, transparent 0, #000 30%); }
  .certs { position: absolute; left: 96px; top: 610px; width: 624px; display: grid; grid-template-columns: 1fr 1fr; gap: 34px 56px; color: ${dark ? '#c8c8ca' : '#9a9a9c'}; }
  .cert { height: 150px; display: flex; align-items: center; justify-content: center; }
  .cert svg { width: 100%; height: 100%; display: block; }
  .un { position: absolute; top: 444px; left: 129px; right: 155px; display: flex; flex-direction: column; gap: 14.5px; }
  .un-row { display: flex; align-items: center; height: 28px; gap: 17px; }
  .un-ic { display: flex; gap: 17px; flex-shrink: 0; color: var(--ink); }
  .un-ic svg { display: block; }
  .un-bar { flex: 1; height: 28px; background: var(--bar); color: var(--bar-ink); font-size: 12.6px; letter-spacing: .02em; display: flex; align-items: center; justify-content: flex-end; padding: 0 10px; white-space: nowrap; overflow: hidden; }
  .map { position: absolute; left: 53px; top: 400px; width: 747px; height: 533px; }
  .map img { width: 100%; height: 100%; display: block; filter: ${V.map}; }
  .map-l { position: absolute; display: flex; flex-direction: column; align-items: center; }
  .map-l b { white-space: nowrap; font-family: ${DISPI}; font-weight: 400; font-size: 69px; line-height: .95; color: var(--ink); }
  .map-l span { font-size: 24.4px; color: var(--ink); margin-top: 8px; }
  .map-nl { left: 63.6%; top: 22.5%; }
  .map-mi { left: 14.7%; top: 68.3%; }

  /* portada de division */
  .dv-ghost { position: absolute; top: 146px; left: 60px; right: auto; text-align: left; font-family: ${DISP}; font-size: 190px; line-height: 1; white-space: nowrap; color: transparent; -webkit-text-stroke: 1.2px var(--ghost); overflow: visible; }
  [dir=rtl] .dv-ghost { left: auto; right: 60px; text-align: right; }
  .dv-h { position: absolute; top: 154px; left: 68px; right: 50px; margin: 0; font-family: ${DISP}; font-weight: 400; font-size: 174px; line-height: 1; color: var(--ink); }
  .dv-div { position: absolute; top: 322px; left: 68px; font-family: ${DISP}; font-size: 57px; letter-spacing: .14em; color: var(--ink); line-height: 1; }
  .dv-hr { position: absolute; top: 420px; left: 68px; width: 225px; height: 1px; background: var(--hr); }
  .dv-txt { position: absolute; z-index: 2; top: 470px; left: 68px; width: 300px; font-size: 16px; line-height: 21.3px; text-align: justify; color: var(--txt); }
  .dv-txt p { margin: 0 0 21px; }
  .dv-bio { color: ${ORANGE}; font-weight: 700; margin-bottom: 6px !important; }
  .dv-img { position: absolute; left: 392px; top: 420px; width: 384px; height: 545px; overflow: hidden; }
  [dir=rtl] .dv-img { left: 40px; }
  [dir=rtl] .dv-txt, [dir=rtl] .dv-hr, [dir=rtl] .dv-h, [dir=rtl] .dv-div { left: auto; right: 68px; }
  .dv-img img { width: 100%; height: 100%; object-fit: contain; object-position: center; display: block; }

  /* producto */
  .prod { background: ${V.prodBg}; }
  .prod-in { position: absolute; top: 96px; bottom: 56px; left: 51px; right: 51px; display: flex; flex-direction: column; }
  .pb { flex: 1 1 0; min-height: 0; overflow: hidden; position: relative; }
  .pb-in { display: flex; gap: 24px; align-items: flex-start; width: 100%; }
  .pb-txt { flex: 1 1 58%; min-width: 0; }
  .pb-img { flex: 0 0 40%; display: flex; align-items: center; justify-content: center; align-self: stretch; overflow: hidden; }
  .pb-img img { width: 100%; max-height: 400px; object-fit: contain; display: block; }
  .pb-full .pb-img img { max-height: 620px; }
  .pb-h { font-family: ${DISP}; font-weight: 400; font-size: 65px; line-height: 1; color: ${ORANGE}; margin: 0 0 6px; }
  .pb-hr { height: 1px; background: var(--hr); width: 357px; max-width: 100%; margin: 0 0 14px; }
  .pb-p { font-size: 12px; line-height: 17.3px; text-align: justify; margin: 0 0 16px; color: var(--txt); }
  .pb-wide .pb-in { flex-wrap: wrap; row-gap: 4px; }
  .pb-wide .pb-txt { flex: 1 1 60%; }
  .pb-wide .pb-img { flex: 0 0 34%; }
  .pb-wide .pb-img img { max-height: 190px; }
  .pb-tables { flex: 0 0 100%; min-width: 0; }
  .pb-stack .pb-in { flex-direction: column; gap: 0; }
  .pb-stack .pb-p { max-width: 100%; }
  .pb-stack .pb-img { width: 100%; flex: 1 1 auto; margin-top: 18px; }
  .sep { height: 1px; background: ${V.sep}; margin: 18px 0 26px; flex-shrink: 0; }
  .soon { color: ${ORANGE}; font-weight: 700; font-size: 13px; margin: 0 0 12px; }
  .blur { filter: blur(4px) grayscale(.2); }

  .t { border-collapse: separate; border-spacing: 2px; width: 100%; margin: 0 0 10px; font-size: 9.5px; line-height: 1.25; table-layout: auto; }
  .t th, .t td { padding: 6px 7px; text-align: center; vertical-align: middle; }
  .t th { color: #fff; font-weight: 400; font-size: 10px; }
  .t th.o { background: ${ORANGE}; }
  .t th.d { background: var(--thd); }
  .t th.ttl { font-size: 11.5px; padding: 7px; }
  .t td { background: var(--cell); color: var(--cell-ink); unicode-bidi: plaintext; }
  .t td.sm { font-size: 8.5px; }
  .t tr.hl td { color: ${ORANGE}; font-weight: 700; }
  .note { font-size: 10.6px; color: var(--txt); margin: 2px 0 10px; }
  .secs { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 4px 0 12px; }
  .sec { background: var(--cell); }
  .sec-h { background: ${ORANGE}; color: #fff; text-align: center; font-size: 12px; padding: 5px 8px; }
  .sec ul { margin: 0; padding: 9px 14px 11px 34px; }
  .sec li { font-size: 11.5px; line-height: 1.45; color: var(--cell-ink); }
  [dir=rtl] .sec ul { padding: 9px 34px 11px 14px; }
  ${lay === 'h' ? cssH(DISP, DISPI) : ''}
  ${cjk ? `.tb-word { line-height: 1.12; } .tb-word + .tb-top { margin-top: 10px; } .tb-top + .tb-word { margin-top: 10px; }
  .tb-ghost { line-height: 1.12; } .pb-h, .dv-h { line-height: 1.15; } .map-l b { line-height: 1.2; }` : ''}
  .lay-v .hist-fade { display: none; }
  ${dark ? `.lay-v .hist-fade { display: block; position: absolute; left: 0; top: 440px; width: 816px; height: 616px; z-index: 0; pointer-events: none;
      background: linear-gradient(to bottom, #1f2022 0%, #1f2022 18%, rgba(31,32,34,.55) 45%, rgba(31,32,34,.15) 75%, rgba(31,32,34,.1) 100%); }
  .lay-h .hist-fade { background: linear-gradient(to right, #202123 0%, rgba(32,33,35,.6) 22%, rgba(32,33,35,0) 45%),
                  linear-gradient(to bottom, #202123 0%, rgba(32,33,35,.75) 25%, rgba(32,33,35,.2) 60%, rgba(32,33,35,.1) 100%); }` : ''}
  `;
}

// Overrides del formato horizontal 1280x720: columnas texto | visual.
function cssH(DISP, DISPI) {
  return `
  .lg-left { left: 16px; top: 12px; width: 70px; }
  .lg-center { top: 8px; width: 50px; }
  .foot { bottom: 12px; }

  .cover-h { background-position: center 30%; }
  .cv-floor { position: absolute; left: 0; right: 0; bottom: 0; height: 170px; background: #fff; }
  .cv-collage { position: absolute; right: 24px; bottom: 34px; width: 700px; z-index: 2; }
  .cv-logo { position: absolute; top: 22px; right: 28px; width: 92px; filter: brightness(0) invert(1); z-index: 3; }
  .cover-h .cv-cat { left: 56px; top: 40px; width: 560px; font-size: 230px; }
  .cover-h .cv-prods { left: 60px; top: 300px; font-size: 38px; }
  .cv-strip { position: absolute; left: 0; top: 366px; width: 250px; height: 56px; background: ${DARK}; border-radius: 0 28px 28px 0; display: flex; align-items: center; padding-left: 60px; }
  .cv-strip span { color: #fff; font-size: 32px; letter-spacing: .08em; }
  .cover-h .foot { color: ${DARK}; z-index: 4; }

  /* columnas centradas verticalmente: texto | visual */
  .col-l { display: flex; position: absolute; left: 56px; top: 64px; bottom: 44px; width: 580px; z-index: 1;
           flex-direction: column; justify-content: center; align-items: center; }
  .col-r { display: flex; position: absolute; right: 56px; top: 64px; bottom: 44px; width: 580px;
           align-items: center; justify-content: center; }
  .tb { position: relative; top: auto; left: auto; right: auto; width: 100%; height: auto; }
  .tb-ghost { top: 50%; transform: translateY(-50%); font-size: 250px; }
  .tb-top { font-size: 34px; margin-top: 0; }
  .tb-word { font-size: 180px; margin-top: 2px; }
  .tb-word + .tb-top { margin-top: -10px; }
  .tb-sm .tb-top { font-size: 22px; margin-top: 0; }
  .inst-hr { position: static; width: 440px; margin: 26px auto 24px; }
  .inst-txt { position: static; width: 500px; font-size: 15px; line-height: 22px; text-align-last: auto; }
  .inst-txt p { margin: 0 0 16px; }
  .inst-txt p:last-child { margin-bottom: 0; }
  .hist-img { left: auto; right: 0; top: 70px; width: 600px; height: 650px;
              -webkit-mask-image: linear-gradient(to right, transparent 0, #000 28%), linear-gradient(to bottom, transparent 0, #000 22%);
              mask-image: linear-gradient(to right, transparent 0, #000 28%), linear-gradient(to bottom, transparent 0, #000 22%);
              -webkit-mask-composite: source-in; mask-composite: intersect; }
  .hist-fade { display: block; position: absolute; left: auto; right: 0; top: 70px; width: 600px; height: 650px; z-index: 0; pointer-events: none;
      background: linear-gradient(to right, var(--fade) 0%, var(--fade0) 32%), linear-gradient(to bottom, var(--fade) 0%, var(--fade0) 30%); }
  .certs { position: static; width: 100%; gap: 40px 56px; }
  .cert { height: 140px; }
  .un { position: static; width: 100%; gap: 10px; }
  .un-row { height: 30px; gap: 14px; }
  .un-ic { gap: 14px; }
  .un-bar { height: 30px; font-size: 12px; }
  .map { position: relative; left: auto; right: auto; top: auto; width: 100%; height: auto; aspect-ratio: 747 / 533; }
  .map-l b { font-size: 58px; }
  .map-l span { font-size: 20px; }

  .div .col-l { align-items: flex-start; }
  .dv-head { display: block; position: relative; width: 100%; }
  .dv-ghost { top: 50%; left: 0; right: auto; transform: translateY(-50%); text-align: left; font-size: 175px; overflow: visible; z-index: 0; }
  [dir=rtl] .dv-ghost { left: auto; right: 0; text-align: right; }
  .dv-h { position: relative; top: auto; left: auto; right: auto; width: 100%; font-size: 150px; z-index: 1; }
  .dv-div { position: static; font-size: 46px; margin-top: 4px; }
  .dv-hr { position: static; width: 220px; margin: 26px 0 22px; }
  .dv-txt { position: static; width: 520px; font-size: 15px; line-height: 21px; }
  .dv-txt p { margin: 0 0 14px; }
  .dv-txt p:last-child { margin-bottom: 0; }
  .dv-img { position: relative; left: auto; top: auto; width: 100%; height: 100%; }

  .prod-in { top: 74px; bottom: 44px; left: 64px; right: 64px; }
  .pb-in { gap: 40px; align-items: center; }
  .pb-txt { flex: 1 1 58%; }
  .pb-img { flex: 0 0 38%; }
  .pb-full .pb-img img { max-height: 540px; }
  .pb-wide .pb-in { align-items: flex-start; height: auto; }
  .pb-wide .pb-img img { max-height: 200px; }
  .pb-stack .pb-in { display: grid; grid-template-columns: minmax(0, 58fr) minmax(0, 38fr); column-gap: 40px; align-items: start; }
  .pb-stack .pb-in > * { grid-column: 1; }
  .pb-stack .pb-in > .pb-img { grid-column: 2; grid-row: 1 / span 20; align-self: center; margin-top: 0; }
  .pb-stack .pb-img img { max-height: 520px; }
  .pb-stack .secs { grid-template-columns: 1fr; }
  .pb { display: flex; align-items: center; }
  .pb-h { font-size: 92px; margin-bottom: 8px; }
  .pb-hr { width: 420px; margin-bottom: 18px; }
  .pb-p { font-size: 15.5px; line-height: 23px; margin-bottom: 20px; }
  .pb-wide .pb-img img { max-height: 240px; }
  .t { font-size: 12.5px; border-spacing: 3px; }
  .t th { font-size: 12.5px; }
  .t th, .t td { padding: 9px 10px; }
  .t th.ttl { font-size: 14px; padding: 9px; }
  .t td.sm { font-size: 11px; }
  .note { font-size: 12.5px; }
  .secs { gap: 20px; }
  .sec-h { font-size: 14px; padding: 7px 10px; }
  .sec li { font-size: 13.5px; }
  `;
}

// Ajuste final en el navegador: titulos que no caben se reducen,
// bloques de producto que desbordan se escalan con zoom.
const FIT_SCRIPT = `<script>
(function(){
  // Recorta el margen vacio (transparente o blanco) de cada imagen de producto/division
  // con object-view-box, para que el producto llene su zona.
  function trim(img){
    if (img.__trimmed || !img.naturalWidth) return; img.__trimmed = 1;
    try {
      var W = Math.min(240, img.naturalWidth), H = Math.max(1, Math.round(img.naturalHeight * W / img.naturalWidth));
      var c = document.createElement('canvas'); c.width = W; c.height = H;
      var x = c.getContext('2d'); x.drawImage(img, 0, 0, W, H);
      var d = x.getImageData(0, 0, W, H).data, hasA = false, i;
      for (i = 3; i < d.length; i += 16) { if (d[i] < 250) { hasA = true; break; } }
      var t = H, b = -1, l = W, r = -1;
      for (var y = 0; y < H; y++) for (var xx = 0; xx < W; xx++) {
        i = (y * W + xx) * 4;
        var full = hasA ? d[i + 3] > 20 : !(d[i] > 244 && d[i + 1] > 244 && d[i + 2] > 244);
        if (full) { if (y < t) t = y; if (y > b) b = y; if (xx < l) l = xx; if (xx > r) r = xx; }
      }
      if (b < 0) return;
      var m = 0.015;
      var pt = Math.max(0, t / H - m), pb = Math.max(0, (H - 1 - b) / H - m), pl = Math.max(0, l / W - m), pr = Math.max(0, (W - 1 - r) / W - m);
      if (pt + pb + pl + pr < 0.04) return;
      img.style.objectViewBox = 'inset(' + (pt * 100).toFixed(2) + '% ' + (pr * 100).toFixed(2) + '% ' + (pb * 100).toFixed(2) + '% ' + (pl * 100).toFixed(2) + '%)';
    } catch (e) {}
  }
  function fit(){
    document.querySelectorAll('.pb-img img, .dv-img img').forEach(trim);
    document.querySelectorAll('.fitw').forEach(function(el){
      var max = el.parentElement ? el.parentElement.clientWidth : el.clientWidth;
      if (el.classList.contains('cv-cat') || el.classList.contains('dv-h') || el.classList.contains('tb-ghost') || el.classList.contains('tb-word')) max = el.clientWidth || max;
      var fs = parseFloat(getComputedStyle(el).fontSize), g = 0;
      while (el.scrollWidth > max + 1 && fs > 14 && g++ < 200) { fs -= 2; el.style.fontSize = fs + 'px'; }
    });
    // Tabla que no cabe en la columna de texto: se pasa a ancho completo bajo el texto (no se encima con la imagen)
    document.querySelectorAll('.pb').forEach(function(pb){
      var txt = pb.querySelector('.pb-txt'), inn = pb.firstElementChild;
      if (!txt || !inn || pb.classList.contains('pb-wide')) return;
      inn.style.zoom = '';
      var tooWide = false;
      txt.querySelectorAll('table.t').forEach(function(t){ if (t.scrollWidth > txt.clientWidth + 2) tooWide = true; });
      if (!tooWide) return;
      pb.classList.add('pb-wide');
      var box = document.createElement('div'); box.className = 'pb-tables';
      Array.prototype.slice.call(txt.children).forEach(function(n){ if (n.matches('table.t, .note')) box.appendChild(n); });
      inn.appendChild(box);
    });
    var isH = document.documentElement.classList.contains('lay-h');
    function toWide(pb){
      var txt = pb.querySelector('.pb-txt'), inn = pb.firstElementChild;
      pb.classList.add('pb-wide');
      var box = document.createElement('div'); box.className = 'pb-tables';
      Array.prototype.slice.call(txt.children).forEach(function(n){ if (n.matches('table.t, .note')) box.appendChild(n); });
      inn.appendChild(box);
    }
    function fitPb(pb){
      var inner = pb.firstElementChild; if (!inner) return 1;
      var H = pb.clientHeight;
      var wide = pb.classList.contains('pb-wide');
      var col = wide ? pb : pb.querySelector('.pb-txt');
      var tables = pb.querySelectorAll('table.t');
      var over = function () {
        var r = inner.getBoundingClientRect();
        if (r.height > H + 1 || r.width > pb.clientWidth + 1) return true;
        // tabla mas ancha que su columna (el zoom cambia anchos minimos): se encimaria o se cortaria
        if (col) { var cr = col.getBoundingClientRect(); for (var k = 0; k < tables.length; k++) { var t = tables[k].getBoundingClientRect(); if (t.right > cr.right + 1 || t.left < cr.left - 1) return true; } }
        return false;
      };
      inner.style.zoom = '';
      var z = 1, g = 0;
      if (!isH || pb.classList.contains('pb-full')) {
        // agrandar mientras quepa y quede aire (contenido corto se ve diminuto)
        var lim = isH ? 0.86 : 0.92;
        while (z < 1.35 && g++ < 20) {
          inner.style.zoom = z + 0.05;
          if (over() || inner.getBoundingClientRect().height > H * lim) { inner.style.zoom = z; break; }
          z += 0.05;
        }
        inner.style.zoom = z;
      }
      g = 0;
      while (over() && z > 0.45 && g++ < 60) { z -= 0.03; inner.style.zoom = z; }
      return z;
    }
    document.querySelectorAll('.pb').forEach(function(pb){
      fitPb(pb);
      // vertical: tabla ancha frena el crecimiento y deja hueco -> pasarla a ancho completo
      if (!isH && !pb.classList.contains('pb-wide') && pb.querySelector('.pb-txt table.t') && pb.firstElementChild.getBoundingClientRect().height < pb.clientHeight * 0.7) {
        toWide(pb);
        fitPb(pb);
      }
    });
    window.__catFitted = true;
  }
  window.__catFit = fit;
  function run(){ (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(fit); }
  if (document.readyState === 'complete') run(); else window.addEventListener('load', run);
})();
</script>`;

function shell(lang, body, theme = 'light', lay = 'v') {
  lang = normLang(lang); theme = normTheme(theme); lay = normLayout(lay);
  const isRTL = lang === 'ar';
  return `<!doctype html><html lang="${lang}" dir="${isRTL ? 'rtl' : 'ltr'}" class="th-${theme} lay-${lay}"><head><meta charset="utf-8"><style>${css(lang, theme, lay)}</style></head><body>${body}${FIT_SCRIPT}</body></html>`;
}

function labels(lang) {
  const L = { ...INST.es, ...(INST[lang] || {}) };
  return L;
}

// Paginas institucionales de apertura (portada + historia + calidad + unidades + plantas).
export function frontPagesHTML(lang = 'es', layout = 'v', theme = 'light') {
  const L = labels(lang), lay = normLayout(layout), th = normTheme(theme);
  return pageCover(L, lay) + pageHistoria(L) + pageCalidad(L, th) + pageUnidades(L) + pagePlantas(L, th);
}

// Documento solo con portada+institucionales (part='front') o contraportada (part='back').
export function buildGeneralPartHTML(lang = 'es', part = 'front', theme = 'light', layout = 'v') {
  lang = normLang(lang);
  const lay = normLayout(layout);
  return shell(lang, part === 'back' ? pageBack(lay) : frontPagesHTML(lang, lay, theme), normTheme(theme), lay);
}

// opts.front / opts.back: incluir paginas institucionales y contraportada (default true).
// opts.layout: 'v' (vertical, default) | 'h' (horizontal). theme: 'light' | 'dark'.
export function buildHTML(theme = 'light', lang = 'es', data = {}, imgFolder = 'stretch', coverImgFolder = 'catalogos', opts = {}) {
  const { front = true, back = true } = opts;
  const lay = normLayout(opts.layout);
  theme = normTheme(theme);
  lang = normLang(lang);
  const intro = data.intro || {}, fichas = data.fichas || [], coverImg = data.coverImg, cover = data.cover || {};
  const styles = data.styles || {};

  function imgFn(name) {
    if (!name) return '';
    if (/^data:/.test(name)) return name;
    if (/^https?:\/\//.test(name)) {
      const folder = name.toLowerCase().includes('portada') ? coverImgFolder : imgFolder;
      const local = localFromCloudinary(name, folder);
      if (local) return local;
      return optimizeCloudinaryURL(name, 1000);
    }
    if (name.startsWith('/')) return asset(name.replace(/^\//, ''), 'image/png');
    const folder = name.includes('portada') ? coverImgFolder : imgFolder;
    return asset(`images/${folder}/${name}`, 'image/png');
  }

  const UI = {
    es: { soon: 'PRÓXIMAMENTE', soonNote: 'Este producto estará disponible pronto.' },
    en: { soon: 'COMING SOON', soonNote: 'This product will be available soon.' },
    pt: { soon: 'EM BREVE', soonNote: 'Este produto estará disponível em breve.' },
    zh: { soon: '即将推出', soonNote: '该产品即将上市。' },
    ar: { soon: 'قريباً', soonNote: 'سيتوفر هذا المنتج قريباً.' }
  };
  const ui = UI[lang] || UI.es;
  const base = translations[lang] || translations.es;
  const t = { soon: ui.soon, soonNote: ui.soonNote, ...(base.digital_catalog || {}), ...(base.common || {}) };
  const L = labels(lang);

  const introTr = { p1: T(intro.p1, lang), bioTitle: T(intro.bioTitle, lang), p2: T(intro.p2, lang) };
  const coverTr = { t1: T(cover.t1, lang), t2: T(cover.t2, lang), division: T(cover.division, lang) };
  const ghost = [T(cover.t1, 'en'), T(cover.t2, 'en')].filter(Boolean).join(' ').toUpperCase();

  const _ne = (v) => v !== '' && v !== null && v !== undefined;
  const fichasTr = fichas.map(f => {
    const specs = (f.specs || []).map(s => ({
      ...s, c: T(s.c, lang), min: T(s.min, lang), max: T(s.max, lang),
      tol: T(s.tol, lang), uni: T(s.uni, lang), met: T(s.met, lang)
    }));
    const cols = { min: specs.some(s => _ne(s.min)), max: specs.some(s => _ne(s.max)), tol: specs.some(s => _ne(s.tol)), uni: specs.some(s => _ne(s.uni)), met: specs.some(s => _ne(s.met)) };
    const single = cols.min && !cols.max;
    const matrix = (f.matrix && Array.isArray(f.matrix.rows) && f.matrix.rows.length) ? {
      title: T(f.matrix.title, lang), note: T(f.matrix.note, lang),
      headers: (f.matrix.headers || []).map(h => T(h, lang)),
      rows: f.matrix.rows.map(r => ({ label: T(r.label, lang), cells: (r.cells || []).map(c => T(c, lang)) }))
    } : null;
    const colorTable = (f.colorTable && Array.isArray(f.colorTable.rows) && f.colorTable.rows.length) ? {
      rows: f.colorTable.rows.map(r => ({ color: T(r.color, lang), in: T(r.in, lang), yd: T(r.yd, lang) }))
    } : null;
    const sections = Array.isArray(f.sections) ? f.sections.map(sec => ({
      title: T(sec.title, lang),
      items: (sec.items || []).map(it => T(it, lang)),
    })).filter(sec => sec.title || sec.items.length) : [];
    return { ...f, nombre: T(f.nombre, lang), desc: T(f.desc, lang), sections, specs, cols, single, matrix, colorTable };
  });

  const CT_LABELS = {
    es: { color: 'Color', in: 'Medidas (pulgadas)', yd: 'Medidas (yardas)' },
    en: { color: 'Color', in: 'Measures (inches)', yd: 'Measures (yards)' },
    pt: { color: 'Cor', in: 'Medidas (polegadas)', yd: 'Medidas (jardas)' },
    zh: { color: '颜色', in: '尺寸（英寸）', yd: '尺寸（码）' },
    ar: { color: 'اللون', in: 'القياسات (بوصة)', yd: 'القياسات (ياردة)' }
  };
  const ctl = CT_LABELS[lang] || CT_LABELS.es;

  const body = (front ? frontPagesHTML(lang, lay, theme) : '')
    + pageDivision(L, coverTr, ghost, introTr, imgFn(coverImg), styles, data.pdfVisualCover?.[lay], lay)
    + productPages(fichasTr, L, t, ctl, imgFn, styles, lay)
    + (back ? pageBack(lay) : '');
  return shell(lang, body, theme, lay);
}
