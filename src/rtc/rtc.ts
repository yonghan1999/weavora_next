import { UplinkBudget } from '../network/uplinkBudget'
import { setVoiceSilenced, watchVoice } from '../media/voiceHealth'
import { gameHeader, GameDelivery } from '../game/gameDelivery'
import { PathSwitch } from '../network/pathSwitch'
import { firstCheckTiming, JoinRace, ProbeBudget, secondDelay } from '../network/joinRace'
import { ConnectionTrace } from '../network/connectionTrace'
import { filePressure } from '../files/filePressure'
import rtcText from '../locales/rtc'
import { t } from '../i18n'
import type { ConnectionIssue, Flags, Member, Network, Profile, RoomEngine, RoomState } from '../contract'
import {
  codeFor,
  nonce,
  sign,
  turnIntent,
  verifyTurnIntent,
  verify,
  type Description,
  type Verified,
} from './rtcIdentity'
import { CandidateUpdates, receiveIce } from './rtcCandidates'
import { parseSignalInvite } from '../invites/inviteLink'
import { Link } from './rtcLink'
import { PeerLinks } from './peerLinks'
import { voiceLimit, type VoiceQuality } from '../media/voiceQuality'
import { PeerRelay } from '../relay/peerRelay'
import { FileTransfers } from '../files/fileTransfers'
import { ScreenShare } from '../media/screenShare'
import { HostTransfer } from '../rooms/hostTransfer'
import { claimGuestSeat, type GuestSeat } from '../rooms/guestSeat'
import { CoordinatorSurvey, continuation, type Assignment, type BoundDevice } from './rtcCoordinator'
import { explainFailure, relayFailure } from './rtcFailure'
import {
  awaitingMapping,
  candidateSummary,
  internetEndpoint,
  internetSDP,
  publicIP,
  rankedServers,
  refreshStun,
} from '../network/stun'
import { endpoint, requestMeshTurn, Signal } from './rtcSignal'
import { guestRelayServers, relayServers, temporaryRelayServers, type RelayMiss } from './rtcTurn'
import { chatImage, validImage } from '../chat/chatImage'
import {
  chooseNode,
  isIpTestCenter,
  numberCenter,
  OFFICIAL,
  permittedNode,
  permittedRoomNode,
} from '../network/directory'
import { publishNumber } from '../invites/roomNumber'
export { deviceId } from './rtcIdentity'

const roomNotice = (key: keyof typeof rtcText, values?: Record<string, string>) => ({ key, values })
type Route = 'code' | 'lanCode'
type Invitation = { url: string; code: string; meshTurn?: boolean }
function retryProof({ from, key, call, round, expires }: Verified) {
  return { from, key, call, round, expires }
}
type HostAttempt = {
  preparing?: boolean
  credentials?: Promise<RTCIceServer[]>
  link?: Link
  proof?: ReturnType<typeof retryProof>
  deadline: number
  paths: Set<Link>
}
const defaultFlags = { muted: true, deaf: false, game: false }
const failed = () => t('没能和队友连上。请双方使用同一版本，再重新邀请。')
const manualWaitMs = 90_000
// Start the overall budget once the host's first signed offer arrives.
// Candidate gathering and WebSocket reconnects share the same budget.
const signalWaitMs = 35_000
const punchBudgetMs = 60_000
const admissionMs = 15_000
const reconnectGraceMs = signalWaitMs + punchBudgetMs + admissionMs
const iceAttemptMs = 12_000
const lateDirectGraceMs = 4500
const handshakeGraceMs = 2500
const noRoute = () => t('没能找到可用的连接方式。请确认双方能上网，或换个网络再试。')
function profile(input: Profile): Profile {
  const name = typeof input?.name === 'string' && input.name.trim()
  if (!name || name.length > 32 || /[\r\n\u202a-\u202e\u2066-\u2069]/.test(name)) throw Error(t('昵称无效'))
  const avatar = input.avatar
  if (
    typeof avatar !== 'string' ||
    avatar.length > 32000 ||
    (avatar && !/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(avatar))
  )
    throw Error(t('请使用较小的本地图片作为头像'))
  return { name, avatar }
}
function flags(input: Flags) {
  return { muted: input.muted === true, deaf: input.deaf === true, game: input.game === true }
}
function subnet(ip: string) {
  return ip.slice(0, ip.lastIndexOf('.') + 1)
}
function randomPrefix() {
  const bytes = crypto.getRandomValues(new Uint8Array(2))
  return '10.' + bytes[0] + '.' + bytes[1] + '.'
}
function initial(): RoomState {
  return {
    phase: 'idle',
    name: '',
    max: 0,
    locked: false,
    me: nonce(),
    host: '',
    members: [],
    messages: [],
    code: '',
    link: false,
    lanCode: '',
    invite: '',
    answer: '',
    expires: 0,
    progress: '',
    error: '',
  }
}
function reason(error: unknown) {
  return error instanceof Error &&
    (/[\u4e00-\u9fff]/.test(error.message) || Object.values(rtcText).includes(error.message))
    ? error.message
    : failed()
}

export class Room implements RoomEngine {
  state = initial()
  private readonly trace = new ConnectionTrace()
  private readonly budget: UplinkBudget
  private budgetTimer?: number
  private sampledAt = 0
  private gameBytes = 0
  private gameGeneration = 0
  private voiceWatch = new Map<string, () => void>()
  private lastVoiceSample = new WeakMap<Link, number>()
  private sampling = new WeakMap<Link, { voiceOnly: boolean; pending: Promise<void> }>()
  private voiceNext = new WeakMap<Link, number>()
  private voiceWarm = new WeakMap<Link, number>()
  private voiceEvidence = new WeakMap<Link, number>()
  private monitorVoice(now: number) {
    const due: { link: Link; next: number; interval: number }[] = []
    for (const link of this.links.values()) {
      const next = this.voiceNext.get(link) ?? 0
      if (!link.active || link.closed || now < next || this.sampling.has(link)) continue
      const peer = this.member(link.peer)
      if (
        !peer ||
        peer.muted ||
        peer.silenced ||
        this.me.deaf ||
        this.tracks.get(link.peer) !== link.remoteTrack
      )
        continue
      const warming = now < (this.voiceWarm.get(link) ?? 0)
      if (
        !warming &&
        (link.voiceHealth.level === 1 || now - (this.voiceEvidence.get(link) ?? -Infinity) > 6000)
      )
        continue
      due.push({ link, next, interval: warming || link.voiceHealth.level > 2 ? 250 : 500 })
    }
    // A room-wide burst must not trigger a full getStats sweep every 250 ms.
    // Oldest deadlines win so later peers cannot starve behind a noisy link.
    due.sort((a, b) => a.next - b.next)
    for (const { link, interval } of due.slice(0, 2)) {
      this.voiceNext.set(link, now + interval)
      void this.sampleLink(link, true)
    }
  }
  private scheduleBudget() {
    const now = performance.now()
    let voiceLevel = 1,
      gamePressure = 0,
      voicePeers = 0
    for (const link of this.links.values()) {
      if (!link.active || link.closed) continue
      const peer = this.member(link.peer)
      if (
        peer &&
        !peer.muted &&
        !peer.silenced &&
        !this.me.deaf &&
        this.tracks.get(link.peer) === link.remoteTrack &&
        now - (this.voiceEvidence.get(link) ?? -Infinity) < 6000
      )
        voiceLevel = Math.max(voiceLevel, link.voiceHealth.level)
      if (!this.me.muted && !peer?.deaf) voicePeers++
      gamePressure = Math.max(
        gamePressure,
        (100 * link.game.bufferedAmount) / (20 * 1024),
        100 * link.relayQueue,
      )
    }
    const last = this.budget.shadow.level
    const action = this.budget.update(now, {
      members: this.state.members,
      links: this.links.values(),
      voiceLevel,
      voicePeers,
      voiceLimitBps: voiceLimit(this.options.voiceQuality, voicePeers),
      gamePressure,
      gameBps: (8000 * this.gameBytes) / Math.max(250, now - this.sampledAt),
      relayBps: this.relay.forwardingBps,
      screen: this.screens.demand(),
      limitBps: this.options.uplinkLimitBps,
    })
    this.gameBytes = 0
    this.sampledAt = now
    if (last !== this.budget.shadow.level)
      this.trace.record('budget.level', undefined, {
        level: this.budget.shadow.level,
        count: this.budget.shadow.deficitBps,
      })
    this.screens.setLimit(action.screenBps)
    this.relay.setBudget(action.allowHelpers, action.voiceBps)
    if (last !== this.budget.shadow.level || this.options.uplinkLimitBps) this.updateVoiceLimits()
  }
  private gameDelivery = new GameDelivery(
    (id, event) => this.trace.count(id, event),
    (id, packet) => {
      if (!this.firstGame.has(id)) {
        this.firstGame.add(id)
        this.trace.member('game.first', id)
      }
      this.onGame(id, packet)
    },
  )
  private firstGame = new Set<string>()
  bridgeCount(
    id: string,
    event: 'bridgeSent' | 'bridgeRejected' | 'bridgeRead' | 'injectOK' | 'injectRejected',
    count = 1,
  ) {
    if (this.member(id)) this.trace.count(id, event, count)
  }
  private failureReport?: { until: number; json: string }
  diagnosticReport() {
    if (!this.done) return this.trace.report()
    if (this.failureReport && performance.now() < this.failureReport.until) return this.failureReport.json
    this.failureReport = undefined
    return ''
  }
  private room = nonce()
  private password = ''
  private seatClaim?: Promise<GuestSeat | undefined>
  private seat?: GuestSeat
  private departure?: Promise<void>
  private confirmDeparture?: (link: Link) => void
  private returning = new WeakMap<Link, string>()
  private manual?: Link // host's outstanding invitation or confirmation
  private request?: Link // guest's outstanding offer
  private readonly connections = new PeerLinks()
  private readonly pending = this.connections.pending
  private readonly links = this.connections.current
  // Anonymous STUN pools never carry user data or receive remote SDP.
  private readonly pooled = new Map<Link, string | undefined>()
  private discovery = new AbortController()
  private meshPool = new Set<Link>()
  private secondPort = new Map<Link, Link>()
  private races = new WeakMap<Link, Set<Link>>()
  private settled = new WeakSet<Set<Link>>()
  private authenticating = new WeakSet<Link>()
  private tracks = new Map<string, MediaStreamTrack>()
  private upgrades = new Map<string, Link>()
  private emptyProbeOffers = new WeakSet<Link>()
  private retiring = new WeakMap<Link, Link>()
  private probes = new ProbeBudget()
  private meshBackoff = new ProbeBudget()
  private offline = false
  private helperUpgrades = new Map<
    string,
    { link: Link; transaction: PathSwitch; epoch: number; timer: number }
  >()
  private switches = new Map<
    string,
    {
      prior: Link
      next: Link
      transaction: PathSwitch
      timer: number
      epoch: number
      draining: boolean
      gameReady?: boolean
    }
  >()
  private nextUpgrade = new Map<string, number>()
  private nextTurn = new Map<string, number>()
  private meshGrants = new Map<string, AbortController>()
  private meshApprovals = new WeakMap<Link, WeakMap<Link, number>>()
  private directMisses = new Set<string>()
  private selected = new WeakMap<Link, string>()
  private traffic = new WeakSet<Link>()
  private readonly network = (navigator as Navigator & { connection?: EventTarget }).connection
  private keys = new Map<string, string>()
  private admissions = new Map<string, string>()
  private verifying = new Map<string, symbol>()
  private centerMuted = new Set<string>()
  private coordinatorMuted = new Set<string>()
  private banned = new Set<string>()
  private signals = new Map<Route, Signal>()
  private published?: ReturnType<typeof publishNumber>
  private numberRetry?: number
  private node?: string
  private source = new WeakMap<Link, Route>()
  private route?: Invitation
  private guest?: Signal
  private me: Profile & Flags
  private statsTimer?: number
  private joinTimer?: number
  private renewTimer?: number
  private lost = new Map<string, number>()
  private generation = 0
  private meshEpoch = 0
  private rosterDeadline = 0
  // A missing host is not a vacancy to be claimed. Keep its identity and
  // address pinned privately while the existing players stay in the room.
  private offlineHost?: Member
  private departed = new Set<string>()
  private unreachableSince = new Map<string, number>()
  private relay: PeerRelay
  readonly files = new FileTransfers(
    (transfers) => this.update({ transfers }),
    (id) => {
      const m = this.member(id)
      return filePressure(
        this.me.game ||
          !this.me.muted ||
          !!this.state.screen?.local ||
          !!this.state.screen?.watching ||
          !!this.state.relayPairs ||
          !!m?.game ||
          m?.muted === false,
        m?.ping,
        this.state.members,
        this.links.values(),
        this.budget.current,
      )
    },
    () => ({
      room: this.room,
      me: this.state.me,
      epoch: this.meshEpoch,
      spare: this.budget.current.allowHelpers,
      direct: (id) => {
        const link = this.links.get(id)
        return this.canShare(id) && !!link && !link.turn && link.selected?.relay === 0
      },
    }),
    (id) => {
      const member = this.member(id)
      if (member?.accountId)
        return { accountId: member.accountId, playerId: member.playerId, name: member.name }
    },
  )
  readonly screens = new ScreenShare(
    (screen) => this.update({ screen }),
    (track) => this.onAudio('screen-share', track),
  )
  private sharingLinks = new Set<Link>()
  private shareRequests = new Map<string, Promise<void>>()
  private shareDenied = new Set<string>()
  private turnPurpose = new WeakMap<Link, Verified['turnPurpose']>()
  private idleTurnSince = new WeakMap<Link, number>()
  private transfer?: HostTransfer
  private succession?: CoordinatorSurvey
  private survey?: { token: string; until: number }
  private waitingForHost?: number
  private readonly configuredSignals: ReadonlySet<string>

  constructor(
    user: Profile,
    private options: Network,
    private changed: () => void,
    private onAudio: (id: string, track: MediaStreamTrack | null) => void,
    private onGame: (id: string, packet: Uint8Array) => void,
  ) {
    // A host handoff or an invitation can change options.server later.
    // Only the local configuration can establish trust in a relay provider.
    this.budget = new UplinkBudget(options.uplinkMode ?? 'active')
    this.configuredSignals = new Set([options.center ?? OFFICIAL, options.server])
    // A test lease pins the exact IP and port. Never consult a public
    // directory or inherit another signal node from guest preferences.
    const pinned = options.admission?.ipTestCenter
    if (pinned !== undefined) {
      if (!isIpTestCenter(pinned)) throw Error(t('邀请服务地址无法用于在线联机，请在网络设置中重新选择'))
      this.options = {
        ...options,
        server: pinned,
        center: pinned,
        directory: undefined,
        allowLocal: false,
        lan: '',
      }
    }
    this.me = { ...profile(user), ...defaultFlags }
    this.relay = new PeerRelay({
      state: () => this.state,
      room: () => this.room,
      user: () => this.me,
      key: (id) => this.keys.get(id),
      link: (id) => this.links.get(id),
      track: options.track,
      audio: (id, track) => this.listen(id, track),
      voiceFallback: (id) => this.relayChanged(id, false),
      relayReady: (id) => this.relayChanged(id, true),
      relayEnded: (id) => this.relayChanged(id, false),
      epoch: () => this.meshEpoch,
      validateGame: (id, path) =>
        this.gameDelivery.validate(id, path, (data) => this.relay.game(id, data, path)),
      game: (id, frame, path, allowed) => {
        if (!this.gameAllowed(id)) return
        this.trace.count(id, 'helperReceived')
        this.gameDelivery.receive(id, path, frame, (data) => this.relay.game(id, data, path), allowed)
      },
      count: (id, event) => this.trace.count(id, event),
      control: (id, packet) => this.peerMessage(id, packet),
      edit: (id, changes) => this.edit(id, changes),
      pairs: (relayPairs) => this.update({ relayPairs }),
      error: (error) => this.update({ error }),
    })
  }

