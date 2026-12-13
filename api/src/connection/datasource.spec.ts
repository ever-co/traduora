import { dataSourceOptions, resolvePostgresSocket } from './datasource';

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
    const socketPath = '/cloudsql/project:region:instance/.s.MYSQL';
    const options = dataSourceOptions({ ...mysqlConfig, socketPath }) as any;

    expect(options.socketPath).toBe(socketPath);
    expect(options.host).toBeUndefined();
    expect(options.port).toBeUndefined();
    expect(options).toMatchObject({ type: 'mysql', username: 'traduora', database: 'traduora' });
  });

  it('reads a MySQL host starting with / as a socket path instead of failing on it', () => {
    const socketPath = '/cloudsql/project:region:instance/.s.MYSQL';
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

  it('splits a full PostgreSQL socket file path into its directory and port', () => {
    expect(resolvePostgresSocket('/cloudsql/project:region:instance/.s.PGSQL.5433', 5432)).toEqual({
      host: '/cloudsql/project:region:instance',
      port: 5433,
    });
    expect(resolvePostgresSocket('/var/run/postgresql/', 5432)).toEqual({ host: '/var/run/postgresql', port: 5432 });

    const options = dataSourceOptions({ ...postgresConfig, socketPath: '/cloudsql/project:region:instance/.s.PGSQL.5433' }) as any;

    expect(options).toMatchObject({ type: 'postgres', host: '/cloudsql/project:region:instance', port: 5433 });
  });
});
