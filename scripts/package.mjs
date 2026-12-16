// Run at the repository root after npm ci && npm run build.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { zipSync } from 'fflate'

const windows = process.platform === 'win32'
const target = { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' }
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric x.y.z version')
const base = `WeavoraLite-${version}-Windows-x64`
const app = 'release/app'
const exe = `${app}/WeavoraLite.exe`
const playerReadme = 'README.windows.md'
const docs = ['LICENSE', 'QuickStart.html', 'README.md', 'CHANGELOG.md']
const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { stdio: 'inherit', env })
const output = (cmd, args, env = process.env) => execFileSync(cmd, args, { encoding: 'utf8', env }).trim()

function notices() {
  const parts = []
  function add(name, directory) {
    const license = readdirSync(directory).find((s) => /^(license(-mit)?|copying)(\.(txt|md))?$/i.test(s))
    if (!license) throw new Error(`License not found for ${name}`)
    parts.push(name, readFileSync(join(directory, license), 'utf8').trim())
  }

  add('Go', output('go', ['env', 'GOROOT']))
  const list = output(
    'go',
    [
      'list',
      '-buildvcs=false',
      '-deps',
      '-f',
      '{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}}\t{{.Dir}}{{end}}{{end}}',
      '.',
    ],
    target,
  )
  for (const line of new Set(list.split(/\r?\n/).filter(Boolean))) {
    const [name, directory] = line.split('\t')
    add(name, directory)
    if (name.startsWith('github.com/wailsapp/go-webview2@'))
      add('webviewloader', join(directory, 'webviewloader'))
  }
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  for (const [directory, pkg] of Object.entries(packages)) {
    if (directory && !pkg.dev) add(`${directory.slice('node_modules/'.length)}@${pkg.version}`, directory)
  }
  // Only the RNNoise binary is shipped from this build dependency.
  add('RNNoise 0.2 (BSD-3-Clause)', 'node_modules/@micdrop/rnnoise/wasm')
  writeFileSync(`${app}/ThirdPartyNotices.txt`, parts.join('\n\n'))
}

function archive(name, paths, directory = '') {
  const files = Object.create(null)
  for (const path of paths) {
    const file = join(directory, path)
    if (!lstatSync(file).isFile()) throw new Error(`Not a regular file: ${file}`)
    // A Windows checkout has no useful Unix execute bits. Preserve the
    // index modes so Linux can run the bundled installer and Zig wrapper.
    const bytes = readFileSync(file)
    files[path] = directory
      ? bytes
      : [bytes, { os: 3, attrs: (executable.has(path) ? 0o100755 : 0o100644) << 16 }]
  }
  writeFileSync(`release/${name}`, zipSync(files))
}

// Never include credentials, test recordings or other untracked files in the source ZIP.
const executable = new Set()
const sources = existsSync('.git')
  ? output('git', ['ls-files', '--stage', '-z'])
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const match = /^(100644|100755) [0-9a-f]+ 0\t([^\0]+)$/.exec(entry)
        if (!match) throw new Error('Cannot package non-regular or unmerged Git entries')
        const [, mode, file] = match
        if (mode === '100755') executable.add(file)
        return file
      })
  : null
if (sources) {
  for (const file of [...docs, playerReadme, 'main.go', 'build/icon.ico', 'scripts/package.mjs']) {
    if (!sources.includes(file)) throw new Error(`Missing tracked file: ${file}`)
  }
} else {
  console.warn('No Git checkout. Skipping the source ZIP.')
}
mkdirSync(app, { recursive: true })
run('go', [
  'run',
  'github.com/tc-hib/go-winres@v0.3.3',
  'make',
  '--in',
  'build/winres.json',
  '--arch',
  'amd64',
  '--file-version',
  version,
  '--product-version',
  version,
])
run('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -H=windowsgui', '-o', exe, '.'], target)
run('go', [
  'run',
  './internal/game/getdriver',
  app,
  ...(process.env.WINTUN_ZIP ? [process.env.WINTUN_ZIP] : []),
])
if (windows) {
  // GitHub's pwsh runner exports its module search path. Windows PowerShell
  // 5.1 cannot load the PowerShell 7 security module from that path.
  const shell = process.env.GITHUB_ACTIONS === 'true' ? 'pwsh.exe' : 'powershell.exe'
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'psmodulepath') delete env[name]
  }
  run(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'
     Import-Module Microsoft.PowerShell.Security
     $sig = Get-AuthenticodeSignature -LiteralPath 'release/app/wintun.dll'
     if ($sig.Status -ne 'Valid') { throw "Invalid Wintun signature: $($sig.Status) $($sig.StatusMessage)" }
     Write-Host "Wintun signature verified: $($sig.SignerCertificate.Subject)"`,
    ],
    env,
  )
}
// The full developer README and linked operator manuals live in the source ZIP.
// Keep the client self-contained, including the links in historical notes.
for (const file of ['LICENSE', 'QuickStart.html']) copyFileSync(file, join(app, file))
copyFileSync(playerReadme, join(app, 'README.md'))
const notes = readFileSync('CHANGELOG.md', 'utf8').replace(
  /\[([^\]]+)\]\(((?:server|docs)\/[^)#\s]+)(?:#[^)]*)?\)/g,
  '$1（`$2`）',
)
writeFileSync(join(app, 'CHANGELOG.md'), notes)
for (const file of docs.filter((entry) => entry.endsWith('.md'))) {
  const contents = readFileSync(join(app, file), 'utf8')
  for (const [, href] of contents.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (!/^(?:https?:|#)/.test(href) && !docs.includes(href.split('#')[0])) {
      throw new Error(`Missing local link in Windows ${file}: ${href}`)
    }
  }
}
notices()

const installer = `${base}-Setup.exe`
const portable = `${base}-Portable.zip`
const source = `WeavoraLite-${version}-Source.zip`
run('makensis', [`${windows ? '/' : '-'}DVERSION=${version}`, 'build/installer.nsi'])
archive(
  portable,
  ['WeavoraLite.exe', 'wintun.dll', 'Wintun-LICENSE.txt', 'ThirdPartyNotices.txt', ...docs],
  app,
)
const artifacts = [installer, portable]
if (sources) {
  archive(source, sources)
  artifacts.push(source)
}

const checksums = artifacts.map((name) => {
  const contents = readFileSync(`release/${name}`)
  console.log(`${name}  ${(contents.length / 1048576).toFixed(2)} MiB`)
  return `${createHash('sha256').update(contents).digest('hex')}  ${name}\n`
})
writeFileSync('release/SHA256SUMS.txt', checksums.join(''))
