const cron = require("node-cron");
const axios = require("axios");
const fs = require("node:fs");
const path = require("node:path");
const { mlClient } = require("../services/ml-client");
const { reasignarCupoListaEspera, procesarRespuestaOfertaWhatsApp } = require("./espera");
const { enviarSMS } = require("./sms");
const conexion = require("../conexion");
const CONVERSACION_TTL_MS = Number(process.env.WHATSAPP_CONVERSATION_TTL_MS) || 4 * 60 * 60 * 1000;
const CLINIC_TIMEZONE = process.env.CLINIC_TIMEZONE || "America/Bogota";
const CLINIC_UTC_OFFSET = process.env.CLINIC_UTC_OFFSET || "-05:00";
const DEBUG = process.env.DEBUG === "true";
function parseBooleanEnv(value, defaultValue = false) {
    if (typeof value === "boolean") return value;
    if (value === undefined || value === null) return defaultValue;
    return ["true", "1", "yes", "on"].includes(String(value).trim().toLowerCase());
}

const ONLY_REMINDER_RECIPIENTS = parseBooleanEnv(process.env.WHATSAPP_ONLY_REMINDER_RECIPIENTS, true);

// Las autorizaciones de respuesta a recordatorios duran 24 h.
const VENTANA_VALIDACION_REMINDER_MS = 24 * 60 * 60 * 1000;

function normalizarTelefono(telefono) {
    if (!telefono) return "";
    let numero = String(telefono).replace(/[^0-9]/g, "");
    if (numero.startsWith("00")) numero = numero.slice(2);
    const codigoPais = String(process.env.WHATSAPP_COUNTRY_CODE || "57").replace(/[^0-9]/g, "");
    if (numero.length === 10 && codigoPais) numero = `${codigoPais}${numero}`;
    return numero;
}

function telefonosCoinciden(telefonoA, telefonoB) {
    const a = normalizarTelefono(telefonoA);
    const b = normalizarTelefono(telefonoB);
    if (!a || !b) return false;
    if (a === b) return true;
    // Permite comparar +57XXXXXXXXXX con XXXXXXXXXX y formatos con espacios/guiones.
    return a.length >= 9 && b.length >= 9 && a.slice(-9) === b.slice(-9);
}

function limpiarTelefonoParaValidacion(telefono) {
    return normalizarTelefono(telefono);
}

function debugLog(mensaje) {
    if (DEBUG) console.log(mensaje);
}

async function leerSesion(query, chatId, tipo) {
    const filas = await query(
        "SELECT payload FROM whatsapp_sesiones WHERE chat_id = ? AND tipo = ? AND expira_en > NOW() LIMIT 1",
        [chatId, tipo]
    );
    if (!filas.length) return null;
    const payload = filas[0].payload;
    return typeof payload === "string" ? JSON.parse(payload) : payload;
}

async function guardarSesion(query, chatId, tipo, payload, ttlMs) {
    const ttlSegundos = Math.max(1, Math.ceil(ttlMs / 1000));
    await query(`
        INSERT INTO whatsapp_sesiones (chat_id, tipo, payload, expira_en)
        VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))
        ON DUPLICATE KEY UPDATE tipo = VALUES(tipo), payload = VALUES(payload),
            expira_en = VALUES(expira_en), actualizado_en = CURRENT_TIMESTAMP
    `, [chatId, tipo, JSON.stringify(payload), ttlSegundos]);
}

async function guardarConversacion(query, chatKey, contexto) {
    const payload = { ...contexto, ultimaActividad: Date.now() };
    await guardarSesion(query, chatKey, "conversacion", payload, CONVERSACION_TTL_MS);
}

async function obtenerConversacion(query, chatKey) {
    const contexto = await leerSesion(query, chatKey, "conversacion");
    if (!contexto) return null;
    contexto.ultimaActividad = Date.now();
    await guardarSesion(query, chatKey, "conversacion", contexto, CONVERSACION_TTL_MS);
    return contexto;
}

async function limpiarSesionesExpiradas(query) {
    await query("DELETE FROM whatsapp_sesiones WHERE expira_en <= NOW()");
}

async function eliminarSesion(query, chatId, tipo = "conversacion") {
    await query("DELETE FROM whatsapp_sesiones WHERE chat_id = ? AND tipo = ?", [chatId, tipo]);
}

const COOLDOWN_NO_REGISTRADO_MS = Number(process.env.WHATSAPP_UNREGISTERED_COOLDOWN_MS) || 24 * 60 * 60 * 1000;
const MENSAJE_NO_REGISTRADO = "Este es un canal exclusivo para pacientes registrados de CliniCita. Para vincular tu cuenta, envÃ­a: Vincular <documento> (desde el telÃ©fono registrado) o Vincular <documento> <Ãºltimos 4 dÃ­gitos del telÃ©fono>.";

async function buscarPacienteRemitente(query, telefono, lid) {
    if (lid) {
        const porLid = await query(
            "SELECT paciente_id FROM pacientes WHERE whatsapp_lid = ? LIMIT 1",
            [lid]
        );
        if (porLid.length) return porLid[0];
    }
    const numero = normalizarTelefono(telefono);
    if (!numero) return null;
    const pacientes = await query(
        "SELECT paciente_id, telefono_whatsapp FROM pacientes WHERE telefono_whatsapp IS NOT NULL AND telefono_whatsapp <> ''"
    );
    return pacientes.find((paciente) => telefonosCoinciden(paciente.telefono_whatsapp, numero)) || null;
}

async function informarRemitenteNoRegistrado(query, msg, chatId) {
    const aviso = await leerSesion(query, chatId, "conversacion");
    if (aviso?.estado === "remitente_no_registrado") return;
    await msg.reply(MENSAJE_NO_REGISTRADO);
    await guardarSesion(query, chatId, "conversacion", { estado: "remitente_no_registrado", timestamp: Date.now() }, COOLDOWN_NO_REGISTRADO_MS);
}

function limpiarTelefono(telefono) {
    let numero = String(telefono || "").replace(/[^0-9]/g, "");
    if (numero.startsWith("00")) numero = numero.slice(2);
    const codigoPais = String(process.env.WHATSAPP_COUNTRY_CODE || "57").replace(/[^0-9]/g, "");
    if (numero.length === 10 && codigoPais) numero = `${codigoPais}${numero}`;
    return numero;
}

async function enviarWhatsApp(client, query, { pacienteId, citaId, telefono, mensaje }) {
    const numero = limpiarTelefono(telefono);
    if (!numero || !pacienteId || !citaId) return false;

    try {
        const autorizados = await query(`
            SELECT p.telefono_whatsapp
            FROM pacientes p
            JOIN citas c ON c.paciente_id = p.paciente_id
            WHERE p.paciente_id = ?
              AND c.cita_id = ?
              AND c.estado IN ('Pendiente', 'Confirmada')
        `, [pacienteId, citaId]);
        const autorizado = autorizados[0]
            && telefonosCoinciden(autorizados[0].telefono_whatsapp, numero);
        if (!autorizado) {
            console.warn(`Mensaje omitido: el nÃºmero no pertenece al paciente autorizado para la cita ${citaId}`);
            return false;
        }

        const contacto = await client.getNumberId(numero);
        if (!contacto) {
            console.warn(`WhatsApp no tiene un usuario registrado para el nÃºmero ${numero}`);
            return false;
        }

        await client.sendMessage(contacto._serialized, mensaje);
        return true;
    } catch (error) {
        console.warn(`No se pudo enviar WhatsApp a ${numero}: ${error.message}`);
        return false;
    }
}

async function obtenerTelefonoEntrante(client, msg) {
    const contacto = await msg.getContact().catch(() => null);
    const telefonoFormateado = contacto?.getFormattedNumber
        ? await contacto.getFormattedNumber().catch(() => "")
        : "";
    let candidato = contacto?.number || telefonoFormateado;

    // Si msg.from es un nÃºmero de WhatsApp tradicional (@c.us o @s.whatsapp.net), extraerlo si no hay candidato
    if (!candidato && msg.from && (String(msg.from).endsWith("@c.us") || String(msg.from).endsWith("@s.whatsapp.net"))) {
        candidato = String(msg.from).split("@")[0];
    }

    if (candidato && !String(msg.from).endsWith("@lid")) return candidato;

    if (!String(msg.from).endsWith("@lid") || !client.pupPage) return candidato || "";

    const telefonoMapeado = await client.pupPage.evaluate(async (lid) => {
        const wid = window.Store?.WidFactory?.createWid(lid);
        const resolvers = [
            window.Store?.LidUtils?.getPhoneNumber,
            window.Store?.LidPnMappingUtils?.getPhoneNumber,
            window.Store?.LidPnMappingUtils?.getPnForLid,
            window.Store?.LidMapping?.getPhoneNumber
        ].filter(Boolean);

        for (const resolver of resolvers) {
            try {
                const resultado = await resolver(wid);
                const numero = resultado?.user || resultado?.number || resultado?._serialized;
                if (numero && !String(numero).includes("@lid")) return numero;
            } catch (error) {
                // WhatsApp cambia estos mÃ³dulos internos con frecuencia.
            }
        }
        return "";
    }, msg.from).catch(() => "");

    return telefonoMapeado || "";
}

async function puedeResponderEnPruebas(query, telefono, lid, consulta = "") {
    if (!ONLY_REMINDER_RECIPIENTS) {
        return true;
    }

    const telLimpio = normalizarTelefono(telefono);
    const remitenteKey = telLimpio || lid || "";

    // 1. Validar autorización persistida (24 h) para este remitente.
    if (remitenteKey) {
        const autorizacion = await leerSesion(query, remitenteKey, "autorizacion");
        if (autorizacion && Date.now() - Number(autorizacion.timestamp) <= VENTANA_VALIDACION_REMINDER_MS) {
            return true;
        }
    }

    if (telLimpio && telLimpio.length >= 10) {
        const remitenteUltimosDigitos = telLimpio.slice(-10);
        const autorizaciones = await query(`
            SELECT chat_id, payload FROM whatsapp_sesiones
            WHERE tipo = 'autorizacion' AND expira_en > NOW()
        `);
        for (const fila of autorizaciones) {
            const telefonoAutorizado = String(fila.chat_id);
            if (telefonoAutorizado.slice(-10) === remitenteUltimosDigitos) return true;
        }
    }

    // 2. Validar cita activa o recordatorio asociado antes de crear sesión o invocar IA.
    const citaAutorizada = await obtenerCitaAutorizada(query, telefono, lid);
    if (citaAutorizada) {
        if (remitenteKey) {
            await guardarSesion(query, remitenteKey, "autorizacion", { timestamp: Date.now() }, VENTANA_VALIDACION_REMINDER_MS);
        }
        return true;
    }

    debugLog(`[FILTER] Mensaje ignorado de número no autorizado: ${telefono || lid || "desconocido"}`);
    return false;
}

async function obtenerCitaAutorizada(query, telefono, lid) {
    const numero = normalizarTelefono(telefono);
    if (!numero && !lid) return null;

    const filas = await query(`
        SELECT c.cita_id, c.fecha_cita, c.hora_cita, c.estado, c.paciente_id,
               p.nombre_completo AS paciente, p.telefono_whatsapp, p.whatsapp_lid,
               r.recordatorio_id, r.estado_entrega, r.fecha_envio
        FROM pacientes p
        JOIN citas c ON c.paciente_id = p.paciente_id
        LEFT JOIN recordatorios r ON r.cita_id = c.cita_id
        WHERE c.estado IN ('Pendiente', 'Confirmada')
           OR (r.recordatorio_id IS NOT NULL AND r.estado_entrega IN ('Enviado', 'Entregado', 'Pendiente'))
        ORDER BY r.fecha_envio DESC
        LIMIT 500
    `);

    return filas.find((fila) => {
        const mismoLid = lid && fila.whatsapp_lid === lid;
        const mismoTelefono = numero && telefonosCoinciden(fila.telefono_whatsapp, numero);
        return mismoLid || mismoTelefono;
    }) || null;
}

