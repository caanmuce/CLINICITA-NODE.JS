# CliniCita

Sistema web para la gestión de citas médicas y la reducción del ausentismo (no-show). Proyecto formativo del **SENA**.

Está formado por tres servicios que se ejecutan juntos con Docker Compose o por separado en local:

| Servicio | Tecnología | Puerto | Rol |
| --- | --- | --- | --- |
| `backend` | Node.js 20, Express 5 | 3000 | API REST, frontend estático (`public/`), WhatsApp, SMS y tareas programadas |
| `ml-service` | Python 3.11, FastAPI, XGBoost, Optuna | 8000 (contenedor) | Calcula el riesgo de inasistencia por paciente |
| `mysql` | MySQL 8 / MariaDB 10.4+ | 3306 (host 3307 en Docker) | Persistencia (`clinicitabd`) |
| `mlflow` | MLflow 2.12.1 | 5000 | Registro de experimentos del entrenamiento (solo Docker) |

## Arquitectura

```mermaid
flowchart LR
    subgraph Navegador
        UI["public/ (HTML + Bootstrap 5)\napp.js · admin.js · medico.js · panel-comun.js"]
    end

    subgraph Backend["backend: Node.js / Express (3000)"]
        API["server/server.js\nAPI /api/* + estáticos"]
        ADM["rutas/admin.js\n/api/admin/*"]
        ESP["servicios/espera.js\nofertas de lista de espera"]
        WA["servicios/whatsapp.js\nrecordatorios + chatbot"]
        SMS["servicios/sms.js"]
        MLC["services/ml-client.js"]
    end

    DB[("MySQL clinicitabd")]
    ML["ml-service: FastAPI (8000)\nXGBoost"]
    MLF["MLflow (5000)"]
    WEB["WhatsApp Web\n(Chromium / Puppeteer)"]
    OMNI["OmniRoute (opcional)\nAPI compatible OpenAI"]
    GW["SMS: mock / Android Gateway / Twilio"]
    PAC(["Paciente"])

    UI -- "fetch /api (Bearer)" --> API
    API --> ADM
    API --> ESP
    API --> MLC --> ML
    API -- mysql2 --> DB
    WA --> DB
    ESP --> DB
    ML --> DB
    ML --> MLF
    API -- "iniciarWhatsApp()" --> WA
    WA <--> WEB <--> PAC
    WA -.-> OMNI
    WA --> MLC
    WA --> SMS --> GW
```

### Flujo de recordatorios con riesgo de no-show

```mermaid
sequenceDiagram
    participant C as node-cron (cada minuto)
    participant DB as MySQL
    participant ML as ml-service
    participant W as WhatsApp
    participant S as SMS
    C->>DB: Citas Pendiente/Confirmada en las próximas 24 h con recordatorio_enviado = 0
    C->>ML: GET /riesgo/{paciente_id}
    ML-->>C: nivel_riesgo (si falla, se asume "Bajo")
    C->>W: Recordatorio (siempre)
    alt riesgo Alto o Crítico
        C->>S: SMS adicional
    end
    C->>DB: recordatorio_enviado = 1, recordatorios = Enviado / Fallido
```

## Estructura del repositorio

