import { isIP } from 'node:net';
import { t } from '../i18n.js';
import { isForbiddenHost } from '../servers-config/forbidden-host.js';
import {
  HOST_PATTERN,
  isValidDnsHost,
} from '../servers-config/host-pattern.js';
import { textLength } from '../text-length.js';

export const BULK_PROTOCOLS = [
  'http',
  'ping',
  'tcp',
  'dns',
  'keyword',
] as const;
export type BulkProtocol = (typeof BULK_PROTOCOLS)[number];

export const BULK_BATCH_SIZE = 100;

export interface ParsedImportItem {
  lineNumber: number;
  host: string;
  name?: string;
  port?: number;
}

export interface ImportParseError {
  lineNumber: number;
  message: string;
}

export interface ParseBulkImportResult {
  protocol: BulkProtocol | null;
  items: ParsedImportItem[];
  errors: ImportParseError[];
}

interface CsvRecord {
  lineNumber: number;
  cells: string[];
  cellQuoted: boolean[];
  quoteError?: boolean;
}

interface HeaderMapping {
  columnCount: number;
  hostIndex: number;
  nameIndex: number | null;
  portIndex: number | null;
}

type Delimiter = '\t' | ';' | ',';

const HOST_MAX_LENGTH = 300;
const NAME_MAX_LENGTH = 150;

const HEADER_HOST_CELLS = new Set([
  'host',
  'hosts',
  'url',
  'urls',
  'domain',
  'domains',
  'server',
  'servers',
  'address',
  'target',
  'адрес',
  'адреса',
  'сайт',
  'сайты',
  'домен',
  'домены',
  'хост',
  'сервер',
  'серверы',
]);
const HEADER_PORT_CELLS = new Set(['port', 'порт']);
const HEADER_NAME_CELLS = new Set([
  'name',
  'title',
  'label',
  'comment',
  'description',
  'название',
  'имя',
  'комментарий',
  'описание',
]);
const HEADER_OTHER_CELLS = new Set(['protocol', 'протокол']);

export function chunkItems<T>(
  items: readonly T[],
  size = BULK_BATCH_SIZE,
): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function countDelimiterOutsideQuotes(line: string): Record<Delimiter, number> {
  const counts: Record<Delimiter, number> = { '\t': 0, ';': 0, ',': 0 };
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === '\t' || ch === ';' || ch === ',') counts[ch] += 1;
  }
  return counts;
}

function extractHeaderMapping(cells: string[]): HeaderMapping | null {
  if (!cells.length) return null;
  let hostIndex = -1;
  let portIndex: number | null = null;
  let nameIndex: number | null = null;
  let recognizedCount = 0;

  for (let i = 0; i < cells.length; i += 1) {
    const normalized = (cells[i] ?? '').trim().toLowerCase();
    if (!normalized) continue;
    if (HEADER_HOST_CELLS.has(normalized)) {
      if (hostIndex === -1) hostIndex = i;
      recognizedCount += 1;
    } else if (HEADER_PORT_CELLS.has(normalized)) {
      if (portIndex === null) portIndex = i;
      recognizedCount += 1;
    } else if (HEADER_NAME_CELLS.has(normalized)) {
      if (nameIndex === null) nameIndex = i;
      recognizedCount += 1;
    } else if (HEADER_OTHER_CELLS.has(normalized)) {
      recognizedCount += 1;
    }
  }

  if (hostIndex === -1) return null;
  if (cells.length > 1 && recognizedCount === 0) return null;
  if (cells.length > 1 && recognizedCount < cells.length) {
    const second = (cells[1] ?? '').trim().toLowerCase();
    if (
      second &&
      !HEADER_PORT_CELLS.has(second) &&
      !HEADER_NAME_CELLS.has(second) &&
      !HEADER_OTHER_CELLS.has(second)
    ) {
      return null;
    }
  }
  return {
    columnCount: cells.length,
    hostIndex,
    nameIndex,
    portIndex,
  };
}

