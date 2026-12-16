#!/usr/bin/env node
/**
 * Fail-closed static eligibility gate for incoming Dependabot pull requests.
 *
 * Runs strictly from the trusted base branch checkout without executing
 * `npm ci` or any dependency lifecycle scripts from the PR head. Enforces:
 *   1. Repository air-gap: auto-merge is permitted ONLY on
 *      `Tunnelsats/tunnelsats-startos` (never on the Start9-Community
 *      publishing fork or external forks) and only for `dependabot[bot]`.
 *   2. Strict file allow-list: only `package.json`, `package-lock.json`, and
 *      `.github/workflows/build.yml` may be auto-merged. Privileged workflows
 *      (`dependabot-auto-merge.yml`) and StartOS canonical release/sync
 *      workflows (`tagAndRelease.yml`, `release.yml`, `syncNext.yml`,
 *      `pr-retarget.yml`) always require human + TunnelSentinel review.
 *   3. StartOS upstream workflow preservation: any Dependabot edit to
 *      `.github/workflows/build.yml` may modify only `uses:` lines, must keep
 *      `Start9Labs/start-technologies/.github/workflows/build.yml@master`
 *      untouched, must preserve `npm ci --ignore-scripts`, and must never
 *      introduce `DEV_KEY`.
 *   4. Package manifest & lockfile integrity: blocks `package.json` structural
 *      tampering (`scripts`, `overrides`, added/removed packages, root SDK
 *      major changes), requires a single hoisted `@start9labs/start-sdk` copy,
 *      enforces `https://registry.npmjs.org/` or pinned 40-char `Start9Labs`
 *      git SHAs, and flags newly introduced `hasInstallScript: true` packages.
 *   5. Companion SDK major-boundary gate: `dependabot/fetch-metadata` labels
 *      every git-SHA refresh as `version-update:semver-major`. This gate reads
 *      the actual `@start9labs/start-sdk` version declared by every StartOS
 *      companion package in `package-lock.json` (`bitcoin-core-startos`,
 *      `cln-startos`, `eclair-startos`, `lnd-startos`, `tor-startos`) and
 *      blocks auto-merge whenever any companion crosses a major SDK boundary
 *      relative to `package.json` (e.g. companions on 5.x while root pins 4.x).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ALLOWED_REPOSITORY = 'Tunnelsats/tunnelsats-startos'
export const DEPENDABOT_LOGIN = 'dependabot[bot]'
export const COMMENT_MARKER = '<!-- dependabot-hardening-gate -->'

export const STARTOS_COMPANION_PACKAGES = Object.freeze([
  'bitcoin-core-startos',
  'cln-startos',
  'eclair-startos',
  'lnd-startos',
  'tor-startos',
])

export const ALLOWED_AUTO_MERGE_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  '.github/workflows/build.yml',
])

const ALLOWED_ACTION_PREFIXES = [
  'actions/',
  'Start9Labs/start-technologies/',
]

const STARTOS_BUILD_REUSABLE_WORKFLOW =
  'Start9Labs/start-technologies/.github/workflows/build.yml@master'

const STARTOS_COMPANION_SET = new Set(STARTOS_COMPANION_PACKAGES)
const ALLOWED_FILE_SET = new Set(ALLOWED_AUTO_MERGE_FILES)
const SEMVER_MINOR_OR_PATCH = new Set([
  'version-update:semver-minor',
  'version-update:semver-patch',
])

const COMPANION_GIT_SHA_RE =
  /^git\+(?:ssh:\/\/git@|https:\/\/)github\.com\/Start9Labs\/(bitcoin-core|cln|eclair|lnd|tor)-startos\.git#[0-9a-f]{40}$/

/**
 * Parse the leading semver major integer from a version string (e.g. `4.1.0`,
 * `^5.0.1`, `~3.0.6`). Returns null for non-semver values or ranges.
 */
export function parseSemverMajor(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^[~^=v]/, '')
  const match =
    /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      trimmed,
    )
  if (!match) return null
  return Number.parseInt(match[1], 10)
}

/**
 * Parse comma-separated dependency names emitted by dependabot/fetch-metadata.
 */
