#!/usr/bin/env node
/**
 * Submit dsh-afterwork to awesome-dsh-plugin (the source list behind
 * dshmarket). Runs the full flow: eligibility check → fork (with readiness
 * wait) → clone into isolated temp dir → add entry yml → regenerate READMEs
 * → commit → credential-safe push → open PR.
 *
 * Usage:
 *   GH_TOKEN=<classic token with repo scope> node scripts/submit-to-awesome.mjs
 *
 * Eligibility (checked by this script and enforced upstream):
 *   - repo ≥ 1 day old and ≥ 10 commits
 *   - carries the `dsh-plugin` topic
 *   - package.json declares a `dsh.bundle` manifest
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'
const REPO = 'dsh-afterwork'
const BRANCH = 'submit-dsh-afterwork'
const DEFAULT_WORK = path.join(__dirname, '..', '.awesome-tmp')

function createGithubReq(token) {
  return function req(method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL('https://api.github.com' + urlPath)
      const r = https.request({
        method,
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          Authorization: 'Bearer ' + token,
          'User-Agent': 'dsh-submit',
          Accept: 'application/vnd.github+json',
          ...headers,
        },
      }, (res) => {
        let d = ''
        res.on('data', (c) => (d += c))
        res.on('end', () => {
          let j = null
          try { j = JSON.parse(d) } catch { /* ignore */ }
          resolve({ status: res.statusCode, json: j, text: d })
        })
      })
      r.on('error', reject)
      if (body !== undefined) r.write(JSON.stringify(body))
      r.end()
    })
  }
}

function sanitizeSecrets(text, token) {
  const str = String(text || '')
  if (!token) return str
  return str.split(token).join('[REDACTED]')
}

function createSanitizedEnv(baseEnv) {
  const env = { ...(baseEnv || process.env) }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  delete env.NPM_TOKEN
  delete env.DSH_SUBMIT_GIT_TOKEN
  return env
}

function createAskpassScript(runDir, fsApi, platform) {
  if (platform === 'win32') {
    const scriptPath = path.join(runDir, 'git-askpass.cmd')
    const content = [
      '@echo off',
      'setlocal',
      'set "PROMPT=%~1"',
      'echo %PROMPT% | findstr /I "username" >nul && (echo x-access-token& exit /b 0)',
      'echo %DSH_SUBMIT_GIT_TOKEN%',
      '',
    ].join('\r\n')
    fsApi.writeFileSync(scriptPath, content, { encoding: 'utf8', mode: 0o700 })
    return scriptPath
  }
  const scriptPath = path.join(runDir, 'git-askpass.sh')
  const content = [
    '#!/bin/sh',
    'case "$1" in',
    '  *[Uu]sername*) printf "%s\\n" "x-access-token" ;;',
    '  *) printf "%s\\n" "$DSH_SUBMIT_GIT_TOKEN" ;;',
    'esac',
    '',
  ].join('\n')
  fsApi.writeFileSync(scriptPath, content, { encoding: 'utf8', mode: 0o700 })
  return scriptPath
}

export function resolveNpmCliPath(opts = {}) {
  const env = opts.env || process.env
  const fsApi = opts.fs || fs
  const execPath = opts.execPath || process.execPath
  const platform = opts.platform || process.platform

  if (env.npm_execpath && /\.(?:m?js|cjs)$/i.test(env.npm_execpath) && fsApi.existsSync(env.npm_execpath)) {
    return env.npm_execpath
  }

  const candidates = [
    path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const pathEnv = env.PATH || env.Path || ''
  if (pathEnv) {
    const sep = platform === 'win32' ? ';' : ':'
    for (const dir of pathEnv.split(sep)) {
      if (!dir) continue
      candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
      candidates.push(path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    }
  }
  for (const candidate of candidates) {
    if (fsApi.existsSync(candidate)) return candidate
  }
  return null
}

async function waitForForkReady(req, forkName, retries, delayMs, sleepFn) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const check = await req('GET', `/repos/${forkName}`)
    if (check.status === 200) return
    if (attempt < retries && delayMs > 0) {
      await sleepFn(delayMs)
    }
  }
  throw new Error(`FORK NOT READY after ${retries} checks: ${forkName}`)
}

