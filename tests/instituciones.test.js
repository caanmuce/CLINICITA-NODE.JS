"use strict";
/**
 * Configuración de la institución en la Fase 1 (solo se soporta el perfil "privada").
 *
 *  1. validarReglasCita (sin servidor): si la base trae opciones que el sistema todavía no aplica,
 *     avisa UNA vez por proceso con console.warn y devuelve lo mismo de siempre (no rechaza la cita).
 *  2. PUT /api/institucion/config (con servidor en marcha, igual que las demás pruebas de tests/):
 *     rechaza con 400 tipos y banderas no soportados, acepta el perfil privada, y solo el
 *     administrador puede guardar. Restaura la configuración original al terminar.
 *
 * Ejecutar:  node --test tests/instituciones.test.js     (o  npm run test:api)
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const reglas = require("../server/servicios/reglas-cita");

const MENSAJE = "Esta opción estará disponible en fases siguientes";
const BANDERAS_NO_SOPORTADAS = ["requiere_afiliacion", "requiere_remision", "requiere_autorizacion", "cobra_copago", "usa_red_prestadores"];

describe("validarReglasCita — opciones de institución no soportadas (sin servidor)", () => {
    const filaInstitucion = (cambios = {}) => ({
        institucion_id: 1, nombre: "CliniCita", nit: null, tipo: "privada",
        requiere_afiliacion: 0, requiere_remision: 0, requiere_autorizacion: 0,
        cobra_copago: 0, usa_red_prestadores: 0, pago_directo: 1, activa: 1, ...cambios
    });
    // Simula la consulta de la transacción: devuelve la tarifa del médico y la fila de la institución.
    const consultaCon = (fila) => async (sql) => {
        if (/FROM medicos/.test(sql)) return [{ tarifa: "50000.00" }];
        if (/FROM instituciones/.test(sql)) return [fila];
        throw new Error(`consulta inesperada: ${sql}`);
    };
    const datos = { pacienteId: 1, medicoId: 4 };
    const esperado = { ok: true, tipoCobro: "particular", valorAPagar: 50000 };

    /** Ejecuta `trabajo` capturando los console.warn en lugar de imprimirlos. */
    async function capturandoAvisos(trabajo) {
        const original = console.warn;
        const avisos = [];
        console.warn = (...partes) => avisos.push(partes.join(" "));
        try {
            return { resultado: await trabajo(), avisos };
        } finally {
            console.warn = original;
        }
    }

    test("pago_directo no es una opción bloqueada", () => {
        assert.deepEqual(reglas.TIPOS_SOPORTADOS, ["privada"]);
        assert.deepEqual(reglas.BANDERAS_NO_SOPORTADAS, BANDERAS_NO_SOPORTADAS);
        assert.ok(!reglas.BANDERAS_NO_SOPORTADAS.includes("pago_directo"));
    });

    test("perfil privada (incluso con pago_directo en false): mismo resultado y sin avisos", async () => {
        for (const pagoDirecto of [1, 0]) {
            reglas.invalidarCacheInstitucion();
            const { resultado, avisos } = await capturandoAvisos(() =>
                reglas.validarReglasCita(datos, consultaCon(filaInstitucion({ pago_directo: pagoDirecto }))));
            assert.deepEqual(resultado, esperado);
            assert.deepEqual(avisos, []);
        }
    });

    test("con tipo y banderas no soportadas activos: no rechaza la cita y avisa una sola vez por opción", async () => {
        reglas.invalidarCacheInstitucion();
        const consulta = consultaCon(filaInstitucion({ tipo: "ips", requiere_autorizacion: 1, cobra_copago: 1 }));

        const primera = await capturandoAvisos(() => reglas.validarReglasCita(datos, consulta));
        assert.deepEqual(primera.resultado, esperado, "debe seguir cobrando como particular");
        assert.equal(primera.avisos.length, 3, `esperaba 3 avisos y recibí: ${JSON.stringify(primera.avisos)}`);
        for (const campo of ["tipo", "requiere_autorizacion", "cobra_copago"]) {
            assert.ok(primera.avisos.some((a) => a.includes(`"${campo}"`)), `falta el aviso de ${campo}`);
        }

        // Las siguientes citas no vuelven a llenar el log.
        const segunda = await capturandoAvisos(() => reglas.validarReglasCita(datos, consulta));
        assert.deepEqual(segunda.resultado, esperado);
        assert.deepEqual(segunda.avisos, []);

        reglas.invalidarCacheInstitucion();
    });

    test("médico inexistente: sigue rechazando", async () => {
        const consulta = async (sql) => (/FROM medicos/.test(sql) ? [] : [filaInstitucion()]);
        reglas.invalidarCacheInstitucion();
        const { resultado } = await capturandoAvisos(() => reglas.validarReglasCita(datos, consulta));
        assert.deepEqual(resultado, { ok: false, motivo: "El médico seleccionado no existe" });
    });
});

