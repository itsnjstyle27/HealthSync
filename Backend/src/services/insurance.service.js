const crypto = require('crypto');
const User = require('../models/User');
const Insurance = require('../models/Insurance');
const InsuranceConsent = require('../models/InsuranceConsent');
const Policy = require('../models/Policy');
const Disclosure = require('../models/Disclosure');
const Claim = require('../models/Claim');
const MedicalRecord = require('../models/MedicalRecord');
const ApiError = require('../utils/ApiError');
const MESSAGES = require('../constants/messages');
const auditService = require('./audit.service');
const socket = require('../socket');

const DAY_MS = 24 * 60 * 60 * 1000;

const findActiveConsent = (insuranceId, patientId) =>
  InsuranceConsent.findOne({
    insurance: insuranceId,
    patient: patientId,
    status: 'approved',
    expiresAt: { $gt: new Date() },
  });

/** Generate an unused PREFIX-YEAR-NNNNNN number for a field with a unique index. */
const generateUniqueNumber = async (Model, field, prefix) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `${prefix}-${new Date().getFullYear()}-${crypto.randomInt(100000, 1000000)}`;
    if (!(await Model.exists({ [field]: candidate }))) return candidate;
  }
  throw ApiError.internal(`Could not generate a unique ${prefix} number. Please retry.`);
};

/** Add calendar months, clamping to the last day of a shorter month (31 Jan + 1 = 28 Feb). */
const addMonths = (date, months) => {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  if (result.getDate() !== date.getDate()) result.setDate(0);
  return result;
};

/**
 * Search patient by HealthSync ID (returns masked, non-confidential info).
 */
const searchPatientByHealthSyncId = async (healthSyncId) => {
  const patient = await User.findByHealthSyncId(healthSyncId);

  if (!patient) {
    throw ApiError.notFound(`No patient found with HealthSync ID ${healthSyncId}.`);
  }

  // Mask email for privacy (e.g. a***h@gmail.com)
  const email = patient.email || '';
  const [localPart, domain] = email.split('@');
  const maskedEmail = localPart.length > 2
    ? `${localPart[0]}***${localPart[localPart.length - 1]}@${domain}`
    : `***@${domain}`;

  return {
    patientName: `${patient.fullName.firstName} ${patient.fullName.lastName}`,
    maskedEmail,
    healthSyncId: patient.patientId,
    age: patient.age,
    gender: patient.gender || 'Not specified',
    bloodGroup: patient.bloodGroup || 'Not specified',
  };
};

/**
 * Insurance company sends an access request to a patient.
 */
const requestAccess = async (
  insuranceId,
  { healthSyncId, purpose, permissions, expiryDays = 30 },
  ip,
  userAgent
) => {
  const patient = await User.findByHealthSyncId(healthSyncId);

  if (!patient) {
    throw ApiError.notFound(`Patient with HealthSync ID ${healthSyncId} not found.`);
  }

  // An expired consent or request must not block a new one.
  const existingConsent = await InsuranceConsent.findOne({
    patient: patient._id,
    insurance: insuranceId,
    status: { $in: ['pending', 'approved'] },
    expiresAt: { $gt: new Date() },
  });

  if (existingConsent) {
    if (existingConsent.status === 'approved') {
      throw ApiError.badRequest('An active approved consent already exists for this patient.');
    }
    throw ApiError.badRequest('A pending access request has already been sent to this patient.');
  }

  const consent = await InsuranceConsent.create({
    patient: patient._id,
    insurance: insuranceId,
    purpose,
    permissions, // the schema default grants every scope
    expiresAt: new Date(Date.now() + expiryDays * DAY_MS),
  });

  auditService.logAuthEvent({
    userId: insuranceId,
    action: 'INSURANCE_ACCESS_REQUESTED',
    ip,
    userAgent,
    success: true,
    metadata: { patientId: patient._id, consentId: consent._id },
  });

  // Real-time: the patient sees the request instantly.
  socket.emitToUser(patient._id, 'consent:request', { consentId: consent._id });

  return consent;
};

/**
 * List incoming insurance access requests for a patient.
 */
const getPatientInsuranceRequests = async (patientId) => {
  return InsuranceConsent.find({ patient: patientId })
    .populate('insurance', 'companyName email mobileNumber address registrationNumber website')
    .sort({ createdAt: -1 });
};

