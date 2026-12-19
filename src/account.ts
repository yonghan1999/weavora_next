import { isIpTestCenter, OFFICIAL, publicNode, shortIpCenter } from './directory'
import { inviteCode, needsInviteCode, readInviteCode, roomTag } from './inviteCode'
import { locale, t } from './i18n'
import { validResponse } from './accountResponse'
import { native } from './platform'
import { forgetLogin, loadLogin, rememberLogin, type LocalProfile, type SavedLogin } from './loginVault'

export type User = { id: string; name: string }
export type Account = User & { email: string }
export type Device = { id: string; device: string; current: boolean; createdAt: number; expiresAt: number }
export type CodePurpose = 'change' | 'new' | 'delete'
export type Role = 'owner' | 'admin' | 'member'
export type Membership = User & { role: Role; muted: boolean }
export type SavedRoom = {
  id: string
  name: string
  role: Role
  ownerId: string
  max: number
  online: boolean
  memberCount: number
  pendingCount?: number
  hostId: string | null
  epoch: number | null
  updatedAt: number
}
export type JoinRequest = { id: string; name: string; requestedAt: number }
export type RoomDetails = { room: SavedRoom; members: Membership[]; pending: User[]; banned: User[] }
export type Presence = 'online' | 'away' | 'busy' | 'invisible'
export type Friend = User & { online: boolean; status: Exclude<Presence, 'invisible'> | 'offline' }
export type Friends = { friends: Friend[]; incoming: User[]; outgoing: User[]; blocked: User[] }
export type DirectMessage = { id: string; from: string; text: string; time: number }

export function roleName(value: Role) {
  // English distinguishes the saved room owner from the current call host.
  if (value === 'owner') return locale() === 'en' ? t('房间所有者') : t('房主')
  return value === 'admin' ? t('管理员') : t('成员')
}

