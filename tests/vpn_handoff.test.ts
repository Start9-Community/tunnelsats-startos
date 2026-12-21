import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import {
  planClearnetVpnTasks,
  readNodeVpnState,
  readNodeVpnStateFromTasks,
  isOffTaskEntry,
  clearnetVpnReplayId,
  clearnetVpnOffReplayId,
  previousNodes,
  handedOverTarget,
  executeClearnetVpnPlan,
  nextStateAfter,
  handoffProgress,
  runHandoffRecheck,
  buildOnTaskInput,
  buildOffTaskInput,
  tunnelFingerprint,
  sameHandoffState,
  createHandoffQueue,
  type ClearnetVpnPlan,
  type ClearnetVpnTaskEntry,
  type PackageId,
  type VpnHandoffState,
} from '../startos/vpnHandoff'
import { readNodeVpnStates } from '../startos/handoffIO'
import { generateWireguardKeypair } from '../startos/keygen'
import {
  createClearnetVpnOps,
  getDependenciesForConfig,
  getTargetVpnConfig,
} from '../startos/dependencies'

/** The fields every plan test asserts on; handedOutKeys has its own tests. */
const core = (s: VpnHandoffState) => ({
  activeTarget: s.activeTarget,
  pendingOff: s.pendingOff,
})

const CONF =
  '[Interface]\nPrivateKey = x\n[Peer]\nEndpoint = de2.tunnelsats.com:51820\n'
const ALL_INSTALLED = ['lnd', 'c-lightning', 'eclair']
const ALL_OFF = { lnd: 'off', 'c-lightning': 'off', eclair: 'off' } as const

function desired(
  targetPackage: 'lnd' | 'c-lightning' | 'eclair',
  announceEndpoint: string | null = 'de2.tunnelsats.com:24556',
) {
  return { targetPackage, announceEndpoint, wgConf: CONF }
}

// --- bootstrap (no handoff record: fresh install, upgrade, unreadable file)

test('bootstrap: nodes without a tunnel are retired and the target gets its on-task at once', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: null,
    installed: ALL_INSTALLED,
    nodeVpn: ALL_OFF,
  })
  assert.deepEqual(plan.on, {
    packageId: 'lnd',
    config: CONF,
    announce: 'de2.tunnelsats.com:24556',
  })
  assert.equal(plan.held, null)
  assert.deepEqual(plan.off, [])
  assert.deepEqual(plan.retire, ['c-lightning', 'eclair'])
  assert.deepEqual(core(plan.next), { activeTarget: 'lnd', pendingOff: [] })
})

test('bootstrap: a node that already runs a tunnel is asked to turn off first', () => {
  // e.g. a box upgraded from a build that handed out clearnet-vpn tasks
  // before the handoff record existed.
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: null,
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on', eclair: 'off' },
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.held, {
    packageId: 'c-lightning',
    waitingFor: ['lnd'],
  })
  assert.deepEqual(plan.off, ['lnd'])
  assert.deepEqual(plan.retire, ['eclair'])
  assert.deepEqual(core(plan.next), { activeTarget: null, pendingOff: ['lnd'] })
})

test('bootstrap: a VPN TunnelSats did not configure is left alone and does not block activation', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: null,
    installed: ALL_INSTALLED,
    nodeVpn: { 'c-lightning': 'foreign', eclair: 'off' },
  })
  assert.equal(plan.on?.packageId, 'lnd')
  assert.equal(plan.held, null)
  assert.deepEqual(plan.off, [])
  assert.deepEqual(plan.retire, ['c-lightning', 'eclair'])
})

test('a tracked node whose tunnel was replaced by an unrelated VPN is left alone', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'lnd', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'foreign' },
  })
  assert.equal(plan.on?.packageId, 'c-lightning')
  assert.deepEqual(plan.off, [])
  assert.deepEqual(plan.retire, ['lnd'])
})

test('bootstrap: a node whose state cannot be read holds the on-task (fail closed)', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: null,
    installed: ['lnd', 'eclair'],
    nodeVpn: {},
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.off, ['eclair'])
})

test('bootstrap with TunnelSats off and no node tunnels leaves nothing behind', () => {
  const plan = planClearnetVpnTasks({
    desired: null,
    state: null,
    installed: ALL_INSTALLED,
    nodeVpn: ALL_OFF,
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.off, [])
  assert.deepEqual(core(plan.next), { activeTarget: null, pendingOff: [] })
})

// --- tracked transitions

test('first activation with an empty record raises the on-task on the target only', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: { activeTarget: null, pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: {},
  })
  assert.equal(plan.on?.packageId, 'lnd')
  assert.deepEqual(plan.off, [])
  assert.deepEqual(plan.retire, [])
  assert.deepEqual(core(plan.next), { activeTarget: 'lnd', pendingOff: [] })
})

test('switching nodes raises the off-task on the previous node and holds the new on-task', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'lnd', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  // lnd still runs the tunnel: raising c-lightning's on-task now would let
  // both nodes run the same WireGuard key.
  assert.equal(plan.on, null)
  assert.deepEqual(plan.held, {
    packageId: 'c-lightning',
    waitingFor: ['lnd'],
  })
  assert.deepEqual(plan.off, ['lnd'])
  assert.deepEqual(plan.retire, [])
  assert.deepEqual(core(plan.next), { activeTarget: null, pendingOff: ['lnd'] })
})

test('the held on-task is raised once the previous node is off', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: null, pendingOff: ['lnd'] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'off' },
  })
  assert.equal(plan.on?.packageId, 'c-lightning')
  assert.equal(plan.held, null)
  assert.deepEqual(plan.retire, ['lnd'])
  assert.deepEqual(core(plan.next), {
    activeTarget: 'c-lightning',
    pendingOff: [],
  })
})

test('the held on-task is raised when the previous node is uninstalled', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: null, pendingOff: ['lnd'] },
    installed: ['c-lightning'],
    nodeVpn: {},
  })
  assert.equal(plan.on?.packageId, 'c-lightning')
  assert.deepEqual(plan.retire, ['lnd'])
})

test('a previous node whose state cannot be read keeps holding the on-task (fail closed)', () => {
  // Covers a stopped or still-initializing node: started before turning its
  // tunnel off, it would bring the tunnel back up next to the new node.
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'lnd', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'unknown' },
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.held, { packageId: 'c-lightning', waitingFor: ['lnd'] })
  assert.deepEqual(plan.off, ['lnd'])
})

test('an already-active target is never held (the owing node stays tracked)', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'c-lightning', pendingOff: ['lnd'] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  assert.equal(plan.on?.packageId, 'c-lightning')
  assert.deepEqual(core(plan.next), {
    activeTarget: 'c-lightning',
    pendingOff: ['lnd'],
  })
})

test('turning the subscription off raises the off-task on the active node', () => {
  const plan = planClearnetVpnTasks({
    desired: null,
    state: { activeTarget: 'eclair', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { eclair: 'on' },
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.off, ['eclair'])
  assert.deepEqual(core(plan.next), {
    activeTarget: null,
    pendingOff: ['eclair'],
  })
})

test('a config that cannot be announced is handed over as off, never as a half-configured tunnel', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd', null),
    state: { activeTarget: 'lnd', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.off, ['lnd'])
  assert.deepEqual(core(plan.next), { activeTarget: null, pendingOff: ['lnd'] })
})

test('an uninstalled pending node is retired (its tunnel went with it)', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'lnd', pendingOff: ['eclair'] },
    installed: ['c-lightning', 'lnd'],
    nodeVpn: { lnd: 'on' },
  })
  assert.deepEqual(plan.off, ['lnd'])
  assert.deepEqual(plan.retire, ['eclair'])
  assert.deepEqual(plan.next.pendingOff, ['lnd'])
})

