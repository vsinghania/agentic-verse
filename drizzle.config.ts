import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

const database_url = process.env.DATABASE_URL;

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/platform/database/schema.ts',
  out: './drizzle',
  ...(database_url ? { dbCredentials: { url: database_url } } : {}),
});
