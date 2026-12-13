import type { Command } from 'commander';
import { authedClient, globalOptions } from '../context.js';
import { CliError, ExitCode, StatuserApiError } from '../errors.js';
import type { components } from '../generated/openapi.js';
import { t } from '../i18n.js';
import { printErr, printJson, printLine } from '../output.js';
import { SCENARIO_LOCATIONS } from '../scenarios/config.js';
import {
  BULK_BATCH_SIZE,
  BULK_PROTOCOLS,
  chunkItems,
  parseBulkImportText,
  type BulkProtocol,
} from '../servers-bulk/parse.js';
import { fieldsFor } from '../servers-config/fields.js';
import {
  DNS_TYPES,
  HTTP_METHODS,
  SUCCESS_CODE,
  SUCCESS_CODES_MAX,
} from '../servers-config/parse.js';
import { textLength } from '../text-length.js';
import { readInput } from './api.js';
import { parseId } from './servers.js';

type CurrentPlan = components['schemas']['CurrentPlanResponseDto'];
type BulkCreateDto = components['schemas']['BulkCreateServersDto'];
type BulkCreateItemDto = components['schemas']['BulkCreateServerItemDto'];
type BulkCreateResponse = components['schemas']['BulkCreateServersResponseDto'];
type BulkCreateResultItem =
  components['schemas']['BulkCreateServerResultItemDto'];

interface ImportOptions {
  protocol?: string;
  project?: number;
  port?: number;
  httpMethod?: string;
  body?: string;
  keyword?: string;
  keywordAbsent?: boolean;
  dnsTypes?: string;
  interval?: number;
  timeout?: number;
  regions?: string;
  confirmDelay?: number;
  ssl?: boolean;
  domain?: boolean;
  blocklist?: boolean;
  latencyAlert?: number;
  followRedirects: boolean;
  successCodes?: string;
  dryRun?: boolean;
}

