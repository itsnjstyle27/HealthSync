const { body, param } = require('express-validator');

const insurerIdValidator = [param('insurerId').isMongoId().withMessage('Invalid insurer id.')];

const searchPatientValidator = [
  param('healthSyncId')
    .trim()
    .notEmpty()
    .withMessage('HealthSync ID is required.')
    .isLength({ min: 6, max: 20 })
    .withMessage('Invalid HealthSync ID format.'),
];

const requestAccessValidator = [
  body('healthSyncId')
    .trim()
    .notEmpty()
    .withMessage('HealthSync ID is required.'),
  body('purpose')
    .trim()
    .notEmpty()
    .withMessage('Purpose for requesting access is required.'),
  body('permissions')
    .optional()
    .isArray()
    .withMessage('Permissions must be an array of string permissions.'),
  body('expiryDays')
    .optional()
    .isInt({ min: 1, max: 365 })
    .withMessage('Access can be requested for 1 to 365 days.')
    .toInt(),
];

const respondConsentValidator = [
  param('linkId').isMongoId().withMessage('Invalid consent request ID.'),
  body('action')
    .trim()
    .notEmpty()
    .isIn(['approve', 'reject'])
    .withMessage("Action must be either 'approve' or 'reject'."),
  body('permissions')
    .optional()
    .isArray()
    .withMessage('Permissions must be an array of string permissions.'),
];

const issuePolicyValidator = [
  body('patientId').isMongoId().withMessage('Valid patient ID is required.'),
  body('coverageAmount')
    .isNumeric()
    .withMessage('Coverage amount must be a number.')
    .custom((val) => val >= 10000)
    .withMessage('Minimum coverage amount is ₹10,000.'),
  body('premium')
    .isNumeric()
    .withMessage('Premium amount must be a number.')
    .custom((val) => val >= 0)
    .withMessage('Premium cannot be negative.'),
  body('durationMonths')
    .optional()
    .isInt({ min: 1, max: 120 })
    .withMessage('Policy duration must be between 1 and 120 months.')
    .toInt(),
];

const submitClaimValidator = [
  body('policyId').isMongoId().withMessage('Valid policy ID is required.'),
  body('hospitalName').trim().notEmpty().withMessage('Hospital name is required.'),
  body('diagnosis').trim().notEmpty().withMessage('Diagnosis/Reason for claim is required.'),
  body('claimAmount')
    .isNumeric()
    .withMessage('Claim amount must be a number.')
    .custom((val) => val >= 100)
    .withMessage('Minimum claim amount is ₹100.'),
];

const updateClaimValidator = [
  param('claimId').isMongoId().withMessage('Valid claim ID is required.'),
  body('status')
    .trim()
    .notEmpty()
    .isIn(['submitted', 'in_review', 'approved', 'rejected', 'more_documents_required'])
    .withMessage('Invalid claim status.'),
  body('approvedAmount')
    .optional()
    .isFloat({ min: 0 })
    .withMessage('Approved amount must be a positive number.'),
];

module.exports = {
  insurerIdValidator,
  searchPatientValidator,
  requestAccessValidator,
  respondConsentValidator,
  issuePolicyValidator,
  submitClaimValidator,
  updateClaimValidator,
};
