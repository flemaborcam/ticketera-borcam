const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const { Pool, types } = require('pg');
// Por defecto, "pg" convierte las columnas de tipo "date" (por ejemplo la próxima visita de un
// contrato de mantenimiento) en un objeto Date de JavaScript en vez de dejarlas como texto
// "AAAA-MM-DD". Al mandarlas al navegador terminan serializadas como fecha+hora completa, y
// cualquier código que espere solo "AAAA-MM-DD" (como el que arma "Próxima visita: ...") se rompe
// y muestra "Invalid Date". Acá le pedimos que las devuelva tal cual vienen de la base, como texto.
types.setTypeParser(1082, val => val);
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const XLSX = require('xlsx');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const ENC_KEY = crypto.createHash('sha256').update(process.env.COOKIE_SECRET || 'cambia-este-secreto').digest();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET_ADJUNTOS = 'adjuntos';
// Nombre de archivo seguro para la RUTA en Storage (Supabase rechaza con "InvalidKey" tildes, "¡", "ñ", etc.).
// Solo cambia la ruta: el nombre original se sigue guardando aparte para mostrarlo en el ticket.
function nombreParaStorage(nombre) {
  const original = String(nombre || '').trim();
  const punto = original.lastIndexOf('.');
  const tieneExt = punto > 0 && punto < original.length - 1 && original.length - punto <= 12;
  const limpiar = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  const base = limpiar(tieneExt ? original.slice(0, punto) : original).slice(0, 80);
  const ext = tieneExt ? limpiar(original.slice(punto + 1)).slice(0, 10) : '';
  return (base || 'adjunto') + (ext ? '.' + ext : '');
}
async function subirArchivoStorage(path, buffer, contentType) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('Falta configurar SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.');
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET_ADJUNTOS}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      apikey: SUPABASE_SERVICE_KEY,
      'Content-Type': contentType || 'application/octet-stream',
      'x-upsert': 'true'
    },
    body: buffer
  });
  if (!r.ok) throw new Error('No se pudo subir el archivo a Storage (' + (await r.text()) + ')');
  return path;
}
async function descargarArchivoStorage(path) {
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET_ADJUNTOS}/${path}`, {
    headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, apikey: SUPABASE_SERVICE_KEY }
  });
  if (!r.ok) throw new Error('No se pudo descargar el archivo.');
  return r;
}
// Lista los archivos guardados bajo un prefijo (por ejemplo, la carpeta de un ticket: su id).
async function listarArchivosStorage(prefix) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${BUCKET_ADJUNTOS}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: prefix || '', limit: 1000, offset: 0 })
  });
  if (!r.ok) throw new Error('No se pudo listar Storage (' + (await r.text()) + ')');
  return await r.json();
}
// Borra una lista de archivos (rutas completas dentro del bucket) de una sola vez.
async function eliminarArchivosStorage(paths) {
  if (!paths || !paths.length || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET_ADJUNTOS}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, apikey: SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: paths })
  });
  if (!r.ok) throw new Error('No se pudieron borrar archivos de Storage (' + (await r.text()) + ')');
}
// Borra todos los adjuntos de un ticket puntual (su carpeta completa en Storage). Nunca frena el borrado
// del ticket si Storage no está configurado o falla: solo lo avisa por log.
async function eliminarAdjuntosDeTicket(ticketId) {
  try {
    const archivos = await listarArchivosStorage(String(ticketId));
    const paths = (archivos || []).filter(a => a && a.name).map(a => `${ticketId}/${a.name}`);
    if (paths.length) await eliminarArchivosStorage(paths);
  } catch (e) { console.error(`No se pudieron borrar los adjuntos del ticket ${ticketId} en Storage:`, e.message); }
}
// Recorre las carpetas de Storage (una por ticket) y borra las que ya no correspondan a ningún ticket
// existente: son adjuntos que quedaron huérfanos de tickets borrados antes de este cambio.
async function limpiarAdjuntosHuerfanos() {
  const carpetas = await listarArchivosStorage('');
  let carpetasEliminadas = 0, archivosEliminados = 0;
  for (const carpeta of carpetas || []) {
    if (!carpeta || !carpeta.name || carpeta.id !== null) continue; // solo carpetas (los archivos sueltos en la raíz no deberían existir)
    const ticketId = carpeta.name;
    // En la raíz del bucket también hay carpetas que NO son de un ticket (avatars, firmas,
    // documentos, servicios, etc. — usadas por otras partes del sistema). Antes esta función las
    // trataba igual que una carpeta de ticket y le preguntaba a la base por ese "id", lo que rompía
    // con un error de "invalid input syntax for type uuid" apenas llegaba a una de ellas y cortaba
    // en seco el resto de la limpieza (por eso cada corrida avanzaba un poco y se frenaba siempre
    // en el mismo punto). Ahora, si el nombre de la carpeta no tiene forma de UUID, directamente se
    // saltea sin tocarla.
    const pareceUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ticketId);
    if (!pareceUuid) continue;
    const existe = (await pool.query('select id from tickets where id=$1', [ticketId])).rows[0];
    if (existe) continue;
    const archivos = await listarArchivosStorage(ticketId);
    const paths = (archivos || []).filter(a => a && a.name).map(a => `${ticketId}/${a.name}`);
    if (paths.length) {
      await eliminarArchivosStorage(paths);
      archivosEliminados += paths.length;
      carpetasEliminadas++;
    }
  }
  return { carpetasEliminadas, archivosEliminados };
}
/* ---------------- Google Calendar (cuenta de servicio) ---------------- */
function credencialesGoogle() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function obtenerTokenGoogle() {
  const creds = credencialesGoogle();
  if (!creds || !creds.client_email || !creds.private_key) throw new Error('Falta configurar GOOGLE_SERVICE_ACCOUNT_JSON.');
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: creds.client_email, scope: 'https://www.googleapis.com/auth/calendar', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
    creds.private_key, { algorithm: 'RS256' }
  );
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const data = await r.json();
  if (!data.access_token) throw new Error('No se pudo autenticar con Google: ' + JSON.stringify(data));
  return data.access_token;
}
async function crearEventoGoogle(calendarId, evento) {
  const token = await obtenerTokenGoogle();
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(evento)
  });
  const data = await r.json();
  if (!r.ok) throw new Error('Error creando evento en Google Calendar: ' + JSON.stringify(data));
  return data;
}
async function eliminarEventoGoogle(calendarId, eventId) {
  if (!eventId) return;
  try {
    const token = await obtenerTokenGoogle();
    await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) { console.error('Error eliminando evento de Google Calendar:', e.message); }
}
async function probarCalendarioGoogle(calendarId) {
  const token = await obtenerTokenGoogle();
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || 'No se pudo acceder al calendario.');
  return data;
}
function encrypt(text) {
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decrypt(payload) {
  if (!payload) return '';
  try {
    const raw = Buffer.from(payload, 'base64');
    const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch (e) { return ''; }
}
const app = express();
const PORT = process.env.PORT || 3000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('localhost')
    ? false
    : { rejectUnauthorized: false },
  // Límite de conexiones propio (fix 12/12/2026): el pooler de Supabase corta con "max clients reached,
  // pool_size: 15" si el servidor abre demasiadas a la vez (sobre todo cuando en un redeploy conviven dos
  // instancias unos segundos). Con 5 por instancia quedamos holgados. Las inactivas se cierran a los 30 s
  // y, si no hay conexión libre en 10 s, la consulta falla con error en vez de quedar colgada.
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
// Supabase (y cualquier Postgres) puede cerrar de vez en cuando una conexión que el pool tenía
// reutilizable "en reposo" (es normal, no es un error del sistema). Cuando eso pasa, "pg" avisa con
// un evento 'error' en el pool — si nadie lo escucha, Node lo trata como un error fatal no manejado
// y apaga TODO el servidor (por eso Render mandaba el aviso de "Exited with status 1"). Con este
// listener simplemente lo logueamos y el pool abre una conexión nueva sola la próxima vez que la
// necesita, sin voltear el servicio.
// (Incluye el "terminating connection due to administrator command" que manda Supabase al reiniciar.)
pool.on('error', (err) => console.warn('Conexión inactiva cerrada por la base:', err.message));
// Salvavidas general: si en algún otro lugar del código queda una promesa sin capturar, se loguea
// en vez de apagar el servidor entero (igual que arriba, pero para cualquier otro caso, no solo la
// base de datos).
process.on('unhandledRejection', (err) => {
  console.error('Promesa sin capturar (no fatal, el servidor sigue funcionando):', err && err.message ? err.message : err);
});
// Migración automática: agrega la columna de nombre de contacto si todavía no existe (no rompe nada si ya está).
pool.query('alter table clientes add column if not exists contacto_nombre text').catch(e => console.error('No se pudo migrar contacto_nombre:', e.message));
// Correo aparte para mandarle informes/notificaciones (ej: la orden de mantenimiento) si el cliente
// quiere que le lleguen a una casilla distinta de la principal de la ficha. Si queda vacío, se usa
// el correo de siempre — no reemplaza al principal, es solo un override opcional.
pool.query('alter table clientes add column if not exists correo_informes text').catch(e => console.error('No se pudo migrar correo_informes:', e.message));
pool.query('alter table clientes add column if not exists rol_cliente text').catch(e => console.error('No se pudo migrar rol_cliente:', e.message));
// Migración automática: permite que un cliente "Edificio" quede gestionado por un cliente
// "Administración" (una misma administración puede manejar varios edificios sin tener que
// duplicar su usuario del portal). Es un solo nivel: el que administra no puede a la vez estar
// administrado por otro.
pool.query('alter table clientes add column if not exists administrado_por_id uuid').catch(e => console.error('No se pudo migrar administrado_por_id:', e.message));
// Cliente de mantenimiento: tiene un contrato de visitas periódicas (mensual, bimestral, etc.) que
// cubre uno o varios sistemas instalados (CCTV, Portería, Redes, Control de acceso, Incendio). El
// cobro es aparte y mensual, no por visita — el sistema solo se encarga de generar el turno de
// Servicio Técnico solo cuando se acerca la fecha, sin ticket ni costos asociados.
pool.query('alter table clientes add column if not exists es_mantenimiento boolean not null default false').catch(e => console.error('No se pudo migrar es_mantenimiento:', e.message));
pool.query(`create table if not exists contratos_mantenimiento (
  id serial primary key,
  cliente_id uuid not null,
  sistemas text[] not null default '{}',
  frecuencia_meses integer not null default 1,
  proxima_fecha date not null,
  ultima_generacion date,
  activo boolean not null default true,
  creado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear contratos_mantenimiento:', e.message));
// El turno que genera el mantenimiento automático queda vinculado al contrato (para trazabilidad)
// y lleva un checklist propio de qué sistemas ya se revisaron en esa visita puntual.
pool.query('alter table servicios_tecnicos add column if not exists contrato_mantenimiento_id integer').catch(e => console.error('No se pudo migrar contrato_mantenimiento_id:', e.message));
pool.query(`alter table servicios_tecnicos add column if not exists checklist_sistemas jsonb`).catch(e => console.error('No se pudo migrar checklist_sistemas:', e.message));
pool.query(`alter table servicios_tecnicos add column if not exists notas_mantenimiento jsonb not null default '[]'::jsonb`).catch(e => console.error('No se pudo migrar notas_mantenimiento:', e.message));
// Técnico que efectivamente realizó la visita de mantenimiento (se elige, editable, al marcar el
// turno como realizado — no necesariamente el mismo que lo cargó o lo agendó).
pool.query('alter table servicios_tecnicos add column if not exists tecnico_realizo_nombre text').catch(e => console.error('No se pudo migrar tecnico_realizo_nombre:', e.message));
// Frecuencia del contrato en el momento en que se generó esta visita puntual (se copia, igual que el
// checklist, para que un cambio posterior de frecuencia en el contrato no reescriba visitas pasadas).
pool.query('alter table servicios_tecnicos add column if not exists frecuencia_mantenimiento_meses integer').catch(e => console.error('No se pudo migrar frecuencia_mantenimiento_meses:', e.message));
// La orden de mantenimiento (PDF con checklist + notas) se manda por una casilla de correo aparte de
// la de tickets, para que si el cliente contesta ese mail no se genere un ticket sin querer (nadie
// revisa esa casilla, solo se usa para enviar). Se puede mandar a mano con un botón, o si nadie lo
// hizo, se manda solo a las 2 horas de marcado el turno como realizado.
pool.query('alter table servicios_tecnicos add column if not exists orden_mantenimiento_enviada boolean not null default false').catch(e => console.error('No se pudo migrar orden_mantenimiento_enviada:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists orden_mantenimiento_enviada_fecha timestamptz').catch(e => console.error('No se pudo migrar orden_mantenimiento_enviada_fecha:', e.message));
pool.query('alter table configuracion add column if not exists correo_mantenimiento_activo boolean not null default false').catch(e => console.error('No se pudo migrar correo_mantenimiento_activo:', e.message));
pool.query('alter table configuracion add column if not exists casilla_nombre_mant text').catch(e => console.error('No se pudo migrar casilla_nombre_mant:', e.message));
pool.query('alter table configuracion add column if not exists smtp_host_mant text').catch(e => console.error('No se pudo migrar smtp_host_mant:', e.message));
pool.query('alter table configuracion add column if not exists smtp_port_mant integer').catch(e => console.error('No se pudo migrar smtp_port_mant:', e.message));
pool.query('alter table configuracion add column if not exists smtp_usuario_mant text').catch(e => console.error('No se pudo migrar smtp_usuario_mant:', e.message));
pool.query('alter table configuracion add column if not exists smtp_pass_enc_mant text').catch(e => console.error('No se pudo migrar smtp_pass_enc_mant:', e.message));
// Plantillas de mantenimiento: una por sistema (CCTV, Portería, Redes, Control de acceso, Incendio),
// con secciones e ítems editables, tal como se usaban en Gestioo. Se copian tal cual al generar cada
// turno de mantenimiento, así una edición posterior no afecta visitas ya generadas.
pool.query(`create table if not exists plantillas_mantenimiento (
  sistema text primary key,
  secciones jsonb not null default '[]'::jsonb,
  creado timestamptz not null default now(),
  actualizado timestamptz not null default now()
)`).then(async () => {
  const PLANTILLAS_INICIALES = {
    'CCTV': [
      { nombre: 'NVR/DVR/XVR', items: ['Revisión de Fuente', 'Revisión de Almacenamiento: Disco Duro', 'Conectividad de RED', 'Anclaje o Sistema de Soporte', 'Hora y Fecha', 'Revisar estado de Grabación', 'Revisión de Usuarios y Contraseñas'] },
      { nombre: 'Cámaras', items: ['Limpieza', 'Sistema de Sujeción', 'Estado de Ficha RJ45 (si aplica)', 'Estado de Balunes (si aplica)'] },
      { nombre: 'Elementos anexos', items: ['Verificación de histórico de elementos', 'Verificación del estado de las fuentes adicionales (si aplica)'] }
    ],
    'Control de acceso': [
      { nombre: 'Paneles', items: ['Fuente', 'Estado de Pila y Batería', 'Conectividad', 'Estado del Cableado Interno', 'Anclaje del Gabinete', 'Descarga de Eventos'] },
      { nombre: 'Elementos del control de acceso', items: ['Chequeo de Cerrojos: tipo Perno (si aplica)', 'Chequeo de Cerrojos: Electroimanes (si aplica)', 'Botones de Egreso', 'Lectoras', 'Antenas Vehiculares (si aplica)'] }
    ],
    'Sistema de Incendio': [
      { nombre: 'Central de incendio', items: ['Revisión de Baterías', 'Revisión de Fuente', 'Descargar Historial de Eventos', 'Revisión de Lazos', 'Prueba de Sirenas', 'Teclados'] },
      { nombre: 'Sensores', items: ['Limpieza', 'Calibración', 'Ensayo de Funcionamiento'] },
      { nombre: 'Barreras', items: ['Calibración', 'Limpieza', 'Revisión de Fuentes'] },
      { nombre: 'Accesorios', items: ['Cajas de Empalmes', 'Módulos de Monitoreo (si aplica)', 'Módulos de Sirena (si aplica)', 'Repetidores o Estaciones de Gestión'] },
      { nombre: 'Pulsadores', items: ['Limpieza', 'Calibración', 'Ensayo de Funcionamiento'] }
    ],
    'Portería': [
      { nombre: 'Infraestructura', items: ['Anclajes', 'Cableado', 'Fuentes'] },
      { nombre: 'QoS - Calidad de servicio', items: ['Direccionamiento del o los Frentes de Calle', 'Comunicación con Unidades', 'Revisión de Central Telefónica (si aplica)'] }
    ],
    'Redes': [
      { nombre: 'Infraestructura', items: ['Cableado', 'Puestos de Datos', 'Anclajes de Rack', 'Estado de las Pacheras', 'Distribución Interna en Rack del Cableado', 'PDU'] },
      { nombre: 'Equipamiento activo', items: ['Router', 'Switches', 'Modem'] },
      { nombre: 'QoS - Calidad de servicio', items: ['Test de Velocidad - Ancho de Banda', 'Pruebas de Latencia y Análisis de Tráfico (Realizar PING)', 'Analizar espectro de la Red Wi-Fi (Interferencias)'] }
    ],
    // Plantilla específica de Canarias (sensor de cable perimetral Intrepid MicroPoint II) — no aplica
    // a otros clientes, se elige como sistema aparte en el contrato de mantenimiento de ese cliente.
    'Intrepid MicroPoint II': [
      { nombre: 'Cable Sensor', items: ['Revisión: exceso de vegetación, basura, daños, cortes, postes sueltos, erosión.', 'Integridad: revisar, cortes, raspaduras, torceduras o daños de ningún tipo', 'Amarre: Confirme que todos los cinturones de amarre plásticos o alambres de acero que sujetan el cable estén en buenas condiciones'] },
      { nombre: 'Módulo Procesador PM II', items: ['Integridad del Módulo: confirme que no existan daños físicos en el gabinete.', 'Integridad Interior: confirme que no existan ingreso de insectos, agua o exceso de polvo', 'Integridad de la Placa'] },
      { nombre: 'Chequeo de Software', items: ['Descargue las alarmas guardadas en la memoria del PM II.', 'Simule intentos de corte', 'Genere un reporte de configuración.'] }
    ],
    // Plantillas específicas de Riba (3 torres por ahora — cuando se agregue la Torre D se puede
    // duplicar una de estas y ajustar). Cada sensor/jaladora es un ítem propio, con su dirección.
    'Riba: Ameneties': [
      { nombre: 'Ameneties', items: [
        'Pulsador: Etiqueta (barbacoa jaladora), Direccion: 94', 'Pulsador: Etiqueta (gimnasio jaladora), Direccion: 106',
        'Sensor Humo: Etiqueta (barbacoa baños), Direccion: 96', 'Sensor Humo: Etiqueta (barbacoa cocina), Direccion: 97',
        'Sensor Humo: Etiqueta (ameneties baños ext), Direccion: 98', 'Sensor Humo: Etiqueta (ameneties baños ext), Direccion: 99',
        'Sensor Humo: Etiqueta (barbacoa), Direccion: 100', 'Sensor Humo: Etiqueta (ameneties cowork), Direccion: 101',
        'Sensor Humo: Etiqueta (gimnasio), Direccion: 102', 'Sensor Humo: Etiqueta (gimnasio), Direccion: 103',
        'Sensor Humo: Etiqueta (gimnasio), Direccion: 104', 'Sensor Humo: Etiqueta (gimnasio), Direccion: 105'
      ]}
    ],
    'Riba Torre A: Sensores y Jaladoras': [
      { nombre: 'Estacionamiento TA', items: [
        'Sensor Subsuelo: Temperatura, Direccion: 68', 'Sensor Subsuelo: Temperatura, Direccion: 69', 'Sensor Subsuelo: Temperatura, Direccion: 70',
        'Sensor Subsuelo: Temperatura, Direccion: 71', 'Sensor Subsuelo: Temperatura, Direccion: 72', 'Sensor Subsuelo: Temperatura, Direccion: 73',
        'Sensor Subsuelo: Temperatura, Direccion: 74', 'Sensor Subsuelo: Temperatura, Direccion: 75', 'Sensor Subsuelo: Temperatura, Direccion: 76',
        'Sensor Subsuelo: Temperatura, Direccion: 77', 'Sensor Subsuelo: Temperatura, Direccion: 78', 'Sensor Subsuelo: Humo, Direccion: 79',
        'Sensor Subsuelo: Temperatura, Direccion: 80', 'Sensor Subsuelo: Temperatura, Direccion: 81', 'Sensor Subsuelo: Temperatura, Direccion: 82',
        'Sensor Subsuelo: Temperatura, Direccion: 83', 'Sensor Subsuelo: Temperatura, Direccion: 84', 'Sensor Subsuelo: Humo, Direccion: 85',
        'Sensor Subsuelo: Temperatura, Direccion: 86', 'Sensor Subsuelo: Temperatura, Direccion: 87', 'Sensor Subsuelo: Temperatura, Direccion: 88',
        'Sensor Subsuelo:Lavadero, Temperatura, Direccion: 89', 'Sensor Subsuelo:Lavadero, Temperatura, Direccion: 90', 'Sensor Subsuelo:Lavadero, Temperatura, Direccion: 91',
        'Sensor Subsuelo:Lavadero, Temperatura, Direccion: 92', 'Sensor Subsuelo: Temperatura, Direccion: 93',
        'Pulsador: En Pared, Direccion: 121', 'Pulsador: En Pared (Sala de Contadores), Direccion: 124'
      ]},
      { nombre: 'Planta Baja TA', items: [
        'Sensor PB: Humo, Direccion: 47', 'Sensor PB: Humo, Direccion: 43', 'Pulsador: En Pared, Direccion: 122', 'Pulsador: En Pared, Direccion: 123'
      ]},
      { nombre: 'Piso N°1: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:A P1 Jaladora hall) En Pared, Direccion: 1',
        'Sensor Humo: Etiqueta (T:A P1 hall) Sobre Cielorraso, Direccion: 5', 'Sensor Humo: Etiqueta (T:A P1 hall) Bajo Cielorraso, Direccion: 8',
        'AP 101: Sensor Humo, Etiqueta (T:A ap 101 hall) Bajo Cielorraso, Direccion: 2', 'AP 101: Sensor Humo, Etiqueta (T:A ap 101 hall) Bajo Cielorraso, Direccion: 3',
        'AP 101: Sensor Humo, Etiqueta (T:A ap 101 entrada) Bajo Cielorraso, Direccion: 4', 'AP 102: Sensor Humo, Etiqueta (T:A ap 102 hall) Bajo Cielorraso, Direccion: 6',
        'AP 103: Sensor Humo, Etiqueta (T:A ap 103 hall) Bajo Cielorraso, Direccion: 7', 'AP 104: Sensor Humo, Etiqueta (T:A ap 104 hall) Bajo Cielorraso, Direccion: 9',
        'AP 104: Sensor Humo, Etiqueta (T:A ap 104 hall) Bajo Cielorraso, Direccion: 10', 'AP 104: Sensor Humo, Etiqueta (T:A ap 104 hall) Bajo Cielorraso, Direccion: 11'
      ]},
      { nombre: 'Piso N°2: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:A P2 Jaladora hall) En Pared, Direccion: 13',
        'Sensor Humo: TA Piso 2, Etiqueta (P2 Halla) Bajo Cielorraso, Direccion: 17', 'Sensor Humo: TA Piso 2, Etiqueta (P2 Halla) Sobre Cielorraso, Direccion: 26',
        'AP 201: Sensor Humo, Etiqueta (T:A ap 201 hall) Bajo Cielorraso, Direccion: 14', 'AP 201: Sensor Humo, Etiqueta (T:A ap 201 hall) Bajo Cielorraso, Direccion: 16',
        'AP 202: Sensor Humo, Etiqueta (T:A ap 202 hall) Bajo Cielorraso, Direccion: 18', 'AP 203: Sensor Humo, Etiqueta (T:A ap 203) Bajo Cielorraso, Direccion: 19',
        'AP 204: Sensor Humo, Etiqueta (T:A ap 204 hall) Bajo Cielorraso, Direccion: 21', 'AP 204: Sensor Humo, Etiqueta (T:A ap 204 ent) Bajo Cielorraso, Direccion: 22',
        'AP 204: Sensor Humo, Etiqueta (T:A ap 204 hall) Bajo Cielorraso, Direccion: 23'
      ]},
      { nombre: 'Piso N°3: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:A P3 Jaladora hall) En Pared, Direccion: 29', 'Sensor Humo: Etiqueta (T:A P3 hall), Direccion: 30',
        'AP 302: Sensor Humo, Etiqueta (T:A ap 302) Bajo Cielorraso, Direccion: 28', 'Sensor Humo: Etiqueta (T:A P3 hall) En Pared, Direccion: 32',
        'AP 303: Sensor Humo, Etiqueta (T:A ap 303) Bajo Cielorraso, Direccion: 31', 'AP 304: Sensor Humo, Etiqueta (T:A ap 304 hall) Bajo Cielorraso, Direccion: 33',
        'AP 304: Sensor Humo, Etiqueta (T:A ap 304 ent) Bajo Cielorraso, Direccion: 34', 'AP 304: Sensor Humo, Etiqueta (T:A ap 304 hall) Bajo Cielorraso, Direccion: 35'
      ]},
      { nombre: 'Piso N°4: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:A P4 Jaladora hall) En Pared, Direccion: 48', 'Sensor Humo: Etiqueta (T:A P4 hall), Direccion: 38',
        'AP 401: Sensor Humo, Etiqueta (T:A ap 401 hall) Bajo Cielorraso, Direccion: 44', 'AP 401: Sensor Humo, Etiqueta (T:A ap 401 hall) Bajo Cielorraso, Direccion: 45',
        'AP 401: Sensor Humo, Etiqueta (T:A ap 401 ent) Bajo Cielorraso, Direccion: 46', 'AP 403: Sensor Humo, Etiqueta (T:A ap 403 ent) Bajo Cielorraso, Direccion: 40',
        'AP 403: Sensor Humo, Etiqueta (T:A ap 403 hall) Bajo Cielorraso, Direccion: 41', 'AP 403: Sensor Humo, Etiqueta (T:A ap 403 hall) Bajo Cielorraso, Direccion: 42'
      ]},
      { nombre: 'Piso N°5: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:A P5 Jaladora hall) En Pared, Direccion: 49', 'Sensor Humo: Etiqueta (T:A P5 hall), Direccion: 51',
        'Sensor Humo: Etiqueta (T:A P5 hall), Direccion: 56', 'AP 501: Sensor Humo, Etiqueta (T:A ap 501 hall) Bajo Cielorraso, Direccion: 50',
        'AP 501: Sensor Humo, Etiqueta (T:A ap 501 ent) Bajo Cielorraso, Direccion: 52', 'AP 502: Sensor Humo, Etiqueta (T:A ap 502 hall) Bajo Cielorraso, Direccion: 54',
        'AP 502: Sensor Humo, Etiqueta (T:A ap 502 ent) Bajo Cielorraso, Direccion: 55', 'AP 502: Sensor Humo, Etiqueta (T:A ap 502 hall), Direccion: 57'
      ]}
    ],
    'Riba Torre B: Sensores y Jaladoras': [
      { nombre: 'Estacionamiento TB', items: [
        'Sensor Subsuelo: Humo, etiqueta (T:B SS Hall lavadero) Direccion: 1', 'Sensor Subsuelo: Humo, etiqueta (T:B SS lavadero) Direccion: 2',
        'Sensor Subsuelo: Humo, etiqueta (T:B SS lavadero) Direccion: 3', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 4',
        'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 5', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 7',
        'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 8', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 9',
        'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 10', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 12',
        'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 13', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 15',
        'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 17', 'Sensor Subsuelo: Temperatura, etiqueta (T:B SS estacionamiento) Direccion: 18',
        'Sensor Subsuelo: Humo, etiqueta (T:B SS estacionamiento) Direccion: 20', 'Sensor Subsuelo: Humo, etiqueta (T:B SS estacionamiento) Direccion: 22',
        'Sensor Subsuelo: Humo, etiqueta (T:B SS estacionamiento) Direccion: 23', 'Sensor Subsuelo: Humo, etiqueta (T:B SS estacionamiento) Direccion: 24',
        'Sensor Subsuelo: Humo, etiqueta (T:B SS Bombas) Direccion: 93', 'Sensor Subsuelo: Humo, etiqueta (T:B SS contadores) Direccion: 125'
      ]},
      { nombre: 'Planta Baja TB', items: [
        'Pulsador: En Pared, Etiqueta (T:B PB Jaladora Hall), Direccion: 30', 'Sensor PB: Humo, Etiqueta (T:B PB hall) Direccion: 25',
        'Sensor PB: Humo, Etiqueta (T:B PB hall) Direccion: 28', 'Sensor PB: Humo, Etiqueta (T:B PB hall) Direccion: 29',
        'Pulsador: En Pared, Etiqueta (T:B PB Jaladora), Direccion: 116', 'Pulsador: En Pared, Etiqueta (T:B PB hall), Direccion: 118',
        'Pulsador: En Pared, Etiqueta (T:B PB hall), Direccion: 120'
      ]},
      { nombre: 'Piso N°1: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:B P1 Jaladora hall) En Pared, Direccion: 31', 'Pulsador: Etiqueta (T:B P1 Jaladora hall) En Pared, Direccion: 108',
        'Sensor Humo: Etiqueta (T:B P1 hall), Direccion: 35', 'Sensor Humo: Etiqueta (T:B P1 hall), Direccion: 38',
        'AP 101: Sensor Humo, Etiqueta (T:B P1 ap 101 hall), Direccion: 32', 'AP 101: Sensor Humo, Etiqueta (T:B P1 ap 101 ent), Direccion: 33',
        'AP 101: Sensor Humo, Etiqueta (T:B P1 ap 101 hall), Direccion: 34', 'AP 102: Sensor Humo, Etiqueta (T:B P1 ap 102 hall), Direccion: 36',
        'AP 103: Sensor Humo, Etiqueta (T:B P1 ap 103 hall), Direccion: 37', 'AP 104: Sensor Humo, Etiqueta (T:B P1 ap 104 hall), Direccion: 39',
        'AP 104: Sensor Humo, Etiqueta (T:B P1 ap 104 ent), Direccion: 40', 'AP 104: Sensor Humo, Etiqueta (T:B P1 ap 104 hall), Direccion: 41'
      ]},
      { nombre: 'Piso N°2: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:B P2 Jaladora hall) En Pared, Direccion: 42', 'Pulsador: Etiqueta (T:B P2 Jaladora hall) En Pared, Direccion: 54',
        'Sensor Humo: Etiqueta (T:B P2 hall), Direccion: 47', 'Sensor Humo: Etiqueta (T:B P2 hall), Direccion: 50',
        'AP 201: Sensor Humo, Etiqueta (T:B P2 ap 201 hall), Direccion: 44', 'AP 201: Sensor Humo, Etiqueta (T:B P2 ap 201 hall), Direccion: 45',
        'AP 202: Sensor Humo, Etiqueta (T:B P2 ap 202 hall), Direccion: 48', 'AP 203: Sensor Humo, Etiqueta (T:B P2 ap 203 hall), Direccion: 49',
        'AP 204: Sensor Humo, Etiqueta (T:B P2 ap 204 hall), Direccion: 51', 'AP 204: Sensor Humo, Etiqueta (T:B P2 ap 204 ent), Direccion: 52',
        'AP 204: Sensor Humo, Etiqueta (T:B P2 ap 204 hall), Direccion: 53'
      ]},
      { nombre: 'Piso N°3: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:B P3 Jaladora hall) En Pared, Direccion: 66', 'Pulsador: Etiqueta (T:B P3 Jaladora hall) En Pared, Direccion: 102',
        'Sensor Humo: Etiqueta (T:B P3 hall), Direccion: 59', 'Sensor Humo: Etiqueta (T:B P3 hall), Direccion: 62',
        'AP 301: Sensor Humo, Etiqueta (T:B P3 ap 301 ent), Direccion: 57', 'AP 302: Sensor Humo, Etiqueta (T:B P3 ap 302 hall), Direccion: 60',
        'AP 304: Sensor Humo, Etiqueta (T:B P3 ap 304 hall), Direccion: 63', 'AP 304: Sensor Humo, Etiqueta (T:B P3 ap 304 ent), Direccion: 64',
        'AP 304: Sensor Humo, Etiqueta (T:B P3 ap 304 hall), Direccion: 65'
      ]},
      { nombre: 'Piso N°4: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:B P4 Jaladora hall) En Pared, Direccion: 67', 'Pulsador: Etiqueta (T:B P4 Jaladora hall) En Pared, Direccion: 84',
        'Sensor Humo: Etiqueta (T:B P4 hall), Direccion: 6', 'Sensor Humo: Etiqueta (T:B P4 hall), Direccion: 85',
        'AP 404: Sensor Humo, Etiqueta (T:B P4 ap 404 hall), Direccion: 72', 'AP 404: Sensor Humo, Etiqueta (T:B P4 ap 404 hall), Direccion: 75',
        'AP 404: Sensor Humo, Etiqueta (T:B P4 ap 404 ent), Direccion: 76', 'AP 404: Sensor Humo, Etiqueta (T:B P4 ap 404 hall), Direccion: 77'
      ]},
      { nombre: 'Piso N°5: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (T:B P5 Jaladora hall) En Pared, Direccion: 82', 'Pulsador: Etiqueta (T:B P5 Jaladora hall) En Pared, Direccion: 90',
        'Sensor Humo: Etiqueta (T:B P5 hall), Direccion: 95', 'Sensor Humo: Etiqueta (T:B P5 hall), Direccion: 99',
        'AP 501: Sensor Humo, Etiqueta (T:B P5 ap 501 hall), Direccion: 79', 'AP 501: Sensor Humo, Etiqueta (T:B P5 ap 501 serv), Direccion: 80',
        'AP 501: Sensor Humo, Etiqueta (T:B P5 ap 501 ent), Direccion: 81', 'AP 502: Sensor Humo, Etiqueta (T:B P5 ap 502 hall), Direccion: 96',
        'AP 502: Sensor Humo, Etiqueta (T:B P5 ap 502 hall), Direccion: 97', 'AP 502: Sensor Humo, Etiqueta (T:B P5 ap 502 ent), Direccion: 98'
      ]}
    ],
    'Riba Torre C: Sensores y Jaladoras': [
      { nombre: 'Estacionamiento TC', items: [
        'Sensor Subsuelo: Temperatura, Direccion: 4', 'Sensor Subsuelo: Temperatura, Direccion: 5', 'Sensor Subsuelo: Temperatura, Direccion: 6',
        'Sensor Subsuelo: Temperatura, Direccion: 7', 'Sensor Subsuelo: Temperatura, Direccion: 8', 'Sensor Subsuelo: Temperatura, Direccion: 9',
        'Sensor Subsuelo: Temperatura, Direccion: 13', 'Sensor Subsuelo: Temperatura, Direccion: 14', 'Sensor Subsuelo: Temperatura, Direccion: 15',
        'Sensor Subsuelo: Temperatura, Direccion: 16', 'Sensor Subsuelo: Temperatura, Direccion: 17', 'Sensor Subsuelo: Temperatura, Direccion: 19',
        'Sensor Subsuelo: Temperatura, Direccion: 20', 'Sensor Subsuelo: Temperatura, Direccion: 21', 'Sensor Subsuelo: Temperatura, Direccion: 22',
        'Sensor Subsuelo: Temperatura, Direccion: 23', 'Sensor Subsuelo: Temperatura, Direccion: 24',
        'Sensor Subsuelo: Lavadero, Humo, Direccion: 2', 'Sensor Subsuelo: Hab. tras el Lavadero, Humo, Direccion: 3',
        'Sensor Subsuelo: Sala de Bombas, Direccion: 11', 'Sensor Subsuelo: Sala de Contadores, Humo, Direccion: 25'
      ]},
      { nombre: 'Planta Baja TC', items: [
        'Pulsador: En Pared, Jaladora TB, Direccion: 26', 'Pulsador: En Pared, Jaladora TA, Direccion: 30',
        'Sensor PB: Humo, Direccion: 27', 'Sensor PB: Humo, Direccion: 28', 'Sensor PB: Humo, Direccion: 29'
      ]},
      { nombre: 'Piso N°1: Jaladoras, Sensores y Sirenas', items: [
        'Pulsador: Etiqueta (TB P1 Jaladora hall) En Pared, Direccion: 32',
        'Sensor Humo: Etiqueta (humo sobre cielorraso) Sobre Cielorraso Hall, Direccion: 34',
        'Sensor Humo: Etiqueta (AP 104 hall), Direccion: 35', 'Sensor Humo: Etiqueta (AP 104 hall), Direccion: 37',
        'Sensor Humo: Etiqueta (humo sobre cielorraso) Sobre Cielorraso Hall TA, Direccion: 43',
        'Sensor Humo: Etiqueta (humo hall TA P1) Bajo Cielorraso Hall, Direccion: 34',
        'Pulsador: Etiqueta (TA P1 Jaladora hall) En Pared, Direccion: 46', 'Pulsador: Etiqueta (TB P1 Jaladora hall) En Pared, Direccion: 48'
      ]},
      { nombre: 'Piso N°2: Jaladoras, Sensores y Sirenas', items: [
        'AP 201: Sensor Humo, Etiqueta (ap 201 hall) Bajo Cielorraso, Direccion: 58',
        'AP 204: Sensor Humo (W), Etiqueta (ap 204 hall), Direccion: 51', 'AP 204: Sensor Humo (W), Etiqueta (ap 204 hall), Direccion: 53',
        'Sensor Humo (W): TA Piso 2, Etiqueta (Humo Hall), Direccion: 60', 'Pulsador: TA Piso 2, Etiqueta (Jaladora TA) En Pared, Direccion: 62',
        'Pulsador: TB Piso 2, Etiqueta (Jaladora T.B) En Pared, Direccion: 64', 'Sensor Humo (W): TA Piso 2, Etiqueta (Humo Hall TB), Direccion: 64'
      ]},
      { nombre: 'Piso N°3: Jaladoras, Sensores y Sirenas', items: [
        'AP 3: Sensor Humo, Piso 3, Etiqueta (ap3_hall), Direccion: 67', 'AP 3: Sensor Humo, Piso 3, Etiqueta (ap3_entrada), Direccion: 68',
        'AP 3: Sensor Humo, Piso 3, Etiqueta (ap3_hall), Direccion: 69', 'AP 302: Sensor Humo, Piso 3, Etiqueta (ap302_hall), Direccion: 70',
        'AP 301: Sensor Humo, Piso 3, Etiqueta (ap301_hall), Direccion: 71', 'AP 301: Sensor Humo, Piso 3, Etiqueta (ap301_hall), Direccion: 73',
        'Pulsador: TA Piso 2, Etiqueta (Jaladora TA) En Pared, Direccion: 77', 'Pulsador: TB Piso 2, Etiqueta (Jaladora TB) En Pared, Direccion: 79',
        'Sensor Humo (W): TB Piso 3, Etiqueta (Humo Hall), Direccion: 80', 'AP 301: Sensor Humo, Piso 3, Etiqueta (AP 301 hall), Direccion: 108',
        'AP 301: Sensor Humo, Piso 3, Etiqueta (AP 301 entrada), Direccion: 107'
      ]},
      { nombre: 'Piso N°4: Jaladoras, Sensores y Sirenas', items: [
        'AP 402: Sensor Humo, Etiqueta (T:A ap 402 hall) Bajo Cielorraso, Direccion: 82',
        'AP 402: Sensor Humo, Etiqueta (T:A ap 402 cuarto de servicio), Direccion: 83', 'AP 402: Sensor Humo, Etiqueta (T:A ap 402 hall), Direccion: 86',
        'AP 402: Sensor Humo, Etiqueta (T:A ap 402 hall), Direccion: 87', 'AP 401: Sensor Humo, Etiqueta (T:A ap 401 entrada), Direccion: 90',
        'AP 401: Sensor Humo, Etiqueta (T:A ap 401 hall), Direccion: 91', 'AP 401: Sensor Humo, Etiqueta (humo 401), Direccion: 92',
        'Pulsador: TB Piso 4, Etiqueta (Jaladora TB) En Pared, Direccion: 97', 'Pulsador: TB Piso 4, Etiqueta (Jaladora TB) En Pared, Direccion: 99',
        'Sensor Humo: TB Piso 4, Etiqueta (hall TB), Direccion: 100', 'Sensor Humo: TB Piso..., Etiqueta (Sin ETIQUETA REVISAR), Direccion: 101',
        'AP 4: Sensor Humo, Etiqueta (T:A ap4_cuarto de servicio), Direccion: 103', 'AP 4: Sensor Humo, Etiqueta (T:A ap4_comedor), Direccion: 104',
        'AP ?: Sensor Humo, Etiqueta (T:A ap_hall), Direccion: 102', 'Sensor Humo: TA Piso 4, Etiqueta (hall TA), Direccion: 110',
        'Pulsador: TA Piso 4, Etiqueta (T:A P4 Jaladora TA) En Pared, Direccion: 112'
      ]}
    ]
  };
  for (const [sistema, secciones] of Object.entries(PLANTILLAS_INICIALES)) {
    await pool.query('insert into plantillas_mantenimiento (sistema, secciones) values ($1,$2) on conflict (sistema) do nothing', [sistema, JSON.stringify(secciones)]);
  }
}).catch(e => console.error('No se pudo crear/precargar plantillas_mantenimiento:', e.message));
pool.query('alter table telegram_notificaciones_ticket add column if not exists es_grupo boolean default false').catch(e => console.error('No se pudo migrar es_grupo:', e.message));
// Migración automática: columnas para la encuesta de satisfacción que se manda al resolver un ticket.
pool.query('alter table tickets add column if not exists satisfaccion_token text').catch(e => console.error('No se pudo migrar satisfaccion_token:', e.message));
pool.query('alter table tickets add column if not exists satisfaccion text').catch(e => console.error('No se pudo migrar satisfaccion:', e.message));
pool.query('alter table tickets add column if not exists satisfaccion_fecha timestamptz').catch(e => console.error('No se pudo migrar satisfaccion_fecha:', e.message));
// Guarda cuándo se mandó la última encuesta, para no volver a mandarla si el ticket se reabre y se
// vuelve a resolver poco después (evita el círculo: se reabre por la respuesta del cliente a la
// encuesta → se resuelve de nuevo → se manda otra encuesta → confunde al cliente otra vez).
pool.query('alter table tickets add column if not exists encuesta_ultima_fecha timestamptz').catch(e => console.error('No se pudo migrar encuesta_ultima_fecha:', e.message));
// Migración automática: checklist de pasos por categoría (plantillas en configuracion, estado por ticket).
pool.query(`alter table configuracion add column if not exists checklist_categorias jsonb not null default '{}'::jsonb`).catch(e => console.error('No se pudo migrar checklist_categorias:', e.message));
pool.query(`alter table tickets add column if not exists checklist_estado jsonb not null default '{}'::jsonb`).catch(e => console.error('No se pudo migrar checklist_estado:', e.message));
// Migración automática: pregunta "¿te entregaron la caja de domótica?" en el formulario de agendar turno.
pool.query('alter table citas add column if not exists caja_domotica boolean').catch(e => console.error('No se pudo migrar caja_domotica:', e.message));
// Migración automática: notas internas del turno (ayuda-memoria del técnico, nunca visibles para el
// cliente) — un array de {texto, autor, fecha}, más nueva al final.
pool.query(`alter table citas add column if not exists notas_internas jsonb not null default '[]'::jsonb`).catch(e => console.error('No se pudo migrar notas_internas:', e.message));
// Migración automática: foto de perfil del usuario (se guarda como archivo en el mismo storage que los adjuntos).
pool.query('alter table usuarios add column if not exists foto_path text').catch(e => console.error('No se pudo migrar foto_path:', e.message));
// Migración automática: orden/prioridad entre automatizaciones (cuál se evalúa primero si dos podrían
// coincidir con el mismo texto) y a quién asignar el ticket como acción de un paso, además de cambiarle
// el estado.
pool.query('alter table automatizaciones add column if not exists orden integer').catch(e => console.error('No se pudo migrar orden en automatizaciones:', e.message));
pool.query('alter table automatizacion_pasos add column if not exists asignado_a uuid').catch(e => console.error('No se pudo migrar asignado_a en automatizacion_pasos:', e.message));
// Migración automática: vincular cada ticket a un edificio concreto (antes solo se podía inferir del asunto).
pool.query('alter table tickets add column if not exists edificio text').catch(e => console.error('No se pudo migrar edificio:', e.message));
// Migración automática: dato de Torre del ticket (junto con Apartamento), para precargar el Pedido de Tag.
pool.query('alter table tickets add column if not exists torre text').catch(e => console.error('No se pudo migrar torre:', e.message));
// Migración automática: Subcategoría, solo aplica cuando Categoría es "Soporte Técnico" (CCTV, Domótica, etc.).
// Los tickets viejos que ya tenían cargada una de estas categorías técnicas se migran una sola vez:
// pasan su valor actual a subcategoria y quedan con categoria="Soporte Técnico".
pool.query('alter table tickets add column if not exists subcategoria text').catch(e => console.error('No se pudo migrar subcategoria:', e.message));
pool.query(`update tickets set subcategoria=categoria, categoria='Soporte Técnico'
  where subcategoria is null and categoria in ('CCTV','Domótica','Control de acceso','Redes')`)
  .catch(e => console.error('No se pudo migrar categorías técnicas viejas a subcategoria:', e.message));
// Migración automática: crea las tablas del módulo Tags (control de acceso) si todavía no existen.
pool.query(`create table if not exists edificios_tags (
  id serial primary key,
  edificio text unique not null,
  cantidad_peatonal integer not null default 0,
  cantidad_vehicular integer not null default 0
)`).catch(e => console.error('No se pudo crear edificios_tags:', e.message));
pool.query(`create table if not exists tags_pedidos (
  id serial primary key,
  nombre_cliente text not null,
  edificio text,
  torre text,
  unidad text,
  tipo_tags text,
  cantidad_tags integer not null,
  entregado boolean not null default false,
  costo numeric,
  ticket text,
  tag_num text,
  creado_por text,
  fecha_pedido timestamptz not null default now(),
  fecha_entrega timestamptz
)`).catch(e => console.error('No se pudo crear tags_pedidos:', e.message));
// Recibo (no fiscal) que se genera solo al marcar un pedido de tag como entregado, con numeración
// correlativa propia — mismo espíritu que el contador de comprobantes de Servicio Técnico. No se
// vuelve a generar uno nuevo si ya existía (ej. al reimprimir), así el número no cambia.
pool.query(`create table if not exists tags_recibos_contador (
  id smallint primary key default 1,
  valor integer not null default 0
)`).catch(e => console.error('No se pudo crear tags_recibos_contador:', e.message));
pool.query(`create table if not exists tags_recibos (
  id serial primary key,
  pedido_id integer not null,
  numero text not null,
  correlativo integer not null,
  generado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear tags_recibos:', e.message));
async function nextTagsReciboNumero() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `insert into tags_recibos_contador (id, valor) values (1, 1)
       on conflict (id) do update set valor = tags_recibos_contador.valor + 1
       returning valor`
    );
    await client.query('COMMIT');
    const correlativo = r.rows[0].valor;
    return { correlativo, numero: `R-TAG-${String(correlativo).padStart(5, '0')}` };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
// Ventas de tags "por lote": una Administración compra de una sola vez una cantidad de tags que
// gestiona por su cuenta (no se entregan uno por uno ni se descuentan del stock de peatonales/
// vehiculares del edificio, que es para pedidos individuales que Borcam entrega puerta a puerta).
pool.query(`create table if not exists tags_ventas_lote (
  id serial primary key,
  cliente text not null,
  cantidad_peatonal integer not null default 0,
  cantidad_vehicular integer not null default 0,
  costo numeric,
  notas text,
  creado_por text,
  fecha timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear tags_ventas_lote:', e.message));
// Una misma compra puede incluir los dos tipos de tag (ej: la Administración pide 50 peatonales y
// 20 vehiculares juntos) — se guardan como cantidades separadas en la misma fila en vez de forzar
// a registrar dos ventas por separado.
pool.query(`alter table tags_ventas_lote add column if not exists cantidad_peatonal integer not null default 0`).catch(() => {});
pool.query(`alter table tags_ventas_lote add column if not exists cantidad_vehicular integer not null default 0`).catch(() => {});
// Migración automática: crea la tabla de turnos de Servicio Técnico (submenú de Calendario) si todavía no existe.
// Migración automática: documentos del edificio (actas, manuales, contratos) que el cliente ve desde
// el portal. Si cliente_id es null, el documento es general y lo ven todos los clientes con portal.
pool.query(`create table if not exists documentos_edificio (
  id uuid primary key,
  cliente_id uuid,
  nombre text not null,
  categoria text not null default 'Otro',
  path text not null,
  mime text,
  size bigint,
  subido_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear documentos_edificio:', e.message));
// Corrige el tipo de cliente_id si la tabla se llegó a crear antes con el tipo equivocado (integer):
// clientes.id es uuid, y esa discrepancia hacía caer el servidor al hacer el join con clientes.
pool.query('alter table documentos_edificio alter column cliente_id type uuid using cliente_id::text::uuid')
  .catch(e => console.error('No se pudo corregir el tipo de cliente_id en documentos_edificio:', e.message));
// Proveedores y Servicios: empresas de mantenimiento que una Administración carga para un Edificio
// puntual que gestiona. Por ahora solo lo pueden cargar cuentas con rol "Administración" (desde el
// portal) o el staff (desde el panel); arranca con los campos mínimos, se va a ir ampliando.
pool.query(`create table if not exists proveedores (
  id serial primary key,
  nombre text not null,
  edificio_cliente_id uuid not null,
  telefono text,
  correo text,
  creado_por_cliente_id uuid,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear proveedores:', e.message));
pool.query(`create table if not exists servicios_tecnicos (
  id serial primary key,
  ticket_id uuid,
  ticket_numero text,
  titulo text not null,
  fecha_hora timestamptz not null,
  duracion_minutos integer,
  todo_el_dia boolean not null default false,
  estado text not null default 'pendiente',
  creado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear servicios_tecnicos:', e.message));
// Migración automática: módulo de Servicio Técnico completo (costos, presupuestos y aprobación del
// cliente). Un servicio técnico siempre queda asociado a un cliente/edificio (para llevar historial),
// pero el ticket sigue siendo opcional — se puede cargar una visita sin que exista un reclamo previo.
pool.query('alter table servicios_tecnicos add column if not exists cliente_id uuid').catch(e => console.error('No se pudo migrar cliente_id en servicios_tecnicos:', e.message));
pool.query(`alter table servicios_tecnicos add column if not exists presupuesto_adjuntos jsonb not null default '[]'::jsonb`).catch(e => console.error('No se pudo migrar presupuesto_adjuntos:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_enviado boolean not null default false').catch(e => console.error('No se pudo migrar presupuesto_enviado:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_enviado_fecha timestamptz').catch(e => console.error('No se pudo migrar presupuesto_enviado_fecha:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_enviado_a text').catch(e => console.error('No se pudo migrar presupuesto_enviado_a:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_aprobado boolean not null default false').catch(e => console.error('No se pudo migrar presupuesto_aprobado:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_aprobado_fecha timestamptz').catch(e => console.error('No se pudo migrar presupuesto_aprobado_fecha:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_aprobado_ip text').catch(e => console.error('No se pudo migrar presupuesto_aprobado_ip:', e.message));
// Token para que el cliente pueda dar conformidad del presupuesto desde un link directo (mail),
// sin tener que entrar al portal — hay clientes que nunca llegan a loguearse ahí.
pool.query('alter table servicios_tecnicos add column if not exists presupuesto_token uuid').catch(e => console.error('No se pudo migrar presupuesto_token:', e.message));
// Firma de conformidad al marcar el service como realizado: aclaración (nombre/apellido/cédula) +
// la firma dibujada en el celular del técnico, guardada como imagen. Si no había nadie en el momento
// de cerrar el service, queda la constancia igual (firma_sin_firma) con el motivo, en vez de firma.
pool.query('alter table servicios_tecnicos add column if not exists firma_nombre text').catch(e => console.error('No se pudo migrar firma_nombre:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_apellido text').catch(e => console.error('No se pudo migrar firma_apellido:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_cedula text').catch(e => console.error('No se pudo migrar firma_cedula:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_path text').catch(e => console.error('No se pudo migrar firma_path:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_sin_firma boolean not null default false').catch(e => console.error('No se pudo migrar firma_sin_firma:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_motivo_sin_firma text').catch(e => console.error('No se pudo migrar firma_motivo_sin_firma:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists firma_fecha timestamptz').catch(e => console.error('No se pudo migrar firma_fecha:', e.message));
// Algunos clientes no quieren factura oficial y solo piden el comprobante interno, sin discriminar
// IVA — por eso el IVA se puede activar/desactivar por servicio (por defecto va con IVA, como siempre).
pool.query('alter table servicios_tecnicos add column if not exists aplica_iva boolean not null default true').catch(e => console.error('No se pudo migrar aplica_iva:', e.message));
// Recordatorio automático del turno (se manda por Telegram cuando falta poco), estado intermedio
// "en curso" (además de pendiente/realizado) y registro de reprogramaciones, para no perder el
// historial cuando se mueve la fecha de un turno.
pool.query('alter table servicios_tecnicos add column if not exists recordatorio_enviado boolean not null default false').catch(e => console.error('No se pudo migrar recordatorio_enviado:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists iniciado_en timestamptz').catch(e => console.error('No se pudo migrar iniciado_en:', e.message));
// Técnico asignado a la visita (quién va a ir): se elige al agendar y se puede cambiar después
// (por ejemplo si el técnico asignado no puede ir), sin perder el resto de la carga del turno.
pool.query('alter table servicios_tecnicos add column if not exists tecnico_asignado_id uuid').catch(e => console.error('No se pudo migrar tecnico_asignado_id:', e.message));
// Migración automática: qué se hizo realmente en la visita (hoy solo quedaba registro de que se
// visitó y quién firmó, pero no un detalle del trabajo — lo carga el técnico al cerrar el service,
// y se puede corregir después desde el detalle.
pool.query('alter table servicios_tecnicos add column if not exists detalle_realizado text').catch(e => console.error('No se pudo migrar detalle_realizado:', e.message));
// Migración automática: registro de pago del service. Solo aplica a services con costos cargados;
// el pago es siempre por el total (visita + equipos), no se manejan pagos parciales.
pool.query('alter table servicios_tecnicos add column if not exists pagado boolean not null default false').catch(e => console.error('No se pudo migrar pagado:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists pagado_fecha timestamptz').catch(e => console.error('No se pudo migrar pagado_fecha:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists pagado_medio text').catch(e => console.error('No se pudo migrar pagado_medio:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists pagado_nota text').catch(e => console.error('No se pudo migrar pagado_nota:', e.message));
// Migración automática: marca services que nunca van a tener costo (visitas de diagnóstico/relevamiento),
// para que la barra de progreso salte directo a "En curso" sin pasar por la etapa de presupuesto.
pool.query(`alter table servicios_tecnicos add column if not exists fotos_visita jsonb not null default '[]'::jsonb`).catch(e => console.error('No se pudo migrar fotos_visita:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists sin_costo boolean not null default false').catch(e => console.error('No se pudo migrar sin_costo:', e.message));
pool.query('alter table servicios_tecnicos add column if not exists descripcion text').catch(e => console.error('No se pudo migrar descripcion:', e.message));
// Migración automática: fecha de la reserva, leída automáticamente del cuerpo del correo cuando el
// remitente es uno de los que mandan la fecha en un formato reconocible (Reservate, Bilu Biarritz).
// Solo sirve para avisar en la sección Reservas que un ticket sin agendar está por vencer — no agenda
// nada solo ni dispara ningún cierre automático.
pool.query('alter table tickets add column if not exists fecha_reserva_detectada date').catch(e => console.error('No se pudo migrar fecha_reserva_detectada:', e.message));
pool.query(`create table if not exists servicios_tecnicos_reprogramaciones (
  id serial primary key,
  servicio_id integer not null,
  fecha_hora_anterior timestamptz not null,
  fecha_hora_nueva timestamptz not null,
  motivo text,
  reprogramado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear servicios_tecnicos_reprogramaciones:', e.message));
// Calendario de reservas: se agenda desde un ticket de la sección "Reservas" (botón "Agendar esta
// reserva"), igual que un servicio técnico, pero sin costos ni presupuestos — solo fecha/hora y
// estado. Antes esto se resolvía descargando un .ics suelto que el sistema no volvía a ver; ahora
// queda guardado y se puede reprogramar, marcar como realizada o cancelar desde su propio calendario.
pool.query(`create table if not exists reservas_calendario (
  id serial primary key,
  ticket_id uuid,
  ticket_numero text,
  cliente_id uuid,
  titulo text not null,
  fecha_hora timestamptz not null,
  duracion_minutos integer,
  todo_el_dia boolean not null default false,
  estado text not null default 'pendiente',
  creado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear reservas_calendario:', e.message));
// El formulario de "Agendar esta reserva" pasó de ser fecha/hora/duración genéricos a campos
// propios de una reserva de espacio común: Horario (franja, texto libre por ahora), Servicio
// (qué se reservó, texto libre por ahora) y quién la realizó. Se agregan como columnas nuevas,
// sin tocar duracion_minutos/todo_el_dia (quedan sin uso para este calendario, pero no se borran
// por si en algún momento se vuelven a necesitar).
pool.query('alter table reservas_calendario add column if not exists horario text').catch(e => console.error('No se pudo migrar horario en reservas_calendario:', e.message));
pool.query('alter table reservas_calendario add column if not exists servicio text').catch(e => console.error('No se pudo migrar servicio en reservas_calendario:', e.message));
pool.query('alter table reservas_calendario add column if not exists realizado_por text').catch(e => console.error('No se pudo migrar realizado_por en reservas_calendario:', e.message));
pool.query('alter table reservas_calendario add column if not exists edificio text').catch(e => console.error('No se pudo migrar edificio en reservas_calendario:', e.message));
// Catálogo de costos recurrentes (mano de obra, viáticos, un modelo de cerradura, etc.) para no
// tener que tipear el precio cada vez; igual siempre se puede cargar un costo puntual libre.
pool.query(`create table if not exists catalogo_costos_servicio (
  id serial primary key,
  nombre text not null,
  precio numeric not null,
  moneda text not null default 'UYU',
  activo boolean not null default true
)`).catch(e => console.error('No se pudo crear catalogo_costos_servicio:', e.message));
// Cada ítem de costo cargado en un servicio técnico puntual (venga del catálogo o sea libre).
pool.query(`create table if not exists costos_servicio_tecnico (
  id serial primary key,
  servicio_id integer not null,
  descripcion text not null,
  cantidad numeric not null default 1,
  precio_unitario numeric not null,
  moneda text not null default 'UYU',
  catalogo_item_id integer,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear costos_servicio_tecnico:', e.message));
// Comprobante de Servicio Técnico: recibo no fiscal (no sustituye a la factura DGI) que se le entrega
// al cliente con el detalle de una visita ya con costos cargados. Numeración correlativa propia (serie
// "A", ej. A-00001) guardada en una fila única, igual de espíritu que el contador de tickets de arriba.
pool.query(`create table if not exists comprobantes_contador (
  id smallint primary key default 1,
  valor integer not null default 0
)`).catch(e => console.error('No se pudo crear comprobantes_contador:', e.message));
pool.query(`create table if not exists comprobantes_servicio_tecnico (
  id serial primary key,
  servicio_id integer not null,
  numero text not null,
  correlativo integer not null,
  generado_por text,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo crear comprobantes_servicio_tecnico:', e.message));
async function nextComprobanteNumero() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `insert into comprobantes_contador (id, valor) values (1, 1)
       on conflict (id) do update set valor = comprobantes_contador.valor + 1
       returning valor`
    );
    await client.query('COMMIT');
    const correlativo = r.rows[0].valor;
    return { correlativo, numero: `A-${String(correlativo).padStart(5, '0')}` };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
app.use(express.json({ limit: '30mb' }));
app.use(cookieSession({
  name: 'ticketera_session',
  secret: process.env.COOKIE_SECRET || 'cambia-este-secreto',
  maxAge: 30 * 24 * 60 * 60 * 1000
}));
app.use(express.static(path.join(__dirname, 'public')));
const ESTADOS = ['Abierto', 'En progreso', 'Esperando al Cliente', 'Resuelto', 'Cerrado'];
const CATEGORIAS = ['Soporte Técnico', 'Infraestructura', 'Administración', 'Recursos Humanos', 'Otro'];
// Subcategorías: solo tienen sentido cuando la Categoría elegida es "Soporte Técnico". Para agregar
// una nueva, alcanza con sumarla a esta lista (no hace falta migración de base de datos).
const SUBCATEGORIAS_SOPORTE_TECNICO = ['CCTV', 'Domótica', 'Control de acceso', 'Redes', 'Incendio', 'Portería', 'Alarma', 'Otro'];
// Las subcategorías son editables desde el sistema (se guardan en configuracion.subcategorias_soporte).
// Si todavía no se editaron, se usa esta lista inicial.
pool.query(`alter table configuracion add column if not exists subcategorias_soporte jsonb`).catch(e => console.error('No se pudo migrar subcategorias_soporte:', e.message));
// API de automatización: borradores guardados por la API (no se envían solos) y la clave de acceso
// (se guarda solo el hash, nunca la clave en sí), con interruptor para desactivarla.
pool.query(`create table if not exists tickets_borradores (
  ticket_id uuid primary key references tickets(id) on delete cascade,
  cuerpo text not null,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo migrar tickets_borradores:', e.message));
pool.query('alter table configuracion add column if not exists api_auto_key_hash text').catch(e => console.error('No se pudo migrar api_auto_key_hash:', e.message));
pool.query('alter table configuracion add column if not exists api_auto_activa boolean not null default false').catch(e => console.error('No se pudo migrar api_auto_activa:', e.message));
pool.query('alter table configuracion add column if not exists api_auto_creada timestamptz').catch(e => console.error('No se pudo migrar api_auto_creada:', e.message));
pool.query('alter table configuracion add column if not exists api_auto_ultimo_uso timestamptz').catch(e => console.error('No se pudo migrar api_auto_ultimo_uso:', e.message));
// Permisos de la clave: con qué usuario actúa (autor de lo que envía) y un interruptor para permitir que
// la API mande correos a clientes. Arranca APAGADO: nada sale por API hasta que un superadmin lo enciende.
pool.query('alter table configuracion add column if not exists api_auto_usuario_id uuid references usuarios(id) on delete set null').catch(e => console.error('No se pudo migrar api_auto_usuario_id:', e.message));
pool.query('alter table configuracion add column if not exists api_auto_envios boolean not null default false').catch(e => console.error('No se pudo migrar api_auto_envios:', e.message));
// Claves de idempotencia de POST /enviar: si llega el mismo pedido dos veces, la segunda no reenvía el correo.
pool.query(`create table if not exists api_automatizacion_idempotencia (
  clave text primary key,
  ticket_numero text not null,
  huella text not null,
  respuesta jsonb,
  creado timestamptz not null default now()
)`).catch(e => console.error('No se pudo migrar api_automatizacion_idempotencia:', e.message));
pool.query(`create table if not exists api_automatizacion_log (
  id bigserial primary key,
  fecha timestamptz not null default now(),
  metodo text, ruta text, ticket text, codigo integer
)`).catch(e => console.error('No se pudo migrar api_automatizacion_log:', e.message));
async function getSubcategoriasSoporte() {
  const r = await pool.query('select subcategorias_soporte from configuracion where id=1');
  const v = r.rows[0] && r.rows[0].subcategorias_soporte;
  return Array.isArray(v) && v.length ? v : SUBCATEGORIAS_SOPORTE_TECNICO.slice();
}
async function guardarSubcategoriasSoporte(lista) {
  await pool.query('update configuracion set subcategorias_soporte=$1 where id=1', [JSON.stringify(lista)]);
}
const PRIORIDADES = ['Baja', 'Media', 'Alta', 'Urgente'];
const CARGOS = ['Técnico', 'Encargado', 'Administrativo', 'Director'];
const ROLES_CLIENTE = ['Administración', 'Integrante de Comisión', 'Intendente', 'Edificio', 'Apartamento', 'Cliente Particular'];
/* ---------------- Helpers ---------------- */
function requireStaff(req, res, next) {
  if (!req.session || req.session.type !== 'staff') return res.status(401).json({ error: 'No autenticado' });
  next();
}
function requireCliente(req, res, next) {
  if (!req.session || req.session.type !== 'cliente') return res.status(401).json({ error: 'No autenticado' });
  next();
}
// Igual que requireCliente (sesión del portal, login humano con usuario/contraseña), pero además acepta
// una API key de administración vía "Authorization: Bearer <key>" — pensada para que un sistema externo
// (como Convive) pueda traer/crear/responder tickets de UNA administración puntual sin tener que loguearse
// como si fuera una persona. Deliberadamente NO se usa en perfil/documentos/servicios: la key solo abre
// lo mínimo que necesita una integración (edificios y tickets).
async function requireClientePortalOApiKey(req, res, next) {
  if (req.session && req.session.type === 'cliente') return next();
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  const apiKey = m && m[1] ? m[1].trim() : null;
  if (!apiKey) return res.status(401).json({ error: 'No autenticado' });
  try {
    const cliente = (await pool.query('select id from clientes where api_key = $1', [apiKey])).rows[0];
    if (!cliente) return res.status(401).json({ error: 'No autenticado' });
    req.clienteIdExterno = cliente.id;
    next();
  } catch (e) {
    res.status(500).json({ error: 'Error validando la API key' });
  }
}
// Devuelve el cliente autenticado sin importar si vino por sesión de portal o por API key.
function clienteIdDeRequest(req) {
  return req.clienteIdExterno || (req.session && req.session.clienteId);
}
// Remitente de un ticket creado desde el portal. Si el pedido viene por API key (integración externa, como
// EspacioComún) y trae un remitenteEmail válido, el ticket queda a nombre de esa persona (el residente);
// en cualquier otro caso (portal web con sesión, sin mail, o mail inválido) queda el contacto del cliente.
function remitenteDeTicketPortal(req, cliente) {
  const porApi = !!req.clienteIdExterno;
  const email = porApi ? String((req.body && req.body.remitenteEmail) || '').trim().toLowerCase() : '';
  if (porApi && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const nombre = String((req.body && req.body.remitenteNombre) || '').trim().slice(0, 120);
    return { nombre: nombre || cliente.contacto_nombre || cliente.nombre, email };
  }
  return { nombre: cliente.contacto_nombre || cliente.nombre, email: cliente.correo || '' };
}
function ok(res, data) { res.json(data); }
function bad(res, msg, code) { res.status(code || 400).json({ error: msg }); }
// Una cuenta de portal (por ejemplo, una Administración) puede gestionar varios edificios a la vez.
// Devuelve el propio id del cliente más el de todos los edificios que tiene a cargo, para que el
// portal le muestre los tickets de todos ellos aunque el ticket haya llegado directo del residente
// (sin pasar por la administración) y esté asignado al cliente del edificio, no al de la administración.
async function idsClienteGestionados(clienteId) {
  const r = await pool.query('select id from clientes where id=$1 or administrado_por_id=$1', [clienteId]);
  return r.rows.map(row => row.id);
}
// Para Documentos, un Apartamento no debe ver sus propios documentos (aunque se le puedan cargar,
// para más adelante), sino los que están subidos al Edificio del que depende — al revés de cómo
// funciona para Tickets, donde el apartamento sí ve únicamente lo suyo. Para cualquier otro rol
// (Edificio, Administración, cliente sin "administrado por") el comportamiento no cambia: se sigue
// viendo lo propio más lo que administra.
async function idsDocumentosPortal(clienteId) {
  const cliente = (await pool.query('select rol_cliente, administrado_por_id from clientes where id=$1', [clienteId])).rows[0];
  if (cliente && cliente.rol_cliente === 'Apartamento' && cliente.administrado_por_id) {
    return [cliente.administrado_por_id];
  }
  return idsClienteGestionados(clienteId);
}
async function nextTicketNumero() {
  const anio = new Date().getFullYear();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `insert into contadores(anio, valor) values ($1, 1)
       on conflict (anio) do update set valor = contadores.valor + 1
       returning valor`, [anio]
    );
    await client.query('COMMIT');
    return `T-${anio}-${String(r.rows[0].valor).padStart(4, '0')}`;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
// El borrador automático solo se incluye para el personal (opts.conBorrador): el portal del cliente nunca lo ve.
async function ticketConMensajes(ticketId, opts) {
  const t = (await pool.query('select * from tickets where id=$1', [ticketId])).rows[0];
  if (!t) return null;
  const mensajes = (await pool.query('select * from mensajes where ticket_id=$1 order by fecha asc', [ticketId])).rows;
  const serviciosTecnicos = (await pool.query(
    `select s.*, coalesce((select json_agg(c.* order by c.creado asc) from costos_servicio_tecnico c where c.servicio_id = s.id), '[]'::json) as costos
     from servicios_tecnicos s where s.ticket_id=$1 order by s.fecha_hora asc`, [ticketId]
  )).rows;
  const reservasCalendario = (await pool.query('select * from reservas_calendario where ticket_id=$1 order by fecha_hora asc', [ticketId])).rows;
  const historialCliente = t.remitente_email
    ? (await pool.query(
        `select id, numero, asunto, estado, creado from tickets where remitente_email=$1 and id != $2 order by creado desc limit 15`,
        [t.remitente_email, ticketId]
      )).rows
    : [];
  let borradorAuto = null;
  if (opts && opts.conBorrador) {
    borradorAuto = (await pool.query('select cuerpo, creado from tickets_borradores where ticket_id=$1', [ticketId])).rows[0] || null;
  }
  return { ...t, mensajes, serviciosTecnicos, reservasCalendario, historialCliente, borrador_auto: borradorAuto };
}
async function collectTicketCCs(ticketId) {
  const r = await pool.query(
    `select distinct unnest(cc) as email from mensajes where ticket_id=$1 and cc is not null`, [ticketId]
  );
  return r.rows.map(row => row.email);
}
async function getConfig() {
  return (await pool.query('select * from configuracion where id=1')).rows[0];
}
let smtpTransportCache = null;
function construirTransporteSmtp(cfg) {
  if (!cfg.smtp_host || !cfg.smtp_usuario || !cfg.smtp_pass_enc) return null;
  const pass = decrypt(cfg.smtp_pass_enc);
  if (!pass) return null;
  return nodemailer.createTransport({
    host: cfg.smtp_host, port: cfg.smtp_port || 465, secure: (cfg.smtp_port || 465) == 465,
    auth: { user: cfg.smtp_usuario, pass }
  });
}
// Para enviar correos reales: exige que la casilla esté activada.
async function getSmtpTransport(cfg) {
  cfg = cfg || await getConfig();
  if (!cfg.correo_activo) return null;
  return construirTransporteSmtp(cfg);
}
// Casilla aparte, solo de envío, para las órdenes de mantenimiento — nunca la misma que la de
// tickets, así si el cliente contesta el correo no se genera un ticket sin querer.
function construirTransporteSmtpMantenimiento(cfg) {
  if (!cfg.smtp_host_mant || !cfg.smtp_usuario_mant || !cfg.smtp_pass_enc_mant) return null;
  const pass = decrypt(cfg.smtp_pass_enc_mant);
  if (!pass) return null;
  return nodemailer.createTransport({
    host: cfg.smtp_host_mant, port: cfg.smtp_port_mant || 465, secure: (cfg.smtp_port_mant || 465) == 465,
    auth: { user: cfg.smtp_usuario_mant, pass }
  });
}
async function getSmtpTransportMantenimiento(cfg) {
  cfg = cfg || await getConfig();
  if (!cfg.correo_mantenimiento_activo) return null;
  return construirTransporteSmtpMantenimiento(cfg);
}
// Envía un correo real (si la casilla está activa y configurada); si no, no hace nada.
async function demasiadosEnviosAutomaticosRecientes() {
  const r = await pool.query(`select count(*) from mensajes where automatico=true and fecha > now() - interval '1 hour'`);
  return Number(r.rows[0].count) >= 200; // margen de seguridad por debajo del límite típico de proveedores (500/hora)
}
// Genera un Message-ID propio que lleva el id del ticket incrustado (ej: <tk-<uuid-del-ticket>-xxxx@dominio>).
// Sirve para reconocer la respuesta del cliente cuando vuelva, sin depender de que el asunto se
// conserve intacto: los encabezados técnicos de threading (In-Reply-To / References) casi nunca se
// pierden, aunque el sistema de correo del cliente reescriba el asunto (como pasa con algunas
// administraciones que tienen su propio numerador y pisan el asunto al responder).
function generarMessageIdTicket(ticketId, cfg) {
  const dominio = ((cfg && (cfg.smtp_usuario || cfg.casilla_email)) || 'ticketera.borcam.com.uy').split('@').pop();
  return `<tk-${ticketId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}@${dominio}>`;
}
async function enviarEmailReal({ to, cc, subject, text, html, attachments, esAutomatico, ticketId }) {
  try {
    const cfg = await getConfig();
    const transport = await getSmtpTransport(cfg);
    if (!transport || !to) return false;
    if (esAutomatico && await demasiadosEnviosAutomaticosRecientes()) {
      console.warn('Envío automático pausado por exceso de volumen en la última hora (posible reprocesamiento masivo).');
      return false;
    }
    // Barrera extra: nunca se manda una copia a la propia casilla (ni al usuario de SMTP/IMAP), sin
    // importar de dónde haya salido ese CC (un cliente que puso mal la dirección, un campo escrito a
    // mano). Mandarse copia a uno mismo es justamente lo que arma el ida y vuelta infinito de correos.
    const direccionesPropias = [cfg.casilla_email, cfg.smtp_usuario, cfg.imap_usuario]
      .filter(Boolean).map(a => a.toLowerCase());
    const ccFiltrado = (cc || []).filter(a => a && !direccionesPropias.includes(a.toLowerCase()));
    await transport.sendMail({
      from: `"${cfg.casilla_nombre || 'Soporte'}" <${cfg.smtp_usuario}>`,
      to, cc: ccFiltrado.length ? ccFiltrado.join(',') : undefined,
      subject, text, html: html || undefined,
      attachments: attachments && attachments.length ? attachments : undefined,
      messageId: ticketId ? generarMessageIdTicket(ticketId, cfg) : undefined
    });
    return true;
  } catch (e) {
    console.error('Error enviando correo real:', e.message);
    return false;
  }
}
async function contextoTicket(ticketId) {
  const t = (await pool.query('select numero, asunto, remitente_email from tickets where id=$1', [ticketId])).rows[0];
  const ccs = await collectTicketCCs(ticketId);
  return { ...t, ccs };
}
// Se dispara cuando un ticket que estaba Resuelto/Cerrado/Esperando al Cliente se reabre solo porque
// el cliente volvió a escribir (por el portal o por correo real). Le avisa que ya se reabrió, para que
// no se quede esperando en silencio mientras el equipo lo retoma.
async function notificarReaperturaTicket(ticketId) {
  const mensaje = 'Reabrimos tu ticket automáticamente al recibir tu respuesta. En breve un integrante del equipo lo va a retomar.';
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Aviso automático · Reapertura',$2,true)`,
    [ticketId, mensaje]
  );
  const ctx = await contextoTicket(ticketId);
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: mensaje, esAutomatico: true, ticketId });
}
// Aplica un cambio de estado y, si corresponde, dispara el correo automático de "Esperando al Cliente"
// Devuelve true solo si salió el correo automático de "Esperando al Cliente" (la API lo informa).
// Con { sinAviso: true } cambia el estado pero NO manda ese aviso (lo usa la API al enviar una respuesta real,
// para que el cliente no reciba dos correos seguidos).
async function aplicarCambioEstado(ticketId, nuevoEstado, opciones) {
  const t = (await pool.query('select estado, remitente_email from tickets where id=$1', [ticketId])).rows[0];
  if (!t) return false;
  let avisoEnviado = false;
  await pool.query('update tickets set estado=$1, actualizado=now() where id=$2', [nuevoEstado, ticketId]);
  if (nuevoEstado === 'Esperando al Cliente' && t.estado !== 'Esperando al Cliente' && !(opciones && opciones.sinAviso)) {
    const ccs = await collectTicketCCs(ticketId);
    const destinatarios = [t.remitente_email, ...ccs];
    const cuerpo = 'El técnico ha respondido su consulta, estamos aguardando su respuesta para seguir con la gestión.';
    await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, destinatarios)
       values ($1,'sistema','Notificación automática',$2,$3)`,
      [ticketId, cuerpo, destinatarios]
    );
    const ctx = await contextoTicket(ticketId);
    avisoEnviado = !!(await enviarEmailReal({ to: t.remitente_email, cc: ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: cuerpo, esAutomatico: true, ticketId }));
  }
  if (nuevoEstado === 'Resuelto' && t.estado !== 'Resuelto') {
    await enviarEncuestaSatisfaccion(ticketId).catch(e => console.error('Error enviando encuesta de satisfacción:', e.message));
  }
  // Si se cierra el ticket directamente (sin pasar por "Resuelto", que ya avisa con la encuesta),
  // igual le avisamos al cliente por correo para que no se entere solo si entra al portal.
  if (nuevoEstado === 'Cerrado' && t.estado !== 'Cerrado' && t.estado !== 'Resuelto') {
    const ccs = await collectTicketCCs(ticketId);
    const cuerpo = 'Cerramos tu ticket. Si el tema vuelve a repetirse o necesitás algo más, podés responder este mismo correo o crear un ticket nuevo desde el portal.';
    await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, destinatarios)
       values ($1,'sistema','Notificación automática',$2,$3)`,
      [ticketId, cuerpo, [t.remitente_email, ...ccs]]
    );
    const ctx = await contextoTicket(ticketId);
    await enviarEmailReal({ to: t.remitente_email, cc: ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: cuerpo, esAutomatico: true, ticketId });
  }
  return avisoEnviado;
}
// Al resolver un ticket, se manda un correo aparte con dos enlaces (Sí / No) para que el cliente
// confirme si quedó conforme. Cada vez se genera un token nuevo, así una respuesta vieja no cuenta dos veces.
const DIAS_MINIMOS_ENTRE_ENCUESTAS = 15;
async function enviarEncuestaSatisfaccion(ticketId) {
  const cfg = await getConfig();
  if (cfg.encuesta_satisfaccion_activa === false) return;
  const t = (await pool.query('select encuesta_ultima_fecha from tickets where id=$1', [ticketId])).rows[0];
  if (t && t.encuesta_ultima_fecha) {
    const diasDesdeUltima = (Date.now() - new Date(t.encuesta_ultima_fecha).getTime()) / (1000 * 60 * 60 * 24);
    // Si el ticket ya recibió una encuesta hace poco (se reabrió y se volvió a resolver enseguida,
    // típicamente por una respuesta del cliente a la encuesta anterior), no se manda otra vez para no
    // confundirlo. Si pasó bastante tiempo, se asume que es un problema distinto y se manda de nuevo.
    if (diasDesdeUltima < DIAS_MINIMOS_ENTRE_ENCUESTAS) return;
  }
  const token = crypto.randomUUID();
  await pool.query('update tickets set satisfaccion_token=$1, satisfaccion=null, satisfaccion_fecha=null, encuesta_ultima_fecha=now() where id=$2', [token, ticketId]);
  const ctx = await contextoTicket(ticketId);
  const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
  const urlSi = `${baseUrl}/api/satisfaccion/${ticketId}/si?token=${token}`;
  const urlNo = `${baseUrl}/api/satisfaccion/${ticketId}/no?token=${token}`;
  const texto = `Marcamos tu ticket como resuelto. ¿Quedó conforme con la solución?\n\nSí, quedó resuelto: ${urlSi}\nNo, todavía tengo el problema: ${urlNo}`;
  const html = `<p>Marcamos tu ticket como resuelto. ¿Quedó conforme con la solución?</p>
    <p><a href="${urlSi}" style="display:inline-block;padding:8px 16px;background:#2e7d32;color:#fff;text-decoration:none;border-radius:6px;margin-right:8px;">✅ Sí, quedó resuelto</a>
    <a href="${urlNo}" style="display:inline-block;padding:8px 16px;background:#c62828;color:#fff;text-decoration:none;border-radius:6px;">❌ No, todavía tengo el problema</a></p>`;
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Encuesta de satisfacción',$2,true)`,
    [ticketId, texto]
  );
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: texto, html, esAutomatico: true, ticketId });
}
function pasoCoincide(paso, texto) {
  if (paso.match_any) return true;
  const low = (texto || '').toLowerCase();
  return (paso.palabras || []).some(p => p && low.includes(p));
}
async function dispararPaso(ticketId, automatizacion, paso, index, totalPasos) {
  const resp = (await pool.query('select * from respuestas_predefinidas where id=$1', [paso.respuesta_id])).rows[0];
  if (!resp) return;
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico)
     values ($1,'saliente',$2,$3,true)`,
    [ticketId, `Automatización · ${automatizacion.nombre} (paso ${index + 1}/${totalPasos})`, resp.cuerpo]
  );
  const ctx = await contextoTicket(ticketId);
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: resp.cuerpo, esAutomatico: true, ticketId });
  if (paso.accion_estado && paso.accion_estado !== 'Sin cambio') {
    await aplicarCambioEstado(ticketId, paso.accion_estado);
  } else {
    const cur = (await pool.query('select estado from tickets where id=$1', [ticketId])).rows[0];
    if (cur && cur.estado === 'Abierto') {
      await pool.query('update tickets set estado=$1 where id=$2', ['En progreso', ticketId]);
    }
  }
  // Además de (o en vez de) cambiar el estado, el paso puede derivar el ticket a una persona puntual
  // (ej: todo lo que mencione "factura" se lo asigna directo a Administración). Reutiliza la misma
  // rutina que "Tomar ticket" / reasignar a mano, así el cliente y el agente reciben el mismo aviso.
  if (paso.asignado_a) {
    try { await asignarTicket(ticketId, paso.asignado_a); } catch (e) { console.error('No se pudo asignar automáticamente el ticket:', e.message); }
  }
  const activa = index < totalPasos - 1 ? { id: automatizacion.id, paso: index } : { id: null, paso: null };
  await pool.query(
    'update tickets set automatizacion_activa_id=$1, automatizacion_activa_paso=$2, actualizado=now() where id=$3',
    [activa.id, activa.paso, ticketId]
  );
}
// Motor de automatizaciones: continúa una cadena activa o dispara el primer paso que coincida
async function aplicarAutomatizacionSiCorresponde(ticketId, texto, esNuevoTicket = false) {
  const t = (await pool.query('select automatizacion_activa_id, automatizacion_activa_paso from tickets where id=$1', [ticketId])).rows[0];
  if (t && t.automatizacion_activa_id) {
    const auto = (await pool.query('select * from automatizaciones where id=$1 and activo=true', [t.automatizacion_activa_id])).rows[0];
    if (auto) {
      const pasos = (await pool.query('select * from automatizacion_pasos where automatizacion_id=$1 order by orden asc', [auto.id])).rows;
      const nextIndex = t.automatizacion_activa_paso + 1;
      const paso = pasos[nextIndex];
      if (paso && pasoCoincide(paso, texto)) {
        await dispararPaso(ticketId, auto, paso, nextIndex, pasos.length);
        return true;
      }
    }
  }
  const activas = (await pool.query('select * from automatizaciones where activo=true')).rows;
  for (const auto of activas) {
    const pasos = (await pool.query('select * from automatizacion_pasos where automatizacion_id=$1 order by orden asc', [auto.id])).rows;
    if (!pasos[0]) continue;
    if (pasos[0].solo_nuevo_ticket && !esNuevoTicket) continue;
    if (!pasoCoincide(pasos[0], texto)) continue;
    // Esta automatización ya se disparó antes en este mismo ticket: no se repite,
    // aunque la palabra clave vuelva a aparecer en un mensaje posterior.
    const yaDisparada = await pool.query(
      `select 1 from mensajes where ticket_id=$1 and automatico=true and autor like $2 limit 1`,
      [ticketId, `Automatización · ${auto.nombre} (%`]
    );
    if (yaDisparada.rows.length) continue;
    await dispararPaso(ticketId, auto, pasos[0], 0, pasos.length);
    return true;
  }
  return false;
}
/* ---------------- Auth ---------------- */
app.post('/api/auth/login', async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const password = req.body.password || '';
  if (!email || !password) return bad(res, 'Faltan datos');
  const staff = (await pool.query('select * from usuarios where lower(email)=$1', [email])).rows[0];
  if (staff && bcrypt.compareSync(password, staff.password_hash)) {
    req.session.type = 'staff';
    req.session.userId = staff.id;
    return ok(res, { type: 'staff' });
  }
  const cliente = (await pool.query('select * from clientes where lower(correo)=$1', [email])).rows[0];
  if (cliente && cliente.portal_password_hash && bcrypt.compareSync(password, cliente.portal_password_hash)) {
    req.session.type = 'cliente';
    req.session.clienteId = cliente.id;
    return ok(res, { type: 'cliente' });
  }
  bad(res, 'Correo o contraseña incorrectos.', 401);
});
// (El alta de empleados ya no es pública: se hace solo desde Configuración → Usuarios, con un superadmin
// logueado — ver POST /api/usuarios.)
// Registro público de un cliente (portal): a diferencia de /api/clientes (que exige ser staff),
// este endpoint lo puede usar cualquiera con el link de registro, para que el técnico no tenga
// que dar de alta él mismo a cada cliente.
// Código de invitación para el registro de clientes: se carga en Render (variable CODIGO_INVITACION_CLIENTES)
// y Borcam se lo pasa a cada cliente nuevo. Sin la variable el registro queda cerrado. Para que no se pueda
// adivinar a prueba y error, se limitan los intentos FALLIDOS (en total, por hora).
const REGISTRO_MAX_FALLIDOS_POR_HORA = 20;
const registroFallidos = { inicio: Date.now(), cuenta: 0 };
function normalizarCodigoInvitacion(v) { return String(v || '').replace(/\s+/g, '').toUpperCase(); }
function codigoInvitacionCorrecto(recibido) {
  const esperado = normalizarCodigoInvitacion(process.env.CODIGO_INVITACION_CLIENTES);
  if (!esperado) return false;
  const h = (t) => crypto.createHash('sha256').update(t).digest();
  return crypto.timingSafeEqual(h(normalizarCodigoInvitacion(recibido)), h(esperado));
}
app.post('/api/auth/register-cliente', async (req, res) => {
  const { nombre, direccion, telefono, correo, rol, password, codigo } = req.body;
  // Primero el código (antes de cualquier otra validación, así no se filtra si un correo ya existe).
  if (!normalizarCodigoInvitacion(process.env.CODIGO_INVITACION_CLIENTES)) return bad(res, 'El registro de clientes está cerrado por ahora. Contactá a Borcam.', 403);
  if (Date.now() - registroFallidos.inicio > 3600000) { registroFallidos.inicio = Date.now(); registroFallidos.cuenta = 0; }
  if (registroFallidos.cuenta >= REGISTRO_MAX_FALLIDOS_POR_HORA) return bad(res, 'Hubo demasiados intentos con un código incorrecto. Probá de nuevo en un rato o contactá a Borcam.', 429);
  if (!codigoInvitacionCorrecto(codigo)) {
    registroFallidos.cuenta++;
    return bad(res, 'El código de invitación no es válido. Pedíselo a Borcam.', 403);
  }
  if (!nombre || !correo || !rol || !password) return bad(res, 'Completá todos los campos obligatorios.');
  if (password.length < 6) return bad(res, 'La contraseña debe tener al menos 6 caracteres.');
  const correoNorm = correo.trim().toLowerCase();
  const existeStaff = (await pool.query('select id from usuarios where lower(email)=$1', [correoNorm])).rows[0];
  if (existeStaff) return bad(res, 'Ese correo ya está registrado como usuario del sistema.');
  const existeCliente = (await pool.query('select id from clientes where lower(correo)=$1', [correoNorm])).rows[0];
  if (existeCliente) return bad(res, 'Ya existe un cliente registrado con ese correo. Si ya tenías cuenta, iniciá sesión.');
  const hash = bcrypt.hashSync(password, 10);
  const r = await pool.query(
    `insert into clientes (nombre, direccion, telefono, correo, rol, portal_password_hash)
     values ($1,$2,$3,$4,$5,$6) returning id`,
    [nombre.trim(), (direccion || '').trim(), (telefono || '').trim(), correoNorm, rol, hash]
  );
  req.session.type = 'cliente';
  req.session.clienteId = r.rows[0].id;
  ok(res, { type: 'cliente' });
});
app.post('/api/auth/logout', (req, res) => {
  req.session = null;
  ok(res, { ok: true });
});
app.get('/api/auth/me', async (req, res) => {
  if (!req.session || !req.session.type) return ok(res, { session: null });
  if (req.session.type === 'staff') {
    const u = (await pool.query('select id,nombre,apellido,telefono,email,cargo,firma_html,es_superadmin,telegram_chat_id,telegram_link_code,foto_path,acceso_obras from usuarios where id=$1', [req.session.userId])).rows[0];
    if (!u) return ok(res, { session: null });
    u.es_admin_obras = await esAdminObras(u.id);
    return ok(res, { session: { type: 'staff', usuario: u } });
  } else {
    const c = (await pool.query('select id,nombre,direccion,telefono,correo,rol from clientes where id=$1', [req.session.clienteId])).rows[0];
    if (!c) return ok(res, { session: null });
    return ok(res, { session: { type: 'cliente', cliente: c } });
  }
});
/* ---------------- Catálogos ---------------- */
app.get('/api/catalogos', requireStaff, async (req, res) => {
  const c = await getConfig();
  // Lista de edificios para el stock de Tags. El campo "edificio" del ticket pasó a ser descriptivo
  // (unidad/apartamento), así que ya no se mezcla acá — el edificio real de un ticket es el Cliente
  // que se le asigna.
  const EDIFICIOS = (await pool.query('select edificio from edificios_tags order by edificio')).rows.map(r => r.edificio);
  const SUBCATEGORIAS = await getSubcategoriasSoporte();
  ok(res, { ESTADOS, CATEGORIAS, SUBCATEGORIAS_SOPORTE_TECNICO: SUBCATEGORIAS, PRIORIDADES, CARGOS, ROLES_CLIENTE, EDIFICIOS, checklistsCategoria: c.checklist_categorias || {} });
});
/* ---------------- Subcategorías de Soporte Técnico (editables) ---------------- */
function limpiarSubcat(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); }
app.get('/api/subcategorias-soporte', requireStaff, async (req, res) => {
  const lista = await getSubcategoriasSoporte();
  const usos = (await pool.query(`select subcategoria, count(*)::int as n from tickets where categoria='Soporte Técnico' and subcategoria is not null and subcategoria <> '' group by subcategoria`)).rows;
  const mapa = {}; usos.forEach(u => { mapa[u.subcategoria] = u.n; });
  ok(res, { lista, usos: mapa });
});
app.post('/api/subcategorias-soporte', requireStaff, async (req, res) => {
  const nombre = limpiarSubcat(req.body.nombre);
  if (!nombre) return bad(res, 'Escribí el nombre de la subcategoría.');
  if (nombre.length > 40) return bad(res, 'El nombre es muy largo (máximo 40 caracteres).');
  const lista = await getSubcategoriasSoporte();
  if (lista.some(x => x.toLowerCase() === nombre.toLowerCase())) return bad(res, 'Esa subcategoría ya existe.');
  const iOtro = lista.findIndex(x => x === 'Otro');
  if (iOtro >= 0) lista.splice(iOtro, 0, nombre); else lista.push(nombre);
  await guardarSubcategoriasSoporte(lista);
  ok(res, { ok: true, lista, nombre });
});
app.put('/api/subcategorias-soporte', requireStaff, async (req, res) => {
  const viejo = limpiarSubcat(req.body.viejo);
  const nuevo = limpiarSubcat(req.body.nuevo);
  if (!nuevo) return bad(res, 'Escribí el nuevo nombre.');
  if (nuevo.length > 40) return bad(res, 'El nombre es muy largo (máximo 40 caracteres).');
  const lista = await getSubcategoriasSoporte();
  const i = lista.indexOf(viejo);
  if (i < 0) return bad(res, 'No se encontró esa subcategoría.', 404);
  if (lista.some((x, j) => j !== i && x.toLowerCase() === nuevo.toLowerCase())) return bad(res, 'Ya existe otra subcategoría con ese nombre.');
  lista[i] = nuevo;
  await guardarSubcategoriasSoporte(lista);
  if (nuevo !== viejo) await pool.query(`update tickets set subcategoria=$1 where subcategoria=$2`, [nuevo, viejo]);
  ok(res, { ok: true, lista });
});
app.delete('/api/subcategorias-soporte', requireStaff, async (req, res) => {
  const nombre = limpiarSubcat(req.body.nombre);
  const lista = await getSubcategoriasSoporte();
  const i = lista.indexOf(nombre);
  if (i < 0) return bad(res, 'No se encontró esa subcategoría.', 404);
  if (lista.length <= 1) return bad(res, 'Tiene que quedar al menos una subcategoría.');
  lista.splice(i, 1);
  await guardarSubcategoriasSoporte(lista);
  ok(res, { ok: true, lista });
});
app.put('/api/checklists-categoria', requireStaff, requireSuperadmin, async (req, res) => {
  const checklists = req.body.checklists || {};
  await pool.query('update configuracion set checklist_categorias=$1 where id=1', [JSON.stringify(checklists)]);
  ok(res, { ok: true });
});
/* ---------------- Tickets (staff) ---------------- */
app.get('/api/tickets', requireStaff, async (req, res) => {
  const tickets = (await pool.query(
    `select t.*, (select string_agg(m.cuerpo, ' ') from mensajes m where m.ticket_id = t.id) as mensajes_texto,
     (select m2.tipo from mensajes m2 where m2.ticket_id = t.id and m2.tipo <> 'nota' order by m2.fecha desc limit 1) as ultimo_msg_tipo,
     (select m2.fecha from mensajes m2 where m2.ticket_id = t.id and m2.tipo <> 'nota' order by m2.fecha desc limit 1) as ultimo_msg_fecha,
     exists (select 1 from mensajes m3 where m3.ticket_id = t.id and m3.tipo = 'saliente' and coalesce(m3.automatico, false) = false) as hay_respuesta_equipo,
     (select count(*) filter (where r.estado = 'pendiente') from reservas_calendario r where r.ticket_id = t.id) as reservas_pendientes,
     (select count(*) from reservas_calendario r where r.ticket_id = t.id) as reservas_total
     from tickets t order by t.actualizado desc`
  )).rows;
  ok(res, tickets);
});
// Versión liviana de /api/tickets, solo para el chequeo de notificaciones (campanita) que corre cada
// 60 segundos en segundo plano en cada pestaña abierta. La versión completa trae el texto de TODA la
// conversación de cada ticket (para el buscador de la bandeja), y repetir eso cada minuto, en cada
// pestaña, es lo que estaba generando el consumo alto de egress en Supabase. Acá solo se trae lo
// mínimo para saber si hay tickets nuevos o si un cliente respondió.
app.get('/api/tickets/notificaciones', requireStaff, async (req, res) => {
  const tickets = (await pool.query('select id, asunto, necesita_atencion from tickets order by actualizado desc')).rows;
  ok(res, tickets);
});
app.get('/api/tickets/:id', requireStaff, async (req, res) => {
  const t = await ticketConMensajes(req.params.id, { conBorrador: true });
  if (!t) return bad(res, 'No encontrado', 404);
  ok(res, t);
});
app.post('/api/tickets', requireStaff, async (req, res) => {
  const { remitenteNombre, remitenteEmail, asunto, cuerpo } = req.body;
  if (!remitenteNombre || !remitenteEmail || !asunto || !cuerpo) return bad(res, 'Faltan datos');
  const numero = await nextTicketNumero();
  // Mismo detector automático que en el correo real, para poder probar la alerta de reservas sin
  // agendar usando "Simular correo entrante".
  const fechaReservaDetectada = asunto.toLowerCase().includes('reserva')
    ? extraerFechaReservaDeCorreo(remitenteEmail, cuerpo, null)
    : null;
  const r = await pool.query(
    `insert into tickets (numero, asunto, categoria, prioridad, estado, remitente_nombre, remitente_email, fecha_reserva_detectada)
     values ($1,$2,'Otro','Media','Abierto',$3,$4,$5) returning id`,
    [numero, asunto, remitenteNombre, remitenteEmail, fechaReservaDetectada]
  );
  const ticketId = r.rows[0].id;
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo) values ($1,'entrante',$2,$3)`,
    [ticketId, remitenteNombre, cuerpo]
  );
  await pool.query('update tickets set necesita_atencion=true where id=$1', [ticketId]);
  const automatizado = await aplicarAutomatizacionSiCorresponde(ticketId, asunto + ' ' + cuerpo, true);
  await aplicarAvisoFinDeSemana(ticketId);
  await aplicarAvisoFueraHorario(ticketId);
  await notificarTelegramNuevoTicket(
    { id: ticketId, numero, asunto, remitenteNombre, remitenteEmail, cuerpoResumen: cuerpo },
    `${req.protocol}://${req.get('host')}`
  );
  const ticket = await ticketConMensajes(ticketId);
  ok(res, { ticket, automatizado });
});
app.patch('/api/tickets/:id', requireStaff, async (req, res) => {
  const { categoria, subcategoria, prioridad, estado, asignadoA, clienteId, edificio, torre } = req.body;
  const id = req.params.id;
  if (categoria !== undefined) {
    // La subcategoría solo tiene sentido para "Soporte Técnico" — si se cambia a otra categoría,
    // se limpia sola para no dejar un dato que ya no corresponde.
    if (categoria === 'Soporte Técnico') await pool.query('update tickets set categoria=$1, actualizado=now() where id=$2', [categoria, id]);
    else await pool.query('update tickets set categoria=$1, subcategoria=null, actualizado=now() where id=$2', [categoria, id]);
  }
  if (subcategoria !== undefined) await pool.query('update tickets set subcategoria=$1, actualizado=now() where id=$2', [subcategoria || null, id]);
  if (prioridad !== undefined) await pool.query('update tickets set prioridad=$1, actualizado=now() where id=$2', [prioridad, id]);
  if (edificio !== undefined) await pool.query('update tickets set edificio=$1, actualizado=now() where id=$2', [(edificio || '').trim() || null, id]);
  if (torre !== undefined) await pool.query('update tickets set torre=$1, actualizado=now() where id=$2', [(torre || '').trim() || null, id]);
  if (asignadoA !== undefined) {
    if (asignadoA) {
      // Reasignar desde el desplegable "Asignado a" tiene que hacer exactamente lo mismo que "Tomar
      // ticket" (avisarle al cliente, avisarle al técnico por Telegram, sacar el botón del grupo si
      // corresponde) — antes solo cambiaba el campo en la base y por eso parecía que "no pasaba nada".
      const actual = (await pool.query('select asignado_a from tickets where id=$1', [id])).rows[0];
      if (!actual || String(actual.asignado_a) !== String(asignadoA)) await asignarTicket(id, asignadoA);
    } else {
      await pool.query('update tickets set asignado_a=null, actualizado=now() where id=$1', [id]);
    }
  }
  if (clienteId !== undefined) await pool.query('update tickets set cliente_id=$1, actualizado=now() where id=$2', [clienteId || null, id]);
  if (estado !== undefined) await aplicarCambioEstado(id, estado);
  const ticket = await ticketConMensajes(id, { conBorrador: true });
  ok(res, ticket);
});
/* ---------------- API de automatización ----------------
   Clave propia (no es un usuario del sistema ni abre la web). Permite: leer tickets activos, guardar un borrador
   de respuesta y cambiar categoría, estado (Abierto / En progreso / Esperando al Cliente) y técnico.
   Abierto / En progreso / categoría / técnico NO mandan ningún correo. Dos cosas SÍ le escriben al cliente y por eso
   solo funcionan con el interruptor "Envíos a clientes" encendido (Configuración → API, apagado por defecto):
   POST .../enviar (manda el borrador guardado, solo si su fecha coincide con la que el asistente revisó) y
   pasar a "Esperando al Cliente" (aviso automático). Resuelto / Cerrado no se pueden poner por API.
   La clave se guarda cifrada (hash) y se puede desactivar o regenerar desde Configuración → API. */
const API_AUTO_ESTADOS_PERMITIDOS = ['Abierto', 'En progreso', 'Esperando al Cliente'];
const API_AUTO_ESTADOS_ENVIO = ['Esperando al Cliente', 'En progreso']; // valores admitidos en "estado_despues"
const API_AUTO_MSG_ENVIOS_APAGADO = 'Los envíos a clientes por API están apagados. Un superadmin puede encenderlos en Configuración → API.';
const API_AUTO_MAX_POR_MINUTO = 120;
const API_AUTO_MAX_BORRADOR = 20000;
const apiAutoVentana = { inicio: 0, cuenta: 0 };
function apiAutoHash(clave) { return crypto.createHash('sha256').update(String(clave)).digest('hex'); }
async function requireApiAutomatizacion(req, res, next) {
  try {
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    const clave = m && m[1] ? m[1].trim() : '';
    if (!clave) return res.status(401).json({ error: 'No autorizado' });
    const cfg = (await pool.query('select api_auto_key_hash, api_auto_activa from configuracion where id=1')).rows[0];
    if (!cfg || !cfg.api_auto_activa || !cfg.api_auto_key_hash) return res.status(401).json({ error: 'No autorizado' });
    const a = Buffer.from(apiAutoHash(clave)), b = Buffer.from(cfg.api_auto_key_hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'No autorizado' });
    const ahora = Date.now();
    if (ahora - apiAutoVentana.inicio > 60000) { apiAutoVentana.inicio = ahora; apiAutoVentana.cuenta = 0; }
    if (++apiAutoVentana.cuenta > API_AUTO_MAX_POR_MINUTO) return res.status(429).json({ error: 'Demasiados pedidos por minuto. Esperá un momento.' });
    res.on('finish', () => {
      pool.query('insert into api_automatizacion_log (metodo, ruta, ticket, codigo) values ($1,$2,$3,$4)',
        [req.method, req.route ? req.route.path : req.path, req.params.numero || null, res.statusCode]).catch(() => {});
      pool.query('update configuracion set api_auto_ultimo_uso=now() where id=1').catch(() => {});
      if (Math.random() < 0.01) pool.query(`delete from api_automatizacion_log where fecha < now() - interval '60 days'`).catch(() => {});
    });
    next();
  } catch (e) {
    res.status(500).json({ error: 'Error validando la clave' });
  }
}
const SQL_API_AUTO_TICKET = `
  select t.id, t.numero, t.asunto, t.categoria, t.subcategoria, t.prioridad, t.estado, t.torre, t.edificio as apto,
         t.remitente_nombre, t.creado, t.actualizado, t.asignado_a,
         nullif(trim(coalesce(u.nombre,'') || ' ' || coalesce(u.apellido,'')), '') as tecnico,
         c.nombre as cliente, c.rol_cliente as cliente_rol,
         case when c.rol_cliente = 'Edificio' then c.nombre when c.rol_cliente = 'Apartamento' then p.nombre end as edificio,
         exists (select 1 from tickets_borradores b where b.ticket_id = t.id) as tiene_borrador,
         (select m.tipo from mensajes m where m.ticket_id = t.id and m.tipo <> 'nota' order by m.fecha desc limit 1) as ultimo_msg_tipo
  from tickets t
  left join usuarios u on u.id = t.asignado_a
  left join clientes c on c.id = t.cliente_id
  left join clientes p on p.id = c.administrado_por_id`;
function apiAutoResumenTicket(r) {
  return {
    numero: r.numero, asunto: r.asunto, cliente: r.cliente || null, edificio: r.edificio || null,
    torre: r.torre || null, apto: r.apto || null, solicitante: r.remitente_nombre,
    estado: r.estado, categoria: r.categoria, subcategoria: r.subcategoria || null, prioridad: r.prioridad,
    tecnico: r.tecnico || null, tecnico_id: r.asignado_a || null,
    creado: r.creado, actualizado: r.actualizado,
    ultimo_mensaje_de: r.ultimo_msg_tipo === 'entrante' ? 'cliente' : r.ultimo_msg_tipo ? 'equipo' : null,
    tiene_borrador: !!r.tiene_borrador
  };
}
async function apiAutoTicketPorNumero(numero) {
  return (await pool.query(SQL_API_AUTO_TICKET + ' where t.numero = $1', [String(numero)])).rows[0] || null;
}
app.get('/api/automatizacion/opciones', requireApiAutomatizacion, async (req, res) => {
  const tecnicos = (await pool.query(`select id, nombre, apellido, cargo from usuarios order by nombre, apellido`)).rows
    .map(u => ({ id: u.id, nombre: `${u.nombre} ${u.apellido}`.trim(), cargo: u.cargo }));
  const cfg = await getConfig();
  ok(res, { categorias: CATEGORIAS, estados_permitidos: API_AUTO_ESTADOS_PERMITIDOS, tecnicos,
    envios_habilitados: !!cfg.api_auto_envios, actua_como: cfg.api_auto_usuario_id || null });
});
app.get('/api/automatizacion/tickets', requireApiAutomatizacion, async (req, res) => {
  const estado = req.query.estado ? String(req.query.estado) : null;
  if (estado && !ESTADOS.includes(estado)) return bad(res, 'Estado inválido.');
  const params = [];
  const cond = [`t.estado not in ('Resuelto','Cerrado')`];
  if (estado) { params.push(estado); cond.push(`t.estado = $${params.length}`); }
  if (req.query.tecnico !== undefined && String(req.query.tecnico).trim() !== '') {
    const v = String(req.query.tecnico).trim();
    if (v === 'sin_asignar') cond.push('t.asignado_a is null');
    else {
      const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
      const u = esUuid
        ? (await pool.query('select id from usuarios where id=$1', [v])).rows[0]
        : v.includes('@') ? (await pool.query('select id from usuarios where lower(email)=lower($1)', [v])).rows[0] : null;
      if (!u) return bad(res, 'Técnico no encontrado. Usá el "id" de /api/automatizacion/opciones, su correo, o "sin_asignar".');
      params.push(u.id); cond.push(`t.asignado_a = $${params.length}`);
    }
  }
  if (req.query.tiene_borrador !== undefined) {
    const v = String(req.query.tiene_borrador).toLowerCase();
    if (!['true', 'false'].includes(v)) return bad(res, '"tiene_borrador" debe ser true o false.');
    cond.push(v === 'true' ? 'exists (select 1 from tickets_borradores b where b.ticket_id = t.id)' : 'not exists (select 1 from tickets_borradores b where b.ticket_id = t.id)');
  }
  const rows = (await pool.query(SQL_API_AUTO_TICKET + ' where ' + cond.join(' and ') + ' order by t.actualizado desc limit 500', params)).rows;
  ok(res, { total: rows.length, tickets: rows.map(apiAutoResumenTicket) });
});
app.get('/api/automatizacion/tickets/:numero', requireApiAutomatizacion, async (req, res) => {
  const t = await apiAutoTicketPorNumero(req.params.numero);
  if (!t) return bad(res, 'Ticket no encontrado.', 404);
  const TIPOS = { entrante: 'cliente', saliente: 'equipo', nota: 'nota_interna', sistema: 'sistema' };
  const mensajes = (await pool.query('select tipo, autor, cuerpo, fecha, automatico from mensajes where ticket_id=$1 order by fecha asc', [t.id])).rows
    .map(m => {
      const cuerpo = String(m.cuerpo || '');
      return { de: TIPOS[m.tipo] || m.tipo, autor: m.autor, fecha: m.fecha, automatico: !!m.automatico,
        cuerpo: cuerpo.length > 8000 ? cuerpo.slice(0, 8000) + '…' : cuerpo, recortado: cuerpo.length > 8000 };
    });
  const borrador = (await pool.query('select cuerpo, creado from tickets_borradores where ticket_id=$1', [t.id])).rows[0] || null;
  ok(res, { ...apiAutoResumenTicket(t), mensajes, borrador });
});
app.put('/api/automatizacion/tickets/:numero/borrador', requireApiAutomatizacion, async (req, res) => {
  const t = await apiAutoTicketPorNumero(req.params.numero);
  if (!t) return bad(res, 'Ticket no encontrado.', 404);
  if (t.estado === 'Resuelto' || t.estado === 'Cerrado') return bad(res, 'El ticket está Resuelto o Cerrado: no admite borradores.', 409);
  const cuerpo = typeof req.body.cuerpo === 'string' ? req.body.cuerpo.trim() : '';
  if (!cuerpo) return bad(res, 'Falta el texto del borrador ("cuerpo").');
  if (cuerpo.length > API_AUTO_MAX_BORRADOR) return bad(res, `El borrador es muy largo (máximo ${API_AUTO_MAX_BORRADOR} caracteres).`);
  await pool.query(
    `insert into tickets_borradores (ticket_id, cuerpo) values ($1,$2)
     on conflict (ticket_id) do update set cuerpo = excluded.cuerpo, creado = now()`, [t.id, cuerpo]);
  ok(res, { ok: true, numero: t.numero, guardado: true, enviado: false });
});
// Envía al cliente el borrador guardado en el ticket (igual que "Enviar respuesta" → "Responder como agente").
// Seguridad: solo con el interruptor de envíos encendido, solo si la fecha del borrador coincide con la que el
// asistente revisó, y con clave de idempotencia opcional para que un reintento no mande el correo dos veces.
const API_AUTO_IDEM_HORAS = 24;
app.post('/api/automatizacion/tickets/:numero/enviar', requireApiAutomatizacion, async (req, res) => {
  const cfg = await getConfig();
  if (!cfg.api_auto_envios) return bad(res, API_AUTO_MSG_ENVIOS_APAGADO, 403);
  const t = await apiAutoTicketPorNumero(req.params.numero);
  if (!t) return bad(res, 'Ticket no encontrado.', 404);
  const body = req.body || {};
  if (typeof body.borrador_creado !== 'string' || !body.borrador_creado.trim()) return bad(res, 'Falta "borrador_creado" (la fecha "creado" del borrador, tal como la devuelve GET /tickets/{numero}).');
  const fechaPedida = Date.parse(body.borrador_creado);
  if (Number.isNaN(fechaPedida)) return bad(res, '"borrador_creado" no es una fecha válida.');
  const estadoDespues = body.estado_despues === undefined || body.estado_despues === null ? null : String(body.estado_despues);
  if (estadoDespues !== null && !API_AUTO_ESTADOS_ENVIO.includes(estadoDespues)) return bad(res, `"estado_despues" solo admite: ${API_AUTO_ESTADOS_ENVIO.join(' o ')}.`);
  if (body.incluir_firma !== undefined && typeof body.incluir_firma !== 'boolean') return bad(res, '"incluir_firma" debe ser true o false.');
  const incluirFirma = body.incluir_firma === true;
  const claveIdem = String(req.headers['idempotency-key'] || '').trim().slice(0, 200) || null;
  const huella = crypto.createHash('sha256').update(JSON.stringify([req.params.numero, fechaPedida, estadoDespues, incluirFirma])).digest('hex');

  let idemReservada = false, exito = false;
  const client = await pool.connect();
  let bloqueado = false;
  try {
    if (claveIdem) {
      await pool.query(`delete from api_automatizacion_idempotencia where creado < now() - ($1 || ' hours')::interval`, [String(API_AUTO_IDEM_HORAS)]);
      const previa = (await pool.query('select ticket_numero, huella, respuesta from api_automatizacion_idempotencia where clave=$1', [claveIdem])).rows[0];
      if (previa) {
        if (previa.ticket_numero !== String(t.numero) || previa.huella !== huella) return bad(res, 'Esa "Idempotency-Key" ya se usó con otro pedido distinto.', 422);
        if (!previa.respuesta) return bad(res, 'Ese pedido ya se está procesando. Esperá unos segundos y reintentá.', 409);
        return ok(res, previa.respuesta); // mismo pedido: misma respuesta, sin reenviar nada
      }
      const ins = await pool.query('insert into api_automatizacion_idempotencia (clave, ticket_numero, huella) values ($1,$2,$3) on conflict (clave) do nothing returning clave', [claveIdem, String(t.numero), huella]);
      if (!ins.rows.length) return bad(res, 'Ese pedido ya se está procesando. Esperá unos segundos y reintentá.', 409);
      idemReservada = true;
    }
    if (t.estado === 'Resuelto' || t.estado === 'Cerrado') return bad(res, 'El ticket está Resuelto o Cerrado: no admite respuestas por API.', 422);
    const autor = cfg.api_auto_usuario_id ? (await pool.query('select id, nombre, apellido, firma_html from usuarios where id=$1', [cfg.api_auto_usuario_id])).rows[0] : null;
    if (!autor) return bad(res, 'La clave no tiene un usuario asignado. Elegilo en Configuración → API ("Actúa como").', 409);

    // Un solo envío a la vez por ticket (dos pedidos simultáneos no pueden mandar el mismo correo dos veces).
    // Bloqueo a nivel de transacción (se libera solo al cerrarla): funciona con el pooler de Supabase en modo
    // transacción, a diferencia de pg_advisory_lock (de sesión), que ahí puede quedar tomado para siempre.
    await client.query('BEGIN');
    bloqueado = true;
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', ['api-enviar:' + t.id]);
    const borrador = (await client.query('select cuerpo, creado from tickets_borradores where ticket_id=$1', [t.id])).rows[0];
    if (!borrador) return bad(res, 'El ticket no tiene borrador para enviar.', 409);
    if (Math.floor(new Date(borrador.creado).getTime()) !== Math.floor(fechaPedida)) return bad(res, 'El borrador cambió desde que lo revisaste ("borrador_creado" no coincide). No se envió nada.', 409);

    const tk = (await client.query('select id, numero, asunto, remitente_email, asignado_a, estado from tickets where id=$1', [t.id])).rows[0];
    const propias = [cfg.casilla_email, cfg.smtp_usuario, cfg.imap_usuario].filter(Boolean).map(a => a.toLowerCase());
    const cc = (await collectTicketCCs(tk.id)).filter(a => a && !propias.includes(a.toLowerCase()));
    const autorNombre = `${autor.nombre} ${autor.apellido}`.trim();
    const firmaHtml = (incluirFirma && autor.firma_html) ? autor.firma_html : '';
    const htmlBody = `<div style="white-space:pre-wrap;font-family:sans-serif;">${cuerpoATextoConBotones(borrador.cuerpo)}</div>${firmaHtml ? `<div style="margin-top:16px;">${firmaHtml}</div>` : ''}`;

    // 1) Primero se envía. Si no sale, no se toca nada (el borrador y el estado quedan como estaban).
    const salio = await enviarEmailReal({ to: tk.remitente_email, cc, subject: `[${tk.numero}] ${tk.asunto}`, text: borrador.cuerpo, html: htmlBody, ticketId: tk.id });
    if (!salio) return bad(res, 'No se pudo enviar el correo. El borrador y el estado quedaron como estaban.', 502);

    // 2) Recién ahí se registra, igual que la pantalla.
    const msg = (await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, cc, adjuntos, firma_html) values ($1,'saliente',$2,$3,$4,$5,$6) returning id, fecha`,
      [tk.id, autorNombre, borrador.cuerpo, cc, JSON.stringify([]), firmaHtml])).rows[0];
    if (!tk.asignado_a) {
      await pool.query('update tickets set asignado_a=$1 where id=$2', [autor.id, tk.id]);
      await actualizarBotonTomarEnGrupo(tk.id, autorNombre).catch(e => console.error('No se pudo actualizar el botón de Telegram:', e.message));
    }
    if (tk.estado === 'Abierto') await pool.query('update tickets set estado=$1 where id=$2', ['En progreso', tk.id]);
    await pool.query('update tickets set necesita_atencion=false where id=$1', [tk.id]);
    await pool.query('delete from tickets_borradores where ticket_id=$1', [tk.id]);
    // Si pidió pasar a "Esperando al Cliente": se cambia el estado SIN el aviso automático (el cliente ya recibió la respuesta).
    if (estadoDespues) await aplicarCambioEstado(tk.id, estadoDespues, { sinAviso: true });
    await pool.query('update tickets set actualizado=now() where id=$1', [tk.id]);
    const estadoFinal = (await pool.query('select estado from tickets where id=$1', [tk.id])).rows[0].estado;
    const respuesta = { numero: tk.numero, mensaje_id: msg.id, fecha: msg.fecha, para: tk.remitente_email, cc, estado: estadoFinal, correo_automatico_enviado: false };
    if (claveIdem) await pool.query('update api_automatizacion_idempotencia set respuesta=$2 where clave=$1', [claveIdem, JSON.stringify(respuesta)]);
    exito = true;
    ok(res, respuesta);
  } catch (e) {
    console.error('Error en POST /api/automatizacion/.../enviar:', e.message);
    if (!res.headersSent) bad(res, 'Error interno al enviar.', 500);
  } finally {
    if (bloqueado) await client.query('ROLLBACK').catch(() => {}); // solo había lecturas: cerrar la transacción libera el bloqueo
    client.release();
    if (idemReservada && !exito) await pool.query('delete from api_automatizacion_idempotencia where clave=$1', [claveIdem]).catch(() => {});
  }
});
app.patch('/api/automatizacion/tickets/:numero', requireApiAutomatizacion, async (req, res) => {
  const t = await apiAutoTicketPorNumero(req.params.numero);
  if (!t) return bad(res, 'Ticket no encontrado.', 404);
  if (t.estado === 'Resuelto' || t.estado === 'Cerrado') return bad(res, 'El ticket está Resuelto o Cerrado: no se puede modificar por API.', 409);
  const { categoria, estado } = req.body || {};
  const hayTecnico = req.body && Object.prototype.hasOwnProperty.call(req.body, 'tecnico');
  if (categoria === undefined && estado === undefined && !hayTecnico) return bad(res, 'No hay nada para cambiar: enviá "categoria", "estado" y/o "tecnico".');
  if (categoria !== undefined && !CATEGORIAS.includes(categoria)) return bad(res, `Categoría inválida. Opciones: ${CATEGORIAS.join(', ')}.`);
  if (estado !== undefined && !API_AUTO_ESTADOS_PERMITIDOS.includes(estado)) {
    return bad(res, `Por API solo se puede poner el estado: ${API_AUTO_ESTADOS_PERMITIDOS.join(', ')}. Resuelto y Cerrado se cambian a mano.`);
  }
  // Pasar a "Esperando al Cliente" le manda un correo al cliente: solo con el interruptor de envíos encendido.
  // Se revisa ANTES de cambiar nada, para no dejar el pedido a medias.
  if (estado === 'Esperando al Cliente' && !(await getConfig()).api_auto_envios) return bad(res, API_AUTO_MSG_ENVIOS_APAGADO, 403);
  let nuevoTecnico; // undefined = sin cambio, null = sin asignar, objeto = técnico
  if (hayTecnico) {
    const v = req.body.tecnico;
    if (v === null || v === '') nuevoTecnico = null;
    else {
      const valor = String(v).trim();
      const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(valor);
      const u = esUuid
        ? (await pool.query('select id, nombre, apellido from usuarios where id=$1', [valor])).rows[0]
        : valor.includes('@') ? (await pool.query('select id, nombre, apellido from usuarios where lower(email)=lower($1)', [valor])).rows[0] : null;
      if (!u) return bad(res, 'Técnico no encontrado. Usá el "id" que devuelve /api/automatizacion/opciones, o su correo.');
      nuevoTecnico = u;
    }
  }
  const cambios = [];
  if (categoria !== undefined && categoria !== t.categoria) {
    // Igual que en la web: la subcategoría solo existe para "Soporte Técnico".
    if (categoria === 'Soporte Técnico') await pool.query('update tickets set categoria=$1, actualizado=now() where id=$2', [categoria, t.id]);
    else await pool.query('update tickets set categoria=$1, subcategoria=null, actualizado=now() where id=$2', [categoria, t.id]);
    cambios.push(`Categoría: ${t.categoria} → ${categoria}`);
  }
  let correoAutomaticoEnviado = false;
  if (estado !== undefined && estado !== t.estado) {
    if (estado === 'Esperando al Cliente') {
      // Igual que la pantalla: incluye el correo automático "El técnico ha respondido su consulta…".
      correoAutomaticoEnviado = await aplicarCambioEstado(t.id, estado);
      cambios.push(`Estado: ${t.estado} → ${estado}${correoAutomaticoEnviado ? ' (se avisó al cliente)' : ''}`);
    } else {
      // Abierto / En progreso: directo a la base, SIN aplicarCambioEstado: no manda ningún correo al cliente.
      await pool.query('update tickets set estado=$1, actualizado=now() where id=$2', [estado, t.id]);
      cambios.push(`Estado: ${t.estado} → ${estado}`);
    }
  }
  if (nuevoTecnico !== undefined) {
    const idNuevo = nuevoTecnico ? nuevoTecnico.id : null;
    if (String(idNuevo || '') !== String(t.asignado_a || '')) {
      // Directo a la base, SIN asignarTicket: no le escribe al cliente ni manda Telegram.
      await pool.query('update tickets set asignado_a=$1, actualizado=now() where id=$2', [idNuevo, t.id]);
      cambios.push(`Técnico: ${t.tecnico || 'sin asignar'} → ${nuevoTecnico ? `${nuevoTecnico.nombre} ${nuevoTecnico.apellido}` : 'sin asignar'}`);
    }
  }
  if (cambios.length) {
    await pool.query(`insert into mensajes (ticket_id, tipo, autor, cuerpo) values ($1,'nota','Automatización (API)',$2)`,
      [t.id, 'Cambios hechos por la automatización: ' + cambios.join(' · ')]);
  }
  const actualizado = await apiAutoTicketPorNumero(t.numero);
  ok(res, { ok: true, cambios, correo_automatico_enviado: correoAutomaticoEnviado, ticket: apiAutoResumenTicket(actualizado) });
});
// Administración de la clave (solo superadmin, desde Configuración → API)
app.get('/api/config/api-automatizacion', requireStaff, requireSuperadmin, async (req, res) => {
  const c = (await pool.query('select api_auto_key_hash, api_auto_activa, api_auto_creada, api_auto_ultimo_uso, api_auto_usuario_id, api_auto_envios from configuracion where id=1')).rows[0] || {};
  const log = (await pool.query('select fecha, metodo, ruta, ticket, codigo from api_automatizacion_log order by fecha desc limit 30')).rows;
  ok(res, { tieneClave: !!c.api_auto_key_hash, activa: !!c.api_auto_activa, creada: c.api_auto_creada || null, ultimoUso: c.api_auto_ultimo_uso || null,
    usuarioId: c.api_auto_usuario_id || null, envios: !!c.api_auto_envios, log });
});
app.post('/api/config/api-automatizacion/generar', requireStaff, requireSuperadmin, async (req, res) => {
  const clave = 'bcm_' + crypto.randomBytes(24).toString('hex');
  await pool.query('update configuracion set api_auto_key_hash=$1, api_auto_activa=true, api_auto_creada=now(), api_auto_ultimo_uso=null, api_auto_envios=false where id=1', [apiAutoHash(clave)]);
  ok(res, { clave }); // única vez que se muestra
});
app.put('/api/config/api-automatizacion/activa', requireStaff, requireSuperadmin, async (req, res) => {
  const activa = !!(req.body && req.body.activa);
  const c = (await pool.query('select api_auto_key_hash from configuracion where id=1')).rows[0];
  if (activa && !(c && c.api_auto_key_hash)) return bad(res, 'Primero generá una clave.');
  await pool.query('update configuracion set api_auto_activa=$1 where id=1', [activa]);
  ok(res, { ok: true, activa });
});
// Permisos de la clave (solo superadmin): con qué usuario actúa y si puede mandar correos a clientes.
app.put('/api/config/api-automatizacion/permisos', requireStaff, requireSuperadmin, async (req, res) => {
  const b = req.body || {};
  const c = (await pool.query('select api_auto_usuario_id, api_auto_envios from configuracion where id=1')).rows[0] || {};
  let usuarioId = c.api_auto_usuario_id || null, envios = !!c.api_auto_envios;
  if (Object.prototype.hasOwnProperty.call(b, 'usuarioId')) {
    if (!b.usuarioId) usuarioId = null;
    else {
      const u = (await pool.query('select id from usuarios where id=$1', [String(b.usuarioId)])).rows[0];
      if (!u) return bad(res, 'Usuario no encontrado.');
      usuarioId = u.id;
    }
  }
  if (Object.prototype.hasOwnProperty.call(b, 'envios')) envios = !!b.envios;
  if (envios && !usuarioId) return bad(res, 'Primero elegí con qué usuario actúa la clave.');
  await pool.query('update configuracion set api_auto_usuario_id=$1, api_auto_envios=$2 where id=1', [usuarioId, envios]);
  ok(res, { ok: true, usuarioId, envios });
});
// Para el personal: descartar el borrador automático desde la pantalla del ticket
app.delete('/api/tickets/:id/borrador', requireStaff, async (req, res) => {
  await pool.query('delete from tickets_borradores where ticket_id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Borra absolutamente todos los tickets del sistema. Solo un Superadmin puede hacerlo.
/* ---------------- Respaldo del sistema ---------------- */
async function generarRespaldoJSON() {
  const [usuarios, clientes, tickets, mensajes, respuestas, automatizaciones, pasos, configRow, citas, documentosLegales, aceptaciones] = await Promise.all([
    pool.query('select * from usuarios'),
    pool.query('select * from clientes'),
    pool.query('select * from tickets'),
    pool.query('select * from mensajes'),
    pool.query('select * from respuestas_predefinidas'),
    pool.query('select * from automatizaciones'),
    pool.query('select * from automatizacion_pasos'),
    pool.query('select * from configuracion where id=1'),
    pool.query('select * from citas'),
    pool.query('select * from documentos_legales'),
    pool.query('select * from aceptaciones_legales')
  ]);
  return {
    version: 1,
    generado: new Date().toISOString(),
    nota: 'Respaldo completo (incluye contraseñas cifradas/hasheadas, necesarias para poder restaurar). No incluye los archivos adjuntos en sí (fotos/videos), solo su referencia. Guardalo en un lugar privado.',
    usuarios: usuarios.rows, clientes: clientes.rows, tickets: tickets.rows, mensajes: mensajes.rows,
    respuestas_predefinidas: respuestas.rows, automatizaciones: automatizaciones.rows, automatizacion_pasos: pasos.rows,
    configuracion: configRow.rows[0], citas: citas.rows, documentos_legales: documentosLegales.rows, aceptaciones_legales: aceptaciones.rows
  };
}
// Arma un .tar.gz con todos los archivos adjuntos guardados en Supabase Storage (fotos, PDFs,
// videos de tickets, avatares), usando solo módulos propios de Node (zlib) para no agregar
// dependencias nuevas al proyecto.
const zlib = require('zlib');
function tarHeader(nombre, tamano) {
  const buf = Buffer.alloc(512);
  const nombreCorto = Buffer.byteLength(nombre, 'utf8') > 100 ? nombre.slice(-100) : nombre;
  buf.write(nombreCorto, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8, 'utf8');
  buf.write('0000000\0', 108, 8, 'utf8');
  buf.write('0000000\0', 116, 8, 'utf8');
  buf.write(tamano.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
  buf.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'utf8');
  buf.write('        ', 148, 8, 'utf8');
  buf.write('0', 156, 1, 'utf8');
  buf.write('ustar\x0000', 257, 8, 'utf8');
  let suma = 0;
  for (let i = 0; i < 512; i++) suma += buf[i];
  buf.write(suma.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return buf;
}
function crearTarGz(archivos) {
  const partes = [];
  for (const a of archivos) {
    partes.push(tarHeader(a.name, a.buffer.length), a.buffer);
    const relleno = (512 - (a.buffer.length % 512)) % 512;
    if (relleno) partes.push(Buffer.alloc(relleno));
  }
  partes.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(partes));
}
async function generarRespaldoArchivosTarGz() {
  const carpetas = await listarArchivosStorage('');
  const archivos = [];
  for (const carpeta of carpetas || []) {
    if (!carpeta || !carpeta.name || carpeta.id !== null) continue; // solo carpetas
    const items = await listarArchivosStorage(carpeta.name);
    for (const item of items || []) {
      if (!item || !item.name || item.id === null) continue; // saltar subcarpetas anidadas
      const rutaCompleta = `${carpeta.name}/${item.name}`;
      try {
        const upstream = await descargarArchivoStorage(rutaCompleta);
        const buffer = Buffer.from(await upstream.arrayBuffer());
        archivos.push({ name: rutaCompleta, buffer });
      } catch (e) { console.error('No se pudo incluir en el respaldo de archivos:', rutaCompleta, e.message); }
    }
  }
  return { cantidad: archivos.length, tarGz: crearTarGz(archivos) };
}
app.get('/api/respaldo/descargar', requireStaff, requireSuperadmin, async (req, res) => {
  const data = await generarRespaldoJSON();
  const nombre = `respaldo-ticketera-${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(data, null, 2));
});
app.get('/api/respaldo/archivos', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    const { tarGz } = await generarRespaldoArchivosTarGz();
    const nombre = `respaldo-archivos-${new Date().toISOString().slice(0, 10)}.tar.gz`;
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    res.setHeader('Content-Type', 'application/gzip');
    res.send(tarGz);
  } catch (e) { bad(res, 'No se pudo armar el respaldo de archivos: ' + e.message); }
});
// Vuelca un respaldo completo dentro de la base de datos actual (borra todo lo existente primero)
async function restaurarDesdeRespaldo(data) {
  if (!data || !Array.isArray(data.tickets) || !Array.isArray(data.usuarios)) {
    throw new Error('El archivo no tiene el formato esperado de un respaldo de este sistema.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Se borra todo en orden (hijos antes que padres) para no chocar con las referencias
    await client.query('delete from aceptaciones_legales');
    await client.query('delete from documentos_legales');
    await client.query('delete from citas');
    await client.query('delete from mensajes');
    await client.query('delete from tickets');
    await client.query('delete from automatizacion_pasos');
    await client.query('delete from automatizaciones');
    await client.query('delete from respuestas_predefinidas');
    await client.query('delete from clientes');
    await client.query('delete from usuarios');
    for (const u of data.usuarios || []) {
      await client.query(
        `insert into usuarios (id,nombre,apellido,telefono,email,password_hash,cargo,firma_html,es_superadmin,telegram_chat_id,telegram_link_code,creado)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [u.id, u.nombre, u.apellido, u.telefono, u.email, u.password_hash, u.cargo, u.firma_html || '', !!u.es_superadmin, u.telegram_chat_id, u.telegram_link_code, u.creado]
      );
    }
    for (const c of data.clientes || []) {
      await client.query(
        `insert into clientes (id,nombre,direccion,telefono,correo,rol,portal_password_hash,creado)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [c.id, c.nombre, c.direccion, c.telefono, c.correo, c.rol, c.portal_password_hash, c.creado]
      );
    }
    for (const r of data.respuestas_predefinidas || []) {
      await client.query('insert into respuestas_predefinidas (id,titulo,cuerpo) values ($1,$2,$3)', [r.id, r.titulo, r.cuerpo]);
    }
    for (const a of data.automatizaciones || []) {
      await client.query('insert into automatizaciones (id,nombre,activo) values ($1,$2,$3)', [a.id, a.nombre, a.activo]);
    }
    for (const p of data.automatizacion_pasos || []) {
      await client.query(
        `insert into automatizacion_pasos (id,automatizacion_id,orden,match_any,palabras,respuesta_id,accion_estado,solo_nuevo_ticket)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [p.id, p.automatizacion_id, p.orden, p.match_any, p.palabras || [], p.respuesta_id, p.accion_estado, !!p.solo_nuevo_ticket]
      );
    }
    for (const t of data.tickets || []) {
      await client.query(
        `insert into tickets (id,numero,asunto,categoria,prioridad,estado,remitente_nombre,remitente_email,asignado_a,cliente_id,automatizacion_activa_id,automatizacion_activa_paso,creado,actualizado,ultimo_recordatorio,ultima_escalada)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [t.id, t.numero, t.asunto, t.categoria, t.prioridad, t.estado, t.remitente_nombre, t.remitente_email, t.asignado_a, t.cliente_id, t.automatizacion_activa_id, t.automatizacion_activa_paso, t.creado, t.actualizado, t.ultimo_recordatorio, t.ultima_escalada]
      );
    }
    for (const m of data.mensajes || []) {
      await client.query(
        `insert into mensajes (id,ticket_id,tipo,autor,cuerpo,cc,adjuntos,firma_html,destinatarios,automatico,fecha,cuerpo_html)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [m.id, m.ticket_id, m.tipo, m.autor, m.cuerpo, m.cc || [], JSON.stringify(m.adjuntos || []), m.firma_html || '', m.destinatarios || [], !!m.automatico, m.fecha, m.cuerpo_html]
      );
    }
    for (const c of data.citas || []) {
      await client.query(
        `insert into citas (id,nombre_cliente,correo_cliente,telefono,tiene_internet,edificio,numero_unidad,fecha_hora,duracion_minutos,estado,google_event_id,token_cancelacion,creado)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [c.id, c.nombre_cliente, c.correo_cliente, c.telefono, c.tiene_internet, c.edificio, c.numero_unidad, c.fecha_hora, c.duracion_minutos, c.estado, c.google_event_id, c.token_cancelacion, c.creado]
      );
    }
    for (const d of data.documentos_legales || []) {
      await client.query('insert into documentos_legales (id,nombre,texto,activo,creado) values ($1,$2,$3,$4,$5)', [d.id, d.nombre, d.texto, d.activo, d.creado]);
    }
    for (const a of data.aceptaciones_legales || []) {
      await client.query(
        `insert into aceptaciones_legales (id,ticket_id,mensaje_id,documento_nombre,documento_texto,token,estado,nombre_solicitante,documento_identidad,empresa_institucion,motivo_solicitud,descripcion_material,medio_entrega,ip_aceptante,fecha_aceptacion,creado)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [a.id, a.ticket_id, a.mensaje_id, a.documento_nombre, a.documento_texto, a.token, a.estado, a.nombre_solicitante, a.documento_identidad, a.empresa_institucion, a.motivo_solicitud, a.descripcion_material, a.medio_entrega, a.ip_aceptante, a.fecha_aceptacion, a.creado]
      );
    }
    if (data.configuracion) {
      const c = data.configuracion;
      await client.query(
        `update configuracion set casilla_email=$1,casilla_nombre=$2,correo_activo=$3,imap_host=$4,imap_port=$5,imap_usuario=$6,imap_pass_enc=$7,
           smtp_host=$8,smtp_port=$9,smtp_usuario=$10,smtp_pass_enc=$11,aviso_finde_activo=$12,aviso_finde_mensaje=$13,
           aviso_fuera_horario_activo=$14,aviso_fuera_horario_mensaje=$15,aviso_fuera_horario_inicio=$16,aviso_fuera_horario_fin=$17,
           telegram_activo=$18,telegram_chat_id=$19,telegram_ultimo_update_id=$20,calendario_config=$21,calendario_edificios=$22,
           seguimiento_activo=$23,seguimiento_dias_recordatorio=$24,seguimiento_repetir_dias=$25,seguimiento_dias_escalar=$26,
           respaldo_activo=$27,respaldo_correo_destino=$28,respaldo_frecuencia_dias=$29,respaldo_ultimo=$30,imap_ultimo_uid=$31
         where id=1`,
        [
          c.casilla_email, c.casilla_nombre, c.correo_activo, c.imap_host, c.imap_port, c.imap_usuario, c.imap_pass_enc,
          c.smtp_host, c.smtp_port, c.smtp_usuario, c.smtp_pass_enc, c.aviso_finde_activo, c.aviso_finde_mensaje,
          c.aviso_fuera_horario_activo, c.aviso_fuera_horario_mensaje, c.aviso_fuera_horario_inicio, c.aviso_fuera_horario_fin,
          c.telegram_activo, c.telegram_chat_id, c.telegram_ultimo_update_id, JSON.stringify(c.calendario_config || {}), c.calendario_edificios || [],
          c.seguimiento_activo, c.seguimiento_dias_recordatorio, c.seguimiento_repetir_dias, c.seguimiento_dias_escalar,
          c.respaldo_activo, c.respaldo_correo_destino, c.respaldo_frecuencia_dias, c.respaldo_ultimo, c.imap_ultimo_uid
        ]
      );
    }
    // Recalcula el contador de tickets por año, para que el próximo número nuevo no choque con los restaurados
    const maxPorAnio = {};
    for (const t of data.tickets || []) {
      const m = (t.numero || '').match(/^T-(\d{4})-(\d+)$/);
      if (m) { const anio = Number(m[1]), num = Number(m[2]); maxPorAnio[anio] = Math.max(maxPorAnio[anio] || 0, num); }
    }
    for (const anio of Object.keys(maxPorAnio)) {
      await client.query('insert into contadores (anio, valor) values ($1,$2) on conflict (anio) do update set valor=$2', [Number(anio), maxPorAnio[anio]]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
app.post('/api/respaldo/restaurar', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    await restaurarDesdeRespaldo(req.body);
    ok(res, { ok: true });
  } catch (e) { bad(res, 'Error restaurando el respaldo: ' + e.message); }
});
async function ejecutarRespaldoProgramado() {
  try {
    const c = await getConfig();
    if (!c.respaldo_activo || !c.respaldo_correo_destino) return;
    const frecuencia = c.respaldo_frecuencia_dias || 7;
    const ultimo = c.respaldo_ultimo ? new Date(c.respaldo_ultimo).getTime() : 0;
    if (Date.now() - ultimo < frecuencia * 24 * 60 * 60 * 1000) return;
    const data = await generarRespaldoJSON();
    const json = JSON.stringify(data, null, 2);
    const fechaHoy = new Date().toISOString().slice(0, 10);
    const attachments = [{ filename: `respaldo-ticketera-${fechaHoy}.json`, content: Buffer.from(json).toString('base64'), encoding: 'base64' }];
    let notaArchivos = '';
    const LIMITE_ARCHIVOS_BYTES = 18 * 1024 * 1024; // dejamos margen bajo el límite típico de 25MB de los proveedores de correo
    try {
      const { cantidad, tarGz } = await generarRespaldoArchivosTarGz();
      if (!cantidad) {
        notaArchivos = ' No se adjuntaron archivos porque todavía no hay ninguno guardado.';
      } else if (tarGz.length > LIMITE_ARCHIVOS_BYTES) {
        notaArchivos = ` No se pudo adjuntar el respaldo de archivos porque pesa demasiado para enviarlo por correo (${(tarGz.length / 1024 / 1024).toFixed(1)} MB). Podés descargarlo manualmente desde Configuración → Respaldo → "Descargar archivos adjuntos".`;
      } else {
        attachments.push({ filename: `respaldo-archivos-${fechaHoy}.tar.gz`, content: tarGz.toString('base64'), encoding: 'base64' });
      }
    } catch (e) {
      console.error('No se pudo generar el respaldo de archivos:', e.message);
      notaArchivos = ' No se pudo generar el respaldo de los archivos adjuntos esta vez; se envía igual el respaldo de datos.';
    }
    const enviado = await enviarEmailReal({
      to: c.respaldo_correo_destino,
      subject: `Respaldo automático — Sistema de Tickets (${new Date().toLocaleDateString('es-UY')})`,
      text: 'Adjunto el respaldo completo de los datos del sistema de tickets (tickets, conversaciones, clientes, configuración, usuarios, etc.) y un archivo comprimido con los adjuntos guardados (fotos, PDFs, videos), listo todo para restaurar si hiciera falta. Guardalo en un lugar privado y seguro, ya que incluye contraseñas cifradas/hasheadas.' + notaArchivos,
      attachments,
      esAutomatico: true
    });
    if (enviado) await pool.query('update configuracion set respaldo_ultimo=now() where id=1');
  } catch (e) { console.error('Error generando respaldo automático:', e.message); }
}
app.delete('/api/tickets', requireStaff, requireSuperadmin, async (req, res) => {
  const idsPrevios = (await pool.query('select id from tickets')).rows.map(t => t.id);
  const r = await pool.query('delete from tickets');
  for (const id of idsPrevios) await eliminarAdjuntosDeTicket(id);
  ok(res, { ok: true, eliminados: r.rowCount });
});
// Borra tickets ya resueltos/cerrados con más de X días desde su última actividad (para liberar espacio
// de a poco sin tener que borrarlos uno por uno). Junto con cada ticket se borran sus adjuntos en Storage.
app.post('/api/tickets/limpiar-antiguos', requireStaff, requireSuperadmin, async (req, res) => {
  const dias = Math.max(1, Number(req.body.dias) || 60);
  const viejos = (await pool.query(
    `select id from tickets where estado in ('Resuelto','Cerrado') and actualizado < now() - ($1 || ' days')::interval`,
    [dias]
  )).rows;
  for (const t of viejos) await eliminarAdjuntosDeTicket(t.id);
  if (viejos.length) await pool.query('delete from tickets where id = any($1)', [viejos.map(t => t.id)]);
  ok(res, { eliminados: viejos.length });
});
// Limpia adjuntos que quedaron sueltos en Storage de tickets que ya no existen (por ejemplo, borrados
// antes de que el borrado limpiara Storage automáticamente).
app.post('/api/storage/limpiar-huerfanos', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    const r = await limpiarAdjuntosHuerfanos();
    ok(res, r);
  } catch (e) { bad(res, 'No se pudo limpiar Storage: ' + e.message); }
});
// Reinicia el marcador de IMAP para que la próxima revisión vuelva a bajar TODA la casilla desde cero.
app.post('/api/configuracion/reiniciar-imap', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('update configuracion set imap_ultimo_uid=0 where id=1');
  ok(res, { ok: true });
});
// Marca como "ya revisado" todo lo que hay hasta ahora en la casilla, sin recrear tickets viejos.
// Solo procesa los correos que lleguen de ahora en más.
app.post('/api/configuracion/saltar-al-final-imap', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    const c = await getConfig();
    if (!c.imap_host || !c.imap_usuario || !c.imap_pass_enc) return bad(res, 'Faltan datos de IMAP.');
    const client = new ImapFlow({
      host: c.imap_host, port: c.imap_port || 993, secure: true,
      auth: { user: c.imap_usuario, pass: decrypt(c.imap_pass_enc) }, logger: false
    });
    await client.connect();
    const mailbox = await client.mailboxOpen('INBOX');
    await client.logout();
    const maxUid = Math.max(0, (mailbox.uidNext || 1) - 1);
    await pool.query('update configuracion set imap_ultimo_uid=$1 where id=1', [maxUid]);
    ok(res, { ok: true, maxUid });
  } catch (e) { bad(res, e.message); }
});
app.delete('/api/tickets/:id', requireStaff, async (req, res) => {
  await eliminarAdjuntosDeTicket(req.params.id);
  await pool.query('delete from tickets where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Fusiona dos tickets que en realidad son el mismo tema (por ejemplo, un residente que escribió por
// mail sin poner el número de ticket en el asunto, y el sistema abrió uno nuevo en vez de sumarlo al
// que ya existía). Todos los mensajes del ticket "origen" pasan a vivir dentro del "destino" (el que
// se sigue usando) y el origen se borra. Los adjuntos siguen funcionando igual: cada uno guarda su
// propia ruta en Storage, así que moverlos de ticket no los rompe.
app.post('/api/tickets/:id/fusionar', requireStaff, async (req, res) => {
  const destinoId = req.params.id;
  const origenId = req.body.otroTicketId;
  if (!origenId) return bad(res, 'Elegí con qué ticket fusionar.');
  if (origenId === destinoId) return bad(res, 'No podés fusionar un ticket consigo mismo.');
  const destino = (await pool.query('select * from tickets where id=$1', [destinoId])).rows[0];
  const origen = (await pool.query('select * from tickets where id=$1', [origenId])).rows[0];
  if (!destino || !origen) return bad(res, 'No encontrado', 404);
  await pool.query('update mensajes set ticket_id=$1 where ticket_id=$2', [destinoId, origenId]);
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  // Si el ticket fusionado tenía un remitente distinto al del ticket destino, lo dejamos en copia de
  // esta nota (el formulario de respuesta arma el "CC" a partir de la copia de todos los mensajes del
  // ticket), para que al contestar le llegue también a esa persona y no se pierda del hilo.
  const ccMerge = (origen.remitente_email && origen.remitente_email.toLowerCase() !== (destino.remitente_email || '').toLowerCase())
    ? [origen.remitente_email] : [];
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico, cc) values ($1,'sistema',$2,$3,true,$4)`,
    [destinoId, staff ? `${staff.nombre} ${staff.apellido}` : 'Sistema',
     `Se fusionó el ticket ${origen.numero} ("${origen.asunto}") dentro de este ticket. Los mensajes de ambos quedaron juntos acá.${ccMerge.length ? ` A partir de ahora, ${origen.remitente_email} queda en copia de las respuestas.` : ''}`,
     ccMerge.length ? ccMerge : null]
  );
  await pool.query('update tickets set necesita_atencion=$1, actualizado=now() where id=$2',
    [destino.necesita_atencion || origen.necesita_atencion, destinoId]);
  await pool.query('delete from tickets where id=$1', [origenId]);
  ok(res, await ticketConMensajes(destinoId, { conBorrador: true }));
});
// Asigna un ticket a un técnico: manda el aviso automático al cliente, le avisa al técnico por Telegram
// si tiene su cuenta vinculada, y le saca el botón "Tomar ticket" al aviso del grupo si lo tenía.
// La usan tanto el endpoint web /tomar como el botón de Telegram (ver procesarCallbackTomarTicket).
async function asignarTicket(ticketId, staffId) {
  const staff = (await pool.query('select nombre, apellido, telegram_chat_id from usuarios where id=$1', [staffId])).rows[0];
  await pool.query('update tickets set asignado_a=$1, actualizado=now() where id=$2', [staffId, ticketId]);
  const t = (await pool.query('select numero, asunto, remitente_nombre, remitente_email from tickets where id=$1', [ticketId])).rows[0];
  const ccs = await collectTicketCCs(ticketId);
  const mensaje = `Su ticket fue asignado a ${staff.nombre} ${staff.apellido}.`;
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'sistema',$2,$3,true)`,
    [ticketId, 'Notificación automática', mensaje]
  );
  await enviarEmailReal({ to: t.remitente_email, cc: ccs, subject: `[${t.numero}] ${t.asunto}`, text: mensaje, esAutomatico: true });
  if (staff.telegram_chat_id) {
    const ultimoCliente = (await pool.query(
      `select cuerpo from mensajes where ticket_id=$1 and tipo='entrante' order by fecha desc limit 1`, [ticketId]
    )).rows[0];
    const consulta = ultimoCliente ? ultimoCliente.cuerpo.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
    await enviarTelegramARegistrado(staff.telegram_chat_id,
      `✅ <b>Tomaste el ticket ${escapeHtmlSrv(t.numero)}</b>\n${escapeHtmlSrv(t.asunto)}\nCliente: ${escapeHtmlSrv(t.remitente_nombre)}` +
      (consulta ? `\n\n"${escapeHtmlSrv(consulta)}${ultimoCliente.cuerpo.length > 400 ? '…' : ''}"` : '') +
      `\n\nPara responderlo, respondé (Responder) este mismo mensaje con tu respuesta.`,
      ticketId
    );
  }
  await actualizarBotonTomarEnGrupo(ticketId, `${staff.nombre} ${staff.apellido}`);
  return { staff, t };
}
app.patch('/api/tickets/:id/checklist', requireStaff, async (req, res) => {
  const { paso, marcado } = req.body || {};
  if (!paso) return bad(res, 'Falta el paso.');
  const r = await pool.query(
    `update tickets set checklist_estado = coalesce(checklist_estado,'{}'::jsonb) || jsonb_build_object($1::text, $2::boolean) where id=$3 returning checklist_estado`,
    [paso, !!marcado, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Ticket no encontrado.', 404);
  ok(res, { checklistEstado: r.rows[0].checklist_estado });
});
app.post('/api/tickets/:id/tomar', requireStaff, async (req, res) => {
  const id = req.params.id;
  // Mismo chequeo que ya hacía el botón de Telegram: si alguien ya lo tomó (por ejemplo, lo
  // reasignaron desde el desplegable "Asignado a" mientras este usuario tenía la pantalla abierta),
  // "Tomar ticket" no debe pisarlo — antes lo hacía sin avisar, dejando el ticket en quien tocara el botón último.
  const actual = (await pool.query('select asignado_a from tickets where id=$1', [id])).rows[0];
  if (!actual) return bad(res, 'Ticket no encontrado.', 404);
  if (actual.asignado_a && String(actual.asignado_a) !== String(req.session.userId)) {
    const otro = (await pool.query('select nombre, apellido from usuarios where id=$1', [actual.asignado_a])).rows[0];
    return bad(res, `Ya lo había tomado ${otro ? otro.nombre + ' ' + otro.apellido : 'otro técnico'}.`);
  }
  await asignarTicket(id, req.session.userId);
  ok(res, await ticketConMensajes(id, { conBorrador: true }));
});
app.post('/api/tickets/:id/mensajes', requireStaff, async (req, res) => {
  const id = req.params.id;
  const { tipo, cuerpo, cc, adjuntos, incluirFirma, documentoLegalId } = req.body;
  if (!cuerpo || !cuerpo.trim()) return bad(res, 'El mensaje no puede estar vacío.');
  const t = (await pool.query('select * from tickets where id=$1', [id])).rows[0];
  if (!t) return bad(res, 'No encontrado', 404);
  if (tipo === 'nota') {
    const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
    await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo) values ($1,'nota',$2,$3)`,
      [id, `${staff.nombre} ${staff.apellido}`, cuerpo]
    );
    await pool.query('update tickets set actualizado=now() where id=$1', [id]);
    return ok(res, await ticketConMensajes(id, { conBorrador: true }));
  }
  if (tipo === 'entrante') {
    await pool.query(`insert into mensajes (ticket_id, tipo, autor, cuerpo) values ($1,'entrante',$2,$3)`, [id, t.remitente_nombre, cuerpo]);
    await pool.query('update tickets set necesita_atencion=true where id=$1', [id]);
    if (t.estado === 'Resuelto' || t.estado === 'Cerrado') await pool.query('update tickets set estado=$1 where id=$2', ['Abierto', id]);
    await aplicarAutomatizacionSiCorresponde(id, cuerpo);
    await aplicarAvisoFinDeSemana(id);
    await aplicarAvisoFueraHorario(id);
  } else {
    const staff = (await pool.query('select * from usuarios where id=$1', [req.session.userId])).rows[0];
    // Si el ticket no tenía a nadie asignado y alguien responde directamente (sin pasar por "Tomar
    // ticket" ni por el desplegable "Asignado A"), se lo asignamos solo a quien está respondiendo.
    // Antes esto no pasaba: un ticket podía quedar "sin asignar" para siempre aunque ya lo estuviera
    // atendiendo alguien, y encima el botón "Tomar ticket" de Telegram seguía activo para cualquiera.
    if (!t.asignado_a) {
      await pool.query('update tickets set asignado_a=$1 where id=$2', [req.session.userId, id]);
      await actualizarBotonTomarEnGrupo(id, `${staff.nombre} ${staff.apellido}`);
    }
    const firmaHtml = (incluirFirma && staff.firma_html) ? staff.firma_html : '';
    const adjuntosProcesados = [];
    for (const a of (adjuntos || [])) {
      try {
        const base64 = (a.dataUrl || '').split(',')[1] || '';
        const mime = (a.dataUrl || '').match(/^data:(.*?);base64,/)?.[1] || 'application/octet-stream';
        const attId = a.id || crypto.randomUUID();
        const path = `${id}/${attId}-${nombreParaStorage(a.nombre)}`;
        await subirArchivoStorage(path, Buffer.from(base64, 'base64'), mime);
        adjuntosProcesados.push({ id: attId, nombre: a.nombre, tipo: a.tipo, mime, size: a.size, path });
      } catch (e) { console.error('Error subiendo adjunto:', e.message); }
    }
    let cuerpoFinal = cuerpo;
    let linkDocumento = null;
    if (documentoLegalId) {
      const doc = (await pool.query('select * from documentos_legales where id=$1', [documentoLegalId])).rows[0];
      if (doc) {
        const token = crypto.randomUUID();
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        linkDocumento = `${baseUrl}/aceptar-documento/${token}`;
        const rm = await pool.query(
          `insert into mensajes (ticket_id, tipo, autor, cuerpo, cc, adjuntos, firma_html) values ($1,'saliente',$2,$3,$4,$5,$6) returning id`,
          [id, `${staff.nombre} ${staff.apellido}`, cuerpo, cc || [], JSON.stringify(adjuntosProcesados), firmaHtml]
        );
        await pool.query(
          `insert into aceptaciones_legales (ticket_id, mensaje_id, documento_nombre, documento_texto, token)
           values ($1,$2,$3,$4,$5)`,
          [id, rm.rows[0].id, doc.nombre, doc.texto, token]
        );
        cuerpoFinal = `${cuerpo}\n\nPara continuar con la gestión, por favor leé y aceptá este documento:\n${doc.nombre}\n${linkDocumento}`;
      } else {
        await pool.query(
          `insert into mensajes (ticket_id, tipo, autor, cuerpo, cc, adjuntos, firma_html) values ($1,'saliente',$2,$3,$4,$5,$6)`,
          [id, `${staff.nombre} ${staff.apellido}`, cuerpo, cc || [], JSON.stringify(adjuntosProcesados), firmaHtml]
        );
      }
    } else {
      await pool.query(
        `insert into mensajes (ticket_id, tipo, autor, cuerpo, cc, adjuntos, firma_html) values ($1,'saliente',$2,$3,$4,$5,$6)`,
        [id, `${staff.nombre} ${staff.apellido}`, cuerpo, cc || [], JSON.stringify(adjuntosProcesados), firmaHtml]
      );
    }
    if (t.estado === 'Abierto') await pool.query('update tickets set estado=$1 where id=$2', ['En progreso', id]);
    await pool.query('update tickets set necesita_atencion=false where id=$1', [id]);
    // Ya salió una respuesta real: el borrador automático quedó viejo.
    await pool.query('delete from tickets_borradores where ticket_id=$1', [id]);
    const attachmentsForMail = (adjuntos || []).map(a => {
      const base64 = (a.dataUrl || '').split(',')[1] || '';
      return { filename: a.nombre, content: base64, encoding: 'base64' };
    });
    const linkHtml = linkDocumento ? `<p style="margin-top:16px;"><a href="${linkDocumento}" style="background:#1E56C7;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block;">Leer y aceptar el documento</a></p>` : '';
    const htmlBody = `<div style="white-space:pre-wrap;font-family:sans-serif;">${cuerpoATextoConBotones(cuerpo)}</div>${linkHtml}${firmaHtml ? `<div style="margin-top:16px;">${firmaHtml}</div>` : ''}`;
    await enviarEmailReal({
      to: t.remitente_email, cc: cc || [], subject: `[${t.numero}] ${t.asunto}`,
      text: cuerpoFinal, html: htmlBody, attachments: attachmentsForMail, ticketId: id
    });
  }
  await pool.query('update tickets set actualizado=now() where id=$1', [id]);
  ok(res, await ticketConMensajes(id, { conBorrador: true }));
});
/* ---------------- Clientes ---------------- */
app.get('/api/clientes', requireStaff, async (req, res) => {
  const clientes = (await pool.query(
    `select c.id,c.nombre,c.direccion,c.telefono,c.correo,c.correo_informes,c.rol,c.rol_cliente,c.contacto_nombre,
            (c.portal_password_hash is not null) as tiene_portal, c.administrado_por_id, c.es_mantenimiento,
            (c.api_key is not null) as tiene_api_key,
            a.nombre as administrado_por_nombre
     from clientes c left join clientes a on a.id = c.administrado_por_id order by c.nombre`
  )).rows;
  ok(res, clientes);
});
// Clave API de una Administración (para integrar con Convive). Solo lectura desde el panel: la clave
// NO viaja en el listado general de clientes, se pide puntualmente (Mostrar/Copiar) y solo al personal.
app.get('/api/clientes/:id/api-key', requireStaff, async (req, res) => {
  const c = (await pool.query('select api_key from clientes where id=$1', [req.params.id])).rows[0];
  if (!c) return bad(res, 'Cliente no encontrado.', 404);
  res.set('Cache-Control', 'no-store');
  ok(res, { apiKey: c.api_key || null });
});
// Genera una clave SOLO si el cliente es una Administración y todavía no tiene: nunca pisa una existente
// (la actualización exige api_key is null), así no se rompe una integración que ya funciona.
app.post('/api/clientes/:id/api-key', requireStaff, async (req, res) => {
  const c = (await pool.query('select id, rol_cliente from clientes where id=$1', [req.params.id])).rows[0];
  if (!c) return bad(res, 'Cliente no encontrado.', 404);
  if (c.rol_cliente !== 'Administración') return bad(res, 'La clave API solo se genera para clientes con rol Administración.');
  const nueva = crypto.randomBytes(32).toString('hex');
  const r = await pool.query('update clientes set api_key=$1 where id=$2 and api_key is null returning api_key', [nueva, c.id]);
  res.set('Cache-Control', 'no-store');
  if (r.rows[0]) return ok(res, { apiKey: r.rows[0].api_key, generada: true });
  const existente = (await pool.query('select api_key from clientes where id=$1', [c.id])).rows[0];
  ok(res, { apiKey: existente.api_key, generada: false });
});
app.get('/api/clientes/:id/tickets', requireStaff, async (req, res) => {
  const tickets = (await pool.query('select * from tickets where cliente_id=$1 order by actualizado desc', [req.params.id])).rows;
  ok(res, tickets);
});
app.post('/api/clientes', requireStaff, async (req, res) => {
  const { nombre, direccion, telefono, correo, correoInformes, rol, portalPassword, contactoNombre, rolCliente, administradoPorId, esMantenimiento } = req.body;
  if (!nombre) return bad(res, 'Falta el nombre del cliente.');
  const hash = portalPassword ? bcrypt.hashSync(portalPassword, 10) : null;
  const r = await pool.query(
    `insert into clientes (nombre, direccion, telefono, correo, correo_informes, rol, portal_password_hash, contacto_nombre, rol_cliente, administrado_por_id, es_mantenimiento)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
    [nombre, direccion || '', telefono || '', correo || '', (correoInformes || '').trim(), rol || '', hash, (contactoNombre || '').trim(), (rolCliente || '').trim(), administradoPorId || null, !!esMantenimiento]
  );
  ok(res, { id: r.rows[0].id });
});
app.put('/api/clientes/:id', requireStaff, async (req, res) => {
  const { nombre, direccion, telefono, correo, correoInformes, rol, portalPassword, contactoNombre, rolCliente, administradoPorId, esMantenimiento } = req.body;
  // Evita crear un ciclo (A administrado por B, y B administrado por A) y que un cliente quede
  // "administrado por sí mismo" si lo elige por error.
  const administradoPorFinal = (administradoPorId && administradoPorId !== req.params.id) ? administradoPorId : null;
  // telefono y contactoNombre ya no se cargan desde este formulario (el cliente los completa desde
  // su portal) — si no vienen en el body, se conserva lo que ya había en vez de borrarlo.
  const actual = (await pool.query('select telefono, contacto_nombre from clientes where id=$1', [req.params.id])).rows[0] || {};
  const telefonoFinal = telefono != null ? (telefono || '') : (actual.telefono || '');
  const contactoNombreFinal = contactoNombre != null ? (contactoNombre || '').trim() : (actual.contacto_nombre || '');
  if (portalPassword) {
    const hash = bcrypt.hashSync(portalPassword, 10);
    await pool.query(
      `update clientes set nombre=$1,direccion=$2,telefono=$3,correo=$4,correo_informes=$5,rol=$6,portal_password_hash=$7,contacto_nombre=$8,rol_cliente=$9,administrado_por_id=$10,es_mantenimiento=$11 where id=$12`,
      [nombre, direccion || '', telefonoFinal, correo || '', (correoInformes || '').trim(), rol || '', hash, contactoNombreFinal, (rolCliente || '').trim(), administradoPorFinal, !!esMantenimiento, req.params.id]
    );
  } else {
    await pool.query(
      `update clientes set nombre=$1,direccion=$2,telefono=$3,correo=$4,correo_informes=$5,rol=$6,contacto_nombre=$7,rol_cliente=$8,administrado_por_id=$9,es_mantenimiento=$10 where id=$11`,
      [nombre, direccion || '', telefonoFinal, correo || '', (correoInformes || '').trim(), rol || '', contactoNombreFinal, (rolCliente || '').trim(), administradoPorFinal, !!esMantenimiento, req.params.id]
    );
  }
  ok(res, { ok: true });
});
app.delete('/api/clientes/:id', requireStaff, async (req, res) => {
  await pool.query('update tickets set cliente_id=null where cliente_id=$1', [req.params.id]);
  await pool.query('update documentos_edificio set cliente_id=null where cliente_id=$1', [req.params.id]);
  // Si este cliente era una "Administración" que gestionaba otros edificios, esos edificios no se
  // borran: solo quedan sueltos (sin administración a cargo), en vez de arrastrarlos en la eliminación.
  await pool.query('update clientes set administrado_por_id=null where administrado_por_id=$1', [req.params.id]);
  await pool.query('delete from proveedores where edificio_cliente_id=$1', [req.params.id]);
  await pool.query('delete from contratos_mantenimiento where cliente_id=$1', [req.params.id]);
  await pool.query('delete from clientes where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Convierte lo que venga en la celda de teléfono (a veces Excel lo guarda como número) a texto,
// sin el ".0" que agrega si la columna quedó con formato numérico.
function celdaTelefono(v) {
  if (v === undefined || v === null) return '';
  const s = String(v).trim();
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}
// Carga por lote desde la planilla de Excel (una fila por cliente, mismas columnas que la plantilla
// que se les da a los técnicos). Se procesa en orden de arriba hacia abajo, así un edificio puede
// quedar "Administrado por" una administración cargada en una fila anterior de la misma planilla.
// La fila de ejemplo de la plantilla se salta sola, y un cliente ya existente (mismo nombre) no se
// duplica — se informa como omitido para que se revise a mano si hace falta.
app.post('/api/clientes/importar', requireStaff, async (req, res) => {
  const { archivo } = req.body || {};
  if (!archivo) return bad(res, 'Falta el archivo.');
  let filas;
  try {
    const base64 = (archivo || '').split(',')[1] || archivo;
    const wb = XLSX.read(Buffer.from(base64, 'base64'), { type: 'buffer' });
    const hoja = wb.Sheets['Clientes'] || wb.Sheets[wb.SheetNames[0]];
    filas = XLSX.utils.sheet_to_json(hoja, { header: 1, defval: '' });
  } catch (e) {
    return bad(res, 'No se pudo leer el archivo. ¿Es un Excel (.xlsx) válido?');
  }
  const ROLES_VALIDOS = ['Administración', 'Edificio', 'Apartamento'];
  const existentes = (await pool.query('select id, nombre from clientes')).rows;
  const idPorNombre = {};
  for (const c of existentes) idPorNombre[c.nombre.trim().toLowerCase()] = c.id;

  const creados = [];
  const omitidos = [];
  const administradorNoEncontrado = [];

  // Arranca en la fila 2 (después del encabezado); se salta la fila de ejemplo de la plantilla.
  for (let i = 1; i < filas.length; i++) {
    const fila = filas[i];
    const nombre = String(fila[0] || '').trim();
    const correo = String(fila[4] || '').trim();
    if (!nombre) continue;
    if (nombre === 'Edificio Riviera' && correo === 'administracion@ejemplo.com') continue; // fila de ejemplo
    if (idPorNombre[nombre.toLowerCase()]) { omitidos.push({ nombre, motivo: 'Ya existe un cliente con ese nombre' }); continue; }

    const direccion = String(fila[1] || '').trim();
    const telefono = celdaTelefono(fila[2]);
    const contactoNombre = String(fila[3] || '').trim();
    const correoInformes = String(fila[5] || '').trim();
    const rolTexto = String(fila[6] || '').trim();
    const administradoPorNombre = String(fila[7] || '').trim();
    const mantenimientoTexto = String(fila[8] || '').trim().toLowerCase();

    const rolCliente = ROLES_VALIDOS.includes(rolTexto) ? rolTexto : '';
    const esMantenimiento = mantenimientoTexto.startsWith('s');
    let administradoPorId = null;
    if (administradoPorNombre) {
      administradoPorId = idPorNombre[administradoPorNombre.toLowerCase()] || null;
      if (!administradoPorId) administradorNoEncontrado.push({ nombre, buscado: administradoPorNombre });
    }

    const r = await pool.query(
      `insert into clientes (nombre, direccion, telefono, correo, correo_informes, rol, contacto_nombre, rol_cliente, administrado_por_id, es_mantenimiento)
       values ($1,$2,$3,$4,$5,'',$6,$7,$8,$9) returning id`,
      [nombre, direccion, telefono, correo, correoInformes, contactoNombre, rolCliente, administradoPorId, esMantenimiento]
    );
    idPorNombre[nombre.toLowerCase()] = r.rows[0].id;
    creados.push(nombre);
  }
  ok(res, { creados, omitidos, administradorNoEncontrado });
});
/* ---------------- Contrato de mantenimiento (un solo contrato por cliente, con varios sistemas) ----------------
   Un cliente marcado "es_mantenimiento" puede tener un contrato con la lista de sistemas que cubre
   (CCTV, Portería, Redes, etc.), su frecuencia y la fecha de la próxima visita. El cobro es mensual
   y aparte, así que acá no se maneja ni un peso — solo la agenda. Un proceso automático (más abajo,
   revisarContratosMantenimiento) genera el turno de Servicio Técnico solo, sin ticket ni costos. */
app.get('/api/clientes/:id/contrato-mantenimiento', requireStaff, async (req, res) => {
  const contrato = (await pool.query('select * from contratos_mantenimiento where cliente_id=$1 order by creado desc limit 1', [req.params.id])).rows[0];
  ok(res, contrato || null);
});
app.post('/api/clientes/:id/contrato-mantenimiento', requireStaff, async (req, res) => {
  const { sistemas, frecuenciaMeses, proximaFecha } = req.body || {};
  if (!Array.isArray(sistemas) || !sistemas.length) return bad(res, 'Elegí al menos un sistema.');
  if (![1, 2, 3, 4].includes(Number(frecuenciaMeses))) return bad(res, 'Frecuencia inválida.');
  if (!proximaFecha) return bad(res, 'Falta la fecha de la próxima visita.');
  const existente = (await pool.query('select id from contratos_mantenimiento where cliente_id=$1', [req.params.id])).rows[0];
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  let contrato;
  if (existente) {
    contrato = (await pool.query(
      `update contratos_mantenimiento set sistemas=$1, frecuencia_meses=$2, proxima_fecha=$3, activo=true where id=$4 returning *`,
      [sistemas, Number(frecuenciaMeses), proximaFecha, existente.id]
    )).rows[0];
  } else {
    contrato = (await pool.query(
      `insert into contratos_mantenimiento (cliente_id, sistemas, frecuencia_meses, proxima_fecha, creado_por) values ($1,$2,$3,$4,$5) returning *`,
      [req.params.id, sistemas, Number(frecuenciaMeses), proximaFecha, staff ? `${staff.nombre} ${staff.apellido}` : null]
    )).rows[0];
  }
  ok(res, contrato);
});
app.post('/api/contratos-mantenimiento/:id/pausar', requireStaff, async (req, res) => {
  const r = await pool.query('update contratos_mantenimiento set activo=false where id=$1 returning *', [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Contrato no encontrado.', 404);
  ok(res, r.rows[0]);
});
app.get('/api/calendario/mantenimientos-proyectados', requireStaff, async (req, res) => {
  const anio = parseInt(req.query.anio, 10);
  const mes = parseInt(req.query.mes, 10); // 0-11
  if (!Number.isInteger(anio) || !Number.isInteger(mes)) return bad(res, 'Faltan año/mes.');
  const inicioMes = `${anio}-${String(mes + 1).padStart(2, '0')}-01`;
  const finMes = new Date(Date.UTC(anio, mes + 1, 0)).toISOString().slice(0, 10);
  const contratos = (await pool.query(
    `select cm.*, c.nombre as cliente_nombre from contratos_mantenimiento cm
     join clientes c on c.id = cm.cliente_id
     where cm.activo = true`
  )).rows;
  const proyectados = [];
  for (const c of contratos) {
    // Simula los próximos ciclos teóricos del contrato hasta pasarse del mes consultado.
    let ideal = new Date(c.proxima_fecha instanceof Date ? c.proxima_fecha.toISOString().slice(0, 10) + 'T00:00:00Z' : c.proxima_fecha + 'T00:00:00Z');
    for (let i = 0; i < 12; i++) {
      const idealStr = ideal.toISOString().slice(0, 10);
      if (idealStr > finMes) break;
      if (idealStr >= inicioMes) {
        const fechaAjustada = await proximoDiaHabilConCupo(ideal);
        proyectados.push({
          contratoId: c.id,
          clienteId: c.cliente_id,
          clienteNombre: c.cliente_nombre,
          sistemas: c.sistemas,
          fechaIdeal: idealStr,
          fecha: fechaAjustada,
          esPrimerCiclo: i === 0
        });
      }
      ideal.setUTCMonth(ideal.getUTCMonth() + c.frecuencia_meses);
    }
  }
  ok(res, proyectados);
});
app.post('/api/contratos-mantenimiento/:id/generar-turno-ahora', requireStaff, async (req, res) => {
  const c = (await pool.query('select * from contratos_mantenimiento where id=$1 and activo=true', [req.params.id])).rows[0];
  if (!c) return bad(res, 'Contrato no encontrado o inactivo.', 404);
  if (c.ultima_generacion && new Date(c.ultima_generacion) >= new Date(c.proxima_fecha)) {
    return bad(res, 'Ya existe un turno generado para el ciclo actual de este contrato.');
  }
  const cliente = (await pool.query('select nombre from clientes where id=$1', [c.cliente_id])).rows[0];
  const checklist = {};
  for (const s of (c.sistemas || [])) {
    const plantilla = (await pool.query('select * from plantillas_mantenimiento where sistema=$1', [s])).rows[0];
    checklist[s] = checklistDesdePlantilla(plantilla);
  }
  const idealStr = c.proxima_fecha instanceof Date ? c.proxima_fecha.toISOString().slice(0, 10) : c.proxima_fecha;
  const fechaStr = await proximoDiaHabilConCupo(new Date(idealStr + 'T00:00:00Z'));
  const turno = (await pool.query(
    `insert into servicios_tecnicos (cliente_id, titulo, fecha_hora, estado, contrato_mantenimiento_id, checklist_sistemas, frecuencia_mantenimiento_meses)
     values ($1,$2,$3,'pendiente',$4,$5,$6) returning *`,
    [
      c.cliente_id,
      `Mantenimiento: ${nombreSistemasParaTitulo(c.sistemas)}${cliente ? ' — ' + cliente.nombre : ''}`,
      `${fechaStr}T09:00:00-03:00`,
      c.id,
      JSON.stringify(checklist),
      c.frecuencia_meses
    ]
  )).rows[0];
  // El próximo ciclo se calcula siempre desde la fecha teórica del contrato (c.proxima_fecha),
  // nunca desde la fecha en que se generó el turno a mano, para que la cadencia no se corra.
  const siguiente = new Date(idealStr + 'T00:00:00Z');
  siguiente.setUTCMonth(siguiente.getUTCMonth() + c.frecuencia_meses);
  await pool.query(
    'update contratos_mantenimiento set ultima_generacion=$1, proxima_fecha=$2 where id=$3',
    [idealStr, siguiente.toISOString().slice(0, 10), c.id]
  );
  ok(res, turno);
});
app.post('/api/contratos-mantenimiento/:id/reactivar', requireStaff, async (req, res) => {
  const r = await pool.query('update contratos_mantenimiento set activo=true where id=$1 returning *', [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Contrato no encontrado.', 404);
  ok(res, r.rows[0]);
});
app.delete('/api/contratos-mantenimiento/:id', requireStaff, async (req, res) => {
  await pool.query('delete from contratos_mantenimiento where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* ---------------- Plantillas de mantenimiento (una por sistema: CCTV, Portería, Redes, Control de
   acceso, Incendio) — cada una con secciones e ítems, editables desde una pantalla aparte. Cuando se
   genera un turno de mantenimiento se copia tal cual la plantilla de ese momento (así una edición
   posterior no cambia visitas ya generadas). Cada ítem se responde con: Satisfactorio / Necesita
   atención / Atención inmediata / No aplica (con motivo opcional). */
app.get('/api/plantillas-mantenimiento', requireStaff, async (req, res) => {
  const filas = (await pool.query('select * from plantillas_mantenimiento order by sistema asc')).rows;
  ok(res, filas);
});
app.put('/api/plantillas-mantenimiento/:sistema', requireStaff, async (req, res) => {
  const { secciones } = req.body || {};
  if (!Array.isArray(secciones)) return bad(res, 'Formato de secciones inválido.');
  const limpio = secciones.map(sec => ({
    nombre: (sec.nombre || '').trim() || 'Sección',
    items: (sec.items || []).map(it => (typeof it === 'string' ? it.trim() : (it.texto || '').trim())).filter(Boolean)
  })).filter(sec => sec.items.length);
  const r = await pool.query(
    `insert into plantillas_mantenimiento (sistema, secciones) values ($1,$2)
     on conflict (sistema) do update set secciones=$2, actualizado=now() returning *`,
    [req.params.sistema, JSON.stringify(limpio)]
  );
  ok(res, r.rows[0]);
});
// Arma, a partir de la plantilla vigente de un sistema, la copia del checklist para un turno nuevo
// (cada ítem arranca sin responder). Si no hay plantilla para ese sistema (uno cargado a mano en el
// contrato), queda con secciones vacías — igual se puede usar para cargar notas de la visita.
function checklistDesdePlantilla(plantilla) {
  const secciones = plantilla ? (plantilla.secciones || []) : [];
  return {
    secciones: secciones.map(sec => ({
      nombre: sec.nombre,
      items: (sec.items || []).map((texto, idx) => ({ id: `${sec.nombre}-${idx}`, texto, estado: null, motivo: '' }))
    }))
  };
}
const ESTADOS_CHECKLIST_LABEL = { satisfactorio: 'Satisfactorio', atencion: 'Necesita atención', inmediata: 'Atención inmediata', no_aplica: 'No aplica' };
const ESTADOS_CHECKLIST_COLOR = { satisfactorio: '#1e8e4f', atencion: '#b8860b', inmediata: '#c0392b', no_aplica: '#8a8a8a' };
const MAX_FOTOS_VISITA = 5;
const BORCAM_AZUL = '#0F2A4D';
const BORCAM_NARANJA = '#E8622C';
const BORCAM_PIE = 'BORCAM EQUIPAMIENTOS S.R.L — Av 8 de Octubre 2956, Montevideo — Tel.: 598+ 24878281 — administracion@borcam.com.uy';
const FRECUENCIA_MANTENIMIENTO_LABEL = { 1: 'Mensual', 2: 'Bimestral', 3: 'Trimestral', 4: 'Cuatrimestral' };
// Arma el PDF de la orden de mantenimiento con look corporativo (franja naranja, encabezado con los
// datos de Borcam, secciones con tablas prolijas y la firma del cliente dibujada, no solo la
// aclaración) — mismo espíritu que los informes que ya se usaban en Gestioo.
// Mide el alto real que va a ocupar un texto: hay que fijar la fuente/tamaño en el doc ANTES de medir
// (pasarlos como opción de heightOfString da un resultado mayor al real y hace que el texto de abajo
// quede pisado con el de arriba).
function medirAlto(doc, texto, ancho, font, size) {
  doc.font(font).fontSize(size);
  return doc.heightOfString(texto, { width: ancho });
}
async function generarPdfOrdenMantenimiento(servicio, cliente) {
  let firmaBuffer = null;
  if (servicio.firma_path) {
    try {
      const upstream = await descargarArchivoStorage(servicio.firma_path);
      firmaBuffer = Buffer.from(await upstream.arrayBuffer());
    } catch (e) { console.error('No se pudo descargar la firma para el PDF de la orden:', e.message); }
  }
  // Trabajos / repuestos adicionales cargados en la visita (ej: equipo dañado que se cambió en el momento).
  // Si falla la lectura, la orden sale igual, solo que sin este bloque.
  let costosOrden = [];
  try {
    costosOrden = (await pool.query('select * from costos_servicio_tecnico where servicio_id=$1 order by creado asc', [servicio.id])).rows;
  } catch (e) { console.error('No se pudieron leer los costos para el PDF de la orden:', e.message); }
  // Fotos sacadas durante la visita (máximo 5, cada una con su nota al pie). Si alguna no se puede bajar,
  // se omite y la orden sale igual.
  const fotosOrden = [];
  for (const f of (servicio.fotos_visita || []).slice(0, MAX_FOTOS_VISITA)) {
    try {
      const up = await descargarArchivoStorage(f.path);
      fotosOrden.push({ buffer: Buffer.from(await up.arrayBuffer()), nota: f.nota || '' });
    } catch (e) { console.error('No se pudo bajar una foto de la visita para el PDF:', e.message); }
  }
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
      const chunks = [];
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const M = 42; // margen de contenido
      const pageW = doc.page.width;
      const contentW = pageW - M * 2;
      const bottomLimit = doc.page.height - 60;

      function piePagina() {
        doc.fontSize(7.5).fillColor('#999')
          .text(BORCAM_PIE, M, doc.page.height - 34, { width: contentW, align: 'center' });
      }
      function nuevaFranjaSiHaceFalta(alturaNecesaria) {
        if (doc.y + alturaNecesaria > bottomLimit) {
          piePagina();
          doc.addPage();
          doc.rect(0, 0, pageW, 6).fill(BORCAM_NARANJA);
          doc.y = 34;
        }
      }

      // Encabezado
      doc.rect(0, 0, pageW, 6).fill(BORCAM_NARANJA);
      doc.fontSize(22).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('BORCAM', M, 30);
      doc.fontSize(9).fillColor('#888').font('Helvetica-Oblique').text('Tu hogar a otra dimensión', M, 54);
      doc.fontSize(15).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('Orden de mantenimiento', M, 30, { width: contentW, align: 'right' });
      const fechaRealizado = servicio.firma_fecha || servicio.creado;
      doc.fontSize(9).fillColor('#555').font('Helvetica')
        .text(`Turno N° ${servicio.id}`, M, 52, { width: contentW, align: 'right' })
        .text(`Realizado: ${new Date(fechaRealizado).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}`, M, 64, { width: contentW, align: 'right' });
      doc.moveTo(M, 84).lineTo(pageW - M, 84).strokeColor('#ddd').lineWidth(1).stroke();

      // Datos del cliente y del trabajo, en un recuadro. "Mantenimiento" muestra solo la frecuencia
      // del contrato (Mensual, Bimestral, etc.) y "Sistemas" la lista de sistemas cubiertos, en vez
      // de repetir el título completo armado para la agenda.
      const infoY = 96;
      const anchoTrabajo = contentW / 2 - 12;
      const sistemasLista = Object.keys(servicio.checklist_sistemas || {}).join(', ');
      // Si el/los sistemas de esta visita mencionan una torre (ej: "Riba Torre A: ..."), la mostramos
      // como un dato más del cliente — útil para edificios con varias torres con plantillas separadas.
      const torreMatch = sistemasLista.match(/Torre\s+([A-Za-zÀ-ÿ0-9]+)/i);
      const lineaTorre = torreMatch ? `Torre ${torreMatch[1]}` : null;
      const frecuenciaLabel = servicio.frecuencia_mantenimiento_meses
        ? (FRECUENCIA_MANTENIMIENTO_LABEL[servicio.frecuencia_mantenimiento_meses] || `Cada ${servicio.frecuencia_mantenimiento_meses} meses`)
        : null;
      const lineaMantenimiento = frecuenciaLabel ? `Mantenimiento: ${frecuenciaLabel}` : servicio.titulo;
      const alturaMantenimiento = medirAlto(doc, lineaMantenimiento, anchoTrabajo, 'Helvetica', 10);
      const alturaSistemas = sistemasLista ? medirAlto(doc, `Sistemas: ${sistemasLista}`, anchoTrabajo, 'Helvetica', 9) : 0;
      const alturaTrabajoTotal = alturaMantenimiento + (sistemasLista ? alturaSistemas + 6 : 0);
      const infoAltoCliente = cliente && cliente.direccion ? 56 : 42;
      const infoAlto = Math.max(
        lineaTorre ? infoAltoCliente + 14 : infoAltoCliente,
        34 + alturaTrabajoTotal + (servicio.tecnico_realizo_nombre ? 16 : 0)
      );
      doc.roundedRect(M, infoY, contentW, infoAlto, 4).fillAndStroke('#F7F8FA', '#E3E6EA');
      doc.fontSize(9.5).fillColor('#666').font('Helvetica-Bold').text('CLIENTE', M + 12, infoY + 10);
      doc.fontSize(10.5).fillColor('#000').font('Helvetica').text(cliente ? cliente.nombre : '—', M + 12, infoY + 22);
      if (cliente && cliente.direccion) doc.fontSize(9).fillColor('#555').font('Helvetica').text(cliente.direccion, M + 12, infoY + 38);
      if (lineaTorre) {
        doc.fontSize(9).fillColor('#555').font('Helvetica-Bold').text(lineaTorre, M + 12, infoY + (cliente && cliente.direccion ? 52 : 38));
      }
      doc.fontSize(9.5).fillColor('#666').font('Helvetica-Bold').text('TRABAJO REALIZADO', M + contentW / 2, infoY + 10, { width: anchoTrabajo });
      doc.fontSize(10).fillColor('#000').font('Helvetica').text(lineaMantenimiento, M + contentW / 2, infoY + 22, { width: anchoTrabajo });
      let yTrabajo = infoY + 22 + alturaMantenimiento;
      if (sistemasLista) {
        doc.fontSize(9).fillColor('#555').font('Helvetica').text(`Sistemas: ${sistemasLista}`, M + contentW / 2, yTrabajo + 4, { width: anchoTrabajo });
        yTrabajo += alturaSistemas + 6;
      }
      if (servicio.tecnico_realizo_nombre) {
        doc.fontSize(9).fillColor('#555').font('Helvetica')
          .text(`Técnico: ${servicio.tecnico_realizo_nombre}`, M + contentW / 2, yTrabajo + 4, { width: anchoTrabajo });
      }
      doc.y = infoY + infoAlto + 18;

      // Checklist por sistema
      const checklist = servicio.checklist_sistemas || {};
      for (const sistema of Object.keys(checklist)) {
        const secciones = (checklist[sistema] && checklist[sistema].secciones) || [];
        if (!secciones.length) continue;
        nuevaFranjaSiHaceFalta(30);
        doc.rect(M, doc.y, contentW, 22).fill(BORCAM_AZUL);
        doc.fontSize(11).fillColor('#fff').font('Helvetica-Bold').text(sistema, M + 10, doc.y + 6);
        doc.y += 22;
        for (const sec of secciones) {
          nuevaFranjaSiHaceFalta(20);
          doc.rect(M, doc.y, contentW, 16).fill('#EDEFF2');
          doc.fontSize(8.5).fillColor('#444').font('Helvetica-Bold').text(sec.nombre.toUpperCase(), M + 10, doc.y + 4);
          doc.y += 16;
          for (const item of (sec.items || [])) {
            const badgeAncho = 118;
            const textoAncho = contentW - badgeAncho - 24;
            const alturaTexto = medirAlto(doc, item.texto, textoAncho, 'Helvetica', 9.5);
            const alturaMotivo = item.motivo ? medirAlto(doc, item.motivo, contentW - 24, 'Helvetica-Oblique', 8.5) + 6 : 0;
            const alturaFila = Math.max(alturaTexto, 14) + 12 + alturaMotivo;
            nuevaFranjaSiHaceFalta(alturaFila + 4);
            const filaY = doc.y;
            doc.fontSize(9.5).fillColor('#222').font('Helvetica').text(item.texto, M + 12, filaY + 6, { width: textoAncho });
            const estadoLabel = item.estado ? ESTADOS_CHECKLIST_LABEL[item.estado] : 'Sin responder';
            const color = item.estado ? (ESTADOS_CHECKLIST_COLOR[item.estado] || '#666') : '#aaa';
            const badgeX = M + contentW - badgeAncho - 10;
            doc.roundedRect(badgeX, filaY + 5, badgeAncho, 16, 8).fill(color);
            doc.fontSize(8).fillColor('#fff').font('Helvetica-Bold').text(estadoLabel, badgeX, filaY + 9, { width: badgeAncho, align: 'center' });
            if (item.motivo) {
              doc.fontSize(8.5).fillColor('#666').font('Helvetica-Oblique').text(item.motivo, M + 12, filaY + Math.max(alturaTexto, 14) + 10, { width: contentW - 24 });
            }
            doc.y = filaY + alturaFila;
            doc.moveTo(M, doc.y).lineTo(M + contentW, doc.y).strokeColor('#eee').lineWidth(0.5).stroke();
          }
        }
        doc.y += 12;
      }

      // Notas de la visita
      const notas = servicio.notas_mantenimiento || [];
      if (notas.length) {
        nuevaFranjaSiHaceFalta(30);
        doc.rect(M, doc.y, contentW, 22).fill(BORCAM_AZUL);
        doc.fontSize(11).fillColor('#fff').font('Helvetica-Bold').text('Notas de la visita', M + 10, doc.y + 6);
        doc.y += 22 + 8;
        for (const n of notas) {
          const alturaTexto = medirAlto(doc, n.texto, contentW - 24, 'Helvetica', 9.5);
          nuevaFranjaSiHaceFalta(alturaTexto + 16);
          doc.fontSize(8).fillColor('#999').font('Helvetica-Bold').text(new Date(n.fecha).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' }), M + 12, doc.y);
          doc.fontSize(9.5).fillColor('#222').font('Helvetica').text(n.texto, M + 12, doc.y + 11, { width: contentW - 24 });
          doc.y += alturaTexto + 20;
        }
      }

      // Trabajos / repuestos adicionales (solo si se cargó algún costo en la visita)
      if (costosOrden.length) {
        const aplicaIvaOrden = servicio.aplica_iva !== false;
        nuevaFranjaSiHaceFalta(60);
        doc.rect(M, doc.y, contentW, 22).fill(BORCAM_AZUL);
        doc.fontSize(11).fillColor('#fff').font('Helvetica-Bold').text('Trabajos / repuestos adicionales', M + 10, doc.y + 6);
        doc.y += 22 + 6;
        const anchoMonto = 150;
        const anchoDesc = contentW - anchoMonto - 24;
        const subtotalesOrden = {};
        for (const c of costosOrden) {
          const monto = Math.round(Number(c.cantidad) * Number(c.precio_unitario));
          subtotalesOrden[c.moneda] = (subtotalesOrden[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario);
          const textoDesc = `${c.descripcion} x${c.cantidad}`;
          const alturaDesc = Math.max(medirAlto(doc, textoDesc, anchoDesc, 'Helvetica', 9.5), 14);
          nuevaFranjaSiHaceFalta(alturaDesc + 12);
          const filaY = doc.y;
          doc.fontSize(9.5).fillColor('#222').font('Helvetica').text(textoDesc, M + 12, filaY + 5, { width: anchoDesc });
          doc.fontSize(9.5).fillColor('#222').font('Helvetica-Bold').text(`${c.moneda} ${monto}`, M + contentW - anchoMonto - 12, filaY + 5, { width: anchoMonto, align: 'right' });
          doc.y = filaY + alturaDesc + 10;
          doc.moveTo(M, doc.y).lineTo(M + contentW, doc.y).strokeColor('#eee').lineWidth(0.5).stroke();
        }
        doc.y += 6;
        for (const [moneda, sub] of Object.entries(subtotalesOrden)) {
          const subR = Math.round(sub);
          const iva = Math.round(subR * 0.22);
          const linea = aplicaIvaOrden
            ? `Total ${moneda} ${subR} + IVA (${moneda} ${iva}) = ${moneda} ${subR + iva}`
            : `Total ${moneda} ${subR}`;
          nuevaFranjaSiHaceFalta(20);
          doc.fontSize(10).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text(linea, M, doc.y, { width: contentW, align: 'right' });
          doc.y += 16;
        }
        doc.y += 8;
      }

      // Fotos de la visita (solo si se cargó alguna): grilla de 2 por fila, cada una con su nota al pie
      if (fotosOrden.length) {
        nuevaFranjaSiHaceFalta(22 + 10 + 150 + 40); // el título no queda solo: tiene que entrar con la primera fila de fotos
        doc.rect(M, doc.y, contentW, 22).fill(BORCAM_AZUL);
        doc.fontSize(11).fillColor('#fff').font('Helvetica-Bold').text('Fotos de la visita', M + 10, doc.y + 6);
        doc.y += 22 + 10;
        const gap = 16;
        const celdaW = (contentW - gap) / 2;
        const imgH = 150;
        for (let i = 0; i < fotosOrden.length; i += 2) {
          const fila = fotosOrden.slice(i, i + 2);
          const altoNotas = Math.max(...fila.map(f => f.nota ? medirAlto(doc, f.nota, celdaW, 'Helvetica-Oblique', 8.5) : 0));
          const altoFila = imgH + (altoNotas ? altoNotas + 8 : 0) + 14;
          nuevaFranjaSiHaceFalta(altoFila);
          const filaY = doc.y;
          fila.forEach((f, j) => {
            const x = M + j * (celdaW + gap);
            doc.rect(x, filaY, celdaW, imgH).lineWidth(0.5).strokeColor('#ddd').stroke();
            try { doc.image(f.buffer, x + 2, filaY + 2, { fit: [celdaW - 4, imgH - 4], align: 'center', valign: 'center' }); } catch (e) { /* foto corrupta, se omite */ }
            if (f.nota) doc.fontSize(8.5).fillColor('#555').font('Helvetica-Oblique').text(f.nota, x, filaY + imgH + 6, { width: celdaW });
          });
          doc.y = filaY + altoFila;
        }
        doc.y += 4;
      }

      // Conformidad / firma del cliente
      nuevaFranjaSiHaceFalta(firmaBuffer ? 130 : 40);
      doc.moveTo(M, doc.y).lineTo(M + contentW, doc.y).strokeColor('#ddd').lineWidth(1).stroke();
      doc.y += 14;
      doc.fontSize(10.5).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('Conformidad del cliente', M, doc.y);
      doc.y += 16;
      if (firmaBuffer) {
        try { doc.image(firmaBuffer, M, doc.y, { fit: [200, 80] }); } catch (e) { /* firma corrupta, se omite */ }
        doc.y += 86;
        doc.fontSize(9).fillColor('#333').font('Helvetica')
          .text(`Firmado por ${servicio.firma_nombre || ''} ${servicio.firma_apellido || ''} — C.I. ${servicio.firma_cedula || '—'}`, M, doc.y);
        doc.fontSize(8).fillColor('#888').text(`${new Date(servicio.firma_fecha).toLocaleString('es-UY', { hourCycle: 'h23', timeZone: 'America/Montevideo' })}`, M, doc.y + 12);
      } else if (servicio.firma_sin_firma) {
        doc.fontSize(9).fillColor('#666').font('Helvetica-Oblique')
          .text(`Sin firma del cliente — ${servicio.firma_motivo_sin_firma || 'no había nadie presente.'}`, M, doc.y);
      }

      piePagina();
      doc.end();
    } catch (e) { reject(e); }
  });
}
// Mismo criterio de limpieza que usa el frontend para mostrar el cuerpo de un mensaje: recorta el
// texto citado de respuestas por correo (recortarCitas, ya usado para procesar entrantes) y junta
// espacios/saltos de línea sobrantes.
function limpiarCuerpoTexto(texto) {
  const sinCitas = recortarCitas(texto || '');
  return sinCitas.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
// PDF de "Exportar ticket" — mismo look corporativo que la orden de mantenimiento (franja naranja,
// encabezado Borcam), con la conversación armada como burbujas (cliente a la izquierda, equipo a la
// derecha) para poder reenviarla tal cual por mail. Solo entran los mensajes que el cliente también
// puede ver: se excluyen las notas internas ('nota'), igual que en el resto del sistema (ver
// "tipo <> 'nota'" usado para el último mensaje visible en la bandeja). Los adjuntos no se incrustan
// en el PDF (harían el archivo pesado y desprolijo) — se listan por nombre al final.
function generarPdfTicket(ticket, clienteNombre) {
  const mensajes = (ticket.mensajes || []).filter(m => m.tipo !== 'nota');
  const adjuntos = mensajes.flatMap(m => m.adjuntos || []).map(a => a.nombre).filter(Boolean);

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
      const chunks = [];
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const M = 42;
      const pageW = doc.page.width;
      const contentW = pageW - M * 2;
      const bottomLimit = doc.page.height - 60;

      function piePagina() {
        doc.fontSize(7.5).fillColor('#999')
          .text(BORCAM_PIE, M, doc.page.height - 34, { width: contentW, align: 'center' });
      }
      function franjaEncabezadoPagina() { doc.rect(0, 0, pageW, 6).fill(BORCAM_NARANJA); }
      function nuevaFranjaSiHaceFalta(alturaNecesaria) {
        if (doc.y + alturaNecesaria > bottomLimit) {
          piePagina();
          doc.addPage();
          franjaEncabezadoPagina();
          doc.y = 34;
        }
      }

      // Encabezado
      franjaEncabezadoPagina();
      doc.fontSize(22).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('BORCAM', M, 30);
      doc.fontSize(9).fillColor('#888').font('Helvetica-Oblique').text('Tu hogar a otra dimensión', M, 54);
      doc.fontSize(15).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('Ticket de soporte', M, 30, { width: contentW, align: 'right' });
      doc.fontSize(9).fillColor('#555').font('Helvetica')
        .text(`Ticket N° ${ticket.numero}`, M, 52, { width: contentW, align: 'right' })
        .text(`Exportado: ${new Date().toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' })}`, M, 64, { width: contentW, align: 'right' });
      doc.moveTo(M, 84).lineTo(pageW - M, 84).strokeColor('#ddd').lineWidth(1).stroke();

      // Datos del ticket, en recuadro. La pastilla de estado se calcula antes que el ancho del
      // asunto, para restarle ese espacio y que no se superpongan si el asunto es largo y envuelve
      // en varias líneas.
      const infoY = 96;
      const estadoColor = ticket.estado === 'Resuelto' ? '#1E8E4F' : BORCAM_NARANJA;
      const estadoTexto = String(ticket.estado || '').toUpperCase();
      const estadoAncho = Math.max(62, doc.font('Helvetica-Bold').fontSize(8).widthOfString(estadoTexto) + 20);
      const anchoAsunto = contentW / 2 - 12 - estadoAncho - 10;
      doc.font('Helvetica').fontSize(10);
      const alturaAsunto = doc.heightOfString(ticket.asunto || '', { width: anchoAsunto });
      const infoAlto = Math.max(56, 34 + alturaAsunto);
      doc.roundedRect(M, infoY, contentW, infoAlto, 4).fillAndStroke('#F7F8FA', '#E3E6EA');
      doc.fontSize(9.5).fillColor('#666').font('Helvetica-Bold').text('CLIENTE', M + 12, infoY + 10);
      doc.fontSize(10.5).fillColor('#000').font('Helvetica').text(clienteNombre || ticket.remitente_nombre || '—', M + 12, infoY + 22);
      doc.fontSize(9).fillColor('#555').font('Helvetica')
        .text(`Abierto: ${new Date(ticket.creado).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' })}`, M + 12, infoY + 38);
      doc.fontSize(9.5).fillColor('#666').font('Helvetica-Bold').text('ASUNTO', M + contentW / 2, infoY + 10, { width: anchoAsunto });
      doc.fontSize(10).fillColor('#000').font('Helvetica').text(ticket.asunto || '', M + contentW / 2, infoY + 22, { width: anchoAsunto });
      doc.roundedRect(pageW - M - estadoAncho, infoY + 10, estadoAncho, 16, 8).fillAndStroke(estadoColor, estadoColor);
      doc.fontSize(8).fillColor('#fff').font('Helvetica-Bold').text(estadoTexto, pageW - M - estadoAncho, infoY + 14, { width: estadoAncho, align: 'center' });

      doc.y = infoY + infoAlto + 22;

      // Conversación
      doc.fontSize(11).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('Conversación con el cliente', M, doc.y);
      doc.y += 14;

      const burbujaAncho = contentW * 0.78;
      if (!mensajes.length) {
        doc.fontSize(9.5).fillColor('#888').font('Helvetica-Oblique').text('Este ticket todavía no tiene mensajes.', M, doc.y);
        doc.y += 18;
      }
      for (const m of mensajes) {
        const esCliente = m.tipo === 'entrante';
        const x = esCliente ? M : pageW - M - burbujaAncho;
        const colorFondo = esCliente ? '#F1F3F6' : '#EAF1FF';
        const colorBorde = esCliente ? '#E1E4E9' : '#CBDCF9';
        const colorEtiqueta = esCliente ? '#666' : BORCAM_AZUL;
        const texto = limpiarCuerpoTexto(m.cuerpo || '');
        const encabezado = `${m.autor || (esCliente ? ticket.remitente_nombre : 'Borcam')} · ${new Date(m.fecha).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' })}`;

        doc.font('Helvetica-Bold').fontSize(8.5);
        const alturaEncabezado = doc.heightOfString(encabezado, { width: burbujaAncho - 24 });
        doc.font('Helvetica').fontSize(9.5);
        const alturaTexto = doc.heightOfString(texto, { width: burbujaAncho - 24 });
        const alturaBurbuja = 16 + alturaEncabezado + 6 + alturaTexto + 12;

        nuevaFranjaSiHaceFalta(alturaBurbuja + 10);
        const y = doc.y;
        doc.roundedRect(x, y, burbujaAncho, alturaBurbuja, 6).fillAndStroke(colorFondo, colorBorde);
        doc.fontSize(8.5).fillColor(colorEtiqueta).font('Helvetica-Bold').text(encabezado, x + 12, y + 10, { width: burbujaAncho - 24 });
        doc.fontSize(9.5).fillColor('#222').font('Helvetica').text(texto, x + 12, y + 10 + alturaEncabezado + 6, { width: burbujaAncho - 24 });
        doc.y = y + alturaBurbuja + 10;
      }

      // Adjuntos (listados por nombre, no incrustados)
      if (adjuntos.length) {
        nuevaFranjaSiHaceFalta(20 + adjuntos.length * 14);
        doc.fontSize(10).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('Adjuntos de la conversación', M, doc.y + 4);
        doc.y += 20;
        for (const nombre of adjuntos) {
          doc.fontSize(9).fillColor('#444').font('Helvetica').text(`•  ${nombre}`, M + 4, doc.y);
          doc.y += 14;
        }
      }

      piePagina();
      doc.end();
    } catch (e) { reject(e); }
  });
}
app.get('/api/tickets/:id/pdf', requireStaff, async (req, res) => {
  const ticket = await ticketConMensajes(req.params.id);
  if (!ticket) return bad(res, 'Ticket no encontrado.', 404);
  const cliente = ticket.cliente_id ? (await pool.query('select nombre from clientes where id=$1', [ticket.cliente_id])).rows[0] : null;
  try {
    const pdfBuffer = await generarPdfTicket(ticket, cliente ? cliente.nombre : null);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="Ticket ${ticket.numero}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) { bad(res, 'No se pudo generar el PDF: ' + e.message); }
});
// Vista previa de una plantilla: arma el mismo PDF de "Orden de mantenimiento" pero con datos de
// ejemplo (no hace falta que exista ningún turno real), para ver de entrada cómo va a quedar el
// checklist de esa plantilla antes de asignarla a un contrato. Se abre directo en el navegador.
app.get('/api/plantillas-mantenimiento/:sistema/vista-previa-pdf', requireStaff, async (req, res) => {
  const plantilla = (await pool.query('select * from plantillas_mantenimiento where sistema=$1', [req.params.sistema])).rows[0];
  if (!plantilla) return bad(res, 'Plantilla no encontrada.', 404);
  const servicioEjemplo = {
    id: '—',
    creado: new Date(),
    checklist_sistemas: { [plantilla.sistema]: checklistDesdePlantilla(plantilla) },
    frecuencia_mantenimiento_meses: null,
    titulo: `Mantenimiento: ${plantilla.sistema}`
  };
  const clienteEjemplo = { nombre: 'Cliente de ejemplo', direccion: 'Dirección de ejemplo 1234' };
  try {
    const pdfBuffer = await generarPdfOrdenMantenimiento(servicioEjemplo, clienteEjemplo);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="Vista previa - ${plantilla.sistema}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) { bad(res, 'No se pudo generar la vista previa: ' + e.message); }
});
// Genera el PDF y lo manda por la casilla aparte de mantenimiento (nunca la de tickets). Se puede
// llamar a mano desde el botón, o solo desde el proceso automático de las 2 horas.
async function enviarOrdenMantenimientoPorCorreo(servicioId) {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [servicioId])).rows[0];
  if (!servicio) throw new Error('Turno no encontrado.');
  if (!servicio.checklist_sistemas) throw new Error('Este turno no es de mantenimiento.');
  const cliente = servicio.cliente_id ? (await pool.query('select * from clientes where id=$1', [servicio.cliente_id])).rows[0] : null;
  // Si el cliente cargó un correo aparte para informes, la orden va ahí; si no, al correo principal
  // de su ficha (el mismo con el que entra al portal).
  const correoDestino = (cliente && cliente.correo_informes) ? cliente.correo_informes : (cliente && cliente.correo);
  if (!cliente || !correoDestino) throw new Error('El cliente no tiene un correo cargado.');
  const cfg = await getConfig();
  const transport = await getSmtpTransportMantenimiento(cfg);
  if (!transport) throw new Error('Falta activar y configurar la casilla de correo para órdenes de mantenimiento, en Configuración → Correo.');
  const pdfBuffer = await generarPdfOrdenMantenimiento(servicio, cliente);
  await transport.sendMail({
    from: `"${cfg.casilla_nombre_mant || 'Borcam Mantenimiento'}" <${cfg.smtp_usuario_mant}>`,
    to: correoDestino,
    subject: `Orden de mantenimiento — ${cliente.nombre}`,
    text: 'Adjuntamos la orden de mantenimiento con el detalle de la visita realizada.',
    html: '<p>Adjuntamos la orden de mantenimiento con el detalle de la visita realizada.</p>',
    attachments: [{ filename: `Orden de mantenimiento - ${servicio.id}.pdf`, content: pdfBuffer }]
  });
  await pool.query('update servicios_tecnicos set orden_mantenimiento_enviada=true, orden_mantenimiento_enviada_fecha=now() where id=$1', [servicioId]);
  return (await pool.query('select * from servicios_tecnicos where id=$1', [servicioId])).rows[0];
}
app.post('/api/servicios-tecnicos/:id/enviar-orden-mantenimiento', requireStaff, async (req, res) => {
  try {
    const actualizado = await enviarOrdenMantenimientoPorCorreo(req.params.id);
    ok(res, actualizado);
  } catch (e) { bad(res, e.message); }
});
// Descarga directa del PDF de una visita de mantenimiento ya realizada, con los datos reales de esa
// visita — no hace falta haberlo mandado por correo antes ni volver a mandarlo para poder verlo.
app.get('/api/servicios-tecnicos/:id/orden-mantenimiento-pdf', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'Turno no encontrado.', 404);
  if (!servicio.checklist_sistemas) return bad(res, 'Este turno no es de mantenimiento.');
  const cliente = servicio.cliente_id ? (await pool.query('select * from clientes where id=$1', [servicio.cliente_id])).rows[0] : null;
  try {
    const pdfBuffer = await generarPdfOrdenMantenimiento(servicio, cliente);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="Orden de mantenimiento - ${servicio.id}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) { bad(res, 'No se pudo generar el PDF: ' + e.message); }
});
// Actualiza la respuesta de un ítem puntual (estado + motivo opcional) dentro del checklist de un
// sistema, en una visita de mantenimiento ya generada.
app.post('/api/servicios-tecnicos/:id/checklist-item', requireStaff, async (req, res) => {
  const { sistema, itemId, estado, motivo } = req.body || {};
  if (!sistema || !itemId) return bad(res, 'Faltan datos del ítem.');
  if (estado && !['satisfactorio', 'atencion', 'inmediata', 'no_aplica'].includes(estado)) return bad(res, 'Estado inválido.');
  const s = (await pool.query('select checklist_sistemas from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!s) return bad(res, 'Turno no encontrado.', 404);
  const checklist = { ...(s.checklist_sistemas || {}) };
  const sis = checklist[sistema];
  if (!sis) return bad(res, 'Sistema no encontrado en este turno.');
  for (const sec of (sis.secciones || [])) {
    const item = (sec.items || []).find(it => it.id === itemId);
    if (item) { item.estado = estado || null; item.motivo = motivo || ''; break; }
  }
  const r = await pool.query('update servicios_tecnicos set checklist_sistemas=$1 where id=$2 returning *', [JSON.stringify(checklist), req.params.id]);
  ok(res, r.rows[0]);
});
// Notas libres de la visita de mantenimiento (observaciones generales, no atadas a un ítem puntual),
// con fecha — solo quedan guardadas en este turno/comprobante, no en un historial aparte del cliente.
app.post('/api/servicios-tecnicos/:id/nota-mantenimiento', requireStaff, async (req, res) => {
  const { texto } = req.body || {};
  if (!texto || !texto.trim()) return bad(res, 'Falta el texto de la nota.');
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const s = (await pool.query('select notas_mantenimiento from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!s) return bad(res, 'Turno no encontrado.', 404);
  const notas = [...(s.notas_mantenimiento || []), { fecha: new Date().toISOString(), texto: texto.trim(), autor: staff ? `${staff.nombre} ${staff.apellido}` : null }];
  const r = await pool.query('update servicios_tecnicos set notas_mantenimiento=$1 where id=$2 returning *', [JSON.stringify(notas), req.params.id]);
  ok(res, r.rows[0]);
});
app.delete('/api/servicios-tecnicos/:id/nota-mantenimiento/:idx', requireStaff, async (req, res) => {
  const s = (await pool.query('select notas_mantenimiento from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!s) return bad(res, 'Turno no encontrado.', 404);
  const notas = [...(s.notas_mantenimiento || [])];
  notas.splice(Number(req.params.idx), 1);
  const r = await pool.query('update servicios_tecnicos set notas_mantenimiento=$1 where id=$2 returning *', [JSON.stringify(notas), req.params.id]);
  ok(res, r.rows[0]);
});
/* ---------------- Proveedores y Servicios (por Edificio, cargados por la Administración o por staff) ---------------- */
app.get('/api/proveedores', requireStaff, async (req, res) => {
  const filas = (await pool.query(
    `select p.*, c.nombre as edificio_nombre from proveedores p join clientes c on c.id = p.edificio_cliente_id order by p.creado desc`
  )).rows;
  ok(res, filas);
});
app.post('/api/proveedores', requireStaff, async (req, res) => {
  const { nombre, edificioClienteId, telefono, correo } = req.body || {};
  if (!nombre || !nombre.trim()) return bad(res, 'Falta el nombre del proveedor.');
  if (!edificioClienteId) return bad(res, 'Falta el edificio.');
  const r = await pool.query(
    `insert into proveedores (nombre, edificio_cliente_id, telefono, correo) values ($1,$2,$3,$4) returning *`,
    [nombre.trim(), edificioClienteId, telefono || null, correo || null]
  );
  ok(res, r.rows[0]);
});
app.put('/api/proveedores/:id', requireStaff, async (req, res) => {
  const { nombre, edificioClienteId, telefono, correo } = req.body || {};
  if (!nombre || !nombre.trim()) return bad(res, 'Falta el nombre del proveedor.');
  if (!edificioClienteId) return bad(res, 'Falta el edificio.');
  const r = await pool.query(
    `update proveedores set nombre=$1, edificio_cliente_id=$2, telefono=$3, correo=$4 where id=$5 returning *`,
    [nombre.trim(), edificioClienteId, telefono || null, correo || null, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'No encontrado.', 404);
  ok(res, r.rows[0]);
});
app.delete('/api/proveedores/:id', requireStaff, async (req, res) => {
  await pool.query('delete from proveedores where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Portal: solo cuentas con rol "Administración" pueden cargar/ver proveedores, y únicamente para
// edificios que ellas mismas administran (no pueden asignarle un proveedor a un edificio ajeno).
async function requireAdministracionPortal(req, res, next) {
  if (!req.session || req.session.type !== 'cliente') return res.status(401).json({ error: 'No autenticado' });
  const cliente = (await pool.query('select rol_cliente from clientes where id=$1', [req.session.clienteId])).rows[0];
  if (!cliente || cliente.rol_cliente !== 'Administración') return res.status(403).json({ error: 'Esta sección es solo para cuentas de Administración.' });
  next();
}
async function edificiosAdministradosPor(clienteId) {
  const r = await pool.query(`select id from clientes where administrado_por_id=$1 and rol_cliente='Edificio'`, [clienteId]);
  return r.rows.map(row => row.id);
}
app.get('/api/portal/proveedores', requireAdministracionPortal, async (req, res) => {
  const edificioIds = await edificiosAdministradosPor(req.session.clienteId);
  const filas = (await pool.query(
    `select p.*, c.nombre as edificio_nombre from proveedores p join clientes c on c.id = p.edificio_cliente_id
     where p.edificio_cliente_id = any($1) order by p.creado desc`,
    [edificioIds]
  )).rows;
  ok(res, filas);
});
app.post('/api/portal/proveedores', requireAdministracionPortal, async (req, res) => {
  const { nombre, edificioClienteId, telefono, correo } = req.body || {};
  if (!nombre || !nombre.trim()) return bad(res, 'Falta el nombre del proveedor.');
  const edificioIds = await edificiosAdministradosPor(req.session.clienteId);
  if (!edificioClienteId || !edificioIds.includes(edificioClienteId)) return bad(res, 'Elegí un edificio que administrés.');
  const r = await pool.query(
    `insert into proveedores (nombre, edificio_cliente_id, telefono, correo, creado_por_cliente_id) values ($1,$2,$3,$4,$5) returning *`,
    [nombre.trim(), edificioClienteId, telefono || null, correo || null, req.session.clienteId]
  );
  ok(res, r.rows[0]);
});
app.delete('/api/portal/proveedores/:id', requireAdministracionPortal, async (req, res) => {
  const edificioIds = await edificiosAdministradosPor(req.session.clienteId);
  const prov = (await pool.query('select * from proveedores where id=$1', [req.params.id])).rows[0];
  if (!prov || !edificioIds.includes(prov.edificio_cliente_id)) return bad(res, 'No encontrado.', 404);
  await pool.query('delete from proveedores where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* ---------------- Newsletter ---------------- */
// Manda un mismo mensaje (texto + adjuntos opcionales) a varios destinatarios a la vez, uno por uno
// (nunca como CC/BCC juntos), para no exponer las direcciones de unos a otros.
app.post('/api/newsletter/enviar', requireStaff, async (req, res) => {
  const { destinatarios, asunto, cuerpo, adjuntos } = req.body;
  if (!Array.isArray(destinatarios) || !destinatarios.length) return bad(res, 'Agregá al menos un destinatario.');
  if (!asunto || !asunto.trim()) return bad(res, 'Falta el asunto.');
  if (!cuerpo || !cuerpo.trim()) return bad(res, 'Falta el mensaje.');
  if (destinatarios.length > 300) return bad(res, 'Máximo 300 destinatarios por envío.');
  const cfg = await getConfig();
  const transport = await getSmtpTransport(cfg);
  if (!transport) return bad(res, 'El envío real de correo no está activado, o falta configurar el SMTP en Configuración → Correo.');
  const attachmentsForMail = (adjuntos || []).map(a => {
    const base64 = (a.dataUrl || '').split(',')[1] || '';
    return { filename: a.nombre, content: base64, encoding: 'base64' };
  });
  const htmlBody = `<div style="white-space:pre-wrap;font-family:sans-serif;">${cuerpo.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`;
  let enviados = 0;
  const errores = [];
  for (const d of destinatarios) {
    const to = (d && d.email || '').trim();
    if (!to) continue;
    try {
      await transport.sendMail({
        from: `"${cfg.casilla_nombre || 'Soporte'}" <${cfg.smtp_usuario}>`,
        to, subject: asunto, text: cuerpo, html: htmlBody,
        attachments: attachmentsForMail.length ? attachmentsForMail : undefined
      });
      enviados++;
    } catch (e) { errores.push(`${to}: ${e.message}`); }
  }
  ok(res, { enviados, total: destinatarios.length, errores });
});
/* ---------------- Tags de acceso (edificios / pedidos) ---------------- */
app.get('/api/tags/edificios', requireStaff, async (req, res) => {
  // Se calcula el stock realmente disponible (total menos lo comprometido en pedidos aún no entregados),
  // a diferencia del sistema viejo que calculaba este dato y después no lo usaba (siempre devolvía el total).
  const edificios = (await pool.query('select * from edificios_tags order by edificio asc')).rows;
  const comprometido = (await pool.query(
    `select edificio, tipo_tags, sum(cantidad_tags)::int as cantidad
     from tags_pedidos where entregado=false group by edificio, tipo_tags`
  )).rows;
  const resultado = edificios.map(e => {
    const compP = comprometido.find(c => c.edificio === e.edificio && (c.tipo_tags || '').toLowerCase().startsWith('peat'));
    const compV = comprometido.find(c => c.edificio === e.edificio && (c.tipo_tags || '').toLowerCase().startsWith('veh'));
    return {
      ...e,
      restante_peatonal: e.cantidad_peatonal - (compP ? compP.cantidad : 0),
      restante_vehicular: e.cantidad_vehicular - (compV ? compV.cantidad : 0)
    };
  });
  ok(res, resultado);
});
app.post('/api/tags/edificios', requireStaff, requireSuperadmin, async (req, res) => {
  const { edificio, cantidadPeatonal, cantidadVehicular } = req.body;
  if (!edificio || !edificio.trim()) return bad(res, 'Falta el nombre del edificio.');
  const r = await pool.query(
    `insert into edificios_tags (edificio, cantidad_peatonal, cantidad_vehicular) values ($1,$2,$3)
     on conflict (edificio) do update set cantidad_peatonal=$2, cantidad_vehicular=$3
     returning *`,
    [edificio.trim(), Number(cantidadPeatonal) || 0, Number(cantidadVehicular) || 0]
  );
  ok(res, r.rows[0]);
});
app.put('/api/tags/edificios/:id', requireStaff, requireSuperadmin, async (req, res) => {
  const { cantidadPeatonal, cantidadVehicular } = req.body;
  const r = await pool.query(
    'update edificios_tags set cantidad_peatonal=$1, cantidad_vehicular=$2 where id=$3 returning *',
    [Number(cantidadPeatonal) || 0, Number(cantidadVehicular) || 0, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Edificio no encontrado.');
  ok(res, r.rows[0]);
});
app.delete('/api/tags/edificios/:id', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('delete from edificios_tags where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
app.get('/api/tags/pedidos', requireStaff, async (req, res) => {
  const pedidos = (await pool.query('select * from tags_pedidos order by fecha_pedido desc')).rows;
  ok(res, pedidos);
});
app.post('/api/tags/pedidos', requireStaff, async (req, res) => {
  const { nombreCliente, edificio, torre, unidad, tipoTags, cantidadTags, costo, ticket } = req.body;
  if (!nombreCliente || !nombreCliente.trim()) return bad(res, 'Falta el nombre del cliente.');
  if (!edificio || !edificio.trim()) return bad(res, 'Falta el edificio.');
  if (!ticket || !ticket.trim()) return bad(res, 'Falta el número de ticket.');
  const cantidad = Number(cantidadTags);
  if (!cantidad || cantidad <= 0) return bad(res, 'La cantidad tiene que ser mayor a 0.');
  const columna = (tipoTags || '').toLowerCase().startsWith('peat') ? 'cantidad_peatonal' : 'cantidad_vehicular';
  const usuario = req.session && req.session.usuario;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const edif = (await client.query(`select * from edificios_tags where edificio=$1 for update`, [edificio.trim()])).rows[0];
    if (!edif) { await client.query('ROLLBACK'); return bad(res, 'El edificio no está registrado en el stock de Tags.'); }
    const comprometido = (await client.query(
      `select coalesce(sum(cantidad_tags),0)::int as total from tags_pedidos
       where entregado=false and edificio=$1 and lower(tipo_tags) like $2`,
      [edificio.trim(), columna === 'cantidad_peatonal' ? 'peat%' : 'veh%']
    )).rows[0].total;
    const disponible = edif[columna] - comprometido;
    if (disponible < cantidad) {
      await client.query('ROLLBACK');
      return bad(res, `Stock insuficiente en ${edificio}: quedan ${disponible} tag(s) disponibles de ese tipo.`);
    }
    const r = await client.query(
      `insert into tags_pedidos (nombre_cliente, edificio, torre, unidad, tipo_tags, cantidad_tags, costo, ticket, creado_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [nombreCliente.trim(), edificio.trim(), torre || null, unidad || null, tipoTags || null, cantidad, costo || null, ticket || null,
        usuario ? `${usuario.nombre} ${usuario.apellido}` : null]
    );
    await client.query('COMMIT');
    ok(res, r.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    bad(res, 'Error al registrar el pedido: ' + e.message);
  } finally {
    client.release();
  }
});
app.put('/api/tags/pedidos/:id', requireStaff, async (req, res) => {
  // Corregir un pedido pendiente (cliente, edificio, torre/unidad, tipo, cantidad, costo, ticket) sin
  // tener que borrarlo y cargarlo de nuevo. Solo se puede editar mientras no esté entregado.
  const { nombreCliente, edificio, torre, unidad, tipoTags, cantidadTags, costo, ticket } = req.body;
  if (!nombreCliente || !nombreCliente.trim()) return bad(res, 'Falta el nombre del cliente.');
  if (!edificio || !edificio.trim()) return bad(res, 'Falta el edificio.');
  if (!ticket || !ticket.trim()) return bad(res, 'Falta el número de ticket.');
  const cantidad = Number(cantidadTags);
  if (!cantidad || cantidad <= 0) return bad(res, 'La cantidad tiene que ser mayor a 0.');
  const columna = (tipoTags || '').toLowerCase().startsWith('peat') ? 'cantidad_peatonal' : 'cantidad_vehicular';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const actual = (await client.query('select * from tags_pedidos where id=$1 for update', [req.params.id])).rows[0];
    if (!actual) { await client.query('ROLLBACK'); return bad(res, 'Pedido no encontrado.', 404); }
    if (actual.entregado) { await client.query('ROLLBACK'); return bad(res, 'Este pedido ya fue entregado, no se puede editar.'); }
    const edif = (await client.query(`select * from edificios_tags where edificio=$1 for update`, [edificio.trim()])).rows[0];
    if (!edif) { await client.query('ROLLBACK'); return bad(res, 'El edificio no está registrado en el stock de Tags.'); }
    // El stock comprometido se calcula sin contar este mismo pedido, porque se va a reemplazar por
    // la cantidad nueva a continuación.
    const comprometido = (await client.query(
      `select coalesce(sum(cantidad_tags),0)::int as total from tags_pedidos
       where entregado=false and edificio=$1 and lower(tipo_tags) like $2 and id<>$3`,
      [edificio.trim(), columna === 'cantidad_peatonal' ? 'peat%' : 'veh%', req.params.id]
    )).rows[0].total;
    const disponible = edif[columna] - comprometido;
    if (disponible < cantidad) {
      await client.query('ROLLBACK');
      return bad(res, `Stock insuficiente en ${edificio}: quedan ${disponible} tag(s) disponibles de ese tipo.`);
    }
    const r = await client.query(
      `update tags_pedidos set nombre_cliente=$1, edificio=$2, torre=$3, unidad=$4, tipo_tags=$5, cantidad_tags=$6, costo=$7, ticket=$8
       where id=$9 returning *`,
      [nombreCliente.trim(), edificio.trim(), torre || null, unidad || null, tipoTags || null, cantidad, costo || null, ticket.trim(), req.params.id]
    );
    await client.query('COMMIT');
    ok(res, r.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    bad(res, 'Error al actualizar el pedido: ' + e.message);
  } finally {
    client.release();
  }
});
app.post('/api/tags/pedidos/:id/entregar', requireStaff, async (req, res) => {
  const { tagNum } = req.body;
  if (!tagNum || !String(tagNum).trim()) return bad(res, 'Falta el número de tag entregado.');
  const r = await pool.query(
    `update tags_pedidos set entregado=true, fecha_entrega=now(), tag_num=$1 where id=$2 returning *`,
    [String(tagNum).trim(), req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Pedido no encontrado.');
  const pedido = r.rows[0];
  // Al entregar el tag, se cierra solo el ticket asociado (si el número cargado coincide con uno real):
  // se manda la respuesta de cierre al cliente y se pasa el estado a Resuelto.
  if (pedido.ticket) {
    try {
      const t = (await pool.query('select * from tickets where numero=$1', [pedido.ticket.trim()])).rows[0];
      if (t) {
        const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
        const cuerpo = 'El tag ya fue retirado por el cliente. Se cierra la incidencia. Que tenga buenos días.';
        const cc = await collectTicketCCs(t.id);
        await pool.query(
          `insert into mensajes (ticket_id, tipo, autor, cuerpo, cc) values ($1,'saliente',$2,$3,$4)`,
          [t.id, `${staff.nombre} ${staff.apellido}`, cuerpo, cc]
        );
        await enviarEmailReal({
          to: t.remitente_email, cc, subject: `[${t.numero}] ${t.asunto}`,
          text: cuerpo, html: `<div style="white-space:pre-wrap;font-family:sans-serif;">${cuerpo}</div>`, ticketId: t.id
        });
        await aplicarCambioEstado(t.id, 'Resuelto');
        await pool.query('update tickets set necesita_atencion=false, actualizado=now() where id=$1', [t.id]);
      }
    } catch (e) { console.error('No se pudo cerrar el ticket asociado al tag entregado:', e.message); }
  }
  // Recibo no fiscal del tag entregado, con numeración correlativa propia. No se genera uno nuevo
  // si el pedido ya tenía recibo (por ejemplo, si se revirtió la entrega por error y se volvió a
  // entregar): se reutiliza el mismo número.
  let recibo = (await pool.query('select * from tags_recibos where pedido_id=$1 order by creado desc limit 1', [pedido.id])).rows[0];
  if (!recibo) {
    const { correlativo, numero } = await nextTagsReciboNumero();
    const usuario = req.session && req.session.usuario;
    recibo = (await pool.query(
      `insert into tags_recibos (pedido_id, numero, correlativo, generado_por) values ($1,$2,$3,$4) returning *`,
      [pedido.id, numero, correlativo, usuario ? `${usuario.nombre} ${usuario.apellido}` : null]
    )).rows[0];
  }
  ok(res, { ...pedido, recibo });
});
// Por si se tocó "Marcar entregado" por error: vuelve el pedido a pendiente (no reabre solo el
// ticket que se haya cerrado automáticamente al entregar; eso se revisa a mano si hace falta).
app.post('/api/tags/pedidos/:id/revertir-entrega', requireStaff, async (req, res) => {
  const r = await pool.query(
    `update tags_pedidos set entregado=false, fecha_entrega=null, tag_num=null where id=$1 and entregado=true returning *`,
    [req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Este pedido no está marcado como entregado.', 404);
  ok(res, r.rows[0]);
});
app.delete('/api/tags/pedidos/:id', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('delete from tags_pedidos where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
app.get('/api/tags/lotes', requireStaff, async (req, res) => {
  const lotes = (await pool.query('select * from tags_ventas_lote order by fecha desc')).rows;
  ok(res, lotes);
});
app.post('/api/tags/lotes', requireStaff, async (req, res) => {
  const { cliente, cantidadPeatonal, cantidadVehicular, costo, notas } = req.body;
  if (!cliente || !cliente.trim()) return bad(res, 'Falta el cliente/administración.');
  const peatonal = Number(cantidadPeatonal) || 0;
  const vehicular = Number(cantidadVehicular) || 0;
  if (peatonal <= 0 && vehicular <= 0) return bad(res, 'Ingresá al menos una cantidad (peatonales o vehiculares).');
  const usuario = req.session && req.session.usuario;
  const r = await pool.query(
    `insert into tags_ventas_lote (cliente, cantidad_peatonal, cantidad_vehicular, costo, notas, creado_por)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [cliente.trim(), peatonal, vehicular, costo || null, (notas || '').trim() || null,
      usuario ? `${usuario.nombre} ${usuario.apellido}` : null]
  );
  ok(res, r.rows[0]);
});
app.delete('/api/tags/lotes/:id', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('delete from tags_ventas_lote where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* ---------------- Usuarios (staff) ---------------- */
async function requireSuperadmin(req, res, next) {
  if (!req.session || req.session.type !== 'staff') return res.status(401).json({ error: 'No autenticado' });
  const u = (await pool.query('select es_superadmin from usuarios where id=$1', [req.session.userId])).rows[0];
  if (!u || !u.es_superadmin) return bad(res, 'Solo un Superadmin puede hacer esto.', 403);
  next();
}
/* ---------------- Reportes de productividad (solo Superadmin) ---------------- */
// Arma el reporte de rendimiento del equipo para un rango de fechas: números generales del sistema,
// el detalle de cada usuario (para poder sacar el reporte individual de cualquiera, incluido uno mismo),
// y una serie de los últimos 6 meses para el gráfico de evolución.
app.get('/api/reportes', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    const hasta = req.query.hasta ? new Date(req.query.hasta + 'T23:59:59') : new Date();
    const desde = req.query.desde ? new Date(req.query.desde + 'T00:00:00') : new Date(hasta.getFullYear(), hasta.getMonth(), 1);

    const recibidos = (await pool.query('select count(*) from tickets where creado between $1 and $2', [desde, hasta])).rows[0].count;
    const resueltos = (await pool.query(
      `select count(*) from tickets where estado in ('Resuelto','Cerrado') and actualizado between $1 and $2`, [desde, hasta]
    )).rows[0].count;
    const sinAsignar = (await pool.query(
      `select count(*) from tickets where asignado_a is null and estado not in ('Resuelto','Cerrado')`
    )).rows[0].count;
    const abiertosActuales = (await pool.query(
      `select count(*) from tickets where estado not in ('Resuelto','Cerrado')`
    )).rows[0].count;
    const primeraRespuestaGeneral = (await pool.query(
      `select avg(extract(epoch from (primera.fecha - t.creado))/3600) as horas
       from tickets t
       join lateral (select fecha from mensajes m where m.ticket_id=t.id and m.tipo='saliente' order by m.fecha asc limit 1) primera on true
       where t.creado between $1 and $2`, [desde, hasta]
    )).rows[0].horas;
    const resolucionGeneral = (await pool.query(
      `select avg(extract(epoch from (actualizado - creado))/3600) as horas
       from tickets where estado in ('Resuelto','Cerrado') and actualizado between $1 and $2`, [desde, hasta]
    )).rows[0].horas;

    const usuarios = (await pool.query('select id, nombre, apellido, cargo from usuarios order by nombre')).rows;
    const porUsuario = [];
    for (const u of usuarios) {
      const nombreCompleto = `${u.nombre} ${u.apellido}`;
      const tk = (await pool.query(
        `select
           count(*) filter (where creado between $2 and $3) as asignados,
           count(*) filter (where estado in ('Resuelto','Cerrado') and actualizado between $2 and $3) as resueltos
         from tickets where asignado_a = $1`, [u.id, desde, hasta]
      )).rows[0];
      const mensajesEnviados = (await pool.query(
        `select count(*) from mensajes where tipo='saliente' and autor=$1 and fecha between $2 and $3`,
        [nombreCompleto, desde, hasta]
      )).rows[0].count;
      const primeraResp = (await pool.query(
        `select avg(extract(epoch from (primera.fecha - t.creado))/3600) as horas
         from tickets t
         join lateral (select fecha from mensajes m where m.ticket_id=t.id and m.tipo='saliente' order by m.fecha asc limit 1) primera on true
         where t.asignado_a=$1 and t.creado between $2 and $3`, [u.id, desde, hasta]
      )).rows[0].horas;
      const resolucion = (await pool.query(
        `select avg(extract(epoch from (t.actualizado - t.creado))/3600) as horas
         from tickets t where t.asignado_a=$1 and t.estado in ('Resuelto','Cerrado') and t.actualizado between $2 and $3`,
        [u.id, desde, hasta]
      )).rows[0].horas;
      porUsuario.push({
        id: u.id, nombre: u.nombre, apellido: u.apellido, cargo: u.cargo || '',
        ticketsAsignados: Number(tk.asignados) || 0,
        ticketsResueltos: Number(tk.resueltos) || 0,
        mensajesEnviados: Number(mensajesEnviados) || 0,
        promedioPrimeraRespuestaHoras: primeraResp ? Number(primeraResp) : null,
        promedioResolucionHoras: resolucion ? Number(resolucion) : null
      });
    }

    const porCategoria = (await pool.query(
      `select coalesce(categoria, 'Sin categoría') as categoria, count(*) as cantidad
       from tickets where creado between $1 and $2
       group by 1 order by 2 desc`, [desde, hasta]
    )).rows.map(r => ({ categoria: r.categoria, cantidad: Number(r.cantidad) }));
    // "Tickets por edificio" ahora se arma a partir del Cliente-Edificio asignado a cada ticket (no
    // del viejo campo de texto libre, que pasó a ser descriptivo/apartamento).
    const porEdificio = (await pool.query(
      `select c.nombre as edificio, count(*) as cantidad
       from tickets t join clientes c on c.id = t.cliente_id and c.rol_cliente = 'Edificio'
       where t.creado between $1 and $2
       group by 1 order by 2 desc limit 12`, [desde, hasta]
    )).rows.map(r => ({ edificio: r.edificio, cantidad: Number(r.cantidad) }));

    const evolucion = (await pool.query(
      `select to_char(date_trunc('month', creado), 'YYYY-MM') as mes,
         count(*) as recibidos,
         count(*) filter (where estado in ('Resuelto','Cerrado')) as resueltos
       from tickets
       where creado >= date_trunc('month', now()) - interval '5 months'
       group by 1 order by 1`
    )).rows.map(r => ({ mes: r.mes, recibidos: Number(r.recibidos), resueltos: Number(r.resueltos) }));

    // Encuesta de satisfacción: se cuentan las encuestas mandadas en el período (por encuesta_ultima_fecha)
    // y, de esas, cuántas ya tienen respuesta (satisfaccion 'si'/'no') y cuántas siguen sin contestar.
    const encuestasEnviadas = (await pool.query(
      `select count(*) from tickets where encuesta_ultima_fecha between $1 and $2`, [desde, hasta]
    )).rows[0].count;
    const encuestasConformes = (await pool.query(
      `select count(*) from tickets where encuesta_ultima_fecha between $1 and $2 and satisfaccion='si'`, [desde, hasta]
    )).rows[0].count;
    const encuestasNoConformes = (await pool.query(
      `select id, numero, asunto, remitente_nombre from tickets
       where encuesta_ultima_fecha between $1 and $2 and satisfaccion='no'
       order by satisfaccion_fecha desc`, [desde, hasta]
    )).rows;
    const satisfaccion = {
      enviadas: Number(encuestasEnviadas),
      conformes: Number(encuestasConformes),
      noConformes: encuestasNoConformes.length,
      sinResponder: Number(encuestasEnviadas) - Number(encuestasConformes) - encuestasNoConformes.length,
      ticketsNoConformes: encuestasNoConformes
    };

    ok(res, {
      rango: { desde: desde.toISOString().slice(0, 10), hasta: hasta.toISOString().slice(0, 10) },
      general: {
        recibidos: Number(recibidos), resueltos: Number(resueltos),
        sinAsignar: Number(sinAsignar), abiertosActuales: Number(abiertosActuales),
        promedioPrimeraRespuestaHoras: primeraRespuestaGeneral ? Number(primeraRespuestaGeneral) : null,
        promedioResolucionHoras: resolucionGeneral ? Number(resolucionGeneral) : null
      },
      porUsuario,
      evolucion,
      porCategoria,
      porEdificio,
      satisfaccion
    });
  } catch (e) { bad(res, 'No se pudo armar el reporte: ' + e.message); }
});
app.get('/api/usuarios', requireStaff, async (req, res) => {
  const usuarios = (await pool.query('select id,nombre,apellido,telefono,email,cargo,es_superadmin,foto_path,acceso_obras,(telegram_chat_id is not null) as tiene_telegram from usuarios order by nombre')).rows;
  // Quién tiene acceso a Obras solo lo ve el administrador de Obras (es quien lo reparte).
  if (!(await esAdminObras(req.session.userId))) usuarios.forEach(u => { delete u.acceso_obras; });
  ok(res, usuarios);
});
// Solo un Superadmin puede dar de alta usuarios directamente (sin pasar por el registro)
app.post('/api/usuarios', requireStaff, requireSuperadmin, async (req, res) => {
  const { nombre, apellido, telefono, email, cargo, password, esSuperadmin, accesoObras } = req.body;
  if (!nombre || !apellido || !email || !password || !cargo) return bad(res, 'Completá todos los campos obligatorios.');
  if (accesoObras && !(await esAdminObras(req.session.userId))) return bad(res, 'Solo el administrador de Obras puede dar acceso a Obras.', 403);
  if (password.length < 6) return bad(res, 'La contraseña debe tener al menos 6 caracteres.');
  const existe = (await pool.query('select id from usuarios where lower(email)=$1', [email.toLowerCase()])).rows[0];
  if (existe) return bad(res, 'Ya existe una cuenta registrada con ese correo.');
  const hash = bcrypt.hashSync(password, 10);
  const r = await pool.query(
    `insert into usuarios (nombre, apellido, telefono, email, password_hash, cargo, es_superadmin)
     values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [nombre, apellido, telefono || '', email.toLowerCase(), hash, cargo, !!esSuperadmin]
  );
  if (accesoObras) await pool.query('update usuarios set acceso_obras=true where id=$1', [r.rows[0].id]);
  ok(res, { id: r.rows[0].id });
});
app.put('/api/usuarios/me', requireStaff, async (req, res) => {
  const { nombre, apellido, telefono, cargo, password } = req.body;
  if (password) {
    if (password.length < 6) return bad(res, 'La contraseña debe tener al menos 6 caracteres.');
    const hash = bcrypt.hashSync(password, 10);
    await pool.query('update usuarios set nombre=$1,apellido=$2,telefono=$3,cargo=$4,password_hash=$5 where id=$6',
      [nombre, apellido, telefono || '', cargo, hash, req.session.userId]);
  } else {
    await pool.query('update usuarios set nombre=$1,apellido=$2,telefono=$3,cargo=$4 where id=$5',
      [nombre, apellido, telefono || '', cargo, req.session.userId]);
  }
  ok(res, { ok: true });
});
// Solo un Superadmin puede editar los datos de otro usuario del sistema
app.put('/api/usuarios/:id', requireStaff, requireSuperadmin, async (req, res) => {
  const { nombre, apellido, telefono, cargo, esSuperadmin, password, accesoObras } = req.body;
  // Acceso a Obras: solo lo puede cambiar el administrador de Obras (si otro superadmin intenta tocarlo, 403).
  if (accesoObras !== undefined) {
    const actual = (await pool.query('select acceso_obras from usuarios where id=$1', [req.params.id])).rows[0];
    if (!actual) return bad(res, 'Usuario no encontrado.', 404);
    if (!!accesoObras !== !!actual.acceso_obras) {
      if (!(await esAdminObras(req.session.userId))) return bad(res, 'Solo el administrador de Obras puede cambiar el acceso a Obras.', 403);
      await pool.query('update usuarios set acceso_obras=$1 where id=$2', [!!accesoObras, req.params.id]);
    }
  }
  if (password) {
    if (password.length < 6) return bad(res, 'La contraseña debe tener al menos 6 caracteres.');
    const hash = bcrypt.hashSync(password, 10);
    await pool.query(
      'update usuarios set nombre=$1,apellido=$2,telefono=$3,cargo=$4,es_superadmin=$5,password_hash=$6 where id=$7',
      [nombre, apellido, telefono || '', cargo, !!esSuperadmin, hash, req.params.id]
    );
  } else {
    await pool.query(
      'update usuarios set nombre=$1,apellido=$2,telefono=$3,cargo=$4,es_superadmin=$5 where id=$6',
      [nombre, apellido, telefono || '', cargo, !!esSuperadmin, req.params.id]
    );
  }
  ok(res, { ok: true });
});
// Solo un Superadmin puede eliminar usuarios, y nunca a sí mismo (evita quedarse sin acceso)
app.delete('/api/usuarios/:id', requireStaff, requireSuperadmin, async (req, res) => {
  if (req.params.id === req.session.userId) return bad(res, 'No podés eliminar tu propia cuenta.');
  await pool.query('update tickets set asignado_a=null where asignado_a=$1', [req.params.id]);
  await pool.query('delete from usuarios where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
app.put('/api/usuarios/me/firma', requireStaff, async (req, res) => {
  await pool.query('update usuarios set firma_html=$1 where id=$2', [req.body.html || '', req.session.userId]);
  ok(res, { ok: true });
});
// Foto de perfil: recibe la imagen en base64 (dataUrl), la guarda en el mismo storage que los
// adjuntos de tickets, y deja el path guardado en el usuario.
app.put('/api/usuarios/me/foto', requireStaff, async (req, res) => {
  const dataUrl = req.body.dataUrl || '';
  const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return bad(res, 'Imagen inválida.');
  const [, mime, base64] = m;
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length > 5 * 1024 * 1024) return bad(res, 'La imagen no puede pesar más de 5 MB.');
  const ext = mime.split('/')[1].replace('jpeg', 'jpg');
  const path = `avatars/${req.session.userId}-${Date.now()}.${ext}`;
  try {
    await subirArchivoStorage(path, buffer, mime);
  } catch (e) {
    return bad(res, 'No se pudo guardar la imagen: ' + e.message);
  }
  const anterior = (await pool.query('select foto_path from usuarios where id=$1', [req.session.userId])).rows[0];
  await pool.query('update usuarios set foto_path=$1 where id=$2', [path, req.session.userId]);
  if (anterior && anterior.foto_path) await eliminarArchivosStorage([anterior.foto_path]).catch(() => {});
  ok(res, { fotoPath: path });
});
app.delete('/api/usuarios/me/foto', requireStaff, async (req, res) => {
  const anterior = (await pool.query('select foto_path from usuarios where id=$1', [req.session.userId])).rows[0];
  await pool.query('update usuarios set foto_path=null where id=$1', [req.session.userId]);
  if (anterior && anterior.foto_path) await eliminarArchivosStorage([anterior.foto_path]).catch(() => {});
  ok(res, { ok: true });
});
app.get('/api/usuarios/:id/foto', async (req, res) => {
  if (!req.session || !req.session.type) return res.status(401).json({ error: 'No autenticado' });
  const u = (await pool.query('select foto_path from usuarios where id=$1', [req.params.id])).rows[0];
  if (!u || !u.foto_path) return res.status(404).json({ error: 'No encontrada' });
  try {
    const upstream = await descargarArchivoStorage(u.foto_path);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=300');
    res.send(buf);
  } catch (e) {
    res.status(404).json({ error: 'No se pudo obtener la imagen' });
  }
});
app.post('/api/usuarios/me/telegram/generar-codigo', requireStaff, async (req, res) => {
  const codigo = Math.random().toString(36).slice(2, 8).toUpperCase();
  await pool.query('update usuarios set telegram_link_code=$1 where id=$2', [codigo, req.session.userId]);
  ok(res, { codigo });
});
app.post('/api/usuarios/me/telegram/desvincular', requireStaff, async (req, res) => {
  await pool.query('update usuarios set telegram_chat_id=null, telegram_link_code=null where id=$1', [req.session.userId]);
  ok(res, { ok: true });
});
/* ---------------- Respuestas predefinidas ---------------- */
app.get('/api/respuestas', requireStaff, async (req, res) => {
  ok(res, (await pool.query('select * from respuestas_predefinidas order by titulo')).rows);
});
app.post('/api/respuestas', requireStaff, requireSuperadmin, async (req, res) => {
  const { titulo, cuerpo } = req.body;
  if (!titulo || !cuerpo) return bad(res, 'Faltan datos');
  const r = await pool.query('insert into respuestas_predefinidas (titulo, cuerpo) values ($1,$2) returning id', [titulo, cuerpo]);
  ok(res, { id: r.rows[0].id });
});
app.put('/api/respuestas/:id', requireStaff, requireSuperadmin, async (req, res) => {
  const { titulo, cuerpo } = req.body;
  await pool.query('update respuestas_predefinidas set titulo=$1, cuerpo=$2 where id=$3', [titulo, cuerpo, req.params.id]);
  ok(res, { ok: true });
});
app.delete('/api/respuestas/:id', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('delete from respuestas_predefinidas where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* ---------------- Automatizaciones ---------------- */
app.get('/api/automatizaciones', requireStaff, async (req, res) => {
  // orden asc primero: es la prioridad entre automatizaciones cuando dos podrían coincidir con el
  // mismo texto (antes no había ningún criterio y ganaba la que la base devolviera primero, sin más).
  const autos = (await pool.query('select * from automatizaciones order by orden asc nulls last, nombre asc')).rows;
  for (const a of autos) {
    a.pasos = (await pool.query('select * from automatizacion_pasos where automatizacion_id=$1 order by orden asc', [a.id])).rows;
    // Tickets que quedaron "a mitad de cadena" esperando el próximo paso de esta automatización — se
    // usa para avisar antes de borrarla, ya que si se elimina esos tickets se quedan sin seguir la cadena.
    a.en_curso = (await pool.query('select count(*)::int as c from tickets where automatizacion_activa_id=$1', [a.id])).rows[0].c;
  }
  ok(res, autos);
});
app.post('/api/automatizaciones', requireStaff, requireSuperadmin, async (req, res) => {
  const { nombre, activo, pasos } = req.body;
  if (!nombre || !pasos || !pasos.length) return bad(res, 'Faltan datos');
  const siguienteOrden = (await pool.query('select coalesce(max(orden),0)+1 as v from automatizaciones')).rows[0].v;
  const r = await pool.query('insert into automatizaciones (nombre, activo, orden) values ($1,$2,$3) returning id', [nombre, !!activo, siguienteOrden]);
  const autoId = r.rows[0].id;
  for (let i = 0; i < pasos.length; i++) {
    const p = pasos[i];
    await pool.query(
      `insert into automatizacion_pasos (automatizacion_id, orden, match_any, palabras, respuesta_id, accion_estado, solo_nuevo_ticket, asignado_a)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [autoId, i, !!p.matchAny, p.matchAny ? [] : p.palabras, p.respuestaId, p.accionEstado || 'Sin cambio', !!p.soloNuevoTicket, p.asignadoA || null]
    );
  }
  ok(res, { id: autoId });
});
app.put('/api/automatizaciones/:id', requireStaff, requireSuperadmin, async (req, res) => {
  const { nombre, activo, pasos } = req.body;
  await pool.query('update automatizaciones set nombre=$1, activo=$2 where id=$3', [nombre, !!activo, req.params.id]);
  await pool.query('delete from automatizacion_pasos where automatizacion_id=$1', [req.params.id]);
  for (let i = 0; i < pasos.length; i++) {
    const p = pasos[i];
    await pool.query(
      `insert into automatizacion_pasos (automatizacion_id, orden, match_any, palabras, respuesta_id, accion_estado, solo_nuevo_ticket, asignado_a)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.params.id, i, !!p.matchAny, p.matchAny ? [] : p.palabras, p.respuestaId, p.accionEstado || 'Sin cambio', !!p.soloNuevoTicket, p.asignadoA || null]
    );
  }
  ok(res, { ok: true });
});
app.post('/api/automatizaciones/:id/toggle', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('update automatizaciones set activo = not activo where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Sube o baja una automatización un lugar en la prioridad: intercambia su "orden" con el de la
// vecina inmediata (según la dirección pedida) entre las que ya tienen orden asignado.
app.post('/api/automatizaciones/:id/mover', requireStaff, requireSuperadmin, async (req, res) => {
  const direccion = req.body.direccion === 'arriba' ? 'arriba' : 'abajo';
  const todas = (await pool.query('select id, orden from automatizaciones order by orden asc nulls last, nombre asc')).rows;
  const idx = todas.findIndex(a => String(a.id) === String(req.params.id));
  if (idx === -1) return bad(res, 'Automatización no encontrada.', 404);
  const vecinoIdx = direccion === 'arriba' ? idx - 1 : idx + 1;
  if (vecinoIdx < 0 || vecinoIdx >= todas.length) return ok(res, { ok: true }); // ya está en la punta, no hay nada que mover
  const actual = todas[idx], vecino = todas[vecinoIdx];
  const ordenActual = actual.orden != null ? actual.orden : idx;
  const ordenVecino = vecino.orden != null ? vecino.orden : vecinoIdx;
  await pool.query('update automatizaciones set orden=$1 where id=$2', [ordenVecino, actual.id]);
  await pool.query('update automatizaciones set orden=$1 where id=$2', [ordenActual, vecino.id]);
  ok(res, { ok: true });
});
app.delete('/api/automatizaciones/:id', requireStaff, requireSuperadmin, async (req, res) => {
  await pool.query('delete from automatizaciones where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Últimos tickets donde se disparó esta automatización (se identifica por el autor del mensaje
// automático, "Automatización · <nombre> (paso N/M)" — mismo criterio que usa el motor para no
// repetir el disparo en un ticket donde ya se activó).
app.get('/api/automatizaciones/:id/historial', requireStaff, async (req, res) => {
  const auto = (await pool.query('select nombre from automatizaciones where id=$1', [req.params.id])).rows[0];
  if (!auto) return bad(res, 'Automatización no encontrada.', 404);
  const filas = (await pool.query(
    `select t.id as ticket_id, t.numero, t.asunto, m.autor, m.fecha
     from mensajes m join tickets t on t.id = m.ticket_id
     where m.automatico = true and m.autor like $1
     order by m.fecha desc limit 25`,
    [`Automatización · ${auto.nombre} (%`]
  )).rows;
  ok(res, filas);
});
/* ---------------- Configuración ---------------- */
app.get('/api/configuracion', requireStaff, async (req, res) => {
  const c = await getConfig();
  ok(res, {
    casillaEmail: c.casilla_email, casillaNombre: c.casilla_nombre, correoActivo: c.correo_activo,
    imapHost: c.imap_host, imapPort: c.imap_port, imapUsuario: c.imap_usuario, tieneImapPassword: !!c.imap_pass_enc,
    smtpHost: c.smtp_host, smtpPort: c.smtp_port, smtpUsuario: c.smtp_usuario, tieneSmtpPassword: !!c.smtp_pass_enc,
    avisoFindeActivo: c.aviso_finde_activo !== false, avisoFindeMensaje: c.aviso_finde_mensaje,
    avisoFueraHorarioActivo: c.aviso_fuera_horario_activo !== false, avisoFueraHorarioMensaje: c.aviso_fuera_horario_mensaje,
    avisoFueraHorarioInicio: c.aviso_fuera_horario_inicio || '09:00', avisoFueraHorarioFin: c.aviso_fuera_horario_fin || '18:00',
    avisoVacacionesActivo: !!c.aviso_vacaciones_activo, avisoVacacionesMensaje: c.aviso_vacaciones_mensaje || '',
    avisoVacacionesDesde: fechaAviso(c.aviso_vacaciones_desde), avisoVacacionesRegreso: fechaAviso(c.aviso_vacaciones_regreso),
    avisoVacacionesVigente: vacacionesVigentes(c),
    telegramActivo: !!c.telegram_activo, telegramChatId: c.telegram_chat_id || '',
    telegramConfiguradoServidor: !!process.env.TELEGRAM_BOT_TOKEN,
    seguimientoActivo: c.seguimiento_activo !== false,
    seguimientoDiasRecordatorio: c.seguimiento_dias_recordatorio || 2,
    seguimientoRepetirDias: c.seguimiento_repetir_dias || 2,
    seguimientoDiasEscalar: c.seguimiento_dias_escalar || 0,
    respaldoActivo: !!c.respaldo_activo, respaldoCorreoDestino: c.respaldo_correo_destino || '',
    respaldoFrecuenciaDias: c.respaldo_frecuencia_dias || 7, respaldoUltimo: c.respaldo_ultimo,
    recordatorioSinAsignarActivo: c.recordatorio_sin_asignar_activo !== false,
    recordatorioSinAsignarHora: c.recordatorio_sin_asignar_hora || '18:00',
    correoMantenimientoActivo: !!c.correo_mantenimiento_activo, casillaNombreMant: c.casilla_nombre_mant || '',
    smtpHostMant: c.smtp_host_mant || '', smtpPortMant: c.smtp_port_mant || 465, smtpUsuarioMant: c.smtp_usuario_mant || '',
    tieneSmtpPasswordMant: !!c.smtp_pass_enc_mant
  });
});
app.put('/api/configuracion', requireStaff, requireSuperadmin, async (req, res) => {
  const b = req.body;
  const c = await getConfig();
  await pool.query(
    `update configuracion set casilla_email=$1, casilla_nombre=$2, correo_activo=$3,
       imap_host=$4, imap_port=$5, imap_usuario=$6,
       imap_pass_enc = case when $7 <> '' then $8 else imap_pass_enc end,
       smtp_host=$9, smtp_port=$10, smtp_usuario=$11,
       smtp_pass_enc = case when $12 <> '' then $13 else smtp_pass_enc end,
       aviso_finde_activo=$14, aviso_finde_mensaje=$15,
       aviso_fuera_horario_activo=$16, aviso_fuera_horario_mensaje=$17,
       aviso_fuera_horario_inicio=$18, aviso_fuera_horario_fin=$19,
       telegram_activo=$20, telegram_chat_id=$21,
       seguimiento_activo=$22, seguimiento_dias_recordatorio=$23, seguimiento_repetir_dias=$24, seguimiento_dias_escalar=$25,
       respaldo_activo=$26, respaldo_correo_destino=$27, respaldo_frecuencia_dias=$28,
       recordatorio_sin_asignar_activo=$29, recordatorio_sin_asignar_hora=$30,
       correo_mantenimiento_activo=$31, casilla_nombre_mant=$32,
       smtp_host_mant=$33, smtp_port_mant=$34, smtp_usuario_mant=$35,
       smtp_pass_enc_mant = case when $36 <> '' then $37 else smtp_pass_enc_mant end
     where id=1`,
    [
      b.casillaEmail || '', b.casillaNombre || '', !!b.correoActivo,
      b.imapHost || '', b.imapPort || 993, b.imapUsuario || '',
      b.imapPassword || '', encrypt(b.imapPassword || ''),
      b.smtpHost || '', b.smtpPort || 465, b.smtpUsuario || '',
      b.smtpPassword || '', encrypt(b.smtpPassword || ''),
      !!b.avisoFindeActivo, b.avisoFindeMensaje || '',
      !!b.avisoFueraHorarioActivo, b.avisoFueraHorarioMensaje || '',
      b.avisoFueraHorarioInicio || '09:00', b.avisoFueraHorarioFin || '18:00',
      !!b.telegramActivo, b.telegramChatId || '',
      !!b.seguimientoActivo, b.seguimientoDiasRecordatorio || 2, b.seguimientoRepetirDias || 2, b.seguimientoDiasEscalar || 0,
      !!b.respaldoActivo, b.respaldoCorreoDestino || '', b.respaldoFrecuenciaDias || 7,
      !!b.recordatorioSinAsignarActivo, b.recordatorioSinAsignarHora || '18:00',
      !!b.correoMantenimientoActivo, b.casillaNombreMant || '',
      b.smtpHostMant || '', b.smtpPortMant || 465, b.smtpUsuarioMant || '',
      b.smtpPasswordMant || '', encrypt(b.smtpPasswordMant || '')
    ]
  );
  if (b.avisoVacacionesActivo !== undefined) {
    const fd = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
    const desde = fd(b.avisoVacacionesDesde), regreso = fd(b.avisoVacacionesRegreso);
    if (b.avisoVacacionesActivo && !regreso) return bad(res, 'Para activar el aviso de vacaciones indicá la fecha de regreso.');
    if (b.avisoVacacionesActivo && desde && regreso <= desde) return bad(res, 'La fecha de regreso tiene que ser posterior a la fecha de inicio.');
    await pool.query('update configuracion set aviso_vacaciones_activo=$1, aviso_vacaciones_desde=$2::text, aviso_vacaciones_regreso=$3::text, aviso_vacaciones_mensaje=$4 where id=1',
      [!!b.avisoVacacionesActivo, desde, regreso, String(b.avisoVacacionesMensaje || '').slice(0, 2000)]);
  }
  ok(res, { ok: true });
});
// Prueba las credenciales guardadas sin activar el polling — para verificar antes de confiar en la conexión
app.post('/api/configuracion/probar-telegram', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    const c = await getConfig();
    await enviarTelegramForzado(c.telegram_chat_id, '✅ Prueba de conexión desde el sistema de tickets de Borcam. Si ves este mensaje, quedó todo bien configurado.');
    ok(res, { ok: true });
  } catch (e) { bad(res, e.message); }
});
app.post('/api/configuracion/probar-seguimiento', requireStaff, requireSuperadmin, async (req, res) => {
  try {
    await revisarSeguimientoTickets();
    ok(res, { ok: true });
  } catch (e) { bad(res, e.message); }
});
app.post('/api/configuracion/probar', requireStaff, requireSuperadmin, async (req, res) => {
  const c = await getConfig();
  const resultado = { imap: { ok: false, error: null }, smtp: { ok: false, error: null } };
  try {
    if (!c.imap_host || !c.imap_usuario || !c.imap_pass_enc) throw new Error('Faltan datos de IMAP.');
    const client = new ImapFlow({
      host: c.imap_host, port: c.imap_port || 993, secure: true,
      auth: { user: c.imap_usuario, pass: decrypt(c.imap_pass_enc) }, logger: false
    });
    await client.connect();
    await client.logout();
    resultado.imap.ok = true;
  } catch (e) { resultado.imap.error = e.message; }
  try {
    const transport = construirTransporteSmtp(c);
    if (!transport) throw new Error('Faltan datos de SMTP (servidor, usuario o contraseña).');
    await transport.verify();
    resultado.smtp.ok = true;
  } catch (e) { resultado.smtp.error = e.message; }
  ok(res, resultado);
});
app.post('/api/configuracion/probar-mantenimiento', requireStaff, requireSuperadmin, async (req, res) => {
  const c = await getConfig();
  try {
    const transport = construirTransporteSmtpMantenimiento(c);
    if (!transport) throw new Error('Faltan datos de esta casilla (servidor, usuario o contraseña).');
    await transport.verify();
    ok(res, { ok: true });
  } catch (e) { bad(res, e.message); }
});
/* ---------------- Agenda de instalaciones (calendario público) ---------------- */
const DIA_MAP = { Sun: 'domingo', Mon: 'lunes', Tue: 'martes', Wed: 'miercoles', Thu: 'jueves', Fri: 'viernes', Sat: 'sabado' };
function diaKeyMontevideo(date) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Montevideo', weekday: 'short' }).format(date);
  return DIA_MAP[wd];
}
function fechaMontevideoStr(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function generarSlotsDia(dateStr, horario, duracionMinutos) {
  const slots = [];
  if (!horario || !horario.activo || !horario.inicio || !horario.fin) return slots;
  const [hIni, mIni] = horario.inicio.split(':').map(Number);
  const [hFin, mFin] = horario.fin.split(':').map(Number);
  let cursor = hIni * 60 + mIni;
  const finMin = hFin * 60 + mFin;
  while (cursor + duracionMinutos <= finMin) {
    const hh = String(Math.floor(cursor / 60)).padStart(2, '0');
    const mm = String(cursor % 60).padStart(2, '0');
    slots.push(`${dateStr}T${hh}:${mm}:00-03:00`);
    cursor += duracionMinutos;
  }
  return slots;
}
// 1º, 2º, 3º... "viernes" (u otro día) que cae dentro del mes, para repartir la rotación
function ocurrenciaEnMes(date) {
  const dia = Number(fechaMontevideoStr(date).split('-')[2]);
  return Math.ceil(dia / 7);
}
app.get('/api/agenda/info', async (req, res) => {
  const c = await getConfig();
  const cfg = c.calendario_config || {};
  const edificios = c.calendario_edificios || [];
  if (!cfg.activo) return ok(res, { activo: false });
  const edificioSolicitado = (req.query.edificio || '').trim();
  const duracion = cfg.duracionMinutos || 60;
  if (!edificioSolicitado) return ok(res, { activo: true, duracionMinutos: duracion, edificios, slots: [] });
  const diasVisibles = cfg.diasVisibles || 21;
  const minNotice = cfg.minNoticeDays ?? 1;
  const filasCitas = (await pool.query(`select fecha_hora, edificio from citas where estado='confirmada' and fecha_hora >= now()`)).rows;
  const edificioPorFecha = {};
  filasCitas.forEach(r => { edificioPorFecha[fechaMontevideoStr(new Date(r.fecha_hora))] = r.edificio; });
  const candidatos = [];
  const hoy = new Date();
  // "diasVisibles" (por defecto 21) alcanza para edificios que rotan cada semana, pero algunos
  // edificios solo tienen asignada, por ejemplo, la 4ta repetición del mes de un día — eso puede
  // caer más allá de esos 21 días y antes se perdía sin avisar ("no quedan horarios" aunque sí
  // hubiera, más adelante). Ahora, si no encontramos nada dentro de la ventana normal, seguimos
  // buscando hasta 120 días para no dejar a ningún edificio sin ninguna fecha disponible.
  const MAX_DIAS_BUSQUEDA = 120;
  for (let i = 0; i < MAX_DIAS_BUSQUEDA; i++) {
    if (i >= diasVisibles && candidatos.length > 0) break;
    if (i < minNotice) continue;
    const d = new Date(hoy.getTime() + i * 24 * 60 * 60 * 1000);
    const dateStr = fechaMontevideoStr(d);
    const horario = (cfg.diasHorarios || {})[diaKeyMontevideo(d)];
    if (!horario || !horario.activo) continue;
    // Regla 1: asignación explícita por repetición del mes (1er/2do/3er/4to/5to de ese día)
    const asignacion = horario.asignacionOcurrencias || {};
    const asignado = asignacion[String(ocurrenciaEnMes(d))];
    if (asignado && asignado !== edificioSolicitado) continue;
    // Regla 2: si esa fecha puntual ya la tomó otro edificio, queda bloqueada para el resto
    const ocupante = edificioPorFecha[dateStr];
    if (ocupante && ocupante !== edificioSolicitado) continue;
    candidatos.push(...generarSlotsDia(dateStr, horario, duracion));
  }
  const ocupadas = new Set(filasCitas.map(r => new Date(r.fecha_hora).toISOString()));
  const libres = candidatos.filter(s => !ocupadas.has(new Date(s).toISOString())).slice(0, 60);
  ok(res, { activo: true, duracionMinutos: duracion, edificios, slots: libres });
});
app.post('/api/agenda/reservar', async (req, res) => {
  const { fechaHora, nombreCliente, correoCliente, telefono, tieneInternet, edificio, numeroUnidad, cajaDomotica } = req.body;
  if (!fechaHora || !nombreCliente || !correoCliente || !telefono || !edificio || !numeroUnidad || tieneInternet === undefined || cajaDomotica === undefined) {
    return bad(res, 'Completá todos los campos.');
  }
  const c = await getConfig();
  const cfg = c.calendario_config || {};
  if (!cfg.activo) return bad(res, 'La agenda no está activa en este momento.');
  const yaOcupado = await pool.query(`select 1 from citas where estado='confirmada' and fecha_hora=$1`, [fechaHora]);
  if (yaOcupado.rows.length) return bad(res, 'Ese horario ya no está disponible, elegí otro.', 409);
  const dateStr = fechaMontevideoStr(new Date(fechaHora));
  const otroEdificio = await pool.query(
    `select 1 from citas where estado='confirmada' and (fecha_hora at time zone 'America/Montevideo')::date = $1::date and edificio <> $2 limit 1`,
    [dateStr, edificio]
  );
  if (otroEdificio.rows.length) return bad(res, 'Esa fecha ya quedó asignada a otro edificio, elegí otra.', 409);
  const token = crypto.randomUUID();
  const duracion = cfg.duracionMinutos || 60;
  const r = await pool.query(
    `insert into citas (nombre_cliente, correo_cliente, telefono, tiene_internet, edificio, numero_unidad, fecha_hora, duracion_minutos, token_cancelacion, caja_domotica)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [nombreCliente, correoCliente, telefono, !!tieneInternet, edificio, numeroUnidad, fechaHora, duracion, token, !!cajaDomotica]
  );
  const citaId = r.rows[0].id;
  if (cfg.googleCalendarId) {
    try {
      const inicio = new Date(fechaHora);
      const fin = new Date(inicio.getTime() + duracion * 60000);
      const evento = await crearEventoGoogle(cfg.googleCalendarId, {
        summary: `Instalación domótica — ${edificio} UD ${numeroUnidad}`,
        description: `Cliente: ${nombreCliente}\nTeléfono: ${telefono}\nCorreo: ${correoCliente}\nTiene internet: ${tieneInternet ? 'Sí' : 'No'}\nCaja de domótica entregada: ${cajaDomotica ? 'Sí' : 'No'}\nEdificio: ${edificio}\nUnidad: ${numeroUnidad}`,
        start: { dateTime: inicio.toISOString(), timeZone: 'America/Montevideo' },
        end: { dateTime: fin.toISOString(), timeZone: 'America/Montevideo' }
      });
      await pool.query('update citas set google_event_id=$1 where id=$2', [evento.id, citaId]);
    } catch (e) { console.error('Error creando evento de Google Calendar:', e.message); }
  }
  try {
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const linkCancelar = `${baseUrl}/cancelar-cita/${token}`;
    const fechaFmt = new Date(fechaHora).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
    const html = `<div style="font-family:sans-serif;max-width:480px;">
      <h2 style="color:#0F2A4D;">Turno confirmado</h2>
      <p>Hola ${nombreCliente}, tu turno para la instalación de domótica quedó agendado:</p>
      <p><strong>${fechaFmt}</strong><br>Edificio: ${edificio} · Unidad: ${numeroUnidad}</p>
      <p>Si necesitás cancelarlo, hacé click abajo:</p>
      <p><a href="${linkCancelar}" style="background:#1E56C7;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block;">Cancelar turno</a></p>
    </div>`;
    await enviarEmailReal({
      to: correoCliente, subject: 'Confirmación de turno — Instalación de domótica',
      text: `Tu turno quedó agendado para ${fechaFmt}. Edificio: ${edificio}, Unidad: ${numeroUnidad}. Para cancelar: ${linkCancelar}`,
      html
    });
  } catch (e) { console.error('Error enviando confirmación de turno:', e.message); }
  ok(res, { ok: true });
});
app.post('/api/agenda/cancelar/:token', async (req, res) => {
  const cita = (await pool.query('select * from citas where token_cancelacion=$1', [req.params.token])).rows[0];
  if (!cita) return bad(res, 'Turno no encontrado.', 404);
  if (cita.estado === 'cancelada') return ok(res, { ok: true, yaCancelada: true });
  await pool.query('update citas set estado=$1 where id=$2', ['cancelada', cita.id]);
  const c = await getConfig();
  const cfg = c.calendario_config || {};
  if (cfg.googleCalendarId && cita.google_event_id) await eliminarEventoGoogle(cfg.googleCalendarId, cita.google_event_id);
  ok(res, { ok: true });
});
app.get('/agendar', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'agendar.html'));
});
/* ---------------- Páginas públicas (links de correo, sin login) ----------------
   Un solo estilo para todas: barra de marca arriba, tarjetas, botón de acción fijo abajo y pantallas
   de "listo" / error. Se usan en cancelar turno, aceptar documento, aprobar presupuesto y pedido de insumo. */
const PP_ICONOS = {
  ok: '<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>'
};
const PP_CSS = `
*{box-sizing:border-box}body{margin:0;font-family:'Manrope','IBM Plex Sans',Arial,sans-serif;background:#F2F6FC;color:#0F2A52}
.pp-top{background:#0F2A52;height:56px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;letter-spacing:.1em;font-size:15px}
.pp-top img{height:30px;width:auto;display:block}
.pp-page{min-height:calc(100vh - 56px);display:flex;flex-direction:column}
.pp-main{flex:1;width:100%;max-width:560px;margin:0 auto;padding:18px 16px 24px}
.pp-card{background:#fff;border:1px solid #DBE3F0;border-radius:16px;padding:18px;margin-bottom:14px}
.pp-k{font-size:11px;letter-spacing:.08em;color:#5B6B85;font-weight:800;text-transform:uppercase}
.pp-h{font-size:21px;font-weight:800;margin:4px 0 6px;line-height:1.25}
.pp-m{color:#5B6B85;font-size:14px;line-height:1.5;margin:0}
.pp-tr{display:flex;justify-content:space-between;gap:14px;padding:11px 0;border-bottom:1px solid #EEF3FA;font-size:14.5px}.pp-tr:last-child{border-bottom:0}
.pp-tr span{color:#5B6B85}.pp-tr b{text-align:right;font-weight:700}
.pp-fecha{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 0 4px;padding:10px 14px;background:#EEF3FA;border-radius:10px;font-size:14px}.pp-fecha span{color:#5B6B85;font-weight:700}.pp-fecha b{color:#0F2A4D;font-weight:800}
.pp-tot{background:#0F2A52;color:#fff;border-radius:14px;padding:14px 16px;display:flex;justify-content:space-between;align-items:center;margin-top:12px}.pp-tot b{font-size:24px}
.pp-bar{position:sticky;bottom:0;background:#fff;border-top:1px solid #DBE3F0;padding:12px 16px calc(14px + env(safe-area-inset-bottom))}
.pp-bar-in{max-width:560px;margin:0 auto;display:flex;flex-direction:column;gap:8px}
.pp-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:52px;border:0;border-radius:14px;background:#1E56C7;color:#fff;font:800 16px 'Manrope',Arial,sans-serif;cursor:pointer}
.pp-btn svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
.pp-btn.ok{background:#127A4B}.pp-btn.danger{background:#C0392B}.pp-btn.ghost{background:#fff;color:#C0392B;border:1.5px solid #F0C5BF}
.pp-btn:disabled{opacity:.55;cursor:default}
.pp-msg{margin-top:6px;text-align:center;font-weight:700;font-size:14px;color:#C0392B}
.pp-okwrap{text-align:center;padding:56px 8px 20px}
.pp-okc{width:84px;height:84px;border-radius:50%;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;background:#D5EFE1;color:#127A4B}
.pp-okc.err{background:#FBE0DC;color:#C0392B}.pp-okc.info{background:#E3ECFB;color:#1E56C7}
.pp-okc svg{width:42px;height:42px;fill:none;stroke:currentColor;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
.pp-field{margin-bottom:14px}.pp-field label{display:block;font-size:12px;font-weight:800;color:#5B6B85;margin-bottom:6px;text-transform:uppercase;letter-spacing:.04em}
.pp-field input,.pp-field textarea,.pp-ta{width:100%;padding:12px 13px;border:1px solid #B7CDE8;border-radius:12px;font:500 16px 'Manrope',Arial,sans-serif;color:#0F2A52;background:#fff}
.pp-field input:focus,.pp-field textarea:focus,.pp-ta:focus{outline:2px solid #BFD3F6;border-color:#1E56C7}
.pp-row2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.pp-texto{white-space:pre-wrap;font-size:14.5px;line-height:1.65;max-height:360px;overflow-y:auto;border:1px solid #DCE7F5;border-radius:12px;padding:14px;background:#FAFCFE;margin-top:10px}
.pp-check{display:flex;align-items:flex-start;gap:12px;font-size:14px;line-height:1.45;margin:6px 0 2px}.pp-check input{width:22px;height:22px;margin-top:1px;flex:none;accent-color:#1E56C7}
@media(max-width:480px){.pp-row2{grid-template-columns:1fr}}
`;
function paginaPublicaBorcam(titulo, cuerpo, barra) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtmlSrv(titulo)}</title>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap" rel="stylesheet"><style>${PP_CSS}</style></head>
<body><div class="pp-top"><img src="/logo-white.png" alt="Borcam" onerror="this.replaceWith(document.createTextNode('BORCAM'))"></div>
<div class="pp-page"><main class="pp-main">${cuerpo}</main>${barra ? `<div class="pp-bar"><div class="pp-bar-in">${barra}</div></div>` : ''}</div>
<script>
var PP_OK='${PP_ICONOS.ok.replace(/'/g, "\\'")}';
function ppListo(t,m){document.querySelector('.pp-main').innerHTML='<div class="pp-okwrap"><div class="pp-okc">'+PP_OK+'</div><h1 class="pp-h">'+t+'</h1><p class="pp-m">'+m+'</p></div>';var b=document.querySelector('.pp-bar');if(b)b.remove();window.scrollTo(0,0);}
</script></body></html>`;
}
// Pantalla simple centrada (ya resuelto, no encontrado, error): tipo 'ok' | 'err' | 'info'.
function paginaPublicaEstado(titulo, tipo, encabezado, texto) {
  return paginaPublicaBorcam(titulo, `<div class="pp-okwrap"><div class="pp-okc ${tipo === 'ok' ? '' : tipo}">${PP_ICONOS[tipo === 'ok' ? 'ok' : tipo === 'err' ? 'x' : 'info']}</div><h1 class="pp-h">${escapeHtmlSrv(encabezado)}</h1><p class="pp-m">${texto}</p></div>`);
}
app.get('/cancelar-cita/:token', async (req, res) => {
  const cita = (await pool.query('select * from citas where token_cancelacion=$1', [req.params.token])).rows[0];
  if (!cita) return res.status(404).send(paginaPublicaEstado('Turno no encontrado', 'err', 'Turno no encontrado', 'Puede que el enlace sea incorrecto o que el turno ya no exista.'));
  const fechaFmt = new Date(cita.fecha_hora).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
  if (cita.estado === 'cancelada') return res.send(paginaPublicaEstado('Turno cancelado', 'info', 'Este turno ya estaba cancelado', escapeHtmlSrv(fechaFmt)));
  res.send(paginaPublicaBorcam('Cancelar turno', `<div class="pp-card"><div class="pp-k">Tu turno</div><h1 class="pp-h">¿Querés cancelar este turno?</h1>
    <div class="pp-tr"><span>Fecha</span><b>${escapeHtmlSrv(fechaFmt)}</b></div>
    <div class="pp-tr"><span>Edificio</span><b>${escapeHtmlSrv(cita.edificio)}</b></div>
    <div class="pp-tr"><span>Unidad</span><b>${escapeHtmlSrv(cita.numero_unidad)}</b></div></div>
    <div class="pp-msg" id="msg"></div>
    <script>
      async function cancelar(){
        var btn=document.getElementById('btn-cancelar'),msg=document.getElementById('msg');
        btn.disabled=true;btn.textContent='Cancelando…';msg.textContent='';
        try{
          var r=await fetch('/api/agenda/cancelar/${cita.token_cancelacion}',{method:'POST'});
          var data=await r.json();
          if(!r.ok||!data.ok)throw new Error(data.error||'Ocurrió un error.');
          ppListo('Turno cancelado','Listo, tu turno fue cancelado.');
        }catch(e){msg.textContent=e.message;btn.disabled=false;btn.textContent='Sí, cancelar mi turno';}
      }
    </script>`,
    `<button type="button" class="pp-btn danger" id="btn-cancelar" onclick="cancelar()">Sí, cancelar mi turno</button>`));
});
/* ---------------- Widgets de clima y dólar (bandeja de entrada) ----------------
   Clima: MET Norway (api.met.no), gratuito y con uso comercial permitido citando la fuente; pide un
   User-Agent que identifique la aplicación. Dólar: datosUruguay.com (BCU diario + BROU cada 10 min,
   licencia CC BY 4.0, también hay que citar la fuente). Todo se pide desde el servidor y se guarda en
   memoria unos minutos: el navegador nunca llama a esas APIs y no se las satura. Si alguna falla, ese
   widget simplemente no se muestra y el resto del sistema sigue igual. */
const WIDGET_LAT = -34.9011, WIDGET_LON = -56.1645; // Montevideo
const WIDGET_UA = 'BorcamTickets/1.0 (+https://ticketera-borcam.onrender.com)';
const widgetsCache = { clima: { t: 0, data: null, falloT: 0 }, dolar: { t: 0, data: null, falloT: 0 } };
const widgetsLogueados = {};
function widgetLogUnaVez(clave, texto) {
  if (widgetsLogueados[clave]) return;
  widgetsLogueados[clave] = true;
  console.log(`[widgets] ${clave}: ${String(texto).slice(0, 600)}`);
}
async function widgetFetchJson(url, headers) {
  const r = await fetch(url, { headers: { 'User-Agent': WIDGET_UA, Accept: 'application/json', ...(headers || {}) }, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
  return await r.json();
}
// Busca (en cualquier nivel) el primer valor numérico cuya clave coincida con el patrón.
function widgetBuscarNumero(obj, patron, prof = 0) {
  if (!obj || typeof obj !== 'object' || prof > 5) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (patron.test(k) && v !== null && v !== '' && !isNaN(Number(v)) && typeof v !== 'object') return Number(v);
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) { const r = widgetBuscarNumero(v, patron, prof + 1); if (r !== null) return r; }
  }
  return null;
}
// Primer arreglo de objetos con fecha que se encuentre dentro de la respuesta.
function widgetBuscarSerie(obj, prof = 0) {
  if (!obj || typeof obj !== 'object' || prof > 4) return null;
  if (Array.isArray(obj)) return obj.length && obj[0] && typeof obj[0] === 'object' ? obj : null;
  for (const v of Object.values(obj)) { const r = widgetBuscarSerie(v, prof + 1); if (r) return r; }
  return null;
}
async function widgetDolarFetch() {
  const [brouR, bcuR] = await Promise.allSettled([
    widgetFetchJson('https://datosuruguay.com/api/v1/exchange-rates/usd/quote'),
    widgetFetchJson('https://datosuruguay.com/api/v1/exchange-rates/usd')
  ]);
  let brou = null, bcu = null;
  if (brouR.status === 'fulfilled') {
    widgetLogUnaVez('BROU respuesta', JSON.stringify(brouR.value));
    const compra = widgetBuscarNumero(brouR.value, /^(buy|compra|bid)$/i);
    const venta = widgetBuscarNumero(brouR.value, /^(sell|venta|ask)$/i);
    if (compra !== null && venta !== null) brou = { compra, venta };
  } else console.error('[widgets] BROU:', brouR.reason && brouR.reason.message);
  if (bcuR.status === 'fulfilled') {
    widgetLogUnaVez('BCU respuesta', JSON.stringify(bcuR.value));
    const serie = widgetBuscarSerie(bcuR.value);
    if (serie) {
      const filas = serie.map(f => {
        const claveFecha = Object.keys(f).find(k => /date|fecha/i.test(k));
        const claveValor = Object.keys(f).find(k => /^(value|valor|rate|close|cotizacion|price)$/i.test(k)) || Object.keys(f).find(k => k !== claveFecha && !isNaN(Number(f[k])) && f[k] !== null && typeof f[k] !== 'object');
        return claveFecha && claveValor ? { fecha: String(f[claveFecha]), valor: Number(f[claveValor]) } : null;
      }).filter(Boolean).sort((x, y) => (x.fecha < y.fecha ? 1 : -1));
      if (filas.length) {
        const ult = filas[0], prev = filas[1];
        bcu = { valor: ult.valor, fecha: ult.fecha.slice(0, 10), variacion: prev && prev.valor ? ((ult.valor - prev.valor) / prev.valor) * 100 : null };
      }
    } else {
      const v = widgetBuscarNumero(bcuR.value, /^(value|valor|rate)$/i);
      if (v !== null) bcu = { valor: v, fecha: null, variacion: null };
    }
  } else console.error('[widgets] BCU:', bcuR.reason && bcuR.reason.message);
  if (!brou && !bcu) throw new Error('No se pudo interpretar ninguna cotización');
  return { brou, bcu };
}
const WIDGET_DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
// Símbolos de MET Norway → ícono + texto en español.
function widgetSimboloClima(codigo) {
  const c = String(codigo || '').replace(/_(day|night|polartwilight)$/, '');
  const noche = /_night$/.test(String(codigo || ''));
  if (/thunder/.test(c)) return { icono: 'cloud-lightning', texto: 'Tormenta' };
  if (/snow|sleet/.test(c)) return { icono: 'cloud-snow', texto: c.includes('sleet') ? 'Aguanieve' : 'Nieve' };
  if (/heavyrain/.test(c)) return { icono: 'cloud-rain', texto: 'Lluvia fuerte' };
  if (/lightrain/.test(c)) return { icono: 'cloud-drizzle', texto: 'Llovizna' };
  if (/rain|showers/.test(c)) return { icono: 'cloud-rain', texto: /showers/.test(c) ? 'Chubascos' : 'Lluvia' };
  if (/fog/.test(c)) return { icono: 'cloud-fog', texto: 'Niebla' };
  if (c === 'clearsky') return { icono: noche ? 'moon' : 'sun', texto: 'Despejado' };
  if (c === 'fair') return { icono: noche ? 'cloud-moon' : 'cloud-sun', texto: 'Mayormente despejado' };
  if (c === 'partlycloudy') return { icono: noche ? 'cloud-moon' : 'cloud-sun', texto: 'Parcialmente nublado' };
  if (c === 'cloudy') return { icono: 'cloud', texto: 'Nublado' };
  return { icono: 'cloud', texto: 'Variable' };
}
async function widgetClimaFetch() {
  const j = await widgetFetchJson(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${WIDGET_LAT.toFixed(4)}&lon=${WIDGET_LON.toFixed(4)}`);
  const serie = (j.properties && j.properties.timeseries) || [];
  if (!serie.length) throw new Error('Pronóstico vacío');
  widgetLogUnaVez('clima primer dato', JSON.stringify(serie[0]));
  const local = t => new Date(new Date(t).getTime() - 3 * 3600 * 1000); // Uruguay = UTC-3
  const claveDia = t => { const d = local(t); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`; };
  const ahora = serie[0];
  const det = ahora.data.instant.details;
  const sim = widgetSimboloClima((ahora.data.next_1_hours || ahora.data.next_6_hours || ahora.data.next_12_hours || { summary: {} }).summary.symbol_code);
  const hoyClave = claveDia(ahora.time);
  const dias = {};
  let lluviaHoyMm = 0;
  for (const p of serie) {
    const k = claveDia(p.time);
    const d = dias[k] || (dias[k] = { temps: [], simbolo: null, simboloMediodia: null, dow: local(p.time).getUTCDay() });
    const temp = p.data.instant.details.air_temperature;
    if (typeof temp === 'number') d.temps.push(temp);
    const s6 = p.data.next_6_hours && p.data.next_6_hours.summary && p.data.next_6_hours.summary.symbol_code;
    const h = local(p.time).getUTCHours();
    if (s6 && !d.simbolo) d.simbolo = s6;
    if (s6 && h >= 11 && h <= 14 && !d.simboloMediodia) d.simboloMediodia = s6;
    if (k === hoyClave && p.data.next_1_hours && p.data.next_1_hours.details) lluviaHoyMm += Number(p.data.next_1_hours.details.precipitation_amount) || 0;
  }
  const hoy = dias[hoyClave];
  const proximos = Object.keys(dias).filter(k => k > hoyClave).sort().slice(0, 3).map(k => {
    const d = dias[k];
    const s = widgetSimboloClima((d.simboloMediodia || d.simbolo || '').replace(/_night$/, '_day'));
    return { dia: WIDGET_DIAS[d.dow], icono: s.icono, max: Math.round(Math.max(...d.temps)) };
  });
  return {
    temp: Math.round(det.air_temperature), desc: sim.texto, icono: sim.icono,
    vientoKmh: typeof det.wind_speed === 'number' ? Math.round(det.wind_speed * 3.6) : null,
    lluviaMm: Math.round(lluviaHoyMm * 10) / 10,
    max: hoy && hoy.temps.length ? Math.round(Math.max(...hoy.temps)) : null,
    min: hoy && hoy.temps.length ? Math.round(Math.min(...hoy.temps)) : null,
    proximos
  };
}
async function widgetObtener(clave, ttlMs, fn) {
  const c = widgetsCache[clave];
  const ahora = Date.now();
  if (c.data && ahora - c.t < ttlMs) return c.data;
  if (!c.data && ahora - c.falloT < 60000) return null; // si falló hace poco, no insistir en cada pantalla
  try {
    const d = await fn();
    c.data = { ...d, actualizado: new Date().toISOString() };
    c.t = ahora;
    return c.data;
  } catch (e) {
    console.error(`[widgets] ${clave} falló:`, e.message);
    c.falloT = ahora;
    return c.data || null; // si hay un dato viejo, se sigue mostrando antes que nada
  }
}
app.get('/api/widgets', requireStaff, async (req, res) => {
  const [clima, dolar] = await Promise.all([
    widgetObtener('clima', 20 * 60 * 1000, widgetClimaFetch),
    widgetObtener('dolar', 10 * 60 * 1000, widgetDolarFetch)
  ]);
  ok(res, { clima, dolar });
});
app.get('/api/satisfaccion/:id/:valor', async (req, res) => {
  const paginaFn = (titulo, mensaje) => `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${titulo}</title>
  <style>
    body{font-family:'IBM Plex Sans',sans-serif;background:#F3F7FC;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}
    .card{background:#fff;border-radius:10px;padding:32px;max-width:420px;box-shadow:0 2px 10px rgba(15,42,77,.1);text-align:center;}
    h1{font-size:20px;color:#0F2A4D;margin:0 0 10px;} p{color:#48607F;line-height:1.5;}
  </style></head><body><div class="card"><h1>${titulo}</h1><p>${mensaje}</p></div></body></html>`;
  const { id, valor } = req.params;
  if (!['si', 'no'].includes(valor)) return res.status(400).send(paginaFn('Enlace inválido', ''));
  const t = (await pool.query('select * from tickets where id=$1', [id])).rows[0];
  if (!t) return res.status(404).send(paginaFn('Ticket no encontrado', ''));
  if (!t.satisfaccion_token || t.satisfaccion_token !== req.query.token) {
    return res.status(403).send(paginaFn('Enlace vencido', 'Este enlace ya no es válido (puede que el ticket se haya vuelto a resolver después).'));
  }
  if (t.satisfaccion) {
    return res.send(paginaFn('Ya registramos tu respuesta', 'Gracias, tu respuesta anterior ya quedó guardada.'));
  }
  await pool.query('update tickets set satisfaccion=$1, satisfaccion_fecha=now() where id=$2', [valor, id]);
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'sistema','Encuesta de satisfacción',$2,true)`,
    [id, valor === 'si' ? 'El cliente confirmó que el ticket quedó resuelto.' : 'El cliente indicó que el problema no quedó resuelto.']
  );
  if (valor === 'no') {
    // Si el cliente dice que no quedó resuelto, se reabre y vuelve a aparecer como pendiente de atención.
    await pool.query('update tickets set estado=$1, necesita_atencion=true, actualizado=now() where id=$2', ['Abierto', id]);
  }
  res.send(valor === 'si'
    ? paginaFn('¡Gracias!', 'Nos alegra que haya quedado resuelto. Cualquier cosa, estamos para ayudarte.')
    : paginaFn('Gracias por avisarnos', 'Vamos a retomar tu ticket para resolverlo correctamente.'));
});
/* ---------------- Documentos legales (descargos con firma electrónica) ---------------- */
app.get('/api/documentos-legales', requireStaff, async (req, res) => {
  ok(res, (await pool.query('select * from documentos_legales order by nombre')).rows);
});
app.post('/api/documentos-legales', requireStaff, async (req, res) => {
  const { nombre, texto } = req.body;
  if (!nombre || !texto) return bad(res, 'Faltan datos');
  const r = await pool.query('insert into documentos_legales (nombre, texto) values ($1,$2) returning id', [nombre, texto]);
  ok(res, { id: r.rows[0].id });
});
app.put('/api/documentos-legales/:id', requireStaff, async (req, res) => {
  const { nombre, texto, activo } = req.body;
  await pool.query('update documentos_legales set nombre=$1, texto=$2, activo=$3 where id=$4', [nombre, texto, !!activo, req.params.id]);
  ok(res, { ok: true });
});
app.delete('/api/documentos-legales/:id', requireStaff, async (req, res) => {
  await pool.query('delete from documentos_legales where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
// Trae las aceptaciones (pendientes o firmadas) asociadas a un ticket, para mostrar su estado
app.get('/api/tickets/:id/aceptaciones', requireStaff, async (req, res) => {
  ok(res, (await pool.query('select * from aceptaciones_legales where ticket_id=$1 order by creado desc', [req.params.id])).rows);
});
app.get('/aceptar-documento/:token', async (req, res) => {
  const a = (await pool.query('select * from aceptaciones_legales where token=$1', [req.params.token])).rows[0];
  if (!a) return res.status(404).send(paginaPublicaEstado('Documento no encontrado', 'err', 'Documento no encontrado', 'Puede que el enlace sea incorrecto o que el documento ya no exista.'));
  const t = (await pool.query('select remitente_nombre, remitente_email from tickets where id=$1', [a.ticket_id])).rows[0] || {};
  if (a.estado === 'aceptado') {
    const fechaFmt = new Date(a.fecha_aceptacion).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
    return res.send(paginaPublicaEstado('Documento aceptado', 'ok', 'Este documento ya fue aceptado', `Quedó registrada la aceptación de <strong>${escapeHtmlSrv(a.nombre_solicitante || t.remitente_nombre || '')}</strong> el ${escapeHtmlSrv(fechaFmt)}.`));
  }
  res.send(paginaPublicaBorcam(a.documento_nombre, `
    <div class="pp-card"><div class="pp-k">Documento para aceptar</div><h1 class="pp-h">${escapeHtmlSrv(a.documento_nombre)}</h1>
      <div class="pp-texto">${escapeHtmlSrv(a.documento_texto)}</div></div>
    <div class="pp-card">
      <form id="form-aceptar" onsubmit="return aceptar(event)">
        <div class="pp-field"><label>Nombre completo</label><input name="nombre" value="${escapeHtmlSrv(t.remitente_nombre || '')}" required></div>
        <div class="pp-row2">
          <div class="pp-field"><label>Documento de identidad</label><input name="documentoIdentidad"></div>
          <div class="pp-field"><label>Empresa / Institución (si corresponde)</label><input name="empresaInstitucion"></div>
        </div>
        <div class="pp-field"><label>Motivo de la solicitud</label><input name="motivoSolicitud" required></div>
        <div class="pp-field"><label>Descripción del material (cámara/s, fecha y hora del registro)</label><input name="descripcionMaterial"></div>
        <div class="pp-field"><label>Medio de entrega (pendrive, correo, nube, etc.)</label><input name="medioEntrega"></div>
        <label class="pp-check"><input type="checkbox" id="check-leido" required> <span>He leído y entiendo el contenido de este documento, y acepto plenamente todos sus términos.</span></label>
      </form>
    </div>
    <div class="pp-msg" id="msg"></div>
    <script>
    async function aceptar(ev){
      ev.preventDefault();
      var btn=document.getElementById('btn-aceptar'),msg=document.getElementById('msg');
      btn.disabled=true;btn.textContent='Enviando…';msg.textContent='';
      var fd=new FormData(ev.target);
      try{
        var r=await fetch('/api/documentos/aceptar/${a.token}',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({
            nombreSolicitante:fd.get('nombre'),documentoIdentidad:fd.get('documentoIdentidad'),
            empresaInstitucion:fd.get('empresaInstitucion'),motivoSolicitud:fd.get('motivoSolicitud'),
            descripcionMaterial:fd.get('descripcionMaterial'),medioEntrega:fd.get('medioEntrega')
          })
        });
        var data=await r.json();
        if(!r.ok)throw new Error(data.error||'No se pudo registrar la aceptación.');
        ppListo('¡Listo, gracias!','Tu aceptación quedó registrada correctamente.');
      }catch(e){msg.textContent=e.message;btn.disabled=false;btn.textContent='Aceptar y firmar';}
      return false;
    }
    </script>`,
    `<button type="submit" form="form-aceptar" class="pp-btn" id="btn-aceptar">Aceptar y firmar</button>`));
});
app.post('/api/documentos/aceptar/:token', async (req, res) => {
  const a = (await pool.query('select * from aceptaciones_legales where token=$1', [req.params.token])).rows[0];
  if (!a) return bad(res, 'No encontrado', 404);
  if (a.estado === 'aceptado') return ok(res, { ok: true, yaAceptado: true });
  const { nombreSolicitante, documentoIdentidad, empresaInstitucion, motivoSolicitud, descripcionMaterial, medioEntrega } = req.body;
  if (!nombreSolicitante || !motivoSolicitud) return bad(res, 'Completá al menos el nombre y el motivo de la solicitud.');
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  await pool.query(
    `update aceptaciones_legales set estado='aceptado', fecha_aceptacion=now(), ip_aceptante=$1,
       nombre_solicitante=$2, documento_identidad=$3, empresa_institucion=$4, motivo_solicitud=$5,
       descripcion_material=$6, medio_entrega=$7
     where id=$8`,
    [ip, nombreSolicitante, documentoIdentidad || '', empresaInstitucion || '', motivoSolicitud, descripcionMaterial || '', medioEntrega || '', a.id]
  );
  const fechaFmt = new Date().toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'sistema',$2,$3,true)`,
    [a.ticket_id, 'Aceptación de documento',
      `${nombreSolicitante} aceptó el documento "${a.documento_nombre}" el ${fechaFmt} (IP: ${ip}).\nMotivo: ${motivoSolicitud}${descripcionMaterial ? '\nMaterial: ' + descripcionMaterial : ''}${medioEntrega ? '\nMedio de entrega: ' + medioEntrega : ''}`]
  );
  await pool.query('update tickets set actualizado=now() where id=$1', [a.ticket_id]);
  ok(res, { ok: true });
});
// Igual que /aceptar-documento/:token, pero para dar conformidad de un presupuesto de servicio
// técnico: un link público (mandado por mail) que no requiere loguearse en el portal, porque hay
// clientes que nunca llegan a entrar ahí y el presupuesto no puede quedar trabado por eso.
// Fecha agendada de un servicio técnico, en texto para el cliente (hora de Montevideo).
// Si el servicio es "todo el día" se muestra solo el día, sin hora.
function fechaAgendadaServicioTexto(s) {
  if (!s || !s.fecha_hora) return '';
  const d = new Date(s.fecha_hora);
  if (isNaN(d.getTime())) return '';
  const opts = s.todo_el_dia ? { dateStyle: 'full', timeZone: 'America/Montevideo' } : { dateStyle: 'full', timeStyle: 'short', hourCycle: 'h23', timeZone: 'America/Montevideo' };
  let txt = d.toLocaleString('es-UY', opts);
  txt = txt.charAt(0).toUpperCase() + txt.slice(1);
  return s.todo_el_dia ? txt + ' (todo el día)' : txt + ' h';
}
app.get('/aprobar-presupuesto/:token', async (req, res) => {
  const s = (await pool.query('select * from servicios_tecnicos where presupuesto_token=$1', [req.params.token])).rows[0];
  if (!s) return res.status(404).send(paginaPublicaEstado('Presupuesto no encontrado', 'err', 'Presupuesto no encontrado', 'Puede que el enlace sea incorrecto o que el presupuesto ya no exista.'));
  const costos = (await pool.query('select * from costos_servicio_tecnico where servicio_id=$1 order by creado asc', [s.id])).rows;
  const IVA_RATE = 0.22;
  const aplicaIva = s.aplica_iva !== false;
  const subtotales = {};
  for (const c of costos) subtotales[c.moneda] = (subtotales[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario);
  const fmtN = n => Number(n).toLocaleString('es-UY');
  const filasCostos = costos.map(c => `<div class="pp-tr"><span>${escapeHtmlSrv(c.descripcion)} ×${c.cantidad}</span><b>${c.moneda} ${fmtN(Math.round(Number(c.cantidad) * Number(c.precio_unitario)))}</b></div>`).join('');
  const bloquesTotales = Object.entries(subtotales).map(([m, subRaw]) => {
    const sub = Math.round(subRaw);
    const iva = aplicaIva ? Math.round(sub * IVA_RATE) : 0;
    return `${aplicaIva ? `<div class="pp-tr"><span>Subtotal (${m})</span><b>${m} ${fmtN(sub)}</b></div><div class="pp-tr"><span>IVA 22% (${m})</span><b>${m} ${fmtN(iva)}</b></div>` : ''}
      <div class="pp-tot"><span>Total a abonar</span><b>${m} ${fmtN(sub + iva)}</b></div>`;
  }).join('');
  if (s.presupuesto_aprobado) {
    const fechaFmt = new Date(s.presupuesto_aprobado_fecha).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
    return res.send(paginaPublicaEstado('Presupuesto aprobado', 'ok', 'Este presupuesto ya fue aprobado', `Quedó registrada tu conformidad el ${escapeHtmlSrv(fechaFmt)}. Ya podemos avanzar con la tarea.`));
  }
  res.send(paginaPublicaBorcam('Presupuesto: ' + s.titulo, `
    <div class="pp-card"><div class="pp-k">Presupuesto</div><h1 class="pp-h">${escapeHtmlSrv(s.titulo)}</h1>
      ${fechaAgendadaServicioTexto(s) ? `<div class="pp-fecha"><span>Fecha agendada</span><b>${escapeHtmlSrv(fechaAgendadaServicioTexto(s))}</b></div>` : ''}
      <div style="margin-top:6px">${filasCostos}${bloquesTotales}</div>
      <p class="pp-m" style="margin-top:12px;font-size:12.5px">${aplicaIva ? 'Precios sin IVA + 22% de IVA (tasa básica en Uruguay).' : 'Importe total a abonar.'}</p></div>
    <p class="pp-m" style="padding:0 4px">Al confirmar, das tu conformidad con este presupuesto y habilitás a Borcam a avanzar con la tarea.</p>
    <div class="pp-msg" id="msg"></div>
    <script>
      async function aprobar(){
        var btn=document.getElementById('btn-aprobar'),msg=document.getElementById('msg');
        btn.disabled=true;btn.textContent='Enviando…';msg.textContent='';
        try{
          var r=await fetch('/api/presupuesto/aprobar/${s.presupuesto_token}',{method:'POST'});
          var data=await r.json();
          if(!r.ok)throw new Error(data.error||'No se pudo registrar la conformidad.');
          ppListo('¡Listo, gracias!','Tu conformidad quedó registrada. Ya podemos avanzar con la tarea.');
        }catch(e){msg.textContent=e.message;btn.disabled=false;btn.textContent='Dar conformidad';}
      }
    </script>`,
    `<button type="button" class="pp-btn" id="btn-aprobar" onclick="aprobar()">${PP_ICONOS.ok}Dar conformidad</button>`));
});
app.post('/api/presupuesto/aprobar/:token', async (req, res) => {
  const s = (await pool.query('select * from servicios_tecnicos where presupuesto_token=$1', [req.params.token])).rows[0];
  if (!s) return bad(res, 'No encontrado', 404);
  if (s.presupuesto_aprobado) return ok(res, { ok: true, yaAprobado: true });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  await pool.query(
    `update servicios_tecnicos set presupuesto_aprobado=true, presupuesto_aprobado_fecha=now(), presupuesto_aprobado_ip=$1 where id=$2`,
    [ip, s.id]
  );
  if (s.ticket_id) {
    await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'sistema',$2,$3,true)`,
      [s.ticket_id, 'Cliente', `Dio conformidad con el presupuesto de "${s.titulo}" desde el link enviado por correo (IP: ${ip}). Ya se puede avanzar con la tarea.`]
    );
    await pool.query('update tickets set necesita_atencion=true, actualizado=now() where id=$1', [s.ticket_id]);
  } else {
    // Servicio sin ticket: no hay conversación donde dejar el aviso, así que se avisa al grupo de
    // Telegram (y queda la etiqueta "Presupuesto aprobado" visible en el listado de servicios técnicos).
    const cli = (await pool.query('select nombre from clientes where id=$1', [s.cliente_id])).rows[0];
    enviarTelegram(`✅ <b>Presupuesto aprobado</b>\nCliente: ${escapeHtmlSrv(cli ? cli.nombre : 'Cliente')}\nServicio: ${escapeHtmlSrv(s.titulo)}\nYa se puede avanzar con la tarea.`)
      .catch(e => console.error('No se pudo avisar por Telegram la aprobación del presupuesto:', e.message));
  }
  ok(res, { ok: true });
});
/* ---------------- Calendario: configuración (staff) ---------------- */
app.get('/api/calendario-config', requireStaff, async (req, res) => {
  const c = await getConfig();
  const creds = credencialesGoogle();
  ok(res, { config: c.calendario_config || {}, edificios: c.calendario_edificios || [], googleServiceEmail: creds ? creds.client_email : null });
});
app.put('/api/calendario-config', requireStaff, async (req, res) => {
  await pool.query('update configuracion set calendario_config=$1 where id=1', [JSON.stringify(req.body.config || {})]);
  ok(res, { ok: true });
});
app.put('/api/calendario-edificios', requireStaff, async (req, res) => {
  await pool.query('update configuracion set calendario_edificios=$1 where id=1', [req.body.edificios || []]);
  ok(res, { ok: true });
});
app.post('/api/calendario-config/probar', requireStaff, async (req, res) => {
  try {
    const c = await getConfig();
    const cfg = c.calendario_config || {};
    if (!cfg.googleCalendarId) return bad(res, 'Falta configurar el ID del calendario.');
    const data = await probarCalendarioGoogle(cfg.googleCalendarId);
    ok(res, { ok: true, nombre: data.summary });
  } catch (e) { bad(res, e.message); }
});
app.get('/api/citas', requireStaff, async (req, res) => {
  // Antes solo traía las citas de aprox. el último día en adelante — no alcanzaba para armar una
  // pestaña de "Agenda realizada" con historial. Ahora trae todas, más recientes primero.
  const citas = (await pool.query(`select * from citas order by fecha_hora desc`)).rows;
  ok(res, citas);
});
app.post('/api/citas/:id/marcar-realizada', requireStaff, async (req, res) => {
  const r = await pool.query(`update citas set estado='realizada' where id=$1 returning *`, [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Cita no encontrada.', 404);
  ok(res, r.rows[0]);
});
// Nota interna del turno: ayuda-memoria del técnico, solo visible para el equipo (nunca al cliente,
// nunca se manda por correo ni aparece en el portal). Se van agregando, ninguna se pisa ni se borra.
app.post('/api/citas/:id/notas', requireStaff, async (req, res) => {
  const texto = (req.body && req.body.texto || '').trim();
  if (!texto) return bad(res, 'La nota no puede estar vacía.');
  const cita = (await pool.query('select notas_internas from citas where id=$1', [req.params.id])).rows[0];
  if (!cita) return bad(res, 'Turno no encontrado.', 404);
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const notas = [...(cita.notas_internas || []), { texto, autor: staff ? `${staff.nombre} ${staff.apellido}` : null, fecha: new Date().toISOString() }];
  const r = await pool.query('update citas set notas_internas=$1 where id=$2 returning *', [JSON.stringify(notas), req.params.id]);
  ok(res, r.rows[0]);
});
/* ---------------- Servicio Técnico (submenú de Calendario) ----------------
   Turnos que se cargan desde el botón "Agendar servicio técnico" de cualquier ticket. */
app.get('/api/servicios-tecnicos', requireStaff, async (req, res) => {
  const filas = (await pool.query(
    `select s.*, coalesce((select json_agg(c.* order by c.creado asc) from costos_servicio_tecnico c where c.servicio_id = s.id), '[]'::json) as costos
     from servicios_tecnicos s order by s.fecha_hora desc`
  )).rows;
  ok(res, filas);
});
// Trae un servicio técnico con sus costos (para no repetir el join en cada endpoint de abajo).
async function servicioTecnicoConCostos(servicioId) {
  const s = (await pool.query('select * from servicios_tecnicos where id=$1', [servicioId])).rows[0];
  if (!s) return null;
  const costos = (await pool.query('select * from costos_servicio_tecnico where servicio_id=$1 order by creado asc', [servicioId])).rows;
  return { ...s, costos };
}
app.post('/api/servicios-tecnicos', requireStaff, async (req, res) => {
  const { ticketId, ticketNumero, clienteId, titulo, descripcion, fecha, hora, duracion, todoElDia, aplicaIva, tecnicoAsignadoId } = req.body || {};
  if (!clienteId) return bad(res, 'Falta el cliente/edificio.');
  if (!titulo || !titulo.trim()) return bad(res, 'Falta el título del evento.');
  if (!fecha) return bad(res, 'Falta la fecha.');
  if (!todoElDia && !hora) return bad(res, 'Falta la hora, o marcá "Todo el día".');
  // Se fija el offset de Uruguay (-03:00) explícitamente: si no, Postgres interpreta la hora que
  // escribió el usuario como si fuera UTC y el turno queda corrido varias horas.
  const fechaHora = todoElDia ? `${fecha}T00:00:00-03:00` : `${fecha}T${hora}:00-03:00`;
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const r = await pool.query(
    `insert into servicios_tecnicos (ticket_id, ticket_numero, cliente_id, titulo, descripcion, fecha_hora, duracion_minutos, todo_el_dia, creado_por, aplica_iva, tecnico_asignado_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
    [ticketId || null, ticketNumero || null, clienteId, titulo.trim(), (descripcion || '').trim() || null, fechaHora, todoElDia ? null : (Number(duracion) || 60), !!todoElDia, staff ? `${staff.nombre} ${staff.apellido}` : null, aplicaIva !== false, tecnicoAsignadoId || null]
  );
  ok(res, { ...r.rows[0], costos: [] });
});
app.put('/api/servicios-tecnicos/:id', requireStaff, async (req, res) => {
  const { clienteId, titulo, descripcion, fecha, hora, duracion, todoElDia, motivoReprogramacion, tecnicoAsignadoId } = req.body || {};
  if (!clienteId) return bad(res, 'Falta el cliente/edificio.');
  if (!titulo || !titulo.trim()) return bad(res, 'Falta el título del evento.');
  if (!fecha) return bad(res, 'Falta la fecha.');
  if (!todoElDia && !hora) return bad(res, 'Falta la hora, o marcá "Todo el día".');
  // Se fija el offset de Uruguay (-03:00) explícitamente: si no, Postgres interpreta la hora que
  // escribió el usuario como si fuera UTC y el turno queda corrido varias horas.
  const fechaHora = todoElDia ? `${fecha}T00:00:00-03:00` : `${fecha}T${hora}:00-03:00`;
  const anterior = (await pool.query('select fecha_hora, estado from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!anterior) return bad(res, 'Turno no encontrado.', 404);
  // Si la fecha/hora cambió, queda registrado en el historial de reprogramaciones (no se pisa sin
  // dejar rastro) y se vuelve a avisar por Telegram cuando se acerque la nueva fecha.
  const cambioFecha = new Date(anterior.fecha_hora).getTime() !== new Date(fechaHora).getTime();
  if (cambioFecha) {
    const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
    await pool.query(
      `insert into servicios_tecnicos_reprogramaciones (servicio_id, fecha_hora_anterior, fecha_hora_nueva, motivo, reprogramado_por) values ($1,$2,$3,$4,$5)`,
      [req.params.id, anterior.fecha_hora, fechaHora, (motivoReprogramacion || '').trim() || null, staff ? `${staff.nombre} ${staff.apellido}` : null]
    );
  }
  const r = await pool.query(
    `update servicios_tecnicos set cliente_id=$1, titulo=$2, descripcion=$3, fecha_hora=$4, duracion_minutos=$5, todo_el_dia=$6, tecnico_asignado_id=$7
      ${cambioFecha ? ', recordatorio_enviado=false, estado=(case when estado=\'realizado\' then estado else \'pendiente\' end)' : ''}
      where id=$8 returning *`,
    [clienteId, titulo.trim(), (descripcion || '').trim() || null, fechaHora, todoElDia ? null : (Number(duracion) || 60), !!todoElDia, tecnicoAsignadoId || null, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Turno no encontrado.', 404);
  ok(res, await servicioTecnicoConCostos(req.params.id));
});
app.get('/api/servicios-tecnicos/:id/reprogramaciones', requireStaff, async (req, res) => {
  const filas = (await pool.query('select * from servicios_tecnicos_reprogramaciones where servicio_id=$1 order by creado asc', [req.params.id])).rows;
  ok(res, filas);
});
// Estado intermedio "en curso": el técnico ya salió o está trabajando en el lugar, todavía no
// terminó (eso lo marca "Marcar como realizado", con la firma de conformidad).
app.post('/api/servicios-tecnicos/:id/iniciar', requireStaff, async (req, res) => {
  const r = await pool.query(`update servicios_tecnicos set estado='en_curso', iniciado_en=now() where id=$1 and estado<>'realizado' returning *`, [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Turno no encontrado o ya realizado.', 404);
  ok(res, r.rows[0]);
});
// Historial de servicios técnicos de un cliente/edificio en particular.
app.get('/api/clientes/:id/servicios-tecnicos', requireStaff, async (req, res) => {
  const filas = (await pool.query(
    `select s.*, coalesce((select json_agg(c.* order by c.creado asc) from costos_servicio_tecnico c where c.servicio_id = s.id), '[]'::json) as costos,
      (select numero from comprobantes_servicio_tecnico cs where cs.servicio_id = s.id order by cs.creado desc limit 1) as comprobante_numero
     from servicios_tecnicos s where s.cliente_id=$1 order by s.fecha_hora desc`,
    [req.params.id]
  )).rows;
  ok(res, filas);
});
// Reporte mensual: todos los servicios realizados en un rango de fechas, agrupados por cliente,
// para llevar un control interno (aparte de lo que se facture oficial aparte).
app.get('/api/servicios-tecnicos/reporte', requireStaff, async (req, res) => {
  const { desde, hasta } = req.query;
  if (!desde || !hasta) return bad(res, 'Faltan las fechas del rango.');
  const filas = (await pool.query(
    `select s.*, c.nombre as cliente_nombre,
      coalesce((select json_agg(co.* order by co.creado asc) from costos_servicio_tecnico co where co.servicio_id = s.id), '[]'::json) as costos,
      (select numero from comprobantes_servicio_tecnico cs where cs.servicio_id = s.id order by cs.creado desc limit 1) as comprobante_numero
     from servicios_tecnicos s
     left join clientes c on c.id = s.cliente_id
     where s.estado='realizado' and s.fecha_hora >= $1 and s.fecha_hora < $2
     order by s.fecha_hora asc`,
    [desde, hasta]
  )).rows;
  ok(res, filas);
});
// Borra un servicio técnico cargado por error: sus costos, comprobantes y adjuntos de presupuesto
// (estos últimos también se borran de Storage). El ticket asociado, si lo hay, NO se toca — solo se
// pierde el vínculo con este turno en particular.
app.delete('/api/servicios-tecnicos/:id', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'Turno no encontrado.', 404);
  const adjuntos = servicio.presupuesto_adjuntos || [];
  if (adjuntos.length) {
    await eliminarArchivosStorage(adjuntos.map(a => a.path)).catch(e => console.error('No se pudo borrar presupuesto de Storage:', e.message));
  }
  await pool.query('delete from costos_servicio_tecnico where servicio_id=$1', [req.params.id]);
  await pool.query('delete from comprobantes_servicio_tecnico where servicio_id=$1', [req.params.id]);
  await pool.query('delete from servicios_tecnicos where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
app.post('/api/servicios-tecnicos/:id/marcar-realizado', requireStaff, async (req, res) => {
  const { conFirma, nombre, apellido, cedula, firmaDataUrl, motivoSinFirma, tecnicoNombre, detalleRealizado } = req.body || {};
  const id = req.params.id;
  const existente = (await pool.query('select id from servicios_tecnicos where id=$1', [id])).rows[0];
  if (!existente) return bad(res, 'Turno no encontrado.', 404);
  const tecnico = (tecnicoNombre || '').trim() || null;
  const detalle = (detalleRealizado || '').trim() || null;
  if (conFirma) {
    if (!nombre || !apellido || !cedula || !firmaDataUrl) return bad(res, 'Faltan datos de la firma (nombre, apellido, cédula o el dibujo de la firma).');
    const base64 = (firmaDataUrl || '').split(',')[1] || '';
    const path = `firmas/${id}-${crypto.randomUUID()}.png`;
    try {
      await subirArchivoStorage(path, Buffer.from(base64, 'base64'), 'image/png');
    } catch (e) { return bad(res, 'No se pudo guardar la firma: ' + e.message); }
    await pool.query(
      `update servicios_tecnicos set estado='realizado', firma_nombre=$1, firma_apellido=$2, firma_cedula=$3,
        firma_path=$4, firma_sin_firma=false, firma_motivo_sin_firma=null, firma_fecha=now(), tecnico_realizo_nombre=$5, detalle_realizado=$6 where id=$7`,
      [nombre.trim(), apellido.trim(), cedula.trim(), path, tecnico, detalle, id]
    );
  } else {
    await pool.query(
      `update servicios_tecnicos set estado='realizado', firma_nombre=null, firma_apellido=null, firma_cedula=null,
        firma_path=null, firma_sin_firma=true, firma_motivo_sin_firma=$1, firma_fecha=now(), tecnico_realizo_nombre=$2, detalle_realizado=$3 where id=$4`,
      [(motivoSinFirma || '').trim() || 'No había nadie presente para firmar.', tecnico, detalle, id]
    );
  }
  const r = await pool.query('select * from servicios_tecnicos where id=$1', [id]);
  ok(res, r.rows[0]);
});
// Permite corregir o completar después el detalle de lo realizado (ej. si el técnico lo cargó
// incompleto al cerrar, o hace falta agregar algo que se recordó más tarde).
app.put('/api/servicios-tecnicos/:id/detalle-realizado', requireStaff, async (req, res) => {
  const detalle = (req.body.detalleRealizado || '').trim() || null;
  const r = await pool.query('update servicios_tecnicos set detalle_realizado=$1 where id=$2 returning *', [detalle, req.params.id]);
  if (!r.rows[0]) return bad(res, 'Turno no encontrado.', 404);
  ok(res, r.rows[0]);
});
// Marca el service como pagado (siempre por el total — no se manejan pagos parciales). Medio y nota
// son opcionales. Se puede volver a llamar para corregir el medio/nota de un pago ya registrado.
app.put('/api/servicios-tecnicos/:id/pagado', requireStaff, async (req, res) => {
  const medio = (req.body.medioPago || '').trim() || null;
  const nota = (req.body.nota || '').trim() || null;
  const r = await pool.query(
    `update servicios_tecnicos set pagado=true, pagado_fecha=coalesce(pagado_fecha, now()), pagado_medio=$1, pagado_nota=$2 where id=$3 returning *`,
    [medio, nota, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Turno no encontrado.', 404);
  ok(res, r.rows[0]);
});
// Marca (o desmarca) el service como "sin costo" — visita de diagnóstico/relevamiento que nunca se
// factura. Solo tiene sentido mientras no tenga costos cargados (si ya tiene, esta marca no aplica).
app.put('/api/servicios-tecnicos/:id/sin-costo', requireStaff, async (req, res) => {
  const sinCosto = !!req.body.sinCosto;
  const tieneCostos = (await pool.query('select 1 from costos_servicio_tecnico where servicio_id=$1 limit 1', [req.params.id])).rows.length > 0;
  if (sinCosto && tieneCostos) return bad(res, 'Este service ya tiene costos cargados, no se puede marcar como "sin costo".');
  const r = await pool.query('update servicios_tecnicos set sin_costo=$1 where id=$2 returning *', [sinCosto, req.params.id]);
  if (!r.rows[0]) return bad(res, 'Turno no encontrado.', 404);
  ok(res, r.rows[0]);
});
// Revierte la marca de pagado, por si se registró por error.
app.put('/api/servicios-tecnicos/:id/revertir-pago', requireStaff, async (req, res) => {
  const r = await pool.query(
    `update servicios_tecnicos set pagado=false, pagado_fecha=null, pagado_medio=null, pagado_nota=null where id=$1 returning *`,
    [req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Turno no encontrado.', 404);
  ok(res, r.rows[0]);
});
app.get('/api/servicios-tecnicos/:id/firma', requireStaff, async (req, res) => {
  const s = (await pool.query('select firma_path from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!s || !s.firma_path) return bad(res, 'No encontrado', 404);
  try {
    const upstream = await descargarArchivoStorage(s.firma_path);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/servicios-tecnicos/:id/aplica-iva', requireStaff, async (req, res) => {
  const { aplicaIva } = req.body || {};
  const r = await pool.query('update servicios_tecnicos set aplica_iva=$1 where id=$2 returning *', [aplicaIva !== false, req.params.id]);
  if (!r.rows[0]) return bad(res, 'No encontrado.', 404);
  ok(res, r.rows[0]);
});
/* ---- Costos por visita: catálogo precargado + ítems puntuales cargados en cada servicio ---- */
app.get('/api/catalogo-costos', requireStaff, async (req, res) => {
  const filas = (await pool.query('select * from catalogo_costos_servicio order by nombre asc')).rows;
  ok(res, filas);
});
app.post('/api/catalogo-costos', requireStaff, async (req, res) => {
  const { nombre, precio, moneda } = req.body || {};
  if (!nombre || !nombre.trim()) return bad(res, 'Falta el nombre del costo.');
  if (precio === undefined || precio === null || isNaN(Number(precio))) return bad(res, 'Falta el precio.');
  const r = await pool.query(
    `insert into catalogo_costos_servicio (nombre, precio, moneda) values ($1,$2,$3) returning *`,
    [nombre.trim(), Math.round(Number(precio)), (moneda === 'USD') ? 'USD' : 'UYU']
  );
  ok(res, r.rows[0]);
});
app.put('/api/catalogo-costos/:id', requireStaff, async (req, res) => {
  const { nombre, precio, moneda, activo } = req.body || {};
  if (!nombre || !nombre.trim()) return bad(res, 'Falta el nombre del costo.');
  if (precio === undefined || precio === null || isNaN(Number(precio))) return bad(res, 'Falta el precio.');
  const r = await pool.query(
    `update catalogo_costos_servicio set nombre=$1, precio=$2, moneda=$3, activo=$4 where id=$5 returning *`,
    [nombre.trim(), Math.round(Number(precio)), (moneda === 'USD') ? 'USD' : 'UYU', activo !== false, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'No encontrado.', 404);
  ok(res, r.rows[0]);
});
app.delete('/api/catalogo-costos/:id', requireStaff, async (req, res) => {
  await pool.query('delete from catalogo_costos_servicio where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
app.post('/api/servicios-tecnicos/:id/costos', requireStaff, async (req, res) => {
  const servicioId = req.params.id;
  const { catalogoItemId, descripcion, cantidad, precioUnitario, moneda } = req.body || {};
  const servicio = (await pool.query('select id, cliente_id, titulo, contrato_mantenimiento_id from servicios_tecnicos where id=$1', [servicioId])).rows[0];
  if (!servicio) return bad(res, 'Servicio técnico no encontrado.', 404);
  let desc = descripcion, precio = precioUnitario, mon = moneda;
  if (catalogoItemId) {
    const item = (await pool.query('select * from catalogo_costos_servicio where id=$1', [catalogoItemId])).rows[0];
    if (!item) return bad(res, 'Ese costo del catálogo ya no existe.');
    desc = desc || item.nombre;
    precio = precio !== undefined && precio !== null && precio !== '' ? precio : item.precio;
    mon = mon || item.moneda;
  }
  if (!desc || !desc.trim()) return bad(res, 'Falta la descripción del costo.');
  if (precio === undefined || precio === null || isNaN(Number(precio))) return bad(res, 'Falta el precio.');
  const r = await pool.query(
    `insert into costos_servicio_tecnico (servicio_id, descripcion, cantidad, precio_unitario, moneda, catalogo_item_id)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [servicioId, desc.trim(), Number(cantidad) || 1, Number(precio), (mon === 'USD') ? 'USD' : 'UYU', catalogoItemId || null]
  );
  // Si el service estaba marcado "sin costo" y ahora se le carga un costo, deja de aplicar esa marca
  // (ya no es una visita sin cobro).
  await pool.query('update servicios_tecnicos set sin_costo=false where id=$1', [servicioId]);
  // Si el costo se cargó en una visita de mantenimiento (ej: equipo dañado que hay que cambiar), avisamos
  // al grupo de Telegram para que se gestione con el cliente. Si Telegram falla, el costo queda guardado igual.
  if (servicio.contrato_mantenimiento_id) {
    try {
      const cli = servicio.cliente_id ? (await pool.query('select nombre from clientes where id=$1', [servicio.cliente_id])).rows[0] : null;
      const monto = Math.round((Number(cantidad) || 1) * Number(precio));
      enviarTelegram(`🔧 <b>Costo cargado en un mantenimiento</b>\nCliente: ${escapeHtmlSrv(cli ? cli.nombre : 'Cliente')}\nServicio: ${escapeHtmlSrv(servicio.titulo)}\nDetalle: ${escapeHtmlSrv(desc.trim())} x${Number(cantidad) || 1} — ${(mon === 'USD') ? 'USD' : 'UYU'} ${monto} (sin IVA)\nRevisar con el cliente.`).catch(e => console.error('No se pudo avisar el costo de mantenimiento por Telegram:', e.message));
    } catch (e) { console.error('Aviso de costo de mantenimiento:', e.message); }
  }
  ok(res, r.rows[0]);
});
app.delete('/api/costos-servicio/:id', requireStaff, async (req, res) => {
  await pool.query('delete from costos_servicio_tecnico where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* ---- Fotos de la visita de mantenimiento (máx. 5, con nota al pie; salen al final de la orden en PDF) ---- */
app.post('/api/servicios-tecnicos/:id/fotos-visita', requireStaff, async (req, res) => {
  const { dataUrl, nota } = req.body || {};
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'Servicio técnico no encontrado.', 404);
  if (!servicio.checklist_sistemas) return bad(res, 'Las fotos de la visita son solo para turnos de mantenimiento.');
  const actuales = servicio.fotos_visita || [];
  if (actuales.length >= MAX_FOTOS_VISITA) return bad(res, `Ya hay ${MAX_FOTOS_VISITA} fotos cargadas (el máximo por visita).`);
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|png));base64,(.+)$/);
  if (!m) return bad(res, 'La foto tiene que ser JPG o PNG.');
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length || buffer.length > 4 * 1024 * 1024) return bad(res, 'La foto está vacía o pesa demasiado.');
  const fotoId = crypto.randomUUID();
  const path = `servicios/${servicio.id}/fotos-visita/${fotoId}.${m[1] === 'image/png' ? 'png' : 'jpg'}`;
  try { await subirArchivoStorage(path, buffer, m[1]); } catch (e) { return bad(res, 'No se pudo guardar la foto: ' + e.message, 500); }
  const nueva = { id: fotoId, path, mime: m[1], size: buffer.length, nota: String(nota || '').trim().slice(0, 200), fecha: new Date().toISOString() };
  const r = await pool.query('update servicios_tecnicos set fotos_visita=$1 where id=$2 returning *', [JSON.stringify([...actuales, nueva]), servicio.id]);
  ok(res, r.rows[0]);
});
app.put('/api/servicios-tecnicos/:id/fotos-visita/:fotoId', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'No encontrado.', 404);
  const fotos = (servicio.fotos_visita || []).map(f => f.id === req.params.fotoId ? { ...f, nota: String((req.body || {}).nota || '').trim().slice(0, 200) } : f);
  const r = await pool.query('update servicios_tecnicos set fotos_visita=$1 where id=$2 returning *', [JSON.stringify(fotos), servicio.id]);
  ok(res, r.rows[0]);
});
app.delete('/api/servicios-tecnicos/:id/fotos-visita/:fotoId', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'No encontrado.', 404);
  const actuales = servicio.fotos_visita || [];
  const foto = actuales.find(f => f.id === req.params.fotoId);
  if (foto) await eliminarArchivosStorage([foto.path]).catch(e => console.error('No se pudo borrar la foto de la visita de Storage:', e.message));
  const r = await pool.query('update servicios_tecnicos set fotos_visita=$1 where id=$2 returning *', [JSON.stringify(actuales.filter(f => f.id !== req.params.fotoId)), servicio.id]);
  ok(res, r.rows[0]);
});
app.get('/api/servicios-tecnicos/:id/fotos-visita/:fotoId/ver', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select fotos_visita from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  const foto = servicio && (servicio.fotos_visita || []).find(f => f.id === req.params.fotoId);
  if (!foto) return bad(res, 'No encontrada.', 404);
  try {
    const up = await descargarArchivoStorage(foto.path);
    res.setHeader('Content-Type', foto.mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(await up.arrayBuffer()));
  } catch (e) { bad(res, 'No se pudo cargar la foto.', 500); }
});
/* ---- Presupuestos adjuntos: se guardan en el mismo Storage que los adjuntos de mensajes ---- */
app.post('/api/servicios-tecnicos/:id/presupuesto', requireStaff, async (req, res) => {
  const servicioId = req.params.id;
  const { adjuntos } = req.body || {};
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [servicioId])).rows[0];
  if (!servicio) return bad(res, 'Servicio técnico no encontrado.', 404);
  const actuales = servicio.presupuesto_adjuntos || [];
  const nuevos = [];
  for (const a of (adjuntos || [])) {
    try {
      const base64 = (a.dataUrl || '').split(',')[1] || '';
      const mime = (a.dataUrl || '').match(/^data:(.*?);base64,/)?.[1] || 'application/octet-stream';
      const adjId = crypto.randomUUID();
      const path = `servicios/${servicioId}/${adjId}-${nombreParaStorage(a.nombre)}`;
      await subirArchivoStorage(path, Buffer.from(base64, 'base64'), mime);
      nuevos.push({ id: adjId, nombre: a.nombre, mime, size: a.size, path });
    } catch (e) { console.error('Error subiendo presupuesto:', e.message); }
  }
  const r = await pool.query(
    `update servicios_tecnicos set presupuesto_adjuntos=$1 where id=$2 returning *`,
    [JSON.stringify([...actuales, ...nuevos]), servicioId]
  );
  ok(res, await servicioTecnicoConCostos(servicioId));
});
app.delete('/api/servicios-tecnicos/:id/presupuesto/:adjId', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'No encontrado.', 404);
  const actuales = servicio.presupuesto_adjuntos || [];
  const adj = actuales.find(a => a.id === req.params.adjId);
  const restantes = actuales.filter(a => a.id !== req.params.adjId);
  if (adj) await eliminarArchivosStorage([adj.path]).catch(e => console.error('No se pudo borrar el presupuesto de Storage:', e.message));
  await pool.query('update servicios_tecnicos set presupuesto_adjuntos=$1 where id=$2', [JSON.stringify(restantes), req.params.id]);
  ok(res, await servicioTecnicoConCostos(req.params.id));
});
app.get('/api/servicios-tecnicos/:id/presupuesto/:adjId/descargar', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  const adj = servicio && (servicio.presupuesto_adjuntos || []).find(a => a.id === req.params.adjId);
  if (!adj) return bad(res, 'No encontrado.', 404);
  try {
    const upstream = await descargarArchivoStorage(adj.path);
    res.setHeader('Content-Type', adj.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${adj.nombre}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    upstream.pipe(res);
  } catch (e) { bad(res, 'No se pudo descargar el archivo.', 500); }
});
// Manda el presupuesto al cliente para que dé su conformidad. Dos caminos:
//  - Servicio asociado a un ticket: el detalle queda como mensaje en esa conversación y el correo sale con
//    el número de ticket en el asunto (como siempre).
//  - Servicio SIN ticket (un pedido de service que no vino por correo): NO se crea ningún ticket. Sale un
//    correo directo al correo del cliente, con los archivos de presupuesto adjuntos y el link de
//    conformidad, y queda registrada la fecha de envío en el propio servicio. Si el cliente contesta ese
//    correo, entra como un ticket nuevo normal. Cuando aprueba, se avisa por Telegram (ver aprobar).
app.post('/api/servicios-tecnicos/:id/enviar-presupuesto', requireStaff, async (req, res) => {
  const servicio = await servicioTecnicoConCostos(req.params.id);
  if (!servicio) return bad(res, 'No encontrado.', 404);
  if (!servicio.costos.length && !(servicio.presupuesto_adjuntos || []).length) return bad(res, 'Cargá al menos un costo o un archivo de presupuesto antes de enviarlo.');
  let t = null;
  let cliente = null;
  if (servicio.ticket_id) {
    t = (await pool.query('select * from tickets where id=$1', [servicio.ticket_id])).rows[0];
    if (!t) return bad(res, 'El ticket asociado ya no existe.');
  } else {
    cliente = (await pool.query('select * from clientes where id=$1', [servicio.cliente_id])).rows[0];
    if (!cliente) return bad(res, 'El cliente de este servicio técnico ya no existe.');
    if (!cliente.correo || !String(cliente.correo).trim()) return bad(res, 'Este cliente no tiene un correo cargado. Cargalo en su ficha para poder enviarle el presupuesto.');
  }
  // Los precios cargados son sin IVA; acá se suma el 22% (tasa básica en Uruguay) para el total
  // final, salvo que el service tenga el IVA desactivado (cliente que solo pide el comprobante
  // interno, sin factura oficial) — en ese caso el total es directamente el subtotal.
  const IVA_RATE = 0.22;
  const aplicaIva = servicio.aplica_iva !== false;
  const subtotales = {};
  for (const c of servicio.costos) {
    subtotales[c.moneda] = (subtotales[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario);
  }
  const totalesTexto = Object.entries(subtotales).map(([m, sub]) => {
    sub = Math.round(sub);
    if (!aplicaIva) return `${m} ${sub} (sin IVA)`;
    const iva = Math.round(sub * IVA_RATE);
    return `${m} ${sub} + IVA (${m} ${iva}) = ${m} ${sub + iva}`;
  }).join('\n') || 'sin costos cargados';
  const detalleCostos = servicio.costos.map(c => `- ${c.descripcion} x${c.cantidad}: ${c.moneda} ${Math.round(Number(c.cantidad) * Number(c.precio_unitario))}${aplicaIva ? ' + IVA' : ''}`).join('\n');
  // Link directo para dar conformidad SIN tener que entrar al portal: hay clientes que nunca llegan
  // a loguearse ahí, y no queremos que el presupuesto quede trabado por eso.
  let token = servicio.presupuesto_token;
  if (!token) {
    token = crypto.randomUUID();
    await pool.query('update servicios_tecnicos set presupuesto_token=$1 where id=$2', [token, servicio.id]);
  }
  const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
  const linkAprobacion = `${baseUrl}/aprobar-presupuesto/${token}`;
  const adjuntosPresupuesto = servicio.presupuesto_adjuntos || [];
  const fechaAgendadaTxt = fechaAgendadaServicioTexto(servicio);
  const cuerpo = `Te enviamos el presupuesto de "${servicio.titulo}" para tu conformidad.${fechaAgendadaTxt ? `\n\nFecha agendada: ${fechaAgendadaTxt}` : ''}${detalleCostos ? `\n\n${detalleCostos}` : ''}\n\nTotal (precios sin IVA + 22% IVA):\n${totalesTexto}${adjuntosPresupuesto.length ? '\n\nAdjuntamos el/los archivo(s) de presupuesto.' : ''}\n\nPodés dar tu conformidad entrando acá, sin necesidad de loguearte:\n${linkAprobacion}`;

  if (t) {
    await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Presupuesto enviado',$2,true)`,
      [servicio.ticket_id, cuerpo]
    );
    await pool.query('update servicios_tecnicos set presupuesto_enviado=true, presupuesto_enviado_fecha=now(), presupuesto_enviado_a=$2 where id=$1', [servicio.id, t.remitente_email || null]);
    await pool.query('update tickets set actualizado=now() where id=$1', [servicio.ticket_id]);
    const ccs = await collectTicketCCs(servicio.ticket_id);
    await enviarEmailReal({ to: t.remitente_email, cc: ccs, subject: `[${t.numero}] ${t.asunto}`, text: cuerpo, esAutomatico: true, ticketId: servicio.ticket_id });
    return ok(res, await ticketConMensajes(servicio.ticket_id, { conBorrador: true }));
  }

  // Sin ticket: se descargan los archivos de presupuesto para mandarlos adjuntos (el cliente no tiene
  // otro lugar donde verlos, a diferencia de un ticket con portal). Si algo falla, no se marca como enviado.
  const attachments = [];
  for (const adj of adjuntosPresupuesto) {
    try {
      const upstream = await descargarArchivoStorage(adj.path);
      attachments.push({ filename: adj.nombre, content: Buffer.from(await upstream.arrayBuffer()), contentType: adj.mime || undefined });
    } catch (e) {
      console.error('No se pudo adjuntar el presupuesto al correo:', e.message);
      return bad(res, `No se pudo adjuntar el archivo "${adj.nombre}". No se envió nada, probá de nuevo.`, 500);
    }
  }
  // Destinatarios: correo principal + correo de informes (si hay), sin repetir.
  const vistos = new Set();
  const destinatarios = [cliente.correo, cliente.correo_informes]
    .map(x => String(x || '').trim())
    .filter(x => x && !vistos.has(x.toLowerCase()) && vistos.add(x.toLowerCase()));
  const destinatariosTexto = destinatarios.join(', ');
  const enviado = await enviarEmailReal({ to: destinatariosTexto, subject: `Presupuesto: ${servicio.titulo}`, text: cuerpo, attachments, esAutomatico: false });
  if (!enviado) return bad(res, 'No se pudo enviar el correo (revisá la configuración de correo). El presupuesto NO quedó marcado como enviado.', 500);
  await pool.query('update servicios_tecnicos set presupuesto_enviado=true, presupuesto_enviado_fecha=now(), presupuesto_enviado_a=$2 where id=$1', [servicio.id, destinatariosTexto]);
  ok(res, { sinTicket: true, servicio: await servicioTecnicoConCostos(servicio.id) });
});
// Genera (o, si ya existía, devuelve) el comprobante no fiscal de un servicio técnico: número
// correlativo propio (serie A) + todos los datos que necesita el frontend para armar el PDF.
// Es idempotente a propósito: si Federico aprieta el botón de nuevo para el mismo servicio, no se
// gasta un número correlativo nuevo, se reusa el que ya se generó la primera vez.
app.post('/api/servicios-tecnicos/:id/comprobante', requireStaff, async (req, res) => {
  const servicio = await servicioTecnicoConCostos(req.params.id);
  if (!servicio) return bad(res, 'Servicio técnico no encontrado.', 404);
  if (!servicio.costos.length) return bad(res, 'Cargá al menos un costo antes de generar el comprobante.');
  const cliente = (await pool.query('select * from clientes where id=$1', [servicio.cliente_id])).rows[0];
  let comprobante = (await pool.query('select * from comprobantes_servicio_tecnico where servicio_id=$1 order by creado desc limit 1', [servicio.id])).rows[0];
  if (!comprobante) {
    const { correlativo, numero } = await nextComprobanteNumero();
    const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
    comprobante = (await pool.query(
      `insert into comprobantes_servicio_tecnico (servicio_id, numero, correlativo, generado_por) values ($1,$2,$3,$4) returning *`,
      [servicio.id, numero, correlativo, staff ? `${staff.nombre} ${staff.apellido}` : null]
    )).rows[0];
  }
  ok(res, { comprobante, servicio, cliente: cliente || null });
});
/* ---------------- Calendario de reservas (agendado desde un ticket de "Reservas") ---------------- */
app.get('/api/reservas-calendario', requireStaff, async (req, res) => {
  const filas = (await pool.query('select * from reservas_calendario order by fecha_hora desc')).rows;
  ok(res, filas);
});
app.post('/api/reservas-calendario', requireStaff, async (req, res) => {
  const { ticketId, ticketNumero, clienteId, titulo, fecha, horario, servicio, edificio, realizadoPor } = req.body || {};
  if (!titulo || !titulo.trim()) return bad(res, 'Falta el título del evento.');
  if (!fecha) return bad(res, 'Falta la fecha.');
  // El horario ahora es una franja de texto libre (ej. "Turno nocturno"), no una hora exacta —
  // por eso fecha_hora siempre queda a las 00:00 del día elegido, solo para poder ordenar.
  const fechaHora = `${fecha}T00:00:00-03:00`;
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const r = await pool.query(
    `insert into reservas_calendario (ticket_id, ticket_numero, cliente_id, titulo, fecha_hora, horario, servicio, edificio, realizado_por, creado_por)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [ticketId || null, ticketNumero || null, clienteId || null, titulo.trim(), fechaHora, (horario || '').trim() || null, (servicio || '').trim() || null, (edificio || '').trim() || null, (realizadoPor || '').trim() || null, staff ? `${staff.nombre} ${staff.apellido}` : null]
  );
  ok(res, r.rows[0]);
});
app.put('/api/reservas-calendario/:id', requireStaff, async (req, res) => {
  const { titulo, fecha, horario, servicio, edificio, realizadoPor } = req.body || {};
  if (!titulo || !titulo.trim()) return bad(res, 'Falta el título del evento.');
  if (!fecha) return bad(res, 'Falta la fecha.');
  const fechaHora = `${fecha}T00:00:00-03:00`;
  const r = await pool.query(
    `update reservas_calendario set titulo=$1, fecha_hora=$2, horario=$3, servicio=$4, edificio=$5, realizado_por=$6,
      estado=(case when estado='realizada' or estado='cancelada' then estado else 'pendiente' end)
      where id=$7 returning *`,
    [titulo.trim(), fechaHora, (horario || '').trim() || null, (servicio || '').trim() || null, (edificio || '').trim() || null, (realizadoPor || '').trim() || null, req.params.id]
  );
  if (!r.rows[0]) return bad(res, 'Reserva no encontrada.', 404);
  ok(res, r.rows[0]);
});
app.post('/api/reservas-calendario/:id/marcar-realizada', requireStaff, async (req, res) => {
  const r = await pool.query(`update reservas_calendario set estado='realizada' where id=$1 returning *`, [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Reserva no encontrada.', 404);
  ok(res, r.rows[0]);
});
app.post('/api/reservas-calendario/:id/cancelar', requireStaff, async (req, res) => {
  const r = await pool.query(`update reservas_calendario set estado='cancelada' where id=$1 returning *`, [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Reserva no encontrada.', 404);
  ok(res, r.rows[0]);
});
app.delete('/api/reservas-calendario/:id', requireStaff, async (req, res) => {
  const r = await pool.query('delete from reservas_calendario where id=$1 returning id', [req.params.id]);
  if (!r.rows[0]) return bad(res, 'Reserva no encontrada.', 404);
  ok(res, { ok: true });
});
/* ---------------- Pedidos de insumos ----------------
   El técnico pide un insumo desde el servicio técnico; los aprobadores (usuarios con aprueba_insumos)
   reciben Telegram con botones y correo con enlace; el primero que responde decide. Después administración
   carga dónde se compra, cuánto cuesta y si ya está pago; recién ahí el técnico recibe el aviso para retirar.
   IMPORTANTE: el costo del pedido es solo de referencia, NO se convierte solo en costo del servicio (para no
   perder el margen). */
pool.query(`create table if not exists pedidos_insumos (
  id serial primary key,
  servicio_id integer,
  ticket_id uuid,
  cliente_id uuid,
  insumo text not null,
  cantidad numeric not null default 1,
  motivo text,
  urgencia text not null default 'normal',
  foto_path text,
  foto_mime text,
  estado text not null default 'pendiente',
  pedido_por uuid,
  pedido_por_nombre text,
  creado timestamptz not null default now(),
  decidido_por uuid,
  decidido_por_nombre text,
  decidido_fecha timestamptz,
  motivo_rechazo text,
  compra_lugar text,
  compra_direccion text,
  compra_costo numeric,
  compra_moneda text not null default 'UYU',
  compra_pagado boolean not null default false,
  listo_fecha timestamptz,
  retirado_fecha timestamptz
)`).then(() => pool.query(`create table if not exists pedido_insumo_avisos (
  token uuid primary key,
  pedido_id integer not null,
  usuario_id uuid not null,
  chat_id text,
  message_id bigint,
  texto text
)`)).then(() => pool.query('alter table usuarios add column if not exists aprueba_insumos boolean not null default false'))
  .then(() => pool.query(`update usuarios set aprueba_insumos=true
     where lower(email) in ('administracion@borcam.com.uy','dbbritos@gmail.com','f.lema@borcam.com.uy')
       and not exists (select 1 from usuarios where aprueba_insumos)`))
  .catch(e => console.error('No se pudo migrar pedidos_insumos:', e.message));

function insumoMonto(moneda, n) {
  return (moneda === 'USD' ? 'U$S ' : '$ ') + Number(n).toLocaleString('es-UY', { maximumFractionDigits: 2 });
}
function insumoBaseUrl() { return process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || ''; }
async function insumoUsuario(req) {
  return (await pool.query('select id, nombre, apellido, telegram_chat_id, aprueba_insumos from usuarios where id=$1', [req.session.userId])).rows[0];
}
async function insumoPedido(id) {
  return (await pool.query(
    `select p.*, s.titulo as servicio_titulo, s.ticket_numero, c.nombre as cliente_nombre
       from pedidos_insumos p
       left join servicios_tecnicos s on s.id = p.servicio_id
       left join clientes c on c.id = p.cliente_id
      where p.id=$1`, [id])).rows[0];
}
function insumoTextoTelegram(p) {
  const e = escapeHtmlSrv;
  return `📦 <b>Pedido de insumo</b>\n<i>Pidió: ${e(p.pedido_por_nombre || 'técnico')}</i>\n\n<b>${e(p.insumo)}</b> × ${Number(p.cantidad)}\nCliente: ${e(p.cliente_nombre || '—')}\nServicio: ${e(p.servicio_titulo || '—')}${p.motivo ? `\nMotivo: ${e(p.motivo)}` : ''}${p.urgencia === 'bloquea' ? '\n⚠️ <b>Bloquea el trabajo</b>' : ''}${p.foto_path ? '\n📎 1 foto (se ve en la ticketera)' : ''}`;
}
async function tgSeguro(chatId, texto, replyMarkup) {
  try { return await enviarTelegramForzado(chatId, texto, null, replyMarkup); }
  catch (e) { console.error('[insumos] Telegram:', e.message); return null; }
}
async function tgEditarMensaje(chatId, messageId, texto) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId || !messageId) return;
  try {
    await telegramFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: Number(messageId), text: texto, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: [] } })
    });
  } catch (e) { console.error('[insumos] editar Telegram:', e.message); }
}
// Avisa a los aprobadores (Telegram con botones si tienen Telegram vinculado + correo con enlace seguro).
async function insumoNotificarNuevo(p) {
  const aprobadores = (await pool.query('select id, nombre, email, telegram_chat_id from usuarios where aprueba_insumos')).rows;
  const base = insumoBaseUrl();
  const texto = insumoTextoTelegram(p);
  for (const a of aprobadores) {
    if (String(a.id) === String(p.pedido_por)) continue; // si el que pide también aprueba, no se avisa a sí mismo
    const token = crypto.randomUUID();
    let chatId = null, msgId = null;
    if (a.telegram_chat_id) {
      const botones = [[{ text: '✅ Aprobar', callback_data: `ins:a:${p.id}` }, { text: '❌ Rechazar', callback_data: `ins:r:${p.id}` }]];
      if (/^https:\/\//.test(base)) botones.push([{ text: 'Ver en la ticketera', url: base + '/' }]);
      const d = await tgSeguro(a.telegram_chat_id, texto, { inline_keyboard: botones });
      if (d && d.result) { chatId = String(a.telegram_chat_id); msgId = d.result.message_id; }
    }
    await pool.query('insert into pedido_insumo_avisos (token, pedido_id, usuario_id, chat_id, message_id, texto) values ($1,$2,$3,$4,$5,$6)', [token, p.id, a.id, chatId, msgId, texto]);
    if (a.email) {
      const link = `${base}/insumo/${token}`;
      const cuerpo = `${p.pedido_por_nombre || 'Un técnico'} pidió un insumo${p.urgencia === 'bloquea' ? ' (BLOQUEA EL TRABAJO)' : ''}:\n\n${p.insumo} x ${Number(p.cantidad)}\nCliente: ${p.cliente_nombre || '-'}\nServicio: ${p.servicio_titulo || '-'}${p.motivo ? `\nMotivo: ${p.motivo}` : ''}\n\nPara aprobar o rechazar entrá acá (no hace falta loguearse):\n${link}\n\nEl primero que responde decide; los demás reciben el aviso.`;
      enviarEmailReal({ to: a.email, subject: `Pedido de insumo: ${p.insumo}`, text: cuerpo, esAutomatico: true }).catch(e => console.error('[insumos] correo:', e.message));
    }
  }
}
async function insumoAvisarTecnico(p, tipo) {
  const t = (await pool.query('select telegram_chat_id from usuarios where id=$1', [p.pedido_por])).rows[0];
  if (!t || !t.telegram_chat_id) return;
  const e = escapeHtmlSrv;
  const item = `${e(p.insumo)} × ${Number(p.cantidad)}`;
  if (tipo === 'aprobado') await tgSeguro(t.telegram_chat_id, `✅ <b>Te aprobaron el insumo</b>\n${item}\n<i>Aprobó ${e(p.decidido_por_nombre)}</i>\nServicio: ${e(p.servicio_titulo || '—')}\n\nCuando esté pago y listo te aviso para retirarlo.`);
  else if (tipo === 'rechazado') await tgSeguro(t.telegram_chat_id, `❌ <b>Te rechazaron el insumo</b>\n${item}\n<i>Rechazó ${e(p.decidido_por_nombre)}</i>${p.motivo_rechazo ? `\nMotivo: ${e(p.motivo_rechazo)}` : ''}`);
  else if (tipo === 'motivo') await tgSeguro(t.telegram_chat_id, `ℹ️ <b>Motivo del rechazo</b>\n${item}\n${e(p.motivo_rechazo)}`);
  else if (tipo === 'listo') {
    const base = insumoBaseUrl();
    const botones = [[{ text: '📦 Ya lo retiré', callback_data: `ins:ret:${p.id}` }]];
    if (/^https:\/\//.test(base)) botones.push([{ text: 'Ver en la ticketera', url: base + '/' }]);
    await tgSeguro(t.telegram_chat_id, `📍 <b>Listo para retirar</b>\n\n<b>${e(p.insumo)}</b> × ${Number(p.cantidad)}\nLugar: ${e(p.compra_lugar || '—')}${p.compra_direccion ? `\n${e(p.compra_direccion)}` : ''}${p.compra_costo != null ? `\nMonto pagado: <b>${e(insumoMonto(p.compra_moneda, p.compra_costo))}</b>` : ''}\n<i>Servicio: ${e(p.servicio_titulo || '—')}</i>`, { inline_keyboard: botones });
  }
}
// Decide un pedido (aprobar/rechazar). Solo el primero que responde decide: el UPDATE exige estado 'pendiente'.
async function insumoDecidir(pedidoId, usuario, accion, motivo) {
  const nombre = `${usuario.nombre} ${usuario.apellido || ''}`.trim();
  const nuevo = accion === 'aprobar' ? 'aprobado' : 'rechazado';
  const r = await pool.query(
    `update pedidos_insumos set estado=$2, decidido_por=$3, decidido_por_nombre=$4, decidido_fecha=now(), motivo_rechazo=$5
      where id=$1 and estado='pendiente' returning id`,
    [pedidoId, nuevo, usuario.id, nombre, accion === 'rechazar' ? (String(motivo || '').trim().slice(0, 300) || null) : null]);
  if (!r.rows[0]) return { ya: true, pedido: await insumoPedido(pedidoId) };
  const p = await insumoPedido(pedidoId);
  const avisos = (await pool.query('select * from pedido_insumo_avisos where pedido_id=$1 and message_id is not null', [pedidoId])).rows;
  for (const a of avisos) {
    let pie = nuevo === 'aprobado'
      ? `\n\n✅ <b>Aprobado por ${escapeHtmlSrv(nombre)}</b>`
      : `\n\n❌ <b>Rechazado por ${escapeHtmlSrv(nombre)}</b>${p.motivo_rechazo ? `\nMotivo: ${escapeHtmlSrv(p.motivo_rechazo)}` : ''}`;
    if (String(a.usuario_id) === String(usuario.id)) {
      if (nuevo === 'aprobado') pie += '\nCargá dónde y a cuánto se compra desde la ticketera (Dep. Técnico → Pedidos de insumos).';
      else if (!p.motivo_rechazo) pie += '\n<i>Si querés, respondé a este mensaje con el motivo y se lo paso al técnico.</i>';
    }
    await tgEditarMensaje(a.chat_id, a.message_id, a.texto + pie);
  }
  await insumoAvisarTecnico(p, nuevo);
  return { ya: false, pedido: p };
}
async function procesarCallbackInsumo(cb) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  async function responder(texto, alerta) {
    try {
      await telegramFetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ callback_query_id: cb.id, text: texto, show_alert: !!alerta }) });
    } catch (e) { console.error('[insumos] answerCallbackQuery:', e.message); }
  }
  const m = (cb.data || '').match(/^ins:(a|r|ret):(\d+)$/);
  if (!m) { await responder('Acción no reconocida.'); return; }
  try {
    const u = (await pool.query('select id, nombre, apellido, aprueba_insumos from usuarios where telegram_chat_id=$1', [String(cb.from.id)])).rows[0];
    if (!u) { await responder('Tu Telegram no está vinculado a ningún usuario.', true); return; }
    if (m[1] === 'ret') {
      const r = await pool.query(`update pedidos_insumos set estado='retirado', retirado_fecha=now() where id=$1 and estado='listo_retirar' and (pedido_por=$2 or $3) returning id`, [m[2], u.id, !!u.aprueba_insumos]);
      if (!r.rows[0]) { await responder('Este pedido ya no está para retirar.', true); return; }
      if (cb.message) await tgEditarMensaje(cb.message.chat.id, cb.message.message_id, `📦 <b>Retirado</b> por ${escapeHtmlSrv(u.nombre)} ✔️`);
      await responder('📦 Marcado como retirado.');
      return;
    }
    if (!u.aprueba_insumos) { await responder('No tenés permiso para aprobar insumos.', true); return; }
    const res = await insumoDecidir(m[2], u, m[1] === 'a' ? 'aprobar' : 'rechazar', null);
    if (res.ya) { await responder(`Ya lo resolvió ${res.pedido ? res.pedido.decidido_por_nombre : 'otra persona'}.`, true); return; }
    await responder(m[1] === 'a' ? '✅ Aprobado' : '❌ Rechazado');
  } catch (e) {
    console.error('[insumos] callback:', e.message);
    await responder('Ocurrió un error. Probá desde la ticketera.', true);
  }
}
// Si el aprobador responde (citando) el aviso de un pedido que él rechazó, ese texto queda como motivo.
async function insumoProcesarMotivoPorTelegram(msg, staffId) {
  if (!msg.reply_to_message) return false;
  const row = (await pool.query(
    `select p.id from pedido_insumo_avisos a join pedidos_insumos p on p.id=a.pedido_id
      where a.chat_id=$1 and a.message_id=$2 and p.estado='rechazado' and p.decidido_por=$3 and coalesce(p.motivo_rechazo,'')=''`,
    [String(msg.chat.id), msg.reply_to_message.message_id, staffId])).rows[0];
  if (!row) return false;
  await pool.query('update pedidos_insumos set motivo_rechazo=$2 where id=$1', [row.id, String(msg.text || '').trim().slice(0, 300)]);
  const p = await insumoPedido(row.id);
  await insumoAvisarTecnico(p, 'motivo');
  await enviarTelegramA(msg.chat.id, '✅ Listo, le pasé el motivo al técnico.');
  return true;
}
function insumoPublico(p) { const { foto_path, ...resto } = p; return { ...resto, tiene_foto: !!foto_path }; }

app.get('/api/pedidos-insumos', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  const params = [];
  let where = '';
  if (req.query.servicio_id) { params.push(req.query.servicio_id); where = 'where p.servicio_id=$1'; }
  const r = await pool.query(
    `select p.*, s.titulo as servicio_titulo, s.ticket_numero, c.nombre as cliente_nombre
       from pedidos_insumos p
       left join servicios_tecnicos s on s.id = p.servicio_id
       left join clientes c on c.id = p.cliente_id
       ${where} order by p.creado desc limit 500`, params);
  ok(res, { puede_aprobar: !!(u && u.aprueba_insumos), usuario_id: u && u.id, pedidos: r.rows.map(insumoPublico) });
});
// Número que va en el globito del menú: a los aprobadores les marca lo que espera decisión o compra;
// al resto, sus propios pedidos que ya están para retirar.
app.get('/api/pedidos-insumos/contador', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  const r = u && u.aprueba_insumos
    ? await pool.query(`select count(*)::int as n from pedidos_insumos where estado in ('pendiente','aprobado')`)
    : await pool.query(`select count(*)::int as n from pedidos_insumos where estado='listo_retirar' and pedido_por=$1`, [req.session.userId]);
  ok(res, { n: r.rows[0].n });
});
app.post('/api/servicios-tecnicos/:id/insumos', requireStaff, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio) return bad(res, 'Servicio técnico no encontrado.', 404);
  const b = req.body || {};
  const insumo = String(b.insumo || '').trim().slice(0, 200);
  if (!insumo) return bad(res, 'Escribí qué insumo necesitás.');
  const cantidad = Number(b.cantidad) > 0 ? Number(b.cantidad) : 1;
  const urgencia = b.urgencia === 'bloquea' ? 'bloquea' : 'normal';
  const u = await insumoUsuario(req);
  let fotoBuffer = null, fotoMime = null;
  if (b.fotoDataUrl) {
    const m = String(b.fotoDataUrl).match(/^data:(image\/(?:jpeg|png));base64,(.+)$/);
    if (!m) return bad(res, 'La foto tiene que ser JPG o PNG.');
    fotoBuffer = Buffer.from(m[2], 'base64'); fotoMime = m[1];
    if (!fotoBuffer.length || fotoBuffer.length > 5 * 1024 * 1024) return bad(res, 'La foto está vacía o pesa demasiado.');
  }
  const ins = await pool.query(
    `insert into pedidos_insumos (servicio_id, ticket_id, cliente_id, insumo, cantidad, motivo, urgencia, pedido_por, pedido_por_nombre)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [servicio.id, servicio.ticket_id || null, servicio.cliente_id || null, insumo, cantidad, String(b.motivo || '').trim().slice(0, 500) || null, urgencia, u.id, `${u.nombre} ${u.apellido || ''}`.trim()]);
  const id = ins.rows[0].id;
  if (fotoBuffer) {
    const path = `insumos/${id}/${crypto.randomUUID()}.${fotoMime === 'image/png' ? 'png' : 'jpg'}`;
    try { await subirArchivoStorage(path, fotoBuffer, fotoMime); await pool.query('update pedidos_insumos set foto_path=$2, foto_mime=$3 where id=$1', [id, path, fotoMime]); }
    catch (e) { console.error('[insumos] no se pudo guardar la foto:', e.message); }
  }
  const p = await insumoPedido(id);
  insumoNotificarNuevo(p).catch(e => console.error('[insumos] notificar:', e.message));
  ok(res, insumoPublico(p));
});
app.post('/api/pedidos-insumos/:id/decidir', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  if (!u || !u.aprueba_insumos) return bad(res, 'No tenés permiso para aprobar o rechazar pedidos de insumos.', 403);
  const accion = (req.body || {}).accion === 'rechazar' ? 'rechazar' : 'aprobar';
  const r = await insumoDecidir(req.params.id, u, accion, (req.body || {}).motivo);
  if (r.ya) return bad(res, `Este pedido ya lo resolvió ${r.pedido ? r.pedido.decidido_por_nombre : 'otra persona'}.`, 409);
  ok(res, insumoPublico(r.pedido));
});
app.put('/api/pedidos-insumos/:id/compra', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  if (!u || !u.aprueba_insumos) return bad(res, 'No tenés permiso para cargar los datos de compra.', 403);
  const p0 = await insumoPedido(req.params.id);
  if (!p0) return bad(res, 'Pedido no encontrado.', 404);
  if (!['aprobado', 'listo_retirar'].includes(p0.estado)) return bad(res, 'Solo se cargan datos de compra en pedidos aprobados que todavía no se retiraron.');
  const b = req.body || {};
  const lugar = String(b.lugar || '').trim().slice(0, 200);
  const costo = (b.costo === '' || b.costo == null || isNaN(Number(b.costo))) ? null : Number(b.costo);
  const moneda = b.moneda === 'USD' ? 'USD' : 'UYU';
  const pagado = !!b.pagado;
  if (pagado && !lugar) return bad(res, 'Para marcarlo como pagado y avisar al técnico, indicá dónde se retira.');
  if (pagado && costo == null) return bad(res, 'Para marcarlo como pagado, cargá el costo (así el técnico puede verificar lo que le cobran).');
  const nuevoEstado = pagado ? 'listo_retirar' : 'aprobado';
  await pool.query(
    `update pedidos_insumos set compra_lugar=$2, compra_direccion=$3, compra_costo=$4, compra_moneda=$5, compra_pagado=$6, estado=$7,
       listo_fecha = case when $7='listo_retirar' then coalesce(listo_fecha, now()) else null end where id=$1`,
    [p0.id, lugar || null, String(b.direccion || '').trim().slice(0, 300) || null, costo, moneda, pagado, nuevoEstado]);
  const p = await insumoPedido(p0.id);
  if (p0.estado !== 'listo_retirar' && nuevoEstado === 'listo_retirar') insumoAvisarTecnico(p, 'listo').catch(e => console.error('[insumos] aviso listo:', e.message));
  ok(res, insumoPublico(p));
});
app.post('/api/pedidos-insumos/:id/retirado', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  const r = await pool.query(`update pedidos_insumos set estado='retirado', retirado_fecha=now() where id=$1 and estado='listo_retirar' and (pedido_por=$2 or $3) returning id`, [req.params.id, u.id, !!u.aprueba_insumos]);
  if (!r.rows[0]) return bad(res, 'Este pedido no está para retirar (o no es tuyo).');
  ok(res, insumoPublico(await insumoPedido(req.params.id)));
});
app.delete('/api/pedidos-insumos/:id', requireStaff, async (req, res) => {
  const u = await insumoUsuario(req);
  const p = await insumoPedido(req.params.id);
  if (!p) return bad(res, 'Pedido no encontrado.', 404);
  if (p.estado !== 'pendiente') return bad(res, 'Solo se puede cancelar un pedido que todavía no se resolvió.');
  if (String(p.pedido_por) !== String(u.id) && !u.aprueba_insumos) return bad(res, 'Solo quien lo pidió puede cancelarlo.', 403);
  const avisos = (await pool.query('select * from pedido_insumo_avisos where pedido_id=$1 and message_id is not null', [p.id])).rows;
  for (const a of avisos) await tgEditarMensaje(a.chat_id, a.message_id, a.texto + '\n\n🚫 <b>El pedido fue cancelado</b>');
  if (p.foto_path) await eliminarArchivosStorage([p.foto_path]).catch(() => {});
  await pool.query('delete from pedido_insumo_avisos where pedido_id=$1', [p.id]);
  await pool.query('delete from pedidos_insumos where id=$1', [p.id]);
  ok(res, { ok: true });
});
app.get('/api/pedidos-insumos/:id/foto', requireStaff, async (req, res) => {
  const p = (await pool.query('select foto_path, foto_mime from pedidos_insumos where id=$1', [req.params.id])).rows[0];
  if (!p || !p.foto_path) return bad(res, 'Sin foto.', 404);
  try {
    const up = await descargarArchivoStorage(p.foto_path);
    res.setHeader('Content-Type', p.foto_mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(await up.arrayBuffer()));
  } catch (e) { bad(res, 'No se pudo cargar la foto.', 500); }
});
// Página pública (enlace del correo): decide como el usuario dueño de ese enlace, sin necesidad de loguearse.
function insumoPaginaPublica(titulo, cuerpo, barra) {
  return paginaPublicaBorcam(titulo, cuerpo, barra);
}
app.get('/insumo/:token', async (req, res) => {
  const a = /^[0-9a-f-]{36}$/i.test(req.params.token) ? (await pool.query('select * from pedido_insumo_avisos where token=$1', [req.params.token])).rows[0] : null;
  const p = a ? await insumoPedido(a.pedido_id) : null;
  if (!p) return res.status(404).send(paginaPublicaEstado('No encontrado', 'err', 'Pedido no encontrado', 'Puede que se haya cancelado.'));
  const e = escapeHtmlSrv;
  const filas = `<div class="pp-tr"><span>Cantidad</span><b>${Number(p.cantidad)}</b></div><div class="pp-tr"><span>Cliente</span><b>${e(p.cliente_nombre || '—')}</b></div><div class="pp-tr"><span>Servicio</span><b>${e(p.servicio_titulo || '—')}</b></div>${p.motivo ? `<div class="pp-tr"><span>Motivo</span><b>${e(p.motivo)}</b></div>` : ''}`;
  const cab = `<div class="pp-k">Pedido de insumo</div><h1 class="pp-h">${e(p.insumo)} × ${Number(p.cantidad)}</h1><p class="pp-m" style="margin-bottom:8px">Pidió ${e(p.pedido_por_nombre || '')}${p.urgencia === 'bloquea' ? ' · <b style="color:#C0392B">Bloquea el trabajo</b>' : ''}</p>`;
  if (p.estado !== 'pendiente') {
    const txt = p.estado === 'rechazado' ? 'rechazado' : 'aprobado';
    return res.send(paginaPublicaBorcam('Pedido de insumo', `<div class="pp-card">${cab}${filas}</div><div class="pp-card" style="text-align:center"><b>Ya fue ${txt}</b> por ${e(p.decidido_por_nombre || 'otra persona')}.${p.estado === 'aprobado' ? '<p class="pp-m" style="margin-top:6px">Los datos de compra se cargan desde la ticketera.</p>' : ''}</div>`));
  }
  res.send(paginaPublicaBorcam('Pedido de insumo', `<div class="pp-card">${cab}${filas}</div>
    <div class="pp-card"><div class="pp-k">Si lo rechazás</div><textarea id="mot" rows="2" class="pp-ta" style="margin-top:8px" placeholder="Escribí un motivo corto (opcional)"></textarea></div>
    <div class="pp-msg" id="msg"></div>
    <script>async function dec(a){var m=document.getElementById('msg');m.style.color='#5B6B85';m.textContent='Enviando…';document.querySelectorAll('.pp-btn').forEach(function(b){b.disabled=true});try{var r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({accion:a,motivo:document.getElementById('mot').value})});var d=await r.json();if(!r.ok)throw new Error(d.error||'Error');location.reload()}catch(err){m.style.color='#C0392B';m.textContent=err.message;document.querySelectorAll('.pp-btn').forEach(function(b){b.disabled=false})}}</script>`,
    `<button type="button" class="pp-btn ok" onclick="dec('aprobar')">${PP_ICONOS.ok}Aprobar</button><button type="button" class="pp-btn ghost" onclick="dec('rechazar')">Rechazar</button>`));
});
app.post('/insumo/:token', async (req, res) => {
  const a = /^[0-9a-f-]{36}$/i.test(req.params.token) ? (await pool.query('select * from pedido_insumo_avisos where token=$1', [req.params.token])).rows[0] : null;
  if (!a) return bad(res, 'Enlace inválido.', 404);
  const u = (await pool.query('select id, nombre, apellido, aprueba_insumos from usuarios where id=$1', [a.usuario_id])).rows[0];
  if (!u || !u.aprueba_insumos) return bad(res, 'No tenés permiso para resolver este pedido.', 403);
  const r = await insumoDecidir(a.pedido_id, u, (req.body || {}).accion === 'rechazar' ? 'rechazar' : 'aprobar', (req.body || {}).motivo);
  if (r.ya) return bad(res, `Ya lo resolvió ${r.pedido ? r.pedido.decidido_por_nombre : 'otra persona'}.`, 409);
  ok(res, { ok: true });
});

/* ---------------- Notificaciones a Telegram ---------------- */
// Reemplazo de fetch para TODAS las llamadas a api.telegram.org (fix 12/12/2026). Render registraba
// unas 25 veces por día un "fetch failed" sin más datos: eran cortes de red puntuales hacia Telegram.
// Ahora: cada intento tiene un tope de 15 s (mayor que el timeout=0 que usa getUpdates; si algún día
// se usa long polling, ese timeout tiene que quedar por debajo de TELEGRAM_TIMEOUT_MS), si falla la
// red se reintenta una sola vez a los 2 s, y el error final incluye la causa real (ECONNRESET,
// ETIMEDOUT, ENOTFOUND, etc.). Solo reintenta errores de red/tiempo: si Telegram contestó (aunque sea
// con error), se devuelve esa respuesta tal cual, como hacía fetch. Nunca se loguea la URL porque
// lleva el token del bot.
const TELEGRAM_TIMEOUT_MS = 15000;
async function telegramFetch(url, opciones) {
  const metodo = String(url).split('?')[0].split('/').pop() || 'Telegram';
  let ultimoError = null;
  for (let intento = 1; intento <= 2; intento++) {
    try {
      return await fetch(url, { ...(opciones || {}), signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS) });
    } catch (err) {
      ultimoError = err;
      if (intento === 1) await new Promise(r => setTimeout(r, 2000));
    }
  }
  const err = ultimoError || {};
  const causa = err.cause
    ? `${err.cause.code || 'sin código'} - ${err.cause.message || 'sin detalle'}`
    : (err.name === 'TimeoutError' ? `sin respuesta en ${TELEGRAM_TIMEOUT_MS / 1000} s` : 'sin causa informada');
  throw new Error(`Telegram ${metodo} falló tras 2 intentos: ${err.message || 'error desconocido'} (causa: ${causa})`);
}
async function enviarTelegramForzado(chatId, texto, threadId, replyMarkup) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('Falta configurar TELEGRAM_BOT_TOKEN en el servidor.');
  if (!chatId) throw new Error('Falta el Chat ID del grupo de Telegram.');
  const r = await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true, ...(threadId ? { message_thread_id: threadId } : {}), ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
  });
  const data = await r.json();
  if (!data.ok) throw new Error(data.description || 'Error desconocido al enviar a Telegram.');
  return data;
}
// Igual que enviarTelegram (al grupo), pero le agrega un botón "Tomar ticket" y guarda a qué mensaje
// corresponde, para poder sacarle el botón después (ver actualizarBotonTomarEnGrupo).
async function enviarTelegramGrupoConBoton(texto, ticketId) {
  try {
    const c = await getConfig();
    if (!c.telegram_activo || !c.telegram_chat_id) return false;
    const data = await enviarTelegramForzado(c.telegram_chat_id, texto, null, {
      inline_keyboard: [[{ text: '✅ Tomar ticket', callback_data: `tomar:${ticketId}` }]]
    });
    if (data.ok && data.result) {
      await pool.query(
        `insert into telegram_notificaciones_ticket (chat_id, message_id, ticket_id, es_grupo) values ($1,$2,$3,true)`,
        [String(c.telegram_chat_id), data.result.message_id, ticketId]
      );
    }
    return true;
  } catch (e) {
    console.error('Error enviando a Telegram:', e.message);
    return false;
  }
}
// Cuando un ticket se toma (desde la web o desde el botón de Telegram), le saca el botón "Tomar ticket"
// al aviso que se mandó al grupo y avisa ahí mismo quién lo tomó, para que no lo tome otro por error.
async function actualizarBotonTomarEnGrupo(ticketId, staffNombreCompleto) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    const filas = (await pool.query('select chat_id, message_id from telegram_notificaciones_ticket where ticket_id=$1 and es_grupo=true', [ticketId])).rows;
    for (const f of filas) {
      try {
        await telegramFetch(`https://api.telegram.org/bot${token}/editMessageReplyMarkup`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: f.chat_id, message_id: f.message_id, reply_markup: { inline_keyboard: [] } })
        });
        await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: f.chat_id, text: `✅ Tomado por ${staffNombreCompleto}.`, reply_to_message_id: f.message_id })
        });
      } catch (eInterno) { console.error('No se pudo actualizar un aviso puntual de Telegram tras tomar el ticket:', eInterno.message); }
    }
  } catch (e) { console.error('No se pudo actualizar el botón de Telegram tras tomar el ticket:', e.message); }
}
async function enviarTelegram(texto, threadId) {
  try {
    const c = await getConfig();
    if (!c.telegram_activo || !c.telegram_chat_id) return false;
    await enviarTelegramForzado(c.telegram_chat_id, texto, threadId);
    return true;
  } catch (e) {
    console.error('Error enviando a Telegram:', e.message);
    return false;
  }
}
// Crea un tema (sub-chat) nuevo dentro del grupo para un ticket. Si falla (permisos, temas
// no habilitados, etc.) devuelve null y el resto del sistema sigue funcionando sin tema dedicado.
async function crearTemaTelegramParaTicket(chatId, numero, asunto) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return null;
  try {
    const nombre = `${numero} · ${asunto}`.slice(0, 128);
    const r = await telegramFetch(`https://api.telegram.org/bot${token}/createForumTopic`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, name: nombre })
    });
    const data = await r.json();
    if (!data.ok) { console.error('No se pudo crear el tema de Telegram:', data.description); return null; }
    return data.result.message_thread_id;
  } catch (e) { console.error('Error creando tema de Telegram:', e.message); return null; }
}
async function notificarTelegramNuevoTicket(ticket, baseUrl) {
  const textoCompleto = `${ticket.asunto} ${ticket.cuerpoResumen || ''}`.toLowerCase();
  if (textoCompleto.includes('reserva')) return; // los tickets de reserva no se avisan por Telegram
  const link = baseUrl ? `${baseUrl}/?ticket=${ticket.id}` : '';
  const resumen = (ticket.cuerpoResumen || '').slice(0, 220);
  const mensaje =
    `🎫 <b>Nuevo ticket</b> #${escapeHtmlSrv(ticket.numero)}\n` +
    `<b>Asunto:</b> ${escapeHtmlSrv(ticket.asunto)}\n` +
    `<b>De:</b> ${escapeHtmlSrv(ticket.remitenteNombre)} (${escapeHtmlSrv(ticket.remitenteEmail)})\n\n` +
    `${escapeHtmlSrv(resumen)}${(ticket.cuerpoResumen || '').length > 220 ? '…' : ''}` +
    (link ? `\n\n👉 <a href="${link}">Abrir en el sistema</a>` : '');
  await enviarTelegramGrupoConBoton(mensaje, ticket.id);
}
// Envía un mensaje de Telegram a un chat privado específico (no al grupo general)
async function enviarTelegramA(chatId, texto) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return false;
  try {
    const r = await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true })
    });
    const data = await r.json();
    return !!data.ok;
  } catch (e) { console.error('Error enviando Telegram privado:', e.message); return false; }
}
// Igual que enviarTelegramA, pero además recuerda a qué ticket corresponde ese mensaje puntual,
// para que si el técnico lo responde citándolo (Responder), el sistema sepa a qué ticket se refiere.
async function enviarTelegramARegistrado(chatId, texto, ticketId, extra) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return false;
  try {
    const r = await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true, ...(extra || {}) })
    });
    const data = await r.json();
    if (data.ok && data.result && ticketId) {
      await pool.query(
        `insert into telegram_notificaciones_ticket (chat_id, message_id, ticket_id) values ($1,$2,$3)`,
        [String(chatId), data.result.message_id, ticketId]
      );
    }
    return !!data.ok;
  } catch (e) { console.error('Error enviando Telegram privado:', e.message); return false; }
}
// Revisa mensajes privados nuevos que le llegaron al bot, para vincular la cuenta de quien mandó su código
// Responde un ticket exactamente como si se hiciera desde la plataforma: mensaje saliente,
// cambio de estado, aviso de asignación si estaba libre, y envío real por correo al cliente.
async function responderTicketViaTelegram(ticketId, staffId, cuerpo) {
  const t = (await pool.query('select * from tickets where id=$1', [ticketId])).rows[0];
  if (!t) return { ok: false, error: 'No encontré ningún ticket con ese número.' };
  const staff = (await pool.query('select nombre, apellido, firma_html from usuarios where id=$1', [staffId])).rows[0];
  if (!t.asignado_a) {
    await pool.query('update tickets set asignado_a=$1 where id=$2', [staffId, ticketId]);
    const ccsAsig = await collectTicketCCs(ticketId);
    const msgAsig = `Su ticket fue asignado a ${staff.nombre} ${staff.apellido}.`;
    await pool.query(`insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'sistema',$2,$3,true)`, [ticketId, 'Notificación automática', msgAsig]);
    await enviarEmailReal({ to: t.remitente_email, cc: ccsAsig, subject: `[${t.numero}] ${t.asunto}`, text: msgAsig, esAutomatico: true, ticketId });
  }
  const firmaHtml = staff.firma_html || '';
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, firma_html) values ($1,'saliente',$2,$3,$4)`,
    [ticketId, `${staff.nombre} ${staff.apellido}`, cuerpo, firmaHtml]
  );
  if (t.estado === 'Abierto') await pool.query(`update tickets set estado='En progreso' where id=$1`, [ticketId]);
  await pool.query('update tickets set necesita_atencion=false, actualizado=now() where id=$1', [ticketId]);
  const ccs = await collectTicketCCs(ticketId);
  const htmlBody = `<div style="white-space:pre-wrap;font-family:sans-serif;">${cuerpoATextoConBotones(cuerpo)}</div>${firmaHtml ? `<div style="margin-top:16px;">${firmaHtml}</div>` : ''}`;
  await enviarEmailReal({ to: t.remitente_email, cc: ccs, subject: `[${t.numero}] ${t.asunto}`, text: cuerpo, html: htmlBody, ticketId });
  return { ok: true, numero: t.numero };
}
// NOTA (fix bucle Telegram, 25/08/2026): agregamos un candado (telegramPollingEnCurso), igual al que
// ya tenía revisarCasillaReal, para que nunca puedan correr dos revisiones de Telegram al mismo tiempo
// (por ejemplo si durante un redeploy quedan dos instancias del servidor activas unos segundos).
// Sin este candado, dos ejecuciones simultáneas podían leer el mismo offset guardado, recibir el mismo
// update de Telegram, y procesar/responder la misma respuesta dos veces (el bucle del aviso "✅ Respuesta
// enviada al cliente..."). También agregamos el chequeo de c.telegram_activo, que antes faltaba: esta
// función corría siempre sin importar el interruptor de Configuración.
// Procesa un click en el botón "✅ Tomar ticket" del aviso del grupo: identifica al técnico por su
// Telegram vinculado, chequea que el ticket siga libre, y si todo está bien lo asigna (mismo camino
// que tomarlo desde la web). Siempre le contesta al que clickeó con un aviso (popup) de Telegram.
async function procesarCallbackTomarTicket(cb) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  async function responder(texto, showAlert) {
    try {
      await telegramFetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: cb.id, text: texto, show_alert: !!showAlert })
      });
    } catch (e) { console.error('Error respondiendo callback de Telegram:', e.message); }
  }
  console.log(`[DIAGNOSTICO] callback_query recibido de telegram_user_id=${cb.from && cb.from.id}, data="${cb.data}"`);
  const m = (cb.data || '').match(/^tomar:(.+)$/);
  if (!m) { await responder('Acción no reconocida.'); return; }
  const ticketId = m[1];
  try {
    const staffRow = (await pool.query('select id, nombre, apellido from usuarios where telegram_chat_id=$1', [String(cb.from.id)])).rows[0];
    if (!staffRow) {
      console.log(`[DIAGNOSTICO] callback_query: telegram_user_id=${cb.from.id} no tiene ningún usuario vinculado.`);
      await responder('Tu Telegram todavía no está vinculado a ningún usuario del sistema. Vinculalo primero desde "Mi perfil".', true);
      return;
    }
    const t = (await pool.query('select asignado_a from tickets where id=$1', [ticketId])).rows[0];
    if (!t) { await responder('No encontré ese ticket (puede que ya se haya borrado).', true); return; }
    if (t.asignado_a) {
      if (String(t.asignado_a) === String(staffRow.id)) { await responder('Vos ya habías tomado este ticket.'); return; }
      const otro = (await pool.query('select nombre, apellido from usuarios where id=$1', [t.asignado_a])).rows[0];
      await responder(`Ya lo había tomado ${otro ? otro.nombre + ' ' + otro.apellido : 'otro técnico'}.`, true);
      return;
    }
    await asignarTicket(ticketId, staffRow.id);
    console.log(`[DIAGNOSTICO] callback_query: ticket ${ticketId} asignado a ${staffRow.nombre} ${staffRow.apellido} desde Telegram.`);
    await responder(`✅ ¡Listo ${staffRow.nombre}, lo tomaste!`);
  } catch (e) {
    console.error('Error procesando el botón de Tomar ticket de Telegram:', e.message);
    await responder('Ocurrió un error al tomar el ticket. Probá desde la plataforma.', true);
  }
}
let telegramPollingEnCurso = false;
async function revisarTelegramUpdates() {
  if (telegramPollingEnCurso) return;
  telegramPollingEnCurso = true;
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return;
    const c = await getConfig();
    if (!c.telegram_activo) return;
    // NOTA (fix bucle Telegram #2, 25/08/2026): la columna telegram_ultimo_update_id es bigint en
    // Postgres, y la librería pg la devuelve como TEXTO (string), no como número, para no perder
    // precisión. Sin el Number(...) de acá abajo, "814322746" + 1 hacía una concatenación de texto
    // ("8143227461") en vez de una suma real (814322747). Ese offset corrupto nunca coincidía con
    // ningún update real de Telegram, así que Telegram nunca confirmaba nada y reenviaba para
    // siempre el mismo lote de mensajes viejos sin procesar.
    const offset = (Number(c.telegram_ultimo_update_id) || 0) + 1;
    const r = await telegramFetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=0`);
    const data = await r.json();
    console.log(`[DIAGNOSTICO] offset usado=${offset}, guardado_en_bd=${c.telegram_ultimo_update_id}, cantidad_recibida=${data.result ? data.result.length : 0}, ids_recibidos=${data.result ? data.result.map(u => u.update_id).join(',') : '-'}`);
    if (!data.ok || !data.result || !data.result.length) return;
    let maxId = Number(c.telegram_ultimo_update_id) || 0;
    for (const update of data.result) {
      if (update.update_id > maxId) maxId = update.update_id;
      // Guardamos el avance ANTES de procesar: si algo falla abajo, nunca reprocesamos el mismo mensaje en bucle.
      await pool.query('update configuracion set telegram_ultimo_update_id=$1 where id=1', [maxId]);
      try {
        if (update.callback_query) {
          if (/^ins:/.test(update.callback_query.data || '')) await procesarCallbackInsumo(update.callback_query);
          else await procesarCallbackTomarTicket(update.callback_query);
          continue;
        }
        const msg = update.message;
        if (!msg || !msg.text || !msg.chat || msg.chat.type !== 'private' || (msg.from && msg.from.is_bot)) continue;
        const texto = msg.text.trim();
        // 1) ¿Es un código de vinculación?
        const usuario = (await pool.query('select id, nombre from usuarios where telegram_link_code=$1', [texto.toUpperCase()])).rows[0];
        if (usuario) {
          await pool.query('update usuarios set telegram_chat_id=$1, telegram_link_code=null where id=$2', [String(msg.chat.id), usuario.id]);
          await enviarTelegramA(msg.chat.id, `✅ ¡Listo, ${usuario.nombre}! Ya vinculamos tu Telegram. Vas a recibir acá tus avisos, y para responder un ticket alcanza con mantener presionado ese aviso y elegir "Responder" (sin necesitar escribir el número).`);
          continue;
        }
        const staffRow = (await pool.query('select id from usuarios where telegram_chat_id=$1', [String(msg.chat.id)])).rows[0];
        if (!staffRow) {
          await enviarTelegramA(msg.chat.id, '⚠️ Tu Telegram todavía no está vinculado a ningún usuario del sistema. Generá tu código desde "Mi perfil" primero.');
          continue;
        }
        // 1b) ¿Es el motivo de un pedido de insumo que este usuario rechazó desde Telegram?
        if (await insumoProcesarMotivoPorTelegram(msg, staffRow.id)) continue;
        // 2) ¿Está respondiendo (citando) el aviso de un ticket puntual?
        let ticketId = null;
        let cuerpoRespuesta = texto;
        if (msg.reply_to_message) {
          const rel = (await pool.query(
            'select ticket_id from telegram_notificaciones_ticket where chat_id=$1 and message_id=$2',
            [String(msg.chat.id), msg.reply_to_message.message_id]
          )).rows[0];
          if (rel) ticketId = rel.ticket_id;
        }
        // 3) Si no citó nada reconocible, ¿escribió el número a mano? formato: T-2026-13973 mensaje
        if (!ticketId) {
          const m = texto.match(/^#?\s*(T-\d{4}-\d+)[:\s-]+([\s\S]+)$/i);
          if (m) {
            const ticketRow = (await pool.query('select id from tickets where numero=$1', [m[1].toUpperCase()])).rows[0];
            if (!ticketRow) { await enviarTelegramA(msg.chat.id, `⚠️ No encontré ningún ticket con el número ${m[1].toUpperCase()}.`); continue; }
            ticketId = ticketRow.id;
            cuerpoRespuesta = m[2].trim();
          }
        }
        if (!ticketId) {
          await enviarTelegramA(msg.chat.id, 'No reconocí a qué ticket te referís. Mantené presionado el aviso de ese ticket → "Responder", o escribí el número seguido de tu mensaje:\nT-2026-0001 tu mensaje de respuesta');
          continue;
        }
        console.log(`[DIAGNOSTICO] Procesando respuesta de ticket. update_id=${update.update_id}, ticketId=${ticketId}, texto="${cuerpoRespuesta.slice(0,50)}"`);
        const resultado = await responderTicketViaTelegram(ticketId, staffRow.id, cuerpoRespuesta);
        await enviarTelegramA(msg.chat.id, resultado.ok ? `✅ Respuesta enviada al cliente del ticket ${resultado.numero}.` : `⚠️ ${resultado.error}`);
      } catch (eInterno) {
        console.error('Error procesando un mensaje de Telegram puntual (se saltea, no se reintenta):', eInterno.message);
      }
    }
  } catch (e) { console.error('Error revisando mensajes de Telegram:', e.message); }
  finally { telegramPollingEnCurso = false; }
}
// Recorre los tickets asignados sin actividad reciente y manda recordatorios (y escala al grupo si corresponde)
async function revisarSeguimientoTickets() {
  try {
    const c = await getConfig();
    if (c.seguimiento_activo === false) return;
    const diasRecordatorio = c.seguimiento_dias_recordatorio || 2;
    const diasEscalar = c.seguimiento_dias_escalar || 0; // 0 = escalada desactivada
    const repetirDias = c.seguimiento_repetir_dias || diasRecordatorio;
    const stale = (await pool.query(
      `select id, numero, asunto, remitente_nombre, asignado_a, actualizado, ultimo_recordatorio, ultima_escalada
       from tickets
       where asignado_a is not null and estado not in ('Resuelto','Cerrado')
         and actualizado <= now() - ($1 || ' days')::interval`,
      [diasRecordatorio]
    )).rows;
    if (!stale.length) return;
    const usuarios = (await pool.query('select id, nombre, telegram_chat_id from usuarios')).rows;
    const ahora = Date.now();
    const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
    for (const t of stale) {
      const diasSinActividad = Math.floor((ahora - new Date(t.actualizado).getTime()) / 86400000);
      const link = baseUrl ? `${baseUrl}/?ticket=${t.id}` : '';
      const agente = usuarios.find(u => u.id === t.asignado_a);
      const necesitaRecordatorio = !t.ultimo_recordatorio || Math.floor((ahora - new Date(t.ultimo_recordatorio).getTime()) / 86400000) >= repetirDias;
      if (necesitaRecordatorio) {
        if (agente && agente.telegram_chat_id) {
          const ultimoCliente = (await pool.query(
            `select cuerpo from mensajes where ticket_id=$1 and tipo='entrante' order by fecha desc limit 1`, [t.id]
          )).rows[0];
          const consulta = ultimoCliente ? ultimoCliente.cuerpo.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
          const msg = `⏰ <b>Recordatorio de ticket</b>\nEl ticket #${escapeHtmlSrv(t.numero)} "${escapeHtmlSrv(t.asunto)}" está asignado a vos y no tiene actividad hace ${diasSinActividad} día(s).\nCliente: ${escapeHtmlSrv(t.remitente_nombre)}` +
            (consulta ? `\n\n"${escapeHtmlSrv(consulta)}${ultimoCliente.cuerpo.length > 400 ? '…' : ''}"` : '') +
            `${link ? `\n\n👉 <a href="${link}">Abrir ticket</a>` : ''}\n\nRespondé (Responder) este mensaje con tu respuesta para el cliente.`;
          await enviarTelegramARegistrado(agente.telegram_chat_id, msg, t.id);
        }
        await pool.query('update tickets set ultimo_recordatorio=now() where id=$1', [t.id]);
      }
      if (diasEscalar > 0 && diasSinActividad >= diasEscalar) {
        const necesitaEscalada = !t.ultima_escalada || Math.floor((ahora - new Date(t.ultima_escalada).getTime()) / 86400000) >= repetirDias;
        if (necesitaEscalada) {
          const msg = `🚨 <b>Ticket sin resolver hace ${diasSinActividad} días</b>\n#${escapeHtmlSrv(t.numero)} "${escapeHtmlSrv(t.asunto)}"\nAsignado a: ${agente ? escapeHtmlSrv(agente.nombre) : 'sin asignar'}\nCliente: ${escapeHtmlSrv(t.remitente_nombre)}${link ? `\n\n👉 <a href="${link}">Abrir ticket</a>` : ''}`;
          await enviarTelegram(msg);
          await pool.query('update tickets set ultima_escalada=now() where id=$1', [t.id]);
        }
      }
    }
  } catch (e) { console.error('Error en seguimiento de tickets:', e.message); }
}
// Después de la hora configurada, manda al grupo de Telegram un mensaje por cada ticket sin asignar.
// Se repite todos los días, pero como mucho una vez por día.
async function revisarRecordatorioDiarioSinAsignar() {
  try {
    const c = await getConfig();
    if (c.recordatorio_sin_asignar_activo === false) return;
    if (!c.telegram_activo || !c.telegram_chat_id) return;
    const horaConfigurada = c.recordatorio_sin_asignar_hora || '18:00';
    const horaActual = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Montevideo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    if (horaActual < horaConfigurada) return;
    const hoyStr = fechaMontevideoStr(new Date());
    const ultimoStr = c.recordatorio_sin_asignar_ultimo ? new Date(c.recordatorio_sin_asignar_ultimo).toISOString().slice(0, 10) : null;
    if (ultimoStr === hoyStr) return;
    const candidatos = (await pool.query(
      `select id, numero, asunto, remitente_nombre from tickets
       where asignado_a is null and estado not in ('Resuelto','Cerrado')
       order by creado asc`
    )).rows.filter(t => !(t.asunto || '').toLowerCase().includes('reserva'));
    if (candidatos.length) {
      const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
      await enviarTelegram(`📋 <b>Recordatorio de fin del día</b>\nHay ${candidatos.length} ticket(s) sin asignar:`);
      for (const t of candidatos) {
        const link = baseUrl ? `${baseUrl}/?ticket=${t.id}` : '';
        const msg = `🎫 <b>Sin asignar</b> #${escapeHtmlSrv(t.numero)}\n${escapeHtmlSrv(t.asunto)}\nCliente: ${escapeHtmlSrv(t.remitente_nombre)}${link ? `\n\n👉 <a href="${link}">Abrir y tomarlo</a>` : ''}`;
        await enviarTelegram(msg);
      }
    }
    await pool.query('update configuracion set recordatorio_sin_asignar_ultimo=$1 where id=1', [hoyStr]);
  } catch (e) { console.error('Error en recordatorio diario de sin asignar:', e.message); }
}
function escapeHtmlSrv(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Convierte texto plano a HTML para el cuerpo del correo, soportando una sintaxis simple para
// insertar un botón: escribiendo [Texto del botón](https://enlace) en cualquier respuesta
// (incluidas las respuestas predefinidas), queda como un botón real dentro del email.
function cuerpoATextoConBotones(cuerpo) {
  const partes = String(cuerpo ?? '').split(/(\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g);
  return partes.map(parte => {
    const m = parte.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (!m) return escapeHtmlSrv(parte);
    const [, texto, url] = m;
    return `<div style="margin:14px 0;"><a href="${escapeHtmlSrv(url)}" style="display:inline-block;background:linear-gradient(135deg,#1E56C7,#3D7EF0);color:#ffffff;text-decoration:none;font-family:sans-serif;font-weight:600;font-size:14px;padding:12px 24px;border-radius:999px;">${escapeHtmlSrv(texto)}</a></div>`;
  }).join('');
}
/* ---------------- Portal de cliente ---------------- */
// Sube a Storage una lista de adjuntos que llegan como dataUrl en base64 (foto/video elegidos en
// el navegador) y devuelve el array listo para guardar en mensajes.adjuntos. Se usa desde el
// portal de clientes (crear ticket y responder uno existente).
async function procesarAdjuntosBase64(ticketId, adjuntos) {
  const procesados = [];
  for (const a of (adjuntos || [])) {
    try {
      const base64 = (a.dataUrl || '').split(',')[1] || '';
      const mime = (a.dataUrl || '').match(/^data:(.*?);base64,/)?.[1] || 'application/octet-stream';
      const attId = a.id || crypto.randomUUID();
      const path = `${ticketId}/${attId}-${nombreParaStorage(a.nombre)}`;
      await subirArchivoStorage(path, Buffer.from(base64, 'base64'), mime);
      procesados.push({ id: attId, nombre: a.nombre, tipo: a.tipo, mime, size: a.size, path });
    } catch (e) { console.error('Error subiendo adjunto del portal:', e.message); }
  }
  return procesados;
}
app.get('/api/portal/edificios', requireClientePortalOApiKey, async (req, res) => {
  const ids = await idsClienteGestionados(clienteIdDeRequest(req));
  const edificios = (await pool.query('select id, nombre, rol_cliente as "rolCliente" from clientes where id = any($1) order by nombre', [ids])).rows;
  ok(res, edificios);
});
app.post('/api/portal/tickets', requireClientePortalOApiKey, async (req, res) => {
  const asunto = (req.body.asunto || '').trim();
  const cuerpo = (req.body.cuerpo || '').trim();
  if (!asunto || !cuerpo) return bad(res, 'Faltan datos.');
  const clienteIdActual = clienteIdDeRequest(req);
  const ids = await idsClienteGestionados(clienteIdActual);
  // Si la cuenta gestiona más de un edificio, el formulario tiene que decir para cuál es el ticket;
  // si solo gestiona el suyo, usamos ese directamente sin pedirle nada extra.
  const edificioId = ids.length > 1 ? req.body.edificioClienteId : clienteIdActual;
  if (!edificioId || !ids.includes(edificioId)) return bad(res, 'Elegí para qué edificio es el ticket.');
  const cliente = (await pool.query('select * from clientes where id=$1', [edificioId])).rows[0];
  if (!cliente) return bad(res, 'No encontrado', 404);
  const { nombre: remitenteNombre, email: remitenteEmail } = remitenteDeTicketPortal(req, cliente);
  // Categoría, subcategoría y prioridad: solo si el pedido viene por API key (integración externa, como
  // EspacioComún) y el valor existe en las listas del sistema. Si no viene o no es válido, queda "Otro" / "Media"
  // como siempre. El portal web de clientes (sesión) no cambia.
  let categoria = 'Otro', subcategoria = null, prioridad = 'Media';
  if (req.clienteIdExterno) {
    const b = req.body || {};
    if (CATEGORIAS.includes(b.categoria)) categoria = b.categoria;
    if (PRIORIDADES.includes(b.prioridad)) prioridad = b.prioridad;
    if (categoria === 'Soporte Técnico' && (await getSubcategoriasSoporte()).includes(b.subcategoria)) subcategoria = b.subcategoria;
  }
  const numero = await nextTicketNumero();
  const r = await pool.query(
    `insert into tickets (numero, asunto, categoria, subcategoria, prioridad, estado, remitente_nombre, remitente_email, cliente_id, necesita_atencion)
     values ($1,$2,$3,$4,$5,'Abierto',$6,$7,$8,true) returning id`,
    [numero, asunto, categoria, subcategoria, prioridad, remitenteNombre, remitenteEmail, cliente.id]
  );
  const ticketId = r.rows[0].id;
  const adjuntosProcesados = await procesarAdjuntosBase64(ticketId, req.body.adjuntos);
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, adjuntos) values ($1,'entrante',$2,$3,$4)`,
    [ticketId, remitenteNombre, cuerpo, JSON.stringify(adjuntosProcesados)]
  );
  const automatizado = await aplicarAutomatizacionSiCorresponde(ticketId, asunto + ' ' + cuerpo, true);
  await aplicarAvisoFinDeSemana(ticketId);
  await aplicarAvisoFueraHorario(ticketId);
  await notificarTelegramNuevoTicket(
    { id: ticketId, numero, asunto, remitenteNombre, remitenteEmail, cuerpoResumen: cuerpo },
    `${req.protocol}://${req.get('host')}`
  ).catch(e => console.error('Error avisando por Telegram:', e.message));
  ok(res, await ticketConMensajes(ticketId));
});
app.get('/api/portal/perfil', requireCliente, async (req, res) => {
  const c = (await pool.query('select id, nombre, direccion, telefono, correo, contacto_nombre, rol_cliente from clientes where id=$1', [req.session.clienteId])).rows[0];
  if (!c) return bad(res, 'No encontrado', 404);
  ok(res, c);
});
app.put('/api/portal/perfil', requireCliente, async (req, res) => {
  const { telefono, contactoNombre, passwordActual, passwordNueva } = req.body;
  const c = (await pool.query('select * from clientes where id=$1', [req.session.clienteId])).rows[0];
  if (!c) return bad(res, 'No encontrado', 404);
  if (telefono !== undefined || contactoNombre !== undefined) {
    await pool.query('update clientes set telefono=$1, contacto_nombre=$2 where id=$3', [
      telefono !== undefined ? telefono.trim() : c.telefono,
      contactoNombre !== undefined ? contactoNombre.trim() : c.contacto_nombre,
      c.id
    ]);
  }
  if (passwordNueva) {
    if (!passwordActual || !c.portal_password_hash || !bcrypt.compareSync(passwordActual, c.portal_password_hash)) {
      return bad(res, 'La contraseña actual no es correcta.');
    }
    if (passwordNueva.length < 6) return bad(res, 'La contraseña nueva debe tener al menos 6 caracteres.');
    await pool.query('update clientes set portal_password_hash=$1 where id=$2', [bcrypt.hashSync(passwordNueva, 10), c.id]);
  }
  ok(res, { ok: true });
});
app.get('/api/portal/tickets', requireClientePortalOApiKey, async (req, res) => {
  const ids = await idsClienteGestionados(clienteIdDeRequest(req));
  const tickets = (await pool.query(
    `select t.*, c.nombre as edificio_nombre,
       exists(select 1 from servicios_tecnicos s where s.ticket_id = t.id and s.presupuesto_enviado and not coalesce(s.presupuesto_aprobado, false)) as presupuesto_pendiente
     from tickets t left join clientes c on c.id = t.cliente_id
     where t.cliente_id = any($1) order by t.actualizado desc`,
    [ids]
  )).rows;
  ok(res, tickets);
});
app.get('/api/portal/tickets/:id', requireClientePortalOApiKey, async (req, res) => {
  const ids = await idsClienteGestionados(clienteIdDeRequest(req));
  const t = await ticketConMensajes(req.params.id);
  if (!t || !ids.includes(t.cliente_id)) return bad(res, 'No encontrado', 404);
  t.mensajes = t.mensajes.filter(m => m.tipo !== 'nota');
  ok(res, t);
});
app.post('/api/portal/tickets/:id/mensajes', requireClientePortalOApiKey, async (req, res) => {
  const id = req.params.id;
  const cuerpo = (req.body.cuerpo || '').trim();
  if (!cuerpo) return bad(res, 'El mensaje no puede estar vacío.');
  const clienteIdActual = clienteIdDeRequest(req);
  const ids = await idsClienteGestionados(clienteIdActual);
  const t = (await pool.query('select * from tickets where id=$1', [id])).rows[0];
  if (!t || !ids.includes(t.cliente_id)) return bad(res, 'No encontrado', 404);
  // Si la cuenta que responde es la administración (no el propio edificio dueño del ticket),
  // aclaramos quién escribe para que en el hilo quede claro que no fue el edificio directamente.
  const cliente = (await pool.query('select nombre from clientes where id=$1', [clienteIdActual])).rows[0];
  if (t.cliente_id !== clienteIdActual) {
    const edificio = (await pool.query('select nombre from clientes where id=$1', [t.cliente_id])).rows[0];
    cliente.nombre = `${cliente.nombre} (Administración de ${edificio ? edificio.nombre : 'edificio'})`;
  }
  // Respuesta de un residente desde EspacioComún: si viene por API key y el mail coincide con el
  // remitente del ticket, se firma con el nombre del remitente del ticket
  const emailRespuesta = req.clienteIdExterno ? String(req.body.remitenteEmail || '').trim().toLowerCase() : '';
  if (emailRespuesta && emailRespuesta === String(t.remitente_email || '').trim().toLowerCase()) {
    cliente.nombre = t.remitente_nombre || cliente.nombre;
  }
  const adjuntosProcesados = await procesarAdjuntosBase64(id, req.body.adjuntos);
  await pool.query(`insert into mensajes (ticket_id, tipo, autor, cuerpo, adjuntos) values ($1,'entrante',$2,$3,$4)`, [id, cliente.nombre, cuerpo, JSON.stringify(adjuntosProcesados)]);
  await pool.query('update tickets set necesita_atencion=true where id=$1', [id]);
  if (['Resuelto', 'Cerrado', 'Esperando al Cliente'].includes(t.estado)) {
    await pool.query('update tickets set estado=$1 where id=$2', ['Abierto', id]);
    await notificarReaperturaTicket(id).catch(e => console.error('Error avisando reapertura:', e.message));
  }
  await aplicarAutomatizacionSiCorresponde(id, cuerpo);
  await aplicarAvisoFinDeSemana(id);
  await aplicarAvisoFueraHorario(id);
  await pool.query('update tickets set actualizado=now() where id=$1', [id]);
  ok(res, await ticketConMensajes(id));
});
// El cliente da conformidad con un presupuesto ya enviado. Requiere que el servicio esté vinculado a
// un ticket de alguno de los edificios que gestiona la cuenta (propio o los que administra).
app.post('/api/portal/servicios/:id/aprobar', requireCliente, async (req, res) => {
  const servicio = (await pool.query('select * from servicios_tecnicos where id=$1', [req.params.id])).rows[0];
  if (!servicio || !servicio.ticket_id) return bad(res, 'No encontrado', 404);
  const t = (await pool.query('select * from tickets where id=$1', [servicio.ticket_id])).rows[0];
  const ids = await idsClienteGestionados(req.session.clienteId);
  if (!t || !ids.includes(t.cliente_id)) return bad(res, 'No encontrado', 404);
  if (!servicio.presupuesto_enviado) return bad(res, 'Todavía no se envió un presupuesto para este servicio.');
  if (servicio.presupuesto_aprobado) return ok(res, await ticketConMensajes(servicio.ticket_id));
  const cliente = (await pool.query('select nombre from clientes where id=$1', [req.session.clienteId])).rows[0];
  await pool.query(
    `update servicios_tecnicos set presupuesto_aprobado=true, presupuesto_aprobado_fecha=now(), presupuesto_aprobado_ip=$1 where id=$2`,
    [req.ip || null, servicio.id]
  );
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo) values ($1,'sistema',$2,$3)`,
    [servicio.ticket_id, cliente ? cliente.nombre : 'Cliente', `Dio conformidad con el presupuesto de "${servicio.titulo}". Ya se puede avanzar con la tarea.`]
  );
  await pool.query('update tickets set necesita_atencion=true, actualizado=now() where id=$1', [servicio.ticket_id]);
  ok(res, await ticketConMensajes(servicio.ticket_id));
});
// Documentos del edificio: el cliente ve los suyos (cliente_id = el suyo) más los generales
// (cliente_id null, por ejemplo un manual que aplica a todos los edificios).
app.get('/api/portal/documentos', requireCliente, async (req, res) => {
  const ids = await idsDocumentosPortal(req.session.clienteId);
  const docs = (await pool.query(
    `select id, nombre, categoria, mime, size, creado from documentos_edificio
     where cliente_id = any($1) or cliente_id is null order by creado desc`,
    [ids]
  )).rows;
  ok(res, docs);
});
app.get('/api/portal/documentos/:id/descargar', requireCliente, async (req, res) => {
  const ids = await idsDocumentosPortal(req.session.clienteId);
  const doc = (await pool.query('select * from documentos_edificio where id=$1', [req.params.id])).rows[0];
  if (!doc) return bad(res, 'No encontrado', 404);
  if (doc.cliente_id !== null && !ids.includes(doc.cliente_id)) return bad(res, 'No autorizado', 403);
  try {
    const upstream = await descargarArchivoStorage(doc.path);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', doc.mime || 'application/octet-stream');
    res.set('Content-Disposition', `inline; filename="${encodeURIComponent(doc.nombre)}"`);
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
/* ---------------- Documentos del edificio (Servicio Técnico / Encargado) ---------------- */
const CATEGORIAS_DOCUMENTO = ['Acta de servicio', 'Manual', 'Contrato', 'Reglamento', 'Otro'];
app.get('/api/documentos', requireStaff, async (req, res) => {
  const docs = (await pool.query(
    `select d.*, c.nombre as cliente_nombre from documentos_edificio d
     left join clientes c on c.id = d.cliente_id order by d.creado desc`
  )).rows;
  ok(res, docs);
});
app.post('/api/documentos', requireStaff, async (req, res) => {
  const { nombre, categoria, clienteId, dataUrl } = req.body;
  if (!nombre || !dataUrl) return bad(res, 'Faltan datos.');
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const base64 = (dataUrl || '').split(',')[1] || '';
  const mime = (dataUrl || '').match(/^data:(.*?);base64,/)?.[1] || 'application/octet-stream';
  const id = crypto.randomUUID();
  const storagePath = `documentos/${id}-${nombreParaStorage(nombre)}`;
  try {
    const buffer = Buffer.from(base64, 'base64');
    await subirArchivoStorage(storagePath, buffer, mime);
    await pool.query(
      `insert into documentos_edificio (id, cliente_id, nombre, categoria, path, mime, size, subido_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, clienteId || null, nombre, categoria || 'Otro', storagePath, mime, buffer.length, staff ? `${staff.nombre} ${staff.apellido}` : '']
    );
    ok(res, { id });
  } catch (e) {
    bad(res, e.message);
  }
});
app.get('/api/documentos/:id/descargar', requireStaff, async (req, res) => {
  const doc = (await pool.query('select * from documentos_edificio where id=$1', [req.params.id])).rows[0];
  if (!doc) return bad(res, 'No encontrado', 404);
  try {
    const upstream = await descargarArchivoStorage(doc.path);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', doc.mime || 'application/octet-stream');
    res.set('Content-Disposition', `inline; filename="${encodeURIComponent(doc.nombre)}"`);
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.delete('/api/documentos/:id', requireStaff, async (req, res) => {
  const doc = (await pool.query('select path from documentos_edificio where id=$1', [req.params.id])).rows[0];
  if (doc) await eliminarArchivosStorage([doc.path]).catch(e => console.error('No se pudo borrar el documento de Storage:', e.message));
  await pool.query('delete from documentos_edificio where id=$1', [req.params.id]);
  ok(res, { ok: true });
});
/* Aviso de vacaciones / cierre de la oficina: mientras está vigente, reemplaza a los avisos de fin de semana y fuera de horario */
pool.query(`alter table configuracion add column if not exists aviso_vacaciones_activo boolean not null default false,
  add column if not exists aviso_vacaciones_desde text, add column if not exists aviso_vacaciones_regreso text, add column if not exists aviso_vacaciones_mensaje text`)
  .catch(e => console.error('No se pudo migrar el aviso de vacaciones:', e.message));
/* ---------------- Recepción real de correo (IMAP) ---------------- */
function esFinDeSemanaUruguay() {
  const dia = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Montevideo', weekday: 'short' }).format(new Date());
  return dia === 'Sat' || dia === 'Sun';
}
const fechaUY = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const fechaCortaUY = iso => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '');
const diaSemanaUY = iso => new Intl.DateTimeFormat('es-UY', { timeZone: 'UTC', weekday: 'long' }).format(new Date(String(iso).slice(0, 10) + 'T12:00:00Z'));
// Las fechas se guardan como texto AAAA-MM-DD (sin zona horaria, así no se corre un día).
// Vigente desde "desde" (inclusive) hasta el día anterior a "regreso": el día del regreso ya se atiende normal
const fechaAviso = v => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : '');
function vacacionesVigentes(cfg) {
  if (!cfg || !cfg.aviso_vacaciones_activo) return false;
  const hoy = fechaUY(), desde = fechaAviso(cfg.aviso_vacaciones_desde), regreso = fechaAviso(cfg.aviso_vacaciones_regreso);
  return !!regreso && (!desde || hoy >= desde) && hoy < regreso;
}
function textoAvisoVacaciones(cfg) {
  const regreso = fechaAviso(cfg.aviso_vacaciones_regreso);
  const base = (cfg.aviso_vacaciones_mensaje || '').trim() || 'Estamos de vacaciones y nuestra oficina permanece cerrada. Recibimos tu consulta y te responderemos a nuestro regreso, el {regreso}. ¡Gracias por tu paciencia!';
  return base.replace(/\{regreso\}/gi, `${diaSemanaUY(regreso)} ${fechaCortaUY(regreso)}`).replace(/\{desde\}/gi, fechaCortaUY(fechaAviso(cfg.aviso_vacaciones_desde)));
}
// Devuelve true si el aviso de vacaciones está vigente (lo haya mandado ahora o ya lo hubiera mandado antes en este ticket)
async function aplicarAvisoVacaciones(ticketId) {
  const cfg = await getConfig();
  if (!vacacionesVigentes(cfg)) return false;
  const desde = fechaAviso(cfg.aviso_vacaciones_desde) || '1970-01-01';
  const yaEnviado = await pool.query(
    `select 1 from mensajes where ticket_id=$1 and autor='Aviso automático · Vacaciones' and (fecha at time zone 'America/Montevideo')::date >= $2::date limit 1`,
    [ticketId, desde]
  );
  if (yaEnviado.rows.length) return true; // una sola vez por ticket durante el cierre, para no llenar de avisos a quien conversa varios días
  const mensaje = textoAvisoVacaciones(cfg);
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Aviso automático · Vacaciones',$2,true)`,
    [ticketId, mensaje]
  );
  const ctx = await contextoTicket(ticketId);
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: mensaje, esAutomatico: true, ticketId });
  return true;
}
async function aplicarAvisoFinDeSemana(ticketId) {
  if (await aplicarAvisoVacaciones(ticketId)) return; // cierre por vacaciones: este aviso reemplaza a los otros dos
  if (!esFinDeSemanaUruguay()) return;
  const cfg = await getConfig();
  if (cfg.aviso_finde_activo === false) return;
  const yaEnviado = await pool.query(
    `select 1 from mensajes where ticket_id=$1 and autor='Aviso automático · Fin de semana'
     and (fecha at time zone 'America/Montevideo')::date = (now() at time zone 'America/Montevideo')::date
     limit 1`,
    [ticketId]
  );
  if (yaEnviado.rows.length) return;
  const mensaje = cfg.aviso_finde_mensaje || 'Estamos fuera de horario de atención (fin de semana).';
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Aviso automático · Fin de semana',$2,true)`,
    [ticketId, mensaje]
  );
  // OJO: este aviso es solo una cortesía automática ("estamos fuera de horario"), no una respuesta real
  // del equipo a la consulta del cliente. Antes acá se apagaba "necesita_atencion", pero eso hacía que
  // una respuesta genuina del cliente (por ejemplo, a un ticket que se había reabierto) quedara sin la
  // marca "Respondió el cliente" apenas llegaba fuera de horario — que es justo cuando más hace falta
  // no perderla de vista. Se deja la marca prendida: se apaga solo cuando alguien del equipo la atiende.
  const ctx = await contextoTicket(ticketId);
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: mensaje, esAutomatico: true, ticketId });
}
// Lunes a viernes, fuera del horario laboral configurado (ej: antes de las 09:00 o desde las 18:00)
function esFueraDeHorarioLaboral(cfg) {
  const dia = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Montevideo', weekday: 'short' }).format(new Date());
  if (dia === 'Sat' || dia === 'Sun') return false; // los fines de semana ya los cubre el otro aviso
  const horaActual = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Montevideo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  const apertura = cfg.aviso_fuera_horario_inicio || '09:00';
  const cierre = cfg.aviso_fuera_horario_fin || '18:00';
  return horaActual < apertura || horaActual >= cierre;
}
async function aplicarAvisoFueraHorario(ticketId) {
  const cfg = await getConfig();
  if (vacacionesVigentes(cfg)) return;
  if (cfg.aviso_fuera_horario_activo === false) return;
  if (!esFueraDeHorarioLaboral(cfg)) return;
  const yaEnviado = await pool.query(
    `select 1 from mensajes where ticket_id=$1 and autor='Aviso automático · Fuera de horario'
     and (fecha at time zone 'America/Montevideo')::date = (now() at time zone 'America/Montevideo')::date
     limit 1`,
    [ticketId]
  );
  if (yaEnviado.rows.length) return;
  const mensaje = cfg.aviso_fuera_horario_mensaje || 'Estamos fuera de nuestro horario de atención.';
  await pool.query(
    `insert into mensajes (ticket_id, tipo, autor, cuerpo, automatico) values ($1,'saliente','Aviso automático · Fuera de horario',$2,true)`,
    [ticketId, mensaje]
  );
  // Igual que en el aviso de fin de semana: esto es solo una cortesía automática, no una atención real
  // del equipo, así que ya no apaga la marca de "Respondió el cliente" (ver comentario más arriba).
  const ctx = await contextoTicket(ticketId);
  await enviarEmailReal({ to: ctx.remitente_email, cc: ctx.ccs, subject: `[${ctx.numero}] ${ctx.asunto}`, text: mensaje, esAutomatico: true, ticketId });
}
function extraerNumeroTicket(asunto) {
  const m = (asunto || '').match(/\[?(T-\d{4}-\d+)\]?/i);
  return m ? m[1].toUpperCase() : null;
}
// Busca el id de ticket incrustado en los encabezados técnicos de threading del correo (In-Reply-To /
// References), que es donde queda guardado el Message-ID que nosotros generamos al mandar el correo
// (ver generarMessageIdTicket). A diferencia del asunto, estos encabezados casi nunca se pierden ni se
// reescriben, aunque el sistema de correo del que responde le cambie el asunto por completo (por
// ejemplo, administraciones que tienen su propio numerador y pisan el "Re:" con el suyo).
function extraerTicketIdDeEncabezados(parsed) {
  const candidatos = []
    .concat(parsed.inReplyTo || [])
    .concat(parsed.references || []);
  const texto = candidatos.join(' ');
  const m = texto.match(/tk-([0-9a-f-]{36})-/i);
  return m ? m[1] : null;
}
// Una línea "vale como contenido nuevo" si no es una línea citada (">"), ni una línea vacía, ni
// parte de un encabezado típico de reenvío/respuesta (De:/Enviado el:/Para:/Asunto:, guiones,
// "Fulano escribió:", etc). Se usa para decidir si, después de un bloque citado, todavía queda
// algo que el remitente escribió y que no deberíamos perder.
function esLineaDeContenido(l) {
  const t = l.trim();
  if (!t) return false;
  if (/^>{1,}/.test(t)) return false;
  if (/^-{3,}\s*(mensaje original|original message)/i.test(t)) return false;
  if (/^_{5,}$/.test(t)) return false;
  if (/^[-_]{3,}$/.test(t)) return false;
  if (/^(el|on)\s.+(escribió|wrote)\s*:?\s*$/i.test(t)) return false;
  if (/^(de|from|enviado|sent|fecha|date|para|to|cc|asunto|subject):\s*.*/i.test(t)) return false;
  return true;
}
function recortarCitas(texto) {
  const lineas = texto.split('\n');
  let corte = -1;
  for (let i = 0; i < lineas.length; i++) {
    const l = lineas[i].trim();
    let esCorteAqui = false;
    if (/^>{1,}/.test(l)) esCorteAqui = true;
    else if (/^-{3,}\s*(mensaje original|original message)/i.test(l)) esCorteAqui = true;
    else if (/^_{5,}$/.test(l)) esCorteAqui = true;
    else if (/^(el|on)\s.+(escribió|wrote)\s*:?\s*$/i.test(l)) esCorteAqui = true;
    else if (/^(de|from):\s*.+/i.test(l)) {
      const siguientes = lineas.slice(i + 1, i + 5).join('\n');
      if (/^(enviado|sent|fecha|date):/im.test(siguientes) && /^(para|to):/im.test(siguientes)) esCorteAqui = true;
    }
    if (!esCorteAqui) continue;
    // Antes de cortar acá, nos fijamos si más abajo (después de este bloque citado) todavía hay
    // contenido real escrito por el remitente. Si lo hay, no cortamos en este punto — seguimos
    // buscando un punto de corte más adelante, para no perder esa información.
    const quedaContenidoDespues = lineas.slice(i + 1).some(esLineaDeContenido);
    if (quedaContenidoDespues) continue;
    corte = i;
    break;
  }
  if (corte === -1) return texto;
  let resultado = lineas.slice(0, corte);
  while (resultado.length && /^[-_]{3,}$/.test(resultado[resultado.length - 1].trim())) resultado.pop();
  return resultado.join('\n').trim();
}
// Lee automáticamente del cuerpo del correo la fecha de la reserva, según el formato que usa cada
// remitente conocido. Si el remitente no está en la lista, o no encuentra el patrón esperado, devuelve
// null sin romper nada — esos tickets simplemente no entran en la alerta de "por vencer sin agendar".
function extraerFechaReservaDeCorreo(remitenteEmail, textoPlano, htmlCrudo) {
  const email = (remitenteEmail || '').toLowerCase().trim();
  const htmlComoTexto = htmlCrudo ? htmlCrudo.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ') : '';
  const texto = `${textoPlano || ''}\n${htmlComoTexto}`;
  try {
    if (email === 'info@borcam.com.uy') {
      // Reservate: "* Fecha / hora Inicial: 2026-09-03 12:00:00"
      const m = texto.match(/Fecha\s*\/\s*hora\s*Inicial:\s*(\d{4})-(\d{2})-(\d{2})/i);
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    } else if (email === 'notificacion@simplesolutions.com.ar') {
      // Bilu Biarritz: tabla con fila "Fecha" → "02/09/2026" (sin hora exacta, viene aparte en "Horario")
      const m = texto.match(/Fecha\s*[:\s]*\n?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
      if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    }
  } catch (e) { console.error('Error extrayendo fecha de reserva del correo:', e.message); }
  return null;
}
async function procesarCorreoEntrante(parsed) {
  const fromAddr = parsed.from && parsed.from.value && parsed.from.value[0] ? parsed.from.value[0] : null;
  if (!fromAddr) return;
  const remitenteEmail = fromAddr.address;
  const remitenteNombre = fromAddr.name || remitenteEmail;
  // Si el remitente es la propia casilla de soporte o el correo de alguien del equipo, no es un
  // cliente escribiendo: es una respuesta nuestra que volvió a entrar (por ejemplo, un cliente que
  // puso por error a alguien del equipo en copia, y esa persona respondió con "Responder a todos",
  // haciendo que su propia respuesta le llegue de nuevo a la casilla). La ignoramos para no crearla
  // como si fuera un mensaje nuevo del cliente.
  const cfgCorreo = await getConfig();
  const esCasillaPropia = cfgCorreo.casilla_email && remitenteEmail.toLowerCase() === cfgCorreo.casilla_email.toLowerCase();
  const esStaff = !esCasillaPropia && (await pool.query('select 1 from usuarios where lower(email)=$1', [remitenteEmail.toLowerCase()])).rows[0];
  if (esCasillaPropia || esStaff) {
    console.log(`Correo entrante ignorado (viene de una casilla interna, no de un cliente): ${remitenteEmail}`);
    return;
  }
  // Además de sacar al propio remitente de la lista de copia, sacamos también la casilla de soporte
  // (y las direcciones de SMTP/IMAP configuradas, por si difieren): si alguien nos pone en copia por
  // error y esa copia queda guardada en el ticket, la próxima respuesta la iba a volver a incluir en
  // "CC" — y como esa respuesta sale firmada por la propia casilla, terminaba mandándose una copia a
  // sí misma, generando un ida y vuelta infinito.
  const direccionesPropias = [cfgCorreo.casilla_email, cfgCorreo.smtp_usuario, cfgCorreo.imap_usuario]
    .filter(Boolean).map(a => a.toLowerCase());
  const ccOriginal = (parsed.cc && parsed.cc.value ? parsed.cc.value : [])
    .map(x => x.address).filter(Boolean)
    .filter(a => a.toLowerCase() !== remitenteEmail.toLowerCase() && !direccionesPropias.includes(a.toLowerCase()));
  const asunto = parsed.subject || '(sin asunto)';
  // Antes de armar el cuerpo, buscamos si este correo pertenece a un ticket ya existente (por
  // encabezados o por número en el asunto). Esto lo necesitamos ahora, no más abajo, porque de
  // eso depende si tiene sentido "recortar citas" o no (ver más abajo).
  const numeroDetectado = extraerNumeroTicket(asunto);
  const ticketIdDeEncabezados = extraerTicketIdDeEncabezados(parsed);
  let ticketExistente = null;
  if (ticketIdDeEncabezados) {
    ticketExistente = (await pool.query('select * from tickets where id=$1', [ticketIdDeEncabezados])).rows[0];
  }
  if (!ticketExistente && numeroDetectado) {
    ticketExistente = (await pool.query('select * from tickets where numero=$1', [numeroDetectado])).rows[0];
  }
  const textoPlanoCompleto = (parsed.text || '').trim();
  // "recortarCitas" corta todo lo que venga después de una marca de cita (">", "-----Mensaje
  // original-----", "De: / Enviado: / Para: / Asunto:", etc.). La idea era no repetir citas viejas
  // en respuestas a un ticket ya existente, pero con cadenas de varias respuestas anidadas (una
  // respuesta adentro de otra respuesta, adentro del mensaje original) el algoritmo que decide
  // "hasta dónde cortar" se confunde y puede llegar a mezclar o perder contenido real (caso visto
  // con un correo de Administración Galán reenviado con 3 niveles de respuestas). Por eso, por
  // ahora, se DEJA DE USAR: se guarda siempre el texto completo tal cual llega, aunque eso
  // signifique ver más texto citado repetido en tickets con muchas idas y vueltas. La función
  // sigue estando más abajo por si en algún momento conviene volver a activarla.
  const sinCitas = textoPlanoCompleto;
  const textoLimpio = sinCitas.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let cuerpo = textoLimpio;
  let cuerpoHtml = null;
  // Algunos correos HTML (newsletters, avisos de pago con tablas e imágenes) no traen una versión
  // en texto plano propia; el conversor automático arma una a partir del HTML y suele quedar mal
  // (imágenes convertidas en "[https://...]" sueltos, tablas aplastadas en una sola línea). Si
  // detectamos varios de esos "[http...]" seguidos, es señal de que esa conversión salió mal —
  // en ese caso mostramos directamente el HTML original (ya se ve bien, con su tabla y todo) en
  // vez del texto mal convertido.
  const conversionHtmlDeficiente = parsed.html && (textoLimpio.match(/\[https?:\/\//g) || []).length >= 2;
  if (!cuerpo && parsed.html) {
    cuerpoHtml = parsed.html;
    cuerpo = '(Este correo llegó con formato HTML — ver el contenido completo abajo)';
  } else if (!cuerpo) {
    cuerpo = '(mensaje sin texto)';
  } else if (conversionHtmlDeficiente) {
    cuerpoHtml = parsed.html;
    cuerpo = '(Este correo llegó con formato HTML — ver el contenido completo abajo)';
  }
  const adjuntosCrudos = [];
  for (const a of (parsed.attachments || [])) {
    if (a.size > 20 * 1024 * 1024) continue; // se omiten adjuntos muy pesados
    const tipo = a.contentType.startsWith('image/') ? 'imagen' : a.contentType.startsWith('video/') ? 'video' : a.contentType === 'application/pdf' ? 'pdf' : 'archivo';
    adjuntosCrudos.push({ id: crypto.randomUUID(), nombre: a.filename || 'adjunto', tipo, mime: a.contentType, size: a.size, buffer: a.content, cid: a.cid || null });
  }
  async function subirAdjuntosCrudos(ticketId) {
    const resultado = [];
    for (const a of adjuntosCrudos) {
      try {
        const path = `${ticketId}/${a.id}-${nombreParaStorage(a.nombre)}`;
        await subirArchivoStorage(path, a.buffer, a.mime);
        resultado.push({ id: a.id, nombre: a.nombre, tipo: a.tipo, mime: a.mime, size: a.size, path, cid: a.cid });
      } catch (e) { console.error('Error subiendo adjunto de correo real:', e.message); }
    }
    return resultado;
  }
  // Reemplaza las referencias "cid:..." del HTML original por la URL real de cada adjunto ya subido,
  // para que las imágenes/videos incrustados en el cuerpo del correo se vean bien.
  async function corregirReferenciasCid(ticketId, mensajeId, adjuntos) {
    if (!cuerpoHtml) return;
    let htmlCorregido = cuerpoHtml;
    let cambio = false;
    for (const a of adjuntos) {
      if (!a.cid) continue;
      const url = `/api/adjuntos/${ticketId}/${mensajeId}/${a.id}`;
      if (htmlCorregido.includes(`cid:${a.cid}`)) { htmlCorregido = htmlCorregido.split(`cid:${a.cid}`).join(url); cambio = true; }
    }
    if (cambio) await pool.query('update mensajes set cuerpo_html=$1 where id=$2', [htmlCorregido, mensajeId]);
  }
  const ticket = ticketExistente;
  if (ticket) {
    const adjuntos = await subirAdjuntosCrudos(ticket.id);
    const rm = await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, cuerpo_html, adjuntos, cc) values ($1,'entrante',$2,$3,$4,$5,$6) returning id`,
      [ticket.id, remitenteNombre, cuerpo, cuerpoHtml, JSON.stringify(adjuntos), ccOriginal.length ? ccOriginal : null]
    );
    await corregirReferenciasCid(ticket.id, rm.rows[0].id, adjuntos);
    await pool.query('update tickets set necesita_atencion=true where id=$1', [ticket.id]);
    if (['Resuelto', 'Cerrado', 'Esperando al Cliente'].includes(ticket.estado)) {
      await pool.query('update tickets set estado=$1 where id=$2', ['Abierto', ticket.id]);
      await notificarReaperturaTicket(ticket.id).catch(e => console.error('Error avisando reapertura:', e.message));
    }
    await aplicarAutomatizacionSiCorresponde(ticket.id, cuerpo);
    await aplicarAvisoFinDeSemana(ticket.id);
    await aplicarAvisoFueraHorario(ticket.id);
    await pool.query('update tickets set actualizado=now() where id=$1', [ticket.id]);
  } else {
    const numero = await nextTicketNumero();
    // Si el asunto tiene "reserva" y el remitente es uno reconocido, se intenta leer la fecha de la
    // reserva del cuerpo del correo — solo para poder avisar después si queda por vencer sin agendar.
    const fechaReservaDetectada = asunto.toLowerCase().includes('reserva')
      ? extraerFechaReservaDeCorreo(remitenteEmail, textoLimpio, cuerpoHtml)
      : null;
    const r = await pool.query(
      `insert into tickets (numero, asunto, categoria, prioridad, estado, remitente_nombre, remitente_email, fecha_reserva_detectada)
       values ($1,$2,'Otro','Media','Abierto',$3,$4,$5) returning id`,
      [numero, asunto, remitenteNombre, remitenteEmail, fechaReservaDetectada]
    );
    const ticketId = r.rows[0].id;
    const adjuntos = await subirAdjuntosCrudos(ticketId);
    const rm = await pool.query(
      `insert into mensajes (ticket_id, tipo, autor, cuerpo, cuerpo_html, adjuntos, cc) values ($1,'entrante',$2,$3,$4,$5,$6) returning id`,
      [ticketId, remitenteNombre, cuerpo, cuerpoHtml, JSON.stringify(adjuntos), ccOriginal.length ? ccOriginal : null]
    );
    await corregirReferenciasCid(ticketId, rm.rows[0].id, adjuntos);
    await pool.query('update tickets set necesita_atencion=true where id=$1', [ticketId]);
    await aplicarAutomatizacionSiCorresponde(ticketId, asunto + ' ' + cuerpo, true);
    await aplicarAvisoFinDeSemana(ticketId);
    await aplicarAvisoFueraHorario(ticketId);
    const baseUrlAuto = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
    await notificarTelegramNuevoTicket({ id: ticketId, numero, asunto, remitenteNombre, remitenteEmail, cuerpoResumen: cuerpo }, baseUrlAuto);
  }
}
let pollingEnCurso = false;
async function revisarCasillaReal() {
  if (pollingEnCurso) return;
  pollingEnCurso = true;
  try {
    const cfg = await getConfig();
    if (!cfg.correo_activo || !cfg.imap_host || !cfg.imap_usuario || !cfg.imap_pass_enc) return;
    const pass = decrypt(cfg.imap_pass_enc);
    if (!pass) return;
    const client = new ImapFlow({
      host: cfg.imap_host, port: cfg.imap_port || 993, secure: true,
      auth: { user: cfg.imap_usuario, pass }, logger: false
    });
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    let maxUid = cfg.imap_ultimo_uid || 0;
    try {
      // Ojo: en IMAP, pedir "N:*" cuando N es mayor que el último UID NO devuelve vacío: devuelve igual
      // el último mensaje de la casilla. Con source:true eso lo descargaba completo (con adjuntos) cada
      // minuto aunque no hubiera nada nuevo. Por eso primero se consulta el último UID del servidor y
      // solo se hace el fetch si realmente hay correos más nuevos que el último procesado.
      const uidNext = client.mailbox && client.mailbox.uidNext;
      const ultimoEnServidor = uidNext ? uidNext - 1 : null; // null = el servidor no lo informó: se hace el fetch como antes
      if (ultimoEnServidor !== null && ultimoEnServidor < maxUid) {
        console.warn(`IMAP: el último UID del servidor (${ultimoEnServidor}) es menor que el guardado (${maxUid}). ¿Se reinició la casilla?`);
      }
      if (ultimoEnServidor === null || ultimoEnServidor > maxUid) {
        const desde = maxUid + 1;
        // Ojo (causa de un consumo enorme de tráfico en el hosting): "N:*" devuelve SIEMPRE el último correo
        // de la casilla aunque su UID sea menor que N. Si ese fetch pedía el correo completo (source:true),
        // cada minuto se bajaba de nuevo el último correo con todos sus adjuntos. Pasa cuando "uidNext-1" es
        // mayor que el último correo que sigue en la casilla (por ejemplo, se borró o movió el más nuevo).
        // Por eso primero se pide SOLO la lista de UIDs (casi no pesa) y el correo completo se baja
        // únicamente si su UID es realmente nuevo.
        const uidsNuevos = [];
        for await (const m of client.fetch(`${desde}:*`, { uid: true }, { uid: true })) {
          if (m.uid > maxUid) uidsNuevos.push(m.uid);
        }
        uidsNuevos.sort((a, b) => a - b);
        for (const uid of uidsNuevos) {
          const msg = await client.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
          if (!msg || !msg.source) continue;
          console.log(`[IMAP] correo nuevo UID ${uid} descargado (${msg.source.length} bytes)`);
          try {
            const parsed = await simpleParser(msg.source);
            await procesarCorreoEntrante(parsed);
          } catch (e) { console.error('Error procesando un correo:', e.message); }
          if (uid > maxUid) maxUid = uid;
          // Se guarda el avance después de CADA correo (y nunca hacia atrás): si algo se corta a mitad de
          // la vuelta, la siguiente no vuelve a bajar ni a reprocesar lo que ya se hizo.
          try {
            await pool.query('update configuracion set imap_ultimo_uid=$1 where id=1 and (imap_ultimo_uid is null or imap_ultimo_uid < $1)', [maxUid]);
          } catch (e) { console.error('No se pudo guardar el avance de IMAP:', e.message); }
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    if (maxUid > (cfg.imap_ultimo_uid || 0)) {
      await pool.query('update configuracion set imap_ultimo_uid=$1 where id=1', [maxUid]);
    }
  } catch (e) {
    console.error('Error revisando la casilla real:', e.message);
  } finally {
    pollingEnCurso = false;
  }
}
// Revisa la casilla apenas arranca el servidor, y después cada 60 segundos
setTimeout(revisarCasillaReal, 8000);
setInterval(revisarCasillaReal, 60 * 1000);
setTimeout(revisarTelegramUpdates, 5000);
setInterval(revisarTelegramUpdates, 60 * 1000);
setTimeout(revisarSeguimientoTickets, 20000);
setInterval(revisarSeguimientoTickets, 30 * 60 * 1000);
setTimeout(ejecutarRespaldoProgramado, 40000);
setInterval(ejecutarRespaldoProgramado, 6 * 60 * 60 * 1000);
setTimeout(revisarRecordatorioDiarioSinAsignar, 25000);
setInterval(revisarRecordatorioDiarioSinAsignar, 15 * 60 * 1000);
// Recordatorio automático de servicios técnicos agendados: avisa por Telegram cuando falta poco
// (dentro de las próximas 24hs) para un turno que todavía no se marcó como realizado, y no lo
// vuelve a mandar dos veces para el mismo turno (salvo que se reprograme, que resetea el aviso).
async function revisarRecordatoriosServicioTecnico() {
  try {
    const filas = (await pool.query(
      `select s.*, c.nombre as cliente_nombre from servicios_tecnicos s
       left join clientes c on c.id = s.cliente_id
       where s.estado <> 'realizado' and s.recordatorio_enviado = false
         and s.fecha_hora >= now() and s.fecha_hora <= now() + interval '24 hours'`
    )).rows;
    for (const s of filas) {
      const fechaFmt = new Date(s.fecha_hora).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo', hourCycle: 'h23' });
      const texto = `⏰ Recordatorio: servicio técnico "${s.titulo}" — ${s.cliente_nombre || 'sin cliente'} — ${fechaFmt}${s.ticket_numero ? ` (ticket ${s.ticket_numero})` : ''}`;
      await enviarTelegram(texto);
      await pool.query('update servicios_tecnicos set recordatorio_enviado=true where id=$1', [s.id]);
    }
  } catch (e) { console.error('Error revisando recordatorios de servicio técnico:', e.message); }
}
setTimeout(revisarRecordatoriosServicioTecnico, 30000);
setInterval(revisarRecordatoriosServicioTecnico, 30 * 60 * 1000);
// Cierre automático de reservas vencidas: una vez que ya pasó por completo el día de una reserva
// que seguía "pendiente" (no se marcó a mano como realizada ni se canceló), se marca sola como
// "realizada" y se cierra el ticket que la originó — no se borra nada, queda todo guardado y
// visible en la pestaña "Reservas cerradas" para borrarlo a mano si hace falta.
async function revisarReservasVencidas() {
  try {
    const vencidas = (await pool.query(
      `select * from reservas_calendario
       where estado='pendiente'
         and (fecha_hora at time zone 'America/Montevideo')::date < (now() at time zone 'America/Montevideo')::date`
    )).rows;
    for (const r of vencidas) {
      await pool.query(`update reservas_calendario set estado='realizada' where id=$1`, [r.id]);
      if (r.ticket_id) {
        await aplicarCambioEstado(r.ticket_id, 'Cerrado').catch(e => console.error('No se pudo cerrar el ticket de una reserva vencida:', e.message));
      }
    }
    if (vencidas.length) console.log(`Reservas vencidas cerradas automáticamente: ${vencidas.length}`);
  } catch (e) { console.error('Error revisando reservas vencidas:', e.message); }
}
setTimeout(revisarReservasVencidas, 35000);
setInterval(revisarReservasVencidas, 30 * 60 * 1000);
// Generación automática de turnos de mantenimiento: para cada contrato activo, cuando falten 7 días o
// menos para la "próxima fecha", se crea solo el turno de Servicio Técnico (sin ticket ni costos), con
// el checklist de los sistemas del contrato sin marcar, y se calcula la siguiente fecha sumando la
// frecuencia — esto pasa sí o sí, sin esperar a que el turno anterior se haya marcado como realizado.
function nombreSistemasParaTitulo(sistemas) {
  return Array.isArray(sistemas) && sistemas.length ? sistemas.join(', ') : 'Mantenimiento';
}
// Cupo diario de mantenimientos: fijo en 3 (no configurable). Solo cuenta turnos de mantenimiento
// (contrato_mantenimiento_id no nulo) — no afecta turnos de servicio técnico cargados a mano, que
// sí pueden agendarse un fin de semana si hace falta (ej. urgencias). Esto ajusta únicamente la
// fecha real del turno generado; el cálculo teórico de "próxima fecha" del contrato nunca se toca,
// así la cadencia del contrato no se corre con el tiempo.
const CUPO_MANTENIMIENTOS_POR_DIA = 3;
function esFinDeSemana(fecha) {
  const d = fecha.getUTCDay();
  return d === 0 || d === 6;
}
async function proximoDiaHabilConCupo(fechaIdeal) {
  const f = new Date(Date.UTC(fechaIdeal.getUTCFullYear(), fechaIdeal.getUTCMonth(), fechaIdeal.getUTCDate()));
  for (let i = 0; i < 60; i++) {
    if (!esFinDeSemana(f)) {
      const fStr = f.toISOString().slice(0, 10);
      const { rows } = await pool.query(
        `select count(*)::int as c from servicios_tecnicos
         where contrato_mantenimiento_id is not null
           and (fecha_hora at time zone 'America/Montevideo')::date = $1::date`,
        [fStr]
      );
      if (rows[0].c < CUPO_MANTENIMIENTOS_POR_DIA) return fStr;
    }
    f.setUTCDate(f.getUTCDate() + 1);
  }
  return f.toISOString().slice(0, 10); // fallback de seguridad, no debería llegar acá
}
async function revisarContratosMantenimiento() {
  try {
    const contratos = (await pool.query(
      `select * from contratos_mantenimiento
       where activo = true
         and proxima_fecha <= (current_date + interval '7 days')
         and (ultima_generacion is null or ultima_generacion < proxima_fecha)`
    )).rows;
    for (const c of contratos) {
      const cliente = (await pool.query('select nombre from clientes where id=$1', [c.cliente_id])).rows[0];
      const checklist = {};
      for (const s of (c.sistemas || [])) {
        const plantilla = (await pool.query('select * from plantillas_mantenimiento where sistema=$1', [s])).rows[0];
        checklist[s] = checklistDesdePlantilla(plantilla);
      }
      const fechaIdealStr = c.proxima_fecha instanceof Date ? c.proxima_fecha.toISOString().slice(0, 10) : c.proxima_fecha;
      const fechaStr = await proximoDiaHabilConCupo(new Date(fechaIdealStr + 'T00:00:00Z'));
      await pool.query(
        `insert into servicios_tecnicos (cliente_id, titulo, fecha_hora, estado, contrato_mantenimiento_id, checklist_sistemas, frecuencia_mantenimiento_meses)
         values ($1,$2,$3,'pendiente',$4,$5,$6)`,
        [
          c.cliente_id,
          `Mantenimiento: ${nombreSistemasParaTitulo(c.sistemas)}${cliente ? ' — ' + cliente.nombre : ''}`,
          `${fechaStr}T09:00:00-03:00`,
          c.id,
          JSON.stringify(checklist),
          c.frecuencia_meses
        ]
      );
      const siguiente = new Date(c.proxima_fecha);
      siguiente.setMonth(siguiente.getMonth() + c.frecuencia_meses);
      await pool.query(
        'update contratos_mantenimiento set ultima_generacion=$1, proxima_fecha=$2 where id=$3',
        [c.proxima_fecha, siguiente.toISOString().slice(0, 10), c.id]
      );
    }
    if (contratos.length) console.log(`Turnos de mantenimiento generados automáticamente: ${contratos.length}`);
  } catch (e) { console.error('Error revisando contratos de mantenimiento:', e.message); }
}
setTimeout(revisarContratosMantenimiento, 40000);
setInterval(revisarContratosMantenimiento, 30 * 60 * 1000);
// Red de seguridad: si un turno de mantenimiento se marcó como realizado y nadie mandó la orden a
// mano dentro de las 2 horas, se manda sola — así nunca queda un cliente sin recibirla por olvido.
// Fix 12/12/2026: antes el contador sumaba todos los pendientes aunque el envío fallara (por ejemplo,
// clientes sin correo cargado), así que el log decía "mandadas" cuando no había salido ninguna. Ahora
// cuenta solo los envíos que salieron, y los turnos salteados por falta de correo se avisan UNA sola
// vez (por arranque del servidor) en vez de cada 30 minutos.
const turnosSinCorreoYaAvisados = new Set();
async function revisarOrdenesMantenimientoPendientes() {
  try {
    const pendientes = (await pool.query(
      `select id from servicios_tecnicos
       where estado='realizado' and checklist_sistemas is not null
         and orden_mantenimiento_enviada=false
         and firma_fecha is not null and firma_fecha < now() - interval '2 hours'`
    )).rows;
    let enviadas = 0;
    for (const s of pendientes) {
      try {
        await enviarOrdenMantenimientoPorCorreo(s.id);
        enviadas++;
        turnosSinCorreoYaAvisados.delete(String(s.id));
      } catch (e) {
        if (e.message === 'El cliente no tiene un correo cargado.') {
          if (!turnosSinCorreoYaAvisados.has(String(s.id))) {
            turnosSinCorreoYaAvisados.add(String(s.id));
            console.warn(`Orden de mantenimiento del turno ${s.id} salteada: el cliente no tiene correo cargado (no se vuelve a avisar hasta que se cargue o se reinicie el servidor).`);
          }
        } else {
          console.error(`No se pudo mandar automáticamente la orden de mantenimiento del turno ${s.id}:`, e.message);
        }
      }
    }
    if (enviadas) console.log(`Órdenes de mantenimiento mandadas automáticamente (respaldo 2hs): ${enviadas}`);
  } catch (e) { console.error('Error revisando órdenes de mantenimiento pendientes de enviar:', e.message); }
}
setTimeout(revisarOrdenesMantenimientoPendientes, 45000);
setInterval(revisarOrdenesMantenimientoPendientes, 30 * 60 * 1000);
/* ---------------- Descarga protegida de adjuntos (Supabase Storage) ---------------- */
app.get('/api/adjuntos/:ticketId/:mensajeId/:adjuntoId', async (req, res) => {
  if (!req.session || !req.session.type) return res.status(401).json({ error: 'No autenticado' });
  const { ticketId, mensajeId, adjuntoId } = req.params;
  const t = (await pool.query('select cliente_id from tickets where id=$1', [ticketId])).rows[0];
  if (!t) return res.status(404).json({ error: 'No encontrado' });
  if (req.session.type === 'cliente' && t.cliente_id !== req.session.clienteId) return res.status(403).json({ error: 'No autorizado' });
  const m = (await pool.query('select adjuntos from mensajes where id=$1 and ticket_id=$2', [mensajeId, ticketId])).rows[0];
  if (!m) return res.status(404).json({ error: 'No encontrado' });
  const adj = (m.adjuntos || []).find(a => a.id === adjuntoId);
  if (!adj || !adj.path) return res.status(404).json({ error: 'Adjunto no encontrado' });
  try {
    const upstream = await descargarArchivoStorage(adj.path);
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', adj.mime || 'application/octet-stream');
    res.set('Content-Disposition', `inline; filename="${encodeURIComponent(adj.nombre)}"`);
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
/* ---------------- Fallback ---------------- */
/* ---------------- Obras (instalaciones de obra) ----------------
   Seguimiento de una obra completa: etapas con tareas tildables (el avance sale solo), jornadas (qué día se fue,
   quiénes fueron, horas, tareas hechas) y fotos de cada jornada. Solo lo ven los usuarios con "Acceso a Obras";
   ese permiso lo reparte únicamente el administrador de Obras (configuracion.obras_admin_usuario_id, por defecto
   Federico). Se controla acá en el servidor, no solo escondiendo el menú. */
const OBRAS_ADMIN_EMAIL = (process.env.OBRAS_ADMIN_EMAIL || 'f.lema@borcam.com.uy').toLowerCase();
const OBRA_ESTADOS = ['planificada', 'en_curso', 'pausada', 'terminada'];
const OBRA_ETAPAS_BASE = ['Canalización', 'Cableado', 'Montaje', 'Configuración y pruebas', 'Entrega'];
const OBRA_MAX_FOTOS_JORNADA = 12;
const MIGRA_OBRAS = pool.query('alter table usuarios add column if not exists acceso_obras boolean not null default false')
  .then(() => pool.query('alter table configuracion add column if not exists obras_admin_usuario_id uuid references usuarios(id) on delete set null'))
  .then(async () => {
    // Una sola vez: el administrador de Obras arranca siendo Federico y es el único con acceso.
    const c = (await pool.query('select obras_admin_usuario_id from configuracion where id=1')).rows[0];
    if (c && !c.obras_admin_usuario_id) {
      const f = (await pool.query('select id from usuarios where lower(email)=$1', [OBRAS_ADMIN_EMAIL])).rows[0];
      if (f) {
        await pool.query('update configuracion set obras_admin_usuario_id=$1 where id=1', [f.id]);
        await pool.query('update usuarios set acceso_obras=true where id=$1', [f.id]);
      }
    }
  })
  .then(() => pool.query(`create table if not exists obras (
    id uuid primary key default gen_random_uuid(),
    nombre text not null,
    cliente_id uuid references clientes(id) on delete set null,
    direccion text not null default '',
    fecha_inicio date, fecha_fin_estimada date,
    responsable_id uuid references usuarios(id) on delete set null,
    estado text not null default 'planificada',
    notas text not null default '',
    creado timestamptz not null default now(), creado_por text)`))
  .then(() => pool.query(`create table if not exists obra_etapas (
    id uuid primary key default gen_random_uuid(),
    obra_id uuid not null references obras(id) on delete cascade,
    orden int not null default 0, nombre text not null)`))
  .then(() => pool.query(`create table if not exists obra_tareas (
    id uuid primary key default gen_random_uuid(),
    etapa_id uuid not null references obra_etapas(id) on delete cascade,
    obra_id uuid not null references obras(id) on delete cascade,
    orden int not null default 0, texto text not null,
    hecha boolean not null default false, hecha_fecha timestamptz, hecha_por text)`))
  .then(() => pool.query(`create table if not exists obra_jornadas (
    id uuid primary key default gen_random_uuid(),
    obra_id uuid not null references obras(id) on delete cascade,
    etapa_id uuid references obra_etapas(id) on delete set null,
    fecha date not null, hora_inicio text, hora_fin text,
    horas numeric(5,2) not null default 0,
    personas jsonb not null default '[]'::jsonb,
    tareas_realizadas text not null default '', observaciones text not null default '',
    fotos jsonb not null default '[]'::jsonb,
    creado timestamptz not null default now(), creado_por text)`))
  .then(() => pool.query('create index if not exists idx_obra_jornadas_obra on obra_jornadas(obra_id, fecha desc)'))
  .catch(e => console.error('No se pudo migrar Obras:', e.message));

async function esAdminObras(userId) {
  const c = (await pool.query('select obras_admin_usuario_id from configuracion where id=1')).rows[0];
  return !!(c && c.obras_admin_usuario_id && String(c.obras_admin_usuario_id) === String(userId));
}
async function requireObras(req, res, next) {
  try {
    const u = (await pool.query('select acceso_obras from usuarios where id=$1', [req.session.userId])).rows[0];
    if (!u || !u.acceso_obras) return res.status(403).json({ error: 'No tenés acceso al módulo de Obras.' });
    next();
  } catch (e) { res.status(500).json({ error: 'Error validando el acceso a Obras.' }); }
}
async function requireAdminObras(req, res, next) {
  try {
    if (!(await esAdminObras(req.session.userId))) return res.status(403).json({ error: 'Solo el administrador de Obras puede hacer esto.' });
    next();
  } catch (e) { res.status(500).json({ error: 'Error validando el permiso.' }); }
}
const rutaObras = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => { console.error('Obras:', e.message); if (!res.headersSent) bad(res, 'Error interno.', 500); });
const OBRAS_ACC = [requireStaff, requireObras];
const esFechaISO = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const esUuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
function obraHoras(inicio, fin, horas) {
  const re = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (re.test(inicio || '') && re.test(fin || '')) {
    const [a, b] = [inicio, fin].map(h => Number(h.slice(0, 2)) * 60 + Number(h.slice(3)));
    if (b > a) return Math.round(((b - a) / 60) * 100) / 100;
  }
  const n = Number(horas);
  return Number.isFinite(n) && n >= 0 && n <= 24 ? Math.round(n * 100) / 100 : 0;
}
const SQL_OBRA_RESUMEN = `
  select o.id, o.nombre, o.cliente_id, o.direccion, to_char(o.fecha_inicio,'YYYY-MM-DD') as fecha_inicio,
         to_char(o.fecha_fin_estimada,'YYYY-MM-DD') as fecha_fin_estimada, o.responsable_id, o.estado, o.notas, o.creado,
         c.nombre as cliente_nombre, coalesce(nullif(c.correo_informes,''), c.correo) as cliente_correo,
         nullif(trim(coalesce(u.nombre,'') || ' ' || coalesce(u.apellido,'')), '') as responsable_nombre,
         (select count(*)::int from obra_tareas t where t.obra_id = o.id) as total_tareas,
         (select count(*)::int from obra_tareas t where t.obra_id = o.id and t.hecha) as tareas_hechas,
         (select count(*)::int from obra_jornadas j where j.obra_id = o.id) as jornadas,
         (select coalesce(sum(j.horas),0)::float from obra_jornadas j where j.obra_id = o.id) as horas,
         (select to_char(max(j.fecha),'YYYY-MM-DD') from obra_jornadas j where j.obra_id = o.id) as ultima_jornada
  from obras o
  left join clientes c on c.id = o.cliente_id
  left join usuarios u on u.id = o.responsable_id`;
const obraConAvance = r => ({ ...r, avance: r.total_tareas ? Math.round((r.tareas_hechas * 100) / r.total_tareas) : 0 });
function obraCamposValidos(b, parcial) {
  const out = {};
  if (!parcial || b.nombre !== undefined) { const n = String(b.nombre || '').trim(); if (!n) return { error: 'Falta el nombre de la obra.' }; out.nombre = n.slice(0, 200); }
  if (b.clienteId !== undefined) { if (b.clienteId && !esUuid(b.clienteId)) return { error: 'Cliente inválido.' }; out.cliente_id = b.clienteId || null; }
  if (b.direccion !== undefined) out.direccion = String(b.direccion || '').trim().slice(0, 300);
  if (b.fechaInicio !== undefined) { if (b.fechaInicio && !esFechaISO(b.fechaInicio)) return { error: 'Fecha de inicio inválida.' }; out.fecha_inicio = b.fechaInicio || null; }
  if (b.fechaFinEstimada !== undefined) { if (b.fechaFinEstimada && !esFechaISO(b.fechaFinEstimada)) return { error: 'Fecha de fin estimada inválida.' }; out.fecha_fin_estimada = b.fechaFinEstimada || null; }
  if (b.responsableId !== undefined) { if (b.responsableId && !esUuid(b.responsableId)) return { error: 'Responsable inválido.' }; out.responsable_id = b.responsableId || null; }
  if (b.estado !== undefined) { if (!OBRA_ESTADOS.includes(b.estado)) return { error: 'Estado inválido.' }; out.estado = b.estado; }
  if (b.notas !== undefined) out.notas = String(b.notas || '').trim().slice(0, 4000);
  return { campos: out };
}
async function obraDetalle(id) {
  const o = (await pool.query(SQL_OBRA_RESUMEN + ' where o.id = $1', [id])).rows[0];
  if (!o) return null;
  const etapas = (await pool.query('select id, nombre, orden from obra_etapas where obra_id=$1 order by orden, nombre', [id])).rows;
  const tareas = (await pool.query('select id, etapa_id, texto, hecha, hecha_fecha, hecha_por, orden from obra_tareas where obra_id=$1 order by orden, texto', [id])).rows;
  const jornadas = (await pool.query(
    `select id, etapa_id, to_char(fecha,'YYYY-MM-DD') as fecha, hora_inicio, hora_fin, horas::float as horas, personas, tareas_realizadas, observaciones, fotos, creado, creado_por
     from obra_jornadas where obra_id=$1 order by fecha desc, creado desc`, [id])).rows
    .map(j => ({ ...j, fotos: (j.fotos || []).map(f => ({ id: f.id, nota: f.nota || '', fecha: f.fecha })) }));
  const etapasOut = etapas.map(e => {
    const ts = tareas.filter(t => String(t.etapa_id) === String(e.id));
    const js = jornadas.filter(j => String(j.etapa_id) === String(e.id));
    return { ...e, tareas: ts, jornadas: js.length, horas: Math.round(js.reduce((s, j) => s + (j.horas || 0), 0) * 100) / 100,
      avance: ts.length ? Math.round((ts.filter(t => t.hecha).length * 100) / ts.length) : 0 };
  });
  const remitos = (await pool.query(`select ${REMITO_COLS} from obra_remitos where obra_id=$1 order by numero desc`, [id])).rows;
  const previstas = (await pool.query(`select id, to_char(fecha,'YYYY-MM-DD') as fecha, personas, jornada_id from obra_jornadas_previstas where obra_id=$1 order by fecha`, [id])).rows;
  return { obra: obraConAvance(o), etapas: etapasOut, jornadas, remitos, previstas };
}
/* ---------------- Obras: seguimiento automático de partes ----------------
   Jornadas previstas (qué día va quién) + avisos por Telegram a quien debe el parte, escalada al responsable
   de la obra y resumen diario para el administrador de Obras. Quien no es superadmin (instaladores) solo ve las
   obras donde es responsable o figura en alguna jornada prevista, y solo puede cargar partes, tildar tareas y
   hacer remitos; todo lo demás es de gestión. */
const MIGRA_PREVISTAS = MIGRA_OBRAS.then(() => pool.query(`create table if not exists obra_jornadas_previstas (
  id uuid primary key default gen_random_uuid(),
  obra_id uuid not null references obras(id) on delete cascade,
  fecha date not null,
  personas jsonb not null default '[]'::jsonb,
  jornada_id uuid references obra_jornadas(id) on delete set null,
  aviso_cierre_at timestamptz, aviso_noche_at timestamptz, aviso_manana_at timestamptz, aviso_escala_at timestamptz,
  creado timestamptz not null default now(),
  unique (obra_id, fecha))`))
  .then(() => pool.query('alter table configuracion add column if not exists obras_resumen_ultimo date'))
  .then(() => pool.query('alter table configuracion add column if not exists obras_partes_desde date'))
  .catch(e => console.error('No se pudo migrar jornadas previstas:', e.message));
function ahoraMontevideo() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  const fecha = `${g('year')}-${g('month')}-${g('day')}`, min = Number(g('hour')) * 60 + Number(g('minute'));
  return { fecha, min, key: claveFechaMin(fecha, min) };
}
function claveFechaMin(f, min) { const [y, m, d] = f.split('-').map(Number); return Date.UTC(y, m - 1, d) / 60000 + min; }
function sumaDiasFecha(f, n) { const [y, m, d] = f.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
const OBRAS_HORA_CIERRE = 17 * 60 + 30, OBRAS_HORA_NOCHE = 19 * 60, OBRAS_HORA_MANANA = 8 * 60, OBRAS_HORA_ESCALA = 10 * 60, OBRAS_HORA_RESUMEN = 9 * 60, OBRAS_DIAS_SIN_MOVIMIENTO = 5;
/* Visibilidad y permisos dentro de Obras */
const R_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OBRAS_PERMITIDO_NO_GESTOR = [
  ['POST', new RegExp(`^/${R_UUID}/jornadas$`, 'i')], ['PUT', new RegExp(`^/jornadas/${R_UUID}$`, 'i')], ['DELETE', new RegExp(`^/jornadas/${R_UUID}$`, 'i')],
  ['POST', new RegExp(`^/jornadas/${R_UUID}/fotos$`, 'i')], ['DELETE', new RegExp(`^/jornadas/${R_UUID}/fotos/[^/]+$`, 'i')],
  ['POST', new RegExp(`^/${R_UUID}/remitos$`, 'i')], ['POST', new RegExp(`^/remitos/${R_UUID}/(firmar|anular|reenviar)$`, 'i')],
  ['PUT', new RegExp(`^/tareas/${R_UUID}$`, 'i')], ['POST', /^\/parte-dia$/]
];
const OBRAS_TABLA_RECURSO = { etapas: 'obra_etapas', tareas: 'obra_tareas', jornadas: 'obra_jornadas', remitos: 'obra_remitos', previstas: 'obra_jornadas_previstas' };
async function obraIdDeRuta(path) {
  const seg = path.split('/').filter(Boolean);
  if (!seg.length || ['pendientes', 'parte-dia', 'agenda'].includes(seg[0])) return null;
  if (OBRAS_TABLA_RECURSO[seg[0]]) { if (!esUuid(seg[1])) return undefined; const r = (await pool.query(`select obra_id from ${OBRAS_TABLA_RECURSO[seg[0]]} where id=$1`, [seg[1]])).rows[0]; return r ? r.obra_id : undefined; }
  return esUuid(seg[0]) ? seg[0] : undefined;
}
const SQL_OBRA_VISIBLE = `(o.estado <> 'terminada' or o.responsable_id = $1)`;
function obrasContexto(req, res, next) {
  requireStaff(req, res, () => requireObras(req, res, async () => {
    try {
      const u = (await pool.query('select id, es_superadmin from usuarios where id=$1', [req.session.userId])).rows[0];
      req.obrasCtx = { userId: u.id, gestor: !!u.es_superadmin };
      if (req.obrasCtx.gestor) return next();
      if (req.method !== 'GET') {
        const ok = OBRAS_PERMITIDO_NO_GESTOR.some(([m, re]) => m === req.method && re.test(req.path));
        if (!ok) return bad(res, 'No tenés permiso para hacer esto en Obras.', 403);
        if (req.method === 'PUT' && /^\/tareas\//.test(req.path) && Object.keys(req.body || {}).some(k => k !== 'hecha')) return bad(res, 'No tenés permiso para editar tareas.', 403);
      }
      const obraId = await obraIdDeRuta(req.path);
      if (obraId) {
        const v = (await pool.query(`select 1 from obras o where o.id=$2 and ${SQL_OBRA_VISIBLE}`, [u.id, obraId])).rows[0];
        if (!v) return bad(res, 'No tenés acceso a esta obra.', 403);
      }
      next();
    } catch (e) { console.error('Obras permisos:', e.message); bad(res, 'Error validando permisos.', 500); }
  }));
}
app.use('/api/obras', obrasContexto);
/* Alcance de la cotización → etapas y tareas */
const normTxt = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function parsearAlcance(texto) {
  const lineas = String(texto || '').split(/\r?\n/).map(l => l.replace(/^[\s\-*•·]+/, '').trim()).filter(Boolean).slice(0, 300);
  const etapas = []; let actual = null;
  const esEtapa = l => { const sinDos = l.replace(/:$/, '').trim(); return sinDos.length <= 60 && /[A-ZÁÉÍÓÚÑ]/.test(sinDos) && sinDos === sinDos.toUpperCase(); };
  for (const l of lineas) {
    if (esEtapa(l)) { const n = l.replace(/:$/, '').trim(); const nombre = n.charAt(0) + n.slice(1).toLowerCase(); actual = { nombre, tareas: [] }; etapas.push(actual); }
    else { if (!actual) { actual = { nombre: 'General', tareas: [] }; etapas.push(actual); } actual.tareas.push(l.slice(0, 300)); }
  }
  return etapas;
}
async function aplicarAlcance(obraId, texto, limpiarVacias) {
  const parsed = parsearAlcance(texto); let nEtapas = 0, nTareas = 0;
  const existentes = (await pool.query('select id, nombre from obra_etapas where obra_id=$1', [obraId])).rows;
  const usadas = new Set();
  for (const e of parsed) {
    let et = existentes.find(x => normTxt(x.nombre) === normTxt(e.nombre));
    if (!et) {
      const orden = (await pool.query('select coalesce(max(orden),0)+1 as n from obra_etapas where obra_id=$1', [obraId])).rows[0].n;
      et = (await pool.query('insert into obra_etapas (obra_id, orden, nombre) values ($1,$2,$3) returning id, nombre', [obraId, orden, e.nombre])).rows[0]; existentes.push(et); nEtapas++;
    }
    usadas.add(String(et.id));
    const ya = new Set((await pool.query('select texto from obra_tareas where etapa_id=$1', [et.id])).rows.map(r => normTxt(r.texto)));
    let orden = (await pool.query('select coalesce(max(orden),0) as n from obra_tareas where etapa_id=$1', [et.id])).rows[0].n;
    for (const t of e.tareas) { if (ya.has(normTxt(t))) continue; ya.add(normTxt(t)); await pool.query('insert into obra_tareas (etapa_id, obra_id, orden, texto) values ($1,$2,$3,$4)', [et.id, obraId, ++orden, t]); nTareas++; }
  }
  if (limpiarVacias) await pool.query(`delete from obra_etapas e where e.obra_id=$1 and not (e.id = any($2::uuid[])) and not exists (select 1 from obra_tareas t where t.etapa_id=e.id) and not exists (select 1 from obra_jornadas j where j.etapa_id=e.id)`, [obraId, [...usadas]]);
  return { etapas: nEtapas, tareas: nTareas };
}
app.post('/api/obras/:id/alcance', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  if (!(await pool.query('select 1 from obras where id=$1', [req.params.id])).rows[0]) return bad(res, 'Obra no encontrada.', 404);
  const texto = String((req.body || {}).texto || '');
  if (!parsearAlcance(texto).length) return bad(res, 'Pegá al menos una línea del alcance.');
  const r = await aplicarAlcance(req.params.id, texto, !!(req.body || {}).limpiarVacias);
  const d = await obraDetalle(req.params.id); ok(res, { ...d, alcanceCreado: r });
}));
/* Jornadas previstas */
app.post('/api/obras/:id/previstas', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  if (!(await pool.query('select 1 from obras where id=$1', [req.params.id])).rows[0]) return bad(res, 'Obra no encontrada.', 404);
  const b = req.body || {};
  const fechas = [...new Set(Array.isArray(b.fechas) ? b.fechas : [])];
  if (!fechas.length || fechas.length > 62 || !fechas.every(esFechaISO)) return bad(res, 'Elegí entre 1 y 62 fechas válidas.');
  const ids = (Array.isArray(b.usuarioIds) ? b.usuarioIds : []).filter(esUuid).slice(0, 20);
  if (!ids.length) return bad(res, 'Elegí quién va a ir.');
  const us = (await pool.query('select id, nombre, apellido from usuarios where id = any($1::uuid[])', [ids])).rows;
  if (!us.length) return bad(res, 'Usuarios inválidos.');
  const personas = JSON.stringify(us.map(u => ({ usuarioId: u.id, nombre: `${u.nombre} ${u.apellido}` })));
  for (const f of fechas) {
    await pool.query(`insert into obra_jornadas_previstas (obra_id, fecha, personas, jornada_id) values ($1, $2, $3, (select id from obra_jornadas where obra_id=$1 and fecha=$2 limit 1))
      on conflict (obra_id, fecha) do update set personas = excluded.personas where obra_jornadas_previstas.jornada_id is null`, [req.params.id, f, personas]);
  }
  ok(res, await obraDetalle(req.params.id));
}));
app.delete('/api/obras/previstas/:pid', OBRAS_ACC, rutaObras(async (req, res) => {
  const p = esUuid(req.params.pid) ? (await pool.query('select id, obra_id from obra_jornadas_previstas where id=$1', [req.params.pid])).rows[0] : null;
  if (!p) return bad(res, 'Jornada prevista no encontrada.', 404);
  await pool.query('delete from obra_jornadas_previstas where id=$1', [p.id]);
  ok(res, await obraDetalle(p.obra_id));
}));
app.get('/api/obras/previstas/:pid/resumen', OBRAS_ACC, rutaObras(async (req, res) => {
  const p = esUuid(req.params.pid) ? (await pool.query(`select id, obra_id, to_char(fecha,'YYYY-MM-DD') as fecha, personas, jornada_id from obra_jornadas_previstas where id=$1`, [req.params.pid])).rows[0] : null;
  if (!p) return bad(res, 'Esa jornada prevista ya no existe.', 404);
  ok(res, p);
}));
/* ---------------- Parte del día (un parte por instalador y día, sin planificar obras) ----------------
   Cada instalador recibe un aviso al cierre y responde con el parte de las obras donde estuvo o con
   "hoy no trabajé en obra". "Respondió" = hay una fila trabajo/no_trabajo en obra_partes_dia. */
const MIGRA_PARTES_DIA = MIGRA_OBRAS.then(() => pool.query(`create table if not exists obra_partes_dia (
  usuario_id uuid not null references usuarios(id) on delete cascade,
  fecha date not null,
  estado text not null default 'pendiente' check (estado in ('pendiente','trabajo','no_trabajo')),
  respondido_at timestamptz,
  aviso_cierre_at timestamptz, aviso_noche_at timestamptz, aviso_manana_at timestamptz, aviso_escala_at timestamptz,
  creado timestamptz not null default now(),
  primary key (usuario_id, fecha))`))
  .catch(e => console.error('No se pudo migrar partes del día:', e.message));
const esLaborable = f => { const d = new Date(f + 'T12:00:00Z').getUTCDay(); return d >= 1 && d <= 5; };
function siguienteLaborable(f) { let g = sumaDiasFecha(f, 1); while (!esLaborable(g)) g = sumaDiasFecha(g, 1); return g; }
async function marcarParteDia(ids, fecha, estado) {
  const u = [...new Set((ids || []).filter(esUuid))]; if (!u.length || !esFechaISO(fecha)) return;
  await pool.query(`insert into obra_partes_dia (usuario_id, fecha, estado, respondido_at) select id, $2::date, $3, now() from usuarios where id = any($1::uuid[])
    on conflict (usuario_id, fecha) do update set estado = case when excluded.estado = 'trabajo' or obra_partes_dia.estado = 'trabajo' then 'trabajo' else excluded.estado end,
      respondido_at = coalesce(obra_partes_dia.respondido_at, now())`, [u, fecha, estado]);
}
async function instaladoresObras() {
  return (await pool.query(`select u.id, u.nombre, u.apellido, u.telegram_chat_id from usuarios u
    where u.acceso_obras and u.id is distinct from (select obras_admin_usuario_id from configuracion where id=1) order by u.nombre, u.apellido`)).rows;
}
async function partesDesde(hoy) {
  const r = (await pool.query(`select to_char(obras_partes_desde,'YYYY-MM-DD') as d from configuracion where id=1`)).rows[0];
  if (r && r.d) return r.d;
  await pool.query('update configuracion set obras_partes_desde=$1::date where id=1 and obras_partes_desde is null', [hoy]);
  return hoy;
}
function fechaLimiteParte(hoy) { return sumaDiasFecha(hoy, -14); }
app.get('/api/obras/parte-dia', OBRAS_ACC, rutaObras(async (req, res) => {
  const hoy = ahoraMontevideo().fecha, fecha = String(req.query.fecha || hoy), uid = req.obrasCtx.userId;
  if (!esFechaISO(fecha) || fecha > hoy || fecha < fechaLimiteParte(hoy)) return bad(res, 'Solo se pueden cargar partes de los últimos 14 días.');
  const yo = (await pool.query('select id, nombre, apellido from usuarios where id=$1', [uid])).rows[0];
  const row = (await pool.query('select estado from obra_partes_dia where usuario_id=$1 and fecha=$2', [uid, fecha])).rows[0];
  const obras = (await pool.query(SQL_OBRA_RESUMEN + ` where o.estado <> 'terminada'` + (req.obrasCtx.gestor ? '' : ` and ${SQL_OBRA_VISIBLE}`) + ' order by o.nombre', req.obrasCtx.gestor ? [] : [uid])).rows;
  const ids = obras.map(o => o.id);
  const etapas = ids.length ? (await pool.query('select id, obra_id, nombre, orden from obra_etapas where obra_id = any($1::uuid[]) order by orden, nombre', [ids])).rows : [];
  const tareas = ids.length ? (await pool.query('select id, etapa_id, texto, hecha from obra_tareas where obra_id = any($1::uuid[]) order by orden, texto', [ids])).rows : [];
  const mio = JSON.stringify([{ usuarioId: uid }]);
  const agendadas = new Set((await pool.query(`select obra_id from obra_jornadas_previstas where fecha=$1 and personas @> $2::jsonb`, [fecha, mio])).rows.map(r => String(r.obra_id)));
  const cargadas = new Set((await pool.query(`select obra_id from obra_jornadas where fecha=$1 and personas @> $2::jsonb`, [fecha, mio])).rows.map(r => String(r.obra_id)));
  const recientes = {}; (await pool.query(`select obra_id, to_char(max(fecha),'YYYY-MM-DD') as f from obra_jornadas where fecha >= $1::date - 30 and personas @> $2::jsonb group by obra_id`, [fecha, mio])).rows.forEach(r => { recientes[String(r.obra_id)] = r.f; });
  const out = obras.map(o => {
    const es = etapas.filter(e => String(e.obra_id) === String(o.id)).map(e => ({ id: e.id, nombre: e.nombre, tareas: tareas.filter(t => String(t.etapa_id) === String(e.id)).map(t => ({ id: t.id, texto: t.texto, hecha: t.hecha })) }));
    const actual = es.find(e => e.tareas.some(t => !t.hecha)) || es[0] || null;
    return { id: o.id, nombre: o.nombre, cliente: o.cliente_nombre || '', etapas: es, etapaActual: actual ? actual.id : null,
      agendada: agendadas.has(String(o.id)), cargada: cargadas.has(String(o.id)), reciente: recientes[String(o.id)] || null };
  }).sort((a, b) => (b.agendada - a.agendada) || String(b.reciente || '').localeCompare(String(a.reciente || '')) || a.nombre.localeCompare(b.nombre));
  const equipo = (await pool.query(`select id, nombre, apellido from usuarios where acceso_obras and (id = $1 or id is distinct from (select obras_admin_usuario_id from configuracion where id=1)) order by nombre, apellido`, [uid])).rows.map(u => ({ id: u.id, nombre: `${u.nombre} ${u.apellido}` }));
  ok(res, { fecha, hoy, estado: row ? row.estado : 'pendiente', yo: { id: yo.id, nombre: `${yo.nombre} ${yo.apellido}` }, obras: out, equipo });
}));
app.post('/api/obras/parte-dia', OBRAS_ACC, rutaObras(async (req, res) => {
  const hoy = ahoraMontevideo().fecha, b = req.body || {}, fecha = String(b.fecha || hoy);
  if (!esFechaISO(fecha) || fecha > hoy || fecha < fechaLimiteParte(hoy)) return bad(res, 'Fecha inválida.');
  if (b.estado !== 'no_trabajo') return bad(res, 'Estado inválido.');
  await marcarParteDia([req.obrasCtx.userId], fecha, 'no_trabajo');
  const row = (await pool.query('select estado from obra_partes_dia where usuario_id=$1 and fecha=$2', [req.obrasCtx.userId, fecha])).rows[0];
  ok(res, { fecha, estado: row.estado });
}));
/* Agenda opcional: qué obras visita cada instalador en una fecha (usa obra_jornadas_previstas) */
app.get('/api/obras/agenda', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!req.obrasCtx.gestor) return bad(res, 'No tenés permiso para ver la agenda.', 403);
  const fecha = String(req.query.fecha || siguienteLaborable(ahoraMontevideo().fecha));
  if (!esFechaISO(fecha)) return bad(res, 'Fecha inválida.');
  const usuarios = (await instaladoresObras()).map(u => ({ id: u.id, nombre: `${u.nombre} ${u.apellido}`, tiene_telegram: !!u.telegram_chat_id }));
  const obras = (await pool.query(`select id, nombre from obras where estado <> 'terminada' order by nombre`)).rows;
  const asignaciones = {};
  (await pool.query(`select obra_id, personas, jornada_id from obra_jornadas_previstas where fecha=$1`, [fecha])).rows.forEach(p => (p.personas || []).forEach(x => { if (x.usuarioId) (asignaciones[x.usuarioId] = asignaciones[x.usuarioId] || []).push(p.obra_id); }));
  ok(res, { fecha, usuarios, obras, asignaciones });
}));
app.put('/api/obras/agenda', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!req.obrasCtx.gestor) return bad(res, 'No tenés permiso para cambiar la agenda.', 403);
  const b = req.body || {}, hoy = ahoraMontevideo().fecha;
  if (!esFechaISO(b.fecha) || b.fecha < hoy || b.fecha > sumaDiasFecha(hoy, 60)) return bad(res, 'Elegí una fecha entre hoy y los próximos 60 días.');
  const asg = b.asignaciones && typeof b.asignaciones === 'object' ? b.asignaciones : {};
  const uids = Object.keys(asg).filter(esUuid).slice(0, 50);
  const us = uids.length ? (await pool.query('select id, nombre, apellido from usuarios where id = any($1::uuid[])', [uids])).rows : [];
  const valid = new Set((await pool.query(`select id from obras where estado <> 'terminada'`)).rows.map(r => String(r.id)));
  const porObra = new Map();
  (await pool.query('select obra_id, personas from obra_jornadas_previstas where fecha=$1 and jornada_id is null', [b.fecha])).rows
    .forEach(p => porObra.set(String(p.obra_id), (p.personas || []).filter(x => !x.usuarioId || !uids.includes(String(x.usuarioId)))));
  for (const u of us) for (const oid of (Array.isArray(asg[u.id]) ? asg[u.id] : []).map(String)) {
    if (!valid.has(oid)) continue;
    const l = porObra.get(oid) || []; l.push({ usuarioId: u.id, nombre: `${u.nombre} ${u.apellido}` }); porObra.set(oid, l);
  }
  await pool.query('delete from obra_jornadas_previstas where fecha=$1 and jornada_id is null', [b.fecha]);
  for (const [oid, personas] of porObra) if (personas.length) await pool.query(`insert into obra_jornadas_previstas (obra_id, fecha, personas) values ($1,$2,$3) on conflict (obra_id, fecha) do nothing`, [oid, b.fecha, JSON.stringify(personas)]);
  ok(res, { fecha: b.fecha });
}));
/* Tablero */
async function obrasPendientes(hoy, ahoraMin, userId) {
  const desde = await partesDesde(hoy);
  const dias = []; for (let i = 0; i <= 3; i++) { const f = sumaDiasFecha(hoy, -i); if (f >= desde && esLaborable(f) && (f < hoy || ahoraMin >= OBRAS_HORA_CIERRE)) dias.push(f); }
  const insts = userId ? (await instaladoresObras()).filter(u => String(u.id) === String(userId)) : await instaladoresObras();
  if (userId && !insts.length) { const u = (await pool.query('select id, nombre, apellido, telegram_chat_id from usuarios where id=$1', [userId])).rows[0]; if (u) insts.push(u); }
  const filas = insts.length ? (await pool.query(`select usuario_id, to_char(fecha,'YYYY-MM-DD') as fecha, estado,
      (case when aviso_escala_at is not null then 4 when aviso_manana_at is not null then 3 when aviso_noche_at is not null then 2 when aviso_cierre_at is not null then 1 else 0 end) as avisos
    from obra_partes_dia where usuario_id = any($1::uuid[]) and fecha >= $2::date`, [insts.map(u => u.id), sumaDiasFecha(hoy, -4)])).rows : [];
  const jorHoy = insts.length ? (await pool.query(`select j.personas, o.nombre from obra_jornadas j join obras o on o.id=j.obra_id where j.fecha=$1`, [hoy])).rows : [];
  const hoyTabla = insts.map(u => {
    const r = filas.find(x => String(x.usuario_id) === String(u.id) && x.fecha === hoy);
    const obras = [...new Set(jorHoy.filter(j => (j.personas || []).some(p => String(p.usuarioId) === String(u.id))).map(j => j.nombre))];
    return { id: u.id, nombre: `${u.nombre} ${u.apellido}`, tiene_telegram: !!u.telegram_chat_id, estado: r && r.estado !== 'pendiente' ? r.estado : (dias.includes(hoy) ? 'pendiente' : 'espera'), avisos: r ? Number(r.avisos) : 0, obras };
  });
  const atrasados = [];
  for (const f of dias) for (const u of insts) {
    if (f === hoy) continue; const r = filas.find(x => String(x.usuario_id) === String(u.id) && x.fecha === f);
    if (!r || r.estado === 'pendiente') atrasados.push({ usuarioId: u.id, nombre: `${u.nombre} ${u.apellido}`, fecha: f, avisos: r ? Number(r.avisos) : 0 });
  }
  atrasados.sort((a, b) => a.fecha.localeCompare(b.fecha));
  let sinMovimiento = [];
  if (!userId) {
    sinMovimiento = (await pool.query(`select o.id, o.nombre, ($1::date - coalesce((select max(j.fecha) from obra_jornadas j where j.obra_id=o.id), o.fecha_inicio, o.creado::date)) as dias
      from obras o where o.estado='en_curso' and ($1::date - coalesce((select max(j.fecha) from obra_jornadas j where j.obra_id=o.id), o.fecha_inicio, o.creado::date)) >= ${OBRAS_DIAS_SIN_MOVIMIENTO}
        and not exists (select 1 from obra_jornadas_previstas p where p.obra_id=o.id and p.fecha >= $1::date) order by dias desc`, [hoy])).rows.map(r => ({ ...r, dias: Number(r.dias) }));
  }
  return { hoy, personas: userId ? [] : hoyTabla, miEstado: userId && hoyTabla[0] ? hoyTabla[0].estado : null, atrasados, sinMovimiento };
}
app.get('/api/obras/pendientes', OBRAS_ACC, rutaObras(async (req, res) => {
  const a = ahoraMontevideo();
  ok(res, await obrasPendientes(a.fecha, a.min, req.obrasCtx.gestor ? null : req.obrasCtx.userId));
}));
/* Avisos automáticos por Telegram: cierre → recordatorio → mañana siguiente → escalada al administrador de Obras */
let revisandoPartesObras = false;
async function revisarPartesObras() {
  if (revisandoPartesObras) return; revisandoPartesObras = true;
  try {
    const ahora = ahoraMontevideo(); const base = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL || '';
    const etapas = [
      { k: 'cierre', col: 'aviso_cierre_at', due: f => claveFechaMin(f, OBRAS_HORA_CIERRE) }, { k: 'noche', col: 'aviso_noche_at', due: f => claveFechaMin(f, OBRAS_HORA_NOCHE) },
      { k: 'manana', col: 'aviso_manana_at', due: f => claveFechaMin(siguienteLaborable(f), OBRAS_HORA_MANANA) }, { k: 'escala', col: 'aviso_escala_at', due: f => claveFechaMin(siguienteLaborable(f), OBRAS_HORA_ESCALA) }];
    const admin = (await pool.query('select u.id, u.telegram_chat_id from configuracion c join usuarios u on u.id = c.obras_admin_usuario_id where c.id=1')).rows[0];
    const insts = await instaladoresObras();
    const desde = await partesDesde(ahora.fecha);
    const fechas = [sumaDiasFecha(ahora.fecha, -4), sumaDiasFecha(ahora.fecha, -3), sumaDiasFecha(ahora.fecha, -2), sumaDiasFecha(ahora.fecha, -1), ahora.fecha].filter(f => f >= desde && esLaborable(f));
    for (const f of fechas) {
      if (ahora.key < etapas[0].due(f)) continue;
      for (const u of insts) await pool.query(`insert into obra_partes_dia (usuario_id, fecha) values ($1,$2) on conflict do nothing`, [u.id, f]);
      const filas = (await pool.query(`select * from obra_partes_dia where fecha=$1 and estado='pendiente' and aviso_escala_at is null and usuario_id = any($2::uuid[])`, [f, insts.map(u => u.id)])).rows;
      for (const p of filas) {
        const debidas = etapas.filter(e => !p[e.col] && ahora.key >= e.due(f));
        if (!debidas.length) continue;
        const objetivo = debidas[debidas.length - 1];
        await pool.query(`update obra_partes_dia set ${debidas.map(e => `${e.col}=now()`).join(', ')} where usuario_id=$1 and fecha=$2`, [p.usuario_id, f]);
        if (ahora.key > etapas[3].due(f) + 72 * 60) continue; // muy vieja: se marca y no se insiste
        const u = insts.find(x => String(x.id) === String(p.usuario_id)); if (!u) continue;
        const fechaTxt = f.split('-').reverse().join('/'), esHoy = f === ahora.fecha;
        const nombre = `${u.nombre} ${u.apellido}`;
        if (objetivo.k !== 'escala') {
          const texto = objetivo.k === 'cierre' ? `📋 <b>Hola ${escapeHtmlServer(u.nombre)}, ¿dónde trabajaste hoy?</b>\nCompletá el parte del día (1 minuto) o avisá que hoy no trabajaste en obra.`
            : objetivo.k === 'noche' ? `⏰ Recordatorio: todavía falta tu parte del ${esHoy ? 'día de hoy' : fechaTxt}.`
            : `⚠️ Ayer (${fechaTxt}) quedó sin cargar tu parte. Completalo antes de arrancar, mientras te acordás.`;
          const extra = base.startsWith('https://') ? { reply_markup: { inline_keyboard: [[{ text: '📝 Completar parte del día', url: `${base}/?parte=${f}` }], [{ text: esHoy ? 'Hoy no trabajé en obra' : 'Ese día no trabajé en obra', url: `${base}/?parte=${f}&nt=1` }]] } } : null;
          const textoFinal = extra || !base ? texto : `${texto}\n${base}/?parte=${f}`;
          const enviado = u.telegram_chat_id ? await enviarTelegramARegistrado(u.telegram_chat_id, textoFinal, null, extra) : false;
          continue; // sin Telegram no hay a quién avisar: la escalada (con la aclaración) le llega al administrador a la hora fijada
        }
        if (admin && admin.telegram_chat_id) await enviarTelegramARegistrado(admin.telegram_chat_id, `🔔 <b>Parte sin cargar</b>\n${escapeHtmlServer(nombre)} no respondió el parte del ${fechaTxt}.${u.telegram_chat_id ? '' : '\n(No tiene Telegram vinculado)'}${base ? `\n${base}` : ''}`);
      }
    }
    // Resumen diario para el administrador de Obras
    if (admin && admin.telegram_chat_id && ahora.min >= OBRAS_HORA_RESUMEN) {
      const ult = (await pool.query(`select to_char(obras_resumen_ultimo,'YYYY-MM-DD') as u from configuracion where id=1`)).rows[0];
      if (!ult || ult.u !== ahora.fecha) {
        await pool.query('update configuracion set obras_resumen_ultimo=$1::date where id=1', [ahora.fecha]);
        const pend = await obrasPendientes(ahora.fecha, ahora.min, null);
        const porPers = {}; pend.atrasados.forEach(p => { (porPers[p.nombre] = porPers[p.nombre] || []).push(p.fecha.split('-').reverse().slice(0, 2).join('/')); });
        const lineas = [...Object.entries(porPers).map(([n, a]) => `⚠️ ${escapeHtmlServer(n)}: sin parte ${a.join(', ')}`), ...pend.sinMovimiento.map(o => `⏸ ${escapeHtmlServer(o.nombre)}: ${o.dias} días sin movimiento`)];
        if (lineas.length) await enviarTelegramARegistrado(admin.telegram_chat_id, `📊 <b>Resumen de obras</b>\n${lineas.join('\n')}${base ? `\n${base}` : ''}`);
      }
    }
  } catch (e) { console.error('Error revisando partes de obras:', e.message); } finally { revisandoPartesObras = false; }
}
setTimeout(revisarPartesObras, 45000);
setInterval(revisarPartesObras, 5 * 60 * 1000);
app.get('/api/obras', OBRAS_ACC, rutaObras(async (req, res) => {
  const c = req.obrasCtx;
  const rows = (await pool.query(SQL_OBRA_RESUMEN + (c.gestor ? '' : ` where ${SQL_OBRA_VISIBLE}`) + ' order by (o.estado = \'terminada\'), o.creado desc', c.gestor ? [] : [c.userId])).rows;
  ok(res, rows.map(obraConAvance));
}));
app.post('/api/obras', OBRAS_ACC, rutaObras(async (req, res) => {
  const v = obraCamposValidos(req.body || {}, false);
  if (v.error) return bad(res, v.error);
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const c = v.campos;
  const r = await pool.query(
    `insert into obras (nombre, cliente_id, direccion, fecha_inicio, fecha_fin_estimada, responsable_id, estado, notas, creado_por)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [c.nombre, c.cliente_id || null, c.direccion || '', c.fecha_inicio || null, c.fecha_fin_estimada || null, c.responsable_id || null, c.estado || 'planificada', c.notas || '',
     staff ? `${staff.nombre} ${staff.apellido}` : null]);
  const id = r.rows[0].id;
  const alcanceTxt = String((req.body || {}).alcance || '').trim();
  if (alcanceTxt && parsearAlcance(alcanceTxt).length) await aplicarAlcance(id, alcanceTxt, false);
  else if ((req.body || {}).usarPlantilla !== false) {
    for (let i = 0; i < OBRA_ETAPAS_BASE.length; i++) await pool.query('insert into obra_etapas (obra_id, orden, nombre) values ($1,$2,$3)', [id, i + 1, OBRA_ETAPAS_BASE[i]]);
  }
  ok(res, await obraDetalle(id));
}));
app.get('/api/obras/:id', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const d = await obraDetalle(req.params.id);
  if (!d) return bad(res, 'Obra no encontrada.', 404);
  ok(res, d);
}));
app.put('/api/obras/:id', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const v = obraCamposValidos(req.body || {}, true);
  if (v.error) return bad(res, v.error);
  const claves = Object.keys(v.campos);
  if (!claves.length) return bad(res, 'No hay nada para cambiar.');
  const r = await pool.query(`update obras set ${claves.map((k, i) => `${k}=$${i + 1}`).join(', ')} where id=$${claves.length + 1} returning id`, [...claves.map(k => v.campos[k]), req.params.id]);
  if (!r.rows[0]) return bad(res, 'Obra no encontrada.', 404);
  ok(res, await obraDetalle(req.params.id));
}));
app.delete('/api/obras/:id', requireStaff, requireObras, requireAdminObras, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const js = (await pool.query('select fotos from obra_jornadas where obra_id=$1', [req.params.id])).rows;
  const paths = js.flatMap(j => (j.fotos || []).map(f => f.path)).filter(Boolean)
    .concat((await pool.query('select firma_path from obra_remitos where obra_id=$1 and firma_path is not null', [req.params.id])).rows.map(r => r.firma_path));
  if (paths.length) await eliminarArchivosStorage(paths).catch(e => console.error('No se pudieron borrar las fotos de la obra:', e.message));
  await pool.query('delete from obras where id=$1', [req.params.id]);
  ok(res, { ok: true });
}));
/* Etapas y tareas */
app.post('/api/obras/:id/etapas', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const nombre = String((req.body || {}).nombre || '').trim().slice(0, 120);
  if (!nombre) return bad(res, 'Falta el nombre de la etapa.');
  if (!(await pool.query('select 1 from obras where id=$1', [req.params.id])).rows[0]) return bad(res, 'Obra no encontrada.', 404);
  const orden = (await pool.query('select coalesce(max(orden),0)+1 as n from obra_etapas where obra_id=$1', [req.params.id])).rows[0].n;
  await pool.query('insert into obra_etapas (obra_id, orden, nombre) values ($1,$2,$3)', [req.params.id, orden, nombre]);
  ok(res, await obraDetalle(req.params.id));
}));
async function obraIdDeEtapa(etapaId) { return esUuid(etapaId) ? ((await pool.query('select obra_id from obra_etapas where id=$1', [etapaId])).rows[0] || {}).obra_id : null; }
app.put('/api/obras/etapas/:etapaId', OBRAS_ACC, rutaObras(async (req, res) => {
  const obraId = await obraIdDeEtapa(req.params.etapaId);
  if (!obraId) return bad(res, 'Etapa no encontrada.', 404);
  const nombre = String((req.body || {}).nombre || '').trim().slice(0, 120);
  if (!nombre) return bad(res, 'Falta el nombre de la etapa.');
  await pool.query('update obra_etapas set nombre=$1 where id=$2', [nombre, req.params.etapaId]);
  ok(res, await obraDetalle(obraId));
}));
app.delete('/api/obras/etapas/:etapaId', OBRAS_ACC, rutaObras(async (req, res) => {
  const obraId = await obraIdDeEtapa(req.params.etapaId);
  if (!obraId) return bad(res, 'Etapa no encontrada.', 404);
  await pool.query('delete from obra_etapas where id=$1', [req.params.etapaId]);
  ok(res, await obraDetalle(obraId));
}));
app.post('/api/obras/etapas/:etapaId/tareas', OBRAS_ACC, rutaObras(async (req, res) => {
  const obraId = await obraIdDeEtapa(req.params.etapaId);
  if (!obraId) return bad(res, 'Etapa no encontrada.', 404);
  const texto = String((req.body || {}).texto || '').trim().slice(0, 300);
  if (!texto) return bad(res, 'Escribí la tarea.');
  const orden = (await pool.query('select coalesce(max(orden),0)+1 as n from obra_tareas where etapa_id=$1', [req.params.etapaId])).rows[0].n;
  await pool.query('insert into obra_tareas (etapa_id, obra_id, orden, texto) values ($1,$2,$3,$4)', [req.params.etapaId, obraId, orden, texto]);
  ok(res, await obraDetalle(obraId));
}));
app.put('/api/obras/tareas/:tareaId', OBRAS_ACC, rutaObras(async (req, res) => {
  const t = esUuid(req.params.tareaId) ? (await pool.query('select id, obra_id from obra_tareas where id=$1', [req.params.tareaId])).rows[0] : null;
  if (!t) return bad(res, 'Tarea no encontrada.', 404);
  const b = req.body || {};
  if (b.texto !== undefined) {
    const texto = String(b.texto || '').trim().slice(0, 300);
    if (!texto) return bad(res, 'Escribí la tarea.');
    await pool.query('update obra_tareas set texto=$1 where id=$2', [texto, t.id]);
  }
  if (b.hecha !== undefined) {
    const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
    if (b.hecha) await pool.query('update obra_tareas set hecha=true, hecha_fecha=now(), hecha_por=$1 where id=$2', [staff ? `${staff.nombre} ${staff.apellido}` : null, t.id]);
    else await pool.query('update obra_tareas set hecha=false, hecha_fecha=null, hecha_por=null where id=$1', [t.id]);
  }
  ok(res, await obraDetalle(t.obra_id));
}));
app.delete('/api/obras/tareas/:tareaId', OBRAS_ACC, rutaObras(async (req, res) => {
  const t = esUuid(req.params.tareaId) ? (await pool.query('select id, obra_id from obra_tareas where id=$1', [req.params.tareaId])).rows[0] : null;
  if (!t) return bad(res, 'Tarea no encontrada.', 404);
  await pool.query('delete from obra_tareas where id=$1', [t.id]);
  ok(res, await obraDetalle(t.obra_id));
}));
/* Jornadas */
async function jornadaCampos(obraId, b) {
  if (!esFechaISO(b.fecha)) return { error: 'Falta la fecha de la jornada.' };
  let etapaId = null;
  if (b.etapaId) {
    if (!esUuid(b.etapaId) || !(await pool.query('select 1 from obra_etapas where id=$1 and obra_id=$2', [b.etapaId, obraId])).rows[0]) return { error: 'Etapa inválida.' };
    etapaId = b.etapaId;
  }
  const hhmm = h => (/^([01]\d|2[0-3]):[0-5]\d$/.test(h || '') ? h : null);
  const personas = (Array.isArray(b.personas) ? b.personas : []).slice(0, 30).map(p => ({
    usuarioId: esUuid(p && p.usuarioId) ? p.usuarioId : null, nombre: String((p && p.nombre) || '').trim().slice(0, 80) })).filter(p => p.nombre);
  return { campos: {
    etapa_id: etapaId, fecha: b.fecha, hora_inicio: hhmm(b.horaInicio), hora_fin: hhmm(b.horaFin),
    horas: obraHoras(b.horaInicio, b.horaFin, b.horas), personas: JSON.stringify(personas),
    tareas_realizadas: String(b.tareasRealizadas || '').trim().slice(0, 4000), observaciones: String(b.observaciones || '').trim().slice(0, 4000) } };
}
async function marcarTareasHechas(obraId, ids, userId) {
  const validos = (Array.isArray(ids) ? ids : []).filter(esUuid);
  if (!validos.length) return;
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [userId])).rows[0];
  await pool.query('update obra_tareas set hecha=true, hecha_fecha=now(), hecha_por=$1 where obra_id=$2 and id = any($3::uuid[]) and not hecha',
    [staff ? `${staff.nombre} ${staff.apellido}` : null, obraId, validos]);
}
app.post('/api/obras/:id/jornadas', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const o = (await pool.query('select id, estado from obras where id=$1', [req.params.id])).rows[0];
  if (!o) return bad(res, 'Obra no encontrada.', 404);
  const v = await jornadaCampos(o.id, req.body || {});
  if (v.error) return bad(res, v.error);
  const c = v.campos;
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  const r = await pool.query(
    `insert into obra_jornadas (obra_id, etapa_id, fecha, hora_inicio, hora_fin, horas, personas, tareas_realizadas, observaciones, creado_por)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [o.id, c.etapa_id, c.fecha, c.hora_inicio, c.hora_fin, c.horas, c.personas, c.tareas_realizadas, c.observaciones, staff ? `${staff.nombre} ${staff.apellido}` : null]);
  await pool.query('update obra_jornadas_previstas set jornada_id=$1 where obra_id=$2 and fecha=$3 and jornada_id is null', [r.rows[0].id, o.id, c.fecha]);
  await marcarParteDia([req.session.userId, ...JSON.parse(c.personas).map(p => p.usuarioId)], c.fecha, 'trabajo').catch(e => console.error('Parte del día:', e.message));
  await marcarTareasHechas(o.id, (req.body || {}).tareasIds, req.session.userId);
  if (o.estado === 'planificada') await pool.query(`update obras set estado='en_curso' where id=$1`, [o.id]);
  const d = await obraDetalle(o.id);
  d.jornadaId = r.rows[0].id;
  ok(res, d);
}));
async function jornadaPorId(id) {
  return esUuid(id) ? (await pool.query('select id, obra_id, fotos from obra_jornadas where id=$1', [id])).rows[0] : null;
}
app.put('/api/obras/jornadas/:jid', OBRAS_ACC, rutaObras(async (req, res) => {
  const j = await jornadaPorId(req.params.jid);
  if (!j) return bad(res, 'Jornada no encontrada.', 404);
  const v = await jornadaCampos(j.obra_id, req.body || {});
  if (v.error) return bad(res, v.error);
  const c = v.campos;
  await pool.query(
    `update obra_jornadas set etapa_id=$1, fecha=$2, hora_inicio=$3, hora_fin=$4, horas=$5, personas=$6, tareas_realizadas=$7, observaciones=$8 where id=$9`,
    [c.etapa_id, c.fecha, c.hora_inicio, c.hora_fin, c.horas, c.personas, c.tareas_realizadas, c.observaciones, j.id]);
  await pool.query('update obra_jornadas_previstas set jornada_id=null where jornada_id=$1 and fecha<>$2', [j.id, c.fecha]);
  await pool.query('update obra_jornadas_previstas set jornada_id=$1 where obra_id=$2 and fecha=$3 and jornada_id is null', [j.id, j.obra_id, c.fecha]);
  await marcarParteDia(JSON.parse(c.personas).map(p => p.usuarioId), c.fecha, 'trabajo').catch(e => console.error('Parte del día:', e.message));
  await marcarTareasHechas(j.obra_id, (req.body || {}).tareasIds, req.session.userId);
  ok(res, await obraDetalle(j.obra_id));
}));
app.delete('/api/obras/jornadas/:jid', OBRAS_ACC, rutaObras(async (req, res) => {
  const j = await jornadaPorId(req.params.jid);
  if (!j) return bad(res, 'Jornada no encontrada.', 404);
  const paths = (j.fotos || []).map(f => f.path).filter(Boolean);
  if (paths.length) await eliminarArchivosStorage(paths).catch(e => console.error('No se pudieron borrar las fotos de la jornada:', e.message));
  await pool.query('delete from obra_jornadas where id=$1', [j.id]);
  ok(res, await obraDetalle(j.obra_id));
}));
/* Fotos de una jornada (se achican en el celular antes de subir; salen del mismo Storage que los adjuntos) */
app.post('/api/obras/jornadas/:jid/fotos', OBRAS_ACC, rutaObras(async (req, res) => {
  const j = await jornadaPorId(req.params.jid);
  if (!j) return bad(res, 'Jornada no encontrada.', 404);
  const actuales = j.fotos || [];
  if (actuales.length >= OBRA_MAX_FOTOS_JORNADA) return bad(res, `Ya hay ${OBRA_MAX_FOTOS_JORNADA} fotos en esta jornada (el máximo).`);
  const m = String((req.body || {}).dataUrl || '').match(/^data:(image\/(?:jpeg|png));base64,(.+)$/);
  if (!m) return bad(res, 'La foto tiene que ser JPG o PNG.');
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length || buffer.length > 4 * 1024 * 1024) return bad(res, 'La foto está vacía o pesa demasiado.');
  const fotoId = crypto.randomUUID();
  const path = `obras/${j.obra_id}/jornadas/${j.id}/${fotoId}.${m[1] === 'image/png' ? 'png' : 'jpg'}`;
  try { await subirArchivoStorage(path, buffer, m[1]); } catch (e) { return bad(res, 'No se pudo guardar la foto: ' + e.message, 500); }
  const nueva = { id: fotoId, path, mime: m[1], size: buffer.length, nota: String((req.body || {}).nota || '').trim().slice(0, 200), fecha: new Date().toISOString() };
  await pool.query('update obra_jornadas set fotos=$1 where id=$2', [JSON.stringify([...actuales, nueva]), j.id]);
  ok(res, await obraDetalle(j.obra_id));
}));
app.delete('/api/obras/jornadas/:jid/fotos/:fotoId', OBRAS_ACC, rutaObras(async (req, res) => {
  const j = await jornadaPorId(req.params.jid);
  if (!j) return bad(res, 'Jornada no encontrada.', 404);
  const foto = (j.fotos || []).find(f => f.id === req.params.fotoId);
  if (foto) await eliminarArchivosStorage([foto.path]).catch(e => console.error('No se pudo borrar la foto de Storage:', e.message));
  await pool.query('update obra_jornadas set fotos=$1 where id=$2', [JSON.stringify((j.fotos || []).filter(f => f.id !== req.params.fotoId)), j.id]);
  ok(res, await obraDetalle(j.obra_id));
}));
app.get('/api/obras/jornadas/:jid/fotos/:fotoId/ver', OBRAS_ACC, async (req, res) => {
  try {
    const j = await jornadaPorId(req.params.jid);
    const foto = j && (j.fotos || []).find(f => f.id === req.params.fotoId);
    if (!foto) return bad(res, 'No encontrada.', 404);
    const up = await descargarArchivoStorage(foto.path);
    res.setHeader('Content-Type', foto.mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(await up.arrayBuffer()));
  } catch (e) { bad(res, 'No se pudo cargar la foto.', 500); }
});
/* ---------------- Remitos de entrega de materiales (Obras) ----------------
   Numerados por obra (R-0001…). Los firma quien recibe (nombre + cédula + firma dibujada), se genera el PDF
   y se manda por correo al cliente. Un remito firmado no se edita: solo se anula. */
const MIGRA_REMITOS = MIGRA_OBRAS.then(() => pool.query(`create table if not exists obra_remitos (
  id uuid primary key default gen_random_uuid(),
  obra_id uuid not null references obras(id) on delete cascade,
  numero int not null,
  fecha date not null default current_date,
  items jsonb not null default '[]'::jsonb,
  notas text not null default '',
  estado text not null default 'pendiente',
  recibe_nombre text, recibe_cedula text, firma_path text, firma_fecha timestamptz,
  enviar_a text, enviado_fecha timestamptz, enviado_ok boolean,
  anulado_motivo text, anulado_fecha timestamptz,
  creado timestamptz not null default now(), creado_por text,
  unique (obra_id, numero))`)).catch(e => console.error('No se pudo crear obra_remitos:', e.message));
const REMITO_COLS = `id, obra_id, numero, to_char(fecha,'YYYY-MM-DD') as fecha, items, notas, estado, recibe_nombre, recibe_cedula, firma_fecha, enviar_a, enviado_fecha, enviado_ok, anulado_motivo, creado, creado_por`;
const esCorreo = s => typeof s === 'string' && s.length <= 200 && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(s.trim());
const remitoCodigo = n => 'R-' + String(n).padStart(4, '0');
function remitoItemsValidos(items) {
  if (!Array.isArray(items) || !items.length) return { error: 'Agregá al menos un material.' };
  if (items.length > 40) return { error: 'Máximo 40 materiales por remito.' };
  const out = [];
  for (const it of items) {
    const material = String((it && it.material) || '').trim().slice(0, 120);
    const cantidad = Number(String((it && it.cantidad) ?? '').replace(',', '.'));
    const unidad = String((it && it.unidad) || 'u').trim().slice(0, 12) || 'u';
    if (!material) return { error: 'Hay un material sin nombre.' };
    if (!Number.isFinite(cantidad) || cantidad <= 0 || cantidad > 1000000) return { error: `La cantidad de “${material}” no es válida.` };
    out.push({ material, cantidad: Math.round(cantidad * 100) / 100, unidad });
  }
  return { items: out };
}
// Revisa que el PNG de la firma esté bien armado (firma, CRC de cada bloque y datos descomprimibles).
// Un PNG roto haría fallar la librería de PDF de forma asíncrona y tumbaría el servidor, por eso se
// valida antes de guardarlo.
const CRC_TABLA = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32Png(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLA[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function pngValido(buf) {
  try {
    if (buf.length < 57 || !buf.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
    let pos = 8, idat = [], vistoIhdr = false, vistoIend = false, ancho = 0, alto = 0;
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos), tipo = buf.slice(pos + 4, pos + 8).toString('latin1');
      if (pos + 12 + len > buf.length) return false;
      const datos = buf.slice(pos + 8, pos + 8 + len);
      if (crc32Png(buf.slice(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(pos + 8 + len)) return false;
      if (tipo === 'IHDR') { if (pos !== 8 || len !== 13) return false; vistoIhdr = true; ancho = datos.readUInt32BE(0); alto = datos.readUInt32BE(4); }
      else if (tipo === 'IDAT') idat.push(datos);
      else if (tipo === 'IEND') { vistoIend = true; break; }
      pos += 12 + len;
    }
    if (!vistoIhdr || !vistoIend || !idat.length || !ancho || !alto || ancho > 4000 || alto > 4000) return false;
    require('zlib').inflateSync(Buffer.concat(idat));
    return true;
  } catch (e) { return false; }
}
function remitoFirmaValida(b) {
  const nombre = String((b && b.nombre) || '').trim().slice(0, 100);
  const cedula = String((b && b.cedula) || '').trim().slice(0, 20);
  if (!nombre || !cedula) return { error: 'Falta el nombre o la cédula de quien recibe.' };
  const m = String((b && b.firmaDataUrl) || '').match(/^data:image\/png;base64,(.+)$/);
  if (!m) return { error: 'Falta la firma.' };
  const buffer = Buffer.from(m[1], 'base64');
  if (buffer.length > 1024 * 1024 || !pngValido(buffer)) return { error: 'La firma no es válida. Volvé a dibujarla.' };
  return { nombre, cedula, buffer };
}
async function generarPdfRemito(remito, obra, cliente) {
  let firmaBuf = null;
  if (remito.firma_path) { try { firmaBuf = Buffer.from(await (await descargarArchivoStorage(remito.firma_path)).arrayBuffer()); } catch (e) { console.error('No se pudo bajar la firma del remito:', e.message); } }
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
      const chunks = []; doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
      const M = 42, pageW = doc.page.width, contentW = pageW - M * 2, bottom = doc.page.height - 60;
      const pie = () => doc.fontSize(7.5).fillColor('#999').font('Helvetica').text(BORCAM_PIE, M, doc.page.height - 34, { width: contentW, align: 'center' });
      const franja = () => doc.rect(0, 0, pageW, 6).fill(BORCAM_NARANJA);
      franja();
      doc.fontSize(22).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text('BORCAM', M, 30);
      doc.fontSize(9).fillColor('#888').font('Helvetica-Oblique').text('Tu hogar a otra dimensión', M, 54);
      doc.fontSize(15).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text(`Remito ${remitoCodigo(remito.numero)}`, M, 30, { width: contentW, align: 'right' });
      doc.fontSize(9).fillColor('#555').font('Helvetica').text(`Fecha: ${String(remito.fecha).split('-').reverse().join('/')}`, M, 52, { width: contentW, align: 'right' });
      if (remito.estado === 'anulado') doc.fontSize(10).fillColor('#C43D3D').font('Helvetica-Bold').text('ANULADO', M, 66, { width: contentW, align: 'right' });
      doc.moveTo(M, 84).lineTo(pageW - M, 84).strokeColor('#ddd').lineWidth(1).stroke();
      doc.fontSize(9).fillColor('#777').font('Helvetica').text('OBRA', M, 98);
      doc.fontSize(12).fillColor(BORCAM_AZUL).font('Helvetica-Bold').text(obra.nombre, M, 110, { width: contentW });
      doc.fontSize(10).fillColor('#444').font('Helvetica');
      if (cliente) doc.text(`Cliente: ${cliente}`, M, doc.y + 2, { width: contentW });
      if (obra.direccion) doc.text(`Dirección: ${obra.direccion}`, M, doc.y + 1, { width: contentW });
      doc.moveDown(1);
      let y = doc.y + 6;
      doc.rect(M, y, contentW, 22).fill(BORCAM_AZUL);
      doc.fontSize(9).fillColor('#fff').font('Helvetica-Bold').text('MATERIAL', M + 10, y + 7).text('CANTIDAD', M, y + 7, { width: contentW - 10, align: 'right' });
      y += 22;
      (remito.items || []).forEach((it, i) => {
        if (y + 22 > bottom - 140) { pie(); doc.addPage(); franja(); y = 34; }
        if (i % 2 === 0) doc.rect(M, y, contentW, 22).fill('#F3F7FC');
        doc.fontSize(10).fillColor('#222').font('Helvetica').text(it.material, M + 10, y + 6, { width: contentW - 120, lineBreak: false, ellipsis: true });
        doc.text(`${String(it.cantidad).replace('.', ',')} ${it.unidad}`, M, y + 6, { width: contentW - 10, align: 'right' });
        y += 22;
      });
      doc.moveTo(M, y).lineTo(pageW - M, y).strokeColor('#ddd').stroke();
      if (remito.notas) { doc.fontSize(9).fillColor('#555').font('Helvetica-Oblique').text(`Notas: ${remito.notas}`, M, y + 10, { width: contentW }); y = doc.y; }
      y = Math.max(y + 30, 0);
      if (y + 130 > bottom) { pie(); doc.addPage(); franja(); y = 40; }
      doc.fontSize(9).fillColor('#777').font('Helvetica').text('RECIBIDO POR', M, y);
      if (firmaBuf) { try { doc.image(firmaBuf, M, y + 14, { fit: [200, 70] }); } catch (e) {} }
      doc.moveTo(M, y + 88).lineTo(M + 230, y + 88).strokeColor('#999').stroke();
      doc.fontSize(10).fillColor('#222').font('Helvetica-Bold').text(remito.recibe_nombre || 'Sin firmar', M, y + 92, { width: 260 });
      doc.fontSize(9).font('Helvetica').fillColor('#555');
      if (remito.recibe_cedula) doc.text(`C.I.: ${remito.recibe_cedula}`, M, doc.y);
      if (remito.firma_fecha) doc.text(`Firmado digitalmente el ${new Date(remito.firma_fecha).toLocaleString('es-UY', { hourCycle: 'h23', timeZone: 'America/Montevideo' })}`, M, doc.y + 2);
      else doc.fillColor('#B3811C').text('Pendiente de firma', M, doc.y);
      pie();
      doc.end();
    } catch (e) { reject(e); }
  });
}
async function datosRemito(rid) {
  const r = (await pool.query(`select ${REMITO_COLS}, firma_path from obra_remitos where id=$1`, [rid])).rows[0];
  if (!r) return null;
  const obra = (await pool.query(`select o.id, o.nombre, o.direccion, c.nombre as cliente_nombre, coalesce(nullif(c.correo_informes,''), c.correo) as cliente_correo from obras o left join clientes c on c.id=o.cliente_id where o.id=$1`, [r.obra_id])).rows[0];
  return { remito: r, obra };
}
async function enviarRemitoPorCorreo(rid, destino) {
  const d = await datosRemito(rid); if (!d) return false;
  let ok = false;
  try {
    const pdf = await generarPdfRemito(d.remito, d.obra, d.obra.cliente_nombre);
    const cod = remitoCodigo(d.remito.numero);
    const firmado = d.remito.recibe_nombre ? `firmado por ${d.remito.recibe_nombre} el ${new Date(d.remito.firma_fecha).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}` : '';
    ok = await enviarEmailReal({ to: destino, subject: `Remito de entrega ${cod} — ${d.obra.nombre}`,
      text: `Hola,\n\nAdjuntamos el remito de materiales entregados en la obra "${d.obra.nombre}"${firmado ? ', ' + firmado : ''}.\n\nSaludos,\nBorcam — Tu hogar a otra dimensión`,
      html: `<p>Hola,</p><p>Adjuntamos el remito de materiales entregados en la obra <b>${escapeHtmlServer(d.obra.nombre)}</b>${firmado ? ', ' + escapeHtmlServer(firmado) : ''}.</p><p>Saludos,<br>Borcam — <i>Tu hogar a otra dimensión</i></p>`,
      attachments: [{ filename: `${cod}.pdf`, content: pdf, contentType: 'application/pdf' }] });
  } catch (e) { console.error('No se pudo armar/enviar el remito:', e.message); }
  await pool.query('update obra_remitos set enviar_a=$1, enviado_ok=$2, enviado_fecha=case when $2 then now() else enviado_fecha end where id=$3', [destino, !!ok, rid]);
  return !!ok;
}
function escapeHtmlServer(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
async function firmarRemitoDb(rid, f, userId) {
  const path = `obras/remitos/${rid}-${crypto.randomUUID()}.png`;
  await subirArchivoStorage(path, f.buffer, 'image/png');
  const r = await pool.query(`update obra_remitos set estado='firmado', recibe_nombre=$1, recibe_cedula=$2, firma_path=$3, firma_fecha=now() where id=$4 and estado='pendiente' returning id`, [f.nombre, f.cedula, path, rid]);
  if (!r.rows[0]) { await eliminarArchivosStorage([path]).catch(() => {}); return false; }
  return true;
}
async function respuestaRemito(res, obraId, extra) { const d = await obraDetalle(obraId); ok(res, { ...d, ...extra }); }
app.post('/api/obras/:id/remitos', OBRAS_ACC, rutaObras(async (req, res) => {
  if (!esUuid(req.params.id)) return bad(res, 'Obra no encontrada.', 404);
  const o = (await pool.query('select id from obras where id=$1', [req.params.id])).rows[0];
  if (!o) return bad(res, 'Obra no encontrada.', 404);
  const b = req.body || {};
  const it = remitoItemsValidos(b.items); if (it.error) return bad(res, it.error);
  if (b.fecha && !esFechaISO(b.fecha)) return bad(res, 'Fecha inválida.');
  const enviarA = String(b.enviarA || '').trim();
  if (enviarA && !esCorreo(enviarA)) return bad(res, 'El correo del cliente no es válido.');
  let firma = null;
  if (b.firmaDataUrl) { firma = remitoFirmaValida({ nombre: b.nombre, cedula: b.cedula, firmaDataUrl: b.firmaDataUrl }); if (firma.error) return bad(res, firma.error); }
  const staff = (await pool.query('select nombre, apellido from usuarios where id=$1', [req.session.userId])).rows[0];
  let rid = null;
  for (let intento = 0; intento < 4 && !rid; intento++) {
    try {
      const r = await pool.query(`insert into obra_remitos (obra_id, numero, fecha, items, notas, enviar_a, creado_por)
        values ($1, (select coalesce(max(numero),0)+1 from obra_remitos where obra_id=$1), coalesce($2::date, current_date), $3, $4, $5, $6) returning id`,
        [o.id, b.fecha || null, JSON.stringify(it.items), String(b.notas || '').trim().slice(0, 500), enviarA || null, staff ? `${staff.nombre} ${staff.apellido}` : null]);
      rid = r.rows[0].id;
    } catch (e) { if (e.code !== '23505') throw e; }
  }
  if (!rid) return bad(res, 'No se pudo numerar el remito, probá de nuevo.', 500);
  let correoEnviado = null;
  if (firma) {
    try { await firmarRemitoDb(rid, firma, req.session.userId); }
    catch (e) { await pool.query('delete from obra_remitos where id=$1', [rid]); return bad(res, 'No se pudo guardar la firma: ' + e.message, 500); }
    if (enviarA) correoEnviado = await enviarRemitoPorCorreo(rid, enviarA);
  }
  await respuestaRemito(res, o.id, { remitoId: rid, correoEnviado });
}));
async function remitoPorId(rid) { return esUuid(rid) ? (await pool.query('select id, obra_id, estado, numero from obra_remitos where id=$1', [rid])).rows[0] : null; }
app.post('/api/obras/remitos/:rid/firmar', OBRAS_ACC, rutaObras(async (req, res) => {
  const r = await remitoPorId(req.params.rid); if (!r) return bad(res, 'Remito no encontrado.', 404);
  if (r.estado !== 'pendiente') return bad(res, r.estado === 'firmado' ? 'Este remito ya está firmado.' : 'Este remito está anulado.', 409);
  const f = remitoFirmaValida(req.body); if (f.error) return bad(res, f.error);
  const enviarA = String((req.body || {}).enviarA || '').trim();
  if (enviarA && !esCorreo(enviarA)) return bad(res, 'El correo del cliente no es válido.');
  let hecho;
  try { hecho = await firmarRemitoDb(r.id, f, req.session.userId); } catch (e) { return bad(res, 'No se pudo guardar la firma: ' + e.message, 500); }
  if (!hecho) return bad(res, 'Este remito ya fue firmado o anulado.', 409);
  const correoEnviado = enviarA ? await enviarRemitoPorCorreo(r.id, enviarA) : null;
  await respuestaRemito(res, r.obra_id, { remitoId: r.id, correoEnviado });
}));
app.post('/api/obras/remitos/:rid/anular', OBRAS_ACC, rutaObras(async (req, res) => {
  const r = await remitoPorId(req.params.rid); if (!r) return bad(res, 'Remito no encontrado.', 404);
  const motivo = String((req.body || {}).motivo || '').trim().slice(0, 300);
  if (!motivo) return bad(res, 'Escribí el motivo de la anulación.');
  if (r.estado === 'anulado') return bad(res, 'Ya está anulado.', 409);
  await pool.query(`update obra_remitos set estado='anulado', anulado_motivo=$1, anulado_fecha=now() where id=$2`, [motivo, r.id]);
  await respuestaRemito(res, r.obra_id, {});
}));
app.post('/api/obras/remitos/:rid/reenviar', OBRAS_ACC, rutaObras(async (req, res) => {
  const r = await remitoPorId(req.params.rid); if (!r) return bad(res, 'Remito no encontrado.', 404);
  if (r.estado !== 'firmado') return bad(res, 'Solo se envían remitos firmados.', 409);
  const enviarA = String((req.body || {}).enviarA || '').trim();
  if (!esCorreo(enviarA)) return bad(res, 'El correo no es válido.');
  const correoEnviado = await enviarRemitoPorCorreo(r.id, enviarA);
  await respuestaRemito(res, r.obra_id, { remitoId: r.id, correoEnviado });
}));
app.get('/api/obras/remitos/:rid/pdf', OBRAS_ACC, async (req, res) => {
  try {
    const d = esUuid(req.params.rid) ? await datosRemito(req.params.rid) : null;
    if (!d) return bad(res, 'Remito no encontrado.', 404);
    const pdf = await generarPdfRemito(d.remito, d.obra, d.obra.cliente_nombre);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${remitoCodigo(d.remito.numero)}.pdf"`);
    res.send(pdf);
  } catch (e) { console.error('PDF remito:', e.message); bad(res, 'No se pudo generar el PDF.', 500); }
});
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'No encontrado' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});
app.listen(PORT, () => console.log(`Ticketera escuchando en el puerto ${PORT}`));