test('switching back to a node that owes an off waits for the other node, then hands it the on-task', () => {
  const held = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: { activeTarget: 'c-lightning', pendingOff: ['lnd'] },
    installed: ALL_INSTALLED,
    nodeVpn: { 'c-lightning': 'on', lnd: 'on' },
  })
  assert.equal(held.on, null)
  assert.deepEqual(held.off, ['c-lightning'])
  assert.deepEqual(core(held.next), {
    activeTarget: null,
    pendingOff: ['c-lightning'],
  })

  const released = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: held.next,
    installed: ALL_INSTALLED,
    nodeVpn: { 'c-lightning': 'off' },
  })
  assert.equal(released.on?.packageId, 'lnd')
  assert.deepEqual(released.retire, ['c-lightning'])
  assert.deepEqual(core(released.next), { activeTarget: 'lnd', pendingOff: [] })
})

test('re-enabling the node that owes an off hands it the on-task directly', () => {
  const plan = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: { activeTarget: null, pendingOff: ['lnd'] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  assert.equal(plan.on?.packageId, 'lnd')
  assert.deepEqual(plan.off, [])
  assert.deepEqual(core(plan.next), { activeTarget: 'lnd', pendingOff: [] })
})

test('switching away and back before the previous node turned off never forces an off/on cycle', () => {
  // lnd runs the tunnel; the operator picks c-lightning, then lnd again
  // before lnd accepted its off-task.
  const away = planClearnetVpnTasks({
    desired: desired('c-lightning'),
    state: { activeTarget: 'lnd', pendingOff: [] },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  assert.equal(away.on, null)
  assert.deepEqual(core(away.next), { activeTarget: null, pendingOff: ['lnd'] })

  const back = planClearnetVpnTasks({
    desired: desired('lnd'),
    state: away.next,
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  // lnd is the target again: raiseOn clears its off-task replay ID and raises
  // the on-task at once, and c-lightning never received anything.
  assert.equal(back.on?.packageId, 'lnd')
  assert.equal(back.held, null)
  assert.deepEqual(back.off, [])
  assert.deepEqual(back.retire, [])
  assert.deepEqual(core(back.next), { activeTarget: 'lnd', pendingOff: [] })
})

test('duplicate and malformed state entries are normalised', () => {
  const plan = planClearnetVpnTasks({
    desired: null,
    state: {
      activeTarget: 'lnd',
      pendingOff: ['lnd', 'lnd', 'eclair', 'bogus' as never],
    },
    installed: ALL_INSTALLED,
    nodeVpn: {},
  })
  assert.deepEqual(plan.off, ['lnd', 'eclair'])
})

// --- contract helpers

test('task inputs follow the node clearnet-vpn contract', () => {
  // CONF ends with a newline, like every configuration Buy provisions.
  assert.deepEqual(buildOnTaskInput(CONF, 'h:1'), {
    kind: 'partial',
    accept: [
      { config: CONF.trim(), announce: 'h:1' },
      { config: CONF, announce: 'h:1' },
    ],
    set: { config: CONF.trim(), announce: 'h:1' },
  })
  // An empty config turns the node's VPN off (lnd/cln/eclair clearnet-vpn).
  assert.deepEqual(buildOffTaskInput(), {
    kind: 'partial',
    accept: [{ config: null }],
    set: { config: null, announce: null },
  })
})

test('buildOnTaskInput trims set and keeps the verbatim accept entry only when it differs', () => {
  const padded = buildOnTaskInput(`\n${CONF}\r\n`, ' h:1\n')
  assert.deepEqual(padded.set, { config: CONF.trim(), announce: 'h:1' })
  assert.deepEqual(padded.accept, [
    { config: CONF.trim(), announce: 'h:1' },
    { config: `\n${CONF}\r\n`, announce: ' h:1\n' },
  ])
  // A configuration stored through the StartOS form (Import, Configure) is
  // already trimmed: one entry, no duplicate.
  const trimmed = buildOnTaskInput(CONF.trim(), 'h:1')
  assert.deepEqual(trimmed.set, { config: CONF.trim(), announce: 'h:1' })
  assert.deepEqual(trimmed.accept, [{ config: CONF.trim(), announce: 'h:1' }])
  // Trimming only touches the ends: the configuration lines stay intact.
  assert.match(padded.set.config, /PrivateKey = x\n\[Peer\]\nEndpoint = /)
})

/**
 * What the StartOS UI submits when the operator runs a task: the form is
 * prefilled with the task's `set`, and FormComponent.onClick trims it first
 * (form.service.ts trim(): every string control becomes `value.trim() ||
 * null`; start-os v0.4.0.2). This models that external behaviour; it is not
 * TunnelSats code.
 */
function startosFormSubmission(
  set: Record<string, string | null>,
): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(set).map(([k, v]) => [
      k,
      typeof v === 'string' ? v.trim() || null : v,
    ]),
  )
}

test('accepting the on-task through the StartOS form matches an accept entry', () => {
  // StartOS deactivates the task only if the submitted input equals an
  // accept entry (string equality). The node stores the submitted config
  // verbatim, so the next raise of the task matches the same entry and the
  // task stays cleared. Without trimming, a configuration with a trailing
  // newline never matched and the activation task stayed active.
  for (const conf of [CONF, CONF.trim(), `\n${CONF}\r\n`]) {
    const input = buildOnTaskInput(conf, 'de2.tunnelsats.com:24556')
    const submitted = startosFormSubmission(input.set)
    assert.ok(
      input.accept.some((entry) => isDeepStrictEqual(entry, submitted)),
      `submitted ${JSON.stringify(submitted)} matches no accept entry`,
    )
  }
})

test('readNodeVpnState only claims TunnelSats-owned tunnels, unknown when unreadable', () => {
  const OWN =
    '[Interface]\nPrivateKey = OWNKEY=\n[Peer]\nEndpoint = 203.0.113.7:51820\n'
  const O = { ownConf: OWN, handedOutKeys: [] }
  const conf = (key: string, endpoint: string) =>
    `[Interface]\nPrivateKey = ${key}\nAddress = 10.9.0.2/32\n[Peer]\nEndpoint = ${endpoint}\n`
  // TunnelSats endpoint, any key (e.g. a previous subscription's key)
  assert.equal(
    readNodeVpnState(
      { config: conf('OLDKEY=', 'de2.tunnelsats.com:51820') },
      O,
    ),
    'on',
  )
  assert.equal(
    readNodeVpnState(
      { config: conf('OLDKEY=', 'DE2.TunnelSats.com:51820') },
      { ownConf: null, handedOutKeys: [] },
    ),
    'on',
  )
  // Our current key, even behind a bare IP endpoint
  assert.equal(
    readNodeVpnState({ config: conf('OWNKEY=', '203.0.113.7:51820') }, O),
    'on',
  )
  // Someone else's VPN
  assert.equal(
    readNodeVpnState({ config: conf('OTHER=', 'vpn.example.com:51820') }, O),
    'foreign',
  )
  assert.equal(
    readNodeVpnState({ config: conf('OTHER=', 'eviltunnelsats.com:51820') }, O),
    'foreign',
  )
  assert.equal(
    readNodeVpnState({ config: conf('OTHER=', '[2001:db8::1]:51820') }, O),
    'foreign',
  )
  // A commented-out key never matches
  assert.equal(
    readNodeVpnState(
      {
        config: '# PrivateKey = OWNKEY=\n[Peer]\nEndpoint = 203.0.113.7:51820',
      },
      O,
    ),
    'foreign',
  )
  assert.equal(readNodeVpnState({ config: null, announce: null }, O), 'off')
  assert.equal(readNodeVpnState({ config: '   ' }, O), 'off')
  assert.equal(readNodeVpnState({}, O), 'off')
  assert.equal(readNodeVpnState(null, O), 'unknown')
  assert.equal(readNodeVpnState(undefined, O), 'unknown')
  assert.equal(readNodeVpnState({ config: 42 }, O), 'unknown')
})

test('executeClearnetVpnPlan raises on/off, clears retired, and reports failures separately', async () => {
  const calls: string[] = []
  const plan: ClearnetVpnPlan = {
    on: { packageId: 'c-lightning', config: CONF, announce: 'h:1' },
    held: null,
    off: ['lnd', 'eclair'],
    retire: ['eclair'],
    next: { activeTarget: 'c-lightning', pendingOff: ['lnd', 'eclair'] },
  }
  const outcome = await executeClearnetVpnPlan(plan, {
    raiseOn: async (on) => {
      calls.push(`on:${on.packageId}`)
    },
    raiseOff: async (pkg) => {
      calls.push(`off:${pkg}`)
      if (pkg === 'eclair') throw new Error('boom')
    },
    clear: async (pkg) => {
      calls.push(`clear:${pkg}`)
    },
  })
  // Clears run first, the on-task last.
  assert.deepEqual(calls, [
    'clear:eclair',
    'off:lnd',
    'off:eclair',
    'on:c-lightning',
  ])
  assert.deepEqual(outcome.raised, ['lnd', 'c-lightning'])
  assert.deepEqual(outcome.cleared, ['eclair'])
  assert.equal(outcome.withheldOn, null)
  assert.equal(outcome.failures.length, 1)
  assert.equal(outcome.failures[0].packageId, 'eclair')
  assert.equal(outcome.failures[0].op, 'off')
})

test('a failed clear withholds the on-task, so two nodes never hold an on-task at once', async () => {
  // lnd never accepted its on-task, so it reads off and is retired; if its
  // task cannot be cleared, the new node must not be offered one too.
  const calls: string[] = []
  const plan: ClearnetVpnPlan = {
    on: { packageId: 'c-lightning', config: CONF, announce: 'h:1' },
    held: null,
    off: [],
    retire: ['lnd'],
    next: { activeTarget: 'c-lightning', pendingOff: [], handedOutKeys: [] },
  }
  const outcome = await executeClearnetVpnPlan(plan, {
    raiseOn: async (on) => {
      calls.push(`on:${on.packageId}`)
    },
    raiseOff: async () => {},
    clear: async (pkg) => {
      calls.push(`clear:${pkg}`)
      throw new Error('boom')
    },
  })
  assert.deepEqual(calls, ['clear:lnd'])
  assert.deepEqual(outcome.raised, [])
  assert.deepEqual(outcome.withheldOn, {
    packageId: 'c-lightning',
    until: ['lnd'],
  })
  assert.deepEqual(outcome.failures, [
    { packageId: 'lnd', op: 'clear', error: 'boom' },
  ])
  // Nothing was handed over: no active target, the clear stays queued, and
  // the next run retries the clear before offering the on-task again.
  assert.deepEqual(core(nextStateAfter(plan, outcome)), {
    activeTarget: null,
    pendingOff: ['lnd'],
  })
})

test('nextStateAfter keeps a node whose task clear failed queued for a retry', () => {
  const plan: ClearnetVpnPlan = {
    on: { packageId: 'c-lightning', config: CONF, announce: 'h:1' },
    held: null,
    off: ['eclair'],
    retire: ['lnd'],
    next: {
      activeTarget: 'c-lightning',
      pendingOff: ['eclair'],
      handedOutKeys: ['K='],
    },
  }
  assert.deepEqual(
    core(
      nextStateAfter(plan, {
        raised: ['c-lightning', 'eclair'],
        cleared: [],
        withheldOn: null,
        failures: [{ packageId: 'lnd', op: 'clear', error: 'boom' }],
      }),
    ),
    { activeTarget: 'c-lightning', pendingOff: ['eclair', 'lnd'] },
  )
  // A raise failure keeps the plan's state and lists the node in unraised,
  // so the health check requests the retry.
  assert.deepEqual(
    nextStateAfter(plan, {
      raised: [],
      cleared: ['lnd'],
      withheldOn: null,
      failures: [
        { packageId: 'c-lightning', op: 'on', error: 'x' },
        { packageId: 'eclair', op: 'off', error: 'y' },
      ],
    }),
    { ...plan.next, unraised: ['c-lightning', 'eclair'], retryOwnTasks: false },
  )
})

test('handoffProgress splits pending nodes into waiting and resolved', () => {
  assert.deepEqual(
    handoffProgress(
      { activeTarget: 'c-lightning', pendingOff: ['lnd', 'eclair'] },
      ['lnd', 'c-lightning', 'eclair'],
      { lnd: 'on', eclair: 'off' },
    ),
    {
      waitingFor: ['lnd'],
      resolved: ['eclair'],
      retrying: [],
      retryingOwnTasks: false,
    },
  )
  // Uninstalled and foreign (the operator replaced our tunnel) resolve, the
  // same as in the planner; unknown keeps waiting (fail closed).
  assert.deepEqual(
    handoffProgress(
      { activeTarget: null, pendingOff: ['lnd', 'eclair', 'c-lightning'] },
      ['eclair', 'c-lightning'],
      { eclair: 'foreign' },
    ),
    {
      waitingFor: ['c-lightning'],
      resolved: ['lnd', 'eclair'],
      retrying: [],
      retryingOwnTasks: false,
    },
  )
  assert.deepEqual(handoffProgress(null, ALL_INSTALLED, {}), {
    waitingFor: [],
    resolved: [],
    retrying: [],
    retryingOwnTasks: false,
  })
  // Only installed nodes are retried: a task cannot be raised on a node that
  // is gone.
  assert.deepEqual(
    handoffProgress(
      { activeTarget: null, pendingOff: [], unraised: ['lnd', 'eclair'] },
      ['eclair'],
      {},
    ).retrying,
    ['eclair'],
  )
})

test('runHandoffRecheck requests a dependency re-run only when a pending node resolved', async () => {
  const run = async (
    state: Parameters<typeof handoffProgress>[0],
    nodeVpn: Parameters<typeof handoffProgress>[2],
  ) => {
    const calls: string[] = []
    const progress = await runHandoffRecheck({
      readState: async () => state,
      readInstalled: async () => ALL_INSTALLED,
      readNodeVpn: async (nodes, passed) => {
        assert.equal(passed, state)
        calls.push(`read:${nodes.join(',')}`)
        return nodeVpn
      },
      requestRecheck: async () => {
        calls.push('recheck')
      },
    })
    return { progress, calls }
  }

  // An off-task accepted on a stopped node: no status change, but the
  // recheck notices the node is off and re-runs handoffInit.
  const accepted = await run(
    { activeTarget: null, pendingOff: ['lnd'] },
    { lnd: 'off' },
  )
  assert.deepEqual(accepted.calls, ['read:lnd', 'recheck'])
  assert.deepEqual(accepted.progress, {
    waitingFor: [],
    resolved: ['lnd'],
    retrying: [],
    retryingOwnTasks: false,
  })

  const waiting = await run(
    { activeTarget: null, pendingOff: ['lnd'] },
    { lnd: 'on' },
  )
  assert.deepEqual(waiting.calls, ['read:lnd'])
  assert.deepEqual(waiting.progress.waitingFor, ['lnd'])

  // Nothing pending: no node is read at all.
  const idle = await run({ activeTarget: 'lnd', pendingOff: [] }, {})
  assert.deepEqual(idle.calls, [])
})

function realConf(privateKey: string, endpoint: string) {
  return `[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.9.0.2/32\n[Peer]\nPublicKey = ${generateWireguardKeypair().publicKey}\nEndpoint = ${endpoint}\n`
}

test('the planner records the key of every tunnel it hands out', () => {
  const kp = generateWireguardKeypair()
  const conf = realConf(kp.privateKey, 'de2.tunnelsats.com:51820')
  const plan = planClearnetVpnTasks({
    desired: { targetPackage: 'lnd', announceEndpoint: 'h:1', wgConf: conf },
    state: { activeTarget: null, pendingOff: [], handedOutKeys: ['OLD='] },
    installed: ALL_INSTALLED,
    nodeVpn: {},
  })
  assert.equal(tunnelFingerprint(conf), kp.publicKey)
  assert.deepEqual(plan.next.handedOutKeys, ['OLD=', kp.publicKey])

  // Held: nothing handed out, keys unchanged.
  const held = planClearnetVpnTasks({
    desired: { targetPackage: 'lnd', announceEndpoint: 'h:1', wgConf: conf },
    state: { activeTarget: 'eclair', pendingOff: [], handedOutKeys: ['OLD='] },
    installed: ALL_INSTALLED,
    nodeVpn: { eclair: 'on' },
  })
  assert.equal(held.on, null)
  assert.deepEqual(held.next.handedOutKeys, ['OLD='])
})

test('handedOutKeys stays de-duplicated and never forgets a key', () => {
  const kp = generateWireguardKeypair()
  const conf = realConf(kp.privateKey, 'de2.tunnelsats.com:51820')
  const many = Array.from({ length: 40 }, (_, i) => `K${i}=`)
  const plan = planClearnetVpnTasks({
    desired: { targetPackage: 'lnd', announceEndpoint: 'h:1', wgConf: conf },
    state: {
      activeTarget: 'lnd',
      pendingOff: [],
      handedOutKeys: [...many, kp.publicKey],
    },
    installed: ALL_INSTALLED,
    nodeVpn: {},
  })
  // No cap: an evicted key would make a node still running that tunnel read
  // as foreign and keep it running.
  const keys = plan.next.handedOutKeys ?? []
  assert.equal(keys.length, 41)
  assert.equal(keys[0], 'K0=')
  assert.equal(keys[keys.length - 1], kp.publicKey)
  assert.equal(new Set(keys).size, keys.length)
})

test('readNodeVpnState recognises an older key TunnelSats handed out, even behind a bare IP', () => {
  const old = generateWireguardKeypair()
  const current = generateWireguardKeypair()
  const other = generateWireguardKeypair()
  const ownership = {
    ownConf: realConf(current.privateKey, 'de2.tunnelsats.com:51820'),
    handedOutKeys: [old.publicKey],
  }
  assert.equal(
    readNodeVpnState(
      { config: realConf(old.privateKey, '203.0.113.7:51820') },
      ownership,
    ),
    'on',
  )
  assert.equal(
    readNodeVpnState(
      { config: realConf(other.privateKey, '203.0.113.7:51820') },
      ownership,
    ),
    'foreign',
  )
  // A config whose key cannot be parsed falls back to the endpoint check.
  assert.equal(
    readNodeVpnState(
      {
        config:
          '[Interface]\nPrivateKey = junk\n[Peer]\nEndpoint = vpn.example.com:51820',
      },
      ownership,
    ),
    'foreign',
  )
})

test('sameHandoffState compares every persisted field; a missing record always differs', () => {
  const base = {
    activeTarget: 'lnd' as const,
    pendingOff: [],
    handedOutKeys: ['A='],
  }
  assert.equal(sameHandoffState(base, { ...base }), true)
  assert.equal(sameHandoffState(null, base), false)
  assert.equal(
    sameHandoffState(base, { ...base, handedOutKeys: ['A=', 'B='] }),
    false,
  )
  assert.equal(
    sameHandoffState(base, { ...base, pendingOff: ['eclair'] }),
    false,
  )
  assert.equal(sameHandoffState(base, { ...base, activeTarget: null }), false)
  // A record from before handedOutKeys existed equals an empty list.
  assert.equal(
    sameHandoffState(
      { activeTarget: null, pendingOff: [] },
      { activeTarget: null, pendingOff: [], handedOutKeys: [] },
    ),
    true,
  )
})

test('nextStateAfter records nodes whose task could not be raised, so they are retried', () => {
  const plan: ClearnetVpnPlan = {
    on: { packageId: 'c-lightning', config: CONF, announce: 'h:1' },
    held: null,
    off: ['eclair'],
    retire: ['lnd'],
    next: {
      activeTarget: 'c-lightning',
      pendingOff: ['eclair'],
      handedOutKeys: [],
    },
  }
  const failed = nextStateAfter(plan, {
    raised: [],
    cleared: [],
    withheldOn: null,
    failures: [
      { packageId: 'lnd', op: 'clear', error: 'a' },
      { packageId: 'eclair', op: 'off', error: 'b' },
      { packageId: 'c-lightning', op: 'on', error: 'c' },
    ],
  })
  // A failed clear is retried via pendingOff, not unraised.
  assert.deepEqual(failed.unraised, ['eclair', 'c-lightning'])
  const ok = nextStateAfter(plan, {
    raised: ['eclair', 'c-lightning'],
    cleared: ['lnd'],
    withheldOn: null,
    failures: [],
  })
  assert.deepEqual(ok.unraised, [])
  assert.equal(sameHandoffState(ok, failed), false)
})

test('runHandoffRecheck requests a re-run while a task could not be raised', async () => {
  const calls: string[] = []
  const progress = await runHandoffRecheck({
    readState: async () => ({
      activeTarget: null,
      pendingOff: [],
      unraised: ['c-lightning'],
    }),
    readInstalled: async () => ALL_INSTALLED,
    readNodeVpn: async (nodes) => {
      calls.push(`read:${nodes.join(',')}`)
      return {}
    },
    requestRecheck: async () => {
      calls.push('recheck')
    },
  })
  assert.deepEqual(calls, ['recheck'])
  assert.deepEqual(progress, {
    waitingFor: [],
    resolved: [],
    retrying: ['c-lightning'],
    retryingOwnTasks: false,
  })
})

test('the handoff queue reads the configuration only once a run holds the queue', async () => {
  const enqueue = createHandoffQueue()
  let config = 'lnd'
  const seen: string[] = []
  let release!: () => void
  const blocker = new Promise<void>((r) => (release = r))
  let started!: () => void
  const firstStarted = new Promise<void>((r) => (started = r))

  const first = enqueue(
    async () => config,
    async (c) => {
      seen.push(c)
      started()
      await blocker
      return c
    },
  )
  await firstStarted
  // Queued while the first run is still in progress...
  const second = enqueue(
    async () => config,
    async (c) => {
      seen.push(c)
      return c
    },
  )
  // ...then the operator switches the target before it starts.
  config = 'c-lightning'
  release()

  assert.deepEqual(await first, { config: 'lnd', result: 'lnd' })
  assert.deepEqual(await second, {
    config: 'c-lightning',
    result: 'c-lightning',
  })
  assert.deepEqual(seen, ['lnd', 'c-lightning'])
})

test('a failed handoff run does not block the queue', async () => {
  const enqueue = createHandoffQueue()
  await assert.rejects(
    enqueue(
      async () => 1,
      async () => {
        throw new Error('boom')
      },
    ),
  )
  assert.deepEqual(
    await enqueue(
      async () => 2,
      async (c) => c * 2,
    ),
    {
      config: 2,
      result: 4,
    },
  )
})

test('a failed own-task update is retried through the handoff health check', async () => {
  const calls: string[] = []
  const progress = await runHandoffRecheck({
    readState: async () => ({
      activeTarget: 'lnd',
      pendingOff: [],
      retryOwnTasks: true,
    }),
    readInstalled: async () => ALL_INSTALLED,
    readNodeVpn: async () => {
      calls.push('read')
      return {}
    },
    requestRecheck: async () => {
      calls.push('recheck')
    },
  })
  assert.deepEqual(calls, ['recheck'])
  assert.deepEqual(progress, {
    waitingFor: [],
    resolved: [],
    retrying: [],
    retryingOwnTasks: true,
  })
  const base = { activeTarget: null, pendingOff: [], retryOwnTasks: false }
  assert.equal(sameHandoffState(base, { ...base, retryOwnTasks: true }), false)
})

// --- port change (G7): the sync rewrites the stored config's port marker

function portConf(privateKey: string, port: number) {
  return `[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.9.0.2/32\n# VPNPort: ${port}\n\n[Peer]\nPublicKey = bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb=\nEndpoint = de2.tunnelsats.com:51820\n`
}

function desiredFor(conf: string, targetNode: 'lnd' | 'cln' = 'lnd') {
  const target = getTargetVpnConfig({
    enabled: true,
    'target-node': targetNode,
    'tunnelsats-conf': conf,
  })
  assert.ok(target)
  return target
}

test('a changed port marker re-raises the active node on-task with the new announce address', () => {
  const kp = generateWireguardKeypair()
  const before = portConf(kp.privateKey, 24556)
  const after = portConf(kp.privateKey, 30111)
  const state: VpnHandoffState = {
    activeTarget: 'lnd',
    pendingOff: [],
    handedOutKeys: [kp.publicKey],
  }
  const plan = planClearnetVpnTasks({
    desired: desiredFor(after),
    state,
    installed: ALL_INSTALLED,
    // The node still runs the tunnel with the old port marker: same key, so
    // it is ours and never blocks its own update.
    nodeVpn: {
      lnd: readNodeVpnState(
        { config: before, announce: 'de2.tunnelsats.com:24556' },
        { ownConf: after, handedOutKeys: state.handedOutKeys ?? [] },
      ),
    },
  })
  assert.deepEqual(plan.on, {
    packageId: 'lnd',
    config: after,
    announce: 'de2.tunnelsats.com:30111',
  })
  assert.equal(plan.held, null)
  assert.deepEqual(core(plan.next), { activeTarget: 'lnd', pendingOff: [] })
  // Same key: nothing new is recorded as handed out.
  assert.deepEqual(plan.next.handedOutKeys, [kp.publicKey])
  // The task input differs from what the node accepted, so StartOS raises
  // the task again; once accepted, the same plan is satisfied.
  assert.notDeepEqual(
    buildOnTaskInput(after, 'de2.tunnelsats.com:30111'),
    buildOnTaskInput(before, 'de2.tunnelsats.com:24556'),
  )
})

test('a port change during a node switch stays held until the previous node is off', () => {
  const kp = generateWireguardKeypair()
  const after = portConf(kp.privateKey, 30111)
  const plan = planClearnetVpnTasks({
    desired: desiredFor(after, 'cln'),
    state: {
      activeTarget: 'lnd',
      pendingOff: [],
      handedOutKeys: [kp.publicKey],
    },
    installed: ALL_INSTALLED,
    nodeVpn: { lnd: 'on' },
  })
  assert.equal(plan.on, null)
  assert.deepEqual(plan.held, { packageId: 'c-lightning', waitingFor: ['lnd'] })
  assert.deepEqual(plan.off, ['lnd'])
  assert.deepEqual(core(plan.next), { activeTarget: null, pendingOff: ['lnd'] })
})

// --- StartOS 0.4.3 task-based VPN state reading (no cross-service getInput)

function makeOffTaskEntry(
  packageId: PackageId,
  active: boolean,
  overrides: Partial<NonNullable<ClearnetVpnTaskEntry['task']>> = {},
): ClearnetVpnTaskEntry {
  return {
    active,
    task: {
      packageId,
      actionId: 'clearnet-vpn',
      when: { condition: 'input-not-matches', once: false },
      input: buildOffTaskInput(),
      ...overrides,
    },
  }
}

function makeOnTaskEntry(
  packageId: PackageId,
  active: boolean,
  conf = CONF,
  announce = 'de2.tunnelsats.com:24556',
): ClearnetVpnTaskEntry {
  return {
    active,
    task: {
      packageId,
      actionId: 'clearnet-vpn',
      when: { condition: 'input-not-matches', once: false },
      input: buildOnTaskInput(conf, announce),
    },
  }
}

test('clearnetVpnOffReplayId is distinct from clearnetVpnReplayId for every node', () => {
  for (const pkg of ['lnd', 'c-lightning', 'eclair'] as const) {
    assert.equal(clearnetVpnReplayId(pkg), `${pkg}:clearnet-vpn`)
    assert.equal(clearnetVpnOffReplayId(pkg), `${pkg}:clearnet-vpn:off`)
    assert.notEqual(clearnetVpnReplayId(pkg), clearnetVpnOffReplayId(pkg))
  }
})

test('isOffTaskEntry and readNodeVpnStateFromTasks classify verified off-tasks and never mistake an on-task for off', () => {
  // New :off replay ID
  const offInactive = makeOffTaskEntry('lnd', false)
  const offActive = makeOffTaskEntry('lnd', true)
  assert.equal(isOffTaskEntry('lnd', offInactive), true)
  assert.equal(isOffTaskEntry('lnd', offActive), true)
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnOffReplayId('lnd')]: offInactive,
    }),
    'off',
  )
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnOffReplayId('lnd')]: offActive,
    }),
    'unknown',
  )

  // Legacy 1.0.0:2/1.0.0:3 off-task at clearnet-vpn replay ID must never be
  // trusted without re-evaluation under :off (it could have inherited
  // active: false from a satisfied on-task while the node was uninitialized).
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnReplayId('lnd')]: offInactive,
    }),
    'unknown',
  )
  assert.equal(
    readNodeVpnStateFromTasks('c-lightning', {
      [clearnetVpnReplayId('c-lightning')]: makeOffTaskEntry(
        'c-lightning',
        true,
      ),
    }),
    'unknown',
  )

  // CRITICAL: a satisfied ON-task (active: false) must NEVER read as 'off'
  const satisfiedOn = makeOnTaskEntry('lnd', false)
  assert.equal(isOffTaskEntry('lnd', satisfiedOn), false)
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnReplayId('lnd')]: satisfiedOn,
    }),
    'unknown',
  )
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnOffReplayId('lnd')]: satisfiedOn,
    }),
    'unknown',
  )

  // Dedicated :off entry takes precedence over a legacy key
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnReplayId('lnd')]: makeOffTaskEntry('lnd', false),
      [clearnetVpnOffReplayId('lnd')]: makeOffTaskEntry('lnd', true),
    }),
    'unknown',
  )

  // Malformed :off entry fails closed instead of falling through to legacy key
  assert.equal(
    readNodeVpnStateFromTasks('lnd', {
      [clearnetVpnReplayId('lnd')]: makeOffTaskEntry('lnd', false),
      [clearnetVpnOffReplayId('lnd')]: satisfiedOn,
    }),
    'unknown',
  )

  // Missing or empty task maps fail closed
  assert.equal(readNodeVpnStateFromTasks('lnd', null), 'unknown')
  assert.equal(readNodeVpnStateFromTasks('lnd', undefined), 'unknown')
  assert.equal(readNodeVpnStateFromTasks('lnd', {}), 'unknown')

  // Reject wrong packageId, wrong actionId, bad trigger, or permissive accept
  const rejected: ClearnetVpnTaskEntry[] = [
    makeOffTaskEntry('eclair', false), // wrong packageId when checked for lnd
    makeOffTaskEntry('lnd', false, { actionId: 'pay-invoice' }),
    makeOffTaskEntry('lnd', false, { when: null }),
    makeOffTaskEntry('lnd', false, {
      when: { condition: 'input-not-matches', once: true },
    }),
    makeOffTaskEntry('lnd', false, { input: null }),
    makeOffTaskEntry('lnd', false, {
      input: {
        kind: 'full',
        accept: [{ config: null }],
        set: { config: null },
      },
    }),
    makeOffTaskEntry('lnd', false, {
      input: {
        kind: 'partial',
        accept: [{ config: null }],
        set: { config: '' },
      },
    }),
    makeOffTaskEntry('lnd', false, {
      input: { kind: 'partial', accept: [{ config: null }], set: {} },
    }),
    makeOffTaskEntry('lnd', false, {
      input: { kind: 'partial', accept: [], set: { config: null } },
    }),
    makeOffTaskEntry('lnd', false, {
      input: { kind: 'partial', accept: [{}], set: { config: null } },
    }),
    makeOffTaskEntry('lnd', false, {
      input: {
        kind: 'partial',
        accept: [{ config: null }, { config: CONF }],
        set: { config: null },
      },
    }),
    makeOffTaskEntry('lnd', false, {
      input: {
        kind: 'partial',
        accept: [{ config: null }, {}],
        set: { config: null },
      },
    }),
  ]
  for (const entry of rejected) {
    assert.equal(isOffTaskEntry('lnd', entry), false)
    assert.equal(
      readNodeVpnStateFromTasks('lnd', {
        [clearnetVpnOffReplayId('lnd')]: entry,
      }),
      'unknown',
    )
  }
})

