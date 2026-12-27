import { z } from 'zod';
import { prisma } from '../../database/prisma.js';
import { Errors } from '../../utils/errors.js';

export const createMenuItemSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  price: z.number().positive().max(100000),
  isAvailable: z.boolean().optional().default(true),
});

export const updateMenuItemSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(500).optional(),
  price: z.number().positive().max(100000).optional(),
  isAvailable: z.boolean().optional(),
});

export async function listRestaurants() {
  return prisma.restaurant.findMany({
    where: { isOpen: true },
    include: {
      menuItems: {
        where: { isAvailable: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function getRestaurantById(id: string) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id },
    include: { menuItems: true },
  });
  if (!restaurant) throw Errors.notFound('Restaurant not found');
  return restaurant;
}

export async function assertRestaurantOwnership(
  restaurantId: string,
  userId: string,
  role: string
) {
  const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId } });
  if (!restaurant) throw Errors.notFound('Restaurant not found');
  if (role !== 'ADMIN' && restaurant.userId !== userId) {
    throw Errors.forbidden('You do not own this restaurant');
  }
  return restaurant;
}

export async function addMenuItem(
  restaurantId: string,
  userId: string,
  role: string,
  input: z.infer<typeof createMenuItemSchema>
) {
  await assertRestaurantOwnership(restaurantId, userId, role);

  return prisma.menuItem.create({
    data: {
      restaurantId,
      name: input.name,
      description: input.description ?? null,
      price: input.price,
      isAvailable: input.isAvailable,
    },
  });
}

export async function updateMenuItem(
  restaurantId: string,
  itemId: string,
  userId: string,
  role: string,
  input: z.infer<typeof updateMenuItemSchema>
) {
  await assertRestaurantOwnership(restaurantId, userId, role);

  const item = await prisma.menuItem.findFirst({
    where: { id: itemId, restaurantId },
  });
  if (!item) throw Errors.notFound('Menu item not found');

  return prisma.menuItem.update({
    where: { id: itemId },
    data: input,
  });
}