```text
.
├── Dockerfile                    # Imagen del backend (node:20-bookworm-slim + librerías de Chromium)
├── docker-compose.yml            # mysql, mlflow, ml-service, backend
├── .env.example                  # Variables para ejecución local
├── .env.docker.example           # Variables para Docker Compose
├── package.json                  # Scripts y dependencias Node
├── eslint.config.mjs
├── test_server.js                # Prueba de humo: arranca el servidor y consulta /api/test
├── database/
│   ├── bd.sql                    # Esquema completo, triggers, procedimientos y datos de ejemplo
│   └── migraciones/              # SQL manual (lista_espera_ofertas)
├── server/
│   ├── server.js                 # Express, autenticación, rutas y arranque
│   ├── conexion.js               # Pool MySQL (lee DB_*)
│   ├── rutas/                    # admin.js, horarios.js, migraciones.js, utilidades.js
│   ├── servicios/                # whatsapp.js, sms.js, espera.js
│   └── services/ml-client.js     # Cliente HTTP del ml-service
├── public/
│   ├── index.html, test-panel.html
│   ├── pages/                    # login, registro, recuperar, ayuda, contacto, legales
│   ├── roles/                    # admin/, medico/, paciente/, recepcionista/
│   └── assets/{css,js}/
└── ml-service/
    ├── Dockerfile, requirements.txt, .env.example
    ├── docker-compose.yml        # Stack ML independiente (ver más abajo)
    ├── train.py                  # Entrenamiento por línea de comandos
    ├── scripts/generate_training_data.py
    └── app/                      # main.py, config.py, database.py, schemas.py, features/, model/
```

## Requisitos

- **Con Docker:** Docker Desktop / Engine con Compose v2.
- **Sin Docker:** Node.js 20+, MySQL 8 o MariaDB 10.4+ (p. ej. XAMPP), Python 3.11 (solo para el ml-service) y Chrome/Chromium si activas WhatsApp.

## Ejecución con Docker (recomendada)

```bash
git clone <URL_DEL_REPOSITORIO>
cd "CLINICITA NODE.JS"
cp .env.docker.example .env      # en PowerShell: Copy-Item .env.docker.example .env
# Edita .env: cambia TOKEN_SECRET y MYSQL_ROOT_PASSWORD
docker compose up -d --build
```

Servicios expuestos en el host:

| URL | Servicio |
| --- | --- |
| <http://localhost:3000> | Aplicación web y API |
| <http://localhost:8000/health> | ml-service |
| <http://localhost:5000> | MLflow |
| `localhost:3307` | MySQL |

Notas:

- MySQL ejecuta `database/bd.sql` **solo la primera vez** que se crea el volumen `mysql_data`. Para reiniciar la base: `docker compose down -v` (borra todos los datos).
- El backend espera a que MySQL esté sano y, al arrancar, aplica migraciones idempotentes y crea los usuarios demo.
- La sesión de WhatsApp persiste en el volumen `whatsapp_auth`. Con `ENABLE_WHATSAPP=true`, el QR se muestra en `docker compose logs -f backend`.
- Docker usa `DB_PASSWORD = MYSQL_ROOT_PASSWORD`; no existe una variable `DB_PASSWORD` en `.env.docker.example`.

### Entrenar el modelo de riesgo (primera vez)

El `ml-service` arranca sin modelo y responde `503` en `/riesgo/*` hasta que se entrene uno. Los modelos (`.pkl`) se guardan en `./private-models/` y al iniciar se carga el más reciente.

```bash
# Genera pacientes y citas sintéticas (por defecto 300).
# Borra antes pacientes/citas con paciente_id > 8.
docker compose exec ml-service python scripts/generate_training_data.py 300

# Entrena (100 pruebas de Optuna, registra en MLflow)
docker compose exec ml-service python train.py
```

También puede dispararse con `POST http://localhost:8000/train` (cuerpo `{"n_trials": N}`).

### Operaciones habituales

```bash
docker compose ps
docker compose logs -f backend
docker compose restart backend
docker compose down            # detiene, conserva datos
docker compose down -v         # detiene y borra volúmenes
```

## Ejecución local (sin Docker)

1. Instala dependencias:

   ```bash
   npm install
   ```

2. Crea la base de datos e importa el esquema:

   ```bash
   mysql -u root -p < database/bd.sql
   ```

   > ⚠️ `bd.sql` ejecuta `DROP DATABASE IF EXISTS clinicitabd;`. Borra cualquier dato previo de esa base.