test('readNodeVpnStates reads from effects.checkDependencies and never calls effects.action.getInput', async () => {
  let getInputCalls = 0
  const checkCalls: (string[] | undefined)[] = []

  const effects = {
    action: {
      getInput: async () => {
        getInputCalls += 1
        throw new Error(
          'RPC error 38: action clearnet-vpn cannot be invoked directly by other services',
        )
      },
    },
    checkDependencies: async ({ packageIds }: { packageIds?: string[] }) => {
      checkCalls.push(packageIds)
      return [
        {
          packageId: 'lnd',
          tasks: {
            [clearnetVpnOffReplayId('lnd')]: makeOffTaskEntry('lnd', false),
          },
        },
        {
          packageId: 'c-lightning',
          tasks: {
            [clearnetVpnReplayId('c-lightning')]: makeOnTaskEntry(
              'c-lightning',
              false,
            ),
          },
        },
        // eclair intentionally absent (not in currentDependencies yet)
      ]
    },
  } as never

  assert.deepEqual(await readNodeVpnStates(effects, []), {})
  assert.equal(checkCalls.length, 0)

  const states = await readNodeVpnStates(effects, [
    'lnd',
    'c-lightning',
    'eclair',
    'lnd',
  ])
  assert.deepEqual(states, {
    lnd: 'off',
    'c-lightning': 'unknown',
    eclair: 'unknown',
  })
  assert.deepEqual(checkCalls, [['lnd', 'c-lightning', 'eclair']])
  assert.equal(getInputCalls, 0)

  // Rejection from checkDependencies fails closed to 'unknown'
  const failingEffects = {
    action: {
      getInput: async () => {
        getInputCalls += 1
        throw new Error('must not be called')
      },
    },
    checkDependencies: async () => {
      throw new Error('rpc timeout')
    },
  } as never
  assert.deepEqual(await readNodeVpnStates(failingEffects, ['lnd', 'eclair']), {
    lnd: 'unknown',
    eclair: 'unknown',
  })
  assert.equal(getInputCalls, 0)
})

