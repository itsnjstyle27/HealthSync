/**
 * Grounded RAG Service — Retrieval-Augmented Generation for health Q&A.
 *
 * Implements two explicit access modes:
 * Mode 1 (Patient): JWT (req.user.id) -> query patient's own records across all record types.
 * Mode 2 (Provider): JWT (providerId) + consentId -> server-side validation of active consent -> target patientId & resolved permitted record types.
 *
 * Enforces Zod schema output validation, minimum relevance similarity thresholds,
 * and grounded response validation (numerical metrics & citation mapping).
 */
const { z } = require('zod');
const chatClient = require('./chat.client');
const vectorService = require('./vector.service');
const groundingValidator = require('./grounding.validator');
const ConsentGrant = require('../../models/ConsentGrant');
const InsuranceConsent = require('../../models/InsuranceConsent');
const { RECORD_TYPES } = require('../../constants/recordTypes');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');

/**
 * Zod schema for structured RAG response output.
 */
const ragResponseSchema = z.object({
  answer: z.string().max(3000),
  citations: z.array(
    z.object({
      recordId: z.string(),
      chunkId: z.string(),
      recordType: z.string(),
      date: z.string(),
      snippet: z.string().optional(),
    })
  ).max(10),
  confidence: z.enum(['high', 'medium', 'low']),
  responseType: z.enum(['RECORD_SUMMARY', 'FACT_RETRIEVAL', 'COMPARISON', 'NO_EVIDENCE', 'ADVICE_REFUSAL']),
});

const PATIENT_RAG_RECORD_TYPES = ['visit', 'diagnosis', 'prescription', 'lab_report', 'vaccination', 'other'];

/**
 * System prompt constraining LLM strictly to factual record summarization.
 */
const RAG_SYSTEM_PROMPT = `
You are HealthSync's medical-record information assistant.

Your task is ONLY to retrieve, summarize, compare, and explain information explicitly present in the supplied medical records.

Do NOT:
- diagnose diseases
- recommend treatments
- recommend medications
- recommend dosages
- tell the user to start/stop/change medication
- provide personalized medical advice
- make clinical decisions

Every factual claim must be supported by the retrieved records.
If the requested information is not present in the retrieved records, say that it is not available.
If the user asks for medical advice, refuse that portion and explain that HealthSync only provides record-based information.

Return ONLY a JSON object with exactly these keys:
{
  "answer": string, at most 3000 characters,
  "citations": array of at most 10 objects { "recordId", "chunkId", "recordType", "date", "snippet" }, all strings, with the ids, type and date copied from the source header and "snippet" quoted verbatim from that source,
  "confidence": "high" | "medium" | "low",
  "responseType": "RECORD_SUMMARY" | "FACT_RETRIEVAL" | "COMPARISON" | "NO_EVIDENCE" | "ADVICE_REFUSAL"
}
`.trim();

/**
 * Detects whether a query seeks medical advice, prescription changes, or diagnosis recommendations.
 *
 * @param {string} query
 * @returns {boolean}
 */
const isMedicalAdviceQuery = (query = '') => {
  const pattern = /(?:what|which)\s+(?:medicine|drug|medication|dosage|treatment|pill)|should\s+i\s+(?:take|use|stop|start|change|increase|decrease)|how\s+to\s+(?:treat|cure|heal|manage)|diagnose\s+me|prescribe/i;
  return pattern.test(query);
};

/**
 * Resolves authentication identity and permitted record types server-side.
 *
 * @param {object} params
 * @param {string} params.userRole - 'patient' | 'user' | 'hospital' | 'insurance'
 * @param {string} params.authenticatedUserId - Logged in user ID from JWT
 * @param {string} [params.consentId] - Server-side consent reference for providers
 * @param {string} [params.requestedPatientId] - Target patient ID for providers
 * @returns {Promise<{ patientId: string, allowedRecordTypes: string[] }>}
 */