/**
 * Patient responds to insurance consent request (Approve or Reject).
 */
const respondToInsuranceRequest = async (
  patientId,
  linkId,
  { action, permissions },
  ip,
  userAgent
) => {
  const consent = await InsuranceConsent.findOne({ _id: linkId, patient: patientId });

  if (!consent) {
    throw ApiError.notFound('Insurance consent request not found.');
  }

  if (consent.status !== 'pending') {
    throw ApiError.badRequest(`Cannot respond to request with status '${consent.status}'.`);
  }

  const approved = action === 'approve';
  if (approved && consent.expiresAt <= new Date()) {
    throw ApiError.badRequest('This request has expired. Ask the insurer to send a new one.');
  }
  // An empty list means the patient unticked everything, not "use the default".
  if (approved && permissions?.length === 0) {
    throw ApiError.badRequest('Select at least one type of record to share, or reject the request.');
  }

  consent.status = approved ? 'approved' : 'rejected';
  if (approved && permissions) {
    consent.permissions = permissions;
  }
  consent.respondedAt = new Date();
  await consent.save();

  auditService.logAuthEvent({
    userId: patientId,
    action: approved ? 'INSURANCE_CONSENT_APPROVED' : 'INSURANCE_CONSENT_REJECTED',
    ip,
    userAgent,
    success: true,
    metadata: { consentId: consent._id, insuranceId: consent.insurance },
  });

  // Real-time: the insurer sees the decision instantly.
  socket.emitToUser(consent.insurance, 'consent:updated', { consentId: consent._id, status: consent.status });

  return consent;
};

/**
 * Patient revokes active insurance consent.
 */
const revokeInsuranceConsent = async (patientId, linkId, ip, userAgent) => {
  const consent = await InsuranceConsent.findOne({ _id: linkId, patient: patientId });

  if (!consent) {
    throw ApiError.notFound('Insurance consent not found.');
  }

  if (consent.status !== 'approved') {
    throw ApiError.badRequest('Only active approved consents can be revoked.');
  }

  consent.status = 'revoked';
  await consent.save();

  auditService.logAuthEvent({
    userId: patientId,
    action: 'INSURANCE_CONSENT_REVOKED',
    ip,
    userAgent,
    success: true,
    metadata: { consentId: consent._id, insuranceId: consent.insurance },
  });

  socket.emitToUser(consent.insurance, 'consent:updated', { consentId: consent._id, status: 'revoked' });

  return consent;
};

/**
 * List patient links for insurance organization (pending vs approved).
 * Includes requests the patient has not approved, so only identity is returned.
 */
const getInsurancePatients = async (insuranceId, status) => {
  const query = { insurance: insuranceId };
  if (status) query.status = status;

  return InsuranceConsent.find(query)
    .populate('patient', 'fullName healthSyncId')
    .sort({ updatedAt: -1 });
};

const findRecords = (patientId, filter) =>
  MedicalRecord.find({ patient: patientId, ...filter })
    .sort({ recordDate: -1 })
    .limit(100)
    .populate('hospital', 'name')
    .lean();

const listMedicalHistory = async (patient) => {
  const diagnoses = await findRecords(patient._id, { type: 'diagnosis' });
  return [
    ...patient.chronicConditions.map((condition) => ({ condition, status: 'Chronic' })),
    ...diagnoses.map((record) => ({
      condition: record.condition || record.title,
      status: 'Diagnosed',
      date: record.recordDate,
    })),
  ];
};

const listActivePrescriptions = async (patient) => {
  const records = await findRecords(patient._id, { type: 'prescription', isActivePrescription: true });
  return records.flatMap((record) =>
    record.medicines.map((medicine) => ({
      medication: medicine.name,
      dosage: [medicine.dosage, medicine.frequency].filter(Boolean).join(', '),
      doctor: record.doctorName || record.hospital?.name || 'Self-reported',
      date: record.recordDate,
    }))
  );
};

const listReports = async (patient) => {
  const records = await findRecords(patient._id, { type: 'lab_report' });
  return records.map((record) => ({
    title: record.title,
    testDate: record.recordDate,
    result: record.labResults
      .map(({ name, value, unit }) => `${name}: ${[value, unit].filter(Boolean).join(' ')}`)
      .join('; '),
    lab: record.hospital?.name || 'Self-reported',
  }));
};

