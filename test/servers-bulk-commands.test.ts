import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runCli,
  startFakeApi,
  tempDir,
  type FakeApi,
  type Handler,
} from './helpers/fake-api.js';

let server: FakeApi | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function cli(handler: Handler, args: string[], stdinText?: string) {
  server ??= await startFakeApi(handler);
  return runCli(
    args,
    {
      STATUSER_API_URL: server.url,
      STATUSER_API_KEY: 'test-key',
    },
    stdinText,
  );
}

const currentPlanBody = {
  features: {
    available_locations: ['msk-1', 'spb-1'],
  },
};

describe('servers import', { timeout: 30_000 }, () => {
  it('supports --dry-run (showing effective TCP ports) without hitting the API', async () => {
    const file = join(tempDir(), 'tcp.csv');
    writeFileSync(
      file,
      'host,port,name\ndb.example.com,5432,DB\ncache.example.com,,Cache\n',
    );
    const res = await cli(
      () => ({ status: 500 }),
      [
        '--json',
        'servers',
        'import',
        file,
        '--protocol',
        'tcp',
        '--port',
        '6379',
        '--project',
        '100',
        '--dry-run',
      ],
    );
    expect(res.code).toBe(0);
    expect(server!.requests).toHaveLength(0);
    expect(JSON.parse(res.stdout)).toEqual({
      dry_run: true,
      protocol: 'tcp',
      count: 2,
      batches: 1,
      items: [
        { host: 'db.example.com', name: 'DB', port: 5432 },
        { host: 'cache.example.com', name: 'Cache', port: 6379 },
      ],
    });
  });

  it('uses GET by default for keyword and sends available_locations when --regions is omitted', async () => {
    const res = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/billing/current-plan') {
          return { body: currentPlanBody };
        }
        return {
          status: 201,
          body: {
            created_count: 1,
            skipped_duplicate_count: 0,
            skipped_quota_count: 0,
            error_count: 0,
            results: [
              {
                index: 0,
                host: 'https://example.com',
                status: 'created',
                server_id: 77,
              },
            ],
          },
        };
      },
      [
        '--json',
        'servers',
        'import',
        '-',
        '--protocol',
        'keyword',
        '--keyword',
        'Ready',
      ],
      'https://example.com\n',
    );
    expect(res.code).toBe(0);
    const bulkReq = server!.requests.find((r) => r.path === '/v1/servers/bulk');
    expect(bulkReq?.body).toMatchObject({
      protocol: 'keyword',
      http_method: 'get',
      keyword: 'Ready',
      keyword_mode: 'present',
      locations: ['msk-1', 'spb-1'],
    });
  });

  it('reads DNS hosts from stdin (omitting locations) and exits 0 when duplicates are skipped', async () => {
    const res = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/billing/current-plan') {
          return { body: currentPlanBody };
        }
        const items = (req.body as { items: Array<{ host: string }> }).items;
        return {
          status: 201,
          body: {
            created_count: 1,
            skipped_duplicate_count: 1,
            skipped_quota_count: 0,
            error_count: 0,
            results: [
              {
                index: 0,
                host: items[0]!.host,
                status: 'created',
                server_id: 501,
              },
              {
                index: 1,
                host: items[1]!.host,
                status: 'skipped_duplicate',
                error_code: 'server_conflict',
              },
            ],
          },
        };
      },
      [
        '--json',
        'servers',
        'import',
        '-',
        '--protocol',
        'dns',
        '--dns-types',
        'A,AAAA',
      ],
      'example.com\n_dmarc.example.com\n',
    );
    expect(res.code).toBe(0);
    expect(server!.requests).toHaveLength(1);
    expect(server!.requests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/servers/bulk',
      body: {
        protocol: 'dns',
        dns_record_types: ['A', 'AAAA'],
        request_timeout: 30,
        check_interval: 300,
        is_follow_redirects: false,
        is_ssl_check: false,
        is_domain_check: false,
        items: [{ host: 'example.com' }, { host: '_dmarc.example.com' }],
      },
    });
    expect(JSON.parse(res.stdout).created_count).toBe(1);
  });

  it('chunks >100 items across sequential /v1/servers/bulk batches with offset indices and exits 1 on quota/error', async () => {
    const hosts = Array.from(
      { length: 105 },
      (_, i) => `https://s${i}.example.com`,
    ).join('\n');

    const res = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/billing/current-plan') {
          return { body: currentPlanBody };
        }
        const items = (req.body as { items: Array<{ host: string }> }).items;
        const isSecondBatch = items.length === 5;
        return {
          status: 201,
          body: {
            created_count: isSecondBatch ? 4 : 100,
            skipped_duplicate_count: 0,
            skipped_quota_count: isSecondBatch ? 1 : 0,
            error_count: 0,
            results: items.map((item, idx) =>
              isSecondBatch && idx === 4
                ? {
                    index: idx,
                    host: item.host,
                    status: 'skipped_quota',
                    error_code: 'quota_exceeded',
                  }
                : {
                    index: idx,
                    host: item.host,
                    status: 'created',
                    server_id: 1000 + (isSecondBatch ? 100 + idx : idx),
                  },
            ),
          },
        };
      },
      ['--json', 'servers', 'import', '-'],
      hosts,
    );

    expect(res.code).toBe(1);
    const bulkReqs = server!.requests.filter(
      (r) => r.path === '/v1/servers/bulk',
    );
    expect(bulkReqs).toHaveLength(2);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.created_count).toBe(104);
    expect(parsed.skipped_quota_count).toBe(1);
    expect(parsed.results).toHaveLength(105);
    expect(parsed.results[104]).toMatchObject({
      index: 104,
      status: 'skipped_quota',
    });
  });

  it('shows TCP ports in plain result output and localizes empty error fallback', async () => {
    const res = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/billing/current-plan') {
          return { body: currentPlanBody };
        }
        return {
          status: 201,
          body: {
            created_count: 1,
            skipped_duplicate_count: 0,
            skipped_quota_count: 0,
            error_count: 1,
            results: [
              {
                index: 0,
                host: 'db.example.com',
                port: 443,
                status: 'created',
                server_id: 10,
              },
              {
                index: 1,
                host: 'db.example.com',
                port: 8443,
                status: 'error',
              },
            ],
          },
        };
      },
      ['servers', 'import', '-', '--protocol', 'tcp'],
      'db.example.com:443\ndb.example.com:8443\n',
    );

    expect(res.code).toBe(1);
    expect(res.stdout).toContain('+ db.example.com:443 (#10)');
    expect(res.stdout).toContain('× db.example.com:8443 (unknown error)');
  });

  it('rejects incompatible flags, missing required flags, and hides raw CSV line content on parse errors', async () => {
    const missingKw = await cli(
      () => ({ status: 500 }),
      ['servers', 'import', '-', '--protocol', 'keyword'],
      'https://example.com\n',
    );
    expect(missingKw.code).toBe(2);

    const incompatibleKw = await cli(
      () => ({ status: 500 }),
      ['servers', 'import', '-', '--keyword', 'Ready'],
      'https://example.com\n',
    );
    expect(incompatibleKw.code).toBe(2);

    const incompatibleSsl = await cli(
      () => ({ status: 500 }),
      ['servers', 'import', '-', '--ssl'],
      '1.1.1.1\n',
    );
    expect(incompatibleSsl.code).toBe(2);

    const secretLineRes = await cli(
      () => ({ status: 500 }),
      ['servers', 'import', '-', '--protocol', 'http'],
      'host,name,token\ninvalid_host,Shop,super-secret-value\n',
    );
    expect(secretLineRes.code).toBe(2);
    expect(secretLineRes.stderr).toContain('Line 2:');
    expect(secretLineRes.stderr).not.toContain('super-secret-value');
    expect(server!.requests).toHaveLength(0);
  });
});