describe("obtenerConfigInstitucion — caché frente a una invalidación a mitad de lectura (sin servidor)", () => {
    const fila = (nombre) => ({
        institucion_id: 1, nombre, nit: null, tipo: "privada",
        requiere_afiliacion: 0, requiere_remision: 0, requiere_autorizacion: 0,
        cobra_copago: 0, usa_red_prestadores: 0, pago_directo: 1, activa: 1
    });

    test("una lectura vieja que termina después de invalidar no deja la caché desactualizada", async () => {
        let llamadas = 0;
        let resolverLecturaA;
        // La primera consulta (lectura A) queda esperando hasta que el test la resuelva; las demás ya ven la fila nueva.
        const consulta = () => {
            llamadas += 1;
            if (llamadas === 1) return new Promise((resolver) => { resolverLecturaA = resolver; });
            return Promise.resolve([fila("NUEVA")]);
        };

        try {
            reglas.invalidarCacheInstitucion();
            const lecturaA = reglas.obtenerConfigInstitucion(consulta); // consulta la BD y queda esperando
            assert.equal(llamadas, 1);

            reglas.invalidarCacheInstitucion(); // simula el PUT que guarda mientras A espera
            resolverLecturaA([fila("VIEJA")]);
            const a = await lecturaA;
            assert.equal(a.nombre, "VIEJA", "quien llamó recibe lo que leyó, aunque ya esté vencido");

            const b = await reglas.obtenerConfigInstitucion(consulta);
            assert.equal(b.nombre, "NUEVA", "la lectura vieja no debe haber quedado en la caché");
            assert.equal(llamadas, 2, "B tuvo que consultar la BD porque A no guardó nada");

            // B sí guarda: sin solapamiento la caché funciona como siempre (y entrega copias).
            const c = await reglas.obtenerConfigInstitucion(consulta);
            assert.equal(c.nombre, "NUEVA");
            assert.equal(llamadas, 2, "la tercera lectura sale de la caché");
            c.nombre = "modificada por quien llamó";
            assert.equal((await reglas.obtenerConfigInstitucion(consulta)).nombre, "NUEVA", "la caché no se contamina");
        } finally {
            reglas.invalidarCacheInstitucion();
        }
    });
});

