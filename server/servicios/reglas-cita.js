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
 *
 * Las banderas requiere_afiliacion, requiere_remision, requiere_autorizacion,
 * cobra_copago y usa_red_prestadores, y los tipos ips / publica / eps, se
 * APLICARÁN en fases posteriores. Mientras tanto PUT /api/institucion/config
 * las rechaza con 400 (ver TIPOS_SOPORTADOS y BANDERAS_NO_SOPORTADAS más abajo,
 * que es la única lista de qué soporta cada fase). Si alguna quedara activa por
 * un cambio directo en la base, validarReglasCita() no rechaza la cita: avisa
 * una vez por proceso con console.warn y sigue cobrando como particular.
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

// Qué soporta HOY el sistema (Fase 1). Al implementar una fase nueva, se amplía aquí
// y la ruta PUT y la advertencia de validarReglasCita se actualizan solas.
const TIPOS_SOPORTADOS = ["privada"];
// Banderas que solo pueden estar en false; `pago_directo` queda libre (true o false).
const BANDERAS_NO_SOPORTADAS = [
    "requiere_afiliacion",
    "requiere_remision",
    "requiere_autorizacion",
    "cobra_copago",
    "usa_red_prestadores"
];
const MENSAJE_OPCION_NO_SOPORTADA = "Esta opción estará disponible en fases siguientes";

/**
 * Nombres de los campos de la configuración que el sistema todavía no aplica:
 * un tipo fuera de TIPOS_SOPORTADOS o una bandera de BANDERAS_NO_SOPORTADAS en true.
 */
function opcionesNoSoportadas(config) {
    const campos = [];
    if (!TIPOS_SOPORTADOS.includes(config.tipo)) campos.push("tipo");
    for (const bandera of BANDERAS_NO_SOPORTADAS) if (config[bandera]) campos.push(bandera);
    return campos;
}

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
// Sube cada vez que se invalida la caché. Una lectura en curso lo anota antes de consultar la BD y,
// si al terminar ya cambió, no guarda su resultado: lo que leyó es anterior a la invalidación.
let versionCache = 0;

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
 * Si la caché se invalida mientras la lectura espera a la BD, quien llamó recibe igual lo que
 * leyó, pero eso NO se guarda en la caché (la siguiente lectura consulta de nuevo).
 *
 * @param {Function} [consulta] - query(sql, params) promisificada; por defecto el pool.
 */
async function obtenerConfigInstitucion(consulta = consultaPorDefecto) {
    if (configEnCache) return { ...configEnCache };

    const version = versionCache; // antes del await: así se detecta una invalidación durante la consulta
    const filas = await consulta(
        `SELECT institucion_id, nombre, nit, tipo, ${BANDERAS_INSTITUCION.join(", ")}, activa
         FROM instituciones WHERE activa = 1 ORDER BY institucion_id LIMIT 1`
    );
    const config = filas.length ? normalizarFila(filas[0]) : { ...CONFIG_PRIVADA_POR_DEFECTO };
    if (version === versionCache) configEnCache = config;
    return { ...config };
}

// Opciones no soportadas que ya se avisaron en este proceso (para no repetir el aviso en cada cita).
const opcionesYaAvisadas = new Set();

function avisarOpcionesNoSoportadas(config) {
    for (const campo of opcionesNoSoportadas(config)) {
        if (opcionesYaAvisadas.has(campo)) continue;
        opcionesYaAvisadas.add(campo);
        const valor = campo === "tipo" ? `"${config.tipo}"` : "activada";
        console.warn(
            `[reglas-cita] La configuración de la institución tiene "${campo}" ${valor}, pero esa opción ` +
            "todavía no se aplica (solo se soporta el perfil 'privada'). Las citas se siguen cobrando como particulares."
        );
    }
}

/** Olvida la configuración guardada en memoria (llamar después de modificarla). */
function invalidarCacheInstitucion() {
    versionCache += 1;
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

    // Si la configuración (cambiada directo en la base) pide reglas que aún no existen,
    // solo se avisa: la cita no se rechaza ni cambia el cobro.
    avisarOpcionesNoSoportadas(await obtenerConfigInstitucion(consulta));

    // Fase 1 (clínica privada): no se exige afiliación, remisión ni autorización,
    // y el paciente paga la tarifa completa del médico. pacienteId, especialidad,
    // autorizacionId y remisionId se usarán cuando existan los perfiles IPS/EPS
    // (por eso se reciben aunque todavía no se lean).
    return { ok: true, tipoCobro: "particular", valorAPagar: Number(medicos[0].tarifa) };
}

module.exports = {
    TIPOS_INSTITUCION,
    BANDERAS_INSTITUCION,
    TIPOS_SOPORTADOS,
    BANDERAS_NO_SOPORTADAS,
    MENSAJE_OPCION_NO_SOPORTADA,
    opcionesNoSoportadas,
    obtenerConfigInstitucion,
    invalidarCacheInstitucion,
    validarReglasCita
};