export function registerServersImport(servers: Command): void {
  servers
    .command('import')
    .description(t.cmdServersImport)
    .argument('<file>', t.argImportFile)
    .option('--protocol <protocol>', t.optImportProtocol)
    .option('--project <id>', t.optProject, parseId)
    .option('--port <port>', t.optPort, parseIntStrict('--port', 1, 65_535))
    .option('--http-method <method>', t.optHttpMethod)
    .option('--body <text>', t.optHttpBody)
    .option('--keyword <word>', t.optKeyword)
    .option('--keyword-absent', t.optKeywordAbsent)
    .option('--dns-types <types>', t.optDnsTypes)
    .option(
      '--interval <seconds>',
      t.optInterval,
      parseIntStrict('--interval', 60, 3600),
    )
    .option(
      '--timeout <seconds>',
      t.optRequestTimeout,
      parseIntStrict('--timeout', 1, 60),
    )
    .option('--regions <codes>', t.optRegions)
    .option(
      '--confirm-delay <seconds>',
      t.optConfirmDelay,
      parseIntStrict('--confirm-delay', 0, 3600),
    )
    .option('--ssl', t.optSsl)
    .option('--no-ssl', t.optNoSsl)
    .option('--domain', t.optDomain)
    .option('--no-domain', t.optNoDomain)
    .option('--blocklist', t.optBlocklist)
    .option('--no-blocklist', t.optNoBlocklist)
    .option(
      '--latency-alert <ms>',
      t.optLatencyAlert,
      parseIntStrict('--latency-alert', 50, 60_000),
    )
    .option('--no-follow-redirects', t.optNoFollowRedirects)
    .option('--success-codes <codes>', t.optSuccessCodes)
    .option('--dry-run', t.optDryRun)
    .action(async (file: string, opts: ImportOptions, command: Command) => {
      const requestedProtocol = opts.protocol
        ? parseBulkProtocol(opts.protocol)
        : undefined;
      const rawText = await readInput(file).catch(() => {
        throw new CliError(t.configNotFound(file), ExitCode.Usage);
      });

      const parsed = parseBulkImportText(rawText, {
        protocol: requestedProtocol,
        defaultPort: opts.port,
      });

      if (parsed.errors.length) {
        for (const err of parsed.errors) {
          printErr(t.importLineError(err.lineNumber, err.message));
        }
        throw new CliError(
          t.importParseFailed(parsed.errors.length),
          ExitCode.Usage,
        );
      }

      if (!parsed.items.length) {
        if (!parsed.protocol && rawText.trim()) {
          throw new CliError(t.importProtocolNeeded, ExitCode.Usage);
        }
        throw new CliError(t.importEmpty(file), ExitCode.Usage);
      }

      if (!parsed.protocol) {
        throw new CliError(t.importProtocolNeeded, ExitCode.Usage);
      }

      const protocol = parsed.protocol;
      checkProtocolOptions(protocol, opts, command);
      const shared = buildSharedSettings(protocol, opts);
      const items: BulkCreateItemDto[] = parsed.items.map((item) => ({
        host: item.host,
        ...(item.name !== undefined ? { name: item.name } : undefined),
        ...(item.port !== undefined ? { port: item.port } : undefined),
      }));
      const batches = chunkItems(items, BULK_BATCH_SIZE);
      const json = globalOptions(command).json;

      if (opts.dryRun) {
        if (json) {
          printJson({
            dry_run: true,
            protocol,
            count: items.length,
            batches: batches.length,
            items: items.map((item) => {
              const effPort = effectiveItemPort(protocol, item.port, opts.port);
              return effPort !== undefined ? { ...item, port: effPort } : item;
            }),
          });
        } else {
          for (const item of items) {
            const effPort = effectiveItemPort(protocol, item.port, opts.port);
            const target = formatHostWithPort(item.host, effPort);
            const namePart = item.name ? ` — ${item.name}` : '';
            printLine(`  + ${target}${namePart}`);
          }
          printLine(
            t.importBatchSummaryDryRun(items.length, batches.length, protocol),
          );
          printLine(t.deployDryRunDone);
        }
        return;
      }

      const { client } = await authedClient(command);
      if (!shared.locations && fieldsFor(protocol).includes('locations')) {
        const current = await client.call<CurrentPlan>({
          method: 'GET',
          path: '/v1/billing/current-plan',
        });
        shared.locations = current.features
          .available_locations as BulkCreateDto['locations'];
      }

      const results: BulkCreateResultItem[] = [];
      let createdCount = 0;
      let duplicateCount = 0;
      let quotaCount = 0;
      let errorCount = 0;
      let offset = 0;
      let doneBatches = 0;
      let aborted: string | undefined;

      for (const batch of batches) {
        const body: BulkCreateDto = { ...shared, items: batch };
        try {
          const response = await client.call<BulkCreateResponse>({
            method: 'POST',
            path: '/v1/servers/bulk',
            body,
          });
          createdCount += response.created_count;
          duplicateCount += response.skipped_duplicate_count;
          quotaCount += response.skipped_quota_count;
          errorCount += response.error_count;
          for (const row of response.results) {
            results.push({ ...row, index: offset + row.index });
          }
          offset += batch.length;
          doneBatches += 1;
        } catch (err) {
          if (!doneBatches) throw err;
          if (err instanceof StatuserApiError && err.status === 401) {
            aborted = 'unauthorized';
            printErr(t.unauthorized);
            process.exitCode = ExitCode.Auth;
          } else {
            const message =
              err instanceof StatuserApiError
                ? err.format()
                : err instanceof Error
                  ? err.message
                  : String(err);
            aborted = message;
            printErr(t.importPartialAborted(doneBatches, message));
            process.exitCode = ExitCode.Failure;
          }
          break;
        }
      }

      const aggregated: BulkCreateResponse & { aborted?: string } = {
        created_count: createdCount,
        skipped_duplicate_count: duplicateCount,
        skipped_quota_count: quotaCount,
        error_count: errorCount,
        ...(aborted ? { aborted } : undefined),
        results,
      };

      if (json) {
        printJson(aggregated);
      } else {
        for (const row of results) {
          printLine(formatResultLine(row));
        }
        printLine(
          t.importSummary(createdCount, duplicateCount, quotaCount, errorCount),
        );
      }

      if (!aborted && (errorCount > 0 || quotaCount > 0)) {
        process.exitCode = ExitCode.Failure;
      }
    });
}