describe('servers move', { timeout: 30_000 }, () => {
  const sampleServers = [
    {
      id: 1,
      project_id: 100,
      name: 'Web',
      protocol: 'http',
      host: 'https://a.com',
      status: 'online',
    },
    {
      id: 2,
      project_id: 100,
      name: 'DB',
      protocol: 'tcp',
      host: 'db.com',
      status: 'online',
    },
    {
      id: 3,
      project_id: 200,
      name: 'Already',
      protocol: 'http',
      host: 'https://b.com',
      status: 'online',
    },
  ];
  const sampleProjects = [
    { id: 100, name: 'Default' },
    { id: 200, name: 'Prod' },
  ];

  it('validates target selection and ID format before checking auth or sending API requests', async () => {
    const noTargets = await runCli(['servers', 'move', '--to', '200'], {
      STATUSER_API_KEY: '',
    });
    expect(noTargets.code).toBe(2);

    const badId = await runCli(['servers', 'move', 'abc', '--to', '200'], {
      STATUSER_API_KEY: '',
    });
    expect(badId.code).toBe(2);
  });

  it('moves servers filtered by --project and --protocol, skipping ones already in target project', async () => {
    const res = await cli(
      (req) => {
        if (req.method === 'GET' && req.path.startsWith('/v1/servers')) {
          const list = req.path.includes('project_id=100')
            ? sampleServers.filter((s) => s.project_id === 100)
            : sampleServers;
          return { body: list };
        }
        if (req.method === 'GET' && req.path === '/v1/projects') {
          return { body: sampleProjects };
        }
        return { body: { id: 1, project_id: 200 } };
      },
      [
        '--json',
        'servers',
        'move',
        '--project',
        '100',
        '--protocol',
        'http',
        '--to',
        '200',
      ],
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      done: [1],
      skipped: [],
      failed: [],
    });
    const patches = server!.requests.filter((r) => r.method === 'PATCH');
    expect(patches).toEqual([
      {
        method: 'PATCH',
        path: '/v1/servers/1',
        headers: patches[0]!.headers,
        body: { project_id: 200 },
      },
    ]);
  });

  it('skips servers already in --to project and validates target project existence before writing', async () => {
    const okRes = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/servers') {
          return { body: sampleServers };
        }
        if (req.method === 'GET' && req.path === '/v1/projects') {
          return { body: sampleProjects };
        }
        return { body: {} };
      },
      ['--json', 'servers', 'move', '1', '3', '--to', '200'],
    );
    expect(okRes.code).toBe(0);
    expect(JSON.parse(okRes.stdout)).toEqual({
      done: [1],
      skipped: [3],
      failed: [],
    });

    server!.requests.length = 0;
    const missingProjectRes = await cli(
      (req) => {
        if (req.method === 'GET' && req.path === '/v1/servers') {
          return { body: sampleServers };
        }
        return { body: sampleProjects };
      },
      ['servers', 'move', '1', '--to', '999'],
    );
    expect(missingProjectRes.code).toBe(1);
    expect(server!.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('supports --dry-run without modifying any server', async () => {
    const res = await cli(
      (req) =>
        req.path === '/v1/projects'
          ? { body: sampleProjects }
          : { body: sampleServers },
      ['--json', 'servers', 'move', '1', '3', '--to', '200', '--dry-run'],
    );
    expect(res.code).toBe(0);
    expect(server!.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
    expect(JSON.parse(res.stdout)).toEqual({
      dry_run: true,
      to_project_id: 200,
      planned: [
        { id: 1, name: 'Web', from_project_id: 100, skipped: false },
        { id: 3, name: 'Already', from_project_id: 200, skipped: true },
      ],
    });
  });
});
