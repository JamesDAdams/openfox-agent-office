import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PluginLogger } from './types.js'
import type { OfficeSettings } from './settings.js'

const execFileP = promisify(execFile)

/**
 * The OpenFox fork of Agent Office: the office this plugin drives, with the OpenFox bridge
 * (`src/server/openfox/`), the `openfox` agent provider and the Office (10 Meeting Rooms) map.
 * The upstream AgentSystemLabs office has none of them, so a worker cannot run on OpenFox there.
 */
export const OFFICE_REPOSITORY = 'https://github.com/JamesDAdams/agent-office.git'

/** The map that comes with the fork, copied into the office's data directory on provisioning. */
export const OFFICE_MAP_PATH = join('docs', 'maps', 'office.json')

export interface ProvisionResult {
  dir: string
  prepared: boolean
}

export function hasNewerSources(dir: string, targetMtime: number): boolean {
  const srcDir = join(dir, 'src')
  if (!existsSync(srcDir)) return false
  const queue = [srcDir]
  while (queue.length > 0) {
    const current = queue.pop()!
    try {
      const entries = readdirSync(current, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          queue.push(full)
        } else if (
          entry.isFile() &&
          (entry.name.endsWith('.ts') ||
            entry.name.endsWith('.tsx') ||
            entry.name.endsWith('.js') ||
            entry.name.endsWith('.json') ||
            entry.name.endsWith('.css'))
        ) {
          const mtime = statSync(full).mtimeMs
          if (mtime > targetMtime) return true
        }
      }
    } catch {
      // ignore read errors
    }
  }
  return false
}

export function needsRebuild(dir: string): boolean {
  const cliJs = join(dir, 'dist', 'server', 'server', 'cli.js')
  if (!existsSync(cliJs)) return true
  try {
    const cliMtime = statSync(cliJs).mtimeMs
    return hasNewerSources(dir, cliMtime)
  } catch {
    return false
  }
}

export async function rebuildOffice(dir: string, logger: PluginLogger): Promise<void> {
  logger.info('Rebuilding Agent Office from source', { dir })
  if (!existsSync(join(dir, 'node_modules'))) {
    await execFileP('npm', ['install'], { cwd: dir, timeout: 900_000 })
  }
  await execFileP('npm', ['run', 'build'], { cwd: dir, timeout: 900_000 })
}

/**
 * Brings a managed checkout up to the fork's latest commit. True when it moved (the sources then
 * have newer mtimes than `dist/`, so `needsRebuild` asks for a build). Never runs on a `local`
 * checkout: that one is the user's own repository.
 */
export async function updateOfficeCheckout(
  dir: string,
  logger: PluginLogger,
  remote: string = OFFICE_REPOSITORY,
): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false
  try {
    await execFileP('git', ['remote', 'set-url', 'origin', remote], { cwd: dir, timeout: 30_000 })
    await execFileP('git', ['fetch', '--depth', '1', 'origin', 'HEAD'], { cwd: dir, timeout: 180_000 })
  } catch (error) {
    logger.warn('Could not fetch Agent Office updates', { dir, error: (error as Error).message })
    return false
  }
  try {
    const head = (await execFileP('git', ['rev-parse', 'HEAD'], { cwd: dir, timeout: 30_000 })).stdout.trim()
    const fetched = (await execFileP('git', ['rev-parse', 'FETCH_HEAD'], { cwd: dir, timeout: 30_000 })).stdout.trim()
    if (!fetched || fetched === head) return false
    logger.info('Updating Agent Office checkout', { dir, from: head, to: fetched })
    await execFileP('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: dir, timeout: 60_000 })
    return true
  } catch (error) {
    logger.warn('Could not update the Agent Office checkout', { dir, error: (error as Error).message })
    return false
  }
}

/** Where the office started by the plugin keeps its data: `$AGENT_OFFICE_HOME` or `~/agent-office`. */
export function officeDataDirectory(env: Record<string, string | undefined> = process.env): string {
  const home = env['AGENT_OFFICE_HOME']?.trim() || join(homedir(), 'agent-office')
  return join(home, '.agent-office')
}