function shouldKeepDelimiterInUrl(
  rawPrefix: string,
  restAfterSep: string,
  protectPath: boolean,
): boolean {
  const trimmedPrefix = rawPrefix.trim();
  if (!/^https?:\/\//i.test(trimmedPrefix) || trimmedPrefix.startsWith('"')) {
    return false;
  }
  const restTrimmedStart = restAfterSep.trimStart();
  if (restTrimmedStart.startsWith('"')) return false;

  // Keep a trailing `,` or `;` attached to a URL if nothing follows on this line.
  const lineRest = restAfterSep.split(/\r?\n/, 1)[0] ?? '';
  if (!lineRest.trim()) return true;

  const withoutScheme = trimmedPrefix.replace(/^https?:\/\//i, '');
  const nextChar = restAfterSep[0];
  if (nextChar !== undefined && /\s/.test(nextChar)) return false;

  return protectPath ? /[/?#]/.test(withoutScheme) : /[?#]/.test(withoutScheme);
}

/**
 * RFC 4180-style scanner that ignores `#` comment lines before quotes and
 * flags unclosed or mid-field quotes per record instead of merging lines.
 */
function parseCsvRecords(
  text: string,
  delimiter: Delimiter | null,
  protectHeaderlessUrl = false,
): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cellQuoted: boolean[] = [];
  let current = '';
  let inQuotes = false;
  let startedQuoted = false;
  let closedQuote = false;
  let hasContent = false;
  let quoteError = false;
  let recordLineNumber = 1;
  let currentLine = 1;

  const finishCell = () => {
    cells.push(current.trim());
    cellQuoted.push(startedQuoted);
    current = '';
    inQuotes = false;
    startedQuoted = false;
    closedQuote = false;
    hasContent = false;
  };

  const pushRecord = () => {
    finishCell();
    if (quoteError || cells.some((c) => c !== '')) {
      records.push({
        lineNumber: recordLineNumber,
        cells,
        cellQuoted,
        ...(quoteError ? { quoteError: true } : undefined),
      });
    }
    cells = [];
    cellQuoted = [];
    quoteError = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;

    if (
      !inQuotes &&
      !startedQuoted &&
      ch === '#' &&
      cells.length === 0 &&
      !hasContent
    ) {
      while (i < text.length && text[i] !== '\n') i += 1;
      current = '';
      hasContent = false;
      if (i < text.length && text[i] === '\n') currentLine += 1;
      recordLineNumber = currentLine;
      continue;
    }

    if (ch === '"') {
      if (inQuotes) {
        if (text[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else if (!hasContent && !startedQuoted) {
        inQuotes = true;
        startedQuoted = true;
        current = '';
      } else {
        // Bare quote inside an unquoted cell or reopened after closing quote.
        quoteError = true;
      }
      continue;
    }

    if (!inQuotes && delimiter && ch === delimiter) {
      if (
        protectHeaderlessUrl &&
        cells.length === 0 &&
        !startedQuoted &&
        shouldKeepDelimiterInUrl(current, text.slice(i + 1), false)
      ) {
        hasContent = true;
        current += ch;
        continue;
      }
      finishCell();
      continue;
    }

    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      pushRecord();
      currentLine += 1;
      recordLineNumber = currentLine;
      continue;
    }

    if (ch === '\n') currentLine += 1;

    if (inQuotes) {
      current += ch;
      continue;
    }

    if (closedQuote) {
      if (!/\s/.test(ch)) quoteError = true;
      continue;
    }

    if (!/\s/.test(ch)) hasContent = true;
    current += ch;
  }

  if (inQuotes) quoteError = true;
  pushRecord();
  return records;
}

/**
 * Finds whether a headerless line is a real split candidate for `sep`, keeping
 * trailing empty separators (`db.com,5432,`) separated when an earlier split is
 * valid while ignoring punctuation inside unquoted URL paths/queries.
 */
function hasValidHeaderlessSplit(line: string, sep: ',' | ';'): boolean {
  let inQuotes = false;
  let prefix = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
      prefix += ch;
      continue;
    }
    if (!inQuotes && ch === sep) {
      const rest = line.slice(i + 1);
      if (!rest.trim() || shouldKeepDelimiterInUrl(prefix, rest, true)) {
        prefix += ch;
        continue;
      }
      return true;
    }
    prefix += ch;
  }
  return false;
}

function detectFileDelimiter(text: string): {
  delimiter: Delimiter | null;
  hasHeader: boolean;
} {
  const nonEmptyLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  const firstMeaningful = nonEmptyLines[0] ?? '';
  if (firstMeaningful) {
    const counts = countDelimiterOutsideQuotes(firstMeaningful);
    for (const sep of ['\t', ',', ';'] as const) {
      if (counts[sep] > 0) {
        const sample = parseCsvRecords(firstMeaningful, sep)[0]?.cells ?? [];
        if (extractHeaderMapping(sample)) {
          return { delimiter: sep, hasHeader: true };
        }
      }
    }
    const singleSample = parseCsvRecords(firstMeaningful, null)[0]?.cells ?? [];
    if (extractHeaderMapping(singleSample)) {
      return { delimiter: null, hasHeader: true };
    }
  }

  for (const line of nonEmptyLines) {
    if (countDelimiterOutsideQuotes(line)['\t'] > 0) {
      return { delimiter: '\t', hasHeader: false };
    }
  }

  let bestDelimiter: Delimiter | null = null;
  let bestCount = 0;
  for (const sep of [',', ';'] as const) {
    let splitLines = 0;
    for (const line of nonEmptyLines) {
      if (hasValidHeaderlessSplit(line, sep)) splitLines += 1;
    }
    if (splitLines > bestCount) {
      bestCount = splitLines;
      bestDelimiter = sep;
    }
  }
  return { delimiter: bestDelimiter, hasHeader: false };
}

function parsePortToken(
  rawPort: string,
): { valid: true; port: number } | { valid: false; reason: string } {
  if (!/^\d+$/.test(rawPort)) {
    return { valid: false, reason: t.importPortInvalid };
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, reason: t.importPortInvalid };
  }
  return { valid: true, port };
}

