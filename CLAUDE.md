# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

CliniCita: medical appointment management with no-show risk prediction (SENA training project). Docs and UI are in Spanish; identifiers, routes and DB columns are Spanish too (`citas`, `medicos`, `clave`, `rol`). `README.md` is detailed (env vars, full API tables, Docker flow) — read it rather than duplicating it here.

## Commands

```bash
npm install
npm start                 # node server/server.js, port 3000 is hardcoded (PORT is ignored)
npm run lint              # eslint: server, test_server.js, public/assets/js
npm run format:check      # prettier only covers package.json and eslint.config.mjs
npm run check:node        # node --check on server modules
npm run check:python      # py_compile on ml-service modules
npm run test:smoke        # node test_server.js: boots server, GET /api/test (needs MySQL up)
npm test                  # check:node + check:python + test:smoke
npm run check             # lint + format:check + test + docker build
docker compose up -d --build
```

- There is no unit-test framework; "tests" are syntax checks plus the smoke test. No single-test command exists.
- `package.json` scripts use `\` path separators (Windows); on Linux/macOS run `node server/server.js` directly.
- DB: `mysql -u root -p < database/bd.sql` (it runs `DROP DATABASE IF EXISTS clinicitabd`). Docker only loads `bd.sql` the first time the `mysql_data` volume is created.
- ml-service (from `ml-service/`): `python scripts/generate_training_data.py 300`, `python train.py`, `uvicorn app.main:app --port 8000`. It returns 503 on `/riesgo/*` until a model is trained.

## Architecture

Three cooperating services (Docker Compose also adds mysql and mlflow):

- **backend** (`server/`, Node 20, Express 5, CommonJS): serves the REST API under `/api` and the static frontend from `public/`.
- **ml-service** (`ml-service/`, FastAPI + XGBoost + Optuna): per-patient no-show risk. The backend reaches it through `server/services/ml-client.js`. If it is down, the backend degrades gracefully (reminders assume risk "Bajo").
- **frontend** (`public/`): plain HTML + Bootstrap 5 + vanilla JS, no build step. `public/roles/{admin,medico,paciente,recepcionista}/` hold per-role pages; `assets/js/` has `app.js` (patient/shared), `admin.js`, `medico.js`, `panel-comun.js`. A separate `client/` directory also exists at the repo root.

### Backend layout

- `server/server.js` (~2500 lines) is a monolith: Express setup, token auth, most route handlers, startup. Note the two similarly named folders: `servicios/` (whatsapp.js, sms.js, espera.js) and `services/` (ml-client.js only). Smaller route modules are in `rutas/` (admin, horarios, migraciones, utilidades).
- **Auth**: custom HMAC-signed Bearer tokens (8 h) and scrypt password hashes, not JWT/bcrypt. Roles: paciente, médico, recepcionista, administrador, enforced per route. `TOKEN_SECRET` is mandatory when `NODE_ENV=production`.
- **Startup is self-migrating**: `initializeAuth()` and `rutas/migraciones.js` idempotently create or alter tables and columns (e.g. `especialidades`) and seed the demo users. Schema changes therefore go in two places: `database/bd.sql` for fresh installs and the idempotent migration code for existing DBs (`database/migraciones/` holds manual SQL).
- **Business rules in the DB**: triggers (`trg_validar_horario_cita`, `trg_bloquear_cita_sobre_oferta`, `trg_crear_recordatorio`, ...) and stored procedures (`RegistrarCita`, `GenerarSlotsDisponibles`, ...) enforce appointment validity. Check `bd.sql` before assuming validation lives only in JS.
- **Scheduled jobs** (node-cron, every minute): send reminders for appointments within 24 h via WhatsApp, plus an SMS if risk is Alto/Crítico; and expire waitlist offers and reassign freed slots (`servicios/espera.js`).
- **WhatsApp** (`servicios/whatsapp.js`, whatsapp-web.js over Puppeteer/Chromium) only starts with `ENABLE_WHATSAPP=true`. The chatbot needs `ENABLE_WHATSAPP_CHATBOT` plus `OMNIROUTE_API_KEY` or, alternatively, `GEMINI_API_KEY` (both are OpenAI-compatible endpoints; `AI_PROVIDER=omniroute|gemini` forces one, otherwise OmniRoute wins when its key is set; see `resolverProveedorIA` in `whatsapp.js`). Session state is in the `whatsapp_sesiones` table; the local auth session is in `.wwebjs_auth/`.
- Dates are interpreted with `CLINIC_UTC_OFFSET` (default `-05:00`) and `CLINIC_TIMEZONE`. `DEVELOPER_MODE` (non-production only) bypasses schedule and sede validation.

## Knowledge graph (graphify)

A graph of the code and docs lives in `graphify-out/` (git-ignored, regenerable): `graph.json`, `graph.html`, `GRAPH_REPORT.md` (god nodes, surprising connections, communities). Build it once with `/graphify .`.

- When `graphify-out/graph.json` exists and the question is structural ("what calls X", "how does Y work", "what connects A and B"), answer with `/graphify query "<question>"`, `/graphify path "A" "B"` or `/graphify explain "X"` before grepping. Use grep/Read for literal strings and config values.
- After code or doc changes, run `/graphify . --update` (code-only changes: `graphify update .`, no LLM). Use `/graphify . --force` after big deletions, since the graph refuses to shrink silently.
- `.graphifyignore` excludes vendored Bootstrap, `.agents/` and `.claude/`. Keep it that way when adding dependencies.

## Gotchas

- `.env` overrides system env vars outside production. Docker uses `.env.docker.example` as the template, and `DB_PASSWORD` there equals `MYSQL_ROOT_PASSWORD`.
- `swagger-*` and `playwright` are listed in `package.json` but unused.
- Don't commit `.env`, `.wwebjs_auth/`, `private-models/`, `backups/` or `*.log`. The last two are not in `.gitignore`.
- `ml-service/docker-compose.yml` is a separate stack that conflicts on ports 3307 and 5000 with the root compose; don't run both.