export function parseDependencyNames(raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * Extract the trailing package name from a package-lock.json `packages` key
 * (e.g. `node_modules/@start9labs/start-sdk` -> `@start9labs/start-sdk`,
 * `node_modules/lnd-startos/node_modules/tor-startos` -> `tor-startos`).
 */
export function packageNameFromLockKey(lockKey) {
  if (typeof lockKey !== 'string' || !lockKey) return ''
  const idx = lockKey.lastIndexOf('node_modules/')
  if (idx === -1) return ''
  return lockKey.slice(idx + 'node_modules/'.length)
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const keys = Object.keys(value).sort()
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    .join(',')}}`
}

function stripYamlComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i)
      }
    }
  }
  return line
}

/**
 * Validate a Dependabot edit to `.github/workflows/build.yml`.
 */
export function validateBuildWorkflowDiff(baseText, headText) {
  const reasons = []
  if (typeof baseText !== 'string' || typeof headText !== 'string') {
    return ['Missing base or head `.github/workflows/build.yml` content.']
  }

  const baseLines = baseText.replace(/\r\n/g, '\n').split('\n')
  const headLines = headText.replace(/\r\n/g, '\n').split('\n')

  const usesLineRe =
    /^\s*(?:-\s+)?uses:\s*(['"]?)([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[A-Za-z0-9_.-]+)\1\s*(?:#.*)?$/

  if (baseLines.length !== headLines.length) {
    reasons.push(
      '`.github/workflows/build.yml` line count changed; only in-place `uses:` version bumps are eligible for auto-merge.',
    )
  } else {
    for (let i = 0; i < baseLines.length; i++) {
      if (baseLines[i] === headLines[i]) continue
      const baseUses = usesLineRe.exec(baseLines[i])
      const headUses = usesLineRe.exec(headLines[i])
      if (!baseUses || !headUses) {
        reasons.push(
          `Line ${i + 1} of \`.github/workflows/build.yml\` modifies a non-\`uses:\` directive; manual review is required.`,
        )
        break
      }
      const baseAction = baseUses[2].split('@')[0]
      const headAction = headUses[2].split('@')[0]
      if (baseAction !== headAction) {
        reasons.push(
          `Line ${i + 1} of \`.github/workflows/build.yml\` switched action from \`${baseAction}\` to \`${headAction}\`.`,
        )
        break
      }
    }
  }

  let hasCanonicalReusableBuild = false
  let hasIgnoreScriptsInstall = false
  for (let i = 0; i < headLines.length; i++) {
    const code = stripYamlComment(headLines[i])
    if (/\bDEV_KEY\b/.test(code)) {
      reasons.push(
        '`.github/workflows/build.yml` must never reference `DEV_KEY` on pull request builds.',
      )
    }
    if (/\bnpm\s+ci\s+--ignore-scripts\b/.test(code)) {
      hasIgnoreScriptsInstall = true
    }
    const usesMatch = usesLineRe.exec(headLines[i])
    if (usesMatch) {
      const target = usesMatch[2]
      if (target === STARTOS_BUILD_REUSABLE_WORKFLOW) {
        hasCanonicalReusableBuild = true
      }
      if (!ALLOWED_ACTION_PREFIXES.some((prefix) => target.startsWith(prefix))) {
        reasons.push(
          `Untrusted action reference \`${target}\` in \`.github/workflows/build.yml\`.`,
        )
      }
    }
  }

  if (!hasCanonicalReusableBuild) {
    reasons.push(
      `Missing required StartOS reusable build workflow \`${STARTOS_BUILD_REUSABLE_WORKFLOW}\` in \`.github/workflows/build.yml\`.`,
    )
  }
  if (!hasIgnoreScriptsInstall) {
    reasons.push(
      'Missing hardened `npm ci --ignore-scripts` step in `.github/workflows/build.yml`.',
    )
  }

  return reasons
}

/**
 * Validate `package.json` changes between base and head commits.
 */