test('createClearnetVpnOps clears opposite replay IDs, uses :off for off-tasks, and clears both on retire', async () => {
  const events: { op: string; args: unknown }[] = []
  let getInputCalls = 0
  const effects = {
    action: {
      getInput: async () => {
        getInputCalls += 1
        throw new Error('must not call getInput')
      },
      clearTasks: async (opts: { only: string[] }) => {
        events.push({ op: 'clearTasks', args: opts })
        return null
      },
      createTask: async (req: Record<string, unknown>) => {
        events.push({ op: 'createTask', args: req })
        return null
      },
    },
  } as never

  const ops = createClearnetVpnOps(effects)

  await ops.raiseOff('lnd')
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    op: 'clearTasks',
    args: { only: ['lnd:clearnet-vpn'] },
  })
  assert.equal(events[1].op, 'createTask')
  const offReq = events[1].args as Record<string, unknown>
  assert.equal(offReq.packageId, 'lnd')
  assert.equal(offReq.actionId, 'clearnet-vpn')
  assert.equal(offReq.replayId, 'lnd:clearnet-vpn:off')
  assert.equal(offReq.severity, 'important')
  assert.deepEqual(offReq.when, { condition: 'input-not-matches', once: false })
  assert.deepEqual(offReq.input, buildOffTaskInput())

  events.length = 0
  await ops.raiseOn({
    packageId: 'c-lightning',
    config: CONF,
    announce: 'de2.tunnelsats.com:24556',
  })
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    op: 'clearTasks',
    args: { only: ['c-lightning:clearnet-vpn:off'] },
  })
  assert.equal(events[1].op, 'createTask')
  const onReq = events[1].args as Record<string, unknown>
  assert.equal(onReq.packageId, 'c-lightning')
  assert.equal(onReq.actionId, 'clearnet-vpn')
  assert.equal(onReq.replayId, 'c-lightning:clearnet-vpn')
  assert.equal(onReq.severity, 'important')
  assert.deepEqual(onReq.when, { condition: 'input-not-matches', once: false })
  assert.deepEqual(
    onReq.input,
    buildOnTaskInput(CONF, 'de2.tunnelsats.com:24556'),
  )

  events.length = 0
  await ops.clear('eclair')
  assert.deepEqual(events, [
    {
      op: 'clearTasks',
      args: { only: ['eclair:clearnet-vpn', 'eclair:clearnet-vpn:off'] },
    },
  ])
  assert.equal(getInputCalls, 0)

  // If clearing the opposite replay ID fails, createTask is never called
  let createdOnFailure = 0
  const failingClearOps = createClearnetVpnOps({
    action: {
      clearTasks: async () => {
        throw new Error('clear failed')
      },
      createTask: async () => {
        createdOnFailure += 1
        return null
      },
    },
  } as never)
  await assert.rejects(() => failingClearOps.raiseOff('lnd'), /clear failed/)
  await assert.rejects(
    () =>
      failingClearOps.raiseOn({
        packageId: 'lnd',
        config: CONF,
        announce: 'de2.tunnelsats.com:24556',
      }),
    /clear failed/,
  )
  assert.equal(createdOnFailure, 0)
})

