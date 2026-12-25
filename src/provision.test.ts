import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginLogger } from './types.js'
import { OFFICE_MAP_PATH, OFFICE_REPOSITORY, officeDataDirectory, syncOfficeMap, updateOfficeCheckout } from './provision.js'

function logger(): PluginLogger {
  return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim()
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openfox-agent-office-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('provision', () => {
  it('points managed installs at the OpenFox fork of Agent Office', () => {
    expect(OFFICE_REPOSITORY).toBe('https://github.com/JamesDAdams/agent-office.git')
    expect(OFFICE_MAP_PATH).toBe(join('docs', 'maps', 'office.json'))
  })

  it('updates a managed checkout to the remote head and leaves an up-to-date one alone', async () => {
    const remote = join(root, 'remote')
    const dir = join(root, 'agent-office')
    mkdirSync(remote, { recursive: true })
    git(remote, 'init', '-q')
    writeFileSync(join(remote, 'marker.txt'), 'one')
    git(remote, 'add', '.')
    git(remote, 'commit', '-qm', 'one')
    git(root, 'clone', '-q', remote, dir)

    writeFileSync(join(remote, 'marker.txt'), 'two')
    git(remote, 'add', '.')
    git(remote, 'commit', '-qm', 'two')
    const head = git(remote, 'rev-parse', 'HEAD')

    expect(await updateOfficeCheckout(dir, logger(), remote)).toBe(true)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(dir, 'marker.txt'), 'utf8')).toBe('two')

    expect(await updateOfficeCheckout(dir, logger(), remote)).toBe(false)
  })

  it('returns false when the directory is not a checkout', async () => {
    const dir = join(root, 'plain')
    mkdirSync(dir)
    expect(await updateOfficeCheckout(dir, logger())).toBe(false)
  })

  it('copies docs/maps/office.json into the office data directory once, never over a user map', async () => {
    const dir = join(root, 'agent-office')
    mkdirSync(join(dir, 'docs', 'maps'), { recursive: true })
    const shipped = JSON.stringify({ id: 'office-meeting-rooms', name: 'Office (10 Meeting Rooms)' })
    writeFileSync(join(dir, OFFICE_MAP_PATH), shipped)
    const dataDir = join(root, 'data')

    const target = await syncOfficeMap(dir, dataDir, logger())
    expect(target).toBe(join(dataDir, 'maps', 'office.json'))
    expect(readFileSync(target!, 'utf8')).toBe(shipped)

    writeFileSync(target!, '{"id":"mine"}')
    await syncOfficeMap(dir, dataDir, logger())
    expect(readFileSync(target!, 'utf8')).toBe('{"id":"mine"}')
  })

  it('does nothing when the checkout ships no office map', async () => {
    const dir = join(root, 'agent-office')
    mkdirSync(dir)
    expect(await syncOfficeMap(dir, join(root, 'data'), logger())).toBeNull()
    expect(existsSync(join(root, 'data', 'maps'))).toBe(false)
  })

  it('keeps office data in $AGENT_OFFICE_HOME/.agent-office, else ~/agent-office/.agent-office', () => {
    expect(officeDataDirectory({ AGENT_OFFICE_HOME: '/srv/office' })).toBe('/srv/office/.agent-office')
    expect(officeDataDirectory({})).toMatch(/agent-office[/\\]\.agent-office$/)
  })
})