3. Crea el `.env`:

   ```bash
   cp .env.example .env             # en PowerShell: Copy-Item .env.example .env
   ```

   Añade además las credenciales de MySQL si no son las de por defecto (`localhost:3306`, usuario `root`, sin contraseña):

   ```env
   DB_HOST=localhost
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=
   DB_NAME=clinicitabd
   ```

4. Inicia el servidor:

   ```bash
   npm start
   ```

   Es equivalente a `node server/server.js`. Los scripts de `package.json` usan rutas con `\`; en Linux/macOS usa `node server/server.js` directamente. Abre <http://localhost:3000>. El puerto está fijo en `3000`; la variable `PORT` no se lee.

5. (Opcional) ml-service en local:

   ```bash
   cd ml-service
   python -m venv .venv
   # Windows: .venv\Scripts\activate     Linux/macOS: source .venv/bin/activate
   pip install -r requirements.txt
   cp .env.example .env
   ```

   Edita `ml-service/.env` con `DB_HOST=localhost`, el usuario y la contraseña de tu MySQL, y `MLFLOW_TRACKING_URI` apuntando a un MLflow accesible. Define `MODEL_DIR` en una carpeta local (por defecto `/models`). Luego, desde `ml-service/`:

   ```bash
   python scripts/generate_training_data.py 300
   python train.py
   uvicorn app.main:app --host 0.0.0.0 --port 8000
   ```

   Apunta el backend a él con `ML_SERVICE_URL=http://localhost:8000`. Si el ml-service no está disponible, el backend sigue funcionando: los recordatorios usan nivel de riesgo `Bajo` y `/api/pacientes/*/riesgo` devuelve error.

   `ml-service/docker-compose.yml` levanta un stack ML aislado (ml-service en el puerto 8001, MLflow y su propio MySQL en 3307) y requiere `MYSQL_ROOT_PASSWORD` en el entorno. Es independiente del compose de la raíz; no los ejecutes a la vez por los puertos 3307 y 5000.

## Variables de entorno

### Backend (`.env` en la raíz, cargado con `dotenv`)

Fuera de producción el `.env` sobrescribe variables del sistema (`override: NODE_ENV !== "production"`).

