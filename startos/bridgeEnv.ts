import { isIPv4 } from 'node:net'
import { utils } from '@start9labs/start-sdk'
import { sdk } from './sdk'
import { current } from './versions/current'

type Effects = Parameters<typeof sdk.host.getBridgeAddress>[0]

/**
 * The Tor service's SOCKS5 binding: `socksHostId` and `socksPort` in
 * startos/utils.ts of Start9Labs/tor-startos, mirrored because tor-startos is
 * not a dependency of this package.
 */
export const TOR_SOCKS_HOST_ID = 'socks'
export const TOR_SOCKS_PORT = 9050

/**
 * The port of the Tor service's SOCKS5 proxy on the bridge.
 * `<package>.startos` names (and StartOS 0.3's `tor.embassy`) are not
 * supported; dependents dial the bridge. 9050 is the one external port
 * StartOS guarantees, so with it as the fallback the value never changes when
 * Tor is installed or removed: `.const()` restarts main only if Tor's binding
 * moves. See "The Tor exception: always-on flags" in
 * https://docs.start9.com/packaging/0.4.0.x/service-to-service.html
 */
export function torSocksPort(effects: Effects) {
  return utils.Watchable.combine(
    effects,
    [
      sdk.host.getBridgeAddress(effects, {
        packageId: 'tor',
        hostId: TOR_SOCKS_HOST_ID,
        internalPort: TOR_SOCKS_PORT,
        fallbackPort: TOR_SOCKS_PORT,
      }),
    ],
    ([address]) => address && new URL(`socks5://${address}`).port,
  )
}

/**
 * The Tor proxy address as main reads it: the OS IP and torSocksPort, since
 * bridge.py dials an IP literal and the bridge address can be the
 * `startos.internal` hostname. `.const()`, so main re-runs if the port
 * changes. If the first read fails, null (bridgeEnv then leaves the proxy out
 * and Tor-routed NWC connections are refused) instead of failing all of main;
 * main is not re-run when the address becomes readable later.
 */
export async function readTorSocksAddress(
  effects: Effects,
): Promise<string | null> {
  try {
    const port = await torSocksPort(effects).const()
    return port && `${await sdk.getOsIp(effects)}:${port}`
  } catch (e) {
    console.warn(`TunnelSats: Tor SOCKS address unavailable: ${String(e)}`)
    return null
  }
}

/**
 * The environment of every bridge.py process main starts: the daemon and the
 * health and settlement commands. The daemon's sync loop and the health
 * command run NWC auto-renewal.
 *
 * PACKAGE_VERSION: bridge.py's User-Agent version, so both runtimes report the
 * version of this package build (version.json stays its fallback).
 *
 * TOR_SOCKS_HOST, TOR_SOCKS_PORT: the Tor proxy address from readTorSocksAddress,
 * which Tor-routed NWC relay connections dial. Left out unless it is
 * `<IPv4>:<port>`; bridge.py then refuses those connections instead of
 * dialling anything else.
 */
export function bridgeEnv(
  torSocksAddress: string | null,
): Record<string, string> {
  const env: Record<string, string> = {
    PACKAGE_VERSION: current.options.version,
  }
  const match = /^([0-9.]+):([0-9]{1,5})$/.exec(torSocksAddress ?? '')
  const port = Number(match?.[2])
  if (match && isIPv4(match[1]) && port >= 1 && port <= 65535) {
    env.TOR_SOCKS_HOST = match[1]
    env.TOR_SOCKS_PORT = String(port)
  }
  return env
}

/**
 * How long main lets `bridge.py health subscription` run before SIGKILL
 * (SubContainer.exec's default is 30 s). The command runs NWC auto-renewal,
 * and a renewal killed midway records nothing: no retry is scheduled, the Pay
 * Invoice fallback is never raised, and Renew is refused while the unpaid
 * invoice is valid. A wallet that never answers costs about 50 s per relay
 * (get_budget, get_balance and lookup_invoice 10 s each, pay_invoice 20 s), up
 * to twice that while a relay or the Tor circuit is slow to open, plus the
 * TunnelSats API calls around it. `bridge.py` caps each NIP-47 command to
 * `NWC_MAX_RELAYS = 3` relays and enforces a monotonic renewal deadline of
 * `NWC_AUTO_RENEW_DEADLINE_SECONDS = 180` inside `maybe_nwc_auto_renew()`, so
 * `_record_nwc_failure` always records the attempt and schedules backoff or
 * raises the Pay Invoice fallback before this 300 s SIGKILL. If
 * `HEALTH_SUBSCRIPTION_TIMEOUT_MS` changes, `NWC_AUTO_RENEW_DEADLINE_SECONDS`
 * in `bridge.py` must be updated to stay below it.
 */
export const HEALTH_SUBSCRIPTION_TIMEOUT_MS = 300_000

/** SubContainer.exec, as far as bridgeCommands uses it. */
type Exec<R> = (
  command: string[],
  options: {
    env: Record<string, string>
    timeout?: number
    abort?: AbortController
  },
) => Promise<R>

/**
 * The bridge.py commands main runs, each with `env` from bridgeEnv. Without a
 * timeout, SubContainer.exec's default (30 s) applies.
 *
 * Stopping main (stop, restart, a `.const()` re-run, the stop before a backup
 * or update) waits for in-flight health checks, and `health subscription` may
 * run a renewal for up to HEALTH_SUBSCRIPTION_TIMEOUT_MS. So leaving main's
 * context SIGKILLs that command, as a crash would: bridge.py resumes the
 * renewal on its next run (nwcAttempted, the reused invoice, lookup_invoice
 * before paying again). settle and settle-ack are left to finish.
 *
 * Each run gets its own AbortController, kept only while it runs:
 * SubContainer.exec never removes the abort listener it adds, so a controller
 * shared by every run would hold one listener and child process per run.
 */
export function bridgeCommands<R>(
  exec: Exec<R>,
  env: Record<string, string>,
  effects: Pick<Effects, 'onLeaveContext'>,
) {
  const running = new Set<AbortController>()
  effects.onLeaveContext(() => running.forEach((kill) => kill.abort()))
  const run = (args: string[], timeout?: number, abort?: AbortController) =>
    exec(['python3', '/app/bridge.py', ...args], { env, timeout, abort })
  return {
    healthSubscription: async () => {
      const kill = new AbortController()
      running.add(kill)
      try {
        return await run(
          ['health', 'subscription'],
          HEALTH_SUBSCRIPTION_TIMEOUT_MS,
          kill,
        )
      } finally {
        running.delete(kill)
      }
    },
    settle: () => run(['settle']),
    settleAck: (replayIds: string[]) => run(['settle-ack', ...replayIds]),
  }
}

/** The daemon's exec: docker_entrypoint.sh runs `bridge.py start` with `env`. */
export function bridgeDaemonExec(env: Record<string, string>): {
  command: [string, ...string[]]
  env: Record<string, string>
} {
  return { command: ['/app/docker_entrypoint.sh'], env }
}