const messages: Record<string, string> = {
  unauthorized: '登录已过期，请重新登录。',
  invalid_credentials: '邮箱或密码不正确，请重试。',
  invalid_password: '密码需要 8 到 128 个字符，不能全是空格。',
  invalid_email: '请检查邮箱地址。',
  invalid_name: '昵称请使用 1 到 20 个字符。',
  invalid_code: '验证码不正确或已过期，请检查后重试。',
  email_taken: '这个邮箱已经绑定了另一个账号。',
  busy: '操作太频繁，请稍后再试。',
  mail_unavailable: '暂时无法发送邮件，请稍后再试或先以游客身份进入。',
  tls_required: '登录需要安全连接，请检查主站地址。',
  ip_test_disabled: '主站未开启 IP 测试模式，请联系管理员。',
  ip_test_unavailable: '连不上测试主站，请检查 IP、端口和服务器的测试开关。',
  invalid_request: '请检查填写的内容。',
  invalid_response: '主站返回的内容不完整，请重试或检查主站版本。',
  room_full: '房间已满或人数上限过低。',
  not_found: '没有找到这条记录，请刷新后重试。',
  forbidden: '你没有权限执行此操作，请联系房主。',
  lease_expired: '本次联机已结束，请重新进入房间。',
  invalid_proof: '入房验证失效，请重新进入房间。',
  offline: '好友暂不在线，消息没有发出。',
  turn_unavailable: '备用线路暂时不可用。',
  unavailable: '暂时连不上主站，请检查网络后重试。',
}
export class LocalSignOutError extends Error {}
export class ServiceError extends Error {
  constructor(readonly code: string) {
    super(t(Object.hasOwn(messages, code) ? messages[code] : '服务暂时不可用，请稍后再试。'))
  }
}
export function accountServer(input: string) {
  const value = input.trim()
  const parsed = /^(?:https:\/\/|wss:\/\/)?([^/?#\\@\s]+)(?:\/ws|\/)?$/i.exec(value)
  if (!parsed) throw new ServiceError('tls_required')
  try {
    const url = new URL('wss://' + parsed[1] + '/ws').href
    if (publicNode(url)) return url
  } catch {
    // Do not leak a malformed server URL into any error or log.
  }
  throw new ServiceError('tls_required')
}

export function secureOrigin(center: string) {
  if (!publicNode(center) || !center.startsWith('wss:')) throw new ServiceError('tls_required')
  return new URL(center).origin.replace(/^wss:/, 'https:')
}

// Merely typing a WS address or receiving an invite never grants permission
// to send credentials over HTTP. Only the sign-in form can opt in.
export type LoginServer = string | { readonly ipTest: string }

export function ipTestServer(input: string): string | undefined {
  const match = /^(?:(?:http|ws):\/\/)?(\[[a-f\d:]+\]|[\d.]+)(?::([1-9]\d{0,4}))?(?:\/ws|\/)?$/i.exec(
    input.trim(),
  )
  if (!match) return
  const port = match[2] && match[2] !== '80' ? ':' + match[2] : ''
  const center = 'ws://' + match[1].toLowerCase() + port + '/ws'
  if (isIpTestCenter(center)) return center
}

function apiBase(server: LoginServer) {
  if (typeof server === 'string') return secureOrigin(server) + '/v1/'
  if (!isIpTestCenter(server.ipTest)) throw new ServiceError('tls_required')
  return 'http://' + new URL(server.ipTest).host + '/v1/ip-test/'
}

export function roomInvite(center: string, invite: string) {
  const origin = isIpTestCenter(center) ? center : secureOrigin(center) + '/'
  const text = origin + '#room=' + invite
  return needsInviteCode(center) ? inviteCode(roomTag, text) : text
}

export function parseRoomInvite(input: string) {
  const text = input.trim()
  if (!text.startsWith(roomTag)) return parseRoomText(text)
  const decoded = readInviteCode(roomTag, text)
  const room = decoded && parseRoomText(decoded)
  if (room && roomInvite(room.center, room.invite) === text) return room
}

function parseRoomText(text: string) {
  // Test invites are pasted into the app, never opened as an HTTP webpage.
  const test = /^([^#]+)#room=([0-9a-f]{32})$/.exec(text)
  if (test) {
    const center = isIpTestCenter(test[1]) ? test[1] : shortIpCenter(test[1])
    if (center) return { center, invite: test[2] }
  }
  const match = /^https:\/\/([^/?#\\@\s]+)\/#room=([0-9a-f]{32})$/.exec(text)
  if (!match) return
  try {
    const center = accountServer(match[1])
    if (new URL(center).host !== match[1].toLowerCase()) return
    return { center, invite: match[2] }
  } catch {
    return
  }
}

async function request<T>(
  server: LoginServer,
  path: string,
  body: object,
  token?: string,
  signal?: AbortSignal,
): Promise<T> {
  const base = apiBase(server)
  if (!/^(account|rooms|social)\/[a-z]+$/.test(path)) throw new ServiceError('invalid_request')
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, path === 'account/code' ? 18000 : 9500)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      cache: 'no-store',
      keepalive: path === 'account/logout' || path === 'rooms/release',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      body: JSON.stringify(body),
    })
    const data = await res.json()
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ServiceError('unavailable')
    if (!res.ok || data.error)
      throw new ServiceError(typeof data.error === 'string' ? data.error : 'unavailable')
    if (!validResponse(path, data)) throw new ServiceError('invalid_response')
    return data
  } catch (err) {
    if (err instanceof ServiceError || signal?.aborted) throw err
    throw new ServiceError(typeof server === 'string' ? 'unavailable' : 'ip_test_unavailable')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

// Pin the chosen transport for the lifetime of this session. No redirects,
// automatic downgrade or reuse of a saved HTTPS session for a test server.
export class AccountClient {
  readonly center: string
  readonly #server: LoginServer
  get ipTest() {
    return typeof this.#server !== 'string'
  }
  private closed = false
  private deleting = false
  private expiredWhileDeleting = false
  readonly #token: string
  private vaultId?: string
  private guestCenter: string
  private writing = Promise.resolve()
  profile: LocalProfile = { avatar: '', history: false }
  private readonly lifetime = new AbortController()
  constructor(
    server: LoginServer,
    token: string,
    readonly user: Account,
    private readonly expiresAt: number,
    saved?: SavedLogin,
  ) {
    this.#server = typeof server === 'string' ? server : { ipTest: server.ipTest }
    apiBase(this.#server)
    this.center = typeof this.#server === 'string' ? this.#server : this.#server.ipTest
    if (this.ipTest && saved) throw new ServiceError('tls_required')
    this.#token = token
    this.guestCenter = saved?.guestCenter ?? this.center
    if (saved) {
      this.vaultId = saved.id
      this.profile = { avatar: saved.avatar, history: saved.history, network: saved.network }
    }
    if (
      !/^[a-f0-9]{64}$/.test(token) ||
      !/^[a-f0-9]{32}$/.test(user.id) ||
      !user.name ||
      !user.email ||
      !Number.isSafeInteger(expiresAt)
    )
      throw new ServiceError('unauthorized')
  }
  expired?: () => void
  async call<T = { ok: true }>(path: string, body: object = {}): Promise<T> {
    if (this.closed) throw new ServiceError('unauthorized')
    const deleting = path === 'account/delete'
    if (deleting && this.deleting) throw new ServiceError('busy')
    if (deleting) this.deleting = true
    try {
      const result = await request<T>(this.#server, path, body, this.#token, this.lifetime.signal)
      // A successful deletion revokes the session immediately. A concurrent
      // inbox or rooms poll must not preempt the local history cleanup.
      if (deleting) this.dispose()
      return result
    } catch (e) {
      const denied = e instanceof ServiceError && e.code === 'unauthorized'
      if (!this.closed && (denied || (deleting && this.expiredWhileDeleting))) {
        if (this.deleting && !deleting) this.expiredWhileDeleting = true
        else {
          this.dispose()
          this.expired?.()
        }
      }
      if (this.closed && !denied) throw new ServiceError('unauthorized')
      throw e
    } finally {
      if (deleting) this.deleting = false
    }
  }
  async code(purpose: CodePurpose, email: string) {
    return this.call('account/code', { email, purpose, language: locale() })
  }
  private credential() {
    return {
      guestCenter: this.guestCenter,
      center: this.center,
      token: this.#token,
      expiresAt: this.expiresAt,
      ...this.profile,
    }
  }
  get remembered() {
    return !!this.vaultId
  }
  async remember(enabled: boolean, guestCenter = this.center, signal?: AbortSignal) {
    if (this.ipTest) {
      if (enabled) throw new ServiceError('tls_required')
      return
    }
    this.guestCenter = guestCenter
    if (enabled) this.vaultId = await rememberLogin(this.credential(), undefined, signal)
    else await forgetLogin(undefined, signal)
  }
  setLocalProfile(next: LocalProfile) {
    this.profile = next
    const id = this.vaultId
    if (!id || this.closed) return Promise.resolve()
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        if (this.vaultId === id && !this.closed) await rememberLogin(this.credential(), id)
      })
    return this.writing
  }
  forget() {
    const id = this.vaultId
    this.vaultId = undefined
    return id ? forgetLogin(id) : Promise.resolve(false)
  }
  dispose() {
    this.closed = true
    this.lifetime.abort()
  }
  // Explicit sign-out removes local access immediately, even offline.
  // Keep the revocation request independent of pending UI work.
  async signOut() {
    const pending = this.closed
      ? Promise.resolve(true)
      : request(this.#server, 'account/logout', {}, this.#token).then(
          () => true,
          () => false,
        )
    this.dispose()
    try {
      await this.forget()
    } catch {
      throw new LocalSignOutError()
    }
    if (!(await pending)) throw new ServiceError('unavailable')
  }
  async endTemporarySession() {
    if (!this.remembered && !this.closed) await this.signOut().catch(() => {})
  }
  async saveProfile(name: string) {
    const { user } = await this.call<{ user: Account }>('account/profile', { name })
    this.user.name = user.name
  }
  rooms() {
    return this.call<{ rooms: SavedRoom[]; pending: JoinRequest[] }>('rooms/list')
  }
  withdraw({ id, requestedAt }: JoinRequest) {
    return this.call<{ ok: true; status?: 'member' }>('rooms/withdraw', { roomId: id, requestedAt })
  }
  details(roomId: string) {
    return this.call<RoomDetails>('rooms/get', { roomId })
  }
}

export function loginCode(
  center: LoginServer,
  email: string,
  purpose: 'register' | 'reset' | 'login',
  signal?: AbortSignal,
) {
  if ((typeof center !== 'string') !== (purpose === 'login')) throw new ServiceError('tls_required')
  return request<{ ok: boolean }>(
    center,
    'account/code',
    { email, purpose, language: locale() },
    undefined,
    signal,
  )
}

type Credentials =
  | { action: 'login'; password: string }
  | { action: 'register'; password: string; code: string; name: string }
  | { action: 'reset'; password: string; code: string }
  | { action: 'ipTest'; code: string; name: string }

export async function login(
  center: LoginServer,
  email: string,
  credentials: Credentials,
  signal?: AbortSignal,
  remember = false,
) {
  const chosen = typeof center === 'string' ? center : { ipTest: center.ipTest }
  // The isolated HTTP test API must never receive a real password.
  const test = credentials.action === 'ipTest'
  if ((typeof chosen !== 'string') !== test) throw new ServiceError('tls_required')
  const result = await request<{ user: Account; token: string; expiresAt: number }>(
    chosen,
    test ? 'account/login' : 'account/' + credentials.action,
    {
      email,
      device: native ? 'Weavora · Windows' : 'Weavora · Web',
      remember: !test && remember,
      ...(!test && { password: credentials.password }),
      ...(credentials.action !== 'login' && { code: credentials.code }),
      ...('name' in credentials && credentials.name.trim() && { name: credentials.name.trim() }),
    },
    undefined,
    signal,
  )
  return new AccountClient(chosen, result.token, result.user, result.expiresAt)
}

export async function restoreLogin(guestCenter: string = OFFICIAL, signal?: AbortSignal) {
  const saved = await loadLogin()
  // A changed guest configuration must neither receive a saved token nor
  // automatically revive a different authority's login.
  if (!saved || saved.guestCenter !== guestCenter || signal?.aborted) return
  const center = saved.center
  secureOrigin(center)
  if (saved.expiresAt <= Date.now()) {
    await forgetLogin(saved.id)
    return
  }
  try {
    const { user } = await request<{ user: Account }>(center, 'account/me', {}, saved.token, signal)
    return new AccountClient(center, saved.token, user, saved.expiresAt, saved)
  } catch (e) {
    if (e instanceof ServiceError && e.code === 'unauthorized') await forgetLogin(saved.id)
    throw e
  }
}