| Variable | Defecto | Propósito |
| --- | --- | --- |
| `NODE_ENV` | — | Con `production`: límite de login más estricto (5 intentos/15 min) y arranque con error si `TOKEN_SECRET` falta o es el valor por defecto. |
| `TOKEN_SECRET` | valor de desarrollo | Clave HMAC de los tokens de sesión (8 h). **Obligatoria en producción.** |
| `DB_HOST` / `DB_PORT` | `localhost` / `3306` | Servidor MySQL. |
| `DB_USER` / `DB_PASSWORD` | `root` / vacío | Credenciales MySQL. |
| `DB_NAME` | `clinicitabd` | Base de datos. |
| `CORS_ORIGIN` | `http://localhost:3000` | Origen permitido por CORS. |
| `AUTH_RATE_LIMIT_MAX` | 50 (5 en producción) | Máximo de intentos por IP cada 15 min en login, registro, recuperar, reset y cambio de clave. |
| `API_RATE_LIMIT_MAX` | `1000` | Peticiones por IP cada 15 min en `/api`. |
| `DEVELOPER_MODE` | `false` | Solo fuera de producción. Permite agendar a cualquier hora y omite validar sede. No usar en producción. |
| `CLINIC_TIMEZONE` | `America/Bogota` | Zona horaria para mostrar fechas. |
| `CLINIC_UTC_OFFSET` | `-05:00` | Desfase para interpretar fechas y horas de citas. |
| `LISTA_ESPERA_TTL_MINUTOS` | `30` (mínimo 5) | Tiempo para aceptar una oferta de cupo de la lista de espera. |
| `ML_SERVICE_URL` | `http://localhost:8000` | URL del ml-service. |
| `ENABLE_WHATSAPP` | desactivado | `true` inicia WhatsApp (QR, recordatorios, chatbot). |
| `ENABLE_WHATSAPP_CHATBOT` | desactivado | `true` habilita la clasificación y respuestas con IA (requiere `OMNIROUTE_API_KEY` o `GEMINI_API_KEY`). |
| `WHATSAPP_ONLY_REMINDER_RECIPIENTS` | `true` | Con `true` (por defecto y lo más seguro) el bot solo atiende a pacientes registrados (por teléfono o `@lid` vinculado) con una cita activa, solicitud de lista de espera u oferta pendiente; a cualquier otro remitente lo ignora sin enviarle nada. Con `false` responde a todo paciente registrado y avisa a los no registrados. En Docker se pasa desde `docker-compose.yml`. |
| `WHATSAPP_INIT_RETRIES` | `3` | Reintentos de inicialización de WhatsApp. |
| `WHATSAPP_INIT_TIMEOUT_SECONDS` | `45` (mínimo 30) | Tiempo máximo por intento de inicialización. |
| `WHATSAPP_COUNTRY_CODE` | `57` | Prefijo de país para normalizar teléfonos. |
| `WHATSAPP_CONVERSATION_TTL_MS` | `14400000` | Duración del contexto de una conversación. |
| `WHATSAPP_UNREGISTERED_COOLDOWN_MS` | `86400000` | Espera antes de volver a responder a un número no registrado. |
| `PUPPETEER_EXECUTABLE_PATH` | Chromium de Puppeteer | Ruta a Chrome/Chromium. |
| `OMNIROUTE_API_KEY` | vacío | Clave de OmniRoute. Sin ella el clasificador con IA queda deshabilitado. |
| `OMNIROUTE_BASE_URL` | `http://localhost:20128/v1` | Endpoint compatible con OpenAI de OmniRoute. |
| `OMNIROUTE_MODEL` | `combo-1` | Modelo a utilizar. |
| `AI_PROVIDER` | vacío | `omniroute` o `gemini` fuerza el proveedor de IA del chatbot. Vacío: OmniRoute si hay `OMNIROUTE_API_KEY`; si no, Gemini si hay `GEMINI_API_KEY`. |
| `GEMINI_API_KEY` | vacío | API key de Gemini (alternativa a OmniRoute, usa su endpoint compatible con OpenAI). |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Modelo de Gemini. |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | Endpoint compatible con OpenAI de Gemini. |
| `SMS_PROVIDER` | `mock` | `mock`, `android_gateway` o `twilio`. |
| `SMS_GATEWAY_URL` / `SMS_GATEWAY_USER` / `SMS_GATEWAY_PASSWORD` | `http://192.168.1.100:8080` / `sms` / vacío | Android SMS Gateway. |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM_NUMBER` | vacío | Credenciales de Twilio. |
| `DEBUG` | `false` | Logs detallados de WhatsApp. |

### Docker Compose (`.env` en la raíz)

Compose usa estas variables para construir el entorno del backend. Las más relevantes:

| Variable | Defecto | Propósito |
| --- | --- | --- |
| `MYSQL_ROOT_PASSWORD` | `clinicita123` | Contraseña root de MySQL; también la usan backend y ml-service. **Cámbiala.** |
| `DB_NAME` / `DB_USER` | `clinicitabd` / `root` | Base de datos y usuario. |
| `TOKEN_SECRET` | valor de desarrollo | Con `NODE_ENV=production` el backend no arranca sin una clave propia. |
| `NODE_ENV`, `CORS_ORIGIN`, `ENABLE_WHATSAPP`, `ENABLE_WHATSAPP_CHATBOT`, `DEVELOPER_MODE`, `CLINIC_*`, `OMNIROUTE_*`, `GEMINI_*`, `AI_PROVIDER`, `SMS_*`, `TWILIO_*`, `AUTH_RATE_LIMIT_MAX` | ver tabla anterior | Se reenvían al backend. |
| `BACKEND_HOST_PORT`, `ML_HOST_PORT`, `MLFLOW_HOST_PORT`, `MYSQL_HOST_PORT` | `3000`, `8000`, `5000`, `3307` | Puertos publicados en el host. |

### ml-service (`ml-service/.env`)

| Variable | Defecto | Propósito |
| --- | --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | `mysql`, `3306`, `root`, vacío, `clinicitabd` | Conexión a MySQL. |
| `MLFLOW_TRACKING_URI` | `http://mlflow:5000` | Servidor MLflow. |
| `API_HOST` / `API_PORT` | `0.0.0.0` / `8000` | Definidos en la configuración; el contenedor siempre lanza uvicorn en el puerto 8000. |
| `MODEL_DIR` | `/models` | Carpeta de modelos `.pkl`. |

