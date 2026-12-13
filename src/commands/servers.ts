import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import type { StatuserClient } from '../client.js';
import { authedClient, globalOptions } from '../context.js';
import { CliError, ExitCode, StatuserApiError } from '../errors.js';
import type { components } from '../generated/openapi.js';
import { t } from '../i18n.js';
import { printErr, printJson, printLine, printTable } from '../output.js';
import { SCENARIO_LOCATIONS } from '../scenarios/config.js';
import {
  bulkTargetProblem,
  planServerPatch,
  type BulkChange,
} from '../servers-update.js';
import {
  duplicateKey,
  isDuplicateOf,
  isSecretHeader,
  MANAGED_PROTOCOLS,
} from '../servers-config/fields.js';
import { patchPlanProblem } from '../servers-config/plan.js';
import { describeWriteFailure } from '../write-failure.js';
import { confirmDeletion } from '../confirm.js';
import { registerServersAdd } from './servers-add.js';
import { registerServersChecks } from './servers-checks.js';
import { registerServersImport } from './servers-import.js';

export type Server = components['schemas']['ServerResponseDto'];
type CurrentPlan = components['schemas']['CurrentPlanResponseDto'];
type Project = components['schemas']['ProjectResponseDto'];

export async function listServers(
  client: StatuserClient,
  projectId?: number,
): Promise<Server[]> {
  // Without `limit` the API returns the whole list in one response.
  return client.call<Server[]>({
    method: 'GET',
    path: '/v1/servers',
    query: { project_id: projectId },
  });
}

/**
 * The heartbeat token and secret header values are live credentials: a
 * `servers get` in a CI log would hand them to anyone reading it. They stay
 * reachable through `statuser api` for whoever needs them on purpose.
 */
export function redactServer(server: Server): Server {
  return {
    ...server,
    heartbeat_token: server.heartbeat_token ? '***' : server.heartbeat_token,
    headers: (server.headers ?? []).map((header) =>
      isSecretHeader(header.key) ? { ...header, value: '***' } : header,
    ),
  };
}

export function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new CliError(t.invalidId(raw), ExitCode.Usage);
  }
  return id;
}

interface BulkResult {
  done: number[];
  skipped: number[];
  /**
   * `outcome_unknown`: the request may have been applied before the answer
   * was lost (a drop, a timeout, a 5xx). `resume --from` returns those too.
   */
  failed: Array<{ id: number; message: string; outcome_unknown: boolean }>;
  /** Set when the key stopped working mid-way; the rest was not attempted. */
  aborted?: 'unauthorized';
}

