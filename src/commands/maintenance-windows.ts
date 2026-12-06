import type { Command } from 'commander';
import type { StatuserClient } from '../client.js';
import { confirmDeletion } from '../confirm.js';
import { authedClient, globalOptions } from '../context.js';
import { parseDuration } from '../duration.js';
import { CliError, ExitCode } from '../errors.js';
import type { components } from '../generated/openapi.js';
import { t } from '../i18n.js';
import { formatTime, printJson, printLine, printTable } from '../output.js';
import { textLength } from '../text-length.js';
import { listServers, parseId } from './servers.js';

type MaintenanceWindow = components['schemas']['MaintenanceWindowResponseDto'];
type CreateMaintenanceWindowBody =
  components['schemas']['CreateMaintenanceWindowDto'];
type UpdateMaintenanceWindowBody =
  components['schemas']['UpdateMaintenanceWindowDto'];
type MaintenanceWindowRecurrence =
  components['schemas']['MaintenanceWindowRecurrenceDto'];
type Project = components['schemas']['ProjectResponseDto'];

const STATES = ['active', 'upcoming', 'past'] as const;
type WindowState = (typeof STATES)[number];

const FREQS = ['daily', 'weekly', 'monthly'] as const;
type RecurrenceFreq = (typeof FREQS)[number];

const MAX_INTERVAL: Record<RecurrenceFreq, number> = {
  daily: 365,
  weekly: 52,
  monthly: 12,
};

const MAX_OCCURRENCE_COUNT = 1000;
const MAX_SERVER_IDS = 1000;
const MAX_TITLE_LENGTH = 255;
const MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_START_DURATION = '30m';
const ISO_DATETIME_WITH_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/i;

interface ListOptions {
  project?: number;
  state?: string;
}

interface StartOptions {
  title: string;
  project?: number;
  for: string;
  timezone?: string;
  servers?: string;
  allServers?: boolean;
}

interface RecurrenceOptions {
  freq?: string;
  interval?: string;
  weekdays?: string;
  until?: string;
  count?: string;
}

interface CreateOptions extends RecurrenceOptions {
  title: string;
  startsAt: string;
  endsAt?: string;
  for?: string;
  project?: number;
  timezone?: string;
  servers?: string;
  allServers?: boolean;
}

interface UpdateOptions extends RecurrenceOptions {
  title?: string;
  startsAt?: string;
  endsAt?: string;
  timezone?: string;
  servers?: string;
  allServers?: boolean;
  recurrence?: boolean;
}