export function validatePackageJsonDiff(basePkg, headPkg) {
  const reasons = []
  if (!basePkg || typeof basePkg !== 'object' || !headPkg || typeof headPkg !== 'object') {
    return ['Missing or invalid base/head `package.json` objects.']
  }

  const baseTopKeys = Object.keys(basePkg).sort()
  const headTopKeys = Object.keys(headPkg).sort()
  if (stableStringify(baseTopKeys) !== stableStringify(headTopKeys)) {
    reasons.push('`package.json` top-level keys were added or removed.')
    return reasons
  }

  for (const key of baseTopKeys) {
    if (key === 'dependencies' || key === 'devDependencies') continue
    if (stableStringify(basePkg[key]) !== stableStringify(headPkg[key])) {
      reasons.push(
        `\`package.json\` field \`${key}\` changed; only existing dependency versions may change in auto-merged Dependabot PRs.`,
      )
    }
  }

  for (const section of ['dependencies', 'devDependencies']) {
    const baseDeps = basePkg[section] ?? {}
    const headDeps = headPkg[section] ?? {}
    const baseNames = Object.keys(baseDeps).sort()
    const headNames = Object.keys(headDeps).sort()
    if (stableStringify(baseNames) !== stableStringify(headNames)) {
      reasons.push(
        `\`package.json\` \`${section}\` keys changed (packages added or removed).`,
      )
      continue
    }
    for (const depName of baseNames) {
      if (typeof headDeps[depName] !== 'string') {
        reasons.push(
          `\`package.json\` \`${section}.${depName}\` must remain a string specifier.`,
        )
      }
      if (
        STARTOS_COMPANION_SET.has(depName) &&
        baseDeps[depName] !== headDeps[depName]
      ) {
        reasons.push(
          `StartOS companion specifier \`${depName}\` changed in \`package.json\` (\`${baseDeps[depName]}\` -> \`${headDeps[depName]}\`).`,
        )
      }
    }
  }

  const baseSdkRaw = basePkg.dependencies?.['@start9labs/start-sdk']
  const headSdkRaw = headPkg.dependencies?.['@start9labs/start-sdk']
  const baseSdkMajor = parseSemverMajor(baseSdkRaw)
  const headSdkMajor = parseSemverMajor(headSdkRaw)
  if (baseSdkMajor === null || headSdkMajor === null) {
    reasons.push(
      `Unable to parse \`@start9labs/start-sdk\` semver major (base=\`${baseSdkRaw}\`, head=\`${headSdkRaw}\`).`,
    )
  } else if (baseSdkMajor !== headSdkMajor) {
    reasons.push(
      `Root \`@start9labs/start-sdk\` crosses a major version boundary (\`${baseSdkRaw}\` -> \`${headSdkRaw}\`). Coordinated SDK migration is required.`,
    )
  }

  return reasons
}

/**
 * Validate `package-lock.json` integrity, SDK major alignment across all
 * StartOS companion packages, registry origins, and newly introduced install scripts.
 */