/**
 * Copies the fork's Office (10 Meeting Rooms) map into the office's data directory (`<dataDir>/maps/`),
 * so it shows up in ⚙️ Settings → Building → Map. Never overwrites an `office.json` already there:
 * that one is the user's, edited or not.
 */
export async function syncOfficeMap(
  dir: string,
  dataDir: string,
  logger: PluginLogger,
): Promise<string | null> {
  const source = join(dir, OFFICE_MAP_PATH)
  if (!existsSync(source)) return null
  const targetDir = join(dataDir, 'maps')
  const target = join(targetDir, 'office.json')
  try {
    if (existsSync(target)) {
      const [shipped, existing] = await Promise.all([readFile(source), readFile(target)])
      if (!shipped.equals(existing)) logger.debug('Keeping the existing office map in the data directory', { target })
      return target
    }
    await mkdir(targetDir, { recursive: true })
    await copyFile(source, target)
    logger.info('Installed the Office (10 Meeting Rooms) map', { target })
    return target
  } catch (error) {
    logger.warn('Could not install the office map', { target, error: (error as Error).message })
    return null
  }
}

export async function checkOfficeInstallation(
  configDirectory: string,
  settings: OfficeSettings,
): Promise<{ installed: boolean; message: string }> {
  if (settings.launchMode === 'global') {
    const cmd = settings.officeCommand || 'agent-office'
    try {
      await execFileP('which', [cmd], { timeout: 5000 })
      return { installed: true, message: `Command "${cmd}" found in PATH` }
    } catch {
      return { installed: false, message: `Command "${cmd}" not found in PATH` }
    }
  }

  if (settings.launchMode === 'local' && !settings.officeDir) {
    return { installed: false, message: 'Local folder not specified (set "Local repository folder")' }
  }

  const dir =
    settings.launchMode === 'local' && settings.officeDir
      ? settings.officeDir
      : join(configDirectory, 'agent-office')

  const hasPackageJson = existsSync(join(dir, 'package.json'))
  const hasBinary = existsSync(join(dir, 'bin', 'agent-office.js'))
  const hasDist = existsSync(join(dir, 'dist', 'server', 'server', 'cli.js'))

  if (hasPackageJson && (hasBinary || hasDist)) {
    return {
      installed: true,
      message: `Installed at ${dir}`,
    }
  }

  return { installed: false, message: `Not installed or built at ${dir}` }
}

export async function ensureOffice(
  configDirectory: string,
  settingsOrDir: OfficeSettings | string,
  logger: PluginLogger,
): Promise<ProvisionResult> {
  const settings: { launchMode: 'managed' | 'global' | 'local'; officeDir: string; officeCommand: string } =
    typeof settingsOrDir === 'string'
      ? { launchMode: settingsOrDir ? 'local' : 'managed', officeDir: settingsOrDir, officeCommand: 'agent-office' }
      : settingsOrDir

  if (settings.launchMode === 'global') {
    return { dir: '', prepared: true }
  }

  const dir =
    settings.launchMode === 'local' && settings.officeDir
      ? settings.officeDir
      : join(configDirectory, 'agent-office')

  await mkdir(dir, { recursive: true }).catch(() => {})

  if (!existsSync(join(dir, 'package.json'))) {
    if (settings.launchMode === 'local') {
      throw new Error(`Local repository folder not found: ${dir}`)
    }
    logger.info('Cloning Agent Office', { dir })
    await execFileP('git', ['clone', '--depth', '1', OFFICE_REPOSITORY, dir], { timeout: 180_000 })
  } else if (settings.launchMode === 'managed') {
    await updateOfficeCheckout(dir, logger)
  }

  if (needsRebuild(dir)) {
    logger.info('Building Agent Office', { dir })
    await rebuildOffice(dir, logger)
  }

  if (settings.launchMode === 'managed') {
    await syncOfficeMap(dir, officeDataDirectory(), logger)
  }

  return { dir, prepared: true }
}
