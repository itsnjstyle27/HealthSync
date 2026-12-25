/**
 * Auth service — core business logic for authentication.
 * Controllers delegate all logic here.
 */
const crypto = require('crypto');
const UAParser = require('ua-parser-js');
const User = require('../models/User');
const Hospital = require('../models/Hospital');
const Insurance = require('../models/Insurance');
const Admin = require('../models/Admin');
const RefreshToken = require('../models/RefreshToken');
const tokenService = require('./token.service');
const auditService = require('./audit.service');
const emailService = require('./email.service');
const ApiError = require('../utils/ApiError');
const logger = require('../utils/logger');
const MESSAGES = require('../constants/messages');
const ROLES = require('../constants/roles');

const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

const ACCOUNT_MODELS = {
  [ROLES.USER]: User,
  [ROLES.HOSPITAL]: Hospital,
  [ROLES.INSURANCE]: Insurance,
  [ROLES.ADMIN]: Admin,
  superadmin: Admin,
};

// Roles that sign up and recover their account themselves. Admin accounts are
// created with scripts/seedAdmin.js.
const SELF_SERVICE_ROLES = [ROLES.USER, ROLES.HOSPITAL, ROLES.INSURANCE];

// Roles that prove they own their email address. Insurers are approved by an
// admin instead, so an emailed link must never set their isVerified.
const EMAIL_VERIFIED_ROLES = [ROLES.USER, ROLES.HOSPITAL];

const modelForRole = (role) => ACCOUNT_MODELS[role] || User;

/**
 * Find the first account matching `filter`, checking one collection per role.
 * Admin documents store their own role, so 'superadmin' is preserved.
 */
const findAccount = async (filter, roles = SELF_SERVICE_ROLES) => {
  for (const role of roles) {
    const account = await ACCOUNT_MODELS[role].findOne(filter);
    if (account) return { account, role: account.role || role };
  }
  return { account: null, role: null };
};

// Helper to hash tokens with SHA-256
const hashToken = (token) => {
  return crypto.createHash('sha256').update(token).digest('hex');
};

// Email verification is enforced when SMTP is configured, and always under
// NODE_ENV=test (the test suite exercises the full verification flow).
// Otherwise (dev without SMTP) accounts are auto-verified, since no
// verification email can actually be delivered.
const isVerificationEnforced = () =>
  emailService.isEmailConfigured() || process.env.NODE_ENV === 'test';

/** Verification fields for a new account, and the raw token to email (null when not enforced). */
const startVerification = () => {
  if (!isVerificationEnforced()) return { rawToken: null, fields: { isVerified: true } };

  const rawToken = crypto.randomBytes(32).toString('hex');
  return {
    rawToken,
    fields: {
      isVerified: false,
      verificationToken: hashToken(rawToken),
      verificationExpiry: new Date(Date.now() + VERIFICATION_TTL_MS),
    },
  };
};

const sendVerification = (email, rawToken) => {
  if (rawToken) {
    emailService.sendVerificationEmail(email, rawToken); // not awaited, sendEmail never rejects
  } else {
    logger.warn('SMTP not configured, account auto-verified (dev mode)', { email });
  }
};

// Helper to parse device from user agent
const parseDevice = (userAgent) => {
  if (!userAgent) return 'Unknown';
  const parser = new UAParser(userAgent);
  const result = parser.getResult();
  return result.device.type ? result.device.type : 'Desktop';
};

/**
 * Register a new user.
 */
const register = async (userData, ip, userAgent) => {
  const { firstName, lastName, email, mobileNumber, password } = userData;

  // Check if email already exists
  const existingEmail = await User.findOne({ email });
  if (existingEmail) {
    throw ApiError.conflict(MESSAGES.USER_ALREADY_EXISTS);
  }

  // Check if mobile number already exists
  const existingMobile = await User.findOne({ mobileNumber });
  if (existingMobile) {
    throw ApiError.conflict(MESSAGES.MOBILE_ALREADY_EXISTS);
  }

  const { rawToken, fields: verification } = startVerification();

  const user = await User.create({
    fullName: { firstName, lastName },
    email,
    mobileNumber,
    password,
    ...verification,
  });

  sendVerification(email, rawToken);

  auditService.logAuthEvent({
    userId: user._id,
    action: 'REGISTER',
    ip,
    userAgent,
    success: true,
  });

  logger.info('User registered', { userId: user._id, email });

  return {
    user: user.toJSON(),
    message: MESSAGES.REGISTER_SUCCESS,
  };
};

/**
 * Register a new hospital account.
 */