// --- Full multi-step convergence simulator for StartOS 0.4.3

interface SimulatedNode {
  installed: boolean
  running: boolean
  /** Models action.rs:402-405 where uninitialized nodes return active = None. */
  uninitialized?: boolean
  vpnInput: { config: string | null; announce: string | null }
}

function matchesPartialAccept(
  current: Record<string, unknown>,
  accept: readonly Record<string, unknown>[],
): boolean {
  return accept.some((candidate) =>
    Object.entries(candidate).every(([k, v]) =>
      isDeepStrictEqual(current[k], v),
    ),
  )
}

function createStartOs043Harness(
  initialNodes: Record<PackageId, SimulatedNode>,
) {
  const nodes: Record<PackageId, SimulatedNode> = {
    lnd: { ...initialNodes.lnd, vpnInput: { ...initialNodes.lnd.vpnInput } },
    'c-lightning': {
      ...initialNodes['c-lightning'],
      vpnInput: { ...initialNodes['c-lightning'].vpnInput },
    },
    eclair: {
      ...initialNodes.eclair,
      vpnInput: { ...initialNodes.eclair.vpnInput },
    },
  }
  const tasks: Record<string, ClearnetVpnTaskEntry> = {}
  let currentDependencies = new Set<PackageId>()
  let state: VpnHandoffState | null = null
  let getInputCalls = 0
  let recheckRequests = 0

  const evaluateTaskActive = (
    pkg: PackageId,
    replayId: string,
    task: NonNullable<ClearnetVpnTaskEntry['task']>,
  ): boolean => {
    const node = nodes[pkg]
    if (node.uninitialized) {
      // Exact StartOS action.rs:402-405 semantics: inherit existing entry.active
      // at the SAME replayId if present; otherwise default to active: true.
      const existing = tasks[replayId]
      return existing ? existing.active : true
    }
    if (
      task.when?.condition === 'input-not-matches' &&
      task.input?.kind === 'partial' &&
      Array.isArray(task.input.accept)
    ) {
      return !matchesPartialAccept(
        node.vpnInput,
        task.input.accept as Record<string, unknown>[],
      )
    }
    return true
  }

  const effects = {
    action: {
      getInput: async ({ packageId }: { packageId: string }) => {
        getInputCalls += 1
        throw new Error(
          `RPC error 38: action clearnet-vpn of ${packageId} cannot be invoked directly by other services`,
        )
      },
      createTask: async (req: {
        replayId: string
        packageId: PackageId
        actionId: string
        when?: { condition: string; once?: boolean } | null
        input?: {
          kind: string
          accept: Record<string, unknown>[]
          set: Record<string, unknown>
        } | null
      }) => {
        const task: NonNullable<ClearnetVpnTaskEntry['task']> = {
          packageId: req.packageId,
          actionId: req.actionId,
          when: req.when
            ? { condition: req.when.condition, once: req.when.once ?? false }
            : null,
          input: req.input ?? null,
        }
        tasks[req.replayId] = {
          task,
          active: evaluateTaskActive(req.packageId, req.replayId, task),
        }
        return null
      },
      clearTasks: async (opts: { only: string[] }) => {
        for (const id of opts.only) {
          delete tasks[id]
        }
        return null
      },
    },
    checkDependencies: async ({ packageIds }: { packageIds?: string[] }) => {
      const requested = packageIds ?? [...currentDependencies]
      return requested
        .filter((p): p is PackageId => currentDependencies.has(p as PackageId))
        .map((p) => {
          const pkgTasks: Record<string, ClearnetVpnTaskEntry> = {}
          for (const [replayId, entry] of Object.entries(tasks)) {
            if (entry.task?.packageId === p) {
              pkgTasks[replayId] = entry
            }
          }
          return { packageId: p, tasks: pkgTasks }
        })
    },
  } as never

  const installedPackages = (): PackageId[] =>
    (['lnd', 'c-lightning', 'eclair'] as PackageId[]).filter(
      (p) => nodes[p].installed,
    )

  const syncDependencies = (
    config: Parameters<typeof getDependenciesForConfig>[0],
  ) => {
    const deps = getDependenciesForConfig(config, state?.pendingOff ?? [])
    currentDependencies = new Set(
      Object.keys(deps).filter(
        (k): k is PackageId =>
          k === 'lnd' || k === 'c-lightning' || k === 'eclair',
      ),
    )
  }

  const runHandoffInit = async (
    config: Parameters<typeof getTargetVpnConfig>[0],
  ) => {
    const installed = installedPackages()
    const desiredCfg = getTargetVpnConfig(config)
    const nodesToCheck = previousNodes(
      state,
      installed,
      handedOverTarget(desiredCfg),
    )
    const nodeVpn = await readNodeVpnStates(effects, nodesToCheck)
    const plan = planClearnetVpnTasks({
      desired: desiredCfg,
      state,
      installed,
      nodeVpn,
    })
    const outcome = await executeClearnetVpnPlan(
      plan,
      createClearnetVpnOps(effects),
    )
    const next = nextStateAfter(plan, outcome)
    if (!sameHandoffState(state, next)) {
      state = next
    }
    syncDependencies(config)
    return { plan, outcome, state }
  }

  const pollHealthCheck = async () => {
    const before = recheckRequests
    const progress = await runHandoffRecheck({
      readState: async () => state,
      readInstalled: async () => installedPackages(),
      readNodeVpn: (pkgList) => readNodeVpnStates(effects, pkgList),
      requestRecheck: async () => {
        recheckRequests += 1
      },
    })
    return { progress, requestedRecheck: recheckRequests > before }
  }

  const acceptTask = (replayId: string) => {
    const entry = tasks[replayId]
    assert.ok(entry?.task?.packageId, `missing task ${replayId}`)
    const pkg = entry.task.packageId as PackageId
    const set = (entry.task.input?.set ?? {}) as Record<string, string | null>
    const submitted = startosFormSubmission(set)
    nodes[pkg].vpnInput = {
      config: submitted.config ?? null,
      announce: submitted.announce ?? null,
    }
    nodes[pkg].uninitialized = false
    for (const [id, existing] of Object.entries(tasks)) {
      if (existing.task?.packageId === pkg) {
        existing.active = evaluateTaskActive(pkg, id, existing.task)
      }
    }
  }

  return {
    nodes,
    tasks,
    getState: () => state,
    setState: (next: VpnHandoffState | null) => {
      state = next
    },
    syncDependencies,
    getDependencies: () => new Set(currentDependencies),
    getInputCalls: () => getInputCalls,
    runHandoffInit,
    pollHealthCheck,
    acceptTask,
  }
}

