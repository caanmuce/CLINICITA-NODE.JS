"use strict";
/**
 * Utilidades compartidas por las pruebas de integración (node:test).
 *
 * Estas pruebas hablan con un servidor YA en marcha (BASE_URL, por defecto http://127.0.0.1:3000) y con su
 * misma base de datos (variables DB_* del .env). Si el servidor no responde, las pruebas se omiten con un
 * aviso en vez de fallar. Todo lo que crean lleva la marca "[TEST_QA]" y se borra al terminar.
 *
 * Instancia aislada recomendada (no toca tu servidor con WhatsApp):
 *   BASE_URL=http://127.0.0.1:3001 npm run test:api
 */
const path = require("node:path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const mysql = require("mysql2/promise");

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const MARCA_QA = "[TEST_QA]";
const ZONA_CLINICA = process.env.CLINIC_TIMEZONE || "America/Bogota";

const CREDENCIALES = {
    administrador: ["admin@clinicita.com", "admin123"],
    recepcionista: ["recepcion@clinicita.com", "recepcion123"],
    paciente: ["paciente@clinicita.com", "paciente123"]
};

async function servidorDisponible() {
    try {
        const respuesta = await fetch(`${BASE_URL}/api/test`, { signal: AbortSignal.timeout(4000) });
        return respuesta.ok;
    } catch {
        return false;
    }
}

async function llamar(metodo, ruta, { token, body } = {}) {
    const respuesta = await fetch(`${BASE_URL}${ruta}`, {
        method: metodo,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
    });
    let json = null;
    try { json = await respuesta.json(); } catch { /* respuesta sin JSON */ }
    return { status: respuesta.status, json };
}

const tokens = new Map();
async function iniciarSesion(rol) {
    if (tokens.has(rol)) return tokens.get(rol);
    const [correo, clave] = CREDENCIALES[rol];
    const { status, json } = await llamar("POST", "/api/auth/login", { body: { correo, clave, rol } });
    if (status !== 200) throw new Error(`No se pudo iniciar sesión como ${rol} (HTTP ${status}); ¿están creados los usuarios demo?`);
    tokens.set(rol, json.token);
    return json.token;
}

function abrirBD() {
    return mysql.createConnection({
        host: process.env.DB_HOST || "127.0.0.1",
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || "root",
        password: process.env.DB_PASSWORD || "",
        database: process.env.DB_NAME || "clinicitabd"
    });
}

// ---------- fechas (zona de la clínica, igual que el servidor) ----------
function hoyBogota() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: ZONA_CLINICA, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function sumarDias(fecha, dias) {
    const d = new Date(`${fecha}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
}
const diaSemana = (fecha) => new Date(`${fecha}T00:00:00Z`).getUTCDay();
const aMinutos = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const aHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** Primera franja activa del médico ese día (o null). Devuelve los primeros slots de esa franja. */
async function franjaDelDia(db, medicoId, fecha) {
    const [filas] = await db.query(
        `SELECT sede_id, TIME_FORMAT(hora_inicio, '%H:%i') AS inicio, TIME_FORMAT(hora_fin, '%H:%i') AS fin, duracion_slot
         FROM horarios WHERE medico_id = ? AND activo = 1 AND dia_semana = ? ORDER BY hora_inicio LIMIT 1`,
        [medicoId, diaSemana(fecha)]
    );
    if (!filas.length) return null;
    const f = filas[0];
    const slots = [];
    for (let m = aMinutos(f.inicio); m + f.duracion_slot <= aMinutos(f.fin) && slots.length < 4; m += f.duracion_slot) slots.push(aHHMM(m));
    return { sede_id: f.sede_id, slots };
}

/** Busca, desde `desde` y en la dirección `paso` (+1/-1), el primer día con franja del médico. */
async function buscarDiaConFranja(db, medicoId, desde, paso, maximo = 14) {
    for (let i = 0; i < maximo; i += 1) {
        const fecha = sumarDias(desde, paso * i);
        const franja = await franjaDelDia(db, medicoId, fecha);
        if (franja && franja.slots.length >= 3) return { fecha, ...franja };
    }
    throw new Error(`El médico ${medicoId} no tiene franjas activas en ${maximo} días desde ${desde}`);
}

/** Primer día futuro en que el médico NO atiende (p. ej. domingo), o null. */
async function buscarDiaSinFranja(db, medicoId, desde, maximo = 14) {
    for (let i = 0; i < maximo; i += 1) {
        const fecha = sumarDias(desde, i);
        if (!(await franjaDelDia(db, medicoId, fecha))) return fecha;
    }
    return null;
}

// ---------- fixtures [TEST_QA] ----------
async function crearPacienteQA(db, sufijo) {
    const marca = `${Date.now().toString().slice(-7)}${sufijo}`;
    const [r] = await db.query(
        "INSERT INTO pacientes (nombre_completo, documento_id, telefono_whatsapp, correo_electronico, acepta_politica_datos) VALUES (?, ?, ?, ?, 1)",
        [`${MARCA_QA} Paciente ${sufijo}`, `QA${marca}`, "0000000000", `qa${marca}@test-qa.invalid`]
    );
    return r.insertId;
}

async function crearCitaQA(db, { pacienteId, medicoId, sedeId, fecha, hora, estado = "Pendiente" }) {
    const [r] = await db.query(
        "INSERT INTO citas (paciente_id, medico_id, sede_id, fecha_cita, hora_cita, estado, motivo, recordatorio_enviado) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
        [pacienteId, medicoId, sedeId, fecha, `${hora}:00`, estado, `${MARCA_QA} cita de prueba`]
    );
    return r.insertId;
}

async function crearMedicoQA(db, { nombre, especialidad, activo }) {
    const [r] = await db.query(
        "INSERT INTO medicos (nombre_completo, especialidad, activo) VALUES (?, ?, ?)",
        [`${MARCA_QA} ${nombre}`, especialidad, activo ? 1 : 0]
    );
    return r.insertId;
}

async function leerCita(db, citaId) {
    const [filas] = await db.query(
        "SELECT estado, motivo, DATE_FORMAT(fecha_cita, '%Y-%m-%d') AS fecha, TIME_FORMAT(hora_cita, '%H:%i') AS hora FROM citas WHERE cita_id = ?",
        [citaId]
    );
    return filas[0];
}

/** Borra TODO lo marcado [TEST_QA] (pacientes, sus citas/recordatorios/ofertas y médicos de prueba). */
async function limpiarQA(db) {
    const [pacientes] = await db.query("SELECT paciente_id FROM pacientes WHERE nombre_completo LIKE ?", [`${MARCA_QA}%`]);
    const idsPacientes = pacientes.map((p) => p.paciente_id);
    if (idsPacientes.length) {
        const [citas] = await db.query("SELECT cita_id FROM citas WHERE paciente_id IN (?)", [idsPacientes]);
        const idsCitas = citas.map((c) => c.cita_id);
        await db.query("DELETE FROM lista_espera_ofertas WHERE paciente_id IN (?)", [idsPacientes]);
        await db.query("DELETE FROM lista_espera WHERE paciente_id IN (?)", [idsPacientes]);
        if (idsCitas.length) {
            await db.query("DELETE FROM lista_espera_ofertas WHERE cita_id IN (?)", [idsCitas]);
            await db.query("DELETE FROM recordatorios WHERE cita_id IN (?)", [idsCitas]);
            await db.query("DELETE FROM citas WHERE cita_id IN (?)", [idsCitas]);
        }
        await db.query("DELETE FROM pacientes WHERE paciente_id IN (?)", [idsPacientes]);
    }
    await db.query("DELETE FROM medicos WHERE nombre_completo LIKE ?", [`${MARCA_QA}%`]);
}

module.exports = {
    BASE_URL, MARCA_QA, servidorDisponible, llamar, iniciarSesion, abrirBD,
    hoyBogota, sumarDias, diaSemana, buscarDiaConFranja, buscarDiaSinFranja,
    crearPacienteQA, crearCitaQA, crearMedicoQA, leerCita, limpiarQA
};
