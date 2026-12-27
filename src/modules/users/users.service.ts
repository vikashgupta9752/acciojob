import { prisma } from '../../database/prisma.js';
import { Errors } from '../../utils/errors.js';

export async function getUserById(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
    },
  });
  if (!user) throw Errors.notFound('User not found');
  return user;
}

export async function listUsers(limit = 50) {
  return prisma.user.findMany({
    take: limit,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
    },
  });
}
