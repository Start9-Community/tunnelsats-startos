/**
 * Clearnet-VPN handoff between TunnelSats and the Lightning nodes.
 *
 * The node owns the tunnel (`clearnet-vpn` action in lnd/cln/eclair-startos);
 * this package only raises tasks. An empty `config` turns the node's VPN off,
 * so whenever the subscription moves to another node or is switched off, the
 * node we previously handed the tunnel to receives an "off" task. Otherwise
 * that node would keep running the same WireGuard key as the new node, and
 * the two would fight over one tunnel (handshake flapping, inbound delivered
 * to whichever node handshook last).
 *
 * StartOS 0.4.3 enforces ActionAccess (default "user") on cross-service
 * `effects.action.getInput` calls, and `clearnet-vpn` on lnd/cln/eclair is
 * hidden with "user" access, so TunnelSats cannot read another service's
 * `clearnet-vpn` input directly (doing so fails with RPC error 38). Instead,
 * TunnelSats raises a recurring off-task (`when: { condition:
 * 'input-not-matches', once: false }`, `input: buildOffTaskInput()`) under a
 * dedicated replay ID (`clearnetVpnOffReplayId`, `<pkg>:clearnet-vpn:off`).
 * StartOS evaluates the task host-side against the node's `clearnet-vpn`
 * input (for both running and stopped nodes, without exposing WireGuard
 * private keys) and stores `TaskEntry { task, active }` in TunnelSats's own
 * task map. `effects.checkDependencies({ packageIds })` returns that task map
 * once the node is in `currentDependencies`: `active: false` on a verified
 * off-task means `config` is `null` ('off'); `active: true` means a VPN is
 * configured ('on'); anything missing, unverified, or unreadable is 'unknown'
 * (fail closed, treated as 'on').
 *
 * On-tasks keep `<pkg>:clearnet-vpn` (`clearnetVpnReplayId`) while off-tasks
 * use `<pkg>:clearnet-vpn:off` (`clearnetVpnOffReplayId`). Separate replay
 * IDs prevent StartOS's `create_task` from inheriting a stale `active: false`
 * from a satisfied on-task if a target node is temporarily uninitialized.
 * `readNodeVpnStateFromTasks` also accepts a verified legacy off-task stored
 * at `<pkg>:clearnet-vpn` so boxes stuck on 1.0.0:2/1.0.0:3 self-heal on
 * upgrade, while never mistaking a satisfied on-task for 'off'.
 *
 * Limitation: because StartOS evaluates `config === null` host-side without
 * exposing the node's WireGuard config, the task-based reader cannot
 * distinguish a non-TunnelSats ('foreign') VPN from a TunnelSats tunnel on a
 * checked node. Once `vpn-handoff.json` exists, only nodes TunnelSats tracks
 * in `activeTarget` / `pendingOff` are checked. `handedOutKeys` continues to
 * be persisted in `vpn-handoff.json` for schema backward compatibility, and
 * `readNodeVpnState` / 'foreign' remain supported by the planner.
 *
 * StartOS does not reap tasks that are not re-raised, and it hides tasks on
 * packages that are not current dependencies, so every node that still owes
 * an off stays in `pendingOff` (declared as an `exists` dependency in
 * dependencies.ts) until it is off or uninstalled.
 *
 * StartOS cannot order tasks across packages either, so the new node's
 * on-task is withheld until every previous node is off or uninstalled. The
 * caller watches those nodes' status, so accepting the off-task on a running
 * node (which restarts it) re-runs the planner and releases the on-task.
 * StartOS offers no change notification for action input, so an off-task
 * accepted on a node that stays stopped (or an off-task that immediately
 * evaluates to `active: false` on a fresh multi-node install) changes nothing
 * the status watch sees. For that case a TunnelSats health check polls
 * pending nodes (runHandoffRecheck) and requests a re-run once one of them is
 * off.
 *
 * Without a handoff record (fresh install, upgrade from a build that had
 * none, unreadable file) every installed node other than the target is
 * checked, so a tunnel handed out before the record existed is found too.
 */

import { derivePublicKey } from './keygen'

export type PackageId = 'lnd' | 'c-lightning' | 'eclair'

export const ALL_PACKAGE_IDS: readonly PackageId[] = [
  'lnd',
  'c-lightning',
  'eclair',
]

export const CLEARNET_VPN_ACTION_ID = 'clearnet-vpn'