async function obtenerCitaDelUltimoRecordatorio(query, telefono, lid) {
    const numero = normalizarTelefono(telefono);
    if (!numero && !lid) return null;

    const citas = await query(`
        SELECT c.cita_id, c.fecha_cita, c.hora_cita, c.estado, c.paciente_id,
               c.medico_id, p.nombre_completo AS paciente, p.telefono_whatsapp,
               p.whatsapp_lid, m.especialidad, r.fecha_envio
        FROM citas c
        JOIN pacientes p ON p.paciente_id = c.paciente_id
        JOIN medicos m ON m.medico_id = c.medico_id
        JOIN recordatorios r ON r.cita_id = c.cita_id
        WHERE c.estado IN ('Pendiente', 'Confirmada')
          AND c.recordatorio_enviado = 1
          AND r.estado_entrega IN ('Enviado', 'Entregado', 'Pendiente')
          AND r.fecha_envio IS NOT NULL
        ORDER BY r.fecha_envio DESC
        LIMIT 50
    `);

    return citas.find((cita) => {
        const mismoTelefono = numero && telefonosCoinciden(cita.telefono_whatsapp, numero);
        const mismoLid = lid && cita.whatsapp_lid === lid;
        return mismoTelefono || mismoLid;
    }) || null;
}

function fechaCita(cita) {
    const fecha = cita.fecha_cita instanceof Date
        ? cita.fecha_cita.toISOString().slice(0, 10)
        : String(cita.fecha_cita).slice(0, 10);
    const hora = cita.hora_cita instanceof Date
        ? cita.hora_cita.toISOString().slice(11, 19)
        : String(cita.hora_cita).slice(0, 8);
    const resultado = new Date(`${fecha}T${hora}${CLINIC_UTC_OFFSET}`);
    return Number.isNaN(resultado.getTime()) ? null : resultado;
}

function clasificarLocal(consulta) {
    const texto = consulta.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (/\b(cancelar|cancelo|cancela|anular|anulo|anula|eliminar\s+cita|no\s+podre\s+asistir|no\s+voy\s+a\s+ir)\b/.test(texto)) return { intencion: "CANCELAR", sintomas_detalles: "" };
    if (/\b(confirmar|confirmo|confirma|asistire|alli\s+estare|asistencia)\b/.test(texto)) return { intencion: "CONFIRMAR", sintomas_detalles: "" };
    if (/\b(reprogramar|reprograma|reprogramo|reagendar|reagendo|cambiar\s+cita|cambiar\s+(?:la\s+)?fecha|cambiar\s+(?:la\s+)?hora|cambio\s+de\s+cita|mover\s+cita|posponer|aplazar|pasar\s+la\s+cita|postergar)\b/.test(texto)) return { intencion: "REPROGRAMAR", sintomas_detalles: "" };
    if (/\b(dolor|duele|fiebre|tos|sintoma|sintomas|mareo|nausea|malestar|ardor|vomit|diarrea|sangrado|presion|estomago|cabeza|espalda|pecho|garganta|preconsulta)\b/.test(texto)) {
        return { intencion: "SINTOMAS", sintomas_detalles: consulta };
    }
    return { intencion: "OTRO", sintomas_detalles: "" };
}

const INTENCIONES_VALIDAS = new Set(["CONFIRMAR", "CANCELAR", "REPROGRAMAR", "SINTOMAS", "PRECONSULTA", "OTRO"]);

function normalizarClasificacion(resultado) {
    let clasificacion = resultado;
    if (typeof clasificacion === "string") {
        const texto = clasificacion.trim();
        try {
            clasificacion = JSON.parse(texto);
        } catch {
            clasificacion = { intencion: texto };
        }
    }

    if (!clasificacion || typeof clasificacion !== "object") return null;
    let intencion = String(clasificacion.intencion || "").trim().toUpperCase();
    if (intencion === "PRECONSULTA") intencion = "SINTOMAS";
    if (!INTENCIONES_VALIDAS.has(intencion)) return null;
    return {
        intencion,
        sintomas_detalles: typeof clasificacion.sintomas_detalles === "string"
            ? clasificacion.sintomas_detalles.trim()
            : ""
    };
}

async function clasificarConFallback(consulta, clasificarLLM) {
    if (typeof clasificarLLM !== "function") return clasificarLocal(consulta);

    try {
        const resultado = await Promise.race([
            clasificarLLM(consulta),
            new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000))
        ]);
        const clasificacion = normalizarClasificacion(resultado);
        if (clasificacion && clasificacion.intencion !== "OTRO") return clasificacion;
    } catch (error) {
        debugLog(`[OmniRoute] Fallback local: ${error.message}`);
    }
    return clasificarLocal(consulta);
}

function esRespuestaNegativa(texto) {
    return /^(no|nop|no gracias|ninguno|ninguna|esta bien|estÃ¡ bien|correcto|correcta)[.!\s]*$/i.test(texto.trim());
}

function esRespuestaAfirmativa(texto) {
    return /^(si|sÃ­|s[iÃ­] claro|claro|correcto|agregar|cambiar)[.!\s]*$/i.test(texto.trim());
}

// FunciÃ³n que verifica si la consulta del usuario estÃ¡ dentro del dominio permitido
const esSolicitudPermitida = (texto) => {
    const lowered = texto.toLowerCase().trim();

    // Filtro de rechazo estricto: prohibiciones explÃ­citas de recetas directas o temas ajenos flagrantes
    const prohibidos = [
        // 1. Recetas o solicitar medicamentos directos
        /receta\s+m[Ã©e]dica|receta|prescripci[Ã³o]n|pastilla|dosis|f[Ã¡a]rmaco|recomendar\s+pastillas|recetar|qu[Ã©e]\s+(?:puedo|debo|me)\s+tomo?\b/i,
        // 2. Literatura, libros, reseÃ±as o temas culturales
        /libro|literatura|novela|reseÃ±a|cultura|poesÃ­a|autor|cuento|obra\s+literaria|historia\s+del\s+arte/i,
        // 3. Cocina, entretenimiento, pelÃ­culas o trivialidades
        /cocina|receta\s+de\s+cocina|cocinar|pelÃ­cula|cine|entretenimiento|juego|trivialidad|chiste|mÃºsica|serie|actor|actriz|famoso/i,
        // 4. ProgramaciÃ³n, desarrollo de software u otros temas tÃ©cnicos ajenos a la clÃ­nica
        /programaciÃ³n|desarrollo\s+de\s+software|cÃ³digo|javascript|python|sql|html|css|bug|servidor|api|react|node|git|framework|algoritmo/i
    ];

    if (prohibidos.some((p) => p.test(lowered))) {
        return false;
    }

    // Preguntas de seguimiento, dudas de fechas, dÃ­as, confirmaciones, preguntas cortas (<= 60 chars) o con signos de interrogaciÃ³n
    const esPreguntaSeguimiento = /[\?Â¿]|^(maÃ±ana|hoy|ayer|el|la|es|no|si|sÃ­|seguro|cuando|cuÃ¡ndo|a quÃ© hora|a que hora|en serio)\b/i.test(lowered)
        || /\b(maÃ±ana|hoy|lunes|martes|mi[Ã©e]rcoles|jueves|viernes|s[Ã¡a]bado|domingo|\d{1,2})\b/i.test(lowered)
        || lowered.length <= 60;

    if (esPreguntaSeguimiento) {
        return true;
    }

    const patrones = [
        /cita/, /agenda/, /horario/, /horarios/, /ubicaci[Ã³o]n/, /admis[iÃ­]on/, /registro/, /consulta/, /recepcionista/, /agendar/, /programar/, /cancelar cita/, /confirmar cita/, /reagendar/, /reprogramar/, /informaci[Ã³o]n de la cl[Ã­i]nica/, /clÃ­nica/, /clÃ­nicita/, /atenciÃ³n/, /administrativ[oa]/,
        /^(hola|buenas|buenos dÃ­as|buenas tardes|buenas noches|gracias|ayuda)\b/, /qu[Ã©e] puedes hacer/, /c[Ã³o]mo est[Ã¡a]s/, /paciente/, /m[Ã©e]dico/, /doctor/, /s[Ã­i]ntoma/, /preconsulta/,
        /dolor/, /duele/, /fiebre/, /tos/, /mareo/, /n[Ã¡a]usea/, /malestar/, /ardor/, /v[Ã³o]mit/, /diarrea/, /sangrado/, /presi[Ã³o]n/, /est[Ã³o]mago/, /cabeza/, /pecho/, /espalda/, /garganta/, /me siento mal/
    ];
    return patrones.some((p) => p.test(lowered));
};

const mensajeRechazoEstandar = "Como asistente de CliniCita solo puedo orientarte sobre citas, horarios y servicios de la clÃ­nica. Si necesitas ayuda con tus citas, escribe 0 para ver el menÃº principal.";