test('StartOS 0.4.3 convergence: fresh multi-node install with stopped inactive nodes resolves without RPC-38', async () => {
  const kp = generateWireguardKeypair()
  const conf = portConf(kp.privateKey, 24556)
  const config = {
    enabled: true,
    'target-node': 'lnd' as const,
    'tunnelsats-conf': conf,
  }
  const h = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    'c-lightning': {
      installed: true,
      running: false, // stopped node!
      vpnInput: { config: null, announce: null },
    },
    eclair: {
      installed: true,
      running: false, // stopped node!
      vpnInput: { config: null, announce: null },
    },
  })

  // Run 1: no vpn-handoff.json, inactive nodes not in currentDependencies yet
  const run1 = await h.runHandoffInit(config)
  assert.equal(run1.plan.on, null)
  assert.deepEqual(run1.plan.off, ['c-lightning', 'eclair'])
  assert.equal(h.tasks['c-lightning:clearnet-vpn:off']?.active, false)
  assert.equal(h.tasks['eclair:clearnet-vpn:off']?.active, false)
  assert.deepEqual(
    h.getDependencies(),
    new Set(['lnd', 'c-lightning', 'eclair']),
  )

  // Health check polls once: sees both stopped nodes are already off -> requests recheck
  const poll = await h.pollHealthCheck()
  assert.equal(poll.requestedRecheck, true)
  assert.deepEqual(poll.progress.waitingFor, [])
  assert.deepEqual(poll.progress.resolved, ['c-lightning', 'eclair'])

  // Run 2: retires inactive nodes and releases LND's on-task
  const run2 = await h.runHandoffInit(config)
  assert.equal(run2.plan.on?.packageId, 'lnd')
  assert.deepEqual(run2.plan.retire, ['c-lightning', 'eclair'])
  assert.equal(h.tasks['c-lightning:clearnet-vpn:off'], undefined)
  assert.equal(h.tasks['eclair:clearnet-vpn:off'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn']?.active, true)
  assert.deepEqual(core(h.getState()!), { activeTarget: 'lnd', pendingOff: [] })
  assert.deepEqual(h.getDependencies(), new Set(['lnd']))
  assert.equal(h.getInputCalls(), 0)
})

