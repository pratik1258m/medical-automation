'use strict';

const { N8N_BASE_URL, GatewayError } = require('./config');
const { logActivity } = require('./db');

async function forwardToN8n(webhookPath, jsonPayload) {
  const url = `${N8N_BASE_URL}${webhookPath}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(jsonPayload),
  });
  const text = await resp.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* keep string */ }
  if (!resp.ok) {
    throw new Error(`n8n webhook ${webhookPath} HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  return parsed;
}

function stripJsonFences(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

async function callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey, model, jsonMode = true, maxTokens = 1400, temperature = 0.0 }) {
  const useVision = Boolean(imageBase64 && imageMime);
  const chosenModel = model || (useVision ? 'qwen/qwen3.8-27b' : 'openai/gpt-oss-120b');
  const userContent = useVision
    ? [
        { type: 'text', text: userText },
        { type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}` } },
      ]
    : userText;

  const messages = systemPrompt
    ? [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
    : [{ role: 'user', content: userContent }];

  const payload = { model: chosenModel, temperature, max_tokens: maxTokens, messages };
  if (jsonMode) payload.response_format = { type: 'json_object' };

  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (resp.ok) {
      const raw = data.choices?.[0]?.message?.content || (jsonMode ? '{}' : '');
      if (!jsonMode) return { text: raw, modelUsed: `groq:${chosenModel}` };
      return { parsed: JSON.parse(stripJsonFences(raw)), modelUsed: `groq:${chosenModel}` };
    }
    const errMsg = data.error?.message || `Groq HTTP ${resp.status}`;
    if (resp.status === 429 && attempt === 0) {
      const m = errMsg.match(/in\s+([\d.]+)s/i);
      const waitMs = Math.min(15000, Math.max(2000, m ? Math.ceil(Number(m[1]) * 1000) + 500 : 6000));
      logActivity('Groq', 'warn', `Groq 429 rate limit on ${chosenModel}, retrying in ${Math.round(waitMs / 1000)}s`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(errMsg);
  }
}

async function callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey }) {
  const parts = [{ text: userText }];
  if (imageBase64 && imageMime) {
    parts.push({ inline_data: { mime_type: imageMime, data: imageBase64 } });
  }
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
    }
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || `Gemini HTTP ${resp.status}`);
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(stripJsonFences(raw));
}

async function callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey }) {
  const userContent = [{ type: 'text', text: userText }];
  if (imageBase64 && imageMime) {
    userContent.push({ type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}` } });
  }
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'gpt-4o',
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || `OpenAI HTTP ${resp.status}`);
  const raw = data.choices?.[0]?.message?.content || '{}';
  return JSON.parse(stripJsonFences(raw));
}

async function runStructuredAi({ profile, systemPrompt, userText, imageBase64 = '', imageMime = '', logTag }) {
  const provider = profile.ai_provider || 'groq';
  try {
    if (provider === 'groq' && profile.groq_api_key) {
      const targetModel = imageBase64 ? (profile.groq_vision_model || 'qwen/qwen3.8-27b') : (profile.groq_model || 'openai/gpt-oss-120b');
      return await callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.groq_api_key, model: targetModel });
    }
    if (provider === 'openai' && profile.openai_api_key) {
      return { parsed: await callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.openai_api_key }), modelUsed: 'gpt-4o' };
    }
    if (provider === 'gemini' && profile.gemini_api_key) {
      return { parsed: await callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.gemini_api_key }), modelUsed: 'gemini-2.5-flash' };
    }
    if (profile.groq_api_key) {
      const targetModel = imageBase64 ? (profile.groq_vision_model || 'qwen/qwen3.8-27b') : (profile.groq_model || 'openai/gpt-oss-120b');
      return await callGroq({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.groq_api_key, model: targetModel });
    }
    if (profile.gemini_api_key) {
      return { parsed: await callGemini({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.gemini_api_key }), modelUsed: 'gemini-2.5-flash' };
    }
    if (profile.openai_api_key) {
      return { parsed: await callOpenAI({ systemPrompt, userText, imageBase64, imageMime, apiKey: profile.openai_api_key }), modelUsed: 'gpt-4o' };
    }
    throw new GatewayError(
      'No AI provider API key is configured. Add a Groq (or Gemini/OpenAI) key in Admin Panel > Settings > AI.',
      503,
      'AI_NOT_CONFIGURED'
    );
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    logActivity(logTag, 'error', `LLM request failed: ${err.message}`);
    throw new GatewayError(`AI request failed: ${err.message}`, 502, 'AI_FAILED');
  }
}

module.exports = {
  forwardToN8n,
  stripJsonFences,
  runStructuredAi,
};
