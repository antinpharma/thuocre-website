import { readFile, writeFile, appendFile, access, mkdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext, Script } from 'node:vm';
import { createHash } from 'node:crypto';
import { syncImages } from './sync-images.mjs';
import { buildAudit, readSheetsJson, delay } from './price-audit.mjs';

export function readWindow(source, key) {
  const context = { window: {} };
  runInNewContext(source, context, { timeout: 1000 });
  return JSON.parse(JSON.stringify(context.window[key]));
}

function normHeader(value) {
  return String(value ?? '').normalize('NFC').trim().toLowerCase();
}

function normAsciiHeader(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').trim().toLowerCase();
}

function parseViNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const txt = String(raw ?? '').trim();
  if (!txt) return 0;
  const cleaned = txt.replace(/\s+/g, '');
  if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(cleaned)) {
    return Number(cleaned.replace(/\./g, '').replace(',', '.')) || 0;
  }
  if (/^-?\d+(?:,\d+)?$/.test(cleaned)) {
    return Number(cleaned.replace(',', '.')) || 0;
  }
  return Number(cleaned.replace(/,/g, '')) || 0;
}

export function normalizeExpiryDate(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 20000 && raw < 90000) {
    // Google Sheets serial date (days since 1899-12-30)
    const ms = Math.round((raw - 25569) * 86400000);
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = String(d.getUTCFullYear());
      return `${dd}/${mm}/${yyyy}`;
    }
  }
  const text = String(raw).trim();
  if (!text) return '';
  const dmy = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0'), mm = dmy[2].padStart(2, '0'), yyyy = dmy[3];
    const dt = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
    if (dt.getUTCFullYear() === Number(yyyy) && dt.getUTCMonth() === Number(mm) - 1 && dt.getUTCDate() === Number(dd)) {
      return `${dd}/${mm}/${yyyy}`;
    }
  }
  const ymd = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (ymd) {
    const yyyy = ymd[1], mm = ymd[2].padStart(2, '0'), dd = ymd[3].padStart(2, '0');
    const dt = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
    if (dt.getUTCFullYear() === Number(yyyy) && dt.getUTCMonth() === Number(mm) - 1 && dt.getUTCDate() === Number(dd)) {
      return `${dd}/${mm}/${yyyy}`;
    }
  }
  return '';
}

function expirySortKey(exp) {
  const m = String(exp || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '9999-99-99';
}

export function updatePrices(products, values, multiplier = 1000, fallbacks = {}, priceColumnHeader = 'giá hiển thị') {
  if (![1, 1000].includes(multiplier)) throw new Error('Expected an explicit price multiplier of 1 or 1000.');
  if (!fallbacks || typeof fallbacks !== 'object' || Array.isArray(fallbacks)
    || Object.entries(fallbacks).some(([id, price]) => !/^\d+$/.test(id) || !Number.isSafeInteger(price) || price <= 0)) {
    throw new Error('Expected explicitly confirmed fallback prices in whole VND by Product ID.');
  }
  if (!Array.isArray(products) || !products.length) throw new Error('Catalogue is empty.');
  const ids = products.map(p => String(p.productId ?? '').trim());
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
    throw new Error('Catalogue must contain unique, nonempty Product IDs.');
  }
  const headers = Array.isArray(values?.[1]) ? values[1].map(normHeader) : null;
  const targetPriceHeader = normHeader(priceColumnHeader || 'giá hiển thị');
  const required = ['product_id', 'sales_region_code', targetPriceHeader];
  if (!Array.isArray(headers) || required.some(h => headers.filter(v => v === h).length !== 1)) {
    throw new Error(`Expected unique price headers (${required.join(', ')}) in row 2. Catalogue was not changed.`);
  }
  const [idCol, regionCol, priceCol] = required.map(h => headers.indexOf(h));
  const byId = new Map();
  for (const row of values.slice(2)) {
    if (row[regionCol] !== 'MIENNAM') continue;
    const id = String(row[idCol] ?? '').trim();
    if (!id) continue;
    const value = row[priceCol];
    // Only accept actual positive numbers from UNFORMATTED_VALUE, never infer separators.
    const price = typeof value === 'number' && Number.isFinite(value) && value > 0
      && Number.isSafeInteger(Math.round(value * multiplier)) && Math.round(value * multiplier) > 0
      ? Math.round(value * multiplier) : null;
    if (!byId.has(id)) byId.set(id, new Set());
    byId.get(id).add(price);
  }
  if (!byId.size) throw new Error('No MIENNAM data found. Catalogue was not changed.');
  const changes = [];
  const uncertain = [];
  const updated = products.map((product, index) => {
    const candidates = byId.get(ids[index]);
    // Missing, <= 0, invalid or conflicting prices become 'Liên hệ'.
    const number = candidates ? (candidates.size === 1 ? [...candidates][0] : null)
      : (Object.hasOwn(fallbacks, ids[index]) ? fallbacks[ids[index]] : null);
    const price = number == null ? 'Liên hệ' : number.toLocaleString('vi-VN') + 'đ';
    if (number == null) uncertain.push(ids[index]);
    if (price !== product.price) changes.push({ productId: ids[index], before: product.price, after: price });
    return { ...product, price };
  });
  return { products: updated, changes, uncertain };
}

