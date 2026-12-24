import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ directory: '', createPool: vi.fn() }));
vi.mock('node:module', async (original) => {
  const actual = await original<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const require = actual.createRequire(url);
      return new Proxy(require, {
        get(target, key) {
          if (key === 'resolve') return () => path.join(state.directory, 'driver.cjs');
          return Reflect.get(target, key);
        },
      });
    },
  };
});
vi.mock('mysql2/promise', () => ({ createPool: state.createPool }));

afterEach(() => {
  if (state.directory) rmSync(state.directory, { recursive: true, force: true });
  state.createPool.mockReset();
});

function installedDriver(version: string) {
  state.directory = mkdtempSync(path.join(os.tmpdir(), 'dogsled-mysql-driver-'));
  writeFileSync(
    path.join(state.directory, 'package.json'),
    JSON.stringify({ name: 'mysql2', version })
  );
}

describe('MySQL extraction driver floor', () => {
  it('refuses a vulnerable mysql2 before creating a pool', async () => {
    installedDriver('3.24.6');
    const { MysqlWarehouseClient } = await import('../../src/runtime/mysql-client.js');
    const client = new MysqlWarehouseClient({
      host: 'warehouse.example.com',
      port: 3306,
      database: 'data',
      auth: { type: 'password', username: 'test', password: 'test' },
    });
    await expect(client.testConnection()).resolves.toEqual({
      success: false,
      error: 'mysql2 >= 3.25.0 required; installed 3.24.6. Upgrade the driver before use.',
    });
    expect(state.createPool).not.toHaveBeenCalled();
  });
});
