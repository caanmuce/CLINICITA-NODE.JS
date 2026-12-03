/**
 * server/rutas/instituciones.js
 * ---------------------------------------------------------------------------
 * Configuración de la institución que opera CliniCita (Fase 1: perfil 'privada').
 *
 *   GET /api/institucion/config   cualquier usuario autenticado
 *   PUT /api/institucion/config   solo administrador (cuenta activa)
 *
 * La lectura usa la caché de servicios/reglas-cita.js; al guardar se invalida
 * para que las siguientes citas usen la configuración nueva.
 *
 * Fase 1: el PUT solo acepta el perfil 'privada' con las banderas de reglas
 * (afiliación, remisión, autorización, copago, red de prestadores) en false;
 * `pago_directo`, `nombre` y `nit` sí se pueden cambiar. Lo demás responde 400
 * hasta que las fases siguientes lo apliquen.
 */
const { z } = require("zod");
const {
    TIPOS_INSTITUCION,
    BANDERAS_INSTITUCION,
    TIPOS_SOPORTADOS,
    BANDERAS_NO_SOPORTADAS,
    MENSAJE_OPCION_NO_SOPORTADA,
    obtenerConfigInstitucion,
    invalidarCacheInstitucion
} = require("../servicios/reglas-cita");
const { crearVerificadorActivo, conErrores } = require("./utilidades");

// Solo se aceptan las opciones que el sistema ya aplica (ver reglas-cita.js): tipo "privada" y las
// banderas de BANDERAS_NO_SOPORTADAS en false. Un valor de otro tipo (p. ej. "hospital" o "1") conserva
// el error normal de zod; el mensaje "disponible en fases siguientes" es solo para opciones válidas
// pero todavía no soportadas, y `validar` lo devuelve como "campo: mensaje" en `errores`.
const esquemaConfigInstitucion = z.object({
    nombre: z.string().trim().min(2).max(100),
    nit: z.string().trim().max(20).nullable().optional(),
    tipo: z.enum(TIPOS_INSTITUCION).refine((tipo) => TIPOS_SOPORTADOS.includes(tipo), { error: MENSAJE_OPCION_NO_SOPORTADA }),
    ...Object.fromEntries(
        BANDERAS_INSTITUCION.map((bandera) => [
            bandera,
            BANDERAS_NO_SOPORTADAS.includes(bandera)
                ? z.boolean().refine((valor) => valor === false, { error: MENSAJE_OPCION_NO_SOPORTADA })
                : z.boolean()
        ])
    )
});

/**
 * Registra las rutas de configuración de la institución.
 *
 * @param {object} app  - aplicación Express
 * @param {object} deps - { query, requireAuth, requireRole, validar } de server.js
 */
function registrarRutasInstituciones(app, { query, requireAuth, requireRole, validar }) {
    app.get("/api/institucion/config", requireAuth, conErrores(async (req, res) => {
        res.json({ institucion: await obtenerConfigInstitucion(query) });
    }));

    app.put(
        "/api/institucion/config",
        requireAuth,
        requireRole("administrador"),
        crearVerificadorActivo(query, "administrador"),
        validar(esquemaConfigInstitucion),
        conErrores(async (req, res) => {
            const datos = req.validated;
            const nit = datos.nit ? datos.nit : null;
            const banderas = BANDERAS_INSTITUCION.map((bandera) => (datos[bandera] ? 1 : 0));

            // Se lee directo de la BD (no de la caché) para no actualizar una fila que ya no esté activa.
            const activas = await query(
                "SELECT institucion_id FROM instituciones WHERE activa = 1 ORDER BY institucion_id LIMIT 1"
            );
            if (activas.length) {
                await query(
                    `UPDATE instituciones
                     SET nombre = ?, nit = ?, tipo = ?, ${BANDERAS_INSTITUCION.map((b) => `${b} = ?`).join(", ")}
                     WHERE institucion_id = ?`,
                    [datos.nombre, nit, datos.tipo, ...banderas, activas[0].institucion_id]
                );
            } else {
                await query(
                    `INSERT INTO instituciones (nombre, nit, tipo, ${BANDERAS_INSTITUCION.join(", ")}, activa)
                     VALUES (?, ?, ?, ${BANDERAS_INSTITUCION.map(() => "?").join(", ")}, 1)`,
                    [datos.nombre, nit, datos.tipo, ...banderas]
                );
            }
            invalidarCacheInstitucion();

            res.json({
                mensaje: "Configuración de la institución guardada correctamente",
                institucion: await obtenerConfigInstitucion(query)
            });
        })
    );
}

module.exports = { registrarRutasInstituciones };
