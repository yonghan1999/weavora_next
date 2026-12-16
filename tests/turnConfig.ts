// A test option may choose only a transport, never an arbitrary endpoint.
export const turnTransport = process.env.WEAVORA_TEST_TURN_TRANSPORT || 'udp'
export function testTurnUrl(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid local TURN port')
  switch (turnTransport) {
    case 'udp':
      return 'turn:127.0.0.1:' + port + '?transport=udp'
    case 'tcp':
      return 'turn:127.0.0.1:' + port + '?transport=tcp'
    case 'tls':
      return 'turns:127.0.0.1:' + port + '?transport=tcp'
    default:
      throw Error('Invalid local TURN transport')
  }
}
