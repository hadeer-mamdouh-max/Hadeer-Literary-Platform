import { defineConfig } from 'drizzle-kit';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from repository root .env or current package
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

const databaseUrl = process.env.DATABASE_URL?.trim();

// Subcommands that require a live PostgreSQL database connection
const connectionRequiredCommands = ['migrate', 'studio', 'push', 'pull', 'up'];

// Detect whether the current drizzle-kit invocation requires a live database connection
const isConnectionRequired = process.argv.some((arg) =>
  connectionRequiredCommands.includes(arg.toLowerCase())
);

if (isConnectionRequired && !databaseUrl) {
  throw new Error(
    'DATABASE_URL environment variable is required for database connection operations (e.g., db:migrate, db:studio). ' +
      'Please define DATABASE_URL in your root .env file or shell environment.'
  );
}

export default defineConfig({
  schema: './src/schema/index.ts',
  out: './drizzle',
  dialect: 'postgresql',
  ...(databaseUrl ? { dbCredentials: { url: databaseUrl } } : {}),
  verbose: true,
  strict: true,
});
