import { describe, expect, it } from 'vitest';
import {
  BULK_BATCH_SIZE,
  chunkItems,
  parseBulkImportText,
} from '../src/servers-bulk/parse.js';
import { parseServersSection } from '../src/servers-config/parse.js';

describe('parseBulkImportText', () => {
  it('parses UTF-8 BOM, headers (EN & RU), comments, and quoted names', () => {
    const csv = [
      '\uFEFF# production endpoints',
      'url,title',
      'https://shop.example.com,"Shop, Main"',
      '# "unmatched quote in comment',
      'https://api.example.com/health?a=1;b=2,API',
    ].join('\n');

    const res = parseBulkImportText(csv, {});
    expect(res.protocol).toBe('http');
    expect(res.errors).toEqual([]);
    expect(res.items).toEqual([
      {
        lineNumber: 3,
        host: 'https://shop.example.com',
        name: 'Shop, Main',
      },
      {
        lineNumber: 5,
        host: 'https://api.example.com/health?a=1;b=2',
        name: 'API',
      },
    ]);
  });

  it('keeps headerless CSV names with paths and splits semicolon columns consistently', () => {
    const commaCsv = 'https://a.com,A\nhttps://b.com/health,B';
    const res1 = parseBulkImportText(commaCsv, {});
    expect(res1.protocol).toBe('http');
    expect(res1.errors).toEqual([]);
    expect(res1.items).toEqual([
      { lineNumber: 1, host: 'https://a.com', name: 'A' },
      { lineNumber: 2, host: 'https://b.com/health', name: 'B' },
    ]);

    const semiCsv = 'https://a.com;API';
    const res2 = parseBulkImportText(semiCsv, {});
    expect(res2.protocol).toBe('http');
    expect(res2.errors).toEqual([]);
    expect(res2.items).toEqual([
      { lineNumber: 1, host: 'https://a.com', name: 'API' },
    ]);

    const quotedAfterPath = parseBulkImportText(
      'https://a.com/health,"Shop"',
      {},
    );
    expect(quotedAfterPath.protocol).toBe('http');
    expect(quotedAfterPath.errors).toEqual([]);
    expect(quotedAfterPath.items).toEqual([
      { lineNumber: 1, host: 'https://a.com/health', name: 'Shop' },
    ]);

    const singleColHeader = parseBulkImportText('host\nhttps://a.com', {});
    expect(singleColHeader.protocol).toBe('http');
    expect(singleColHeader.errors).toEqual([]);
    expect(singleColHeader.items).toEqual([
      { lineNumber: 2, host: 'https://a.com' },
    ]);

    const mixedTxtAndInline = parseBulkImportText(
      'https://a.com/?next=x,https://b.com\nhttps://foo.com, https://bar.com',
      {},
    );
    expect(mixedTxtAndInline.protocol).toBe('http');
    expect(mixedTxtAndInline.errors).toEqual([]);
    expect(mixedTxtAndInline.items).toEqual([
      { lineNumber: 1, host: 'https://a.com/?next=x,https://b.com' },
      { lineNumber: 2, host: 'https://foo.com' },
      { lineNumber: 2, host: 'https://bar.com' },
    ]);

    const tcpTrailingComma = parseBulkImportText('db.example.com,5432,', {
      protocol: 'tcp',
    });
    expect(tcpTrailingComma.errors).toEqual([]);
    expect(tcpTrailingComma.items).toEqual([
      { lineNumber: 1, host: 'db.example.com', port: 5432 },
    ]);
  });

  it('preserves trailing punctuation and path/query commas or semicolons in line-separated TXT lists', () => {
    const txt = [
      'https://a.com/path;',
      'https://b.com/path,',
      'https://c.com/?next=x,https://d.com',
      'https://example.com/products;version=2',
      'https://example.com/a,b',
    ].join('\n');
    const res = parseBulkImportText(txt, { protocol: 'http' });
    expect(res.errors).toEqual([]);
    expect(res.items).toEqual([
      { lineNumber: 1, host: 'https://a.com/path;' },
      { lineNumber: 2, host: 'https://b.com/path,' },
      { lineNumber: 3, host: 'https://c.com/?next=x,https://d.com' },
      { lineNumber: 4, host: 'https://example.com/products;version=2' },
      { lineNumber: 5, host: 'https://example.com/a,b' },
    ]);
  });

  it('rejects unclosed quotes, broken header quotes, and extra columns instead of silently corrupting lines', () => {
    const unclosed = 'host,name\nhttps://a.com,"bad\nhttps://b.com,B';
    const res1 = parseBulkImportText(unclosed, {});
    expect(res1.errors.length).toBeGreaterThan(0);

    const brokenHeader = 'host,na"me\nhttps://a.com,Shop';
    const resHeader = parseBulkImportText(brokenHeader, {});
    expect(resHeader.items).toEqual([]);
    expect(resHeader.errors.map((e) => e.lineNumber)).toEqual([1]);

    const extraCols = 'host,name\nhttps://a.com/a,b,API';
    const res2 = parseBulkImportText(extraCols, {});
    expect(res2.items).toEqual([]);
    expect(res2.errors.map((e) => e.lineNumber)).toEqual([2]);
  });

  it('does not expand quoted domain names or TCP 3-column rows into extra servers', () => {
    const quotedName = parseBulkImportText('https://a.com,"b.example.com"', {});
    expect(quotedName.protocol).toBe('http');
    expect(quotedName.errors).toEqual([]);
    expect(quotedName.items).toEqual([
      { lineNumber: 1, host: 'https://a.com', name: 'b.example.com' },
    ]);

    const tcpThreeCol = parseBulkImportText('db.com,443,"db.example.com"', {
      protocol: 'tcp',
    });
    expect(tcpThreeCol.errors).toEqual([]);
    expect(tcpThreeCol.items).toEqual([
      { lineNumber: 1, host: 'db.com', port: 443, name: 'db.example.com' },
    ]);
  });

  it('infers ping for plain IPs and refuses inference on mixed lists or explicit ports', () => {
    const ips = parseBulkImportText(
      '1.1.1.1, Cloudflare\n[2001:db8::1], v6',
      {},
    );
    expect(ips.protocol).toBe('ping');
    expect(ips.errors).toEqual([]);
    expect(ips.items).toEqual([
      { lineNumber: 1, host: '1.1.1.1', name: 'Cloudflare' },
      { lineNumber: 2, host: '[2001:db8::1]', name: 'v6' },
    ]);

    expect(
      parseBulkImportText('example.com\napi.example.com', {}).protocol,
    ).toBeNull();
    expect(
      parseBulkImportText('8.8.8.8,https://a.com/health', {}).protocol,
    ).toBeNull();
    expect(
      parseBulkImportText('https://example.com,2001:4860:4860::8888', {})
        .protocol,
    ).toBeNull();
    expect(
      parseBulkImportText('host,port\n8.8.8.8,443', {}).protocol,
    ).toBeNull();
    expect(
      parseBulkImportText('1.1.1.1\n8.8.8.8', { defaultPort: 443 }).protocol,
    ).toBeNull();
  });

  it('expands unquoted inline comma/semicolon-separated hosts', () => {
    const res = parseBulkImportText(
      'https://a.example.com, https://b.example.com\nhttps://c.example.com',
      {},
    );
    expect(res.protocol).toBe('http');
    expect(res.items).toEqual([
      { lineNumber: 1, host: 'https://a.example.com' },
      { lineNumber: 1, host: 'https://b.example.com' },
      { lineNumber: 2, host: 'https://c.example.com' },
    ]);
  });

  it('parses TCP ports consistently and catches conflicting ports, bad port columns, and URL paths', () => {
    const csv = [
      'хост;порт;название',
      'db.example.com;5432;Postgres',
      'redis.example.com:6379;;Redis',
      'web.example.com;;Shared port',
      '[2001:db8::10]:8443;;IPv6',
    ].join('\n');

    const res = parseBulkImportText(csv, {
      protocol: 'tcp',
      defaultPort: 443,
    });
    expect(res.errors).toEqual([]);
    expect(res.items).toEqual([
      { lineNumber: 2, host: 'db.example.com', name: 'Postgres', port: 5432 },
      { lineNumber: 3, host: 'redis.example.com', name: 'Redis', port: 6379 },
      { lineNumber: 4, host: 'web.example.com', name: 'Shared port' },
      { lineNumber: 5, host: '[2001:db8::10]', name: 'IPv6', port: 8443 },
    ]);

    const badTcp = parseBulkImportText(
      [
        'db.example.com:80,443,Web',
        'db.example.com,abc,Postgres',
        'https://db.example.com:8443/health',
      ].join('\n'),
      { protocol: 'tcp', defaultPort: 22 },
    );
    expect(badTcp.items).toEqual([]);
    expect(badTcp.errors.map((e) => e.lineNumber)).toEqual([1, 2, 3]);
  });

  it('supports DNS underscore service labels, validates DNS port range, and blocks scoped link-local IPv6', () => {
    const dns = parseBulkImportText(
      '_dmarc.example.com\n_dmarc.example.com:99999\n_dmarc.example.com:0',
      { protocol: 'dns' },
    );
    expect(dns.items.map((i) => i.host)).toEqual(['_dmarc.example.com']);
    expect(dns.errors.map((e) => e.lineNumber)).toEqual([2, 3]);

    const dnsConfig = parseServersSection(
      [
        {
          name: 'DMARC',
          protocol: 'dns',
          host: '_dmarc.example.com',
          dns_record_types: ['TXT'],
        },
      ],
      {},
      (msg) => {
        throw new Error(msg);
      },
    );
    expect(dnsConfig[0]!.fields.host).toBe('_dmarc.example.com');

    const scopedV6 = parseBulkImportText('[fe80::1%eth0]', {
      protocol: 'ping',
    });
    expect(scopedV6.items).toEqual([]);
    expect(scopedV6.errors).toHaveLength(1);
  });
});

describe('chunkItems', () => {
  it('splits large lists into chunks of BULK_BATCH_SIZE (100)', () => {
    const list = Array.from({ length: BULK_BATCH_SIZE + 25 }, (_, i) => i);
    const chunks = chunkItems(list);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(BULK_BATCH_SIZE);
    expect(chunks[1]).toHaveLength(25);
  });
});
