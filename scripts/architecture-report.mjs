// Local inspection only. Use a fixed history for before/after comparisons.
// node scripts/architecture-report.mjs [revision | worktree] [history-revision]
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { posix as path } from 'node:path'
import { parsers } from 'prettier/plugins/typescript'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 }).trimEnd()
const commit = (ref) => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
const [target = 'worktree', history] = process.argv.slice(2)
const ref = target === 'worktree' ? undefined : commit(target)
const base = commit(history ?? ref ?? 'HEAD')
const paths = ref
  ? git('ls-tree', '-rz', '--name-only', ref)
  : git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
const files = new Set(
  paths
    .split('\0')
    .filter(
      (f) =>
        /^(src\/.*\.tsx?|main\.go|internal\/.*\.go|server\/src\/.*\.rs)$/s.test(f) &&
        !/(_tests?\.(go|rs)|\.d\.ts)$/.test(f) &&
        (ref || statSync(f, { throwIfNoEntry: false })?.isFile()),
    ),
)
const source = (f) => (ref ? git('show', ref + ':' + f) : readFileSync(f, 'utf8').trimEnd())

// Follow detected renames backwards. A bulk directory move by itself is not
// evidence of coupling. Count at most once per file and non-merge commit.
const names = new Map()
const changes = []
// -z keeps paths literal. A path cannot be empty, so consecutive NULs
// separate commits even when a name contains tabs or line breaks.
const historyLog = git('log', '--no-merges', '--format=%x00', '-M', '--name-status', '-z', base)
for (const entry of historyLog.split(/\0{2,}/)) {
  const touched = new Set()
  const fields = entry.split('\0')
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i++].trim()
    const old = fields[i++]
    const next = status.startsWith('R') ? fields[i++] : undefined
    const file = names.get(next ?? old) ?? next ?? old
    if (next) {
      names.set(old, file)
      continue
    }
    if (files.has(file)) touched.add(file)
  }
  if (touched.size) changes.push(touched)
}
function historyFor(file) {
  const joined = new Map()
  let count = 0
  for (const group of changes)
    if (group.has(file)) {
      count++
      for (const other of group) if (other !== file) joined.set(other, (joined.get(other) ?? 0) + 1)
    }
  return { count, together: [...joined].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3) }
}