function extractTcpHostAndPort(rawHost: string): {
  host: string;
  inlinePort: number | null;
  error?: string;
} {
  const trimmed = rawHost.trim();
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return {
        host: trimmed,
        inlinePort: null,
        error: t.importSchemeUnsupported,
      };
    }
  }

  const withoutScheme = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  if (/[/?#]/.test(withoutScheme)) {
    return {
      host: withoutScheme,
      inlinePort: null,
      error: t.importTcpPathNotAllowed,
    };
  }

  const ipv6WithPort = withoutScheme.match(/^(\[[^\]]+\]):([^/:?#]+)$/);
  if (ipv6WithPort) {
    const parsed = parsePortToken(ipv6WithPort[2]!);
    return parsed.valid
      ? { host: ipv6WithPort[1]!, inlinePort: parsed.port }
      : { host: withoutScheme, inlinePort: null, error: parsed.reason };
  }

  const firstColon = withoutScheme.indexOf(':');
  if (firstColon > 0 && withoutScheme.indexOf(':', firstColon + 1) === -1) {
    const parsed = parsePortToken(withoutScheme.slice(firstColon + 1));
    return parsed.valid
      ? { host: withoutScheme.slice(0, firstColon), inlinePort: parsed.port }
      : { host: withoutScheme, inlinePort: null, error: parsed.reason };
  }

  return { host: withoutScheme, inlinePort: null };
}

function normalizeHost(
  rawHost: string,
  protocol: BulkProtocol,
): { host: string; schemeError?: string } {
  const trimmed = rawHost.trim();
  if (!trimmed) return { host: '', schemeError: t.importHostEmpty };

  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { host: trimmed, schemeError: t.importSchemeUnsupported };
    }
  }

  if (protocol === 'http' || protocol === 'keyword') {
    return { host: trimmed };
  }

  const stripped = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (
    stripped.includes(':') &&
    !stripped.startsWith('[') &&
    HOST_PATTERN.test(`[${stripped}]`)
  ) {
    return { host: `[${stripped}]` };
  }
  return { host: stripped };
}

function isUnquotedHostCandidate(
  token: string,
  protocol: BulkProtocol | undefined,
): boolean {
  const trimmed = token.trim();
  if (!trimmed || /\s/.test(trimmed) || /^\d+$/.test(trimmed)) return false;

  if (protocol === 'tcp') {
    const extracted = extractTcpHostAndPort(trimmed);
    return (
      !extracted.error &&
      HOST_PATTERN.test(normalizeHost(extracted.host, 'tcp').host)
    );
  }
  if (protocol === 'dns') {
    const { host, schemeError } = normalizeHost(trimmed, 'dns');
    return !schemeError && isValidDnsHost(host);
  }
  if (isIP(trimmed.replace(/^\[|\]$/g, '')) !== 0) return true;
  if (protocol) {
    const { host, schemeError } = normalizeHost(trimmed, protocol);
    return !schemeError && HOST_PATTERN.test(host);
  }
  // When protocol is unknown, accept URLs, IP literals, domains, or host:port.
  const withoutPort = trimmed.replace(/^(?:\[[^\]]+\]|[^:/]+):(\d+)$/, (m) =>
    m.slice(0, m.lastIndexOf(':')),
  );
  return (
    HOST_PATTERN.test(trimmed) ||
    HOST_PATTERN.test(withoutPort) ||
    isValidDnsHost(trimmed)
  );
}

