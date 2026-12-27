import childProcess, { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DaemonClient } from './daemon-client.js'
import { LAUNCH_AGENT_LABEL as LABEL } from './installation.js'
import { DEFAULT_XPC_SERVICE_NAME } from './xpc-binding.js'

const LAUNCH_AGENT_PLIST = join(homedir(), 'Library', 'LaunchAgents', LABEL + '.plist')
const PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url))
const USER_APPS = join(homedir(), 'Applications')
const inFlightLaunches = new Map<string, Promise<DaemonLaunchResult>>()

export interface DaemonLaunchOptions {
  daemon: DaemonClient
  daemonAppPath?: string
  timeoutMs?: number
  /** The user asked to start DeepGemini, e.g. the control panel's start button. */
  manual?: boolean
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
}

export interface DaemonLaunchResult {
  online: boolean
  started: boolean
  target?: string
}

async function probeHealth(daemon: DaemonClient, timeoutMs = 2_500): Promise<boolean> {
  try {
    const clamped = Math.max(100, timeoutMs)
    await daemon.health(AbortSignal.timeout(clamped), clamped)
    return true
  } catch {
    return false
  }
}

// Only used on first activation. The signed .app and its LaunchAgent
// must outlive pnpm's version-specific virtual store path.
export async function installPackagedDaemon(
  packageDir = PACKAGE_DIR,
  appDir = USER_APPS,
): Promise<void> {
  const installer = join(packageDir, 'scripts', 'build-app.sh')
  const binary = join(packageDir, 'plugin', 'native', 'deepgemini-daemon')
  const relay = join(packageDir, 'plugin', 'native', 'deepgemini-relay')
  if (!existsSync(installer) || !existsSync(binary) || !existsSync(relay)) {
    throw new Error('DeepGemini package is incomplete. Reinstall the macOS bundle.')
  }
  await new Promise<void>((resolveInstall, reject) => {
    execFile('/bin/bash', [installer, '--from-package'], {
      cwd: packageDir,
      env: {
        HOME: homedir(),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        DEEPGEMINI_APP_DIR: appDir,
        DEEPGEMINI_SIGN_IDENTITY: process.env.DEEPGEMINI_SIGN_IDENTITY,
      },
      timeout: 30_000,
    }, err => err ? reject(err) : resolveInstall())
  })
}

/**
 * Ensures `deepgemini-daemon` is reachable over macOS XPC (`io.deepgemini.daemon.xpc`).
 * The health probe starts the LaunchAgent on demand. After a quit from the menu bar the job stays
 * disabled, so automatic callers only probe, or install and start a missing helper. `manual` opens
 * it like the user would.
 */
export function ensureDaemonRunning(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  const serviceKey = options.daemon.xpcServiceName
  const existing = inFlightLaunches.get(serviceKey)
  if (existing) {
    return existing
  }
  const promise = ensureDaemonRunningImpl(options).finally(() => {
    if (inFlightLaunches.get(serviceKey) === promise) {
      inFlightLaunches.delete(serviceKey)
    }
  })
  inFlightLaunches.set(serviceKey, promise)
  return promise
}

async function ensureDaemonRunningImpl(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  const { daemon } = options
  const totalTimeoutMs = options.timeoutMs ?? 12_000
  let deadline = Date.now() + totalTimeoutMs
  const remaining = () => deadline - Date.now()

  if (remaining() > 0 && await probeHealth(options.daemon, Math.min(2_500, remaining()))) {
    return { online: true, started: false }
  }

  if (daemon.xpcServiceName !== DEFAULT_XPC_SERVICE_NAME && !options.daemonAppPath) {
    return { online: false, started: false }
  }
  // Installing the helper is the user's first open, so it starts right away.
  let manual = options.manual
  if (!options.daemonAppPath && !existsSync(LAUNCH_AGENT_PLIST)) {
    try {
      await installPackagedDaemon()
      manual = true
      deadline = Date.now() + totalTimeoutMs
    } catch (err) {
      options.logger?.warn('DeepGemini could not install its bundled helper: ' + String(err))
      return { online: false, started: false }
    }
  }
  const app = options.daemonAppPath ? resolve(options.daemonAppPath) : join(USER_APPS, 'DeepGemini.app')
  if (!manual) {
    options.logger?.info(`DeepGemini is not running. Open ${app} to start it.`)
    return { online: false, started: false }
  }
  if (!existsSync(app)) {
    options.logger?.warn('DeepGemini helper is unavailable. Reinstall the plugin to restore it.')
    return { online: false, started: false }
  }
  const launchedTarget = app
  options.logger?.info(`deepgemini starting daemon: ${app}`)
  childProcess.execFile(join(app, 'Contents', 'MacOS', 'deepgemini-daemon'), ['start'], { timeout: 10_000 }, err => {
    if (err) options.logger?.warn(`deepgemini failed to start daemon: ${String(err)}`)
  })

  while (Date.now() < deadline) {
    const sleepMs = Math.min(300, Math.max(0, remaining()))
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs))
    }
    if (remaining() <= 0) break
    if (await probeHealth(options.daemon, Math.min(1_500, remaining()))) {
      return { online: true, started: true, target: launchedTarget }
    }
  }

  options.logger?.warn(
    `deepgemini daemon did not become reachable over XPC (${options.daemon.xpcServiceName}) within ${totalTimeoutMs}ms`,
  )
  return { online: false, started: true, target: launchedTarget }
}