const decisions = new Set([
  'IfStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'DoWhileStatement',
  'WhileStatement',
  'CatchClause',
  'ConditionalExpression',
  'LogicalExpression',
])
const functions = new Set(['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression'])
async function typescript(file, code) {
  const tree = await parsers.typescript.parse(code, { filepath: file })
  const imports = new Set(),
    runtime = new Set(),
    writes = [],
    methods = []
  let branches = 0
  function visit(node, parent, owner) {
    if (!node?.type) return
    if (functions.has(node.type)) {
      const name = node.id?.name ?? parent.key?.name ?? parent.id?.name ?? '<callback>'
      owner = { name, line: node.loc.start.line, branches: 0 }
      methods.push(owner)
    }
    if (decisions.has(node.type) || (node.type === 'SwitchCase' && node.test)) {
      branches++
      if (owner) owner.branches++
    }
    if (
      node.type === 'CallExpression' &&
      ['set', 'delete', 'clear', 'add'].includes(node.callee.property?.name)
    ) {
      const object = node.callee.object
      if (object.object?.type === 'ThisExpression')
        writes.push([node.loc.start.line, object.property.name, node.callee.property.name])
    }
    if (node.source?.value?.startsWith('.') && !node.source.value.endsWith('.css')) {
      const stem = path.join(path.dirname(file), node.source.value).replace(/\.tsx?$/, '')
      const destination = ['.ts', '.tsx', '/index.ts', '/index.tsx']
        .map((s) => stem + s)
        .find((p) => files.has(p))
      if (destination) {
        imports.add(destination)
        const onlyTypes =
          node.importKind === 'type' ||
          node.exportKind === 'type' ||
          (node.specifiers?.length &&
            node.specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type'))
        if (!onlyTypes) runtime.add(destination)
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (['tokens', 'comments', 'range', 'loc'].includes(key)) continue
      if (Array.isArray(child)) for (const item of child) visit(item, node, owner)
      else visit(child, node, owner)
    }
  }
  visit(tree)
  return {
    branches,
    imports: [...imports],
    runtime: [...runtime],
    writes,
    hotspots: methods.sort((a, b) => b.branches - a.branches).slice(0, 5),
  }
}

// Native counts are lexical indicators, not compiler control-flow graphs.
function native(file, code) {
  const text = code.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|`[^`]*`/g, ' ')
  const tokens = file.endsWith('.go')
    ? /\b(if|for|case)\b|&&|\|\|/g
    : /\b(if|for|while|loop|match)\b|&&|\|\||=>/g
  return {
    branches: (text.match(tokens) ?? []).length,
    locks: (text.match(/\.(?:lock|Lock|RLock|TryLock)\s*\(/g) ?? []).length,
    sqlWrites: (code.match(/\b(?:INSERT INTO|DELETE FROM|UPDATE \w+ SET)\b/g) ?? []).length,
  }
}

const report = {}
for (const file of [...files].sort()) {
  const code = source(file)
  const details = file.startsWith('src/') ? await typescript(file, code) : native(file, code)
  report[file] = { lines: code.split('\n').length, history: historyFor(file), ...details }
}

// Only strongly connected components, including self imports, are reported.
function cycles(key) {
  const seen = new Set(),
    order = [],
    reverse = new Map()
  function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    for (const next of report[file][key]) {
      reverse.get(next).push(file)
      visit(next)
    }
    order.push(file)
  }
  for (const f of files) if (report[f][key]) reverse.set(f, [])
  for (const f of reverse.keys()) visit(f)
  const groups = []
  function collect(f, group) {
    if (!seen.delete(f)) return
    group.push(f)
    for (const parent of reverse.get(f)) collect(parent, group)
  }
  for (const f of order.reverse()) {
    const group = []
    collect(f, group)
    if (group.length > 1 || (group.length && report[f][key].includes(f))) groups.push(group.sort())
  }
  return groups
}

// Observe the shortest path per source and destination. These are review
// prompts, not failures. Type imports matter for the public contracts too.
const implementations = new Set([
  'src/rtc/rtc.ts',
  'src/rtc/rtcLink.ts',
  'src/files/fileTransfers.ts',
  'src/media/screenShare.ts',
])
function boundaryPaths(key) {
  const paths = []
  for (const start of Object.keys(report)) {
    if (
      !start.startsWith('src/game/adapters/') &&
      !/\/(contract|fileContract|screenContract)\.ts$/.test(start)
    )
      continue
    const seen = new Set([start])
    const queue = [[start]]
    for (const chain of queue) {
      for (const next of report[chain.at(-1)][key]) {
        if (seen.has(next)) continue
        seen.add(next)
        const route = [...chain, next]
        if (implementations.has(next) || next.endsWith('.tsx') || next.startsWith('src/ui/'))
          paths.push(route)
        queue.push(route)
      }
    }
  }
  return paths
}

// Field names are scoped to the owners. Room.selected is a different map.
// Direct calls only, so changes to these owners need a fresh source audit.
const peerTableWrites = [
  ['src/rtc/rtc.ts', 'links'],
  ['src/rtc/peerLinks.ts', 'selected'],
].flatMap(([file, field]) =>
  (report[file]?.writes ?? [])
    .filter(([, name]) => name === field)
    .map(([line, , operation]) => ({ file, line, field, operation })),
)

console.log(
  JSON.stringify(
    {
      revision: ref ?? 'worktree',
      history: base,
      runtimeCycles: cycles('runtime'),
      allCycles: cycles('imports'),
      boundaries: {
        runtimePaths: boundaryPaths('runtime'),
        pathsIncludingTypes: boundaryPaths('imports'),
        peerTableWrites,
      },
      files: report,
    },
    null,
    2,
  ),
)
