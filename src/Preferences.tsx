import { useEffect, useState } from 'react'
import { AudioLines, Globe, Headphones, SlidersHorizontal, UserRound, StopCircle } from 'lucide-react'
import { Voice } from './audio'
import { deviceId, diagnose } from './rtc'
import { endpoint } from './rtcSignal'
import { native } from './platform'
import { type Settings, type Patch, type Notice, Toggle, Range, ProfileField, Modal, err } from './shared'

const sections = ['个人资料', '语音与音频', '网络连接', '通用设置']
const icons = [UserRound, Headphones, Globe, SlidersHorizontal]
export const servers = (value: string) =>
  value
    .split(/\s+/)
    .filter(Boolean)
    .map((u) => u.replace(/^stun:/i, 'stun:'))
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
  const [results, report] = useState<string[]>([])
  const [checking, check] = useState(false)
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
      const urls = servers(draft.stun)
      if (urls.length > 6 || urls.some((u) => !/^stun:(\[[\da-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(u)))
        throw Error('请输入最多 6 个有效的 stun: 地址')
      urls.forEach((url) => new RTCPeerConnection({ iceServers: [{ urls: url }] }).close())
      const server = draft.server.trim() ? endpoint(draft.server.trim()) : ''
      patch({ name, avatar: draft.avatar, server, stun: urls.join('\n'), discover: draft.discover })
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
              <Range label="麦克风音量" value={p.gain} onChange={(gain) => sound({ gain })} />
              <Range label="扬声器音量" value={p.volume} onChange={(volume) => sound({ volume })} />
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
                <meter value={test ? level : 0} max={1} />
              </div>
              <p>首次使用可先测试以获取设备权限。测试时会回放你的声音，并暂停对外发送。建议佩戴耳机。</p>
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
              <Toggle label="自动降噪" value={p.noise} onChange={(noise) => sound({ noise })} />
              <Toggle label="回声消除" value={p.echo} onChange={(echo) => sound({ echo })} />
              <Toggle label="自动增益" value={p.agc} onChange={(agc) => sound({ agc })} />
            </>
          )}
          {tab === 2 && (
            <>
              <h4>自动直连 · ICE</h4>
              <p>默认仅使用本机地址。跨网可配置 STUN 探测公网地址。严格 NAT 可能无法直连，不使用中继。</p>
              <Toggle
                label="局域网发现（Windows）"
                disabled={!native || !!voice}
                value={native && draft.discover}
                onChange={(discover) => pref({ discover })}
              />
              <p>
                游戏联机　{ip || '未开启'}
                {voice ? ' · 离开房间后可修改网络设置' : ''}
              </p>
              <details open={!!draft.stun || !!draft.server}>
                <summary>高级网络设置</summary>
                <fieldset disabled={!!voice}>
                  <label className="field">
                    STUN 节点 · 每行一个
                    <textarea
                      rows={3}
                      placeholder="stun:示例域名:3478"
                      value={draft.stun}
                      onChange={(e) => pref({ stun: e.target.value })}
                    />
                  </label>
                  <button
                    className="link"
                    onClick={() =>
                      pref({ stun: 'stun:stun.cloudflare.com:3478\nstun:stun.l.google.com:19302' })
                    }
                  >
                    填入公共节点
                  </button>
                  　
                  <button className="link" onClick={() => pref({ stun: '', server: '' })}>
                    仅本地直连
                  </button>
                  <p>使用前请确认服务商条款与可用性。服务商会看到你的公网 IP。</p>
                  <label className="field">
                    可选信令服务器
                    <input
                      placeholder="wss://example.org/ws"
                      value={draft.server}
                      onChange={(e) => pref({ server: e.target.value })}
                    />
                  </label>
                </fieldset>
              </details>
              <button
                className="btn full"
                disabled={checking}
                onClick={async () => {
                  check(true)
                  try {
                    const seen = await diagnose(servers(draft.stun))
                    report([
                      navigator.onLine ? '系统网络在线' : '系统网络离线',
                      'WebRTC ' + (window.RTCPeerConnection ? '可用' : '不可用'),
                      ...seen.map(
                        ({ url, ms }) => url + ' · ' + (ms === null ? '未获取公网候选地址' : ms + ' ms'),
                      ),
                    ])
                  } finally {
                    check(false)
                  }
                }}
              >
                <Globe />
                {checking ? '检测中…' : '网络诊断'}
              </button>
              {results.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </>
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
              <p>织界 Lite　v1.0.0 · {native ? 'Windows x64' : '浏览器'}</p>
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