## Scripts disponibles

| Comando | Descripción |
| --- | --- |
| `npm start` | Inicia el backend (`server/server.js`). |
| `npm run lint` | ESLint sobre `server`, `test_server.js` y `public/assets/js`. |
| `npm run format` / `npm run format:check` | Prettier sobre `package.json` y `eslint.config.mjs`. |
| `npm run check:node` | `node --check` de los módulos del servidor. |
| `npm run check:python` | `py_compile` de los módulos del ml-service (requiere `python`). |
| `npm run test:smoke` | Arranca el servidor y consulta `GET /api/test` (requiere MySQL disponible). |
| `npm test` | `check:node` + `check:python` + `test:smoke`. |
| `npm run build` | `docker compose config` y `docker compose build`. |
| `npm run check` | `lint` + `format:check` + `test` + `build`. |

## Credenciales de demostración

El backend crea estos usuarios al arrancar si no existen:

| Rol | Correo | Contraseña |
| --- | --- | --- |
| Paciente | `paciente@clinicita.com` | `paciente123` |
| Médico | `medico@clinicita.com` | `medico123` |
| Recepcionista | `recepcion@clinicita.com` | `recepcion123` |
| Administrador | `admin@clinicita.com` | `admin123` |

Solo para desarrollo: elimínalas o cámbialas antes de cualquier uso real.

## API del backend

Respuestas en JSON y `Cache-Control: no-store` en `/api`. Las rutas protegidas requieren `Authorization: Bearer <token>` (obtenido en el login; vigencia 8 h). Sin token válido responden `401`; con un rol no permitido, `403`. Abreviaturas de rol: **P** paciente, **M** médico, **R** recepcionista, **A** administrador.

### Autenticación y perfil

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | público | `{correo, clave, rol}` → `{token, usuario}` |
| `POST` | `/api/auth/registro` | público | Registro de paciente |
| `POST` | `/api/auth/recuperar` | público | Solicita recuperación de clave |
| `POST` | `/api/auth/reset` | público | Restablece la clave con el token recibido |
| `GET` | `/api/auth/me` | autenticado | Usuario del token |
| `PUT` | `/api/auth/cambiar-clave` | autenticado | Cambia la clave propia |
| `GET` / `PUT` | `/api/usuarios/me` | autenticado | Consulta / actualiza el perfil propio |

### Catálogo y disponibilidad

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `GET` | `/api/especialidades` | P, R, A | Especialidades |
| `GET` | `/api/medicos` | P, R, A | Médicos (filtro `especialidad`) |
| `GET` | `/api/horarios` | P, R, A | Horarios libres de un médico y fecha |
| `GET` | `/api/sedes` | todos | Sedes |

### Citas

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `POST` | `/api/citas` | P | Agenda una cita; responde `tipo_cobro` y `valor_a_pagar` |
| `GET` | `/api/citas` | P | Citas del paciente |
| `DELETE` | `/api/citas/:id` | P | Cancela una cita propia |
| `PUT` | `/api/citas/:id/reprogramar` | P | Reprograma; responde `tipo_cobro` y `valor_a_pagar` |
| `PUT` | `/api/citas/:id/confirmar` | P | Confirma desde el portal |
| `GET` | `/api/citas/:estado/count` | P | Conteo por estado |
| `GET` | `/api/citas/medico` | M | Agenda del médico |
| `PUT` | `/api/citas/:id/estado` | M, R, A | Cambia el estado |
| `GET` / `POST` | `/api/citas/admin` | R, A | Lista / crea citas (el `POST` responde `tipo_cobro` y `valor_a_pagar`) |
| `PUT` | `/api/citas/admin/:id` | R, A | Edita una cita |
| `GET` | `/api/pacientes` | R, A | Busca pacientes |

