import { globalThrottle, parseCorsOrigins, parseTrustProxy, resolveDbPort, resolveDbSocketPath, resolveSecret } from './config';

test('should refuse to run in production without a secret', () => {
  expect(() => resolveSecret(undefined, 'production')).toThrow(/TR_SECRET/);
  expect(() => resolveSecret('', 'production')).toThrow(/TR_SECRET/);
});

test('should refuse the published example secrets in every environment', () => {
  for (const secret of ['secret', 'supersecretkey', 'mysupersecret']) {
    for (const nodeEnv of ['production', 'development', 'test', undefined]) {
      expect(() => resolveSecret(secret, nodeEnv)).toThrow(/TR_SECRET/);
    }
  }
});

test('should use the configured secret', () => {
  const secret = 'a-configured-secret-'.padEnd(64, 'x');
  expect(resolveSecret(secret, 'production')).toEqual(secret);
  expect(resolveSecret(secret, 'development')).toEqual(secret);
});

test('should use a random secret outside production when none is configured', () => {
  const first = resolveSecret(undefined, 'development');
  const second = resolveSecret('', undefined);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(second).toMatch(/^[0-9a-f]{64}$/);
  expect(first).not.toEqual(second);
  expect(first).not.toEqual('secret');
});

describe('P5 settings (DESIGN §3.8)', () => {
  it('reads TR_TRUST_PROXY as a hop count, a boolean or a list of proxies', () => {
    expect(parseTrustProxy(undefined)).toBeUndefined();
    expect(parseTrustProxy('  ')).toBeUndefined();
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('loopback, 10.0.0.0/8')).toEqual(['loopback', '10.0.0.0/8']);
  });

  it('limits 600 requests per minute by default in SaaS mode, nothing elsewhere, and keeps an explicit value', () => {
    expect(globalThrottle({ saas: false })).toEqual({ ttl: 0, limit: 0 });
    expect(globalThrottle({ saas: true })).toEqual({ ttl: 60000, limit: 600 });
    expect(globalThrottle({ saas: true, limit: '50' })).toEqual({ ttl: 60000, limit: 50 });
    expect(globalThrottle({ saas: true, ttl: '1000', limit: '0' })).toEqual({ ttl: 1000, limit: 0 });
    expect(globalThrottle({ saas: false, ttl: '60000', limit: '100' })).toEqual({ ttl: 60000, limit: 100 });
  });

  it('reads the database Unix socket from TR_DB_SOCKET_PATH, with TR_DB_SOCKET as an alias', () => {
    expect(resolveDbSocketPath(undefined, undefined)).toBeUndefined();
    expect(resolveDbSocketPath('', '')).toBeUndefined();
    expect(resolveDbSocketPath('  ', ' ')).toBeUndefined();
    // On Cloud Run the Cloud SQL MySQL socket is /cloudsql/<instance> itself (no socket-filename suffix), forwarded unchanged.
    expect(resolveDbSocketPath('/cloudsql/project:region:instance', undefined)).toBe('/cloudsql/project:region:instance');
    expect(resolveDbSocketPath(undefined, '/cloudsql/project:region:instance')).toBe('/cloudsql/project:region:instance');
    expect(resolveDbSocketPath(' /var/run/mysqld/mysqld.sock ', '/cloudsql/project:region:instance')).toBe('/var/run/mysqld/mysqld.sock');
  });

  it('defaults TR_DB_PORT per database type when unset, so a PostgreSQL socket directory uses 5432 not 3306', () => {
    expect(resolveDbPort(undefined, 'postgres')).toBe(5432);
    expect(resolveDbPort('', 'postgres')).toBe(5432);
    expect(resolveDbPort('not-a-port', 'postgres')).toBe(5432);
    expect(resolveDbPort(undefined, 'mysql')).toBe(3306);
    expect(resolveDbPort(undefined, undefined)).toBe(3306);
    expect(resolveDbPort('5433', 'postgres')).toBe(5433);
    expect(resolveDbPort('3307', 'mysql')).toBe(3307);
  });

  it('accepts only whole decimal database ports in range', () => {
    expect(resolveDbPort(' 1 ', 'postgres')).toBe(1);
    expect(resolveDbPort('65535', 'mysql')).toBe(65535);
    for (const invalid of ['0', '-1', '65536', '3306oops', '5432.5', '1e3', '0x10']) {
      expect(resolveDbPort(invalid, 'postgres')).toBe(5432);
      expect(resolveDbPort(invalid, 'mysql')).toBe(3306);
      expect(resolveDbPort(invalid, undefined)).toBe(3306);
    }
  });

  it('reads TR_CORS_ORIGINS as origins', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('https://app.example.com/, http://localhost:4200')).toEqual(['https://app.example.com', 'http://localhost:4200']);
    expect(parseCorsOrigins('not a url')).toEqual(['not a url']);
  });
});

describe('config: TR_MAX_PROJECTS_PER_USER', () => {
  const maxProjectsPerUser = process.env.TR_MAX_PROJECTS_PER_USER;

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    if (maxProjectsPerUser === undefined) {
      delete process.env.TR_MAX_PROJECTS_PER_USER;
    } else {
      process.env.TR_MAX_PROJECTS_PER_USER = maxProjectsPerUser;
    }
  });

  const loadMaxProjectsPerUser = async (value: string | undefined): Promise<number> => {
    if (value === undefined) {
      delete process.env.TR_MAX_PROJECTS_PER_USER;
    } else {
      process.env.TR_MAX_PROJECTS_PER_USER = value;
    }
    const { config } = await import('./config');
    return config.maxProjectsPerUser;
  };

  it('keeps a zero max project limit from the environment', async () => {
    expect(await loadMaxProjectsPerUser('0')).toBe(0);
  });

  it('reads a positive max project limit from the environment', async () => {
    expect(await loadMaxProjectsPerUser('5')).toBe(5);
  });

  it.each([undefined, '', 'unlimited'])('uses the default of 100 for %p', async value => {
    expect(await loadMaxProjectsPerUser(value)).toBe(100);
  });
});