export function updateCatalogue(products, values, multiplier, fallbacks = {}, priceColumnHeader = 'giá hiển thị') {
  const headers = Array.isArray(values?.[1]) ? values[1].map(normHeader) : null;
  const targetPriceHeader = normHeader(priceColumnHeader || 'giá hiển thị');
  const required = ['product_id', 'sales_region_code', 'product_name', 'brand', 'product_category', targetPriceHeader];
  if (!Array.isArray(headers) || required.some(name => headers.filter(h => h === name).length !== 1)) {
    throw new Error('Expected unique catalogue headers in row 2. Catalogue was not changed.');
  }
  const columns = Object.fromEntries(required.map(name => [name, headers.indexOf(name)]));
  const text = value => typeof value === 'string' ? value.trim() : '';
  const byId = new Map();
  for (const row of values.slice(2)) {
    if (row[columns.sales_region_code] !== 'MIENNAM') continue;
    const productId = String(row[columns.product_id] ?? '').trim();
    if (!productId) throw new Error('A MIENNAM product is missing its Product ID. Catalogue was not changed.');
    const details = {
      name: text(row[columns.product_name]),
      brand: text(row[columns.brand]),
      category: text(row[columns.product_category]),
    };
    if (byId.has(productId) && JSON.stringify(byId.get(productId)) !== JSON.stringify(details)) {
      throw new Error(`Product ${productId} has conflicting source details. Catalogue was not changed.`);
    }
    byId.set(productId, details);
  }
  if (!byId.size) throw new Error('No MIENNAM products found. Catalogue was not changed.');
  const original = new Map(products.map(p => [String(p.productId), p]));
  if (original.size !== products.length) throw new Error('Duplicate catalogue IDs.');
  const merged = products.map(product => {
    const source = byId.get(String(product.productId));
    if (!source) return { ...product }; // Never delete an existing product automatically.
    const updated = { ...product };
    for (const [field, value] of Object.entries(source)) if (value) updated[field] = value;
    return updated;
  });
  let added = 0;
  for (const [productId, source] of byId) {
    if (original.has(productId)) continue;
    merged.push({
      productId,
      ...source,
      name: source.name || 'Đang cập nhật',
      category: source.category || 'Khác',
      active: '',
      indication: '',
      spec: '',
      price: 'Liên hệ',
      image: '',
      visible: true,
    });
    added++;
  }
  const priced = updatePrices(merged, values, multiplier, fallbacks, priceColumnHeader);
  const changes = priced.products.filter(p => JSON.stringify(original.get(p.productId)) !== JSON.stringify(p)).map(p => ({ productId: p.productId }));
  return { ...priced, changes, added };
}

export function mergeManualProductRows(products, manualValues) {
  if (!Array.isArray(manualValues) || manualValues.length < 2) {
    return { products, manualExtras: new Map(), manualAdded: 0 };
  }
  const headers = manualValues[0].map(normHeader);
  const col = name => headers.indexOf(name);
  const idCol = col('product_id'), regionCol = col('sales_region_code'), nameCol = col('product_name');
  const brandCol = col('brand'), catCol = col('product_category');
  const activeCol = col('hoạt chất'), indCol = col('chỉ định'), imgCol = col('link ảnh url'), specCol = col('quy cách');
  if (idCol < 0 || regionCol < 0 || nameCol < 0) {
    return { products, manualExtras: new Map(), manualAdded: 0 };
  }
  const existing = new Set(products.map(p => String(p.productId)));
  const out = [...products];
  const manualExtras = new Map();
  let manualAdded = 0;
  for (const row of manualValues.slice(1)) {
    if (String(row[regionCol] ?? '').trim() !== 'MIENNAM') continue;
    const id = String(row[idCol] ?? '').trim();
    if (!id) continue;
    const str = idx => idx >= 0 && typeof row[idx] === 'string' ? row[idx].trim() : '';
    const name = str(nameCol), brand = str(brandCol), cat = str(catCol);
    if (!existing.has(id) && name) {
      out.push({
        productId: id,
        name,
        brand,
        category: cat || 'Khác',
        active: '',
        indication: '',
        spec: str(specCol),
        price: 'Liên hệ',
        image: '',
        visible: true,
      });
      existing.add(id);
      manualAdded++;
    }
    manualExtras.set(id, {
      spec: str(specCol),
      active: str(activeCol),
      indication: str(indCol),
      imageUrl: str(imgCol),
    });
  }
  return { products: out, manualExtras, manualAdded };
}