async function crearClasificadorOmniRoute() {
    if (!process.env.OMNIROUTE_API_KEY) {
        return null;
    }
    try {
        const baseURL = (process.env.OMNIROUTE_BASE_URL || "http://localhost:20128/v1").replace(/\/+$/, "");
        const modelo = process.env.OMNIROUTE_MODEL || "combo-1";
        const cliente = axios.create({
            baseURL,
            headers: {
                Authorization: `Bearer ${process.env.OMNIROUTE_API_KEY}`,
                "Content-Type": "application/json; charset=utf-8"
            },
            timeout: 60000
        });
        debugLog(`[OmniRoute] Habilitada con modelo ${modelo} y base URL ${baseURL}`);
        const extraerTexto = (response) => {
            const contenido = response?.data?.choices?.[0]?.message?.content;
            if (Array.isArray(contenido)) {
                return contenido.map((parte) => parte?.text || "").join("");
            }
            if (typeof contenido !== "string" || !contenido.trim()) {
                throw new Error("OmniRoute devolviÃ³ una respuesta sin contenido");
            }
            return contenido;
        };
        const normalizarResultadoLLM = (resultado) => {
            const clasificacion = normalizarClasificacion(resultado);
            if (!clasificacion) {
                throw new Error("OmniRoute devolviÃ³ una clasificaciÃ³n invÃ¡lida");
            }
            return clasificacion;
        };
        const clasificar = async (consulta) => {
            try {
                debugLog(`[OmniRoute] Clasificando: "${consulta}"`);
                const response = await cliente.post("/chat/completions", {
                    model: modelo,
                    messages: [
                        {
                            role: "system",
                            content: "Eres un clasificador estricto. No diagnostiques, no recomiendes medicamentos y no escribas markdown."
                        },
                        {
                            role: "user",
                            content: `Clasifica este mensaje de un paciente. Responde solo JSON vÃ¡lido con las claves intencion y sintomas_detalles. intencion debe ser CONFIRMAR, CANCELAR, REPROGRAMAR, SINTOMAS u OTRO.
REPROGRAMAR incluye: reprogramar, reagendar, cambiar fecha, cambiar hora, mover cita, posponer, aplazar y pasar la cita.
CANCELAR incluye: cancelar, anular, eliminar cita, no podrÃ© asistir y no voy a ir.
CONFIRMAR incluye: confirmar, asistirÃ©, allÃ­ estarÃ© y confirmo.
SINTOMAS o PRECONSULTA incluye: sÃ­ntomas de preconsulta, dolor, fiebre, malestar, tos, diarrea, etc.
Mensaje: "${consulta}"`
                        }
                    ]
                });
                const resultado = JSON.parse(extraerTexto(response).replace(/```json|```/gi, "").trim());
                const clasificacion = normalizarResultadoLLM(resultado);
                debugLog(`[OmniRoute] ClasificaciÃ³n: ${clasificacion.intencion}`);
                return clasificacion;
            } catch (error) {
                console.error(`[OmniRoute] Error clasificando: ${error.message}`);
                throw error;
            }
        };

        const responder = async (consulta, citasActivas = []) => {
            try {
                // Verificar dominio permitido antes de generar respuesta
                if (!esSolicitudPermitida(consulta)) {
                    return mensajeRechazoEstandar;
                }
                debugLog(`[OmniRoute] Generando respuesta: "${consulta}"`);
                const infoCitas = citasActivas && citasActivas.length > 0
                    ? `\n\n[INFORMACIÃ“N DE CITAS ACTIVAS DEL PACIENTE]:\n` + citasActivas.map(c => `- Cita ID ${c.cita_id}: ${formatoCita(c)} (Estado: ${c.estado})`).join('\n')
                    : `\n\n[INFORMACIÃ“N DE CITAS ACTIVAS]: El paciente no tiene citas activas actualmente.`;

                const response = await cliente.post("/chat/completions", {
                    model: modelo,
                    messages: [
                        {
                            role: "system",
                            content: `Eres el asistente operativo y de gestiÃ³n clÃ­nica exclusivo para CliniCita. Tu dominio de respuesta se restringe estrictamente a: agendamiento de citas, horarios de atenciÃ³n, ubicaciones, procesos de admisiÃ³n y guÃ­a administrativa bÃ¡sica de la clÃ­nica.

REGLAS ESTRICTAS DE SEGURIDAD Y OPERACIONES:
1. ACCIONES DE CITAS: Tienes TERMINANTEMENTE PROHIBIDO afirmar o simular que has cancelado, confirmado, agendado o reprogramado una cita mÃ©dica por tu cuenta. TÃº eres Ãºnicamente un modelo de lenguaje y NO tienes permisos para modificar la base de datos de citas. Si el usuario te pide cancelar, confirmar o reprogramar una cita, debes indicarle claramente que esa acciÃ³n la ejecuta el sistema operativo o guiarlo para escribir '0' o 'MENU' para gestionarla desde el menÃº.
2. DIAGNÃ“STICO Y MEDICAMENTOS: Tienes PROHIBIDO emitir diagnÃ³sticos mÃ©dicos, prescribir tratamientos o sugerir medicamentos o remedios.
3. MANEJO DE SÃNTOMAS: Si el paciente menciona sÃ­ntomas fÃ­sicos (ej. dolor de cabeza, dolor de estÃ³mago, fiebre, malestar), NUNCA le des recetas ni diagnÃ³sticos. AclÃ¡rale con empatÃ­a que como asistente virtual no puedes recetar medicamentos ni diagnosticar, y recomiÃ©ndale registrar sus sÃ­ntomas en su ficha de preconsulta (OpciÃ³n 2 del menÃº) para que su mÃ©dico los revise antes de la consulta, o acudir a urgencias si es una emergencia.
4. TEMAS PROHIBIDOS: Literatura, libros, cocina, entretenimiento, pelÃ­culas, chistes, desarrollo de software o temas ajenos a la clÃ­nica.
Responde con amabilidad pero con firmeza y concisiÃ³n (mÃ¡ximo dos pÃ¡rrafos).${infoCitas}`
                        },
                        { role: "user", content: consulta }
                    ]
                });
                const texto = extraerTexto(response);
                debugLog("[OmniRoute] Respuesta generada correctamente");
                return texto;
            } catch (error) {
                console.error(`[OmniRoute] Error generando respuesta: ${error.message}`);
                throw error;
            }
        };
                const extraerFechaHora = async (consulta) => {
            try {
                const ref = obtenerFechaHoraActualBogota();
                debugLog(`[OmniRoute] Extrayendo fecha/hora para: "${consulta}" (ref: ${ref.fecha} ${ref.hora})`);
                const response = await cliente.post("/chat/completions", {
                    model: modelo,
                    messages: [
                        {
                            role: "system",
                            content: `Eres un extractor estricto de fecha y hora para agendamiento de citas mÃ©dicas en la zona horaria America/Bogota (UTC-05:00).
Fecha y hora de referencia actual en BogotÃ¡ (Colombia): ${ref.fecha} ${ref.hora}.
Hoy es ${ref.fecha}. MaÃ±ana es ${desplazarDiasBogota(ref.fecha, 1)}.
Extrae o calcula la fecha y hora a la que el usuario quiere reprogramar o agendar su cita mÃ©dica.
Responde ÃšNICAMENTE un JSON vÃ¡lido con las claves "fecha" (formato "AAAA-MM-DD") y "hora" (formato "HH:MM:SS" en 24 horas).
Si la consulta no contiene una fecha y hora identificables, responde: {"fecha": null, "hora": null}.
No agregues explicaciones ni markdown.`
                        },
                        { role: "user", content: consulta }
                    ]
                });
                const raw = extraerTexto(response).replace(/```json|```/gi, "").trim();
                const parseado = JSON.parse(raw);
                if (parseado && parseado.fecha && parseado.hora) {
                    const normHora = normalizarHora(parseado.hora);
                    if (normHora && /^\d{4}-\d{2}-\d{2}$/.test(parseado.fecha)) {
                        return { fecha: parseado.fecha, hora: normHora };
                    }
                }
                return null;
            } catch (error) {
                debugLog(`[OmniRoute] Error en extraerFechaHora: ${error.message}`);
                return null;
            }
        };
        return { clasificar, responder, extraerFechaHora };
    } catch (error) {
        console.error("[OmniRoute] No disponible; se usarÃ¡ el clasificador local:", error.message);
        return null;
    }
}
async function crearClasificadorGemini() {
    if (!process.env.GEMINI_API_KEY) return null;
    try {
        const { GoogleGenAI } = require("@google/genai");
        const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
        const modelo = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
        debugLog(`[Gemini] Habilitada con modelo ${modelo}`);

        const clasificar = async (consulta) => {
            try {
                debugLog(`[Gemini] Clasificando: "${consulta}"`);
                const response = await ai.models.generateContent({
                    model: modelo,
                    contents: `Clasifica este mensaje de un paciente. Responde solo JSON vÃ¡lido con las claves intencion y sintomas_detalles. intencion debe ser CONFIRMAR, CANCELAR, REPROGRAMAR, SINTOMAS u OTRO.\nREPROGRAMAR incluye: reprogramar, reagendar, cambiar fecha, cambiar hora, mover cita, posponer, aplazar y pasar la cita.\nCANCELAR incluye: cancelar, anular, eliminar cita, no podrÃ© asistir y no voy a ir.\nCONFIRMAR incluye: confirmar, asistirÃ©, allÃ­ estarÃ© y confirmo.\nSINTOMAS o PRECONSULTA incluye: sÃ­ntomas de preconsulta, dolor, fiebre, malestar, tos, diarrea, etc.\nMensaje: "${consulta}"`,
                    config: {
                        systemInstruction: "Eres un clasificador estricto. No diagnostiques, no recomiendes medicamentos y no escribas markdown."
                    }
                });
                const texto = typeof response.text === "function" ? response.text() : response.text;
                const resultado = JSON.parse(String(texto).replace(/```json|```/gi, "").trim());
                const clasificacion = normalizarClasificacion(resultado);
                if (!clasificacion) throw new Error("Gemini devolviÃ³ una clasificaciÃ³n invÃ¡lida");
                debugLog(`[Gemini] ClasificaciÃ³n: ${clasificacion.intencion}`);
                return clasificacion;
            } catch (error) {
                console.error(`[Gemini] Error clasificando: ${error.message}`);
                throw error;
            }
        };

        const responder = async (consulta, citasActivas = []) => {
            if (!esSolicitudPermitida(consulta)) return mensajeRechazoEstandar;
            const infoCitas = citasActivas && citasActivas.length > 0
                ? `\n\n[CITAS ACTIVAS]:\n` + citasActivas.map(c => `- Cita ID ${c.cita_id}: ${formatoCita(c)} (${c.estado})`).join('\n')
                : `\n\n[CITAS ACTIVAS]: El paciente no tiene citas activas actualmente.`;

            const response = await ai.models.generateContent({
                model: modelo,
                contents: consulta,
                config: {
                    systemInstruction: `Eres el asistente operativo y de gestiÃ³n clÃ­nica exclusivo para CliniCita. Te limitas a agendamiento, horarios, ubicaciones y admisiÃ³n bÃ¡sica. Prohibido diagnosticar, formular recetas o simular que modificaste la BD de citas.${infoCitas}`
                }
            });
            const texto = typeof response.text === "function" ? response.text() : response.text;
            return String(texto);
        };

        const extraerFechaHora = async (consulta) => {
            try {
                const ref = obtenerFechaHoraActualBogota();
                const response = await ai.models.generateContent({
                    model: modelo,
                    contents: consulta,
                    config: {
                        systemInstruction: `Extractor de fecha/hora para citas (America/Bogota). Hoy: ${ref.fecha} ${ref.hora}. Responde solo JSON: {"fecha":"AAAA-MM-DD","hora":"HH:MM:SS"} o {"fecha":null,"hora":null}.`
                    }
                });
                const raw = String(typeof response.text === "function" ? response.text() : response.text).replace(/```json|```/gi, "").trim();
                const parseado = JSON.parse(raw);
                if (parseado && parseado.fecha && parseado.hora) {
                    const normHora = normalizarHora(parseado.hora);
                    if (normHora && /^\d{4}-\d{2}-\d{2}$/.test(parseado.fecha)) {
                        return { fecha: parseado.fecha, hora: normHora };
                    }
                }
                return null;
            } catch (error) {
                return null;
            }
        };

        return { clasificar, responder, extraerFechaHora };
    } catch (error) {
        console.error("[Gemini] No disponible; se intentarÃ¡ OmniRoute o clasificador local:", error.message);
        return null;
    }
}

async function crearClasificador() {
    if (process.env.GEMINI_API_KEY) {
        const gemini = await crearClasificadorGemini();
        if (gemini) return gemini;
    }
    if (process.env.OMNIROUTE_API_KEY) {
        const omni = await crearClasificadorOmniRoute();
        if (omni) return omni;
    }
    console.warn("[Clasificador IA] Deshabilitado: sin GEMINI_API_KEY ni OMNIROUTE_API_KEY");
    return null;
}


function limpiarBloqueosSession(authDir) {
    try {
        if (!fs.existsSync(authDir)) return;
        const limpiarLocksRecursivo = (dir) => {
            let entries;
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    limpiarLocksRecursivo(fullPath);
                } else if (
                    entry.name.startsWith("Singleton") ||
                    entry.name === "LOCK" ||
                    entry.name.endsWith(".lock") ||
                    entry.name === "DevToolsActivePort"
                ) {
                    try {
                        fs.unlinkSync(fullPath);
                        debugLog(`[WhatsApp] Archivo de bloqueo eliminado: ${fullPath}`);
                    } catch (e) {
                        // Ignorar si estÃ¡ en uso
                    }
                }
            }
        };
        limpiarLocksRecursivo(authDir);
    } catch (error) {
        debugLog(`[WhatsApp] No se pudieron limpiar algunos bloqueos de sesiÃ³n: ${error.message}`);
    }
}