/**
 * Fetch permission-scoped patient medical records for approved insurer.
 */
const getPatientScopedRecords = async (insuranceId, patientId, ip, userAgent) => {
  const consent = await findActiveConsent(insuranceId, patientId).populate('patient');

  if (!consent) {
    throw ApiError.forbidden('No active approved consent found to view this patient\'s records.');
  }

  const patient = consent.patient;
  const { permissions } = consent;

  const scopedData = {
    patientName: `${patient.fullName.firstName} ${patient.fullName.lastName}`,
    healthSyncId: patient.patientId,
    dob: patient.dob,
    gender: patient.gender,
    permissionsGranted: permissions,
  };

  if (permissions.includes('bloodGroup')) {
    scopedData.bloodGroup = patient.bloodGroup;
  }

  if (permissions.includes('allergies')) {
    scopedData.allergies = patient.allergies.map((name) => ({ name }));
  }

  if (permissions.includes('medicalHistory')) {
    scopedData.medicalHistory = await listMedicalHistory(patient);
  }

  if (permissions.includes('prescriptions')) {
    scopedData.prescriptions = await listActivePrescriptions(patient);
  }

  if (permissions.includes('reports')) {
    scopedData.reports = await listReports(patient);
  }

  auditService.logAuthEvent({
    userId: insuranceId,
    action: 'INSURANCE_VIEWED_RECORDS',
    ip,
    userAgent,
    success: true,
    metadata: { patientId, permissions },
  });

  return scopedData;
};

/**
 * Issue an insurance policy and store a SHA-256 hash of the records it was based on.
 */
const issuePolicy = async (
  insuranceId,
  { patientId, type, coverageAmount, premium, durationMonths = 12 },
  ip,
  userAgent
) => {
  const consent = await findActiveConsent(insuranceId, patientId);

  if (!consent) {
    throw ApiError.badRequest('Cannot issue policy without active approved patient consent.');
  }

  const recordSnapshot = await getPatientScopedRecords(insuranceId, patientId, ip, userAgent);
  const recordHash = crypto.createHash('sha256').update(JSON.stringify(recordSnapshot)).digest('hex');

  const policyNumber = await generateUniqueNumber(Policy, 'policyNumber', 'POL');
  const issueDate = new Date();

  const policy = await Policy.create({
    patient: patientId,
    insurance: insuranceId,
    consent: consent._id,
    policyNumber,
    type: type || 'Individual Health',
    coverageAmount,
    premium,
    issueDate,
    expiryDate: addMonths(issueDate, Number(durationMonths)),
    status: 'active',
  });

  // Create immutable disclosure record
  const disclosure = await Disclosure.create({
    patient: patientId,
    insurance: insuranceId,
    policy: policy._id,
    consentVersion: 'v1.0',
    recordHash,
    snapshot: recordSnapshot,
    signedByPatient: true,
    signedByInsurance: true,
    issuedAt: issueDate,
  });

  auditService.logAuthEvent({
    userId: insuranceId,
    action: 'INSURANCE_POLICY_ISSUED',
    ip,
    userAgent,
    success: true,
    metadata: { policyId: policy._id, recordHash },
  });

  socket.emitToUser(patientId, 'policy:new', { policyId: policy._id });

  return { policy, disclosure };
};

/**
 * Get policies for insurance or patient.
 */
const getPolicies = async (queryFilter) => {
  return Policy.find(queryFilter)
    .populate('patient', 'fullName email mobileNumber healthSyncId')
    .populate('insurance', 'companyName email mobileNumber address registrationNumber')
    .sort({ createdAt: -1 });
};

/**
 * Submit an insurance claim (patient).
 */
