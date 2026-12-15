// Single-file local preview. No desktop HTTP bridge or external assets.
import { build } from 'vite'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
const asset = (path, type) => 'data:' + type + ';base64,' + readFileSync('public/' + path).toString('base64')
const rnnoiseLicense = readFileSync('node_modules/@micdrop/rnnoise/wasm/COPYING', 'utf8')
const result = await build({
  build: {
    write: false,
    modulePreload: false,
    assetsInlineLimit: (file) => (file.endsWith('.wasm') ? true : undefined),
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
const output = result.output
const html = output.find((f) => f.fileName === 'index.html').source
const js = output
  .find((f) => f.type === 'chunk')
  .code.replaceAll('/mark.svg', asset('mark.svg', 'image/svg+xml'))
  .replaceAll('/voice-processor.js', asset('voice-processor.js', 'text/javascript'))
if (!js.includes('data:application/wasm;base64,')) throw new Error('RNNoise WASM missing from preview')
const css = output
  .find((f) => f.fileName.endsWith('.css'))
  .source.replaceAll('/valley.webp', asset('valley.webp', 'image/webp'))
const document = html
  .replace('</head>', () => `<!-- RNNoise 0.2 (BSD-3-Clause)\n${rnnoiseLicense}\n-->\n</head>`)
  .replace('/mark.svg', asset('mark.svg', 'image/svg+xml'))
  .replace(
    /<script type="module"[^>]*><\/script>/,
    () => '<script type="module">' + js.replaceAll('</script', '<\\/script') + '</script>',
  )
  .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + css + '</style>')
mkdirSync('release', { recursive: true })
writeFileSync('release/WeavoraLite-Preview.html', document)
