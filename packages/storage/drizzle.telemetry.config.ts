import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema/telemetry.ts',
  out: './migrations/telemetry',
})
