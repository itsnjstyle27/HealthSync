/**
 * Who may see what, and what is kept out of requests, uploads and errors.
 */
process.env.NODE_ENV = 'test';
require('dotenv').config();
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const errorHandler = require('../src/middleware/errorHandler');
const User = require('../src/models/User');
const Hospital = require('../src/models/Hospital');
const Insurance = require('../src/models/Insurance');
const InsuranceConsent = require('../src/models/InsuranceConsent');
const ConsentGrant = require('../src/models/ConsentGrant');
const MedicalRecord = require('../src/models/MedicalRecord');
const AuditLog = require('../src/models/AuditLog');
const ragService = require('../src/services/ai/rag.service');
const vectorService = require('../src/services/ai/vector.service');
const aiService = require('../src/services/ai/ai.service');
const tokenService = require('../src/services/token.service');
const advisoryService = require('../src/services/advisory.service');

const MONGO_URI = process.env.MONGO_URI_TEST || 'mongodb://localhost:27017/healthsync_test';
const PASSWORD = 'Password123!';
const address = { street: '1 Main St', city: 'Pune', state: 'MH', pincode: '411001', country: 'India' };
const inDays = (n) => new Date(Date.now() + n * 86_400_000);

let mobile = 9000000000;
const nextMobile = () => String((mobile += 1));
const bearer = (account, role) => `Bearer ${tokenService.generateAccessToken(account._id, role)}`;

const createPatient = (overrides = {}) =>
  User.create({
    fullName: { firstName: 'Asha', lastName: 'Rao' },
    email: `patient${mobile}@example.com`,
    mobileNumber: nextMobile(),
    password: PASSWORD,
    isVerified: true,
    ...overrides,
  });
const createInsurer = () =>
  Insurance.create({
    companyName: 'Star Health',
    email: `insurer${mobile}@example.com`,
    mobileNumber: nextMobile(),
    password: PASSWORD,
    registrationNumber: `IRDAI-${mobile}`,
    address,
  });
const createHospital = () =>
  Hospital.create({
    name: 'City Hospital',
    email: `hospital${mobile}@example.com`,
    mobileNumber: nextMobile(),
    password: PASSWORD,
    registrationNumber: `HOSP-${mobile}`,
    hospitalType: 'private',
    address,
    isVerified: true,
  });

beforeAll(async () => {
  await mongoose.connect(MONGO_URI);
  await User.init();
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

describe('AI questions about a patient', () => {
  const ask = (auth, consentId) =>
    request(app).post('/api/ai/ask').set('Authorization', auth).send({ query: 'Summarize the records', consentId });

  it('only accepts an insurance consent from the insurer it was given to', async () => {
    const [patient, owner, other] = [await createPatient(), await createInsurer(), await createInsurer()];
    const consent = await InsuranceConsent.create({
      patient: patient._id,
      insurance: owner._id,
      purpose: 'Underwriting',
      status: 'approved',
    });

    expect((await ask(bearer(owner, 'insurance'), String(consent._id))).status).toBe(200);
    expect((await ask(bearer(other, 'insurance'), String(consent._id))).status).toBe(403);
  });

  it('only accepts a claimed grant from the hospital that claimed it', async () => {
    const [patient, owner, other] = [await createPatient(), await createHospital(), await createHospital()];
    const grant = await ConsentGrant.create({
      patient: patient._id,
      hospital: owner._id,
      scopes: ['lab_report'],
      status: 'claimed',
      durationHours: 1,
      codeHash: 'hash-for-access-test',
      expiresAt: inDays(1),
    });

    expect((await ask(bearer(owner, 'hospital'), String(grant._id))).status).toBe(200);
    expect((await ask(bearer(other, 'hospital'), String(grant._id))).status).toBe(403);
  });
});

describe('AI answers', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.AI_API_KEY;
    delete process.env.ENABLE_MOCK_AI;
  });

  it('tells the model which JSON to return, and uses the reply', async () => {
    const patient = await createPatient();
    const [chunk] = await vectorService.processAndStoreRecordChunks({
      recordId: new mongoose.Types.ObjectId(),
      patientId: patient._id,
      rawText: 'Patient HbA1c: 6.4% measured in February.',
      metadata: { recordType: 'lab_report', recordDate: '2026-02-21' },
    });
    const reply = {
      answer: 'Your HbA1c was 6.4%.',
      citations: [
        { recordId: String(chunk.record), chunkId: String(chunk._id), recordType: 'lab_report', date: '2026-02-21' },
      ],
      confidence: 'high',
      responseType: 'FACT_RETRIEVAL',
    };
    process.env.AI_API_KEY = 'test-key';
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(reply) } }] }),
    }));

    const result = await ragService.askRAG({ query: 'What was my HbA1c?', authenticatedUserId: String(patient._id) });

    expect(result).toEqual({ ...reply, hasEvidence: true });
    const [system] = JSON.parse(global.fetch.mock.calls[0][1].body).messages;
    for (const key of Object.keys(reply)) expect(system.content).toContain(`"${key}"`);
  });

  it('never invents a summary because the API key is missing', async () => {
    process.env.NODE_ENV = 'development';
    try {
      expect(aiService.isEnabled()).toBe(false);
      expect(await aiService.analyzeMedicalText('HbA1c 5.1%')).toMatchObject({ status: 'none', summary: null });
      process.env.ENABLE_MOCK_AI = 'true';
      expect((await aiService.analyzeMedicalText('HbA1c 5.1%')).status).toBe('completed');
    } finally {
      process.env.NODE_ENV = 'test';
    }
  });
});

