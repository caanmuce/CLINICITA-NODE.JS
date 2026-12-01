#!/usr/bin/env node
/**
 * Semillas de DEMOSTRACIÓN (solo datos; no crea ni altera tablas).
 *
 *   node database/seeds/demo-2026-12-01.js [AAAA-MM-DD] [--recordatorio-paciente=<id>] [--paciente-whatsapp=<id>]
 *
 * - Agrega citas para el día de la demo (por defecto 2026-12-01) y los días siguientes, usando SOLO
 *   franjas reales de la tabla `horarios` de cada médico.
 * - Agrega una solicitud ACTIVA en la lista de espera para el paciente de WhatsApp de la demo.
 * - Todo lo creado lleva la marca "[DEMO]" (motivo / observaciones): es idempotente. Al repetirla borra
 *   únicamente lo marcado "[DEMO]" (y lo que nació de sus ofertas) y lo vuelve a crear. El historial
 *   existente (citas, recordatorios, riesgos) NO se toca.
 * - Seguridad de mensajería: las citas se siembran con recordatorio_enviado = 1 para que el cron no
 *   escriba por WhatsApp/SMS a los teléfonos de los pacientes de ejemplo. Para probar el recordatorio
 *   real con el paciente de WhatsApp de la demo: --recordatorio-paciente=<su paciente_id>.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env"), override: true, quiet: true });
const mysql = require("mysql2/promise");

const MARCA = "[DEMO]";
const args = process.argv.slice(2);
const opcion = (nombre) => (args.find((a) => a.startsWith(`--${nombre}=`)) || "").split("=")[1];
const fechaBase = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || "2026-12-01";
const PACIENTE_DEMO = 1; // paciente@clinicita.com
const PACIENTE_B = 2;
const PACIENTE_C = 3;
const PACIENTE_WHATSAPP = Number(opcion("paciente-whatsapp")) || 309;
const PACIENTE_RECORDATORIO_REAL = Number(opcion("recordatorio-paciente")) || null;

const sumarDias = (fecha, dias) => {
    const d = new Date(`${fecha}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
};
const aHora = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00`;
const aMin = (hhmmss) => { const [h, m] = String(hhmmss).split(":").map(Number); return h * 60 + m; };

// dia: desplazamiento sobre fechaBase; slot: posición (0 = primera franja del día) en la agenda real del médico.
const AGENDA = [
    // Dra. Laura Gómez (Pediatría, médico demo)
    { dia: 0, medico: 1, slot: 0, paciente: PACIENTE_B, estado: "Confirmada", motivo: "Control de crecimiento" },
    { dia: 0, medico: 1, slot: 1, paciente: PACIENTE_C, estado: "Pendiente", motivo: "Consulta por tos persistente" },
    { dia: 0, medico: 1, slot: 2, paciente: PACIENTE_B, estado: "Pendiente", motivo: "Revisión de vacunación" },
    { dia: 0, medico: 1, slot: 8, paciente: PACIENTE_DEMO, estado: "Confirmada", motivo: "Control pediátrico (cita para demo de cancelación)" },
    { dia: 1, medico: 1, slot: 4, paciente: PACIENTE_DEMO, estado: "Pendiente", motivo: "Seguimiento" },
    { dia: 1, medico: 1, slot: 5, paciente: PACIENTE_C, estado: "Confirmada", motivo: "Control" },
    { dia: 3, medico: 1, slot: 2, paciente: PACIENTE_DEMO, estado: "Confirmada", motivo: "Resultados de exámenes" },
    // Dr. Carlos Mendoza (Medicina General)
    { dia: 0, medico: 4, slot: 0, paciente: PACIENTE_WHATSAPP, estado: "Confirmada", motivo: "Chequeo general (paciente WhatsApp de la demo)" },
    { dia: 0, medico: 4, slot: 1, paciente: PACIENTE_B, estado: "Pendiente", motivo: "Dolor de espalda" },
    { dia: 0, medico: 4, slot: 8, paciente: PACIENTE_C, estado: "Pendiente", motivo: "Chequeo general" }
];

// Lista de espera ACTIVA: el paciente de WhatsApp espera Pediatría con prioridad Media; si la cita
// "de demo de cancelación" se cancela, la oferta le llega a él antes que al paciente 3 (prioridad Baja).
const ESPERA = [
    { paciente: PACIENTE_WHATSAPP, especialidad: "Pediatría", prioridad: "Media", observaciones: `${MARCA} Demo: espera cupo de Pediatría` }
];

async function franjasDelMedico(conn, medicoId, fecha) {
    const [filas] = await conn.query(
        `SELECT sede_id, TIME_FORMAT(hora_inicio, '%H:%i:%s') AS inicio, TIME_FORMAT(hora_fin, '%H:%i:%s') AS fin, duracion_slot
         FROM horarios WHERE medico_id = ? AND activo = 1 AND dia_semana = DAYOFWEEK(?) - 1
         ORDER BY hora_inicio`,
        [medicoId, fecha]
    );
    const slots = [];
    for (const f of filas) {
        for (let m = aMin(f.inicio); m < aMin(f.fin); m += f.duracion_slot) slots.push({ hora: aHora(m), sede_id: f.sede_id });
    }
    return slots;
}

async function limpiarSemillasPrevias(conn) {
    const [citas] = await conn.query("SELECT cita_id FROM citas WHERE motivo LIKE ?", [`${MARCA}%`]);
    const [esperas] = await conn.query("SELECT espera_id FROM lista_espera WHERE observaciones LIKE ?", [`${MARCA}%`]);
    const idsCitas = citas.map((c) => c.cita_id);
    const idsEsperas = esperas.map((e) => e.espera_id);
    // Citas creadas al aceptar ofertas de las solicitudes de demo (para dejar libres los cupos).
    let citasDeOfertas = [];
    if (idsEsperas.length) {
        const [of] = await conn.query("SELECT cita_id FROM lista_espera_ofertas WHERE espera_id IN (?) AND cita_id IS NOT NULL", [idsEsperas]);
        citasDeOfertas = of.map((o) => o.cita_id);
    }
    const todasCitas = [...new Set([...idsCitas, ...citasDeOfertas])];
    if (todasCitas.length) await conn.query("DELETE FROM lista_espera_ofertas WHERE cita_id IN (?)", [todasCitas]);
    if (idsEsperas.length) await conn.query("DELETE FROM lista_espera_ofertas WHERE espera_id IN (?)", [idsEsperas]);
    if (todasCitas.length) {
        await conn.query("DELETE FROM recordatorios WHERE cita_id IN (?)", [todasCitas]);
        await conn.query("DELETE FROM fichas_preconsulta WHERE cita_id IN (?)", [todasCitas]);
        await conn.query("DELETE FROM citas WHERE cita_id IN (?)", [todasCitas]);
    }
    if (idsEsperas.length) await conn.query("DELETE FROM lista_espera WHERE espera_id IN (?)", [idsEsperas]);
    return { citas: todasCitas.length, esperas: idsEsperas.length };
}

async function verificarPacientes(conn) {
    const ids = [...new Set([PACIENTE_DEMO, PACIENTE_B, PACIENTE_C, PACIENTE_WHATSAPP])];
    const [filas] = await conn.query("SELECT paciente_id, telefono_whatsapp FROM pacientes WHERE paciente_id IN (?)", [ids]);
    const faltan = ids.filter((id) => !filas.some((f) => f.paciente_id === id));
    if (faltan.length) throw new Error(`No existen los pacientes ${faltan.join(", ")}`);
    const ext = filas.find((f) => f.paciente_id === PACIENTE_WHATSAPP);
    if (/^\s*\+(?!57)/.test(String(ext.telefono_whatsapp))) {
        throw new Error(`El paciente ${PACIENTE_WHATSAPP} tiene un teléfono internacional; usa --paciente-whatsapp=<id> con tu paciente real`);
    }
}

(async () => {
    const conn = await mysql.createConnection({
        host: process.env.DB_HOST || "127.0.0.1",
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || "root",
        password: process.env.DB_PASSWORD || "",
        database: process.env.DB_NAME || "clinicitabd"
    });
    console.log(`Destino: ${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME} | fecha base ${fechaBase}`);
    try {
        await verificarPacientes(conn);
        await conn.beginTransaction();
        const borrado = await limpiarSemillasPrevias(conn);
        if (borrado.citas || borrado.esperas) console.log(`Semillas [DEMO] previas reemplazadas: ${borrado.citas} citas, ${borrado.esperas} solicitudes de espera.`);

        const creadas = [];
        const omitidas = [];
        for (const item of AGENDA) {
            const fecha = sumarDias(fechaBase, item.dia);
            const slots = await franjasDelMedico(conn, item.medico, fecha);
            const slot = slots[item.slot];
            if (!slot) { omitidas.push(`médico ${item.medico} ${fecha} slot ${item.slot}: sin franja en horarios`); continue; }
            const [ocupado] = await conn.query(
                "SELECT cita_id FROM citas WHERE medico_id = ? AND fecha_cita = ? AND hora_cita = ? AND estado NOT IN ('Cancelada','No-Asistio') LIMIT 1",
                [item.medico, fecha, slot.hora]
            );
            if (ocupado.length) { omitidas.push(`médico ${item.medico} ${fecha} ${slot.hora}: ya ocupado por otra cita`); continue; }

            const [res] = await conn.query(
                "INSERT INTO citas (paciente_id, medico_id, sede_id, fecha_cita, hora_cita, estado, motivo, recordatorio_enviado) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [item.paciente, item.medico, slot.sede_id, fecha, slot.hora, item.estado, `${MARCA} ${item.motivo}`.slice(0, 255), item.paciente === PACIENTE_RECORDATORIO_REAL ? 0 : 1]
            );
            // El trigger trg_crear_recordatorio suele crear la fila; se asegura que exista exactamente una.
            await conn.query(
                "INSERT INTO recordatorios (cita_id, canal_envio, estado_entrega) SELECT ?, 'WhatsApp', 'Pendiente' WHERE NOT EXISTS (SELECT 1 FROM recordatorios WHERE cita_id = ?)",
                [res.insertId, res.insertId]
            );
            if (item.paciente !== PACIENTE_RECORDATORIO_REAL) {
                await conn.query(
                    "UPDATE recordatorios SET estado_entrega = 'Enviado', canal_envio = 'WhatsApp', fecha_envio = NOW(), intentos = 1, ultimo_intento = NOW() WHERE cita_id = ?",
                    [res.insertId]
                );
            }
            creadas.push({ cita_id: res.insertId, fecha, hora: slot.hora.slice(0, 5), medico: item.medico, paciente: item.paciente, estado: item.estado });
        }

        for (const e of ESPERA) {
            await conn.query(
                `INSERT INTO lista_espera (paciente_id, especialidad_requerida, sede_id, medico_preferido_id, fecha_desde, fecha_hasta, franja_horaria, prioridad, estado_espera, observaciones)
                 VALUES (?, ?, NULL, NULL, NULL, NULL, 'Cualquiera', ?, 'Activo', ?)`,
                [e.paciente, e.especialidad, e.prioridad, e.observaciones]
            );
        }
        await conn.commit();

        console.table(creadas);
        if (omitidas.length) console.warn("Omitidas:\n - " + omitidas.join("\n - "));
        console.log(`Listo: ${creadas.length} citas [DEMO] y ${ESPERA.length} solicitud(es) de lista de espera activa(s).`);
        console.log(PACIENTE_RECORDATORIO_REAL
            ? `Recordatorios REALES habilitados para el paciente ${PACIENTE_RECORDATORIO_REAL}.`
            : "Recordatorios: todas las citas sembradas quedaron como ya enviadas (sin mensajes salientes).");
    } catch (error) {
        await conn.rollback().catch(() => {});
        console.error("Semillas canceladas (rollback):", error.message);
        process.exitCode = 1;
    } finally {
        await conn.end();
    }
})();
