import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import {
  readWindow,
  updatePrices,
  updateCatalogue,
  applyCheckCategories,
  readMisaLots,
  buildDaNangLotsByDate,
  applyDaNangStockAndLots,
  readProductDetails,
  updateProductDetails,
  validatePriceScale,
  validateAssets,
  stripPublicPrices,
  syncPrices,
  normalizeExpiryDate,
} from './sync-prices.mjs';

const copyHeader = [
  ['', 'Update: 11h 24/12', '', '', '', '', '', '', '', '', '', 'chưa bao gồm 1% phí đối soát'],
  ['', 'product_id', 'sales_region_code', 'product_name', 'brand', 'product_category', 'retail_price_value', 'vat', 'giá hiển thị'],
];

const dsHeader = [
  ['Update: 11h 24/12'],
  ['product_id', 'sales_region_code', 'product_name', 'brand', 'product_category', 'retail_price_value', 'Tồn khả dụng'],
];

const checkHeader = [
  [''],
  ['product_id', 'sales_region_code', 'product_name', 'brand', 'price', 'product_category'],
];

const backupHeader = [
  ['product_id', 'sales_region_code', 'product_name', 'brand', 'category', 'price', 'stock', 'Hoạt chất', 'Chỉ định', 'link ảnh URL'],
];

const misaSumHeader = [['Mã hàng', 'Tên hàng', 'ĐVT', 'SL tồn (API)']];
const misaDetHeader = [['Mã hàng', 'Tên hàng', 'ĐVT', 'Kho', 'Số lô', 'Hạn SD', 'SL tồn', 'Giá trị tồn', 'Đơn giá vốn tồn (API)', 'Đơn giá gốc (API)', 'Giá bán 1 (API)', 'Cập nhật lúc']];

test('CopyofLan col I (giá hiển thị) multiplies by 1000 and marks zero/missing/conflicting as Liên hệ', () => {
  const products = [
    { productId: '7361', name: 'Cefuroxim', price: 'Liên hệ', visible: true },
    { productId: '59856', name: 'Lipvar', price: '100.000đ', visible: true },
    { productId: '9999', name: 'Not in CopyofLan', price: '50.000đ', visible: true },
  ];
  const values = [
    ...copyHeader,
    ['MIENNAM7361', 7361, 'MIENNAM', 'Cefuroxim 500mg', 'Vidipha', 'Thuốc kê đơn', 257.8, 5, 260.4],
    ['MIENBAC7361', 7361, 'MIENBAC', 'Cefuroxim 500mg', 'Vidipha', 'Thuốc kê đơn', 254.5, 5, 249.7],
    ['MIENNAM59856', 59856, 'MIENNAM', 'Lipvar 10', 'DHG Pharma', 'Thuốc kê đơn', 0, 5, 0],
  ];
  const res = updatePrices(products, values, 1000, {}, 'giá hiển thị');
  assert.equal(res.products[0].price, '260.400đ');
  assert.equal(res.products[1].price, 'Liên hệ');
  assert.equal(res.products[2].price, 'Liên hệ');
  assert.deepEqual(res.uncertain, ['59856', '9999']);
});

test('normalizeExpiryDate parses DD/MM/YYYY, YYYY-MM-DD, and Excel serial dates', () => {
  assert.equal(normalizeExpiryDate('17/09/2029'), '17/09/2029');
  assert.equal(normalizeExpiryDate('5/2/2028'), '05/02/2028');
  assert.equal(normalizeExpiryDate('2028-03-12'), '12/03/2028');
  assert.equal(normalizeExpiryDate(''), '');
  assert.equal(normalizeExpiryDate(47378), '17/09/2029');
});

test('FEFO Da Nang lot allocation deducts BD & negative lot adjustments from nearest expiry dates first', () => {
  const rawLots = [
    { exp: '25/06/2027', qty: 10, lot: '04225' },
    { exp: '25/06/2027', qty: 192, lot: '04325' },
    { exp: '26/08/2027', qty: 94, lot: '06825' },
    { exp: '29/08/2027', qty: 1661, lot: '07225' },
    { exp: '12/03/2028', qty: 3067, lot: '04126' },
  ];
  // positiveSum = 5024, suppose daNang = 4383 -> deduct = 641 (202 + 94 + 345)
  const allocated = buildDaNangLotsByDate(rawLots, 4383);
  assert.deepEqual(allocated, [
    { exp: '29/08/2027', qty: 1316, lots: ['07225'] },
    { exp: '12/03/2028', qty: 3067, lots: ['04126'] },
  ]);
  assert.equal(allocated.reduce((s, r) => s + r.qty, 0), 4383);

  // Zero Da Nang stock yields no lots
  assert.deepEqual(buildDaNangLotsByDate(rawLots, 0), []);

  // Positive lots smaller than Da Nang stock adds blank-date remainder so total still matches Da Nang
  const padded = buildDaNangLotsByDate([{ exp: '01/05/2028', qty: 30, lot: 'L1' }], 50);
  assert.deepEqual(padded, [
    { exp: '01/05/2028', qty: 30, lots: ['L1'] },
    { exp: '', qty: 20 },
  ]);
});