const resolveAuthAndPermissions = async ({
  userRole,
  authenticatedUserId,
  consentId,
  requestedPatientId,
}) => {
  // Mode 1: Patient querying own data (explicitly scoped record types)
  if (userRole === 'patient' || userRole === 'user') {
    return {
      patientId: authenticatedUserId,
      allowedRecordTypes: [...PATIENT_RAG_RECORD_TYPES],
    };
  }

  // Mode 2: Provider querying patient data via server-validated consentId
  if (!consentId) {
    throw ApiError.forbidden('Active consentId is required for provider AI access.');
  }

  if (userRole === 'hospital') {
    const query = { _id: consentId, hospital: authenticatedUserId, status: 'claimed' };
    if (requestedPatientId) query.patient = requestedPatientId;
    const grant = await ConsentGrant.findOne(query);

    if (!grant || grant.isExpired()) {
      throw ApiError.forbidden('Invalid, expired, or unclaimed consent grant.');
    }

    const allowed = grant.scopes.includes('all') ? [...RECORD_TYPES] : grant.scopes;
    return {
      patientId: grant.patient.toString(),
      allowedRecordTypes: allowed,
    };
  }

  if (userRole === 'insurance') {
    const query = { _id: consentId, insurance: authenticatedUserId, status: 'approved' };
    if (requestedPatientId) query.patient = requestedPatientId;
    const consent = await InsuranceConsent.findOne(query);

    if (!consent || (consent.expiresAt && consent.expiresAt < new Date())) {
      throw ApiError.forbidden('Invalid, expired, or unapproved insurance consent.');
    }

    const permMap = {
      medicalHistory: ['visit', 'diagnosis', 'other'],
      prescriptions: ['prescription'],
      reports: ['lab_report'],
      allergies: ['visit', 'diagnosis'],
      bloodGroup: ['visit'],
    };

    const allowedSet = new Set();
    (consent.permissions || []).forEach((p) => {
      (permMap[p] || []).forEach((t) => allowedSet.add(t));
    });

    return {
      patientId: consent.patient.toString(),
      allowedRecordTypes: Array.from(allowedSet),
    };
  }

  throw ApiError.forbidden('Unauthorized access role.');
};

const NO_EVIDENCE_ANSWER =
  "HealthSync couldn't find enough relevant information in your authorized medical records to answer this question reliably.";
const ADVICE_REFUSAL =
  'HealthSync can summarize information contained in your medical records, but it does not provide medication or treatment recommendations.';
const SEE_A_PROFESSIONAL = 'Please consult a qualified healthcare professional for medical advice.';

const noEvidence = (isAdvice) => ({
  answer: isAdvice ? `${ADVICE_REFUSAL} ${SEE_A_PROFESSIONAL}` : NO_EVIDENCE_ANSWER,
  citations: [],
  confidence: 'low',
  responseType: isAdvice ? 'ADVICE_REFUSAL' : 'NO_EVIDENCE',
  hasEvidence: false,
});

const toDate = (value) => new Date(value || Date.now()).toISOString().slice(0, 10);

const citeChunks = (chunks) =>
  chunks.slice(0, 3).map((c) => ({
    recordId: c.recordId,
    chunkId: c.chunkId,
    recordType: c.recordType,
    date: toDate(c.recordDate),
    snippet: c.text.slice(0, 150),
  }));

// Word-overlap search returns loosely related chunks. When a question names one
// of these topics, the chunks must mention it too.
const TOPIC_CHECKS = [
  {
    asked: /blood\s*pressure|hypertension|mri|ct\s*scan|x-ray|ultrasound/i,
    found: /blood\s*pressure|hypertension|mri|ct\s*scan|x-ray|ultrasound/i,
  },
  {
    asked: /prescription|medication|medicine|dosage/i,
    found: /prescription|medication|medicine|dosage|metformin|atorvastatin|tablet|capsule/i,
  },
];

/**
 * Answer by quoting the retrieved chunks. Used when no AI key is configured or
 * the AI call fails.
 */
