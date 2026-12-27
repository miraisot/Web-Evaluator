/**
 * The newest numbered migration in supabase/ this version of the site needs.
 * Raise it together with a new supabase/migration_<n>_<name>.sql; a test
 * compares the two, and Admin → System warns when the database is behind.
 */
export const DB_VERSION = 3