test('applyDaNangStockAndLots enforces Kho Đà Nẵng >= 10 ONLY (ignores BD stock for availability)', () => {
  const products = [
    { productId: '100', name: 'Only BD', visible: true },
    { productId: '200', name: 'DN 9 Low', visible: true },
    { productId: '300', name: 'DN 120 OK', visible: true },
  ];
  const bdValues = [
    ...dsHeader,
    ['100', 'MIENNAM', 'Only BD', 'B', 'Cat', 50, 500],
    ['200', 'MIENNAM', 'DN 9 Low', 'B', 'Cat', 50, 100],
    ['300', 'MIENNAM', 'DN 120 OK', 'B', 'Cat', 50, 80],
  ];
  const checkValues = [
    ...checkHeader,
    ['100', 'MIENNAM', 'Only BD', 'B', 50, 'Thuốc kê đơn'],
    ['200', 'MIENNAM', 'DN 9 Low', 'B', 50, 'Thuốc kê đơn'],
    ['300', 'MIENNAM', 'DN 120 OK', 'B', 50, 'Thuốc kê đơn'],
  ];
  const misaSum = [
    ...misaSumHeader,
    ['100', 'Only BD', 'Hộp', 500],   // DN = 0 -> out_of_stock even though BD = 500!
    ['200', 'DN 9 Low', 'Hộp', 109],  // DN = 9 (< 10) -> out_of_stock!
    ['300', 'DN 120 OK', 'Hộp', 200], // DN = 120 (>= 10) -> in_stock!
  ];
  const misaDet = [
    ...misaDetHeader,
    ['100', 'Only BD', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'L1', '01/01/2028', '500', '0', '', '', '', '27/12/2026 07:23'],
    ['200', 'DN 9 Low', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'L2', '01/02/2028', '109', '0', '', '', '', '27/12/2026 07:23'],
    ['300', 'DN 120 OK', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'LA', '01/03/2028', '50', '0', '', '', '', '27/12/2026 07:23'],
    ['300', 'DN 120 OK', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'LB', '01/09/2028', '150', '0', '', '', '', '27/12/2026 07:23'],
    ['300', 'DN 120 OK', 'Hộp', 'Hàng Khuyến mãi', 'KM1', '01/09/2028', '999', '0', '', '', '', '27/12/2026 07:23'],
  ];
  const out = applyDaNangStockAndLots(products, bdValues, checkValues, misaSum, misaDet, 10);
  assert.equal(out.products[0].availability, 'out_of_stock');
  assert.deepEqual(out.products[0].warehouses, { dn: 'out_of_stock' });
  assert.equal(out.dnStocks['100'], 0);
  assert.equal(out.lots['100'], undefined);

  assert.equal(out.products[1].availability, 'out_of_stock');
  assert.deepEqual(out.products[1].warehouses, { dn: 'out_of_stock' });
  assert.equal(out.dnStocks['200'], 9);

  assert.equal(out.products[2].availability, 'in_stock');
  assert.deepEqual(out.products[2].warehouses, { dn: 'in_stock' });
  assert.equal(out.dnStocks['300'], 120);
  // BD = 80 deducted FEFO: 50 from 01/03/2028 (gone), 30 from 01/09/2028 -> 120 left! (Hàng Khuyến mãi excluded!)
  assert.deepEqual(out.lots['300'], [{ exp: '01/09/2028', qty: 120, lots: ['LB'] }]);
  assert.equal(out.lotsUpdatedAt, '27/12/2026 07:23');

  // Missing or renamed Tồn khả dụng header MUST fail closed instead of silently treating BD stock as 0
  const missingStockHeader = [
    ['Update: 11h 24/12'],
    ['product_id', 'sales_region_code', 'product_name', 'brand', 'product_category', 'retail_price_value', 'Ton_sai_ten'],
    ['300', 'MIENNAM', 'DN 120 OK', 'B', 'Cat', 50, 80],
  ];
  assert.throws(
    () => applyDaNangStockAndLots(products, missingStockHeader, checkValues, misaSum, misaDet, 10),
    /Tồn khả dụng/
  );
});

