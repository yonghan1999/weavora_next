import type { ConnectionIssue, Flags, Member, Network, Profile, RoomEngine, RoomState } from './contract'
import { codeFor, nonce, sign, verify, type Verified } from './rtcIdentity'
import { parseJoinLink } from './inviteLink'
import { Link } from './rtcLink'
import { explainFailure } from './rtcFailure'
import { candidateSummary, internetEndpoint, internetSDP } from './stun'
import { endpoint, Signal } from './rtcSignal'
import { chooseNode, NUMBER_CENTER, OFFICIAL } from './directory'
import { publishNumber } from './roomNumber'
export { deviceId } from './rtcIdentity'

type Route = 'code' | 'lanCode'
type Invitation = { url: string; code: string }
function retryProof({ from, key, call, round, expires }: Verified) {
  return { from, key, call, round, expires }
}
type HostAttempt = { link?: Link; proof?: ReturnType<typeof retryProof>; deadline: number }
const defaultFlags = { muted: true, deaf: false, game: false }
const failed = 'WebRTC 协商失败，请双方使用最新版本，重新交换邀请和应答。'
const manualWaitMs = 90_000
// Start the overall budget once the host's first signed offer arrives.
// Candidate gathering and WebSocket reconnects share the same budget.
const signalWaitMs = 35_000
const punchBudgetMs = 60_000
const admissionMs = 15_000
const iceAttemptMs = 12_000
const noRoute = '双方都没有可用的公网候选地址。请双方检测 STUN 节点或换用支持 IPv6 的网络，再重新交换邀请。'
function profile(input: Profile): Profile {
  const name = typeof input?.name === 'string' && input.name.trim()
  if (!name || name.length > 32 || /[\r\n\u202a-\u202e\u2066-\u2069]/.test(name)) throw Error('昵称无效')
  const avatar = input.avatar
  if (
    typeof avatar !== 'string' ||
    avatar.length > 32000 ||
    (avatar && !/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(avatar))
  )
    throw Error('请使用较小的本地图片作为头像')
  return { name, avatar }
}
function flags(input: Flags) {
  return { muted: input.muted === true, deaf: input.deaf === true, game: input.game === true }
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
function direct(input: string, server: string, allowLocal?: boolean): Invitation {
  if (/^https?:/i.test(input)) {
    if (allowLocal) throw Error('请先在大厅切回跨网联机，再打开邀请链接')
    const invite = parseJoinLink(input)
    if (!invite) throw Error('请使用包含公网服务地址和完整短码的 HTTPS 邀请链接')
    return invite
  }
  const parts = input.split('#')
  const code = parts.pop()!
  if (parts.length > 1 || !/^[A-Za-z0-9_-]{22}$/.test(code)) throw Error('请粘贴完整邀请或区分大小写的短码')
  const address = parts[0] || server
  if (!address) throw Error('请先在网络设置中填写与房主相同的信令地址')
  const scheme = allowLocal ? 'ws://' : 'wss://'
  return { url: endpoint(address.includes('://') ? address : scheme + address, true), code }
}
function reason(error: unknown) {
  return error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : failed
}

export class Room implements RoomEngine {
  state = initial()
  private room = nonce()
  private password = ''
  private manual?: Link // host's outstanding invitation or confirmation
  private request?: Link // guest's outstanding offer
  private pending = new Set<Link>()
  private links = new Map<string, Link>()
  private keys = new Map<string, string>()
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

  constructor(
    user: Profile,
    private options: Network,
    private changed: () => void,
    private onAudio: (id: string, track: MediaStreamTrack | null) => void,
    private onGame: (id: string, packet: Uint8Array) => void,
  ) {
    this.me = { ...profile(user), ...defaultFlags }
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
    if (this.member(id))
      this.update({ members: this.state.members.map((m) => (m.id === id ? { ...m, ...change } : m)) })
  }
  private message(text: string, from = '') {
    const author = this.member(from)
    const entry = {
      id: nonce(),
      from,
      name: author?.name || '',
      avatar: author?.avatar || '',
      text,
      time: Date.now(),
    }
    this.update({ messages: [...this.state.messages.slice(-499), entry] })
  }
  private start() {
    let ticks = 0
    this.statsTimer = window.setInterval(() => {
      // Periodic membership confirmation also covers a stalled control stream
      // where ICE has not yet noticed a failed peer.
      if (this.hosting && ++ticks % 4 === 0) this.syncRoster()
      if (!this.hosting && this.state.phase === 'connected' && Date.now() > this.rosterDeadline) {
        const host = this.links.get(this.state.host)
        if (host) this.failed(host)
      }
      for (const [id, link] of this.links) {
        if (link.active)
          void link
            .stats()
            .then((stats) => {
              if (!link.closed) this.edit(id, stats)
            })
            .catch(() => {})
      }
    }, 3000)
  }
  create(name: string, max: number, password = '') {
    if (this.state.phase !== 'idle') throw Error('请先离开当前房间')
    if (
      !name.trim() ||
      name.length > 48 ||
      !Number.isInteger(max) ||
      max < 2 ||
      max > 12 ||
      password.length > 128
    )
      throw Error('请检查房间名、人数和密码')
    if (!this.options.allowLocal && this.options.server && !internetEndpoint(this.options.server))
      throw Error('跨网联机需要双方可达的公网信令地址，请修改或清空信令服务设置')
    this.password = password
    const self: Member = { ...this.me, id: this.state.me, ip: randomPrefix() + '1', status: 'connected' }
    this.update({
      name: name.trim(),
      max,
      locked: !!password,
      phase: 'connected',
      host: self.id,
      members: [self],
    })
    this.start()
    this.revoke()
  }
  setStun(urls: string[]) {
    if (this.options.stun.join('\n') === urls.join('\n')) return
    this.options = { ...this.options, stun: [...urls] }
    // A signed offer cannot gain new ICE candidates after it was sent.
    if (this.manual) this.discard(this.manual)
  }
  async offer() {
    if (!this.hosting || this.done) throw Error('请由房主创建邀请')
    if (this.state.members.length >= this.state.max) throw Error('房间人数已满')
    if (this.manual) this.discard(this.manual)
    const link = (this.manual = this.link())
    link.timeout(600_000, () => this.discard(link))
    try {
      const invite = await this.description(link)
      if (link.closed) throw Error('邀请已取消')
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
    const link = this.manual ?? this.request
    if (!link || (this.hosting && !this.state.invite)) throw Error('没有生效的邀请，请先生成并分享邀请')
    const packet = await verify(input.trim())
    if (packet.direction === 'guest') {
      if (!this.hosting || this.options.allowLocal || link !== this.manual || link.peer)
        throw Error('连接请求不属于当前邀请')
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
        progress: '正在与好友直连…',
      })
    } else if (link === this.request) {
      this.request = undefined
      this.update({
        guestRequest: undefined,
        answerDeadline: undefined,
        phase: 'joining',
        progress: '正在与房主直连…',
      })
    }
  }

  // The original invitation authenticates the room and its owner. Consume
  // it once, then answer the guest's offer on a fresh ICE transport.
  private async confirmRequest(invite: Link, request: Verified) {
    const deadline = request.confirmBy
    if (!deadline || deadline <= Date.now()) throw Error('连接请求已过期，请队友重新发起连接')
    const link = this.link(request.from)
    link.guestFirst = true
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
      progress: '正在生成确认码…',
    })
    link.timeout(deadline - Date.now(), () => this.discard(link))
    try {
      const hostResponse = await this.description(link, request)
      if (link.closed || deadline <= Date.now()) throw Error('连接请求已取消或过期')
      const answerDeadline = this.waitForCopy(link, deadline)
      this.update({ hostResponse, answerDeadline, progress: '等待队友确认连接…' })
    } catch (e) {
      this.discard(link)
      throw Error(reason(e))
    }
  }
  async join(input: string, password = '', guestFirst = false) {
    if (this.state.phase !== 'idle') throw Error('请先取消当前连接')
    this.password = password
    this.update({ phase: 'joining', progress: '正在验证邀请…' })
    try {
      this.start()
      const invite = input.trim()
      if (invite.startsWith('WV1.')) {
        const parsed = await verify(invite)
        const { packet: reply } = await this.reply(parsed, guestFirst)
        if (!this.done)
          this.update({
            phase: 'waiting',
            expires: parsed.expires,
            ...(guestFirst
              ? { guestRequest: reply, progress: '请把连接请求发给房主，等待确认码…' }
              : { answer: reply, progress: '等待房主确认…' }),
          })
      } else {
        if (guestFirst) throw Error('请使用房主生成的 WV1. 跨网手动邀请')
        this.route = direct(invite, this.options.server, this.options.allowLocal)
        if (this.options.allowLocal && internetEndpoint(this.route.url))
          throw Error('请先在大厅切回跨网联机，再使用公网邀请')
        if (!this.options.allowLocal && !internetEndpoint(this.route.url))
          throw Error('此地址无法用于跨网联机，请房主发送 WV1. 邀请或公网信令邀请')
        if (!this.options.allowLocal && !this.route.url.startsWith('wss://'))
          throw Error('跨网邀请需要加密的 WSS 地址，请房主重新发送邀请')
        this.connect()
      }
    } catch (e) {
      this.close(reason(e))
      throw Error(reason(e))
    }
  }

  // Only signed offers and answers supply RTC parameters, whether through a messenger,
  // the optional rendezvous service or the host's authenticated DataChannel.
  private exchanged(sdp: string) {
    return this.options.allowLocal ? sdp : internetSDP(sdp)
  }
  private async description(link: Link, offer?: Verified, salt?: string) {
    const remote = offer && this.exchanged(offer.sdp)
    const sdp = this.exchanged(await link.describe(remote, offer?.ipv6))
    if (
      remote &&
      !this.options.allowLocal &&
      !link.remoteCandidates.families.length &&
      !link.localCandidates.families.length
    )
      throw Error(noRoute)
    if (offer && !offer.to && !this.route)
      this.update({
        answerStatus: link.inviteStatus,
        hostHasPublicCandidate: !!link.remoteCandidates.families.length,
      })
    const request = !offer && link.guestFirst
    return sign({
      type: offer ? 'answer' : 'offer',
      sdp,
      ipv6: link.ipv6SDP,
      room: this.room,
      call: link.call,
      round: link.round,
      previous: link.previous,
      expires: link.expires,
      from: this.state.me,
      to: link.peer,
      salt,
      direction: request
        ? 'guest'
        : !offer && link === this.manual && !this.options.allowLocal
          ? 'either'
          : undefined,
      confirmBy: request ? this.waitForCopy(link) : undefined,
    })
  }
  private waitForCopy(link: Link, limit = link.expires) {
    // Both players share the guest's deadline, even if a request was copied late.
    const deadline = Math.min(limit, Date.now() + manualWaitMs)
    link.manualDeadline = deadline
    link.timeout(deadline - Date.now(), () => {
      if (link === this.request) this.close('等待房主确认码超时，请重新邀请')
      else this.failed(link)
    })
    return deadline
  }
  private async reply(offer: Verified, guestFirst = false) {
    const route = this.route
    if (offer.type !== 'offer' || offer.to || offer.from === this.state.me || (!route && offer.round))
      throw Error('请使用房主生成的邀请')
    if (guestFirst && (this.options.allowLocal || route || offer.direction !== 'either'))
      throw Error('请双方升级至 1.0.7 或更高版本，并使用跨网手动邀请。也可以取消「由我发起连接」再加入。')
    const host = this.state.host
    if (host && (host !== offer.from || this.room !== offer.room || this.keys.get(host) !== offer.key))
      throw Error('房主身份已变更，请重新加入')
    if (this.done) throw Error('已取消加入')
    this.room = offer.room
    this.keys.set(offer.from, offer.key)
    this.update({ host: offer.from, progress: '正在协商加密直连…' })
    const link = this.link(offer.from)
    link.call = offer.call
    link.round = offer.round
    link.key = offer.key
    link.expires = offer.expires
    link.timeout(route ? 30_000 : offer.expires - Date.now(), () => this.failed(link))
    if (guestFirst) {
      link.guestFirst = true
      this.request = link
      // Use the host's initial families as a gathering hint only. Never
      // install that offer on the guest's newly created offer transport.
      link.remoteCandidates = candidateSummary(this.exchanged(offer.sdp))
      const request = await this.description(link)
      if (link.closed) throw Error('邀请已取消或过期')
      this.update({ answerDeadline: link.manualDeadline })
      return { link, packet: request }
    }
    const answer = await this.description(link, offer)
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
      (answer.round !== link.round && !(link.round === 1 && !answer.round)) ||
      answer.previous !== link.previous ||
      answer.room !== this.room ||
      answer.expires !== link.expires ||
      answer.from === this.state.me ||
      (link.peer && link.peer !== answer.from) ||
      (this.keys.has(answer.from) && this.keys.get(answer.from) !== answer.key)
    )
      throw Error('应答不属于当前邀请')
    if (this.banned.has(answer.key)) throw Error('对方已被移出房间')
  }
  private async acceptFor(link: Link, answer: Verified, attempt?: HostAttempt) {
    if (answer.type !== 'answer') throw Error('应答不属于当前邀请')
    this.checkReply(link, answer)
    // A 1.0.x guest ignores the optional capability. Preserve its deadlines
    // and the old rule that it may leave WSS as soon as its channel opens.
    link.round = answer.round
    // The IPv4 offer remains pending during the IPv6 attempt. Consume
    // the signed answer exactly once even if verification races a replay.
    link.answerAccepted = true
    if (link.manualDeadline && link.manualDeadline <= Date.now()) {
      this.close('等待房主确认码超时，请重新邀请')
      throw Error('确认码已过期，请重新邀请')
    }
    link.manualDeadline = undefined
    const sdp = this.exchanged(answer.sdp)
    link.remoteCandidates = candidateSummary(sdp)
    if (
      !this.options.allowLocal &&
      link.inviteStatus !== 'public' &&
      !link.remoteCandidates.families.length
    ) {
      if (link === this.request) this.close(noRoute)
      else this.discard(link)
      throw Error(noRoute)
    }
    link.peer = answer.from
    link.key = answer.key
    if (attempt && link.round) attempt.proof = retryProof(answer)
    try {
      await link.accept(sdp, answer.ipv6)
      if (!link.channelOpened && !link.round) link.timeout(25_000, () => this.failed(link))
    } catch {
      const error = '应答协商失败，请重新邀请'
      if (link === this.request) this.close(error)
      else this.discard(link)
      throw Error(error)
    }
  }

  private link(peer = '') {
    if (this.done) throw Error('房间已关闭')
    const link = new Link(this.options.stun, !this.options.allowLocal)
    link.peer = peer
    this.pending.add(link)
    link.onOpen = () => {
      if (link.closed) return
      link.manualDeadline = undefined
      if (peer === this.state.host) {
        if (link === this.request) this.request = undefined
        if (!link.round) this.guest?.stop()
        clearTimeout(this.joinTimer)
        if (!link.send({ type: 'hello', user: this.me, password: this.password })) return this.failed(link)
        link.timeout(admissionMs, () => this.failed(link))
        this.update({
          progress: '正在等待房主验证…',
          answer: '',
          guestRequest: undefined,
          answerDeadline: undefined,
        })
      } else if (this.hosting && (link.guestFirst || link.round)) {
        link.timeout(admissionMs, () => this.failed(link))
        if (link.guestFirst) this.update({ answerDeadline: undefined, progress: '正在验证队友…' })
      } else if (this.state.phase === 'connected' && !this.hosting && peer && this.keys.has(peer))
        this.enable(link)
    }
    link.onClose = () => this.failed(link)
    let last = Date.now(),
      budget = 60
    link.onMessage = ({ data }) => {
      if (link.closed) return
      const host = link.peer === this.state.host
      try {
        if (typeof data !== 'string' || data.length > 64000) throw Error()
        const packet = JSON.parse(data)
        // Chat floods must never consume capacity reserved for revocations.
        if (
          packet.type !== 'bye' &&
          !(host && ['welcome', 'roster', 'refresh', 'denied'].includes(packet.type))
        ) {
          const now = Date.now()
          budget = Math.min(60, budget + (now - last) / 50) - 1
          last = now
          if (budget < 0) return
        }
        this.receive(link, packet)
      } catch {
        if (host) this.close('房主发送的房间信息无效，已安全断开')
        else if (link.active && this.hosting) this.remove(link.peer)
        else this.failed(link)
      }
    }
    link.onGame = ({ data }) => {
      if (
        !link.closed &&
        link.active &&
        this.me.game &&
        this.member(link.peer)?.game &&
        data instanceof ArrayBuffer &&
        data.byteLength >= 20 &&
        data.byteLength <= 1500
      )
        this.onGame(link.peer, new Uint8Array(data))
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
            ? '仍在等待队友粘贴确认码…'
            : '仍在等待房主确认。如果房主已提示连接失败，请重新交换邀请。',
        })
        return
      }
      if (status === 'failed' || status === 'closed') this.failed(link)
      else if (link.active && status === 'disconnected') {
        this.edit(link.peer, { status: 'reconnecting', ping: undefined })
        if (link.peer === this.state.host) this.suspendMesh()
        else if (this.hosting) this.syncRoster()
        link.timeout(12000, () => this.failed(link))
      } else if (!link.active && status === 'connected') {
        link.iceConnected = true
      } else if (link.active && status === 'connected') {
        link.clearTimeout()
        this.edit(link.peer, { status: 'connected' })
        if (link.peer === this.state.host) {
          link.timeout(15000, () => this.failed(link))
          link.send({ type: 'sync' })
        } else if (this.hosting) this.syncRoster()
      }
    }
    return link
  }
  private enable(link: Link) {
    if (link.closed || link.active) return
    const id = link.peer
    const prior = this.links.get(id)
    if (prior && prior !== link) this.discard(prior)
    this.pending.delete(link)
    if (link === this.manual) this.clearManual()
    this.links.set(id, link)
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    void link.enable(this.options.track).catch(() => {
      if (!link.closed) this.update({ error: '语音发送失败，请检查麦克风' })
    })
    this.onAudio(id, link.remoteTrack)
    this.edit(id, { status: 'connected', path: undefined, family: undefined })
    link.send({ type: 'user', user: this.me })
  }

  // Membership is authoritative only on the host channel. Chat and IP packets
  // are never forwarded. The sender is always the authenticated link peer.
  private receive(link: Link, packet: Record<string, unknown>) {
    const from = link.peer
    const host = from === this.state.host
    const { type, user, text, id } = packet
    if (!link.active) {
      if (this.hosting && type === 'hello') this.admit(link, packet)
      else if (host && type === 'welcome') {
        this.roster(packet.list, packet.name, packet.max, packet.locked)
        this.guest?.stop()
        this.enable(link)
        clearTimeout(this.joinTimer)
        this.update({ phase: 'connected', answer: '', expires: 0, progress: '', error: '' })
        this.resumeMesh()
      } else if (host && type === 'denied')
        this.close(packet.full ? '房间人数已满' : '房间密码错误或邀请已撤销')
      return
    }
    if (type === 'bye') {
      if (host) this.close(packet.kicked ? '你已被房主移出房间' : '房主已关闭房间')
      else if (this.hosting) this.remove(from)
      else this.discard(link)
    } else if (type === 'chat' && typeof text === 'string' && text.trim() && text.length <= 2000) {
      this.message(text, from)
    } else if (type === 'user' && user) {
      this.edit(from, { ...profile(user as Profile), ...flags(user as Flags) })
    } else if (type === 'flags' && user) {
      this.edit(from, flags(user as Flags))
    } else if (
      host &&
      type === 'refresh' &&
      this.route &&
      typeof text === 'string' &&
      /^[A-Za-z0-9_-]{22}$/.test(text)
    ) {
      this.route.code = text
    } else if (this.hosting && type === 'sync') {
      this.syncRoster(link)
    } else if (host && type === 'roster' && link.pc.connectionState === 'connected') {
      this.roster(packet.list)
      this.resumeMesh()
    } else if (type === 'mesh' && typeof id === 'string' && typeof text === 'string' && text.length < 60000) {
      if (this.hosting && from !== id) this.links.get(id)?.send({ type, id: from, text })
      else if (host && this.keys.has(id) && id !== from) void this.mesh(id, text).catch(() => {})
    }
  }
  private admit(link: Link, packet: Record<string, unknown>) {
    const id = link.peer
    const existing = this.member(id)
    const full = !existing && this.state.members.length >= this.state.max
    if (
      !link.key ||
      full ||
      packet.password !== this.password ||
      Date.now() > link.expires ||
      this.banned.has(link.key) ||
      (existing && this.keys.get(id) !== link.key)
    ) {
      link.send({ type: 'denied', full })
      this.discard(link)
      this.update({ progress: '' })
      return
    }
    const user = packet.user as Profile & Flags
    const members = this.state.members
    const prefix = members[0].ip.slice(0, -1)
    let n = 2
    while (members.some((m) => m.ip === prefix + n)) n++
    const guest: Member = {
      ...profile(user),
      ...flags(user),
      id,
      ip: existing?.ip || prefix + n,
      status: 'connected',
    }
    this.keys.set(id, link.key)
    this.update({
      members: existing ? members.map((m) => (m.id === id ? guest : m)) : [...members, guest],
      progress: '',
      ...(this.state.issue && { issue: undefined, error: '' }),
    })
    if (
      !link.send({
        type: 'welcome',
        list: this.list(),
        name: this.state.name,
        max: this.state.max,
        locked: this.state.locked,
      })
    ) {
      this.discard(link)
      this.remove(id)
      return
    }
    this.enable(link)
    if (!existing) this.message(guest.name + ' 加入了房间')
    this.syncRoster()
  }
  private list() {
    return this.state.members
      .filter((m) => m.status === 'connected')
      .map(({ id, name, ip }) => ({ id, name, ip, key: this.keys.get(id) }))
  }
  private syncRoster(target?: Link) {
    const packet = { type: 'roster', list: this.list() }
    for (const link of target ? [target] : this.links.values()) {
      if (link.active && this.member(link.peer)?.status === 'connected' && !link.send(packet))
        queueMicrotask(() => this.failed(link))
    }
  }
  private roster(list: unknown, name?: unknown, max?: unknown, locked?: unknown) {
    if (!Array.isArray(list) || list.length < 2 || list.length > 12 || list[0].id !== this.state.host)
      return invalid()
    if (
      name !== undefined &&
      (typeof name !== 'string' ||
        name.length > 48 ||
        typeof max !== 'number' ||
        !Number.isInteger(max) ||
        max < list.length ||
        max > 12)
    )
      return invalid()
    const ids = new Set<string>(),
      ips = new Set<string>()
    const prefix = list[0].ip.slice(0, -1)
    if (
      !/^10\.(\d{1,3})\.(\d{1,3})\.$/.test(prefix) ||
      prefix.split('.').some((v: string) => +v > 255 || /^0\d/.test(v))
    )
      return invalid()
    const members = list.map(({ id, ip, name, key }, index): Member => {
      if (
        typeof id !== 'string' ||
        !/^[A-Za-z0-9_-]{22}$/.test(id) ||
        ids.has(id) ||
        ips.has(ip) ||
        typeof ip !== 'string' ||
        !ip.startsWith(prefix) ||
        !/^(?:[1-9]|1[012])$/.test(ip.slice(prefix.length)) ||
        (index === 0
          ? ip !== prefix + 1
          : typeof key !== 'string' || key.length !== 87 || (this.keys.has(id) && this.keys.get(id) !== key))
      )
        return invalid()
      const previous = this.member(id)
      if (previous && previous.ip !== ip) return invalid()
      ids.add(id)
      ips.add(ip)
      return (
        this.member(id) ?? {
          ...defaultFlags,
          ...profile({ name, avatar: '' }),
          id,
          ip,
          status: 'connecting',
          ...(id === this.state.me && { ...this.me, status: 'connected' as const }),
        }
      )
    })
    if (!ids.has(this.state.me)) return invalid()
    for (const member of this.state.members) if (!ids.has(member.id)) this.remove(member.id)
    for (const item of list.slice(1)) if (item.id !== this.state.me) this.keys.set(item.id, item.key)
    if (this.state.members.length)
      for (const member of members) if (!this.member(member.id)) this.message(member.name + ' 加入了房间')
    this.update({ members, ...(typeof name === 'string' && { name, max: Number(max), locked: !!locked }) })
    function invalid(): never {
      throw Error('成员信息无效')
    }
  }
  private suspendMesh() {
    this.meshEpoch++
    for (const timer of this.lost.values()) clearTimeout(timer)
    this.lost.clear()
    for (const [id, link] of this.links) if (id !== this.state.host) this.discard(link)
    this.update({
      phase: 'reconnecting',
      progress: '等待网络恢复…',
      members: this.state.members.map((m) =>
        m.id === this.state.me ? m : { ...m, status: 'reconnecting', ping: undefined, loss: undefined },
      ),
    })
  }
  private resumeMesh() {
    this.links.get(this.state.host)?.clearTimeout()
    this.rosterDeadline = Date.now() + 35_000
    if (this.state.phase === 'reconnecting') this.update({ phase: 'connected', progress: '' })
    for (const member of this.state.members) {
      if (member.id !== this.state.host && member.id > this.state.me) void this.dial(member.id)
    }
  }
  private async dial(id: string) {
    if (this.links.has(id) || !this.keys.has(id) || this.state.phase !== 'connected') return
    const link = this.link(id)
    this.links.set(id, link)
    link.timeout(25_000, () => this.failed(link))
    try {
      const text = await this.description(link)
      if (link.closed) return
      if (!this.links.get(this.state.host)?.send({ type: 'mesh', id, text })) return this.failed(link)
      // Start the remote gathering/response deadline after the offer was sent.
      link.timeout(25_000, () => this.failed(link))
    } catch {
      this.failed(link)
    }
  }
  private async mesh(id: string, text: string) {
    if (this.state.phase !== 'connected') return
    const epoch = this.meshEpoch
    const sdp = await verify(text)
    if (
      epoch !== this.meshEpoch ||
      sdp.direction ||
      sdp.round ||
      this.done ||
      this.keys.get(id) !== sdp.key ||
      sdp.room !== this.room ||
      sdp.from !== id ||
      sdp.to !== this.state.me
    )
      return
    const prior = this.links.get(id)
    if (sdp.type === 'answer' && prior) return this.acceptFor(prior, sdp)
    if (sdp.type !== 'offer' || id > this.state.me) return
    if (prior) this.discard(prior)
    const link = this.link(id)
    this.links.set(id, link)
    link.call = sdp.call
    link.key = sdp.key
    link.expires = sdp.expires
    link.timeout(25_000, () => this.failed(link))
    try {
      const answer = await this.description(link, sdp)
      if (link.closed) return
      if (!this.links.get(this.state.host)?.send({ type: 'mesh', id, text: answer })) return this.failed(link)
      link.timeout(25_000, () => this.failed(link))
    } catch {
      this.failed(link)
    }
  }

  revoke() {
    if (!this.hosting || this.done) return
    this.generation++
    for (const link of this.pending) this.discard(link)
    for (const signal of this.signals.values()) signal.stop()
    this.signals.clear()
    this.stopNumber()
    this.update({ code: '', lanCode: '', link: false, progress: '', error: '', signalError: '' })
    if (this.options.directory && !this.options.allowLocal) void this.publishPublic()
    else if (this.options.server) void this.publish('code', this.options.server)
    if (this.options.allowLocal && this.options.lan) void this.publish('lanCode', this.options.lan)
    clearTimeout(this.renewTimer)
    this.renewTimer = window.setTimeout(() => this.revoke(), 6 * 60 * 60_000)
  }

  private async publishPublic() {
    const generation = this.generation
    try {
      // Once a signal node has accepted this room, keep its address even
      // across revocation and reconnection. Guests follow that same node.
      const url =
        this.node ?? (await chooseNode(this.options.directory === 'node' ? this.options.server : undefined))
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
    const channel = publishNumber(NUMBER_CENTER, url, code, (number, requests, error) => {
      if (this.done || this.published !== channel || code !== this.state.code) return
      this.update({ number, requests, numberError: error })
      if (error) this.numberRetry = window.setTimeout(() => this.offerNumber(url, code), 30_000)
    })
    this.published = channel
  }

  decide(id: string, allow: boolean) {
    this.published?.reply(id, allow && this.state.members.length < this.state.max)
  }
  // Only the guest advances the chain. Keep its last authenticated step
  // even if a local transport fails while installing or gathering an SDP.
  private async signalReply(attempts: Map<string, HostAttempt>, signal: Signal, id: string, packet: string) {
    const attempt = attempts.get(id)
    if (!attempt) return
    const remote = await verify(packet)
    const { link, proof, deadline } = attempt
    if (attempts.get(id) !== attempt || link?.channelOpened || deadline <= Date.now()) return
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
      if (link.round && remote.round === 1) {
        const full = !this.member(remote.from) && this.state.members.length >= this.state.max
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
      (!link && this.pending.size >= 12)
    )
      return
    if (link) this.discard(link)
    attempt.proof = retryProof(remote)
    try {
      const next = (attempt.link = this.link(remote.from))
      this.source.set(next, 'code')
      next.call = remote.call
      next.key = remote.key
      next.round = remote.round
      next.previous = remote.previous
      next.expires = remote.expires
      next.timeout(deadline - Date.now(), () => this.discard(next))
      const answer = await this.description(next, remote)
      if (!next.closed) await signal.send(id, answer)
    } catch {
      return retry()
    }
  }

  private async publish(route: Route, url: string) {
    const generation = this.generation
    try {
      const salt = nonce()
      const code = await codeFor(salt)
      if (this.done || generation !== this.generation) return
      const attempts = new Map<string, HostAttempt>()
      const drop = (id: string) => {
        const link = attempts.get(id)?.link
        attempts.delete(id)
        // Legacy guests stop WSS on opening their own data channel, which
        // can precede our open event. New guests wait for admission.
        if (link && !link.channelOpened && (!link.peer || link.round)) this.discard(link)
      }
      const signal = new Signal(endpoint(url), code, true, {
        ready: (link) => {
          // A community server can change its landing page and read URL
          // fragments. For those nodes use a client-only invitation instead.
          if (route === 'code' && this.options.directory) this.node = url
          this.update({
            [route]: code,
            ...(route === 'code' && {
              signalUrl: url,
              link: link && (!this.options.directory || url === OFFICIAL),
            }),
            error: '',
          })
          if (route === 'code' && this.options.directory) this.offerNumber(url, code)
          // Rotate reconnect credentials only over already admitted DTLS links
          // on the matching route. A LAN user never learns the WAN code.
          for (const link of this.links.values())
            if (link.active && this.source.get(link) === route && !link.send({ type: 'refresh', text: code }))
              this.failed(link)
        },
        peer: (id) => {
          if (this.pending.size >= 12 || attempts.has(id)) return
          const link = this.link()
          if (route === 'code' && !this.options.allowLocal) link.round = 1
          this.source.set(link, route)
          link.timeout(40_000, () => this.discard(link))
          const attempt: HostAttempt = { link, deadline: Date.now() + 40_000 }
          attempts.set(id, attempt)
          void this.description(link, undefined, salt)
            .then((text) => {
              if (link.closed) return
              if (link.round) {
                attempt.deadline = Date.now() + punchBudgetMs + 5000
                link.timeout(punchBudgetMs + 5000, () => this.discard(link))
              }
              return signal.send(id, text)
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
            if (!this.node && this.options.directory === 'auto' && url !== OFFICIAL) {
              signal.stop()
              void this.publish('code', OFFICIAL)
              return
            }
          }
          this.update({
            [route]: '',
            ...(route === 'code' && { link: false }),
            error: text + '，正在重试。也可使用手动邀请',
          })
        },
      })
      this.signals.set(route, signal)
    } catch (e) {
      this.update({ error: reason(e) })
    }
  }

  private connect() {
    if (this.done || !this.route) return
    const route = this.route
    this.guest?.stop()
    clearTimeout(this.joinTimer)
    let current: Link | undefined
    let started = false
    let epoch = 0
    let deadline = 0
    let attempts = 0
    const expire = () => {
      const issue =
        current?.inviteStatus && !this.options.allowLocal ? explainFailure(current, false, false) : undefined
      const timeout = deadline
        ? '建立直连超时，请检查信令服务和双方网络后重试。'
        : '未收到房主的邀请，请检查短码和房主在线状态。'
      this.close(issue?.title ?? (this.state.error || timeout), issue)
    }
    this.joinTimer = window.setTimeout(expire, signalWaitMs)
    this.update({ progress: '正在寻找房间…' })

    // Keep the same WSS session for all three attempts. A fresh RTCPeerConnection
    // on each attempt gives both sides new ICE credentials and NAT mappings.
    const reverse = async (id: string, prior: Link) => {
      if (prior.closed || prior.channelOpened || prior !== current) return
      if (Date.now() >= deadline || attempts >= 3) return expire()
      this.discard(prior)
      const next = (current = this.link(prior.peer))
      next.round = prior.round === 1 ? 2 : 3
      next.previous = prior.call
      next.key = prior.key
      next.expires = prior.expires
      next.remoteCandidates = prior.remoteCandidates
      attempts++
      this.update({
        progress:
          next.round === 2
            ? `直连未通，正在改由你发起连接（${attempts}/3）…`
            : '正在刷新公网候选并重试（3/3）…',
      })
      const offer = await this.description(next)
      if (next.closed) return
      arm(id, next)
      await signal.send(id, offer)
    }
    const arm = (id: string, link: Link) => {
      if (link.closed || link.channelOpened) return
      if (attempts < 3) {
        link.retry = () => {
          void reverse(id, link).catch((e) => {
            if (current === link || (current?.previous === link.call && !current.closed))
              this.close(reason(e))
          })
        }
      }
      // Reversed offers need to allow for gathering on the host first.
      const waitingForAnswer = link.round !== 1 && !link.answerAccepted
      link.timeout(waitingForAnswer ? 20_000 : iceAttemptMs, () => this.failed(link))
    }
    const signal = (this.guest = new Signal(route.url, route.code, false, {
      ready: () => this.update({ progress: '正在等待房主响应…', error: '' }),
      peer: () => {},
      drop: () => {},
      message: (id, text) => {
        if (started) {
          const link = current
          if (!link?.round || link.channelOpened || link.closed) return
          if (text === 'full:' + link.call) return this.close('房间人数已满')
          if (text === 'denied:' + link.call) return this.close('你已被房主移出房间')
          if (text === 'retry:' + link.call && !link.answerAccepted) {
            if (link.retry) return link.retry()
            return this.close('房主未能完成连接协商，请双方检查网络后重新邀请')
          }
          if (link.round === 1 || link.answerAccepted) return
          void verify(text)
            .then(async (answer) => {
              if (link !== current || link.closed || link.answerAccepted || answer.call !== link.call) return
              await this.acceptFor(link, answer)
              arm(id, link)
            })
            .catch(() => {
              if (link === current && link.closed) this.close('应答协商失败，请重新邀请')
            })
          return
        }
        started = true
        const token = epoch
        void verify(text)
          .then(async (offer) => {
            if (!offer.salt || (await codeFor(offer.salt, offer.key)) !== route.code)
              throw Error('邀请与房主身份不匹配')
            if (token !== epoch || this.guest !== signal) return
            if (!deadline) {
              clearTimeout(this.joinTimer)
              deadline = Date.now() + punchBudgetMs
              this.joinTimer = window.setTimeout(expire, punchBudgetMs)
            }
            attempts++
            const { link, packet } = await this.reply(offer)
            if (token !== epoch || this.guest !== signal || link.closed) return
            current = link
            if (link.round) {
              this.update({ progress: `正在与房主建立加密直连（${attempts}/3）…` })
              arm(id, link)
            }
            await signal.send(id, packet)
          })
          .catch((e) => {
            if (this.guest === signal && token === epoch) this.close(reason(e))
          })
      },
      error: (error, rejected) => {
        if (current?.channelOpened) return signal.stop()
        if ((rejected && this.state.phase !== 'reconnecting') || attempts >= 3) return this.close(error)
        epoch++
        started = false
        current = undefined
        for (const link of this.pending) if (link.peer === this.state.host) this.discard(link)
        this.update({ error, progress: '信令中断，正在重试…' })
      },
    }))
  }

  private failed(link: Link) {
    if (link.closed || this.done) return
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
      (id === this.state.host || (this.hosting && !!id))
        ? explainFailure(link, this.hosting, !this.route && !this.source.has(link))
        : undefined
    this.discard(link)
    if (id === this.state.host) {
      if (link.active && this.route) {
        this.suspendMesh()
        this.connect()
      } else
        this.close(link.active ? '与房主的直连已中断，请向房主索取新邀请' : (issue?.title ?? failed), issue)
    } else if (this.hosting) {
      if (link.active && !this.source.has(link)) this.remove(id)
      else if (link.active) {
        this.edit(id, { status: 'reconnecting', ping: undefined })
        this.syncRoster()
        this.lost.set(
          id,
          window.setTimeout(() => this.remove(id), signalWaitMs + punchBudgetMs + admissionMs),
        )
      } else
        this.update({
          progress: '',
          error: issue?.title ?? failed,
          issue: this.source.has(link) ? undefined : issue,
        })
    } else if (this.keys.has(id)) {
      this.edit(id, { status: 'reconnecting', ping: undefined })
      if (id > this.state.me)
        this.lost.set(
          id,
          window.setTimeout(() => void this.dial(id), 5000),
        )
    }
  }
  private discard(link: Link) {
    if (link.closed) return
    this.pending.delete(link)
    if (this.links.get(link.peer) === link) this.links.delete(link.peer)
    if (link.active) this.onAudio(link.peer, null)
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
  private remove(id: string) {
    const member = this.member(id)
    if (!member || member.id === this.state.me) return
    clearTimeout(this.lost.get(id))
    this.lost.delete(id)
    const link = this.links.get(id)
    if (link) this.discard(link)
    this.keys.delete(id)
    this.update({ members: this.state.members.filter((m) => m.id !== id) })
    this.message(member.name + ' 离开了房间')
    if (this.hosting) this.syncRoster()
  }
  kick(id: string) {
    if (!this.hosting || !this.keys.has(id)) return
    const key = this.keys.get(id)!
    this.banned.add(key)
    for (const [peer, device] of this.keys) {
      if (device !== key) continue
      this.links.get(peer)?.send({ type: 'bye', kicked: true })
      this.remove(peer)
    }
    this.revoke()
  }
  private broadcast(packet: object) {
    let sent = 0
    for (const link of this.links.values()) if (link.active && link.send(packet)) sent++
    return sent
  }
  send(input: string) {
    const text = input.trim()
    if (!text || text.length > 2000 || this.state.phase !== 'connected') return
    const sent = this.broadcast({ type: 'chat', text })
    this.message(text, this.state.me)
    if (sent < this.state.members.length - 1) this.message('部分成员未连通，未收到这条消息')
  }
  flags(change: Partial<Flags>) {
    const updated = flags({ ...this.me, ...change })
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
  game(id: string, packet: Uint8Array) {
    const link = this.links.get(id)
    if (
      !link?.active ||
      !this.me.game ||
      !this.member(id)?.game ||
      packet.length < 20 ||
      packet.length > 1500 ||
      link.game.readyState !== 'open' ||
      link.game.bufferedAmount >= 128 * 1024
    )
      return
    try {
      link.game.send(new Uint8Array(packet))
    } catch {
      /* Unreliable datagram channel. */
    }
  }
  leave() {
    this.broadcast({ type: 'bye' })
    this.close('')
  }
  private close(error: string, issue?: ConnectionIssue) {
    if (this.done) return
    this.stopNumber()
    this.guest?.stop()
    this.route = undefined
    this.guest = undefined
    for (const signal of this.signals.values()) signal.stop()
    this.signals.clear()
    clearTimeout(this.joinTimer)
    clearTimeout(this.renewTimer)
    clearInterval(this.statsTimer)
    for (const timer of this.lost.values()) clearTimeout(timer)
    for (const link of this.pending) this.discard(link)
    for (const link of this.links.values()) this.discard(link)
    this.keys.clear()
    this.lost.clear()
    this.banned.clear()
    this.password = ''
    this.update({
      ...initial(),
      phase: 'closed',
      error,
      issue,
      guestRequest: undefined,
      hostResponse: undefined,
      answerDeadline: undefined,
    })
  }
}