  private get owner() {
    return this.offlineHost?.id ?? this.state.host
  }
  private permittedEntry(url: string) {
    return permittedRoomNode(this.options.center, url, this.options.admission?.ipTestCenter !== undefined)
  }
  private get guestTurn() {
    return !this.options.allowLocal && !this.options.admission && !this.options.turn
  }
  private async joinServers(signal: Signal, id: string, missed?: (reason: RelayMiss) => void, link?: Link) {
    this.trace.record('turn.request', link)
    const servers = this.guestTurn
      ? await guestRelayServers(signal, id, this.configuredSignals, (reason) => {
          if (reason !== 'credentials')
            this.trace.record(reason === 'endpoint' ? 'turn.endpoint' : 'turn.filtered', link)
          missed?.(reason)
        })
      : await relayServers(this.options.turn, undefined, (reason) => this.trace.record(reason, link))
    this.trace.record(servers.length ? 'turn.authorized' : 'turn.empty', link, { count: servers.length })
    return servers
  }
  private get meshTurnEnabled() {
    return !!this.options.turn || !!(this.guestTurn && this.route?.meshTurn && this.route.code)
  }
  private approveMeshTurn(from: Link, target: unknown, challenge: unknown) {
    const signal = this.signals.get('code')
    if (
      !this.hosting ||
      !this.guestTurn ||
      !signal?.canMeshTurn ||
      this.transfer ||
      this.done ||
      typeof target !== 'string' ||
      typeof challenge !== 'string' ||
      target === from.peer ||
      this.links.get(from.peer) !== from
    )
      return
    const to = this.links.get(target)
    if (!to) return
    for (const link of [from, to]) {
      if (
        this.source.get(link) !== 'code' ||
        !link.active ||
        link.closed ||
        link.control.readyState !== 'open' ||
        this.keys.get(link.peer) !== link.key ||
        this.member(link.peer)?.status !== 'connected'
      )
        return
    }
    // Keep one member from exhausting the host's signaling budget. Limit
    // per direction, so simultaneous requests by different pairs can run.
    const recent = this.meshApprovals.get(from) ?? new WeakMap<Link, number>()
    const now = performance.now()
    if (now < (recent.get(to) ?? 0)) return
    recent.set(to, now + 10_000)
    this.meshApprovals.set(from, recent)
    signal.approveMesh(challenge)
  }
  private abortMeshGrants() {
    for (const request of this.meshGrants.values()) request.abort()
    this.meshGrants.clear()
  }
  private async temporaryMeshServers(id: string, signal: AbortSignal, purpose?: Verified['turnPurpose']) {
    const route = this.route
    const host = this.links.get(this.state.host)
    if (!route?.meshTurn || !route.code || !host?.active) return []
    const { code, url } = route
    const current = () =>
      !signal.aborted &&
      !this.done &&
      this.route === route &&
      route.code === code &&
      this.links.get(this.state.host) === host &&
      this.keys.has(id) &&
      this.needTurn(id, purpose) &&
      !this.meshProgress(this.links.get(id))
    const timeout = () => this.trace.member('turn.timeout', id)
    const servers = await temporaryRelayServers(
      url,
      this.configuredSignals,
      () =>
        requestMeshTurn(
          url,
          code,
          (challenge) => current() && host.send({ type: 'meshChallenge', id, text: challenge }),
          signal,
          timeout,
          this.options.signalTicket,
        ),
      (miss) => {
        if (miss === 'endpoint') this.trace.member('turn.endpoint', id)
      },
      (reason) => this.trace.member(reason, id),
    )
    return current() ? servers : []
  }
  private async meshServers(id: string, purpose?: Verified['turnPurpose']) {
    // Reserve the pair while loading either type of credential. A roster
    // refresh otherwise sees no link, starts another direct attempt and
    // invalidates the authorized fallback for its entire cooldown.
    const controller = new AbortController()
    this.meshGrants.set(id, controller)
    try {
      this.trace.member('turn.request', id)
      const servers = this.guestTurn
        ? await this.temporaryMeshServers(id, controller.signal, purpose)
        : await relayServers(this.options.turn, undefined, (reason) => this.trace.member(reason, id))
      if (controller.signal.aborted) return []
      this.trace.member(servers.length ? 'turn.authorized' : 'turn.empty', id, { count: servers.length })
      return servers
    } finally {
      controller.abort()
      if (this.meshGrants.get(id) === controller) this.meshGrants.delete(id)
    }
  }
  private listen(id: string, track: MediaStreamTrack | null) {
    this.voiceWatch.get(id)?.()
    this.voiceWatch.delete(id)
    if (!track) this.tracks.delete(id)
    else {
      this.tracks.set(id, track)
      const physical = this.links.get(id)
      if (physical && track === physical.remoteTrack) this.voiceWarm.set(physical, performance.now() + 3500)
      setVoiceSilenced(track, !!this.member(id)?.silenced)
      this.voiceWatch.set(
        id,
        watchVoice(track, (event) => {
          if (event !== 'failed' || this.tracks.get(id) !== track || this.done) return
          this.trace.member('voice.failed', id)
          const link = this.links.get(id)
          if (link?.active && link.turn && link.remoteTrack !== track) {
            this.relay.voiceFallback(id)
          } else if (link?.active) {
            const now = performance.now()
            this.voiceEvidence.set(link, now)
            link.voiceHealth.update({ now, active: !this.member(id)?.muted, failed: true })
          }
        }),
      )
    }
    this.onAudio(id, track)
  }
  private relayChanged(id: string, ready: boolean) {
    this.trace.member(ready ? 'helper.ready' : 'helper.ended', id)
    const link = this.links.get(id)
    // A previous direct miss may be old enough to trigger TURN as soon as a
    // helper leaves. Give the next three-second report a chance to replace it.
    if (!ready && !link?.active && this.directMisses.has(id))
      this.nextTurn.set(id, Math.max(this.nextTurn.get(id) ?? 0, Date.now() + 3500))
    // A helper can finish its handshake while an automatic TURN offer is
    // gathering. The offerer can cancel immediately, before any user traffic.
    if (ready && link?.turn && !link.active && this.turnPurpose.get(link) !== 'sharing')
      this.retireMeshTurn(link)
    if (ready && !link?.active && this.files.busyWith(id)) void this.ensureSharing(id).catch(() => {})
    if (!link?.active || link.closed || !link.turn) return
    this.idleTurnSince.delete(link)
    void link.routeAudio(ready && !this.relay.nativeVoice(id) ? null : this.options.track).catch(() => {})
    if (!ready) this.listen(id, link.remoteTrack)
  }
  private get hosting() {
    return this.state.host === this.state.me
  }
  private get done() {
    return this.state.phase === 'closed'
  }
  private member(id: string) {
    return this.state.members.find((m) => m.id === id)
  }
  private update(change: Partial<RoomState>) {
    if (this.done) return
    this.state = { ...this.state, ...change }
    this.changed()
  }
  private edit(id: string, change: Partial<Member>) {
    if (change.game === false && this.member(id)?.game) this.gameDelivery.resetProbes()
    if (change.muted === false && this.member(id)?.muted) {
      const link = this.links.get(id)
      if (link) this.voiceWarm.set(link, performance.now() + 2500)
    }
    if (change.status === 'connected') {
      this.unreachableSince.delete(id)
      // Assigned locally on activation, recovery or a new relay session.
      // Periodic stats and remote profile/flags must not change this value.
      change = { ...change, gameGeneration: ++this.gameGeneration }
    }
    if (this.member(id))
      this.update({ members: this.state.members.map((m) => (m.id === id ? { ...m, ...change } : m)) })
  }
  private message(body: string | ReturnType<typeof roomNotice>, from = '', id = nonce(), image?: string) {
    if (
      typeof id !== 'string' ||
      !/^[\w-]{22}$/.test(id) ||
      this.state.messages.some((m) => m.id === id) ||
      (from && this.member(from)?.silenced)
    )
      return
    const author = this.member(from)
    const entry = {
      id,
      from,
      name: author?.name || '',
      avatar: author?.avatar || '',
      text: typeof body === 'string' ? body : t(body.key, body.values),
      ...(typeof body !== 'string' && { notice: body }),
      image,
      time: Date.now(),
    }
    this.update({ messages: [...this.state.messages.slice(-499), entry] })
  }
  private withdraw(from: string, id: unknown) {
    if (
      !from ||
      typeof id !== 'string' ||
      !this.state.messages.some((m) => m.id === id && m.from === from && !m.recalled)
    )
      return false
    this.update({
      messages: this.state.messages.map((m) =>
        m.id === id && m.from === from ? { ...m, recalled: true, text: '', image: undefined } : m,
      ),
    })
    return true
  }
  private sampleLink(link: Link, voiceOnly = false) {
    // Promote an in-flight voice poll when the regular UI/relay report is due.
    const current = this.sampling.get(link)
    if (current) {
      if (!voiceOnly) current.voiceOnly = false
      return current.pending
    }
    const id = link.peer
    const request = { voiceOnly, pending: Promise.resolve() }
    this.sampling.set(link, request)
    request.pending = link
      .stats()
      .then((stats) => {
        if (link.closed || this.links.get(id) !== link || !link.active) return
        const sample = link.voiceSample
        if (sample && sample.timestamp !== this.lastVoiceSample.get(link)) {
          this.lastVoiceSample.set(link, sample.timestamp)
          const peer = this.member(id),
            level = link.voiceHealth.level
          const now = performance.now()
          const active =
            !!peer &&
            !peer.muted &&
            !peer.silenced &&
            !this.me.deaf &&
            this.tracks.get(id) === link.remoteTrack
          if (active && (sample.loss !== undefined || sample.progress)) this.voiceEvidence.set(link, now)
          if (sample.progress) this.voiceWarm.delete(link)
          const actions = link.voiceHealth.update({
            now,
            active,
            loss: sample.loss,
            concealmentRate: sample.concealmentRate,
            queueMs: sample.jitterBufferMs,
          })
          if (level !== actions.level) this.trace.record('voice.level', link, { level: actions.level })
        }
        if (request.voiceOnly) return
        const pair = link.selected
        // ICE can migrate between adapters without losing the connection
        // or changing its direct/relay label. Ignore the first stats sample.
        const previous = this.selected.get(link)
        const changed = pair && previous && link.selectedPairId && previous !== link.selectedPairId
        if (pair && previous === undefined)
          this.trace.record(pair.relay ? 'turn.selected' : 'path.selected', link, pair)
        if (pair) this.selected.set(link, link.selectedPairId ?? '')
        if (pair?.relay && pair.txBytes && pair.rxBytes && !this.traffic.has(link)) {
          this.traffic.add(link)
          this.trace.record('turn.traffic', link, pair)
        }
        this.trace.sample(link, {
          ...pair,
          ...this.files.metrics(id),
          rttMs: stats.ping,
          jitterMs: stats.jitter,
          lossPermille: stats.loss === undefined ? undefined : stats.loss * 10,
          gameQueue: link.game.bufferedAmount,
          fileQueue: link.file.bufferedAmount,
        })
        if (!(link.turn && this.relay.using(id)))
          this.edit(id, changed ? { ...stats, gameGeneration: ++this.gameGeneration } : stats)
      })
      .catch(() => {})
      .finally(() => this.sampling.delete(link))
    return request.pending
  }
  private start() {
    window.addEventListener('online', this.networkChanged)
    window.addEventListener('offline', this.networkChanged)
    this.network?.addEventListener('change', this.networkChanged)
    let ticks = 0,
      lastTick = performance.now()
    this.sampledAt = performance.now()
    let alternate = false
    this.budgetTimer = window.setInterval(() => {
      if (this.done) return
      this.monitorVoice(performance.now())
      alternate = !alternate
      if (!alternate) this.scheduleBudget()
    }, 250)
    this.statsTimer = window.setInterval(() => {
      // Periodic membership confirmation also covers a stalled control stream
      // where ICE has not yet noticed a failed peer.
      const now = performance.now()
      if (now - lastTick > 3250) this.trace.record('loop.late', undefined, { count: now - lastTick - 3000 })
      lastTick = now
      const refresh = ++ticks % 4 === 0
      if (this.hosting && refresh) this.syncRoster()
      if (this.offlineHost) {
        // A participant can crash without sending a departure. Allow time
        // for a new direct or relayed path before pruning only that peer.
        const now = Date.now()
        for (const { id, status, path } of this.state.members) {
          if (id === this.state.me) continue
          if (status !== 'connected') {
            const since = this.unreachableSince.get(id)
            if (since === undefined) this.unreachableSince.set(id, now)
            else if (now - since >= reconnectGraceMs) this.remove(id)
          } else if (refresh && id > this.state.me && path === 'relay') void this.dial(id)
        }
      }
      if (
        !this.hosting &&
        this.state.host &&
        this.state.phase === 'connected' &&
        Date.now() > this.rosterDeadline
      ) {
        const host = this.links.get(this.state.host)
        // A resumed WebView may fire its overdue timer before it delivers
        // queued room updates. Probe the live channel once. Only a valid
        // roster can re-arm the deadline before the next three-second tick.
        if (
          this.rosterDeadline &&
          host?.active &&
          host.pc.connectionState === 'connected' &&
          host.send({ type: 'sync' })
        )
          this.rosterDeadline = 0
        else if (host) this.failed(host)
      }
      const samples: Promise<void>[] = []
      for (const [id, link] of this.links) {
        if (link.active) {
          if (link.turn && id > this.state.me) {
            if (this.retireMeshTurn(link)) continue
            this.tryDirect(link)
          }
          samples.push(this.sampleLink(link))
        }
      }
      // Prefer this interval's reports, but a single stuck WebRTC operation
      // must not hold up liveness or force a three-second-old ranking.
      let sent = false
      const publish = () => {
        if (!sent && !this.done) {
          sent = true
          this.relay.tick()
        }
      }
      const deadline = window.setTimeout(publish, 150)
      void Promise.allSettled(samples).then(() => {
        clearTimeout(deadline)
        publish()
      })
    }, 3000)
  }
  create(name: string, max: number, password = '') {
    if (
      this.options.admission &&
      (this.options.admission.invite || this.options.admission.userId !== this.options.admission.hostId)
    )
      throw Error(t('当前设备没有主持权限'))
    if (this.state.phase !== 'idle') throw Error(t('请先离开当前房间'))
    if (
      !name.trim() ||
      name.length > 48 ||
      !Number.isInteger(max) ||
      max < 2 ||
      max > 12 ||
      password.length > 128
    )
      throw Error(t('请检查房间名、人数和密码'))
    if (!this.options.allowLocal && this.options.server && !internetEndpoint(this.options.server))
      throw Error(t('邀请服务地址无法用于在线联机，请在网络设置中重新选择'))
    this.password = password
    this.trace.begin(true)
    const self: Member = {
      ...this.me,
      id: this.state.me,
      ip: randomPrefix() + '1',
      status: 'connected',
      accountId: this.options.admission?.userId,
      playerId: this.options.admission?.playerIdOf?.(this.options.admission.userId),
      silenced: this.options.admission?.muted,
    }
    this.update({
      name: name.trim(),
      max,
      locked: !!password,
      phase: 'connected',
      host: self.id,
      members: [self],
    })
    this.start()
    if (this.options.server || this.options.directory) this.refreshDiscovery()
    this.revoke()
  }
  // Updates are supplied by the center's membership refresh. Coordination
  // of the current mesh alone does not grant permission to edit the database.
  setRoom(name: string, max: number) {
    if (this.done || !this.hosting || !this.options.admission) return
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 48 ||
      !Number.isInteger(max) ||
      max < Math.max(2, this.state.members.length) ||
      max > 12
    )
      return
    if (this.state.name === name.trim() && this.state.max === max) return
    this.update({ name: name.trim(), max })
    this.syncRoster()
  }
  setVoiceQuality(quality: VoiceQuality) {
    this.options = { ...this.options, voiceQuality: quality }
    this.updateVoiceLimits()
  }
  private updateVoiceLimits(joining?: Link) {
    const active = [...this.links.values()].filter((link) => link.active && !link.closed)
    const count = joining ? active.length + 1 : active.length
    const limit = Math.min(voiceLimit(this.options.voiceQuality, count), this.budget.current.voiceBps)
    for (const link of active) link.setVoiceLimit(limit)
    return count
  }
  setStun(urls: string[]) {
    if (this.options.stun.join('\n') === urls.join('\n')) return
    this.options = { ...this.options, stun: [...urls] }
    // A signed offer cannot gain new ICE candidates after it was sent.
    if (this.manual) this.discard(this.manual)
    this.networkChanged()
  }
  async offer() {
    if (this.options.admission) throw Error(t('请通过固定房间邀请队友'))
    if (!this.hosting || this.done) throw Error(t('请由房主创建邀请'))
    if (!this.canInvite) throw Error(t('房间人数已满'))
    if (this.manual) this.discard(this.manual)
    const link = (this.manual = this.link())
    link.timeout(600_000, () => this.discard(link))
    try {
      const invite = await this.description('manual', link)
      if (link.closed) throw Error(t('邀请已取消'))
      this.update({
        invite,
        inviteStatus: link.inviteStatus,
        inviteFamilies: link.localCandidates.families,
        expires: link.expires,
        error: '',
        issue: undefined,
      })
      return invite
    } catch (e) {
      this.discard(link)
      throw Error(reason(e))
    }
  }
  async accept(input: string) {
    if (this.options.admission) throw Error(t('请通过固定房间邀请队友'))
    const link = this.manual ?? this.request
    if (!link || (this.hosting && !this.state.invite)) throw Error(t('没有生效的邀请，请先生成并分享邀请'))
    const packet = await this.packet('manual', input.trim())
    if (packet.type === 'offer') {
      if (!this.hosting || !packet.to || link !== this.manual || link.peer)
        throw Error(t('连接请求不属于当前邀请'))
      this.checkReply(link, packet)
      return this.confirmRequest(link, packet)
    }
    await this.acceptFor(link, packet)
    if (link === this.manual) {
      this.manual = undefined
      this.update({
        invite: '',
        inviteStatus: undefined,
        inviteFamilies: undefined,
        expires: 0,
        progress: t('正在连接队友…'),
      })
    } else if (link === this.request) {
      this.request = undefined
      this.update({
        guestRequest: undefined,
        answerDeadline: undefined,
        phase: 'joining',
        progress: t('正在连接房主…'),
      })
    }
  }

  // The original invitation authenticates the room and its owner. Consume
  // it once, then answer the guest's offer on a fresh ICE transport.
  private async confirmRequest(invite: Link, request: Verified) {
    const deadline = request.confirmBy
    if (!deadline || deadline <= Date.now()) throw Error(t('连接请求已过期，请队友重新发起连接'))
    const link = this.link(request.from)
    link.guestFirst = true
    if (request.previousMember) this.returning.set(link, request.previousMember)
    link.call = request.call
    link.key = request.key
    link.expires = request.expires
    this.manual = link
    this.discard(invite)
    this.update({
      invite: '',
      inviteStatus: undefined,
      inviteFamilies: undefined,
      hostResponse: '',
      progress: t('正在生成确认码…'),
    })
    link.timeout(deadline - Date.now(), () => this.discard(link))
    try {
      const hostResponse = await this.description('manual', link, request)
      if (link.closed || deadline <= Date.now()) throw Error(t('连接请求已取消或过期'))
      const answerDeadline = this.waitForCopy(link, deadline)
      this.update({ hostResponse, answerDeadline, progress: t('等待队友确认连接…') })
    } catch (e) {
      this.discard(link)
      throw Error(reason(e))
    }
  }
  async join(input: string, password = '', guestFirst = false) {
    if (this.state.phase !== 'idle') throw Error(t('请先取消当前连接'))
    this.password = password
    this.trace.begin(false)
    this.update({ phase: 'joining', progress: t('正在验证邀请…') })
    try {
      this.start()
      const invite = input.trim()
      if (this.options.admission && (!invite || invite !== this.options.admission.invite))
        throw Error(t('请从固定房间列表加入'))
      if (invite.startsWith('WV1.')) {
        if (this.options.admission) throw Error(t('请从固定房间列表加入'))
        const parsed = await this.packet('manual', invite)
        const { packet: reply } = await this.reply(parsed, guestFirst)
        if (!this.done)
          this.update({
            phase: 'waiting',
            expires: parsed.expires,
            ...(guestFirst
              ? { guestRequest: reply, progress: t('请把连接请求发给房主，等待确认码…') }
              : { answer: reply, progress: t('等待房主确认…') }),
          })
      } else {
        if (guestFirst) throw Error(t('请粘贴房主发来的完整手动邀请'))
        const route = parseSignalInvite(invite, this.options.allowLocal)
        if (typeof route === 'string') throw Error(route)
        if (this.options.admission && !this.options.allowLocal && !this.permittedEntry(route.url))
          throw Error(t('请从固定房间列表加入'))
        this.route = route
        this.connect()
      }
    } catch (e) {
      this.close(reason(e))
      throw Error(reason(e))
    }
  }

  // Only signed offers and answers supply RTC parameters, whether through a messenger,
  // the optional rendezvous service or the host's authenticated DataChannel.
  private exchanged(sdp: string, turn = false) {
    return this.options.allowLocal ? sdp : internetSDP(sdp, undefined, turn)
  }
  private async packet(mode: Verified['mode'], input: string) {
    const data = await verify(input)
    if (data.mode !== mode || data.local !== !!this.options.allowLocal)
      throw Error(t('邀请或应答与当前联机方式不符，请确认双方的网络设置'))
    return data
  }
  // A first STUN timeout on a hotspot does not rule out a fresh direct
  // attempt. Automatic WAN invitations can reverse roles and gather again
  // even when neither player is eligible for a server relay.
  private canRetryRoute(link: Link) {
    if (link.probeFor) return link.probePending
    return !!(
      !this.options.allowLocal &&
      !link.turn &&
      (link.fastMesh ||
        (link.round && link.round < 3) ||
        (link.mesh && this.meshTurnEnabled && this.upgrades.get(link.peer) !== link))
    )
  }
  private async description(
    mode: Verified['mode'],
    link: Link,
    offer?: Verified,
    salt?: string,
    current?: () => boolean,
  ) {
    void this.trace.correlate(link, link.call).catch(() => {})
    this.trace.record(offer ? 'path.answer' : 'path.offer', link, {
      offerer: Number(!offer),
      coordinator: Number(this.hosting),
    })
    if (offer) {
      this.trace.record('description.verified', link)
      this.trace.candidates(link, false, offer.sdp)
      if (offer.ipv6) this.trace.candidates(link, false, offer.ipv6, true)
    }
    const remote = offer && this.exchanged(offer.sdp, link.turn)
    const canFallback = offer?.icePending || this.canRetryRoute(link)
    // A host with no local sockets can request the next offer immediately
    // on round two. The first exchange must still bind the two identities.
    const allowEmpty =
      canFallback && !(link.round === 2 && offer && !this.options.turn && !this.signals.get('code')?.canTurn)
    const sdp = this.exchanged(
      await link.describe(remote, offer?.ipv6, allowEmpty).catch((error) => {
        if (link.turn && !link.closed) {
          const local = link.pc.localDescription
          if (local && !candidateSummary(local.sdp, true).families.length)
            this.trace.record('turn.noCandidate', link)
        }
        this.trace.record('description.rejected', link)
        throw error
      }),
      link.turn,
    )
    if (offer) this.trace.record('description.applied', link)
    this.trace.candidates(link, true, sdp)
    if (link.ipv6SDP) this.trace.candidates(link, true, link.ipv6SDP, true)
    if (
      remote &&
      !this.options.allowLocal &&
      !link.remoteCandidates.families.length &&
      !link.localCandidates.families.length &&
      !canFallback &&
      !link.probePending
    )
      throw Error(noRoute())
    if (offer && !offer.to && !this.route)
      this.update({
        answerStatus: link.inviteStatus,
        hostHasPublicCandidate: !!link.remoteCandidates.families.length,
      })
    const local: Description = {
      mode,
      local: !!this.options.allowLocal,
      type: offer ? 'answer' : 'offer',
      sdp,
      ipv6: link.ipv6SDP ?? null,
      room: this.room,
      call: link.call,
      round: link.round,
      turn: link.turn || undefined,
      turnPurpose: offer ? undefined : this.turnPurpose.get(link),
      probeFor: link.probeFor,
      icePending: link.probePending || undefined,
      previous: link.previous,
      expires: link.expires,
      from: this.state.me,
      to: link.peer,
      previousMember: mode !== 'mesh' && !this.hosting && !this.offlineHost ? this.seat?.previous : undefined,
      salt,
      noDiscovery:
        mode === 'signal' &&
        !!link.round &&
        link.round < 3 &&
        !this.options.stun.length &&
        !link.localCandidates.families.length
          ? true
          : undefined,
      warmPeers:
        mode === 'signal' &&
        link.round === 1 &&
        !offer &&
        this.state.members.length > 1 &&
        this.state.members.length < this.state.max
          ? this.state.members.length - 1
          : undefined,
      confirmBy: !offer && link.guestFirst ? this.waitForCopy(link) : undefined,
    }
    if (
      ((mode === 'signal' && link.round) || (mode === 'mesh' && (link.fastMesh || link.probeFor))) &&
      !link.turn &&
      !link.closed &&
      !link.channelOpened
    ) {
      link.updates = new CandidateUpdates(
        link,
        local,
        (event, count, families) => this.trace.record(event, link, { count, ...families }),
        current,
      )
      if (offer) link.updates.verified(offer)
    }
    const packet = await sign(local)
    this.trace.record('description.signed', link)
    return packet
  }
  private async sendDescription(signal: Signal, id: string, link: Link, packet: string) {
    await signal.send(id, packet)
    link.updates?.sent((update) => signal.send(id, update))
  }
  private waitForCopy(link: Link, limit = link.expires) {
    // Both players share the guest's deadline, even if a request was copied late.
    const deadline = Math.min(limit, Date.now() + manualWaitMs)
    link.manualDeadline = deadline
    link.timeout(deadline - Date.now(), () => {
      if (link === this.request) this.close(t('等待房主确认码超时，请重新邀请'))
      else this.failed(link)
    })
    return deadline
  }
  private async reply(offer: Verified, guestFirst = false, takePrepared?: () => Link | undefined) {
    const route = this.route
    if (offer.type !== 'offer' || offer.to || offer.from === this.state.me)
      throw Error(t('请使用房主生成的邀请'))
    if (guestFirst && offer.local) throw Error(t('请让房主在在线联机模式下发送手动邀请'))
    const host = this.owner
    if (host && (host !== offer.from || this.room !== offer.room || this.keys.get(host) !== offer.key))
      throw Error(t('房主身份已变更，请重新加入'))
    if (this.done) throw Error(t('已取消加入'))
    this.room = offer.room
    if (!this.options.admission && !this.offlineHost) {
      const seat = await (this.seatClaim ??= claimGuestSeat(this.room))
      if (this.done) {
        seat?.release(false)
        throw Error(t('已取消加入'))
      }
      this.seat = seat
    }
    this.keys.set(offer.from, offer.key)
    if (!this.offlineHost)
      this.update({
        host: offer.from,
        progress: this.options.admission ? t('正在安全连接房间…') : t('正在安全连接房主…'),
      })
    const link = takePrepared?.() ?? this.link(offer.from)
    link.peer = offer.from
    link.call = offer.call
    link.round = offer.round
    link.remoteNoDiscovery = !!offer.noDiscovery
    link.key = offer.key
    link.expires = offer.expires
    link.timeout(route ? 30_000 : offer.expires - Date.now(), () => this.failed(link))
    if (guestFirst) {
      link.guestFirst = true
      this.request = link
      // Use the host's initial families as a gathering hint only. Never
      // install that offer on the guest's newly created offer transport.
      link.remoteCandidates = candidateSummary(this.exchanged(offer.sdp))
      const request = await this.description('manual', link)
      if (link.closed) throw Error(t('邀请已取消或过期'))
      this.update({ answerDeadline: link.manualDeadline })
      return { link, packet: request }
    }
    if (offer.warmPeers && !this.offlineHost) this.warmMesh(offer.warmPeers)
    const answer = await this.description(offer.mode, link, offer)
    this.warmReverse(link)
    if (!route && !this.options.allowLocal && !link.closed)
      this.update({ answerDeadline: this.waitForCopy(link) })
    return { link, packet: answer }
  }
  private checkReply(link: Link, answer: Verified) {
    if (
      link.closed ||
      link.answerAccepted ||
      link.pc.signalingState !== 'have-local-offer' ||
      answer.to !== this.state.me ||
      answer.call !== link.call ||
      answer.probeFor !== link.probeFor ||
      answer.round !== link.round ||
      !!answer.turn !== link.turn ||
      answer.previous !== link.previous ||
      (answer.type === 'answer' && answer.ipv6 !== null && !link.ipv6SDP) ||
      answer.room !== this.room ||
      answer.expires !== link.expires ||
      answer.from === this.state.me ||
      (link.peer && link.peer !== answer.from) ||
      (this.keys.has(answer.from) && this.keys.get(answer.from) !== answer.key)
    )
      throw Error(t('应答不属于当前邀请'))
    if (this.banned.has(answer.key)) throw Error(t('对方已被移出房间'))
  }
  private async acceptFor(link: Link, answer: Verified, attempt?: HostAttempt) {
    if (answer.type !== 'answer') throw Error(t('应答不属于当前邀请'))
    this.checkReply(link, answer)
    this.trace.record('description.verified', link)
    this.trace.candidates(link, false, answer.sdp)
    if (answer.ipv6) this.trace.candidates(link, false, answer.ipv6, true)
    // The IPv4 offer remains pending during the IPv6 attempt. Consume
    // the signed answer exactly once even if verification races a replay.
    link.answerAccepted = true
    link.remoteNoDiscovery = !!answer.noDiscovery
    if (link.manualDeadline && link.manualDeadline <= Date.now()) {
      this.close(t('等待房主确认码超时，请重新邀请'))
      throw Error(t('确认码已过期，请重新邀请'))
    }
    link.manualDeadline = undefined
    const sdp = this.exchanged(answer.sdp, link.turn)
    link.remoteCandidates = candidateSummary(sdp, link.turn)
    if (
      !this.options.allowLocal &&
      link.inviteStatus !== 'public' &&
      !link.remoteCandidates.families.length &&
      !answer.icePending &&
      !this.canRetryRoute(link)
    ) {
      if (link === this.request) this.close(noRoute())
      else this.discard(link)
      throw Error(noRoute())
    }
    link.peer = answer.from
    link.key = answer.key
    if (answer.previousMember) this.returning.set(link, answer.previousMember)
    if (attempt && link.round) attempt.proof = retryProof(answer)
    if (attempt && link.round === 1 && !this.member(answer.from) && this.state.members.length > 1) {
      for (const other of this.links.values()) if (other.active) other.send({ type: 'warmMesh' })
    }
    try {
      link.updates?.verified(answer)
      await link.accept(sdp, answer.ipv6)
      this.trace.record('description.applied', link)
      if (!link.channelOpened && !link.round) {
        const meshFallback =
          link.mesh && !link.turn && this.meshTurnEnabled && this.upgrades.get(link.peer) !== link
        const noRoute = !link.localCandidates.families.length && !link.remoteCandidates.families.length
        // Leave two route-report intervals for peer assistance. When both
        // endpoints have no usable addresses a longer ICE wait adds nothing.
        const delay = meshFallback ? (noRoute ? 8500 : 15_000) : 25_000
        link.timeout(delay, () => this.failed(link))
      }
    } catch {
      this.trace.record('description.rejected', link)
      // The host signed this round. Only a local failure installing that
      // verified answer may advance the chain, never a wrong or stale key.
      if (link.round === 2 && !link.closed && link.retry) return link.retry()
      const error = t('没能确认这次应答，请重新邀请')
      if (link === this.request) this.close(error)
      else this.discard(link)
      throw Error(error)
    }
  }

  // Select a single authenticated transport per invitation. The guest alone
  // sends hello, so the host must wait for hello instead of picking whichever
  // local channel fired its open event first.
  private race(link: Link, group: Set<Link>) {
    group.add(link)
    this.races.set(link, group)
  }
  private settle(link: Link) {
    this.trace.record('path.winner', link)
    const spare = this.secondPort.get(link)
    if (spare) this.discard(spare)
    const group = this.races.get(link)
    if (!group) return
    this.settled.add(group)
    for (const other of group) if (other !== link) this.discard(other)
    this.races.delete(link)
    group.clear()
  }
  private async hello(link: Link) {
    try {
      const proof = await this.options.admission?.proof()
      if (link.closed || this.done) return
      if (!link.send({ type: 'hello', user: this.me, password: this.password, proof })) this.failed(link)
    } catch {
      if (!link.closed) this.connectionFailed(t('无法验证房间成员身份，请从房间列表重新加入'))
    }
  }

  private warmLink() {
    if (this.done || this.offline || this.options.allowLocal || !this.options.stun.length) return
    try {
      const warm = this.link('', undefined, true)
      warm.timeout(8000, () => this.discard(warm))
      return warm
    } catch {
      // Candidate pooling is optional on older WebViews.
      return
    }
  }
  private warmMesh(count: number) {
    while (this.meshPool.size < Math.min(count, 10)) {
      const warm = this.warmLink()
      if (!warm) break
      this.meshPool.add(warm)
    }
  }
  private warmReverse(first: Link) {
    if (
      first.closed ||
      first.channelOpened ||
      first.round !== 1 ||
      this.secondPort.size >= 4 ||
      first.remoteCandidates.families.includes('IPv6') ||
      first.localCandidates.families.includes('IPv6')
    )
      return
    const warm = this.warmLink()
    if (warm) {
      warm.timeout(20000, () => this.discard(warm))
      this.secondPort.set(first, warm)
    }
  }
  private takeReverse(first: Link | undefined, id: string) {
    const warm = this.usePool(first && this.secondPort.get(first))
    if (!first || !warm || warm.closed) return this.link(id)
    this.secondPort.delete(first)
    warm.clearTimeout()
    warm.peer = id
    return warm
  }
  private clearWarm() {
    for (const link of this.pooled.keys()) this.discard(link)
  }
  private usePool(link?: Link) {
    if (!link || link.closed) return
    // A probe can finish after the browser already gathered for the retry.
    // Do not reuse that anonymous socket if another server now works better.
    const first = this.pooled.get(link)
    this.pooled.delete(link)
    if (first === rankedServers(this.options.stun)[0]) return link
    this.discard(link)
  }
  private meshLink(id: string, servers: RTCIceServer[]) {
    const warm =
      !servers.length && !this.offlineHost ? this.usePool(this.meshPool.values().next().value) : undefined
    if (warm) this.meshPool.delete(warm)
    const link = warm ?? this.link(id, servers)
    link.peer = id
    link.mesh = true
    link.fastMesh = !link.turn && !this.options.allowLocal && !this.offlineHost && !!this.options.stun.length
    return link
  }
  private sendMesh(link: Link, text: string) {
    const id = link.peer
    if (!this.exchangeMesh(id, text)) return false
    link.updates?.sent(async (update) => {
      if (!link.closed && this.links.get(id) === link && !this.offlineHost) this.exchangeMesh(id, update)
    })
    return true
  }
  private link(peer = '', servers?: RTCIceServer[], prewarm = false) {
    if (this.done) throw Error(t('房间已关闭'))
    const link = new Link(
      this.options.stun,
      !this.options.allowLocal,
      servers,
      this.options.localIPv6,
      prewarm,
    )
    link.peer = peer
    if (prewarm) this.pooled.set(link, rankedServers(this.options.stun)[0])
    this.trace.record(prewarm ? 'path.warm' : 'path.created', link)
    this.trace.observe(link, publicIP)
    this.relay.bind(link)
    this.connections.track(link)
    link.onOpen = () => {
      if (link.closed) return
      this.trace.record('channel.control', link)
      if (link.pc.sctp?.state === 'connected') this.trace.record('sctp.connected', link)
      const peer = link.peer
      link.manualDeadline = undefined
      if (link.mesh) {
        if (this.upgrades.get(peer) === link) {
          this.beginSwitch(link)
          return
        }
        if (this.state.phase === 'connected' && this.keys.has(peer) && this.links.get(peer) === link) {
          const prior = this.relay.instance(peer)
          if (prior && !link.turn) return this.upgradeHelper(link, prior)
          this.enable(link)
          if (peer === this.state.host) this.syncWithHost(link)
          else if (this.hosting) this.syncRoster()
        }
        return
      }
      if (peer === this.owner) {
        this.settle(link)
        if (link === this.request) this.request = undefined
        clearTimeout(this.joinTimer)
        link.timeout(admissionMs, () => this.failed(link))
        void this.hello(link)
        this.update({
          progress: this.options.admission ? t('正在验证成员身份…') : t('正在等待房主验证…'),
          answer: '',
          guestRequest: undefined,
          answerDeadline: undefined,
        })
      } else if (this.hosting && (link.guestFirst || link.round)) {
        link.timeout(admissionMs, () => this.failed(link))
        if (link.guestFirst) this.update({ answerDeadline: undefined, progress: t('正在验证队友…') })
      }
    }
    link.onClose = () => this.failed(link)
    let last = Date.now(),
      budget = 60
    link.onMessage = ({ data }) => {
      if (link.closed) return
      const host = link.peer === this.owner
      try {
        if (typeof data !== 'string' || data.length > 64000) throw Error()
        const packet = JSON.parse(data)
        // Chat floods must never consume capacity reserved for revocations.
        if (
          packet.type !== 'bye' &&
          !(
            host &&
            ['welcome', 'roster', 'refresh', 'denied', 'handoff', 'survey', 'hostBans', 'byeAck'].includes(
              packet.type,
            )
          )
        ) {
          const now = Date.now()
          budget = Math.min(60, budget + (now - last) / 50) - 1
          last = now
          if (budget < 0) return
        }
        this.receive(link, packet)
      } catch {
        if (host) this.close(t('房主发送的房间信息无效，已安全断开'))
        else if (link.active && this.hosting) this.remove(link.peer)
        else this.failed(link)
      }
    }
    link.onGame = ({ data }) => {
      const id = link.peer,
        active = this.switches.get(id)
      const helper = this.helperUpgrades.get(id)
      const transaction =
        helper?.link === link && helper.epoch === this.meshEpoch
          ? helper.transaction
          : active?.next === link && active.epoch === this.meshEpoch
            ? active.transaction
            : undefined
      const next = !!transaction && this.keys.get(id) === link.key
      if (
        link.closed ||
        !(data instanceof ArrayBuffer) ||
        (!next && (!link.active || this.links.get(id) !== link || (link.turn && this.relay.using(id))))
      )
        return
      if (!this.gameAllowed(id)) return this.trace.count(id, 'denied')
      this.trace.count(id, link.turn ? 'turnReceived' : 'directReceived')
      this.gameDelivery.receive(
        id,
        link,
        new Uint8Array(data),
        (bytes) => this.writeGame(link, bytes),
        !next || transaction.receiving || !!active?.draining,
      )
    }
    link.onState = () => {
      if (link.closed) return
      const status = link.pc.connectionState
      // Chromium may stop checking before the other player pastes the
      // answer. An authenticated inbound check can revive this transport.
      if (
        status === 'failed' &&
        link.manualDeadline &&
        Date.now() < link.manualDeadline &&
        link.localCandidates.families.length &&
        link.waitingForIce
      ) {
        this.update({
          progress: this.hosting
            ? t('仍在等待队友粘贴确认码…')
            : t('仍在等待房主确认。如果房主已提示连接失败，请重新交换邀请。'),
        })
        return
      }
      if (status === 'failed' || status === 'closed') this.failed(link)
      else if (link.active && status === 'disconnected') {
        // ICE can recover a brief radio interruption on the same guest-to-guest
        // socket. Keep that path intact until the grace expires or ICE fails.
        if (!link.turn && !this.hosting && link.peer !== this.owner) {
          this.edit(link.peer, { status: 'reconnecting', ping: undefined })
          return link.timeout(3500, () => this.failed(link))
        }
        this.detachSharing(link)
        if (link.peer === this.owner) this.detachHost()
        else if (this.hosting) {
          this.relay.drop(link.peer)
          this.edit(link.peer, { status: 'reconnecting', ping: undefined })
        } else return this.failed(link)
        link.timeout(12000, () => this.failed(link))
      } else if (!link.active && status === 'connected') {
        link.iceConnected = true
      } else if (link.active && status === 'connected') {
        link.clearTimeout()
        this.edit(link.peer, { status: 'connected' })
        if (link.peer === this.owner) {
          link.timeout(15000, () => this.failed(link))
          link.send({ type: 'sync' })
        } else if (this.hosting) {
          this.attachSharing(link)
          this.syncRoster()
        }
      }
    }
    return link
  }
  // Only a signed upgrade of the still-live, admitted connection can
  // continue a screen share. Ordinary reconnects never inherit it.
  private attachSharing(link: Link, previous?: RTCDataChannel) {
    if (this.sharingLinks.has(link) || this.done || this.transfer) return
    this.sharingLinks.add(link)
    this.files.attach(link.peer, link.file, link.turn, link.key)
    this.screens.attach(link.peer, link.screen, link.video, link.screenAudio, link.turn, previous)
  }
  private detachSharing(link: Link) {
    if (!this.sharingLinks.delete(link)) return
    this.files.detach(link.peer)
    this.screens.detach(link.peer)
  }
  private enable(link: Link, previous?: RTCDataChannel) {
    if (link.closed || link.active) return
    const id = link.peer
    const prior = this.links.get(id)
    if (prior && prior !== link) this.discard(prior)
    this.connections.finishNegotiation(link)
    if (link === this.manual) this.clearManual()
    if (!this.connections.register(link)) return this.discard(link)
    this.trace.record('member.active', link)
    this.directMisses.delete(id)
    this.meshBackoff.reset(id)
    this.probes.reset(id)
    if (link.turn) this.nextUpgrade.set(id, id > this.state.me ? Date.now() + this.probes.delay(id) : 0)
    else {
      this.nextUpgrade.delete(id)
      this.nextTurn.delete(id)
    }
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    // The joining link is in the map but not yet active.
    const count = this.updateVoiceLimits(link)
    void link.enable(this.options.track, this.options.voiceQuality, count).catch(() => {
      if (!link.closed) this.update({ error: t('语音发送失败，请检查麦克风') })
    })
    link.setVoiceLimit(Math.min(voiceLimit(this.options.voiceQuality, count), this.budget.current.voiceBps))
    const relayActive = link.turn && this.relay.using(id) && !this.relay.needsFallback(id)
    if (!link.turn || this.relay.needsFallback(id)) this.relay.drop(id)
    this.attachSharing(link, previous)
    this.enforceMute(id, !!this.member(id)?.silenced)
    if (relayActive) this.relayChanged(id, true)
    else this.listen(id, link.remoteTrack)
    if (!relayActive)
      this.edit(id, {
        status: 'connected',
        path: link.turn ? 'turn' : undefined,
        family: undefined,
        via: undefined,
        viaSecond: undefined,
        jitter: undefined,
        relayPing: undefined,
        ping: undefined,
        loss: undefined,
      })
    link.send({ type: 'user', user: this.me })
    this.trace.sync(link)
    this.sampleLink(link)
    if (this.survey) this.sendPaths()
  }

  private peerLeft(from: string) {
    if (from === this.owner || from === this.state.me || !this.member(from)) return
    // Participants may notice a host outage at different times. A roster
    // already in flight must not resurrect a peer that just said goodbye.
    if (!this.hosting) this.departed.add(from)
    this.remove(from)
  }

  // An authenticated endpoint can speak only for itself, including when
  // leaving or retrying its own signed mesh exchange. No host commands.
  private peerMessage(from: string, packet: Record<string, unknown>) {
    if (!this.member(from)) return
    const { type, user, text } = packet
    if (!this.hosting && type === 'peerLeft') {
      this.peerLeft(from)
    } else if (type === 'peerMesh' && text === 'retry-direct' && this.relay.using(from)) {
      this.retryPeer(from)
    } else if (type === 'peerMesh' && text === 'share' && from > this.state.me && this.relay.using(from)) {
      void this.ensureSharing(from).catch(() => this.relay.exchange(from, 'share-denied'))
    } else if (type === 'peerMesh' && text === 'share-denied' && this.shareRequests.has(from)) {
      this.shareDenied.add(from)
    } else if (this.offlineHost && type === 'peerMesh' && typeof text === 'string' && text.length < 39_000) {
      void this.mesh(from, text).catch(() => {})
    } else if (type === 'chat' && typeof text === 'string' && text.trim() && text.length <= 2000) {
      this.message(text, from, typeof packet.id === 'string' ? packet.id : undefined)
    } else if (type === 'image' && typeof packet.id === 'string' && validImage(packet.image)) {
      this.message('', from, packet.id, packet.image)
    } else if (type === 'recall') {
      // The source is the authenticated channel/session, never packet.from.
      this.withdraw(from, packet.id)
    } else if (type === 'user' && user) {
      this.edit(from, { ...profile(user as Profile), ...flags(user as Flags) })
    } else if (type === 'flags' && user) {
      this.edit(from, flags(user as Flags))
    }
  }

  private receive(link: Link, packet: Record<string, unknown>) {
    const from = link.peer
    const host = from === this.owner
    const { type, text, id } = packet
    if (type === 'tracePing' || type === 'tracePong') {
      if (link.active && this.links.get(from) === link) this.trace.clock(link, packet)
      return
    }
    if (type === 'switch') {
      const helper = this.helperUpgrades.get(from)
      if (helper?.link === link && helper.epoch === this.meshEpoch && this.keys.get(from) === link.key)
        helper.transaction.receive(packet, true)
      const s = this.switches.get(from)
      if (
        s &&
        s.epoch === this.meshEpoch &&
        (s.prior === link || s.next === link) &&
        this.keys.get(from) === link.key
      )
        s.transaction.receive(packet, s.next === link)
      return
    }
    if (!link.active) {
      if (this.upgrades.get(from) === link) return
      if (type === 'denied' && host) this.trace.record('admission.denied', link)
      if (this.hosting && type === 'hello' && !link.mesh) {
        this.trace.record('admission.hello', link)
        this.settle(link)
        if (this.options.admission) void this.authenticate(link, packet)
        else this.admit(link, packet)
      } else if (host && type === 'welcome') {
        this.roster(packet.list, packet.name, packet.max, packet.locked)
        this.seat?.admitted(this.state.me)
        this.trace.record('admission.welcome', link)
        this.guest?.stop()
        this.guest = undefined
        this.enable(link)
        clearTimeout(this.joinTimer)
        // Start every verified peer in this turn before notifying the UI.
        // A slow peer must not hold the welcome or other pairs hostage.
        this.state = { ...this.state, phase: 'connected', answer: '', expires: 0, progress: '', error: '' }
        this.resumeMesh()
        this.changed()
      } else if (
        host &&
        type === 'denied' &&
        packet.membership &&
        this.offlineHost &&
        this.options.admission
      ) {
        // A host whose lease just ended can no longer validate an otherwise
        // legitimate rejoin. Let the center decide membership and succession.
        this.connectionFailed(t('暂时无法加入房间，请检查连接后从房间列表重试。'))
      } else if (host && type === 'denied')
        this.close(
          packet.full
            ? t('房间人数已满')
            : packet.membership
              ? t('无法验证房间成员身份，请从房间列表重新加入')
              : t('房间密码错误或邀请已撤销'),
        )
      return
    }
    if (type === 'pathMoved') {
      const prior = this.retiring.get(link)
      if (
        prior &&
        this.links.get(from) === link &&
        this.keys.get(from) === link.key &&
        packet.call === link.call &&
        packet.prior === prior.call
      ) {
        // The first notice may arrive before our peer binds the new link.
        if (!packet.ack) link.send({ type, call: link.call, prior: prior.call, ack: true })
        this.releaseRetired(link)
      }
      return
    }
    if (type === 'meshChallenge') return this.approveMeshTurn(link, id, text)
    if (link.turn && type === 'directProbe' && typeof text === 'string' && text.length <= 60000) {
      void this.receiveProbe(link, text).catch(() => {})
      return
    }
    if (link.turn && type === 'retryDirect' && this.state.me < from) {
      this.tryDirect(link, true)
      return
    }
    if (this.succession && type === 'directPeers') {
      this.succession.receive(from, packet)
      return
    }
    if (this.transfer && (type === 'directPeers' || type === 'acceptedHost')) {
      this.transfer.receive(from, packet)
      return
    }
    if (host && this.links.get(from) === link) {
      if (type === 'survey' && typeof packet.token === 'string') {
        this.survey = { token: packet.token, until: Date.now() + 2000 }
        this.sendPaths()
        return
      }
      if (type === 'hostBans') {
        if (!Array.isArray(packet.keys) || packet.keys.length > 256) throw Error()
        for (const key of packet.keys) {
          if (typeof key !== 'string' || !/^[\w-]{87}$/.test(key)) throw Error()
          this.banned.add(key)
        }
        return
      }
      if (type === 'handoff' && !this.options.admission) return this.handoff(link, packet)
    }
    if (type === 'byeAck' && host) {
      this.confirmDeparture?.(link)
    } else if (type === 'bye') {
      if (host && packet.kicked)
        this.close(this.options.admission ? t('你已被移出房间') : t('你已被房主移出房间'))
      else if (host) this.failed(link)
      else if (this.links.get(from) === link) {
        if (this.hosting && packet.confirm === true) link.send({ type: 'byeAck' })
        this.peerLeft(from)
      }
    } else if (type === 'routes') {
      this.relay.report(from, packet.report)
    } else if (
      host &&
      type === 'refresh' &&
      this.route &&
      typeof text === 'string' &&
      /^[A-Za-z0-9_-]{22}$/.test(text)
    ) {
      if (this.route.code !== text) this.abortMeshGrants()
      this.route.code = text
    } else if (this.hosting && type === 'sync') {
      const route = this.source.get(link)
      if (route && this.state[route]) link.send({ type: 'refresh', text: this.state[route] })
      this.syncRoster(link)
    } else if (
      host &&
      type === 'warmMesh' &&
      !this.offlineHost &&
      this.state.members.length < this.state.max
    ) {
      this.warmMesh(1)
    } else if (host && type === 'roster' && link.pc.connectionState === 'connected') {
      const returning = !!this.offlineHost
      if (this.options.admission) this.roster(packet.list, packet.name, packet.max, false)
      else this.roster(packet.list)
      if (returning) {
        this.attachSharing(link)
        this.listen(from, link.remoteTrack)
        link.send({ type: 'user', user: this.me })
      }
      this.resumeMesh()
    } else if (type === 'mesh' && typeof id === 'string' && typeof text === 'string' && text.length < 60000) {
      if (this.hosting && from !== id) this.links.get(id)?.send({ type, id: from, text })
      else if (host && this.keys.has(id) && id !== from) void this.mesh(id, text).catch(() => {})
    } else this.peerMessage(from, packet)
  }
  private async authenticate(link: Link, packet: Record<string, unknown>) {
    if (this.authenticating.has(link)) return
    this.authenticating.add(link)
    const key = link.key
    const attempt = Symbol()
    try {
      if (!key || typeof packet.proof !== 'string' || !packet.proof || packet.proof.length > 1024)
        throw Error()
      // link.key was verified against the signature over this session's
      // DTLS fingerprint. Never accept a device key supplied in hello.
      this.verifying.set(key, attempt)
      const identity = await this.options.admission!.verify(key, packet.proof)
      if (
        this.verifying.get(key) !== attempt ||
        !identity ||
        typeof identity.userId !== 'string' ||
        !identity.userId ||
        identity.userId.length > 128 ||
        typeof identity.muted !== 'boolean'
      )
        throw Error()
      if (!link.closed && !this.done && this.hosting) this.admit(link, packet, identity)
    } catch {
      if (link.closed) return
      this.trace.record('admission.denied', link)
      link.send({ type: 'denied', membership: true })
      this.discard(link)
    } finally {
      if (key && this.verifying.get(key) === attempt) this.verifying.delete(key)
    }
  }
  private previousGuest(id: string | undefined, key: string) {
    if (!id || this.options.admission || id === this.state.me || this.keys.get(id) !== key) return
    return this.member(id)
  }
  // A matching signature only permits trying admission in a full room.
  // The center must still verify this login and device before replacing a seat.
  private deviceSeat(key: string) {
    if (this.options.admission)
      return this.state.members.find((m) => m.id !== this.state.me && this.keys.get(m.id) === key)
  }
  private admit(link: Link, packet: Record<string, unknown>, identity?: { userId: string; muted: boolean }) {
    const id = link.peer
    const existing = this.member(id)
    // The old connection can still look healthy for several seconds after a
    // crash. Only a signed same-device claim can replace that specific seat.
    const replaced = identity && !existing ? this.deviceSeat(link.key) : undefined
    const resumed = !existing && (replaced ?? this.previousGuest(this.returning.get(link), link.key))
    const full = !existing && !resumed && this.state.members.length >= this.state.max
    if (
      this.transfer ||
      this.succession ||
      !link.key ||
      full ||
      packet.password !== this.password ||
      Date.now() > link.expires ||
      (this.options.admission && (!identity || (existing && existing.accountId !== identity.userId))) ||
      (replaced && replaced.accountId !== identity?.userId) ||
      this.banned.has(link.key) ||
      (existing && this.keys.get(id) !== link.key)
    ) {
      this.trace.record('admission.denied', link)
      link.send({ type: 'denied', full })
      this.discard(link)
      this.update({ progress: '' })
      return
    }
    const user = packet.user as Profile & Flags
    const members = this.state.members
    const prefix = subnet(members[0].ip)
    let n = 1
    while (members.some((m) => m.ip === prefix + n)) n++
    const guest: Member = {
      ...profile(user),
      ...flags(user),
      id,
      ip: existing?.ip || (resumed && resumed.ip) || prefix + n,
      accountId: identity?.userId,
      playerId: identity && this.options.admission?.playerIdOf?.(identity.userId),
      silenced: identity?.muted,
      status: 'connected',
    }
    this.keys.set(id, link.key)
    if (identity) this.admissions.set(id, nonce())
    const slot = existing || resumed
    const next = slot ? members.map((m) => (m.id === slot.id ? guest : m)) : [...members, guest]
    if (
      !link.send({
        type: 'welcome',
        list: this.list(next),
        name: this.state.name,
        max: this.state.max,
        locked: this.state.locked,
      })
    ) {
      this.discard(link)
      if (existing) this.remove(id)
      else {
        this.keys.delete(id)
        this.admissions.delete(id)
      }
      return
    }
    // Publish one roster update. The fresh ID invalidates the old mesh,
    // while the original address and roster position stay with the guest.
    if (resumed) {
      if (replaced) this.links.get(replaced.id)?.send({ type: 'bye', kicked: true })
      this.remove(resumed.id, true)
    }
    this.update({
      members: next,
      progress: '',
      ...(this.state.issue && { issue: undefined, error: '' }),
    })
    this.trace.record('admission.welcome', link)
    this.enable(link)
    if (!slot) this.message(roomNotice('{name} 加入了房间', { name: guest.name }))
    this.syncRoster()
  }
  private list(members = this.state.members) {
    // A broken host leg is not a revocation. Keep admitted members in the
    // signed-in roster during their reconnect grace period so their healthy
    // peer links survive. Removal, kick and reservation expiry still prune it.
    return members.map(({ id, name, ip, accountId, silenced }) => ({
      id,
      name,
      ip,
      accountId,
      silenced,
      admission: this.admissions.get(id),
      key: this.keys.get(id),
    }))
  }
  private syncRoster(target?: Link) {
    const packet = {
      type: 'roster',
      list: this.list(),
      ...(this.options.admission && { name: this.state.name, max: this.state.max }),
    }
    for (const link of target ? [target] : this.links.values()) {
      if (link.active && this.member(link.peer)?.status === 'connected' && !link.send(packet))
        queueMicrotask(() => this.failed(link))
    }
  }
  private roster(list: unknown, name?: unknown, max?: unknown, locked?: unknown) {
    if (!Array.isArray(list) || list.length < 2 || list.length > 12 || list[0].id !== this.owner)
      return invalid()
    if (
      (name !== undefined || this.options.admission) &&
      (typeof name !== 'string' ||
        !name.trim() ||
        name.length > 48 ||
        typeof max !== 'number' ||
        !Number.isInteger(max) ||
        max < list.length ||
        max > 12)
    )
      return invalid()
    const ids = new Set<string>(),
      ips = new Set<string>()
    const prefix = subnet(list[0].ip)
    if (
      !/^10\.(\d{1,3})\.(\d{1,3})\.$/.test(prefix) ||
      prefix.split('.').some((v: string) => +v > 255 || /^0\d/.test(v))
    )
      return invalid()
    const members = list.map(({ id, ip, name, key, accountId, silenced, admission }, index): Member => {
      if (
        typeof id !== 'string' ||
        !/^[A-Za-z0-9_-]{22}$/.test(id) ||
        ids.has(id) ||
        ips.has(ip) ||
        typeof ip !== 'string' ||
        !ip.startsWith(prefix) ||
        !/^(?:[1-9]|1[012])$/.test(ip.slice(prefix.length)) ||
        (index > 0 &&
          (typeof key !== 'string' || key.length !== 87 || (this.keys.has(id) && this.keys.get(id) !== key)))
      )
        return invalid()
      const previous = this.member(id) ?? (id === this.offlineHost?.id ? this.offlineHost : undefined)
      if (previous && previous.ip !== ip) return invalid()
      if (this.options.admission) {
        if (
          typeof accountId !== 'string' ||
          !accountId ||
          accountId.length > 128 ||
          (index === 0 && accountId !== this.options.admission.hostId) ||
          (index > 0 && (typeof admission !== 'string' || !/^[\w-]{22}$/.test(admission))) ||
          (id === this.state.me && accountId !== this.options.admission.userId) ||
          (previous && previous.accountId !== accountId) ||
          (silenced !== undefined && typeof silenced !== 'boolean')
        )
          return invalid()
      }
      ids.add(id)
      ips.add(ip)
      return {
        ...(previous ?? {
          ...defaultFlags,
          ...profile({ name, avatar: '' }),
          id,
          ip,
          status: 'connecting',
          ...(id === this.state.me && { ...this.me, status: 'connected' as const }),
        }),
        ...(this.options.admission && { accountId, silenced: !!silenced || this.centerMuted.has(id) }),
      }
    })
    if (!ids.has(this.state.me)) return invalid()
    for (const member of this.state.members) if (!ids.has(member.id)) this.remove(member.id)
    for (const id of this.departed) if (!ids.has(id)) this.departed.delete(id)
    for (const item of list.slice(1)) {
      if (this.departed.has(item.id)) continue
      if (item.id !== this.state.me) this.keys.set(item.id, item.key)
      if (this.options.admission) this.admissions.set(item.id, item.admission)
    }
    if (this.options.admission)
      this.coordinatorMuted = new Set(list.filter((m) => m.silenced).map((m) => m.id))
    if (this.state.members.length)
      for (const member of members)
        if (!this.member(member.id) && !this.departed.has(member.id))
          this.message(roomNotice('{name} 加入了房间', { name: member.name }))
    // Restore authority only after validating the complete roster on the
    // pinned host's authenticated link, never from a peer announcement.
    if (this.offlineHost && this.options.admission) this.message(roomNotice('房间连接已恢复。'))
    this.offlineHost = undefined
    this.unreachableSince.clear()
    this.update({
      host: members[0].id,
      members: members
        .filter((m) => !this.departed.has(m.id))
        .map((m) => ({
          ...(this.member(m.id) ?? m),
          ...(this.options.admission && {
            accountId: m.accountId,
            playerId: m.accountId && this.options.admission.playerIdOf?.(m.accountId),
            silenced: m.silenced,
          }),
        })),
      ...(typeof name === 'string' && { name, max: Number(max), locked: !!locked }),
    })
    if (this.options.admission) for (const m of members) this.enforceMute(m.id, !!m.silenced)
    function invalid(): never {
      throw Error(t('成员信息无效'))
    }
  }
  private sendPaths() {
    const survey = this.survey
    if (!survey || survey.until < Date.now()) return
    const paths = [...this.links.values()]
      .filter(
        (link) =>
          link.active && link.peer !== this.state.host && this.member(link.peer)?.status === 'connected',
      )
      .map((link) => link.peer)
    const direct = paths.filter((id) => !this.links.get(id)?.turn)
    this.links.get(this.state.host)?.send({ type: 'directPeers', token: survey.token, paths, direct })
  }

  private syncWithHost(link: Link) {
    clearTimeout(this.waitingForHost)
    this.waitingForHost = undefined
    this.rosterDeadline = Date.now() + 35_000
    this.update({ progress: '' })
    link.send({ type: 'sync' })
  }

  async chooseSuccessor() {
    const admission = this.options.admission
    if (!admission || !this.hosting || this.state.phase !== 'connected' || this.succession) return
    this.stopSharing()
    this.succession = new CoordinatorSurvey(() =>
      this.state.members.flatMap((member) => {
        const link = this.links.get(member.id)
        const key = this.keys.get(member.id)
        if (
          !member.accountId ||
          member.accountId === admission.userId ||
          !key ||
          member.status !== 'connected' ||
          !link?.active ||
          link.closed ||
          link.key !== key ||
          link.control.readyState !== 'open'
        )
          return []
        return [
          { member, key, turn: link.turn, survey: (token: string) => link.send({ type: 'survey', token }) },
        ]
      }),
    )
    return this.succession.choose()
  }

  // Only RoomLease invokes this after the center confirms the epoch,
  // signed-in device, successor key, and surviving membership. An offline
  // peer may receive the new lease before the old host's bye or after it.
  follow(a: Assignment) {
    const admission = this.options.admission
    const old = this.owner
    if (!admission || !old || this.hosting || !this.route || this.state.phase !== 'connected') return false
    const members = continuation(a, this.state.members, old, this.state.me, this.keys)
    if (!members) return false
    const [next, ...others] = members
    const route = a.invite ? parseSignalInvite(a.invite) : { url: this.route.url, code: '' }
    if (typeof route === 'string' || !this.permittedEntry(route.url)) return false
    const keep = new Set(members.map((m) => m.id))
    this.abortMeshGrants()
    this.clearWarm()
    this.meshEpoch++
    this.trace.record('room.epoch')
    for (const upgrade of this.upgrades.values()) this.discard(upgrade)
    this.survey = undefined
    clearTimeout(this.joinTimer)
    this.guest?.stop()
    this.guest = undefined
    for (const timer of this.lost.values()) clearTimeout(timer)
    this.lost.clear()
    this.unreachableSince.clear()
    for (const link of this.pending) if (!link.mesh || !keep.has(link.peer)) this.discard(link)
    for (const { id } of this.state.members) if (!keep.has(id)) this.remove(id)
    if (this.offlineHost) {
      // detachHost already hid this member from the roster, but its socket
      // may still be waiting for ICE recovery when the new lease arrives.
      const former = this.links.get(old)
      if (former) this.discard(former)
      this.files.forget(old)
      this.keys.delete(old)
      this.offlineHost = undefined
    }
    this.departed.clear()
    admission.hostId = a.hostId
    admission.invite = a.invite
    this.centerMuted.clear()
    this.coordinatorMuted.clear()
    this.route = a.hosting ? undefined : route
    this.update({ host: next.id, members, progress: '', error: '' })
    for (const m of members) this.enforceMute(m.id, !!m.silenced)
    if (a.hosting) {
      // The old entry came from the center on joining, never from a peer.
      // Reuse only the verified node address and rotate the room secret.
      this.node = route.url
      this.options = { ...this.options, server: route.url, directory: undefined, lan: '' }
      this.update({ signalUrl: route.url, manualOnly: false, publicSignals: false })
      for (const { id } of others) {
        const link = this.links.get(id)
        if (link?.active) this.source.set(link, 'code')
        else this.reserve(id)
      }
      this.rotate()
      this.syncRoster()
    } else {
      this.resumeMesh()
      const link = this.links.get(next.id)
      if (link?.active) this.syncWithHost(link)
      else {
        if (link) this.discard(link)
        this.detachHost()
        if (route.code) this.connect()
      }
    }
    if (!this.offlineHost) this.message(roomNotice('房间连接已恢复。'))
    return true
  }

  // This runs only on the previous host's admitted, ordered DTLS channel.
  // Never accept a new address, password or device identity from this packet.
  private handoff(old: Link, packet: Record<string, unknown>) {
    const { host, token, salt } = packet
    if (typeof host === 'string' && this.departed.has(host)) {
      // The proposed successor left before the old host noticed.
      this.route = undefined
      return this.failed(old)
    }
    const next = typeof host === 'string' && this.member(host)
    if (
      !next ||
      next.id === old.peer ||
      typeof token !== 'string' ||
      !/^[\w-]{22}$/.test(token) ||
      (salt !== undefined && (typeof salt !== 'string' || !/^[\w-]{22}$/.test(salt)))
    )
      throw Error()
    const elected = next.id === this.state.me
    const key = this.keys.get(next.id)
    if (!elected && !key) throw Error()
    const route =
      this.route && (packet.route === 'code' || packet.route === 'lanCode') ? packet.route : undefined
    const url = route === 'code' ? this.route?.url : route === 'lanCode' ? this.options.lan : ''
    old.send({ type: 'acceptedHost', token })
    this.abortMeshGrants()
    this.survey = undefined
    this.clearWarm()
    this.meshEpoch++
    this.trace.record('room.epoch')
    for (const upgrade of this.upgrades.values()) this.discard(upgrade)
    this.guest?.stop()
    this.guest = undefined
    clearTimeout(this.joinTimer)
    for (const timer of this.lost.values()) clearTimeout(timer)
    this.lost.clear()
    this.unreachableSince.clear()
    if (elected) this.departed.clear()
    if (this.offlineHost) {
      this.discard(old)
      this.keys.delete(old.peer)
      this.offlineHost = undefined
    } else this.remove(old.peer)
    const members = this.state.members.filter((m) => m.id !== next.id)
    // Keep admitted links, audio tracks, game IPs and remote device keys.
    this.update({
      host: next.id,
      members: [this.member(next.id)!, ...members],
      phase: 'connected',
      progress: '',
      error: '',
    })
    this.message(
      elected
        ? roomNotice('你已接任房主，可以继续邀请队友')
        : roomNotice('{name} 已接任房主', { name: next.name }),
    )
    if (elected) {
      this.route = undefined
      const server = route === 'code' && url ? url : ''
      const directory =
        server && packet.directory === true && permittedNode(this.options.center ?? OFFICIAL, server)
          ? this.options.directory
          : undefined
      this.options = { ...this.options, server, directory, lan: route === 'lanCode' ? this.options.lan : '' }
      this.node = server || undefined
      this.update({
        signalUrl: server,
        manualOnly: !url,
        publicSignals: !!directory || (!!this.options.signalTicket && server === this.options.center),
      })
      const peers = new Set(Array.isArray(packet.peers) ? packet.peers : [])
      for (const { id } of members) {
        const link = this.links.get(id)
        if (link && route && url && peers.has(id)) this.source.set(link, route)
        if (!link?.active) this.reserve(id)
      }
      this.rotate(salt)
      this.syncRoster()
      return
    }
    // A LAN hub may have lived on the departing player's PC. Never send
    // new credentials to that host or follow a replacement URL from a peer.
    if (!route || (route === 'lanCode' && this.route?.url !== this.options.lan)) this.route = undefined
    else if (this.route) this.route.code = '' // never reconnect using the retired host's invitation
    this.resumeMesh()
    const link = this.links.get(next.id)
    if (link?.active) return this.syncWithHost(link)
    this.update({ progress: t('正在连接新房主…') })
    // The departing host might have been the only path. Let an in-flight
    // direct connection finish, then try the previously approved service.
    this.waitingForHost = window.setTimeout(
      () => {
        this.waitingForHost = undefined
        if (this.done || this.state.host !== next.id || this.links.get(next.id)?.active) return
        const pending = this.links.get(next.id)
        if (pending) this.discard(pending)
        this.detachHost()
        if (this.route?.code) this.connect()
      },
      this.route && salt ? 2000 : 25_000,
    )
    if (salt && this.route) {
      const route = this.route
      void codeFor(salt, key)
        .then((code) => {
          if (this.route === route && !route.code) route.code = code
        })
        .catch(() => {})
    }
  }

  private reserve(id: string) {
    clearTimeout(this.lost.get(id))
    this.lost.set(
      id,
      window.setTimeout(() => this.remove(id), reconnectGraceMs),
    )
  }

  private detachHost() {
    const host = this.member(this.state.host)
    if (!host || this.hosting || this.offlineHost) return
    this.abortMeshGrants()
    this.offlineHost = {
      ...host,
      gameGeneration: ++this.gameGeneration,
      status: 'connected',
      path: undefined,
      via: undefined,
      viaSecond: undefined,
      jitter: undefined,
      ping: undefined,
      loss: undefined,
      family: undefined,
      relayPing: undefined,
    }
    this.survey = undefined
    this.clearWarm()
    this.meshEpoch++
    this.trace.record('room.epoch')
    for (const upgrade of this.upgrades.values()) this.discard(upgrade)
    this.relay.drop(host.id, true)
    if (this.links.get(host.id)?.active) this.listen(host.id, null)
    this.update({
      host: '',
      members: this.state.members.filter((m) => m.id !== host.id),
      phase: 'connected',
      progress: '',
      error: '',
    })
    this.message(
      this.options.admission
        ? roomNotice('房间正在重新连接，已连上的队友可以继续玩。')
        : roomNotice('房主已离线，房间保留。'),
    )
    this.relay.sync()
  }

  // Exhausting a recovery attempt ends just that attempt. Initial admission
  // failures, explicit removal and invalid authoritative rosters stay fatal.
  private connectionFailed(error: string, issue?: ConnectionIssue) {
    if (!this.offlineHost) return this.close(error, issue)
    clearTimeout(this.joinTimer)
    this.guest?.stop()
    this.guest = undefined
    for (const link of this.pending) if (link.peer === this.owner) this.discard(link)
    this.update({ error: '', progress: '' })
    if (this.options.admission && this.route?.code) {
      this.joinTimer = window.setTimeout(() => {
        if (this.offlineHost && !this.guest && !this.done) this.connect()
      }, 5000)
    }
  }

  private resumeMesh() {
    this.links.get(this.state.host)?.clearTimeout()
    this.rosterDeadline = Date.now() + 35_000
    const targets = this.state.members.filter(
      ({ id }) =>
        !this.offline &&
        id !== this.state.host &&
        id !== this.state.me &&
        this.keys.has(id) &&
        !this.links.has(id) &&
        !this.lost.has(id) &&
        !this.meshGrants.has(id),
    )
    // New arrivals may overlap or miss the initial warm-up hint. Prepare
    // the answering side as well, while the elected offerers gather.
    if (!this.offlineHost) this.warmMesh(targets.length)
    for (const { id } of targets) if (id > this.state.me) void this.dial(id)
    this.relay.sync()
  }
  private exchangeMesh(id: string, text: string) {
    if (this.offlineHost) return this.relay.exchange(id, text)
    return this.links.get(this.state.host)?.send({ type: 'mesh', id, text })
  }
  private upgradeBlocked(id: string) {
    // Do not interrupt an open save picker or an unanswered file offer.
    return !this.files.canMove(id, this.keys.get(id))
  }
  canShare(id: string) {
    const link = this.links.get(id)
    return !!(
      !this.done &&
      !this.transfer &&
      link?.active &&
      !link.closed &&
      link.pc.connectionState === 'connected' &&
      link.key === this.keys.get(id) &&
      this.member(id)?.status === 'connected' &&
      this.sharingLinks.has(link) &&
      link.screen.readyState === 'open' &&
      link.file.readyState === 'open'
    )
  }
  // Do not put file or video traffic on a teammate's route. Keep the
  // authenticated low-latency session alive while we open a parallel link.
  ensureSharing(id: string): Promise<void> {
    if (this.canShare(id)) return Promise.resolve()
    const pending = this.shareRequests.get(id)
    if (pending) return pending
    const request = this.prepareSharing(id).finally(() => {
      this.shareRequests.delete(id)
      this.shareDenied.delete(id)
    })
    this.shareRequests.set(id, request)
    return request
  }
  private async prepareSharing(id: string) {
    const error = () => new Error(t('暂时无法连接共享线路，语音和游戏仍可继续。'))
    const epoch = this.meshEpoch
    const prior = this.links.get(id)
    const until = Date.now() + 35_000
    let offerer = false
    if (!prior?.active) {
      if (!this.relay.using(id) || this.offlineHost || this.hosting || id === this.owner || this.transfer)
        throw error()
      if (id > this.state.me) {
        // Reuse a live ICE attempt. If the last exchange had no addresses,
        // collect fresh mappings once before asking for a metered connection.
        if (prior && this.emptyMeshAttempt(prior)) this.discard(prior)
        await this.dial(id, 'direct')
        offerer = true
      } else if (!this.relay.exchange(id, 'share')) throw error()
    }
    const answerUntil = Date.now() + 12_000
    let iceUntil: number | undefined
    while (!this.canShare(id)) {
      if (
        this.done ||
        epoch !== this.meshEpoch ||
        !this.member(id) ||
        this.shareDenied.has(id) ||
        Date.now() > until
      )
        throw error()
      const link = this.links.get(id)
      if (!link && !this.relay.using(id)) throw error()
      if (offerer && !link?.turn && !this.meshProgress(link)) {
        // Allow the answerer to gather first, then give ICE (including the
        // delayed IPv4 checks) a short window. Never replace connected ICE.
        if (link?.answerAccepted) iceUntil ??= Date.now() + 4500
        if (!link || this.emptyMeshAttempt(link) || Date.now() >= (iceUntil ?? answerUntil)) {
          if (!this.needTurn(id, 'sharing')) throw error()
          offerer = false
          await this.dial(id, 'sharing')
        }
      }
      await new Promise((resolve) => window.setTimeout(resolve, 125))
    }
    this.update({})
  }
  private retryPeer(id: string) {
    if (this.offline || this.meshGrants.has(id)) return
    if (id <= this.state.me || id === this.owner || this.hosting || this.shareRequests.has(id)) return
    const link = this.links.get(id)
    if (link && (this.meshProgress(link) || !link.mesh || link.turn || !this.relay.using(id))) return
    if ((this.nextUpgrade.get(id) ?? 0) > Date.now()) return
    this.nextUpgrade.set(id, Date.now() + 5000)
    this.meshBackoff.reset(id)
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    if (link) this.discard(link)
    this.directMisses.delete(id)
    void this.dial(id)
  }
  private refreshDiscovery() {
    if (this.done || this.offline || this.options.allowLocal || !this.options.stun.length) return
    refreshStun(this.options.stun, this.discovery.signal)
  }
  // Discovery, expedited retries and the answering peer's cooldown all
  // belong to one adapter generation. Cancel their timers on change or exit.
  private scheduleForNetwork(delay: number, work: () => void) {
    const { signal } = this.discovery
    if (signal.aborted) return
    const cancel = () => clearTimeout(timer)
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      if (!signal.aborted) work()
    }, delay)
    signal.addEventListener('abort', cancel, { once: true })
  }
  private networkChanged = (event?: Event) => {
    if (this.done) return
    this.trace.record('network.change')
    // An adapter change or going offline invalidates anonymous sockets.
    // A repeated 'online' alone can mean the very same route just unblocked.
    // Keep its second port unless the fresh check changes the preferred server.
    if (event?.type !== 'online') this.clearWarm()
    this.discovery.abort()
    this.discovery = new AbortController()
    if (event?.type === 'offline') this.offline = true
    if (event?.type === 'online' || (event?.type === 'change' && navigator.onLine)) this.offline = false
    if (this.offline) return
    // Coalesce the event burst from switching adapters. A host may already
    // have sent an offer on the old route when the notification arrives.
    if (this.guest || this.pending.size || event?.type === 'online') {
      this.scheduleForNetwork(25, () => this.refreshDiscovery())
    }
    // 'online' is stronger than changing Wi-Fi speed estimates. Refresh
    // stale mappings once, without letting repeated events trigger TURN.
    if (event?.type === 'online' && this.guest) {
      for (const link of this.pending) {
        if (
          link.peer === this.owner &&
          link.round === 1 &&
          this.races.get(link)?.size === 1 &&
          !link.channelOpened &&
          !link.directHandshake
        ) {
          // Give the new network a brief head start. The normal race timer
          // stays armed, so this never delays a scheduled attempt or a win.
          const retry = link.retry
          this.scheduleForNetwork(90, () => {
            if (
              !link.closed &&
              !link.channelOpened &&
              !link.directHandshake &&
              !awaitingMapping(this.options.stun) &&
              link.retry === retry
            )
              retry?.()
          })
          break
        }
      }
    }
    if (this.state.phase !== 'connected') return
    this.scheduleForNetwork(600, () => this.refreshNetwork())
  }
  private refreshNetwork() {
    if (this.state.phase !== 'connected') return
    // While the admitted host socket can still resume, a parallel sign-in
    // could expire after its roster returns and close the recovered room.
    if (
      this.options.admission &&
      this.offlineHost &&
      !this.links.get(this.offlineHost.id)?.active &&
      this.route?.code &&
      !this.guest
    )
      this.connect()
    for (const { id } of this.state.members) {
      if (id === this.state.me) continue
      const link = this.links.get(id)
      if (link?.turn && link.active) {
        this.probes.reset(id)
        this.nextUpgrade.delete(id)
        if (id > this.state.me) this.tryDirect(link, true)
        else {
          // The answerer's cooldown starts when the offer arrives, possibly
          // well after the sender's. Do not request a retry we would reject.
          const delay = this.probes.cooldown(id, Date.now())
          const request = () => {
            if (this.liveCarrier(link) && !this.upgrades.has(id)) link.send({ type: 'retryDirect' })
          }
          if (delay) this.scheduleForNetwork(delay, request)
          else request()
        }
      } else if (!link?.active) {
        if (id > this.state.me) this.retryPeer(id)
        else if (this.relay.using(id)) this.relay.exchange(id, 'retry-direct')
      }
    }
  }
  // Signed upgrade messages travel over the live, already admitted channel.
  // Neither a failed probe nor a late answer can replace or close that path.
  private liveCarrier(prior: Link) {
    const id = prior.peer
    return (
      !this.done &&
      !this.transfer &&
      !prior.closed &&
      prior.active &&
      prior.turn &&
      this.links.get(id) === prior &&
      !!this.member(id) &&
      !!prior.key &&
      this.keys.get(id) === prior.key
    )
  }
  private tryDirect(prior: Link, changed = false) {
    const id = prior.peer
    const now = Date.now()
    if (this.offline || !this.liveCarrier(prior)) return
    const pending = this.upgrades.get(id)
    if (pending) {
      // An offer with no candidates can still get a peer-reflexive answer.
      // Only supersede a finished, unanswered offer on a network change.
      if (
        !changed ||
        !this.emptyProbeOffers.has(pending) ||
        pending.answerAccepted ||
        pending.directHandshake ||
        (pending.fastMesh &&
          (pending.pc.iceGatheringState !== 'complete' ||
            candidateSummary(pending.pc.localDescription?.sdp ?? '').families.length > 0)) ||
        pending.pc.signalingState !== 'have-local-offer' ||
        this.switches.has(id)
      )
        return
      this.discard(pending)
      // Keep the probe rate limit. If it blocks this attempt, the next
      // periodic check can retry without waiting for failure backoff.
      this.probes.reset(id)
      this.nextUpgrade.delete(id)
    }
    if ((!changed && now < (this.nextUpgrade.get(id) ?? 0)) || !this.probes.take(id, now, this.upgrades.size))
      return
    this.nextUpgrade.set(id, now + this.probes.delay(id))
    void this.prepareProbe(prior).catch(() => {})
  }
  private async prepareProbe(prior: Link, offer?: Verified) {
    const id = prior.peer
    const epoch = this.meshEpoch
    const link = this.link(id)
    this.upgrades.set(id, link)
    this.trace.record('path.probe', link)
    link.mesh = true
    link.key = prior.key
    link.probeFor = prior.call
    // Always receive signed supplements, even when only the other peer
    // uses STUN. A local opt-out must not initiate discovery on this PC.
    link.fastMesh = !this.options.allowLocal && !!this.options.stun.length
    const current = () =>
      !link.closed && epoch === this.meshEpoch && this.upgrades.get(id) === link && this.liveCarrier(prior)
    const send = (text: string) => current() && prior.send({ type: 'directProbe', text })
    if (offer) {
      link.call = offer.call
      link.expires = offer.expires
    }
    link.timeout(26_000, () => this.discard(link))
    try {
      const text = await this.description('mesh', link, offer, undefined, current)
      if (!send(text)) return this.discard(link)
      if (link.probePending)
        link.updates?.sent(async (packet) => {
          if (!send(packet)) throw Error()
        })
      if (!offer && !link.localCandidates.families.length && !link.ipv6SDP) this.emptyProbeOffers.add(link)
    } catch {
      this.discard(link)
    }
  }
  private async receiveProbe(prior: Link, text: string) {
    const id = prior.peer
    if (!this.liveCarrier(prior)) return
    // The live connection carries these messages, but only the pending
    // direct transport may consume addresses for its own signed call.
    if (text.startsWith('ice:')) {
      const link = this.upgrades.get(id)
      if (
        link &&
        link.probeFor === prior.call &&
        link.key === prior.key &&
        text.startsWith('ice:' + link.call + '.')
      )
        await link.updates?.receive(text)
      return
    }
    const epoch = this.meshEpoch
    const sdp = await this.packet('mesh', text)
    if (
      epoch !== this.meshEpoch ||
      !this.liveCarrier(prior) ||
      sdp.probeFor !== prior.call ||
      sdp.turn ||
      sdp.from !== id ||
      sdp.to !== this.state.me ||
      sdp.room !== this.room ||
      prior.key !== sdp.key
    )
      return
    const link = this.upgrades.get(id)
    if (sdp.type === 'answer') {
      if (link) await this.acceptFor(link, sdp)
      return
    }
    if (link || id > this.state.me || !this.probes.take(id, Date.now(), this.upgrades.size)) return
    await this.prepareProbe(prior, sdp)
  }
  private clearHelperUpgrade(link: Link) {
    const pending = this.helperUpgrades.get(link.peer)
    if (pending?.link !== link) return
    clearInterval(pending.timer)
    this.helperUpgrades.delete(link.peer)
  }
  private upgradeHelper(link: Link, prior: string) {
    const id = link.peer,
      epoch = this.meshEpoch
    if (this.helperUpgrades.has(id) || this.keys.get(id) !== link.key) return this.discard(link)
    link.clearTimeout()
    const live = () =>
      !this.done &&
      !this.transfer &&
      epoch === this.meshEpoch &&
      this.links.get(id) === link &&
      this.member(id) &&
      this.keys.get(id) === link.key &&
      !link.closed &&
      link.control.readyState === 'open'
    const finish = () => {
      this.clearHelperUpgrade(link)
      this.enable(link)
      if (id === this.state.host) this.syncWithHost(link)
      else if (this.hosting) this.syncRoster()
    }
    const transaction = new PathSwitch({
      call: link.call,
      prior,
      coordinator: this.state.me < id,
      nonce,
      send: (packet) => link.send(packet),
      activate: () => this.trace.record('path.commit', link),
      stop: (reason) => {
        if (this.helperUpgrades.get(id)?.link !== link) return
        this.trace.record(
          reason === 'drain' ? 'path.drain' : reason === 'abort' ? 'path.abort' : 'path.rollback',
          link,
        )
        if (reason === 'drain' && live()) finish()
        else this.failed(link)
      },
    })
    const timer = window.setInterval(() => {
      if (!live()) return this.failed(link)
      const instance = this.relay.instance(id)
      if (!instance && transaction.committed) return finish()
      if (instance !== prior) return transaction.cancel()
      const game = this.me.game && !!this.member(id)?.game
      transaction.tick(game, !game || this.validateGame(link), this.member(id)?.relayPing)
    }, 120)
    this.helperUpgrades.set(id, { link, transaction, epoch, timer })
  }
  private beginSwitch(link: Link) {
    const id = link.peer
    const prior = this.links.get(id)
    if (
      !prior?.active ||
      !prior.turn ||
      prior.closed ||
      this.switches.has(id) ||
      prior.key !== link.key ||
      !link.key ||
      link.key !== this.keys.get(id)
    )
      return this.discard(link)
    link.clearTimeout()
    const epoch = this.meshEpoch
    const transaction = new PathSwitch({
      call: link.call,
      prior: prior.call,
      coordinator: this.state.me < id,
      nonce,
      send: (packet, both) => {
        if (this.upgrades.get(id) !== link) return
        link.send(packet)
        if (both) prior.send(packet)
      },
      activate: () => this.trace.record('path.commit', link),
      stop: (reason) => {
        const active = this.switches.get(id)
        if (active?.next !== link) return
        this.trace.record(
          reason === 'drain' ? 'path.drain' : reason === 'abort' ? 'path.abort' : 'path.rollback',
          link,
        )
        if (reason === 'drain') active.draining = true
        else this.discard(link)
      },
    })
    const check = () => {
      const active = this.switches.get(id)
      if (active?.next !== link) return
      if (
        this.done ||
        this.transfer ||
        epoch !== this.meshEpoch ||
        this.links.get(id) !== prior ||
        !this.member(id) ||
        this.keys.get(id) !== link.key ||
        link.closed ||
        link.control.readyState !== 'open'
      )
        return this.discard(link)
      // An unanswered file offer still owns its original channel, not the
      // game route. Keep that reference until the user decides or leaves.
      if (active.draining) {
        if (!this.upgradeBlocked(id)) this.useDirect(link)
        return
      }
      const game = this.me.game && !!this.member(id)?.game
      const ready = game && this.validateGame(link)
      if (ready && !active.gameReady) this.trace.record('game.ready', link)
      active.gameReady = ready
      transaction.tick(game, !game || ready, this.member(id)?.ping)
    }
    this.switches.set(id, {
      prior,
      next: link,
      transaction,
      epoch,
      timer: window.setInterval(check, 120),
      draining: false,
    })
    check()
  }
  private validateGame(link: Link) {
    return (
      link.game.readyState === 'open' &&
      this.gameDelivery.validate(link.peer, link, (bytes) => this.writeGame(link, bytes))
    )
  }
  private clearSwitch(id: string) {
    clearInterval(this.switches.get(id)?.timer)
    this.switches.delete(id)
  }
  private useDirect(link: Link) {
    const id = link.peer
    const prior = this.links.get(id)
    // Only a confirmed transaction may retire the original transport.
    if (
      !prior?.turn ||
      this.upgrades.get(id) !== link ||
      this.switches.get(id)?.epoch !== this.meshEpoch ||
      !prior.active ||
      prior.closed ||
      this.transfer ||
      !this.member(id) ||
      !link.key ||
      prior.key !== link.key ||
      this.keys.get(id) !== link.key
    )
      return this.discard(link)
    this.clearSwitch(id)
    this.upgrades.delete(id)
    const source = this.source.get(prior)
    if (source) this.source.set(link, source)
    // Games already use the new channel; migrate the remaining references.
    const previous = this.sharingLinks.delete(prior) ? prior.screen : undefined
    this.files.detach(id)
    this.connections.release(prior)
    // Draining game traffic does not mean the peer has moved its screen
    // and files yet. Stop sending here, but keep the old channels open
    // until the peer confirms the move on this exact direct connection.
    this.retiring.set(link, prior)
    prior.retire(() => this.releaseRetired(link))
    this.enable(link, previous)
    link.send({ type: 'pathMoved', call: link.call, prior: prior.call })
    if (id === this.state.host) this.syncWithHost(link)
    else if (this.hosting) this.syncRoster()
  }
  private releaseRetired(link: Link) {
    const prior = this.retiring.get(link)
    if (!prior) return
    this.retiring.delete(link)
    this.discard(prior)
  }
  private meshProgress(link?: Link) {
    // iceConnected is historical and also records the independent IPv6
    // attempt. Only a live pair should hold off a new direct connection.
    return link && (link.active || link.channelOpened || link.directHandshake)
  }
  private emptyMeshAttempt(link: Link) {
    return (
      !this.options.allowLocal &&
      !link.turn &&
      !this.meshProgress(link) &&
      link.answerAccepted &&
      !link.localCandidates.families.length &&
      !link.remoteCandidates.families.length
    )
  }
  private needTurn(id: string, purpose?: Verified['turnPurpose']) {
    if (!this.meshTurnEnabled || this.options.allowLocal || this.offlineHost || this.transfer) return false
    const using = this.relay.using(id)
    if (purpose === 'sharing') return using && (id < this.state.me || this.shareRequests.has(id))
    if (this.relay.negotiating(id)) return false
    // Only the offerer ranks alternate routes and detects degradation.
    if (purpose === 'degraded') return using && (id < this.state.me || this.relay.needsFallback(id))
    return !using || this.relay.needsFallback(id)
  }
  private retireMeshTurn(link: Link) {
    const id = link.peer
    const now = Date.now()
    // The coordinator channel is required for membership and handoff, even
    // when another player carries voice and games. Only the offerer retires
    // idle guest-to-guest channels, after both sides can use a healthy route.
    if (!link.mesh || !link.turn || id <= this.state.me || this.hosting || id === this.owner) return false
    if (
      this.offlineHost ||
      this.transfer ||
      this.succession ||
      this.waitingForHost ||
      (this.survey && this.survey.until >= now) ||
      !this.relay.using(id) ||
      this.relay.negotiating(id) ||
      this.relay.nativeVoice(id) ||
      this.relay.needsFallback(id) ||
      this.shareRequests.has(id) ||
      this.files.busyWith(id) ||
      link.file.bufferedAmount ||
      link.screen.bufferedAmount ||
      this.screens.busy(id) ||
      this.state.screen?.available.includes(id)
    ) {
      this.idleTurnSince.delete(link)
      return false
    }
    if (link.active) {
      const since = this.idleTurnSince.get(link) ?? now
      this.idleTurnSince.set(link, since)
      if (now - since < 15_000 || this.upgrades.has(id)) return false
    }
    this.discard(link)
    this.nextTurn.delete(id)
    this.nextUpgrade.delete(id)
    void this.dial(id, 'direct')
    return true
  }
  private async dial(id: string, intent: 'auto' | 'direct' | 'sharing' = 'auto') {
    const prior = this.links.get(id)
    const key = this.keys.get(id)
    const sharing = intent === 'sharing'
    if (
      this.hosting ||
      id === this.owner ||
      this.meshGrants.has(id) ||
      (this.offlineHost && this.member(id)?.path !== 'relay') ||
      (intent === 'auto' && (this.offline || this.lost.has(id) || this.shareRequests.has(id))) ||
      (prior && (!sharing || prior.turn || this.meshProgress(prior))) ||
      !key ||
      this.state.phase !== 'connected'
    )
      return
    let servers: RTCIceServer[] = []
    if (sharing && !this.needTurn(id, 'sharing')) return
    if (
      sharing ||
      (intent === 'auto' &&
        this.directMisses.has(id) &&
        Date.now() >= (this.nextTurn.get(id) ?? 0) &&
        this.needTurn(id))
    ) {
      this.nextTurn.set(id, Date.now() + 45_000)
      const epoch = this.meshEpoch
      servers = await this.meshServers(id, sharing ? 'sharing' : undefined)
      const current = this.links.get(id)
      if (
        epoch !== this.meshEpoch ||
        this.done ||
        this.offline ||
        this.keys.get(id) !== key ||
        (current && current !== prior) ||
        this.meshProgress(current)
      )
        return
      if (sharing) {
        if (!servers.length || !this.needTurn(id, 'sharing')) {
          this.shareDenied.add(id)
          return
        }
        if (current) this.discard(current)
      } else if (!this.needTurn(id)) servers = []
    }
    const link = this.meshLink(id, servers)
    if (link.turn && (sharing || this.relay.needsFallback(id)))
      this.turnPurpose.set(link, sharing ? 'sharing' : 'degraded')
    if (!this.connections.register(link)) return this.discard(link)
    if (!link.turn && this.meshTurnEnabled && !this.nextTurn.has(id))
      this.nextTurn.set(id, Date.now() + 12_000)
    link.timeout(25_000, () => this.failed(link))
    try {
      const text = await this.description('mesh', link)
      if (link.closed) return
      if (link.turn && !this.needTurn(id, this.turnPurpose.get(link))) return this.discard(link)
      if (!this.sendMesh(link, text)) return this.failed(link)
      // Start the remote gathering/response deadline after the offer was sent.
      link.timeout(25_000, () => this.failed(link))
    } catch {
      this.failed(link)
    }
  }
  private async mesh(id: string, text: string) {
    if (this.state.phase !== 'connected' || this.hosting || id === this.owner || !this.member(id)) return
    if (text.startsWith('ice:')) {
      const link = this.links.get(id)
      if (
        link?.fastMesh &&
        !link.closed &&
        !link.active &&
        !this.offlineHost &&
        text.startsWith('ice:' + link.call + '.')
      )
        await link.updates?.receive(text)
      return
    }
    const epoch = this.meshEpoch
    const sdp = await this.packet('mesh', text)
    if (
      sdp.probeFor ||
      epoch !== this.meshEpoch ||
      this.done ||
      this.keys.get(id) !== sdp.key ||
      sdp.room !== this.room ||
      sdp.from !== id ||
      sdp.to !== this.state.me
    )
      return
    const prior = this.links.get(id)
    if (sdp.type === 'answer' && prior) return this.acceptFor(prior, sdp)
    if (sdp.type !== 'offer' || id > this.state.me || this.meshProgress(prior) || prior?.call === sdp.call)
      return
    let servers: RTCIceServer[] = []
    if (sdp.turn) {
      if (!this.needTurn(id, sdp.turnPurpose) || this.meshGrants.has(id)) return
      servers = await this.meshServers(id, sdp.turnPurpose)
      // Credentials can arrive after the direct channel opened, membership
      // changed, or a teammate completed a handshake. Recheck before replacing.
      if (
        epoch !== this.meshEpoch ||
        this.done ||
        this.links.get(id) !== prior ||
        this.keys.get(id) !== sdp.key ||
        this.meshProgress(prior) ||
        !this.needTurn(id, sdp.turnPurpose)
      )
        return
      if (!servers.length) {
        if (sdp.turnPurpose === 'sharing') {
          this.relay.exchange(id, 'share-denied')
          if (this.shareRequests.has(id)) this.shareDenied.add(id)
        }
        return
      }
    }
    if (prior) this.discard(prior)
    const link = this.meshLink(id, servers)
    if (!this.connections.register(link)) return this.discard(link)
    link.call = sdp.call
    link.key = sdp.key
    link.expires = sdp.expires
    link.timeout(25_000, () => this.failed(link))
    try {
      const answer = await this.description('mesh', link, sdp)
      if (link.closed) return
      if (link.turn && !this.needTurn(id, sdp.turnPurpose)) return this.discard(link)
      if (!this.sendMesh(link, answer)) return this.failed(link)
      link.timeout(25_000, () => this.failed(link))
    } catch {
      this.failed(link)
    }
  }

  revoke() {
    if (!this.hosting || this.done || this.transfer) return
    this.rotate()
  }

  private rotate(salt?: string) {
    this.generation++
    for (const link of this.pending) if (!link.mesh) this.discard(link)
    for (const signal of this.signals.values()) signal.stop()
    this.signals.clear()
    this.stopNumber()
    this.update({ code: '', lanCode: '', link: false, progress: '', error: '', signalError: '' })
    if (this.options.directory && !this.options.allowLocal && !this.node) void this.publishPublic()
    else if (this.node || this.options.server)
      void this.publish('code', this.node || this.options.server, salt)
    if (this.options.allowLocal && this.options.lan) void this.publish('lanCode', this.options.lan, salt)
    clearTimeout(this.renewTimer)
    this.renewTimer = window.setTimeout(() => this.revoke(), 6 * 60 * 60_000)
  }

  private async publishPublic() {
    const generation = this.generation
    try {
      // Once a signal node has accepted this room, keep its address even
      // across revocation and reconnection. Guests follow that same node.
      const url =
        this.node ??
        (await chooseNode(
          this.options.directory === 'node' ? this.options.server : undefined,
          this.options.center,
        ))
      if (this.done || generation !== this.generation) return
      await this.publish('code', url)
    } catch (e) {
      if (generation === this.generation) this.update({ error: reason(e), signalError: reason(e) })
    }
  }

  private stopNumber() {
    clearTimeout(this.numberRetry)
    this.published?.stop()
    this.published = undefined
    this.update({ number: '', requests: [], numberError: '' })
  }

  private offerNumber(url: string, code: string) {
    this.stopNumber()
    const channel = publishNumber(
      numberCenter(this.options.center),
      url,
      code,
      (number, requests, error) => {
        if (this.done || this.published !== channel || code !== this.state.code) return
        this.update({ number, requests, numberError: error })
        if (error) this.numberRetry = window.setTimeout(() => this.offerNumber(url, code), 30_000)
      },
      this.options.signalTicket,
    )
    this.published = channel
  }

  // An invitation still has to pass the final admission check. A disconnected
  // member may need a new manual offer or number approval to resume a full room.
  get canInvite() {
    return (
      this.state.members.length < this.state.max ||
      this.state.members.some((m) => m.status === 'reconnecting')
    )
  }
  decide(id: string, allow: boolean) {
    this.published?.reply(id, allow && this.canInvite)
  }
  // Only the guest advances the chain. Keep its last authenticated step
  // even if a local transport fails while installing or gathering an SDP.
  private async signalReply(attempts: Map<string, HostAttempt>, signal: Signal, id: string, packet: string) {
    const attempt = attempts.get(id)
    if (!attempt) return
    if (packet.startsWith('ice:')) return receiveIce(attempt.paths, packet)
    if (packet.startsWith('prepare:')) {
      const { proof, link } = attempt
      const valid = () =>
        !attempt.credentials &&
        attempts.get(id) === attempt &&
        attempt.proof === proof &&
        attempt.link === link &&
        !this.settled.has(attempt.paths) &&
        this.signals.get('code') === signal &&
        attempt.deadline > Date.now() &&
        !link?.closed &&
        !link?.channelOpened &&
        !this.banned.has(proof!.key)
      if (
        !this.options.relayExperiment ||
        attempt.preparing ||
        (!signal.canTurn && !this.options.turn) ||
        !proof ||
        proof.round !== 2 ||
        !link ||
        !valid()
      )
        return
      attempt.preparing = true
      try {
        const binding = { ...proof, room: this.room, to: this.state.me }
        if ((await verifyTurnIntent(binding, proof.key, packet)) && valid())
          attempt.credentials = this.joinServers(signal, id, undefined, link)
      } finally {
        attempt.preparing = false
      }
      return
    }
    const remote = await this.packet('signal', packet)
    const { link, deadline, paths } = attempt
    if (attempts.get(id) !== attempt || this.settled.has(paths) || deadline <= Date.now()) return
    // A lost first answer should not disable the reverse direction. The
    // signed reverse offer is still bound to our unique call, room, expiry,
    // intended recipient and encrypted per-guest mailbox.
    let proof = attempt.proof
    if (
      !proof &&
      link?.round === 1 &&
      remote.round === 2 &&
      remote.type === 'offer' &&
      remote.from !== this.state.me &&
      (!this.keys.has(remote.from) || this.keys.get(remote.from) === remote.key)
    ) {
      proof = { call: link.call, expires: link.expires, round: 1, key: remote.key, from: remote.from }
    }
    // A slow initial answer may arrive after a verified reverse offer.
    // Keep the exact initial socket usable without rolling back the chain.
    if (proof && remote.round === 1 && remote.type === 'answer') {
      if (remote.key !== proof.key || remote.from !== proof.from) return
      const first = [...paths].find((path) => path.round === 1 && path.call === remote.call)
      if (first && !first.closed && !first.answerAccepted) await this.acceptFor(first, remote)
      return
    }
    const retry = () => {
      if (
        this.signals.get('code') !== signal ||
        attempts.get(id) !== attempt ||
        attempt.proof?.call !== remote.call ||
        attempt.link?.channelOpened
      )
        return
      if (attempt.link) this.discard(attempt.link)
      attempt.link = undefined
      return signal.send(id, 'retry:' + remote.call)
    }
    if (!proof) {
      if (
        !link ||
        link.closed ||
        remote.type !== 'answer' ||
        remote.call !== link.call ||
        link.answerAccepted
      )
        return
      if (link.round) {
        const full =
          !this.member(remote.from) &&
          this.state.members.length >= this.state.max &&
          !this.previousGuest(remote.previousMember, remote.key) &&
          !this.deviceSeat(remote.key)
        if (full || this.banned.has(remote.key)) {
          // The encrypted mailbox permits only the host to reply. This
          // negative acknowledgement authorizes nothing and is call-specific.
          this.discard(link)
          return signal.send(id, (full ? 'full:' : 'denied:') + link.call)
        }
      }
      return this.acceptFor(link, remote, attempt).catch(() => {
        if (link.closed) return retry()
      })
    }
    if (
      this.signals.get('code') !== signal ||
      !proof.round ||
      remote.round !== proof.round + 1 ||
      remote.previous !== proof.call ||
      remote.type !== 'offer' ||
      remote.room !== this.room ||
      remote.expires !== proof.expires ||
      remote.to !== this.state.me ||
      remote.from !== proof.from ||
      remote.key !== proof.key ||
      this.banned.has(remote.key) ||
      this.pending.size >= 36
    )
      return
    // Keep the existing checks alive. An older response may be the first
    // to open while we gather addresses in the other direction.
    attempt.proof = retryProof(remote)
    attempt.link = undefined
    try {
      const servers = remote.turn
        ? await (attempt.credentials ?? this.joinServers(signal, id, undefined, link))
        : []
      attempt.credentials = undefined
      if (
        attempts.get(id) !== attempt ||
        attempt.proof.call !== remote.call ||
        this.settled.has(paths) ||
        this.signals.get('code') !== signal ||
        deadline <= Date.now()
      )
        return
      if (remote.turn && !servers.length) return retry()
      const next = (attempt.link =
        remote.round === 2 ? this.takeReverse(link, remote.from) : this.link(remote.from, servers))
      this.race(next, paths)
      this.source.set(next, 'code')
      next.call = remote.call
      next.key = remote.key
      if (remote.previousMember) this.returning.set(next, remote.previousMember)
      next.round = remote.round
      next.previous = remote.previous
      next.expires = remote.expires
      next.timeout(deadline - Date.now(), () => this.discard(next))
      const answer = await this.description('signal', next, remote)
      if (!next.closed) await this.sendDescription(signal, id, next, answer)
    } catch {
      return retry()
    }
  }

  private async publish(route: Route, url: string, salt = nonce()) {
    const generation = this.generation
    try {
      if (this.options.admission && !this.options.allowLocal && !this.permittedEntry(url))
        throw Error(t('邀请服务地址无法用于在线联机，请在网络设置中重新选择'))
      const code = await codeFor(salt)
      if (this.done || generation !== this.generation) return
      const attempts = new Map<string, HostAttempt>()
      const drop = (id: string) => {
        const paths = attempts.get(id)?.paths
        attempts.delete(id)
        if (!paths) return
        for (const link of paths) {
          if (link.channelOpened) continue
          if (link.directHandshake) link.timeout(handshakeGraceMs, () => this.discard(link))
          else this.discard(link)
        }
      }
      const signal = new Signal(endpoint(url), code, true, {
        signalTicket: this.options.signalTicket,
        observe: (event) => this.trace.record(event),
        guestTurn: route === 'code' && this.guestTurn,
        ready: (link) => {
          this.trace.record(signal.canTurn || this.options.turn ? 'turn.eligible' : 'turn.unavailable')
          // A community server can change its landing page and read URL
          // fragments. For those nodes use a client-only invitation instead.
          if (route === 'code' && this.options.directory) this.node = url
          this.update({
            [route]: code,
            ...(route === 'code' && {
              signalUrl: url,
              link:
                link &&
                url.startsWith('wss:') &&
                (!this.options.directory || url === (this.options.center ?? OFFICIAL)),
            }),
            error: '',
          })
          if (
            route === 'code' &&
            (this.options.directory || this.options.signalTicket) &&
            !this.options.admission
          )
            this.offerNumber(url, code)
          // Rotate reconnect credentials only over already admitted DTLS links
          // on the matching route. A LAN user never learns the WAN code.
          for (const link of this.links.values())
            if (link.active && this.source.get(link) === route && !link.send({ type: 'refresh', text: code }))
              this.failed(link)
        },
        peer: (id) => {
          if (this.pending.size - this.secondPort.size >= 12 || attempts.has(id)) return
          if (route === 'code') this.refreshDiscovery()
          const link = this.link()
          if (route === 'code' && !this.options.allowLocal) link.round = 1
          this.source.set(link, route)
          link.timeout(40_000, () => this.discard(link))
          const attempt: HostAttempt = { link, deadline: Date.now() + 40_000, paths: new Set() }
          this.race(link, attempt.paths)
          attempts.set(id, attempt)
          void this.description('signal', link, undefined, salt)
            .then((text) => {
              if (link.closed) return
              if (link.round) {
                this.warmReverse(link)
                attempt.deadline = Date.now() + punchBudgetMs + 5000
                link.timeout(punchBudgetMs + 5000, () => this.discard(link))
              }
              return this.sendDescription(signal, id, link, text)
            })
            .catch((e) => {
              if (!link.closed) this.update({ error: reason(e) })
              this.discard(link)
            })
        },
        message: (id, packet) => {
          void this.signalReply(attempts, signal, id, packet).catch(() => {
            // Ignore invalid or stale replies without aborting a genuine one.
          })
        },
        drop,
        error: (text) => {
          for (const id of attempts.keys()) drop(id)
          if (route === 'code') {
            this.stopNumber()
            const center = this.options.center ?? OFFICIAL
            if (
              !this.node &&
              this.options.directory === 'auto' &&
              url !== center &&
              !(url.startsWith('wss:') && center.startsWith('ws:'))
            ) {
              signal.stop()
              void this.publish('code', center)
              return
            }
          }
          this.update({
            [route]: '',
            ...(route === 'code' && { link: false }),
            error: this.options.admission
              ? t('{error}，正在重试。', { error: text })
              : t('正在重新连接，请稍候…'),
          })
        },
      })
      this.signals.set(route, signal)
    } catch (e) {
      this.update({ error: reason(e) })
    }
  }

  // The account service can republish an entrance under the same lease
  // while we are offline. Keep all peer links and the host's pinned key.
  refreshEntry(invite: string) {
    if (!this.options.admission || !this.offlineHost || this.state.phase !== 'connected') return
    const route = parseSignalInvite(invite)
    if (
      typeof route === 'string' ||
      !this.permittedEntry(route.url) ||
      (this.route?.url === route.url && this.route.code === route.code)
    )
      return
    this.route = route
    // Remember a rotated entry for a genuine failure during host recovery.
    if (this.links.get(this.offlineHost.id)?.active) return
    // Do not abort admission for an authenticated link that already opened.
    for (const link of this.pending) if (link.peer === this.owner && link.channelOpened) return
    for (const link of this.pending) if (link.peer === this.owner) this.discard(link)
    this.connect()
  }

  private connect() {
    if (this.done || !this.route) return
    const route = this.route
    this.guest?.stop()
    this.refreshDiscovery()
    clearTimeout(this.joinTimer)
    let current: Link | undefined
    let advancing: Link | undefined
    let started = false
    let epoch = 0
    let deadline = 0
    let race: JoinRace | undefined
    let attemptedRelay = false
    let relayMiss: RelayMiss | undefined
    const paths = new Set<Link>()
    const expire = () => {
      if (this.guest !== signal) return
      this.trace.record('signal.timeout', current)
      if (this.options.admission)
        return this.connectionFailed(t('暂时无法加入房间，请检查连接后从房间列表重试。'))
      // A late direct attempt can outlive a failed relay. Don't report the
      // older socket's missing answer as the reason the entire join failed.
      if (attemptedRelay && !current?.channelOpened && !current?.iceConnected) {
        const issue = relayFailure()
        return this.connectionFailed(issue.title, issue)
      }
      const issue =
        current?.inviteStatus && !this.options.allowLocal
          ? explainFailure(current, false, false, relayMiss)
          : undefined
      const timeout = deadline
        ? t('连接超时。请双方检查网络后重新邀请。')
        : t('未收到房主的邀请，请确认邀请有效且房主在线。')
      this.connectionFailed(issue?.title ?? (this.state.error || timeout), issue)
    }
    this.joinTimer = window.setTimeout(expire, signalWaitMs)
    this.update({ progress: t('正在寻找房间…') })

    const directProgress = () => [...paths].some((path) => path.directHandshake)
    // A failed last offer (e.g. a relay without a usable allocation) must
    // not tear down older direct attempts that are still checking.
    const finishAttempt = (error?: string) => {
      if (this.guest !== signal || this.settled.has(paths)) return
      const remaining = deadline - Date.now()
      const checking = [...paths].filter(
        (path) =>
          !path.closed && !path.turn && path !== current && (path.directHandshake || path.waitingForIce),
      )
      if (remaining <= 0 || !checking.length)
        return error && !attemptedRelay ? this.connectionFailed(error) : expire()
      if (current) this.discard(current)
      current = checking.at(-1)
      for (const path of checking) path.retry = () => {}
      clearTimeout(this.joinTimer)
      this.joinTimer = window.setTimeout(expire, Math.min(remaining, lateDirectGraceMs))
      this.update({ progress: t('正在连接队友…') })
    }

    // Keep the same WebSocket session for all three attempts. A fresh RTCPeerConnection
    // on each attempt gives both sides new ICE credentials and NAT mappings.
    const reverse = async (id: string, prior: Link) => {
      if (prior.closed || prior.channelOpened || prior !== current || advancing === prior) return
      if (!race?.canAdvance) return expire()
      advancing = prior
      prior.clearTimeout()
      prior.retry = () => {}
      const token = epoch
      const live = () =>
        !prior.closed &&
        !prior.channelOpened &&
        prior === current &&
        token === epoch &&
        this.guest === signal &&
        !this.settled.has(paths)
      let servers: RTCIceServer[] = []
      if (prior.round === 2 && (this.options.turn || signal.canTurn)) {
        // Give a working direct pair time to finish its secure handshake.
        // No TURN credentials, allocation or payload are needed if it wins.
        const grace = () => new Promise((resolve) => window.setTimeout(resolve, handshakeGraceMs))
        const waited = directProgress()
        if (waited) await grace()
        if (!live()) return
        if (!race.relay()) return expire()
        if (this.options.relayExperiment && prior.answerAccepted && prior.key) {
          const intent = await turnIntent(
            {
              room: this.room,
              to: prior.peer,
              from: this.state.me,
              call: prior.call,
              expires: prior.expires,
            },
            prior.key,
          )
          if (!live()) return
          await signal.send(id, intent)
          if (!live()) return
        }
        servers = await this.joinServers(
          signal,
          id,
          (reason) => {
            if (live()) relayMiss = reason
          },
          prior,
        )
        if (!waited && servers.length && live() && directProgress()) await grace()
        if (!live()) return
      }
      const attempts = prior.round === 1 ? 2 : 3
      if (!race.next(attempts)) return expire()
      const prepare = async (ice: RTCIceServer[]) => {
        if (ice.length && this.guestTurn) attemptedRelay = true
        prior.clearTimeout()
        const next = (current =
          prior.round === 1 ? this.takeReverse(prior, prior.peer) : this.link(prior.peer, ice))
        this.race(next, paths)
        prior.retry = () => this.discard(prior)
        next.round = attempts
        this.trace.record('path.probe', next, { attempt: race?.count })
        next.previous = prior.call
        next.key = prior.key
        next.expires = prior.expires
        next.remoteCandidates = prior.remoteCandidates
        this.update({
          progress: next.turn
            ? t('正在尝试其他连接方式…')
            : next.round === 2 || this.options.admission
              ? t('暂时没连上，正在换个方式尝试（{attempts}/3）…', { attempts })
              : t('正在重新连接房主（3/3）…'),
        })
        return { next, offer: await this.description('signal', next) }
      }
      let ready: Awaited<ReturnType<typeof prepare>>
      try {
        ready = await prepare(servers)
      } catch (e) {
        // A failed local TURN gather never reached the peer. Use that same
        // signed round for fresh direct sockets instead of losing a chance.
        if (
          !servers.length ||
          token !== epoch ||
          this.guest !== signal ||
          this.settled.has(paths) ||
          Date.now() >= deadline
        )
          throw e
        if (current !== prior && current) this.discard(current)
        ready = await prepare([])
      }
      const { next, offer } = ready
      if (next.closed || next !== current || token !== epoch || this.guest !== signal) return
      arm(id, next)
      await this.sendDescription(signal, id, next, offer)
    }
    const arm = (id: string, link: Link) => {
      if (link.closed || link.channelOpened || link === advancing || link !== current) return
      if (race?.canAdvance) {
        link.retry = () => {
          void reverse(id, link).catch((e) => {
            if (
              this.guest === signal &&
              !this.settled.has(paths) &&
              (current === link || (current?.previous === link.call && !current.closed))
            )
              finishAttempt(reason(e))
          })
        }
      } else {
        // A final ICE failure can arrive long before the allotted timer.
        // Preserve viable older paths until their short grace expires.
        link.retry = () => finishAttempt()
      }
      // Reversed offers need to allow for gathering on the host first.
      const waitingForAnswer = link.round !== 1 && !link.answerAccepted
      // Race fresh NAT mappings while the previous pair is still checking.
      // Start the second check window only after the signed answer arrives.
      let delay = iceAttemptMs
      let firstGrace = handshakeGraceMs
      if (waitingForAnswer) delay = link.round === 2 ? 2500 : 20_000
      // Only skip the wait when both signed endpoints have no discovery
      // configured. A slow STUN reply must still get its normal grace.
      else if (
        !this.options.stun.length &&
        link.remoteNoDiscovery &&
        !link.localCandidates.families.length &&
        !link.remoteCandidates.families.length &&
        (signal.canTurn || this.options.turn)
      )
        delay = 40
      else if (link.round === 1) {
        const timing = firstCheckTiming(link.localCandidates.families, link.remoteCandidates.families)
        delay = timing.delay
        firstGrace += timing.extraGrace
      } else if (link.round === 2) {
        // Without a relay, give late signed mappings a chance before
        // spending the last direct attempt on another identical socket.
        delay = secondDelay(!!this.options.turn || signal.canTurn, this.options.relayExperiment)
      }
      link.timeout(delay, () => {
        if (this.guest !== signal || current !== link || this.settled.has(paths)) return
        if (link.round === 1 && directProgress()) {
          const spare = this.secondPort.get(link)
          if (spare) this.discard(spare)
          return link.timeout(firstGrace, () => this.failed(link))
        }
        if (race?.canAdvance) return this.failed(link)
        // Plain timeouts have already allowed a full round. Extend once
        // only when a validated direct pair is finishing its handshake.
        if (directProgress()) link.timeout(handshakeGraceMs, expire)
        else expire()
      })
    }
    let prepared: Link | undefined
    const signal = (this.guest = new Signal(route.url, route.code, false, {
      signalTicket: this.options.signalTicket,
      observe: (event) => this.trace.record(event),
      guestTurn: this.guestTurn,
      retryGrace: () => {
        if (!directProgress()) return 0
        // ICE no longer needs the mailbox. Suppress further offers on this
        // dead socket while DTLS finishes or the bounded retry takes over.
        epoch++
        for (const path of paths) {
          path.clearTimeout()
          path.retry = () => {}
        }
        return handshakeGraceMs
      },
      disconnected: () => {
        if (prepared) this.discard(prepared)
        if (this.state.phase !== 'connected' && !this.settled.has(paths)) this.clearWarm()
        prepared = undefined
      },
      ready: () => {
        route.meshTurn = signal.canMeshTurn
        this.trace.record(signal.canTurn || this.options.turn ? 'turn.eligible' : 'turn.unavailable')
        // Both endpoints can gather STUN mappings as soon as the center
        // pairs them. No SDP or address leaves before host verification.
        if (!this.options.allowLocal && this.options.stun.length && (!prepared || prepared.closed)) {
          try {
            prepared = this.link('', undefined, true)
          } catch {
            // WebViews without candidate pooling can still answer normally.
          }
        }
        this.update({
          progress: this.options.admission ? t('正在等待房间响应…') : t('正在等待房主响应…'),
          error: '',
        })
      },
      peer: () => {},
      drop: () => {},
      message: (id, text) => {
        if (text.startsWith('ice:')) return receiveIce(paths, text)
        if (started) {
          const link = current
          if (!link?.round || link.channelOpened || link.closed) return
          if (text === 'full:' + link.call) return this.close(t('房间人数已满'))
          if (text === 'denied:' + link.call)
            return this.close(this.options.admission ? t('你已被移出房间') : t('你已被房主移出房间'))
          if (text === 'retry:' + link.call && !link.answerAccepted) {
            if (link.retry) return link.retry()
            return finishAttempt(
              this.options.admission
                ? t('暂时无法加入房间，请检查连接后从房间列表重试。')
                : t('没能连上房主，请双方检查网络后重新邀请'),
            )
          }
          // If this is a late answer to the previous reverse offer, install
          // it only on its original signed socket. Never restart its timer.
          if (![...paths].some((path) => path.round !== 1 && !path.answerAccepted)) return
          void this.packet('signal', text)
            .then(async (answer) => {
              if (answer.type !== 'answer') return
              const target = [...paths].find((path) => path.call === answer.call && path.round !== 1)
              if (!target || target.closed || target.answerAccepted) return
              try {
                await this.acceptFor(target, answer)
                if (target === current) arm(id, target)
              } catch {
                if (target === current && target.closed) finishAttempt(t('没能确认这次应答，请重新邀请'))
              }
            })
            .catch(() => {}) // Ignore invalid or stale packets.
          return
        }
        started = true
        const token = epoch
        void this.packet('signal', text)
          .then(async (offer) => {
            if (!offer.salt || (await codeFor(offer.salt, offer.key)) !== route.code)
              throw Error(t('邀请与房主身份不匹配'))
            if (token !== epoch || this.guest !== signal) return
            if (!deadline) {
              clearTimeout(this.joinTimer)
              deadline = Date.now() + punchBudgetMs
              this.joinTimer = window.setTimeout(expire, punchBudgetMs)
            }
            race ??= new JoinRace(deadline)
            const attempts = 1
            if (!race.next(attempts)) return expire()
            const { link, packet } = await this.reply(offer, false, () => {
              const warm = prepared
              prepared = undefined
              return this.usePool(warm)
            })
            if (token !== epoch || this.guest !== signal || link.closed) return
            current = link
            this.trace.record('path.probe', link, { attempt: race.count })
            if (link.round) {
              this.race(link, paths)
              this.update({
                progress: this.options.admission
                  ? t('正在连接房间（{attempts}/3）…', { attempts })
                  : t('正在连接房主（{attempts}/3）…', { attempts }),
              })
              arm(id, link)
            }
            await this.sendDescription(signal, id, link, packet)
          })
          .catch((e) => {
            if (this.guest === signal && token === epoch && !this.settled.has(paths))
              this.connectionFailed(reason(e))
          })
      },
      error: (error, rejected) => {
        if (
          current?.channelOpened ||
          [...this.pending].some((link) => link.peer === this.owner && link.channelOpened)
        )
          return signal.stop()
        if ((rejected && !this.offlineHost) || (race && !race.restart())) return this.connectionFailed(error)
        if (race) this.trace.record('signal.restart', current, { attempt: race.count })
        advancing = undefined
        epoch++
        started = false
        relayMiss = undefined
        current = undefined
        for (const link of this.pending) if (link.peer === this.owner) this.discard(link)
        if (!this.offlineHost) this.update({ error, progress: t('正在重新连接邀请服务…') })
      },
    }))
  }

  private failed(link: Link) {
    if (link.closed || this.done) return
    this.trace.record('path.failed', link)
    const switching = this.switches.get(link.peer)
    if (
      switching?.prior === link &&
      switching.epoch === this.meshEpoch &&
      !this.transfer &&
      (switching.transaction.committed || switching.draining) &&
      switching.next.pc.connectionState === 'connected' &&
      this.keys.get(link.peer) === switching.next.key &&
      this.member(link.peer)
    )
      return this.useDirect(switching.next)
    if (this.meshPool.has(link) || [...this.secondPort.values()].includes(link)) return this.discard(link)
    if (this.upgrades.get(link.peer) === link) return this.discard(link)
    // The guest may close the losing channel before its hello reaches the
    // winner. That close must not surface as a failed join on the host.
    if (this.hosting && link.channelOpened && !link.active && (this.races.get(link)?.size ?? 0) > 1)
      return this.discard(link)
    // The guest controls retries. The host keeps the signed attempt until
    // replacement, guest cancellation or its own bounded cleanup timer.
    if (link.round && !link.channelOpened) {
      if (this.hosting) return
      if (link.retry) return link.retry()
    }
    const id = link.peer
    const issue =
      !link.active &&
      link.inviteStatus &&
      !this.options.allowLocal &&
      !this.options.admission &&
      (id === this.owner || (this.hosting && !!id))
        ? explainFailure(link, this.hosting, !this.route && !this.source.has(link))
        : undefined
    this.discard(link)
    if (id === this.owner) {
      if (this.departure) return
      if (link.mesh && !link.active && this.waitingForHost) return
      if (link.active) {
        this.detachHost()
        if (this.route?.code) this.connect()
      } else this.connectionFailed(issue?.title ?? failed(), issue)
    } else if (this.hosting) {
      if (link.active) {
        this.edit(id, { status: 'reconnecting', ping: undefined })
        this.syncRoster()
        this.reserve(id)
      } else
        this.update({
          progress: '',
          error: issue?.title ?? failed(),
          issue: this.source.has(link) ? undefined : issue,
        })
    } else if (this.keys.has(id)) {
      if (link.turn && this.relay.using(id)) {
        if (this.shareRequests.has(id)) this.shareDenied.add(id)
        if (!link.active) this.relay.exchange(id, 'share-denied')
        else if (this.files.busyWith(id)) void this.ensureSharing(id).catch(() => {})
      }
      if (this.member(id)?.path !== 'relay')
        this.edit(id, {
          status: 'reconnecting',
          path: undefined,
          via: undefined,
          viaSecond: undefined,
          jitter: undefined,
          family: undefined,
          ping: undefined,
          loss: undefined,
        })
      this.relay.sync()
      if (link.mesh && !link.turn) {
        this.directMisses.add(id)
        if (!this.nextTurn.has(id)) this.nextTurn.set(id, Date.now() + 8500)
      }
      if (id > this.state.me) this.deferMesh(id)
    }
  }
  private deferMesh(id: string) {
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    if (this.offline) return
    // Back off repeated failed offers independently of direct upgrades.
    // Keep the first eligible TURN attempt on time if it comes sooner.
    this.meshBackoff.failed(id)
    let delay = this.meshBackoff.delay(id)
    if (this.directMisses.has(id) && this.needTurn(id))
      delay = Math.min(delay, Math.max(500, (this.nextTurn.get(id) ?? 0) - Date.now()))
    const timer = window.setTimeout(() => {
      if (this.lost.get(id) !== timer) return
      this.lost.delete(id)
      void this.dial(id)
    }, delay)
    this.lost.set(id, timer)
  }
  private discard(link: Link) {
    if (link.closed) return
    this.pooled.delete(link)
    this.releaseRetired(link)
    this.clearHelperUpgrade(link)
    this.trace.record('path.release', link)
    if (link.turn) this.trace.record('turn.release', link)
    this.meshPool.delete(link)
    const spare = this.secondPort.get(link)
    if (spare) this.discard(spare)
    for (const [first, warm] of this.secondPort) if (warm === link) this.secondPort.delete(first)
    this.races.get(link)?.delete(link)
    this.races.delete(link)
    this.detachSharing(link)
    if (this.upgrades.get(link.peer) === link) {
      this.clearSwitch(link.peer)
      this.upgrades.delete(link.peer)
      this.probes.failed(link.peer)
      this.nextUpgrade.set(link.peer, Date.now() + this.probes.delay(link.peer))
    }
    this.connections.release(link)
    if (link.active) {
      if (this.options.voiceQuality === 'auto') this.updateVoiceLimits()
      if (!link.turn) this.relay.drop(link.peer)
      else this.relay.restoreVoice(link.peer)
      if (!link.turn || !this.relay.using(link.peer)) this.listen(link.peer, null)
      const upgrade = this.upgrades.get(link.peer)
      if (upgrade) this.discard(upgrade)
    }
    link.close()
    if (link === this.manual) this.clearManual()
    if (link === this.request) this.request = undefined
  }
  private clearManual() {
    this.manual = undefined
    this.update({
      invite: '',
      inviteStatus: undefined,
      inviteFamilies: undefined,
      hostResponse: undefined,
      answerDeadline: undefined,
      expires: 0,
      progress: '',
    })
  }
  private remove(id: string, replacing = false) {
    const member = this.member(id)
    if (!member || member.id === this.state.me) return
    this.meshGrants.get(id)?.abort()
    this.meshGrants.delete(id)
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    this.nextUpgrade.delete(id)
    this.nextTurn.delete(id)
    this.directMisses.delete(id)
    for (const pending of this.pending)
      if ((pending.mesh || replacing) && pending.peer === id) this.discard(pending)
    const link = this.links.get(id)
    if (link) this.discard(link)
    this.gameDelivery.forget(id)
    this.firstGame.delete(id)
    this.probes.forget(id)
    this.meshBackoff.forget(id)
    this.trace.member('member.removed', id)
    this.files.forget(id)
    this.relay.drop(id, true)
    this.keys.delete(id)
    this.admissions.delete(id)
    this.centerMuted.delete(id)
    this.coordinatorMuted.delete(id)
    this.unreachableSince.delete(id)
    if (replacing) return
    this.update({ members: this.state.members.filter((m) => m.id !== id) })
    this.message(roomNotice('{name} 离开了房间', { name: member.name }))
    if (this.hosting) this.syncRoster()
  }
  kick(id: string) {
    if (!this.hosting || !this.keys.has(id)) return
    if (this.options.admission) return
    const key = this.keys.get(id)!
    this.banned.add(key)
    for (const [peer, device] of this.keys) {
      if (device !== key) continue
      this.links.get(peer)?.send({ type: 'bye', kicked: true })
      this.remove(peer)
    }
    this.revoke()
  }
  private enforceMute(id: string, silenced: boolean) {
    const remote = this.tracks.get(id)
    if (remote) setVoiceSilenced(remote, silenced)
    const link = this.links.get(id)
    if (link?.active) link.screenAudio.receiver.track.enabled = !silenced
  }
  // Full squad room display only. These public keys were already
  // checked by the center when admitting the guests.
  occupiedDeviceKeys() {
    if (!this.hosting || !this.options.admission) return []
    return this.state.members.flatMap(({ id }) => {
      const key = id !== this.state.me && this.keys.get(id)
      return key ? [key] : []
    })
  }
  // A server response must never govern a new admission that arrived
  // after its request, even if the account, device and peer ID are reused.
  membershipSnapshot() {
    const epoch = this.meshEpoch
    const admitted = new Map(this.admissions)
    const users = new Map(this.state.members.map((m) => [m.id, m.accountId]))
    return (members: { id: string; muted: boolean; playerId?: string }[], devices?: BoundDevice[]) => {
      if (this.done || !this.options.admission || this.meshEpoch !== epoch) return
      for (const { id, accountId, silenced, playerId } of this.state.members) {
        if (!accountId || users.get(id) !== accountId || admitted.get(id) !== this.admissions.get(id))
          continue
        const member = members.find((m) => m.id === accountId)
        // A first coordinator is authenticated by its lease, not a guest
        // proof. Guests of that same account still need their own binding.
        const authorized =
          member &&
          (!devices ||
            id === this.state.me ||
            id === this.owner ||
            devices.some((d) => d.userId === accountId && d.deviceKey === this.keys.get(id)))
        if (!authorized) {
          if (this.hosting) this.moderate(accountId, 'kick', id)
          else this.peerLeft(id)
          continue
        }
        if (member.playerId && member.playerId !== playerId) this.edit(id, { playerId: member.playerId })
        if (this.hosting) {
          if (!!silenced !== member.muted) this.moderate(accountId, member.muted ? 'mute' : 'unmute', id)
          continue
        }
        // A stale roster cannot undo the center's mute, and a delayed
        // center response cannot undo a more recent coordinator mute.
        if (member.muted) this.centerMuted.add(id)
        else this.centerMuted.delete(id)
        const muted = member.muted || this.coordinatorMuted.has(id)
        if (!!silenced !== muted) {
          this.enforceMute(id, muted)
          this.edit(id, { silenced: muted })
        }
      }
    }
  }
  moderate(accountId: string, action: 'mute' | 'unmute' | 'kick', peerId?: string) {
    if (!this.options.admission || !this.hosting || this.done || !accountId) return
    let changed = false
    for (const member of this.state.members) {
      if (member.accountId !== accountId || (peerId && member.id !== peerId)) continue
      if (action === 'kick') {
        if (member.id === this.state.me) continue
        this.links.get(member.id)?.send({ type: 'bye', kicked: true })
        this.remove(member.id)
      } else {
        const silenced = action === 'mute'
        if (!!member.silenced === silenced) continue
        this.enforceMute(member.id, silenced)
        this.edit(member.id, { silenced })
      }
      changed = true
    }
    if (changed) this.syncRoster()
  }
  private broadcast(packet: { type: string; [key: string]: unknown }) {
    let sent = this.relay.broadcast(packet)
    for (const link of this.links.values())
      if (
        link.active &&
        link.peer !== this.offlineHost?.id &&
        !(link.turn && this.relay.using(link.peer) && packet.type !== 'bye') &&
        link.send(packet)
      )
        sent++
    return sent
  }
  send(input: string) {
    const text = input.trim()
    if (!text || text.length > 2000 || this.state.phase !== 'connected') return
    this.post(text)
  }
  async sendImage(file: File) {
    if (this.state.phase !== 'connected') return
    if (!this.budget.current.imageBytes) throw Error(t('网络拥挤，请稍后再发送图片。'))
    const image = await chatImage(file, this.budget.current.imageBytes)
    if (image.length > this.budget.current.imageBytes) throw Error(t('网络拥挤，请稍后再发送图片。'))
    if (!this.done) this.post('', image)
  }
  private post(text: string, image?: string) {
    if (this.member(this.state.me)?.silenced) return this.update({ error: t('你已被禁言') })
    const id = nonce()
    const sent = this.broadcast({ type: image ? 'image' : 'chat', text, image, id })
    this.message(text, this.state.me, id, image)
    if (sent < this.state.members.length - 1) this.message(roomNotice('部分成员未连通，未收到这条消息'))
  }
  recall(id: string) {
    if (this.state.phase !== 'connected' || !this.withdraw(this.state.me, id)) return
    const sent = this.broadcast({ type: 'recall', id })
    if (sent < this.state.members.length - 1)
      this.message(roomNotice('部分队友未连通，他们可能仍能看到原消息'))
  }
  flags(change: Partial<Flags>) {
    const updated = flags({ ...this.me, ...change })
    if (updated.game !== this.me.game) this.gameDelivery.resetProbes()
    this.me = { ...this.me, ...updated }
    this.edit(this.state.me, updated)
    this.broadcast({ type: 'flags', user: updated })
  }
  profile(input: Profile) {
    const updated = profile(input)
    this.me = { ...this.me, ...updated }
    this.edit(this.state.me, updated)
    this.broadcast({ type: 'user', user: this.me })
  }
  private gameAllowed(id: string) {
    const peer = this.member(id)
    return !this.done && id !== this.state.me && this.me.game && peer?.game && peer.status === 'connected'
  }
  private writeGame(link: Link, data: Uint8Array) {
    const id = link.peer
    if (link.closed || link.game.readyState !== 'open') return this.trace.count(id, 'unavailable')
    if (link.game.bufferedAmount + data.length > 128 * 1024) return this.trace.count(id, 'queuedDrop')
    try {
      link.game.send(new Uint8Array(data))
      this.trace.count(id, 'sent')
      this.trace.count(id, link.turn ? 'turnSent' : 'directSent')
    } catch {
      this.trace.count(id, 'sendFailed')
    }
  }
  game(id: string, packet: Uint8Array) {
    if (!this.member(id)) return
    this.trace.count(id, 'submit')
    if (!this.gameAllowed(id)) return this.trace.count(id, 'denied')
    if (packet.length < 20 || packet.length > 1500) return this.trace.count(id, 'length')
    const active = this.switches.get(id),
      helper = this.helperUpgrades.get(id)
    const committedHelper = helper?.transaction.committed && helper.epoch === this.meshEpoch
    const link =
      active && active.epoch === this.meshEpoch && (active.transaction.committed || active.draining)
        ? active.next
        : this.links.get(id)
    this.gameBytes += packet.length + gameHeader
    if (
      !link ||
      (!link.active && link !== active?.next && !committedHelper) ||
      (link.turn && this.relay.gamePath(id))
    ) {
      const path = this.relay.gamePath(id)
      if (!path) return this.trace.count(id, 'unavailable')
      return this.gameDelivery.send(id, path, packet, (frame) => this.relay.game(id, frame, path))
    }
    this.gameDelivery.send(id, link, packet, (frame) => this.writeGame(link, frame))
  }
  private stopSharing() {
    this.screens.close()
    this.files.close()
    this.sharingLinks.clear()
  }
  private async leaveGuest() {
    this.abortMeshGrants()
    if (this.state.members.some((m) => m.path === 'relay')) await this.relay.depart()
    if (this.done) return
    const host = this.links.get(this.owner)
    if (host?.active && this.seat && !this.offlineHost) {
      // Keep the hint if the control channel is congested or the host is gone.
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 350)
        this.confirmDeparture = (link) => {
          if (link !== host || this.links.get(this.owner) !== host) return
          clearTimeout(timer)
          this.seat?.release(true)
          resolve()
        }
        this.broadcast({ type: 'bye', confirm: true })
      })
      this.confirmDeparture = undefined
    } else this.broadcast({ type: 'bye' })
    this.close('')
  }
  leave(immediate = false): Promise<void> {
    this.failureReport = undefined
    // Stop capturing immediately, before the bounded host handoff wait.
    this.stopSharing()
    if (this.transfer) return this.transfer.finished
    if (!this.hosting && !immediate && !this.done) return (this.departure ??= this.leaveGuest())
    if (!this.hosting || this.done || this.state.members.length === 1 || this.options.admission) {
      this.broadcast({ type: 'bye' })
      this.close('')
      return Promise.resolve()
    }
    // Stop issuing invites during the survey. Existing connections stay
    // up until they receive the handoff or the bounded exit deadline.
    this.generation++
    clearTimeout(this.renewTimer)
    this.stopNumber()
    for (const signal of this.signals.values()) signal.stop()
    this.signals.clear()
    const transfer = (this.transfer = new HostTransfer(
      () =>
        this.state.members.flatMap((m) => {
          const link = this.links.get(m.id)
          return link?.active &&
            !link.closed &&
            m.status === 'connected' &&
            link.control.readyState === 'open'
            ? [{ link, route: this.source.get(link) }]
            : []
        }),
      this.banned,
      !!this.options.directory,
    ))
    const finished = transfer.finished.then(() => this.close(''))
    transfer.start(immediate)
    return finished
  }
  private close(error: string, issue?: ConnectionIssue) {
    if (this.done) return
    this.seat?.release(false)
    this.abortMeshGrants()
    window.removeEventListener('online', this.networkChanged)
    window.removeEventListener('offline', this.networkChanged)
    this.discovery.abort()
    this.network?.removeEventListener('change', this.networkChanged)
    this.stopSharing()
    this.stopNumber()
    this.guest?.stop()
    this.route = undefined
    this.guest = undefined
    for (const signal of this.signals.values()) signal.stop()
    this.signals.clear()
    clearTimeout(this.joinTimer)
    clearTimeout(this.renewTimer)
    clearInterval(this.statsTimer)
    clearInterval(this.budgetTimer)
    this.budget.reset()
    for (const stop of this.voiceWatch.values()) stop()
    this.voiceWatch.clear()
    clearTimeout(this.waitingForHost)
    this.offlineHost = undefined
    this.relay.close()
    for (const timer of this.lost.values()) clearTimeout(timer)
    for (const link of this.pending) this.discard(link)
    for (const link of this.links.values()) this.discard(link)
    this.keys.clear()
    this.admissions.clear()
    this.verifying.clear()
    this.centerMuted.clear()
    this.coordinatorMuted.clear()
    this.tracks.clear()
    this.nextTurn.clear()
    this.directMisses.clear()
    this.nextUpgrade.clear()
    this.upgrades.clear()
    this.lost.clear()
    this.banned.clear()
    this.departed.clear()
    this.unreachableSince.clear()
    this.password = ''
    if (error) {
      this.trace.record('room.failed')
      this.failureReport = { json: this.trace.report(), until: performance.now() + 300_000 }
    }
    this.gameDelivery.close()
    this.firstGame.clear()
    this.trace.close()
    this.update({
      ...initial(),
      transfers: undefined,
      screen: undefined,
      phase: 'closed',
      relayPairs: 0,
      error,
      issue,
      guestRequest: undefined,
      hostResponse: undefined,
      answerDeadline: undefined,
    })
  }
}