test('syncPrices pushes thuocre CopyofLan prices + Da Nang FEFO lots privately and strips public catalogue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'thuocre-sync-'));
  try {
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await writeFile(join(dir, 'config.js'), 'window.ANTIN_CONFIG = { SITE_ID: "thuocre", ORDER_API_URL: "https://api.test/orders", PRIVATE_PRICES: true };\n');
    await writeFile(join(dir, 'scripts/sync-config.json'), JSON.stringify({
      SITE: 'thuocre',
      PRICE_SOURCE_SHEET_URL: 'https://docs.google.com/spreadsheets/d/copy123/edit',
      PRICE_SHEET_NAME: 'Check',
      PRICE_COLUMN_HEADER: 'giá hiển thị',
      PRICE_REGION: 'MIENNAM',
      PRICE_MULTIPLIER: 1000,
      BD_STOCK_SHEET_URL: 'https://docs.google.com/spreadsheets/d/ds123/edit',
      BD_STOCK_SHEET_NAME: 'check',
      AVAILABILITY_CHECK_SHEET_URL: 'https://docs.google.com/spreadsheets/d/ch123/edit',
      AVAILABILITY_CHECK_SHEET_NAME: 'Check',
      DETAIL_SOURCE_SHEET_URL: 'https://docs.google.com/spreadsheets/d/bk123/edit',
      DETAIL_SHEET_NAME: 'Sheet1',
      MISA_STOCK_SHEET_URL: 'https://docs.google.com/spreadsheets/d/misa123/edit',
      MISA_STOCK_SHEET_NAME: 'TongHop_SKU',
      MISA_DETAIL_SHEET_NAME: 'GiaTon_API',
      MIN_DA_NANG_STOCK: 10,
    }));
    await writeFile(join(dir, 'catalogue.js'), 'window.ANTIN_PRODUCTS = ' + JSON.stringify([
      { productId: '7361', name: 'Cefuroxim 500mg', brand: 'Vidipha', category: 'Thuốc kê đơn', spec: 'H/100v', active: 'Cefuroxim', indication: 'Nhiễm khuẩn', image: '', visible: true, availability: 'in_stock' },
    ]) + ';\n');
    await writeFile(join(dir, 'index.html'), '<!doctype html><link rel="preload" href="catalogue.js?v=old" as="script"><script src="catalogue.js?v=old" defer></script>');
    await writeFile(join(dir, 'app.js'), 'console.log("ok");');

    let pushedPayload = null;
    const fetchImpl = async (url, opts) => {
      const s = String(url);
      if (s === 'https://api.test/admin/prices') {
        assert.equal(opts.headers.Authorization, 'Bearer test-key');
        pushedPayload = JSON.parse(opts.body);
        return Response.json({ ok: true, site: 'thuocre', count: Object.keys(pushedPayload.prices).length, pricesSha256: 'a'.repeat(64), priceChanged: 1 });
      }
      throw new Error('Unexpected fetch: ' + s);
    };

    const result = await syncPrices({
      root: dir,
      priceSyncKey: 'test-key',
      fetchImpl,
      preloadedSheets: {
        priceValues: [...copyHeader, ['MIENNAM7361', 7361, 'MIENNAM', 'Cefuroxim 500mg', 'Vidipha', 'Thuốc kê đơn', 257.8, 5, 260.4]],
        bdValues: [...dsHeader, ['7361', 'MIENNAM', 'Cefuroxim 500mg', 'Vidipha', 'Thuốc kê đơn', 257.8, 100]],
        checkValues: [...checkHeader, ['7361', 'MIENNAM', 'Cefuroxim 500mg', 'Vidipha', 257.8, 'Thuốc kê đơn']],
        detailValues: [...backupHeader, ['7361', 'MIENNAM', '', '', '', '', '', 'Cefuroxim 500mg', 'Kháng sinh', '']],
        misaSummaryValues: [...misaSumHeader, ['7361', 'Cefuroxim 500mg', 'Hộp', 500]],
        misaDetailValues: [...misaDetHeader,
          ['7361', 'Cefuroxim 500mg', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'L1', '17/09/2029', '150', '0', '', '', '', '27/12/2026 07:23'],
          ['7361', 'Cefuroxim 500mg', 'Hộp', 'Kho Vật tư y tế + Thuốc', 'L2', '30/09/2029', '350', '0', '', '', '', '27/12/2026 07:23'],
        ],
      },
    });

    assert.equal(pushedPayload.site, 'thuocre');
    assert.equal(pushedPayload.prices['7361'], '260.400đ');
    assert.equal(pushedPayload.dnStocks['7361'], 400);
    assert.deepEqual(pushedPayload.lots['7361'], [
      { exp: '17/09/2029', qty: 50, lots: ['L1'] },
      { exp: '30/09/2029', qty: 350, lots: ['L2'] },
    ]);
    assert.equal(pushedPayload.lotsUpdatedAt, '27/12/2026 07:23');

    // Public catalogue MUST NOT contain price, dnStocks, or lots
    const publicCatalogue = readWindow(await readFile(join(dir, 'catalogue.js'), 'utf8'), 'ANTIN_PRODUCTS');
    assert.equal(publicCatalogue[0].price, undefined);
    assert.equal(publicCatalogue[0].lots, undefined);
    assert.equal(publicCatalogue[0].dnStock, undefined);
    assert.deepEqual(publicCatalogue[0].warehouses, { dn: 'in_stock' });
    assert.equal(result.audit.sourceLabel, 'Update: 11h 24/12');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('thuocre.vn website JavaScript parses cleanly and referenced local assets exist', async () => {
  const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (const file of ['config.js', 'catalogue.js', 'product-groups.js', 'product-departments.js', 'accounts.js', 'customer-tools.js', 'app.js']) {
    new Script(await readFile(join(root, file), 'utf8'));
  }
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const products = readWindow(await readFile(join(root, 'catalogue.js'), 'utf8'), 'ANTIN_PRODUCTS');
  await validateAssets(root, html, products);
});