function checkProtocolOptions(
  protocol: BulkProtocol,
  opts: ImportOptions,
  command: Command,
): void {
  const allowed = new Set(fieldsFor(protocol));
  const checks: Array<[boolean, string, string]> = [
    [opts.port !== undefined, '--port', 'port'],
    [opts.httpMethod !== undefined, '--http-method', 'http_method'],
    [opts.body !== undefined, '--body', 'body'],
    [opts.keyword !== undefined, '--keyword', 'keyword'],
    [opts.keywordAbsent === true, '--keyword-absent', 'keyword_mode'],
    [opts.dnsTypes !== undefined, '--dns-types', 'dns_record_types'],
    [opts.timeout !== undefined, '--timeout', 'request_timeout'],
    [opts.regions !== undefined, '--regions', 'locations'],
    [
      opts.confirmDelay !== undefined,
      '--confirm-delay',
      'incident_confirm_delay',
    ],
    [opts.latencyAlert !== undefined, '--latency-alert', 'latency_trigger_ms'],
    [opts.successCodes !== undefined, '--success-codes', 'success_http_codes'],
    [
      command.getOptionValueSource('followRedirects') === 'cli',
      '--no-follow-redirects',
      'is_follow_redirects',
    ],
    [
      command.getOptionValueSource('ssl') === 'cli',
      opts.ssl ? '--ssl' : '--no-ssl',
      'is_ssl_check',
    ],
    [
      command.getOptionValueSource('domain') === 'cli',
      opts.domain ? '--domain' : '--no-domain',
      'is_domain_check',
    ],
    [
      command.getOptionValueSource('blocklist') === 'cli',
      opts.blocklist ? '--blocklist' : '--no-blocklist',
      'is_blocklist_check',
    ],
  ];
  for (const [isSet, flag, field] of checks) {
    if (isSet && !allowed.has(field)) {
      usage(t.importOptionNotUsed(flag, protocol));
    }
  }
}