export function registerServersCommands(program: Command): void {
  const servers = program.command('servers').description(t.cmdServers);

  servers
    .command('list')
    .description(t.cmdServersList)
    .option('--project <id>', t.optProject, parseId)
    .option('--protocol <protocol>', t.optProtocol, parseProtocol)
    .action(
      async (
        opts: { project?: number; protocol?: string },
        command: Command,
      ) => {
        const { client } = await authedClient(command);
        let list = await listServers(client, opts.project);
        if (opts.protocol) {
          list = list.filter((server) => server.protocol === opts.protocol);
        }
        if (globalOptions(command).json) {
          printJson(list.map(redactServer));
          return;
        }
        if (!list.length) {
          printLine(t.serversEmpty);
          return;
        }
        printTable(
          [
            t.colId,
            t.colName,
            t.colProtocol,
            t.colStatus,
            t.colHost,
            t.colProject,
          ],
          list.map((s) => [
            s.id,
            s.name,
            s.protocol,
            s.status,
            s.host,
            s.project_id,
          ]),
        );
      },
    );

  servers
    .command('get')
    .description(t.cmdServersGet)
    .argument('<id>', 'id', parseId)
    .action(async (id: number, _opts: unknown, command: Command) => {
      const { client } = await authedClient(command);
      printJson(
        redactServer(
          await client.call<Server>({
            method: 'GET',
            path: `/v1/servers/${id}`,
          }),
        ),
      );
    });

  registerServersAdd(servers);
  registerServersImport(servers);
  registerServersChecks(servers);

  servers
    .command('delete')
    .description(t.cmdServersDelete)
    .argument('<ids...>', 'id')
    .option('--yes', t.optYes)
    .action(
      async (ids: string[], opts: { yes?: boolean }, command: Command) => {
        const { client } = await authedClient(command);
        // Only explicit ids: a whole project is never deleted by one flag.
        const targets = pickTargets(await listServers(client), ids, undefined);
        await confirmDeletion(
          t.confirmDeleteServers(
            targets.map((s) => `«${s.name || s.host}» (#${s.id})`).join(', '),
          ),
          opts.yes,
        );
        const result = await bulkApply(
          targets,
          () => null,
          (server) =>
            client.call({ method: 'DELETE', path: `/v1/servers/${server.id}` }),
        );
        report(command, result, t.deletedOne);
      },
    );

  servers
    .command('test-notify')
    .description(t.cmdServersTestNotify)
    .argument('<id>', 'id', parseId)
    .action(async (id: number, _opts: unknown, command: Command) => {
      const { client } = await authedClient(command);
      await client.call({
        method: 'POST',
        path: `/v1/servers/${id}/test-notify`,
      });
      if (globalOptions(command).json) printJson({ sent: true, id });
      else printLine(t.testNotifySent(id));
    });

  servers
    .command('pause')
    .description(t.cmdServersPause)
    .argument('[ids...]', 'id')
    .option('--project <id>', t.optProject, parseId)
    .action(
      async (ids: string[], opts: { project?: number }, command: Command) => {
        const { client } = await authedClient(command);
        const all = await listServers(client, opts.project);
        const targets = pickTargets(all, ids, opts.project);
        // Already paused servers are skipped and left out of `done`: a
        // `resume --from` must not switch on checks someone turned off on purpose.
        const result = await bulk(client, targets, 'pause', (server) =>
          server.status === 'paused' ? t.alreadyPaused(server.id) : null,
        );
        report(command, result, t.pausedOne);
      },
    );

  servers
    .command('resume')
    .description(t.cmdServersResume)
    .argument('[ids...]', 'id')
    .option('--project <id>', t.optProject, parseId)
    .option('--from <file>', t.optFromFile)
    .action(
      async (
        ids: string[],
        opts: { project?: number; from?: string },
        command: Command,
      ) => {
        const { client } = await authedClient(command);
        const fromIds = opts.from ? await readPausedIds(opts.from) : [];
        if (opts.from && !ids.length && !fromIds.length) {
          // The pause step had nothing to pause — nothing to resume either.
          report(command, { done: [], skipped: [], failed: [] }, t.resumedOne);
          return;
        }
        const all = await listServers(client, opts.project);
        const targets = pickTargets(
          all,
          [...ids, ...fromIds.map(String)],
          opts.from ? undefined : opts.project,
        );
        const result = await bulk(client, targets, 'unpause', (server) =>
          server.status !== 'paused' ? t.notPaused(server.id) : null,
        );
        report(command, result, t.resumedOne);
      },
    );

  servers
    .command('update')
    .description(t.cmdServersUpdate)
    .argument('[ids...]', 'id')
    .option('--project <id>', t.optProject, parseId)
    .option('--protocol <protocol>', t.optProtocol, parseProtocol)
    .option('--name <name>', t.optServerName)
    .option('--host <host>', t.optServerHost)
    .option('--description <text>', t.optServerDescription)
    .option('--interval <seconds>', t.optInterval, parseNonNegative)
    .option('--timeout <seconds>', t.optRequestTimeout, parseNonNegative)
    .option('--regions <codes>', t.optRegions)
    .option('--confirm-delay <seconds>', t.optConfirmDelay, parseNonNegative)
    .option('--ssl', t.optSsl)
    .option('--no-ssl', t.optNoSsl)
    .option('--domain', t.optDomain)
    .option('--no-domain', t.optNoDomain)
    .option('--blocklist', t.optBlocklist)
    .option('--no-blocklist', t.optNoBlocklist)
    .option('--latency-alert <ms>', t.optLatencyAlert, parseNonNegative)
    .option('--no-latency-alert', t.optNoLatencyAlert)
    .option('--dry-run', t.optDryRun)
    .action(async (ids: string[], opts: UpdateOptions, command: Command) => {
      const change = toBulkChange(opts);
      const { client } = await authedClient(command);
      let all = await listServers(client, opts.project);
      if (opts.protocol) {
        all = all.filter((server) => server.protocol === opts.protocol);
      }
      const targets = pickTargets(all, ids, opts.project);
      const identity =
        change.name !== undefined ||
        change.host !== undefined ||
        change.description !== undefined;
      if (identity && targets.length !== 1) {
        throw new CliError(t.updateSingleOnly, ExitCode.Usage);
      }
      const plans = new Map(
        targets.map((server) => [server.id, planServerPatch(server, change)]),
      );
      const current = await client.call<CurrentPlan>({
        method: 'GET',
        path: '/v1/billing/current-plan',
      });
      for (const server of targets) {
        const plan = plans.get(server.id)!;
        const problem =
          bulkTargetProblem(server, plan) ??
          (plan.fields.length
            ? patchPlanProblem(server, plan.body, current.features)
            : null);
        if (problem) {
          throw new CliError(
            t.updateValueInvalid(server.id, problem),
            ExitCode.Usage,
          );
        }
      }
      if (identity) {
        await checkIdentity(
          client,
          targets[0]!,
          plans.get(targets[0]!.id)!.body,
        );
      }
      const json = globalOptions(command).json;
      if (opts.dryRun) {
        const planned = targets.map((server) => {
          const plan = plans.get(server.id)!;
          return {
            id: server.id,
            fields: plan.fields,
            not_applicable: plan.notApplicable,
          };
        });
        if (json) printJson({ dry_run: true, planned });
        else {
          for (const item of planned) {
            printLine(
              describeUpdate(item.id, item.fields, item.not_applicable),
            );
          }
          printLine(t.deployDryRunDone);
        }
        return;
      }
      const result = await bulkApply(
        targets,
        (server) => {
          const plan = plans.get(server.id)!;
          if (plan.fields.length) return null;
          return plan.notApplicable.length
            ? t.updateNotApplicable(server.id, plan.notApplicable.join(', '))
            : t.updateUnchanged(server.id);
        },
        (server) =>
          client.call({
            method: 'PATCH',
            path: `/v1/servers/${server.id}`,
            body: plans.get(server.id)!.body,
          }),
      );
      report(command, result, (id) => {
        const plan = plans.get(id)!;
        return describeUpdate(id, plan.fields, plan.notApplicable);
      });
    });

  servers
    .command('move')
    .description(t.cmdServersMove)
    .argument('[ids...]', 'id')
    .requiredOption('--to <project_id>', t.optToProject, parseId)
    .option('--project <id>', t.optProject, parseId)
    .option('--protocol <protocol>', t.optProtocol, parseProtocol)
    .option('--dry-run', t.optDryRun)
    .action(
      async (
        ids: string[],
        opts: {
          to: number;
          project?: number;
          protocol?: string;
          dryRun?: boolean;
        },
        command: Command,
      ) => {
        if (!ids.length && opts.project === undefined) {
          throw new CliError(t.serversNoTargets, ExitCode.Usage);
        }
        for (const rawId of ids) parseId(rawId);
        const { client } = await authedClient(command);
        const [allRaw, projects] = await Promise.all([
          listServers(client, opts.project),
          client.call<Project[]>({ method: 'GET', path: '/v1/projects' }),
        ]);
        if (!projects.some((p) => p.id === opts.to)) {
          throw new StatuserApiError(
            404,
            t.projectNotFound(opts.to),
            'project_not_found',
          );
        }
        const filtered = opts.protocol
          ? allRaw.filter((server) => server.protocol === opts.protocol)
          : allRaw;
        const targets = pickTargets(filtered, ids, opts.project);
        if (opts.dryRun) {
          const planned = targets.map((server) => ({
            id: server.id,
            name: server.name,
            from_project_id: server.project_id,
            skipped: server.project_id === opts.to,
          }));
          if (globalOptions(command).json) {
            printJson({
              dry_run: true,
              to_project_id: opts.to,
              planned,
            });
          } else {
            for (const item of planned) {
              printLine(
                item.skipped
                  ? t.alreadyInProject(item.id, opts.to)
                  : t.movedOne(item.id, opts.to),
              );
            }
            printLine(t.deployDryRunDone);
          }
          return;
        }
        const result = await bulkApply(
          targets,
          (server) =>
            server.project_id === opts.to
              ? t.alreadyInProject(server.id, opts.to)
              : null,
          (server) =>
            client.call({
              method: 'PATCH',
              path: `/v1/servers/${server.id}`,
              body: { project_id: opts.to },
            }),
        );
        report(command, result, (id) => t.movedOne(id, opts.to));
      },
    );
}

