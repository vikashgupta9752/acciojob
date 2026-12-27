import { execSync } from 'node:child_process';

execSync('npx prisma generate', { stdio: 'inherit' });

if (process.env.DATABASE_URL) {
  console.log('DATABASE_URL detected — applying Prisma migrations...');
  execSync('npx prisma migrate deploy', { stdio: 'inherit' });
}

execSync('npx tsc', { stdio: 'inherit' });
