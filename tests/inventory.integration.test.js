// Integration tests for stock accounting, invoices, dealer inventory, expenses and
// branch isolation. They exercise the real services against a real PostgreSQL.
//
// SAFETY: refuses to run unless DATABASE_URL points at a LOCAL database whose name
// contains "test" — it wipes that database's tables before running.
//
//   DATABASE_URL=postgresql://test:test@localhost:54329/invtest npm test
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

const url = process.env.DATABASE_URL || ''
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\/[^/?]*test[^/?]*/i.test(url)) {
  console.error('Refusing to run: DATABASE_URL must be a local *test* database.')
  process.exit(1)
}

const { default: prisma } = await import('../src/config/db.js')
const stock = await import('../src/modules/stock/stock.service.js')
const invoices = await import('../src/modules/invoices/invoices.service.js')
const dealers = await import('../src/modules/dealers/dealers.service.js')
const reports = await import('../src/modules/reports/reports.service.js')
const expenses = await import('../src/modules/expenses/expenses.service.js')
const products = await import('../src/modules/products/products.service.js')
const { hasPermission, canUse, pagePermission } = await import('../src/middlewares/role.middleware.js')
const settingsSvc = await import('../src/modules/settings/settings.service.js')
const leads = await import('../src/modules/leads/leads.service.js')
const challans = await import('../src/modules/delivery-challans/delivery-challans.service.js')

const ctx = {}
const qty = async (productId, branchId) =>
  (await prisma.productStock.findUnique({ where: { productId_branchId: { productId, branchId } } }))?.currentStock ?? 0
const expectReject = async (p, re) => {
  let err
  try { await p } catch (e) { err = e }
  assert.ok(err, 'expected rejection')
  if (re) assert.match(String(err.message ?? err), re)
  return err
}
let seq = 0
const sku = () => `T-${Date.now()}-${++seq}`