export function registerMaintenanceWindowsCommands(program: Command): void {
  const mw = program.command('maintenance-windows').description(t.cmdMw);

  mw.command('list')
    .description(t.cmdMwList)
    .option('--project <id>', t.optProject, parseId)
    .option('--state <state>', t.optMwState)
    .action(async (opts: ListOptions, command: Command) => {
      let state: WindowState | undefined;
      if (opts.state !== undefined) {
        if (!STATES.includes(opts.state as WindowState)) {
          throw new CliError(t.mwStateInvalid(opts.state), ExitCode.Usage);
        }
        state = opts.state as WindowState;
      }
      const { client } = await authedClient(command);
      const list = await client.call<MaintenanceWindow[]>({
        method: 'GET',
        path: '/v1/maintenance-windows',
        query: { project_id: opts.project, state },
      });
      if (globalOptions(command).json) {
        printJson(list);
        return;
      }
      if (!list.length) {
        printLine(t.mwEmpty);
        return;
      }
      printTable(
        [
          t.colId,
          t.colTitle,
          t.colState,
          t.colStart,
          t.colEnd,
          t.colServers,
          t.colProject,
        ],
        list.map((item) => {
          const span =
            item.current_occurrence ??
            item.next_occurrences[0] ??
            (item.recurrence
              ? null
              : { starts_at: item.starts_at, ends_at: item.ends_at });
          return [
            item.id,
            item.title,
            item.state,
            span ? formatTime(span.starts_at) : '—',
            span ? formatTime(span.ends_at) : '—',
            item.server_ids.length,
            item.project_id,
          ];
        }),
      );
    });

  mw.command('get')
    .description(t.cmdMwGet)
    .argument('<windowId>', 'id', parseId)
    .action(async (id: number, _opts: unknown, command: Command) => {
      const { client } = await authedClient(command);
      const window = await client.call<MaintenanceWindow>({
        method: 'GET',
        path: `/v1/maintenance-windows/${id}`,
      });
      printJson(window);
    });

  mw.command('start')
    .description(t.cmdMwStart)
    .requiredOption('--title <title>', t.optTitle)
    .option('--project <id>', t.optProject, parseId)
    .option('--for <duration>', t.optFor, DEFAULT_START_DURATION)
    .option('--timezone <iana>', t.optMwTimezone)
    .option('--servers <ids>', t.optMwServers)
    .option('--all-servers', t.optMwAllServers)
    .action(async (opts: StartOptions, command: Command) => {
      const title = parseTitle(opts.title);
      const timezone =
        opts.timezone !== undefined ? parseTimezone(opts.timezone) : undefined;
      const windowMs = parseDuration(opts.for);
      if (windowMs > MAX_WINDOW_MS) {
        throw new CliError(t.mwTooLong, ExitCode.Usage);
      }
      const serversPick = pickServers(opts);
      const { client } = await authedClient(command);
      const { projectId, serverIds } = await resolveProjectAndServers(
        client,
        opts.project,
        serversPick,
      );
      const now = new Date();
      const body: CreateMaintenanceWindowBody = {
        ...(projectId !== undefined ? { project_id: projectId } : undefined),
        title,
        starts_at: now.toISOString(),
        ends_at: new Date(now.getTime() + windowMs).toISOString(),
        ...(timezone !== undefined ? { timezone } : undefined),
        server_ids: serverIds,
      };
      const created = await client.call<MaintenanceWindow>({
        method: 'POST',
        path: '/v1/maintenance-windows',
        body,
      });
      if (globalOptions(command).json) printJson(created);
      else printLine(t.mwStarted(created.id, formatTime(created.ends_at)));
    });

  mw.command('create')
    .description(t.cmdMwCreate)
    .requiredOption('--title <title>', t.optTitle)
    .requiredOption('--starts-at <datetime>', t.optMwStartsAt)
    .option('--ends-at <datetime>', t.optMwEndsAt)
    .option('--for <duration>', t.optFor)
    .option('--project <id>', t.optProject, parseId)
    .option('--timezone <iana>', t.optMwTimezone)
    .option('--servers <ids>', t.optMwServers)
    .option('--all-servers', t.optMwAllServers)
    .option('--freq <freq>', t.optMwFreq)
    .option('--interval <n>', t.optMwInterval)
    .option('--weekdays <list>', t.optMwWeekdays)
    .option('--until <date>', t.optMwUntil)
    .option('--count <n>', t.optMwCount)
    .action(async (opts: CreateOptions, command: Command) => {
      const title = parseTitle(opts.title);
      const startsAtMs = parseDateTime('--starts-at', opts.startsAt);
      const timezone =
        opts.timezone !== undefined ? parseTimezone(opts.timezone) : undefined;
      if (opts.endsAt !== undefined && opts.for !== undefined) {
        throw new CliError(t.mwEndsConflict, ExitCode.Usage);
      }
      if (opts.endsAt === undefined && opts.for === undefined) {
        throw new CliError(t.mwEndsMissing, ExitCode.Usage);
      }
      const endsAtMs =
        opts.endsAt !== undefined
          ? parseDateTime('--ends-at', opts.endsAt)
          : startsAtMs + parseDuration(opts.for!);
      if (endsAtMs <= startsAtMs) {
        throw new CliError(t.mwEndBeforeStart, ExitCode.Usage);
      }
      if (endsAtMs - startsAtMs > MAX_WINDOW_MS) {
        throw new CliError(t.mwTooLong, ExitCode.Usage);
      }

      const recurrence = parseRecurrence(opts);
      if (recurrence && timezone !== undefined) {
        validateRecurrenceAgainstAnchor(recurrence, startsAtMs, timezone);
      }
      const serversPick = pickServers(opts);
      const { client } = await authedClient(command);
      const { projectId, serverIds } = await resolveProjectAndServers(
        client,
        opts.project,
        serversPick,
      );

      const body: CreateMaintenanceWindowBody = {
        ...(projectId !== undefined ? { project_id: projectId } : undefined),
        title,
        starts_at: new Date(startsAtMs).toISOString(),
        ends_at: new Date(endsAtMs).toISOString(),
        ...(timezone !== undefined ? { timezone } : undefined),
        ...(recurrence ? { recurrence } : undefined),
        server_ids: serverIds,
      };
      const created = await client.call<MaintenanceWindow>({
        method: 'POST',
        path: '/v1/maintenance-windows',
        body,
      });
      if (globalOptions(command).json) printJson(created);
      else {
        printLine(
          t.mwCreated(
            created.id,
            formatTime(created.starts_at),
            formatTime(created.ends_at),
          ),
        );
      }
    });

  mw.command('update')
    .description(t.cmdMwUpdate)
    .argument('<windowId>', 'id', parseId)
    .option('--title <title>', t.optTitle)
    .option('--starts-at <datetime>', t.optMwStartsAt)
    .option('--ends-at <datetime>', t.optMwEndsAt)
    .option('--timezone <iana>', t.optMwTimezone)
    .option('--servers <ids>', t.optMwServers)
    .option('--all-servers', t.optMwAllServers)
    .option('--freq <freq>', t.optMwFreq)
    .option('--interval <n>', t.optMwInterval)
    .option('--weekdays <list>', t.optMwWeekdays)
    .option('--until <date>', t.optMwUntil)
    .option('--count <n>', t.optMwCount)
    .option('--no-recurrence', t.optMwNoRecurrence)
    .action(async (id: number, opts: UpdateOptions, command: Command) => {
      const hasRecurrenceFlags =
        opts.freq !== undefined ||
        opts.interval !== undefined ||
        opts.weekdays !== undefined ||
        opts.until !== undefined ||
        opts.count !== undefined;
      if (opts.recurrence === false && hasRecurrenceFlags) {
        throw new CliError(t.mwRecurrenceConflict, ExitCode.Usage);
      }

      const patch: UpdateMaintenanceWindowBody = {};
      let hasChange = false;

      if (opts.title !== undefined) {
        patch.title = parseTitle(opts.title);
        hasChange = true;
      }
      if (opts.startsAt !== undefined) {
        patch.starts_at = new Date(
          parseDateTime('--starts-at', opts.startsAt),
        ).toISOString();
        hasChange = true;
      }
      if (opts.endsAt !== undefined) {
        patch.ends_at = new Date(
          parseDateTime('--ends-at', opts.endsAt),
        ).toISOString();
        hasChange = true;
      }
      if (
        patch.starts_at &&
        patch.ends_at &&
        Date.parse(patch.ends_at) <= Date.parse(patch.starts_at)
      ) {
        throw new CliError(t.mwEndBeforeStart, ExitCode.Usage);
      }
      if (
        patch.starts_at &&
        patch.ends_at &&
        Date.parse(patch.ends_at) - Date.parse(patch.starts_at) > MAX_WINDOW_MS
      ) {
        throw new CliError(t.mwTooLong, ExitCode.Usage);
      }
      if (opts.timezone !== undefined) {
        patch.timezone = parseTimezone(opts.timezone);
        hasChange = true;
      }
      if (opts.recurrence === false) {
        patch.recurrence = null;
        hasChange = true;
      } else {
        const recurrence = parseRecurrence(opts);
        if (recurrence) {
          if (patch.starts_at && patch.timezone) {
            validateRecurrenceAgainstAnchor(
              recurrence,
              Date.parse(patch.starts_at),
              patch.timezone,
            );
          }
          patch.recurrence = recurrence;
          hasChange = true;
        }
      }

      const serversPick =
        opts.servers !== undefined || opts.allServers
          ? pickServers(opts)
          : undefined;
      if (serversPick !== undefined) hasChange = true;

      if (!hasChange) {
        throw new CliError(t.mwEmptyPatch, ExitCode.Usage);
      }

      const { client } = await authedClient(command);
      if (serversPick === 'all') {
        const current = await client.call<MaintenanceWindow>({
          method: 'GET',
          path: `/v1/maintenance-windows/${id}`,
        });
        patch.server_ids = await projectServerIds(client, current.project_id);
      } else if (serversPick !== undefined) {
        patch.server_ids = serversPick;
      }

      const updated = await client.call<MaintenanceWindow>({
        method: 'PATCH',
        path: `/v1/maintenance-windows/${id}`,
        body: patch,
      });
      if (globalOptions(command).json) printJson(updated);
      else printLine(t.mwUpdated(updated.id));
    });

  mw.command('end')
    .description(t.cmdMwEnd)
    .argument('<windowId>', 'id', parseId)
    .action(async (id: number, _opts: unknown, command: Command) => {
      const { client } = await authedClient(command);
      const ended = await client.call<MaintenanceWindow>({
        method: 'POST',
        path: `/v1/maintenance-windows/${id}/end-now`,
      });
      if (globalOptions(command).json) printJson(ended);
      else printLine(t.mwEnded(ended.id));
    });

  mw.command('delete')
    .description(t.cmdMwDelete)
    .argument('<windowId>', 'id', parseId)
    .option('--yes', t.optYes)
    .action(async (id: number, opts: { yes?: boolean }, command: Command) => {
      const { client } = await authedClient(command);
      const current = await client.call<MaintenanceWindow>({
        method: 'GET',
        path: `/v1/maintenance-windows/${id}`,
      });
      await confirmDeletion(t.confirmDeleteMw(id, current.title), opts.yes);
      await client.call({
        method: 'DELETE',
        path: `/v1/maintenance-windows/${id}`,
      });
      if (globalOptions(command).json) printJson({ deleted: true, id });
      else printLine(t.deletedOne(id));
    });
}

function parseTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new CliError(t.mwTitleInvalid, ExitCode.Usage);
  if (textLength(title) > MAX_TITLE_LENGTH) {
    throw new CliError(t.mwTitleTooLong(MAX_TITLE_LENGTH), ExitCode.Usage);
  }
  return title;
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function parseDateTime(flag: string, raw: string): number {
  const value = raw.trim();
  const match = ISO_DATETIME_WITH_OFFSET_RE.exec(value);
  if (!match) {
    throw new CliError(t.mwDateInvalid(flag, raw), ExitCode.Usage);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const offset = match[7]!;

  if (
    !isValidCalendarDate(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new CliError(t.mwDateInvalid(flag, raw), ExitCode.Usage);
  }
  if (offset.toUpperCase() !== 'Z') {
    const offsetHour = Number(offset.slice(1, 3));
    const offsetMin = Number(offset.slice(4, 6));
    if (
      offsetHour > 14 ||
      offsetMin > 59 ||
      (offsetHour === 14 && offsetMin !== 0)
    ) {
      throw new CliError(t.mwDateInvalid(flag, raw), ExitCode.Usage);
    }
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new CliError(t.mwDateInvalid(flag, raw), ExitCode.Usage);
  }
  return ms;
}

function parseTimezone(raw: string): string {
  const tz = raw.trim();
  if (!tz) throw new CliError(t.mwTimezoneInvalid(raw), ExitCode.Usage);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new CliError(t.mwTimezoneInvalid(raw), ExitCode.Usage);
  }
  return tz;
}

function localDateInTimezone(
  ms: number,
  timeZone: string,
): { date: string; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const weekdayMap: Record<string, number> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7,
  };
  return { date, weekday: weekdayMap[get('weekday')] ?? 1 };
}

