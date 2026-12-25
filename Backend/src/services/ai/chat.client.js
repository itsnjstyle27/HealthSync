/**
 * Client for the OpenAI-compatible chat endpoint shared by the AI features.
 * Report text is patient data, so request bodies are never logged.
 */
const DEFAULT_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_TIMEOUT_MS = 30_000;

const getApiKey = () => process.env.AI_API_KEY || process.env.FOLLOWUP_LLM_API_KEY;

const isConfigured = () => Boolean(getApiKey());

/**
 * Send one prompt in JSON mode and return the parsed reply. Throws on HTTP
 * errors, timeouts, empty replies and invalid JSON.
 */
const completeJson = async ({ system, user }) => {
  const url = process.env.AI_BASE_URL || process.env.FOLLOWUP_LLM_BASE_URL || DEFAULT_URL;
  const timeoutMs = Number(
    process.env.AI_TIMEOUT_MS || process.env.FOLLOWUP_LLM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
  );

  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getApiKey()}`,
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL || process.env.FOLLOWUP_LLM_MODEL || DEFAULT_MODEL,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '(unreadable)');
    throw new Error(`AI API returned ${response.status}: ${detail.slice(0, 500)}`);
  }

  const content = (await response.json()).choices?.[0]?.message?.content;
  if (!content) throw new Error('AI API returned an empty reply');

  // Some models wrap JSON in a Markdown code fence despite JSON mode.
  return JSON.parse(content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, ''));
};

module.exports = { isConfigured, completeJson };
