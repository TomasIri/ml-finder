// ═══════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════
const PROXY = '/ml-proxy?url=';
const FREE_SHIP_MIN = 15000; // Precio mínimo para que "Envío gratis" sea creíble

// ═══════════════════════════════════════════════════════
// SCRAPING - DOM PARSER ENGINE
// ═══════════════════════════════════════════════════════
async function fetchML(url) {
  const r = await fetch(PROXY + encodeURIComponent(url));
  if (!r.ok) throw new Error(`No se pudo conectar (${r.status})`);
  return await r.text();
}

function parseMLDOM(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const items = doc.querySelectorAll('li.ui-search-layout__item');
  const results = [];

  items.forEach(item => {
    // Evitar publicidad
    if (item.classList.contains('commercial') || item.classList.contains('poly-component__advertising')) return;

    const titleEl = item.querySelector('h2, h3, h2.ui-search-item__title, a.poly-component__title');
    if (!titleEl) return;
    const title = titleEl.textContent.trim();

    const priceFraction = item.querySelector('.poly-price__current .andes-money-amount__fraction');
    if (!priceFraction) return;
    const priceRaw = priceFraction.textContent.replace(/\./g, '');
    const price = parseInt(priceRaw, 10);
    if (!price || isNaN(price)) return;

    // Envío gratis (lo validaremos después con el umbral)
    const shippingEl = item.querySelector('.poly-component__shipping');
    const rawFreeShipping = shippingEl && shippingEl.textContent.toLowerCase().includes('gratis');

    // FULL logistics (siempre confiable)
    const isFull = item.querySelector('.poly-component__fulfillment') !== null
      || item.querySelector('svg[aria-label="Full"]') !== null
      || item.innerHTML.includes('fulfillment');

    // Internacional / impuestos
    const lowerText = item.textContent.toLowerCase();
    const isIntl = lowerText.includes('internacional') || lowerText.includes('impuest');

    const aEl = item.querySelector('a');
    const url = aEl ? aEl.href : '';
    if (!url) return;

    // Thumbnail
    const imgEl = item.querySelector('img.poly-component__picture');
    const thumbnail = imgEl ? (imgEl.getAttribute('data-src') || imgEl.src || imgEl.getAttribute('data-srcset') || '') : '';
    const cleanThumb = thumbnail.split(',')[0].split(' ')[0];

    if (title && price && url) {
      results.push({ title, price, url, thumbnail: cleanThumb, rawFreeShipping, isFull, isIntl });
    }
  });

  // Dedup por título exacto (quitar repetidos)
  const seen = new Set();
  return results.filter(r => {
    if (seen.has(r.title)) return false;
    seen.add(r.title);
    return true;
  });
}

// ═══════════════════════════════════════════════════════
// BÚSQUEDA — usa relevancia de ML, ordenamos nosotros
// ═══════════════════════════════════════════════════════
async function searchML(query) {
  // Sin _OrderId_PRICE*ASC: ML devuelve sus resultados por relevancia
  // (así "camara ezviz c6n" trae cámaras, no cables de $500)
  // Nosotros ordenamos por precio después.
  const slug = query.trim().replace(/\s+/g, '-').toLowerCase();
  const url = `https://listado.mercadolibre.com.ar/${encodeURIComponent(slug)}`;
  const html = await fetchML(url);
  const items = parseMLDOM(html);

  // Ordenar por precio de menor a mayor (relevancia ya filtró lo irrelevante)
  return items.sort((a, b) => a.price - b.price);
}

// ═══════════════════════════════════════════════════════
// SELLERS (para el Combo del mismo vendedor)
// ═══════════════════════════════════════════════════════
async function fetchSellerId(productUrl) {
  try {
    const html = await fetchML(productUrl);
    const match = html.match(/"seller_id":(\d+)/) || html.match(/"sellerId":(\d+)/);
    if (match) return match[1];
  } catch(e) { console.warn('No se pudo obtener seller:', e); }
  return null;
}

async function fetchSellerProducts(sellerId) {
  const url = `https://listado.mercadolibre.com.ar/_CustId_${sellerId}_OrderId_PRICE*ASC`;
  const html = await fetchML(url);
  return parseMLDOM(html).sort((a, b) => a.price - b.price);
}