async function iniciarWhatsApp({ query, db = conexion }) {
    if (process.env.ENABLE_WHATSAPP !== "true") {
        console.log("WhatsApp desactivado. Usa ENABLE_WHATSAPP=true para activarlo.");
        return null;
    }

    let Client;
    let LocalAuth;
    let qrcode;
    try {
        ({ Client, LocalAuth } = require("whatsapp-web.js"));
        qrcode = require("qrcode-terminal");
    } catch (error) {
        console.error("No se pudo cargar WhatsApp. Instala whatsapp-web.js y qrcode-terminal:", error.message);
        return null;
    }

    const omniRoute = process.env.ENABLE_WHATSAPP_CHATBOT === "true"
        ? await crearClasificador()
        : null;
    let chromePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    if (!chromePath || !fs.existsSync(chromePath)) {
        const commonPaths = [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome"
        ];
        for (const p of commonPaths) {
            if (fs.existsSync(p)) {
                chromePath = p;
                break;
            }
        }
    }
    if (!chromePath || !fs.existsSync(chromePath)) {
        try {
            const pupExecutable = require("puppeteer").executablePath();
            if (pupExecutable && fs.existsSync(pupExecutable)) {
                chromePath = pupExecutable;
            }
        } catch (error) {
            debugLog(`[WhatsApp] No se pudo obtener Chromium de Puppeteer: ${error.message}`);
        }
    }
    const intentos = Math.max(1, Number(process.env.WHATSAPP_INIT_RETRIES) || 3);
    const tiempoEspera = Math.max(30, Number(process.env.WHATSAPP_INIT_TIMEOUT_SECONDS) || 45) * 1000;
    let cronIniciado = false;

    const sessionDataPath = path.resolve(process.env.WWEBJS_DATA_PATH || path.join(__dirname, "..", ".wwebjs_auth"));
    const sessionDir = path.join(sessionDataPath, "session-clinicita");
    limpiarBloqueosSession(sessionDataPath);
    limpiarBloqueosSession(path.resolve("./.wwebjs_auth"));

    const localCacheDir = path.join(__dirname, "..", ".wwebjs_cache");
    const hasLocalVersion = fs.existsSync(path.join(localCacheDir, "2.3000.1052682108.html"));
    const webVersionCacheConfig = hasLocalVersion
        ? {
            type: "local",
            path: localCacheDir
        }
        : {
            type: "remote",
            remotePath: "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html",
            strict: false
        };
    const webVersion = hasLocalVersion ? "2.3000.1052682108" : "2.3000.1052669929-alpha";

    for (let intentoActual = 1; intentoActual <= intentos; intentoActual += 1) {
        let client;
        try {
            console.log(`[WhatsApp] Inicializando cliente (intento ${intentoActual}/${intentos})...`);
            client = new Client({
                authStrategy: new LocalAuth({ clientId: "clinicita", dataPath: sessionDataPath }),
                webVersionCache: webVersionCacheConfig,
                webVersion: webVersion,
                puppeteer: {
                    ...(chromePath && fs.existsSync(chromePath) ? { executablePath: chromePath } : {}),
                    headless: true,
                    args: [
                        "--no-sandbox",
                        "--disable-setuid-sandbox",
                        "--disable-dev-shm-usage",
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--disable-gpu",
                        "--disable-accelerated-2d-canvas",
                        "--disable-infobars",
                        "--window-size=1280,800",
                        "--disable-breakpad",
                        "--disable-component-update",
                        "--disable-domain-reliability",
                        "--disable-features=AudioServiceOutOfProcess,Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints",
                        "--disable-ipc-flooding-protection",
                        "--disable-renderer-backgrounding",
                        "--enable-features=NetworkService,NetworkServiceInProcess",
                        "--mute-audio"
                    ],
                    handleSIGINT: false,
                    handleSIGTERM: false,
                    handleSIGHUP: false
                }
            });

            let listo = false;
            let temporizadorListo;
            const listoPromise = new Promise((resolve, reject) => {
                temporizadorListo = setTimeout(() => {
                    reject(new Error(`WhatsApp no llegÃ³ a ready despuÃ©s de ${tiempoEspera / 1000} segundos (timeout de conexiÃ³n)`));
                }, tiempoEspera);
                client.once("ready", () => {
                    listo = true;
                    clearTimeout(temporizadorListo);
                    resolve();
                });
                client.once("auth_failure", (mensaje) => {
                    clearTimeout(temporizadorListo);
                    reject(new Error(`FallÃ³ la autenticaciÃ³n de WhatsApp: ${mensaje}`));
                });
                client.once("disconnected", (razon) => {
                    clearTimeout(temporizadorListo);
                    reject(new Error(`WhatsApp se desconectÃ³ durante el inicio: ${razon}`));
                });
            });

            client.on("qr", (qr) => {
                console.log("\n=== QR DE WHATSAPP ===");
                console.log("EscanÃ©alo desde WhatsApp > Dispositivos vinculados:");
                qrcode.generate(qr, { small: true }, (codigo) => console.log(codigo));
                console.log("=== FIN QR DE WHATSAPP ===\n");
            });
            client.on("loading_screen", (porcentaje, mensaje) => {
                console.log(`[WhatsApp] Cargando ${porcentaje}%: ${mensaje}`);
            });
            client.on("authenticated", () => {
                console.log("[WhatsApp] Autenticado correctamente; esperando que WhatsApp Web termine de cargar...");
            });
            client.on("ready", () => {
                if (cronIniciado) return;
                cronIniciado = true;
                console.log("[WhatsApp] Bot de WhatsApp listo y operando.");
                cron.schedule("* * * * *", () => enviarRecordatorios({ client, query }).catch((error) => console.error("Error en recordatorios:", error.message)));
            });
            client.on("auth_failure", (mensaje) => console.error("[WhatsApp] FallÃ³ la autenticaciÃ³n:", mensaje));
            client.on("change_state", (estado) => console.log(`[WhatsApp] Estado cambiado: ${estado}`));
            client.on("disconnected", (razon) => console.warn("[WhatsApp] Desconectado:", razon));
            client.on("error", (error) => console.error("[WhatsApp] Error interno:", error.message));

            client.on("message", async (msg) => {
                if (msg.fromMe || msg.type !== "chat" || !msg.body || !msg.body.trim()) return;
                if (msg.from === "status@broadcast" || String(msg.from || "").endsWith("@g.us")) return;
                const consulta = msg.body.trim();
                debugLog(`Mensaje recibido de: ${msg.from} Contenido: ${msg.body}`);
                try {
                    const lid = String(msg.from).endsWith("@lid") ? msg.from : null;
                    const telefono = await obtenerTelefonoEntrante(client, msg);

                    // En modo estricto el filtro debe ejecutarse antes de sesiones, menús o IA.
                    if (ONLY_REMINDER_RECIPIENTS) {
                        const autorizado = await obtenerCitaAutorizada(query, telefono, lid);
                        if (!autorizado) {
                            debugLog(`[FILTER] Mensaje ignorado de número no autorizado: ${telefono || lid || msg.from}`);
                            return;
                        }
                    } else {
                        const paciente = await buscarPacienteRemitente(query, telefono, lid);
                        if (!paciente) {
                            debugLog(`[FILTER] Mensaje ignorado de número no registrado: ${telefono || lid || msg.from}`);
                            return;
                        }
                    }

                    await procesarMensaje({ client, msg, consulta, query, db, clasificar: omniRoute?.clasificar, responder: omniRoute?.responder, extraerFechaHora: omniRoute?.extraerFechaHora });
                } catch (error) {
                    console.error("Error procesando mensaje de WhatsApp:", error.message);
                    await msg.reply("Lo siento, ocurriÃ³ un error interno procesando tu solicitud. Escribe 0 para volver al menÃº principal.").catch(() => {});
                }
            });

            const initPromise = client.initialize();
            initPromise.catch((err) => {
                debugLog(`[WhatsApp] client.initialize() error: ${err.message}`);
            });

            await Promise.race([
                initPromise,
                listoPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout de inicializaciÃ³n")), tiempoEspera))
            ]);
            await listoPromise;

            if (listo) return client;
        } catch (error) {
            console.error(`[WhatsApp] Intento ${intentoActual}/${intentos} fallido: ${error.message}`);
            if (client) {
                try {
                    await client.destroy();
                } catch (destroyErr) {
                    debugLog(`[WhatsApp] Error destruyendo cliente: ${destroyErr.message}`);
                }
            }

            if (intentoActual < intentos) {
                console.log("[WhatsApp] Reintentando inicializaciÃ³n en 4 segundos...");
                await new Promise((resolve) => setTimeout(resolve, 4000));
            } else {
                console.warn("[WhatsApp] Se agotaron los reintentos. Limpiando sesiÃ³n corrupta automÃ¡ticamente...");
                try {
                    if (fs.existsSync(sessionDir)) {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                        console.log("[WhatsApp] Carpeta .wwebjs_auth/session-clinicita eliminada por corrupciÃ³n/timeout persistente.");
                    }
                } catch (rmErr) {
                    console.error(`[WhatsApp] No se pudo limpiar la sesiÃ³n automÃ¡ticamente: ${rmErr.message}`);
                }
            }
        }
    }

    console.error("[WhatsApp] QuedÃ³ desactivado despuÃ©s de agotar los reintentos y la limpieza automÃ¡tica.");
    return null;
}

async function obtenerCitasActivas(query, telefonoObj) {
    const telefono = telefonoObj?.telefono || telefonoObj;
    const lid = telefonoObj?.lid;
    const numero = normalizarTelefono(telefono);
    if (!numero && !lid) return [];

    try {
        const filas = await query(`
            SELECT c.cita_id, c.fecha_cita, c.hora_cita, c.estado, c.paciente_id,
                   c.medico_id, p.nombre_completo AS paciente, p.telefono_whatsapp,
                   p.whatsapp_lid, m.especialidad
            FROM citas c
            JOIN pacientes p ON p.paciente_id = c.paciente_id
            JOIN medicos m ON m.medico_id = c.medico_id
            WHERE c.estado IN ('Pendiente', 'Confirmada')
            ORDER BY c.fecha_cita, c.hora_cita
        `);

        if (lid) {
            const citasPorLid = filas.filter((fila) => fila.whatsapp_lid === lid);
            if (citasPorLid.length) return citasPorLid;
        }
        if (!numero) return [];
        return filas.filter((fila) => telefonosCoinciden(fila.telefono_whatsapp, numero));
    } catch (error) {
        console.error("[WhatsApp] Error obteniendo citas activas:", error.message);
        return [];
    }
}

function seleccionarCita(citas, consulta) {
    const indice = Number.parseInt(consulta.match(/^(?:cita\s*)?(\d+)$/i)?.[1] || "", 10);
    return Number.isInteger(indice) && indice > 0 && indice <= citas.length ? citas[indice - 1] : null;
}

function formatoOpcionesCitas(citas) {
    return citas.map((cita, indice) => {
        return `${indice + 1}. ${formatoCita(cita)}`;
    }).join("\n");
}

function formatoCita(cita) {
    const fecha = fechaCita(cita);
    const fechaTexto = fecha
        ? fecha.toLocaleString("es-CO", { timeZone: CLINIC_TIMEZONE, dateStyle: "medium", timeStyle: "short" })
        : `${cita.fecha_cita} ${cita.hora_cita}`;
    return `${fechaTexto} - ${cita.especialidad}`;
}

async function asegurarRecordatorio(query, citaId) {
    await query(`
        INSERT INTO recordatorios (cita_id, canal_envio, estado_entrega)
        SELECT ?, 'WhatsApp', 'Pendiente'
        WHERE NOT EXISTS (SELECT 1 FROM recordatorios WHERE cita_id = ?)
    `, [citaId, citaId]);
}