export function readBdStocks(values, checkValues = null) {
  const headers = Array.isArray(values?.[1]) ? values[1].map(normHeader) : [];
  const idCol = headers.indexOf('product_id'), regionCol = headers.indexOf('sales_region_code');
  if (idCol < 0 || regionCol < 0) throw new Error('Missing stock matching headers in Data san.');
  const targetStockHeader = normHeader('Tồn khả dụng');
  const stockCols = headers.map((h, idx) => h === targetStockHeader ? idx : -1).filter(idx => idx >= 0);
  if (stockCols.length !== 1) {
    throw new Error('Expected unique Tồn khả dụng header in Data san row 2. Catalogue was not changed.');
  }
  const stockCol = stockCols[0];
  const rawById = new Map();
  for (const row of values.slice(2)) {
    if (row[regionCol] !== 'MIENNAM') continue;
    const id = String(row[idCol] ?? '').trim(), raw = row[stockCol];
    if (!id) continue;
    const valid = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0;
    if (!rawById.has(id)) rawById.set(id, new Set());
    rawById.get(id).add(valid ? Math.round(raw) : null);
  }
  if (!rawById.size) throw new Error('No MIENNAM stock rows found in Data san. Catalogue was not changed.');
  let presentInCheck = null;
  if (Array.isArray(checkValues)) {
    const chHeaders = checkValues?.[1]?.slice(0, 6) || [];
    const chIdCol = chHeaders.indexOf('product_id'), chRegionCol = chHeaders.indexOf('sales_region_code');
    if (chIdCol >= 0 && chRegionCol >= 0) {
      presentInCheck = new Set();
      for (const row of checkValues.slice(2)) {
        if (row[chRegionCol] !== 'MIENNAM') continue;
        const id = String(row[chIdCol] ?? '').trim();
        if (id) presentInCheck.add(id);
      }
    }
  }
  const stocks = new Map();
  for (const [id, candidates] of rawById) {
    const val = candidates.size === 1 ? [...candidates][0] : null;
    if (presentInCheck && !presentInCheck.has(id)) stocks.set(id, 0);
    else if (val !== null) stocks.set(id, val);
  }
  return { stocks, presentInCheck };
}

export function readMisaStocks(values) {
  const headers = values?.[0]?.map(normAsciiHeader);
  if (!Array.isArray(headers)) throw new Error('Expected MISA stock headers in row 1. Catalogue was not changed.');
  const codeCol = headers.findIndex(h => /^ma hang$/.test(h));
  const stockCol = headers.findIndex(h => /^sl ton/.test(h));
  if (codeCol < 0 || stockCol < 0) {
    throw new Error('Expected Mã hàng and SL tồn headers in MISA TongHop_SKU row 1. Catalogue was not changed.');
  }
  const stocks = new Map();
  for (const row of values.slice(1)) {
    const id = String(row[codeCol] ?? '').trim();
    if (!id) continue;
    const raw = row[stockCol];
    let qty = 0;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      qty = Math.max(0, Math.round(raw));
    } else if (typeof raw === 'string' && raw.trim()) {
      const txt = raw.trim();
      if (/^#(?:REF!|N\/A|VALUE!|ERROR!|DIV\/0!|NAME\?|NUM!|SPILL!)/.test(txt)) {
        throw new Error(`Sheet error in MISA stock for product ${id}. Catalogue was not changed.`);
      }
      const parsed = parseViNumber(txt);
      qty = Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : 0;
    }
    stocks.set(id, qty);
  }
  if (!stocks.size) throw new Error('No MISA stock rows found. Catalogue was not changed.');
  return stocks;
}

