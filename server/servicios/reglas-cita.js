/**
 * server/servicios/reglas-cita.js
 * ---------------------------------------------------------------------------
 * Reglas de negocio que dependen del TIPO DE INSTITUCIÓN que opera CliniCita
 * (clínica privada, IPS, entidad pública o EPS).
 *
 * La configuración vive en la tabla `instituciones` (una fila activa). Se lee
 * una vez y se guarda en memoria; PUT /api/institucion/config llama a
 * invalidarCacheInstitucion() para que el siguiente acceso la vuelva a leer.
 *
 * FASE 1: solo existe el perfil 'privada'. validarReglasCita() siempre
 * permite la cita y cobra la tarifa del médico como pago particular. Los
 * parámetros de afiliación, remisión y autorización ya forman parte de la
 * firma para que las siguientes fases no tengan que cambiar a quien la llama.
 */
const { promisify } = require("node:util");
const conexion = require("../conexion");

const consultaPorDefecto = promisify(conexion.query).bind(conexion);

const TIPOS_INSTITUCION = ["privada", "ips", "publica", "eps"];
const BANDERAS_INSTITUCION = [
    "requiere_afiliacion",
    "requiere_remision",
    "requiere_autorizacion",
    "cobra_copago",
    "usa_red_prestadores",
    "pago_directo"
];

// Valores del perfil 'privada'; se usan si la tabla aún no tiene una fila activa.
const CONFIG_PRIVADA_POR_DEFECTO = Object.freeze({
    institucion_id: null,
    nombre: "CliniCita",
    nit: null,
    tipo: "privada",
    requiere_afiliacion: false,
    requiere_remision: false,
    requiere_autorizacion: false,
    cobra_copago: false,
    usa_red_prestadores: false,
    pago_directo: true,
    activa: true
});

let configEnCache = null;

/** Convierte la fila de MySQL (TINYINT 0/1) en un objeto con booleanos. */
function normalizarFila(fila) {
    const config = {
        institucion_id: fila.institucion_id,
        nombre: fila.nombre,
        nit: fila.nit ?? null,
        tipo: fila.tipo,
        activa: Boolean(fila.activa)
    };
    for (const bandera of BANDERAS_INSTITUCION) config[bandera] = Boolean(fila[bandera]);
    return config;
}

/**
 * Devuelve la configuración de la institución activa (la de menor id si hubiera varias).
 * El resultado queda en caché; cada llamada recibe una copia para que nadie la modifique.
 *
 * @param {Function} [consulta] - query(sql, params) promisificada; por defecto el pool.
 */
async function obtenerConfigInstitucion(consulta = consultaPorDefecto) {
    if (!configEnCache) {
        const filas = await consulta(
            `SELECT institucion_id, nombre, nit, tipo, ${BANDERAS_INSTITUCION.join(", ")}, activa
             FROM instituciones WHERE activa = 1 ORDER BY institucion_id LIMIT 1`
        );
        configEnCache = filas.length ? normalizarFila(filas[0]) : { ...CONFIG_PRIVADA_POR_DEFECTO };
    }
    return { ...configEnCache };
}

/** Olvida la configuración guardada en memoria (llamar después de modificarla). */
function invalidarCacheInstitucion() {
    configEnCache = null;
}

/**
 * Decide si una cita se puede agendar según las reglas de la institución y cuánto se cobra.
 * Se llama dentro de la transacción de conBloqueoDeMedico, justo antes del INSERT/UPDATE.
 *
 * @param {object} datos
 * @param {number} datos.pacienteId
 * @param {number} datos.medicoId
 * @param {string} [datos.especialidad]    - reservado para reglas por especialidad
 * @param {number} [datos.autorizacionId]  - reservado para EPS (fases siguientes)
 * @param {number} [datos.remisionId]      - reservado para remisiones (fases siguientes)
 * @param {Function} [consulta] - query de la transacción en curso; por defecto el pool.
 * @returns {Promise<{ok: true, tipoCobro: string, valorAPagar: number} | {ok: false, motivo: string}>}
 */
async function validarReglasCita({ pacienteId, medicoId, especialidad, autorizacionId, remisionId }, consulta = consultaPorDefecto) {
    const medicos = await consulta("SELECT tarifa FROM medicos WHERE medico_id = ?", [medicoId]);
    if (!medicos.length) return { ok: false, motivo: "El médico seleccionado no existe" };

    // Fase 1 (clínica privada): no se exige afiliación, remisión ni autorización,
    // y el paciente paga la tarifa completa del médico. pacienteId, especialidad,
    // autorizacionId y remisionId se usarán cuando existan los perfiles IPS/EPS
    // (por eso se reciben aunque todavía no se lean).
    return { ok: true, tipoCobro: "particular", valorAPagar: Number(medicos[0].tarifa) };
}

module.exports = {
    TIPOS_INSTITUCION,
    BANDERAS_INSTITUCION,
    obtenerConfigInstitucion,
    invalidarCacheInstitucion,
    validarReglasCita
};
