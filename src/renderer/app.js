/* global AudioCapture, marked, DOMPurify */
const $ = (id) => document.getElementById(id);

const state = {
  running: false,
  startedAt: null, // Date
  timerHandle: null,
  liveHandle: null,
  capture: null,
  entries: [], // { t: seconds from start, speaker, text }
  speakers: [], // voices heard in the call audio: { label, sum, centroid, count }
  pending: 0,
  sttChain: Promise.resolve(),
  transcriptVersion: 0,
  analyzedVersion: 0,
  liveBusy: false,
  insights: null,
  // Accumulated across live refreshes so nothing scrolls out of view.
  actionItems: new Map(),
  decisions: new Map(),
  // Screen reading: notes Claude wrote from screenshots, { t: seconds from start, text }.
  screenNotes: [],
  screenHandle: null,
  screenBusy: false,
  screenErrorShown: false,
  // Mic mute sync: the call app's mute state, and a manual pause by the user.
  callMute: { state: 'unknown', app: '' },
  manualMute: false,
  lastSession: null, // inputs for MOM regeneration
  momText: '',
  savedDir: null,
  settings: null,
};

// ---------------- helpers ----------------

function toast(msg, ms = 4000) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.h);
  toast.h = setTimeout(() => (el.hidden = true), ms);
}

const pad = (n) => String(n).padStart(2, '0');
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(sec % 60)}` : `${pad(m)}:${pad(sec % 60)}`;
}
const elapsed = () => (state.startedAt ? (Date.now() - state.startedAt.getTime()) / 1000 : 0);

function transcriptText(entries = state.entries) {
  return entries.map((e) => `[${fmtClock(e.t)}] ${e.speaker}: ${e.text}`).join('\n');
}

function screenText(notes = state.screenNotes) {
  return notes.map((n) => `[${fmtClock(n.t)}] ${n.text}`).join('\n\n');
}

function renderMarkdown(el, md) {
  el.innerHTML = DOMPurify.sanitize(marked.parse(md || ''));
}

function fillList(id, items, fmt = (x) => x) {
  const ul = $(id);
  ul.replaceChildren();
  if (!items || !items.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '—';
    ul.append(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = fmt(item);
    ul.append(li);
  }
}

// ---------------- tabs ----------------

document.querySelectorAll('.tab').forEach((btn) =>
  btn.addEventListener('click', () => showTab(btn.dataset.tab)),
);
function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('tab-live').hidden = name !== 'live';
  $('tab-mom').hidden = name !== 'mom';
}

// ---------------- transcript ----------------

function addEntry(entry) {
  state.entries.push(entry);
  state.entries.sort((a, b) => a.t - b.t);
  state.transcriptVersion++;
  renderTranscript();
}

function renderTranscript() {
  const box = $('transcript');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  for (const e of state.entries) {
    const row = document.createElement('div');
    row.className = `line ${speakerClass(e.speaker)}`;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${fmtClock(e.t)} · ${e.speaker}`;
    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = e.text;
    row.append(meta, text);
    box.append(row);
  }
  if (nearBottom) box.scrollTop = box.scrollHeight;
  $('pendingCount').textContent = state.pending ? `transcribing ${state.pending}…` : '';
}

function speakerClass(speaker) {
  if (speaker === 'Me') return 'me';
  if (speaker === 'Note') return 'note';
  const n = /^User (\d+)$/.exec(speaker);
  return n ? `others u${(Number(n[1]) - 1) % 6}` : 'others';
}

// ---------------- speaker separation (call audio) ----------------
// Each "Others" utterance comes with a voice embedding. We compare it with the
// voices heard so far (cosine similarity to each speaker's average voice) and
// either reuse that speaker's label or start a new one: User 1, User 2, ...

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