export function readMisaLots(detailRows) {
  if (!Array.isArray(detailRows) || detailRows.length < 2) {
    throw new Error('Expected MISA GiaTon_API rows for lot/date sync. Catalogue was not changed.');
  }
  const headers = detailRows[0].map(normAsciiHeader);
  const codeCol = headers.findIndex(h => /^ma hang$/.test(h));
  const whCol = headers.findIndex(h => /^kho$/.test(h));
  const lotCol = headers.findIndex(h => /^so lo$/.test(h));
  const expCol = headers.findIndex(h => /^han sd/.test(h));
  const qtyCol = headers.findIndex(h => /^sl ton/.test(h));
  const updatedCol = headers.findIndex(h => /^cap nhat luc/.test(h));
  if (codeCol < 0 || expCol < 0 || qtyCol < 0) {
    throw new Error('Expected Mã hàng, Hạn SD and SL tồn headers in MISA GiaTon_API. Catalogue was not changed.');
  }
  const byId = new Map();
  let updatedAt = '';
  for (const row of detailRows.slice(1)) {
    if (!Array.isArray(row)) continue;
    if (!updatedAt && updatedCol >= 0 && row[updatedCol]) {
      updatedAt = String(row[updatedCol]).trim();
    }
    const id = String(row[codeCol] ?? '').trim();
    if (!id) continue;
    const wh = whCol >= 0 ? normAsciiHeader(row[whCol]) : '';
    if (wh.includes('khuyen mai')) continue;
    const rawQty = row[qtyCol];
    if (typeof rawQty === 'string' && /^#(?:REF!|N\/A|VALUE!|ERROR!|DIV\/0!|NAME\?|NUM!|SPILL!)/.test(rawQty.trim())) {
      throw new Error(`Sheet error in MISA GiaTon_API quantity for product ${id}. Catalogue was not changed.`);
    }
    const qty = Math.round(parseViNumber(rawQty));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const exp = normalizeExpiryDate(row[expCol]);
    const lotCode = lotCol >= 0 ? String(row[lotCol] ?? '').trim() : '';
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ exp, qty, lot: lotCode });
  }
  return { byId, updatedAt };
}

/**
 * FEFO Da Nang lot/date allocation:
 * - Groups positive MISA lot rows by expiry date (DD/MM/YYYY), sorted nearest -> farthest (blank date last).
 * - Reconciles against actual Da Nang warehouse stock = max(0, MISA total - BD stock):
 *   * If positiveSum > daNang: deducts excess (BD stock + negative lot adjustments) from nearest-expiry dates first (FEFO).
 *   * If positiveSum < daNang: adds unassigned remainder { exp: '', qty: daNang - positiveSum }.
 * - Guarantees sum(entry.qty) === daNang whenever daNang > 0, and returns [] when daNang === 0.
 */
export function buildDaNangLotsByDate(rawLots, daNangQty) {
  const target = Math.max(0, Math.round(Number(daNangQty) || 0));
  if (target <= 0) return [];
  const grouped = new Map();
  for (const row of Array.isArray(rawLots) ? rawLots : []) {
    const qty = Math.round(Number(row?.qty) || 0);
    if (qty <= 0) continue;
    const exp = normalizeExpiryDate(row.exp);
    const cur = grouped.get(exp) || { exp, qty: 0, lots: new Set() };
    cur.qty += qty;
    if (row.lot) cur.lots.add(String(row.lot).trim());
    grouped.set(exp, cur);
  }
  const sorted = [...grouped.values()]
    .map(g => ({
      exp: g.exp,
      qty: g.qty,
      ...(g.lots.size ? { lots: [...g.lots].sort() } : {}),
    }))
    .sort((a, b) => expirySortKey(a.exp).localeCompare(expirySortKey(b.exp)));

  if (!sorted.length) {
    return [{ exp: '', qty: target }];
  }

  const positiveSum = sorted.reduce((sum, g) => sum + g.qty, 0);
  let deduct = positiveSum - target;

  if (deduct > 0) {
    const kept = [];
    for (const entry of sorted) {
      if (deduct <= 0) {
        kept.push(entry);
        continue;
      }
      if (entry.qty <= deduct) {
        deduct -= entry.qty;
      } else {
        kept.push({ ...entry, qty: entry.qty - deduct });
        deduct = 0;
      }
    }
    return kept;
  }

  if (deduct < 0) {
    const extra = -deduct;
    const blank = sorted.find(e => e.exp === '');
    if (blank) blank.qty += extra;
    else sorted.push({ exp: '', qty: extra });
  }
  return sorted;
}

