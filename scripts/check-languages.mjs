// Run with node scripts/check-languages.mjs. Read TS/TSX as syntax only.
// Never evaluate dynamic keys, user input, or any application modules.
import { readFileSync, readdirSync } from 'node:fs'
import { parseSync } from 'vite'

const root = new URL('../src/', import.meta.url)
const files = readdirSync(root, { recursive: true })
  .map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.[jt]sx?$/.test(name))
  .sort()
const english = new Map()
const calls = []
const imports = new Map()
const merged = new Set()
const han = /\p{Script=Han}/u

function fail(at, message) {
  console.error(`${at}  ${message}`)
  process.exitCode = 1
}

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

function field(prop) {
  if (prop.type === 'Property' && !prop.computed) return prop.key.name ?? literal(prop.key)
}

// Match the placeholder syntax used in src/i18n.ts. The order may differ.
const names = (keys) => [...new Set(keys)].sort().join(', ')
const placeholders = (text) => names([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]))

function walk(node, visit) {
  if (!node?.type) return
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walk(item, visit)
    else if (value?.type) walk(value, visit)
  }
}

for (const file of files) {
  const source = readFileSync(new URL(file, root), 'utf8')
  const at = (node) => `src/${file}:${source.slice(0, node.start).split('\n').length}`
  const { program, errors } = parseSync(file, source)
  for (const error of errors) fail('src/' + file, error.message)

  if (file.startsWith('locales/')) {
    const entries = program.body.find((n) => n.type === 'ExportDefaultDeclaration')?.declaration
    if (entries?.type !== 'ObjectExpression') {
      fail('src/' + file, 'Expected a default export with literal translations')
      continue
    }
    for (const prop of entries.properties) {
      const key = field(prop)
      const value = literal(prop.value)
      if (!key || !value?.trim() || han.test(value)) {
        fail(at(prop), `Expected an English translation for ${key ?? 'a fixed key'}`)
        continue
      }
      const previous = english.get(key)
      if (previous && previous.value !== value)
        fail(at(prop), `Conflicting translation for “${key}” (also in ${previous.at})`)
      if (placeholders(key) !== placeholders(value))
        fail(at(prop), `Placeholder mismatch for “${key}” → “${value}”`)
      english.set(key, { value, at: at(prop) })
    }
    continue
  }

  walk(program, (node) => {
    if (file === 'i18n.ts') {
      if (node.type === 'ImportDeclaration' && node.source.value.startsWith('./locales/')) {
        const spec = node.specifiers.find((s) => s.type === 'ImportDefaultSpecifier')
        if (spec) imports.set(node.source.value.slice(2).replace(/\.ts$/, ''), spec.local.name)
      }
      if (node.type === 'SpreadElement') merged.add(node.argument.name)
    }
    if (node.type !== 'CallExpression' || !['t', 'roomNotice'].includes(node.callee.name)) return
    const [first, args] = node.arguments
    const key = literal(first)
    if (!key || !han.test(key)) return
    calls.push({ key, at: at(node) })
    const keys = args?.type === 'ObjectExpression' ? args.properties.map(field) : []
    if (
      (!args || args.type === 'ObjectExpression') &&
      keys.every(Boolean) &&
      names(keys) !== placeholders(key)
    )
      fail(at(node), `Arguments do not match “${key}”`)
  })
}

for (const file of files.filter((f) => f.startsWith('locales/'))) {
  const name = imports.get(file.replace(/\.ts$/, ''))
  if (!name || !merged.has(name)) fail('src/i18n.ts', `Missing catalog in the English dictionary: ${file}`)
}
for (const { key, at } of calls) if (!english.has(key)) fail(at, `Missing English translation for “${key}”`)

console.log(`Checked ${calls.length} fixed Chinese calls and ${english.size} English entries.`)