function dot(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

function assignSpeaker(embedding) {
  const e = normalize(embedding);
  const threshold = Number(state.settings.speakerThreshold) || 0.8;
  const max = Math.max(0, Math.floor(Number(state.settings.maxOtherSpeakers) || 0));

  let best = null;
  let bestSim = -1;
  for (const sp of state.speakers) {
    const sim = dot(sp.centroid, e);
    if (sim > bestSim) [best, bestSim] = [sp, sim];
  }
  const canAddSpeaker = !max || state.speakers.length < max;
  if (!best || (bestSim < threshold && canAddSpeaker)) {
    const sp = { label: `User ${state.speakers.length + 1}`, sum: e.slice(), centroid: e, count: 1 };
    state.speakers.push(sp);
    return sp.label;
  }
  best.sum = best.sum.map((x, i) => x + e[i]);
  best.centroid = normalize(best.sum);
  best.count++;
  return best.label;
}

function onUtterance(speaker, samples) {
  const t = Math.max(0, elapsed() - samples.length / 16000);
  const withEmbedding = speaker === 'Others' && state.settings.separateSpeakers !== 'off';
  state.pending++;
  renderTranscript();
  // Transcribe in order; the worker also queues, this just keeps counts tidy.
  state.sttChain = state.sttChain
    .then(() => window.api.stt.transcribe(samples, { withEmbedding }))
    .then(({ text, embedding }) => {
      if (text) addEntry({ t, speaker: embedding ? assignSpeaker(embedding) : speaker, text });
    })
    .catch((err) => toast(`Transcription error: ${err.message}`))
    .finally(() => {
      state.pending--;
      renderTranscript();
    });
}

$('noteForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('noteInput').value.trim();
  if (!text) return;
  addEntry({ t: elapsed(), speaker: 'Note', text });
  $('noteInput').value = '';
});

// ---------------- level meters ----------------

const levels = { Me: 0, Others: 0 };
function onLevel(speaker, rms) {
  levels[speaker] = Math.min(1, rms * 12);
}
(function animateMeters() {
  $('lvlMe').style.width = `${levels.Me * 100}%`;
  $('lvlOthers').style.width = `${levels.Others * 100}%`;
  levels.Me *= 0.85;
  levels.Others *= 0.85;
  requestAnimationFrame(animateMeters);
})();

// ---------------- live insights ----------------

function mergeInsights(ins) {
  for (const a of ins.action_items || []) {
    const task = typeof a === 'string' ? a : a.task;
    if (task) state.actionItems.set(task.toLowerCase(), typeof a === 'string' ? { task: a } : a);
  }
  for (const d of ins.decisions || []) if (d) state.decisions.set(d.toLowerCase(), d);
}

function renderInsights() {
  const ins = state.insights;
  if (!ins) return;
  const summary = $('summary');
  summary.replaceChildren();
  if (ins.current_topic) {
    const topic = document.createElement('div');
    topic.className = 'topic';
    topic.textContent = `Now: ${ins.current_topic}${ins.sentiment ? ` · Tone: ${ins.sentiment}` : ''}`;
    summary.append(topic);
  }
  const p = document.createElement('p');
  p.textContent = ins.summary || '';
  summary.append(p);

  fillList('approaches', ins.suggested_approaches);
  renderAnswers(ins.questions_to_answer);
  fillList('questions', ins.questions_to_ask);
  fillList('risks', ins.risks);
  fillList('actions', [...state.actionItems.values()], (a) =>
    [a.task, a.owner && a.owner !== 'unknown' ? `→ ${a.owner}` : '', a.due ? `(${a.due})` : '']
      .filter(Boolean)
      .join(' '),
  );
  fillList('decisions', [...state.decisions.values()]);
}

function renderAnswers(items) {
  const ul = $('answers');
  const list = (items || []).filter((q) => q && (q.question || q.suggested_answer));
  if (!list.length) return fillList('answers', []);
  ul.replaceChildren();
  for (const q of list) {
    const li = document.createElement('li');
    const ask = document.createElement('div');
    ask.className = 'q';
    ask.textContent = `${q.asked_by ? `${q.asked_by}: ` : ''}${q.question || ''}`;
    const ans = document.createElement('div');
    ans.className = 'a';
    ans.textContent = q.suggested_answer || '';
    li.append(ask, ans);
    ul.append(li);
  }
}

