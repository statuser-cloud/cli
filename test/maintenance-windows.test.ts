import { afterEach, describe, expect, it } from 'vitest';
import {
  runCli,
  startFakeApi,
  type FakeApi,
  type Handler,
} from './helpers/fake-api.js';

let server: FakeApi | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function cli(handler: Handler, args: string[]) {
  server ??= await startFakeApi(handler);
  return runCli(args, {
    STATUSER_API_URL: server.url,
    STATUSER_API_KEY: 'test-key',
  });
}

const sampleWindow = (overrides: Record<string, unknown> = {}) => ({
  id: 100001,
  project_id: 100000,
  title: 'Nightly backup',
  starts_at: '2026-12-08T00:00:00.000Z',
  ends_at: '2026-12-08T02:00:00.000Z',
  timezone: 'Europe/Moscow',
  recurrence: null,
  server_ids: [1, 2],
  state: 'upcoming',
  current_occurrence: null,
  next_occurrences: [
    {
      starts_at: '2026-12-08T00:00:00.000Z',
      ends_at: '2026-12-08T02:00:00.000Z',
    },
  ],
  status_page_maintenance_id: null,
  status_page_id: null,
  status_page_name: null,
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
  ...overrides,
});

describe('maintenance-windows', { timeout: 30_000 }, () => {
  it('lists maintenance windows with filters and --json', async () => {
    const list = [sampleWindow()];
    const res = await cli(
      () => ({ body: list }),
      [
        'maintenance-windows',
        'list',
        '--project',
        '100000',
        '--state',
        'upcoming',
        '--json',
      ],
    );
    expect(res.code).toBe(0);
    expect(server!.requests[0]?.path).toBe(
      '/v1/maintenance-windows?project_id=100000&state=upcoming',
    );
    expect(JSON.parse(res.stdout)).toEqual(list);
  });

  it('omits misleading start/end dates for past recurring series without occurrences', async () => {
    const pastSeries = sampleWindow({
      state: 'past',
      starts_at: '2026-01-04T00:00:00.000Z',
      ends_at: '2026-01-04T02:00:00.000Z',
      recurrence: { freq: 'weekly', interval: 1, weekdays: [7], count: 10 },
      current_occurrence: null,
      next_occurrences: [],
    });
    const res = await cli(
      () => ({ body: [pastSeries] }),
      ['maintenance-windows', 'list', '--state', 'past'],
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('—');
    expect(res.stdout).not.toContain('2026-01-04');
  });

  it('rejects invalid --state before any network request', async () => {
    const res = await cli(
      () => ({ body: [] }),
      ['maintenance-windows', 'list', '--state', 'broken'],
    );
    expect(res.code).toBe(2);
    expect(server?.requests ?? []).toHaveLength(0);
  });

  it('fetches one maintenance window by id', async () => {
    const item = sampleWindow();
    const res = await cli(
      () => ({ body: item }),
      ['maintenance-windows', 'get', '100001'],
    );
    expect(res.code).toBe(0);
    expect(server!.requests[0]?.path).toBe('/v1/maintenance-windows/100001');
    expect(JSON.parse(res.stdout)).toEqual(item);
  });

  it('starts an immediate one-off window with --all-servers in oldest project', async () => {
    const res = await cli(
      (r) => {
        if (r.method === 'GET' && r.path === '/v1/projects') {
          return {
            body: [
              { id: 100002, name: 'Second' },
              { id: 100000, name: 'Oldest' },
            ],
          };
        }
        if (r.method === 'GET' && r.path === '/v1/servers?project_id=100000') {
          return { body: [{ id: 11 }, { id: 12 }] };
        }
        return { status: 201, body: sampleWindow({ id: 100009 }) };
      },
      [
        'maintenance-windows',
        'start',
        '--title',
        'Deploy window',
        '--all-servers',
        '--for',
        '45m',
        '--json',
      ],
    );
    expect(res.code).toBe(0);
    const post = server!.requests.find((r) => r.method === 'POST');
    expect(post?.path).toBe('/v1/maintenance-windows');
    const body = post?.body as Record<string, unknown>;
    expect(body.project_id).toBe(100000);
    expect(body.server_ids).toEqual([11, 12]);
    expect(body.title).toBe('Deploy window');
    const spanMs =
      Date.parse(body.ends_at as string) - Date.parse(body.starts_at as string);
    expect(spanMs).toBe(45 * 60 * 1000);
  });

  it('creates a recurring window and validates options before network', async () => {
    const okRes = await cli(
      () => ({ status: 201, body: sampleWindow() }),
      [
        'maintenance-windows',
        'create',
        '--title',
        'Weekly DB',
        '--starts-at',
        '2026-12-13T03:00:00+03:00',
        '--for',
        '2h',
        '--timezone',
        'Europe/Moscow',
        '--servers',
        '1,2',
        '--freq',
        'weekly',
        '--interval',
        '2',
        '--weekdays',
        '7,7',
        '--count',
        '10',
        '--json',
      ],
    );
    expect(okRes.code).toBe(0);
    expect(server!.requests[0]?.body).toEqual({
      title: 'Weekly DB',
      starts_at: '2026-12-13T00:00:00.000Z',
      ends_at: '2026-12-13T02:00:00.000Z',
      timezone: 'Europe/Moscow',
      recurrence: {
        freq: 'weekly',
        interval: 2,
        weekdays: [7],
        count: 10,
      },
      server_ids: [1, 2],
    });

    await server!.close();
    server = undefined;

    for (const badArgs of [
      // Missing --ends-at / --for
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--servers',
        '1',
      ],
      // Both --ends-at and --for
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--ends-at',
        '2026-12-13T04:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
      ],
      // Exceeds 90 days
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T00:00:00Z',
        '--for',
        '2200h',
        '--servers',
        '1',
      ],
      // Interval out of bounds for monthly
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T00:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
        '--freq',
        'monthly',
        '--interval',
        '13',
      ],
      // --weekdays without weekly
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T00:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
        '--freq',
        'daily',
        '--weekdays',
        '1',
      ],
      // Recurrence options without --freq
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T00:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
        '--count',
        '5',
      ],
      // Empty --servers combined with --all-servers
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T00:00:00Z',
        '--for',
        '1h',
        '--servers',
        '',
        '--all-servers',
      ],
      // Nonexistent calendar date (Feb 30)
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2027-02-30T03:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
      ],
      // Datetime without timezone offset or Z
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00',
        '--for',
        '1h',
        '--servers',
        '1',
      ],
      // Title longer than 255 characters
      [
        'maintenance-windows',
        'create',
        '--title',
        'a'.repeat(256),
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
      ],
      // Empty or invalid IANA timezone
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--timezone',
        '',
        '--servers',
        '1',
      ],
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--timezone',
        'Europe/Mosco',
        '--servers',
        '1',
      ],
      // Invalid --until calendar date and --until before anchor local date
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--servers',
        '1',
        '--freq',
        'daily',
        '--until',
        '2027-02-30',
      ],
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00+03:00',
        '--for',
        '1h',
        '--timezone',
        'Europe/Moscow',
        '--servers',
        '1',
        '--freq',
        'daily',
        '--until',
        '2026-12-12',
      ],
      // --weekdays missing anchor weekday (Sunday=7 in Europe/Moscow)
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00+03:00',
        '--for',
        '1h',
        '--timezone',
        'Europe/Moscow',
        '--servers',
        '1',
        '--freq',
        'weekly',
        '--weekdays',
        '1',
      ],
      // More than 1000 server IDs
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--servers',
        Array.from({ length: 1001 }, (_, i) => i + 1).join(','),
      ],
    ]) {
      const bad = await cli(() => ({ body: {} }), badArgs);
      expect(bad.code).toBe(2);
      expect(server?.requests ?? []).toHaveLength(0);
      await server?.close();
      server = undefined;
    }

    // Rejects --all-servers when project exceeds 1000 servers
    const tooManyAll = await cli(
      () => ({
        body: Array.from({ length: 1001 }, (_, i) => ({ id: i + 1 })),
      }),
      [
        'maintenance-windows',
        'create',
        '--title',
        'X',
        '--starts-at',
        '2026-12-13T03:00:00Z',
        '--for',
        '1h',
        '--project',
        '100000',
        '--all-servers',
      ],
    );
    expect(tooManyAll.code).toBe(2);
    expect(server!.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('updates a window partially, supports --no-recurrence, and rejects empty patch', async () => {
    const empty = await cli(
      () => ({ body: {} }),
      ['maintenance-windows', 'update', '100001'],
    );
    expect(empty.code).toBe(2);
    expect(server?.requests ?? []).toHaveLength(0);
    await server?.close();
    server = undefined;

    const res = await cli(
      () => ({ body: sampleWindow({ title: 'Renamed' }) }),
      [
        'maintenance-windows',
        'update',
        '100001',
        '--title',
        'Renamed',
        '--no-recurrence',
        '--json',
      ],
    );
    expect(res.code).toBe(0);
    expect(server!.requests[0]?.method).toBe('PATCH');
    expect(server!.requests[0]?.path).toBe('/v1/maintenance-windows/100001');
    expect(server!.requests[0]?.body).toEqual({
      title: 'Renamed',
      recurrence: null,
    });
  });

  it('ends and deletes a window (requiring --yes non-interactively)', async () => {
    const endRes = await cli(
      () => ({ body: sampleWindow({ state: 'past' }) }),
      ['maintenance-windows', 'end', '100001', '--json'],
    );
    expect(endRes.code).toBe(0);
    expect(server!.requests[0]?.method).toBe('POST');
    expect(server!.requests[0]?.path).toBe(
      '/v1/maintenance-windows/100001/end-now',
    );
    await server!.close();
    server = undefined;

    const refused = await cli(
      () => ({ body: sampleWindow() }),
      ['maintenance-windows', 'delete', '100001'],
    );
    expect(refused.code).toBe(2);
    expect(server!.requests.map((r) => r.method)).toEqual(['GET']);
    await server!.close();
    server = undefined;

    const deleted = await cli(
      (r) => (r.method === 'GET' ? { body: sampleWindow() } : { status: 204 }),
      ['maintenance-windows', 'delete', '100001', '--yes', '--json'],
    );
    expect(deleted.code).toBe(0);
    expect(server!.requests.map((r) => r.method)).toEqual(['GET', 'DELETE']);
    expect(JSON.parse(deleted.stdout)).toEqual({ deleted: true, id: 100001 });
  });
});