### Lista de espera y ofertas

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `GET` / `POST` | `/api/lista-espera/me` | P | Mis inscripciones / inscribirme |
| `DELETE` | `/api/lista-espera/me/:id` | P | Salir de la lista |
| `GET` | `/api/lista-espera/me/count`, `/api/lista-espera/:estado/count` | P | Conteos |
| `POST` | `/api/lista-espera/ofertas/:id/responder` | P | Acepta o rechaza un cupo ofrecido |
| `GET` / `POST` | `/api/lista-espera` | R, A | Lista / inscribe |
| `PUT` / `DELETE` | `/api/lista-espera/:id` | R, A | Edita / elimina |
| `GET` | `/api/lista-espera/ofertas` | R, A | Ofertas vigentes |
| `POST` | `/api/lista-espera/ofertas/:id/cancelar` | R, A | Cancela una oferta |

### Administración

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `GET` `POST` `PUT` `DELETE` | `/api/usuarios`, `/api/usuarios/:id` | A | CRUD de usuarios |
| `POST` `PUT` `DELETE` | `/api/sedes`, `/api/sedes/:id` | A | Gestión de sedes |
| `GET` | `/api/horarios/admin` | A, R, M | Horarios de atención |
| `POST` `PUT` `DELETE` | `/api/horarios/admin`, `/api/horarios/admin/:id` | A | Gestión de horarios |
| `GET` `POST` `PUT` `DELETE` | `/api/admin/especialidades`, `/api/admin/especialidades/:id` | A | CRUD de especialidades |
| `GET` | `/api/institucion/config` | autenticado | Configuración de la institución (tipo y reglas) |
| `PUT` | `/api/institucion/config` | A | Guarda la configuración. Fase 1: solo acepta `tipo` `privada` y las banderas de reglas (`requiere_*`, `cobra_copago`, `usa_red_prestadores`) en `false`; el resto responde `400` ("Esta opción estará disponible en fases siguientes"). `nombre`, `nit` y `pago_directo` sí se pueden cambiar |
| `GET` | `/api/reportes/resumen` | A | Indicadores del panel |
| `GET` | `/api/reportes/ausentismo`, `/api/admin/reportes/ausentismo` | A | Reporte de ausentismo |
| `GET` | `/api/recordatorios` | R, A | Recordatorios y su estado |
| `POST` | `/api/recordatorios/:cita_id/reenviar` | R, A | Marca un recordatorio para reenvío |

### Riesgo de no-show

| Método | Ruta | Roles | Descripción |
| --- | --- | --- | --- |
| `GET` | `/api/pacientes/me/riesgo` | P | Riesgo propio |
| `GET` | `/api/pacientes/:id/riesgo` | A, R, M | Riesgo de un paciente |
| `POST` | `/api/pacientes/riesgo/batch` | A, R | Riesgo de varios (`paciente_ids`) |
| `POST` | `/api/pacientes/riesgo/recalcular-todos` | A | Recalcula y guarda todos los scores |
| `GET` | `/api/test` | público | Comprobación de vida (usada por `test_server.js`) |

