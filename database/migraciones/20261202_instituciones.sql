-- ---------------------------------------------------------------------------
-- 20261202_instituciones.sql
-- Fase 1: configuración por institución (perfil 'privada').
--
-- El servidor aplica estos mismos cambios por sí solo al arrancar
-- (server/rutas/migraciones.js); este archivo es para aplicarlos a mano.
-- Es idempotente: se puede ejecutar varias veces sin perder datos.
-- ---------------------------------------------------------------------------
USE clinicitabd;

CREATE TABLE IF NOT EXISTS `instituciones` (
  `institucion_id` int(11) NOT NULL AUTO_INCREMENT,
  `nombre` varchar(100) NOT NULL,
  `nit` varchar(20) DEFAULT NULL,
  `tipo` enum('privada','ips','publica','eps') NOT NULL DEFAULT 'privada',
  `requiere_afiliacion` tinyint(1) NOT NULL DEFAULT 0,
  `requiere_remision` tinyint(1) NOT NULL DEFAULT 0,
  `requiere_autorizacion` tinyint(1) NOT NULL DEFAULT 0,
  `cobra_copago` tinyint(1) NOT NULL DEFAULT 0,
  `usa_red_prestadores` tinyint(1) NOT NULL DEFAULT 0,
  `pago_directo` tinyint(1) NOT NULL DEFAULT 1,
  `activa` tinyint(1) NOT NULL DEFAULT 1,
  `fecha_creacion` timestamp NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`institucion_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Perfil 'privada', solo si la tabla está vacía.
INSERT INTO instituciones (nombre, tipo, requiere_afiliacion, requiere_remision, requiere_autorizacion,
                           cobra_copago, usa_red_prestadores, pago_directo, activa)
SELECT 'CliniCita', 'privada', 0, 0, 0, 0, 0, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM instituciones);

-- sedes.institucion_id (MySQL 8 no tiene ADD COLUMN IF NOT EXISTS).
SET @falta_columna := (SELECT COUNT(*) = 0 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sedes' AND COLUMN_NAME = 'institucion_id');
SET @sql := IF(@falta_columna, 'ALTER TABLE sedes ADD COLUMN institucion_id INT NULL AFTER sede_id', 'DO 0');
PREPARE paso FROM @sql; EXECUTE paso; DEALLOCATE PREPARE paso;

SET @falta_fk := (SELECT COUNT(*) = 0 FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sedes' AND CONSTRAINT_NAME = 'fk_sedes_institucion');
SET @sql := IF(@falta_fk,
  'ALTER TABLE sedes ADD CONSTRAINT fk_sedes_institucion FOREIGN KEY (institucion_id) REFERENCES instituciones(institucion_id) ON DELETE SET NULL ON UPDATE CASCADE',
  'DO 0');
PREPARE paso FROM @sql; EXECUTE paso; DEALLOCATE PREPARE paso;

-- Las sedes sin institución pasan a la institución activa ('privada').
UPDATE sedes
SET institucion_id = (SELECT institucion_id FROM (
  SELECT institucion_id FROM instituciones WHERE activa = 1 ORDER BY institucion_id LIMIT 1) AS activa)
WHERE institucion_id IS NULL;
