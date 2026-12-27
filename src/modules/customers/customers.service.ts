import { prisma } from '../../database/prisma.js';
import { Errors } from '../../utils/errors.js';

export async function getCustomerByUserId(userId: string) {
  const customer = await prisma.customer.findUnique({
    where: { userId },
    include: { user: { select: { id: true, email: true, name: true, role: true } } },
  });
  if (!customer) throw Errors.notFound('Customer profile not found');
  return customer;
}

export async function updateCustomerProfile(
  userId: string,
  data: { phone?: string; defaultAddress?: string; defaultLat?: number; defaultLng?: number }
) {
  const existing = await prisma.customer.findUnique({ where: { userId } });
  if (!existing) throw Errors.notFound('Customer profile not found');

  return prisma.customer.update({
    where: { userId },
    data,
  });
}
