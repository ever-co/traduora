import { dataSourceOptions, resolvePostgresSocket } from './datasource';
import { resolveDbPort } from '../config';

const mysqlConfig = {
  type: 'mysql',
  host: 'db.example.com',
  port: 3306,
  username: 'traduora',
  password: 'secret',
  database: 'traduora',
  charset: 'utf8mb4',
};

const postgresConfig = {
  type: 'postgres',
  host: 'db.example.com',
  port: 5432,
  username: 'traduora',
  password: 'secret',
  database: 'traduora',
};

describe('dataSourceOptions with a Unix socket (TR_DB_SOCKET_PATH)', () => {
  it('keeps host and port for MySQL when no socket is set', () => {
    const options = dataSourceOptions(mysqlConfig) as any;

    expect(options).toMatchObject({ type: 'mysql', host: 'db.example.com', port: 3306, username: 'traduora', database: 'traduora' });
    expect(options.socketPath).toBeUndefined();
  });

  it('uses the socket file and no host or port for MySQL when a socket is set', () => {
    // On Cloud Run the Cloud SQL MySQL socket is /cloudsql/<instance> itself (no socket-filename suffix).
    const socketPath = '/cloudsql/project:region:instance';
    const options = dataSourceOptions({ ...mysqlConfig, socketPath }) as any;

    expect(options.socketPath).toBe(socketPath);
    expect(options.host).toBeUndefined();
    expect(options.port).toBeUndefined();
    expect(options).toMatchObject({ type: 'mysql', username: 'traduora', database: 'traduora' });
  });

  it('reads a MySQL host starting with / as a socket path instead of failing on it', () => {
    const socketPath = '/cloudsql/project:region:instance';
    const options = dataSourceOptions({ ...mysqlConfig, host: socketPath }) as any;

    expect(options.socketPath).toBe(socketPath);
    expect(options.host).toBeUndefined();
    expect(options.port).toBeUndefined();
  });

  it('keeps host and port for PostgreSQL when no socket is set', () => {
    const options = dataSourceOptions(postgresConfig) as any;

    expect(options).toMatchObject({ type: 'postgres', host: 'db.example.com', port: 5432 });
    expect(options.socketPath).toBeUndefined();
  });

  it('uses the socket directory as the PostgreSQL host when a socket is set', () => {
    const options = dataSourceOptions({ ...postgresConfig, socketPath: '/cloudsql/project:region:instance' }) as any;

    expect(options).toMatchObject({ type: 'postgres', host: '/cloudsql/project:region:instance', port: 5432 });
    expect(options.socketPath).toBeUndefined();
  });

  it('uses the PostgreSQL default port (5432) for a socket directory when TR_DB_PORT is unset', () => {
    // The environment default (config.ts): TR_DB_PORT unset with TR_DB_TYPE=postgres is 5432, not MySQL's 3306,
    // so the directory resolves to .s.PGSQL.5432.
    const options = dataSourceOptions({
      ...postgresConfig,
      port: resolveDbPort(undefined, 'postgres'),
      socketPath: '/cloudsql/project:region:instance',
    }) as any;

    expect(options).toMatchObject({ type: 'postgres', host: '/cloudsql/project:region:instance', port: 5432 });

    // And with no port at all on the config, the PostgreSQL socket falls back to 5432 too.
    const withoutPort = dataSourceOptions({ ...postgresConfig, port: undefined, socketPath: '/cloudsql/project:region:instance' }) as any;

    expect(withoutPort).toMatchObject({ type: 'postgres', host: '/cloudsql/project:region:instance', port: 5432 });
  });

  it('splits a full PostgreSQL socket file path into its directory and port', () => {
    expect(resolvePostgresSocket('/cloudsql/project:region:instance/.s.PGSQL.5433', 5432)).toEqual({
      host: '/cloudsql/project:region:instance',
      port: 5433,
    });
    expect(resolvePostgresSocket('/var/run/postgresql/', 5432)).toEqual({ host: '/var/run/postgresql', port: 5432 });
    // A root-only directory stays `/` instead of becoming '' once trailing slashes are removed.
    expect(resolvePostgresSocket('/', 5432)).toEqual({ host: '/', port: 5432 });
    expect(resolvePostgresSocket('///', 5432)).toEqual({ host: '/', port: 5432 });

    const options = dataSourceOptions({ ...postgresConfig, socketPath: '/cloudsql/project:region:instance/.s.PGSQL.5433' }) as any;

    expect(options).toMatchObject({ type: 'postgres', host: '/cloudsql/project:region:instance', port: 5433 });
  });
});