### ml-service (FastAPI)

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/health` | Estado y versión del modelo cargado |
| `GET` | `/riesgo/{paciente_id}` | Riesgo de un paciente (`503` sin modelo, `404` sin historial) |
| `POST` | `/riesgo/batch` | Hasta 100 pacientes por petición |
| `POST` | `/train` | Reentrena en segundo plano (`n_trials`) y recarga el modelo |
| `POST` | `/recalcular-todos` | Recalcula en segundo plano el riesgo de todos los pacientes |

Ejemplo:

```bash
curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"correo":"paciente@clinicita.com","clave":"paciente123","rol":"paciente"}'
```

Usa el `token` devuelto en `-H "Authorization: Bearer <token>"` para llamar, por ejemplo, a `GET /api/citas`.

## WhatsApp, SMS y tareas programadas

- Con `ENABLE_WHATSAPP=true` se inicializa `whatsapp-web.js` (sesión local en `server/.wwebjs_auth`) y se muestra un QR en consola. Si Chromium no se detecta, define `PUPPETEER_EXECUTABLE_PATH`.
- Cada minuto se envían los recordatorios de citas a ≤ 24 h. Si el riesgo es **Alto** o **Crítico**, se envía además un SMS (`SMS_PROVIDER`).
- Cada minuto se expiran las ofertas vencidas de la lista de espera y se reasignan los cupos liberados (`servicios/espera.js`).
- El chatbot gestiona confirmación, cancelación y síntomas de preconsulta; las sesiones de conversación se guardan en la tabla `whatsapp_sesiones`.

## Modelo de datos

Base `clinicitabd` (utf8mb4, InnoDB), definida en `database/bd.sql`:

| Tabla | Contenido |
| --- | --- |
| `usuarios` | Cuentas, `clave_hash` (scrypt), rol, vínculo con paciente o médico |
| `pacientes`, `medicos` | Datos de pacientes y profesionales |
| `instituciones` | Tipo de institución (`privada`, `ips`, `publica`, `eps`) y banderas de reglas al agendar; hoy solo se usa el perfil `privada` |
| `sedes`, `horarios` | Sedes (cada una con su `institucion_id`) y franjas de atención por médico, con `duracion_slot` |
| `citas` | Cita con paciente, médico, sede, estado y motivo |
| `lista_espera`, `lista_espera_ofertas` | Espera por especialidad y ofertas de cupo con vencimiento |
| `recordatorios`, `fichas_preconsulta` | Notificaciones enviadas y síntomas reportados |
| `tokens_recuperacion` | Tokens de recuperación de clave |
| `whatsapp_sesiones` | Estado de conversaciones del chatbot |
| `paciente_riesgo_no_show` | Último score de riesgo por paciente |
| `especialidades` | Catálogo creado por la migración automática al arrancar |

Triggers: `trg_crear_recordatorio`, `trg_validar_horario_cita`, `trg_bloquear_cita_sobre_oferta`, `trg_bloquear_actualizacion_cita_sobre_oferta`. Procedimientos: `RegistrarCita`, `ConsultarCitasPaciente`, `ObtenerHorariosDisponibles`, `GenerarSlotsDisponibles`. Al iniciar, `initializeAuth()` y `rutas/migraciones.js` completan de forma idempotente tablas, columnas y vínculos que falten.

## Notas conocidas

- El puerto `3000` está fijo en `server/server.js`.
- `/api/test`, `test-panel.html` y el registro `DEBUG:` por consola en cada petición son utilidades de desarrollo; el servidor también escribe `server/debug.log` y `server/startup.log` (ignorados por git).
- Las dependencias `swagger-jsdoc`, `swagger-ui-express` y `playwright` figuran en `package.json`, pero ningún archivo del proyecto las utiliza.
- No se versionan `.env`, `.wwebjs_auth/`, `.wwebjs_cache/` ni los modelos entrenados; `private-models/` y `backups/` no están en `.gitignore`, así que no los agregues por accidente.

## Contexto académico

Proyecto del **Servicio Nacional de Aprendizaje (SENA)** para aplicar desarrollo web, bases de datos, APIs, autenticación, automatización y aprendizaje automático al problema del ausentismo en citas médicas.

## Licencia

Proyecto de carácter académico.
