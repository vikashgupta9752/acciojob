import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const rawEnv = {
  ...process.env,
  DATABASE_URL:
    process.env.DATABASE_URL_POOLED ??
    process.env.POSTGRES_PRISMA_URL ??
    process.env.DATABASE_URL ??
    process.env.POSTGRES_URL,
  REDIS_URL: process.env.REDIS_URL ?? process.env.KV_URL,
};

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(8).default('dev_jwt_secret_change_in_production_12345'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().positive().default(15),
  OFFER_TTL_MS: z.coerce.number().int().positive().default(30000),
  RIDER_OFFLINE_THRESHOLD_MS: z.coerce.number().int().positive().default(60000),
  DISPATCH_MAX_RETRIES: z.coerce.number().int().positive().default(5),
  DISPATCH_RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(5000),
  AVG_DELIVERY_SPEED_KMH: z.coerce.number().positive().default(25),

  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),

  ENABLE_EVAL_ENDPOINTS: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
});

const parsed = envSchema.safeParse(rawEnv);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
