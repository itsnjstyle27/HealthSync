/* eslint-disable no-undef */
require('dotenv').config();
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const MedicalRecord = require('../src/models/MedicalRecord');
const tokenService = require('../src/services/token.service');

const MONGO_URI = process.env.MONGO_URI_TEST || 'mongodb://localhost:27017/healthsync_test';

const prescribe = (token, title, medicines) =>
  request(app)
    .post('/api/patients/records')
    .set('Authorization', `Bearer ${token}`)
    .send({ type: 'prescription', title, doctorName: 'Test Doctor', medicines });

const cabinetAlerts = async (token) => {
  const res = await request(app)
    .get('/api/patients/medications')
    .set('Authorization', `Bearer ${token}`);
  expect(res.statusCode).toBe(200);
  return res.body.data.activeAlerts;
};

describe('Medication Cabinet safety alerts', () => {
  let accessToken;
  const originalFetch = global.fetch;

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(MONGO_URI);
    }
    // Keep the openFDA label lookup offline.
    global.fetch = jest.fn(async () => ({ ok: false, json: async () => ({}) }));
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await MedicalRecord.deleteMany({});
    const user = await User.create({
      fullName: { firstName: 'Cabinet', lastName: 'Patient' },
      email: 'cabinet@example.com',
      mobileNumber: '9876500000',
      password: 'Password123!',
      isVerified: true,
    });
    accessToken = tokenService.generateAccessToken(user._id.toString(), 'user');
  });

  it('does not flag an active medicine as a duplicate of itself', async () => {
    await prescribe(accessToken, 'Diabetes', [{ name: 'Metformin', dosage: '500 mg' }]).expect(201);
    await prescribe(accessToken, 'Cholesterol', [{ name: 'Atorvastatin', dosage: '10 mg' }]).expect(201);

    const alerts = await cabinetAlerts(accessToken);
    expect(alerts).toEqual([]);
  });

  it('flags a medicine that appears in two active prescriptions once', async () => {
    await prescribe(accessToken, 'Clinic A', [{ name: 'Metformin' }]).expect(201);
    await prescribe(accessToken, 'Clinic B', [{ name: 'Metformin' }]).expect(201);

    const alerts = await cabinetAlerts(accessToken);
    const duplicates = alerts.filter((a) => /duplicate therapy/.test(a.message));
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].message).toMatch(/^Metformin/);
  });

  it('reports an interaction between active medicines once, not in both directions', async () => {
    await prescribe(accessToken, 'Anticoagulant', [{ name: 'Warfarin' }]).expect(201);
    await prescribe(accessToken, 'Pain relief', [{ name: 'Aspirin' }]).expect(201);

    const alerts = await cabinetAlerts(accessToken);
    const interactions = alerts.filter((a) => a.kind === 'interaction');
    expect(interactions).toHaveLength(1);
    expect(interactions[0].severity).toBe('critical');
    expect(alerts.some((a) => /duplicate therapy/.test(a.message))).toBe(false);
  });
});