export function validateLockfileCoherency(baseLock, headLock, headPkg) {
  const reasons = []
  let category = null

  if (!headPkg || typeof headPkg !== 'object') {
    return {
      reasons: ['Missing or invalid head `package.json`.'],
      category: 'lockfile-invalid',
    }
  }
  if (
    !baseLock ||
    typeof baseLock !== 'object' ||
    !baseLock.packages ||
    typeof baseLock.packages !== 'object'
  ) {
    return {
      reasons: ['Missing or invalid base `package-lock.json` `packages` map.'],
      category: 'lockfile-invalid',
    }
  }
  if (
    !headLock ||
    typeof headLock !== 'object' ||
    !headLock.packages ||
    typeof headLock.packages !== 'object'
  ) {
    return {
      reasons: ['Missing or invalid head `package-lock.json` `packages` map.'],
      category: 'lockfile-invalid',
    }
  }

  const rootSdkRaw = headPkg.dependencies?.['@start9labs/start-sdk']
  const rootSdkMajor = parseSemverMajor(rootSdkRaw)
  if (rootSdkMajor === null) {
    return {
      reasons: [
        `Root \`package.json\` declares unparseable \`@start9labs/start-sdk\`: \`${rootSdkRaw}\`.`,
      ],
      category: 'lockfile-invalid',
    }
  }

  // 1. Single hoisted @start9labs/start-sdk copy matching package.json
  const headPackages = headLock.packages
  const sdkKeys = Object.keys(headPackages).filter((k) =>
    /(?:^|\/)node_modules\/@start9labs\/start-sdk$/.test(k),
  )
  if (
    sdkKeys.length !== 1 ||
    sdkKeys[0] !== 'node_modules/@start9labs/start-sdk'
  ) {
    reasons.push(
      `Expected exactly one hoisted \`node_modules/@start9labs/start-sdk\` entry in \`package-lock.json\`, found: ${JSON.stringify(sdkKeys)}.`,
    )
    category = category ?? 'lockfile-invalid'
  } else {
    const lockedSdkVersion = headPackages['node_modules/@start9labs/start-sdk']?.version
    const isExactRootSdk =
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
        String(rootSdkRaw).trim(),
      )
    const lockedSdkMajor = parseSemverMajor(lockedSdkVersion)
    if (isExactRootSdk && lockedSdkVersion !== rootSdkRaw) {
      reasons.push(
        `Locked \`@start9labs/start-sdk\` version (\`${lockedSdkVersion}\`) does not match \`package.json\` (\`${rootSdkRaw}\`).`,
      )
      category = category ?? 'lockfile-invalid'
    } else if (lockedSdkMajor !== rootSdkMajor) {
      reasons.push(
        `Locked \`@start9labs/start-sdk\` major (\`${lockedSdkVersion}\`) does not match \`package.json\` (\`${rootSdkRaw}\`, major ${rootSdkMajor}.x).`,
      )
      category = category ?? 'lockfile-invalid'
    }
  }

  // Ensure every direct StartOS companion declared in package.json is present in package-lock.json
  for (const depName of Object.keys(headPkg.dependencies ?? {})) {
    if (!STARTOS_COMPANION_SET.has(depName)) continue
    if (!headPackages[`node_modules/${depName}`]) {
      reasons.push(
        `Direct StartOS companion \`${depName}\` is missing from \`package-lock.json\`.`,
      )
      category = category ?? 'lockfile-invalid'
    }
  }

  // 2. Every StartOS companion package in package-lock.json must pin a 40-char
  //    Start9Labs git SHA and declare the SAME @start9labs/start-sdk major.
  const mismatchedCompanions = []
  for (const [lockKey, entry] of Object.entries(headPackages)) {
    if (!lockKey || !entry || typeof entry !== 'object') continue
    const pkgName = packageNameFromLockKey(lockKey)
    if (!STARTOS_COMPANION_SET.has(pkgName)) continue

    const resolved = entry.resolved
    const match = typeof resolved === 'string' ? COMPANION_GIT_SHA_RE.exec(resolved) : null
    if (!match || `${match[1]}-startos` !== pkgName) {
      reasons.push(
        `Companion \`${lockKey}\` has untrusted or unpinned \`resolved\` URL: \`${resolved}\`.`,
      )
      category = category ?? 'untrusted-origin'
      continue
    }

    const compSdkRaw = entry.dependencies?.['@start9labs/start-sdk']
    const compSdkMajor = parseSemverMajor(compSdkRaw)
    if (compSdkMajor === null) {
      reasons.push(
        `Companion \`${pkgName}\` (\`${lockKey}\`) is missing a parseable \`@start9labs/start-sdk\` dependency (\`${compSdkRaw}\`).`,
      )
      category = category ?? 'sdk-major-mismatch'
    } else if (compSdkMajor !== rootSdkMajor) {
      mismatchedCompanions.push(`${pkgName} (${compSdkRaw})`)
    }
  }

  if (mismatchedCompanions.length > 0) {
    reasons.push(
      `Companion SDK major mismatch: ${mismatchedCompanions.join(', ')} require \`@start9labs/start-sdk\` ${mismatchedCompanions.length === 1 ? 'a different major' : 'different major(s)'} than root \`package.json\` (\`${rootSdkRaw}\`, major ${rootSdkMajor}.x). Combine companion updates with a coordinated SDK major migration PR instead of auto-merging.`,
    )
    category = category ?? 'sdk-major-mismatch'
  }

  // 3. Registry origin & newly introduced install-script checks across added/changed entries
  const basePackages =
    baseLock && typeof baseLock === 'object' && baseLock.packages && typeof baseLock.packages === 'object'
      ? baseLock.packages
      : {}

  const baseInstallScriptNames = new Set()
  for (const [lockKey, entry] of Object.entries(basePackages)) {
    if (entry && typeof entry === 'object' && entry.hasInstallScript === true) {
      const name = packageNameFromLockKey(lockKey)
      if (name) baseInstallScriptNames.add(name)
    }
  }

  const newInstallScripts = []
  for (const [lockKey, entry] of Object.entries(headPackages)) {
    if (!lockKey || !entry || typeof entry !== 'object') continue

    const prev = basePackages[lockKey]
    const resolved = entry.resolved
    const prevResolved = prev && typeof prev === 'object' ? prev.resolved : undefined
    const pkgName = packageNameFromLockKey(lockKey)

    if (entry.link === true) {
      reasons.push(
        `Lockfile entry \`${lockKey}\` uses \`link: true\`, which is not permitted for auto-merge.`,
      )
      category = category ?? 'lockfile-invalid'
    } else if (entry.inBundle === true && resolved === undefined) {
      // Bundled dependencies omit `resolved`; still inspect `hasInstallScript` below.
    } else if (typeof resolved !== 'string' || resolved.length === 0) {
      reasons.push(`Lockfile entry \`${lockKey}\` is missing a \`resolved\` URL.`)
      category = category ?? 'lockfile-invalid'
    } else if (resolved !== prevResolved) {
      const isNpmRegistry = resolved.startsWith('https://registry.npmjs.org/')
      const gitMatch = COMPANION_GIT_SHA_RE.exec(resolved)
      const isTrustedCompanionGit =
        Boolean(gitMatch) && `${gitMatch[1]}-startos` === pkgName
      if (!isNpmRegistry && !isTrustedCompanionGit) {
        reasons.push(
          `Lockfile entry \`${lockKey}\` resolves from untrusted source \`${resolved}\`.`,
        )
        category = category ?? 'untrusted-origin'
      }
    }

    if (entry.hasInstallScript === true && pkgName && !baseInstallScriptNames.has(pkgName)) {
      newInstallScripts.push(pkgName)
    }
  }

  if (newInstallScripts.length > 0) {
    const unique = [...new Set(newInstallScripts)].sort()
    reasons.push(
      `Lockfile introduces new package(s) with install scripts (\`hasInstallScript: true\`): ${unique.join(', ')}. Human and TunnelSentinel review required.`,
    )
    category = category ?? 'new-install-script'
  }

  return { reasons, category }
}