describe("PUT /api/institucion/config — solo el perfil privada", () => {
    let disponible = false;
    let motivoOmitir = "";
    let db;
    let tokens = {};
    let original; // configuración guardada antes de empezar (se restaura al final)

    const guardar = (rol, body) => h.llamar("PUT", "/api/institucion/config", { token: tokens[rol], body });
    const leerFila = async () => {
        const [filas] = await db.query("SELECT * FROM instituciones ORDER BY institucion_id");
        return filas[0];
    };
    /** Cuerpo válido del perfil privada, con los cambios indicados. */
    const cuerpoValido = (cambios = {}) => ({
        nombre: original.nombre, nit: original.nit, tipo: "privada",
        requiere_afiliacion: false, requiere_remision: false, requiere_autorizacion: false,
        cobra_copago: false, usa_red_prestadores: false, pago_directo: true, ...cambios
    });

    before(async () => {
        disponible = await h.servidorDisponible();
        if (!disponible) return;
        db = await h.abrirBD();
        for (const rol of ["paciente", "recepcionista", "administrador"]) tokens[rol] = await h.iniciarSesion(rol);
        const actual = await h.llamar("GET", "/api/institucion/config", { token: tokens.administrador });
        original = actual.json.institucion;
        const sinSoporte = original.tipo !== "privada" || BANDERAS_NO_SOPORTADAS.some((b) => original[b]);
        if (sinSoporte) motivoOmitir = "la institución guardada ya tiene opciones no soportadas; el PUT no podría restaurarla";
    });

    after(async () => {
        if (!db) return;
        if (!motivoOmitir && original) {
            const { status } = await guardar("administrador", cuerpoValido({ pago_directo: original.pago_directo }));
            assert.equal(status, 200, "no se pudo restaurar la configuración original");
        }
        await db.end();
    });

    /** Salta la prueba si no hay servidor o no se puede garantizar la restauración. */
    const omitir = (t) => {
        if (!disponible) { t.skip(`servidor no disponible en ${h.BASE_URL}`); return true; }
        if (motivoOmitir) { t.skip(motivoOmitir); return true; }
        return false;
    };

    test("requiere_autorizacion en true => 400 con el mensaje y el nombre del campo", async (t) => {
        if (omitir(t)) return;
        const { status, json } = await guardar("administrador", cuerpoValido({ requiere_autorizacion: true }));
        assert.equal(status, 400, JSON.stringify(json));
        assert.equal(json.mensaje, "Datos inválidos");
        assert.equal(json.errores, `requiere_autorizacion: ${MENSAJE}`);
    });

    for (const bandera of BANDERAS_NO_SOPORTADAS) {
        test(`${bandera} en true => 400 y no se guarda`, async (t) => {
            if (omitir(t)) return;
            const antes = await leerFila();
            const { status, json } = await guardar("administrador", cuerpoValido({ [bandera]: true }));
            assert.equal(status, 400, JSON.stringify(json));
            assert.match(json.errores, new RegExp(`^${bandera}: ${MENSAJE}$`));
            assert.deepEqual(await leerFila(), antes, "la fila no debe cambiar");
        });
    }

    for (const tipo of ["ips", "publica", "eps"]) {
        test(`tipo "${tipo}" => 400 y no se guarda`, async (t) => {
            if (omitir(t)) return;
            const antes = await leerFila();
            const { status, json } = await guardar("administrador", cuerpoValido({ tipo }));
            assert.equal(status, 400, JSON.stringify(json));
            assert.equal(json.errores, `tipo: ${MENSAJE}`);
            assert.deepEqual(await leerFila(), antes, "la fila no debe cambiar");
        });
    }

    test("varias opciones no soportadas a la vez => 400 que nombra cada campo", async (t) => {
        if (omitir(t)) return;
        const { status, json } = await guardar("administrador", cuerpoValido({ tipo: "eps", cobra_copago: true, requiere_remision: true }));
        assert.equal(status, 400);
        for (const campo of ["tipo", "cobra_copago", "requiere_remision"]) assert.ok(json.errores.includes(`${campo}: ${MENSAJE}`), json.errores);
    });

    test("tipo inexistente o bandera que no es booleana => 400 (error normal de validación)", async (t) => {
        if (omitir(t)) return;
        for (const cambios of [{ tipo: "hospital" }, { cobra_copago: "false" }, { pago_directo: "si" }]) {
            const { status, json } = await guardar("administrador", cuerpoValido(cambios));
            assert.equal(status, 400, JSON.stringify(cambios));
            assert.ok(!json.errores.includes(MENSAJE), "no debe decir 'fases siguientes' para un valor mal formado");
        }
    });

    test("perfil privada con datos válidos => 200 y se guarda (nombre, nit y pago_directo editables)", async (t) => {
        if (omitir(t)) return;
        const { status, json } = await guardar("administrador", cuerpoValido({ nombre: "[TEST_QA] Clínica de prueba", nit: "900123456-7", pago_directo: false }));
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.institucion.nombre, "[TEST_QA] Clínica de prueba");
        assert.equal(json.institucion.tipo, "privada");
        assert.equal(json.institucion.pago_directo, false);
        assert.ok(BANDERAS_NO_SOPORTADAS.every((b) => json.institucion[b] === false));

        // El GET (por la caché invalidada) y la base ven el cambio, y no se crea otra fila.
        const leido = await h.llamar("GET", "/api/institucion/config", { token: tokens.paciente });
        assert.equal(leido.status, 200);
        assert.equal(leido.json.institucion.nit, "900123456-7");
        const filas = await db.query("SELECT COUNT(*) AS n FROM instituciones");
        assert.equal(filas[0][0].n, 1);
    });

    test("un paciente recibe 403 en el PUT (aunque el cuerpo sea válido o inválido) y no se guarda nada", async (t) => {
        if (omitir(t)) return;
        const antes = await leerFila();
        for (const body of [cuerpoValido({ nombre: "Intento del paciente" }), cuerpoValido({ cobra_copago: true })]) {
            const { status } = await guardar("paciente", body);
            assert.equal(status, 403);
        }
        assert.deepEqual(await leerFila(), antes);
    });

    test("recepción recibe 403 y sin token 401", async (t) => {
        if (omitir(t)) return;
        assert.equal((await guardar("recepcionista", cuerpoValido())).status, 403);
        const sinToken = await h.llamar("PUT", "/api/institucion/config", { body: cuerpoValido() });
        assert.equal(sinToken.status, 401);
    });
});
