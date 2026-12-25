/**
 * A new insurer stays locked out until an admin approves it.
 */
process.env.NODE_ENV = 'test';
require('dotenv').config();
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const Admin = require('../src/models/Admin');
const AuditLog = require('../src/models/AuditLog');
const Insurance = require('../src/models/Insurance');
const emailService = require('../src/services/email.service');
const tokenService = require('../src/services/token.service');

const MONGO_URI = process.env.MONGO_URI_TEST || 'mongodb://localhost:27017/healthsync_test';
const PASSWORD = 'Password123!';
const EMAIL = 'claims@newinsurer.example';

const application = {
  companyName: 'New Insurer Ltd',
  email: EMAIL,
  mobileNumber: '9876543210',
  password: PASSWORD,
  confirmPassword: PASSWORD,
  registrationNumber: 'IRDAI-NEW-001',
  street: '1 Main St',
  city: 'Pune',
  state: 'MH',
  pincode: '411001',
};

const register = (overrides = {}) =>
  request(app).post('/api/auth/register/insurance').send({ ...application, ...overrides });
const login = () =>
  request(app).post('/api/auth/login').send({ email: EMAIL, password: PASSWORD, role: 'insurance' });

let adminAuth;
const asAdmin = (method, path) => request(app)[method](`/api/admin${path}`).set('Authorization', adminAuth);

beforeAll(async () => {
  await mongoose.connect(MONGO_URI);
  await Insurance.init();
  const admin = await Admin.create({
    fullName: { firstName: 'Meera', lastName: 'Shah' },
    email: 'admin@example.com',
    mobileNumber: '9000000001',
    password: PASSWORD,
  });
  adminAuth = `Bearer ${tokenService.generateAccessToken(admin._id, 'admin')}`;
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

beforeEach(() => Insurance.deleteMany({}));
afterEach(() => jest.restoreAllMocks());

describe('Before approval', () => {
  it('refuses sign-in and says why, even if the request claims to be verified', async () => {
    const res = await register({ isVerified: true });
    expect(res.status).toBe(201);
    expect(res.body.message).toMatch(/approve/i);
    expect((await Insurance.findOne({ email: EMAIL })).isVerified).toBe(false);

    const attempt = await login();
    expect(attempt.status).toBe(403);
    expect(attempt.body.message).toMatch(/waiting for approval/i);
    expect(attempt.body.data?.accessToken).toBeUndefined();
    expect(attempt.headers['set-cookie']).toBeUndefined();
  });

  it('does not reveal the waiting account to a wrong password', async () => {
    await register();
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: EMAIL, password: 'Wrong123!', role: 'insurance' });
    expect(res.status).toBe(401);
  });

  it('cannot be skipped with an email verification link', async () => {
    const sent = jest.spyOn(emailService, 'sendVerificationEmail').mockImplementation(() => {});
    await register();

    await request(app).post('/api/auth/resend-verification').send({ email: EMAIL });
    expect(sent).not.toHaveBeenCalled();

    const token = 'a'.repeat(64);
    const verificationToken = require('crypto').createHash('sha256').update(token).digest('hex');
    await Insurance.updateOne(
      { email: EMAIL },
      { verificationToken, verificationExpiry: new Date(Date.now() + 60_000) }
    );
    await request(app).post('/api/auth/verify-email').send({ token });
    expect((await Insurance.findOne({ email: EMAIL })).isVerified).toBe(false);
  });
});

describe('Admin decision', () => {
  it('lists only waiting insurers, without secrets', async () => {
    await register();
    await Insurance.create({
      ...application,
      address: application,
      companyName: 'Old Insurer',
      email: 'old@insurer.example',
      mobileNumber: '9876543211',
      registrationNumber: 'IRDAI-OLD-001',
      isVerified: true,
    });

    const res = await asAdmin('get', '/insurers/pending');
    expect(res.status).toBe(200);
    expect(res.body.data.map((i) => i.companyName)).toEqual(['New Insurer Ltd']);
    expect(res.body.data[0]).toMatchObject({ registrationNumber: 'IRDAI-NEW-001', email: EMAIL });
    expect(JSON.stringify(res.body)).not.toMatch(/password|loginAttempts|Token/);
  });

  it('lets the insurer sign in after approval and records who approved', async () => {
    await register();
    const { _id } = await Insurance.findOne({ email: EMAIL });

    expect((await asAdmin('patch', `/insurers/${_id}/approve`)).status).toBe(200);

    const res = await login();
    expect(res.status).toBe(200);
    const dashboard = await request(app)
      .get('/api/insurance/dashboard')
      .set('Authorization', `Bearer ${res.body.data.accessToken}`);
    expect(dashboard.status).toBe(200);
    expect(await AuditLog.countDocuments({ action: 'INSURER_APPROVED', 'metadata.insuranceId': _id })).toBe(1);
    expect((await asAdmin('get', '/insurers/pending')).body.data).toEqual([]);
  });

  it('frees the registration number when an application is declined', async () => {
    await register();
    const { _id } = await Insurance.findOne({ email: EMAIL });

    expect((await asAdmin('delete', `/insurers/${_id}`)).status).toBe(200);

    expect((await login()).status).toBe(401);
    expect(await AuditLog.countDocuments({ action: 'INSURER_DECLINED', 'metadata.insuranceId': _id })).toBe(1);
    expect((await register({ email: 'real@insurer.example' })).status).toBe(201);
  });

  it('cannot decline an insurer that is already approved, or approve one twice', async () => {
    await register();
    const { _id } = await Insurance.findOne({ email: EMAIL });
    await asAdmin('patch', `/insurers/${_id}/approve`);

    expect((await asAdmin('delete', `/insurers/${_id}`)).status).toBe(404);
    expect((await asAdmin('patch', `/insurers/${_id}/approve`)).status).toBe(404);
    expect(await Insurance.countDocuments({ _id })).toBe(1);
  });

  it('rejects a malformed id', async () => {
    const res = await asAdmin('patch', '/insurers/not-an-id/approve');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it.each(['user', 'hospital', 'insurance'])('is closed to the %s role', async (role) => {
    await register();
    const { _id } = await Insurance.findOne({ email: EMAIL });
    const auth = `Bearer ${tokenService.generateAccessToken(_id, role)}`;

    expect((await request(app).get('/api/admin/insurers/pending').set('Authorization', auth)).status).toBe(403);
    expect((await request(app).patch(`/api/admin/insurers/${_id}/approve`).set('Authorization', auth)).status).toBe(403);
    expect((await request(app).delete(`/api/admin/insurers/${_id}`).set('Authorization', auth)).status).toBe(403);
    expect((await Insurance.findById(_id)).isVerified).toBe(false);
  });
});