test('StartOS 0.4.3 convergence: target-node switch resists stale active inheritance and converges when previous node is stopped', async () => {
  const kp = generateWireguardKeypair()
  const conf = portConf(kp.privateKey, 24556)
  const lndConfig = {
    enabled: true,
    'target-node': 'lnd' as const,
    'tunnelsats-conf': conf,
  }
  const clnConfig = {
    enabled: true,
    'target-node': 'cln' as const,
    'tunnelsats-conf': conf,
  }
  const h = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    'c-lightning': {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    eclair: {
      installed: false,
      running: false,
      vpnInput: { config: null, announce: null },
    },
  })

  // Bootstrap LND active and operator accepts LND on-task
  await h.runHandoffInit(lndConfig)
  await h.pollHealthCheck()
  await h.runHandoffInit(lndConfig)
  h.acceptTask('lnd:clearnet-vpn')
  assert.equal(h.tasks['lnd:clearnet-vpn']?.active, false)

  // Simulate lnd temporarily uninitialized right as user switches target to CLN:
  // clearing lnd:clearnet-vpn + distinct :off replay ID prevents action.rs from
  // inheriting active: false from the satisfied on-task!
  h.nodes.lnd.uninitialized = true
  const switch1 = await h.runHandoffInit(clnConfig)
  assert.equal(switch1.plan.on, null)
  assert.deepEqual(switch1.plan.off, ['lnd'])
  assert.equal(h.tasks['lnd:clearnet-vpn'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn:off']?.active, true)
  assert.equal(h.tasks['c-lightning:clearnet-vpn'], undefined)

  // While LND still runs the VPN, health check stays waiting and does not recheck
  h.nodes.lnd.uninitialized = false
  const waitingPoll = await h.pollHealthCheck()
  assert.equal(waitingPoll.requestedRecheck, false)
  assert.deepEqual(waitingPoll.progress.waitingFor, ['lnd'])

  // Operator stops LND and accepts the off-task while LND is stopped
  h.nodes.lnd.running = false
  h.acceptTask('lnd:clearnet-vpn:off')
  assert.equal(h.tasks['lnd:clearnet-vpn:off']?.active, false)

  // Health check notices LND is off and triggers handoffInit
  const resolvedPoll = await h.pollHealthCheck()
  assert.equal(resolvedPoll.requestedRecheck, true)
  assert.deepEqual(resolvedPoll.progress.resolved, ['lnd'])

  // Final run clears LND tasks and raises CLN on-task
  const switch2 = await h.runHandoffInit(clnConfig)
  assert.equal(switch2.plan.on?.packageId, 'c-lightning')
  assert.equal(h.tasks['lnd:clearnet-vpn'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn:off'], undefined)
  assert.equal(h.tasks['c-lightning:clearnet-vpn']?.active, true)
  assert.deepEqual(core(h.getState()!), {
    activeTarget: 'c-lightning',
    pendingOff: [],
  })
  assert.deepEqual(h.getDependencies(), new Set(['c-lightning']))
  assert.equal(h.getInputCalls(), 0)
})

test('StartOS 0.4.3 self-heal: verifies off again when replacing legacy tasks', async () => {
  const kp = generateWireguardKeypair()
  const conf = portConf(kp.privateKey, 24556)
  const lndConfig = {
    enabled: true,
    'target-node': 'lnd' as const,
    'tunnelsats-conf': conf,
  }

  // Case A: genuinely off node with a legacy 1.0.0:2/1.0.0:3 off-task
  const stuckInactive = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    'c-lightning': {
      installed: true,
      running: false,
      vpnInput: { config: null, announce: null },
    },
    eclair: {
      installed: false,
      running: false,
      vpnInput: { config: null, announce: null },
    },
  })
  stuckInactive.setState({
    activeTarget: null,
    pendingOff: ['c-lightning'],
    handedOutKeys: [],
  })
  stuckInactive.syncDependencies(lndConfig)
  stuckInactive.tasks['c-lightning:clearnet-vpn'] = makeOffTaskEntry(
    'c-lightning',
    false,
  )

  const reissued = await stuckInactive.runHandoffInit(lndConfig)
  assert.equal(reissued.plan.on, null)
  assert.equal(stuckInactive.tasks['c-lightning:clearnet-vpn'], undefined)
  assert.equal(
    stuckInactive.tasks['c-lightning:clearnet-vpn:off']?.active,
    false,
  )
  assert.equal((await stuckInactive.pollHealthCheck()).requestedRecheck, true)

  const healed = await stuckInactive.runHandoffInit(lndConfig)
  assert.equal(healed.plan.on?.packageId, 'lnd')
  assert.deepEqual(healed.plan.retire, ['c-lightning'])
  assert.equal(stuckInactive.tasks['c-lightning:clearnet-vpn'], undefined)
  assert.equal(stuckInactive.tasks['c-lightning:clearnet-vpn:off'], undefined)
  assert.equal(stuckInactive.tasks['lnd:clearnet-vpn']?.active, true)
  assert.deepEqual(core(stuckInactive.getState()!), {
    activeTarget: 'lnd',
    pendingOff: [],
  })
  assert.equal(stuckInactive.getInputCalls(), 0)

  // Case B: legacy off-task inherited active: false while the node was
  // unavailable even though the tunnel is still configured.
  const staleLegacy = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    'c-lightning': {
      installed: true,
      running: false,
      uninitialized: true,
      vpnInput: { config: conf.trim(), announce: 'de2.tunnelsats.com:24556' },
    },
    eclair: {
      installed: false,
      running: false,
      vpnInput: { config: null, announce: null },
    },
  })
  staleLegacy.setState({
    activeTarget: null,
    pendingOff: ['c-lightning'],
    handedOutKeys: [kp.publicKey],
  })
  staleLegacy.syncDependencies(lndConfig)
  staleLegacy.tasks['c-lightning:clearnet-vpn'] = makeOffTaskEntry(
    'c-lightning',
    false,
  )

  const migrated = await staleLegacy.runHandoffInit(lndConfig)
  assert.equal(migrated.plan.on, null)
  assert.deepEqual(migrated.plan.off, ['c-lightning'])
  assert.equal(staleLegacy.tasks['lnd:clearnet-vpn'], undefined)
  assert.equal(staleLegacy.tasks['c-lightning:clearnet-vpn'], undefined)
  assert.equal(staleLegacy.tasks['c-lightning:clearnet-vpn:off']?.active, true)
  const waiting = await staleLegacy.pollHealthCheck()
  assert.equal(waiting.requestedRecheck, false)
  assert.deepEqual(waiting.progress.waitingFor, ['c-lightning'])

  staleLegacy.nodes['c-lightning'].uninitialized = false
  staleLegacy.acceptTask('c-lightning:clearnet-vpn:off')
  const poll = await staleLegacy.pollHealthCheck()
  assert.equal(poll.requestedRecheck, true)
  const done = await staleLegacy.runHandoffInit(lndConfig)
  assert.equal(done.plan.on?.packageId, 'lnd')
  assert.equal(staleLegacy.tasks['c-lightning:clearnet-vpn:off'], undefined)
  assert.equal(staleLegacy.tasks['lnd:clearnet-vpn']?.active, true)
  assert.equal(staleLegacy.getInputCalls(), 0)
})