async function refreshInsights(force = false) {
  if (state.liveBusy) return;
  if (!force && state.transcriptVersion === state.analyzedVersion) return;
  if (!state.entries.length) return;
  state.liveBusy = true;
  const version = state.transcriptVersion;
  $('insightsMeta').textContent = 'thinking…';
  try {
    // Recent window keeps live calls fast and cheap; the running summary carries earlier context.
    const transcript = transcriptText().slice(-9000);
    const ins = await window.api.ai.live({
      context: $('context').value.trim(),
      transcript,
      previousSummary: state.insights?.summary || '',
      screen: screenText(state.screenNotes.slice(-3)),
    });
    state.insights = ins;
    state.analyzedVersion = version;
    mergeInsights(ins);
    renderInsights();
    $('insightsMeta').textContent = `updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    $('insightsMeta').textContent = 'failed';
    toast(`Live insights: ${err.message}`);
  } finally {
    state.liveBusy = false;
  }
}
$('refreshBtn').addEventListener('click', () => refreshInsights(true));

// ---------------- ask ----------------

$('askForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const question = $('askInput').value.trim();
  if (!question) return;
  const out = $('askAnswer');
  out.textContent = 'Thinking…';
  try {
    const answer = await window.api.ai.ask({
      context: $('context').value.trim(),
      transcript: transcriptText().slice(-20000),
      question,
      screen: screenText(state.screenNotes.slice(-5)),
    });
    renderMarkdown(out, `**Q:** ${question}\n\n${answer}`);
  } catch (err) {
    out.textContent = `Error: ${err.message}`;
  }
});

// ---------------- screen reading ----------------

function renderScreen() {
  const last = state.screenNotes.at(-1);
  if (!last) return;
  $('screenNow').classList.remove('muted');
  $('screenNow').textContent = last.text;
  $('screenMeta').textContent = `at ${fmtClock(last.t)}`;
}

async function readScreen(force = false) {
  if (state.screenBusy || !state.running) return;
  state.screenBusy = true;
  try {
    const r = await window.api.screen.read({ force });
    if (r.notes && r.notes !== state.screenNotes.at(-1)?.text && state.running) {
      state.screenNotes.push({ t: elapsed(), text: r.notes });
      state.transcriptVersion++; // new screen content is worth a fresh insights pass
      renderScreen();
    }
  } catch (err) {
    if (!state.screenErrorShown) {
      state.screenErrorShown = true; // one toast per call, not one every few seconds
      toast(`Screen reading: ${err.message}`, 8000);
    }
  } finally {
    state.screenBusy = false;
  }
}

async function startScreenReading() {
  $('screenMeta').textContent = '';
  if (state.settings.screenReading !== 'on') {
    $('screenNow').className = 'muted';
    $('screenNow').textContent = 'Screen reading is off (Settings → Screen reading).';
    return;
  }
  const keys = await window.api.keys.status();
  if (!keys.anthropic?.set) {
    $('screenNow').className = 'muted';
    $('screenNow').textContent = 'Screen reading needs an Anthropic API key (Settings).';
    return;
  }
  $('screenNow').className = 'muted';
  $('screenNow').textContent = 'Watching your screen…';
  readScreen(true);
  const every = Math.max(10, Number(state.settings.screenIntervalSec) || 20) * 1000;
  state.screenHandle = setInterval(() => readScreen(false), every);
}

function stopScreenReading() {
  clearInterval(state.screenHandle);
  state.screenHandle = null;
}

// ---------------- mic mute sync ----------------

const followsCallMute = () => state.settings?.followCallMute !== 'off';
const micBlocked = () => state.manualMute || (followsCallMute() && state.callMute.state === 'muted');

function applyMicState() {
  state.capture?.setMuted('Me', micBlocked());
  const btn = $('micBtn');
  const { state: cm, app } = state.callMute;
  let text;
  let cls = '';
  if (!state.running || !$('srcMic').checked) {
    text = followsCallMute() ? "Mic follows your call's mute button" : 'Mic is always recorded';
    cls = 'idle';
  } else if (state.manualMute) {
    text = 'Mic paused by you. Not recording your voice (click to resume)';
    cls = 'blocked';
  } else if (followsCallMute() && cm === 'muted') {
    text = `Muted in ${app}. Not recording your voice`;
    cls = 'blocked';
  } else if (followsCallMute() && cm === 'unmuted') {
    text = `Unmuted in ${app}. Recording your voice`;
  } else {
    text = followsCallMute() ? 'Recording your voice (no call app mute button found)' : 'Recording your voice';
  }
  btn.textContent = text;
  btn.className = `mic-chip ${cls}`;
}

// Call audio is recorded from every playback device; say which ones, and
// when a headset is connected or removed mid-call.
window.api.sysAudio.onDevices((names) => {
  if (state.running) toast(names.length ? `Call audio from: ${names.join(', ')}` : 'No playback device found for call audio.');
});
window.api.sysAudio.onError((msg) => {
  if (state.running) toast(msg, 6000);
});

window.api.mute.onState((s) => {
  const before = micBlocked();
  state.callMute = s;
  if (state.running && micBlocked() !== before && followsCallMute() && !state.manualMute) {
    toast(micBlocked() ? `Muted in ${s.app}: your voice is not recorded.` : `Unmuted in ${s.app}: recording your voice.`, 2500);
  }
  applyMicState();
});

$('micBtn').addEventListener('click', () => {
  if (!state.running) return;
  state.manualMute = !state.manualMute;
  applyMicState();
});

// ---------------- start / stop ----------------

$('startBtn').addEventListener('click', startCall);
$('stopBtn').addEventListener('click', stopCall);

async function startCall() {
  const mic = $('srcMic').checked;
  const system = $('srcSys').checked;
  if (!mic && !system) return toast('Select at least one audio source.');

  Object.assign(state, {
    entries: [],
    speakers: [],
    pending: 0,
    transcriptVersion: 0,
    analyzedVersion: 0,
    insights: null,
    actionItems: new Map(),
    decisions: new Map(),
    screenNotes: [],
    screenErrorShown: false,
    callMute: { state: 'unknown', app: '' },
    manualMute: false,
    savedDir: null,
  });
  renderTranscript();
  $('summary').innerHTML = '<span class="muted">Listening… first insights arrive after some conversation.</span>';
  ['approaches', 'answers', 'questions', 'actions', 'decisions', 'risks'].forEach((id) => $(id).replaceChildren());

  state.capture = new AudioCapture({
    onUtterance,
    onLevel,
    silenceThreshold: Number(state.settings.silenceThreshold) || 0.008,
  });
  try {
    const started = await state.capture.start({ mic, system });
    if (!started.length) throw new Error('No audio source could be started.');
    if (system && !started.includes('system audio')) toast('Could not capture call audio; only your mic is recorded.');
    else toast(`Listening to: ${started.join(' + ')}`);
  } catch (err) {
    toast(`Could not start audio: ${err.message}`);
    await state.capture.stop().catch(() => {});
    return;
  }

  state.running = true;
  state.startedAt = new Date();
  document.body.classList.add('recording');
  $('startBtn').disabled = true;
  $('stopBtn').disabled = false;
  $('refreshBtn').disabled = false;
  $('context').disabled = false;
  state.timerHandle = setInterval(() => ($('timer').textContent = fmtClock(elapsed())), 1000);
  const every = Math.max(15, Number(state.settings.liveIntervalSec) || 45) * 1000;
  state.liveHandle = setInterval(() => refreshInsights(false), every);
  startScreenReading();
  if (mic && followsCallMute()) window.api.mute.watch(true);
  applyMicState();
}

async function stopCall() {
  if (!state.running) return;
  state.running = false;
  $('stopBtn').disabled = true;
  clearInterval(state.liveHandle);
  clearInterval(state.timerHandle);
  stopScreenReading();
  window.api.mute.watch(false);
  document.body.classList.remove('recording');
  const durationSec = elapsed();

  await state.capture.stop();
  applyMicState();
  toast('Finishing transcription…');
  await state.sttChain; // wait for queued utterances
  $('startBtn').disabled = false;
  $('refreshBtn').disabled = true;

  if (!state.entries.length) {
    toast('Nothing was transcribed, so no minutes were created.');
    return;
  }

  const startedAt = state.startedAt;
  const folderName = `${startedAt.getFullYear()}-${pad(startedAt.getMonth() + 1)}-${pad(startedAt.getDate())}_${pad(
    startedAt.getHours(),
  )}${pad(startedAt.getMinutes())}_call`;

  const liveNotes = [
    state.insights?.summary ? `Summary: ${state.insights.summary}` : '',
    state.actionItems.size
      ? `Action items noticed:\n${[...state.actionItems.values()].map((a) => `- ${a.task}${a.owner ? ` (owner: ${a.owner})` : ''}${a.due ? ` (due: ${a.due})` : ''}`).join('\n')}`
      : '',
    state.decisions.size ? `Decisions noticed:\n${[...state.decisions.values()].map((d) => `- ${d}`).join('\n')}` : '',
    state.insights?.questions_to_answer?.length
      ? `Questions put to Me that still looked unanswered at the end:\n${state.insights.questions_to_answer
          .map((q) => `- ${q.asked_by ? `${q.asked_by}: ` : ''}${q.question}`)
          .join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  state.lastSession = {
    folderName,
    context: $('context').value.trim(),
    transcript: transcriptText(),
    startedAt: startedAt.toLocaleString(),
    durationText: fmtClock(durationSec),
    liveNotes,
    // Most recent part if very long; the MOM model gets the full transcript either way.
    screenNotes: screenText().slice(-30000),
  };

  // Save the transcript first, so it is safe even if MOM generation fails.
  try {
    state.savedDir = await window.api.session.save(folderName, {
      'transcript.md': `# Transcript\n\nStarted: ${state.lastSession.startedAt}\nDuration: ${state.lastSession.durationText}\n\n${
        state.lastSession.context ? `Context: ${state.lastSession.context}\n\n` : ''
      }${state.lastSession.transcript}\n`,
      'live-insights.json': JSON.stringify(
        { insights: state.insights, actionItems: [...state.actionItems.values()], decisions: [...state.decisions.values()] },
        null,
        2,
      ),
      ...(state.screenNotes.length
        ? { 'screen-notes.md': `# What was on screen\n\n${screenText()}\n` }
        : {}),
    });
  } catch (err) {
    toast(`Could not save transcript: ${err.message}`);
  }

  await generateMom();
}

async function generateMom() {
  const s = state.lastSession;
  if (!s) return;
  showTab('mom');
  const el = $('mom');
  el.innerHTML = '<p class="muted">Writing minutes of meeting…</p>';
  $('regenBtn').disabled = true;
  $('copyBtn').disabled = true;

  let text = '';
  let scheduled = false;
  const off = window.api.ai.onMomDelta((delta) => {
    text += delta;
    if (!scheduled) {
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        renderMarkdown(el, text);
      }, 150);
    }
  });
  try {
    const finalText = await window.api.ai.mom(s);
    state.momText = finalText;
    renderMarkdown(el, finalText);
    state.savedDir = await window.api.session.save(s.folderName, { 'mom.md': finalText });
    toast(`Saved to ${state.savedDir}`, 6000);
    $('copyBtn').disabled = false;
  } catch (err) {
    el.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'error';
    p.textContent = `Could not create minutes: ${err.message}. The transcript was saved; fix the issue and press Regenerate.`;
    el.append(p);
  } finally {
    off();
    $('regenBtn').disabled = false;
  }
}

