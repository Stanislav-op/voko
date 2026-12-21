import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectDatabase } from './client.ts';

describe('connectDatabase', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('survives a dropped idle connection instead of crashing the process', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pool } = connectDatabase('postgres://nobody@127.0.0.1:1/none');
    // Without a listener, an 'error' event on the pool throws and Node exits.
    expect(() => pool.emit('error', new Error('terminating connection from 10.0.0.7'))).not.toThrow();
    expect(quiet).toHaveBeenCalledWith('Database connection lost: terminating connection from [ip]');
    await pool.end();
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('statement timeout', () => {
  it('stops a statement that waits too long instead of hanging', async () => {
    const { pool } = connectDatabase(process.env.TEST_DATABASE_URL ?? '', 1, 200);
    await expect(pool.query('select pg_sleep(2)')).rejects.toMatchObject({ code: '57014' });
    await pool.end();
  });
});