describe('WHO outbreak news', () => {
  it('turns the WHO feed into links patients can open', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        value: [
          { Title: 'Mpox', UrlName: '2026-DON633', PublicationDateAndTime: '2026-12-18T19:00:00Z', Summary: 'Five cases.' },
        ],
      }),
    }));
    try {
      expect((await advisoryService.getActive()).externalAlerts).toEqual([
        {
          title: 'Mpox',
          link: 'https://www.who.int/emergencies/disease-outbreak-news/item/2026-DON633',
          publishedAt: '2026-12-18T19:00:00Z',
          summary: 'Five cases.',
          source: 'WHO Disease Outbreak News',
        },
      ]);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('Insurer access', () => {
  it('shows only identity until the patient approves', async () => {
    const [patient, insurer] = [await createPatient({ bloodGroup: 'O+', address }), await createInsurer()];
    await InsuranceConsent.create({ patient: patient._id, insurance: insurer._id, purpose: 'Underwriting' });

    const res = await request(app).get('/api/insurance/patients').set('Authorization', bearer(insurer, 'insurance'));

    expect(res.body.data[0].patient).toMatchObject({ healthSyncId: patient.healthSyncId, fullName: { firstName: 'Asha' } });
    for (const field of ['email', 'mobileNumber', 'bloodGroup', 'address']) {
      expect(res.body.data[0].patient[field]).toBeUndefined();
    }
  });

  it("returns the patient's own records and logs the real caller", async () => {
    const [patient, insurer, hospital] = [
      await createPatient({ allergies: ['Sulfa'], chronicConditions: ['Asthma'] }),
      await createInsurer(),
      await createHospital(),
    ];
    const base = { patient: patient._id, recordDate: new Date('2026-03-01') };
    await MedicalRecord.create([
      { ...base, type: 'diagnosis', title: 'Visit note', condition: 'Migraine', createdByRole: 'patient' },
      {
        ...base,
        type: 'prescription',
        title: 'Inhaler',
        createdByRole: 'patient',
        isActivePrescription: true,
        doctorName: 'Dr. Iyer',
        medicines: [{ name: 'Salbutamol', dosage: '100 mcg', frequency: 'as needed' }],
      },
      {
        ...base,
        type: 'prescription',
        title: 'Finished course',
        createdByRole: 'patient',
        isActivePrescription: false,
        medicines: [{ name: 'Amoxicillin' }],
      },
      {
        ...base,
        type: 'lab_report',
        title: 'CBC',
        createdByRole: 'hospital',
        hospital: hospital._id,
        labResults: [{ name: 'Haemoglobin', value: '13.5', unit: 'g/dL' }],
      },
    ]);
    await InsuranceConsent.create({
      patient: patient._id,
      insurance: insurer._id,
      purpose: 'Underwriting',
      status: 'approved',
    });

    const res = await request(app)
      .get(`/api/insurance/patient/${patient._id}/records`)
      .set('Authorization', bearer(insurer, 'insurance'))
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0.0.0 Safari/537.36');

    const { allergies, medicalHistory, prescriptions, reports } = res.body.data;
    expect(allergies).toEqual([{ name: 'Sulfa' }]);
    expect(medicalHistory.map((h) => h.condition)).toEqual(['Asthma', 'Migraine']);
    expect(prescriptions).toHaveLength(1);
    expect(prescriptions[0]).toMatchObject({
      medication: 'Salbutamol',
      dosage: '100 mcg, as needed',
      doctor: 'Dr. Iyer',
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ title: 'CBC', result: 'Haemoglobin: 13.5 g/dL', lab: 'City Hospital' });

    const log = await AuditLog.findOne({ userId: insurer._id, action: 'INSURANCE_VIEWED_RECORDS' });
    expect(log.browser).toContain('Chrome');
  });

  it('can be requested again once the last consent has expired', async () => {
    const [patient, insurer] = [await createPatient(), await createInsurer()];
    const old = { patient: patient._id, insurance: insurer._id, purpose: 'Underwriting', status: 'approved' };
    const send = () =>
      request(app)
        .post('/api/insurance/request-access')
        .set('Authorization', bearer(insurer, 'insurance'))
        .send({ healthSyncId: patient.healthSyncId, purpose: 'Renewal' });

    await InsuranceConsent.create({ ...old, expiresAt: inDays(-1) });
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(400); // the new request is pending
  });

  it('is never granted by an empty choice, and rejection is reported in plain words', async () => {
    const [patient, insurer] = [await createPatient(), await createInsurer()];
    const consent = await InsuranceConsent.create({
      patient: patient._id,
      insurance: insurer._id,
      purpose: 'Underwriting',
    });
    const respond = (body) =>
      request(app)
        .patch(`/api/patients/insurance-requests/${consent._id}/respond`)
        .set('Authorization', bearer(patient, 'user'))
        .send(body);

    expect((await respond({ action: 'maybe' })).status).toBe(422);
    // Unticking every permission must not fall back to granting all of them.
    expect((await respond({ action: 'approve', permissions: [] })).status).toBe(400);
    expect((await respond({ action: 'reject' })).body.message).toBe('Insurance request rejected successfully.');
  });
});

describe('Accounts', () => {
  it('gives patients who sign up in the same second different HealthSync IDs', async () => {
    const seconds = Math.floor(Date.now() / 1000).toString(16);
    const [a, b] = await Promise.all(
      ['0', '1'].map((n) => createPatient({ _id: new mongoose.Types.ObjectId(seconds.padEnd(23, '0') + n) }))
    );
    expect(a.healthSyncId).toMatch(/^HS-[0-9A-F]{8}$/);
    expect(a.healthSyncId).not.toBe(b.healthSyncId);
  });

  it('still finds patients who only have an ID derived from their account id', async () => {
    const patient = await createPatient({ _id: new mongoose.Types.ObjectId('5f00aa11bb22cc33dd44ee55') });
    await User.updateOne({ _id: patient._id }, { $unset: { healthSyncId: 1 } });

    expect(String((await User.findByHealthSyncId(' hs-5f00aa11 '))._id)).toBe(String(patient._id));
    expect(await User.findByHealthSyncId('HS-5F00AA12')).toBeNull();
  });

  it('lets insurers change their password', async () => {
    const insurer = await createInsurer();
    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', bearer(insurer, 'insurance'))
      .send({ currentPassword: PASSWORD, newPassword: 'Changed456!' });
    expect(res.status).toBe(200);
  });

  it('stops refreshing sessions of a deactivated account', async () => {
    const hospital = await createHospital();
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: hospital.email, password: PASSWORD, role: 'hospital' });
    const cookie = login.headers['set-cookie'];
    await Hospital.collection.updateOne({ _id: hospital._id }, { $set: { isActive: false } });

    expect((await request(app).post('/api/auth/refresh').set('Cookie', cookie)).status).toBe(403);
  });
});