// ═══════════════════════════════════════════════════════
// DETERMINAR SI EL ENVÍO GRATIS ES GENUINO
// ═══════════════════════════════════════════════════════
function resolveShipping(products, threshold) {
  // FULL siempre tiene envío genuino.
  // freeShipping genuino = rawFreeShipping Y precio >= umbral (no truco de "primera compra").
  // Internacional nunca tiene freeShipping.
  products.forEach(p => {
    if (p.isIntl) {
      p.freeShipping = false;
    } else if (p.isFull) {
      p.freeShipping = true; // FULL es 100% confiable
    } else {
      p.freeShipping = p.rawFreeShipping && p.price >= threshold;
    }
  });
}

// ═══════════════════════════════════════════════════════
// ANÁLISIS PRINCIPAL — replica tu proceso de compra
// ═══════════════════════════════════════════════════════
async function analyzeOptions(query) {
  setStep(1);
  const products = await searchML(query);
  if (!products.length) throw new Error('No se encontraron productos. Intentá con otra búsqueda.');
  setStep(1, true);

  // Separar locales vs internacionales
  const localProducts = products.filter(p => !p.isIntl);
  const intlProducts  = products.filter(p => p.isIntl);
  const mainProducts  = localProducts.length > 0 ? localProducts : products;

  // Calcular umbral de envío gratis dinámico
  // Buscamos el menor precio que ML genuinamente da con envío gratis (entre $15k-$60k)
  let threshold = 30000;
  mainProducts.forEach(p => {
    if (p.rawFreeShipping && p.price >= FREE_SHIP_MIN && p.price < 60000 && p.price < threshold) {
      threshold = p.price;
    }
  });

  // Resolver si el envío gratis de cada producto es genuino o comercial
  resolveShipping(mainProducts, threshold);
  resolveShipping(intlProducts, threshold);

  setStep(2);
  const withFree = mainProducts.filter(p => p.freeShipping);
  setStep(2, true);

  setStep(3);
  let opts = [];
  const cheapest = mainProducts[0];
  const bestFree  = withFree[0];

  // ─────────────────────────────────────────────────────
  // OPCIÓN A: El más barato (paga envío aparte)
  // ─────────────────────────────────────────────────────
  opts.push({
    type: 'best',
    label: '💰 Más Barato (+ Envío)',
    product: cheapest,
    complements: [],
    note: cheapest.freeShipping ? '' : 'El envío se suma al total en el carrito de ML.'
  });

  // ─────────────────────────────────────────────────────
  // OPCIÓN B: El más barato con envío gratis ya incluido
  // ─────────────────────────────────────────────────────
  if (bestFree && bestFree !== cheapest) {
    opts.push({
      type: 'free',
      label: '🚚 Envío Gratis Incluido',
      product: bestFree,
      complements: [],
      note: ''
    });
  }

  // ─────────────────────────────────────────────────────
  // OPCIÓN C: Combo del mismo vendedor para llegar a envío gratis
  // Solo aplica si la opción A no tiene envío gratis
  // ─────────────────────────────────────────────────────
  if (!cheapest.freeShipping && cheapest.price < threshold && !cheapest.isIntl) {
    const gap = threshold - cheapest.price;
    let validComplements = [];
    let comboStrategy = '';

    // Intento 1: buscar complementos del mismo vendedor
    const sellerId = await fetchSellerId(cheapest.url);
    if (sellerId) {
      comboStrategy = 'Mismo Vendedor';
      const sellerProducts = await fetchSellerProducts(sellerId);
      // Complementos que cubran el gap Y no sean el mismo producto
      validComplements = sellerProducts.filter(p =>
        p.price >= gap &&
        p.title !== cheapest.title &&
        !p.isIntl
      );
    }

    if (validComplements.length > 0) {
      opts.push({
        type: 'combo',
        label: `🎯 Combo (${comboStrategy}) → Envío Gratis`,
        product: cheapest,
        complements: validComplements.slice(0, 8),
        threshold,
        note: `Sumá un complemento para superar $${Math.round(threshold).toLocaleString('es-AR')} y obtener envío gratis.`
      });
    }
  }

  // ─────────────────────────────────────────────────────
  // RELLENO: si no llegamos a 3 opciones, completar con
  // las siguientes alternativas más baratas (locales primero,
  // internacionales al final con aviso)
  // ─────────────────────────────────────────────────────
  const usedProducts = new Set(opts.map(o => o.product));

  for (const p of mainProducts) {
    if (opts.length >= 3) break;
    if (!usedProducts.has(p)) {
      opts.push({
        type: 'combo',
        label: '📦 Alternativa',
        product: p,
        complements: [],
        note: ''
      });
      usedProducts.add(p);
    }
  }

  for (const p of intlProducts) {
    if (opts.length >= 3) break;
    if (!usedProducts.has(p)) {
      opts.push({
        type: 'combo',
        label: '📦 Alternativa Internacional',
        product: p,
        complements: [],
        note: 'Envío internacional. Puede tener demoras y cargos de aduana adicionales.'
      });
      usedProducts.add(p);
    }
  }

  setStep(3, true);
  setStep(4, true);
  return opts.slice(0, 3);
}