function expandRecordsIfInlineList(
  records: readonly CsvRecord[],
  headerMapping: HeaderMapping | null,
  protocol: BulkProtocol | undefined,
): CsvRecord[] {
  if (headerMapping) return [...records];

  const expanded: CsvRecord[] = [];
  for (const record of records) {
    if (record.quoteError || record.cells.length < 2) {
      expanded.push(record);
      continue;
    }
    const nonEmpty = record.cells.filter((c) => c !== '');
    const anyQuoted = record.cellQuoted.some(Boolean);
    const looksLikeTcpThreeCol =
      nonEmpty.length === 2 && /^\d+$/.test(record.cells[1] ?? '');

    if (
      !anyQuoted &&
      nonEmpty.length === record.cells.length &&
      !looksLikeTcpThreeCol &&
      nonEmpty.every((c) => isUnquotedHostCandidate(c, protocol))
    ) {
      for (const cell of nonEmpty) {
        expanded.push({
          lineNumber: record.lineNumber,
          cells: [cell],
          cellQuoted: [false],
        });
      }
      continue;
    }
    expanded.push(record);
  }
  return expanded;
}

function hasInlineTcpPort(token: string): boolean {
  const withoutScheme = token.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (/[/?#]/.test(withoutScheme)) return false;
  if (/^\[[^\]]+\]:\d+$/.test(withoutScheme)) return true;
  const firstColon = withoutScheme.indexOf(':');
  return (
    firstColon > 0 &&
    withoutScheme.indexOf(':', firstColon + 1) === -1 &&
    /^\d+$/.test(withoutScheme.slice(firstColon + 1))
  );
}

function inferProtocolFromExpanded(
  records: readonly CsvRecord[],
  headerMapping: HeaderMapping | null,
  defaultPort: number | undefined,
): BulkProtocol | null {
  if (
    defaultPort !== undefined ||
    (headerMapping?.portIndex !== null &&
      headerMapping?.portIndex !== undefined)
  ) {
    return null;
  }

  const samples: string[] = [];
  for (const record of records) {
    if (record.quoteError) continue;
    if (
      !headerMapping &&
      record.cells.length >= 2 &&
      /^\d+$/.test(record.cells[1] ?? '')
    ) {
      return null;
    }
    const cell = (
      headerMapping ? record.cells[headerMapping.hostIndex] : record.cells[0]
    )?.trim();
    if (!cell) continue;
    if (!/^https?:\/\//i.test(cell) && hasInlineTcpPort(cell)) {
      return null;
    }
    samples.push(cell);
  }

  if (!samples.length) return null;
  if (samples.every((s) => /^https?:\/\//i.test(s))) return 'http';
  if (samples.every((s) => isIP(s.replace(/^\[|\]$/g, '')) !== 0)) {
    return 'ping';
  }
  return null;
}

/**
 * Parses CSV/TSV/TXT server lists with the same column rules as the web UI,
 * validates every row before any API call, and returns items ready for
 * `/v1/servers/bulk`.
 */
export function parseBulkImportText(
  rawText: string,
  options: { protocol?: BulkProtocol; defaultPort?: number },
): ParseBulkImportResult {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  const { delimiter, hasHeader } = detectFileDelimiter(cleaned);
  const rawRecords = parseCsvRecords(
    cleaned,
    delimiter,
    !hasHeader && delimiter !== '\t',
  );

  if (!rawRecords.length) {
    return { protocol: options.protocol ?? null, items: [], errors: [] };
  }

  const firstRecord = rawRecords[0]!;
  if (firstRecord.quoteError) {
    return {
      protocol: options.protocol ?? null,
      items: [],
      errors: [
        { lineNumber: firstRecord.lineNumber, message: t.importUnclosedQuote },
      ],
    };
  }

  const headerMapping = hasHeader
    ? extractHeaderMapping(firstRecord.cells)
    : null;
  const dataRecords = headerMapping ? rawRecords.slice(1) : rawRecords;
  const expanded = expandRecordsIfInlineList(
    dataRecords,
    headerMapping,
    options.protocol,
  );

  const protocol =
    options.protocol ??
    inferProtocolFromExpanded(expanded, headerMapping, options.defaultPort);

  const quoteErrors = expanded.filter((r) => r.quoteError);
  if (!protocol) {
    return {
      protocol: null,
      items: [],
      errors: quoteErrors.map((r) => ({
        lineNumber: r.lineNumber,
        message: t.importUnclosedQuote,
      })),
    };
  }

  const items: ParsedImportItem[] = [];
  const errors: ImportParseError[] = [];

  for (const record of expanded) {
    if (record.quoteError) {
      errors.push({
        lineNumber: record.lineNumber,
        message: t.importUnclosedQuote,
      });
      continue;
    }

    const cells = record.cells;
    if (headerMapping && cells.length > headerMapping.columnCount) {
      errors.push({
        lineNumber: record.lineNumber,
        message: t.importTooManyColumns,
      });
      continue;
    }
    if (!headerMapping) {
      const maxCols = protocol === 'tcp' ? 3 : 2;
      if (cells.length > maxCols) {
        errors.push({
          lineNumber: record.lineNumber,
          message: t.importTooManyColumns,
        });
        continue;
      }
    }

    let rawHost =
      (headerMapping ? cells[headerMapping.hostIndex] : cells[0]) ?? '';
    let rawName = '';
    let columnPort: number | undefined;
    let inlinePort: number | undefined;
    let portError: string | undefined;

    if (headerMapping) {
      if (headerMapping.nameIndex !== null) {
        rawName = (cells[headerMapping.nameIndex] ?? '').trim();
      }
      if (headerMapping.portIndex !== null && protocol === 'tcp') {
        const portCell = (cells[headerMapping.portIndex] ?? '').trim();
        if (portCell) {
          const parsed = parsePortToken(portCell);
          if (parsed.valid) columnPort = parsed.port;
          else portError = parsed.reason;
        }
      }
    } else if (protocol === 'tcp') {
      if (cells.length === 3) {
        const portCell = (cells[1] ?? '').trim();
        if (portCell) {
          const parsed = parsePortToken(portCell);
          if (parsed.valid) columnPort = parsed.port;
          else portError = parsed.reason;
        }
        rawName = (cells[2] ?? '').trim();
      } else if (cells.length === 2) {
        const second = (cells[1] ?? '').trim();
        if (/^\d+$/.test(second)) {
          const parsed = parsePortToken(second);
          if (parsed.valid) columnPort = parsed.port;
          else portError = parsed.reason;
        } else {
          rawName = second;
        }
      }
    } else {
      rawName = (cells[1] ?? '').trim();
    }

    if (protocol === 'tcp') {
      const extracted = extractTcpHostAndPort(rawHost);
      rawHost = extracted.host;
      if (extracted.inlinePort !== null) inlinePort = extracted.inlinePort;
      if (!portError && extracted.error) portError = extracted.error;
      if (
        !portError &&
        columnPort !== undefined &&
        inlinePort !== undefined &&
        columnPort !== inlinePort
      ) {
        portError = t.importPortConflict;
      }
    }

    const explicitPort = columnPort ?? inlinePort;
    const { host, schemeError } = normalizeHost(rawHost, protocol);
    const effectivePort =
      protocol === 'tcp' && !portError
        ? (explicitPort ?? options.defaultPort)
        : undefined;

    let reason: string | undefined;
    if (schemeError) reason = schemeError;
    else if (textLength(host) > HOST_MAX_LENGTH)
      reason = t.importHostTooLong(HOST_MAX_LENGTH);
    else if (rawName && textLength(rawName) > NAME_MAX_LENGTH)
      reason = t.importNameTooLong(NAME_MAX_LENGTH);
    else if (
      protocol === 'dns' ? !isValidDnsHost(host) : !HOST_PATTERN.test(host)
    ) {
      reason = t.importHostInvalid;
    } else if (isForbiddenHost(host)) {
      reason = t.importHostForbidden;
    } else if (protocol === 'tcp' && portError) {
      reason = portError;
    } else if (
      protocol === 'tcp' &&
      (effectivePort === undefined ||
        !Number.isInteger(effectivePort) ||
        effectivePort < 1 ||
        effectivePort > 65535)
    ) {
      reason = t.importPortRequired;
    }

    if (reason) {
      errors.push({
        lineNumber: record.lineNumber,
        message: reason,
      });
      continue;
    }

    const item: ParsedImportItem = { lineNumber: record.lineNumber, host };
    if (rawName) item.name = rawName;
    if (explicitPort !== undefined) item.port = explicitPort;
    items.push(item);
  }

  return { protocol, items, errors };
}
