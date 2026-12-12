import { defineConfig } from 'drizzle-kit';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from repository root .env or current package
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();

// D-01: Schema/migration commands must connect as `migrator` via MIGRATION_DATABASE_URL,
// strictly separated from the runtime `app` connection (DATABASE_URL).
const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL?.trim();

// Subcommands that require a live PostgreSQL database connection
const connectionRequiredCommands = ['migrate', 'studio', 'push', 'pull', 'up'];

// Detect whether the current drizzle-kit invocation requires a live database connection
const isConnectionRequired = process.argv.some((arg) =>
  connectionRequiredCommands.includes(arg.toLowerCase())
);

if (isConnectionRequired && !migrationDatabaseUrl) {
  throw new Error(
    'MIGRATION_DATABASE_URL environment variable is required for Drizzle migration and database operations (e.g., db:migrate, db:studio). ' +
      'Please define MIGRATION_DATABASE_URL using the migrator role in your root .env file or shell environment; never substitute runtime DATABASE_URL.'
  );
}

export default defineConfig({
  schema: './src/schema/index.ts',
  out: './drizzle',
  dialect: 'postgresql',
  ...(migrationDatabaseUrl ? { dbCredentials: { url: migrationDatabaseUrl } } : {}),
  verbose: true,
  strict: true,
});
