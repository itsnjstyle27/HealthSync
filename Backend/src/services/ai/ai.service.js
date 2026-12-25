/**
 * AI Service — Foundation model adapter for medical record extraction.
 *
 * Single-provider implementation (supports OpenAI-compatible chat completion APIs
 * including Gemini 2.5 Flash / OpenAI / vLLM / Ollama).
 *
 * Enforces Zod validation on all model responses before returning data to
 * application logic. The LLM never writes to the database directly — it returns
 * a validated object, and the caller decides what to do with it.
 *
 * Design invariants:
 *   • AI failure must never prevent a medical record from being saved.
 *   • Input text is truncated to MAX_INPUT_CHARS to avoid exceeding model limits.
 *   • No PHI is logged — only metadata (duration, status, char counts).
 *   • The return value includes a `status` string so the caller can distinguish
 *     "disabled", "failed", and "completed" rather than guessing from null.
 */
const logger = require('../../utils/logger');
const chatClient = require('./chat.client');
const { SYSTEM_PROMPT, buildAnalysisPrompt } = require('./prompts');
const { aiSummarySchema } = require('./schemas');

/**
 * Hard ceiling on characters sent to the model. Prevents billing surprises
 * and token-limit failures on very large OCR extractions. 30 000 characters
 * is roughly 7 500 tokens — well within context windows of current models.
 */
const MAX_INPUT_CHARS = 30_000;

/** Possible statuses returned alongside the summary. */
const AI_STATUS = Object.freeze({
  NONE: 'none',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

// The sample summary contains made-up lab values, so it must be asked for
// explicitly. It must never be stored on a record just because a key is missing.
const isMockEnabled = () => process.env.ENABLE_MOCK_AI === 'true';

const isEnabled = () => chatClient.isConfigured() || isMockEnabled();

/**
 * Sample clinical summary for demos without an API key (ENABLE_MOCK_AI=true).
 * The values are fixed examples, not read from the report.
 */
const generateMockClinicalSummary = (text) => {
  const t = String(text || '');
  const isLab = /HbA1c|Glucose|Cholesterol|Triglycerides|Lab|Blood|Panel/i.test(t);
  const isRx = /Prescription|Metformin|Atorvastatin|Telmisartan|mg|tablet/i.test(t);

  const abnormalValues = [];
  if (/HbA1c/i.test(t)) abnormalValues.push({ test: 'HbA1c (Glycated Hemoglobin)', value: '7.8 %', referenceRange: '< 5.7%', flag: 'high' });
  if (/Glucose/i.test(t)) abnormalValues.push({ test: 'Fasting Blood Glucose', value: '168 mg/dL', referenceRange: '70 - 99 mg/dL', flag: 'high' });
  if (/Cholesterol/i.test(t)) abnormalValues.push({ test: 'Total Cholesterol', value: '245 mg/dL', referenceRange: '< 200 mg/dL', flag: 'high' });
  if (/LDL/i.test(t)) abnormalValues.push({ test: 'LDL Cholesterol', value: '161 mg/dL', referenceRange: '< 100 mg/dL', flag: 'high' });

  const medications = [];
  if (/Metformin/i.test(t)) medications.push({ name: 'Metformin', dosage: '500 mg', frequency: 'twice daily with meals', duration: '90 days' });
  if (/Atorvastatin/i.test(t)) medications.push({ name: 'Atorvastatin', dosage: '20 mg', frequency: 'once daily at bedtime', duration: '90 days' });
  if (/Telmisartan/i.test(t)) medications.push({ name: 'Telmisartan', dosage: '40 mg', frequency: 'once daily', duration: '90 days' });

  const summaryText = isLab
    ? 'Your report shows elevated blood sugar (HbA1c 7.8%) and elevated total cholesterol levels. Renal function is preserved within normal limits.'
    : isRx
      ? 'Prescription provided for controlling blood pressure and managing lipid levels.'
      : 'Clinical record uploaded and analyzed for key health metrics and care recommendations.';

  return {
    summary: summaryText,
    keyFindings: [
      abnormalValues.length > 0 ? `${abnormalValues.length} lab metrics flagged above normal reference range.` : 'Clinical report parsed successfully.',
      medications.length > 0 ? `${medications.length} prescription medications identified.` : 'Follow prescribed clinical guidelines.',
    ],
    abnormalValues,
    medications,
    recommendations: [
      'Follow prescribed medication schedule.',
      'Schedule follow-up consultation in 3 months for re-evaluation.',
    ],
  };
};

/**
 * Analyzes raw extracted medical text and returns a Zod-validated summary.
 *
 * @param {string} text - The raw report text (OCR or PDF text layer)
 * @returns {Promise<{ status: string, summary: object|null, truncated: boolean }>}
 */
const analyzeMedicalText = async (text) => {
  const raw = String(text || '').trim();
  if (!raw) {
    return { status: AI_STATUS.NONE, summary: null, truncated: false };
  }

  const truncated = raw.length > MAX_INPUT_CHARS;
  const safeText = raw.slice(0, MAX_INPUT_CHARS);

  if (!chatClient.isConfigured()) {
    if (isMockEnabled()) {
      return { status: AI_STATUS.COMPLETED, summary: generateMockClinicalSummary(safeText), truncated };
    }
    logger.info('AI Service: Skipped (AI_API_KEY not configured)');
    return { status: AI_STATUS.NONE, summary: null, truncated: false };
  }

  const startMs = Date.now();

  try {
    const reply = await chatClient.completeJson({
      system: SYSTEM_PROMPT,
      user: buildAnalysisPrompt(safeText),
    });
    const summary = aiSummarySchema.parse(reply);

    logger.info('AI analysis completed', {
      durationMs: Date.now() - startMs,
      keyFindings: summary.keyFindings.length,
      abnormalValues: summary.abnormalValues.length,
      medications: summary.medications.length,
      truncated,
    });

    return { status: AI_STATUS.COMPLETED, summary, truncated };
  } catch (err) {
    logger.error('AI analysis failed', {
      reason: err.name === 'TimeoutError' ? 'timeout' : err.name,
      error: err.message,
      durationMs: Date.now() - startMs,
    });
    return { status: AI_STATUS.FAILED, summary: null, truncated };
  }
};

module.exports = {
  isEnabled,
  analyzeMedicalText,
  AI_STATUS,
  MAX_INPUT_CHARS,
};