export function clearnetVpnReplayId(packageId: PackageId): string {
  return `${packageId}:${CLEARNET_VPN_ACTION_ID}`
}

/**
 * Distinct replay ID for clearnet-vpn off-tasks so `create_task` cannot
 * inherit a stale `active: false` from a satisfied on-task at
 * `clearnetVpnReplayId(packageId)` when a node is temporarily uninitialized.
 */
export function clearnetVpnOffReplayId(packageId: PackageId): string {
  return `${packageId}:${CLEARNET_VPN_ACTION_ID}:off`
}

export interface VpnHandoffState {
  /** The node we last raised an on-task for. */
  activeTarget: PackageId | null
  /** Nodes that still owe us an off. */
  pendingOff: PackageId[]
  /**
   * Public keys of the tunnels we raised an on-task with, oldest first.
   * Deliberately uncapped: an evicted key would make a node still running
   * that tunnel read as foreign, so it would never be asked to turn it off.
   * A key is only added when a new WireGuard key is handed out (a new
   * subscription), so the list stays small. Missing in records written
   * before it existed.
   */
  handedOutKeys?: string[]
  /**
   * Nodes whose on- or off-task could not be raised on the last run. The
   * handoff health check requests a re-run while any is installed, so a
   * transient failure never leaves the operator without a task.
   */
  unraised?: PackageId[]
  /**
   * Updating our own tasks (Renew reminder, retired task keys) failed on the
   * last run; the handoff health check requests a re-run while set.
   */
  retryOwnTasks?: boolean
}

export const EMPTY_HANDOFF_STATE: VpnHandoffState = {
  activeTarget: null,
  pendingOff: [],
  handedOutKeys: [],
  unraised: [],
  retryOwnTasks: false,
}

/** What identifies a tunnel as one TunnelSats handed out. */
export interface TunnelOwnership {
  /** The WireGuard config TunnelSats currently holds. */
  ownConf: string | null | undefined
  /** Public keys of tunnels handed out before (VpnHandoffState). */
  handedOutKeys: readonly string[]
}

export interface DesiredVpn {
  targetPackage: PackageId
  announceEndpoint: string | null
  wgConf: string
}

/**
 * A node's clearnet-vpn state: 'off' means `config` is null, 'on' means a VPN
 * is configured, 'foreign' a non-TunnelSats VPN when config inspection is
 * available, and 'unknown' missing/unverified/unreadable (treated as on).
 */
export type NodeVpnState = 'on' | 'off' | 'foreign' | 'unknown'

export interface ClearnetVpnPlan {
  on: { packageId: PackageId; config: string; announce: string } | null
  /** The target's on-task, withheld until these nodes are off. */
  held: { packageId: PackageId; waitingFor: PackageId[] } | null
  /** Nodes to raise (or keep raising) the off-task on. */
  off: PackageId[]
  /** Nodes that are off or gone; their task gets cleared. */
  retire: PackageId[]
  next: VpnHandoffState
}

function isPackageId(v: unknown): v is PackageId {
  return typeof v === 'string' && (ALL_PACKAGE_IDS as string[]).includes(v)
}

/**
 * The nodes that may still run a tunnel we handed out: those in the record,
 * or, without a record, every installed node. The target is never one.
 */
export function previousNodes(
  state: VpnHandoffState | null | undefined,
  installed: readonly string[],
  target: PackageId | null,
): PackageId[] {
  const from = state
    ? [...(state.pendingOff ?? []), state.activeTarget]
    : ALL_PACKAGE_IDS.filter((p) => installed.includes(p))
  const out: PackageId[] = []
  for (const p of from) {
    if (isPackageId(p) && p !== target && !out.includes(p)) out.push(p)
  }
  return out
}

/** Only a config we can announce is handed over; never a half-configured tunnel. */
export function handedOverTarget(desired: DesiredVpn | null): PackageId | null {
  return desired && desired.announceEndpoint ? desired.targetPackage : null
}