describe('Requests, uploads and errors', () => {
  it('drops $operators and dotted keys from JSON bodies', async () => {
    const patient = await createPatient();
    const res = await request(app)
      .patch('/api/patients/profile')
      .set('Authorization', bearer(patient, 'user'))
      .send({ 'address.city': 'x'.repeat(5000), $set: { role: 'admin' }, address: { state: 'Goa' } });

    expect(res.status).toBe(200);
    expect(res.body.data.address.state).toBe('Goa');
    expect(res.body.data.address.city).toBeNull();
  });

  it('names uploads after their type, not the client file name, and explains the size limit', async () => {
    const patient = await createPatient();
    const upload = (content, filename) =>
      request(app)
        .post('/api/patients/profile/picture')
        .set('Authorization', bearer(patient, 'user'))
        .attach('profilePicture', content, { filename, contentType: 'image/png' });

    const res = await upload(Buffer.from('<script>alert(1)</script>'), 'photo.html');
    const stored = path.resolve(res.body.data.profilePicture);
    fs.unlinkSync(stored);
    expect(stored).toMatch(/\.png$/);

    const tooLarge = await upload(Buffer.alloc(6 * 1024 * 1024), 'photo.png');
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body.message).toBe('Upload failed: File too large.');
  });

  it('lets the frontend origin embed uploaded pictures', async () => {
    const res = await request(app).get('/uploads/missing.png');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('hides internal error details in production', () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    process.env.NODE_ENV = 'production';
    try {
      errorHandler(new Error('connect ECONNREFUSED 10.0.0.5:27017'), { id: 'req-1' }, res);
    } finally {
      process.env.NODE_ENV = 'test';
    }
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].message).toBe('Internal server error');
  });

  it('names the invalid setting when the environment is wrong', () => {
    const run = spawnSync(process.execPath, ['-e', "require('./src/config/env')()"], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ACCESS_TOKEN_SECRET: 'short' },
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('ACCESS_TOKEN_SECRET must be at least 64 characters');
  });
});