$('regenBtn').addEventListener('click', generateMom);
$('copyBtn').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.momText);
  toast('Minutes copied as Markdown.');
});
$('openBtn').addEventListener('click', () => window.api.session.open(state.savedDir));

// ---------------- settings ----------------

const SETTING_FIELDS = [
  'liveProvider', 'askProvider', 'momProvider', 'liveIntervalSec', 'anthropicModel', 'anthropicEffort',
  'deepseekModel', 'deepseekBaseUrl', 'whisperModel', 'whisperLanguage', 'silenceThreshold', 'saveDir',
  'separateSpeakers', 'speakerThreshold', 'maxOtherSpeakers', 'computeDevice',
  'screenReading', 'screenIntervalSec', 'screenModel', 'followCallMute',
];

async function refreshKeyStatus() {
  const status = await window.api.keys.status();
  $('anthropicKeyStatus').textContent = status.anthropic.set ? `✓ set (${status.anthropic.source})` : '✗ not set';
  $('deepseekKeyStatus').textContent = status.deepseek.set ? `✓ set (${status.deepseek.source})` : '✗ not set';

  const s = state.settings || {};
  const needed = new Set([s.liveProvider, s.askProvider, s.momProvider]);
  if (s.screenReading === 'on') needed.add('anthropic');
  const missing = [...needed].filter((p) => p && !status[p]?.set).map((p) => (p === 'anthropic' ? 'Anthropic' : 'DeepSeek'));
  $('keyBanner').hidden = !missing.length;
  $('missingKeys').textContent = missing.join(', ');
}