export function planClearnetVpnTasks(params: {
  desired: DesiredVpn | null
  /** null: no handoff record (see module doc). */
  state: VpnHandoffState | null | undefined
  installed: readonly string[]
  nodeVpn: Partial<Record<PackageId, NodeVpnState>>
}): ClearnetVpnPlan {
  const { desired, installed, nodeVpn } = params
  const prev = params.state ?? EMPTY_HANDOFF_STATE

  const target = handedOverTarget(desired)
  const onCandidate =
    desired && target
      ? {
          packageId: target,
          config: desired.wgConf,
          announce: desired.announceEndpoint as string,
        }
      : null

  // A foreign VPN is never ours to turn off, tracked node or not: ownership
  // is decided by key (see module doc), so an older TunnelSats key behind a
  // bare IP still reads as on.
  const off: PackageId[] = []
  const retire: PackageId[] = []
  for (const p of previousNodes(params.state, installed, target)) {
    const vpn = nodeVpn[p]
    if (!installed.includes(p) || vpn === 'off' || vpn === 'foreign') {
      retire.push(p)
    } else {
      off.push(p)
    }
  }

  // StartOS cannot order tasks across packages. If the new node's on-task
  // were raised while a previous node may still run the tunnel, accepting it
  // first would put one WireGuard key on two nodes. So it is withheld until
  // every previous node is off or uninstalled. A target that already holds
  // the tunnel is never withheld.
  const hold =
    onCandidate !== null && prev.activeTarget !== target && off.length > 0
  const on = hold ? null : onCandidate

  return {
    on,
    held: hold && target ? { packageId: target, waitingFor: [...off] } : null,
    off,
    retire,
    next: {
      activeTarget: on ? target : null,
      pendingOff: off,
      handedOutKeys: recordHandedOut(
        prev.handedOutKeys ?? [],
        on ? tunnelFingerprint(on.config) : null,
      ),
    },
  }
}

/**
 * Appends a handed-out key (moved to the end if already known). Recorded
 * when the on-task is planned, even if raising it then fails: the key is
 * ours either way.
 */
function recordHandedOut(
  keys: readonly string[],
  key: string | null,
): string[] {
  const out = [
    ...new Set(keys.filter((k) => typeof k === 'string' && k && k !== key)),
  ]
  if (key) out.push(key)
  return out
}

/**
 * The on-task input for the target node. The StartOS UI trims every string
 * field before it submits an action form (FormComponent.onClick calls
 * trim() in form.service.ts, start-os v0.4.0.2), and the node stores the
 * submitted config verbatim. StartOS compares strings exactly, both when the
 * task is run (submitted input against `accept`) and when it is raised again
 * (`accept` against the node's current input). So `set` and the first
 * `accept` entry are trimmed the same way (String.prototype.trim): a config
 * ending in a newline, as every Buy provisions, would otherwise never match
 * and the task would stay active after the operator accepted it. The
 * verbatim pair, added only when it differs, matches a node set without the
 * UI (e.g. start-cli).
 */
export function buildOnTaskInput(config: string, announce: string) {
  const trimmed = { config: config.trim(), announce: announce.trim() }
  const verbatimDiffers =
    trimmed.config !== config || trimmed.announce !== announce
  return {
    kind: 'partial' as const,
    accept: verbatimDiffers ? [trimmed, { config, announce }] : [trimmed],
    set: { ...trimmed },
  }
}

export function buildOffTaskInput() {
  return {
    kind: 'partial' as const,
    accept: [{ config: null }],
    set: { config: null, announce: null },
  }
}

const PRIVATE_KEY_LINE = /^[ \t]*PrivateKey[ \t]*=[ \t]*(\S+)/im
const ENDPOINT_LINE = /^[ \t]*Endpoint[ \t]*=[ \t]*(\S+)/im

function endpointHost(endpoint: string): string {
  if (endpoint.startsWith('[')) {
    const end = endpoint.indexOf(']')
    return end === -1 ? endpoint : endpoint.slice(1, end)
  }
  return endpoint.replace(/:\d+$/, '')
}

/**
 * The public key of a WireGuard config's interface, or null when the config
 * has no parsable private key. Public keys are what we persist, so the
 * handoff record never holds a secret.
 */
export function tunnelFingerprint(
  config: string | null | undefined,
): string | null {
  const key = config?.match(PRIVATE_KEY_LINE)?.[1]
  if (!key) return null
  try {
    return derivePublicKey(key)
  } catch {
    return null
  }
}

/**
 * A tunnel TunnelSats handed out: it uses our current WireGuard key or one we
 * handed out before, or it peers with a TunnelSats server.
 */
