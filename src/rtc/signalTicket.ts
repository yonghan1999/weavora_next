import { ServiceError, type AccountClient } from '../account/account'

// Never disclose a bearer token to a room or an invitation endpoint.
// Each new socket presents a single-use ticket in its first frame.
export async function signalTicket(client: AccountClient, url: string) {
  const service =
    url === client.center ? 'room' : url === new URL('/numbers', client.center).href ? 'numbers' : undefined
  if (!service) throw new ServiceError('forbidden')
  const { ticket } = await client.call<{ ticket: string }>('account/ticket', { service })
  if (!/^[a-f0-9]{64}$/.test(ticket)) throw new ServiceError('invalid_request')
  return ticket
}