// ═══════════════════════════════════════════════════════
// UI & RENDER
// ═══════════════════════════════════════════════════════
function $p(n) { return '$' + Math.round(n).toLocaleString('es-AR'); }
function trunc(s, max) { return s.length > max ? s.slice(0, max) + '…' : s; }

window.updateComboSelection = function(selectEl, cardId, basePrice) {
  const selectedPrice = parseInt(selectEl.options[selectEl.selectedIndex].dataset.price, 10);
  const selectedUrl   = selectEl.value;

  document.getElementById(`total-${cardId}`).innerHTML =
    `${$p(basePrice + selectedPrice)} <span style="font-size:11px;color:var(--green)">incl. envío</span>`;
  document.getElementById(`comp-cost-${cardId}`).innerText = $p(selectedPrice);
  document.getElementById(`comp-btn-${cardId}`).href = selectedUrl;
};

function renderOptions(opts, query) {
  const grid = document.getElementById('resGrid');
  grid.innerHTML = '';
  document.getElementById('resLbl').textContent = `Mejores opciones de compra para: "${query}"`;

  opts.forEach((opt, idx) => {
    const p = opt.product;
    const card = document.createElement('div');
    card.className = `opt-card ${opt.type}`;

    // Badge de envío — honesto
    let shipHtml;
    if (p.isIntl) {
      shipHtml = `<span class="tag-paid" style="background:#ffecd1;color:#cc5500;font-weight:600;">✈️ Internacional + Impuestos</span>`;
    } else if (p.isFull) {
      shipHtml = `<span class="tag-free">⚡ Envío FULL incluido</span>`;
    } else if (p.freeShipping) {
      shipHtml = `<span class="tag-free">✓ Envío gratis</span>`;
    } else {
      shipHtml = `<span class="tag-paid">Envío no incluido</span>`;
    }

    // Total estimado del producto solo (sin complemento)
    let comboTotalVal = p.freeShipping
      ? `${$p(p.price)} <span style="font-size:11px;color:var(--green)">incl. envío</span>`
      : p.isIntl
        ? `${$p(p.price)} <span style="font-size:11px;color:#cc5500">+ impuestos y envío</span>`
        : `${$p(p.price)} <span style="font-size:11px;color:var(--text3)">+ envío</span>`;

    // Complemento (para combo)
    let compHtml   = '';
    let extraRows  = '';
    if (opt.complements && opt.complements.length > 0) {
      const firstComp = opt.complements[0];
      comboTotalVal = `${$p(p.price + firstComp.price)} <span style="font-size:11px;color:var(--green)">incl. envío</span>`;

      const optionsHtml = opt.complements.map(c =>
        `<option value="${c.url}" data-price="${c.price}">+${$p(c.price)} — ${trunc(c.title, 40)}</option>`
      ).join('');

      compHtml = `
        <div class="comp-box">
          <div class="comp-lbl">➕ Elegí un complemento para obtener Envío Gratis</div>
          <select class="comp-select" onchange="updateComboSelection(this, ${idx}, ${p.price})"
            style="width:100%;border-radius:6px;padding:6px;background:rgba(255,255,255,0.05);color:#fff;border:1px solid rgba(255,255,255,0.1);margin-top:4px;">
            ${optionsHtml}
          </select>
          <div class="comp-note">Sumá este producto al carrito junto con el principal y se activa el envío gratis.</div>
        </div>`;

      extraRows = `<div class="br-row"><span class="lbl">Complemento</span><span class="val" id="comp-cost-${idx}">${$p(firstComp.price)}</span></div>`;
    }

    // Nota extra si la hay
    const noteHtml = opt.note
      ? `<div style="font-size:11px;color:var(--text3);margin:6px 0 2px;padding:6px 8px;border-left:2px solid rgba(255,255,255,0.15);">ℹ️ ${opt.note}</div>`
      : '';

    card.innerHTML = `
      <div class="card-badge">${opt.label}</div>
      <div class="card-top">
        <img class="card-thumb" src="${p.thumbnail}" alt="" onerror="this.style.display='none'" />
        <div class="card-info">
          <div class="card-title">${trunc(p.title, 80)}</div>
          <div class="card-ship">${shipHtml}</div>
        </div>
      </div>
      <div class="card-body">
        ${noteHtml}
        ${compHtml}
        <div class="breakdown">
          <div class="br-row"><span class="lbl">Producto</span><span class="val">${$p(p.price)}</span></div>
          ${extraRows}
          <div class="br-row div total">
            <span class="lbl">Total estimado</span>
            <span class="val" id="total-${idx}">${comboTotalVal}</span>
          </div>
        </div>
        <div class="card-actions">
          <a class="btn-ml" href="${p.url}" target="_blank" rel="noopener noreferrer">Ver en ML →</a>
          ${opt.complements && opt.complements.length > 0
            ? `<a id="comp-btn-${idx}" class="btn-comp" href="${opt.complements[0].url}" target="_blank" rel="noopener noreferrer">Ver complemento</a>`
            : ''}
        </div>
      </div>`;
    grid.appendChild(card);
  });
  document.getElementById('resultsSection').style.display = 'block';
}

