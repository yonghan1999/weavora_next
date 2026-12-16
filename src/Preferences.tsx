import { useEffect, useState } from 'react'
import { AudioLines, Globe, Headphones, SlidersHorizontal, UserRound, StopCircle } from 'lucide-react'
import { Voice } from './audio'
import { deviceId } from './rtc'
import { internetEndpoint, validateServers } from './stun'
import { NetworkSettings } from './NetworkSettings'
import { endpoint } from './rtcSignal'
import { publicNode } from './directory'
import { native } from './platform'
import { version } from '../package.json'
import { type Settings, type Patch, type Notice, Toggle, Range, ProfileField, Modal, err } from './shared'

const sections = ['个人资料', '语音与音频', '网络连接', '通用设置']
const icons = [UserRound, Headphones, Globe, SlidersHorizontal]
export function Preferences({
  settings: p,
  patch,
  notice,
  close,
  voice,
  initial,
  ip,
}: {
  settings: Settings
  patch: Patch
  notice: Notice
  close: () => void
  voice?: Voice
  initial: number
  ip?: string
}) {
  const [tab, set] = useState(initial)
  const [draft, update] = useState(p)
  const [id, identify] = useState('')
  const [test, monitor] = useState(false)
  const [level, meter] = useState(0)
  const [devices, list] = useState<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }>({
    inputs: [],
    outputs: [],
  })
  const [audio] = useState(() => voice || new Voice(p, notice))
  useEffect(() => {
    deviceId()
      .then(identify)
      .catch((e) => notice(err(e)))
    return () => {
      if (!voice) audio.close()
      else void audio.test(false)
    }
  }, [])
  useEffect(() => {
    function refresh() {
      audio
        .devices()
        .then(list)
        .catch(() => notice('无法枚举音频设备'))
    }
    refresh()
    navigator.mediaDevices?.addEventListener('devicechange', refresh)
    const timer = test ? setInterval(() => meter(audio.level()), 75) : undefined
    return () => {
      clearInterval(timer)
      navigator.mediaDevices?.removeEventListener('devicechange', refresh)
    }
  }, [test])
  useEffect(() => {
    if (tab !== 1) {
      monitor(false)
      void audio.test(false)
    }
  }, [tab, test])
  const pref: Patch = (v) => update((old) => ({ ...old, ...v }))
  function sound(v: Partial<Settings>) {
    patch(v)
    if (!voice) void audio.configure(v)
  }
  function save() {
    try {
      const name = draft.name.trim()
      if (!name || /[\u202a-\u202e\u2066-\u2069]/.test(name)) throw Error('请填写有效昵称')
      const urls = validateServers(draft.stun)
      const { signalMode, lanMode } = draft
      let server = ''
      if (!lanMode && signalMode === 'node') {
        if (!publicNode(draft.server)) throw Error('请重新选择公共信令节点')
        server = draft.server
      } else if (!lanMode && signalMode === 'custom') {
        if (!draft.server.trim()) throw Error('请填入自定义 WSS 地址，或选择自动节点或关闭信令')
        server = endpoint(draft.server.trim())
        if (!internetEndpoint(server)) throw Error('请填写双方可达的公网信令地址')
      }
      patch({ name, avatar: draft.avatar, server, signalMode, stun: urls.join('\n'), lanMode })
      close()
    } catch (e) {
      notice(err(e))
    }
  }
  return (
    <Modal title="设置" close={save} wide>
      <div className="prefs">
        <nav>
          {sections.map((s, i) => {
            const Icon = icons[i]
            return (
              <button className={tab === i ? 'on' : ''} key={s} onClick={() => set(i)}>
                <Icon />
                {s}
              </button>
            )
          })}
        </nav>
        <section>
          {tab === 0 && (
            <>
              <ProfileField value={draft} patch={pref} notice={notice} />
              <h4>设备身份</h4>
              <code>{id || '正在生成本地密钥…'}</code>
              <p>私钥保存在这台设备上。进入房间后才向队友分享头像和昵称。</p>
            </>
          )}
          {tab === 1 && (
            <>
              <div className="audio-devices">
                {(['input', 'output'] as const).map((key) => (
                  <label className="field" key={key}>
                    {key === 'input' ? '麦克风' : '扬声器'}
                    <select value={p[key]} onChange={(e) => sound({ [key]: e.target.value })}>
                      <option value="">系统默认设备</option>
                      {devices[key === 'input' ? 'inputs' : 'outputs']
                        .filter((d) => d.deviceId && d.deviceId !== 'default')
                        .map((d, i) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label || '设备 ' + (i + 1)}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
              </div>
              <Range label="麦克风音量" value={p.gain} onChange={(gain) => sound({ gain })} />
              <Range label="扬声器音量" value={p.volume} onChange={(volume) => sound({ volume })} />
              <label className="field">
                麦克风降噪
                <select
                  value={!p.noise ? 'off' : p.strongNoise ? 'strong' : 'balanced'}
                  onChange={({ target }) =>
                    sound({ noise: target.value !== 'off', strongNoise: target.value === 'strong' })
                  }
                >
                  <option value="balanced">均衡 · 键盘、鼠标和风扇</option>
                  <option value="strong">强力 · 网吧等嘈杂环境</option>
                  <option value="off">关闭降噪</option>
                </select>
              </label>
              <div className="row">
                <button className="btn" onClick={async () => monitor(await audio.test(!test))}>
                  {test ? (
                    <>
                      <StopCircle />
                      停止测试
                    </>
                  ) : (
                    <>
                      <AudioLines />
                      麦克风测试
                    </>
                  )}
                </button>
                <meter aria-label="处理后的麦克风音量" value={test ? level : 0} max={1} />
              </div>
              <p>建议戴耳机试听。测试期间队友听不到你。</p>
              {p.noise && p.strongNoise && (
                <p>轻声说话被压低时可切回均衡。旁人说话很响时，建议使用近嘴耳麦并开启按键说话。</p>
              )}
              <Toggle label="按键说话" value={p.ptt} onChange={(ptt) => sound({ ptt })} />
              {p.ptt && (
                <label className="field">
                  按住以下按键发言
                  <select value={p.hotkey} onChange={(e) => patch({ hotkey: e.target.value })}>
                    {[
                      'Space',
                      'Mouse4',
                      'Mouse5',
                      'ShiftLeft',
                      'ControlLeft',
                      ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (x) => 'Key' + x),
                      ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
                    ].map((code) => (
                      <option value={code} key={code}>
                        {code.replace('Key', '')}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Toggle label="回声消除" value={p.echo} onChange={(echo) => sound({ echo })} />
              <Toggle label="自动增益" value={p.agc} onChange={(agc) => sound({ agc })} />
            </>
          )}
          {tab === 2 && (
            <NetworkSettings draft={draft} pref={pref} notice={notice} ip={ip} inRoom={!!voice} />
          )}
          {tab === 3 && (
            <>
              <Toggle
                label="开机时启动"
                value={native && p.startup}
                disabled={!native}
                onChange={(startup) => patch({ startup })}
              />
              <Toggle
                label="最小化到系统托盘"
                value={native && p.tray}
                disabled={!native}
                onChange={(tray) => patch({ tray })}
              />
              {!native && <small>系统选项在 Windows 客户端中可用</small>}
              <label className="field">
                外观
                <select value={p.theme} onChange={(e) => patch({ theme: e.target.value })}>
                  <option value="iris">星夜紫</option>
                  <option value="blue">深海蓝</option>
                </select>
              </label>
              <h4>房间快捷键</h4>
              <p>麦克风　Ctrl + Shift + M</p>
              <p>耳机　　Ctrl + Shift + D</p>
              <p>
                织界 Lite　v{version} · {native ? 'Windows x64' : '浏览器'}
              </p>
            </>
          )}
        </section>
      </div>
      <div className="row actions">
        <button className="link" onClick={close}>
          返回
        </button>
        <button className="primary btn" onClick={save}>
          完成
        </button>
      </div>
    </Modal>
  )
}
