import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./architecture-report.mjs', import.meta.url))

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'weavora-report-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // A parent Git process can export its own index and worktree paths.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', ...args], {
      cwd,
      env,
    })
  git('init', '-q', '-b', 'fixture')
  mkdirSync(join(cwd, 'src'))
  const write = (file, code) => writeFileSync(join(cwd, file), code)
  write('src/main.ts', 'export type Flag = boolean\n')
  write('src/旧名.ts', "import type { Flag } from './main'\nexport type Switch = Flag\n")
  git('add', 'src')
  git('commit', '-qm', 'seed sources')
  return {
    git,
    write,
    move: (old, next) => renameSync(join(cwd, old), join(cwd, next)),
    report: (ref) =>
      JSON.parse(execFileSync(process.execPath, [script, ref], { cwd, env, encoding: 'utf8' })),
  }
}

test('committed non-ASCII paths preserve renames, co-changes and type-only edges', (t) => {
  const { git, write, report } = fixture(t)
  git('mv', 'src/旧名.ts', 'src/新名.ts')
  git('commit', '-qm', 'rename')
  write('src/main.ts', "import type { Switch } from './新名'\nexport type Flag = boolean\n")
  git('add', 'src/main.ts')
  git('commit', '-qm', 'back edge')
  const snapshot = report('HEAD')
  assert.deepEqual(Object.keys(snapshot.files), ['src/main.ts', 'src/新名.ts'])
  assert.deepEqual(snapshot.files['src/新名.ts'].history, { count: 1, together: [['src/main.ts', 1]] })
  assert.deepEqual(snapshot.allCycles, [['src/main.ts', 'src/新名.ts']])
  assert.deepEqual(snapshot.runtimeCycles, [])
  assert.deepEqual(report('worktree').files, snapshot.files)
})

test('worktree omits an unstaged deletion and includes the untracked replacement', (t) => {
  const { move, report } = fixture(t)
  move('src/main.ts', 'src/新 文件.ts')
  const { files } = report('worktree')
  assert.deepEqual(Object.keys(files).sort(), ['src/新 文件.ts', 'src/旧名.ts'].sort())
  assert.deepEqual(files['src/旧名.ts'].imports, [])
  assert.equal(files['src/新 文件.ts'].history.count, 0)
  assert.equal(report('HEAD').files['src/main.ts'].history.count, 1)
})