const registerHospital = async (hospitalData, ip, userAgent) => {
  const {
    name,
    email,
    mobileNumber,
    password,
    registrationNumber,
    hospitalType,
    street,
    city,
    state,
    pincode,
    country,
  } = hospitalData;

  const existingEmail = await Hospital.findOne({ email });
  if (existingEmail) {
    throw ApiError.conflict(MESSAGES.HOSPITAL_ALREADY_EXISTS);
  }

  const existingMobile = await Hospital.findOne({ mobileNumber });
  if (existingMobile) {
    throw ApiError.conflict(MESSAGES.HOSPITAL_MOBILE_ALREADY_EXISTS);
  }

  const existingRegistrationNumber = await Hospital.findOne({ registrationNumber });
  if (existingRegistrationNumber) {
    throw ApiError.conflict(MESSAGES.REGISTRATION_NUMBER_ALREADY_EXISTS);
  }

  const { rawToken, fields: verification } = startVerification();

  const hospital = await Hospital.create({
    name,
    email,
    mobileNumber,
    password,
    registrationNumber,
    hospitalType,
    address: { street, city, state, pincode, country },
    ...verification,
  });

  sendVerification(email, rawToken);

  auditService.logAuthEvent({
    userId: hospital._id,
    action: 'REGISTER',
    ip,
    userAgent,
    success: true,
    metadata: { role: ROLES.HOSPITAL },
  });

  logger.info('Hospital registered', { hospitalId: hospital._id, email });

  return {
    user: hospital.toJSON(),
    message: MESSAGES.HOSPITAL_REGISTER_SUCCESS,
  };
};

/**
 * Log in to a patient, hospital, insurance or admin account.
 */
const login = async (email, password, requestedRole = ROLES.USER, ip, userAgent) => {
  const Model = modelForRole(requestedRole);
  const account = await Model.findOne({ email }).select('+password +loginAttempts +lockUntil');

  // Same message whether the account is missing or the password is wrong, so
  // the response does not reveal which emails are registered.
  if (!account) {
    throw ApiError.unauthorized(MESSAGES.INVALID_CREDENTIALS);
  }

  const accountId = account._id;
  // Admins keep 'admin' vs 'superadmin'; hospitals and insurers store no role.
  const role = account.role || requestedRole;
  const audit = (action, success, metadata = {}) =>
    auditService.logAuthEvent({
      userId: accountId,
      action,
      ip,
      userAgent,
      success,
      metadata: { ...metadata, role },
    });

  if (account.isLocked()) {
    audit('LOGIN_FAILED', false, { reason: 'account_locked' });
    throw ApiError.forbidden(MESSAGES.ACCOUNT_LOCKED);
  }

  const isMatch = await account.comparePassword(password);

  if (!isMatch) {
    await account.incrementLoginAttempts();

    const updated = await Model.findById(accountId).select('+loginAttempts +lockUntil');
    if (updated.isLocked()) {
      audit('ACCOUNT_LOCKED', false, { loginAttempts: updated.loginAttempts });
      logger.warn('Account locked due to failed attempts', { accountId, role, ip });
    }

    audit('LOGIN_FAILED', false, { reason: 'invalid_password' });
    throw ApiError.unauthorized(MESSAGES.INVALID_CREDENTIALS);
  }

  if (account.isActive === false) {
    throw ApiError.forbidden(`This ${requestedRole} account has been deactivated.`);
  }

  if (EMAIL_VERIFIED_ROLES.includes(role) && !account.isVerified && isVerificationEnforced()) {
    audit('LOGIN_FAILED', false, { reason: 'email_not_verified' });
    throw ApiError.forbidden(MESSAGES.EMAIL_NOT_VERIFIED);
  }

  if (role === ROLES.INSURANCE && !account.isVerified) {
    audit('LOGIN_FAILED', false, { reason: 'awaiting_approval' });
    throw ApiError.forbidden(MESSAGES.INSURER_AWAITING_APPROVAL);
  }

  account.loginAttempts = 0;
  account.lockUntil = null;
  account.lastLogin = new Date();
  account.lastLoginIP = ip || null;
  account.lastLoginDevice = parseDevice(userAgent);
  await account.save();

  const accessToken = tokenService.generateAccessToken(accountId, role);
  const refreshToken = tokenService.generateRefreshToken();
  await tokenService.saveRefreshToken(accountId, refreshToken, ip, userAgent);

  audit('LOGIN', true);
  logger.info('Account logged in', { accountId, role, ip });

  return { user: account.toJSON(), accessToken, refreshToken };
};

/**
 * Register a new insurance organization.
 */
