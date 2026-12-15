import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65535);
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEPLOYMENT_MODE: z.enum(['platform', 'tenant']).default('platform'),
  COMPANY_NAME: z.string().trim().min(1).optional(),
  API_PORT: port.optional(),
  PORT: port.optional(),
  DATA_DIR: z.string().min(1).optional(),
  SESSION_SECRET: z.string().optional(),
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  TRUST_PROXY: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ADMIN_USERNAME: z.string().optional(), ADMIN_PASSWORD: z.string().optional(), ADMIN_NAME: z.string().optional(),
  PURCHASING_USERNAME: z.string().optional(), PURCHASING_PASSWORD: z.string().optional(), PURCHASING_NAME: z.string().optional(),
  SUPERADMIN_USERNAME: z.string().optional(), SUPERADMIN_PASSWORD: z.string().optional(), SUPERADMIN_NAME: z.string().optional(),
}).passthrough();

const result = schema.safeParse(process.env);
if (!result.success) {
  const fields = result.error.issues.map(issue => issue.path.join('.')).join(', ');
  throw new Error(`Geçersiz sunucu yapılandırması (${fields}). .env değerlerini kontrol edin.`);
}

export const env = result.data;
if (env.DEPLOYMENT_MODE === 'tenant' && !env.COMPANY_NAME) throw new Error('Ayrı firma sunucusu için COMPANY_NAME ayarlayın.');
if (env.NODE_ENV === 'production') {
  const required = ['ADMIN_PASSWORD', 'PURCHASING_PASSWORD', 'SUPERADMIN_PASSWORD', 'SESSION_SECRET'];
  const missing = required.filter(key => !env[key] || (key === 'SESSION_SECRET' && env[key].length < 32));
  if (missing.length) throw new Error(`Üretim ortamı için güçlü değerler zorunlu: ${missing.join(', ')}.`);
}
