// Local speech-to-text worker. Runs in an Electron utility process so that
// Whisper inference never blocks the main process or the UI.
//
// Receives { id, samples: Float32Array (16 kHz mono), withEmbedding } and
// replies with { id, text, embedding? } or { id, error }.
//
// When withEmbedding is set, it also computes a speaker embedding (a "voice
// fingerprint", WavLM x-vector) so the UI can tell different people in the
// call audio apart (User 1, User 2, ...).
//
// Compute device (CALL_ASSISTANT_DEVICE = auto | gpu | cpu): on Windows the
// models can run on the graphics card through DirectML (any DX12 GPU: NVIDIA,
// AMD, Intel). Measured on an RTX 4050 laptop, per ~9 s of speech:
//   Whisper base   CPU ~1000 ms -> encoder on GPU + decoder on CPU ~900 ms
//   WavLM voices   CPU  ~560 ms -> GPU ~120 ms
// Whisper's decoder writes one token at a time, which a GPU barely speeds up,
// so it stays on the CPU (q8); the encoder (the heavy part) goes to the GPU.
// "auto" uses the GPU when it works and falls back to the CPU. DirectML uses
// Windows' default adapter (on a laptop with two GPUs this is usually the
// discrete one; check Settings > System > Display > Graphics if not).

import { pipeline, env, AutoProcessor, WavLMForXVector } from '@huggingface/transformers';

const cacheDir = process.env.CALL_ASSISTANT_MODEL_DIR;
const modelId = process.env.CALL_ASSISTANT_WHISPER_MODEL || 'Xenova/whisper-base';
const language = process.env.CALL_ASSISTANT_WHISPER_LANGUAGE || '';
const speakerModelId = process.env.CALL_ASSISTANT_SPEAKER_MODEL || 'Xenova/wavlm-base-plus-sv';
const devicePref = process.env.CALL_ASSISTANT_DEVICE || 'auto'; // auto | gpu | cpu
const gpuAvailable = process.platform === 'win32' && process.arch === 'x64';

if (cacheDir) env.cacheDir = cacheDir;

// Download models through Chromium's network stack: it uses the Windows
// certificate store and system proxy settings, so it works behind corporate
// proxies / antivirus TLS inspection where Node's own fetch fails.
try {
  const { net } = await import('electron');
  if (net?.fetch) env.fetch = (url, init) => net.fetch(String(url), init);
} catch {
  // Not running inside Electron (e.g. a plain Node test); keep the default fetch.
}

// Whisper tends to "hear" these phrases in near-silence.
const HALLUCINATIONS = new Set([
  'thank you', 'thank you.', 'thanks for watching!', 'thanks for watching.', 'you', 'you.',
  'bye.', 'bye', '.', '[blank_audio]', '[music]', '(music)', '[silence]', 'okay.',
]);

const notice = (message) => process.parentPort.postMessage({ type: 'status', status: 'notice', message });

// One second of quiet noise, used to check that a freshly loaded model really
// runs on the chosen device (some GPU errors only show up on the first run).
const PROBE = Float32Array.from({ length: 16000 }, () => (Math.random() - 0.5) * 0.001);

// Loads a model on the GPU (when wanted and available), tests it, and falls
// back to the CPU if anything fails. Returns { value, device: 'GPU' | 'CPU' }.
async function loadOnBestDevice(name, loadOn, test) {
  const wantGpu = devicePref !== 'cpu' && gpuAvailable;
  if (wantGpu) {
    try {
      const value = await loadOn(true);
      await test(value);
      return { value, device: 'GPU' };
    } catch (err) {
      notice(`${name} could not use the GPU, so it runs on the CPU instead (${err.message.slice(0, 160)})`);
    }
  } else if (devicePref === 'gpu' && !gpuAvailable) {
    notice('GPU acceleration needs 64-bit Windows; using the CPU.');
  }
  return { value: await loadOn(false), device: 'CPU' };
}

let asr = null;
let loading = null;

function load() {
  if (!loading) {
    process.parentPort.postMessage({ type: 'status', status: 'loading', model: modelId });
    const progress_callback = (p) => {
      if (p.status === 'progress' && p.file?.endsWith('.onnx')) {
        process.parentPort.postMessage({ type: 'status', status: 'downloading', file: p.file, progress: p.progress });
      }
    };
    loading = loadOnBestDevice(
      'Speech recognition',
      (gpu) =>
        pipeline(
          'automatic-speech-recognition',
          modelId,
          gpu
            ? {
                device: { encoder_model: 'dml', decoder_model_merged: 'cpu' },
                dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
                progress_callback,
              }
            : { device: 'cpu', dtype: 'q8', progress_callback },
        ),
      (p) => p(PROBE),
    ).then(({ value, device }) => {
      asr = value;
      process.parentPort.postMessage({ type: 'status', status: 'ready', model: modelId, device });
      return value;
    });
    loading.catch(() => (loading = null)); // allow a retry
  }
  return loading;
}

// ---------------- speaker embeddings ----------------

let speakerLoading = null;
function loadSpeaker() {
  if (!speakerLoading) {
    speakerLoading = (async () => {
      const processor = await AutoProcessor.from_pretrained(speakerModelId);
      // fp32 on purpose: the q8 version mixed up voices in testing (same voice
      // scored 0.40) and was slower; fp32 scored 0.97-0.99 same vs ~0.44 different.
      const { value: model, device } = await loadOnBestDevice(
        'Speaker separation',
        (gpu) =>
          WavLMForXVector.from_pretrained(
            speakerModelId,
            gpu ? { device: 'dml', dtype: 'fp32' } : { device: 'cpu', dtype: 'fp32' },
          ),
        async (m) => m(await processor(PROBE)),
      );
      process.parentPort.postMessage({ type: 'status', status: 'speaker-ready', device });
      return { processor, model };
    })().catch((err) => {
      speakerLoading = null; // allow a retry on the next request
      throw err;
    });
  }
  return speakerLoading;
}

let speakerErrorReported = false;
async function speakerEmbedding(samples) {
  try {
    const { processor, model } = await loadSpeaker();
    const inputs = await processor(samples);
    const { embeddings } = await model(inputs);
    return Array.from(embeddings.data);
  } catch (err) {
    // Diarization is optional: fall back to the plain "Others" label.
    if (!speakerErrorReported) {
      speakerErrorReported = true;
      process.parentPort.postMessage({ type: 'status', status: 'speaker-error', error: err.message });
    }
    return null;
  }
}

// Process one chunk at a time, in arrival order.
let queue = Promise.resolve();

process.parentPort.on('message', (e) => {
  const msg = e.data;
  if (msg?.type === 'warmup') {
    load().catch((err) => process.parentPort.postMessage({ type: 'status', status: 'error', error: err.message }));
    if (msg.speakers) loadSpeaker().catch(() => {}); // errors are reported on first use
    return;
  }
  if (msg?.type !== 'transcribe') return;

  queue = queue.then(async () => {
    try {
      await load();
      const options = { task: 'transcribe', chunk_length_s: 30, return_timestamps: false };
      if (language && !modelId.endsWith('.en')) options.language = language;
      const out = await asr(msg.samples, options);
      let text = (out?.text || '').trim();
      if (HALLUCINATIONS.has(text.toLowerCase())) text = '';
      const embedding = text && msg.withEmbedding ? await speakerEmbedding(msg.samples) : null;
      process.parentPort.postMessage({ type: 'result', id: msg.id, text, embedding });
    } catch (err) {
      process.parentPort.postMessage({ type: 'result', id: msg.id, error: err.message });
    }
  });
});
