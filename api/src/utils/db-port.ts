/** Port from TR_DB_PORT, defaulting per database type when unset or invalid: PostgreSQL 5432, otherwise 3306. */
export const resolveDbPort = (port: string | undefined, dbType: string | undefined): number => {
  const value = port?.trim() ?? '';
  const parsed = /^\d+$/.test(value) ? Number(value) : 0;
  if (parsed >= 1 && parsed <= 65535) return parsed;
  return dbType === 'postgres' ? 5432 : 3306;
};