export function applyDaNangStockAndLots(products, bdSheetValues, checkValues, misaSummaryValues, misaDetailValues, minDaNangStock = 10) {
  const threshold = Number.isInteger(minDaNangStock) && minDaNangStock > 0 ? minDaNangStock : 10;
  const { stocks: bdMap } = readBdStocks(bdSheetValues, checkValues);
  const misaMap = readMisaStocks(misaSummaryValues);
  const { byId: lotsRawById, updatedAt: lotsUpdatedAt } = readMisaLots(misaDetailValues);

  const dnStocks = {};
  const lots = {};
  const updated = products.map(product => {
    const id = String(product.productId);
    const bd = bdMap.has(id) ? bdMap.get(id) : 0;
    const misa = misaMap.has(id) ? misaMap.get(id) : 0;
    const daNang = Math.max(0, misa - bd);
    const available = daNang >= threshold;
    dnStocks[id] = daNang;
    if (daNang > 0) {
      const allocated = buildDaNangLotsByDate(lotsRawById.get(id) || [], daNang);
      if (allocated.length) lots[id] = allocated;
    }
    return {
      ...product,
      availability: available ? 'in_stock' : 'out_of_stock',
      warehouses: {
        dn: available ? 'in_stock' : 'out_of_stock',
      },
    };
  });
  return { products: updated, dnStocks, lots, lotsUpdatedAt };
}