function validateRecurrenceAgainstAnchor(
  recurrence: MaintenanceWindowRecurrence,
  startsAtMs: number,
  timezone: string,
): void {
  const anchor = localDateInTimezone(startsAtMs, timezone);
  if (
    recurrence.freq === 'weekly' &&
    recurrence.weekdays &&
    !recurrence.weekdays.includes(anchor.weekday)
  ) {
    throw new CliError(
      t.mwWeekdaysMissingAnchor(anchor.weekday),
      ExitCode.Usage,
    );
  }
  if (recurrence.until !== undefined && recurrence.until < anchor.date) {
    throw new CliError(t.mwUntilBeforeStart(anchor.date), ExitCode.Usage);
  }
}

function parseRecurrence(
  opts: RecurrenceOptions,
): MaintenanceWindowRecurrence | undefined {
  const hasExtras =
    opts.interval !== undefined ||
    opts.weekdays !== undefined ||
    opts.until !== undefined ||
    opts.count !== undefined;
  if (opts.freq === undefined) {
    if (hasExtras) throw new CliError(t.mwFreqRequired, ExitCode.Usage);
    return undefined;
  }
  if (!FREQS.includes(opts.freq as RecurrenceFreq)) {
    throw new CliError(t.mwFreqInvalid(opts.freq), ExitCode.Usage);
  }
  const freq = opts.freq as RecurrenceFreq;
  const maxInterval = MAX_INTERVAL[freq];

  let interval = 1;
  if (opts.interval !== undefined) {
    const parsed = Number(opts.interval);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxInterval) {
      throw new CliError(
        t.mwIntervalInvalid(opts.interval, maxInterval),
        ExitCode.Usage,
      );
    }
    interval = parsed;
  }

  let weekdays: number[] | undefined;
  if (opts.weekdays !== undefined) {
    if (freq !== 'weekly') {
      throw new CliError(t.mwWeekdaysOnlyWeekly, ExitCode.Usage);
    }
    const items = opts.weekdays
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((raw) => {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 7) {
          throw new CliError(
            t.mwWeekdaysInvalid(opts.weekdays!),
            ExitCode.Usage,
          );
        }
        return n;
      });
    if (!items.length || items.length > 7) {
      throw new CliError(t.mwWeekdaysInvalid(opts.weekdays), ExitCode.Usage);
    }
    weekdays = [...new Set(items)];
  }

  let until: string | undefined;
  if (opts.until !== undefined) {
    const untilMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.until);
    if (
      !untilMatch ||
      !isValidCalendarDate(
        Number(untilMatch[1]),
        Number(untilMatch[2]),
        Number(untilMatch[3]),
      )
    ) {
      throw new CliError(t.mwUntilInvalid(opts.until), ExitCode.Usage);
    }
    until = opts.until;
  }

  let count: number | undefined;
  if (opts.count !== undefined) {
    const parsed = Number(opts.count);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_OCCURRENCE_COUNT
    ) {
      throw new CliError(
        t.mwCountInvalid(opts.count, MAX_OCCURRENCE_COUNT),
        ExitCode.Usage,
      );
    }
    count = parsed;
  }

  return {
    freq,
    interval,
    ...(weekdays ? { weekdays } : undefined),
    ...(until ? { until } : undefined),
    ...(count !== undefined ? { count } : undefined),
  };
}

