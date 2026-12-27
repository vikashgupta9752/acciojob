import bcrypt from 'bcrypt';
import { UserRole } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { signJwt } from '../../middleware/auth.js';
import { Errors } from '../../utils/errors.js';
import { LoginInput, RegisterInput } from './auth.schema.js';

const SALT_ROUNDS = 10;

export async function registerUser(input: RegisterInput) {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    throw Errors.conflict('EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);

  const result = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: input.email,
        passwordHash,
        name: input.name,
        role: input.role as UserRole,
      },
    });

    let actorId: string | undefined;

    if (input.role === 'CUSTOMER') {
      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          phone: input.phone ?? null,
          defaultAddress: input.address ?? null,
          defaultLat: input.lat ?? null,
          defaultLng: input.lng ?? null,
        },
      });
      actorId = customer.id;
    } else if (input.role === 'RESTAURANT') {
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: input.restaurantName ?? input.name,
          address: input.address ?? 'Main Street',
          lat: input.lat ?? 30.9,
          lng: input.lng ?? 75.85,
          isOpen: true,
        },
      });
      actorId = restaurant.id;
    } else if (input.role === 'RIDER') {
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          isOnline: false,
          capacity: input.capacity ?? 2,
          activeOrders: 0,
        },
      });
      actorId = rider.id;
    }

    return { user, actorId };
  });

  const token = signJwt({
    userId: result.user.id,
    email: result.user.email,
    role: result.user.role,
    actorId: result.actorId,
  });

  return {
    user: {
      id: result.user.id,
      email: result.user.email,
      name: result.user.name,
      role: result.user.role,
      actorId: result.actorId ?? null,
    },
    token,
  };
}

export async function loginUser(input: LoginInput) {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    include: {
      customer: { select: { id: true } },
      restaurant: { select: { id: true } },
      rider: { select: { id: true } },
    },
  });

  if (!user) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const actorId = user.customer?.id ?? user.restaurant?.id ?? user.rider?.id;

  const token = signJwt({
    userId: user.id,
    email: user.email,
    role: user.role,
    actorId,
  });

  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      actorId: actorId ?? null,
    },
    token,
  };
}

export async function getProfile(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      createdAt: true,
      customer: true,
      restaurant: true,
      rider: true,
    },
  });
  if (!user) {
    throw Errors.notFound('User not found');
  }
  return user;
}