const registerInsurance = async (insuranceData, ip, userAgent) => {
  const {
    companyName,
    email,
    mobileNumber,
    password,
    registrationNumber,
    street,
    city,
    state,
    pincode,
    country,
    policyTypes,
    operatingStates,
    website,
  } = insuranceData;

  const existingEmail = await Insurance.findOne({ email });
  if (existingEmail) {
    throw ApiError.conflict('An insurance company with this email address already exists.');
  }

  const existingMobile = await Insurance.findOne({ mobileNumber });
  if (existingMobile) {
    throw ApiError.conflict('An insurance company with this contact mobile number already exists.');
  }

  const existingReg = await Insurance.findOne({ registrationNumber });
  if (existingReg) {
    throw ApiError.conflict('An insurance company with this IRDAI registration number already exists.');
  }

  const insurance = await Insurance.create({
    companyName,
    email,
    mobileNumber,
    password,
    registrationNumber,
    address: { street, city, state, pincode, country },
    policyTypes: policyTypes || ['Individual Health', 'Family Floater', 'Critical Illness', 'Senior Citizen'],
    operatingStates: operatingStates || ['All India'],
    website,
  });

  auditService.logAuthEvent({
    userId: insurance._id,
    action: 'REGISTER',
    ip,
    userAgent,
    success: true,
    metadata: { role: ROLES.INSURANCE },
  });

  logger.info('Insurance organization registered', { insuranceId: insurance._id, email });

  return {
    user: insurance.toJSON(),
    message: MESSAGES.INSURER_REGISTER_SUCCESS,
  };
};

/**
 * Refresh access token.
 */
const refresh = async (refreshTokenRaw, ip, userAgent) => {
  if (!refreshTokenRaw) {
    throw ApiError.unauthorized(MESSAGES.NO_REFRESH_TOKEN);
  }

  const tokenDoc = await tokenService.findRefreshToken(refreshTokenRaw);

  if (!tokenDoc) {
    logger.warn('Refresh attempted with unknown token', { ip });
    throw ApiError.unauthorized(MESSAGES.INVALID_TOKEN);
  }

  // REUSE & COMPROMISE DETECTION
  if (tokenDoc.isUsed || tokenDoc.isRevoked) {
    logger.warn('SECURITY: Suspicious refresh token presented! Revoking token family.', {
      userId: tokenDoc.userId,
      family: tokenDoc.family,
      isUsed: tokenDoc.isUsed,
      isRevoked: tokenDoc.isRevoked,
      ip,
      userAgent,
    });

    await tokenService.revokeFamilyTokens(tokenDoc.family);

    auditService.logAuthEvent({
      userId: tokenDoc.userId,
      action: 'TOKEN_REFRESH',
      ip,
      userAgent,
      success: false,
      metadata: { reason: 'token_reuse_detected', family: tokenDoc.family },
    });

    throw ApiError.unauthorized('Suspicious activity detected. Please log in again.');
  }

  // Check expiry
  if (tokenDoc.expiresAt < new Date()) {
    await RefreshToken.deleteToken(tokenDoc._id);
    throw ApiError.unauthorized(MESSAGES.REFRESH_TOKEN_EXPIRED);
  }

  const userId = tokenDoc.userId;

  const { account, role } = await findAccount({ _id: userId }, [...SELF_SERVICE_ROLES, ROLES.ADMIN]);

  if (!account) {
    await RefreshToken.deleteToken(tokenDoc._id);
    throw ApiError.unauthorized(MESSAGES.USER_NOT_FOUND);
  }

  if (account.isActive === false) {
    await tokenService.deleteAllRefreshTokens(userId);
    throw ApiError.forbidden('This account has been deactivated.');
  }

  const { rawToken: newRefreshToken } = await tokenService.rotateRefreshToken(
    tokenDoc,
    ip,
    userAgent
  );

  const accessToken = tokenService.generateAccessToken(userId, role);

  auditService.logAuthEvent({
    userId,
    action: 'TOKEN_REFRESH',
    ip,
    userAgent,
    success: true,
  });

  return {
    accessToken,
    refreshToken: newRefreshToken,
  };
};

/**
 * Logout.
 */
const logout = async (userId, refreshTokenRaw, ip, userAgent) => {
  const action = refreshTokenRaw ? 'LOGOUT' : 'LOGOUT_ALL';

  if (refreshTokenRaw) {
    await tokenService.deleteRefreshToken(refreshTokenRaw);
  } else {
    await tokenService.deleteAllRefreshTokens(userId);
  }

  auditService.logAuthEvent({
    userId,
    action,
    ip,
    userAgent,
    success: true,
  });

  logger.info(action === 'LOGOUT' ? 'User logged out' : 'User logged out of all devices', { userId, ip });

  return { message: MESSAGES.LOGOUT_SUCCESS };
};

/**
 * Get current user profile.
 */
const getCurrentUser = async (userId, role) => {
  const account = await modelForRole(role).findById(userId);

  if (!account) {
    throw ApiError.notFound('Account not found.');
  }

  return { user: account.toJSON() };
};

