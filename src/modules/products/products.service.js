import prisma from '../../config/db.js'
import { generateSKU } from '../../utils/generateSKU.js'
import { recordPurchasePrice } from '../../utils/stockLedger.js'

// Purchase (cost) price is visible to admins only; STAFF never receive it.
const canSeeCost = (user) => user?.role === 'SUPER_ADMIN' || user?.role === 'BRANCH_ADMIN'
const stripCost = (user, product) => {
  if (!product || canSeeCost(user)) return product
  const { purchasePrice, ...rest } = product
  return rest
}

export const getAllProducts = async (user, { page = 1, limit = 20, search, categoryId, branchId, lowStock } = {}) => {
  const skip = (page - 1) * limit
  const where = { isActive: true }

  if (search) where.OR = [
    { name: { contains: search, mode: 'insensitive' } },
    { sku: { contains: search, mode: 'insensitive' } },
    { barcode: { contains: search, mode: 'insensitive' } },
  ]
  if (categoryId) where.categoryId = categoryId


    const effectiveBranchId = user.role === 'SUPER_ADMIN' ? (branchId || null) : user.branchId
  if (effectiveBranchId) {
    where.productStocks = { some: { branchId: effectiveBranchId } }
  }

  const products = await prisma.product.findMany({
    where,
    skip,
    take: Number(limit),
    include: {
      category: { select: { id: true, name: true, color: true } },
           productStocks: {
        where: effectiveBranchId ? { branchId: effectiveBranchId } : {}, 
        include: { branch: { select: { id: true, name: true } } },
      },

    },
    orderBy: { createdAt: 'desc' },
  })

  const filtered = lowStock === 'true'
    ? products.filter(p => p.productStocks.some(s => s.currentStock <= p.minStockAlert))
    : products

  const total = await prisma.product.count({ where })

  return {
    products: filtered.map(p => stripCost(user, p)),
    pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) },
  }
}

export const getProductById = async (id, user) => {
  const product = await prisma.product.findUnique({
    where: { id },
    include: {
      category: true,
      productStocks: {
        where: user.role === 'SUPER_ADMIN' ? {} : { branchId: user.branchId },
        include: { branch: { select: { id: true, name: true } } },
      },
      serialNumbers: {
        where: {
          status: 'AVAILABLE',
          ...(user.role !== 'SUPER_ADMIN' && { branchId: user.branchId }),
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      },
    },
  })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }
  return stripCost(user, product)
}

export const createProduct = async (data, user) => {
  const { 
    name, sku, description, categoryId, unit, purchasePrice, 
    sellingPrice, gstRate, hsnCode, minStockAlert, images, 
    barcode, hasSerialNumbers, branchIds, brand, mrp
  } = data

 const finalSKU = sku || await generateSKU(data.categoryName || 'GEN')

  const existing = await prisma.product.findUnique({ where: { sku: finalSKU } })
  if (existing) throw { statusCode: 409, message: 'SKU already exists.' }

  const product = await prisma.product.create({
    data: {
     name, sku: finalSKU, description,
  ...(categoryId && { categoryId }), 
      unit: unit || 'pcs',
      purchasePrice: Number(purchasePrice) || 0,
      sellingPrice: Number(sellingPrice) || 0,
      mrp: Number(mrp) || 0,
      gstRate: Number(gstRate) || 18,
      hsnCode, minStockAlert: Number(minStockAlert) || 10,
      images: images || [], barcode,
      hasSerialNumbers: hasSerialNumbers === true || hasSerialNumbers === 'true',
       brand: brand || null,
    },
    include: { category: true },
  })

  if (user.role === 'SUPER_ADMIN') {
    // ✅ branchIds[] aaya hai to sirf unhi mein, warna saari branches mein
    const parsedBranchIds = (() => {
      if (!branchIds) return null
      if (Array.isArray(branchIds)) return branchIds.filter(Boolean)
      // FormData se string aa sakti hai: "id1,id2" ya single id
      const arr = String(branchIds).split(',').map(s => s.trim()).filter(Boolean)
      return arr.length > 0 ? arr : null
    })()

    if (parsedBranchIds && parsedBranchIds.length > 0) {
      // Sirf selected branches mein
      await prisma.productStock.createMany({
        data: parsedBranchIds.map(branchId => ({ 
          productId: product.id, branchId, currentStock: 0 
        })),
        skipDuplicates: true,
      })
    } else {
      // Koi branch select nahi = saari branches mein
      const branches = await prisma.branch.findMany({ 
        where: { isActive: true }, 
        select: { id: true } 
      })
      await prisma.productStock.createMany({
        data: branches.map(b => ({ productId: product.id, branchId: b.id, currentStock: 0 })),
        skipDuplicates: true,
      })
    }
  } else if (user.branchId) {
    await prisma.productStock.create({
      data: { productId: product.id, branchId: user.branchId, currentStock: 0 },
    })
  }

  return product
}