before(async () => {
  // Wipe the TEST database (guarded above).
  const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map(t => `"${t.tablename}"`).join(', ')} CASCADE`)

  ctx.branchA = await prisma.branch.create({ data: { name: 'Branch A', code: 'A' } })
  ctx.branchB = await prisma.branch.create({ data: { name: 'Branch B', code: 'B' } })
  const mkUser = (name, role, branchId) => prisma.user.create({
    data: { name, email: `${name}@t.local`, password: 'x', role, branchId },
    include: { permissions: true },
  })
  ctx.superAdmin = await mkUser('super', 'SUPER_ADMIN', null)
  ctx.adminA = await mkUser('adminA', 'BRANCH_ADMIN', ctx.branchA.id)
  ctx.staffA = await mkUser('staffA', 'STAFF', ctx.branchA.id)
  ctx.adminB = await mkUser('adminB', 'BRANCH_ADMIN', ctx.branchB.id)
  ctx.dealer = await prisma.dealer.create({ data: { name: 'Dealer One', branchId: ctx.branchA.id } })
})

after(async () => { await prisma.$disconnect() })

// ── ISSUE 04 — a newly created product deducts exactly like any other ────────
test('new product: stock-in then invoice deducts stock and snapshots cost', async () => {
  const p = await products.createProduct({ name: 'New Gadget', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 0)

  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 10, purchasePrice: 100, mrp: 150, date: '2026-01-05' }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 10)

  const inv = await invoices.createInvoice({
    branchId: ctx.branchA.id, customerName: 'C1', date: '2026-01-15',
    items: [{ productId: p.id, quantity: 3, sellingPrice: 200, gstRate: 0 }],
  }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 7, 'stock deducted by 3')
  assert.equal(inv.stockOuts[0].purchasePrice, 100, 'cost snapshot stored')
  assert.equal(inv.totalAmount, 600)
  ctx.gadget = p
})

// ── Critical rule 4/5 — insufficient stock rejects and rolls back atomically ─
test('insufficient stock: invoice rejected, nothing persisted', async () => {
  const before = await prisma.invoice.count()
  await expectReject(invoices.createInvoice({
    branchId: ctx.branchA.id, customerName: 'C2',
    items: [
      { productId: ctx.gadget.id, quantity: 1, sellingPrice: 1 },
      { productId: ctx.gadget.id, quantity: 50, sellingPrice: 1 },
    ],
  }, ctx.adminA), /Insufficient stock/)
  assert.equal(await prisma.invoice.count(), before, 'no invoice row left behind')
  assert.equal(await qty(ctx.gadget.id, ctx.branchA.id), 7, 'first line rolled back too')
})

// ── Critical rule 6 — concurrent sales never oversell ────────────────────────
test('concurrency: parallel invoices never drive stock negative', async () => {
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => invoices.createInvoice({
    branchId: ctx.branchA.id, customerName: `Race${i}`,
    items: [{ productId: ctx.gadget.id, quantity: 2, sellingPrice: 10 }],
  }, ctx.adminA)))
  const ok = results.filter(r => r.status === 'fulfilled').length
  assert.equal(ok, 3, '7 units → exactly 3 sales of 2')
  assert.equal(await qty(ctx.gadget.id, ctx.branchA.id), 1)
})

// ── Issue 07 — the same invoice processed twice deducts once ─────────────────
test('idempotency: duplicate submit with same clientRequestId deducts once', async () => {
  const p = await products.createProduct({ name: 'Idem', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 10 }, ctx.adminA)
  const payload = { branchId: ctx.branchA.id, customerName: 'Dup', clientRequestId: 'req-123',
    items: [{ productId: p.id, quantity: 2, sellingPrice: 20 }] }
  const [a, b] = await Promise.all([invoices.createInvoice(payload, ctx.adminA), invoices.createInvoice(payload, ctx.adminA)])
  assert.equal(a.id, b.id)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)
  const again = await invoices.createInvoice(payload, ctx.adminA)
  assert.equal(again.id, a.id)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)
})

// ── Issue 02 — price changes apply forward only ──────────────────────────────
test('purchase price history: Jan ₹100 stays on Jan sales, Feb ₹120 applies from Feb', async () => {
  const p = await products.createProduct({ name: 'Priced', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 20, purchasePrice: 100, date: '2026-01-02' }, ctx.adminA)
  const jan = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'Jan', date: '2026-01-20',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 150 }] }, ctx.adminA)

  await stock.setPurchasePrice({ productId: p.id, purchasePrice: 120, effectiveFrom: '2026-02-01' }, ctx.adminA)
  const feb = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'Feb', date: '2026-02-10',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 150 }] }, ctx.adminA)
  const backdated = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'JanLate', date: '2026-01-25',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 150 }] }, ctx.adminA)

  assert.equal(feb.stockOuts[0].purchasePrice, 120)
  assert.equal(backdated.stockOuts[0].purchasePrice, 100, 'a sale dated before the change uses the old price')
  const janAgain = await invoices.getInvoiceById(jan.id, ctx.adminA)
  assert.equal(janAgain.stockOuts[0].purchasePrice, 100, 'old invoice untouched')
  const janStockIn = await prisma.stockIn.findFirst({ where: { productId: p.id } })
  assert.equal(janStockIn.purchasePrice, 100, 'historical stock-in untouched')
  assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).purchasePrice, 120, 'current price updated')

  // a back-dated stock-in at an old price must not override the newer current price
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 90, date: '2026-01-10' }, ctx.adminA)
  assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).purchasePrice, 120)
})

// ── Rule 7/8 — edit reverses & re-applies; delete reverses exactly once ──────
test('invoice edit and delete keep stock exact', async () => {
  const p = await products.createProduct({ name: 'EditMe', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 10, purchasePrice: 5 }, ctx.adminA)
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'E',
    items: [{ productId: p.id, quantity: 4, sellingPrice: 9 }] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 6)

  await invoices.updateInvoice(inv.id, { customerName: 'E', items: [{ productId: p.id, quantity: 7, sellingPrice: 9 }] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)
  await expectReject(invoices.updateInvoice(inv.id, { customerName: 'E', items: [{ productId: p.id, quantity: 11, sellingPrice: 9 }] }, ctx.adminA), /Insufficient/)
  assert.equal(await qty(p.id, ctx.branchA.id), 3, 'failed edit rolled back')

  const [d1, d2] = await Promise.allSettled([invoices.deleteInvoice(inv.id, ctx.adminA), invoices.deleteInvoice(inv.id, ctx.adminA)])
  assert.equal([d1, d2].filter(r => r.status === 'fulfilled').length, 1, 'only one delete succeeds')
  assert.equal(await qty(p.id, ctx.branchA.id), 10, 'stock restored exactly once')
  assert.ok(await prisma.activityLog.findFirst({ where: { action: 'INVOICE_DELETED' } }), 'audit snapshot written')
})

// ── Issue 03 — due dates ─────────────────────────────────────────────────────
test('due date defaults to month end (leap-year safe) and is validated', async () => {
  const p = await products.createProduct({ name: 'Due', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 1 }, ctx.adminA)
  const mk = (date, dueDate) => invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'D', date, dueDate,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminA)
  assert.equal((await mk('2026-11-12')).dueDate.toISOString().slice(0, 10), '2026-11-30')
  assert.equal((await mk('2028-02-12')).dueDate.toISOString().slice(0, 10), '2028-02-29')
  assert.equal((await mk('2026-11-12', '2026-12-15')).dueDate.toISOString().slice(0, 10), '2026-12-15')
  await expectReject(mk('2026-11-12', '2026-11-01'), /earlier than the invoice date/)
})

// ── Issue 05 — serial validation + editing ───────────────────────────────────
test('serial products: no double sale; stock-in edits need no serial re-entry; serials editable', async () => {
  const p = await products.createProduct({ name: 'Serial', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  const si = await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 3, purchasePrice: 50,
    serialNumbers: ['s-1', 'S-2', 'S-3'] }, ctx.adminA)
  const serials = await prisma.serialNumber.findMany({ where: { productId: p.id }, orderBy: { serialNumber: 'asc' } })
  assert.deepEqual(serials.map(s => s.serialNumber), ['S-1', 'S-2', 'S-3'])

  await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'S',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 80, serialNumberIds: [serials[0].id] }] }, ctx.adminA)
  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'S2',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 80, serialNumberIds: [serials[0].id] }] }, ctx.adminA), /already sold/)
  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'S3',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 80 }] }, ctx.adminA), /Select serial numbers/)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)

  // Price-only edit: no serials sent → accepted (was: "serial numbers required")
  const edited = await stock.updateStockIn(si.id, { purchasePrice: 55 }, ctx.adminA)
  assert.equal(edited.purchasePrice, 55)
  assert.equal(edited.quantity, 3)

  // Rename an unsold serial; sold one is locked; qty derived 1 locked + 2
  const renamed = await stock.updateStockIn(si.id, { serialNumbers: ['S-2', 'S-9'] }, ctx.adminA)
  assert.equal(renamed.quantity, 3)
  assert.deepEqual(renamed.serialNumbers.map(s => s.serialNumber).sort(), ['S-1', 'S-2', 'S-9'])
  assert.equal(await qty(p.id, ctx.branchA.id), 2)

  // Removing an unsold serial reduces qty and stock
  await stock.updateStockIn(si.id, { serialNumbers: ['S-9'] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 1)

  // Duplicate serial rejected; sold record can't be deleted (history kept)
  const other = await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 50, serialNumbers: ['X-1'] }, ctx.adminA)
  await expectReject(stock.updateStockIn(other.id, { serialNumbers: ['S-1'] }, ctx.adminA), /already in the system: S-1/)
  await expectReject(stock.deleteStockIn(si.id, ctx.adminA), /already sold/)
})

// ── Issue 06 — product picker only offers in-stock products ──────────────────
test('invoice product picker hides sold-out products', async () => {
  const p = await products.createProduct({ name: 'SoldOut', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 2, purchasePrice: 1 }, ctx.adminA)
  let list = await stock.getProductsWithStock(ctx.adminA, { search: 'SoldOut' })
  assert.equal(list.find(x => x.id === p.id)?.currentStock, 2)
  await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'X', items: [{ productId: p.id, quantity: 2, sellingPrice: 1 }] }, ctx.adminA)
  list = await stock.getProductsWithStock(ctx.adminA, { search: 'SoldOut' })
  assert.equal(list.find(x => x.id === p.id), undefined)
  const staffList = await stock.getProductsWithStock(ctx.staffA, {})
  assert.ok(staffList.every(x => x.purchasePrice === undefined), 'staff never receive cost')
})

// ── Issues 01 / 07 — dealer inventory ────────────────────────────────────────
test('dealer inventory: supply, sale, return, cancellation stay consistent everywhere', async () => {
  const p = await products.createProduct({ name: 'DealerItem', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 10, purchasePrice: 40 }, ctx.adminA)
  const d = ctx.dealer.id
  const inHand = async () => (await dealers.getDealerAssignedProducts(d)).products.find(x => x.productId === p.id)?.quantity ?? 0

  await dealers.createDealerStockIn(d, { productId: p.id, branchId: ctx.branchA.id, quantity: 5, costPrice: 40 }, ctx.adminA.id)
  assert.equal(await qty(p.id, ctx.branchA.id), 5, 'branch stock moved to dealer')
  assert.equal(await inHand(), 5)
  const overview0 = await dealers.getDealersOverviewStats(ctx.branchA.id)

  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'Dealer One', dealerId: d,
    items: [{ productId: p.id, quantity: 2, sellingPrice: 70 }] }, ctx.adminA)
  assert.equal(await inHand(), 3, 'dealer in-hand deducted by the invoice')
  assert.equal(await qty(p.id, ctx.branchA.id), 5, 'branch stock not deducted twice')
  const overview1 = await dealers.getDealersOverviewStats(ctx.branchA.id)
  assert.equal(overview0.productsInHand - overview1.productsInHand, 2, 'dashboard Product In Hand updates')
  const summary = await dealers.getDealerStockSummary(d)
  assert.equal(summary.summary.find(s => s.product?.id === p.id).currentStock, 3, 'stock summary agrees')

  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'Dealer One', dealerId: d,
    items: [{ productId: p.id, quantity: 4, sellingPrice: 70 }] }, ctx.adminA), /Insufficient dealer stock/)

  await dealers.createDealerSalesReturn(d, { productId: p.id, branchId: ctx.branchA.id, quantity: 1 }, ctx.adminA.id)
  assert.equal(await inHand(), 2)
  assert.equal(await qty(p.id, ctx.branchA.id), 6)

  await invoices.deleteInvoice(inv.id, ctx.adminA)
  assert.equal(await inHand(), 4, 'cancellation returns units to the dealer exactly once')
  assert.equal(await qty(p.id, ctx.branchA.id), 6, 'cancelling a dealer invoice does not add branch stock')

  // concurrent dealer invoices cannot oversell the dealer balance (4)
  const rs = await Promise.allSettled(Array.from({ length: 4 }, () => invoices.createInvoice({
    branchId: ctx.branchA.id, customerName: 'Dealer One', dealerId: d,
    items: [{ productId: p.id, quantity: 2, sellingPrice: 70 }] }, ctx.adminA)))
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 2)
  assert.equal(await inHand(), 0)
  const picker = (await dealers.getDealerAssignedProducts(d)).products.find(x => x.productId === p.id)
  assert.equal(picker.quantity, 0, 'sold-out dealer product reports 0 (hidden by picker)')
})

test('dealer classification: legacy supply counts, supplier purchase does not', async () => {
  const p = await products.createProduct({ name: 'Legacy', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  const d = await prisma.dealer.create({ data: { name: 'Legacy Dealer', branchId: ctx.branchA.id } })
  // Legacy dealer supply (pre-"origin" column): PURCHASE + "Dealer supply:" note
  await prisma.stockIn.create({ data: { productId: p.id, branchId: ctx.branchA.id, quantity: 4, purchasePrice: 10,
    dealerId: d.id, sourceNote: 'Dealer supply: Legacy Dealer', createdBy: ctx.adminA.id } })
  // Genuine purchase FROM the dealer as supplier
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 9, purchasePrice: 10, dealerId: d.id }, ctx.adminA)
  const item = (await dealers.getDealerAssignedProducts(d.id)).products.find(x => x.productId === p.id)
  assert.equal(item.quantity, 4)
  // invoice validation agrees with the screen (previously it saw 0 for legacy rows)
  await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'L', dealerId: d.id,
    items: [{ productId: p.id, quantity: 4, sellingPrice: 1 }] }, ctx.adminA)
})

test('deleting a dealer with history deactivates it and keeps records', async () => {
  const r = await dealers.deleteDealer(ctx.dealer.id)
  assert.equal(r.deactivated, true)
  const kept = await prisma.dealer.findUnique({ where: { id: ctx.dealer.id } })
  assert.equal(kept.isActive, false)
  assert.ok(await prisma.invoice.count({ where: { dealerId: ctx.dealer.id } }) > 0, 'invoices preserved')
  const listed = await dealers.getAllDealers({ branchId: ctx.branchA.id })
  assert.ok(!listed.dealers.some(x => x.id === ctx.dealer.id), 'deactivated dealer hidden from pickers')
  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'X', dealerId: ctx.dealer.id,
    items: [{ productId: ctx.gadget.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminA), /deactivated/)
  await expectReject(dealers.createDealerStockIn(ctx.dealer.id, { productId: ctx.gadget.id, branchId: ctx.branchA.id, quantity: 1, costPrice: 1 }, ctx.adminA.id, ctx.adminA), /deactivated/)
})

test('stock-out line of a dealer invoice cannot be deleted directly (no phantom stock)', async () => {
  const so = await prisma.stockOut.findFirst({ where: { invoice: { dealerId: { not: null } } } })
  await expectReject(stock.deleteStockOut(so.id, ctx.adminA), /dealer invoice/)
})

// ── Issue 11 — branch isolation ──────────────────────────────────────────────
test('branch dashboard counts only that branch; cross-branch writes are denied', async () => {
  const onlyB = await products.createProduct({ name: 'OnlyB', sku: sku(), hasSerialNumbers: false }, ctx.adminB)
  await stock.stockIn({ productId: onlyB.id, branchId: ctx.branchB.id, quantity: 3, purchasePrice: 1 }, ctx.adminB)
  const a = await reports.getDashboardStats(ctx.adminA)
  const b = await reports.getDashboardStats(ctx.adminB)
  const all = await reports.getDashboardStats(ctx.superAdmin)
  assert.equal(b.totalProducts, 1)
  assert.equal(b.productsInStock, 1)
  assert.equal(b.totalStock, 3)
  assert.ok(a.totalProducts >= 1 && a.totalProducts === all.totalProducts - 1, 'A excludes the B-only product')
  await expectReject(invoices.createInvoice({ branchId: ctx.branchB.id, customerName: 'X',
    items: [{ productId: onlyB.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminA), /Access denied/)
  await expectReject(stock.stockIn({ productId: onlyB.id, branchId: ctx.branchB.id, quantity: 1, purchasePrice: 1 }, ctx.adminA), /Access denied/)
})

test('dealer branch isolation: other-branch admins cannot touch a dealer or its stock', async () => {
  const dA = await prisma.dealer.create({ data: { name: 'Iso Dealer A', branchId: ctx.branchA.id } })
  const p = await products.createProduct({ name: 'IsoItem', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 1 }, ctx.adminA)

  // route-level guard
  await expectReject(dealers.assertDealerAccess(dA.id, ctx.adminB), /Access denied/)
  assert.equal((await dealers.assertDealerAccess(dA.id, ctx.adminA)).id, dA.id)
  assert.equal((await dealers.assertDealerAccess(dA.id, ctx.superAdmin)).id, dA.id)
  await expectReject(dealers.assertDealerAccess('missing-id', ctx.adminA), /not found/)

  // service-level: B admin cannot give A's stock to A's dealer, nor A admin move B's stock
  await expectReject(dealers.createDealerStockIn(dA.id, { productId: p.id, branchId: ctx.branchA.id, quantity: 1, costPrice: 1 }, ctx.adminB.id, ctx.adminB), /Access denied/)
  await expectReject(dealers.createDealerStockIn(dA.id, { productId: p.id, branchId: ctx.branchB.id, quantity: 1, costPrice: 1 }, ctx.adminA.id, ctx.adminA), /Access denied/)
  await expectReject(dealers.createDealerSalesReturn(dA.id, { productId: p.id, branchId: ctx.branchA.id, quantity: 1 }, ctx.adminB.id, ctx.adminB), /Access denied/)
  assert.equal(await qty(p.id, ctx.branchA.id), 5, 'no stock moved by rejected calls')

  // invoices cannot attach another branch's dealer
  const dB = await prisma.dealer.create({ data: { name: 'Iso Dealer B', branchId: ctx.branchB.id } })
  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'X', dealerId: dB.id,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminA), /different branch/)
  assert.equal(await qty(p.id, ctx.branchA.id), 5)
})

test('products: cross-branch edit/delete blocked; serial flag protected; price edit is forward-only', async () => {
  const shared = await products.createProduct({ name: 'SharedP', sku: sku(), hasSerialNumbers: false, branchIds: [ctx.branchA.id, ctx.branchB.id] }, ctx.superAdmin)
  // only 0-stock placeholders in B → A may still edit
  await products.updateProduct(shared.id, { name: 'SharedP2' }, ctx.adminA)
  await stock.stockIn({ productId: shared.id, branchId: ctx.branchB.id, quantity: 2, purchasePrice: 10, date: '2026-01-01' }, ctx.adminB)
  await expectReject(products.updateProduct(shared.id, { name: 'Hijack' }, ctx.adminA), /another branch/)
  await expectReject(products.deleteProduct(shared.id, ctx.adminA), /another branch/)
  await products.updateProduct(shared.id, { name: 'BySuper' }, ctx.superAdmin)

  // omitting hasSerialNumbers keeps it; switching it with stock history is refused
  const ser = await products.createProduct({ name: 'KeepSerial', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  await stock.stockIn({ productId: ser.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 5, serialNumbers: ['KS-1'] }, ctx.adminA)
  await products.updateProduct(ser.id, { name: 'KeepSerial2' }, ctx.adminA)
  assert.equal((await prisma.product.findUnique({ where: { id: ser.id } })).hasSerialNumbers, true)
  await expectReject(products.updateProduct(ser.id, { hasSerialNumbers: false }, ctx.adminA), /Serial tracking cannot be changed/)

  // purchase price edited from the product form → recorded in history, old sale untouched
  const pp = await products.createProduct({ name: 'PriceEdit', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: pp.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 50, date: '2026-01-01' }, ctx.adminA)
  const before = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'PP', date: '2026-01-05',
    items: [{ productId: pp.id, quantity: 1, sellingPrice: 80 }] }, ctx.adminA)
  await products.updateProduct(pp.id, { purchasePrice: 65 }, ctx.adminA)
  assert.equal((await prisma.product.findUnique({ where: { id: pp.id } })).purchasePrice, 65)
  assert.ok(await prisma.productPriceHistory.findFirst({ where: { productId: pp.id, purchasePrice: 65, source: 'MANUAL_EDIT' } }))
  const after = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'PP2',
    items: [{ productId: pp.id, quantity: 1, sellingPrice: 80 }] }, ctx.adminA)
  assert.equal(after.stockOuts[0].purchasePrice, 65, 'new sale uses the edited price')
  assert.equal((await invoices.getInvoiceById(before.id, ctx.adminA)).stockOuts[0].purchasePrice, 50, 'old sale unchanged')
})

// ── Issues 09 / 13 — expense history & deletion ──────────────────────────────
test('expense history shows old records; end date is inclusive; delete is audited & scoped', async () => {
  const old = await expenses.createExpense({ title: 'Old rent', amount: 500, date: '2025-03-10' }, ctx.adminA)
  const lastDay = await expenses.createExpense({ title: 'Month end', amount: 70, date: '2026-10-31' }, ctx.adminA)
  await expenses.createExpense({ title: 'B expense', amount: 1, date: '2026-10-10' }, ctx.adminB)

  const all = await expenses.getExpenses({ all: 'true' }, ctx.adminA)
  assert.ok(all.expenses.some(e => e.id === old.id), 'history (all) includes last year')
  assert.ok(all.expenses.every(e => e.branchId === ctx.branchA.id), 'branch isolated')
  const oct = await expenses.getExpenses({ startDate: '2026-10-01', endDate: '2026-10-31' }, ctx.adminA)
  assert.ok(oct.expenses.some(e => e.id === lastDay.id), 'last day of range included')
  const paged = await expenses.getExpenses({ all: 'true', limit: 1, page: 2 }, ctx.adminA)
  assert.equal(paged.expenses.length, 1)
  assert.equal(paged.pages, all.total)

  await expectReject(expenses.deleteExpense(old.id, ctx.adminB), /Access denied/)
  // STAFF without the EXPENSES delete permission is blocked at the route
  let status
  hasPermission('EXPENSES', 'delete')({ user: ctx.staffA }, { status: (s) => { status = s; return { json: () => {} } } }, () => { status = 'next' })
  assert.equal(status, 403)

  // month filter (UTC) includes the 1st and the last day of the month only
  await expenses.createExpense({ title: 'Oct 1', amount: 3, date: '2026-10-01' }, ctx.adminA)
  await expenses.createExpense({ title: 'Nov 1', amount: 4, date: '2026-11-01' }, ctx.adminA)
  const octM = await expenses.getExpenses({ month: '10', year: '2026' }, ctx.adminA)
  assert.deepEqual(octM.expenses.map(e => e.title).sort(), ['Month end', 'Oct 1'])

  // a non-super user with no branch never sees branch data
  const orphan = await prisma.user.create({ data: { name: 'orphan', email: 'orphan@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: null }, include: { permissions: true } })
  assert.equal((await expenses.getExpenses({ all: 'true' }, orphan)).expenses.length, 0)
  assert.equal((await expenses.getExpenseStats({ all: 'true' }, orphan)).count, 0)
  await expectReject(expenses.getExpenseById(old.id, orphan), /Access denied/)

  // edits are scoped, audited, and can clear optional fields
  await expectReject(expenses.updateExpense(lastDay.id, { amount: 1 }, ctx.adminB), /Access denied/)
  const upd = await expenses.updateExpense(lastDay.id, { amount: 75, notes: '' }, ctx.adminA)
  assert.equal(upd.amount, 75)
  const editLog = await prisma.activityLog.findFirst({ where: { action: 'EXPENSE_UPDATED' } })
  assert.equal(editLog.details.before.amount, 70)

  await expenses.deleteExpense(old.id, ctx.adminA)
  assert.equal(await prisma.expense.findUnique({ where: { id: old.id } }), null)
  const log = await prisma.activityLog.findFirst({ where: { action: 'EXPENSE_DELETED' } })
  assert.equal(log.details.id, old.id, 'audit snapshot kept')
})

// ── Issue 08 — Excel export respects branch + cost visibility ────────────────
test('invoice Excel export: branch-scoped, cost hidden from staff, real payment status', async () => {
  const { workbook: wbAdmin, count } = await invoices.exportInvoicesExcel(ctx.adminA, {})
  assert.ok(count > 0)
  const header = wbAdmin.getWorksheet('Line Items').getRow(1).values
  assert.ok(header.includes('Purchase Price'))
  assert.ok(wbAdmin.getWorksheet('Invoices').getRow(1).values.includes('Due Date'))
  const r2 = wbAdmin.getWorksheet('Invoices').getRow(2)
  assert.equal(r2.getCell('status').value, 'Paid')
  assert.equal(r2.getCell('type').value, 'Tax Invoice')
  assert.equal(r2.getCell('paid').value, r2.getCell('total').value)
  assert.equal(r2.getCell('balance').value, 0)
  const branchCol = wbAdmin.getWorksheet('Invoices').getColumn('branch').values.slice(2)
  assert.ok(branchCol.every(v => v === 'Branch A'), 'only own branch')

  const { workbook: wbStaff } = await invoices.exportInvoicesExcel(ctx.staffA, {})
  assert.ok(!wbStaff.getWorksheet('Line Items').getRow(1).values.includes('Purchase Price'))
  const buf = await wbAdmin.xlsx.writeBuffer()
  assert.ok(buf.byteLength > 1000, 'valid xlsx produced')
})

// ── Issue 15 — line order persists ───────────────────────────────────────────
test('invoice line order is persisted and returned in order', async () => {
  const mk = async (name) => {
    const p = await products.createProduct({ name, sku: sku(), hasSerialNumbers: false }, ctx.adminA)
    await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 1 }, ctx.adminA)
    return p
  }
  const [x, y, z] = [await mk('Zeta'), await mk('Alpha'), await mk('Mid')]
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'O',
    items: [z, x, y].map(p => ({ productId: p.id, quantity: 1, sellingPrice: 1 })) }, ctx.adminA)
  assert.deepEqual(inv.stockOuts.map(s => s.productId), [z.id, x.id, y.id])
  const re = await invoices.updateInvoice(inv.id, { customerName: 'O',
    items: [y, z, x].map(p => ({ productId: p.id, quantity: 1, sellingPrice: 1 })) }, ctx.adminA)
  assert.deepEqual(re.stockOuts.map(s => s.productId), [y.id, z.id, x.id])
})

test('place of supply: saved per invoice from the GST state code, kept on edit, can be cleared', async () => {
  const p = await products.createProduct({ name: 'PosItem', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 1 }, ctx.adminA)
  const items = [{ productId: p.id, quantity: 1, sellingPrice: 1 }]
  await expectReject(invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'P', items, placeOfSupplyCode: '99' }, ctx.adminA), /not a valid GST state code/)
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'P', items, placeOfSupplyCode: '9' }, ctx.adminA)
  assert.equal(inv.placeOfSupply, 'Uttar Pradesh'); assert.equal(inv.placeOfSupplyCode, '09')
  let re = await invoices.updateInvoice(inv.id, { customerName: 'P', items }, ctx.adminA)
  assert.equal(re.placeOfSupplyCode, '09', 'not sent on edit → kept')
  re = await invoices.updateInvoice(inv.id, { customerName: 'P', items, placeOfSupplyCode: '07' }, ctx.adminA)
  assert.equal(re.placeOfSupply, 'Delhi')
  re = await invoices.updateInvoice(inv.id, { customerName: 'P', items, placeOfSupplyCode: '' }, ctx.adminA)
  assert.equal(re.placeOfSupply, null)
  const plain = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'P', items }, ctx.adminA)
  assert.equal(plain.placeOfSupply, null)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)
})

test('branch transfer: conserves stock, moves serials, rolls back atomically', async () => {
  const p = await products.createProduct({ name: 'XferPlain', sku: sku(), hasSerialNumbers: false }, ctx.superAdmin)
  const s = await products.createProduct({ name: 'XferSerial', sku: sku(), hasSerialNumbers: true }, ctx.superAdmin)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 6, purchasePrice: 1 }, ctx.superAdmin)
  await stock.stockIn({ productId: s.id, branchId: ctx.branchA.id, quantity: 2, purchasePrice: 1, serialNumbers: ['XF-1', 'XF-2'] }, ctx.superAdmin)
  const serial = await prisma.serialNumber.findFirst({ where: { productId: s.id, serialNumber: 'XF-1' } })

  await expectReject(stock.transferStock({ fromBranchId: ctx.branchA.id, toBranchId: ctx.branchB.id, items: [{ productId: p.id, quantity: 1 }] }, ctx.adminA), /SUPER_ADMIN/)
  await stock.transferStock({ fromBranchId: ctx.branchA.id, toBranchId: ctx.branchB.id, items: [
    { productId: p.id, quantity: 4 }, { productId: s.id, quantity: 1, serialNumberIds: [serial.id] },
  ] }, ctx.superAdmin)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)
  assert.equal(await qty(p.id, ctx.branchB.id), 4)
  assert.equal((await prisma.serialNumber.findUnique({ where: { id: serial.id } })).branchId, ctx.branchB.id)

  // second line fails → first line must not be applied either
  await expectReject(stock.transferStock({ fromBranchId: ctx.branchA.id, toBranchId: ctx.branchB.id, items: [
    { productId: p.id, quantity: 1 }, { productId: p.id, quantity: 99 },
  ] }, ctx.superAdmin), /Insufficient/)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)
  assert.equal(await qty(p.id, ctx.branchB.id), 4)
})

test('concurrent edits of one invoice never restore stock twice', async () => {
  const p = await products.createProduct({ name: 'RaceEdit', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 10, purchasePrice: 1 }, ctx.adminA)
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'R',
    items: [{ productId: p.id, quantity: 4, sellingPrice: 1 }] }, ctx.adminA)
  const edits = await Promise.allSettled([3, 5, 2, 6].map(q => invoices.updateInvoice(inv.id, { customerName: 'R',
    items: [{ productId: p.id, quantity: q, sellingPrice: 1 }] }, ctx.adminA)))
  assert.ok(edits.every(r => r.status === 'fulfilled'), 'edits serialise rather than fail')
  const final = await invoices.getInvoiceById(inv.id, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 10 - final.stockOuts[0].quantity, 'stock = 10 − final invoiced qty')
  // edit racing a delete: stock ends exactly restored
  const rs = await Promise.allSettled([
    invoices.updateInvoice(inv.id, { customerName: 'R', items: [{ productId: p.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminA),
    invoices.deleteInvoice(inv.id, ctx.adminA),
  ])
  assert.equal(rs[1].status, 'fulfilled')
  assert.equal(await qty(p.id, ctx.branchA.id), 10)
})

test('concurrent stock-in / stock-out edits apply their diff once', async () => {
  const p = await products.createProduct({ name: 'RaceRec', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  const si = await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 10, purchasePrice: 1 }, ctx.adminA)
  const r1 = await Promise.allSettled([15, 15].map(q => stock.updateStockIn(si.id, { quantity: q }, ctx.adminA)))
  assert.equal(r1.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(String(r1.find(r => r.status === 'rejected').reason.message), /changed by someone else/)
  assert.equal(await qty(p.id, ctx.branchA.id), 15, 'increment applied once')

  const so = await stock.stockOut({ productId: p.id, branchId: ctx.branchA.id, quantity: 2, sellingPrice: 1 }, ctx.adminA)
  const r2 = await Promise.allSettled([5, 5].map(q => stock.updateStockOut(so.id, { quantity: q, sellingPrice: 1 }, ctx.adminA)))
  assert.equal(r2.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(await qty(p.id, ctx.branchA.id), 10, '15 − 5 sold')
})

test('stock endpoints: no cost to staff, no cross-branch invoice lines, dealer records protected', async () => {
  const cur = await stock.getCurrentStock(ctx.staffA, {})
  assert.ok(cur.length > 0 && cur.every(r => r.product.purchasePrice === undefined), 'staff current stock has no cost')
  assert.ok((await stock.getCurrentStock(ctx.adminA, {})).some(r => r.product.purchasePrice !== undefined))

  const pB = await products.createProduct({ name: 'InvB', sku: sku(), hasSerialNumbers: false }, ctx.adminB)
  await stock.stockIn({ productId: pB.id, branchId: ctx.branchB.id, quantity: 3, purchasePrice: 1 }, ctx.adminB)
  const invB = await invoices.createInvoice({ branchId: ctx.branchB.id, customerName: 'B', items: [{ productId: pB.id, quantity: 1, sellingPrice: 1 }] }, ctx.adminB)
  const pA = await products.createProduct({ name: 'InvA', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: pA.id, branchId: ctx.branchA.id, quantity: 3, purchasePrice: 1 }, ctx.adminA)
  await expectReject(stock.stockOut({ productId: pA.id, branchId: ctx.branchA.id, quantity: 1, sellingPrice: 1, invoiceId: invB.id }, ctx.adminA), /not found in this branch/)
  assert.equal(await qty(pA.id, ctx.branchA.id), 3)

  // sales-return records cannot be shrunk via "remove unsold" (would inflate dealer balance)
  const d = await prisma.dealer.create({ data: { name: 'RetDealer', branchId: ctx.branchA.id } })
  const ps = await products.createProduct({ name: 'RetSerial', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  await stock.stockIn({ productId: ps.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 1, serialNumbers: ['RT-1'] }, ctx.adminA)
  const sn = await prisma.serialNumber.findFirst({ where: { productId: ps.id } })
  await dealers.createDealerStockIn(d.id, { productId: ps.id, branchId: ctx.branchA.id, quantity: 1, costPrice: 1, serialNumberIds: [sn.id] }, ctx.adminA.id, ctx.adminA)
  await dealers.createDealerSalesReturn(d.id, { productId: ps.id, branchId: ctx.branchA.id, quantity: 1, serialNumberIds: [sn.id] }, ctx.adminA.id, ctx.adminA)
  const ret = await prisma.stockIn.findFirst({ where: { dealerId: d.id, origin: 'SALES_RETURN' } })
  await expectReject(stock.removeUnsoldFromStockIn(ret.id, ctx.adminA), /dealer transaction/)
})

test('shared product cost basis and dealer supply edits respect branch ownership', async () => {
  const shared = await products.createProduct({ name: 'CostShared', sku: sku(), hasSerialNumbers: false, branchIds: [ctx.branchA.id, ctx.branchB.id] }, ctx.superAdmin)
  await stock.stockIn({ productId: shared.id, branchId: ctx.branchB.id, quantity: 2, purchasePrice: 10 }, ctx.adminB)
  await expectReject(stock.setPurchasePrice({ productId: shared.id, purchasePrice: 1 }, ctx.adminA), /another branch/)
  await stock.setPurchasePrice({ productId: shared.id, purchasePrice: 12 }, ctx.superAdmin)

  // dealer supply edit cannot be moved onto another branch's stock by a branch admin
  const p = await products.createProduct({ name: 'DSupply', sku: sku(), hasSerialNumbers: false, branchIds: [ctx.branchA.id, ctx.branchB.id] }, ctx.superAdmin)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 1 }, ctx.superAdmin)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchB.id, quantity: 5, purchasePrice: 1 }, ctx.superAdmin)
  const d = await prisma.dealer.create({ data: { name: 'MoveDealer', branchId: ctx.branchA.id } })
  const given = await dealers.createDealerStockIn(d.id, { productId: p.id, branchId: ctx.branchA.id, quantity: 2, costPrice: 1 }, ctx.adminA.id, ctx.adminA)
  await expectReject(dealers.updateDealerStockIn(d.id, given.id, { branchId: ctx.branchB.id, quantity: 2, costPrice: 1 }, ctx.adminA), /Access denied/)
  assert.equal(await qty(p.id, ctx.branchB.id), 5, 'branch B stock untouched')
  await dealers.updateDealerStockIn(d.id, given.id, { quantity: 3, costPrice: 1 }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)
  await expectReject(dealers.deleteDealerStockIn(d.id, given.id, ctx.adminB), /Access denied/)
  await dealers.deleteDealerStockIn(d.id, given.id, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 5, 'all units back')
})

// ── Serial numbers — branch isolation and damage idempotency ─────────────────
test('serials: dealer & product serial reads are branch-isolated; super admin sees all', async () => {
  const serialSvc = await import('../src/modules/serial-numbers/serial.service.js')
  const p = await products.createProduct({ name: 'SerIso', sku: sku(), hasSerialNumbers: true, branchIds: [ctx.branchA.id, ctx.branchB.id] }, ctx.superAdmin)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 2, purchasePrice: 1, serialNumbers: ['SA-1', 'SA-2'] }, ctx.superAdmin)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchB.id, quantity: 1, purchasePrice: 1, serialNumbers: ['SB-1'] }, ctx.superAdmin)

  // product serials: B-admin passing branch A's id gets only B rows
  const names = (rows) => rows.map(r => r.serialNumber).sort()
  assert.deepEqual(names(await serialSvc.getSerialsByProduct(p.id, ctx.branchA.id, undefined, ctx.adminB)), ['SB-1'], 'branchId query cannot widen scope')
  assert.deepEqual(names(await serialSvc.getSerialsByProduct(p.id, undefined, undefined, ctx.adminA)), ['SA-1', 'SA-2'])
  assert.deepEqual(names(await serialSvc.getSerialsByProduct(p.id, undefined, undefined, ctx.superAdmin)), ['SA-1', 'SA-2', 'SB-1'])
  assert.deepEqual(names(await serialSvc.getSerialsByProduct(p.id, ctx.branchB.id, undefined, ctx.superAdmin)), ['SB-1'], 'super admin can filter')

  // dealer serials
  const dA = await prisma.dealer.create({ data: { name: 'SerDealerA', branchId: ctx.branchA.id } })
  const sa1 = await prisma.serialNumber.findFirst({ where: { productId: p.id, serialNumber: 'SA-1' } })
  await dealers.createDealerStockIn(dA.id, { productId: p.id, branchId: ctx.branchA.id, quantity: 1, costPrice: 1, serialNumberIds: [sa1.id] }, ctx.adminA.id, ctx.adminA)
  assert.deepEqual(names(await serialSvc.getSerialsByDealer(dA.id, p.id, undefined, ctx.adminA)), ['SA-1'])
  assert.deepEqual(names(await serialSvc.getSerialsByDealer(dA.id, p.id, undefined, ctx.superAdmin)), ['SA-1'])
  await expectReject(serialSvc.getSerialsByDealer(dA.id, p.id, ctx.branchA.id, ctx.adminB), /Access denied/)
  await expectReject(serialSvc.getSerialsByDealer('no-such-dealer', p.id, undefined, ctx.adminA), /not found/)
  // staff of the same branch can still read (unchanged behaviour); staff of another branch cannot
  assert.deepEqual(names(await serialSvc.getSerialsByDealer(dA.id, p.id, undefined, ctx.staffA)), ['SA-1'])
})

test('serials: mark damaged deducts stock exactly once under double-click and concurrency', async () => {
  const serialSvc = await import('../src/modules/serial-numbers/serial.service.js')
  const p = await products.createProduct({ name: 'SerDmg', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 3, purchasePrice: 1, serialNumbers: ['DM-1', 'DM-2', 'DM-3'] }, ctx.adminA)
  const [s1, s2, s3] = await prisma.serialNumber.findMany({ where: { productId: p.id }, orderBy: { serialNumber: 'asc' } })

  // other-branch admin cannot damage A's serial
  await expectReject(serialSvc.markSerialDamaged(s1.id, ctx.adminB), /Access denied/)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)

  // double click: sequential repeat is rejected, stock moves once
  await serialSvc.markSerialDamaged(s1.id, ctx.adminA)
  await expectReject(serialSvc.markSerialDamaged(s1.id, ctx.adminA), /Cannot mark as damaged|already marked/)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)

  // 8 concurrent requests on one serial → exactly one succeeds
  const rs = await Promise.allSettled(Array.from({ length: 8 }, () => serialSvc.markSerialDamaged(s2.id, ctx.adminA)))
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(await qty(p.id, ctx.branchA.id), 1, 'deducted exactly once')
  assert.equal((await prisma.serialNumber.findUnique({ where: { id: s2.id } })).status, 'DAMAGED')

  // damage racing a sale of the same serial: only one wins, stock never negative
  const race = await Promise.allSettled([
    serialSvc.markSerialDamaged(s3.id, ctx.adminA),
    invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'DmgRace', items: [{ productId: p.id, quantity: 1, sellingPrice: 1, serialNumberIds: [s3.id] }] }, ctx.adminA),
  ])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(await qty(p.id, ctx.branchA.id), 0)
})

// ── Dealer past stock: a serial already in branch stock leaves the branch ────
test('dealer past stock: AVAILABLE branch serial moves to dealer and back; sold serial rejected', async () => {
  const p = await products.createProduct({ name: 'PastSerial', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 3, purchasePrice: 100, serialNumbers: ['PS-1', 'PS-2', 'PS-3'] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 3)
  const d = (await prisma.dealer.create({ data: { name: 'Past Dealer', branchId: ctx.branchA.id } })).id

  // PS-1 is physically with the dealer → recorded as past stock (lower-case input on purpose)
  const hist = await dealers.addDealerHistoricalStock(d, { type: 'IN', productId: p.id, productName: p.name, serialNumbers: ['ps-1'], quantity: 1 })
  assert.equal(await qty(p.id, ctx.branchA.id), 2, 'branch stock no longer shows the unit')
  const s1 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'PS-1', productId: p.id } })
  assert.equal(s1.status, 'DEALER_HISTORICAL')
  assert.equal(s1.historicalStockId, hist.id)
  assert.equal(await prisma.serialNumber.count({ where: { serialNumber: 'PS-1', productId: p.id } }), 1, 'no duplicate serial row')

  // dealer bills it → branch stock unchanged, serial sold
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'Cust', dealerId: d,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 150, serialNumberIds: [s1.id] }] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)
  assert.equal((await prisma.serialNumber.findUnique({ where: { id: s1.id } })).status, 'SOLD')

  // a sold serial cannot be added as past stock again
  await expectReject(dealers.addDealerHistoricalStock(d, { type: 'IN', productId: p.id, productName: p.name, serialNumbers: ['PS-1'], quantity: 1 }), /already sold/)
  // a serial given via "Give Stock" cannot be double-counted as past stock
  const s2 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'PS-2', productId: p.id } })
  await dealers.createDealerStockIn(d, { productId: p.id, branchId: ctx.branchA.id, quantity: 1, costPrice: 100, serialNumberIds: [s2.id] }, ctx.adminA.id)
  assert.equal(await qty(p.id, ctx.branchA.id), 1)
  await expectReject(dealers.addDealerHistoricalStock(d, { type: 'IN', productId: p.id, productName: p.name, serialNumbers: ['PS-2'], quantity: 1 }), /already given to a dealer/)
  assert.equal(await qty(p.id, ctx.branchA.id), 1, 'rejected request changed nothing')

  // a record holding a branch serial (PS-3) + a brand-new serial (PS-9): delete restores PS-3, removes PS-9
  const hist2 = await dealers.addDealerHistoricalStock(d, { type: 'IN', productId: p.id, productName: p.name, serialNumbers: ['PS-3', 'PS-9'], quantity: 2 })
  assert.equal(await qty(p.id, ctx.branchA.id), 0)
  // edit: drop PS-3 → back to branch
  await dealers.updateDealerHistoricalStock(d, hist2.id, { serialNumbers: ['PS-9'] })
  assert.equal(await qty(p.id, ctx.branchA.id), 1)
  assert.equal((await prisma.serialNumber.findFirst({ where: { serialNumber: 'PS-3', productId: p.id } })).status, 'AVAILABLE')
  // edit: add PS-3 again → leaves branch again
  await dealers.updateDealerHistoricalStock(d, hist2.id, { serialNumbers: ['PS-9', 'PS-3'] })
  assert.equal(await qty(p.id, ctx.branchA.id), 0)
  await dealers.deleteDealerHistoricalStock(d, hist2.id)
  assert.equal(await qty(p.id, ctx.branchA.id), 1, 'deleting the record returns the branch unit')
  assert.equal((await prisma.serialNumber.findFirst({ where: { serialNumber: 'PS-3', productId: p.id } })).status, 'AVAILABLE')
  assert.equal(await prisma.serialNumber.count({ where: { serialNumber: 'PS-9', productId: p.id } }), 0, 'past-stock-only serial removed')

  await invoices.deleteInvoice(inv.id, ctx.adminA)
})

test('invoice edit cannot switch between normal and dealer invoice', async () => {
  const p = await products.createProduct({ name: 'SwitchItem', sku: sku(), hasSerialNumbers: false }, ctx.adminA)
  await stock.stockIn({ productId: p.id, branchId: ctx.branchA.id, quantity: 5, purchasePrice: 10 }, ctx.adminA)
  const dealer = await prisma.dealer.create({ data: { name: 'Switch Dealer', branchId: ctx.branchA.id } })
  await dealers.createDealerStockIn(dealer.id, { productId: p.id, branchId: ctx.branchA.id, quantity: 2, costPrice: 10 }, ctx.adminA.id)
  const inv = await invoices.createInvoice({ branchId: ctx.branchA.id, customerName: 'C', items: [{ productId: p.id, quantity: 1, sellingPrice: 20 }] }, ctx.adminA)
  assert.equal(await qty(p.id, ctx.branchA.id), 2)
  await expectReject(invoices.updateInvoice(inv.id, { customerName: 'C', dealerId: dealer.id, items: [{ productId: p.id, quantity: 1, sellingPrice: 20 }] }, ctx.adminA), /cannot be changed into a dealer invoice/)
  assert.equal(await qty(p.id, ctx.branchA.id), 2, 'branch stock not inflated')
})

test('dashboard: stock value on MRP and on purchase price follow live stock', async () => {
  const b = await prisma.branch.create({ data: { name: 'Value Branch', code: 'V' } })
  const admin = await prisma.user.create({ data: { name: 'adminV', email: 'adminV@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const staff = await prisma.user.create({ data: { name: 'staffV', email: 'staffV@t.local', password: 'x', role: 'STAFF', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'ValItem', sku: sku(), hasSerialNumbers: false }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 4, purchasePrice: 100, mrp: 250 }, admin)
  let d = await reports.getDashboardStats(admin, b.id)
  assert.equal(d.totalStockValueMrp, 1000)
  assert.equal(d.totalStockValuePurchase, 400)
  await invoices.createInvoice({ branchId: b.id, customerName: 'C', items: [{ productId: p.id, quantity: 1, sellingPrice: 200 }] }, admin)
  d = await reports.getDashboardStats(admin, b.id)
  assert.equal(d.totalStockValueMrp, 750, 'sold stock leaves MRP value')
  assert.equal(d.totalStockValuePurchase, 300, 'sold stock leaves purchase value')
  const dealerV = await prisma.dealer.create({ data: { name: 'Dealer V', branchId: b.id } })
  await dealers.createDealerStockIn(dealerV.id, { productId: p.id, branchId: b.id, quantity: 1, costPrice: 100 }, admin.id)
  d = await reports.getDashboardStats(admin, b.id)
  assert.equal(d.totalStockValuePurchase, 200, 'stock given to a dealer leaves branch value')
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 120, mrp: 300 }, admin)
  d = await reports.getDashboardStats(admin, b.id)
  assert.equal(d.totalStockValuePurchase, 4 * 120, 'valued at the purchase price now in effect')
  assert.equal(d.totalStockValueMrp, 4 * 300)
  const ds = await reports.getDashboardStats(staff, b.id)
  assert.equal(ds.totalStockValuePurchase, undefined, 'staff never see cost value')
})

test('dashboard profit subtracts purchase cost; staff get no profit; low stock = stock page rule', async () => {
  const b = await prisma.branch.create({ data: { name: 'Profit Branch', code: 'PF' } })
  const admin = await prisma.user.create({ data: { name: 'adminPF', email: 'adminPF@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const staff = await prisma.user.create({ data: { name: 'staffPF', email: 'staffPF@t.local', password: 'x', role: 'STAFF', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'ProfitItem', sku: sku(), hasSerialNumbers: false, minStockAlert: 2 }, admin)
  const q = await products.createProduct({ name: 'EmptyItem', sku: sku(), hasSerialNumbers: false, minStockAlert: 2 }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 3, purchasePrice: 10000, mrp: 20000 }, admin)
  await stock.stockIn({ productId: q.id, branchId: b.id, quantity: 1, purchasePrice: 5, mrp: 10 }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'C', items: [{ productId: q.id, quantity: 1, sellingPrice: 10 }] }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'C', items: [{ productId: p.id, quantity: 1, sellingPrice: 15000, gstRate: 0 }] }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'Therapy', items: [{ productName: 'Speech Therapy 1-session', quantity: 1, sellingPrice: 500 }] }, admin)
  await prisma.expense.create({ data: { amount: 1000, branchId: b.id, createdBy: admin.id } })
  // paying the company for stock is the stock's cost, already counted when units sell
  await prisma.expense.create({ data: { amount: 500000, category: 'Supplier Payment', branchId: b.id, createdBy: admin.id } })
  await prisma.expense.create({ data: { amount: 300000, category: 'company payment', branchId: b.id, createdBy: admin.id } })
  const d = await reports.getDashboardStats(admin, b.id)
  assert.equal(d.monthRevenue, d.monthSales.amount, 'month revenue = this month\'s paid invoice totals')
  assert.equal(d.monthTotalExpense, 1000 + 500000 + 300000, 'every expense of the month, supplier payments included')
  assert.equal(d.monthProfit, d.monthSales.amount - 801000, 'this-month profit = month revenue − month expenses')
  assert.equal(d.profitCostMissing.month, 0, 'a service line is not a missing cost')
  assert.equal(d.totalProfit, d.totalRevenue - (1000 + 500000 + 300000), 'all-time profit = total revenue − total expenses')
  assert.equal(d.totalExpense, 801000)
  assert.equal(d.monthCogs, 10005)
  assert.equal(d.monthSupplierPayments, 800000)
  assert.equal(d.monthExpense, 1000)
  assert.equal(d.lowStockCount, 1, 'ProfitItem 2 left (≤2) is low; EmptyItem 0 is out of stock, not low')
  assert.equal(d.outOfStockCount, 1)
  const future = new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 10)
  await expectReject(stock.stockIn({ productId: p.id, branchId: b.id, quantity: 1, purchasePrice: 1, date: future }, admin), /future/)
  const ds = await reports.getDashboardStats(staff, b.id)
  for (const k of ['totalProfit', 'monthProfit', 'totalExpense', 'monthExpense', 'monthCogs', 'monthRevenue', 'monthTotalExpense'])
    assert.equal(ds[k], undefined, `staff must not receive ${k}`)
  assert.equal(ds.lowStockCount, 1)
})

test('GST report uses the rate charged on the invoice line and IGST for other states', async () => {
  const b = await prisma.branch.create({ data: { name: 'GST Branch', code: 'GS' } })
  const admin = await prisma.user.create({ data: { name: 'adminGS', email: 'adminGS@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  await settingsSvc.updateSettings(b.id, { gstin: '07ABCDE1234F1Z5', stateCode: '07' }, admin)
  const aid = await products.createProduct({ name: 'Aid18', sku: sku(), hasSerialNumbers: false, gstRate: 18 }, admin)
  await stock.stockIn({ productId: aid.id, branchId: b.id, quantity: 5, purchasePrice: 100 }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'Exempt', items: [{ productId: aid.id, quantity: 1, sellingPrice: 1000, gstRate: 0 }] }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'Delhi', items: [{ productId: aid.id, quantity: 1, sellingPrice: 1000, gstRate: 18 }] }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'Haryana', customerGST: '06ABCDE1234F1Z5', items: [{ productId: aid.id, quantity: 1, sellingPrice: 1000, gstRate: 18 }] }, admin)
  await stock.stockOut({ productId: aid.id, branchId: b.id, quantity: 1, sellingPrice: 1000 }, admin).catch(() => {})
  const now = new Date(Date.now() + 5.5 * 3600e3)
  const r = await reports.getGSTReport(admin, { branchId: b.id, month: now.getUTCMonth() + 1, year: now.getUTCFullYear() })
  assert.equal(r.outputTax, 360, 'two 18% lines only — the 0% line and the manual stock-out add no tax')
  const r18 = r.byRate.find(x => x.rate === 18), r0 = r.byRate.find(x => x.rate === 0)
  assert.equal(r0.taxableValue, 1000)
  assert.equal(r18.cgst, 90); assert.equal(r18.sgst, 90); assert.equal(r18.igst, 180)
  const g1 = await reports.getGSTReport(admin, { branchId: b.id, month: now.getUTCMonth() + 1, year: now.getUTCFullYear(), type: 'gstr1' })
  assert.equal(g1.length, 3)
  assert.equal(g1.find(x => x.customerName === 'Haryana').igst, 180)
})

test('settings: each branch saves its own invoice settings; staff need Settings edit permission', async () => {
  const run = (mw, user) => { let r; mw({ user }, { status: (s) => { r = s; return { json: () => {} } } }, () => { r = 'next' }); return r }
  assert.equal(run(hasPermission('SETTINGS', 'edit'), ctx.staffA), 403)
  const staffEdit = await prisma.user.create({ data: { name: 'staffEdit', email: 'staffEdit@t.local', password: 'x', role: 'STAFF', branchId: ctx.branchB.id,
    permissions: { create: [{ module: 'SETTINGS', canView: true, canEdit: true }] } }, include: { permissions: true } })
  assert.equal(run(hasPermission('SETTINGS', 'edit'), staffEdit), 'next')

  await settingsSvc.updateSettings(ctx.branchA.id, { companyName: 'Delhi Co' }, ctx.adminA)
  await settingsSvc.updateSettings(null, { companyName: 'Lucknow Co' }, staffEdit) // own branch implied
  assert.equal((await settingsSvc.getSettings(null, ctx.adminA)).companyName, 'Delhi Co')
  assert.equal((await settingsSvc.getSettings(null, staffEdit)).companyName, 'Lucknow Co')
  // a branch user can only ever write their own branch, whatever id is sent
  await settingsSvc.updateSettings(ctx.branchA.id, { companyName: 'Lucknow Co 2' }, ctx.adminB)
  assert.equal((await settingsSvc.getSettings(ctx.branchA.id, ctx.superAdmin)).companyName, 'Delhi Co')
  assert.equal((await settingsSvc.getSettings(ctx.branchB.id, ctx.superAdmin)).companyName, 'Lucknow Co 2')
  // super admin edits any branch by id
  await settingsSvc.updateSettings(ctx.branchB.id, { invoiceTerms: 'LKO terms' }, ctx.superAdmin)
  assert.equal((await settingsSvc.getSettings(ctx.branchB.id, ctx.superAdmin)).invoiceTerms, 'LKO terms')
  assert.equal((await settingsSvc.getSettings(ctx.branchA.id, ctx.superAdmin)).companyName, 'Delhi Co')
})

test('costly serial product: give stock → dealer invoice → every count agrees', async () => {
  const b = await prisma.branch.create({ data: { name: 'Costly Branch', code: 'CB' } })
  const admin = await prisma.user.create({ data: { name: 'adminCB', email: 'adminCB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'TCS Premium', sku: sku(), hasSerialNumbers: true }, admin)
  const si = await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 120000, mrp: 150000, serialNumbers: ['TCS-1', 'TCS-2'] }, admin)
  const d = (await prisma.dealer.create({ data: { name: 'Costly Dealer', branchId: b.id } })).id
  const s1 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'TCS-1', productId: p.id } })

  await dealers.createDealerStockIn(d, { productId: p.id, branchId: b.id, quantity: 1, costPrice: 120000, serialNumberIds: [s1.id] }, admin.id)
  assert.equal(await qty(p.id, b.id), 1, 'All Products shows 1 after Give Stock')
  let dash = await reports.getDashboardStats(admin, b.id)
  assert.equal(dash.totalStockValuePurchase, 120000)
  assert.equal(dash.totalStockValueMrp, 150000)
  const inHand = async () => (await dealers.getDealerAssignedProducts(d)).products.find(x => x.productId === p.id)?.quantity ?? 0
  assert.equal(await inHand(), 1)

  // billing a serial unit by quantity only would leave the serial "unbilled" → refused
  await expectReject(invoices.createInvoice({ branchId: b.id, customerName: 'Patient', dealerId: d,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 140000 }] }, admin), /Select serial numbers/)

  const inv = await invoices.createInvoice({ branchId: b.id, customerName: 'Patient', dealerId: d,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 140000, serialNumberIds: [s1.id] }] }, admin)
  assert.equal(await qty(p.id, b.id), 1, 'branch stock not deducted twice')
  assert.equal(await inHand(), 0, 'dealer no longer holds it')
  const sum = await dealers.getDealerStockSummary(d)
  assert.equal(sum.summary.find(x => x.product?.id === p.id).currentStock, 0)
  assert.equal((await dealers.getDealersOverviewStats(b.id)).productsInHand, 0)
  const s1After = await prisma.serialNumber.findUnique({ where: { id: s1.id } })
  assert.equal(s1After.status, 'SOLD'); assert.equal(s1After.dealerInvoiceId, inv.id)
  dash = await reports.getDashboardStats(admin, b.id)
  assert.equal(dash.totalStockValuePurchase, 120000, 'dashboard = the one unit still in branch')
  const sales = await reports.getSalesReport(admin, { branchId: b.id })
  assert.equal(sales.summary.totalQuantity, 1)
  assert.equal(sales.summary.totalRevenue, inv.totalAmount)

  // Stock In "View": the purchase record still shows TCS-1 (now sold) + TCS-2
  const hin = await stock.getStockHistory(admin, { type: 'in', branchId: b.id })
  const rec = hin.items.find(i => i.id === si.id)
  const shown = [...rec.serialNumbers, ...(rec.movedSerialNumbers || [])].map(x => `${x.serialNumber}:${x.status}`).sort()
  assert.deepEqual(shown, ['TCS-1:SOLD', 'TCS-2:AVAILABLE'])
  assert.deepEqual(rec.serialNumbers.map(x => x.serialNumber), ['TCS-2'], 'edit form still sees only its own editable serials')
  // Stock Out "View": the dealer invoice line shows the serial
  const hout = await stock.getStockHistory(admin, { type: 'out', branchId: b.id })
  assert.deepEqual(hout.items.find(i => i.invoiceId === inv.id).serialNumbers.map(x => x.serialNumber), ['TCS-1'])
})

test('invoice numbers: failed invoice burns no number; existing numbers are skipped', async () => {
  const b = await prisma.branch.create({ data: { name: 'Num Branch', code: 'NB' } })
  const admin = await prisma.user.create({ data: { name: 'adminNB', email: 'adminNB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  await settingsSvc.updateSettings(b.id, { invoicePrefix: 'NB', resetInvoiceMonthly: false }, admin)
  const p = await products.createProduct({ name: 'NumItem', sku: sku(), hasSerialNumbers: false }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 3, purchasePrice: 10 }, admin)
  const mk = (q) => invoices.createInvoice({ branchId: b.id, customerName: 'C', items: [{ productId: p.id, quantity: q, sellingPrice: 20 }] }, admin)
  assert.equal((await mk(1)).invoiceNumber, 'NB-001')
  await expectReject(mk(50), /stock/i)
  assert.equal((await mk(1)).invoiceNumber, 'NB-002', 'failed invoice did not use up NB-002')
  // someone typed NB-003 by hand → generator skips it
  await invoices.createInvoice({ branchId: b.id, customerName: 'C', invoiceNumber: 'NB-003', items: [{ productId: p.id, quantity: 1, sellingPrice: 20 }] }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 1, purchasePrice: 10 }, admin)
  const { previewInvoiceNumber } = await import('../src/utils/generateInvoiceNo.js')
  const preview = await previewInvoiceNumber(b.id)
  const next = (await mk(1)).invoiceNumber
  assert.equal(next, preview, 'preview shows the number really used')
  assert.notEqual(next, 'NB-003')
  assert.ok(next === 'NB-004' || next === 'NB-005', next)
})

test('purchase report ignores old Give Stock rows saved as PURCHASE', async () => {
  const b = await prisma.branch.create({ data: { name: 'Pur Branch', code: 'PB' } })
  const admin = await prisma.user.create({ data: { name: 'adminPB', email: 'adminPB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'PurItem', sku: sku(), hasSerialNumbers: false }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 5, purchasePrice: 100 }, admin)
  const dl = await prisma.dealer.create({ data: { name: 'Legacy Dealer', branchId: b.id } })
  // legacy supply row (before the origin column) and a real purchase from the dealer
  await prisma.stockIn.create({ data: { productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 100, dealerId: dl.id, origin: 'PURCHASE', sourceNote: 'Dealer supply: Legacy Dealer', createdBy: admin.id } })
  await prisma.stockIn.create({ data: { productId: p.id, branchId: b.id, quantity: 1, purchasePrice: 90, dealerId: dl.id, origin: 'PURCHASE', sourceNote: 'bought from dealer', createdBy: admin.id } })
  const r = await reports.getPurchaseReport(admin, { branchId: b.id })
  assert.equal(r.summary.totalPurchase, 500 + 90)
  const all = await reports.getAllBranchesReport(ctx.superAdmin, {})
  assert.equal(all.branches.find(x => x.branchId === b.id).totalPurchase, 590)
})

test('repair script: dry run changes nothing; apply fixes a stuck past-stock serial; rollback restores', async () => {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
  const b = await prisma.branch.create({ data: { name: 'Repair Branch', code: 'RB' } })
  const admin = await prisma.user.create({ data: { name: 'adminRB', email: 'adminRB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'RepairItem', sku: sku(), hasSerialNumbers: true }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 90000, serialNumbers: ['RP-1', 'RP-2'] }, admin)
  const dl = await prisma.dealer.create({ data: { name: 'Repair Dealer', branchId: b.id } })
  // what old versions saved: past stock lists RP-1 but the branch serial stayed AVAILABLE
  await prisma.dealerHistoricalStock.create({ data: { dealerId: dl.id, type: 'IN', productId: p.id, productName: p.name, quantity: 1, serialNumbers: ['RP-1'], usedSerialNumbers: [] } })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-'))
  const script = path.resolve('scripts/stock-repair.js')
  const run = (...a) => execFileSync('node', [script, ...a], { cwd: dir, env: process.env, encoding: 'utf8' })
  run()
  assert.equal(await qty(p.id, b.id), 2, 'dry run changes nothing')
  const out = run('--apply')
  assert.match(out, /RP-1/)
  assert.equal(await qty(p.id, b.id), 1)
  assert.equal((await prisma.serialNumber.findFirst({ where: { serialNumber: 'RP-1', productId: p.id } })).status, 'DEALER_HISTORICAL')
  const log = fs.readdirSync(dir).find(f => f.startsWith('stock-repair-log-'))
  run('--rollback', path.join(dir, log))
  assert.equal(await qty(p.id, b.id), 2)
  assert.equal((await prisma.serialNumber.findFirst({ where: { serialNumber: 'RP-1', productId: p.id } })).status, 'AVAILABLE')
  run('--apply') // leave it repaired
})

test('fix-sold-stock script: free-text sale and over-billed dealer leave stock; rollback restores', async () => {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
  const b = await prisma.branch.create({ data: { name: 'Sold Branch', code: 'SB' } })
  const admin = await prisma.user.create({ data: { name: 'adminSB', email: 'adminSB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'Orion C&G RIC 75', sku: sku(), hasSerialNumbers: true }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 3, purchasePrice: 50000, serialNumbers: ['OR75-111', 'OR75-222', 'OR75-333'] }, admin)
  // 1) sold as a typed (free-text) line with the serial in the description → stock untouched (old data)
  // the app now refuses a typed line with a product's name …
  await expectReject(invoices.createInvoice({ branchId: b.id, customerName: 'Walk-in', items: [{ productName: 'orion c&g ric 75', quantity: 1, sellingPrice: 60000 }] }, admin), /Select "Orion C&G RIC 75" from the product list/)
  assert.equal(await prisma.invoice.count({ where: { branchId: b.id } }), 0, 'nothing saved')
  // … but old data has such lines: insert one as older versions saved it
  const inv = await prisma.invoice.create({ data: { invoiceNumber: 'OLDT-' + sku(), branchId: b.id, customerName: 'Walk-in', subtotal: 60000, gstAmount: 0, totalAmount: 60000, createdBy: admin.id } })
  await prisma.stockOut.create({ data: { productName: 'orion c&g ric 75', description: 'Right ear, SN OR75-111', branchId: b.id, quantity: 1, sellingPrice: 60000, invoiceId: inv.id, createdBy: admin.id } })
  assert.equal(await qty(p.id, b.id), 3)
  // 2) dealer billed a unit he was never given (old versions had no balance check)
  const dl = await prisma.dealer.create({ data: { name: 'Over Dealer', branchId: b.id } })
  const dinv = await prisma.invoice.create({ data: { invoiceNumber: 'OLD-' + sku(), branchId: b.id, dealerId: dl.id, subtotal: 1, gstAmount: 0, totalAmount: 1, createdBy: admin.id } })
  await prisma.stockOut.create({ data: { productId: p.id, branchId: b.id, quantity: 1, sellingPrice: 1, invoiceId: dinv.id, description: 'OR75-222', createdBy: admin.id } })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sold-'))
  const script = path.resolve('scripts/fix-sold-stock.js')
  const run = (...a) => execFileSync('node', [script, ...a], { cwd: dir, env: process.env, encoding: 'utf8' })
  const dry = run()
  assert.match(dry, new RegExp(inv.invoiceNumber)); assert.match(dry, new RegExp(dinv.invoiceNumber))
  assert.equal(await qty(p.id, b.id), 3, 'dry run changes nothing')
  run('--apply')
  assert.equal(await qty(p.id, b.id), 1, 'both sold units left stock')
  const st = async (sn) => (await prisma.serialNumber.findFirst({ where: { productId: p.id, serialNumber: sn } })).status
  assert.equal(await st('OR75-111'), 'SOLD'); assert.equal(await st('OR75-222'), 'SOLD'); assert.equal(await st('OR75-333'), 'AVAILABLE')
  const line = await prisma.stockOut.findFirst({ where: { invoiceId: inv.id } })
  assert.equal(line.productId, p.id, 'typed line now linked to the product')
  // deleting the fixed invoice now returns the unit exactly once
  run('--apply')
  assert.equal(await qty(p.id, b.id), 1, 'second apply changes nothing')
  const log = fs.readdirSync(dir).filter(f => f.startsWith('fix-sold-stock-log-')).sort()[0]
  run('--rollback', path.join(dir, log))
  assert.equal(await qty(p.id, b.id), 3)
  assert.equal(await st('OR75-111'), 'AVAILABLE')
  assert.equal((await prisma.stockOut.findFirst({ where: { invoiceId: inv.id } })).productId, null)
})

test('repair: --sync-to-serials, --set, --skip and fix-sold --serial with paired serials', async () => {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
  const b = await prisma.branch.create({ data: { name: 'Sync Branch', code: 'SY' } })
  const admin = await prisma.user.create({ data: { name: 'adminSY', email: 'adminSY@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const mk = async (name, sns) => {
    const p = await products.createProduct({ name, sku: sku(), hasSerialNumbers: true }, admin)
    await stock.stockIn({ productId: p.id, branchId: b.id, quantity: sns.length, purchasePrice: 100, serialNumbers: sns }, admin)
    return p
  }
  const pa = await mk('Sync A', ['SA1 / SA1L', 'SA2 / SA2L'])
  const pb = await mk('Sync B', ['SB1'])
  const pc = await products.createProduct({ name: 'Sync Charger', sku: sku(), hasSerialNumbers: true }, admin)
  // old data: sold units still counted
  await prisma.productStock.update({ where: { productId_branchId: { productId: pa.id, branchId: b.id } }, data: { currentStock: 4 } })
  await prisma.productStock.update({ where: { productId_branchId: { productId: pb.id, branchId: b.id } }, data: { currentStock: 3 } })
  await prisma.productStock.update({ where: { productId_branchId: { productId: pc.id, branchId: b.id } }, data: { currentStock: 2 } })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'))
  const run = (file, ...a) => execFileSync('node', [path.resolve('scripts/' + file), ...a], { cwd: dir, env: process.env, encoding: 'utf8' })

  const dry = run('stock-repair.js', '--sync-to-serials')
  assert.match(dry, /SA1 \/ SA1L/)
  assert.equal(await qty(pa.id, b.id), 4, 'dry run')
  run('stock-repair.js', '--sync-to-serials', '--skip', pb.sku, '--set', `${pc.sku}=1`, '--apply')
  assert.equal(await qty(pa.id, b.id), 2, 'synced to available serials')
  assert.equal(await qty(pb.id, b.id), 3, 'skipped product untouched')
  assert.equal(await qty(pc.id, b.id), 1, 'hand-counted product set')

  // free-text bill of Sync A, serial told by hand (one half of the pair)
  const inv = await prisma.invoice.create({ data: { invoiceNumber: 'OLDS-' + sku(), branchId: b.id, customerName: 'C', subtotal: 150, gstAmount: 0, totalAmount: 150, createdBy: admin.id } })
  await prisma.stockOut.create({ data: { productName: 'Sync A', branchId: b.id, quantity: 1, sellingPrice: 150, invoiceId: inv.id, createdBy: admin.id } })
  assert.match(run('fix-sold-stock.js'), /--serial/)
  run('fix-sold-stock.js', '--serial', `${inv.invoiceNumber}=SA2L`, '--apply')
  assert.equal(await qty(pa.id, b.id), 1)
  assert.equal((await prisma.serialNumber.findFirst({ where: { productId: pa.id, serialNumber: 'SA2 / SA2L' } })).status, 'SOLD')
  assert.equal((await prisma.serialNumber.findFirst({ where: { productId: pa.id, serialNumber: 'SA1 / SA1L' } })).status, 'AVAILABLE')
})

test('bulk stock upload: serial count must match, existing serial rejected, stock and serials stay in step', async () => {
  const XLSX = await import('xlsx')
  const bulk = await import('../src/modules/bulk-upload/bulk.service.js')
  const b = await prisma.branch.create({ data: { name: 'Bulk Branch', code: 'BB' } })
  const admin = await prisma.user.create({ data: { name: 'adminBB', email: 'adminBB@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'Bulk Serial', sku: sku(), hasSerialNumbers: true }, admin)
  const book = (rows) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'S'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) }
  const row = (q, sns) => ({ sku: p.sku, branchName: 'Bulk Branch', quantity: q, purchasePrice: 100, serialNumbers: sns })
  let r = await bulk.bulkUploadStockIn(book([row(2, 'BK-1,BK-2')]), admin)
  assert.equal(r.success, 1)
  assert.equal(await qty(p.id, b.id), 2)
  // re-uploading the same sheet used to add stock again while skipping the serials
  r = await bulk.bulkUploadStockIn(book([row(2, 'BK-1,BK-2'), row(3, 'BK-7'), row(1, 'BK-8')]), admin)
  assert.equal(r.success, 1); assert.equal(r.failed, 2)
  assert.match(r.errors[0].error, /already in the system/)
  assert.equal(await qty(p.id, b.id), 3)
  assert.equal(await prisma.serialNumber.count({ where: { productId: p.id, status: 'AVAILABLE' } }), 3, 'stock = serials')
})

test('one month of mixed use: every count still matches the serials on the shelf', async () => {
  const XLSX = await import('xlsx')
  const bulk = await import('../src/modules/bulk-upload/bulk.service.js')
  const serialSvc = await import('../src/modules/serial-numbers/serial.service.js')
  const b1 = await prisma.branch.create({ data: { name: 'Month Main', code: 'MM' } })
  const b2 = await prisma.branch.create({ data: { name: 'Month Two', code: 'M2' } })
  const admin = await prisma.user.create({ data: { name: 'adminMM', email: 'adminMM@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b1.id }, include: { permissions: true } })
  const P = await products.createProduct({ name: 'Month Aid', sku: sku(), hasSerialNumbers: true }, admin)
  const Q = await products.createProduct({ name: 'Month Battery', sku: sku(), hasSerialNumbers: false }, admin)
  const serials = Array.from({ length: 10 }, (_, i) => `MM-${i + 1}`)
  await stock.stockIn({ productId: P.id, branchId: b1.id, quantity: 10, purchasePrice: 20000, mrp: 40000, serialNumbers: serials }, admin)
  await stock.stockIn({ productId: Q.id, branchId: b1.id, quantity: 20, purchasePrice: 50, mrp: 100 }, admin)
  const sn = async (x) => (await prisma.serialNumber.findFirst({ where: { productId: P.id, serialNumber: x } })).id
  const sell = (serial, extra = {}) => sn(serial).then(id => invoices.createInvoice({ branchId: b1.id, customerName: 'Pt', ...extra,
    items: [{ productId: P.id, quantity: 1, sellingPrice: 30000, serialNumberIds: [id] }, { productId: Q.id, quantity: 2, sellingPrice: 80 }] }, admin))

  const inv1 = await sell('MM-1')
  const inv2 = await sell('MM-2', { customerGST: '06ABCDE1234F1Z5' })
  await sell('MM-3')
  // edit: wrong serial picked on invoice 1 → corrected to MM-4
  await invoices.updateInvoice(inv1.id, { customerName: 'Pt', items: [
    { productId: P.id, quantity: 1, sellingPrice: 30000, serialNumberIds: [await sn('MM-4')] }, { productId: Q.id, quantity: 2, sellingPrice: 80 }] }, admin)
  await invoices.deleteInvoice(inv2.id, admin)                         // MM-2 and 2 batteries come back
  // dealer: give 2, dealer bills 1, returns 1
  const d = (await prisma.dealer.create({ data: { name: 'Month Dealer', branchId: b1.id } })).id
  await dealers.createDealerStockIn(d, { productId: P.id, branchId: b1.id, quantity: 2, costPrice: 20000, serialNumberIds: [await sn('MM-5'), await sn('MM-6')] }, admin.id)
  await invoices.createInvoice({ branchId: b1.id, customerName: 'Dealer Pt', dealerId: d,
    items: [{ productId: P.id, quantity: 1, sellingPrice: 32000, serialNumberIds: [await sn('MM-5')] }] }, admin)
  await dealers.createDealerSalesReturn(d, { productId: P.id, branchId: b1.id, quantity: 1, serialNumberIds: [await sn('MM-6')] }, admin.id, admin)
  await serialSvc.markSerialDamaged(await sn('MM-7'), admin)
  await stock.transferStock({ fromBranchId: b1.id, toBranchId: b2.id, items: [{ productId: P.id, quantity: 1, serialNumberIds: [await sn('MM-8')] }] }, ctx.superAdmin)
  // bulk upload: new serials go in; re-uploading an existing one is refused
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
    { sku: P.sku, branchName: 'Month Main', quantity: 2, purchasePrice: 20000, serialNumbers: 'MM-11,MM-12' },
    { sku: P.sku, branchName: 'Month Main', quantity: 1, purchasePrice: 20000, serialNumbers: 'MM-3' }]), 'S')
  const r = await bulk.bulkUploadStockIn(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), admin)
  assert.equal(r.success, 1); assert.equal(r.failed, 1)
  // typing the product name instead of picking it is refused
  await expectReject(invoices.createInvoice({ branchId: b1.id, customerName: 'X', items: [{ productName: 'month aid', quantity: 1, sellingPrice: 1 }] }, admin), /from the product list/)

  const avail = async (b) => prisma.serialNumber.count({ where: { productId: P.id, branchId: b, status: 'AVAILABLE' } })
  // 10 in − sold(MM-4, MM-3) − dealer sold(MM-5) − damaged(MM-7) − moved(MM-8) + bulk 2 = 7
  assert.equal(await qty(P.id, b1.id), 7)
  assert.equal(await avail(b1.id), 7, 'branch 1 stock = serials on its shelf')
  assert.equal(await qty(P.id, b2.id), 1)
  assert.equal(await avail(b2.id), 1, 'branch 2 stock = serials on its shelf')
  assert.equal(await qty(Q.id, b1.id), 20 - 2 * 2, 'two live invoices × 2 batteries')
  const st = (x) => prisma.serialNumber.findFirst({ where: { productId: P.id, serialNumber: x } }).then(v => v.status)
  assert.deepEqual(await Promise.all(['MM-1', 'MM-2', 'MM-3', 'MM-4', 'MM-5', 'MM-6', 'MM-7'].map(st)),
    ['AVAILABLE', 'AVAILABLE', 'SOLD', 'SOLD', 'SOLD', 'AVAILABLE', 'DAMAGED'])
  // money: dashboard sales and profit agree with the invoices that are left
  const dash = await reports.getDashboardStats(admin, b1.id)
  assert.equal(dash.monthSales.count, 3)
  assert.equal(dash.monthProfit, dash.monthSales.amount - dash.monthTotalExpense, 'month revenue − month expenses')
  assert.equal(dash.profitCostMissing.month, 0)
  const rep = await stock.getCurrentStock(admin, { branchId: b1.id })
  assert.equal(rep.find(x => x.productId === P.id).currentStock, 7, 'Stock page shows the same number')
})

test('one hearing aid cannot be stocked under two product names', async () => {
  const a = await products.createProduct({ name: 'Naida L30-PR X', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  const k = await products.createProduct({ name: 'Kit Naida L30 PR X', sku: sku(), hasSerialNumbers: true }, ctx.adminA)
  await stock.stockIn({ productId: a.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 1, serialNumbers: ['ZZ30K3C / ZZ30K3A'] }, ctx.adminA)
  for (const sn of ['zz30k3a/zz30k3c', 'ZZ30K3C', 'ZZ30K3A / ZZ30K99'])
    await expectReject(stock.stockIn({ productId: k.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 1, serialNumbers: [sn] }, ctx.adminA), /already in the system: ZZ30K3C \/ ZZ30K3A \(Naida L30-PR X\)/)
  assert.equal(await qty(k.id, ctx.branchA.id), 0)
  await stock.stockIn({ productId: k.id, branchId: ctx.branchA.id, quantity: 1, purchasePrice: 1, serialNumbers: ['ZZ30K77 / ZZ30K78'] }, ctx.adminA)
  assert.equal(await qty(k.id, ctx.branchA.id), 1)
})

// ── Final invariant — no negative stock anywhere ─────────────────────────────
test('invariant: no ProductStock row is negative', async () => {
  assert.equal(await prisma.productStock.count({ where: { currentStock: { lt: 0 } } }), 0)
})

test('invoice type and status: draft moves nothing, due moves stock but not revenue, paid counts', async () => {
  const b = await prisma.branch.create({ data: { name: 'Status Branch', code: 'ST' } })
  const admin = await prisma.user.create({ data: { name: 'adminST', email: 'adminST@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const staff = await prisma.user.create({ data: { name: 'staffST', email: 'staffST@t.local', password: 'x', role: 'STAFF', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'StatusAid', sku: sku(), hasSerialNumbers: true }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 3, purchasePrice: 1000, mrp: 3000, serialNumbers: ['ST-1', 'ST-2', 'ST-3'] }, admin)
  const sn = async (s) => prisma.serialNumber.findFirst({ where: { serialNumber: s, productId: p.id } })

  // existing behaviour unchanged: default = Tax Invoice, Paid
  const paid = await invoices.createInvoice({ branchId: b.id, customerName: 'P', items: [{ productId: p.id, quantity: 1, sellingPrice: 2000, gstRate: 5, serialNumberIds: [(await sn('ST-1')).id] }] }, admin)
  assert.equal(paid.invoiceType, 'TAX_INVOICE'); assert.equal(paid.status, 'PAID')
  assert.equal(paid.gstAmount, 100)

  // DRAFT: no stock, no serial, no real number
  const s2 = await sn('ST-2')
  const draft = await invoices.createInvoice({ branchId: b.id, customerName: 'D', status: 'DRAFT', invoiceType: 'BILL_OF_SUPPLY',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 2500, gstRate: 18, serialNumberIds: [s2.id] }] }, admin)
  assert.equal(draft.status, 'DRAFT'); assert.match(draft.invoiceNumber, /^DRAFT-/)
  assert.equal(draft.gstAmount, 0, 'bill of supply charges no GST'); assert.equal(draft.totalAmount, 2500)
  assert.equal(draft.stockOuts.length, 1, 'draft shows its saved lines')
  assert.deepEqual(draft.stockOuts[0].serialNumbers.map(x => x.serialNumber), ['ST-2'])
  assert.equal(await qty(p.id, b.id), 2, 'draft took no stock')
  assert.equal((await sn('ST-2')).status, 'AVAILABLE')
  assert.equal(await prisma.stockOut.count({ where: { invoiceId: draft.id } }), 0)
  const list = await invoices.getAllInvoices(admin, { branchId: b.id, status: 'DRAFT' })
  assert.deepEqual(list.invoices.map(i => i.id), [draft.id])

  // edit the draft (still a draft) → nothing moves
  const edited = await invoices.updateInvoice(draft.id, { customerName: 'D2', invoiceNumber: draft.invoiceNumber,
    items: [{ productId: p.id, quantity: 1, sellingPrice: 2600, serialNumberIds: [s2.id] }] }, admin)
  assert.equal(edited.customerName, 'D2'); assert.equal(edited.totalAmount, 2600); assert.equal(edited.status, 'DRAFT')
  assert.equal(await qty(p.id, b.id), 2)

  let dash = await reports.getDashboardStats(admin, b.id)
  assert.equal(dash.totalRevenue, paid.totalAmount, 'draft is not revenue')

  // finalise the draft as DUE → stock out now, a real number, still no revenue
  const due = await invoices.setInvoiceStatus(draft.id, 'DUE', staff)
  assert.equal(due.status, 'DUE'); assert.doesNotMatch(due.invoiceNumber, /^DRAFT-/)
  assert.equal(due.invoiceType, 'BILL_OF_SUPPLY'); assert.equal(due.gstAmount, 0)
  assert.equal(await qty(p.id, b.id), 1, 'due invoice takes the stock')
  assert.equal((await sn('ST-2')).status, 'SOLD')
  dash = await reports.getDashboardStats(admin, b.id)
  assert.equal(dash.totalRevenue, paid.totalAmount, 'due is not revenue yet')
  assert.equal(dash.monthProfit, paid.totalAmount, 'no expenses here; due/draft invoices are not revenue')
  let sales = await reports.getSalesReport(admin, { branchId: b.id })
  assert.equal(sales.summary.totalRevenue, paid.totalAmount)
  const now = new Date(Date.now() + 5.5 * 3600e3)
  const g1 = await reports.getGSTReport(admin, { branchId: b.id, month: now.getUTCMonth() + 1, year: now.getUTCFullYear(), type: 'gstr1' })
  assert.ok(g1.some(x => x.invoiceNumber === due.invoiceNumber), 'GST report lists issued due invoices')

  // a saved invoice never goes back to draft; staff cannot undo a payment
  await expectReject(invoices.setInvoiceStatus(due.id, 'DRAFT', admin), /cannot go back to draft/)
  await expectReject(invoices.updateInvoice(due.id, { status: 'DRAFT', items: [] }, admin), /cannot go back to draft/)

  // mark paid → counts now
  const nowPaid = await invoices.setInvoiceStatus(due.id, 'PAID', staff)
  assert.equal(nowPaid.status, 'PAID'); assert.ok(nowPaid.paidAt)
  assert.equal(await qty(p.id, b.id), 1, 'marking paid does not move stock')
  dash = await reports.getDashboardStats(admin, b.id)
  assert.equal(dash.totalRevenue, paid.totalAmount + 2600)
  sales = await reports.getSalesReport(admin, { branchId: b.id })
  assert.equal(sales.summary.totalRevenue, paid.totalAmount + 2600)
  await expectReject(invoices.setInvoiceStatus(due.id, 'DUE', staff), /Only an admin/)
  assert.equal((await invoices.setInvoiceStatus(due.id, 'DUE', admin)).status, 'DUE')

  // edit a DUE invoice: stock unchanged, status kept unless sent
  const ed = await invoices.updateInvoice(due.id, { customerName: 'D3', items: [{ productId: p.id, quantity: 1, sellingPrice: 2600, serialNumberIds: [s2.id] }] }, admin)
  assert.equal(ed.status, 'DUE'); assert.equal(ed.invoiceType, 'BILL_OF_SUPPLY'); assert.equal(await qty(p.id, b.id), 1)

  // deleting a draft touches no stock
  const d2 = await invoices.createInvoice({ branchId: b.id, customerName: 'X', status: 'DRAFT', items: [{ productId: p.id, quantity: 1, sellingPrice: 1, serialNumberIds: [(await sn('ST-3')).id] }] }, admin)
  await invoices.deleteInvoice(d2.id, admin)
  assert.equal(await qty(p.id, b.id), 1); assert.equal((await sn('ST-3')).status, 'AVAILABLE')
  await expectReject(invoices.createInvoice({ branchId: b.id, customerName: 'X', status: 'MAYBE', items: [] }, admin), /Paid, Due or Draft/)
})

test('dealer due invoice: dealer stock goes, dealer revenue waits for payment', async () => {
  const b = await prisma.branch.create({ data: { name: 'Dealer Due Branch', code: 'DD' } })
  const admin = await prisma.user.create({ data: { name: 'adminDD', email: 'adminDD@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'DealerDueAid', sku: sku(), hasSerialNumbers: true }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 1000, mrp: 3000, serialNumbers: ['DD-1', 'DD-2'] }, admin)
  const d = (await prisma.dealer.create({ data: { name: 'Due Dealer', branchId: b.id } })).id
  const s1 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'DD-1', productId: p.id } })
  await dealers.createDealerStockIn(d, { productId: p.id, branchId: b.id, quantity: 1, costPrice: 1000, serialNumberIds: [s1.id] }, admin.id)
  const inHand = async () => (await dealers.getDealerAssignedProducts(d)).products.find(x => x.productId === p.id)?.quantity ?? 0

  const draft = await invoices.createInvoice({ branchId: b.id, customerName: 'Pt', dealerId: d, status: 'DRAFT',
    items: [{ productId: p.id, quantity: 1, sellingPrice: 2000, serialNumberIds: [s1.id] }] }, admin)
  assert.equal(await inHand(), 1, 'draft leaves the unit with the dealer')
  assert.deepEqual(draft.dealerSerials.map(x => x.serialNumber), ['DD-1'])

  const due = await invoices.setInvoiceStatus(draft.id, 'DUE', admin)
  assert.equal(await inHand(), 0, 'due: unit is sold from the dealer')
  assert.equal(await qty(p.id, b.id), 1, 'branch stock not touched twice')
  let st = await dealers.getDealerSalesStats(d)
  assert.equal(st.totalRevenueThisMonth, 0)
  let sum = await dealers.getDealerStockSummary(d)
  assert.equal(sum.summary.find(x => x.product?.id === p.id).totalSoldQty, 1, 'quantity sold still counts')
  assert.equal(sum.monthlySaleAmount, 0)

  await invoices.setInvoiceStatus(due.id, 'PAID', admin)
  st = await dealers.getDealerSalesStats(d)
  assert.equal(st.totalRevenueThisMonth, 2000)
  sum = await dealers.getDealerStockSummary(d)
  assert.equal(sum.monthlySaleAmount, 2000)
})

test('sales page list (paidOnly) hides due invoice lines; stock history keeps them', async () => {
  const b = await prisma.branch.create({ data: { name: 'Sales List Branch', code: 'SL' } })
  const admin = await prisma.user.create({ data: { name: 'adminSL', email: 'adminSL@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'SL Item', sku: sku(), hasSerialNumbers: false }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 2, purchasePrice: 10 }, admin)
  const due = await invoices.createInvoice({ branchId: b.id, customerName: 'D', status: 'DUE', items: [{ productId: p.id, quantity: 1, sellingPrice: 50 }] }, admin)
  assert.equal((await stock.getStockHistory(admin, { type: 'out', branchId: b.id })).items.length, 1)
  assert.equal((await stock.getStockHistory(admin, { type: 'out', branchId: b.id, paidOnly: 'true' })).items.length, 0)
  await invoices.setInvoiceStatus(due.id, 'PAID', admin)
  assert.equal((await stock.getStockHistory(admin, { type: 'out', branchId: b.id, paidOnly: 'true' })).items.length, 1)
})

test('stock history search by serial or model; dealers overview shows total due and paid-only revenue', async () => {
  const b = await prisma.branch.create({ data: { name: 'Search Branch', code: 'SR' } })
  const admin = await prisma.user.create({ data: { name: 'adminSR', email: 'adminSR@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'Naida Search R', sku: sku(), hasSerialNumbers: true }, admin)
  const q = await products.createProduct({ name: 'Other Thing', sku: sku(), hasSerialNumbers: false }, admin)
  await stock.stockIn({ productId: p.id, branchId: b.id, quantity: 3, purchasePrice: 100, mrp: 300, serialNumbers: ['SRCH-AAA1', 'SRCH-BBB2 / SRCH-BBB3', 'SRCH-CCC4'] }, admin)
  await stock.stockIn({ productId: q.id, branchId: b.id, quantity: 5, purchasePrice: 10 }, admin)
  const ids = async (type, search) => (await stock.getStockHistory(admin, { type, branchId: b.id, search })).items.map(i => i.productId)

  assert.deepEqual(await ids('in', 'srch-bbb3'), [p.id], 'half of a pair finds the purchase')
  assert.deepEqual(await ids('in', 'naida'), [p.id], 'model name')
  assert.equal((await ids('in', '')).length, 2, 'empty search = everything')
  assert.deepEqual(await ids('in', 'NO-SUCH-SERIAL'), [])

  // a serial given to a dealer leaves the purchase record, yet still finds it
  const d = (await prisma.dealer.create({ data: { name: 'Search Dealer', branchId: b.id } })).id
  const s1 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'SRCH-AAA1' } })
  await dealers.createDealerStockIn(d, { productId: p.id, branchId: b.id, quantity: 1, costPrice: 100, serialNumberIds: [s1.id] }, admin.id)
  assert.deepEqual(await ids('in', 'SRCH-AAA1'), [p.id])

  // stock out: branch serial, dealer serial, model
  const s3 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'SRCH-CCC4' } })
  await invoices.createInvoice({ branchId: b.id, customerName: 'A', items: [
    { productId: p.id, quantity: 1, sellingPrice: 500, serialNumberIds: [s3.id] },
    { productId: q.id, quantity: 1, sellingPrice: 20 },
  ] }, admin)
  await invoices.createInvoice({ branchId: b.id, customerName: 'B', dealerId: d, status: 'DUE', items: [{ productId: p.id, quantity: 1, sellingPrice: 700, gstRate: 0, serialNumberIds: [s1.id] }] }, admin)
  assert.deepEqual(await ids('out', 'ccc4'), [p.id], 'only the line of that serial')
  assert.deepEqual(await ids('out', 'SRCH-AAA1'), [p.id], 'dealer invoice serial')
  assert.deepEqual(await ids('out', 'other thing'), [q.id])

  // dealers overview: due counted in Total Due, not in revenue
  let ov = await dealers.getDealersOverviewStats(b.id)
  assert.equal(ov.totalDueAmount, 700)
  assert.equal(ov.dueInvoiceCount, 1)
  assert.equal(ov.totalWholesaleRevenue, 0)
  const dueList = await dealers.getDealerMainInvoices(d, { status: 'DUE' })
  assert.equal(dueList.invoices.length, 1)
  // a brand-new dealer's due adds to the same total
  const d2 = (await prisma.dealer.create({ data: { name: 'New Dealer', branchId: b.id } })).id
  const s2 = await prisma.serialNumber.findFirst({ where: { serialNumber: 'SRCH-BBB2 / SRCH-BBB3' } })
  await dealers.createDealerStockIn(d2, { productId: p.id, branchId: b.id, quantity: 1, costPrice: 100, serialNumberIds: [s2.id] }, admin.id)
  const inv2 = await invoices.createInvoice({ branchId: b.id, customerName: 'C', dealerId: d2, status: 'DUE', items: [{ productId: p.id, quantity: 1, sellingPrice: 900, gstRate: 0, serialNumberIds: [s2.id] }] }, admin)
  ov = await dealers.getDealersOverviewStats(b.id)
  assert.equal(ov.totalDueAmount, 1600)
  await invoices.setInvoiceStatus(inv2.id, 'PAID', admin)
  ov = await dealers.getDealersOverviewStats(b.id)
  assert.equal(ov.totalDueAmount, 700)
  assert.equal(ov.totalWholesaleRevenue, 900)
})

test('leads: create, duplicate mobile, drag move, notes, branch isolation, import', async () => {
  const a = ctx.adminA, s = ctx.staffA, b = ctx.adminB
  const l1 = await leads.createLead({ name: 'Ramesh', mobile: '+91 98765-43210', source: 'Walk-in', interest: 'Hearing Aid' }, s)
  assert.equal(l1.mobile, '9876543210')
  assert.equal(l1.stage, 'NEW')
  assert.equal(l1.branchId, ctx.branchA.id)
  await expectReject(leads.createLead({ name: 'Again', mobile: '09876543210' }, a), /already a lead/)
  await expectReject(leads.createLead({ name: 'X', mobile: '123' }, a), /valid mobile/)
  // same number in another branch is allowed
  const lb = await leads.createLead({ name: 'Other', mobile: '9876543210' }, b)
  assert.equal(lb.branchId, ctx.branchB.id)

  const l2 = await leads.createLead({ name: 'Sita', mobile: '9000000002', followUpDate: '2026-01-10' }, a)
  let board = await leads.getBoard({}, s)
  const col = (st) => board.columns.find(c => c.stage === st)
  assert.deepEqual(col('NEW').leads.map(l => l.name), ['Sita', 'Ramesh'], 'newest on top')
  assert.equal(col('NEW').count, 2, 'branch B lead not visible')

  // drag Ramesh above Sita, then into Trial, then Converted
  await leads.moveLead(l1.id, { stage: 'NEW', afterId: l2.id }, s)
  board = await leads.getBoard({}, s)
  assert.deepEqual(col('NEW').leads.map(l => l.name), ['Ramesh', 'Sita'])
  await leads.moveLead(l1.id, { stage: 'TRIAL' }, s)
  const conv = await leads.moveLead(l1.id, { stage: 'CONVERTED' }, s)
  assert.ok(conv.convertedAt)
  await expectReject(leads.moveLead(l1.id, { stage: 'WRONG' }, s), /Invalid stage/)
  await expectReject(leads.moveLead(l1.id, { stage: 'NEW' }, b), /access/)

  await leads.addNote(l2.id, { message: 'Called, will visit Monday', type: 'CALL', followUpDate: '2026-02-01' }, s)
  const full = await leads.getLeadById(l2.id, s)
  assert.equal(full.activities[0].type, 'CALL')
  assert.equal(full.followUpDate.toISOString().slice(0, 10), '2026-02-01')
  const hist = (await leads.getLeadById(l1.id, a)).activities.filter(x => x.type === 'STAGE_CHANGE').map(x => x.toStage)
  assert.deepEqual(hist, ['CONVERTED', 'TRIAL'])

  const st = await leads.getStats({}, a)
  assert.equal(st.total, 2)
  assert.equal(st.stageCounts.CONVERTED, 1)
  assert.equal(st.convertedThisMonth, 1)
  assert.equal(st.overdue, 1, 'Sita follow-up date is in the past')

  const list = await leads.getLeads({ search: '43210' }, a)
  assert.deepEqual(list.leads.map(l => l.name), ['Ramesh'])

  // import: dry run first saves nothing
  const rows = [
    { __row: 2, name: 'Imp One', mobile: '91 9111111111', stage: 'Follow up', assignedTo: 'staffA', age: '64' },
    { __row: 3, name: 'Imp Two', mobile: '9111111111' },
    { __row: 4, name: '', mobile: '9222222222' },
    { __row: 5, name: 'Old', mobile: '9876543210' },
    { __row: 6, name: 'Bad', mobile: '12' },
    { __row: 7, name: 'Imp Three', mobile: '9333333333', stage: 'Won' },
  ]
  const dry = await leads.importLeads({ rows, dryRun: true }, s)
  assert.equal(dry.willImport, 2)
  assert.deepEqual(dry.skipped.map(x => x.row), [3, 4, 5, 6])
  assert.equal((await leads.getStats({}, a)).total, 2, 'dry run saved nothing')
  const done = await leads.importLeads({ rows }, s)
  assert.equal(done.created, 2)
  const imp = (await leads.getLeads({ search: 'Imp' }, a)).leads
  const one = imp.find(l => l.name === 'Imp One')
  assert.equal(one.stage, 'FOLLOW_UP')
  assert.equal(one.age, 64)
  assert.equal(one.assignedTo?.id, s.id)
  assert.ok(imp.find(l => l.name === 'Imp Three').convertedAt)

  // delete: staff no, admin of the branch yes; activities go with it
  await expectReject(leads.deleteLead(l2.id, s), /permission to delete leads/)
  await expectReject(leads.deleteLead(l2.id, b), /access/)
  await leads.deleteLead(l2.id, a)
  assert.equal(await prisma.leadActivity.count({ where: { leadId: l2.id } }), 0)
  assert.equal((await leads.getStats({}, ctx.superAdmin)).total, 4, 'super admin sees all branches')
})

test('lead stages: add, rename, colour, reorder, won type, delete moves leads', async () => {
  const a = ctx.adminA, s = ctx.staffA
  let list = await leads.listStages()
  assert.deepEqual(list.map(x => x.key), ['NEW', 'CONTACTED', 'FOLLOW_UP', 'TEST_BOOKED', 'TRIAL', 'CONVERTED', 'LOST'])
  await expectReject(leads.createStage({ name: 'Hack' }, s), /Only admins/)
  await expectReject(leads.createStage({ name: 'new' }, a), /already exists/)
  await expectReject(leads.createStage({ name: 'X', color: 'red' }, a), /colour/)

  const vip = await leads.createStage({ name: 'Home Visit', color: '#14B8A6' }, a)
  assert.equal(vip.key, 'HOME_VISIT')
  assert.equal(vip.color, '#14b8a6')
  const paid = await leads.createStage({ name: 'Paid Advance', type: 'WON' }, a)
  list = await leads.listStages()
  assert.deepEqual(list.slice(-2).map(x => x.name), ['Home Visit', 'Paid Advance'])

  // reorder: Home Visit to the front
  const ids = list.map(x => x.id)
  const order = [vip.id, ...ids.filter(i => i !== vip.id)]
  list = await leads.reorderStages({ ids: order }, a)
  assert.equal(list[0].key, 'HOME_VISIT')
  await expectReject(leads.reorderStages({ ids: order.slice(1) }, a), /refresh/)
  const board = await leads.getBoard({}, a)
  assert.equal(board.columns[0].stage, 'HOME_VISIT')

  // rename keeps leads, new leads default to the first column
  const l = await leads.createLead({ name: 'Stage Test', mobile: '9555500001' }, a)
  assert.equal(l.stage, 'HOME_VISIT')
  await leads.updateStage(vip.id, { name: 'Ghar Visit', color: '#0d9488' }, a)
  assert.equal((await leads.getLeadById(l.id, a)).stage, 'HOME_VISIT')
  assert.equal((await leads.listStages())[0].name, 'Ghar Visit')

  // a WON-type custom stage counts as converted
  const before = (await leads.getStats({}, a)).convertedThisMonth
  const moved = await leads.moveLead(l.id, { stage: 'Paid Advance' }, a)
  assert.equal(moved.stage, paid.key)
  assert.ok(moved.convertedAt)
  assert.equal((await leads.getStats({}, a)).convertedThisMonth, before + 1)

  // deleting a stage with leads needs a target; leads move, history logged
  await expectReject(leads.deleteStage(paid.id, {}, a), /Choose a stage/)
  const res = await leads.deleteStage(paid.id, { moveTo: 'CONTACTED' }, a)
  assert.equal(res.moved, 1)
  const after = await leads.getLeadById(l.id, a)
  assert.equal(after.stage, 'CONTACTED')
  assert.equal(after.convertedAt, null)
  assert.match(after.activities[0].message, /deleted/)
  await leads.deleteStage(vip.id, {}, a) // empty stage: no target needed
  assert.equal((await leads.listStages()).length, 7)
  // import understands stage names
  const imp = await leads.importLeads({ rows: [{ name: 'Imp S', mobile: '9555500002', stage: 'test booked' }] }, a)
  assert.equal(imp.created, 1)
  assert.equal((await leads.getLeads({ search: 'Imp S' }, a)).leads[0].stage, 'TEST_BOOKED')
})

test('delivery challans: numbering, totals, edit, status, overdue, search, branch isolation, stock untouched', async () => {
  const b1 = await prisma.branch.create({ data: { name: 'DC Delhi', code: 'DCD' } })
  const b2 = await prisma.branch.create({ data: { name: 'DC Lucknow', code: 'DCL' } })
  const admin = await prisma.user.create({ data: { name: 'adminDC', email: 'adminDC@t.local', password: 'x', role: 'SUPER_ADMIN' }, include: { permissions: true } })
  const staff1 = await prisma.user.create({ data: { name: 'staffDC1', email: 'staffDC1@t.local', password: 'x', role: 'STAFF', branchId: b1.id }, include: { permissions: true } })
  const staff2 = await prisma.user.create({ data: { name: 'staffDC2', email: 'staffDC2@t.local', password: 'x', role: 'STAFF', branchId: b2.id }, include: { permissions: true } })
  const p = await products.createProduct({ name: 'DC Moxi', sku: sku(), hasSerialNumbers: false, hsnCode: '9021' }, admin)
  await stock.stockIn({ productId: p.id, branchId: b1.id, quantity: 3, purchasePrice: 100, mrp: 300 }, admin)
  const stockBefore = await prisma.productStock.findFirst({ where: { productId: p.id, branchId: b1.id } })

  const first = await challans.getNextNumber()
  assert.match(first, /^DC-\d{5}$/)
  const base = {
    date: '2026-12-10', type: 'Hearing Aid & Repair', status: 'IN_TRANSIT',
    consigneeName: 'Sonova Hearing India', consigneeAddress: 'Kurla West, Mumbai', consigneeMobile: '8802666786', consigneeState: 'Maharashtra', consigneeGstin: '27abcde1234f1z5',
    transporter: 'Nawaz International Courier', trackingNumber: 'NIC88421', expectedReturnDate: '2026-12-20', placeOfSupplyCode: '27',
    items: [
      { productId: p.id, productName: 'DC Moxi', serialNumbers: 'SN 2349X81', hsnCode: '9021', quantity: 1, unitPrice: 30000, discount: 0 },
      { productName: 'Naida L-70 UP (patient)', serialNumbers: 'SN 1873K22', hsnCode: '9021', quantity: 2, unitPrice: 60000, discount: 1000 },
      { productName: '   ', quantity: 1, unitPrice: 5 }, // blank row is ignored
    ],
  }
  const c1 = await challans.createChallan({ ...base, branchId: b1.id }, staff1)
  assert.equal(c1.challanNumber, first, 'blank number gets the next DC number')
  assert.equal(c1.branchId, b1.id)
  assert.equal(c1.items.length, 2)
  assert.equal(c1.totalQty, 3)
  assert.equal(c1.totalDiscount, 1000)
  assert.equal(c1.totalValue, 30000 + 120000 - 1000)
  assert.equal(c1.items[1].amount, 119000)
  assert.equal(c1.consigneeGstin, '27ABCDE1234F1Z5')
  assert.equal(c1.shipName, 'Sonova Hearing India', 'same as consignee copies the party')
  assert.equal(c1.date.toISOString(), '2026-12-10T00:00:00.000Z')
  assert.equal(c1.overdue, true, 'return date passed while still out')

  // staff cannot send a challan from another branch
  const c2 = await challans.createChallan({ ...base, branchId: b1.id, consigneeName: 'Limra – Lucknow Branch', type: 'Stock Transfer', status: 'DRAFT', expectedReturnDate: '' }, staff2)
  assert.equal(c2.branchId, b2.id)
  assert.equal(c2.overdue, false)
  const n1 = Number(c1.challanNumber.slice(3)), n2 = Number(c2.challanNumber.slice(3))
  assert.equal(n2, n1 + 1, 'one number series for all branches')
  await expectReject(challans.getChallanById(c2.id, staff1), /not found/)
  await expectReject(challans.updateChallan(c2.id, { ...base }, staff1), /not found/)

  // manual number, duplicates refused
  const c3 = await challans.createChallan({ ...base, branchId: b1.id, challanNumber: 'inv-00033', expectedReturnDate: '2099-01-01' }, admin)
  assert.equal(c3.challanNumber, 'INV-00033')
  await expectReject(challans.createChallan({ ...base, branchId: b1.id, challanNumber: 'INV-00033' }, admin), /already used/)
  await expectReject(challans.updateChallan(c3.id, { ...base, challanNumber: c1.challanNumber }, admin), /already used/)

  // validation
  await expectReject(challans.createChallan({ ...base, consigneeName: ' ' }, staff1), /Consignee/)
  await expectReject(challans.createChallan({ ...base, items: [] }, staff1), /at least one item/)
  await expectReject(challans.createChallan({ ...base, items: [{ productName: 'X', quantity: 0, unitPrice: 1 }] }, staff1), /quantity/)
  await expectReject(challans.createChallan({ ...base, items: [{ productName: 'X', quantity: 1, unitPrice: 10, discount: 20 }] }, staff1), /discount/)
  await expectReject(challans.createChallan({ ...base, expectedReturnDate: '2026-12-01' }, staff1), /before the challan date/)
  await expectReject(challans.createChallan({ ...base, status: 'LOST' }, staff1), /Invalid status/)

  // edit: items replaced, shipped-to separate, number kept
  const e1 = await challans.updateChallan(c1.id, {
    ...base, sameAsConsignee: false, shipName: 'Sonova Service Centre', shipAddress: 'Andheri', shipState: 'Maharashtra',
    items: [{ productName: 'DC Moxi', quantity: 1, unitPrice: 25000 }],
  }, staff1)
  assert.equal(e1.challanNumber, c1.challanNumber)
  assert.equal(e1.items.length, 1)
  assert.equal(e1.totalValue, 25000)
  assert.equal(e1.shipName, 'Sonova Service Centre')
  assert.equal(await prisma.deliveryChallanItem.count({ where: { challanId: c1.id } }), 1, 'old item rows removed')

  // status + list summary
  await challans.setStatus(c3.id, 'AT_SERVICE_CENTRE', staff1)
  await expectReject(challans.setStatus(c3.id, 'GONE', staff1), /Invalid status/)
  let list = await challans.getChallans({ branchId: b1.id }, admin)
  assert.equal(list.summary.total, 2)
  assert.equal(list.summary.outCount, 2)
  assert.equal(list.summary.overdue, 1)
  assert.equal(list.summary.outValue, 25000 + c3.totalValue)
  list = await challans.getChallans({ branchId: b1.id, status: 'OVERDUE' }, admin)
  assert.deepEqual(list.challans.map(c => c.id), [c1.id])
  await challans.setStatus(c1.id, 'RETURNED', staff1)
  list = await challans.getChallans({ branchId: b1.id }, admin)
  assert.equal(list.summary.overdue, 0, 'returned is never overdue')
  assert.equal(list.summary.closed, 1)
  assert.equal((await challans.getChallans({ search: 'nic88421' }, staff1)).challans.length, 2, 'search by tracking no.')
  assert.equal((await challans.getChallans({ search: '1873K22' }, staff1)).challans.length, 1, 'search by serial no.')
  assert.equal((await challans.getChallans({}, staff2)).challans.length, 1, 'staff see only their branch')
  assert.equal((await challans.getChallans({ from: '2026-12-11', to: '2026-12-31', branchId: b1.id }, admin)).challans.length, 0)

  // cancel keeps the row but drops it from the value
  await challans.setStatus(c3.id, 'CANCELLED', admin)
  list = await challans.getChallans({ branchId: b1.id }, admin)
  assert.equal(list.summary.cancelled, 1)
  assert.equal(list.summary.totalValue, 25000)

  // parties: past consignees + dealers + branches
  await prisma.dealer.create({ data: { name: 'DC Dealer', city: 'Agra', state: 'Uttar Pradesh', branchId: b1.id } })
  const parties = await challans.getParties({}, staff1)
  assert.ok(parties.some(x => x.name === 'Sonova Hearing India' && x.source === 'PAST' && x.gstin === '27ABCDE1234F1Z5'))
  assert.ok(parties.some(x => x.name === 'DC Dealer' && x.source === 'DEALER' && x.address === 'Agra'))
  assert.ok(parties.some(x => x.source === 'BRANCH' && x.name.includes('DC Lucknow')))
  const found = await challans.searchProducts({ search: 'DC Moxi' }, staff1)
  assert.equal(found[0].hsnCode, '9021')
  assert.equal(found[0].stock, 3)

  // delete: admins only; stock never moved
  await expectReject(challans.deleteChallan(c2.id, staff2), /permission to delete a challan/)
  await challans.deleteChallan(c2.id, admin)
  assert.equal(await prisma.deliveryChallanItem.count({ where: { challanId: c2.id } }), 0)
  const stockAfter = await prisma.productStock.findFirst({ where: { productId: p.id, branchId: b1.id } })
  assert.equal(stockAfter.currentStock, stockBefore.currentStock, 'challans never change stock')
})

test('page permissions: invoices, leads, challans — old staff keep access, saved rows decide, admins always', async () => {
  const run = (mw, user) => { let r; mw({ user }, { status: (s) => { r = s; return { json: () => {} } } }, () => { r = 'next' }); return r }
  const b = await prisma.branch.create({ data: { name: 'Perm Branch', code: 'PRM' } })
  const old = await prisma.user.create({ data: { name: 'oldStaff', email: 'oldStaff@t.local', password: 'x', role: 'STAFF', branchId: b.id }, include: { permissions: true } })
  // a staff user saved before these modules existed: same access as before
  assert.equal(run(pagePermission('INVOICES', 'view'), old), 'next')
  assert.equal(run(pagePermission('INVOICES', 'create'), old), 'next')
  assert.equal(run(pagePermission('INVOICES', 'edit'), old), 403, 'invoice edit stayed admin-only')
  assert.equal(run(pagePermission('INVOICES', 'delete'), old), 403)
  assert.equal(run(pagePermission('LEADS', 'edit'), old), 'next')
  assert.equal(run(pagePermission('LEADS', 'delete'), old), 403)
  assert.equal(run(pagePermission('DELIVERY_CHALLANS', 'create'), old), 'next')
  assert.equal(run(pagePermission('DELIVERY_CHALLANS', 'delete'), old), 403)
  // admins always
  const ba = await prisma.user.create({ data: { name: 'baPerm', email: 'baPerm@t.local', password: 'x', role: 'BRANCH_ADMIN', branchId: b.id }, include: { permissions: true } })
  for (const m of ['INVOICES', 'LEADS', 'DELIVERY_CHALLANS']) assert.equal(run(pagePermission(m, 'delete'), ba), 'next')
  // admin saves permissions through the users service: off rows block, on rows allow
  const usersSvc = await import('../src/modules/users/users.service.js')
  await usersSvc.updateUser(old.id, { permissions: [
    { module: 'INVOICES', canView: false, canCreate: false, canEdit: false, canDelete: false },
    { module: 'LEADS', canView: true, canCreate: true, canEdit: true, canDelete: true },
    { module: 'DELIVERY_CHALLANS', canView: true, canCreate: false, canEdit: false, canDelete: false },
  ] }, ba)
  const saved = await prisma.user.findUnique({ where: { id: old.id }, include: { permissions: true } })
  assert.equal(saved.permissions.length, 3, 'all-off row is stored, so it is not treated as "never set"')
  assert.equal(run(pagePermission('INVOICES', 'view'), saved), 403)
  assert.equal(run(pagePermission('LEADS', 'delete'), saved), 'next')
  assert.equal(run(pagePermission('DELIVERY_CHALLANS', 'view'), saved), 'next')
  assert.equal(run(pagePermission('DELIVERY_CHALLANS', 'create'), saved), 403)
  // service-level delete follows the permission too
  const lead = await leads.createLead({ name: 'Perm Lead', mobile: '9000011111' }, saved)
  await leads.deleteLead(lead.id, saved)
  const c = await challans.createChallan({ date: '2026-12-10', consigneeName: 'X', items: [{ productName: 'A', quantity: 1, unitPrice: 1 }] }, ba)
  await expectReject(challans.deleteChallan(c.id, saved), /permission/)
  assert.ok(canUse(ba, 'DELIVERY_CHALLANS', 'delete'))
})

test('print format: a branch with empty invoice settings prints in the main branch format; own settings win', async () => {
  const main = await prisma.branch.findFirst({ where: { isMainBranch: true } })
    ?? await prisma.branch.create({ data: { name: 'Main Print', code: 'MNP', isMainBranch: true } })
  await prisma.settings.upsert({ where: { branchId: main.id }, update: { companyName: 'Limra Main', logo: 'https://x/logo.png', authorizedSignature: 'https://x/sig.png' },
    create: { branchId: main.id, companyName: 'Limra Main', logo: 'https://x/logo.png', authorizedSignature: 'https://x/sig.png' } })
  const bare = await prisma.branch.create({ data: { name: 'Bare Branch', code: 'BAR' } })
  await prisma.settings.create({ data: { branchId: bare.id, invoicePrefix: 'BAR' } })
  const own = await prisma.branch.create({ data: { name: 'Own Branch', code: 'OWN' } })
  await prisma.settings.create({ data: { branchId: own.id, companyName: 'Limra Own', invoicePrefix: 'OWN' } })
  const staffBare = await prisma.user.create({ data: { name: 'staffBare', email: 'staffBare@t.local', password: 'x', role: 'STAFF', branchId: bare.id }, include: { permissions: true } })
  const staffOwn = await prisma.user.create({ data: { name: 'staffOwn', email: 'staffOwn@t.local', password: 'x', role: 'STAFF', branchId: own.id }, include: { permissions: true } })
  const i1 = await invoices.createInvoice({ branchId: bare.id, customerName: 'P1', items: [{ productName: 'Therapy', quantity: 1, sellingPrice: 500 }] }, staffBare)
  assert.match(i1.invoiceNumber, /^BAR/, 'numbering keeps the branch prefix')
  const v1 = await invoices.getInvoiceById(i1.id, staffBare)
  assert.equal(v1.branch.settings.companyName, 'Limra Main')
  assert.equal(v1.branch.settings.authorizedSignature, 'https://x/sig.png')
  assert.equal(v1.branch.settings.invoicePrefix, 'BAR')
  assert.equal((await prisma.settings.findUnique({ where: { branchId: bare.id } })).companyName, null, 'stored settings untouched')
  const i2 = await invoices.createInvoice({ branchId: own.id, customerName: 'P2', items: [{ productName: 'Therapy', quantity: 1, sellingPrice: 500 }] }, staffOwn)
  assert.equal((await invoices.getInvoiceById(i2.id, staffOwn)).branch.settings.companyName, 'Limra Own')
  // staff can never put an invoice in another branch
  await expectReject(invoices.createInvoice({ branchId: own.id, customerName: 'P3', items: [{ productName: 'T', quantity: 1, sellingPrice: 1 }] }, staffBare), /branch/i)
  const dc = await challans.createChallan({ date: '2026-12-10', consigneeName: 'Y', items: [{ productName: 'A', quantity: 1, unitPrice: 1 }] }, staffBare)
  assert.equal((await challans.getChallanById(dc.id, staffBare)).branch.settings.companyName, 'Limra Main')
})
