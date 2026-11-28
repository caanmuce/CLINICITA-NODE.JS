const mysql = require("mysql2");

const conexion = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "clinicitabd",
    charset: "utf8mb4",
    timezone: process.env.CLINIC_UTC_OFFSET || "-05:00",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

conexion.on("error", (error) => {
    console.error(`Error de conexión MySQL: ${error.code || error.message}`);
});

conexion.on("connection", (connection) => {
    connection.query("SET time_zone = ?", [process.env.CLINIC_UTC_OFFSET || "-05:00"], (err) => {
        if (err) {
            console.warn(`[MySQL] No se pudo configurar time_zone en la conexión: ${err.message}`);
        }
    });
    connection.on("error", (error) => {
        console.error(`Error en conexión MySQL: ${error.code || error.message}`);
    });
});

module.exports = conexion;