# HealthSync Frontend

React 19 + Vite single-page app for the patient, hospital, insurance and admin dashboards.

```bash
npm install
npm run dev     # http://localhost:3000
npm run build   # production build in dist/
```

The app talks to the backend at `http://localhost:5000/api` by default. Set `VITE_API_URL` in
`Frontend/.env` to use another address. See the [main README](../README.md) for full setup.
