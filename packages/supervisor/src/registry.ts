/**
 * Worker registry — the single source of truth shared by the CLI and the
 * console. Records live in `<workspace root>/.run/workers.json` and are written
 * atomically (temp file + rename) so a concurrent reader never sees a partial
 * file.
 */

import fs from "node:fs";
import path from "node:path";
import { LOOPBACK_HOST } from "./network.js";
import { getRuntime, resolveCapabilities } from "./runtimes.js";
import { LEGACY_STATE_FILE, LOG_DIR, STATE_FILE, ensureRunDirs } from "./paths.js";
import type { RegistryState, WorkerRecord } from "./types.js";

// v3 added `host`; v4 made `capabilities` an explicit enabled set ([] = none);
// v5 added the generated `authToken`.
const STATE_VERSION = 5;

export function workerIdFor(port: number): string {
  return `w-${port}`;
}

/** Group label for workers started together; matches the pre-supervisor naming. */
export function groupIdFor(count: number, basePort: number): string {
  return count > 1 ? `multi-${basePort}x${count}` : `single-${basePort}`;
}

export function logFileFor(workerId: string): string {
  return path.join(LOG_DIR, `${workerId}.log`);
}

/** Ports used by a batch starting at `basePort`, counting down. */
export function portsFor(basePort: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => basePort - index);
}

interface LegacyJob {
  id: string;
  createdAt: string;
  logFile: string;
  workers: { port: number; pid: number }[];
}

/** Convert the pre-supervisor job-centric state file into worker records. */
function migrateLegacy(raw: string): RegistryState | null {
  try {
    const parsed = JSON.parse(raw) as { jobs?: LegacyJob[] };
    if (!Array.isArray(parsed.jobs)) return null;

    const workers: WorkerRecord[] = [];
    for (const job of parsed.jobs) {
      for (const worker of job.workers ?? []) {
        workers.push({
          id: workerIdFor(worker.port),
          name: `worker-${worker.port}`,
          runtime: "v1",
          port: worker.port,
          host: LOOPBACK_HOST,
          pid: worker.pid ?? null,
          createdAt: job.createdAt,
          startedAt: job.createdAt,
          updatedAt: job.createdAt,
          desiredState: "running",
          groupId: job.id,
          logFile: job.logFile,
          capabilities: [],
          authToken: null,
          protocol: null,
        });
      }
    }
    return { version: STATE_VERSION, workers };
  } catch {
    return null;
  }
}

/**
 * Why the last read could not parse the registry, or `null` when it is healthy.
 * A missing file is normal (first run) and never reported.
 */
let registryFault: string | null = null;

/** Fill in fields added after a record was written. */
function normalizeWorker(worker: WorkerRecord, version: number): WorkerRecord {
  const normalized = {
    ...worker,
    host: worker.host ?? LOOPBACK_HOST,
    authToken: worker.authToken ?? null,
  };
  // Before v4 an empty list meant "runtime defaults", not "no capabilities".
  if (version < 4 && normalized.capabilities.length === 0) {
    const runtime = getRuntime(normalized.runtime);
    if (runtime) normalized.capabilities = resolveCapabilities(runtime, undefined);
  }
  return normalized;
}

function readState(): RegistryState {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as RegistryState;
    if (Array.isArray(parsed.workers)) {
      registryFault = null;
      return {
        version: parsed.version ?? STATE_VERSION,
        workers: parsed.workers.map((worker) =>
          normalizeWorker(worker, parsed.version ?? STATE_VERSION),
        ),
      };
    }
    registryFault = `${STATE_FILE} has no "workers" array`;
  } catch (err) {
    // A missing file is the normal first-run case; anything else means the
    // registry exists but cannot be used, which callers must be able to see.
    registryFault = fs.existsSync(STATE_FILE)
      ? `${STATE_FILE} could not be read: ${(err as Error).message}`
      : null;
  }

  try {
    const migrated = migrateLegacy(fs.readFileSync(LEGACY_STATE_FILE, "utf8"));
    if (migrated) {
      writeState(migrated);
      return migrated;
    }
  } catch {
    // No legacy state to adopt.
  }

  return { version: STATE_VERSION, workers: [] };
}

function writeState(state: RegistryState): void {
  ensureRunDirs();
  registryFault = null;
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, STATE_FILE);
}

export interface RegistryHealth {
  ok: boolean;
  /** Reason the file exists but could not be used; `null` when healthy. */
  fault: string | null;
}

/**
 * Health of the registry file. Re-reads it, so the answer is current — the
 * console calls this after listing workers and surfaces a fault in the UI
 * instead of silently showing an empty list.
 */
export function getRegistryHealth(): RegistryHealth {
  readState();
  return { ok: registryFault === null, fault: registryFault };
}

export function listWorkers(): WorkerRecord[] {
  return [...readState().workers].sort((a, b) => b.port - a.port);
}

export function getWorker(id: string): WorkerRecord | undefined {
  return readState().workers.find((worker) => worker.id === id);
}

export function upsertWorker(record: WorkerRecord): WorkerRecord {
  const state = readState();
  const workers = state.workers.filter((worker) => worker.id !== record.id);
  workers.push(record);
  writeState({ version: STATE_VERSION, workers });
  return record;
}

export function patchWorker(
  id: string,
  patch: Partial<WorkerRecord>,
): WorkerRecord | undefined {
  const state = readState();
  const index = state.workers.findIndex((worker) => worker.id === id);
  if (index === -1) return undefined;

  const updated: WorkerRecord = { ...state.workers[index], ...patch };
  state.workers[index] = updated;
  writeState({ version: STATE_VERSION, workers: state.workers });
  return updated;
}

export function removeWorkerRecord(id: string): boolean {
  const state = readState();
  const workers = state.workers.filter((worker) => worker.id !== id);
  if (workers.length === state.workers.length) return false;
  writeState({ version: STATE_VERSION, workers });
  return true;
}