/**
 * Evaluate whether an incoming Dependabot pull request is eligible for
 * automated approval, TunnelSentinel exemption, and native auto-merge.
 */
export function evaluateDependabotPr(ctx) {
  const {
    repository = '',
    headRepository = '',
    actor = '',
    prAuthor = '',
    ecosystem = '',
    updateType = '',
    dependencyNames = '',
    changedFiles = [],
    basePackageJson = null,
    headPackageJson = null,
    basePackageLock = null,
    headPackageLock = null,
    baseBuildYml = null,
    headBuildYml = null,
  } = ctx

  const reasons = []
  let category = 'eligible'
  const fail = (cat, reason) => {
    if (category === 'eligible') category = cat
    reasons.push(reason)
  }

  // Gate 1: Repository & actor air-gap (never auto-merge on Start9-Community or forks)
  if (repository !== ALLOWED_REPOSITORY) {
    fail(
      'wrong-repository',
      `Auto-merge is restricted to \`${ALLOWED_REPOSITORY}\` (current repo: \`${repository || '(empty)'}\`) so upstream StartOS publishing forks never auto-merge directly into release pipelines.`,
    )
  }
  if (headRepository !== repository) {
    fail(
      'fork-pr',
      `PR head repository (\`${headRepository || '(empty)'}\`) does not match \`${repository}\`.`,
    )
  }
  if (actor !== DEPENDABOT_LOGIN || prAuthor !== DEPENDABOT_LOGIN) {
    fail(
      'untrusted-actor',
      `Actor (\`${actor}\`) and PR author (\`${prAuthor}\`) must both be \`${DEPENDABOT_LOGIN}\`.`,
    )
  }

  // Gate 2: Strict file allow-list (protects StartOS canonical release/sync workflows and auto-merge itself)
  const files = Array.isArray(changedFiles)
    ? changedFiles.map((f) => String(f).trim()).filter(Boolean)
    : []
  if (files.length === 0) {
    fail('disallowed-files', 'PR reports zero changed files.')
  } else {
    const disallowed = files.filter((f) => !ALLOWED_FILE_SET.has(f))
    if (disallowed.length > 0) {
      fail(
        'disallowed-files',
        `PR modifies protected file(s) outside the auto-merge allow-list: ${disallowed.map((f) => `\`${f}\``).join(', ')}. StartOS canonical release/sync workflows, privileged auto-merge workflows, and source files require human and TunnelSentinel review.`,
      )
    }
  }

  if (reasons.length > 0) {
    return buildResult(false, category, reasons)
  }

  // Gate 3: Ecosystem & update-type eligibility
  const depList = parseDependencyNames(dependencyNames)
  if (depList.length === 0) {
    fail('invalid-metadata', 'Dependabot metadata reported no dependency names.')
    return buildResult(false, category, reasons)
  }

  const touchesNpmFiles =
    files.includes('package.json') || files.includes('package-lock.json')
  const touchesBuildYml = files.includes('.github/workflows/build.yml')

  if (ecosystem === 'npm_and_yarn') {
    if (touchesBuildYml) {
      fail(
        'disallowed-files',
        'An `npm_and_yarn` Dependabot PR must not modify `.github/workflows/build.yml`.',
      )
      return buildResult(false, category, reasons)
    }

    const allDepsAreStartosCompanions = depList.every((name) =>
      STARTOS_COMPANION_SET.has(name),
    )

    if (allDepsAreStartosCompanions) {
      // Companion #next git-SHA bumps must be lockfile-only; their true major
      // safety is enforced by validateLockfileCoherency below.
      if (files.includes('package.json')) {
        fail(
          'package-json-tampering',
          'StartOS companion git-SHA updates must modify `package-lock.json` only, not `package.json`.',
        )
      }
    } else if (!SEMVER_MINOR_OR_PATCH.has(updateType)) {
      fail(
        'major-update',
        `Update type \`${updateType || '(empty)'}\` for \`${depList.join(', ')}\` is not an auto-mergeable minor/patch update. Major upgrades (including \`@start9labs/start-sdk\` majors) require manual migration and review.`,
      )
    }

    if (files.includes('package.json')) {
      for (const reason of validatePackageJsonDiff(basePackageJson, headPackageJson)) {
        fail('package-json-tampering', reason)
      }
    }

    if (touchesNpmFiles) {
      const lockCheck = validateLockfileCoherency(
        basePackageLock,
        headPackageLock,
        files.includes('package.json') ? headPackageJson : basePackageJson,
      )
      for (const reason of lockCheck.reasons) {
        fail(lockCheck.category ?? 'lockfile-invalid', reason)
      }
    }
  } else if (ecosystem === 'github_actions') {
    if (touchesNpmFiles) {
      fail(
        'disallowed-files',
        'A `github_actions` Dependabot PR must not modify `package.json` or `package-lock.json`.',
      )
      return buildResult(false, category, reasons)
    }
    if (!SEMVER_MINOR_OR_PATCH.has(updateType)) {
      fail(
        'major-update',
        `GitHub Actions update type \`${updateType || '(empty)'}\` (\`${depList.join(', ')}\`) requires human and TunnelSentinel review.`,
      )
    }
    if (
      depList.some((name) =>
        name.toLowerCase().startsWith('start9labs/start-technologies'),
      )
    ) {
      fail(
        'upstream-workflow-protected',
        'StartOS canonical reusable workflows (`Start9Labs/start-technologies`) must stay on `@master` and cannot be auto-modified by Dependabot.',
      )
    }
    if (touchesBuildYml) {
      for (const reason of validateBuildWorkflowDiff(baseBuildYml, headBuildYml)) {
        fail('workflow-diff-rejected', reason)
      }
    }
  } else {
    fail(
      'unsupported-ecosystem',
      `Package ecosystem \`${ecosystem || '(empty)'}\` is not enabled for auto-merge.`,
    )
  }

  return buildResult(reasons.length === 0, category, reasons)
}

