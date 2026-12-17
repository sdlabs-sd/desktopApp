// AudioWorklet that forwards raw mono PCM to the page in ~0.5 s blocks.
// The AudioContext runs at 16 kHz, which is what Whisper expects.

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blockSize = sampleRate / 2; // 0.5 s
    this.buffer = new Float32Array(this.blockSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const channels = input.length;
      const frames = input[0].length;
      for (let i = 0; i < frames; i++) {
        let v = 0;
        for (let c = 0; c < channels; c++) v += input[c][i];
        this.buffer[this.offset++] = v / channels;
        if (this.offset === this.blockSize) {
          this.port.postMessage(this.buffer);
          this.buffer = new Float32Array(this.blockSize);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