$('settingsBtn').addEventListener('click', async () => {
  state.settings = await window.api.settings.get();
  for (const f of SETTING_FIELDS) $(f).value = state.settings[f] ?? '';
  $('anthropicKey').value = '';
  $('deepseekKey').value = '';
  await refreshKeyStatus();
  $('settingsDlg').showModal();
});

$('settingsForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  try {
    if ($('anthropicKey').value.trim()) await window.api.keys.set('anthropic', $('anthropicKey').value);
    if ($('deepseekKey').value.trim()) await window.api.keys.set('deepseek', $('deepseekKey').value);
    const partial = {};
    for (const f of SETTING_FIELDS) {
      const v = $(f).value;
      partial[f] = $(f).type === 'number' ? Number(v) : v.trim();
    }
    state.settings = await window.api.settings.save(partial);
    applyMicState();
    await refreshKeyStatus();
    toast('Settings saved.');
  } catch (err) {
    toast(`Could not save settings: ${err.message}`);
  }
});

$('clearAnthropic').addEventListener('click', async () => {
  await window.api.keys.set('anthropic', '');
  await refreshKeyStatus();
});
$('clearDeepseek').addEventListener('click', async () => {
  await window.api.keys.set('deepseek', '');
  await refreshKeyStatus();
});

// ---------------- speech model status ----------------

