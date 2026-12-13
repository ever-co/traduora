import { DataSource, DataSourceOptions } from 'typeorm';
import * as process from 'node:process';
import { SnakeNamingStrategy } from '../utils/snake-naming-strategy';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { DbType } from '../utils/database-type-helper';
import { config } from '../config';

/**
 * PostgreSQL (pg) has no socketPath option: a host that is a directory makes it use the Unix socket
 * `<directory>/.s.PGSQL.<port>` in it (Cloud SQL serves `/cloudsql/<instance-connection-name>` that way), so for
 * a directory path the given port (TR_DB_PORT, 5432 by default for PostgreSQL) still selects the socket file.
 * Accepts that directory, or a full socket file path, which is split back into its directory and port (the port
 * in the file name then overrides the given port).
 */
export const resolvePostgresSocket = (socketPath: string, port: number): { host: string; port: number } => {
  const file = /^(.*)\/\.s\.PGSQL\.(\d+)$/.exec(socketPath);
  if (file) {
    return { host: file[1] || '/', port: parseInt(file[2], 10) };
  }
  // Removing trailing slashes from a root-only directory (`/`, `///`) would leave '', so fall back to `/`.
  return { host: socketPath.replace(/\/+$/, '') || '/', port };
};

/**
 * Retrieves the connection options for TypeORM DataSource or TypeORMModule.
 *
 * @param dbConfig The database configuration (defaults to the one from config.ts)
 * @returns The connection options for TypeORM DataSource or TypeORMModule.
 */
export const dataSourceOptions = (dbConfig: any = config.db.default): DataSourceOptions => {
  // Use the database type from config (which reads from environment variables)
  const dbType = dbConfig.type as DbType;

  // Validate that the provided DB type is supported
  if (!Object.values(DbType).includes(dbType)) {
    throw new Error(`Unsupported database type: ${dbType}. Supported types are: ${Object.values(DbType).join(', ')}`);
  }

  // Common options for all database types
  const commonOptions = {
    synchronize: false,
    logging: false,
    entities: [`${__dirname}/../entity/*.entity.{js,ts}`],
    migrations: [`${__dirname}/../migrations/*.{js,ts}`],
  };

  // Handle SQLite configuration
  if (dbType === DbType.BETTER_SQLITE3) {
    // Use SQLite path from config or fallback to environment variable
    const dbPath = (dbConfig.database as string) || process.env.TR_DB_SQLITE_PATH || 'data/tr_dev.sqlite3';
    const resolvedPath = path.resolve(process.cwd(), dbPath);
    const dbDir = path.dirname(resolvedPath);

    if (!fs.existsSync(dbDir)) {
      console.log(`Creating SQLite database directory: ${dbDir}`);
      try {
        fs.mkdirSync(dbDir, { recursive: true });
      } catch (error) {
        console.error(`Failed to create database directory: ${error.message}`);
        throw error;
      }
    }

    return {
      ...commonOptions,
      type: DbType.BETTER_SQLITE3,
      database: resolvedPath,
      foreignKeys: true,
      namingStrategy: new SnakeNamingStrategy(),
    } as DataSourceOptions;
  }

  // Handle MySQL or PostgreSQL configuration
  // Use configuration from config.ts (cast to any to access the properties)
  const configDb = dbConfig as any;
  // Unix socket (TR_DB_SOCKET_PATH) instead of host/port, e.g. a Cloud SQL socket on Cloud Run. A host starting
  // with / can never be a TCP host either, so it is read as a socket path too instead of failing to resolve. For a
  // PostgreSQL socket directory the port still selects the socket file, so fall back to its 5432 when unset here
  // (config.ts already defaults TR_DB_PORT to 5432 for PostgreSQL).
  const socketPath: string | undefined =
    configDb.socketPath || (typeof configDb.host === 'string' && configDb.host.startsWith('/') ? configDb.host : undefined);
  const postgresSocket = dbType === DbType.POSTGRES && socketPath ? resolvePostgresSocket(socketPath, configDb.port || 5432) : undefined;
  const options = {
    ...commonOptions,
    type: dbType,
    // MySQL (mysql2) speaks to the socket file itself, so host/port are left out when one is set (the port is
    // unused for MySQL sockets); PostgreSQL takes the socket directory as its host and still uses the port
    // (see resolvePostgresSocket)
    ...(dbType === DbType.MYSQL && socketPath ? { socketPath } : {}),
    host: dbType === DbType.MYSQL && socketPath ? undefined : (postgresSocket?.host ?? configDb.host),
    port: dbType === DbType.MYSQL && socketPath ? undefined : (postgresSocket?.port ?? configDb.port),
    username: configDb.username,
    password: configDb.password,
    database: configDb.database,
    charset: dbType === DbType.MYSQL ? configDb.charset : undefined,
    namingStrategy: configDb.namingStrategy,
  } as DataSourceOptions;

  return options;
};

/**
 * Creates and initializes a TypeORM DataSource instance with the provided configuration options.
 *
 * @returns Initialized TypeORM DataSource instance.
 */
let dataSource: DataSource;
export const getDataSourceConnection = async (): Promise<DataSource> => {
  if (!dataSource) {
    dataSource = new DataSource(dataSourceOptions());
  }

  try {
    if (!dataSource.isInitialized) {
      await dataSource.initialize();
      console.log(`Successfully connected to ${dataSource.options.type} database`);
    }
  } catch (error) {
    console.error(`Error initializing database connection: ${error?.message}`);
    throw error; // Re-throw to allow proper error handling upstream
  }

  return dataSource;
};
