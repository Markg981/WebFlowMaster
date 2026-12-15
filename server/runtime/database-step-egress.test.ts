import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright';
import { egressPolicyDeps } from '../platform/egress-policy';
import {
  databaseProbeDeps,
  pickDatabaseAddress,
  vetDatabaseTarget,
  type DatabaseRunner,
} from './database-step';
import { executeStep, type ExecutableStep } from '../web/step-executor';

/** The queryDatabase step goes through the egress policy before any driver is invoked (audit A-01). */

const step = (value: string): ExecutableStep => ({
  action: { id: 'queryDatabase', name: 'queryDatabase' },
  value,
});
const page = {} as Page;
const original = { ...egressPolicyDeps };

afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(egressPolicyDeps, original);
});

const run = async (url: string) => {
  const database = vi.fn<DatabaseRunner>(async () => ({ columns: [], rows: [], rowCount: 0 }));
  const vars: Record<string, string> = { 'db.url': url };
  const result = await executeStep(
    { page, vars, database, storeVariable: (k: string, v: string) => (vars[k] = v) } as any,
    step('SELECT 1'),
  );
  return { result, database };
};

describe('queryDatabase and the egress policy', () => {
  it.each([
    'postgres://u:secretpw@10.0.0.5:5432/x',
    'mysql://u:secretpw@192.168.1.9/x',
    'sqlserver://sa:secretpw@169.254.169.254:1433/x',
    'sqlserver://sa:secretpw@10.1.1.1\\SQLEXPRESS/x',
    'postgres://u:secretpw@public.example/x?host=10.0.0.5',
    'postgres://u:secretpw@public.example/x?host=%2Fvar%2Frun%2Fpostgresql',
    'mysql://u:secretpw@public.example/x?socketPath=/var/run/mysqld/mysqld.sock',
    'postgres:///x',
  ])('refuses %s when private targets are denied, without a driver', async (url) => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'deny');
    const { result, database } = await run(url);
    expect(JSON.stringify(result)).toMatch(/egress policy/);
    expect(database).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves to a private or metadata address (rebinding)', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'deny');
    egressPolicyDeps.lookupAll = async () => [{ address: '10.0.0.7', family: 4 }];
    const first = await run('postgres://u:secretpw@db.example/x');
    expect(first.database).not.toHaveBeenCalled();
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'allow');
    egressPolicyDeps.lookupAll = async () => [{ address: '169.254.169.254', family: 4 }];
    const second = await run('mysql://u:secretpw@db.example/x');
    expect(second.database).not.toHaveBeenCalled();
  });

  it('hands the driver the verified address', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'deny');
    egressPolicyDeps.lookupAll = async () => [{ address: '93.184.216.34', family: 4 }];
    const { database } = await run('postgres://u:secretpw@db.example:5433/x');
    expect(database).toHaveBeenCalledOnce();
    expect(database.mock.calls[0][4]).toEqual({
      host: 'db.example',
      port: 5433,
      ip: '93.184.216.34',
    });
  });

  it('keeps private and socket targets working by default', async () => {
    const { database } = await run('postgres://u:secretpw@10.0.0.5:5432/x');
    expect(database).toHaveBeenCalledOnce();
    await expect(
      vetDatabaseTarget('mysql', 'mysql://u:secretpw@h/x?socketPath=/tmp/s.sock'),
    ).resolves.toBeDefined();
  });
});

describe('the address handed to the driver', () => {
  it('skips an IPv6 link-local answer and prefers IPv4 (a machine name on Windows)', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'allow');
    egressPolicyDeps.lookupAll = async () => [
      { address: 'fe80::66d3:5ff1:916c:461c', family: 6 },
      { address: '10.0.0.35', family: 4 },
    ];
    const target = await vetDatabaseTarget(
      'sqlserver',
      'sqlserver://u:secretpw@itgall13836:1433/x',
    );
    expect(target.ip).toBe('10.0.0.35');
  });

  it('connects to the next address when the first one is unreachable (host-only adapter)', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'allow');
    egressPolicyDeps.lookupAll = async () => [
      { address: '192.168.56.1', family: 4 },
      { address: '10.0.0.35', family: 4 },
    ];
    const tried: string[] = [];
    const previous = databaseProbeDeps.reachable;
    databaseProbeDeps.reachable = async (ip) => {
      tried.push(ip);
      return ip === '10.0.0.35';
    };
    try {
      const target = await vetDatabaseTarget(
        'sqlserver',
        'sqlserver://u:secretpw@itgall13836:1433/x',
      );
      expect(target.ip).toBe('10.0.0.35');
      expect(tried).toEqual(['192.168.56.1', '10.0.0.35']);
    } finally {
      databaseProbeDeps.reachable = previous;
    }
  });

  it('keeps the first candidate when none answers, so the driver reports it', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'allow');
    egressPolicyDeps.lookupAll = async () => [
      { address: '192.168.56.1', family: 4 },
      { address: '10.0.0.35', family: 4 },
    ];
    const previous = databaseProbeDeps.reachable;
    databaseProbeDeps.reachable = async () => false;
    try {
      const target = await vetDatabaseTarget('sqlserver', 'sqlserver://u:p@h:1433/x');
      expect(target.ip).toBe('192.168.56.1');
    } finally {
      databaseProbeDeps.reachable = previous;
    }
  });

  it('still refuses when any resolved address is denied, before probing', async () => {
    vi.stubEnv('EGRESS_PRIVATE_TARGETS', 'deny');
    egressPolicyDeps.lookupAll = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ];
    const probe = vi.fn(async () => true);
    const previous = databaseProbeDeps.reachable;
    databaseProbeDeps.reachable = probe;
    try {
      await expect(vetDatabaseTarget('sqlserver', 'sqlserver://u:p@h:1433/x')).rejects.toThrow(
        /egress policy/,
      );
      expect(probe).not.toHaveBeenCalled();
    } finally {
      databaseProbeDeps.reachable = previous;
    }
  });

  it('keeps a routable IPv6 when there is no IPv4', () => {
    expect(
      pickDatabaseAddress([
        { address: 'fe80::1', family: 6 },
        { address: '2001:db8::5', family: 6 },
      ]),
    ).toBe('2001:db8::5');
  });

  it('keeps the first answer when only link-local is left, so the driver reports it', () => {
    expect(pickDatabaseAddress([{ address: 'fe80::1', family: 6 }])).toBe('fe80::1');
  });

  it('prefers IPv4 over a routable IPv6', () => {
    expect(
      pickDatabaseAddress([
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).toBe('127.0.0.1');
  });
});
