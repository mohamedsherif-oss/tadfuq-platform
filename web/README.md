# Tadfuq web apps (English / العربية)

Two apps from one code base (React, Vite, TypeScript):

| App | Port | Keycloak realm / client | Who |
| --- | --- | --- | --- |
| `portal` | 5173 | `tadfuq-customers` / `tadfuq-portal` | SME Portal, Buyer Portal, Partner Bank Portal (one sign-in; a switcher when a person belongs to several) |
| `backoffice` | 5174 | `tadfuq-staff` / `tadfuq-backoffice` | Approvals (maker-checker), applications, payouts, collections, funding, accounting, compliance, digital record |

```bash
npm install
npm run dev:portal        # http://localhost:5173 (API on :3000 with AUTH_MODE=dev → pick a demo persona)
npm run dev:backoffice    # http://localhost:5174
npm test                  # translations, RTL, API client, portal and back-office flows
npm run build             # dist/portal and dist/backoffice
```

- The API is called on the same origin under `/api` (Vite proxies it; in production the gateway does), so tokens never sit in URLs and no CORS is needed.
- `VITE_AUTH_MODE=keycloak` uses real sign-in (PKCE, tokens in memory). Without it the apps show demo personas from `GET /api/dev/personas`, which the API offers only with `AUTH_MODE=dev` outside production. In demo mode the "Show code" button reads the mock e-signature code.
- Every screen string is in `src/shared/locales/en.ts` and `ar.ts`; the Arabic file is typed so a missing or extra key fails the build, and a test checks every key used on a screen exists. Layout uses CSS logical properties only, so Arabic is right-to-left everywhere.
- Each page and button shows only for roles with the permission (from `/me`); the API checks again on every call.
