import { useEffect, useState } from 'react'
import { AudioLines, Globe, Headphones, SlidersHorizontal, UserRound, StopCircle } from 'lucide-react'
import { Voice } from './audio'
import { voiceProfiles, voiceQuality } from './voiceQuality'
import { deviceId } from './rtc'
import { validateServers } from './stun'
import { NetworkSettings } from './NetworkSettings'
import { native } from './platform'
import { version } from '../package.json'
import {
  type Settings,
  type Patch,
  type Notice,
  Toggle,
  Range,
  ProfileField,
  Modal,
  err,
  hotkeys,
  validateSignalServer,
  validateCenter,
} from './shared'

const sections = ['个人资料', '语音与音频', '网络设置', '通用设置']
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
  const [overloaded, warn] = useState(false)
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
        .catch(() => notice('没找到音频设备，请检查耳机和麦克风'))
    }
    refresh()
    navigator.mediaDevices?.addEventListener('devicechange', refresh)
    const timer = test
      ? setInterval(() => {
          meter(audio.level())
          warn(audio.overloaded)
        }, 75)
      : undefined
    if (!test) warn(false)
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
      const center = validateCenter(draft.center)
      const server = validateSignalServer({ ...draft, center })
      patch({ name, avatar: draft.avatar, server, center, signalMode, stun: urls.join('\n'), lanMode })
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
              <p>加入房间后，队友才能看到你的头像和昵称。</p>
              <details className="device-info">
                <summary>查看设备编号</summary>
                <code>{id || '正在准备设备编号…'}</code>
                <p>此编号用于识别这台设备。用于验证身份的密钥只保存在本机。</p>
              </details>
            </>
          )}
          {tab === 1 && (
            <>
              <div className="audio-fields">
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
              <div className="audio-fields">
                <label className="field">
                  语音音质
                  <select
                    value={p.voiceQuality}
                    onChange={(e) => patch({ voiceQuality: voiceQuality(e.target.value) })}
                    aria-describedby="quality-hint"
                  >
                    {Object.entries(voiceProfiles).map(([key, { label, kbps }]) => (
                      <option key={key} value={key}>
                        {label} · {key === 'auto' ? '16–' : ''}
                        {kbps} kbps
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  麦克风降噪
                  <select
                    disabled={p.rawVoice}
                    value={p.rawVoice || !p.noise ? 'off' : p.strongNoise ? 'strong' : 'balanced'}
                    onChange={({ target }) =>
                      sound({ noise: target.value !== 'off', strongNoise: target.value === 'strong' })
                    }
                  >
                    <option value="balanced">均衡 · 减弱键鼠声</option>
                    <option value="strong">强力 · 适合网吧</option>
                    <option value="off">关闭降噪</option>
                  </select>
                </label>
              </div>
              <p className="audio-hint" id="quality-hint">
                {p.voiceQuality === 'auto'
                  ? '根据直连人数和网络状况自动调节。'
                  : '这是发给每位直连队友的音质上限，网络不稳时会降低。'}
                中转时使用 56 kbps。
              </p>
              <Toggle label="原声模式" value={p.rawVoice} onChange={(rawVoice) => sound({ rawVoice })} />
              {p.rawVoice && (
                <p className="audio-hint">暂时关闭降噪和自动音量。建议在安静的地方戴耳机使用。</p>
              )}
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
              {test && overloaded && (
                <p role="alert" className="mic-overload">
                  麦克风输入过响，可能破音。请稍微远离麦克风，或调低 Windows 输入音量。
                </p>
              )}
              {!p.rawVoice && p.noise && p.strongNoise && (
                <p>轻声说话被压低时可切回均衡。旁人说话很响时，建议使用近嘴耳麦并开启按键说话。</p>
              )}
              <Toggle label="按键说话" value={p.ptt} onChange={(ptt) => sound({ ptt })} />
              {p.ptt && (
                <label className="field">
                  按住以下按键发言
                  <select value={p.hotkey} onChange={(e) => patch({ hotkey: e.target.value })}>
                    {hotkeys.map((code) => (
                      <option value={code} key={code}>
                        {code.replace('Key', '')}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Toggle label="回声消除" value={p.echo} onChange={(echo) => sound({ echo })} />
              <Toggle
                label="自动调节麦克风音量"
                disabled={p.rawVoice}
                value={!p.rawVoice && p.agc}
                onChange={(agc) => sound({ agc })}
              />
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
                织界 Lite　v{version} Alpha · {native ? 'Windows x64' : '浏览器'}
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