const submitClaim = async (
  patientId,
  { policyId, hospitalName, diagnosis, claimAmount, documents },
  ip,
  userAgent
) => {
  const policy = await Policy.findOne({ _id: policyId, patient: patientId, status: 'active' });

  if (!policy) {
    throw ApiError.notFound('Active insurance policy not found for this patient.');
  }

  const claimNumber = await generateUniqueNumber(Claim, 'claimNumber', 'CLM');

  const claim = await Claim.create({
    patient: patientId,
    insurance: policy.insurance,
    policy: policy._id,
    claimNumber,
    hospitalName,
    diagnosis,
    claimAmount,
    documents: documents || [],
    status: 'submitted',
    statusHistory: [
      {
        status: 'submitted',
        updatedBy: 'Patient',
        comment: 'Claim submitted for processing.',
        timestamp: new Date(),
      },
    ],
  });

  auditService.logAuthEvent({
    userId: patientId,
    action: 'CLAIM_SUBMITTED',
    ip,
    userAgent,
    success: true,
    metadata: { claimId: claim._id, claimNumber },
  });

  socket.emitToUser(policy.insurance, 'claim:new', { claimId: claim._id });

  return claim;
};

/**
 * Get claims list (Patient or Insurance).
 */
const getClaims = async (queryFilter) => {
  return Claim.find(queryFilter)
    .populate('patient', 'fullName email mobileNumber healthSyncId')
    .populate('insurance', 'companyName email mobileNumber')
    .populate('policy', 'policyNumber type coverageAmount')
    .sort({ createdAt: -1 });
};

/**
 * Update claim status (Insurance organization).
 */
const updateClaimStatus = async (
  insuranceId,
  claimId,
  { status, approvedAmount, rejectionReason, comment },
  ip,
  userAgent
) => {
  const claim = await Claim.findOne({ _id: claimId, insurance: insuranceId });

  if (!claim) {
    throw ApiError.notFound('Claim record not found.');
  }

  claim.status = status;
  if (approvedAmount !== undefined) claim.approvedAmount = approvedAmount;
  if (rejectionReason) claim.rejectionReason = rejectionReason;

  claim.statusHistory.push({
    status,
    updatedBy: 'Insurance Organization',
    comment: comment || `Claim status updated to ${status}`,
    timestamp: new Date(),
  });

  await claim.save();

  auditService.logAuthEvent({
    userId: insuranceId,
    action: 'CLAIM_STATUS_UPDATED',
    ip,
    userAgent,
    success: true,
    metadata: { claimId: claim._id, status },
  });

  socket.emitToUser(claim.patient, 'claim:updated', { claimId: claim._id, status });

  return claim;
};

/** Insurers that signed up and wait for an admin's decision, oldest first. */
const getPendingInsurers = () =>
  Insurance.find({ isVerified: false })
    .select('companyName email mobileNumber registrationNumber address website createdAt')
    .sort({ createdAt: 1 })
    .lean();

const logInsurerDecision = (adminId, action, insurer, ip, userAgent) =>
  auditService.logAuthEvent({
    userId: adminId,
    action,
    ip,
    userAgent,
    success: true,
    metadata: {
      insuranceId: insurer._id,
      companyName: insurer.companyName,
      registrationNumber: insurer.registrationNumber,
    },
  });

const approveInsurer = async (adminId, insurerId, ip, userAgent) => {
  const insurer = await Insurance.findOneAndUpdate({ _id: insurerId, isVerified: false }, { isVerified: true });
  if (!insurer) throw ApiError.notFound(MESSAGES.INSURER_NOT_PENDING);

  await logInsurerDecision(adminId, 'INSURER_APPROVED', insurer, ip, userAgent);
  return { message: `${insurer.companyName} is approved and can now log in.` };
};

/**
 * Delete an application. It has no patient data yet, and keeping it would block
 * the real company from signing up with the same registration number.
 */
const declineInsurer = async (adminId, insurerId, ip, userAgent) => {
  const insurer = await Insurance.findOneAndDelete({ _id: insurerId, isVerified: false });
  if (!insurer) throw ApiError.notFound(MESSAGES.INSURER_NOT_PENDING);

  await logInsurerDecision(adminId, 'INSURER_DECLINED', insurer, ip, userAgent);
  return { message: `The application from ${insurer.companyName} was declined and removed.` };
};

module.exports = {
  getPendingInsurers,
  approveInsurer,
  declineInsurer,
  searchPatientByHealthSyncId,
  requestAccess,
  getPatientInsuranceRequests,
  respondToInsuranceRequest,
  revokeInsuranceConsent,
  getInsurancePatients,
  getPatientScopedRecords,
  issuePolicy,
  getPolicies,
  submitClaim,
  getClaims,
  updateClaimStatus,
};
