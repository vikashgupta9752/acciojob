import { z } from 'zod';

export const registerSchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(100),
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).default('CUSTOMER'),
  phone: z.string().optional(),
  address: z.string().optional(),
  restaurantName: z.string().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

export const loginSchema = z.object({
  email: z.string().email().toLowerCase(),
  password: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