export function isTunnelsatsTunnel(
  config: string,
  ownership: TunnelOwnership,
): boolean {
  const key = config.match(PRIVATE_KEY_LINE)?.[1]
  const ownKey = ownership.ownConf?.match(PRIVATE_KEY_LINE)?.[1]
  if (key && ownKey && key === ownKey) return true
  const fingerprint = tunnelFingerprint(config)
  if (fingerprint && ownership.handedOutKeys.includes(fingerprint)) return true
  const endpoint = config.match(ENDPOINT_LINE)?.[1]
  if (!endpoint) return false
  const host = endpointHost(endpoint).toLowerCase()
  return host === 'tunnelsats.com' || host.endsWith('.tunnelsats.com')
}

/**
 * Minimal structural shape of a StartOS `TaskEntry` returned by
 * `effects.checkDependencies({ packageIds })`.
 */
export interface ClearnetVpnTaskEntry {
  active: boolean
  task?: {
    packageId?: string
    actionId?: string
    when?: {
      condition?: string
      once?: boolean
    } | null
    input?: {
      kind?: string
      accept?: readonly unknown[] | null
      set?: Record<string, unknown> | null
    } | null
  } | null
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Verifies that a StartOS task entry is a recurring TunnelSats clearnet-vpn
 * off-task for `packageId` (`set.config === null` and a non-empty `accept`
 * list where every entry requires `config: null`). Rejects on-tasks, other
 * actions/packages, one-shot triggers, and permissive `accept` entries so a
 * satisfied on-task (`active: false`) can never be mistaken for `'off'`.
 */
export function isOffTaskEntry(
  packageId: PackageId,
  entry: ClearnetVpnTaskEntry | null | undefined,
): entry is ClearnetVpnTaskEntry {
  if (!isPlainRecord(entry) || typeof entry.active !== 'boolean') return false
  const task = entry.task
  if (!isPlainRecord(task)) return false
  if (task.packageId !== packageId) return false
  if (task.actionId !== CLEARNET_VPN_ACTION_ID) return false
  if (!isPlainRecord(task.when)) return false
  if (task.when.condition !== 'input-not-matches') return false
  if (task.when.once !== false && task.when.once !== undefined) return false
  const input = task.input
  if (!isPlainRecord(input) || input.kind !== 'partial') return false
  if (!isPlainRecord(input.set)) return false
  if (!('config' in input.set) || input.set.config !== null) return false
  if (!Array.isArray(input.accept) || input.accept.length === 0) return false
  return input.accept.every(
    (candidate) =>
      isPlainRecord(candidate) &&
      'config' in candidate &&
      candidate.config === null,
  )
}

/**
 * Classifies a node's clearnet-vpn state strictly from TunnelSats's own
 * verified off-task entry in `effects.checkDependencies` results.
 *
 * Checks `clearnetVpnOffReplayId(packageId)` first; when absent, also accepts
 * a verified legacy off-task at `clearnetVpnReplayId(packageId)` so boxes
 * already stuck on 1.0.0:2/1.0.0:3 self-heal on upgrade. Never treats an
 * on-task (even with `active: false`) as `'off'`.
 */
export function readNodeVpnStateFromTasks(
  packageId: PackageId,
  tasks:
    | Readonly<Record<string, ClearnetVpnTaskEntry | null | undefined>>
    | null
    | undefined,
): NodeVpnState {
  if (!isPlainRecord(tasks)) return 'unknown'
  const offKey = clearnetVpnOffReplayId(packageId)
  if (Object.prototype.hasOwnProperty.call(tasks, offKey)) {
    const entry = tasks[offKey]
    if (!isOffTaskEntry(packageId, entry)) return 'unknown'
    return entry.active ? 'on' : 'off'
  }
  const legacyKey = clearnetVpnReplayId(packageId)
  if (Object.prototype.hasOwnProperty.call(tasks, legacyKey)) {
    const entry = tasks[legacyKey]
    if (!isOffTaskEntry(packageId, entry)) return 'unknown'
    return entry.active ? 'on' : 'off'
  }
  return 'unknown'
}

/**
 * A node's clearnet-vpn state from its raw action input
 * (`{ config, announce }`), kept for direct input inspection and tests.
 * Unreadable or unexpected input is unknown.
 */
export function readNodeVpnState(
  value: Record<string, unknown> | null | undefined,
  ownership: TunnelOwnership,
): NodeVpnState {
  if (!value) return 'unknown'
  const config = value.config
  if (config === null || config === undefined) return 'off'
  if (typeof config !== 'string') return 'unknown'
  if (!config.trim()) return 'off'
  return isTunnelsatsTunnel(config, ownership) ? 'on' : 'foreign'
}

export interface ClearnetVpnOps {
  raiseOn: (on: NonNullable<ClearnetVpnPlan['on']>) => Promise<unknown>
  raiseOff: (packageId: PackageId) => Promise<unknown>
  /**
   * Clears the task TunnelSats raised on this node, if any. StartOS keeps
   * tasks in the raising package's task map and clear_tasks only mutates the
   * caller's own map, so retiring a node (including one running a foreign
   * VPN) never removes a prompt another package raised there.
   */
  clear: (packageId: PackageId) => Promise<unknown>
}

export interface ClearnetVpnOutcome {
  raised: PackageId[]
  cleared: PackageId[]
  /**
   * The on-task this run did not raise because clearing another node's task
   * failed (not an operational failure of the on-task itself).
   */
  withheldOn: { packageId: PackageId; until: PackageId[] } | null
  failures: {
    packageId: PackageId
    op: 'on' | 'off' | 'clear'
    error: string
  }[]
}

/**
 * Applies a plan. Every operation is idempotent, and a failed one is retried
 * on the next run because the plan's `next` state keeps it pending. Failures
 * are returned rather than thrown, so one unreachable node cannot block the
 * handoff on the others.
 *
 * Retired tasks are cleared first and the on-task is raised last, only when
 * every clear succeeded. A node that never accepted its on-task reads as off
 * and is retired; if its task survived, the operator could accept both it
 * and the new node's on-task and run one WireGuard key on two nodes.
 */
export async function executeClearnetVpnPlan(
  plan: ClearnetVpnPlan,
  ops: ClearnetVpnOps,
): Promise<ClearnetVpnOutcome> {
  const outcome: ClearnetVpnOutcome = {
    raised: [],
    cleared: [],
    withheldOn: null,
    failures: [],
  }
  const attempt = async (
    packageId: PackageId,
    op: 'on' | 'off' | 'clear',
    fn: () => Promise<unknown>,
  ) => {
    try {
      await fn()
      ;(op === 'clear' ? outcome.cleared : outcome.raised).push(packageId)
    } catch (e) {
      outcome.failures.push({
        packageId,
        op,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  for (const p of plan.retire) await attempt(p, 'clear', () => ops.clear(p))
  for (const p of plan.off) await attempt(p, 'off', () => ops.raiseOff(p))
  if (plan.on) {
    const on = plan.on
    const uncleared = outcome.failures
      .filter((f) => f.op === 'clear')
      .map((f) => f.packageId)
    if (uncleared.length > 0) {
      outcome.withheldOn = { packageId: on.packageId, until: uncleared }
    } else {
      await attempt(on.packageId, 'on', () => ops.raiseOn(on))
    }
  }
  return outcome
}

/**
 * The state to persist after a plan ran. A node whose task clear failed stays
 * in `pendingOff`, so the next run retries the clear instead of stranding an
 * obsolete prompt. A withheld on-task leaves no active target, so the next
 * run treats the target as new again. A node whose raise failed is already
 * pending (off) or the target (on), so the next run raises it again; it is
 * listed in `unraised` so the handoff health check requests that run.
 */
export function nextStateAfter(
  plan: ClearnetVpnPlan,
  outcome: ClearnetVpnOutcome,
): Required<VpnHandoffState> {
  const pendingOff = [...plan.next.pendingOff]
  const unraised: PackageId[] = []
  for (const f of outcome.failures) {
    const list = f.op === 'clear' ? pendingOff : unraised
    if (!list.includes(f.packageId)) list.push(f.packageId)
  }
  return {
    activeTarget: outcome.withheldOn ? null : plan.next.activeTarget,
    pendingOff,
    handedOutKeys: [...(plan.next.handedOutKeys ?? [])],
    unraised,
    retryOwnTasks: false,
  }
}

/**
 * Whether persisting `next` would change nothing. A missing record (null) is
 * never the same, so the first run always writes one.
 */
export function sameHandoffState(
  prev: VpnHandoffState | null | undefined,
  next: VpnHandoffState,
): boolean {
  if (!prev) return false
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i])
  return (
    (prev.activeTarget ?? null) === next.activeTarget &&
    same(prev.pendingOff ?? [], next.pendingOff) &&
    same(prev.handedOutKeys ?? [], next.handedOutKeys ?? []) &&
    same(prev.unraised ?? [], next.unraised ?? []) &&
    (prev.retryOwnTasks ?? false) === (next.retryOwnTasks ?? false)
  )
}

/** Display names for operator-facing messages. */
export const NODE_TITLES: Record<PackageId, string> = {
  lnd: 'LND',
  'c-lightning': 'Core Lightning',
  eclair: 'Eclair',
}

export interface HandoffProgress {
  /** Pending nodes that may still run the tunnel. */
  waitingFor: PackageId[]
  /**
   * Pending nodes that are off, uninstalled or now run a foreign VPN; the
   * next run retires them.
   */
  resolved: PackageId[]
  /** Installed nodes whose task could not be raised; the next run retries. */
  retrying: PackageId[]
  /** Updating our own tasks failed; the next run retries. */
  retryingOwnTasks: boolean
}

/** Classifies the recorded pending nodes the same way the planner does. */
export function handoffProgress(
  state: VpnHandoffState | null | undefined,
  installed: readonly string[],
  nodeVpn: Partial<Record<PackageId, NodeVpnState>>,
): HandoffProgress {
  const progress: HandoffProgress = {
    waitingFor: [],
    resolved: [],
    retrying: [
      ...new Set(
        (state?.unraised ?? []).filter(
          (p) => isPackageId(p) && installed.includes(p),
        ),
      ),
    ],
    retryingOwnTasks: state?.retryOwnTasks ?? false,
  }
  for (const p of new Set((state?.pendingOff ?? []).filter(isPackageId))) {
    const vpn = nodeVpn[p]
    if (!installed.includes(p) || vpn === 'off' || vpn === 'foreign') {
      progress.resolved.push(p)
    } else {
      progress.waitingFor.push(p)
    }
  }
  return progress
}

export interface HandoffRecheckOps {
  readState: () => Promise<VpnHandoffState | null>
  readInstalled: () => Promise<readonly string[]>
  /** Reads the clearnet-vpn state of each installed pending node. */
  readNodeVpn: (
    nodes: readonly PackageId[],
    state: VpnHandoffState,
  ) => Promise<Partial<Record<PackageId, NodeVpnState>>>
  /** Makes handoffInit re-run (it watches the recheck file). */
  requestRecheck: () => Promise<unknown>
}

/**
 * Polled by a health check. Reports handoff progress and requests a
 * handoffInit re-run when a pending node turned off without a status
 * change (off-task accepted on a stopped node), so the held on-task is
 * released, or when a task (a node's or our own) could not be updated last
 * run, so it is retried (the poll interval is the backoff).
 */
export async function runHandoffRecheck(
  ops: HandoffRecheckOps,
): Promise<HandoffProgress> {
  const state = await ops.readState()
  const pending = (state?.pendingOff ?? []).filter(isPackageId)
  if (
    !state ||
    (pending.length === 0 &&
      (state.unraised ?? []).length === 0 &&
      !state.retryOwnTasks)
  ) {
    return {
      waitingFor: [],
      resolved: [],
      retrying: [],
      retryingOwnTasks: false,
    }
  }
  const installed = await ops.readInstalled()
  const toRead = pending.filter((p) => installed.includes(p))
  const nodeVpn = toRead.length > 0 ? await ops.readNodeVpn(toRead, state) : {}
  const progress = handoffProgress(state, installed, nodeVpn)
  if (
    progress.resolved.length > 0 ||
    progress.retrying.length > 0 ||
    progress.retryingOwnTasks
  ) {
    await ops.requestRecheck()
  }
  return progress
}

/**
 * handoffInit re-runs whenever a watched file changes, and runs can
 * overlap. The handoff reads its previous state and writes the next one, so
 * runs are serialized; otherwise a quick lnd->cln->eclair switch could lose
 * the off-task for lnd. The configuration is read only once a run holds the
 * queue: a run that read it before queueing could, after a newer target
 * change completed, redo the handoff for the old target.
 */
export function createHandoffQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  return function enqueue<C, T>(
    readConfig: () => Promise<C>,
    run: (config: C) => Promise<T>,
  ): Promise<{ config: C; result: T }> {
    const job = async () => {
      const config = await readConfig()
      return { config, result: await run(config) }
    }
    const p = tail.then(job, job)
    tail = p.catch(() => undefined)
    return p
  }
}
