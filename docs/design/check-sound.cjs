const { chromium } = require('playwright'),
  assert = require('node:assert/strict'),
  path = require('node:path')
const out = path.resolve(__dirname, '../../.weavora-dev/squad-design')
;(async () => {
  const b = await chromium.launch({
    channel: 'msedge',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
  })
  try {
    const p = await b.newPage({ viewport: { width: 1280, height: 840 } })
    const err = []
    p.on('pageerror', (e) => {
      err.push(e.message)
      console.log(e.message)
    })
    p.setDefaultTimeout(4000)
    const eq = async (s) => assert(await p.evaluate(s), s),
      bt = (n) => p.getByRole('button', { name: n, exact: true }).first().click(),
      shot = (name) => p.screenshot({ path: path.join(out, name + '.png') })
    await p.goto(require('url').pathToFileURL(path.join(out, 'Weavora-Design-05.html')).href)
    await eq('typeof LocalVoice==="function"')
    await bt('创建或加入小队')
    await bt('创建小队')
    await eq(
      'badges.length===72 && new Set(badges).size===72 && badges.every(k=>document.getElementById("ico-"+k))',
    )
    await p.selectOption('#cat', '2')
    await p.getByTitle('猫咪', { exact: true }).click()
    await p.getByTitle('玫红', { exact: true }).click()
    await shot('animals')
    await bt('创建')
    await eq('document.querySelector("nav .selected use").getAttribute("href")==="#ico-Cat"')
    await bt('设置')
    await bt('语音与音效')
    await eq('!tester')
    await shot('voice-controls')
    await bt('麦克风测试')
    await p.waitForFunction(() => tester?.available)
    console.log(
      await p.evaluate(() => [
        tester.gateSetup,
        document.getElementById('audioWarning').innerText,
        tester.monitor.gain.value,
      ]),
    )
    await eq('tester.gateSetup==="enhanced"&&!tester.track.enabled&&tester.monitor.gain.value===0')
    await p.waitForFunction(() => document.querySelector('[name=input]').options.length > 1)
    await p.selectOption('[name=input]', { index: 1 })
    await p.waitForFunction(() => tester.available)
    await p.locator('[name=volume]').press('Home')
    await p.waitForFunction(() => tester.master.gain.value === 0)
    await p.locator('[name=volume]').press('End')
    await bt('测试扬声器')
    await p.locator('[name=gain]').press('Home')
    await p.waitForFunction(() => tester.trim.gain.value === 0)
    await p.locator('[name=gain]').press('End')
    await p.selectOption('[name=noiseMode]', { index: 1 })
    await p.waitForFunction(() => tester.available && tester.gate.parameters.get('mode').value === 2)
    await p.locator('[name=echo]').uncheck()
    await p.waitForFunction(() => tester.available && !tester.prefs.echo)
    await p.locator('#monitorVoice').check()
    await p.waitForFunction(() => tester.monitor.gain.value > 0 && !tester.track.enabled)
    await p.locator('[name=rawVoice]').check()
    await p.waitForFunction(() => tester.available && tester.gate.parameters.get('mode').value === 0)
    await eq('document.querySelector("[name=agc]").disabled&&!tester.prefs.agc')
    await p.locator('[name=rawVoice]').uncheck()
    await p.waitForFunction(() => tester.available && tester.gate.parameters.get('mode').value === 2)
    await p.evaluate(() => {
      window.trackRef = tester.input.mediaStream.getAudioTracks()[0]
    })
    await bt('停止测试')
    await eq('trackRef.readyState==="ended"&&!tester')
    await p.locator('[name=ptt]').check()
    await p.selectOption('[name=hotkey]', 'X')
    await bt('保存')
    await bt('设置')
    await bt('语音与音效')
    await eq('soundPrefs.ptt&&soundPrefs.hotkey==="X"&&document.querySelector("[name=hotkey]").value==="X"')
    await bt('恢复语音默认值')
    await bt('麦克风测试')
    await p.waitForFunction(() => tester.available)
    await p.evaluate(() => {
      window.trackRef = tester.input.mediaStream.getAudioTracks()[0]
    })
    await bt('取消')
    await eq('trackRef.readyState==="ended"&&!tester&&soundPrefs.ptt')
    await bt('开语音房')
    await bt('创建并收听')
    await bt('开麦')
    await p.keyboard.down('x')
    await eq('holding')
    await p.keyboard.up('x')
    await eq('!holding')
    await p.locator('#line').focus()
    await p.keyboard.down('x')
    await eq('!holding')
    await p.keyboard.up('x')
    await p.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException('denied', 'NotAllowedError')
      }
    })
    await bt('设置')
    await bt('语音与音效')
    await bt('麦克风测试')
    await p.waitForFunction(
      () => !tester && document.getElementById('audioWarning').textContent.includes('权限'),
    )
    await p.setViewportSize({ width: 390, height: 710 })
    await shot('audio-narrow')
    await eq('document.querySelector(".pane").scrollWidth<=document.querySelector(".pane").clientWidth+1')
    assert.deepEqual(err, [])
    console.log('PASS')
  } finally {
    await b.close()
  }
})()