async function vincularLid(query, lid, consulta, telefono) {
    // Formato aceptado:
    //   "Vincular <documento>"              â†’ valida documento + telÃ©fono entrante
    //   "Vincular <documento> <ultimos4>"   â†’ valida documento + Ãºltimos 4 dÃ­gitos
    // El path de solo 4 dÃ­gitos fue eliminado por riesgo de suplantaciÃ³n de identidad.
    const coincidenciaConPin = consulta.match(/^vincular\s+(\d{5,20})\s+(\d{4})$/i);
    const coincidenciaGenerica = consulta.match(/^vincular\s+(\d{5,20})$/i);

    if (!coincidenciaConPin && !coincidenciaGenerica) return false;

    const documento = coincidenciaConPin?.[1] || coincidenciaGenerica?.[1];
    const ultimosCuatroPin = coincidenciaConPin?.[2];

    const pacientes = await query(
        `SELECT paciente_id, nombre_completo, telefono_whatsapp
         FROM pacientes
         WHERE documento_id = ?
         LIMIT 1`,
        [documento]
    );

    const paciente = pacientes[0];

    if (!paciente) {
        return "invalido";
    }

    const telPacienteRegistrado = limpiarTelefono(paciente.telefono_whatsapp);

    if (ultimosCuatroPin) {
        // Modo "documento + pin": validar que los Ãºltimos 4 dÃ­gitos del telÃ©fono registrado coincidan
        if (telPacienteRegistrado.slice(-4) !== ultimosCuatroPin) {
            return "invalido";
        }
    } else {
        // Modo "solo documento": validar que el nÃºmero entrante coincida con el registrado
        const telEntrante = limpiarTelefono(telefono);
        if (!telEntrante || telPacienteRegistrado !== telEntrante) {
            return "invalido";
        }
    }

    if (String(lid).endsWith("@lid")) {
        await query("UPDATE pacientes SET whatsapp_lid = ? WHERE paciente_id = ?", [lid, paciente.paciente_id]);
        debugLog(`[WhatsApp] LID ${lid} vinculado al paciente ${paciente.paciente_id} (${paciente.nombre_completo})`);
    }
    return paciente.nombre_completo;
}

