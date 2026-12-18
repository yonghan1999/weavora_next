"""Opt-in isolated test. Pass a synthetic mono 48 kHz PCM16 WAV and a trusted libopus 1.5.2 library."""
import base64
import ctypes as c
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import wave

# Keep the fixture in memory. Do not load an application, microphone or remote resource.
ENCODE = r'''
import {chromium} from 'playwright'
import {readFileSync} from 'node:fs'
const audio = readFileSync(0).toString('base64')
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  const url = 'http://127.0.0.1:38127/lab'
  await page.route('**/*', r => r.request().url() === url ? r.fulfill({contentType:'text/html',body:'<title>Opus</title>'}) : r.abort())
  await page.goto(url)
  const rows = await page.evaluate(async audio => {
    const raw = Uint8Array.from(atob(audio), v => v.charCodeAt(0))
    const rows = []
    for (const extra of [{}, {useinbandfec:true,packetlossperc:10}]) {
      const config = {codec:'opus',sampleRate:48000,numberOfChannels:1,bitrate:56000,
        bitrateMode:'constant',opus:{frameDuration:20000,...extra}}
      const checked = await AudioEncoder.isConfigSupported(config)
      if (!checked.supported || Object.keys(extra).some(k => checked.config.opus?.[k]!==extra[k])) throw Error('Unsupported config')
      const packets = []
      let failed = false
      const enc = new AudioEncoder({error:()=>{failed=true},output:chunk=>{
        const buf = new Uint8Array(chunk.byteLength)
        chunk.copyTo(buf)
        packets.push(btoa(String.fromCharCode(...buf)))
      }})
      enc.configure(config)
      for (let i=0;i<320;i++) {
        const frame = new AudioData({format:'s16',sampleRate:48000,numberOfChannels:1,numberOfFrames:960,
          timestamp:i*20000,data:raw.subarray(i*1920,(i+1)*1920)})
        enc.encode(frame)
        frame.close()
      }
      await enc.flush()
      enc.close()
      if (failed || !packets.length) throw Error('Encoding error')
      rows.push({extra,packets})
    }
    return rows
  }, audio)
  process.stdout.write(JSON.stringify({chromium:browser.version(),rows}))
} finally {
  await browser.close()
}
'''


def decode(opus, packets, missing, use_fec):
    # Each mask gets one fresh decoder. A successor can repair one slot and is
    # then decoded normally. No FEC available means libopus falls back to PLC.
    error = c.c_int()
    state = opus.opus_decoder_create(48000, 1, c.byref(error))
    if not state or error.value:
        raise RuntimeError('Cannot initialize decoder')
    pcm = (c.c_int16 * 960)()
    frames = []
    try:
        for i, packet in enumerate(packets):
            repair = use_fec and i in missing and i + 1 not in missing and i + 1 < len(packets)
            if i in missing:
                packet = packets[i + 1] if repair else None
            if opus.opus_decode(state, packet, len(packet or b''), pcm, 960, int(repair)) != 960:
                raise RuntimeError('Unexpected Opus duration')
            frames.append(bytes(pcm))
    finally:
        opus.opus_decoder_destroy(state)
    return frames


def gap_error(reference, decoded, gaps):
    # Compare only dropped slots against lossless delivery of the SAME bitstream.
    return sum(abs(a - b) for i in gaps for a, b in zip(memoryview(reference[i]).cast('h'),
                                                       memoryview(decoded[i]).cast('h')))


def main(wav, library):
    with wave.open(wav, 'rb') as f:
        assert (f.getnchannels(), f.getframerate(), f.getsampwidth()) == (1, 48000, 2)
        pcm = f.readframes(320 * 960)
        assert len(pcm) == 320 * 1920
    opus = c.CDLL(str(Path(library).resolve(strict=True)))
    opus.opus_decoder_create.argtypes = [c.c_int32, c.c_int, c.POINTER(c.c_int)]
    opus.opus_decoder_create.restype = c.c_void_p
    opus.opus_decoder_destroy.argtypes = [c.c_void_p]
    opus.opus_decoder_destroy.restype = None
    opus.opus_decode.argtypes = [c.c_void_p, c.c_char_p, c.c_int32, c.POINTER(c.c_int16), c.c_int, c.c_int]
    opus.opus_decode.restype = c.c_int
    inspect = opus.opus_packet_has_lbrr
    inspect.argtypes = [c.c_char_p, c.c_int32]
    inspect.restype = c.c_int
    data = json.loads(subprocess.run(['node', '--input-type=module', '-e', ENCODE], input=pcm,
                                     stdout=subprocess.PIPE, check=True, timeout=60).stdout)
    print(data['chromium'], 'pcm sha256', hashlib.sha256(pcm).hexdigest())
    for row in data['rows']:
        packets = [base64.b64decode(p) for p in row['packets']]
        flags = [inspect(p, len(p)) for p in packets]
        assert set(flags) <= {0, 1}
        reference = decode(opus, packets, set(), False)
        # Enumerate every offset of a periodic mask. Exclude the final frame: no next packet.
        result = {'extra': row['extra'], 'packets': len(packets), 'sizes': sorted(set(map(len, packets))),
                  'lbrr': sum(flags)}
        for length in (1, 5):
            period = length * 20
            hits = gaps = plc_error = fec_error = 0
            for offset in range(period):
                missing = {i for i in range(len(flags)) if (i + offset) % period < length}
                scored = missing - {len(flags) - 1}
                gaps += len(scored)
                hits += sum(flags[i + 1] for i in scored if i + 1 not in missing)
                plc_error += gap_error(reference, decode(opus, packets, missing, False), scored)
                fec_error += gap_error(reference, decode(opus, packets, missing, True), scored)
            result[f'burst{length}'] = {'opportunity': [hits, gaps, round(100 * hits / gaps, 2)],
                                        'plcMAE': round(plc_error / (gaps * 960), 2),
                                        'fecMAE': round(fec_error / (gaps * 960), 2)}
        print(json.dumps(result))


if __name__ == '__main__':
    main(*sys.argv[1:])
