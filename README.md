# 🏥 HealthSync

> A secure, privacy-first, consent-governed digital healthcare interoperability platform enabling patients, hospitals, and insurance providers to access and manage medical records with complete control.

![Node.js](https://img.shields.io/badge/Node.js-Express%205-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?style=flat-square&logo=mongodb&logoColor=white)
![React](https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![Tailwind CSS](https://img.shields.io/badge/Tailwind%20CSS-4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-realtime-010101?style=flat-square&logo=socketdotio&logoColor=white)
![Tests](https://img.shields.io/badge/tests-200%2B%20(Jest)-C21325?style=flat-square&logo=jest&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

HealthSync solves the problem of fragmented healthcare records by aggregating patient data across hospitals, diagnostic centers, and paper files into a single, unified digital health identity. Patients retain full ownership over their data, granting temporary, scoped access to doctors and insurers via QR codes and OTP verification.

![Patient dashboard](docs/screenshots/dashboard.png)

## 📸 Screenshots

| Health timeline | Medical records |
|---|---|
| ![Health timeline with AI assistant and record filters](docs/screenshots/timeline.png) | ![Medical records list](docs/screenshots/records.png) |
| **Follow-up safety net** | **Consent & sharing** |
| ![Follow-ups extracted from reports](docs/screenshots/followups.png) | ![Scoped, time-limited access codes](docs/screenshots/consents.png) |

<details>
<summary>Landing page</summary>

![Landing page](docs/screenshots/landing.png)

</details>

<sub>Screenshots use a fictional demo patient.</sub>

📘 For a full walkthrough of the concepts and workflows, see the [HealthSync guide (PDF)](docs/HealthSync-Concepts-and-Workflow-Guide.pdf).

---

## ✨ Core Features & Implemented Modules

### 📄 1. Unified Medical Vault & Interactive Timeline
* **Cross-Hospital Aggregation:** Centralizes prescriptions, lab reports, radiology imaging, discharge summaries, and vaccination certificates across all healthcare facilities.
* **Chronological Health Timeline:** Month-by-month visual timeline (`TimelineView.jsx`) with live record counts, category filters, date-range selectors, and keyword search.
* **Data Integrity:** Differentiates between hospital-issued records (read-only and tamper-proof) and self-reported patient uploads.

### 💊 2. Medication Cabinet & Safety Guard
* **Active Cabinet & History Tracking:** Dedicated medication cabinet (`MedicationCabinetView.jsx`) separating currently active medications from discontinued/past prescription history.
* **Drug Interaction & Allergy Alerts:** Automatically cross-references active prescriptions to detect drug-drug interactions and patient allergies in real-time.
* **Status Controls:** One-click toggling between *Active* and *Completed/Discontinued* prescription statuses.

### ⏰ 3. Follow-up Loop Closure Safety Net *(Incidental Findings)*
* **Incidental Recommendation Tracking:** Automatically parses radiology and discharge prose for future clinical promises (*"Repeat chest CT in 6 months"*).
* **Confidence Gating State Machine:**
  * **$\ge$ 0.80 Confidence:** Automatically logged as active `open` obligation.
  * **0.45 – 0.79 Confidence:** Logged as `pending_confirm` asking the patient to confirm.
  * **< 0.45 Confidence:** Discarded to prevent false alarm fatigue.
* **Automated Escalation Scheduler:** Background cron job (`followupScheduler.js`) executing multi-tier alerts (T-30, T-7, due date, T+1, T+30 overdue).
* **Auto-Closure Engine:** Detects incoming lab or imaging records that fulfill open obligations and marks them `completed`.

### 📷 4. Multi-Format OCR & Document Digitization Pipeline
* **Format Support:** Supports PDF (vector text layers & scanned images), PNG, JPG, WebP, and HEIC files (up to 25 pages / 60 MB per scan).
* **Image Preprocessing & Rasterization:** Image despeckling, contrast enhancement, auto-rotation via `sharp`, and multi-page PDF page rasterization via `mupdf`.
* **Offline OCR Pool:** Tesseract.js worker pool using offline trained data (`@tesseract.js-data/eng`) with CPU concurrency queuing and idle worker auto-teardown.

### 🔒 5. Consent-Based Access & Audit System
* **Patient-Driven Sharing:** Grant temporary access to doctors, hospitals, or insurance adjusters via **QR code** or **OTP verification**.
* **Granular Permission Checkboxes:** Selectively toggle permission scopes (`medicalHistory`, `prescriptions`, `reports`, `allergies`, `bloodGroup`).
* **Instant Revocation & Audit Logs:** Patients can revoke provider access at any time. Immutable audit logs (`AuditLog.js`) record every access event, timestamp, and provider identity.

### 🛡️ 6. Insurance & Claims Interoperability
* **Insurer Approval:** A new insurer cannot log in until an admin approves it at `/admin/login`. Create the first admin with `npm run seed:admin` in `Backend`.
* **Policy Management:** Patients link health insurance policies directly to their vault.
* **Consent-Backed Claims:** File claims with attached medical proof and diagnostic records.
* **Claim Lifecycle Tracking:** Real-time status tracking (`Submitted` $\rightarrow$ `Under Review` $\rightarrow$ `Info Requested` $\rightarrow$ `Approved` / `Rejected`).
* **Multi-Party Live Chat:** Built-in real-time messaging thread (`ClaimDetailDrawer.jsx`) between patient, hospital billing, and insurance adjusters.

### 📢 7. Health Advisories & Real-Time Alerts
* **Regional & Public Alerts:** Targeted health advisories and WHO disease outbreak news broadcast directly to patient dashboards.
* **WebSockets:** Real-time live notifications and message badges powered by Socket.IO.

### 🔐 8. Enterprise Authentication & Security Foundation
* **Dual-Token Authentication:** JWT Access Tokens & Refresh Tokens with automatic Refresh Token Rotation and secure HTTP-only cookies.
* **Account Lockout & Rate Limiting:** Account lockout after consecutive failed login attempts, authentication rate limiters, and `bcrypt` password hashing.
* **Security Headers & Sanitation:** Protected by `Helmet`, `HPP`, MongoDB injection protection, XSS sanitization, and `express-validator`.

---

## 🛠 Tech Stack

### Backend
* **Runtime:** Node.js, Express.js (v5)
* **Database:** MongoDB, Mongoose ORM
* **Real-time:** Socket.IO
* **OCR & Image Processing:** Tesseract.js, Sharp, MuPDF, PDF-Parse
* **Security:** Helmet, Express Rate Limit, Express Validator, HPP, Express XSS Sanitizer, bcryptjs, JSONWebToken
* **Email & Utilities:** Nodemailer, Winston Logger, Compression, Cookie Parser

### Frontend
* **Framework:** React 19, Vite, React Router
* **Styling:** Tailwind CSS 4, Lucide React Icons
* **Real-time Client:** Socket.IO Client

### Testing
* **Backend:** 200+ Jest + Supertest tests across auth, OCR, follow-ups, insurance, consent and the AI pipeline

---

## 📂 Project Structure

```
HealthSync/
├── Backend/
│   ├── scripts/                # Database seeders (seedAdmin.js, seedInsurance.js)
│   ├── src/
│   │   ├── config/             # Security, upload, & report configurations
│   │   ├── constants/          # Follow-up & Record Type constants
│   │   ├── controllers/        # Express controllers (auth, record, consent, insurance, etc.)
│   │   ├── jobs/               # Background cron jobs (followupScheduler.js)
│   │   ├── middleware/         # Auth, RBAC, Rate limiters, Validation
│   │   ├── models/             # Mongoose schemas (User, MedicalRecord, Claim, FollowUp, etc.)
│   │   ├── routes/             # API routes (patient, hospital, insurance, dev, advisory)
│   │   ├── services/           # Service layer (ocr, followup, record, consent, insurance, extractors)
│   │   ├── utils/              # ApiError, ApiResponse, Logger, AsyncHandler
│   │   ├── app.js              # Express app setup & security middleware
│   │   ├── server.js           # HTTP & Socket.IO server initialization
│   │   └── socket.js           # Socket.IO connection & event handlers
│   └── tests/                  # Jest test suites (auth, ocr, followup, insurance, batchScan)
├── Frontend/
│   ├── src/
│   │   ├── components/         # UI components (TimelineView, MedicationCabinetView, ConsentsView, etc.)
│   │   ├── context/            # AuthContext
│   │   ├── lib/                # API client helpers, Socket client, Formatters
│   │   ├── pages/              # Dashboards (Patient, Hospital, Insurance, Admin, Login, Signup)
│   │   ├── App.jsx             # Main router
│   │   └── main.jsx            # Entry point
```

---

## ⚙️ Getting Started

Requirements: **Node.js 20+** and **MongoDB** (local install, Atlas, or `docker run -d -p 27017:27017 mongo:7`).

### 1. Clone the repository
```bash
git clone https://github.com/itsnjstyle27/HealthSync.git
cd HealthSync
```

### 2. Install Backend & Frontend Dependencies

```bash
# Install Backend dependencies
cd Backend
npm install

# Install Frontend dependencies
cd ../Frontend
npm install
```

### 3. Configure Environment Variables

Copy the example file and fill in the two token secrets (64+ random characters each):

```bash
cd Backend
cp .env.example .env
```

Everything else has working defaults. [`Backend/.env.example`](Backend/.env.example) documents every setting:
- **SMTP** is optional. Without it, new accounts are verified automatically in development.
- **AI summaries and embeddings** are off until you set `AI_API_KEY`. OCR and the rule-based follow-up extractor work fully offline.

The frontend calls `http://localhost:5000/api` by default. To point it elsewhere, set `VITE_API_URL` in `Frontend/.env`.

### 4. Run Development Servers

```bash
# Start Backend server (from Backend folder)
npm run dev

# Start Frontend development server (from Frontend folder)
npm run dev        # http://localhost:3000
```

### 5. Run the tests

```bash
cd Backend
npm test           # uses MONGO_URI_TEST from .env
```

---

## 🗺️ Roadmap & Status

* [x] **Authentication & Security Foundation** — Dual JWT, token rotation, account lockout, rate-limiting
* [x] **Unified Medical Record Vault** — Multi-category record storage, OCR, self-reported vs. hospital-issued records
* [x] **Interactive Health Timeline** — Chronological month-by-month history with filter facets and search
* [x] **Medication Cabinet & Safety Guard** — Active cabinet, history tracking, real-time drug interaction & allergy alerts
* [x] **Follow-up Loop Closure Safety Net** — Incidental recommendation extraction, confidence gating, auto-closure engine
* [x] **Consent-Based Access Control** — OTP & QR code access, granular permission checkboxes, instant revocation
* [x] **Doctor & Hospital Dashboard** — Linked patient lookup, QR/OTP verification, clinical record issuance
* [x] **Insurance Integration & Claims** — Policy linking, claim lifecycle management, real-time multi-party claim chat
* [x] **Health Advisories & Public Alerts** — Targeted health broadcasts, WHO disease outbreak alerts
* [x] **Real-time WebSockets** — Socket.IO notifications, status badges, and claim chat threads

---

## 👥 Contributors

- [Neerav Mishra](https://github.com/itsnjstyle27): creator and maintainer. Built authentication, the landing and sign-in flows, the patient and hospital dashboards, the admin portal, the OCR pipeline and the follow-up safety net.
- [Ayush Pratap Singh](https://github.com/AYUSH-P-SINGH): insurance and claims, the medication cabinet, the HealthSync ID system, and the AI health assistant with its RAG pipeline.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