function buildResult(eligible, category, reasons) {
  const lines = [COMMENT_MARKER]
  if (eligible) {
    lines.push('**Dependabot Hardening Gate: ELIGIBLE**')
  } else {
    lines.push(
      `### Dependabot Hardening Gate: Held for Manual & TunnelSentinel Review (\`${category}\`)`,
    )
    lines.push('')
    lines.push(
      'Automated approval, `TunnelSentinel / Code Review` exemption, and auto-merge were **withheld** for this commit:',
    )
    lines.push('')
    for (const r of reasons) {
      lines.push(`- ${r}`)
    }
    lines.push('')
    if (category === 'sdk-major-mismatch' || category === 'major-update') {
      lines.push(
        '**Next step:** Coordinate `@start9labs/start-sdk` major migration together with refreshing all StartOS companion `#next` pins (`lnd-startos`, `cln-startos`, `eclair-startos`, `tor-startos`, `bitcoin-core-startos`) in a single reviewed PR, verify the StartOS minimum OS version requirement, and let Dependabot close any superseded PR once merged.',
      )
    } else {
      lines.push(
        '**Next step:** Review the diff manually, verify all StartOS CI/CD invariants, and run `TunnelSentinel` (`/provide-codereview`) before merging.',
      )
    }
  }
  return {
    eligible,
    category,
    reasons,
    commentBody: lines.join('\n') + '\n',
  }
}

