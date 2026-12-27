import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';

const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

async function seed() {
  const passwordHash = await bcrypt.hash('Password123!', 10);

  const admin = await prisma.user.upsert({
    where: { email: 'admin@tomatolive.dev' },
    update: {},
    create: {
      email: 'admin@tomatolive.dev',
      passwordHash,
      name: 'Platform Admin',
      role: 'ADMIN',
    },
  });

  const customerUser = await prisma.user.upsert({
    where: { email: 'customer@tomatolive.dev' },
    update: {},
    create: {
      email: 'customer@tomatolive.dev',
      passwordHash,
      name: 'Demo Customer',
      role: 'CUSTOMER',
      customer: {
        create: {
          phone: '+91-9876543210',
          defaultAddress: 'Model Town, Ludhiana',
          defaultLat: 30.892,
          defaultLng: 75.845,
        },
      },
    },
    include: { customer: true },
  });

  const restUser = await prisma.user.upsert({
    where: { email: 'restaurant@tomatolive.dev' },
    update: {},
    create: {
      email: 'restaurant@tomatolive.dev',
      passwordHash,
      name: 'Tomato Bistro Owner',
      role: 'RESTAURANT',
      restaurant: {
        create: {
          name: 'Tomato Bistro',
          address: 'Sarabha Nagar, Ludhiana',
          lat: 30.885,
          lng: 75.825,
          isOpen: true,
          menuItems: {
            create: [
              { name: 'Wood-Fired Margherita', price: 250, isAvailable: true },
              { name: 'Peri-Peri Fries', price: 120, isAvailable: true },
              { name: 'Truffle Pasta', price: 340, isAvailable: true },
            ],
          },
        },
      },
    },
    include: { restaurant: true },
  });

  const riderUser = await prisma.user.upsert({
    where: { email: 'rider@tomatolive.dev' },
    update: {},
    create: {
      email: 'rider@tomatolive.dev',
      passwordHash,
      name: 'Demo Rider',
      role: 'RIDER',
      rider: {
        create: {
          isOnline: true,
          capacity: 2,
          activeOrders: 0,
          lastLocationAt: new Date(),
        },
      },
    },
    include: { rider: true },
  });

  if (riderUser.rider) {
    await redis.geoadd('riders:locations', 75.83, 30.888, riderUser.rider.id);
    await redis.zadd('riders:last_seen', Date.now(), riderUser.rider.id);
  }

  console.log('Seeded Tomato Live demo data:', {
    adminId: admin.id,
    customerId: customerUser.customer?.id,
    restaurantId: restUser.restaurant?.id,
    riderId: riderUser.rider?.id,
  });
}

seed()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await redis.quit();
    await prisma.$disconnect();
  });