// A product is a shared catalog entry. A branch admin may only change or delete it
// when no OTHER branch is actively using it (stock on hand or any stock movement),
// so one branch cannot alter another branch's live inventory.
export const assertProductWritable = async (db, productId, user) => {
  if (!user || user.role === 'SUPER_ADMIN') return
  const other = { productId, branchId: { not: user.branchId } }
  const [stocked, ins, outs] = await Promise.all([
    db.productStock.count({ where: { ...other, currentStock: { not: 0 } } }),
    db.stockIn.count({ where: other }),
    db.stockOut.count({ where: other }),
  ])
  if (stocked + ins + outs > 0) {
    throw { statusCode: 403, message: 'This product is also used by another branch. Only a Super Admin can change or delete it.' }
  }
}

export const updateProduct = async (id, data, user = null) => {
  const product = await prisma.product.findUnique({ where: { id } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }
  await assertProductWritable(prisma, id, user)

  if (data.sku && data.sku !== product.sku) {
    const existing = await prisma.product.findUnique({ where: { sku: data.sku } })
    if (existing) throw { statusCode: 409, message: 'SKU already exists.' }
  }

  // Serial tracking can only be switched while the product has no stock and no
  // serial records — otherwise serial records and quantities would desync.
  let hasSerialNumbers
  if (data.hasSerialNumbers !== undefined) {
    hasSerialNumbers = data.hasSerialNumbers === true || data.hasSerialNumbers === 'true'
    if (hasSerialNumbers !== product.hasSerialNumbers) {
      const [stocked, serials, movements] = await Promise.all([
        prisma.productStock.count({ where: { productId: id, currentStock: { not: 0 } } }),
        prisma.serialNumber.count({ where: { productId: id } }),
        prisma.stockIn.count({ where: { productId: id } }),
      ])
      if (stocked + serials + movements > 0) {
        throw { statusCode: 400, message: 'Serial tracking cannot be changed for a product that already has stock or stock history.' }
      }
    }
  }

  const newPurchasePrice = data.purchasePrice !== undefined && data.purchasePrice !== '' ? Number(data.purchasePrice) : undefined
  const priceChanged = newPurchasePrice !== undefined && Number.isFinite(newPurchasePrice) && newPurchasePrice !== product.purchasePrice

  return prisma.$transaction(async (tx) => {
    const updated = await tx.product.update({
      where: { id },
      data: {
        name: data.name,
        sku: data.sku,
        description: data.description,
        categoryId: data.categoryId,
        unit: data.unit,
        sellingPrice: data.sellingPrice !== undefined ? Number(data.sellingPrice) : undefined,
        gstRate: data.gstRate !== undefined ? Number(data.gstRate) : undefined,
        hsnCode: data.hsnCode,
        minStockAlert: data.minStockAlert !== undefined ? Number(data.minStockAlert) : undefined,
        images: data.images,
        barcode: data.barcode,
        hasSerialNumbers,
        brand: data.brand,
      },
      include: { category: true },
    })
    // Purchase price goes through the price-history ledger: it applies from now
    // on; past invoices and stock-ins keep their own stored prices.
    if (priceChanged) {
      await recordPurchasePrice(tx, {
        productId: id, purchasePrice: newPurchasePrice, effectiveFrom: new Date(),
        source: 'MANUAL_EDIT', note: 'Edited from product form', userId: user?.id ?? null,
      })
      return tx.product.findUnique({ where: { id }, include: { category: true } })
    }
    return updated
  })
}

export const deleteProduct = async (id, user = null) => {
  const product = await prisma.product.findUnique({ where: { id } })
  if (!product) throw { statusCode: 404, message: 'Product not found.' }
  await assertProductWritable(prisma, id, user)
  await prisma.product.update({ where: { id }, data: { isActive: false } })
}

export const searchProducts = async (query, user) => {
  const branchFilter = user.role === 'SUPER_ADMIN' ? {} : { branchId: user.branchId }
  const results = await prisma.product.findMany({
    where: {
      isActive: true,
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { sku: { contains: query, mode: 'insensitive' } },
        { barcode: { contains: query, mode: 'insensitive' } },
      ],
    },
    include: {
      category: { select: { id: true, name: true, color: true } },
      productStocks: { where: branchFilter, include: { branch: { select: { id: true, name: true } } } },
    },
    take: 20,
  })
  return results.map(p => stripCost(user, p))
}