/**
 * Verify Email using token.
 */
const verifyEmail = async (token, ip, userAgent) => {
  const { account, role } = await findAccount(
    {
      verificationToken: hashToken(token),
      verificationExpiry: { $gt: new Date() },
    },
    EMAIL_VERIFIED_ROLES
  );

  if (!account) {
    throw ApiError.badRequest('Invalid or expired email verification token.');
  }

  account.isVerified = true;
  account.verificationToken = null;
  account.verificationExpiry = null;
  await account.save();

  auditService.logAuthEvent({
    userId: account._id,
    action: 'EMAIL_VERIFIED',
    ip,
    userAgent,
    success: true,
    metadata: { role },
  });

  return { message: 'Email verified successfully. You can now log in.' };
};

/**
 * Resend Verification Email.
 */
const resendVerification = async (email) => {
  const { account } = await findAccount({ email }, EMAIL_VERIFIED_ROLES);

  if (!account) {
    throw ApiError.notFound('Account with this email does not exist.');
  }

  if (account.isVerified) {
    throw ApiError.badRequest('This email address is already verified.');
  }

  const rawVerificationToken = crypto.randomBytes(32).toString('hex');
  account.verificationToken = hashToken(rawVerificationToken);
  account.verificationExpiry = new Date(Date.now() + VERIFICATION_TTL_MS);
  await account.save();

  emailService.sendVerificationEmail(email, rawVerificationToken);

  return { message: 'Verification link resent successfully.' };
};

/**
 * Forgot Password (Request Password Reset).
 */
const forgotPassword = async (email, ip, userAgent) => {
  const { account, role } = await findAccount({ email });

  // To prevent user enumeration, return success even if account is not found.
  if (!account) {
    logger.info(`Forgot password request for non-existent email: ${email}`);
    return { message: 'If that email address exists in our system, we have sent a reset link.' };
  }

  const rawResetToken = crypto.randomBytes(32).toString('hex');
  account.resetPasswordToken = hashToken(rawResetToken);
  account.resetPasswordExpiry = new Date(Date.now() + RESET_TTL_MS);
  await account.save();

  emailService.sendPasswordResetEmail(email, rawResetToken);

  auditService.logAuthEvent({
    userId: account._id,
    action: 'PASSWORD_RESET_REQUESTED',
    ip,
    userAgent,
    success: true,
    metadata: { role },
  });

  return { message: 'If that email address exists in our system, we have sent a reset link.' };
};

/**
 * Reset Password using token.
 */
const resetPassword = async (token, newPassword, ip, userAgent) => {
  const { account, role } = await findAccount({
    resetPasswordToken: hashToken(token),
    resetPasswordExpiry: { $gt: new Date() },
  });

  if (!account) {
    throw ApiError.badRequest('Invalid or expired password reset token.');
  }

  // Update password & security metadata
  account.password = newPassword;
  account.passwordChangedAt = new Date();
  account.resetPasswordToken = null;
  account.resetPasswordExpiry = null;
  
  // Unlock account in case it was locked
  account.loginAttempts = 0;
  account.lockUntil = null;
  
  await account.save();

  // Revoke all existing sessions (forces re-login everywhere)
  await tokenService.deleteAllRefreshTokens(account._id);

  auditService.logAuthEvent({
    userId: account._id,
    action: 'PASSWORD_RESET_COMPLETED',
    ip,
    userAgent,
    success: true,
    metadata: { role },
  });

  return { message: 'Password reset successful. Please log in with your new password.' };
};

/**
 * Change Password (Authenticated).
 */
const changePassword = async (userId, role, currentPassword, newPassword, ip, userAgent) => {
  const account = await modelForRole(role).findById(userId).select('+password');

  if (!account) {
    throw ApiError.notFound('Account not found.');
  }

  // Verify current password
  const isMatch = await account.comparePassword(currentPassword);
  if (!isMatch) {
    auditService.logAuthEvent({
      userId,
      action: 'PASSWORD_CHANGED',
      ip,
      userAgent,
      success: false,
      metadata: { reason: 'incorrect_current_password', role },
    });
    throw ApiError.unauthorized('Incorrect current password.');
  }

  // Update password
  account.password = newPassword;
  account.passwordChangedAt = new Date();
  await account.save();

  // Revoke all existing sessions
  await tokenService.deleteAllRefreshTokens(userId);

  auditService.logAuthEvent({
    userId,
    action: 'PASSWORD_CHANGED',
    ip,
    userAgent,
    success: true,
    metadata: { role },
  });

  return { message: 'Password changed successfully. Please log in again.' };
};

module.exports = {
  register,
  registerHospital,
  registerInsurance,
  login,
  refresh,
  logout,
  getCurrentUser,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  changePassword,
};