export function applyCheckCategories(products, values) {
  const headers = values?.[1]?.slice(0, 6);
  const required = ['product_id', 'sales_region_code', 'product_category'];
  if (!Array.isArray(headers) || required.some(h => headers.filter(v => v === h).length !== 1)) {
    throw new Error('Expected unique Product ID, region and category headers in Check row 2. Catalogue was not changed.');
  }
  const [idCol, regionCol, categoryCol] = required.map(h => headers.indexOf(h));
  const categories = new Map();
  let presentCount = 0;
  for (const row of values.slice(2)) {
    if (row[regionCol] !== 'MIENNAM') continue;
    const id = String(row[idCol] ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error('Invalid MIENNAM Product ID in Check. Catalogue was not changed.');
    presentCount++;
    const rawCategory = row[categoryCol];
    if (rawCategory != null && typeof rawCategory !== 'string') {
      throw new Error(`Invalid Check product_category for product ${id}. Catalogue was not changed.`);
    }
    const category = rawCategory?.trim() || '';
    if (/^#(?:REF!|N\/A|VALUE!|ERROR!|DIV\/0!|NAME\?|NUM!|SPILL!)/.test(category)) {
      throw new Error(`Sheet error in Check product_category for product ${id}. Catalogue was not changed.`);
    }
    if (category) {
      if (categories.has(id) && categories.get(id) !== category) {
        throw new Error(`Conflicting Check product_category for product ${id}. Catalogue was not changed.`);
      }
      categories.set(id, category);
    }
  }
  if (!presentCount) throw new Error('No MIENNAM products found in Check. Catalogue was not changed.');
  return products.map(product => {
    const category = categories.get(String(product.productId));
    return category ? { ...product, category } : { ...product };
  });
}

export function readProductDetails(values) {
  const headers = values?.[0]?.map(normHeader);
  const required = ['product_id', 'sales_region_code', 'hoạt chất', 'chỉ định', 'link ảnh url'];
  if (!Array.isArray(headers) || required.some(h => headers.filter(v => v === h).length !== 1)) {
    throw new Error('Expected unique product detail headers in backup row 1. Catalogue was not changed.');
  }
  const [idCol, regionCol, activeCol, indicationCol, imageCol] = required.map(h => headers.indexOf(h));
  const byId = new Map();
  for (const row of values.slice(1)) {
    if (row[regionCol] !== 'MIENNAM') continue;
    const id = String(row[idCol] ?? '').trim();
    if (!id) throw new Error('A backup MIENNAM product is missing its Product ID.');
    const detail = {};
    for (const [field, col] of [['active', activeCol], ['indication', indicationCol], ['imageUrl', imageCol]]) {
      const value = row[col];
      if (value != null && typeof value !== 'string') throw new Error(`Invalid backup ${field} for product ${id}.`);
      detail[field] = value?.trim() || '';
      if (/^#(?:REF!|N\/A|VALUE!|ERROR!|DIV\/0!|NAME\?|NUM!|SPILL!)/.test(detail[field])) {
        throw new Error(`Sheet error in backup ${field} for product ${id}.`);
      }
    }
    if (byId.has(id) && JSON.stringify(byId.get(id)) !== JSON.stringify(detail)) {
      throw new Error(`Conflicting backup details for product ${id}.`);
    }
    byId.set(id, detail);
  }
  if (!byId.size) throw new Error('No MIENNAM product details found in backup.');
  return byId;
}

export function updateProductDetails(products, byId) {
  return products.map(product => {
    const details = byId.get(String(product.productId));
    const updated = { ...product };
    for (const field of ['active', 'indication']) if (details?.[field]) updated[field] = details[field];
    return updated;
  });
}

export function validatePriceScale(before, after) {
  const parse = value => typeof value === 'string' && /^\d{1,3}(?:\.\d{3})*đ$/.test(value)
    ? Number(value.replace(/[.đ]/g, '')) : null;
  const previous = new Map(before.map(p => [String(p.productId), parse(p.price)]));
  let compared = 0, unitShift = 0;
  for (const p of after) {
    const oldPrice = previous.get(String(p.productId)), newPrice = parse(p.price);
    if (!oldPrice || !newPrice) continue;
    compared++;
    const ratio = newPrice / oldPrice;
    if ((ratio >= 0.0008 && ratio <= 0.0012) || (ratio >= 800 && ratio <= 1200)) unitShift++;
  }
  if (compared >= 10 && unitShift / compared >= 0.8) {
    throw new Error('Possible 1000x price unit change. Confirm PRICE_MULTIPLIER against CopyofLan before publishing. Catalogue was not changed.');
  }
}

async function fetchSheetValues(sheetUrl, sheetName, columns, token, fetchImpl, valueRenderOption = 'UNFORMATTED_VALUE') {
  if (!token) throw new Error('Missing GOOGLE_ACCESS_TOKEN.');
  const source = new URL(sheetUrl);
  const id = source.hostname === 'docs.google.com'
    && source.pathname.match(/^\/spreadsheets\/d\/([\w-]+)(?:\/|$)/)?.[1];
  if (!id || !sheetName) throw new Error('Invalid Sheet source configuration.');
  const range = "'" + sheetName.replaceAll("'", "''") + "'!A1:" + columns;
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(range)}`);
  url.searchParams.set('valueRenderOption', valueRenderOption);
  const data = await readSheetsJson(url, token, fetchImpl);
  if (!Array.isArray(data.values)) throw new Error('Empty Sheets response. Catalogue was not changed.');
  return data.values;
}

export async function fetchPriceValues(config, token, fetchImpl = fetch) {
  if (config.PRICE_REGION !== 'MIENNAM' || ![1, 1000].includes(config.PRICE_MULTIPLIER)) {
    throw new Error('Expected MIENNAM and an explicit price multiplier.');
  }
  return fetchSheetValues(config.PRICE_SOURCE_SHEET_URL, config.PRICE_SHEET_NAME || 'Check', 'I', token, fetchImpl);
}

export async function fetchBdStockValues(config, token, fetchImpl = fetch) {
  return fetchSheetValues(config.BD_STOCK_SHEET_URL, config.BD_STOCK_SHEET_NAME || 'check', 'G', token, fetchImpl);
}

export async function fetchDetailValues(config, token, fetchImpl = fetch) {
  return fetchSheetValues(config.DETAIL_SOURCE_SHEET_URL, config.DETAIL_SHEET_NAME || 'Sheet1', 'J', token, fetchImpl);
}

export async function fetchAvailabilityCheckValues(config, token, fetchImpl = fetch) {
  return fetchSheetValues(config.AVAILABILITY_CHECK_SHEET_URL, config.AVAILABILITY_CHECK_SHEET_NAME || 'Check', 'F', token, fetchImpl);
}

export async function fetchMisaStockValues(config, token, fetchImpl = fetch) {
  return fetchSheetValues(config.MISA_STOCK_SHEET_URL, config.MISA_STOCK_SHEET_NAME || 'TongHop_SKU', 'D', token, fetchImpl);
}

export async function fetchMisaDetailValues(config, token, fetchImpl = fetch) {
  return fetchSheetValues(config.MISA_STOCK_SHEET_URL, config.MISA_DETAIL_SHEET_NAME || 'GiaTon_API', 'L', token, fetchImpl, 'FORMATTED_VALUE');
}

export async function fetchManualSheetValues(config, token, fetchImpl = fetch) {
  if (!config.MANUAL_SHEET_NAME || !config.BD_STOCK_SHEET_URL) return null;
  try {
    return await fetchSheetValues(config.BD_STOCK_SHEET_URL, config.MANUAL_SHEET_NAME, 'N', token, fetchImpl);
  } catch (err) {
    if (/HTTP 400|Empty Sheets response/i.test(String(err?.message || ''))) return null;
    throw err;
  }
}

export function renderUpdate(source, html, result) {
  if (!result.changes.length) return { catalogue: source, html };
  const catalogue = 'window.ANTIN_PRODUCTS = ' + JSON.stringify(result.products) + ';\n';
  new Script(catalogue);
  const version = createHash('sha256').update(catalogue).digest('hex').slice(0, 12);
  const pattern = /(<script\s+src=")catalogue\.js(?:\?[^"\s]*)?("(?:\s+defer)?\s*>)/g;
  if ([...html.matchAll(pattern)].length !== 1) throw new Error('Expected one catalogue script in index.html.');
  const preloadPattern = /(<link\s+rel="preload"\s+href=")catalogue\.js(?:\?[^"\s]*)?("[^>]*>)/g;
  const updatedHtml = html
    .replace(pattern, `$1catalogue.js?v=${version}$2`)
    .replace(preloadPattern, `$1catalogue.js?v=${version}$2`);
  return { catalogue, html: updatedHtml };
}

export async function validateAssets(root, html, products) {
  const references = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)].map(m => m[1]);
  references.push(...products.flatMap(p => [p.image, p.imageThumb, p.imageRetina]).filter(Boolean));
  for (const ref of references) {
    if (/^(?:https?:)?\/\//.test(ref)) continue;
    const file = resolve(root, ref.split(/[?#]/)[0]);
    const rel = relative(root, file);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Asset outside website directory.');
    await access(file);
  }
}

export function stripPublicPrices(products) {
  return products.map(({ price: _omitted, ...rest }) => rest);
}

export async function pushPrivatePrices(prices, {
  url,
  syncKey,
  site = 'thuocre',
  dnStocks = null,
  lots = null,
  lotsUpdatedAt = null,
  fetchImpl = fetch,
  sleep = delay,
} = {}) {
  if (!syncKey || typeof syncKey !== 'string') throw new Error('Missing PRICE_SYNC_KEY. Private prices were not updated.');
  if (!url) throw new Error('Missing private price endpoint URL.');
  const expectedCount = Object.keys(prices || {}).length;
  if (!expectedCount) throw new Error('Price map is empty.');
  const payloadObj = { site, prices };
  if (dnStocks && typeof dnStocks === 'object' && Object.keys(dnStocks).length) {
    payloadObj.dnStocks = dnStocks;
  }
  if (lots && typeof lots === 'object') {
    payloadObj.lots = lots;
  }
  if (lotsUpdatedAt) {
    payloadObj.lotsUpdatedAt = lotsUpdatedAt;
  }
  const payload = JSON.stringify(payloadObj);
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncKey}` },
        body: payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      if (attempt === 2) throw new Error('Private price upload failed after 3 network attempts. Catalogue was not changed.');
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (!response.ok) {
      if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 2) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`Private price upload rejected (HTTP ${response.status}). Catalogue was not changed.`);
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error('Private price endpoint returned invalid JSON. Catalogue was not changed.'); }
    if (data?.ok !== true || data.count !== expectedCount || !/^[a-f0-9]{64}$/.test(data.pricesSha256 || '')) {
      throw new Error('Private price endpoint returned an incomplete receipt. Catalogue was not changed.');
    }
    return data;
  }
}

