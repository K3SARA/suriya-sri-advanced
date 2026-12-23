// Adds 10 demo customers and 10 demo products to the LOCAL database for testing.
// Safe to run more than once: rows are matched by their DEMO- code and updated, never duplicated.
// Existing data is not touched. Run:  node scripts/seed-demo.cjs
const path = require('path');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'file:./distributor.db';
if (!process.env.DATABASE_URL.startsWith('file:')) {
  console.error('Refusing to run: DATABASE_URL is not a local SQLite file.');
  process.exit(1);
}
const { PrismaClient } = require(path.join(__dirname, '..', 'node_modules', '@prisma/client'));
const prisma = new PrismaClient();

const products = [
  ['DEMO-P01', 'Demo Cola 400ml', 'Soft Drinks', 'Bottle', 120, 95, 500],
  ['DEMO-P02', 'Demo Cola 1L', 'Soft Drinks', 'Bottle', 250, 205, 300],
  ['DEMO-P03', 'Demo Orange 400ml', 'Soft Drinks', 'Bottle', 120, 95, 400],
  ['DEMO-P04', 'Demo Lemon Soda 1.5L', 'Soft Drinks', 'Bottle', 340, 280, 200],
  ['DEMO-P05', 'Demo Ginger Beer 400ml', 'Soft Drinks', 'Bottle', 130, 100, 350],
  ['DEMO-P06', 'Demo Water 500ml', 'Water', 'Bottle', 80, 55, 600],
  ['DEMO-P07', 'Demo Water 1.5L', 'Water', 'Bottle', 150, 110, 400],
  ['DEMO-P08', 'Demo Energy Drink 250ml', 'Energy Drinks', 'Can', 300, 240, 250],
  ['DEMO-P09', 'Demo Cola 6-Pack 400ml', 'Soft Drinks', 'Pack', 690, 560, 120],
  ['DEMO-P10', 'Demo Water 24-Bottle Case', 'Water', 'Case', 1800, 1300, 80],
];

// Shops around Katugastota / Kandy so the map and "nearest shop" features have real distances.
const customers = [
  ['DEMO-C01', 'Demo Lakmal Stores', '0771000001', '12 Main Street', 'Katugastota', 7.3290, 80.6230, 50000, 0],
  ['DEMO-C02', 'Demo Sunil Grocery', '0771000002', '45 Peradeniya Road', 'Kandy', 7.2860, 80.6260, 40000, 2500],
  ['DEMO-C03', 'Demo Hill View Cafe', '0771000003', '8 Lake Round', 'Kandy', 7.2925, 80.6410, 30000, 1910],
  ['DEMO-C04', 'Demo Nimali Mini Mart', '0771000004', '102 Kurunegala Road', 'Katugastota', 7.3355, 80.6205, 60000, 0],
  ['DEMO-C05', 'Demo Saman Bakery', '0771000005', '3 Temple Lane', 'Kandy', 7.2940, 80.6355, 25000, 750],
  ['DEMO-C06', 'Demo Green Leaf Hotel', '0771000006', '77 Matale Road', 'Akurana', 7.3650, 80.6180, 75000, 0],
  ['DEMO-C07', 'Demo Ruwan Communication', '0771000007', '19 Station Road', 'Kandy', 7.2905, 80.6320, 20000, 0],
  ['DEMO-C08', 'Demo Family Super', '0771000008', '56 Digana Road', 'Kundasale', 7.2830, 80.6820, 80000, 5400],
  ['DEMO-C09', 'Demo Kamal Tea Kiosk', '0771000009', 'Bus Stand', 'Katugastota', 7.3275, 80.6250, 15000, 0],
  ['DEMO-C10', 'Demo Sisira Pharmacy', '0771000010', '21 Hospital Road', 'Peradeniya', 7.2690, 80.5970, 30000, 0],
];

(async () => {
  const route = await prisma.route.findFirst({ orderBy: { createdAt: 'asc' } });
  const lorry = await prisma.lorry.findFirst({ orderBy: { createdAt: 'asc' } });

  for (const [sku, name, category, unit, unitPrice, costPrice, stock] of products) {
    const data = { name, category, unit, unitPrice, costPrice, currentStock: stock, minStockAlert: 20 };
    const p = await prisma.product.upsert({ where: { sku }, update: data, create: { sku, ...data } });
    if (lorry) {
      await prisma.lorryStock.upsert({
        where: { lorryId_productId: { lorryId: lorry.id, productId: p.id } },
        update: { quantity: 60, freeQuantity: 5 },
        create: { lorryId: lorry.id, productId: p.id, quantity: 60, freeQuantity: 5 },
      });
    }
  }

  for (const [code, name, phone, deliveryAddress, city, latitude, longitude, creditLimit, outstandingBalance] of customers) {
    const data = { name, phone, deliveryAddress, city, latitude, longitude, creditLimit, outstandingBalance, routeId: route ? route.id : null };
    await prisma.customer.upsert({ where: { code }, update: data, create: { code, ...data } });
  }

  console.log(`Seeded 10 products and 10 customers.`);
  console.log(`Route: ${route ? route.name : '(none - customers have no route)'}`);
  console.log(`Lorry stock: ${lorry ? lorry.vehicleNumber + ' got 60 + 5 free of each demo product' : '(no lorry found)'}`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