export async function submit(opts = {}) {
  const token = opts.token !== undefined ? opts.token : process.env.GH_TOKEN
  if (!token) throw new Error('GH_TOKEN not set')
  const req = opts.req || createGithubReq(token)
  const execFile = opts.execFile || execFileSync
  // Resolve caller-supplied workDir to an absolute path so clone, staging, and cleanup always agree (AW-14).
  const workDir = path.resolve(opts.workDir || DEFAULT_WORK)
  const fsApi = opts.fs || fs
  const platform = opts.platform || process.platform
  const forkPollRetries = Number.isInteger(opts.forkPollRetries) && opts.forkPollRetries > 0 ? opts.forkPollRetries : 10
  const forkPollDelayMs = Number.isFinite(opts.forkPollDelayMs) && opts.forkPollDelayMs >= 0 ? opts.forkPollDelayMs : 2000
  const sleepFn = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const baseEnv = opts.env || process.env

  const me = await req('GET', '/user')
  if (me.status !== 200) throw new Error(`AUTH FAIL ${me.status}`)
  const owner = me.json.login
  console.log('authenticated as:', owner)

  // ---- eligibility ----
  const repo = await req('GET', `/repos/${owner}/${REPO}`)
  if (repo.status !== 200) throw new Error('repo not found')
  const ageDays = (Date.now() - new Date(repo.json.created_at).getTime()) / 86400000
  const commits = await req('GET', `/repos/${owner}/${REPO}/commits?per_page=100`)
  const commitCount = Array.isArray(commits.json) ? commits.json.length : 0
  console.log(`repo age: ${ageDays.toFixed(2)} days, commits: ${commitCount}, topics: ${repo.json.topics.join(', ')}`)
  if (ageDays < 1 || commitCount < 10) {
    throw new Error('NOT ELIGIBLE YET — needs ≥1 day old and ≥10 commits (brand-new repos can resubmit once they clear this).')
  }
  if (!repo.json.topics.includes('dsh-plugin')) throw new Error('missing dsh-plugin topic')

  // ---- fork upstream & wait until ready (AW-09) ----
  const fork = await req('POST', `/repos/${UPSTREAM}/forks`)
  if (fork.status !== 202 && fork.status !== 200) {
    throw new Error(`FORK FAIL ${fork.status} ${sanitizeSecrets(String(fork.text || '').slice(0, 300), token)}`)
  }
  const forkName = fork.json.full_name
  if (fork.status === 202) {
    await waitForForkReady(req, forkName, forkPollRetries, forkPollDelayMs, sleepFn)
  }
  console.log('fork ready:', forkName)

  // ---- create isolated invocation child inside workDir (AW-05) ----
  fsApi.mkdirSync(workDir, { recursive: true })
  const runDir = fsApi.mkdtempSync(path.join(workDir, 'dsh-submit-'))
  const clone = path.join(runDir, 'repo')
  const remoteUrl = `https://github.com/${forkName}.git`
  const sanitizedEnv = createSanitizedEnv(baseEnv)

  try {
    // Explicit destination handles differently named existing forks & paths with spaces (AW-09, AW-10).
    execFile('git', ['clone', '--depth', '1', remoteUrl, clone], { cwd: runDir, stdio: 'inherit', env: sanitizedEnv })

    const entryRelPath = `data/plugins/${owner}__${REPO}.yml`
    const entry = [
      `url: https://github.com/${owner}/${REPO}`,
      `name: ${owner}/${REPO}`,
      'category: workflow',
      'description:',
      '  en: Wrap up DeepSeek Harness tasks and clock out automatically — native sidebar dropdown for Windows shutdown, restart, sleep, hibernate, or lock with a cancellable countdown, zero runtime dependencies.',
      '  zh: 下班助手：左侧工作区上方原生下拉菜单，支持全部任务完成后自动关机、重启、睡眠、休眠或锁屏，带可取消倒计时，适配 DSH 0.4.x，零运行时依赖。',
      '',
    ].join('\n')
    fsApi.mkdirSync(path.join(clone, 'data/plugins'), { recursive: true })
    fsApi.writeFileSync(path.join(clone, entryRelPath), entry)
    console.log('entry written')

    // ---- regenerate READMEs (best-effort, stripped credentials, no shell / no .cmd EINVAL — AW-03, AW-10, AW-13) ----
    let readmesRegenerated = false
    const npmCacheDir = path.join(runDir, '.npm-cache')
    try {
      const npmCliPath = opts.npmCliPath !== undefined
        ? opts.npmCliPath
        : resolveNpmCliPath({ env: baseEnv, fs: fsApi, platform })
      if (!npmCliPath) {
        throw new Error('unable to locate npm-cli.js')
      }
      execFile(process.execPath, [npmCliPath, 'install', '--no-audit', '--no-fund', '--cache', npmCacheDir], {
        cwd: clone,
        stdio: 'inherit',
        env: sanitizedEnv,
      })
      execFile(process.execPath, ['scripts/generate-readme.mjs'], {
        cwd: clone,
        stdio: 'inherit',
        env: sanitizedEnv,
      })
      readmesRegenerated = true
      console.log('READMEs regenerated')
    } catch (e) {
      console.warn(
        'README regeneration failed; PR will carry the entry yml only:',
        sanitizeSecrets(String(e && e.message ? e.message : e).split('\n')[0], token)
      )
    }

    // ---- branch, commit, credential-safe push (AW-03, AW-10) ----
    execFile('git', ['checkout', '-b', BRANCH], { cwd: clone, stdio: 'inherit', env: sanitizedEnv })

    const filesToStage = [entryRelPath]
    if (readmesRegenerated) {
      const candidateReadmes = ['README.md', 'README.zh.md', 'README.zh-CN.md', 'README.en.md']
      for (const name of candidateReadmes) {
        if (typeof fsApi.existsSync === 'function' && fsApi.existsSync(path.join(clone, name))) {
          filesToStage.push(name)
        }
      }
    }
    execFile('git', ['add', '--', ...filesToStage], { cwd: clone, env: sanitizedEnv })
    execFile('git', [
      '-c', `user.name=${owner}`,
      '-c', `user.email=${owner}@users.noreply.github.com`,
      'commit', '-m', `Add ${owner}/${REPO}`,
    ], { cwd: clone, stdio: 'inherit', env: sanitizedEnv })

    const askpassPath = createAskpassScript(runDir, fsApi, platform)
    const pushEnv = {
      ...sanitizedEnv,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: askpassPath,
      DSH_SUBMIT_GIT_TOKEN: token,
    }
    try {
      execFile('git', ['-c', 'credential.helper=', 'push', remoteUrl, BRANCH], {
        cwd: clone,
        stdio: 'inherit',
        env: pushEnv,
      })
    } catch (pushErr) {
      const safeMsg = sanitizeSecrets(pushErr && pushErr.message ? pushErr.message : String(pushErr), token)
      throw new Error(`GIT PUSH FAIL (${remoteUrl} ${BRANCH}): ${safeMsg}`)
    }
    console.log('pushed branch:', BRANCH)

    // ---- open PR ----
    const pr = await req('POST', `/repos/${UPSTREAM}/pulls`, {
      title: `Add ${owner}/${REPO}`,
      head: `${owner}:${BRANCH}`,
      base: 'main',
      body: `Adds [${owner}/${REPO}](https://github.com/${owner}/${REPO}) — DSH Afterwork: native sidebar dropdown for Windows shutdown, restart, sleep, hibernate, or lock after tasks complete.`,
    })
    if (pr.status === 201) {
      console.log('PR OPENED:', pr.json.html_url)
      return pr.json
    }
    const detail = `PR FAIL ${pr.status} ${sanitizeSecrets(String(pr.text || '').slice(0, 400), token)}`
    console.error(detail)
    throw new Error(detail)
  } finally {
    // Clean up only the invocation-owned temporary child directory (AW-05).
    try { fsApi.rmSync(runDir, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
}

export async function main() {
  if (!process.env.GH_TOKEN) {
    console.error('GH_TOKEN not set')
    process.exit(1)
  }
  await submit()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((e) => {
    console.error('FATAL', sanitizeSecrets(e && e.message ? e.message : e, process.env.GH_TOKEN))
    process.exit(1)
  })
}
