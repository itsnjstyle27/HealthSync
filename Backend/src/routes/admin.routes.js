const { Router } = require('express');
const insuranceController = require('../controllers/insurance.controller');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validate');
const { insurerIdValidator } = require('../validators/insurance.validator');

const router = Router();

router.use(authenticate, authorize('admin', 'superadmin'));

// New insurers cannot sign in until one of these decisions is made
router.get('/insurers/pending', insuranceController.listPendingInsurers);
router.patch('/insurers/:insurerId/approve', insurerIdValidator, validate, insuranceController.approveInsurer);
router.delete('/insurers/:insurerId', insurerIdValidator, validate, insuranceController.declineInsurer);

module.exports = router;
