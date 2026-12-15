// Run the gate on the audio thread. Window timers can stall when a game has focus.
class VoiceGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'bypass', defaultValue: 0, automationRate: 'k-rate' }]
  }

  constructor() {
    super()
    this.hold = 0
    this.gain = 0
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0][0]
    const output = outputs[0][0]
    if (!input) return true

    // Measure mono, post-WebRTC noise suppression. Hold across quiet syllables.
    let energy = 0
    for (let i = 0; i < input.length; ++i) energy += input[i] * input[i]
    if (energy > input.length * 0.004 ** 2) this.hold = sampleRate * 0.23
    const open = parameters.bypass[0] || this.hold > 0
    this.hold = Math.max(0, this.hold - input.length)

    // Short attack and softer release avoid clicks at word boundaries.
    const delta = open ? 1000 / sampleRate : -100 / sampleRate
    for (let i = 0; i < output.length; ++i) {
      this.gain = Math.min(1, Math.max(0, this.gain + delta))
      output[i] = input[i] * this.gain
    }
    return true
  }
}

registerProcessor('voice-gate', VoiceGate)
