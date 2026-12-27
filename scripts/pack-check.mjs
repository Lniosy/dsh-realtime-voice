/** Pack the project with pnpm and check what the tarball would publish. */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ENGINE_RANGE = '>=0.3.0-rc.5 <0.5.0-0'

const REQUIRED = [
  'package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/ui.js', 'lib/client.js',
  'lib/assets/silero_vad_v5.onnx', 'lib/assets/vad.worklet.bundle.min.js',
  'lib/assets/ort-wasm-simd-threaded.mjs', 'lib/assets/ort-wasm-simd-threaded.wasm',
  'LICENSE', 'README.md', 'README.en.md', 'THIRD_PARTY_NOTICES.md',
]
const AUDIO = new Set(['.wav', '.ogg', '.opus', '.webm', '.mp3', '.m4a', '.flac'])
const KEYS = new Set(['.pem', '.key', '.p12', '.pfx'])

/** Each pattern demands a realistic body, so identifiers and header names in minified code do not match. */
const SECRETS = [
  ['sk- API key', /(?<![A-Za-z0-9_-])sk-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}/],
  ['Bearer token', /\bbearer\s+(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}/i],
  ['private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn])+(?:[A-Za-z-]+: [^\n]*\n\s*)*[A-Za-z0-9+/]{32,}/],
]

/** Under `pnpm run`, reuse that pnpm through Node: Windows cannot execute pnpm.cmd without a shell. */
function pnpm(args) {
  const script = process.env.npm_execpath
  return script && /pnpm[^\\/]*\.[cm]?js$/.test(script)
    ? run(process.execPath, [script, ...args], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
    : run('pnpm', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })
}

/** Command output may echo file contents, so it is scrubbed before printing. */
function scrub(text) {
  const key = process.env.DEEPSEEK_API_KEY?.trim()
  let clean = key ? text.replaceAll(key, '***') : text
  for (const [, pattern] of SECRETS) clean = clean.replace(new RegExp(pattern.source, `${pattern.flags}g`), '***')
  return clean
}

function checkManifest(manifest, files, problems) {
  const referenced = (label, value, expected) => {
    if (value !== expected) problems.push(`package.json: ${label} must be "${expected}"`)
    else if (!files.has(posix.normalize(value))) problems.push(`package.json: ${label} points to a file that is not packed: ${value}`)
  }
  referenced('dsh.bundle.patch', manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  referenced('exports["./client"]', manifest.exports?.['./client'], './lib/client.js')
  referenced('exports["."]', manifest.exports?.['.'], './lib/index.js')
  const client = manifest.dsh?.client
  if (client?.platform !== 'web' || !Array.isArray(client.inject) || client.inject.length === 0
    || !client.inject.every(item => typeof item === 'string' && item !== '')) {
    problems.push('package.json: dsh.client must have platform "web" and a non-empty inject list')
  }
  if (manifest.engines?.dsh !== ENGINE_RANGE) problems.push(`package.json: engines.dsh must be exactly "${ENGINE_RANGE}"`)
}

function checkName(path, problems) {
  const name = posix.basename(path).toLowerCase()
  const extension = extname(name)
  if (path.split('/').some(part => part.toLowerCase().startsWith('.env'))) problems.push(`${path}: environment file`)
  if (AUDIO.has(extension)) problems.push(`${path}: audio file`)
  if (KEYS.has(extension) || /^id_(rsa|dsa|ecdsa|ed25519)/.test(name)) problems.push(`${path}: key file`)
  if (/^(src|test)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) problems.push(`${path}: source or test file`)
}

function checkContent(path, content, problems) {
  const key = process.env.DEEPSEEK_API_KEY?.trim()
  // Very short values are placeholders and would match ordinary bytes.
  if (key && key.length >= 8 && content.includes(key)) problems.push(`${path}: contains the value of DEEPSEEK_API_KEY`)
  if (content.includes(0)) return
  const text = content.toString('utf8')
  for (const [label, pattern] of SECRETS) if (pattern.test(text)) problems.push(`${path}: matches pattern "${label}"`)
}

async function check(work) {
  // pnpm pack clears the executable bit; npm pack keeps it, which the helper needs.
  await run('npm', ['pack', '--pack-destination', work], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
  const tarballs = (await readdir(work)).filter(name => name.endsWith('.tgz'))
  if (tarballs.length !== 1) throw new Error(`expected one tarball from pnpm pack, found ${tarballs.length}`)
  const [tarball] = tarballs
  const size = (await stat(join(work, tarball))).size

  // Relative names keep GNU tar from reading a Windows drive letter as a remote host.
  const listing = (await run('tar', ['-tzf', tarball], { cwd: work, maxBuffer: 16 * 1024 * 1024 })).stdout
  const entries = listing.split(/\r?\n/).filter(entry => entry !== '' && !entry.endsWith('/'))
  if (entries.some(entry => !entry.startsWith('package/') || entry.split('/').includes('..'))) {
    throw new Error('the tarball has entries outside package/')
  }
  await mkdir(join(work, 'out'))
  await run('tar', ['-xzf', tarball, '-C', 'out'], { cwd: work })

  const files = new Set(entries.map(entry => entry.slice('package/'.length)))
  const problems = REQUIRED.filter(path => !files.has(path)).map(path => `${path}: required file is missing`)
  for (const path of files) {
    checkName(path, problems)
    checkContent(path, await readFile(join(work, 'out', 'package', path)), problems)
  }
  if (files.has('package.json')) {
    checkManifest(JSON.parse(await readFile(join(work, 'out', 'package', 'package.json'), 'utf8')), files, problems)
  }
  if (files.has('lib/voice-helper')) {
    const helperPath = join(work, 'out', 'package', 'lib', 'voice-helper')
    const helper = await stat(helperPath)
    if (helper.size < 1024) problems.push('lib/voice-helper: file is too small to be a native binary')
    if ((helper.mode & 0o111) === 0) problems.push('lib/voice-helper: executable bit is missing')
    const bytes = await readFile(helperPath)
    const magic = bytes.readUInt32BE(0)
    const fat = magic === 0xcafebabe || magic === 0xbebafeca
    const arches = new Set()
    if (fat) {
      const count = magic === 0xcafebabe ? bytes.readUInt32BE(4) : bytes.readUInt32LE(4)
      for (let i = 0; i < count; i++) {
        const cpu = magic === 0xcafebabe ? bytes.readUInt32BE(8 + i * 20) : bytes.readUInt32LE(8 + i * 20)
        arches.add(cpu)
      }
    }
    if (!arches.has(0x01000007) || !arches.has(0x0100000c)) problems.push('lib/voice-helper: binary must contain x86_64 and arm64')
  }
  return { problems, count: files.size, size }
}

const work = await mkdtemp(join(tmpdir(), 'pack-check-'))
try {
  const { problems, count, size } = await check(work)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`pack-check: ${problem}`)
    console.error(`pack-check: failed with ${problems.length} problem(s)`)
    process.exitCode = 1
  } else {
    console.log(`pack-check: ok, ${count} files, ${(size / 1024 / 1024).toFixed(2)} MiB packed (${size} bytes)`)
  }
} catch (error) {
  const output = [error.message, error.stdout, error.stderr].filter(Boolean).join('\n')
  console.error(`pack-check: could not check the package\n${scrub(output)}`)
  process.exitCode = 1
} finally {
  await rm(work, { recursive: true, force: true })
}