function showSttStatus(s) {
  if (s.status === 'speaker-error') {
    toast(`Could not separate speakers, so call audio is labelled "Others": ${s.error}`, 8000);
    return;
  }
  if (s.status === 'notice') {
    toast(s.message, 8000);
    return;
  }
  if (s.status === 'speaker-ready') {
    state.speakerDevice = s.device;
    s = state.lastSttStatus || s;
  } else {
    if (s.status === 'loading') state.speakerDevice = null; // models are being reloaded
    state.lastSttStatus = s;
  }
  const el = $('sttStatus');
  const map = {
    idle: 'Speech model: starting…',
    loading: `Speech model: loading ${s.model || ''}…`,
    downloading: `Speech model: downloading ${Math.round(s.progress || 0)}% (first run only)`,
    ready: `Speech model ready (${(s.model || '').split('/').pop()} on ${s.device || 'CPU'}${
      state.speakerDevice ? `, voices on ${state.speakerDevice}` : ''
    })`,
    error: `Speech model error: ${s.error}`,
  };
  el.textContent = map[s.status] || s.status;
  el.className = `status ${s.status}`;
}
window.api.stt.onStatus(showSttStatus);

// ---------------- init ----------------

(async function init() {
  state.settings = await window.api.settings.get();
  applyMicState();
  showSttStatus(await window.api.stt.status());
  await refreshKeyStatus();
})();

window.addEventListener('beforeunload', (e) => {
  if (state.running) e.preventDefault();
});