function buildSharedSettings(
  protocol: BulkProtocol,
  opts: ImportOptions,
): Omit<BulkCreateDto, 'items'> {
  const isHttpLike = protocol === 'http' || protocol === 'keyword';
  let httpMethod: BulkCreateDto['http_method'];
  if (opts.httpMethod !== undefined) {
    if (!HTTP_METHODS.includes(opts.httpMethod as never)) {
      usage(`--http-method: ${t.cfgOneOf(HTTP_METHODS.join(', '))}`);
    }
    httpMethod = opts.httpMethod as BulkCreateDto['http_method'];
  } else if (protocol === 'keyword') {
    // HEAD has no response body to search the keyword in.
    httpMethod = 'get';
  } else if (protocol === 'http') {
    httpMethod = 'head';
  }

  let keyword: string | undefined;
  let keywordMode: BulkCreateDto['keyword_mode'];
  if (protocol === 'keyword') {
    keyword = opts.keyword?.trim();
    if (!keyword) usage(t.importKeywordRequired);
    if (textLength(keyword) > 256) usage(`--keyword: ${t.cfgMaxLength(256)}`);
    keywordMode = opts.keywordAbsent ? 'absent' : 'present';
  }

  let dnsRecordTypes: BulkCreateDto['dns_record_types'];
  if (protocol === 'dns') {
    const types = splitCsv(opts.dnsTypes).map((s) => s.toUpperCase());
    if (!types.length) usage(t.importDnsTypesRequired);
    for (const type of types) {
      if (!DNS_TYPES.includes(type as (typeof DNS_TYPES)[number])) {
        usage(`--dns-types: ${t.cfgListOf(DNS_TYPES.join(', '))}`);
      }
    }
    dnsRecordTypes = types as BulkCreateDto['dns_record_types'];
  }

  let locations: BulkCreateDto['locations'];
  if (opts.regions !== undefined) {
    const codes = splitCsv(opts.regions);
    if (!codes.length) usage(t.regionsEmpty);
    for (const region of codes) {
      if (!SCENARIO_LOCATIONS.includes(region as never)) {
        usage(t.regionInvalid(region));
      }
    }
    locations = codes as BulkCreateDto['locations'];
  }

  let successHttpCodes: string[] | undefined;
  if (opts.successCodes !== undefined) {
    const codes = splitCsv(opts.successCodes).map((c) => c.toLowerCase());
    if (
      !codes.length ||
      codes.length > SUCCESS_CODES_MAX ||
      codes.some((c) => !SUCCESS_CODE.test(c))
    ) {
      usage(`--success-codes: ${t.cfgSuccessCodes(SUCCESS_CODES_MAX)}`);
    }
    successHttpCodes = codes;
  }

  return {
    ...(opts.project !== undefined ? { project_id: opts.project } : undefined),
    protocol,
    ...(opts.port !== undefined && protocol === 'tcp'
      ? { port: opts.port }
      : undefined),
    ...(httpMethod ? { http_method: httpMethod } : undefined),
    ...(opts.body !== undefined && isHttpLike
      ? { body: opts.body }
      : undefined),
    ...(keyword !== undefined
      ? { keyword, keyword_mode: keywordMode }
      : undefined),
    is_follow_redirects: isHttpLike ? opts.followRedirects : false,
    ...(successHttpCodes && isHttpLike
      ? { success_http_codes: successHttpCodes }
      : undefined),
    request_timeout: opts.timeout ?? 30,
    check_interval: opts.interval ?? 300,
    ...(opts.confirmDelay !== undefined
      ? { incident_confirm_delay: opts.confirmDelay }
      : undefined),
    is_ssl_check: opts.ssl ?? false,
    is_domain_check: opts.domain ?? false,
    ...(opts.blocklist !== undefined
      ? { is_blocklist_check: opts.blocklist }
      : undefined),
    ...(opts.latencyAlert !== undefined
      ? {
          is_latency_alert_enabled: true,
          latency_trigger_ms: opts.latencyAlert,
        }
      : undefined),
    ...(locations ? { locations } : undefined),
    ...(dnsRecordTypes ? { dns_record_types: dnsRecordTypes } : undefined),
  };
}

function effectiveItemPort(
  protocol: BulkProtocol,
  itemPort: number | undefined,
  defaultPort: number | undefined,
): number | undefined {
  return protocol === 'tcp' ? (itemPort ?? defaultPort) : undefined;
}

function formatHostWithPort(
  host: string,
  port: number | null | undefined,
): string {
  if (!port) return host;
  return host.includes(':') && !host.startsWith('[')
    ? `[${host}]:${port}`
    : `${host}:${port}`;
}

function formatResultLine(row: BulkCreateResultItem): string {
  const target = formatHostWithPort(row.host, row.port);
  switch (row.status) {
    case 'created':
      return t.importRowCreated(target, row.server_id ?? 0);
    case 'skipped_duplicate':
      return t.importRowDuplicate(target);
    case 'skipped_quota':
      return t.importRowQuota(target);
    case 'error':
      return t.importRowError(
        target,
        row.message ?? row.error_code ?? t.importRowUnknownError,
      );
  }
}

function parseBulkProtocol(raw: string): BulkProtocol {
  if (!BULK_PROTOCOLS.includes(raw as BulkProtocol)) {
    usage(`--protocol: ${t.cfgOneOf(BULK_PROTOCOLS.join(', '))}`);
  }
  return raw as BulkProtocol;
}

function parseIntStrict(flag: string, min: number, max: number) {
  return (raw: string): number => {
    const value = Number(raw);
    if (!Number.isInteger(value)) usage(`${flag}: ${t.numberInvalid(raw)}`);
    if (value < min || value > max)
      usage(`${flag}: ${t.numberRange(min, max)}`);
    return value;
  };
}

function splitCsv(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function usage(message: string): never {
  throw new CliError(message, ExitCode.Usage);
}
