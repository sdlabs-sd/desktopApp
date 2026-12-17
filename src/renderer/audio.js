// Captures two audio streams and turns them into speech "utterances":
//   - "Me":     your microphone
//   - "Others": system audio (Windows loopback) = whatever the call app plays
// Keeping them separate gives free speaker labels without diarization.
//
// A simple energy-based voice detector groups 0.5 s blocks into utterances:
// an utterance ends after ~1 s of silence or at 15 s, then is handed to
// onUtterance(speaker, Float32Array) for transcription.

/* exported AudioCapture */
class AudioCapture {
  constructor({ onUtterance, onLevel, silenceThreshold = 0.008 }) {
    this.onUtterance = onUtterance;
    this.onLevel = onLevel;
    this.silenceThreshold = silenceThreshold;
    this.streams = [];
    this.ctx = null;
    this.muted = {}; // speaker -> true while that source must not be recorded
  }

  // Stop or resume recording one source. When muting, speech captured before
  // the mute is kept, minus the last second, which covers the time it takes
  // to notice that the call app was muted.
  setMuted(speaker, on) {
    if (!!this.muted[speaker] === !!on) return;
    this.muted[speaker] = !!on;
    if (!on) return;
    for (const tap of this.taps || []) {
      if (tap.speaker !== speaker) continue;
      tap.state.blocks.splice(-2);
      tap.state.speechBlocks = Math.min(tap.state.speechBlocks, tap.state.blocks.length);
      this.flush(speaker, tap.state);
    }
  }

  async start({ mic = true, system = true } = {}) {
    this.ctx = new AudioContext({ sampleRate: 16000 });
    await this.ctx.audioWorklet.addModule('pcm-worklet.js');
    // Worklet nodes must be connected to the destination to be processed;
    // route them through a muted gain so nothing is played back.
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(this.ctx.destination);

    const started = [];
    if (mic) {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.tap(micStream, 'Me');
      started.push('microphone');
    }
    if (system && (await this.startAllDevices())) {
      started.push('system audio');
    } else if (system) {
      // Fallback: Chromium loopback, which only hears the default playback device.
      try {
        const sys = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        // Video is only requested because the API requires it; turn it off.
        sys.getVideoTracks().forEach((t) => (t.enabled = false));
        if (sys.getAudioTracks().length) {
          this.tap(new MediaStream(sys.getAudioTracks()), 'Others');
          this.streams.push(sys);
          started.push('system audio');
        }
      } catch (err) {
        console.warn('System audio capture unavailable:', err);
      }
    }
    return started;
  }

  // Call audio from every playback device (speakers, wired / USB / Bluetooth
  // headsets), recorded by a helper in the main process. Returns false if the
  // helper is unavailable, so the caller can fall back.
  async startAllDevices() {
    if (!window.api?.sysAudio) return false;
    const speaker = 'Others';
    const state = { blocks: [], speechBlocks: 0, silentRun: 0 };
    const blockSize = 8000; // 0.5 s at 16 kHz, same as pcm-worklet.js
    let block = new Float32Array(blockSize);
    let offset = 0;
    this.offSysPcm = window.api.sysAudio.onPcm((pcm) => {
      let i = 0;
      while (i < pcm.length) {
        const n = Math.min(blockSize - offset, pcm.length - i);
        block.set(pcm.subarray(i, i + n), offset);
        offset += n;
        i += n;
        if (offset === blockSize) {
          this.handleBlock(speaker, state, block);
          block = new Float32Array(blockSize);
          offset = 0;
        }
      }
    });
    try {
      await window.api.sysAudio.start();
    } catch (err) {
      console.warn('All-device call audio unavailable, using default device only:', err);
      this.offSysPcm();
      this.offSysPcm = null;
      return false;
    }
    this.sysAudioOn = true;
    (this.taps ||= []).push({ speaker, state });
    return true;
  }

  tap(stream, speaker) {
    this.streams.push(stream);
    const src = this.ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(this.ctx, 'pcm-capture');
    const state = { blocks: [], speechBlocks: 0, silentRun: 0 };

    node.port.onmessage = (e) => this.handleBlock(speaker, state, e.data);
    src.connect(node);
    node.connect(this.sink);
    state.node = node;
    (this.taps ||= []).push({ speaker, state });
  }

  // Voice detection on one 0.5 s block of 16 kHz mono audio.
  handleBlock(speaker, state, block) {
    if (this.muted[speaker]) {
      this.onLevel?.(speaker, 0);
      return; // dropped: never buffered, never transcribed
    }
    let sum = 0;
    for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
    const rms = Math.sqrt(sum / block.length);
    this.onLevel?.(speaker, rms);

    const voiced = rms >= this.silenceThreshold;
    if (voiced) {
      state.blocks.push(block);
      state.speechBlocks++;
      state.silentRun = 0;
    } else if (state.blocks.length) {
      state.blocks.push(block);
      state.silentRun++;
    }
    // Flush after ~1 s of silence, or when the utterance reaches 15 s.
    if (state.blocks.length && (state.silentRun >= 2 || state.blocks.length >= 30)) {
      this.flush(speaker, state);
    }
  }

  flush(speaker, state) {
    const blocks = state.blocks;
    const enoughSpeech = state.speechBlocks >= 2; // ignore < 1 s blips
    state.blocks = [];
    state.speechBlocks = 0;
    state.silentRun = 0;
    if (!enoughSpeech) return;
    const out = new Float32Array(blocks.reduce((n, b) => n + b.length, 0));
    let o = 0;
    for (const b of blocks) {
      out.set(b, o);
      o += b.length;
    }
    this.onUtterance(speaker, out);
  }

  async stop() {
    if (this.sysAudioOn) {
      this.sysAudioOn = false;
      this.offSysPcm?.();
      this.offSysPcm = null;
      await window.api.sysAudio.stop().catch(() => {});
    }
    for (const { speaker, state } of this.taps || []) this.flush(speaker, state);
    this.taps = [];
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.streams = [];
    if (this.ctx) await this.ctx.close();
    this.ctx = null;
  }
}