// ═══════════════════════════════════════════════════════
// STEPS & CONTROL
// ═══════════════════════════════════════════════════════
function setStep(n, done = false) {
  for (let i = 1; i <= 4; i++) {
    const el = document.getElementById('s' + i);
    if (!el) continue;
    const dot = el.querySelector('.step-dot');
    el.className = 'step';
    if (i < n || (i === n && done)) { el.classList.add('done'); dot.textContent = '✓'; }
    else if (i === n)               { el.classList.add('active'); dot.textContent = i; }
    else                            { dot.textContent = i; }
  }
}

function showErr(msg) { const e = document.getElementById('errCard'); e.textContent = '⚠️ ' + msg; e.classList.add('show'); }
function hideErr()    { document.getElementById('errCard').classList.remove('show'); }

window.startSearch = async function() {
  const query = document.getElementById('productInput').value.trim();
  if (!query) { showErr('Ingresá el producto.'); return; }

  hideErr();
  document.getElementById('resultsSection').style.display = 'none';
  document.getElementById('progCard').classList.add('show');
  const btn = document.getElementById('searchBtn');
  btn.disabled = true; btn.textContent = 'Analizando...';

  for (let i = 1; i <= 4; i++) {
    const el = document.getElementById('s' + i);
    if (el) { el.className = 'step'; el.querySelector('.step-dot').textContent = i; }
  }

  try {
    const opts = await analyzeOptions(query);
    renderOptions(opts, query);
  } catch (err) {
    showErr(err.message || 'Error de conexión con el proxy.');
    console.error(err);
  } finally {
    document.getElementById('progCard').classList.remove('show');
    btn.disabled = false; btn.textContent = '🔍 Analizar';
  }
};

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('input[type=text]').forEach(el => {
    el.addEventListener('keydown', e => { if (e.key === 'Enter') startSearch(); });
  });
});