const answerFromChunks = (query, chunks) => {
  const chunkText = chunks.map((c) => c.text).join(' ');

  if (isMedicalAdviceQuery(query)) {
    return {
      ...noEvidence(true),
      answer: `${ADVICE_REFUSAL} Based on your medical records, ${chunkText.slice(0, 200)}. ${SEE_A_PROFESSIONAL}`,
      citations: citeChunks(chunks),
    };
  }

  if (TOPIC_CHECKS.some(({ asked, found }) => asked.test(query) && !found.test(chunkText))) {
    return noEvidence(false);
  }

  const hba1c = chunkText.match(/HbA1c(?:\s*test\s*result)?:?\s*\d+(?:\.\d+)?%?/gi);
  return {
    answer: hba1c
      ? `Based on your lab records, your ${hba1c.join(', ')}.`
      : `Based on your medical records, ${chunkText.slice(0, 300)}.`,
    citations: citeChunks(chunks),
    confidence: 'high',
    responseType: 'FACT_RETRIEVAL',
    hasEvidence: true,
  };
};

/** Ask the model to answer from the retrieved chunks only. */
const answerWithModel = async (query, chunks) => {
  const sources = chunks
    .map(
      (c, idx) =>
        `[Source ${idx + 1}] (RecordID: ${c.recordId}, ChunkID: ${c.chunkId}, Type: ${c.recordType}, Date: ${toDate(c.recordDate)})\n${c.text}`
    )
    .join('\n\n---\n\n');

  const reply = ragResponseSchema.parse(
    await chatClient.completeJson({
      system: RAG_SYSTEM_PROMPT,
      user: `USER QUESTION: "${query}"\n\nAUTHORIZED SOURCES:\n${sources}`,
    })
  );
  return {
    ...reply,
    hasEvidence: !['NO_EVIDENCE', 'ADVICE_REFUSAL'].includes(reply.responseType),
  };
};

/**
 * Main RAG pipeline function.
 *
 * @param {object} params
 * @param {string} params.query - User medical question
 * @param {string} params.authenticatedUserId - User ID from JWT token
 * @param {string} [params.userRole='patient']
 * @param {string} [params.consentId]
 * @param {string} [params.requestedPatientId]
 * @returns {Promise<object>} RAG Response JSON
 */
const askRAG = async ({
  query,
  authenticatedUserId,
  userRole = 'patient',
  consentId = null,
  requestedPatientId = null,
}) => {
  const safeQuery = String(query || '').trim();
  if (!safeQuery) {
    throw ApiError.badRequest('Question query cannot be empty.');
  }

  // 1. Server-Side Identity & Consent Scope Resolution
  const { patientId, allowedRecordTypes } = await resolveAuthAndPermissions({
    userRole,
    authenticatedUserId,
    consentId,
    requestedPatientId,
  });

  // 2. Perform Secure Vector Retrieval (with minimum relevance threshold = 0.10)
  const chunks = await vectorService.searchSimilarChunks({
    query: safeQuery,
    patientId,
    allowedRecordTypes,
    limit: 5,
    minScore: 0.10,
  });

  if (chunks.length === 0) return noEvidence(isMedicalAdviceQuery(safeQuery));

  let ragResult;
  if (chatClient.isConfigured()) {
    try {
      ragResult = await answerWithModel(safeQuery, chunks);
    } catch (err) {
      logger.error('Record question: AI call failed, quoting the records instead', { error: err.message });
    }
  }
  ragResult ??= answerFromChunks(safeQuery, chunks);

  // 3. Grounded Response Validation (Numerical claims & citation-to-source mapping)
  const validation = groundingValidator.validateGrounding({
    answer: ragResult.answer,
    citations: ragResult.citations,
    chunks,
  });

  ragResult.citations = validation.validCitations;

  if (!validation.isGrounded) {
    ragResult.confidence = 'low';
    logger.warn('Grounded response validator detected ungrounded claims or invalid citations', {
      ungroundedTokens: validation.ungroundedTokens,
    });
  }

  return ragResult;
};

module.exports = {
  askRAG,
};
