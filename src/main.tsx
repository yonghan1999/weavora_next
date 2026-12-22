import { CallFileWarning, fileRisk } from './files/FilePanel'
import type { ActivitySpec } from './account/account'
import { signalTicket } from './rtc/signalTicket'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import {
  ArrowRight,
  ArrowLeft,
  LoaderCircle,
  UsersRound,
  Cable,
  ChevronRight,
  CircleHelp,
  Compass,
  Gamepad2,
  ShieldAlert,
  Ticket,
  LogIn,
  Mic,
  Plus,
  Radar,
  RefreshCw,
  ScanLine,
  Settings as Gear,
  ShieldCheck,
  Waypoints,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { Voice } from './media/audio'
import { PlayerGuide } from './ui/PlayerGuide'
import type { GameState } from './game/linkStatus'
import { GameHelp } from './game/GameHelp'
import { GameAddresses } from './invites/RoomLink'
import { cleanFileCache } from './files/fileStorage'
import { Room, deviceId } from './rtc/rtc'
import { Preferences } from './ui/Preferences'
import { parseSignalInvite } from './invites/inviteLink'
import { isPartyInvite, playerInvite } from './invites/playerInvite'
import { NumberApproval, NumberJoin, numberDigits, roomNumber } from './invites/NumberInvite'
import { InternetPanel } from './network/InternetPanel'
import { defaultStun, servers } from './network/stun'
import type { ConnectionIssue } from './contract'
import { ConnectionProblem, Invite, Scan, Waiting, AddressHint } from './invites/invitations'
import { readConnectionReport } from './network/ConnectionReport'
import { RoomView } from './rooms/RoomView'
import { emptyLAN, GameLink, type LAN, localIPv6, native, post } from './platform'
import { Avatar, err, Modal, readSettings, type Settings, Title, Toggle } from './shared'
import {
  type AccountClient,
  LocalSignOutError,
  parseRoomInvite,
  restoreLogin,
  type SavedRoom,
} from './account/account'
import { Login } from './account/Login'
import { loginHome, selectedTestSite, selectLoginSite } from './account/accountSite'
import { VersionTools } from './ui/DeveloperTools'
import { Language, ManageAccount } from './account/AccountPanel'
import { clearRoomStars, ClubLobby } from './rooms/ClubLobby'
import { JoinClub, NewRoom, RoomManager } from './rooms/ClubRooms'
import { FriendsPanel, useFriends } from './account/Friends'
import { clearAccountHistory } from './chat/chatHistory'
import { RoomLease } from './rooms/roomLease'
import { useSoundThemes } from './media/soundThemes'
import { languageSnapshot, locale, onLanguageChange, t } from './i18n'
import './style.css'
import './account/account.css'
import './light.css'
import './account/login.css'

import './rooms/party.css'
void cleanFileCache()

type Panel =
  | 'guide'
  | 'login'
  | 'account'
  | 'friends'
  | 'newClub'
  | 'joinClub'
  | 'manageClub'
  | 'openingClub'
  | 'create'
  | 'join'
  | 'number'
  | 'invite'
  | 'manualInvite'
  | 'numberInvite'
  | 'scan'
  | 'settings'
  | 'inviteNetwork'
  | 'leave'
  | 'game'
  | ''
type Session = { room: Room; voice: Voice; broadcast: boolean; lease?: RoomLease }
function App() {
  const language = useSyncExternalStore(onLanguageChange, languageSnapshot)
  const [local, save] = useState(readSettings)
  const [client, setClient] = useState<AccountClient>()
  const [accountMuted, setAccountMuted] = useState(true)
  const [avatar, setAvatar] = useState('')
  const [history, setHistory] = useState(false)
  const [squad, selectSquad] = useState<SavedRoom>()
  const [focusVoice, focusRoom] = useState(false)
  function browse(room?: SavedRoom) {
    selectSquad(room)
    setQuick(false)
    focusRoom(false)
  }
  const [quick, setQuick] = useState(false)
  const [restoring, restore] = useState(true)
  const restoringLogin = useRef<AbortController | undefined>(undefined)
  const [pendingClub, setPendingClub] = useState('')
  const [manage, manageRoom] = useState({ roomId: '', invite: false })
  const [revision, revise] = useState(0)
  const refreshRooms = () => revise((n) => n + 1)
  const social = useFriends(client)
  const [contact, focusContact] = useState<string>()
  function showFriends(id?: string) {
    focusContact(id)
    open('friends')
  }
  const activeAccount = useRef<AccountClient | undefined>(undefined)
  const opening = useRef<AbortController | undefined>(undefined)
  const localPlay = quick && local.lanMode
  const p = client
    ? {
        ...local,
        ...client.profile.network,
        ...(localPlay ? { stun: '' } : {}),
        avatar,
        history,
        muted: accountMuted,
        name: client.user.name,
        center: client.center,
        lanMode: localPlay,
      }
    : local
  const first = !client
  const [loginTarget, targetLogin] = useState(() => loginHome(local.center))
  const [editingLogin, setEditingLogin] = useState(false)
  const [panel, open] = useState<Panel>(''),
    [page, tab] = useState(0)
  const [failedReport, setFailedReport] = useState('')
  useEffect(() => {
    if (!failedReport) return
    const timer = window.setTimeout(() => setFailedReport(''), 300_000)
    return () => clearTimeout(timer)
  }, [failedReport])
  const [problem, setProblem] = useState<ConnectionIssue>()
  const [toast, setToast] = useState(''),
    timer = useRef<number>(0)
  useEffect(() => setToast(''), [language])
  const [lan, setLan] = useState(emptyLAN),
    [online, network] = useState(navigator.onLine)
  const [joinText, setJoin] = useState(''),
    [guestFirst, setGuestFirst] = useState(false),
    [password, pwd] = useState('')
  const [incoming, setIncoming] = useState('')
  const [joinMuted, setJoinMuted] = useState(false)
  const effective = joinMuted ? { ...p, muted: true } : p
  const manual = joinText.trim().startsWith('WV1.')
  const manualWAN = !p.lanMode && manual
  const muteOnJoin = !p.lanMode && !manual
  const number = roomNumber(joinText)
  const partialNumber = panel === 'join' && !p.lanMode && /^[1-9]\d{0,7}$/.test(numberDigits(joinText))
  const target =
    panel === 'join' && joinText.trim() && !manual && !number && !parseRoomInvite(joinText)
      ? parseSignalInvite(joinText, p.lanMode)
      : undefined
  const otherCenter = !p.lanMode && !!target && typeof target !== 'string' && target.url !== p.center
  const invalidInvite = otherCenter || typeof target === 'string' || (!!number && (p.lanMode || !p.center))
  const publicSignals = !p.lanMode
  const server = publicSignals ? p.center : ''
  const [name, setName] = useState(''),
    [max, setMax] = useState(4),
    [broadcast, publish] = useState(false)
  const current = useRef<Session | null>(null),
    leaving = useRef<Promise<void> | undefined>(undefined),
    quitting = useRef(false),
    [, redraw] = useState(0)
  const game = useRef<GameLink | null>(null)
  const [gameState, setGameState] = useState<GameState>()
  const loading = gameState === 'authorizing' || gameState === 'connecting'
  const gameDiscovery = (id: string) => game.current?.discovery(id) ?? 'idle'
  const session = current.current,
    s = session?.room.state,
    me = s?.members.find((m) => m.id === s.me)
  const hosting = s && s.host === s.me
  const inviting = panel === 'invite' || panel === 'manualInvite' || panel === 'numberInvite'
  const inside = session && s?.phase === 'connected'
  useSoundThemes(client, inside ? session.room : undefined, effective)
  const setting = (i: number) => {
    tab(i)
    open('settings')
  }
  const close = () => {
    open('')
    pwd('')
  }
  function notice(message: string) {
    setToast(message)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToast(''), 4200)
  }
  function persist(next: Settings) {
    save(next)
    try {
      localStorage.setItem('weavora', JSON.stringify(next))
    } catch {
      notice(t('偏好保存失败，请检查本地存储权限'))
    }
  }
  function patch(v: Partial<Settings>) {
    if (!client || activeAccount.current !== client) return
    if (v.muted === false && (me?.silenced || session?.lease?.mine?.muted)) return notice(t('你已被禁言'))

    if (v.muted !== undefined) {
      setJoinMuted(false)
      setAccountMuted(v.muted)
    }
    const next = { ...p, ...v }
    if (v.voiceQuality !== undefined) session?.room.setVoiceQuality(v.voiceQuality)
    if (v.stun !== undefined) session?.room.setStun(servers(v.stun))
    if ('name' in v || 'avatar' in v) session?.room.profile(next)
    if ('avatar' in v || 'history' in v || 'stun' in v || 'signalMode' in v || 'server' in v) {
      setAvatar(next.avatar)
      setHistory(next.history)
      void client
        .setLocalProfile({
          avatar: next.avatar,
          history: next.history,
          network: next.lanMode
            ? client.profile.network
            : { signalMode: next.signalMode, server: next.server, stun: next.stun },
        })
        .catch(() => notice(t('偏好保存失败，请检查本地存储权限')))
    }
    // Keep account-specific preferences and room identity out of shared device settings.
    const lanMode = quick ? next.lanMode : local.lanMode
    persist({
      ...next,
      name: '',
      avatar: '',
      history: false,
      muted: true,
      center: local.center,
      lanMode,
      signalMode: local.signalMode,
      server: local.server,
      stun: lanMode ? '' : local.lanMode ? defaultStun : local.stun,
    })
    if ('deaf' in v) session?.room.flags({ deaf: next.deaf })
    void session?.voice.configure(v)
  }
  function leave(immediate = false) {
    focusRoom(false)
    opening.current?.abort()
    opening.current = undefined
    const old = current.current
    current.current = null
    setAccountMuted(true)
    setJoinMuted(false)
    setProblem(undefined)
    setFailedReport('')
    game.current?.close()
    game.current = null
    setGameState(undefined)
    if (old) {
      // Keep the authenticated data channel only until the server has
      // reserved a successor. Stop the mic and game bridge immediately.
      const end = async () => {
        try {
          if (old.lease) {
            if (immediate) void old.lease.close()
            else await old.lease.close(true)
          }
        } finally {
          await old.room.leave(immediate)
          if (!immediate && old.lease && activeAccount.current === client) refreshRooms()
        }
      }
      leaving.current = end().catch((e) => notice(err(e)))
    }
    old?.voice.close()
    close()
    redraw((v) => v + 1)
    return leaving.current
  }
  async function quit() {
    if (!native || quitting.current) return
    quitting.current = true
    // Keep WebView2 alive until the departing host has handed over the room.
    try {
      await leave()
      const session = activeAccount.current
      if (session && !session.remembered) {
        await Promise.race([
          session.endTemporarySession(),
          new Promise((resolve) => setTimeout(resolve, 1200)),
        ])
      }
      await post('desktop/close')
    } catch (e) {
      quitting.current = false
      notice(err(e))
    }
  }
  function accept(next: AccountClient) {
    if (quitting.current || current.current) {
      void next.signOut().catch(() => {})
      return
    }
    activeAccount.current?.dispose()
    activeAccount.current = next
    selectSquad(undefined)
    setClient(next)
    setAccountMuted(true)
    setToast('')
    setQuick(false)
    setAvatar(next.profile.avatar)
    setHistory(next.profile.history)
    setProblem(undefined)
    setJoin('')
    if (next.ipTest) {
      next.profile.network = {
        // Keep the chosen IP pinned while restoring this account's own
        // assistance preference. An empty string explicitly disables it.
        server: next.center,
        signalMode: 'node',
        stun: next.profile.network?.stun ?? (local.lanMode ? defaultStun : local.stun),
      }
    } else if (!next.profile.network && (local.center !== next.center || local.lanMode)) {
      next.profile.network = {
        server: '',
        signalMode: 'auto',
        stun: local.lanMode ? defaultStun : local.stun,
      }
    }
    if (pendingClub) open('joinClub')
    else close()
  }
  function logOut(deleted = false, expired = false) {
    const previous = activeAccount.current
    if (!previous || previous !== client) return
    activeAccount.current = undefined
    previous.expired = undefined
    void leave()
    setQuick(false)
    selectSquad(undefined)
    setClient(undefined)
    focusContact(undefined)
    if (!local.muted || local.name || local.avatar || local.history)
      persist({ ...local, name: '', avatar: '', muted: true, history: false })
    setIncoming('')
    setFailedReport('')
    setName('')
    setGuestFirst(false)
    setEditingLogin(false)
    manageRoom({ roomId: '', invite: false })
    setAvatar('')
    setHistory(false)
    setJoin('')
    setPendingClub('')
    setProblem(undefined)
    setToast('')
    if (deleted || expired) {
      previous.dispose()
      void previous.forget().catch(() => notice(t('本机登录信息清理失败，请检查存储权限。')))
      if (deleted) {
        clearRoomStars(previous.center, previous.user.id)
        void clearAccountHistory(previous.center, previous.user.id).catch(() =>
          notice(t('无法清理本机聊天记录，请检查存储权限。')),
        )
        notice(t('账号已注销'))
      } else notice(t('登录已过期，请重新登录。'))
    } else {
      void previous.signOut().catch((error) => {
        if (!activeAccount.current)
          notice(
            error instanceof LocalSignOutError
              ? t('本机登录信息清理失败，请检查存储权限。')
              : t('已退出本机。未能联系主站，请稍后在其他设备检查登录记录。'),
          )
      })
    }
  }
  function switchLoginSite(server: string) {
    if (current.current || opening.current) return
    if (client) logOut()
    restoringLogin.current?.abort()
    setPendingClub('')
    setIncoming('')
    setJoin('')
    close()
    if (!selectLoginSite(server)) notice(t('偏好保存失败，请检查本地存储权限'))
    targetLogin(server)
  }
  useEffect(() => {
    const controller = new AbortController()
    restoringLogin.current = controller
    void restoreLogin(loginTarget, controller.signal)
      .then((next) => {
        if (next && !controller.signal.aborted) accept(next)
      })
      .catch(() => {
        if (!controller.signal.aborted) notice(t('暂时无法恢复登录，可以稍后重试。'))
      })
      .finally(() => restore(false))
    return () => controller.abort()
  }, [])
  useEffect(() => {
    if (!client) return
    void deviceId().catch((e) => {
      if (activeAccount.current === client) notice(err(e))
    })
    client.expired = () => {
      if (activeAccount.current === client) logOut(false, true)
    }
    const stopExpiry = client.watchExpiry()
    return () => {
      stopExpiry()
      client.expired = undefined
    }
  }, [client])
  function manageClub(roomId: string, invite = false) {
    manageRoom({ roomId, invite })
    open('manageClub')
  }
  async function enter(saved: SavedRoom, spec: ActivitySpec, id?: string, prepared?: RoomLease) {
    if (!client || activeAccount.current !== client || quitting.current || current.current || opening.current)
      return prepared?.close()
    const controller = new AbortController()
    opening.current = controller
    setProblem(undefined)
    setPendingClub('')
    setQuick(false)
    open('openingClub')
    try {
      await leaving.current
      if (controller.signal.aborted) return prepared?.close()
      const lease =
        prepared ??
        (id
          ? await RoomLease.acquire(client, id, controller.signal)
          : await RoomLease.open(client, saved.id, spec, controller.signal))
      if (
        lease.details.room.kind !== 'voice' ||
        lease.details.room.parentId !== (saved.parentId ?? saved.id)
      ) {
        await lease.close()
        throw Error(t('邀请链接无效，请让房主重新发送'))
      }
      if (
        controller.signal.aborted ||
        activeAccount.current !== client ||
        quitting.current ||
        current.current
      ) {
        await lease.close()
        return
      }
      // Dismiss lobby notices before displaying the in-call controls.
      setToast('')
      begin(lease.host, undefined, lease)
    } catch (e) {
      if (controller.signal.aborted) return
      close()
      refreshRooms()
      notice(err(e))
    } finally {
      if (opening.current === controller) opening.current = undefined
    }
  }
  function begin(host: boolean, approved?: string, lease?: RoomLease) {
    if (!client || activeAccount.current !== client || current.current || quitting.current) return
    if (!lease && !host && parseRoomInvite(joinText)) return join(joinText)
    if (!lease && !host && number && !approved) {
      if (!invalidInvite) open('number')
      return
    }
    let voice: Voice | undefined
    try {
      // Cross-network automatic invitations never inherit an open microphone.
      if (!lease && !host && invalidInvite) return
      if (approved && p.lanMode) return
      const mute = !!lease || (!host && muteOnJoin)
      voice = new Voice(mute ? { ...p, muted: true } : p, notice, (muted) => {
        const active = current.current
        if (active?.voice === voice) active?.room.flags({ muted })
      })
      setFailedReport('')
      const room: Room = new Room(
        p,
        {
          stun: p.lanMode
            ? lease
              ? servers(client.profile.network?.stun ?? defaultStun)
              : []
            : servers(p.stun),
          localIPv6: native && p.discoverIPv6 && (lease || !p.lanMode) ? localIPv6 : undefined,
          server: lease || !p.lanMode ? client.center : '',
          center: client.center,
          signalTicket: lease || !p.lanMode ? (url) => signalTicket(client, url) : undefined,
          lan: !lease && discovery ? lan.local : '',
          allowLocal: !lease && p.lanMode,
          ...lease?.network(),
          track: voice.track,
          voiceQuality: p.voiceQuality,
        },
        () => {
          if (current.current?.room === room) {
            lease?.changed()
            redraw((v) => v + 1)
          }
        },
        (id, track) => voice?.remote(id, track),
        (id, bytes) => {
          if (current.current?.room === room) game.current?.receive(id, bytes)
        },
      )
      current.current = { room, voice, broadcast: !lease && host && broadcast, lease }
      lease?.attach(room, {
        updated: () => {
          if (current.current?.room === room) redraw((n) => n + 1)
        },
        reconnect: () => {
          if (current.current?.room !== room) return
          void leave()
          notice(t('队友的连接发生变化，正在重新进入房间。'))
          void enter(lease.details.room, { ...lease.details.room, kind: 'voice' }, lease.roomId)
        },
        removed: (message) => {
          if (current.current?.room !== room) return
          void leave()
          notice(message)
        },
      })
      setJoinMuted(mute)
      room.flags({ muted: true, deaf: p.deaf })
      if (host) {
        if (lease) room.create(lease.details.room.name, lease.details.room.max)
        else room.create(name, max, password)
      } else
        void room
          .join(
            lease?.invite || approved || joinText,
            lease ? '' : password,
            !lease && guestFirst && manualWAN,
          )
          .catch((e) => {
            if (current.current?.room === room) notice(err(e))
          })
      setJoin('')
      close()
    } catch (e) {
      void lease?.close()
      close()
      voice?.close()
      current.current = null
      notice(err(e))
    }
  }
  useEffect(() => {
    if (!native) return
    // The native event contains no secret. Drain the authenticated queue on
    // startup too, since protocol activation can precede the WebView loading.
    const receive = () => {
      void post<string | undefined>('desktop/invite')
        .then((text) => {
          if (text) setIncoming(text)
        })
        .catch(() => notice(t('未能读取邀请，请在大厅粘贴链接')))
    }
    window.addEventListener('weavora-invite', receive)
    window.addEventListener('weavora-close', quit)
    receive()
    return () => {
      window.removeEventListener('weavora-invite', receive)
      window.removeEventListener('weavora-close', quit)
    }
  }, [])
  useEffect(() => {
    if (!incoming || restoring) return
    const party = isPartyInvite(incoming)
    if (first && party) return
    setIncoming('')
    if (!party && !parseRoomInvite(incoming)) return notice(t('邀请链接无效，请让房主重新发送'))
    if (current.current && !(parseRoomInvite(incoming) && current.current.lease))
      return notice(t('你已在房间或正在加入。切换房间前请先退出当前会话。'))
    if (panel === 'join' && joinText === incoming) return
    if ((first && editingLogin) || (panel && !(panel === 'join' && !joinText)))
      return notice(t('请先完成当前操作，再打开邀请链接'))
    setProblem(undefined)
    pwd('')
    join(incoming)
  }, [incoming, first, restoring])
  const silenced = !!(me?.silenced || session?.lease?.mine?.muted)
  useEffect(() => {
    if (silenced && session) {
      setJoinMuted(true)
      void session.voice.configure({ muted: true })
      session.room.flags({ muted: true })
    }
  }, [silenced, session])
  useEffect(() => {
    if (session && current.current !== session) return
    if (s?.phase === 'closed') {
      if (s.error && !s.issue) notice(s.error)
      const report = session && (s.issue || s.error) ? readConnectionReport(session.room) : ''
      leave()
      setFailedReport(report)
    }
    // Keep failed connection details visible even after the guest room is gone.
    if (s?.issue) setProblem(s.issue)
  }, [s?.phase, s?.issue])
  useEffect(() => {
    if (inside) void session.voice.open()
  }, [inside, session])
  useEffect(() => {
    function update() {
      network(navigator.onLine)
    }
    window.addEventListener('offline', update)
    window.addEventListener('online', update)
    const unload = (event: PageTransitionEvent) => {
      void leave(true)
      if (!event.persisted) activeAccount.current?.endTemporarySession()
    }
    window.addEventListener('pagehide', unload)
    return () => {
      window.removeEventListener('offline', update)
      window.removeEventListener('online', update)
      window.removeEventListener('pagehide', unload)
    }
  }, [])
  const discovery = native && p.lanMode && !first
  function refresh() {
    return post<LAN>('lan/state')
      .then(setLan)
      .catch(() => setLan({ ...emptyLAN, warning: t('无法搜索附近的房间，请检查网络权限') }))
  }
  useEffect(() => {
    if (discovery)
      return () => {
        void post('lan/stop').catch((e) => notice(err(e)))
      }
  }, [discovery])
  useEffect(() => {
    if (!discovery) {
      setLan(emptyLAN)
      return
    }
    void refresh()
    if (!session) {
      const t = setInterval(refresh, 3600)
      return () => clearInterval(t)
    }
  }, [discovery, !!session])
  useEffect(() => {
    if (!discovery) return
    void post(
      'lan/publish',
      hosting && session?.broadcast && s.lanCode ? { name: s.name, invite: s.lanCode } : {},
    ).catch((e) => notice(err(e)))
  }, [s?.lanCode, discovery, hosting])
  useEffect(() => {
    if (!native) return
    post('desktop/settings', {
      startup: p.startup,
      tray: p.tray,
      closeToTray: p.closeToTray,
      language: locale(),
      hotkeys: !!inside,
      ptt: inside && p.ptt ? p.hotkey : '',
    }).catch((e) => notice(err(e)))
  }, [p.startup, p.tray, p.closeToTray, p.hotkey, p.ptt, !!inside, language])
  useEffect(() => {
    if (!inside) return
    function key(action: string) {
      if (action === 'mute') patch({ muted: !effective.muted })
      if (action === 'deafen') patch({ deaf: !p.deaf })
      if (!silenced && (action === 'up' || action === 'down')) session?.voice.press(action === 'down')
    }
    function hot(e: Event) {
      key((e as CustomEvent<string>).detail)
    }
    function down(e: KeyboardEvent) {
      if (e.repeat) return
      if (e.code === p.hotkey) key('down')
      if (e.ctrlKey && e.shiftKey) {
        if (e.code === 'KeyM') key('mute')
        if (e.code === 'KeyD') key('deafen')
      }
    }
    function up(e: KeyboardEvent) {
      if (e.code === p.hotkey) key('up')
    }
    function blur() {
      key('up')
    }
    if (native) window.addEventListener('weavora-hotkey', hot)
    else {
      window.addEventListener('keydown', down)
      window.addEventListener('keyup', up)
      window.addEventListener('blur', blur)
    }
    return () => {
      window.removeEventListener('weavora-hotkey', hot)
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [inside, p, joinMuted, silenced])
  function toggleGame() {
    if (!native || !session || current.current !== session || !me || !inside) return
    if (game.current) {
      const previous = game.current
      game.current = null
      previous.close()
      setGameState(me.game ? 'disconnected' : undefined)
      session.room.flags({ game: false })
      return
    }
    setToast('')
    setGameState('connecting')
    try {
      const link = new GameLink(
        session.room,
        me.ip,
        (ok, error, reasonKey) => {
          if (current.current !== session || game.current !== link) return
          setGameState(ok ? undefined : { failure: reasonKey ?? '游戏联机已断开，请重试' })
          if (!ok) game.current = null
          session.room.flags({ game: ok })
          if (error) notice(error)
        },
        (stage) => {
          if (current.current === session && game.current === link) setGameState(stage)
        },
      )
      game.current = link
    } catch {
      setGameState({ failure: '游戏联机已断开，请重试' })
      notice(t('游戏联机已断开，请重试'))
    }
  }
  function editInvite(text: string) {
    if (text.trim() !== joinText.trim()) pwd('')
    setGuestFirst(false)
    setJoin(text)
  }
  function join(text: string) {
    if (text.length > 64000) return notice(t('邀请过长'))
    if (activeAccount.current !== client || (!client && !parseRoomInvite(text))) return
    if (opening.current || (current.current && !(current.current.lease && parseRoomInvite(text))))
      return notice(t('切换房间前请先离开当前房间。'))
    if (parseRoomInvite(text)) {
      setPendingClub(text.trim())
      pwd('')
      setJoin('')
      open(client ? 'joinClub' : 'login')
      return
    }
    editInvite(text)
    open('join')
  }
  function create() {
    if (!client || activeAccount.current !== client) return
    setName(t('{name}的房间', { name: p.name }))
    setMax(4)
    publish(false)
    open('create')
  }
  const roomView =
    inside && (!session.lease?.details.room.parentId || focusVoice) ? (
      <RoomView
        room={session.room}
        voice={session.voice}
        p={effective}
        patch={patch}
        notice={notice}
        lease={session.lease}
        social={session.lease ? social : undefined}
        openChat={showFriends}
        manage={
          session.lease
            ? () => manageClub(session.lease!.details.room.parentId ?? session.lease!.roomId)
            : undefined
        }
        invite={(mode) =>
          session.lease
            ? manageClub(session.lease.details.room.parentId ?? session.lease.roomId, true)
            : open(mode === 'number' ? 'numberInvite' : 'invite')
        }
        settings={setting}
        leave={() => open('leave')}
        game={toggleGame}
        back={session.lease?.details.room.parentId ? () => focusRoom(false) : undefined}
        gameDetails={() => open('game')}
        loading={loading}
        gameState={gameState}
        discovery={gameDiscovery}
      />
    ) : undefined
  return (
    <main className={p.theme + (first ? ' first' : '')}>
      <Title notice={notice} closeToTray={p.closeToTray}>
        <Language compact />
        <button title={t('组队指南')} aria-haspopup="dialog" onClick={() => open('guide')}>
          <CircleHelp size={17} />
        </button>
        {client && (quick || (inside && (focusVoice || !squad || !session.lease?.details.room.parentId))) && (
          <button className="header-action row" aria-label={t('好友')} onClick={() => showFriends()}>
            <UsersRound size={16} />
            {t('好友')}
            {!!social.unread && <b className="pill">{social.unread}</b>}
          </button>
        )}
        {!restoring && first && (
          <button title={t('设置')} onClick={() => setting(3)}>
            <Gear />
          </button>
        )}
        {!restoring && !first && (
          <>
            {!inside && (
              <>
                <button
                  className={online ? 'network row' : 'network row offline'}
                  title={t('网络设置')}
                  onClick={() => setting(2)}
                >
                  {online ? <Wifi size={16} /> : <WifiOff size={16} />}
                  {online ? t('已联网') : t('已离线')}
                </button>
                <i className="divider" />
                {quick && (
                  <button className="user" onClick={() => setting(0)}>
                    <Avatar user={p} size={28} />
                    <b>{p.name}</b>
                  </button>
                )}
              </>
            )}
            <button title={t('设置')} onClick={() => setting(0)}>
              <Gear />
            </button>
          </>
        )}
      </Title>
      {panel === 'guide' && <PlayerGuide playing={!!inside} close={close} />}
      {!client && panel === 'settings' && (
        <Modal title={t('设置')} close={close}>
          <div className="login-settings">
            <Language />
            <VersionTools
              center={loginTarget}
              signedIn={false}
              notice={notice}
              switchSite={switchLoginSite}
            />
          </div>
        </Modal>
      )}
      {restoring ? (
        <div className="club-loading">
          <LoaderCircle className="spin" />
          {t('正在打开大厅…')}
          <button
            className="link"
            onClick={() => {
              restoringLogin.current?.abort()
              restore(false)
            }}
          >
            {t('暂时跳过')}
          </button>
        </div>
      ) : first ? (
        <div className="onboard">
          <div className="cover">
            <div>
              <span>WEAVORA　/　LITE</span>
              <h1>
                {t('声入其境，')}
                <br />
                {t('一起开黑。')}
              </h1>
            </div>
          </div>
          <div className="auth-pane">
            {panel !== 'login' && (
              <div className="auth-content">
                {incoming && (
                  <div className="auth-invite-note row">
                    <span className="grow" role="status">
                      {t('登录后继续加入房间')}
                    </span>
                    <button type="button" className="link" onClick={() => setIncoming('')}>
                      {t('取消')}
                    </button>
                  </div>
                )}
                <Login
                  embedded
                  key={loginTarget}
                  center={loginTarget}
                  accept={accept}
                  close={close}
                  notice={notice}
                  onEditing={setEditingLogin}
                />
                {!editingLogin && !incoming && (
                  <details className="auth-paste">
                    <summary>{t('粘贴房间邀请')}</summary>
                    <form
                      className="paste row"
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (parseRoomInvite(joinText)) return join(joinText)
                        if (isPartyInvite(joinText)) {
                          setIncoming(joinText.trim())
                          setJoin('')
                        } else notice(t('邀请链接无效，请让房主重新发送'))
                      }}
                    >
                      <input
                        aria-label={t('房间号或邀请')}
                        placeholder={t('粘贴完整邀请')}
                        autoComplete="off"
                        value={playerInvite(joinText, p.lanMode)}
                        onChange={(e) => setJoin(e.target.value)}
                        maxLength={64000}
                      />
                      <button className="link" disabled={!joinText.trim()}>
                        {t('加入')} <ArrowRight />
                      </button>
                    </form>
                  </details>
                )}
              </div>
            )}
          </div>
        </div>
      ) : inside && !session.lease?.details.room.parentId ? (
        roomView
      ) : client && !quick ? (
        <ClubLobby
          {...{ client, avatar, revision, squad, browse, social, notice }}
          roomView={roomView}
          enter={browse}
          start={(parent, spec, id, replacement) => {
            if (activeAccount.current !== client || quitting.current || opening.current) {
              void replacement?.lease.close()
              return
            }
            if (replacement) {
              if (current.current?.lease?.roomId !== replacement.from) return void replacement.lease.close()
              void leave()
            }
            void enter(parent, spec, id, replacement?.lease)
          }}
          chat={showFriends}
          voice={
            session?.lease?.details.room.kind === 'voice'
              ? {
                  stopShare:
                    s?.screen?.local || s?.screen?.picking ? () => session.room.screens.stop() : undefined,
                  room: session.lease.details.room,
                  engine: session.room,
                  muted: effective.muted,
                  silenced,
                  toggle: () => patch({ muted: !effective.muted }),
                  focus: () => focusRoom(true),
                  leave: () => open('leave'),
                  game: toggleGame,
                  gameDetails: () => open('game'),
                  loading,
                  gameState,
                  warning: session.lease.warning || s?.signalError || '',
                }
              : undefined
          }
          unread={social.unread}
          friendsOnline={social.friends.filter((f) => f.online).length}
          create={() => open('newClub')}
          join={() => {
            setPendingClub('')
            open('joinClub')
          }}
          invite={(r) => manageClub(r.id, true)}
          manage={(r) => manageClub(r.id)}
          friends={() => showFriends()}
          account={() => open('account')}
          audio={() => setting(1)}
          quick={() => {
            if (current.current) return notice(t('切换房间前请先离开当前房间。'))
            setQuick(true)
            setJoin('')
          }}
        />
      ) : (
        <div className="home">
          {client && quick && (
            <button
              className="link back-rooms"
              onClick={() => {
                setQuick(false)
                setJoin('')
              }}
            >
              <ArrowLeft size={16} />
              {t('返回我的房间')}
            </button>
          )}
          <div className="hero">
            <span className="eyebrow row">
              <Compass size={16} /> {t('房间大厅')}
            </span>
            <h1>{t('和队友一起开黑')}</h1>
            <div className="row">
              <button className="btn primary large" onClick={create}>
                <Plus />
                {t('创建房间')}
              </button>
              <button className="btn glass large" onClick={() => join(joinText)}>
                <LogIn />
                {t('加入房间')}
              </button>
            </div>
          </div>
          <form
            className="paste row"
            onSubmit={(e) => {
              e.preventDefault()
              join(joinText)
            }}
          >
            <Ticket size={20} />
            <input
              aria-label={p.lanMode ? t('完整邀请') : t('房间号或邀请')}
              value={playerInvite(joinText, p.lanMode)}
              onChange={(e) => setJoin(e.target.value)}
              placeholder={p.lanMode ? t('粘贴完整邀请') : t('输入九位房间号或粘贴完整邀请')}
              maxLength={64000}
            />
            <button
              type="button"
              className="link scan"
              title={t('扫描邀请')}
              aria-label={t('扫描邀请')}
              onClick={() => open('scan')}
            >
              <ScanLine size={18} />
              <span>{t('扫码')}</span>
            </button>
            <i className="divider" />
            <button className="link">
              {t('加入')} <ArrowRight />
            </button>
          </form>
          {!p.lanMode ? (
            <InternetPanel stun={p.stun} sound={() => setting(1)} settings={() => setting(2)} />
          ) : (
            <section className="lan">
              <div className="row">
                <Cable />
                <h3>{t('附近的房间')}</h3>
                <div className="grow" />
                <button className="link" onClick={() => patch({ lanMode: false, stun: defaultStun })}>
                  {t('切回在线联机')}
                </button>
                {discovery ? (
                  <button
                    className="icon"
                    title={t('刷新')}
                    onClick={async () => {
                      await refresh()
                      notice(t('已刷新附近的房间'))
                    }}
                  >
                    <RefreshCw size={16} />
                  </button>
                ) : (
                  <button className="link" onClick={() => setting(2)}>
                    {t('网络设置')}
                    <ChevronRight size={15} />
                  </button>
                )}
              </div>
              {lan.rooms?.length ? (
                <div className="list">
                  {lan.rooms.map((r) => (
                    <button className="row" key={r.address} onClick={() => join(r.address + '#' + r.invite)}>
                      <Gamepad2 />
                      <b>{r.name}</b>
                      <div className="grow" />
                      {t('加入')}
                      <ChevronRight />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="empty">
                  <span>
                    <Radar size={27} />
                  </span>
                  <div>
                    <strong>
                      {t(lan.warning) ||
                        (!native
                          ? t('请使用 Windows 客户端查找附近的房间')
                          : !discovery
                            ? t('已关闭附近房间搜索')
                            : t('暂未发现附近的房间'))}
                    </strong>
                    <p>
                      {discovery
                        ? t('同一网络内公开的房间会显示在这里')
                        : t('你可以粘贴邀请信息直接加入房间')}
                    </p>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {panel === 'login' && !client && (
        <Login
          key={pendingClub || loginTarget}
          center={loginTarget}
          invitedCenter={parseRoomInvite(pendingClub)?.center}
          close={() => {
            setPendingClub('')
            close()
          }}
          notice={notice}
          accept={accept}
        />
      )}
      {client && panel === 'account' && (
        <ManageAccount
          client={client}
          avatar={p.avatar}
          notice={notice}
          close={close}
          logOut={logOut}
          updated={() => redraw((n) => n + 1)}
        />
      )}
      {client && panel === 'friends' && (
        <FriendsPanel
          {...{ client, social, notice, close, join }}
          initialId={contact}
          call={
            inside && session.lease?.details.room.kind === 'voice'
              ? {
                  room: session.room,
                  show: () => {
                    close()
                    focusRoom(true)
                  },
                }
              : undefined
          }
        />
      )}
      {client && panel === 'newClub' && (
        <NewRoom {...{ client, notice, close }} enter={browse} refresh={refreshRooms} />
      )}
      {client && panel === 'joinClub' && (
        <JoinClub
          {...{ client, notice }}
          enter={browse}
          close={() => {
            setPendingClub('')
            close()
          }}
          initial={pendingClub}
          refresh={refreshRooms}
          quick={(text) => {
            setPendingClub('')
            join(text)
          }}
        />
      )}
      {client && panel === 'manageClub' && (
        <RoomManager
          {...{ client, notice, close }}
          sendInvite={(id, text) => social.feed.send(id, text)}
          voiceHost={
            session?.lease?.details.room.parentId === manage.roomId ? session.lease.claim.hostId : undefined
          }
          roomId={manage.roomId}
          tab={manage.invite ? 'invite' : 'members'}
          refresh={refreshRooms}
          social={social}
          openChat={showFriends}
          onUpdate={() => {
            void session?.lease?.refresh()
          }}
          finished={() => {
            if (session?.lease?.details.room.parentId === manage.roomId) void leave()
            if (squad?.id === manage.roomId) browse()
          }}
        />
      )}
      {client && panel === 'openingClub' && (
        <Modal title={t('正在进入房间')} close={() => void leave()}>
          <p className="row">
            <LoaderCircle className="spin" />
            {t('正在连接队友，请稍候…')}
          </p>
          <button className="btn full" onClick={() => void leave()}>
            {t('取消')}
          </button>
        </Modal>
      )}
      {client && (panel === 'settings' || panel === 'inviteNetwork') && (
        <Preferences
          client={client}
          settings={effective}
          allowLan={quick}
          patch={patch}
          notice={notice}
          close={panel === 'inviteNetwork' ? () => open('manualInvite') : close}
          initial={panel === 'inviteNetwork' ? 2 : page}
          diagnostics={[...(session ? [session.room] : []), ...(failedReport ? [failedReport] : [])]}
          switchSite={session || opening.current ? undefined : switchLoginSite}
          voice={session?.voice}
          ip={me?.game ? me.ip : ''}
        />
      )}
      {client && panel === 'scan' && <Scan close={close} done={join} notice={notice} />}
      {client && (panel === 'create' || panel === 'join') && (
        <Modal title={panel === 'create' ? t('创建房间') : t('加入房间')} close={close}>
          <form
            className={panel === 'join' ? 'join-form' : 'create-form'}
            onSubmit={(e) => {
              e.preventDefault()
              begin(panel === 'create')
            }}
          >
            {panel === 'create' ? (
              <>
                <div className="create-fields">
                  <label className="field">
                    {t('房间名称')}
                    <input
                      autoFocus
                      required
                      value={name}
                      maxLength={48}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    {t('人数上限')}
                    <select value={max} onChange={(e) => setMax(+e.target.value)}>
                      {Array.from({ length: 11 }, (_, i) => (
                        <option key={i} value={i + 2}>
                          {t('{n} 人', { n: i + 2 })}
                          {i === 2 ? t('（推荐）') : i > 2 ? t(' · 实验性') : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {discovery && lan.local && (
                  <Toggle label={t('让同一网络的玩家看到房间')} value={broadcast} onChange={publish} />
                )}
                {broadcast && (
                  <small>{t('连上这个网络的人都能看到房间名和邀请。只想让朋友进来？请设置房间密码。')}</small>
                )}
              </>
            ) : (
              <>
                <div className="row join-title">
                  <label htmlFor="join-info">{p.lanMode ? t('邀请信息') : t('房间号或邀请')}</label>
                  <button type="button" className="link" onClick={() => open('scan')}>
                    <ScanLine size={16} />
                    {t('扫描邀请')}
                  </button>
                </div>
                <textarea
                  id="join-info"
                  rows={2}
                  autoFocus
                  required
                  placeholder={p.lanMode ? t('粘贴房主发来的邀请') : t('九位房间号或房主发来的邀请')}
                  maxLength={64000}
                  value={playerInvite(joinText, p.lanMode)}
                  onChange={(e) => {
                    const text = e.target.value
                    // A squad invite has its own preview and one explicit confirmation.
                    if (parseRoomInvite(text)) join(text)
                    else editInvite(text)
                  }}
                />
                {number ? (
                  <div className="invite-origin">
                    {p.lanMode ? (
                      <small className="diagnostic-error">
                        {t('请在大厅切回在线联机，再用房间号加入。')}
                      </small>
                    ) : p.center ? (
                      <>
                        <small>{t('申请后，请和房主核对六位校验码。')}</small>
                        {p.center.startsWith('ws:') && !selectedTestSite(p.center) && (
                          <small className="diagnostic-error">
                            {t('连接未加密，邀请信息可能被窃取或篡改。')}
                          </small>
                        )}
                      </>
                    ) : (
                      <small className="diagnostic-error">{t('暂时无法连接，请检查网络后重试。')}</small>
                    )}
                  </div>
                ) : partialNumber ? (
                  <small aria-live="polite">
                    {t('还差 {n} 位数字', { n: 9 - numberDigits(joinText).length })}
                  </small>
                ) : typeof target === 'string' ? (
                  <p className="diagnostic-error">{target}</p>
                ) : (
                  target && (
                    <>
                      {otherCenter ? (
                        <div className="invite-origin">
                          <small className="diagnostic-error">
                            {t('这份邀请来自其他服务器。请和队友使用同一服务器后再试。')}
                          </small>
                        </div>
                      ) : (
                        !p.lanMode &&
                        target.url.startsWith('ws:') &&
                        !selectedTestSite(target.url) && (
                          <div className="invite-origin">
                            <small className="diagnostic-error">
                              {t('连接未加密，邀请信息可能被窃取或篡改。')}
                            </small>
                          </div>
                        )
                      )}
                      <AddressHint value={target.url} />
                    </>
                  )
                )}

                {manualWAN && (
                  <>
                    <Toggle label={t('由我发起连接')} value={guestFirst} onChange={setGuestFirst} />
                    <small>{t('只有你建房时才能连上？试试这个选项。房主需要再发一次确认码。')}</small>
                  </>
                )}
              </>
            )}
            <label className="field">
              {t('房间密码（可选）')}
              <input
                type="password"
                autoComplete="off"
                placeholder={panel === 'create' ? t('留空则无需密码') : t('有密码时填写')}
                value={password}
                onChange={(e) => pwd(e.target.value)}
                maxLength={128}
              />
            </label>
            {panel === 'create' && server.startsWith('ws:') && !selectedTestSite(server) && (
              <p className="diagnostic-error">
                {t('邀请服务连接未加密，邀请信息可能被窃取或篡改。')}
                {publicSignals && t('请核对校验码。')}
              </p>
            )}
            {p.lanMode ? (
              <small>{t('仅限同一网络。要邀请异地队友，请在大厅切回在线联机。')}</small>
            ) : (
              !p.stun && (
                <p className="diagnostic-error">
                  {t('联机辅助已关闭，可能连不上异地队友。')}{' '}
                  <button type="button" className="link" onClick={() => patch({ stun: defaultStun })}>
                    {t('开启联机辅助')}
                  </button>
                </p>
              )
            )}
            <div className="room-privacy">
              {(panel === 'create' || (!!joinText.trim() && !invalidInvite)) &&
                ((panel === 'join' && muteOnJoin) || p.muted ? (
                  <div className="row hint">
                    <ShieldCheck size={16} />
                    {t('进房时麦克风和游戏联机均关闭。')}
                  </div>
                ) : (
                  <div className="row hint mic-notice">
                    <Mic size={16} />
                    {p.ptt ? t('进房后按住快捷键即可说话。') : t('进房后会自动开麦。')}
                  </div>
                ))}
              <div className="row hint">
                <ShieldAlert size={16} />
                {t('只和信任的人组队，队友可能看到你的网络地址。')}
              </div>
              <div className="row hint">
                <Waypoints size={16} />
                {t('队友互相连不上时，你的电脑可能会用一部分网速帮忙连接。')}
              </div>
              {!p.lanMode && (p.stun || (panel === 'create' && server) || (panel === 'join' && !manual)) && (
                <details>
                  <summary>{t('连接与隐私')}</summary>
                  {(panel === 'create' || !manual) && (
                    <p>{t('使用房间号或链接时，织界会联系对应的邀请服务，帮助你找到房主。')}</p>
                  )}
                  {p.stun && (
                    <p>
                      {p.stun === defaultStun
                        ? t('默认使用小米、芒果 TV 和哔哩哔哩提供的联机辅助')
                        : t('已启用自选的联机辅助服务')}
                      {t('。服务方能看到你的网络地址，可在网络设置中关闭此功能。')}
                    </p>
                  )}
                </details>
              )}
            </div>
            <button
              className="primary btn full large"
              disabled={panel === 'create' ? !name.trim() : !joinText.trim() || invalidInvite}
            >
              {panel === 'create' ? t('创建并进入') : t('确认加入')}
              <ArrowRight />
            </button>
          </form>
        </Modal>
      )}
      {client && panel === 'number' && number && (
        <NumberJoin
          signalTicket={(url) => signalTicket(client, url)}
          center={client.center}
          number={number}
          close={close}
          retry={() => {
            pwd('')
            open('join')
          }}
          join={(invite) => begin(false, invite)}
        />
      )}
      {session && s && (s.phase === 'joining' || s.phase === 'waiting') && (
        <Waiting
          room={session.room}
          s={s}
          allowLocal={p.lanMode}
          close={() => void leave()}
          notice={notice}
          manual={() => {
            leave()
            join('')
          }}
        />
      )}
      {problem && !panel && (
        <ConnectionProblem
          issue={problem}
          host={!!inside}
          close={() => setProblem(undefined)}
          settings={() => {
            setProblem(undefined)
            setting(2)
          }}
          retry={() => {
            setProblem(undefined)
            if (inside) open('invite')
            else join('')
          }}
        />
      )}
      {inviting && hosting && session && !session.lease && (
        <Invite
          room={session.room}
          lan={s.manualOnly ? emptyLAN : lan}
          initialTab={panel === 'manualInvite' ? 'manual' : panel === 'numberInvite' ? 'auto' : undefined}
          server={s.manualOnly ? '' : s.signalUrl || server}
          publicSignals={s.publicSignals ?? publicSignals}
          allowLocal={p.lanMode}
          broadcast={session.broadcast}
          enableStun={() => patch({ stun: defaultStun })}
          networkSettings={() => open('inviteNetwork')}
          notice={notice}
          close={close}
        />
      )}
      {inside && hosting && !session.lease && s.requests?.[0] && (!panel || inviting) && (
        <NumberApproval
          key={s.requests[0].id}
          request={s.requests[0]}
          full={!session.room.canInvite}
          reply={(allow) => session.room.decide(s.requests![0].id, allow)}
        />
      )}
      {panel === 'leave' && s && (
        <Modal title={t('离开房间？')} close={close}>
          {session?.lease ? (
            <p>{me?.game || loading ? t('语音和游戏联机将同时断开。') : t('离开后仍在小队里。')}</p>
          ) : (
            hosting && (
              <p>
                {s.members.length === 1
                  ? t('你是最后一位成员，离开后房间会关闭。')
                  : s.members.some((member) => member.id !== s.me && member.status === 'connected')
                    ? t('在线队友会自动接任房主。想回来时，请向新房主索取邀请。')
                    : t('当前没有在线队友可以接任房主。')}
              </p>
            )
          )}
          {!session?.lease && <p>{t('你的语音和游戏联机会断开，本机的聊天记录会清除。')}</p>}
          {session && <CallFileWarning room={session.room} notice={notice} />}
          <div className="row actions">
            <button className="btn" onClick={close}>
              {t('取消')}
            </button>
            <button className="btn danger" onClick={() => void leave()}>
              {fileRisk(session?.room).atRisk ? t('放弃文件并离开') : t('确认离开')}
            </button>
          </div>
        </Modal>
      )}
      {client && panel === 'game' && (
        <Modal title={t('联机详情')} close={close}>
          <p>
            {native
              ? t('双方开启联机后，一人在游戏里建房，其他人从局域网列表加入。')
              : t('请在 Windows 电脑版中开启游戏联机。')}
          </p>
          <GameHelp />
          {session && (
            <GameAddresses
              room={session.room}
              notice={notice}
              gameState={gameState}
              loading={loading}
              discovery={gameDiscovery}
            />
          )}
          {native && (
            <>
              <p>
                {t(
                  '开启后，已开启联机的队友可能访问你电脑上开放的游戏和其他网络服务。请只和信任的人联机，并保持防火墙开启。',
                )}
              </p>
              <p>{t('需要 Windows 管理员授权，离开房间后自动关闭联机。')}</p>
              <details className="game-details">
                <summary>{t('联机时会用到哪些信息？')}</summary>
                <p>
                  {t(
                    '织界分配临时游戏地址。支持直接连接的游戏可填写开服队友的游戏地址。只有同房队友能发起联机测试。',
                  )}
                </p>
                <p>
                  {t(
                    '只有在联机时，织界才会检查这台电脑上哪些游戏正在搜房。不会把程序名称、位置或编号发给队友。',
                  )}
                </p>
              </details>
            </>
          )}
        </Modal>
      )}
      {toast && <Toast text={toast} />}
    </main>
  )
}
function Toast({ text }: { text: string }) {
  const [target, set] = useState<Element>(document.body)
  useEffect(() => {
    const track = () => set(document.querySelector('dialog[open]') || document.body)
    track()
    const observer = new MutationObserver(track)
    observer.observe(document.body, { subtree: true, childList: true })
    return () => observer.disconnect()
  }, [])
  return createPortal(
    <div role="status" className="toast">
      {text}
    </div>,
    target,
  )
}
createRoot(document.getElementById('root')!).render(<App />)