/**
 * Safely read a regular (non-symlink) UTF-8 file. Throws on symlinks or missing files.
 */
export function readRegularFileSafe(filePath) {
  const stat = fs.lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular or symlinked file: ${filePath}`)
  }
  return fs.readFileSync(filePath, 'utf8')
}

function readJsonSafe(filePath) {
  return JSON.parse(readRegularFileSafe(filePath))
}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`)
    }
    const key = arg.slice(2)
    const val = argv[++i]
    if (val === undefined) {
      throw new Error(`Missing value for --${key}`)
    }
    opts[key] = val
  }
  return opts
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2))
  const filesPath = opts['files-file']
  const changedFiles = filesPath
    ? readRegularFileSafe(filesPath)
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : []

  const baseDir = opts['base-dir'] ? path.resolve(opts['base-dir']) : null
  const headDir = opts['head-dir'] ? path.resolve(opts['head-dir']) : null

  const loadOptional = (dir, relPath, asJson) => {
    if (!dir) return null
    const full = path.join(dir, relPath)
    if (!fs.existsSync(full)) return null
    return asJson ? readJsonSafe(full) : readRegularFileSafe(full)
  }

  let result
  try {
    result = evaluateDependabotPr({
      repository: opts.repo ?? process.env.GITHUB_REPOSITORY ?? '',
      headRepository: opts['head-repo'] ?? '',
      actor: opts.actor ?? process.env.GITHUB_ACTOR ?? '',
      prAuthor: opts['pr-author'] ?? '',
      ecosystem: opts.ecosystem ?? '',
      updateType: opts['update-type'] ?? '',
      dependencyNames: opts['dependency-names'] ?? '',
      changedFiles,
      basePackageJson: loadOptional(baseDir, 'package.json', true),
      headPackageJson: loadOptional(headDir, 'package.json', true),
      basePackageLock: loadOptional(baseDir, 'package-lock.json', true),
      headPackageLock: loadOptional(headDir, 'package-lock.json', true),
      baseBuildYml: loadOptional(baseDir, '.github/workflows/build.yml', false),
      headBuildYml: loadOptional(headDir, '.github/workflows/build.yml', false),
    })
  } catch (err) {
    result = buildResult(false, 'gate-error', [
      `Hardening gate failed closed while inspecting PR files: ${err instanceof Error ? err.message : String(err)}`,
    ])
  }

  if (opts['output-json']) {
    fs.writeFileSync(opts['output-json'], JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  if (opts['comment-file']) {
    fs.writeFileSync(opts['comment-file'], result.commentBody, 'utf8')
  }
  if (opts['github-output']) {
    const outLines = [
      `eligible=${result.eligible ? 'true' : 'false'}`,
      `category=${result.category}`,
    ]
    fs.appendFileSync(opts['github-output'], outLines.join('\n') + '\n', 'utf8')
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  runCli()
}