test('StartOS 0.4.3 convergence: switching away and back clears the :off task and restores :on cleanly', async () => {
  const kp = generateWireguardKeypair()
  const conf = portConf(kp.privateKey, 24556)
  const lndConfig = {
    enabled: true,
    'target-node': 'lnd' as const,
    'tunnelsats-conf': conf,
  }
  const clnConfig = {
    enabled: true,
    'target-node': 'cln' as const,
    'tunnelsats-conf': conf,
  }
  const h = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: conf.trim(), announce: 'de2.tunnelsats.com:24556' },
    },
    'c-lightning': {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    eclair: {
      installed: false,
      running: false,
      vpnInput: { config: null, announce: null },
    },
  })
  h.setState({
    activeTarget: 'lnd',
    pendingOff: [],
    handedOutKeys: [kp.publicKey],
  })
  h.syncDependencies(lndConfig)
  h.tasks['lnd:clearnet-vpn'] = makeOnTaskEntry('lnd', false, conf)

  // Switch to CLN -> lnd gets :off task
  await h.runHandoffInit(clnConfig)
  assert.equal(h.tasks['lnd:clearnet-vpn'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn:off']?.active, true)

  // Switch back to LND before accepting :off -> :off is cleared, :on restored and already satisfied
  await h.runHandoffInit(lndConfig)
  assert.equal(h.tasks['lnd:clearnet-vpn:off'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn']?.active, false)
  assert.deepEqual(core(h.getState()!), { activeTarget: 'lnd', pendingOff: [] })
  assert.equal(h.getInputCalls(), 0)
})

test('StartOS 0.4.3 convergence: switching away from a node that never accepted its on-task auto-converges without user action', async () => {
  const kp = generateWireguardKeypair()
  const conf = portConf(kp.privateKey, 24556)
  const lndConfig = {
    enabled: true,
    'target-node': 'lnd' as const,
    'tunnelsats-conf': conf,
  }
  const clnConfig = {
    enabled: true,
    'target-node': 'cln' as const,
    'tunnelsats-conf': conf,
  }
  const h = createStartOs043Harness({
    lnd: {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    'c-lightning': {
      installed: true,
      running: true,
      vpnInput: { config: null, announce: null },
    },
    eclair: {
      installed: false,
      running: false,
      vpnInput: { config: null, announce: null },
    },
  })
  // LND was activeTarget with an unaccepted on-task (config is still null)
  h.setState({
    activeTarget: 'lnd',
    pendingOff: [],
    handedOutKeys: [kp.publicKey],
  })
  h.syncDependencies(lndConfig)
  h.tasks['lnd:clearnet-vpn'] = makeOnTaskEntry('lnd', true, conf)

  // Switch to CLN: clears lnd:clearnet-vpn, raises lnd:clearnet-vpn:off which
  // StartOS evaluates immediately to active: false (no prompt shown to user!)
  const run1 = await h.runHandoffInit(clnConfig)
  assert.equal(run1.plan.on, null)
  assert.equal(h.tasks['lnd:clearnet-vpn'], undefined)
  assert.equal(h.tasks['lnd:clearnet-vpn:off']?.active, false)

  // Health check polls once -> resolves immediately -> Run 2 raises CLN on-task
  const poll = await h.pollHealthCheck()
  assert.equal(poll.requestedRecheck, true)
  assert.deepEqual(poll.progress.resolved, ['lnd'])
  const run2 = await h.runHandoffInit(clnConfig)
  assert.equal(run2.plan.on?.packageId, 'c-lightning')
  assert.equal(h.tasks['lnd:clearnet-vpn:off'], undefined)
  assert.equal(h.tasks['c-lightning:clearnet-vpn']?.active, true)
  assert.deepEqual(core(h.getState()!), {
    activeTarget: 'c-lightning',
    pendingOff: [],
  })
  assert.equal(h.getInputCalls(), 0)
})