export async function syncPrices({
  root = process.cwd(),
  token = process.env.GOOGLE_ACCESS_TOKEN,
  priceSyncKey = process.env.PRICE_SYNC_KEY,
  fetchImpl = fetch,
  preloadedSheets = null,
} = {}) {
  const read = name => readFile(resolve(root, name), 'utf8');
  const [source, html, configSource, app] = await Promise.all(['catalogue.js', 'index.html', 'config.js', 'app.js'].map(read));
  for (const text of [source, configSource, app]) new Script(text);
  const publicConfig = readWindow(configSource, 'ANTIN_CONFIG');
  let internalSyncConfig = {};
  try {
    internalSyncConfig = JSON.parse(await read('scripts/sync-config.json'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const config = { ...internalSyncConfig, ...publicConfig };
  const products = readWindow(source, 'ANTIN_PRODUCTS');

  const [priceValues, bdValues, detailValues, checkValues, misaSummaryValues, misaDetailValues, manualValues] = preloadedSheets
    ? [
      preloadedSheets.priceValues,
      preloadedSheets.bdValues,
      preloadedSheets.detailValues,
      preloadedSheets.checkValues,
      preloadedSheets.misaSummaryValues,
      preloadedSheets.misaDetailValues,
      preloadedSheets.manualValues || null,
    ]
    : await Promise.all([
      fetchPriceValues(config, token, fetchImpl),
      fetchBdStockValues(config, token, fetchImpl),
      fetchDetailValues(config, token, fetchImpl),
      fetchAvailabilityCheckValues(config, token, fetchImpl),
      fetchMisaStockValues(config, token, fetchImpl),
      fetchMisaDetailValues(config, token, fetchImpl),
      config.MANUAL_SHEET_NAME ? fetchManualSheetValues(config, token, fetchImpl) : Promise.resolve(null),
    ]);

  const { products: withManual, manualExtras, manualAdded } = mergeManualProductRows(products, manualValues);
  const details = readProductDetails(detailValues);
  for (const [id, extra] of manualExtras) {
    const cur = details.get(id) || { active: '', indication: '', imageUrl: '' };
    details.set(id, {
      active: extra.active || cur.active,
      indication: extra.indication || cur.indication,
      imageUrl: extra.imageUrl || cur.imageUrl,
    });
  }

  const priceColumnHeader = config.PRICE_COLUMN_HEADER || 'giá hiển thị';
  const result = updateCatalogue(withManual, priceValues, config.PRICE_MULTIPLIER, config.PRICE_FALLBACKS_VND || {}, priceColumnHeader);
  result.added += manualAdded;
  result.products = result.products.map(p => {
    const extra = manualExtras.get(String(p.productId));
    return extra?.spec ? { ...p, spec: extra.spec } : p;
  });
  result.products = applyCheckCategories(result.products, checkValues);

  const daNangData = applyDaNangStockAndLots(
    result.products,
    bdValues,
    checkValues,
    misaSummaryValues,
    misaDetailValues,
    config.MIN_DA_NANG_STOCK ?? 10
  );
  result.products = daNangData.products;
  result.dnStocks = daNangData.dnStocks;
  result.lots = daNangData.lots;
  result.lotsUpdatedAt = daNangData.lotsUpdatedAt;

  validatePriceScale(products, result.products);
  result.products = updateProductDetails(result.products, details);

  const imageValues = [[], ['product_id', 'sales_region_code', 'link ảnh URL'],
    ...[...details].map(([id, detail]) => [id, 'MIENNAM', detail.imageUrl])];
  const images = await syncImages(root, result.products, imageValues, fetchImpl);
  result.products = images.products;
  result.imageFailures = images.failures;
  result.imagesDownloaded = images.downloaded;

  if (config.PRIVATE_PRICES === true) {
    if (!config.ORDER_API_URL) throw new Error('Missing ORDER_API_URL for private price sync.');
    const priceMap = Object.fromEntries(result.products.map(p => [String(p.productId), p.price]));
    const pushUrl = new URL('/admin/prices', config.ORDER_API_URL).href;
    const pushed = await pushPrivatePrices(priceMap, {
      url: pushUrl,
      syncKey: priceSyncKey,
      site: config.SITE || 'thuocre',
      dnStocks: result.dnStocks,
      lots: result.lots,
      lotsUpdatedAt: result.lotsUpdatedAt,
      fetchImpl,
    });
    result.priceChangedOverride = pushed.priceChanged;
    result.pricesSha256 = pushed.pricesSha256;
    result.products = stripPublicPrices(result.products);
  }

  result.changes = result.products
    .filter(p => JSON.stringify(products.find(old => old.productId === p.productId)) !== JSON.stringify(p))
    .map(p => ({ productId: p.productId }));
  const output = renderUpdate(source, html, result);
  await validateAssets(root, output.html, result.products);
  let previous = {};
  try { previous = JSON.parse(await read('data/catalogue-status.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  result.audit = buildAudit(products, result, priceValues, output.catalogue, new Date(), previous);
  if (result.changes.length) {
    await writeFile(resolve(root, 'catalogue.js'), output.catalogue, 'utf8');
    await writeFile(resolve(root, 'index.html'), output.html, 'utf8');
  }
  await mkdir(resolve(root, 'data'), { recursive: true });
  await writeFile(resolve(root, 'data/catalogue-status.json'), JSON.stringify(result.audit, null, 2) + '\n');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await syncPrices();
    const summary = `Checked ${result.products.length} thuocre.vn products; changed ${result.changes.length}; added ${result.added}; contact price ${result.uncertain.length}; lots SKUs ${Object.keys(result.lots || {}).length}.`;
    console.log(summary);
    console.log(`Product images downloaded: ${result.imagesDownloaded}; failed: ${result.imageFailures.length}.`);
    for (const failure of result.imageFailures) console.log(`::warning::Product ${failure.productId}: image update failed (${failure.reason}); previous image retained.`);
    for (const id of result.uncertain) console.log(`::warning::Product ${id}: price missing, invalid, or conflicting; using Lien he.`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    console.log(`Source timestamp: ${result.audit.sourceLabel || 'unknown'}; freshness: ${result.audit.freshness}; actual price changes: ${result.audit.priceChanged}.`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `\nSource: ${result.audit.sourceLabel || 'unknown'} (${result.audit.freshness}). Price changes: ${result.audit.priceChanged}. Stock-status changes: ${result.audit.stockStatusChanged}.\n`);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
      `report=${JSON.stringify(result.audit)}\ncatalogue_sha=${result.audit.catalogueSha256}\nchecked_at=${result.audit.checkedAt}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
