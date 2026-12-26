import { VersionTools } from './DeveloperTools'
import type { DiagnosticRoom } from '../contract'
import { useEffect, useState } from 'react'
import {
  AudioLines,
  Globe,
  Headphones,
  Music2,
  Power,
  SlidersHorizontal,
  UserRound,
  StopCircle,
} from 'lucide-react'
import { SoundPreferences } from '../media/SoundPreferences'
import { Language } from '../account/AccountPanel'
import { type AccountClient } from '../account/account'
import { locale, t } from '../i18n'
import { clearAccountHistory } from '../chat/chatHistory'
import { Voice } from '../media/audio'
import { voiceProfiles, voiceQuality } from '../media/voiceQuality'
import { validateServers } from '../network/stun'
import { NetworkSettings } from '../network/NetworkSettings'
import { native, post } from '../platform'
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
} from '../shared'

const sections = ['个人资料', '语音与音频', '网络设置', '通用设置', '开场音效']
const icons = [UserRound, Headphones, Globe, SlidersHorizontal, Music2]
export function Preferences({
  client,
  allowLan,
  settings: p,
  patch,
  notice,
  close,
  voice,
  diagnostics,
  switchSite,
  initial,
  ip,
}: {
  client?: AccountClient
  allowLan?: boolean
  settings: Settings
  patch: Patch
  notice: Notice
  close: () => void
  diagnostics?: (DiagnosticRoom | string)[]
  switchSite?: (server: string) => void
  voice?: Voice
  initial: number
  ip?: string
}) {
  const [tab, set] = useState(initial)
  const [confirmFor, confirm] = useState<AccountClient>()
  const [clearing, clearBusy] = useState(false)
  const confirming = !!client && client === confirmFor && !voice
  async function clearHistory() {
    if (!confirming || clearing) return
    clearBusy(true)
    try {
      await clearAccountHistory(client.center, client.user.id)
      notice(t('已清除当前账号在本机的所有房间聊天记录'))
    } catch {
      notice(t('清除失败，请检查设备存储权限。'))
    } finally {
      clearBusy(false)
      confirm(undefined)
    }
  }
  const [draft, update] = useState(p)
  const [test, monitor] = useState(false)
  const [listen, hear] = useState(false)
  useEffect(() => {
    if (!test) {
      hear(false)
      return
    }
    const timer = window.setTimeout(() => {
      monitor(false)
      void audio.test(false)
    }, 60000)
    return () => clearTimeout(timer)
  }, [test])
  const [level, meter] = useState(0)
  const [overloaded, warn] = useState(false)
  const [devices, list] = useState<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }>({
    inputs: [],
    outputs: [],
  })
  const [audio] = useState(() => voice || new Voice(p, notice))
  useEffect(() => {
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
        .catch(() => notice(t('没找到音频设备，请检查耳机和麦克风')))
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
  const [saving, busy] = useState(false)
  function dismiss() {
    if (!saving && !confirming) close()
  }
  async function save() {
    if (saving || confirming) return
    try {
      const name = draft.name.trim()
      if (!name || /[\u202a-\u202e\u2066-\u2069]/.test(name)) throw Error(t('请填写有效昵称'))
      // Device, voice and general settings are already live. Never
      // restore their initial values from the profile/network draft.
      const changed: Partial<Settings> = {}
      if (name !== p.name) changed.name = name
      if (draft.avatar !== p.avatar) changed.avatar = draft.avatar
      if (!voice && draft.discoverIPv6 !== p.discoverIPv6) changed.discoverIPv6 = draft.discoverIPv6
      const network = ['stun', 'server', 'center', 'signalMode', 'lanMode'] as const
      if (network.some((key) => draft[key] !== p[key])) {
        const urls = validateServers(draft.stun)
        const { signalMode, lanMode } = draft
        const center = validateCenter(draft.center)
        const server = validateSignalServer({ ...draft, center })
        Object.assign(changed, { server, center, signalMode, stun: urls.join('\n'), lanMode })
      }
      if (client && name !== client.user.name) {
        busy(true)
        await client.saveProfile(name)
      }
      if (Object.keys(changed).length) patch(changed)
      if (client?.remembered) {
        busy(true)
        try {
          await client.flushPreferences()
        } catch {
          notice(t('偏好保存失败，请检查本地存储权限'))
          return
        }
      }
      close()
    } catch (e) {
      notice(err(e))
    } finally {
      busy(false)
    }
  }
  return (
    <Modal title={t('设置')} close={dismiss} wide>
      <div className="prefs" inert={saving} aria-busy={saving}>
        <nav>
          {sections.map((s, i) => {
            const Icon = icons[i]
            return (
              <button className={tab === i ? 'on' : ''} aria-label={t(s)} key={s} onClick={() => set(i)}>
                <Icon />
                {s === '网络设置' && locale() === 'en' ? t('网络') : t(s)}
              </button>
            )
          })}
          {native && (
            <button className="quit off" onClick={() => post('desktop/quit').catch((e) => notice(err(e)))}>
              <Power />
              {t('退出织界')}
            </button>
          )}
        </nav>
        <section key={tab}>
          {tab === 0 && (
            <>
              <ProfileField value={draft} patch={pref} notice={notice} maxLength={client ? 20 : undefined} />
              <p>
                {!client
                  ? t('加入房间后，队友才能看到你的头像和昵称。')
                  : client.remembered
                    ? t('昵称会同步到账号。已勾选「保持登录」，头像保存在本机，退出登录后清除。')
                    : t('昵称会同步到账号。未勾选「保持登录」，头像仅本次登录有效。')}
              </p>
            </>
          )}
          {tab === 1 && (
            <>
              <div className="audio-fields">
                {(['input', 'output'] as const).map((key) => (
                  <label className="field" key={key}>
                    {key === 'input' ? t('麦克风') : t('扬声器')}
                    <select value={p[key]} onChange={(e) => sound({ [key]: e.target.value })}>
                      <option value="">{t('系统默认设备')}</option>
                      {devices[key === 'input' ? 'inputs' : 'outputs']
                        .filter((d) => d.deviceId && d.deviceId !== 'default')
                        .map((d, i) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label || t('设备 {number}', { number: i + 1 })}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
              </div>
              <Range label={t('麦克风音量')} value={p.gain} onChange={(gain) => sound({ gain })} />
              <Range label={t('扬声器音量')} value={p.volume} onChange={(volume) => sound({ volume })} />
              <div className="row">
                <button className="btn" onClick={async () => monitor(await audio.test(!test))}>
                  {test ? (
                    <>
                      <StopCircle />
                      {t('停止测试')}
                    </>
                  ) : (
                    <>
                      <AudioLines />
                      {t('麦克风测试')}
                    </>
                  )}
                </button>
                <button
                  className="btn"
                  disabled={p.deaf || !p.volume}
                  onClick={() => void audio.testSpeaker()}
                >
                  {t('测试扬声器')}
                </button>
                <meter
                  style={{ minWidth: 0 }}
                  aria-label={t('处理后的麦克风音量')}
                  value={test ? level : 0}
                  max={1}
                />
              </div>
              {test && (
                <Toggle
                  label={t('耳机回听')}
                  value={listen}
                  onChange={(v) => {
                    audio.monitorMic(v)
                    hear(v)
                  }}
                />
              )}
              <p className="audio-hint">
                {t('建议戴耳机试听。测试期间队友听不到你。')}
                {test && t('试麦将在 60 秒后自动结束。')}
              </p>
              {test && overloaded && (
                <p role="alert" className="mic-overload">
                  {t('麦克风输入过响，可能破音。请稍微远离麦克风，或调低 Windows 输入音量。')}
                </p>
              )}
              <div className="audio-fields">
                <label className="field">
                  {t('语音音质')}
                  <select
                    value={p.voiceQuality}
                    onChange={(e) => patch({ voiceQuality: voiceQuality(e.target.value) })}
                    aria-describedby="quality-hint"
                  >
                    {Object.entries(voiceProfiles).map(([key, { label }]) => (
                      <option key={key} value={key}>
                        {t(label)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {t('麦克风降噪')}
                  <select
                    disabled={p.rawVoice}
                    value={p.rawVoice || !p.noise ? 'off' : p.strongNoise ? 'strong' : 'balanced'}
                    onChange={({ target }) =>
                      sound({ noise: target.value !== 'off', strongNoise: target.value === 'strong' })
                    }
                  >
                    <option value="balanced">{t('均衡 · 减弱键鼠声')}</option>
                    <option value="strong">{t('强力 · 适合网吧')}</option>
                    <option value="off">{t('关闭降噪')}</option>
                  </select>
                </label>
              </div>
              <p className="audio-hint" id="quality-hint">
                {p.voiceQuality === 'auto'
                  ? t('根据房间人数和网络状况自动调节音质。')
                  : t('音质越高，消耗的流量越多。网络不稳时会自动降低音质，尽量让通话保持流畅。')}
              </p>
              <Toggle label={t('原声模式')} value={p.rawVoice} onChange={(rawVoice) => sound({ rawVoice })} />
              {p.rawVoice && (
                <p className="audio-hint">{t('暂时关闭降噪和自动音量。建议在安静的地方戴耳机使用。')}</p>
              )}
              {!p.rawVoice && p.noise && p.strongNoise && (
                <p>{t('轻声说话被压低时可切回均衡。旁人说话很响时，建议使用近嘴耳麦并开启按键说话。')}</p>
              )}
              <Toggle label={t('按键说话')} value={p.ptt} onChange={(ptt) => sound({ ptt })} />
              {p.ptt && (
                <label className="field">
                  {t('按住以下按键发言')}
                  <select value={p.hotkey} onChange={(e) => patch({ hotkey: e.target.value })}>
                    {hotkeys.map((code) => (
                      <option value={code} key={code}>
                        {code.replace('Key', '')}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Toggle label={t('回声消除')} value={p.echo} onChange={(echo) => sound({ echo })} />
              <Toggle
                label={t('自动调节麦克风音量')}
                disabled={p.rawVoice}
                value={!p.rawVoice && p.agc}
                onChange={(agc) => sound({ agc })}
              />
            </>
          )}
          {tab === 2 && (
            <NetworkSettings
              allowLan={allowLan}
              account={!!client}
              draft={draft}
              pref={pref}
              notice={notice}
              ip={ip}
              inRoom={!!voice}
            />
          )}
          {tab === 3 && (
            <>
              <Toggle
                label={t('提到我或窗口在后台时播放提示音')}
                value={p.alerts}
                onChange={(alerts) => patch({ alerts })}
              />
              <Toggle
                label={t('在本机保存房间文字消息')}
                disabled={!client}
                value={!!client && p.history}
                onChange={(history) => patch({ history })}
              />
              {client ? (
                <div>
                  <small>{t('仅对登录后保存的房间生效，每个房间保留最近 200 条。公共电脑请勿开启。')}</small>
                  <p className="audio-hint">
                    {client.remembered
                      ? t('已勾选「保持登录」，本机会记住此开关，退出登录后重置。')
                      : t('未勾选「保持登录」，此开关仅本次登录有效。')}{' '}
                    {t('关闭后停止保存，已有记录仅隐藏，不会删除。')}
                  </p>
                  <button className="link" disabled={!!voice || clearing} onClick={() => confirm(client)}>
                    {t('清除本机所有房间聊天记录')}
                  </button>
                  {voice && <small> · {t('请先离开房间')}</small>}
                </div>
              ) : (
                <small>{t('登录后可在固定房间使用，临时房间不会保存消息。')}</small>
              )}
              <Language />
              <Toggle
                label={t('开机时启动')}
                value={native && p.startup}
                disabled={!native}
                onChange={(startup) => patch({ startup })}
              />
              <Toggle
                label={t('最小化到系统托盘')}
                value={native && p.tray}
                disabled={!native}
                onChange={(tray) => patch({ tray })}
              />
              {native ? (
                <>
                  <Toggle
                    label={t('关闭主窗口时收起到托盘')}
                    value={p.closeToTray}
                    onChange={(closeToTray) => patch({ closeToTray })}
                  />
                  <p className="audio-hint">
                    {p.closeToTray
                      ? t('收起后仍在房间内，麦克风状态不变，屏幕共享会继续。')
                      : t('关闭主窗口会离开房间并退出织界。')}
                  </p>
                </>
              ) : (
                <small>{t('系统选项在 Windows 客户端中可用')}</small>
              )}
              <label className="field">
                {t('外观')}
                <select value={p.theme} onChange={(e) => patch({ theme: e.target.value })}>
                  <option value="iris">{t('星夜紫')}</option>
                  <option value="blue">{t('深海蓝')}</option>
                  <option value="light">{t('晨雾白')}</option>
                </select>
              </label>
              <h4>{t('房间快捷键')}</h4>
              <p>{t('麦克风')}　Ctrl + Shift + M</p>
              <p>{t('耳机')}　　Ctrl + Shift + D</p>
              <VersionTools
                center={client?.center ?? p.center}
                signedIn={!!client}
                diagnostics={diagnostics}
                notice={notice}
                switchSite={switchSite}
              />
            </>
          )}
          {tab === 4 && <SoundPreferences settings={p} patch={patch} notice={notice} />}
        </section>
      </div>
      <div className="row actions">
        <small className="grow">
          {tab === 4
            ? t('音效设置立即生效，并保存在这台设备上。')
            : t('语音和通用设置立即生效。资料和网络设置点「完成」保存。')}
        </small>
        <button className="link" disabled={saving} onClick={dismiss}>
          {t('返回')}
        </button>
        <button className="primary btn" disabled={saving} onClick={save}>
          {t('完成')}
        </button>
      </div>
      {confirming && (
        <Modal
          title={t('清除本机所有房间聊天记录')}
          close={() => {
            if (!clearing) confirm(undefined)
          }}
        >
          <p>{t('将永久删除当前账号在这台设备上的所有房间聊天记录。其他账号和其他设备的记录不受影响。')}</p>
          <div className="row actions">
            <button className="btn" disabled={clearing} onClick={() => confirm(undefined)}>
              {t('取消')}
            </button>
            <button className="btn danger" disabled={clearing} onClick={clearHistory}>
              {t('确认清除')}
            </button>
          </div>
        </Modal>
      )}
    </Modal>
  )
}
