import { T } from '@start9labs/start-sdk'
import { vpnHandoff } from './fileModels/vpnHandoff'
import { handoffRecheck } from './fileModels/handoffRecheck'
import {
  type PackageId,
  type HandoffProgress,
  readNodeVpnStateFromTasks,
  runHandoffRecheck,
} from './vpnHandoff'

type Effects = T.Effects

/**
 * Reads each node's clearnet-vpn state from TunnelSats's own verified off-task
 * entry returned by `effects.checkDependencies({ packageIds })`.
 *
 * StartOS 0.4.3 enforces ActionAccess on cross-service `effects.action.getInput`
 * calls, and `clearnet-vpn` on lnd/c-lightning/eclair uses default "user"
 * access, so calling `getInput` fails with RPC error 38. Instead, StartOS
 * evaluates our recurring off-task host-side (for both running and stopped
 * nodes, without exposing private keys) and stores `TaskEntry.active` in
 * TunnelSats's own task map.
 *
 * Only a verified dedicated `:off` task (`clearnetVpnOffReplayId`) with
 * `active: false` returns `'off'`. Active, missing, unverified, or legacy
 * tasks (and `checkDependencies` rejections) return `'unknown'` (fail-closed,
 * so `raiseOff` creates or replaces the `:off` task and `setupDependencies`
 * keeps the node in `currentDependencies`).
 */
export async function readNodeVpnStates(
  effects: Effects,
  nodes: readonly PackageId[],
): Promise<Partial<Record<PackageId, 'off' | 'unknown'>>> {
  const states: Partial<Record<PackageId, 'off' | 'unknown'>> = {}
  if (nodes.length === 0) return states
  const uniqueNodes = [...new Set(nodes)]
  try {
    const deps = await effects.checkDependencies({ packageIds: uniqueNodes })
    const tasksByPackage = new Map(
      (Array.isArray(deps) ? deps : []).map((dep) => [
        dep.packageId as string,
        dep.tasks,
      ]),
    )
    for (const p of uniqueNodes) {
      const tasks = tasksByPackage.get(p)
      states[p] = tasks ? readNodeVpnStateFromTasks(p, tasks) : 'unknown'
    }
  } catch (e) {
    console.warn(
      `TunnelSats: could not read clearnet-vpn task state for ${uniqueNodes.join(', ')}; treating as on:`,
      e,
    )
    for (const p of uniqueNodes) {
      states[p] = 'unknown'
    }
  }
  return states
}

/** Wires runHandoffRecheck to the real StartOS effects. */
export async function checkHandoffProgress(
  effects: Effects,
): Promise<HandoffProgress> {
  return runHandoffRecheck({
    readState: () => vpnHandoff.read().once(),
    readInstalled: () => effects.getInstalledPackages(),
    readNodeVpn: (nodes) => readNodeVpnStates(effects, nodes),
    requestRecheck: () =>
      handoffRecheck.write(effects, {
        requestedAt: new Date().toISOString(),
      }),
  })
}
