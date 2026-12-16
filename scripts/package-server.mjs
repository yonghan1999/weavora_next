// From the checkout root on Linux with GNU tar, Node 24 and both rustup musl targets installed.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const manifest = ['--manifest-path', 'server/Cargo.toml', '--locked']
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric x.y.z version')
const targets = { amd64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' }
const out = 'release/server'
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 8 << 20 }).trim()
const sysroot = run('rustc', ['--print', 'sysroot'])
mkdirSync(out, { recursive: true })

function notices(packages) {
  const parts = [readFileSync('build/musl-COPYRIGHT.txt', 'utf8')]
  for (const pkg of packages) {
    if (!pkg.source) continue
    const dir = dirname(pkg.manifest_path)
    const files = readdirSync(dir).filter((f) => /^(LICENSE|COPYRIGHT|COPYING|NOTICE)/i.test(f))
    if (!files.length) throw new Error(`No license found for ${pkg.name}`)
    parts.push(`${pkg.name} ${pkg.version} (${pkg.license})`)
    for (const file of files) parts.push(readFileSync(join(dir, file), 'utf8').trim())
  }
  return parts.join('\n\n')
}

execFileSync(
  'cargo',
  ['build', ...manifest, '--release', ...Object.values(targets).flatMap((t) => ['--target', t])],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER: 'rust-lld',
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: 'rust-lld',
    },
  },
)
const sums = []
for (const [arch, target] of Object.entries(targets)) {
  const meta = JSON.parse(
    run('cargo', ['metadata', ...manifest, '--format-version=1', '--filter-platform', target]),
  )
  const pkg = meta.packages.find((p) => p.id === meta.resolve.root)
  if (pkg.name !== 'weavora-signald' || pkg.version !== version) throw new Error('Server version mismatch')
  const name = `Weavora-signald-${version}-Linux-${arch}`
  const temp = mkdtempSync(join(tmpdir(), 'weavora-signald-'))
  try {
    const dir = join(temp, name)
    mkdirSync(dir)
    copyFileSync(join(meta.target_directory, target, 'release', pkg.name), join(dir, pkg.name))
    copyFileSync('LICENSE', join(dir, 'LICENSE'))
    for (const file of [
      'README.md',
      'REGISTRY.md',
      'register-node.sh',
      'weavora-center.service',
      'Caddyfile-IP',
      'deploy-ip-cert.sh',
      'Caddyfile',
      'compose.yaml',
    ]) {
      copyFileSync(join('server', file), join(dir, file))
      if (file.endsWith('.sh')) chmodSync(join(dir, file), 0o755)
    }
    copyFileSync('build/signald.Dockerfile', join(dir, 'Dockerfile'))
    writeFileSync(
      join(dir, '.dockerignore'),
      '*\n!weavora-signald\n!LICENSE\n!ThirdPartyNotices.txt\n!Rust-COPYRIGHT.html\n',
    )
    copyFileSync(join(sysroot, 'share/doc/rust/COPYRIGHT-library.html'), join(dir, 'Rust-COPYRIGHT.html'))
    writeFileSync(join(dir, 'ThirdPartyNotices.txt'), notices(meta.packages))
    const file = name + '.tar.gz'
    const path = join(out, file)
    run('tar', ['-czf', path, '--owner=0', '--group=0', '--mode=u+rwX,go+rX', '-C', temp, name])
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
    sums.push(`${hash}  ${file}\n`)
    console.log(path)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join(''))
