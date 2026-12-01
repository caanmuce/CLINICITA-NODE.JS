"use strict";
/**
 * PUT /api/citas/admin/:id — el nuevo horario debe ser futuro (zona Bogotá), caer dentro de la agenda
 * activa del médico y tener formato válido. Editar SOLO el estado o el motivo de una cita pasada debe
 * seguir funcionando. Usa al Dr. Mendoza (Medicina General, id 4: sin lista de espera real).
 */
const { describe, test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");

const MEDICO_ID = 4;
const ROLES_CON_PERMISO = ["recepcionista", "administrador"];

describe("PUT /api/citas/admin/:id — validación del nuevo horario", () => {
    let disponible = false;
    let modoDesarrollo = false;
    let db;
    let tokens = {};
    let futuro;
    let pasado;
    let diaSinAgenda;
    let citaFutura;
    let citaPasada;
    let citaOcupante;

    const editar = (rol, citaId, body) => h.llamar("PUT", `/api/citas/admin/${citaId}`, { token: tokens[rol], body });

    before(async () => {
        disponible = await h.servidorDisponible();
        if (!disponible) return;
        db = await h.abrirBD();
        await h.limpiarQA(db);
        for (const rol of ROLES_CON_PERMISO) tokens[rol] = await h.iniciarSesion(rol);

        const hoy = h.hoyBogota();
        futuro = await h.buscarDiaConFranja(db, MEDICO_ID, h.sumarDias(hoy, 3), 1);
        pasado = await h.buscarDiaConFranja(db, MEDICO_ID, h.sumarDias(hoy, -1), -1);
        diaSinAgenda = await h.buscarDiaSinFranja(db, MEDICO_ID, h.sumarDias(hoy, 3));

        // Con DEVELOPER_MODE el servidor ofrece todo el día (1440 horas) y no valida agenda.
        const horarios = await h.llamar("GET", `/api/horarios?medico=${MEDICO_ID}&fecha=${futuro.fecha}`, { token: await h.iniciarSesion("paciente") });
        modoDesarrollo = (horarios.json?.horarios?.length || 0) > 100;

        const pacienteId = await h.crearPacienteQA(db, "ED");
        const base = { pacienteId, medicoId: MEDICO_ID, sedeId: futuro.sede_id };
        citaFutura = await h.crearCitaQA(db, { ...base, fecha: futuro.fecha, hora: futuro.slots[0] });
        citaOcupante = await h.crearCitaQA(db, { ...base, fecha: futuro.fecha, hora: futuro.slots[2] });
        citaPasada = await h.crearCitaQA(db, { ...base, sedeId: pasado.sede_id, fecha: pasado.fecha, hora: pasado.slots[0] });
    });

    // Cada prueba parte del mismo estado, aunque una versión sin el fix haya movido la cita.
    beforeEach(async () => {
        if (!disponible) return;
        await db.query("UPDATE citas SET fecha_cita = ?, hora_cita = ?, estado = 'Pendiente', motivo = '[TEST_QA] cita de prueba' WHERE cita_id = ?", [futuro.fecha, `${futuro.slots[0]}:00`, citaFutura]);
        await db.query("UPDATE citas SET fecha_cita = ?, hora_cita = ?, estado = 'Pendiente', motivo = '[TEST_QA] cita de prueba' WHERE cita_id = ?", [pasado.fecha, `${pasado.slots[0]}:00`, citaPasada]);
    });

    after(async () => {
        if (!db) return;
        await h.limpiarQA(db);
        await db.end();
    });

    for (const rol of ROLES_CON_PERMISO) {
        test(`[${rol}] rechaza con 400 mover la cita a una fecha pasada`, async (t) => {
            if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
            const { status, json } = await editar(rol, citaFutura, { fecha: pasado.fecha, hora: pasado.slots[1] });
            assert.equal(status, 400, `esperaba 400 y recibí ${status}: ${JSON.stringify(json)}`);
            assert.match(json.mensaje, /futur/i);
            const cita = await h.leerCita(db, citaFutura);
            assert.deepEqual([cita.fecha, cita.hora], [futuro.fecha, futuro.slots[0]], "la cita no debe haberse movido");
        });
    }

    test("rechaza con 400 un día en que el médico no atiende", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        if (modoDesarrollo) return t.skip("DEVELOPER_MODE activo: el servidor no valida la agenda");
        if (!diaSinAgenda) return t.skip("el médico atiende todos los días próximos");
        const { status, json } = await editar("recepcionista", citaFutura, { fecha: diaSinAgenda, hora: "09:00" });
        assert.equal(status, 400, `esperaba 400 y recibí ${status}: ${JSON.stringify(json)}`);
        assert.match(json.mensaje, /no atiende/i);
        assert.equal((await h.leerCita(db, citaFutura)).fecha, futuro.fecha);
    });

    test("rechaza con 400 una hora fuera de la agenda del médico", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        if (modoDesarrollo) return t.skip("DEVELOPER_MODE activo: el servidor no valida la agenda");
        const { status, json } = await editar("administrador", citaFutura, { fecha: futuro.fecha, hora: "03:00" });
        assert.equal(status, 400, `esperaba 400 y recibí ${status}: ${JSON.stringify(json)}`);
        assert.match(json.mensaje, /no atiende/i);
        assert.equal((await h.leerCita(db, citaFutura)).hora, futuro.slots[0]);
    });

    test("rechaza con 400 formatos de fecha u hora inválidos (no 500)", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const invalidos = [
            { fecha: "2026-13-45", hora: futuro.slots[1] },
            { fecha: "mañana", hora: futuro.slots[1] },
            { fecha: futuro.fecha, hora: "99:99" },
            { fecha: futuro.fecha, hora: "9am" }
        ];
        for (const cuerpo of invalidos) {
            const { status, json } = await editar("recepcionista", citaFutura, cuerpo);
            assert.equal(status, 400, `${JSON.stringify(cuerpo)} -> esperaba 400 y recibí ${status}: ${JSON.stringify(json)}`);
        }
        const cita = await h.leerCita(db, citaFutura);
        assert.deepEqual([cita.fecha, cita.hora], [futuro.fecha, futuro.slots[0]]);
    });

    test("acepta con 200 un horario futuro válido (con y sin segundos)", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        let respuesta = await editar("recepcionista", citaFutura, { fecha: futuro.fecha, hora: futuro.slots[1] });
        assert.equal(respuesta.status, 200, JSON.stringify(respuesta.json));
        assert.equal((await h.leerCita(db, citaFutura)).hora, futuro.slots[1]);

        respuesta = await editar("recepcionista", citaFutura, { fecha: futuro.fecha, hora: `${futuro.slots[3]}:00` });
        assert.equal(respuesta.status, 200, JSON.stringify(respuesta.json));
        assert.equal((await h.leerCita(db, citaFutura)).hora, futuro.slots[3]);
    });

    test("mantiene el 409 cuando el horario ya está ocupado por otra cita", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const { status } = await editar("recepcionista", citaFutura, { fecha: futuro.fecha, hora: futuro.slots[2] });
        assert.equal(status, 409);
        assert.ok(citaOcupante);
    });

    describe("lo que NO debe bloquearse (la cita es del pasado pero el horario no cambia)", () => {
        test("editar solo el motivo de una cita pasada devuelve 200", async (t) => {
            if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
            const { status, json } = await editar("recepcionista", citaPasada, { motivo: "[TEST_QA] nota posterior" });
            assert.equal(status, 200, JSON.stringify(json));
            assert.equal((await h.leerCita(db, citaPasada)).motivo, "[TEST_QA] nota posterior");
        });

        test("marcar como Completada una cita pasada devuelve 200", async (t) => {
            if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
            const { status, json } = await editar("administrador", citaPasada, { estado: "Completada" });
            assert.equal(status, 200, JSON.stringify(json));
            assert.equal((await h.leerCita(db, citaPasada)).estado, "Completada");
        });

        test("reenviar la misma fecha y hora (sin moverla) no cuenta como cambio de horario", async (t) => {
            if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
            const { status, json } = await editar("recepcionista", citaPasada, { fecha: pasado.fecha, hora: pasado.slots[0], motivo: "[TEST_QA] sin mover" });
            assert.equal(status, 200, JSON.stringify(json));
        });
    });
});