interface UpdateOptions {
  project?: number;
  protocol?: string;
  name?: string;
  host?: string;
  description?: string;
  interval?: number;
  timeout?: number;
  regions?: string;
  confirmDelay?: number;
  ssl?: boolean;
  domain?: boolean;
  blocklist?: boolean;
  latencyAlert?: number | false;
  dryRun?: boolean;
}

const CONFIRM_DELAY_MAX = 3600;
const LATENCY_MIN = 50;
const LATENCY_MAX = 60_000;

function toBulkChange(opts: UpdateOptions): BulkChange {
  const regions = opts.regions
    ?.split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  if (regions) {
    if (!regions.length) throw new CliError(t.regionsEmpty, ExitCode.Usage);
    for (const region of regions) {
      if (!SCENARIO_LOCATIONS.includes(region as never)) {
        throw new CliError(t.regionInvalid(region), ExitCode.Usage);
      }
    }
  }
  // API bounds of the flags that do not depend on the protocol.
  if (
    opts.confirmDelay !== undefined &&
    opts.confirmDelay > CONFIRM_DELAY_MAX
  ) {
    throw new CliError(t.numberRange(0, CONFIRM_DELAY_MAX), ExitCode.Usage);
  }
  if (
    typeof opts.latencyAlert === 'number' &&
    (opts.latencyAlert < LATENCY_MIN || opts.latencyAlert > LATENCY_MAX)
  ) {
    throw new CliError(t.numberRange(LATENCY_MIN, LATENCY_MAX), ExitCode.Usage);
  }
  const change: BulkChange = {
    name: opts.name,
    host: opts.host,
    description: opts.description,
    interval: opts.interval,
    timeout: opts.timeout,
    regions,
    confirmDelay: opts.confirmDelay,
    ssl: opts.ssl,
    domain: opts.domain,
    blocklist: opts.blocklist,
    latency: opts.latencyAlert,
  };
  if (Object.values(change).every((value) => value === undefined)) {
    throw new CliError(t.updateNothing, ExitCode.Usage);
  }
  return change;
}

