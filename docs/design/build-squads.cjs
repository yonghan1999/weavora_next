const fs = require('node:fs'),
  path = require('node:path'),
  { stripTypeScriptTypes } = require('node:module')
const root = path.resolve(__dirname, '../..')
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8')
const out = path.join(root, '.weavora-dev/squad-design')
fs.mkdirSync(out, { recursive: true })
const wasm = fs
  .readFileSync(path.join(root, 'node_modules/@micdrop/rnnoise/wasm/rnnoise.wasm'))
  .toString('base64')
const processor = JSON.stringify(read('public/voice-processor.js'))
const voice = read('src/media/audio.ts')
  .replace(/^import .*$/gm, '')
  .replaceAll('/voice-processor.js', '')
  .replace("addModule('')", 'addModule(workletUrl)')
const monitor = 'this.monitor.gain.value = this.testing ? 0.35 : 0'
if (!voice.includes(monitor)) throw Error('Check monitor opt-in')
const bundle = stripTypeScriptTypes(
  (
    read('src/media/voiceHealth.ts') +
    '\n' +
    voice.replace(monitor, 'this.monitor.gain.value = this.testing && p.monitorEnabled ? 0.35 : 0')
  ).replace(/^export /gm, ''),
  { mode: 'transform' },
)
const script =
  '/*' +
  read('node_modules/@micdrop/rnnoise/wasm/COPYING') +
  '*/\n;(()=>{ const t=s=>s,modelUrl="data:application/wasm;base64,' +
  wasm +
  '",workletUrl="data:text/javascript;charset=utf-8,"+encodeURIComponent(' +
  processor +
  ');\n' +
  bundle +
  '\nwindow.LocalVoice=Voice;})();'
fs.writeFileSync(path.join(out, 'local-audio.js'), script)
let html = read('docs/design/squads.html').replace(
  '<script src="../../.weavora-dev/squad-design/local-audio.js"></script>',
  () => '<script>' + script + '</script>',
)
for (const [name, mime] of [
  ['mark.svg', 'svg+xml'],
  ['valley.webp', 'webp'],
]) {
  html = html.replaceAll(
    '../../public/' + name,
    'data:image/' + mime + ';base64,' + fs.readFileSync(path.join(root, 'public', name)).toString('base64'),
  )
}
if (!html.includes('window.LocalVoice=Voice')) throw Error('Missing voice module')
fs.writeFileSync(path.join(out, 'Weavora-Design-05.html'), html)