function identificarCitaEnTexto(citas, texto) {
    if (!Array.isArray(citas) || citas.length === 0) return null;
    if (citas.length === 1) return citas[0];

    const textoLimpio = String(texto || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

    // 1. Coincidencia por ID de cita explÃ­cito (ej: "cita 15", "id 15", "#15")
    const matchId = textoLimpio.match(/(?:cita|id|#)\s*[:#]?\s*(\d+)/i);
    if (matchId) {
        const idBuscado = Number.parseInt(matchId[1], 10);
        const encontradaPorId = citas.find(c => Number(c.cita_id) === idBuscado);
        if (encontradaPorId) return encontradaPorId;
    }

    // 2. Coincidencia por Ã­ndice numÃ©rico u ordinal (ej: "la primera", "opciÃ³n 1", "cita 1")
    const ordinales = { primera: 1, primero: 1, segunda: 2, segundo: 2, tercera: 3, tercero: 3, cuarta: 4, cuarto: 4 };
    for (const [palabra, idx] of Object.entries(ordinales)) {
        if (new RegExp(`\\b${palabra}\\b`, "i").test(textoLimpio) && citas[idx - 1]) {
            return citas[idx - 1];
        }
    }
    const matchIndice = textoLimpio.match(/^(?:opcion|cita|numero|#)?\s*(\d+)$/i) || textoLimpio.match(/\b(?:opcion|numero)\s*(\d+)\b/i);
    if (matchIndice) {
        const idx = Number.parseInt(matchIndice[1], 10);
        if (idx >= 1 && idx <= citas.length) return citas[idx - 1];
    }

    // 3. Coincidencia por especialidad
    const porEspecialidad = citas.filter((c) => {
        const esp = String(c.especialidad || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        if (!esp) return false;
        if (textoLimpio.includes(esp)) return true;
        const raices = esp.split(/\s+/).filter(w => w.length > 4);
        return raices.some(r => textoLimpio.includes(r));
    });
    if (porEspecialidad.length === 1) return porEspecialidad[0];

    // 4. Coincidencia por fecha (YYYY-MM-DD)
    const porFecha = citas.filter((c) => {
        const fStr = String(c.fecha_cita || "").slice(0, 10);
        return fStr && textoLimpio.includes(fStr);
    });
    if (porFecha.length === 1) return porFecha[0];

    return null;
}

function obtenerFechaHoraActualBogota() {
    const ahora = new Date();
    const formateador = new Intl.DateTimeFormat("en-CA", {
        timeZone: CLINIC_TIMEZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
    });
    const partes = formateador.formatToParts(ahora);
    const valores = {};
    for (const p of partes) valores[p.type] = p.value;
    const fecha = `${valores.year}-${valores.month}-${valores.day}`;
    const hora = `${valores.hour}:${valores.minute}:${valores.second}`;
    return { fecha, hora, iso: `${fecha}T${hora}${CLINIC_UTC_OFFSET}` };
}

function desplazarDiasBogota(fechaBogotaStr, dias) {
    const [y, m, d] = fechaBogotaStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + dias, 12, 0, 0));
    const yyyy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
}

function normalizarHora(horaRaw, ampmRaw) {
    if (!horaRaw) return null;
    const partes = String(horaRaw).trim().split(":");
    if (partes.length < 2) return null;
    let h = Number.parseInt(partes[0], 10);
    const m = Number.parseInt(partes[1], 10);
    const s = partes[2] ? Number.parseInt(partes[2], 10) : 0;
    if (Number.isNaN(h) || Number.isNaN(m) || Number.isNaN(s)) return null;

    if (ampmRaw) {
        const ampm = String(ampmRaw).toLowerCase().replace(/[\.\s]/g, "");
        if (ampm === "pm" && h < 12) h += 12;
        if (ampm === "am" && h === 12) h = 0;
    }

    if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function extraerHoraLocal(texto) {
    if (typeof texto !== "string" || !texto.trim()) return null;
    const horaRegex = /(?:(?:a\s+las?|las?)\s+)?(\b\d{1,2}:\d{2}(?::\d{2})?)\s*(am|pm|a\.m\.|p\.m\.)?\b/i;
    const matchHora = texto.trim().match(horaRegex);
    return matchHora ? normalizarHora(matchHora[1], matchHora[2]) : null;
}

function extraerFechaLocal(texto) {
    if (typeof texto !== "string" || !texto.trim()) return null;
    const textoLimpio = texto.trim();
    const isoRegex = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/;
    const matchIso = textoLimpio.match(isoRegex);
    if (matchIso) {
        return `${matchIso[1]}-${matchIso[2].padStart(2, "0")}-${matchIso[3].padStart(2, "0")}`;
    }

    const dmyRegex = /\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/;
    const matchDmy = textoLimpio.match(dmyRegex);
    if (matchDmy) {
        return `${matchDmy[3]}-${matchDmy[2].padStart(2, "0")}-${matchDmy[1].padStart(2, "0")}`;
    }

    const ref = obtenerFechaHoraActualBogota();
    if (/\bdentro\s+de\s+24\s+horas\b/i.test(textoLimpio)) return desplazarDiasBogota(ref.fecha, 1);
    if (/\bpasado\s+maÃ±ana\b/i.test(textoLimpio)) return desplazarDiasBogota(ref.fecha, 2);
    if (/\bmaÃ±ana\b/i.test(textoLimpio)) return desplazarDiasBogota(ref.fecha, 1);
    if (/\bhoy\b/i.test(textoLimpio)) return ref.fecha;

    const diaMatch = textoLimpio.match(/\b(?:el\s+)?(?:proximo\s+|prÃ³ximo\s+|este\s+)?(lunes|martes|mi[eÃ©]rcoles|jueves|viernes|s[aÃ¡]bado|domingo)\b/i);
    if (diaMatch) {
        const rawNombre = diaMatch[1].toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const diasMapa = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6 };
        const targetDia = diasMapa[rawNombre];
        if (targetDia !== undefined) {
            const [y, m, d] = ref.fecha.split("-").map(Number);
            const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
            const diaHoy = dt.getUTCDay();
            let diff = targetDia - diaHoy;
            if (diff <= 0) diff += 7;
            return desplazarDiasBogota(ref.fecha, diff);
        }
    }
    return null;
}

function extraerFechaHoraLocal(texto) {
    const fecha = extraerFechaLocal(texto);
    const hora = extraerHoraLocal(texto);
    if (fecha && hora) {
        return { fecha, hora };
    }
    return null;
}

async function resolverFechaHoraConFallback(consulta, extractorLLM) {
    const local = extraerFechaHoraLocal(consulta);
    if (local && local.fecha && local.hora) return local;

    if (typeof extractorLLM === "function") {
        try {
            const llmRes = await Promise.race([
                extractorLLM(consulta),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 4000))
            ]);
            if (llmRes && llmRes.fecha && llmRes.hora) {
                const normHora = normalizarHora(llmRes.hora);
                if (normHora) return { fecha: llmRes.fecha, hora: normHora };
            }
        } catch (err) {
            debugLog(`[OmniRoute] Fallback extractor fecha/hora local: ${err.message}`);
        }
    }
    return local;
}

async function ejecutarReprogramacionCita({ query, client, msg, chatKey, cita, fechaStr, horaStr }) {
    const horaNorm = normalizarHora(horaStr) || horaStr;
    const fechaHoraDeseada = new Date(`${fechaStr}T${horaNorm}${CLINIC_UTC_OFFSET}`);

    if (Number.isNaN(fechaHoraDeseada.getTime())) {
        await msg.reply("La fecha u hora ingresada no es vÃ¡lida. Por favor indÃ­cala en formato AAAA-MM-DD HH:MM (por ejemplo: 2026-11-17 9:30 o maÃ±ana a las 9:30 am) o escribe 0 para volver al menÃº.");
        return false;
    }

    if (fechaHoraDeseada <= new Date()) {
        await msg.reply("La fecha y hora ingresadas ya pasaron. Por favor indica una fecha y hora futura (por ejemplo: 2026-11-17 09:30) o escribe 0 para volver al menÃº.");
        return false;
    }

    const medicoId = cita?.medico_id;
    if (medicoId) {
        const solapadas = await query(
            "SELECT cita_id FROM citas WHERE medico_id = ? AND fecha_cita = ? AND hora_cita = ? AND estado IN ('Pendiente', 'Confirmada') AND cita_id != ?",
            [medicoId, fechaStr, horaNorm, cita.cita_id]
        );
        if (solapadas.length > 0) {
            await msg.reply("El especialista ya tiene una cita asignada en ese horario. Por favor indica otra fecha u hora (ejemplo: 2026-11-17 10:30) o escribe 0 para volver.");
            return false;
        }
    }

    const resReprog = await query(
        "UPDATE citas SET fecha_cita = ?, hora_cita = ?, motivo = LEFT(CONCAT(COALESCE(motivo, ''), ' | Reprogramada por WhatsApp'), 255) WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')",
        [fechaStr, horaNorm, cita.cita_id]
    );

    if (resReprog.affectedRows > 0) {
        await reasignarCupoListaEspera(conexion, cita, client).catch(err => console.error("[ListaEspera] Error en reasignaciÃ³n:", err.message));
        await msg.reply(`Â¡Cita reprogramada exitosamente para el ${fechaStr} a las ${horaNorm}!`);
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await mostrarMenuPrincipal(msg);
        return true;
    } else {
        await msg.reply("No fue posible reprogramar la cita en este momento (la cita ya no se encuentra activa).");
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await mostrarMenuPrincipal(msg);
        return false;
    }
}

async function operarConfirmacion({ query, telefono, lid, chatKey, consulta, msg }) {
    const telRemitenteLimpio = normalizarTelefono(telefono);
    const autorizacion = telRemitenteLimpio ? await leerSesion(query, telRemitenteLimpio, "autorizacion") : null;
    const autorizadoPorRecordatorio = Boolean(autorizacion && Date.now() - Number(autorizacion.timestamp) <= VENTANA_VALIDACION_REMINDER_MS);

    let cita = autorizadoPorRecordatorio ? await obtenerCitaDelUltimoRecordatorio(query, telefono, lid) : null;
    const citasActivas = await obtenerCitasActivas(query, { telefono, lid });

    if (!cita) {
        if (!citasActivas.length) {
            await msg.reply("No encontramos ninguna cita activa para confirmar. Escribe 0 para ver el menÃº principal.");
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
            return;
        }
        if (citasActivas.length === 1) {
            cita = citasActivas[0];
        } else {
            cita = identificarCitaEnTexto(citasActivas, consulta);
            if (!cita) {
                await guardarConversacion(query, chatKey, { paso: "ia_seleccion_accion", accion: "CONFIRMAR", citasActivas, telefono, lid });
                const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
                await msg.reply(`Tienes varias citas activas. Â¿CuÃ¡l de ellas deseas confirmar?\n${textoCitas}\n\nResponde con el nÃºmero de la cita (o 0 para regresar al menÃº principal).`);
                return;
            }
        }
    }

    const res = await query("UPDATE citas SET estado = 'Confirmada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [cita.cita_id]);
    await query("UPDATE recordatorios SET respuesta_paciente = 1, estado_entrega = 'Entregado' WHERE cita_id = ?", [cita.cita_id]);

    if (res.affectedRows > 0) {
        await msg.reply(`Â¡Cita del ${formatoCita(cita)} confirmada exitosamente en el sistema! Gracias por usar CliniCita.`);
    } else {
        await msg.reply("La cita no se pudo confirmar o ya no se encuentra en estado pendiente.");
    }
    await guardarConversacion(query, chatKey, { paso: "menu_principal" });
    await mostrarMenuPrincipal(msg);
}

async function operarCancelacion({ query, telefono, lid, chatKey, consulta, msg, client }) {
    const telRemitenteLimpio = normalizarTelefono(telefono);
    const autorizacion = telRemitenteLimpio ? await leerSesion(query, telRemitenteLimpio, "autorizacion") : null;
    const autorizadoPorRecordatorio = Boolean(autorizacion && Date.now() - Number(autorizacion.timestamp) <= VENTANA_VALIDACION_REMINDER_MS);

    let cita = autorizadoPorRecordatorio ? await obtenerCitaDelUltimoRecordatorio(query, telefono, lid) : null;
    const citasActivas = await obtenerCitasActivas(query, { telefono, lid });

    if (!cita) {
        if (!citasActivas.length) {
            await msg.reply("No encontramos ninguna cita activa para cancelar. Escribe 0 para ver el menÃº principal.");
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
            return;
        }
        if (citasActivas.length === 1) {
            cita = citasActivas[0];
        } else {
            cita = identificarCitaEnTexto(citasActivas, consulta);
            if (!cita) {
                await guardarConversacion(query, chatKey, { paso: "ia_seleccion_accion", accion: "CANCELAR", citasActivas, telefono, lid });
                const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
                await msg.reply(`Tienes varias citas activas. Â¿CuÃ¡l de ellas deseas cancelar?\n${textoCitas}\n\nResponde con el nÃºmero de la cita (o 0 para regresar al menÃº principal).`);
                return;
            }
        }
    }

    const res = await query("UPDATE citas SET estado = 'Cancelada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [cita.cita_id]);
    await query("UPDATE recordatorios SET respuesta_paciente = 0, estado_entrega = 'Entregado' WHERE cita_id = ?", [cita.cita_id]);

    if (res.affectedRows > 0) {
        await reasignarCupoListaEspera(conexion, cita, client).catch(err => console.error("[ListaEspera] Error en reasignaciÃ³n:", err.message));
        await msg.reply(`Hola ${cita.paciente || "paciente"}, tu cita del ${formatoCita(cita)} ha sido cancelada correctamente en el sistema.`);
    } else {
        await msg.reply("La cita no se pudo cancelar o ya se encuentra cancelada.");
    }
    await guardarConversacion(query, chatKey, { paso: "menu_principal" });
    await mostrarMenuPrincipal(msg);
}

async function operarReprogramacion({ query, telefono, lid, chatKey, consulta, msg, client, extraerFechaHora }) {
    const citasActivas = await obtenerCitasActivas(query, { telefono, lid });
    if (!citasActivas.length) {
        await msg.reply("No encontramos ninguna cita activa para reprogramar. Escribe 0 para ver el menÃº principal.");
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await mostrarMenuPrincipal(msg);
        return;
    }

    let cita = null;
    if (citasActivas.length === 1) {
        cita = citasActivas[0];
    } else {
        cita = identificarCitaEnTexto(citasActivas, consulta);
        if (!cita) {
            const fechaHoraPrevia = await resolverFechaHoraConFallback(consulta, extraerFechaHora);
            await guardarConversacion(query, chatKey, {
                paso: "ia_seleccion_accion",
                accion: "REPROGRAMAR",
                fechaHoraPrevia,
                citasActivas,
                telefono,
                lid
            });
            const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
            await msg.reply(`Tienes varias citas activas. Â¿CuÃ¡l de ellas deseas reprogramar?\n${textoCitas}\n\nResponde con el nÃºmero de la cita (o 0 para regresar al menÃº principal).`);
            return;
        }
    }

    // Si ya tenemos la cita identificada, intentar extraer fecha y hora directamente de la consulta
    const fechaHora = await resolverFechaHoraConFallback(consulta, extraerFechaHora);
    if (fechaHora && fechaHora.fecha && fechaHora.hora) {
        const reprogramada = await ejecutarReprogramacionCita({
            query,
            client,
            msg,
            chatKey,
            cita,
            fechaStr: fechaHora.fecha,
            horaStr: fechaHora.hora
        });
        if (reprogramada) return;
    }

    const fechaSolicitada = extraerFechaLocal(consulta);
    if (fechaSolicitada) {
        await guardarConversacion(query, chatKey, {
            paso: "reprogramar_esperando_fecha",
            citaId: cita.cita_id,
            pacienteId: cita.paciente_id,
            citaData: cita,
            fechaReprogramacion: fechaSolicitada,
            telefono,
            lid
        });
        await msg.reply(`Has seleccionado reprogramar tu cita de ${cita.especialidad}. Â¿A quÃ© hora exacta deseas agendarla? (Ejemplo: ${fechaSolicitada} 15:00)`);
        return;
    }

    await guardarConversacion(query, chatKey, {
        paso: "reprogramar_esperando_fecha",
        citaId: cita.cita_id,
        pacienteId: cita.paciente_id,
        citaData: cita,
        telefono,
        lid
    });
    await msg.reply(`Has seleccionado reprogramar tu cita del ${formatoCita(cita)}.\n\nPor favor, responde con la nueva fecha y hora deseada (ejemplo: 2026-11-17 9:30 o maÃ±ana a las 9:30 am), o escribe 0 para cancelar.`);
}

async function operarSintomas({ query, telefono, lid, chatKey, consulta, msg }) {
    const pideMedicamento = /receta\s+m[Ã©e]dica|receta|prescripci[Ã³o]n|medicamento|pastilla|dosis|f[Ã¡a]rmaco|recomendar\s+pastillas|recetar|qu[Ã©e]\s+(?:puedo|debo|me)\s+tomo?\b/i.test(consulta);
    const citasActivas = await obtenerCitasActivas(query, { telefono, lid });

    if (!citasActivas.length) {
        if (pideMedicamento) {
            await msg.reply("Como asistente administrativo de CliniCita tengo estrictamente prohibido formular prescripciones o recomendar medicamentos. Si presentas una urgencia mÃ©dica, acude de inmediato al centro de atenciÃ³n mÃ¡s cercano. Escribe 0 para volver al menÃº principal.");
        } else {
            await msg.reply("Entiendo que presentas estas molestias. Como asistente virtual no puedo emitir diagnÃ³sticos mÃ©dicos ni recomendar medicamentos. Actualmente no tienes citas mÃ©dicas activas en CliniCita. Te sugerimos agendar una cita o acudir a urgencias si se trata de una emergencia. Escribe 0 para ver el menÃº principal.");
        }
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await mostrarMenuPrincipal(msg);
        return;
    }

    let cita = citasActivas.length === 1 ? citasActivas[0] : identificarCitaEnTexto(citasActivas, consulta);
    if (cita) {
        await guardarConversacion(query, chatKey, {
            paso: "confirmando_sintomas",
            citaId: cita.cita_id,
            pacienteId: cita.paciente_id,
            citaData: cita,
            sintomasTemp: consulta,
            telefono,
            lid
        });
        const prefijo = pideMedicamento
            ? "Como asistente virtual de CliniCita no puedo emitir diagnÃ³sticos ni formular recetas mÃ©dicas.\n\n"
            : "Entiendo que presentas molestias. Como asistente virtual no puedo dar diagnÃ³sticos ni sugerir medicamentos.\n\n";
        await msg.reply(`${prefijo}Tienes una cita de ${cita.especialidad} para el ${formatoCita(cita)}.\n\nÂ¿Deseas registrar estos sÃ­ntomas ('${consulta}') en tu ficha de preconsulta para que tu mÃ©dico los revise antes de la consulta?\n1. SÃ­, registrar en preconsulta\n2. No, gracias`);
        return;
    }

    await guardarConversacion(query, chatKey, {
        paso: "ia_seleccion_accion",
        accion: "SINTOMAS",
        sintomasTemp: consulta,
        citasActivas,
        telefono,
        lid
    });
    const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
    await msg.reply(`Entiendo que presentas molestias. Como asistente virtual no puedo recetar medicamentos ni diagnosticar.\n\nTienes varias citas activas. Â¿Para cuÃ¡l de ellas deseas registrar estos sÃ­ntomas en tu ficha de preconsulta?\n${textoCitas}\n\nResponde con el nÃºmero de la cita (o 0 para regresar).`);
}

async function ejecutarAccionOperativaOIA({
    client,
    msg,
    consulta,
    query,
    clasificar,
    responder,
    extraerFechaHora,
    telefono,
    lid,
    chatKey,
    contexto
}) {
    const clasificacion = await clasificarConFallback(consulta, clasificar);
    const intencion = clasificacion.intencion;

    if (intencion === "CONFIRMAR") {
        await operarConfirmacion({ query, telefono, lid, chatKey, consulta, msg });
        return;
    }

    if (intencion === "CANCELAR") {
        await operarCancelacion({ query, telefono, lid, chatKey, consulta, msg, client });
        return;
    }

    if (intencion === "REPROGRAMAR") {
        await operarReprogramacion({ query, telefono, lid, chatKey, consulta, msg, client, extraerFechaHora });
        return;
    }

    if (intencion === "SINTOMAS") {
        await operarSintomas({ query, telefono, lid, chatKey, consulta, msg });
        return;
    }

    // IntenciÃ³n OTRO: responder consultas generales con OmniRoute
    if (responder) {
        const citasActivas = await obtenerCitasActivas(query, { telefono, lid });
        const respuesta = await responder(consulta, citasActivas).catch((err) => {
            console.error("[WhatsApp] Error en llamada a LLM responder:", err.message);
            return null;
        });
        await msg.reply(respuesta || "Lo siento, en este momento no puedo procesar tu consulta. Escribe 0 para volver al menÃº principal.");
    } else {
        await msg.reply("El Asistente de IA no estÃ¡ disponible en este momento. Escribe 0 para volver al menÃº principal.");
    }
}

async function manejarPasoReprogramar({ consulta, contexto, query, client, msg, chatKey, clasificar, responder, extraerFechaHora }) {
    if (consulta === "0" || /^(menu|salir|cancelar|volver)$/i.test(consulta.trim())) {
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await msg.reply("ReprogramaciÃ³n cancelada.");
        await mostrarMenuPrincipal(msg);
        return;
    }

    // Defecto 3: Comprobar si el usuario cambiÃ³ de opiniÃ³n con otra intenciÃ³n explÃ­cita
    const clasificacion = await clasificarConFallback(consulta, clasificar);
    const intencion = clasificacion?.intencion;

    if (intencion === "CANCELAR") {
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await operarCancelacion({ query, telefono: contexto.telefono, lid: contexto.lid, chatKey, consulta, msg, client });
        return;
    }

    if (intencion === "CONFIRMAR") {
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await operarConfirmacion({ query, telefono: contexto.telefono, lid: contexto.lid, chatKey, consulta, msg });
        return;
    }

    if (intencion === "SINTOMAS") {
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await operarSintomas({ query, telefono: contexto.telefono, lid: contexto.lid, chatKey, consulta, msg });
        return;
    }

    if (intencion === "REPROGRAMAR") {
        const citasActivas = await obtenerCitasActivas(query, { telefono: contexto.telefono, lid: contexto.lid });
        const otraCita = identificarCitaEnTexto(citasActivas, consulta);
        if (otraCita && otraCita.cita_id !== contexto.citaId) {
            contexto.citaId = otraCita.cita_id;
            contexto.citaData = otraCita;
        }
    }

    // Defectos 1 y 2: ExtracciÃ³n flexible y mensajes de error precisos
    const fechaHora = await resolverFechaHoraConFallback(consulta, extraerFechaHora);
    const horaSolicitada = extraerHoraLocal(consulta);
    const fechaHoraFinal = fechaHora || (
        contexto.fechaReprogramacion && horaSolicitada
            ? { fecha: contexto.fechaReprogramacion, hora: horaSolicitada }
            : null
    );
    if (!fechaHoraFinal || !fechaHoraFinal.fecha || !fechaHoraFinal.hora) {
        await msg.reply("No pude identificar la fecha y hora. Por favor indÃ­cala en formato AAAA-MM-DD HH:MM (por ejemplo: 2026-11-17 9:30 o maÃ±ana a las 9:30 am) o escribe 0 para volver al menÃº.");
        return;
    }

    await ejecutarReprogramacionCita({
        query,
        client,
        msg,
        chatKey,
        cita: contexto.citaData,
        fechaStr: fechaHoraFinal.fecha,
        horaStr: fechaHoraFinal.hora
    });
}

async function manejarPasoSeleccionAccion({ consulta, contexto, query, client, msg, chatKey, extraerFechaHora }) {
    const indice = Number.parseInt(consulta, 10);
    const citas = contexto.citasActivas || [];
    if (!Number.isInteger(indice) || indice < 1 || indice > citas.length) {
        await msg.reply("NÃºmero de cita no vÃ¡lido. Responde con el nÃºmero de la cita o 0 para regresar al menÃº principal.");
        return;
    }
    const cita = citas[indice - 1];

    if (contexto.accion === "CONFIRMAR") {
        const res = await query("UPDATE citas SET estado = 'Confirmada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [cita.cita_id]);
        await query("UPDATE recordatorios SET respuesta_paciente = 1, estado_entrega = 'Entregado' WHERE cita_id = ?", [cita.cita_id]);
        if (res.affectedRows > 0) {
            await msg.reply(`Â¡Cita del ${formatoCita(cita)} confirmada exitosamente en el sistema! Gracias por usar CliniCita.`);
        } else {
            await msg.reply("La cita no se pudo confirmar o ya no se encuentra en estado pendiente.");
        }
    } else if (contexto.accion === "CANCELAR") {
        const res = await query("UPDATE citas SET estado = 'Cancelada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [cita.cita_id]);
        await query("UPDATE recordatorios SET respuesta_paciente = 0, estado_entrega = 'Entregado' WHERE cita_id = ?", [cita.cita_id]);
        if (res.affectedRows > 0) {
            await reasignarCupoListaEspera(conexion, cita, client).catch(err => console.error("[ListaEspera] Error en reasignaciÃ³n:", err.message));
            await msg.reply(`Hola ${cita.paciente || "paciente"}, tu cita del ${formatoCita(cita)} ha sido cancelada correctamente en el sistema.`);
        } else {
            await msg.reply("La cita no se pudo cancelar o ya se encuentra cancelada.");
        }
    } else if (contexto.accion === "REPROGRAMAR") {
        if (contexto.fechaHoraPrevia && contexto.fechaHoraPrevia.fecha && contexto.fechaHoraPrevia.hora) {
            const exito = await ejecutarReprogramacionCita({
                query,
                client,
                msg,
                chatKey,
                cita,
                fechaStr: contexto.fechaHoraPrevia.fecha,
                horaStr: contexto.fechaHoraPrevia.hora
            });
            if (exito) return;
        }
        await guardarConversacion(query, chatKey, { paso: "reprogramar_esperando_fecha", citaId: cita.cita_id, pacienteId: cita.paciente_id, citaData: cita, telefono: contexto.telefono, lid: contexto.lid });
        await msg.reply(`Has seleccionado reprogramar tu cita del ${formatoCita(cita)}.\n\nPor favor responde con la nueva fecha y hora deseada (ejemplo: 2026-11-17 9:30 o maÃ±ana a las 9:30 am), o escribe 0 para cancelar.`);
        return;
    } else if (contexto.accion === "SINTOMAS") {
        await guardarConversacion(query, chatKey, { paso: "confirmando_sintomas", citaId: cita.cita_id, pacienteId: cita.paciente_id, citaData: cita, sintomasTemp: contexto.sintomasTemp, telefono: contexto.telefono, lid: contexto.lid });
        await msg.reply(`Â¿Deseas registrar estos sÃ­ntomas ('${contexto.sintomasTemp}') para tu cita de ${cita.especialidad} del ${formatoCita(cita)}?\n1. SÃ­, registrar en preconsulta\n2. No, gracias`);
        return;
    }
    await guardarConversacion(query, chatKey, { paso: "menu_principal" });
    await mostrarMenuPrincipal(msg);
}

async function mostrarMenuPrincipal(msg) {
    await msg.reply(`Hola, bienvenido al asistente de CliniCita. Por favor, responde con el nÃºmero de la opciÃ³n que deseas realizar:

1. Ver mis citas / Confirmar / Cancelar
2. Registrar sÃ­ntomas para mi cita
3. Hablar con nuestro Asistente de IA (consultas generales)
4. Salir`);
}

async function procesarMensaje({ client, msg, consulta, query, db = conexion, clasificar, responder, extraerFechaHora }) {
    const lid = String(msg.from).endsWith("@lid") ? msg.from : null;
    const chatKey = lid || msg.from;
    const telefono = await obtenerTelefonoEntrante(client, msg);
    const contexto = await obtenerConversacion(query, chatKey) || { paso: "menu_principal" };

    if (/^(ACEPTAR|RECHAZAR)(?:\s+\d+)?$/i.test(consulta)) {
        const respuestaOferta = await procesarRespuestaOfertaWhatsApp(db, telefono, consulta, client);
        if (respuestaOferta.handled) {
            await msg.reply(respuestaOferta.mensaje);
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            return;
        }
    }

    // El evento message ya filtró al remitente antes de llegar aquí.
    if (/^vincular\b/i.test(consulta)) {
        const vinculacion = await vincularLid(query, lid || msg.from, consulta, telefono);
        if (vinculacion && vinculacion !== "invalido") {
            await msg.reply(`Â¡Cuenta vinculada exitosamente a ${vinculacion}! Ya puedes gestionar tus citas.`);
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
        } else if (vinculacion === "invalido") {
            await msg.reply("El documento de identidad no se encuentra registrado o el nÃºmero de telÃ©fono no coincide. Verifica tus datos e intenta nuevamente (ejemplo: Vincular 12345678901 o Vincular 12345678901 3210).");
        } else {
            await msg.reply("Formato de vinculaciÃ³n invÃ¡lido. Usa: Vincular <documento> o Vincular <documento> <ultimos_4_dÃ­gitos_del_telÃ©fono>");
        }
        return;
    }

    // Tarea 2: Salir / finalizar sesiÃ³n (OpciÃ³n 4 o salir/adios): elimina sesiÃ³n en BD y despide cordialmente
    if (/^(4|salir|adios|adiÃ³s)$/i.test(consulta.trim())) {
        await eliminarSesion(query, chatKey, "conversacion");
        await msg.reply("Gracias por comunicarte con CliniCita. Tu sesiÃ³n ha finalizado. Â¡Hasta pronto!");
        return;
    }

    // Reset global / retorno al menÃº principal con '0', 'menu', 'menÃº'
    if (/^(0|menu|menÃº)$/i.test(consulta.trim())) {
        await guardarConversacion(query, chatKey, { paso: "menu_principal" });
        await mostrarMenuPrincipal(msg);
        return;
    }

    // Tarea 2: MenÃº Principal con prioridad absoluta a las opciones numÃ©ricas
    if (!contexto.paso || contexto.paso === "menu_principal") {
        if (consulta === "1") {
            const citasActivas = await obtenerCitasActivas(query, { telefono, lid });
            if (!citasActivas.length) {
                await msg.reply("No tienes citas activas pendientes o confirmadas.");
                await mostrarMenuPrincipal(msg);
                return;
            }
            await guardarConversacion(query, chatKey, { paso: "menu_cita_seleccion", citasActivas, telefono, lid });
            const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
            await msg.reply(`Tus citas activas:\n${textoCitas}\n\nResponde con el nÃºmero de la cita para gestionar, o 0 para regresar al menÃº principal.`);
            return;
        }

        if (consulta === "2") {
            const citasActivas = await obtenerCitasActivas(query, { telefono, lid });
            if (!citasActivas.length) {
                await msg.reply("No tienes citas activas para registrar sÃ­ntomas.");
                await mostrarMenuPrincipal(msg);
                return;
            }
            await guardarConversacion(query, chatKey, { paso: "menu_sintomas_seleccion", citasActivas, telefono, lid });
            const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
            await msg.reply(`Tus citas activas para preconsulta:\n${textoCitas}\n\nResponde con el nÃºmero de la cita para registrar sÃ­ntomas, o 0 para regresar al menÃº principal.`);
            return;
        }

        if (consulta === "3") {
            await guardarConversacion(query, chatKey, { paso: "ia_activo" });
            await msg.reply("Has ingresado al modo de consulta con nuestro Asistente de IA. Puedes hacer tus preguntas en lenguaje natural sobre CliniCita, preparaciÃ³n para exÃ¡menes o consultas generales. (Escribe '0' o 'MENU' en cualquier momento para volver al menÃº principal).");
            return;
        }

        // Si es cualquier otro nÃºmero
        if (/^\d+$/.test(consulta)) {
            await msg.reply("OpciÃ³n no vÃ¡lida. Por favor responde Ãºnicamente con el nÃºmero de la opciÃ³n deseada (1, 2, 3 o 4).");
            await mostrarMenuPrincipal(msg);
            return;
        }

        // Consultas en lenguaje natural desde el menÃº principal
        await guardarConversacion(query, chatKey, { paso: "ia_activo" });
        await ejecutarAccionOperativaOIA({
            client,
            msg,
            consulta,
            query,
            clasificar,
            responder,
            extraerFechaHora,
            telefono,
            lid,
            chatKey,
            contexto: { paso: "ia_activo" }
        });
        return;
    }

    // Flujo ReprogramaciÃ³n: Esperando nueva fecha y hora
    if (contexto.paso === "reprogramar_esperando_fecha") {
        await manejarPasoReprogramar({ consulta, contexto, query, client, msg, chatKey, clasificar, responder, extraerFechaHora });
        return;
    }

    // Flujo DesambiguaciÃ³n IA: SelecciÃ³n de cita para acciÃ³n operativa
    if (contexto.paso === "ia_seleccion_accion") {
        await manejarPasoSeleccionAccion({ consulta, contexto, query, client, msg, chatKey, extraerFechaHora });
        return;
    }

    // Modo Asistente de IA (OpciÃ³n 3 activo)
    if (contexto.paso === "ia_activo") {
        await ejecutarAccionOperativaOIA({
            client,
            msg,
            consulta,
            query,
            clasificar,
            responder,
            extraerFechaHora,
            telefono,
            lid,
            chatKey,
            contexto
        });
        return;
    }

    // Flow 1: Selecting appointment for management (Option 1)
    if (contexto.paso === "menu_cita_seleccion") {
        const indice = Number.parseInt(consulta, 10);
        if (indice === 0) {
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
            return;
        }
        const citas = contexto.citasActivas || [];
        if (!Number.isInteger(indice) || indice < 1 || indice > citas.length) {
            await msg.reply("NÃºmero de cita no vÃ¡lido. Responde con el nÃºmero de la cita o 0 para regresar.");
            return;
        }
        const cita = citas[indice - 1];
        if (lid && cita.whatsapp_lid !== lid) {
            await query("UPDATE pacientes SET whatsapp_lid = ? WHERE paciente_id = ?", [lid, cita.paciente_id]);
        }
        await guardarConversacion(query, chatKey, {
            paso: "menu_accion_cita",
            citaId: cita.cita_id,
            pacienteId: cita.paciente_id,
            citaData: cita,
            telefono,
            lid
        });
        await msg.reply(`Has seleccionado la cita del ${formatoCita(cita)}.\nÂ¿QuÃ© deseas hacer?\n1. Confirmar cita\n2. Cancelar cita\n0. Volver`);
        return;
    }

    // Flow 1 actions: Confirm or Cancel (Option 1)
    if (contexto.paso === "menu_accion_cita") {
        if (consulta === "0") {
            const citasActivas = await obtenerCitasActivas(query, { telefono: contexto.telefono, lid: contexto.lid });
            if (citasActivas.length) {
                await guardarConversacion(query, chatKey, { paso: "menu_cita_seleccion", citasActivas, telefono: contexto.telefono, lid: contexto.lid });
                const textoCitas = citasActivas.map((c, i) => `${i + 1}. ${formatoCita(c)}`).join("\n");
                await msg.reply(`Tus citas activas:\n${textoCitas}\n\nResponde con el nÃºmero de la cita para gestionar, o 0 para regresar al menÃº principal.`);
            } else {
                await guardarConversacion(query, chatKey, { paso: "menu_principal" });
                await mostrarMenuPrincipal(msg);
            }
            return;
        }

        if (consulta === "1") {
            const res = await query("UPDATE citas SET estado = 'Confirmada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [contexto.citaId]);
            await query("UPDATE recordatorios SET respuesta_paciente = 1, estado_entrega = 'Entregado' WHERE cita_id = ?", [contexto.citaId]);
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            if (res.affectedRows > 0) {
                await msg.reply("Â¡Cita confirmada exitosamente! Gracias por usar CliniCita.");
            } else {
                await msg.reply("La cita no se pudo confirmar o ya no se encuentra activa.");
            }
            await mostrarMenuPrincipal(msg);
            return;
        }

        if (consulta === "2") {
            const res = await query("UPDATE citas SET estado = 'Cancelada' WHERE cita_id = ? AND estado IN ('Pendiente', 'Confirmada')", [contexto.citaId]);
            await query("UPDATE recordatorios SET respuesta_paciente = 0, estado_entrega = 'Entregado' WHERE cita_id = ?", [contexto.citaId]);
            if (res.affectedRows > 0) {
                await reasignarCupoListaEspera(conexion, contexto.citaData, client).catch(err => console.error("[ListaEspera] Error en reasignaciÃ³n:", err.message));
                await msg.reply(`Hola ${contexto.citaData.paciente || "paciente"}, tu cita fue cancelada correctamente.`);
            } else {
                await msg.reply("La cita no se pudo cancelar o ya se encuentra cancelada.");
            }
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
            return;
        }

        await msg.reply("OpciÃ³n no vÃ¡lida. Responde 1 para Confirmar, 2 para Cancelar o 0 para Volver.");
        return;
    }

    // Flow 2: Selecting appointment for symptoms (Option 2)
    if (contexto.paso === "menu_sintomas_seleccion") {
        const indice = Number.parseInt(consulta, 10);
        if (indice === 0) {
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await mostrarMenuPrincipal(msg);
            return;
        }
        const citas = contexto.citasActivas || [];
        if (!Number.isInteger(indice) || indice < 1 || indice > citas.length) {
            await msg.reply("NÃºmero de cita no vÃ¡lido. Responde con el nÃºmero de la cita o 0 para regresar.");
            return;
        }
        const cita = citas[indice - 1];
        if (lid && cita.whatsapp_lid !== lid) {
            await query("UPDATE pacientes SET whatsapp_lid = ? WHERE paciente_id = ?", [lid, cita.paciente_id]);
        }
        await guardarConversacion(query, chatKey, {
            paso: "esperando_sintomas_texto",
            citaId: cita.cita_id,
            pacienteId: cita.paciente_id,
            citaData: cita,
            telefono,
            lid
        });
        await msg.reply(`Has seleccionado la cita del ${formatoCita(cita)}. Por favor, escribe brevemente tus sÃ­ntomas o motivo de consulta:`);
        return;
    }

    // Flow 2: Waiting for symptoms text input
    if (contexto.paso === "esperando_sintomas_texto") {
        const sintomasTexto = consulta;
        await guardarConversacion(query, chatKey, {
            ...contexto,
            paso: "confirmando_sintomas",
            sintomasTemp: sintomasTexto
        });
        await msg.reply(`Has escrito:\n"${sintomasTexto}"\n\nÂ¿Deseas confirmar este registro de sÃ­ntomas?\n1. SÃ­\n2. No`);
        return;
    }

    // Flow 2: Confirming symptoms registration
    if (contexto.paso === "confirmando_sintomas") {
        if (consulta === "1" || /^si|sÃ­$/i.test(consulta)) {
            const existente = await query(
                "SELECT ficha_id, sintomas FROM fichas_preconsulta WHERE cita_id = ? LIMIT 1",
                [contexto.citaId]
            );
            if (existente.length) {
                const sintomasActualizados = existente[0].sintomas
                    ? `${existente[0].sintomas} | ${contexto.sintomasTemp}`
                    : contexto.sintomasTemp;
                await query(
                    "UPDATE fichas_preconsulta SET sintomas = ?, enviado = 1 WHERE ficha_id = ?",
                    [sintomasActualizados, existente[0].ficha_id]
                );
            } else {
                await query(
                    "INSERT INTO fichas_preconsulta (cita_id, paciente_id, sintomas, enviado) VALUES (?, ?, ?, 1)",
                    [contexto.citaId, contexto.pacienteId, contexto.sintomasTemp]
                );
            }
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await msg.reply("Â¡InformaciÃ³n de preconsulta registrada correctamente! Gracias.");
            await mostrarMenuPrincipal(msg);
            return;
        }
        if (consulta === "2" || /^no$/i.test(consulta)) {
            await guardarConversacion(query, chatKey, { paso: "menu_principal" });
            await msg.reply("Registro de sÃ­ntomas cancelado.");
            await mostrarMenuPrincipal(msg);
            return;
        }
        await msg.reply("Por favor responde 1 para SÃ­ o 2 para No.");
        return;
    }

    // Default fallback
    await guardarConversacion(query, chatKey, { paso: "menu_principal" });
    await mostrarMenuPrincipal(msg);
}

// ============================================================
// 1.6.1 INTEGRACIÃ“N RIESGO NO-SHOW EN RECORDATORIOS
// ============================================================

async function obtenerNivelRiesgo(pacienteId) {
    try {
        const riesgo = await mlClient.getRiesgo(pacienteId);
        return riesgo.nivel_riesgo;
    } catch (error) {
        console.warn(`[Riesgo] No se pudo obtener riesgo para paciente ${pacienteId}: ${error.message}`);
        return "Bajo"; // Default conservador
    }
}

async function enviarRecordatorios({ client, query }) {
    await limpiarSesionesExpiradas(query).catch(err =>
        console.error("[WhatsApp] Error limpiando sesiones expiradas:", err.message)
    );

    const citas = await query(`
        SELECT c.cita_id,
               c.paciente_id,
               DATE_FORMAT(c.fecha_cita, '%Y-%m-%d') AS fecha_cita,
               TIME_FORMAT(c.hora_cita, '%H:%i:%s') AS hora_cita,
               p.nombre_completo AS paciente, p.telefono_whatsapp
        FROM citas c
        JOIN pacientes p ON p.paciente_id = c.paciente_id
        WHERE TIMESTAMP(c.fecha_cita, c.hora_cita) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)
          AND c.estado IN ('Pendiente', 'Confirmada')
          AND c.recordatorio_enviado = 0
    `);

    for (const cita of citas) {
        const telefono = limpiarTelefono(cita.telefono_whatsapp);
        if (!telefono) continue;
        const fechaCitaActual = fechaCita(cita);
        if (!fechaCitaActual) {
            console.warn(`Cita ${cita.cita_id} tiene una fecha u hora invÃ¡lida`);
            continue;
        }
        const fecha = fechaCitaActual.toLocaleString("es-CO", { timeZone: CLINIC_TIMEZONE, dateStyle: "medium", timeStyle: "short" });
        const mensajeBase = `Hola ${cita.paciente}. Te recordamos tu cita mÃ©dica el ${fecha}. Responde CONFIRMAR o CANCELAR.`;

        // 1.6.1: Consultar nivel de riesgo del paciente
        const nivelRiesgo = await obtenerNivelRiesgo(cita.paciente_id);
        const esAltoRiesgo = nivelRiesgo === "Alto" || nivelRiesgo === "CrÃ­tico";

        // Canal 1: WhatsApp (siempre)
        const enviadoWhatsApp = await enviarWhatsApp(client, query, {
            pacienteId: cita.paciente_id,
            citaId: cita.cita_id,
            telefono,
            mensaje: mensajeBase
        });

        // Canal 2: SMS simulado (solo para alto riesgo)
        let enviadoSMS = true;
        if (esAltoRiesgo) {
            const mensajeSMS = `[ALTO RIESGO] ${mensajeBase} Prioridad: ${nivelRiesgo}.`;
            const resultadoSMS = await enviarSMS({
                pacienteId: cita.paciente_id,
                citaId: cita.cita_id,
                telefono,
                mensaje: mensajeSMS
            });
            enviadoSMS = resultadoSMS.enviado;
            console.log(`[Recordatorio] Paciente ${cita.paciente} (${cita.paciente_id}) - Riesgo: ${nivelRiesgo} - Doble canal: WhatsApp + SMS (${resultadoSMS.proveedor})`);
        } else {
            console.log(`[Recordatorio] Paciente ${cita.paciente} (${cita.paciente_id}) - Riesgo: ${nivelRiesgo} - Canal Ãºnico: WhatsApp`);
        }

        const exitoGeneral = enviadoWhatsApp && enviadoSMS;

        if (!exitoGeneral) {
            await asegurarRecordatorio(query, cita.cita_id);
            await query("UPDATE recordatorios SET fecha_envio = NOW(), estado_entrega = 'Fallido' WHERE cita_id = ?", [cita.cita_id]);
            continue;
        }

        await query("UPDATE citas SET recordatorio_enviado = 1 WHERE cita_id = ?", [cita.cita_id]);
        await asegurarRecordatorio(query, cita.cita_id);

        // Registrar ambos canales en la tabla recordatorios
        const canalEnvio = esAltoRiesgo ? "WhatsApp+SMS" : "WhatsApp";
        await query("UPDATE recordatorios SET fecha_envio = NOW(), estado_entrega = 'Enviado', canal_envio = ? WHERE cita_id = ?", [canalEnvio, cita.cita_id]);

        // Registrar autorizaciÃ³n para respuesta a este recordatorio
        const telLimpio = limpiarTelefonoParaValidacion(telefono);
        if (telLimpio) {
            await guardarSesion(query, telLimpio, "autorizacion", { timestamp: Date.now() }, VENTANA_VALIDACION_REMINDER_MS);
        }
    }
}

module.exports = {
    iniciarWhatsApp,
    clasificarConFallback,
    normalizarClasificacion,
    procesarMensaje,
    enviarRecordatorios
};

