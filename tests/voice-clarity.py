"""Run from the repository root with Python, SciPy, NumPy, FFmpeg/Flite and Playwright Chromium."""
import json
import os
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from subprocess import check_output, run
from tempfile import TemporaryDirectory

import numpy as np
from scipy.io.wavfile import write
from scipy.signal import correlate

RATE = 48000
PROFILES = ['raw', 'balanced', 'strong']


def rms(x):
    return np.sqrt(np.mean(np.square(x)))


def db(x):
    return 20 * np.log10(max(x, 1e-6))


def level(x, target):
    return x * (10 ** (target / 20) / rms(x))


def voice(name, text):
    data = check_output([
        'ffmpeg', '-nostdin', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1',
        '-f', 'lavfi', '-i', f'flite=text={text}:voice={name}', '-ar', str(RATE), '-f', 'f32le', '-',
    ])
    x = np.frombuffer(data, dtype='<f4').astype(float)
    active = np.flatnonzero(np.abs(x) > np.max(np.abs(x)) * 0.01)
    return x[max(0, active[0] - RATE // 100):active[-1] + RATE // 100]


def program(gain_check=False, scene=None):
    first = level(voice('slt', 'Check the window and move to the left'), -24)
    second = level(voice('rms', 'Two players at the door behind us'), -24)
    if gain_check:
        first, second = second, first
    pause = 7 * RATE // 5
    clean = np.concatenate([np.zeros(RATE), first, np.zeros(pause), second, np.zeros(pause)])
    start2 = RATE + len(first) + pause
    commands = [(RATE, RATE + len(first)), (start2, start2 + len(second))]

    if gain_check:
        # Reverse the order and repeat the same pair after the device has settled.
        scenes = []
        for i, name in enumerate(('reverse', 'repeat')):
            start = RATE + i * len(clean)
            scenes.append((name, [(a + start, b + start) for a, b in commands], start + len(clean)))
        return np.concatenate([np.zeros(RATE), clean, clean, np.zeros(RATE)]), (first, second), scenes

    # One identical burst pattern in each noisy scene.
    rng = np.random.default_rng(365)
    t = np.arange(len(clean)) / RATE
    electrical = sum(g * np.sin(2 * np.pi * f * t) for f, g in [(50, 1), (100, .5), (150, .3)])
    keys = rng.normal(0, .09, len(t))
    k = np.arange(RATE // 50)
    for i in range(0, len(t) - len(k), 7241):
        keys[i:i + len(k)] += 9 * np.exp(-k / 160) * (
            np.sin(2 * np.pi * k * 1200 / RATE) + rng.normal(0, .45, len(k)))
        keys[i + 570] += 14
    mechanical = level(electrical + keys, -34)
    words = voice('awb', 'Keep running and look for the red team on the other side of the bridge')
    other = voice('kal16', 'Turn around and give me a hand we need to get out of here')
    background = np.resize(level(words, 0), len(t)) + np.resize(level(other, 0), len(t))
    parts = [np.zeros(RATE)]
    scenes = []
    for name, noise in [
        ('clean', 0), ('keys+hum', mechanical),
        ('voices-6', mechanical + level(background, -30)),
        ('voices+0', mechanical + level(background, -24)),
    ]:
        if scene and scene != name:
            continue
        offset = sum(map(len, parts))
        scenes.append((name, [(a + offset, b + offset) for a, b in commands], offset + len(clean)))
        parts.append(clean + noise)
    signal = np.concatenate([*parts, np.zeros(RATE)])
    if np.max(np.abs(signal)) >= .999:
        raise ValueError('Clipping in the test input')
    return signal, (first, second), scenes


def alignment(signal, stimulus, a, b):
    # One constant offset per phrase. No dynamic time warping or gain fitting.
    # Align to the full input, including background talk, so that choosing a
    # lag cannot optimise the clean voice score in a noisy recording.
    target = stimulus[a:b]
    start = a - RATE
    data = signal[start:b + RATE]
    score = correlate(data, target, mode='valid', method='fft')
    offset = np.argmax(score)
    aligned = data[offset:offset + len(target)]
    corr = score[offset] / max(len(target) * rms(target) * rms(aligned), 1e-12)
    return start + offset - a, aligned, corr


def envelope(x):
    # 32 ms Hann windows every 10 ms. Third-octave bands, 150–3810 Hz.
    frames = np.lib.stride_tricks.sliding_window_view(x, 1536)[::480]
    power = np.abs(np.fft.rfft(frames * np.hanning(1536), n=2048)) ** 2
    freq = np.fft.rfftfreq(2048, 1 / RATE)
    edges = 150 * 2 ** ((np.arange(16) - .5) / 3)
    return np.stack([np.sqrt(power[:, (freq >= a) & (freq < b)].sum(axis=1))
                     for a, b in zip(edges, edges[1:])])


def similarity(x, y):
    # Average envelope correlation across bands. Not a word recognition score.
    a, b = envelope(x), envelope(y)
    a -= a.mean(axis=1, keepdims=True)
    b -= b.mean(axis=1, keepdims=True)
    norms = np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1)
    return np.mean((a * b).sum(axis=1) / np.maximum(norms, 1e-12))


def save_clip(destination, name, mode, pcm, start, end):
    # Use one constant crop for both phrases, preserving their relative timing
    # and the actual level the receiver heard.
    if start < 0 or end > len(pcm) or start >= end:
        raise ValueError('Incomplete audio clip')
    data = np.round(pcm[start:end] * 32767).astype('<i2').tobytes()
    output = destination / f'{name}-{mode}.flac'
    run(['ffmpeg', '-loglevel', 'error', '-n', '-threads', '1', '-f', 's16le',
         '-ar', str(RATE), '-ac', '1', '-i', '-', '-c:a', 'flac', '-compression_level', '8',
         str(output)], input=data, check=True)
    decoded = check_output(['ffmpeg', '-nostdin', '-loglevel', 'error', '-threads', '1',
                            '-i', str(output), '-f', 's16le', '-'])
    if decoded != data:
        raise ValueError('FLAC verification failed')
    return sha256(output.read_bytes()).hexdigest()


def measure(mode, recordings, stimulus, targets, scenes, *, export=None, stats=None):
    for channel, pcm in recordings.items():
        if len(pcm) < len(stimulus) or not np.isfinite(pcm).all():
            raise ValueError('Invalid capture for ' + mode + ' ' + channel)
        print(mode, channel, 'peak', round(float(np.max(np.abs(pcm))), 4),
              'near-full-scale', np.count_nonzero(np.abs(pcm) >= .999))
    print('scene        similarity(mic/sent/heard) active.dBFS pause.dBFS delay.ms min.xcorr drift.ms')
    for name, spans, end in scenes:
        scores, lags, confidence = {}, {}, []
        for channel, signal in recordings.items():
            segments = [alignment(signal, stimulus, a, b) for a, b in spans]
            lags[channel] = np.array([lag for lag, _, _ in segments])
            confidence.extend(corr for _, _, corr in segments)
            scores[channel] = np.mean([
                similarity(x, y) for x, (_, y, _) in zip(targets, segments)
            ])

        # A stable mic timing alone can hide changes at the receiving end.
        # Reject unmatched segments on any clock before interpreting pauses.
        delay = (lags['heard'] - lags['mic']) * 1000 / RATE
        drift = max(np.ptp(timing) for timing in lags.values()) * 1000 / RATE
        if min(confidence) < .25 or delay.min() < 0 or delay.max() > 350 or drift > 80:
            print(f'{name:12} unreliable alignment or distorted audio, '
                  f'min.xcorr={min(confidence):.3f}, drift={drift:.1f} ms. Check recording and processing load.')
            continue

        # Measure speech intervals and pauses separately, after the gate tail.
        heard = recordings['heard']
        (a, b), (c, d) = spans
        x, y = lags['heard']
        first, second = heard[a + x:b + x], heard[c + y:d + y]
        active = np.concatenate([first, second])
        pause = np.concatenate([
            heard[b + x + RATE // 2:c + y - RATE // 5],
            heard[d + y + RATE // 2:end + y - RATE // 5],
        ])
        summary = ' / '.join(f'{score:.3f}' for score in scores.values())
        print(f'{name:12} {summary}     {db(rms(active)):6.1f}      {db(rms(pause)):6.1f}',
              f'   {delay.mean():6.1f}     {min(confidence):.3f}    {drift:5.1f}')
        if export is not None:
            if (stats.get('sampleRate') != RATE or stats.get('lost') != 0 or
                    any(np.max(np.abs(pcm)) >= .999 for pcm in recordings.values())):
                print('Clip excluded: check sample rate, packet loss or clipping.')
                continue
            stats['flacSHA256'] = save_clip(export, name, mode, heard, a - RATE + x, end + x)
            stats['offsetsSamples'] = {key: value.tolist() for key, value in lags.items()}
            stats['minCorrelation'] = float(min(confidence))
            stats['talkDBFS'] = float(db(rms(active)))
            stats['pauseDBFS'] = float(db(rms(pause)))
        if name in ('clean', 'reverse', 'repeat'):
            print(f'  Received level by phrase {db(rms(first)):.1f}, {db(rms(second)):.1f} dBFS')


def main():
    parser = ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--profile', choices=PROFILES, help='Measure a single profile')
    modes.add_argument('--check-agc', action='store_true',
                       help='Repeat clean speech in reverse order with strong suppression and AGC on/off')
    parser.add_argument('--scene', choices=['clean', 'keys+hum', 'voices-6', 'voices+0'],
                        help='Run one scene alone with a newly opened microphone')
    parser.add_argument('--settle-ms', type=int, default=750,
                        help='Wait this long after connecting before opening the microphone (default 750)')
    parser.add_argument('--export-clips', type=Path, metavar='NEW_DIR',
                        help='Export checked receive-side FLAC clips for a single --scene')
    args = parser.parse_args()
    if not 0 <= args.settle_ms <= 60000:
        parser.error('Use --settle-ms in the range 0 to 60000')
    if args.export_clips and not args.scene:
        parser.error('--export-clips needs --scene')
    gain_check = args.check_agc
    if gain_check and args.scene:
        parser.error('Use --scene without --check-agc')
    profiles = [args.profile] if args.profile else PROFILES
    if gain_check:
        profiles = ['strong', 'strong-no-agc']
    signal, targets, scenes = program(gain_check, args.scene)
    print('duration', round(len(signal) / RATE, 2), 's, peak', round(float(np.max(np.abs(signal))), 4), flush=True)
    with TemporaryDirectory() as temp:
        path = Path(temp)
        write(path / 'mic.wav', RATE, np.round(signal * 32767).astype('<i2'))
        if args.export_clips is not None:
            try:
                args.export_clips.mkdir(mode=0o700)
            except OSError as error:
                parser.error(f'Cannot create new export directory: {error}')
        run(['node', Path(__file__).with_name('record-voice-call.mjs'), path,
             str(len(signal)), *profiles], check=True,
            env={**os.environ, 'WEAVORA_VOICE_SETTLE_MS': str(args.settle_ms)})
        reports = {}
        for mode in profiles:
            recordings = {name: np.fromfile(path / (mode + '-' + name), dtype='<f4')
                          for name in ('mic', 'sent', 'heard')}
            stats = json.loads((path / (mode + '-stats.json')).read_text())
            reports[mode] = stats
            measure(mode, recordings, signal, targets, scenes, export=args.export_clips, stats=stats)
        if args.export_clips is not None:
            report = {'scene': args.scene, 'inputSHA256': sha256((path / 'mic.wav').read_bytes()).hexdigest(),
                      'profiles': reports}
            with (args.export_clips / 'report.json').open('x', encoding='utf-8') as f:
                json.dump(report, f, indent=2)
            if any('flacSHA256' not in rec for rec in reports.values()):
                raise SystemExit('Some clips were rejected. Check the alignment and recording diagnostics.')


if __name__ == '__main__':
    main()