/**
 * A new name of a heartbeat or a new address is checked like a create:
 * the API refuses a write that makes the server a duplicate of another,
 * anywhere in the account. Only when the identity really changes, as there.
 */
async function checkIdentity(
  client: StatuserClient,
  server: Server,
  body: Record<string, unknown>,
): Promise<void> {
  const before = server as unknown as Record<string, unknown>;
  const after = { ...before, ...body };
  if (duplicateKey(before) === duplicateKey(after)) return;
  const other = (await listServers(client)).find(
    (s) =>
      s.id !== server.id &&
      isDuplicateOf(after, s as unknown as Record<string, unknown>),
  );
  if (other) {
    throw new CliError(t.updateDuplicate(server.id, other.id), ExitCode.Usage);
  }
}

function describeUpdate(
  id: number,
  fields: string[],
  notApplicable: string[],
): string {
  const parts = [fields.length ? fields.join(', ') : t.noChanges];
  if (notApplicable.length) {
    parts.push(t.notApplicableNote(notApplicable.join(', ')));
  }
  return `#${id}: ${parts.join('; ')}`;
}

function parseNonNegative(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new CliError(t.numberInvalid(raw), ExitCode.Usage);
  }
  return value;
}

export function pickTargets(
  all: Server[],
  rawIds: string[],
  projectId: number | undefined,
): Server[] {
  if (!rawIds.length) {
    if (projectId === undefined) {
      throw new CliError(t.serversNoTargets, ExitCode.Usage);
    }
    return all;
  }
  const byId = new Map(all.map((server) => [server.id, server]));
  // A repeated id would be written twice: a second DELETE gets 404.
  const ids = [...new Set(rawIds.map(parseId))];
  return ids.map((id) => {
    const server = byId.get(id);
    if (!server) {
      throw new StatuserApiError(404, t.notFound(id), 'server_not_found');
    }
    return server;
  });
}

