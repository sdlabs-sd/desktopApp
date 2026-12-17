// LLM calls. All network calls to DeepSeek and Anthropic happen here, in the
// main process, so API keys never reach the UI.

const Anthropic = require('@anthropic-ai/sdk');
const { net } = require('electron');
const { getKey } = require('./keys');

// All HTTP goes through Chromium's network stack (Electron net.fetch). It uses
// the Windows certificate store and system proxy, so it works behind antivirus
// HTTPS scanning / corporate proxies where Node's built-in fetch fails with
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY.
const httpFetch = (url, init) => net.fetch(String(url), init);
const { getSettings } = require('./settings');
const P = require('./prompts');

// ---------- Anthropic (Claude) ----------

let anthropicClient = null;
let anthropicClientKey = null;

function anthropic() {
  const key = getKey('anthropic');
  if (!key) throw new Error('Anthropic API key is not set. Add it in Settings or in .env.');
  if (!anthropicClient || anthropicClientKey !== key) {
    anthropicClient = new Anthropic({ apiKey: key, fetch: httpFetch });
    anthropicClientKey = key;
  }
  return anthropicClient;
}

// Streams a Claude response. Calls onText(delta) for each text chunk and
// resolves with the full text.
//
// Uses server-side refusal fallbacks: if Claude's safety classifier declines
// the request, the API re-runs it on a suitable fallback model inside the same
// call instead of returning nothing.
async function claudeStream({ system, user, maxTokens = 32000, onText }) {
  const s = getSettings();
  const stream = anthropic().beta.messages.stream({
    model: s.anthropicModel,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    output_config: { effort: s.anthropicEffort },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content: user }],
  });
  if (onText) stream.on('text', (delta) => onText(delta));

  const message = await stream.finalMessage();
  if (message.stop_reason === 'refusal') {
    const why = message.stop_details?.explanation || 'the request was declined';
    throw new Error(`Claude declined this request (${why}).`);
  }
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  if (message.stop_reason === 'max_tokens') {
    return `${text}\n\n_(Output was cut off at the token limit.)_`;
  }
  return text;
}

// ---------- DeepSeek ----------

async function deepseekChat({ system, user, json = false, maxTokens = 2000, signal }) {
  const s = getSettings();
  const key = getKey('deepseek');
  if (!key) throw new Error('DeepSeek API key is not set. Add it in Settings or in .env.');

  const res = await httpFetch(`${s.deepseekBaseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: s.deepseekModel,
      max_tokens: maxTokens,
      temperature: 0.3,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`DeepSeek API error ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

// ---------- Jobs ----------

function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error('Model did not return valid JSON.');
  }
}

async function liveInsights({ context, transcript, previousSummary, screen }) {
  const s = getSettings();
  const user = P.liveUserPrompt({ context, transcript, previousSummary, screen });
  const text =
    s.liveProvider === 'anthropic'
      ? await claudeStream({ system: P.LIVE_SYSTEM, user, maxTokens: 8000 })
      : await deepseekChat({ system: P.LIVE_SYSTEM, user, json: true });
  return parseJsonLoose(text);
}

async function ask({ context, transcript, question, screen }) {
  const s = getSettings();
  const user = P.askUserPrompt({ context, transcript, question, screen });
  return s.askProvider === 'anthropic'
    ? claudeStream({ system: P.ASK_SYSTEM, user, maxTokens: 8000 })
    : deepseekChat({ system: P.ASK_SYSTEM, user, maxTokens: 800 });
}

async function minutesOfMeeting(args, onText) {
  const s = getSettings();
  const user = P.momUserPrompt(args);
  if (s.momProvider === 'deepseek') {
    const text = await deepseekChat({ system: P.MOM_SYSTEM, user, maxTokens: 8000 });
    onText?.(text);
    return text;
  }
  return claudeStream({ system: P.MOM_SYSTEM, user, maxTokens: 32000, onText });
}

// Reads one screenshot (base64 JPEG) with Claude vision and returns short notes,
// or '' when nothing on screen matters for the call. DeepSeek chat has no image
// input, so this always uses Claude. Low effort: it is called every few seconds.
async function readScreen(jpegBase64) {
  const s = getSettings();
  const model = s.screenModel || s.anthropicModel;
  // Server-side refusal fallbacks exist for the Opus/Sonnet/Fable models, not Haiku.
  const fallback = /haiku/.test(model) ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  const message = await anthropic().beta.messages.create({
    model,
    max_tokens: 4000,
    output_config: { effort: 'low' },
    ...fallback,
    system: P.SCREEN_SYSTEM,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } },
          { type: 'text', text: 'Write the notes for this screenshot.' },
        ],
      },
    ],
  });
  if (message.stop_reason === 'refusal') return '';
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  return /^NOTHING\.?$/i.test(text) ? '' : text;
}

module.exports = { liveInsights, ask, minutesOfMeeting, readScreen };