function pickServers(opts: {
  servers?: string;
  allServers?: boolean;
}): number[] | 'all' {
  if (opts.servers !== undefined && opts.allServers) {
    throw new CliError(t.mwBothServers, ExitCode.Usage);
  }
  if (opts.allServers) return 'all';
  const ids = (opts.servers ?? '')
    .split(',')
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map(parseId);
  if (!ids.length) throw new CliError(t.mwNoServers, ExitCode.Usage);
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length > MAX_SERVER_IDS) {
    throw new CliError(t.mwTooManyServers(MAX_SERVER_IDS), ExitCode.Usage);
  }
  return uniqueIds;
}

async function resolveProjectAndServers(
  client: StatuserClient,
  requestedProjectId: number | undefined,
  servers: number[] | 'all',
): Promise<{ projectId: number | undefined; serverIds: number[] }> {
  if (servers !== 'all') {
    return { projectId: requestedProjectId, serverIds: servers };
  }
  let projectId = requestedProjectId;
  if (projectId === undefined) {
    const projects = await client.call<Project[]>({
      method: 'GET',
      path: '/v1/projects',
    });
    if (!projects.length) {
      throw new CliError(t.mwNoProjects, ExitCode.Failure);
    }
    projectId = Math.min(...projects.map((p) => p.id));
  }
  const serverIds = await projectServerIds(client, projectId);
  return { projectId, serverIds };
}

async function projectServerIds(
  client: StatuserClient,
  projectId: number,
): Promise<number[]> {
  const servers = await listServers(client, projectId);
  const ids = servers.map((s) => s.id);
  if (!ids.length) {
    throw new CliError(t.mwProjectEmpty(projectId), ExitCode.Usage);
  }
  if (ids.length > MAX_SERVER_IDS) {
    throw new CliError(t.mwTooManyServers(MAX_SERVER_IDS), ExitCode.Usage);
  }
  return ids;
}