async function bulk(
  client: StatuserClient,
  targets: Server[],
  action: 'pause' | 'unpause',
  skipReason: (server: Server) => string | null,
): Promise<BulkResult> {
  return bulkApply(targets, skipReason, (server) =>
    client.call({
      method: 'PATCH',
      path: `/v1/servers/${server.id}/${action}`,
    }),
  );
}

export async function bulkApply<T extends { id: number }>(
  targets: T[],
  skipReason: (server: T) => string | null,
  apply: (server: T) => Promise<unknown>,
): Promise<BulkResult> {
  const result: BulkResult = { done: [], skipped: [], failed: [] };
  for (const server of targets) {
    const reason = skipReason(server);
    if (reason) {
      printErr(reason);
      result.skipped.push(server.id);
      continue;
    }
    try {
      await apply(server);
      result.done.push(server.id);
    } catch (error) {
      if (error instanceof StatuserApiError && error.status === 401) {
        // The key stopped working: every next call fails the same way. What
        // was done so far is still reported, so `resume --from` can use it.
        result.aborted = 'unauthorized';
        break;
      }
      const failure = describeWriteFailure(`#${server.id}`, error);
      const message =
        error instanceof StatuserApiError
          ? error.format()
          : error instanceof Error
            ? error.message
            : String(error);
      printErr(t.bulkFailed(server.id, message));
      result.failed.push({
        id: server.id,
        message,
        outcome_unknown: failure.outcome_unknown,
      });
    }
  }
  return result;
}

export function report(
  command: Command,
  result: BulkResult,
  doneLine: (id: number) => string,
): void {
  if (globalOptions(command).json) {
    // `paused`/`resumed` naming would split the contract; one shape for both.
    printJson(result);
  } else {
    for (const id of result.done) printLine(doneLine(id));
    printLine(t.bulkSummary(result.done.length, result.failed.length));
  }
  if (result.aborted) {
    printErr(t.unauthorized);
    process.exitCode = ExitCode.Auth;
  } else if (result.failed.length) {
    process.exitCode = ExitCode.Failure;
  }
}

async function readPausedIds(path: string): Promise<number[]> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      done?: unknown;
      failed?: unknown;
    };
    if (
      Array.isArray(parsed.done) &&
      parsed.done.every((id) => Number.isInteger(id))
    ) {
      // A pause whose answer was lost may have been applied: it is resumed
      // too, and a server that is not paused is skipped.
      const uncertain = Array.isArray(parsed.failed)
        ? parsed.failed
            .filter(
              (f: { id?: unknown; outcome_unknown?: unknown }) =>
                f?.outcome_unknown === true && Number.isInteger(f.id),
            )
            .map((f: { id: number }) => f.id)
        : [];
      return [...(parsed.done as number[]), ...uncertain];
    }
  } catch {
    // Reported below with the file name.
  }
  throw new CliError(t.fromFileInvalid(path), ExitCode.Usage);
}

const PROTOCOLS: Array<Server['protocol']> = [...MANAGED_PROTOCOLS, 'scenario'];

/** A typo would filter out every server and report an empty success. */
function parseProtocol(raw: string): string {
  if (!PROTOCOLS.includes(raw as Server['protocol'])) {
    throw new CliError(
      `--protocol: ${t.cfgOneOf(PROTOCOLS.join(', '))}`,
      ExitCode.Usage,
    );
  }
  return raw;
}
