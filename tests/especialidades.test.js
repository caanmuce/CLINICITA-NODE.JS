"use strict";
/**
 * GET /api/especialidades y GET /api/medicos solo deben exponer médicos con activo = 1: una especialidad
 * cuyos únicos médicos están inactivos no puede aparecer en el formulario de agendamiento.
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");

const ESP_SOLO_INACTIVOS = "QA-Solo-Inactivos";
const ESP_CON_ACTIVO = "QA-Con-Activo";
const ESP_MIXTA = "QA-Mixta";
const ROLES = ["paciente", "recepcionista", "administrador"];

describe("especialidades y médicos activos", () => {
    let disponible = false;
    let db;
    let ids = {};
    let especialidadesReales = [];

    before(async () => {
        disponible = await h.servidorDisponible();
        if (!disponible) return;
        db = await h.abrirBD();
        await h.limpiarQA(db);
        ids.inactivoSolo = await h.crearMedicoQA(db, { nombre: "Inactivo solo", especialidad: ESP_SOLO_INACTIVOS, activo: false });
        ids.activo = await h.crearMedicoQA(db, { nombre: "Activo", especialidad: ESP_CON_ACTIVO, activo: true });
        ids.mixtaInactivo = await h.crearMedicoQA(db, { nombre: "Mixta inactivo", especialidad: ESP_MIXTA, activo: false });
        ids.mixtaActivo = await h.crearMedicoQA(db, { nombre: "Mixta activo", especialidad: ESP_MIXTA, activo: true });
        const [filas] = await db.query("SELECT DISTINCT especialidad FROM medicos WHERE activo = 1 AND especialidad <> '' AND nombre_completo NOT LIKE ?", [`${h.MARCA_QA}%`]);
        especialidadesReales = filas.map((f) => f.especialidad);
    });

    after(async () => {
        if (!db) return;
        await h.limpiarQA(db);
        await db.end();
    });

    for (const rol of ROLES) {
        test(`[${rol}] /api/especialidades excluye la especialidad con solo médicos inactivos`, async (t) => {
            if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
            const { status, json } = await h.llamar("GET", "/api/especialidades", { token: await h.iniciarSesion(rol) });
            assert.equal(status, 200);
            const nombres = json.especialidades.map((e) => e.nombre);
            assert.ok(!nombres.includes(ESP_SOLO_INACTIVOS), `no debería listar "${ESP_SOLO_INACTIVOS}": ${nombres.join(", ")}`);
        });
    }

    test("/api/especialidades conserva las que tienen al menos un médico activo", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const { json } = await h.llamar("GET", "/api/especialidades", { token: await h.iniciarSesion("paciente") });
        const nombres = json.especialidades.map((e) => e.nombre);
        assert.ok(nombres.includes(ESP_CON_ACTIVO), "falta la especialidad con médico activo");
        assert.ok(nombres.includes(ESP_MIXTA), "falta la especialidad con médicos activo e inactivo");
        for (const esp of especialidadesReales) assert.ok(nombres.includes(esp), `falta la especialidad real "${esp}"`);
    });

    test("/api/medicos?especialidad=<solo inactivos> devuelve lista vacía", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const { status, json } = await h.llamar("GET", `/api/medicos?especialidad=${encodeURIComponent(ESP_SOLO_INACTIVOS)}`, { token: await h.iniciarSesion("paciente") });
        assert.equal(status, 200);
        assert.deepEqual(json.medicos, []);
    });

    test("/api/medicos?especialidad=<mixta> devuelve solo el médico activo", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const { json } = await h.llamar("GET", `/api/medicos?especialidad=${encodeURIComponent(ESP_MIXTA)}`, { token: await h.iniciarSesion("recepcionista") });
        assert.deepEqual(json.medicos.map((m) => m.medico_id), [ids.mixtaActivo]);
    });

    test("/api/medicos (sin filtro) no lista médicos inactivos pero sí los activos", async (t) => {
        if (!disponible) return t.skip(`servidor no disponible en ${h.BASE_URL}`);
        const { json } = await h.llamar("GET", "/api/medicos", { token: await h.iniciarSesion("administrador") });
        const listados = json.medicos.map((m) => m.medico_id);
        assert.ok(!listados.includes(ids.inactivoSolo), "lista al médico inactivo sin otra especialidad");
        assert.ok(!listados.includes(ids.mixtaInactivo), "lista al médico inactivo de la especialidad mixta");
        assert.ok(listados.includes(ids.activo) && listados.includes(ids.mixtaActivo), "faltan médicos activos");
    });
});
