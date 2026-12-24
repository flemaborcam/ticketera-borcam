/* Ticketera — frontend conectado a la API real (reemplaza al prototipo de un solo archivo) */

async function api(method, url, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error((data && data.error) || 'Error de red');
  return data;
}

let session = null;
// Las ventanas emergentes se cierran con un clic en el fondo oscuro. Si se selecciona texto dentro de la
// ventana y se suelta el mouse afuera, el navegador igual dispara un "clic" sobre el fondo y la ventana se
// cerraba sola. Este control general (sirve para todas las ventanas) anota dónde empezó el clic y, si no
// empezó en el fondo, ignora ese clic. Se guarda un dato (no el elemento) porque la pantalla se redibuja.
let clicEmpezoEnFondo = true;
function esFondoCierraAlTocar(el) { return !!(el && el.getAttribute && /event\.target\s*===\s*this/.test(el.getAttribute('onclick') || '')); }
document.addEventListener('mousedown', e => { clicEmpezoEnFondo = esFondoCierraAlTocar(e.target); }, true);
document.addEventListener('touchstart', e => { clicEmpezoEnFondo = esFondoCierraAlTocar(e.target); }, { capture: true, passive: true });
document.addEventListener('click', e => {
  if (esFondoCierraAlTocar(e.target) && !clicEmpezoEnFondo) { e.stopImmediatePropagation(); e.preventDefault(); }
  clicEmpezoEnFondo = true;
}, true);
let cache = { tickets: [], usuarios: [], clientes: [], respuestas: [], automatizaciones: [], configuracion: {}, documentosEdificio: [], documentosCliente: [], perfilCliente: null, edificiosCliente: [], serviciosTecnicos: [], catalogoCostos: [], proveedores: [] };
let CAT = { ESTADOS: [], CATEGORIAS: [], SUBCATEGORIAS_SOPORTE_TECNICO: [], PRIORIDADES: [], CARGOS: [], ROLES_CLIENTE: [], EDIFICIOS: [] };
let state = {
  view: 'login', authView: 'login', ticketId: null,
  filters: { estado: 'todos', categoria: 'todas', prioridad: 'todas', grupo: 'todos', agente: 'todos', fecha: '', search: '' },
  replyTab: 'saliente', authError: '', regError: '', modal: null, toast: null,
  pendingAttachments: [], editandoPasos: [], editAutomatizacionId: null, editGrupoId: null, selectedTickets: new Set(), paginaTickets: 1,
  filtersReservas: { estado: 'Abierto', prioridad: 'todas', search: '' }, paginaReservas: 1, paginaReservasAgendadas: 1,
  newsletterDestinatarios: [], newsletterAdjuntos: [],
  reportes: null, reportesCargando: false, reportesUsuario: 'todos', reportesRango: 'este-mes',
  reportesDesde: '', reportesHasta: '',
  configMenuAbierto: false,
  stMenuAbierto: false,
  docMenuAbierto: false,
  widgets: null, widgetsT: 0, widgetsCargando: false
};

/* ---------------- Menú lateral colapsado (solo iconos) ---------------- */
// Mismo patrón que el modo oscuro/claro: se guarda la elección en localStorage para que quede
// recordada la próxima vez que entre, y solo afecta al menú del panel interno (no al portal de cliente).
function sidebarColapsadoInicial() {
  try { return localStorage.getItem('sidebarColapsado') === '1'; } catch (e) { return false; }
}
let sidebarColapsado = sidebarColapsadoInicial();
function toggleSidebar() {
  sidebarColapsado = !sidebarColapsado;
  try { localStorage.setItem('sidebarColapsado', sidebarColapsado ? '1' : '0'); } catch (e) {}
  render();
}

/* ---------------- Modo oscuro/claro ---------------- */
// Si el usuario ya eligió un modo a mano, se respeta esa elección (queda guardada). Si nunca lo
// tocó, sigue automáticamente el modo del sistema operativo (y lo actualiza si lo cambia mientras
// la página sigue abierta).
function temaDelSistema() {
  try { return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'; }
  catch (e) { return 'light'; }
}
function temaInicial() {
  try {
    const guardado = localStorage.getItem('tema');
    if (guardado === 'light' || guardado === 'dark') return guardado;
  } catch (e) {}
  return temaDelSistema();
}
function aplicarTema(tema, guardarEleccion) {
  document.documentElement.setAttribute('data-theme', tema);
  if (guardarEleccion) { try { localStorage.setItem('tema', tema); } catch (e) {} }
}
function toggleTema() {
  const actual = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  aplicarTema(actual === 'dark' ? 'light' : 'dark', true);
  render();
}
aplicarTema(temaInicial(), false);
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    let elegidoAMano = null;
    try { elegidoAMano = localStorage.getItem('tema'); } catch (err) {}
    if (!elegidoAMano) { aplicarTema(e.matches ? 'dark' : 'light', false); render(); }
  });
} catch (e) {}

function uid() { return 'tmp-' + Math.random().toString(36).slice(2, 10); }
function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtDateTime(iso) { return new Date(iso).toLocaleString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
// Junta todas las direcciones que estuvieron en copia en el ticket para pre-cargar el campo "CC" al
// responder, sacando siempre la propia casilla de soporte: nunca tiene sentido ponerse en copia a uno
// mismo, y si quedó guardada en algún mensaje viejo (de antes de filtrarla en el ingreso), no la
// arrastramos al formulario para evitar que alguien la mande sin darse cuenta.
function ccSugeridoParaTicket(t) {
  const casilla = (cache.configuracion.casillaEmail || '').toLowerCase();
  return (t.mensajes || []).flatMap(m => m.cc || [])
    .filter((v, i, arr) => v && arr.indexOf(v) === i && v.toLowerCase() !== casilla)
    .join(', ');
}
function fmtRel(iso) { const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000); if (m < 1) return 'ahora'; if (m < 60) return m + ' min'; const h = Math.floor(m / 60); if (h < 24) return h + ' h'; return Math.floor(h / 24) + ' d'; }
function slug(s) { return s.toLowerCase().replace(/\s+/g, '-'); }
function initials(n, a) { return ((n?.[0] || '') + (a?.[0] || '')).toUpperCase(); }
function showToast(msg) { state.toast = msg; render(); setTimeout(() => { state.toast = null; render(); }, 2600); }

function mapAutomatizacion(a) {
  return {
    id: a.id, nombre: a.nombre, activo: a.activo, enCurso: a.en_curso || 0,
    pasos: a.pasos.map(p => ({ id: p.id, matchAny: p.match_any, palabras: p.palabras || [], respuestaId: p.respuesta_id, accionEstado: p.accion_estado, asignadoA: p.asignado_a || null, soloNuevoTicket: !!p.solo_nuevo_ticket }))
  };
}
function mapTicket(row) {
  return {
    id: row.id, numero: row.numero, asunto: row.asunto, categoria: row.categoria, subcategoria: row.subcategoria || '', prioridad: row.prioridad, estado: row.estado,
    edificio: row.edificio || '', torre: row.torre || '',
    remitenteNombre: row.remitente_nombre, remitenteEmail: row.remitente_email,
    asignadoA: row.asignado_a, grupoId: row.cliente_id, edificioNombre: row.edificio_nombre || null, creado: row.creado, actualizado: row.actualizado,
    necesitaAtencion: !!row.necesita_atencion,
    borradorAuto: row.borrador_auto ? { cuerpo: row.borrador_auto.cuerpo, creado: row.borrador_auto.creado } : null,
    mensajes: (row.mensajes || []).map(mapMensaje),
    mensajesTexto: row.mensajes_texto || (row.mensajes || []).map(m => m.cuerpo || '').join(' '),
    ultimoMensajeTipo: row.ultimo_msg_tipo || null,
    ultimoMensajeFecha: row.ultimo_msg_fecha || null,
    serviciosTecnicos: row.serviciosTecnicos || [],
    reservasCalendario: row.reservasCalendario || [],
    reservasPendientes: row.reservas_pendientes !== undefined ? Number(row.reservas_pendientes) || 0 : (row.reservasCalendario || []).filter(r => r.estado === 'pendiente').length,
    reservasTotal: row.reservas_total !== undefined ? Number(row.reservas_total) || 0 : (row.reservasCalendario || []).length,
    satisfaccion: row.satisfaccion || null,
    historialCliente: row.historialCliente || [],
    checklistEstado: row.checklist_estado || {},
    fechaReservaDetectada: row.fecha_reserva_detectada || null,
    presupuestoPendiente: !!row.presupuesto_pendiente
  };
}
function mapMensaje(m) {
  return { id: m.id, tipo: m.tipo, autor: m.autor, cuerpo: m.cuerpo, cuerpoHtml: m.cuerpo_html || null, cc: m.cc || [], adjuntos: m.adjuntos || [], firmaHtml: m.firma_html || '', destinatarios: m.destinatarios || [], automatico: m.automatico, fecha: m.fecha };
}

/* ---------------- Bootstrap / sesión ---------------- */

async function boot() {
  try {
    const r = await api('GET', '/api/auth/me');
    if (r.session && r.session.type === 'staff') {
      session = r.session; state.view = 'dashboard'; await loadStaffData();
      iniciarSondeoDeNotificaciones();
      const idDesdeUrl = new URLSearchParams(window.location.search).get('ticket');
      if (idDesdeUrl) { state.view = 'ticket'; state.ticketId = idDesdeUrl; }
      await abrirParteDesdeUrl();
    } else if (r.session && r.session.type === 'cliente') {
      session = r.session; state.view = 'cliente-dashboard';
      // Se trae el perfil ya acá (no solo cuando entra a "Mi perfil") porque el rol del cliente
      // (Administración, Edificio, Apartamento…) decide qué pestañas del portal se le muestran.
      await Promise.all([loadClienteTickets(), api('GET', '/api/portal/perfil').then(p => { cache.perfilCliente = p; })]);
    }
  } catch (e) {}
  render();
  if (state.view === 'ticket' && state.ticketId) refreshTicket(state.ticketId).then(render);
}

/* ---------------- Aviso de tickets nuevos / respuestas del cliente ---------------- */
// Cada 60 segundos, mientras hay una sesión de staff abierta (aunque la pestaña esté en segundo
// plano), se fija si aparecieron tickets nuevos o si un cliente respondió uno existente, y si es
// así suena un aviso y muestra un toast. La primera vez que corre solo guarda la "foto" de cómo
// está todo, para no sonar apenas se abre la página con tickets que ya estaban ahí.
let notifSondeoIniciado = false;
let notifTicketsConocidos = null;
function iniciarSondeoDeNotificaciones() {
  if (notifSondeoIniciado) return;
  notifSondeoIniciado = true;
  notifTicketsConocidos = new Map(cache.tickets.filter(t => !esTicketDeReserva(t)).map(t => [t.id, t.necesitaAtencion]));
  setInterval(verificarTicketsNuevos, 60000);
  cargarContadorInsumos(); setInterval(cargarContadorInsumos, 60000);
}
// Evita pisar lo que el agente está escribiendo (una respuesta, un formulario) si justo en ese
// momento se dispara el chequeo automático: en ese caso los datos igual se actualizan, pero la
// pantalla no se refresca hasta la próxima acción del agente.
function puedeRefrescarSinInterrumpir() {
  const activo = document.activeElement;
  if (activo && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activo.tagName)) return false;
  if (state.modal) return false;
  return true;
}
function reproducirSonidoAviso() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const ahora = ctx.currentTime;
    [880, 1108].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t0 = ahora + i * 0.15;
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(0.2, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0); osc.stop(t0 + 0.32);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch (e) {}
}
async function verificarTicketsNuevos() {
  if (!session || session.type !== 'staff') return;
  try {
    // Chequeo liviano (solo id, asunto y si necesita atención) en vez de /api/tickets completo: este
    // polling corre cada 60 segundos en segundo plano, en cada pestaña abierta, y /api/tickets trae
    // además el texto de TODA la conversación de cada ticket (para el buscador) — repetir eso cada
    // minuto es lo que estaba generando el consumo alto de egress en Supabase. Como acá no llega la
    // info completa, ya no se pisa cache.tickets: la bandeja se sigue actualizando sola al entrar a
    // verla o hacer una acción, pero no de fondo cada minuto.
    const nuevos = await api('GET', '/api/tickets/notificaciones');
    if (!notifTicketsConocidos) {
      notifTicketsConocidos = new Map(nuevos.filter(t => !esTicketDeReserva(t)).map(t => [t.id, !!t.necesita_atencion]));
      return;
    }
    let ticketsNuevos = 0, respuestasCliente = 0;
    nuevos.forEach(t => {
      if (esTicketDeReserva(t)) return;
      if (!notifTicketsConocidos.has(t.id)) ticketsNuevos++;
      else if (t.necesita_atencion && !notifTicketsConocidos.get(t.id)) respuestasCliente++;
    });
    notifTicketsConocidos = new Map(nuevos.filter(t => !esTicketDeReserva(t)).map(t => [t.id, !!t.necesita_atencion]));
    if (ticketsNuevos || respuestasCliente) {
      reproducirSonidoAviso();
      // showToast() hace un render() completo de la pantalla: si el agente está justo escribiendo
      // algo (una respuesta, un formulario), lo salteamos para no borrarle lo que tiene sin
      // guardar — el sonido ya le avisó, y la cantidad se va a actualizar sola en el próximo render.
      if (puedeRefrescarSinInterrumpir()) {
        const partes = [];
        if (ticketsNuevos) partes.push(`${ticketsNuevos} ticket${ticketsNuevos === 1 ? '' : 's'} nuevo${ticketsNuevos === 1 ? '' : 's'}`);
        if (respuestasCliente) partes.push(`${respuestasCliente} respuesta${respuestasCliente === 1 ? '' : 's'} de cliente`);
        showToast('🔔 ' + partes.join(' · '));
      }
    }
  } catch (e) {}
}

async function loadStaffData() {
  const [tickets, usuarios, clientes, respuestas, automatizaciones, configuracion, catalogos, documentosLegales, documentosEdificio] = await Promise.all([
    api('GET', '/api/tickets'), api('GET', '/api/usuarios'), api('GET', '/api/clientes'),
    api('GET', '/api/respuestas'), api('GET', '/api/automatizaciones'), api('GET', '/api/configuracion'),
    api('GET', '/api/catalogos'), api('GET', '/api/documentos-legales'), api('GET', '/api/documentos')
  ]);
  cache.tickets = tickets.map(mapTicket);
  cache.usuarios = usuarios;
  cache.clientes = clientes.map(c => ({ id: c.id, nombre: c.nombre, direccion: c.direccion, telefono: c.telefono, correo: c.correo, correoInformes: c.correo_informes, rol: c.rol, contactoNombre: c.contacto_nombre, rolCliente: c.rol_cliente, tienePortal: c.tiene_portal, administradoPorId: c.administrado_por_id, administradoPorNombre: c.administrado_por_nombre, esMantenimiento: c.es_mantenimiento, tieneApiKey: c.tiene_api_key }));
  cache.respuestas = respuestas;
  cache.automatizaciones = automatizaciones.map(mapAutomatizacion);
  cache.configuracion = configuracion;
  cache.documentosLegales = documentosLegales;
  cache.documentosEdificio = documentosEdificio;
  CAT = catalogos;
}

async function refreshTicket(id) {
  const [t, aceptaciones] = await Promise.all([
    api('GET', '/api/tickets/' + id),
    api('GET', `/api/tickets/${id}/aceptaciones`)
  ]);
  const mapped = mapTicket(t);
  mapped.aceptaciones = aceptaciones;
  const idx = cache.tickets.findIndex(x => x.id === id);
  if (idx >= 0) cache.tickets[idx] = mapped; else cache.tickets.unshift(mapped);
  return mapped;
}

/* ---------------- Auth ---------------- */

function currentUser() { return session && session.type === 'staff' ? session.usuario : null; }
// Devuelve el contenido del círculo de avatar: la foto de perfil si el usuario ya subió una,
// o sus iniciales como antes. Se usa en el menú lateral, el chip del panel y "Mi perfil".
function avatarInner(u) {
  return u.foto_path ? `<img src="/api/usuarios/${u.id}/foto" alt="">` : escapeHtml(initials(u.nombre, u.apellido));
}
function currentGrupo() { return session && session.type === 'cliente' ? session.cliente : null; }

async function handleLogin(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    const r = await api('POST', '/api/auth/login', { email: fd.get('email'), password: fd.get('password') });
    const me = await api('GET', '/api/auth/me');
    session = me.session;
    state.authError = '';
    if (r.type === 'staff') { state.view = 'dashboard'; await loadStaffData(); iniciarSondeoDeNotificaciones(); await abrirParteDesdeUrl(); }
    else { state.view = 'cliente-dashboard'; await loadClienteTickets(); }
  } catch (e) { state.authError = e.message; }
  render();
  return false;
}

async function handleRegister(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const password = fd.get('password'), password2 = fd.get('password2');
  if (password !== password2) { state.regError = 'Las contraseñas no coinciden.'; render(); return false; }
  try {
    await api('POST', '/api/auth/register', {
      nombre: fd.get('nombre'), apellido: fd.get('apellido'), telefono: fd.get('telefono'),
      email: fd.get('email'), cargo: fd.get('cargo'), password
    });
    const me = await api('GET', '/api/auth/me');
    session = me.session; state.regError = ''; state.view = 'dashboard';
    await loadStaffData();
    iniciarSondeoDeNotificaciones();
  } catch (e) { state.regError = e.message; }
  render();
  return false;
}

async function handleRegisterCliente(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const password = fd.get('password'), password2 = fd.get('password2');
  if (password !== password2) { state.regError = 'Las contraseñas no coinciden.'; render(); return false; }
  try {
    await api('POST', '/api/auth/register-cliente', {
      nombre: fd.get('nombre'), direccion: fd.get('direccion'), telefono: fd.get('telefono'),
      correo: fd.get('correo'), rol: fd.get('rol'), password
    });
    const me = await api('GET', '/api/auth/me');
    session = me.session; state.regError = ''; state.view = 'cliente-dashboard';
    await loadClienteTickets();
  } catch (e) { state.regError = e.message; }
  render();
  return false;
}

async function logout() {
  await api('POST', '/api/auth/logout');
  session = null; state.view = 'login'; state.authView = 'login'; state.clienteDocumentosCargados = false;
  cache = { tickets: [], usuarios: [], clientes: [], respuestas: [], automatizaciones: [], configuracion: {}, documentosEdificio: [], documentosCliente: [], perfilCliente: null, edificiosCliente: [], serviciosTecnicos: [], catalogoCostos: [] };
  notifTicketsConocidos = null; // para que el próximo login arranque con una foto nueva, no la de otra sesión
  sheetDepth = 0; despuesDePop = null; ultimoHistorialView = null; // el próximo render arranca el historial de nuevo, sin arrastrar la sesión anterior
  render();
}
function goAuth(mode) { state.authView = mode; state.authError = ''; state.regError = ''; render(); }
const VISTAS_SOLO_SUPERADMIN = ['configuracion', 'usuarios', 'automatizaciones', 'respuestas'];
function vistaPermitida(view) {
  const u = session && session.usuario;
  if (VISTAS_SOLO_SUPERADMIN.includes(view) && !(u && u.es_superadmin)) return 'perfil';
  if ((view === 'obras' || view === 'obra') && !(u && u.acceso_obras)) return 'dashboard';
  return view;
}
function go(view) {
  view = vistaPermitida(view);
  if ((state.view === 'dashboard' || state.view === 'reservas') && view !== state.view) state.selectedTickets.clear();
  if (view === 'tags' && state.view !== 'tags') state.tagsPrecarga = null; // al entrar por el menú normal, sin datos precargados de un ticket
  state.view = view;
  if (view === 'obras') state.obras = null;
  if (view === 'pedidos-insumos') { state.insumosCargado = false; state.insumoSelId = null; state.insumoRechazando = null; }
  render();
  if (view === 'estadisticas' && !state.reportes && !state.reportesCargando) cargarReportes();
}

function toggleSeleccionTicket(id, checked) {
  if (checked) state.selectedTickets.add(id); else state.selectedTickets.delete(id);
  render();
}
function limpiarSeleccion() { state.selectedTickets.clear(); render(); }

async function aplicarAccionMasivaEstado() {
  const val = document.getElementById('bulk-estado').value;
  if (!val) { showToast('Elegí un estado para aplicar.'); return; }
  const ids = Array.from(state.selectedTickets);
  for (const id of ids) { await api('PATCH', '/api/tickets/' + id, { estado: val }); }
  cache.tickets = (await api('GET', '/api/tickets')).map(mapTicket);
  showToast(`Estado actualizado en ${ids.length} ticket${ids.length === 1 ? '' : 's'}.`);
  limpiarSeleccion();
}
async function aplicarAccionMasivaAgente() {
  const val = document.getElementById('bulk-agente').value;
  if (!val) { showToast('Elegí una opción de asignación.'); return; }
  const asignadoA = val === 'ninguno' ? null : val;
  const ids = Array.from(state.selectedTickets);
  for (const id of ids) { await api('PATCH', '/api/tickets/' + id, { asignadoA }); }
  cache.tickets = (await api('GET', '/api/tickets')).map(mapTicket);
  showToast(`Agente actualizado en ${ids.length} ticket${ids.length === 1 ? '' : 's'}.`);
  limpiarSeleccion();
}

async function aplicarAccionMasivaEliminar() {
  const ids = Array.from(state.selectedTickets);
  if (!ids.length) return;
  if (!confirm(`¿Eliminar ${ids.length} ticket${ids.length === 1 ? '' : 's'} definitivamente? Esta acción no se puede deshacer.`)) return;
  for (const id of ids) { await api('DELETE', '/api/tickets/' + id); }
  cache.tickets = cache.tickets.filter(t => !state.selectedTickets.has(t.id));
  showToast(`${ids.length} ticket${ids.length === 1 ? '' : 's'} eliminado${ids.length === 1 ? '' : 's'}.`);
  limpiarSeleccion();
}

/* ---------------- Tickets (staff) ---------------- */

function fechaLocal(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function hoyStr() { return fechaLocal(new Date().toISOString()); }

const SLA_HORAS = { Alta: 24, Media: 48, Baja: 72 };
const SLA_HORA_INICIO = 9, SLA_HORA_FIN = 18; // horario laboral: lunes a viernes de 9 a 18hs
function horasHabilesEntre(inicio, fin) {
  if (!(fin > inicio)) return 0;
  let horas = 0;
  let cursor = new Date(inicio);
  while (cursor < fin) {
    const dia = cursor.getDay(); // 0=domingo, 6=sábado
    if (dia === 0 || dia === 6) {
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0);
      continue;
    }
    const inicioDia = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), SLA_HORA_INICIO, 0, 0, 0);
    const finDia = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), SLA_HORA_FIN, 0, 0, 0);
    const tramoInicio = cursor < inicioDia ? inicioDia : cursor;
    const finVentana = fin < finDia ? fin : finDia;
    if (tramoInicio < finVentana) horas += (finVentana - tramoInicio) / 3600000;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0);
  }
  return horas;
}
function ticketVencido(t) {
  if (['Esperando al Cliente', 'Cerrado', 'Resuelto'].includes(t.estado)) return false;
  if (t.ultimoMensajeTipo !== 'entrante' || !t.ultimoMensajeFecha) return false;
  const horas = horasHabilesEntre(new Date(t.ultimoMensajeFecha), new Date());
  const umbral = SLA_HORAS[t.prioridad] || 48;
  return horas >= umbral;
}

function filteredTickets() {
  const f = state.filters;
  return cache.tickets
    .filter(t => !esTicketDeReserva(t))
    .filter(t => f.estado === 'todos' ? (t.estado !== 'Cerrado' && t.estado !== 'Resuelto') : t.estado === f.estado)
    .filter(t => f.categoria === 'todas' || t.categoria === f.categoria)
    .filter(t => f.prioridad === 'todas' || t.prioridad === f.prioridad)
    .filter(t => f.grupo === 'todos' || t.grupoId === f.grupo)
    .filter(t => f.agente === 'todos' ? true : (f.agente === 'sin-asignar' ? !t.asignadoA : t.asignadoA === f.agente))
    .filter(t => !f.fecha || fechaLocal(t.creado) === f.fecha)
    .filter(t => { if (!f.search) return true; const s = f.search.toLowerCase(); return t.asunto.toLowerCase().includes(s) || t.numero.toLowerCase().includes(s) || t.remitenteNombre.toLowerCase().includes(s) || t.remitenteEmail.toLowerCase().includes(s) || (t.edificio || '').toLowerCase().includes(s) || (t.mensajesTexto || '').toLowerCase().includes(s); })
    .sort((a, b) => new Date(b.actualizado) - new Date(a.actualizado));
}
function setFilter(k, v) { state.filters[k] = v; state.paginaTickets = 1; render(); }
const TICKETS_POR_PAGINA = 20;
function irAPagina(n) { state.paginaTickets = n; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); }

async function openTicket(id) {
  // Recuerda desde qué sección se abrió (Reservas, bandeja general, etc.) para que "Volver" regrese
  // ahí y no siempre a la bandeja general — antes te sacaba de Reservas aunque hubieras entrado desde ahí.
  if (state.view !== 'ticket') state.ticketVolverA = state.view;
  state.ticketId = id; state.view = 'ticket'; state.replyTab = 'saliente'; state.pendingAttachments = []; state.replyDraftCuerpo = '';
  render();
  await refreshTicket(id);
  render();
}
function volverDesdeTicket() {
  go(state.ticketVolverA || 'dashboard');
}
// Borrador de respuesta que armó la automatización (API) para este ticket. Nunca se envía solo:
// "Usar borrador" lo pasa a la caja de respuesta para que el equipo lo revise, edite y envíe.
function renderBorradorAuto(t) {
  const b = t.borradorAuto;
  if (!b || !b.cuerpo) return '';
  return `<div class="borrador-auto">
    <div class="borrador-auto-head">
      <span class="borrador-auto-ico">${iconoLucide('sparkles')}</span>
      <b>Borrador automático</b><span class="borrador-auto-chip">no enviado</span>
      <span class="borrador-auto-fecha">${fmtDateTime(b.creado)}</span>
    </div>
    <div class="borrador-auto-body">${escapeHtml(b.cuerpo)}</div>
    <div class="borrador-auto-acts">
      <button type="button" class="btn btn-ghost" onclick="descartarBorradorAuto('${t.id}')">${iconoLucide('trash-2')}Descartar</button>
      <button type="button" class="btn btn-primary" onclick="usarBorradorAuto('${t.id}')">${iconoLucide('corner-down-left')}Usar borrador</button>
    </div>
  </div>`;
}
function usarBorradorAuto(ticketId) {
  const t = cache.tickets.find(x => x.id === ticketId);
  if (!t || !t.borradorAuto) return;
  const escrito = (state.replyDraftCuerpo || '').trim();
  if (escrito && escrito !== t.borradorAuto.cuerpo.trim() && !confirm('Ya empezaste a escribir una respuesta. ¿Querés reemplazarla con el borrador?')) return;
  state.replyTab = 'saliente'; state.pendingAttachments = [];
  state.replyDraftCuerpo = t.borradorAuto.cuerpo;
  render();
  const ta = document.querySelector('.reply-box textarea[name="cuerpo"]');
  if (ta) { ta.scrollIntoView({ behavior: 'smooth', block: 'center' }); setTimeout(() => ta.focus(), 300); }
}
async function descartarBorradorAuto(ticketId) {
  if (!confirm('¿Descartar este borrador automático? No se puede recuperar.')) return;
  try {
    await api('DELETE', `/api/tickets/${ticketId}/borrador`);
    await refreshTicket(ticketId);
    render();
  } catch (e) { showToast(e.message); }
}
function setReplyTab(tab) { state.replyTab = tab; state.pendingAttachments = []; render(); }

async function updateTicketField(id, field, value) {
  const body = {};
  body[field] = value === '' ? null : value;
  await api('PATCH', '/api/tickets/' + id, body);
  if (field === 'estado' && value === 'Esperando al Cliente') showToast('Correo automático enviado al cliente.');
  await refreshTicket(id);
  render();
}
async function tomarTicket(id) {
  try {
    await api('POST', '/api/tickets/' + id + '/tomar');
    await refreshTicket(id);
    render();
  } catch (e) {
    showToast(e.message);
    await refreshTicket(id);
    render();
  }
}

async function eliminarTicket(id) {
  const t = cache.tickets.find(x => x.id === id);
  if (!confirm(`¿Eliminar el ticket ${t ? t.numero : ''} definitivamente? Esta acción no se puede deshacer y borra toda la conversación.`)) return;
  try {
    await api('DELETE', '/api/tickets/' + id);
    cache.tickets = cache.tickets.filter(x => x.id !== id);
    showToast('Ticket eliminado.');
    go('dashboard');
  } catch (e) { showToast(e.message); }
}
/* ---------------- Subcategorías de Soporte Técnico (editables) ---------------- */
function onSubcatChange(ticketId, sel) {
  if (sel.value !== '__nueva__') return updateTicketField(ticketId, 'subcategoria', sel.value);
  const t = cache.tickets.find(x => x.id === ticketId);
  sel.value = (t && t.subcategoria) || '';
  state.modal = 'nueva-subcategoria'; state.subcatTicketId = ticketId; state.subcatNueva = ''; state.subcatError = '';
  render();
}
function renderNuevaSubcategoriaModal() {
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal" style="max-width:420px;">
    <h2>Nueva subcategoría</h2>
    <p class="sub">Se agrega a la lista de Soporte Técnico para todo el equipo y se elige en este ticket.</p>
    <form onsubmit="return submitNuevaSubcategoria(event)">
      <div class="field"><label>Nombre</label><input id="subcat-nueva-input" type="text" maxlength="40" value="${escapeHtml(state.subcatNueva || '')}" oninput="state.subcatNueva=this.value" placeholder="Ej: Cerrajería" autofocus></div>
      ${state.subcatError ? `<div class="error-text">${escapeHtml(state.subcatError)}</div>` : ''}
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Agregar y elegir</button></div>
    </form></div></div>`;
}
async function submitNuevaSubcategoria(ev) {
  ev.preventDefault();
  const nombre = (state.subcatNueva || '').replace(/\s+/g, ' ').trim();
  const idTicket = state.subcatTicketId;
  if (!nombre) { state.subcatError = 'Escribí el nombre de la subcategoría.'; render(); return false; }
  const existente = (CAT.SUBCATEGORIAS_SOPORTE_TECNICO || []).find(x => x.toLowerCase() === nombre.toLowerCase());
  try {
    let elegida = existente;
    if (!existente) {
      const r = await api('POST', '/api/subcategorias-soporte', { nombre });
      CAT.SUBCATEGORIAS_SOPORTE_TECNICO = r.lista; elegida = r.nombre;
    }
    closeModal();
    await updateTicketField(idTicket, 'subcategoria', elegida);
  } catch (e) { state.subcatError = e.message; render(); }
  return false;
}
async function cargarSubcategoriasConfig() {
  try {
    const r = await api('GET', '/api/subcategorias-soporte');
    CAT.SUBCATEGORIAS_SOPORTE_TECNICO = r.lista; state.subcatUsos = r.usos || {};
    render();
  } catch (e) { showToast(e.message); }
}
function renderSubcategoriasCard(tab) {
  const lista = CAT.SUBCATEGORIAS_SOPORTE_TECNICO || [];
  const usos = state.subcatUsos || {};
  const ed = state.subcatEditando;
  return `<div class="card card-narrow" style="max-width:560px;margin-top:18px;${tab === 'subcategorias' ? '' : 'display:none;'}">
    ${configSectionHead('🗂️', 'Subcategorías de Soporte Técnico', 'Las opciones que aparecen en el desplegable "Subcategoría" de los tickets de Soporte Técnico. Cualquier usuario del equipo puede agregar, renombrar o eliminar.')}
    <div class="subcat-list">
      ${lista.map((v, i) => `
        <div class="subcat-row">
          ${ed === i ? `
            <input id="subcat-edit-input" type="text" maxlength="40" value="${escapeHtml(state.subcatEditTexto || '')}" oninput="state.subcatEditTexto=this.value" onkeydown="if(event.key==='Enter'){event.preventDefault();subcatGuardarEdicion();}else if(event.key==='Escape'){subcatCancelarEdicion();}" autofocus>
            <button type="button" class="btn btn-primary btn-sm" onclick="subcatGuardarEdicion()">Guardar</button>
            <button type="button" class="btn btn-ghost btn-sm" onclick="subcatCancelarEdicion()">Cancelar</button>` : `
            <span class="subcat-name">${escapeHtml(v)}</span>
            <span class="subcat-n">${usos[v] ? usos[v] + (usos[v] === 1 ? ' ticket' : ' tickets') : 'sin usar'}</span>
            <button type="button" class="subcat-ib" title="Renombrar" onclick="subcatEditar(${i})">${iconoLucide('pencil')}</button>
            <button type="button" class="subcat-ib subcat-ib-del" title="Eliminar" onclick="subcatEliminar(${i})">${iconoLucide('trash-2')}</button>`}
        </div>`).join('')}
    </div>
    <div class="subcat-add">
      <input id="subcat-add-input" type="text" maxlength="40" placeholder="Nueva subcategoría (ej: Cerrajería)" value="${escapeHtml(state.subcatNuevaCfg || '')}" oninput="state.subcatNuevaCfg=this.value" onkeydown="if(event.key==='Enter'){event.preventDefault();subcatAgregarConfig();}">
      <button type="button" class="btn btn-primary" onclick="subcatAgregarConfig()">Agregar</button>
    </div>
    <div class="hint-text" style="margin-top:10px;">Al renombrar, los tickets que ya la usan se actualizan solos. Al eliminar, los tickets viejos conservan su texto; solo deja de ofrecerse.</div>
  </div>`;
}
async function subcatAgregarConfig() {
  const nombre = (state.subcatNuevaCfg || '').trim();
  if (!nombre) return;
  try {
    const r = await api('POST', '/api/subcategorias-soporte', { nombre });
    CAT.SUBCATEGORIAS_SOPORTE_TECNICO = r.lista; state.subcatNuevaCfg = '';
    showToast('Subcategoría agregada.');
  } catch (e) { showToast(e.message); }
}
function subcatEditar(i) { state.subcatEditando = i; state.subcatEditTexto = CAT.SUBCATEGORIAS_SOPORTE_TECNICO[i]; render(); }
function subcatCancelarEdicion() { state.subcatEditando = null; render(); }
async function subcatGuardarEdicion() {
  const viejo = CAT.SUBCATEGORIAS_SOPORTE_TECNICO[state.subcatEditando];
  try {
    const r = await api('PUT', '/api/subcategorias-soporte', { viejo, nuevo: state.subcatEditTexto });
    CAT.SUBCATEGORIAS_SOPORTE_TECNICO = r.lista; state.subcatEditando = null;
    await cargarSubcategoriasConfig();
    cache.tickets = (await api('GET', '/api/tickets')).map(mapTicket);
    showToast('Subcategoría renombrada.');
  } catch (e) { showToast(e.message); }
}
async function subcatEliminar(i) {
  const nombre = CAT.SUBCATEGORIAS_SOPORTE_TECNICO[i];
  const n = (state.subcatUsos || {})[nombre] || 0;
  const aviso = n ? `"${nombre}" la usan ${n} ticket(s). Esos tickets conservan el texto, pero deja de ofrecerse. ¿Eliminarla?` : `¿Eliminar la subcategoría "${nombre}"?`;
  if (!confirm(aviso)) return;
  try {
    const res = await fetch('/api/subcategorias-soporte', { method: 'DELETE', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nombre }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Error de red');
    CAT.SUBCATEGORIAS_SOPORTE_TECNICO = data.lista;
    await cargarSubcategoriasConfig();
    showToast('Subcategoría eliminada.');
  } catch (e) { showToast(e.message); }
}
function openFusionarTicketModal(id) { state.modal = 'fusionar-ticket'; state.fusionarTicketId = id; state.fusionarBusqueda = ''; render(); }
function refreshFusionarLista() {
  const el = document.getElementById('fusionar-lista');
  if (el) el.innerHTML = renderFusionarLista();
}
function onFusionarBusquedaChange(input) { state.fusionarBusqueda = input.value; refreshFusionarLista(); }
function renderFusionarLista() {
  const q = (state.fusionarBusqueda || '').trim().toLowerCase();
  const candidatos = cache.tickets
    .filter(t => t.id !== state.fusionarTicketId)
    .filter(t => !q || t.numero.toLowerCase().includes(q) || t.asunto.toLowerCase().includes(q) || (t.remitenteNombre || '').toLowerCase().includes(q) || (t.remitenteEmail || '').toLowerCase().includes(q))
    .slice(0, 30);
  if (!candidatos.length) return `<div class="empty-state" style="padding:20px;"><div class="big" style="font-size:14px;">Sin resultados</div></div>`;
  return candidatos.map(t => `
    <label class="stub" style="cursor:pointer;padding:10px 12px;">
      <input type="radio" name="fusionarOtroId" value="${t.id}" style="margin-right:10px;">
      <div class="stub-body" style="min-width:0;">
        <div class="stub-top"><div class="stub-asunto" style="font-size:13.5px;">${t.numero} · ${escapeHtml(t.asunto)}</div></div>
        <div class="stub-remitente" style="font-size:12px;">${escapeHtml(t.remitenteNombre)} · ${escapeHtml(t.remitenteEmail)}</div>
      </div>
    </label>`).join('');
}
function renderFusionarTicketModal() {
  const t = cache.tickets.find(x => x.id === state.fusionarTicketId);
  if (!t) return '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Fusionar con otro ticket</h2>
    <p class="sub">Vas a fusionar <strong>${t.numero} · ${escapeHtml(t.asunto)}</strong> con el que elijas abajo. Todos los mensajes van a quedar juntos en este ticket, y el otro se elimina.</p>
    <form onsubmit="return submitFusionarTicket(event)">
      <div class="field"><label>Buscar ticket (número, asunto o remitente)</label><input type="text" oninput="onFusionarBusquedaChange(this)" placeholder="Escribí para buscar…"></div>
      <div id="fusionar-lista" style="max-height:280px;overflow-y:auto;border:1px solid var(--line);border-radius:10px;">${renderFusionarLista()}</div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Fusionar</button></div>
    </form></div></div>`;
}
async function submitFusionarTicket(ev) {
  ev.preventDefault();
  const otroTicketId = document.querySelector('input[name="fusionarOtroId"]:checked')?.value;
  if (!otroTicketId) { showToast('Elegí con qué ticket fusionar.'); return false; }
  if (!confirm('¿Fusionar los dos tickets? Esta acción no se puede deshacer.')) return false;
  try {
    const destinoId = state.fusionarTicketId;
    await api('POST', `/api/tickets/${destinoId}/fusionar`, { otroTicketId });
    cache.tickets = (await api('GET', '/api/tickets')).map(mapTicket);
    state.modal = null;
    showToast('Tickets fusionados.');
    state.view = 'ticket'; state.ticketId = destinoId;
    render();
  } catch (e) { showToast(e.message); }
  return false;
}

function openNuevoCorreoModal() { state.modal = 'nuevo-correo'; render(); }
function closeModal() { if (sheetDepth > 0 && SHEETS_MOVIL.includes(state.modal)) { salirDeSheets(); return; } state.modal = null; state.subcatError = ''; state.insumoForm = null; state.editandoPasos = []; state.editandoServicioTecnicoId = null; state.pendingAttachments = []; state.pendingPresupuestos = []; state.pendingCostosServicio = []; state.documentoEdificioArchivo = null; state.fusionarTicketId = null; state.fusionarBusqueda = ''; state.catalogoCostoEditId = null; state.duplicarNombreBase = null; state.historialAutomatizacionId = null; state.historialAutomatizacionDatos = null; state.nuevoServicioFechaPrefijada = null; render(); }

async function submitNuevoCorreo(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    const r = await api('POST', '/api/tickets', {
      remitenteNombre: fd.get('remitenteNombre'), remitenteEmail: fd.get('remitenteEmail'),
      asunto: fd.get('asunto'), cuerpo: fd.get('cuerpo')
    });
    const mapped = mapTicket(r.ticket);
    cache.tickets.unshift(mapped);
    state.modal = null;
    openTicket(mapped.id);
    if (!r.automatizado) showToast('Nuevo ticket creado: ' + mapped.numero);
  } catch (e) { showToast(e.message); }
  return false;
}

const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
function attachIcon(t) { return t === 'imagen' ? '&#128247;' : t === 'video' ? '&#127909;' : t === 'pdf' ? '&#128196;' : '&#128206;'; }
function fmtSize(b) { return b < 1024 * 1024 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / (1024 * 1024)).toFixed(1) + ' MB'; }
function tipoAdjunto(mime) { if (mime.startsWith('image/')) return 'imagen'; if (mime.startsWith('video/')) return 'video'; if (mime === 'application/pdf') return 'pdf'; return 'archivo'; }
function renderPendingChips() {
  if (!state.pendingAttachments.length) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">${state.pendingAttachments.map(a => `
    <span class="tag tag-cat" style="gap:6px;padding:6px 10px;">${attachIcon(a.tipo)} ${escapeHtml(a.nombre)} <span style="opacity:.7;">(${fmtSize(a.size)})</span>
    <button type="button" onclick="removePendingAttachment('${a.id}')" style="border:none;background:none;cursor:pointer;color:var(--stamp-red);font-weight:700;padding:0 0 0 4px;">&times;</button></span>`).join('')}</div>`;
}
function refreshPendingChips() { const el = document.getElementById('pending-attachments'); if (el) el.innerHTML = renderPendingChips(); }
function addPendingAttachments(input) {
  Array.from(input.files || []).forEach(file => {
    if (file.size > ATTACH_MAX_BYTES) { showToast(`"${file.name}" pesa demasiado (máx. 20 MB).`); return; }
    const reader = new FileReader();
    reader.onload = () => { state.pendingAttachments.push({ id: uid(), nombre: file.name, tipo: tipoAdjunto(file.type || ''), size: file.size, dataUrl: reader.result }); refreshPendingChips(); };
    reader.readAsDataURL(file);
  });
  input.value = '';
}
function removePendingAttachment(id) { state.pendingAttachments = state.pendingAttachments.filter(a => a.id !== id); refreshPendingChips(); }

async function submitReply(ev, ticketId) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const cuerpo = fd.get('cuerpo').trim();
  if (!cuerpo) return false;
  try {
    if (state.replyTab === 'saliente') {
      const ccRaw = (fd.get('cc') || '').trim();
      const cc = ccRaw ? ccRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
      await api('POST', `/api/tickets/${ticketId}/mensajes`, {
        tipo: 'saliente', cuerpo, cc, adjuntos: state.pendingAttachments, incluirFirma: fd.get('incluirFirma') === 'on',
        documentoLegalId: fd.get('documentoLegalId') || null
      });
      state.pendingAttachments = [];
    } else if (state.replyTab === 'nota') {
      await api('POST', `/api/tickets/${ticketId}/mensajes`, { tipo: 'nota', cuerpo });
    } else {
      await api('POST', `/api/tickets/${ticketId}/mensajes`, { tipo: 'entrante', cuerpo });
    }
    state.replyDraftCuerpo = '';
    await refreshTicket(ticketId);
    render();
  } catch (e) { showToast(e.message); }
  return false;
}

/* ---------------- Clientes ---------------- */

async function loadClienteDetalleTickets(id) {
  const rows = await api('GET', `/api/clientes/${id}/tickets`);
  return rows.map(mapTicket);
}
function openGrupoDetail(id) { state.view = 'grupo'; state.grupoId = id; render(); }
function openNuevoGrupoModal() { state.modal = 'nuevo-grupo'; state.editGrupoId = null; render(); }
function openEditarGrupoModal(id) { state.modal = 'editar-grupo'; state.editGrupoId = id; render(); }

async function submitGrupo(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const payload = { nombre: fd.get('nombre'), direccion: fd.get('direccion'), telefono: fd.get('telefono'), contactoNombre: fd.get('contactoNombre'), correo: fd.get('correo'), correoInformes: fd.get('correoInformes'), rolCliente: fd.get('rolCliente'), portalPassword: (fd.get('portalPassword') || '').trim(), administradoPorId: fd.get('administradoPorId') || null, esMantenimiento: fd.get('esMantenimiento') === 'on' };
  try {
    if (state.modal === 'editar-grupo') await api('PUT', '/api/clientes/' + state.editGrupoId, payload);
    else await api('POST', '/api/clientes', payload);
    cache.clientes = (await api('GET', '/api/clientes')).map(c => ({ id: c.id, nombre: c.nombre, direccion: c.direccion, telefono: c.telefono, correo: c.correo, correoInformes: c.correo_informes, rol: c.rol, contactoNombre: c.contacto_nombre, rolCliente: c.rol_cliente, tienePortal: c.tiene_portal, administradoPorId: c.administrado_por_id, administradoPorNombre: c.administrado_por_nombre, esMantenimiento: c.es_mantenimiento, tieneApiKey: c.tiene_api_key }));
    state.modal = null;
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
async function deleteGrupo(id) {
  if (!confirm('¿Eliminar este cliente? Los tickets asignados quedarán sin cliente.')) return;
  await api('DELETE', '/api/clientes/' + id);
  cache.clientes = cache.clientes.filter(g => g.id !== id);
  cache.tickets.forEach(t => { if (t.grupoId === id) t.grupoId = null; });
  go('grupos');
}

/* ---------------- Respuestas predefinidas ---------------- */

function openNuevaRespuestaModal() { state.modal = 'nueva-respuesta'; state.editRespuestaId = null; render(); }
function openEditarRespuestaModal(id) { state.modal = 'editar-respuesta'; state.editRespuestaId = id; render(); }
async function submitRespuesta(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const titulo = fd.get('titulo').trim(), cuerpo = fd.get('cuerpo').trim();
  if (!titulo || !cuerpo) return false;
  if (state.modal === 'editar-respuesta') await api('PUT', '/api/respuestas/' + state.editRespuestaId, { titulo, cuerpo });
  else await api('POST', '/api/respuestas', { titulo, cuerpo });
  cache.respuestas = await api('GET', '/api/respuestas');
  state.modal = null; render();
  return false;
}
async function deleteRespuesta(id) {
  if (!confirm('¿Eliminar esta respuesta predefinida?')) return;
  await api('DELETE', '/api/respuestas/' + id);
  cache.respuestas = cache.respuestas.filter(r => r.id !== id);
  render();
}
function insertCanned(selectEl) {
  const id = selectEl.value; if (!id) return;
  const c = cache.respuestas.find(x => x.id === id);
  const textarea = selectEl.closest('form').querySelector('textarea[name="cuerpo"]');
  if (c && textarea) { textarea.value = c.cuerpo; textarea.focus(); }
  selectEl.value = '';
}

/* ---------------- Documentos legales (firma electrónica) ---------------- */

function openNuevoDocumentoModal() { state.modal = 'nuevo-documento'; state.editDocumentoId = null; render(); }
function openEditarDocumentoModal(id) { state.modal = 'editar-documento'; state.editDocumentoId = id; render(); }
async function submitDocumento(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const nombre = fd.get('nombre').trim(), texto = fd.get('texto').trim(), activo = fd.get('activo') === 'on';
  if (!nombre || !texto) return false;
  if (state.modal === 'editar-documento') await api('PUT', '/api/documentos-legales/' + state.editDocumentoId, { nombre, texto, activo });
  else await api('POST', '/api/documentos-legales', { nombre, texto });
  cache.documentosLegales = await api('GET', '/api/documentos-legales');
  state.modal = null; render();
  return false;
}
async function deleteDocumento(id) {
  if (!confirm('¿Eliminar este documento? No afecta a las aceptaciones ya firmadas (quedan igual con su copia guardada).')) return;
  await api('DELETE', '/api/documentos-legales/' + id);
  cache.documentosLegales = cache.documentosLegales.filter(d => d.id !== id);
  render();
}
function renderDocumentos() {
  const rows = cache.documentosLegales.map(d => `
    <div class="card" style="margin-bottom:12px;opacity:${d.activo ? '1' : '.55'};">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">
        <div style="flex:1;min-width:200px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
            <span style="font-weight:600;font-size:14.5px;">${escapeHtml(d.nombre)}</span>
            <span class="tag ${d.activo ? 'tag-resuelto' : 'tag-cerrado'}">${d.activo ? 'Activo' : 'Pausado'}</span>
          </div>
          <div style="font-size:13px;color:var(--ink-soft);white-space:pre-wrap;max-height:80px;overflow:hidden;">${escapeHtml(d.texto.slice(0, 220))}${d.texto.length > 220 ? '…' : ''}</div>
        </div>
        <div style="display:flex;gap:8px;flex:none;">
          <button class="btn btn-ghost" onclick="openEditarDocumentoModal('${d.id}')">Editar</button>
          <button class="btn btn-danger" onclick="deleteDocumento('${d.id}')">Eliminar</button>
        </div>
      </div>
    </div>`).join('');
  const list = cache.documentosLegales.length ? rows : `<div class="empty-state"><div class="big">Todavía no hay documentos cargados</div></div>`;
  return `<div class="page-head"><div><h1>Documentos Tipo</h1><div class="sub">Descargos u otros textos que el cliente puede leer y aceptar con firma electrónica al responder un ticket</div></div><button class="btn btn-primary" onclick="openNuevoDocumentoModal()">+ Nuevo documento</button></div>${list}`;
}

/* ---------------- Documentos del edificio (actas, manuales, contratos) ---------------- */
const CATEGORIAS_DOCUMENTO_EDIFICIO = ['Acta de servicio', 'Manual', 'Contrato', 'Reglamento', 'Otro'];
function renderDocumentosEdificio() {
  const rows = cache.documentosEdificio.map(d => `
    <div class="card" style="margin-bottom:12px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">
        <div style="flex:1;min-width:200px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
            <span style="font-weight:600;font-size:14.5px;">${escapeHtml(d.nombre)}</span>
            <span class="tag">${escapeHtml(d.categoria)}</span>
          </div>
          <div style="font-size:13px;color:var(--ink-soft);">${d.cliente_nombre ? `Edificio: ${escapeHtml(d.cliente_nombre)}` : 'Visible para todos los clientes'} · Subido por ${escapeHtml(d.subido_por || '—')} · ${fmtDateTime(d.creado)}</div>
        </div>
        <div style="display:flex;gap:8px;flex:none;">
          <a class="btn btn-ghost" href="/api/documentos/${d.id}/descargar" target="_blank" rel="noopener">Ver</a>
          <button class="btn btn-danger" onclick="deleteDocumentoEdificio('${d.id}')">Eliminar</button>
        </div>
      </div>
    </div>`).join('');
  const list = cache.documentosEdificio.length ? rows : `<div class="empty-state"><div class="big">Todavía no subiste documentos</div></div>`;
  return `<div class="page-head"><div><h1>Documentos edificio</h1><div class="sub">Actas de servicio, manuales o contratos que el cliente puede ver y descargar desde su portal</div></div><button class="btn btn-primary" onclick="openNuevoDocumentoEdificioModal()">+ Subir documento</button></div>${list}`;
}
function openNuevoDocumentoEdificioModal() { state.modal = 'nuevo-documento-edificio'; state.documentoEdificioArchivo = null; render(); }
function onDocumentoEdificioFileChange(input) {
  const file = (input.files || [])[0];
  if (!file) return;
  if (file.size > ATTACH_MAX_BYTES) { showToast('El archivo pesa demasiado (máx. 20 MB).'); input.value = ''; return; }
  const reader = new FileReader();
  reader.onload = () => {
    state.documentoEdificioArchivo = { nombre: file.name, size: file.size, dataUrl: reader.result };
    const nombreInput = document.querySelector('#nuevo-documento-edificio-form [name="nombre"]');
    if (nombreInput && !nombreInput.value) nombreInput.value = file.name;
    const info = document.getElementById('documento-edificio-archivo-info');
    if (info) info.textContent = `Archivo elegido: ${file.name}`;
  };
  reader.readAsDataURL(file);
}
function renderNuevoDocumentoEdificioModal() {
  // Los apartamentos no tienen documentos propios: siempre ven los del Edificio del que dependen.
  // Por eso no aparecen acá como destino — subir algo "a" un apartamento no tendría efecto.
  const clientesOpts = cache.clientes.filter(c => c.rolCliente !== 'Apartamento').map(c => `<option value="${c.id}">${escapeHtml(c.nombre)}</option>`).join('');
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Subir documento</h2><p class="sub">El cliente lo va a ver en su portal, en la sección Documentos.</p>
    <form id="nuevo-documento-edificio-form" onsubmit="return submitNuevoDocumentoEdificio(event)">
      <div class="field"><label>Archivo</label><input type="file" accept="image/*,application/pdf" onchange="onDocumentoEdificioFileChange(this)" required><div class="hint-text" id="documento-edificio-archivo-info">PDF o imagen, máx. 20 MB.</div></div>
      <div class="field"><label>Nombre</label><input name="nombre" placeholder="Ej: Acta de asamblea marzo 2026" required></div>
      <div class="field"><label>Categoría</label><select name="categoria">${CATEGORIAS_DOCUMENTO_EDIFICIO.map(c => `<option value="${c}">${c}</option>`).join('')}</select></div>
      <div class="field"><label>Edificio / cliente</label><select name="clienteId"><option value="">Todos los clientes</option>${clientesOpts}</select></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Subir</button></div>
    </form></div></div>`;
}
async function submitNuevoDocumentoEdificio(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const nombre = fd.get('nombre').trim();
  const categoria = fd.get('categoria');
  const clienteId = fd.get('clienteId') || null;
  if (!nombre) return false;
  if (!state.documentoEdificioArchivo) { showToast('Elegí un archivo.'); return false; }
  try {
    await api('POST', '/api/documentos', { nombre, categoria, clienteId, dataUrl: state.documentoEdificioArchivo.dataUrl });
    cache.documentosEdificio = await api('GET', '/api/documentos');
    state.documentoEdificioArchivo = null;
    closeModal();
    showToast('Documento subido.');
  } catch (e) { showToast(e.message); }
  return false;
}
async function deleteDocumentoEdificio(id) {
  if (!confirm('¿Eliminar este documento? El cliente ya no va a poder verlo.')) return;
  try {
    await api('DELETE', '/api/documentos/' + id);
    cache.documentosEdificio = cache.documentosEdificio.filter(d => d.id !== id);
    render();
  } catch (e) { showToast(e.message); }
}

/* ---------------- Automatizaciones ---------------- */

function openNuevaAutomatizacionModal() {
  state.modal = 'nueva-automatizacion'; state.editAutomatizacionId = null; state.duplicarNombreBase = null;
  state.editandoPasos = [{ id: uid(), matchAny: false, palabras: '', respuestaId: cache.respuestas[0] ? cache.respuestas[0].id : '', accionEstado: 'Sin cambio', asignadoA: null, soloNuevoTicket: false }];
  render();
}
function openEditarAutomatizacionModal(id) {
  const a = cache.automatizaciones.find(x => x.id === id);
  state.modal = 'editar-automatizacion'; state.editAutomatizacionId = id;
  state.editandoPasos = a ? a.pasos.map(p => ({ id: p.id, matchAny: !!p.matchAny, palabras: (p.palabras || []).join(', '), respuestaId: p.respuestaId, accionEstado: p.accionEstado || 'Sin cambio', asignadoA: p.asignadoA || null, soloNuevoTicket: !!p.soloNuevoTicket })) : [];
  render();
}
function leerPasosDesdeDom() {
  return Array.from(document.querySelectorAll('.paso-row')).map(row => ({
    id: row.dataset.pasoId, matchAny: row.querySelector('[data-field="matchAny"]').checked,
    palabras: row.querySelector('[data-field="palabras"]').value, respuestaId: row.querySelector('[data-field="respuestaId"]').value,
    accionEstado: row.querySelector('[data-field="accionEstado"]').value,
    asignadoA: row.querySelector('[data-field="asignadoA"]') ? row.querySelector('[data-field="asignadoA"]').value || null : null,
    soloNuevoTicket: row.querySelector('[data-field="soloNuevoTicket"]') ? row.querySelector('[data-field="soloNuevoTicket"]').checked : false
  }));
}
function refreshPasosEditor() { const el = document.getElementById('pasos-container'); if (el) el.innerHTML = renderPasosEditor(); }
function agregarPasoEditor() {
  state.editandoPasos = leerPasosDesdeDom();
  state.editandoPasos.push({ id: uid(), matchAny: true, palabras: '', respuestaId: cache.respuestas[0] ? cache.respuestas[0].id : '', accionEstado: 'Sin cambio', asignadoA: null, soloNuevoTicket: false });
  refreshPasosEditor();
}
function quitarPasoEditor(id) { state.editandoPasos = leerPasosDesdeDom().filter(p => p.id !== id); refreshPasosEditor(); }
function onPasoMatchAnyChange(id, checked) {
  const row = document.querySelector(`.paso-row[data-paso-id="${id}"]`); if (!row) return;
  const wrap = row.querySelector('[data-field-wrap="palabras"]'); if (wrap) wrap.style.display = checked ? 'none' : '';
}
async function submitAutomatizacion(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const nombre = fd.get('nombre').trim(), activo = fd.get('activo') === 'on';
  if (!nombre) return false;
  const pasosRaw = leerPasosDesdeDom();
  if (!pasosRaw.length) { showToast('Agregá al menos un paso.'); return false; }
  const pasos = [];
  for (const p of pasosRaw) {
    if (!p.respuestaId) { showToast('Elegí una respuesta predefinida en cada paso.'); return false; }
    if (!p.matchAny && !p.palabras.trim()) { showToast('Completá palabras clave o marcá "cualquier respuesta".'); return false; }
    pasos.push({ matchAny: p.matchAny, palabras: p.matchAny ? [] : p.palabras.split(',').map(s => s.trim().toLowerCase()).filter(Boolean), respuestaId: p.respuestaId, accionEstado: p.accionEstado, asignadoA: p.asignadoA || null, soloNuevoTicket: p.soloNuevoTicket });
  }
  try {
    if (state.modal === 'editar-automatizacion') await api('PUT', '/api/automatizaciones/' + state.editAutomatizacionId, { nombre, activo, pasos });
    else await api('POST', '/api/automatizaciones', { nombre, activo, pasos });
    const autos = await api('GET', '/api/automatizaciones');
    cache.automatizaciones = autos.map(mapAutomatizacion);
    state.modal = null; state.editandoPasos = []; state.duplicarNombreBase = null;
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
async function deleteAutomatizacion(id) {
  const a = cache.automatizaciones.find(x => x.id === id);
  const aviso = a && a.enCurso
    ? `Ojo: hay ${a.enCurso} ticket${a.enCurso === 1 ? '' : 's'} esperando el próximo paso de "${a.nombre}". Si la eliminás, esos tickets no van a seguir la cadena (no se borran ni se tocan, simplemente no va a pasar nada más automático ahí).\n\n¿Eliminar igual?`
    : '¿Eliminar esta automatización?';
  if (!confirm(aviso)) return;
  await api('DELETE', '/api/automatizaciones/' + id);
  cache.automatizaciones = cache.automatizaciones.filter(a => a.id !== id);
  render();
}
async function toggleAutomatizacion(id) {
  await api('POST', '/api/automatizaciones/' + id + '/toggle');
  const a = cache.automatizaciones.find(x => x.id === id); if (a) a.activo = !a.activo;
  render();
}

/* ---------------- Perfil / firma ---------------- */

async function submitPerfil(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    await api('PUT', '/api/usuarios/me', { nombre: fd.get('nombre'), apellido: fd.get('apellido'), telefono: fd.get('telefono'), cargo: fd.get('cargo'), password: fd.get('password') || undefined });
    const me = await api('GET', '/api/auth/me');
    session = me.session;
    showToast('Perfil actualizado.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
function signCmd(cmd) { const e = document.getElementById('firma-editor'); e.focus(); document.execCommand(cmd, false, null); }
function insertFirmaImage(input) {
  const file = input.files[0]; if (!file) return;
  if (file.size > 1.5 * 1024 * 1024) { showToast('La imagen es muy pesada (máx. 1.5 MB).'); input.value = ''; return; }
  const reader = new FileReader();
  reader.onload = () => { const e = document.getElementById('firma-editor'); e.focus(); document.execCommand('insertImage', false, reader.result); };
  reader.readAsDataURL(file); input.value = '';
}
function clearFirma() { const e = document.getElementById('firma-editor'); e.innerHTML = ''; e.focus(); }
async function subirFotoPerfil(input) {
  const file = input.files[0]; if (!file) return;
  if (!file.type.startsWith('image/')) { showToast('Elegí un archivo de imagen.'); input.value = ''; return; }
  if (file.size > 5 * 1024 * 1024) { showToast('La imagen no puede pesar más de 5 MB.'); input.value = ''; return; }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const r = await api('PUT', '/api/usuarios/me/foto', { dataUrl: reader.result });
      session.usuario.foto_path = r.fotoPath;
      showToast('Foto de perfil actualizada.');
      render();
    } catch (e) { showToast(e.message); }
  };
  reader.readAsDataURL(file); input.value = '';
}
async function quitarFotoPerfil() {
  if (!confirm('¿Quitar tu foto de perfil?')) return;
  try {
    await api('DELETE', '/api/usuarios/me/foto');
    session.usuario.foto_path = null;
    showToast('Foto de perfil eliminada.');
    render();
  } catch (e) { showToast(e.message); }
}
async function saveFirma() {
  const html = document.getElementById('firma-editor').innerHTML.trim();
  await api('PUT', '/api/usuarios/me/firma', { html });
  session.usuario.firma_html = html;
  showToast('Firma guardada.');
  render();
}

async function generarCodigoTelegram() {
  const el = document.getElementById('codigo-telegram');
  try {
    const r = await api('POST', '/api/usuarios/me/telegram/generar-codigo');
    if (el) el.innerHTML = `
      <div class="hint-text">Abrí Telegram, entrá a la conversación con nuestro bot y mandale por privado este código:</div>
      <div style="font-family:monospace;font-size:20px;font-weight:700;letter-spacing:2px;background:var(--brand-tint);color:var(--brand);padding:10px 14px;border-radius:8px;text-align:center;margin-top:8px;">${r.codigo}</div>
      <div class="hint-text" style="margin-top:8px;">En cuanto lo recibamos, se vincula solo (puede tardar hasta 1 minuto).</div>`;
  } catch (e) { showToast(e.message); }
}
async function desvincularTelegram() {
  if (!confirm('¿Desvincular tu Telegram? Vas a dejar de recibir recordatorios privados hasta que lo vuelvas a vincular.')) return;
  await api('POST', '/api/usuarios/me/telegram/desvincular');
  session.usuario.telegram_chat_id = null;
  showToast('Telegram desvinculado.');
  render();
}

/* ---------------- Calendario de instalaciones ---------------- */

const DIAS_SEMANA = [['lunes', 'Lunes'], ['martes', 'Martes'], ['miercoles', 'Miércoles'], ['jueves', 'Jueves'], ['viernes', 'Viernes'], ['sabado', 'Sábado'], ['domingo', 'Domingo']];

async function renderCalendarioAsync() {
  const [cfgData, citas, serviciosTecnicos] = await Promise.all([api('GET', '/api/calendario-config'), api('GET', '/api/citas'), api('GET', '/api/servicios-tecnicos')]);
  cache.calendarioConfig = cfgData.config || {};
  cache.calendarioEdificios = cfgData.edificios || [];
  cache.googleServiceEmail = cfgData.googleServiceEmail;
  cache.citas = citas;
  cache.serviciosTecnicos = serviciosTecnicos;
  return renderCalendarioHtml();
}

function generarVistaPreviaCalendario() {
  const form = document.getElementById('form-calendario');
  const fd = new FormData(form);
  const mapaIngles = { lunes: 'Mon', martes: 'Tue', miercoles: 'Wed', jueves: 'Thu', viernes: 'Fri', sabado: 'Sat', domingo: 'Sun' };
  const bloques = [];

  DIAS_SEMANA.forEach(([key, label]) => {
    if (fd.get('activo_' + key) !== 'on') return;
    const asign = {};
    [1, 2, 3, 4, 5].forEach(n => { const v = fd.get(`oc_${key}_${n}`); if (v) asign[n] = v; });

    const filas = [];
    const hoy = new Date();
    for (let i = 0; i < 90 && filas.length < 8; i++) {
      const d = new Date(hoy.getTime() + i * 86400000);
      const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Montevideo', weekday: 'short' }).format(d);
      if (wd !== mapaIngles[key]) continue;
      const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
      const ocurrencia = Math.ceil(Number(dateStr.split('-')[2]) / 7);
      const fechaLegible = d.toLocaleDateString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Montevideo' });
      filas.push({ fechaLegible, ocurrencia, asignado: asign[ocurrencia] || null });
    }
    bloques.push({ label, filas });
  });

  const el = document.getElementById('vista-previa-calendario');
  if (!bloques.length) { el.innerHTML = `<div class="hint-text">No hay ningún día activo para mostrar.</div>`; return; }

  el.innerHTML = bloques.map(b => `
    <div style="margin-bottom:14px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:6px;">${b.label}</div>
      <div style="display:flex;flex-direction:column;gap:4px;">
        ${b.filas.map(f => `
          <div style="display:flex;justify-content:space-between;font-size:13px;padding:6px 10px;background:var(--paper);border-radius:6px;">
            <span>${f.fechaLegible} <span style="color:var(--ink-soft);">(${f.ocurrencia}° del mes)</span></span>
            <strong style="color:${f.asignado ? 'var(--brand)' : 'var(--ink-soft)'};">${f.asignado ? escapeHtml(f.asignado) : 'Sin restricción'}</strong>
          </div>`).join('')}
      </div>
    </div>`).join('');
}

async function submitCalendarioConfig(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const diasHorarios = {};
  DIAS_SEMANA.forEach(([key]) => {
    const asignacionOcurrencias = {};
    [1, 2, 3, 4, 5].forEach(n => {
      const v = (fd.get(`oc_${key}_${n}`) || '').trim();
      if (v) asignacionOcurrencias[n] = v;
    });
    diasHorarios[key] = { activo: fd.get('activo_' + key) === 'on', inicio: fd.get('inicio_' + key) || '09:00', fin: fd.get('fin_' + key) || '18:00', asignacionOcurrencias };
  });
  const config = {
    activo: fd.get('agendaActiva') === 'on',
    duracionMinutos: Number(fd.get('duracionMinutos')) || 60,
    minNoticeDays: Number(fd.get('minNoticeDays')),
    diasVisibles: Number(fd.get('diasVisibles')) || 21,
    googleCalendarId: fd.get('googleCalendarId').trim(),
    diasHorarios
  };
  const edificios = fd.get('edificios').split('\n').map(s => s.trim()).filter(Boolean);
  try {
    await api('PUT', '/api/calendario-config', { config });
    await api('PUT', '/api/calendario-edificios', { edificios });
    showToast('Configuración de agenda guardada.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}

async function probarGoogleCalendar() {
  const el = document.getElementById('resultado-google');
  el.innerHTML = 'Probando…';
  try {
    const r = await api('POST', '/api/calendario-config/probar');
    el.innerHTML = `<span style="color:var(--stamp-green);font-weight:600;">Conectado a: ${escapeHtml(r.nombre)} ✓</span>`;
  } catch (e) { el.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`; }
}

function copiarEnlaceAgenda() {
  const url = window.location.origin + '/agendar';
  navigator.clipboard.writeText(url).then(() => showToast('Enlace copiado.'));
}

function renderCalendarioHtml() {
  const c = cache.calendarioConfig || {};
  const seg = (items, cur, fn) => `<div class="cl-seg">${items.map(s => `<button type="button" class="cl-seg-b ${cur === s.v ? 'on' : ''}" onclick="${fn}('${s.v}')">${s.ico ? iconoLucide(s.ico) : ''}${s.label}${s.n !== undefined ? ` <b>${s.n}</b>` : ''}</button>`).join('')}</div>`;
  const subTab = state.calendarioSubTab || 'domotica';
  const vista = state.calendarioDomoticaVista || 'lista';
  const vistaActual = subTab === 'config' ? 'config' : vista;
  const subTabsHtml = seg([{ v: 'lista', label: 'Lista', ico: 'list' }, { v: 'calendario', label: 'Calendario', ico: 'calendar-days' }, { v: 'config', label: 'Configuración', ico: 'settings' }], vistaActual, 'cambiarVistaDomotica');
  const tab = state.calendarioTab || 'turnos';
  const citas = cache.citas || [];
  const nProx = citas.filter(ci => ci.estado !== 'realizada' && ci.estado !== 'cancelada').length;
  const nReal = citas.filter(ci => ci.estado === 'realizada').length;
  const tabsHtml = seg([{ v: 'turnos', label: 'Próximos turnos', n: nProx }, { v: 'realizados', label: 'Agenda realizada', n: nReal }], tab, 'cambiarCalendarioTab');
  const edificioFiltro = state.calendarioRealizadosEdificio || '';
  const filtroEdificioHtml = `<select style="max-width:260px;margin:0 0 6px;" onchange="state.calendarioRealizadosEdificio=this.value; render();">
    <option value="">Todos los edificios</option>
    ${(cache.calendarioEdificios || []).map(e => `<option value="${escapeHtml(e)}" ${e === edificioFiltro ? 'selected' : ''}>${escapeHtml(e)}</option>`).join('')}
  </select>`;
  let contenido;
  if (subTab === 'config') {
    contenido = renderCalendarioConfigTab(c);
  } else {
    if (vista === 'calendario') {
      contenido = renderCalendarioDomoticaGrid();
    } else {
      contenido = `<br>${tabsHtml}
        ${tab === 'turnos' ? renderCalendarioListaCitas(ci => ci.estado !== 'realizada', 'No hay turnos próximos ni pendientes.', true) : ''}
        ${tab === 'realizados' ? `${filtroEdificioHtml}${renderCalendarioListaCitas(ci => ci.estado === 'realizada' && (!edificioFiltro || ci.edificio === edificioFiltro), edificioFiltro ? `No hay instalaciones realizadas en "${escapeHtml(edificioFiltro)}".` : 'Todavía no hay ninguna instalación marcada como realizada.', false)}` : ''}`;
    }
  }
  return `
    <div class="page-head"><div><h1>Domótica</h1><div class="sub">Configuración general y agenda de instalaciones de domótica.</div></div></div>
    ${subTabsHtml}
    ${contenido}`;
}
function cambiarVistaDomotica(v) { if (v === 'config') { state.calendarioSubTab = 'config'; } else { state.calendarioSubTab = 'domotica'; state.calendarioDomoticaVista = v; } render(); }
function cambiarCalendarioSubTab(t) { state.calendarioSubTab = t; render(); }
function cambiarCalendarioTab(t) { state.calendarioTab = t; render(); }
/* ---------------- Servicio Técnico (módulo propio del panel lateral) ----------------
   Turnos que se cargan desde el botón "📅 Agendar servicio técnico" de un ticket, o desde
   "+ Nuevo turno" acá mismo (sin ticket). Cada turno puede llevar costos (catálogo o puntuales,
   en pesos o dólares, sin conversión entre monedas) y presupuestos adjuntos que el cliente ve y
   aprueba desde el portal antes de que se pueda avanzar con la tarea. */
async function renderServicioTecnicoModuloAsync() {
  const [servicios, catalogo] = await Promise.all([api('GET', '/api/servicios-tecnicos'), api('GET', '/api/catalogo-costos')]);
  cache.serviciosTecnicos = servicios;
  cache.catalogoCostos = catalogo;
  return renderServicioTecnicoTab();
}
function refrescarVistaServicioTecnico() {
  const el = document.querySelector('.content');
  if (el && state.view === 'servicio-tecnico') el.innerHTML = renderServicioTecnicoTab();
}
function renderServicioTecnicoTab() {
  const tab = state.servicioTecnicoTab || 'turnos';
  const vista = state.servicioTecnicoVista || 'lista';
  const tabsHtml = [
    { v: 'turnos', label: 'Próximos turnos', n: (cache.serviciosTecnicos || []).filter(x => x.estado !== 'realizado' && !x.contrato_mantenimiento_id).length },
    { v: 'realizados', label: 'Servicios realizados' },
    { v: 'reporte', ico: 'chart-column', label: 'Reporte mensual' },
    { v: 'catalogo', ico: 'circle-dollar-sign', label: 'Costos precargados' },
    { v: 'mantenimiento', ico: 'wrench', label: 'Mantenimiento' }
  ].map(t => `<button class="cl-seg-b ${tab === t.v ? 'on' : ''}" type="button" onclick="cambiarServicioTecnicoTab('${t.v}')">${t.ico ? iconoLucide(t.ico) : ''}${t.label}${t.n != null ? `<b>${t.n}</b>` : ''}</button>`).join('');
  let contenido;
  if (vista === 'calendario') {
    // Calendario visual: agrupa servicio técnico agendado + mantenimiento, sin importar la sub-tab
    // (Próximos/Realizados/Mantenimiento) elegida — ver Modelo 2 del mockup aprobado.
    contenido = renderServicioTecnicoCalendarioMes();
  } else if (tab === 'catalogo') {
    contenido = renderCatalogoCostosTab();
  } else if (tab === 'reporte') {
    contenido = renderReporteMensualDashboardTab();
  } else if (tab === 'mantenimiento') {
    contenido = renderMantenimientoSeccion();
  } else {
    // Acá solo van los turnos de servicio técnico comunes — los de mantenimiento (con contrato) se
    // ven aparte, dentro de la subsección "🔧 Mantenimiento", para no mezclarlos con el resto.
    const filtro = tab === 'realizados'
      ? (s => s.estado === 'realizado' && !s.contrato_mantenimiento_id)
      : (s => s.estado !== 'realizado' && !s.contrato_mantenimiento_id);
    const mensajeVacio = tab === 'realizados' ? 'Todavía no hay ningún servicio técnico marcado como realizado.' : 'No hay turnos de servicio técnico próximos ni pendientes.';
    contenido = renderServicioTecnicoLista(filtro, mensajeVacio, tab === 'realizados', tab !== 'realizados');
  }
  const vistaToggleHtml = `<div class="cl-seg" style="margin:6px 0 10px;">
    <button class="cl-seg-b ${vista === 'lista' ? 'on' : ''}" type="button" onclick="cambiarVistaServicioTecnico('lista')">${iconoLucide('list')}Lista</button>
    <button class="cl-seg-b ${vista === 'calendario' ? 'on' : ''}" type="button" onclick="cambiarVistaServicioTecnico('calendario')">${iconoLucide('calendar-days')}Calendario</button>
  </div>`;
  return `${servicioTecnicoListaStyleTag()}
    <div class="page-head"><div><h1>Servicios Técnicos</h1><div class="sub">Agenda de visitas, costos y presupuestos para tareas de servicio técnico.</div></div>
      <div class="page-head-actions">
        ${vista === 'lista' && tab !== 'catalogo' && tab !== 'reporte' && tab !== 'mantenimiento' ? `<button type="button" class="btn btn-primary" onclick="openNuevoServicioTecnicoModal()">${iconoLucide('plus')}Nuevo turno</button>` : ''}
      </div>
    </div>
    ${vistaToggleHtml}
    ${vista === 'lista' ? `<div class="cl-seg" style="margin:0 0 14px;">${tabsHtml}</div>` : ''}
    ${contenido}`;
}
// Tarjeta de turno con franja lateral de color según el estado de pago (opción 3 del mockup que
// aprobó Federico) — reemplaza el .user-row genérico solo acá, en Próximos turnos/Servicios Realizados.
function servicioTecnicoListaStyleTag() {
  return `<style id="servicio-tecnico-lista-style-v1">
    .st-turno{display:flex;align-items:stretch;background:#fff;border-radius:12px;margin-bottom:10px;overflow:hidden;box-shadow:0 10px 22px -14px rgba(15,42,77,.22),0 1px 2px rgba(15,42,77,.05);transition:box-shadow .15s ease,transform .15s ease;border:none;padding:0;}
    .st-turno:hover{box-shadow:0 16px 30px -14px rgba(15,42,77,.3);transform:translateY(-1px);}
    .st-turno-stripe{width:6px;flex:none;}
    .st-turno-body{flex:1;min-width:0;display:flex;align-items:center;gap:14px;padding:14px 16px;}
    .st-turno-ico{width:38px;height:38px;border-radius:11px;background:linear-gradient(145deg,#3D7EF0,#1B3F73);display:flex;align-items:center;justify-content:center;font-size:15px;color:#fff;flex:none;box-shadow:0 6px 14px -4px rgba(27,63,115,.5),inset 0 1px 0 rgba(255,255,255,.35);}
    :root[data-theme="dark"] .st-turno{background:var(--card);}
  </style>`;
}
function cambiarServicioTecnicoTab(t) {
  state.servicioTecnicoTab = t;
  render();
  if (t === 'reporte') cargarReporteMensualDashboard();
  if (t === 'mantenimiento' && (state.mantenimientoSubTab || 'turnos') === 'plantillas') cargarPlantillasMantenimiento();
}
// --- Subsección "🔧 Mantenimiento": agrupa lo que antes eran turnos/realizados mezclados con el
// resto más las plantillas, todo junto y separado del servicio técnico común.
function renderMantenimientoSeccion() {
  const sub = state.mantenimientoSubTab || 'dashboard';
  const subTabsHtml = [
    { v: 'dashboard', label: '📊 Dashboard' },
    { v: 'turnos', label: 'Próximos' },
    { v: 'realizados', label: 'Realizados' },
    { v: 'plantillas', label: 'Plantillas' }
  ].map(t => `<button class="reply-tab ${sub === t.v ? 'active' : ''}" type="button" onclick="cambiarMantenimientoSubTab('${t.v}')">${t.label}</button>`).join('');
  let contenido;
  if (sub === 'plantillas') {
    contenido = renderPlantillasMantenimientoTab();
  } else if (sub === 'dashboard') {
    contenido = renderDashboardMantenimiento();
  } else {
    const clienteFiltro = state.mantenimientoListaCliente || '';
    const filtro = sub === 'realizados'
      ? (s => s.estado === 'realizado' && s.contrato_mantenimiento_id && (!clienteFiltro || s.cliente_id === clienteFiltro))
      : (s => s.estado !== 'realizado' && s.contrato_mantenimiento_id && (!clienteFiltro || s.cliente_id === clienteFiltro));
    const mensajeVacio = sub === 'realizados' ? 'Todavía no hay ninguna visita de mantenimiento marcada como realizada.' : 'No hay visitas de mantenimiento próximas ni pendientes.';
    // Filtro por edificio: la lista sale de los clientes marcados "Cliente de mantenimiento" (cada
    // contrato es de un edificio/cliente puntual), no de una lista aparte.
    const clientesMantenimientoFiltro = (cache.clientes || []).filter(c => c.esMantenimiento);
    const filtroClienteHtml = `<select style="max-width:260px;margin-bottom:14px;" onchange="state.mantenimientoListaCliente=this.value; render();">
      <option value="">Todos los edificios</option>
      ${clientesMantenimientoFiltro.map(c => `<option value="${c.id}" ${c.id === clienteFiltro ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('')}
    </select>`;
    contenido = `${filtroClienteHtml}${renderServicioTecnicoLista(filtro, mensajeVacio, false, sub !== 'realizados')}`;
  }
  return `<div class="reply-tabs" style="margin-bottom:14px;">${subTabsHtml}</div>${contenido}`;
}
function cambiarMantenimientoSubTab(t) {
  state.mantenimientoSubTab = t;
  state.mantenimientoClienteSeleccionado = null;
  render();
  if (t === 'plantillas') cargarPlantillasMantenimiento();
}

/* ---------------- Dashboard de Mantenimiento ----------------
   Todo se arma con lo que ya está en cache (cache.serviciosTecnicos trae checklist_sistemas,
   notas_mantenimiento, contrato_mantenimiento_id, etc. para cada turno) — no hace falta pegarle
   de nuevo al servidor para los números generales. Sirve para tener una foto rápida del estado de
   todos los clientes de mantenimiento, y también como base para armar un reporte de un cliente
   puntual si lo pide (se entra a "Ver historial" y ahí está todo lo de ese cliente junto). */
const ESTADOS_CHECKLIST_ORDEN = ['inmediata', 'atencion', 'satisfactorio', 'no_aplica'];
function turnosMantenimiento() {
  return (cache.serviciosTecnicos || []).filter(s => s.contrato_mantenimiento_id);
}
// Rango de fechas para las estadísticas del período (no aplica al listado de "puntos abiertos",
// que siempre mira la última visita de cada cliente sin importar el filtro de fecha).
function rangoFechasDashboardMantenimiento() {
  const dias = Number(state.mantenimientoDashboardRango || 90);
  const hasta = new Date();
  const desde = new Date(hasta.getTime() - dias * 24 * 60 * 60 * 1000);
  return { desde, hasta, dias };
}
function cambiarRangoDashboardMantenimiento(dias) {
  state.mantenimientoDashboardRango = dias;
  render();
}
function renderDashboardMantenimiento() {
  const todos = turnosMantenimiento();
  const { desde, dias } = rangoFechasDashboardMantenimiento();
  const ahora = new Date();
  const enPeriodo = todos.filter(s => new Date(s.fecha_hora) >= desde);
  const realizadosPeriodo = enPeriodo.filter(s => s.estado === 'realizado');
  const pendientesTodos = todos.filter(s => s.estado !== 'realizado');
  const atrasados = pendientesTodos.filter(s => new Date(s.fecha_hora) < ahora);

  // Distribución de estados de ítems del checklist, sumando todas las visitas realizadas del período.
  const conteoEstados = { satisfactorio: 0, atencion: 0, inmediata: 0, no_aplica: 0 };
  let totalItems = 0;
  for (const s of realizadosPeriodo) {
    for (const sistema of Object.keys(s.checklist_sistemas || {})) {
      for (const sec of ((s.checklist_sistemas[sistema] || {}).secciones || [])) {
        for (const item of (sec.items || [])) {
          if (item.estado && conteoEstados.hasOwnProperty(item.estado)) { conteoEstados[item.estado]++; totalItems++; }
        }
      }
    }
  }

  // Órdenes enviadas vs pendientes, solo entre las visitas realizadas del período que ya tienen checklist.
  const conChecklistPeriodo = realizadosPeriodo.filter(s => s.checklist_sistemas);
  const ordenesEnviadas = conChecklistPeriodo.filter(s => s.orden_mantenimiento_enviada).length;
  const ordenesPendientes = conChecklistPeriodo.length - ordenesEnviadas;

  // Puntos abiertos: de la última visita realizada de cada cliente (sin importar el rango de fecha
  // elegido), los ítems que quedaron en "Necesita atención" o "Atención inmediata".
  const ultimaPorCliente = {};
  for (const s of todos) {
    if (s.estado !== 'realizado' || !s.checklist_sistemas) continue;
    const actual = ultimaPorCliente[s.cliente_id];
    if (!actual || new Date(s.fecha_hora) > new Date(actual.fecha_hora)) ultimaPorCliente[s.cliente_id] = s;
  }
  const puntosAbiertos = [];
  for (const clienteId of Object.keys(ultimaPorCliente)) {
    const s = ultimaPorCliente[clienteId];
    for (const sistema of Object.keys(s.checklist_sistemas || {})) {
      for (const sec of ((s.checklist_sistemas[sistema] || {}).secciones || [])) {
        for (const item of (sec.items || [])) {
          if (item.estado === 'inmediata' || item.estado === 'atencion') {
            puntosAbiertos.push({ clienteId, clienteNombre: nombreClientePorId(clienteId), sistema, texto: item.texto, motivo: item.motivo, estado: item.estado, fecha: s.fecha_hora });
          }
        }
      }
    }
  }
  puntosAbiertos.sort((a, b) => (a.estado === b.estado ? 0 : a.estado === 'inmediata' ? -1 : 1));

  const clientesMantenimiento = (cache.clientes || []).filter(c => c.esMantenimiento);

  const barraEstados = totalItems ? ESTADOS_CHECKLIST_ORDEN.map(e => {
    const pct = Math.round((conteoEstados[e] / totalItems) * 100);
    if (!pct) return '';
    return `<div style="background:${ESTADOS_CHECKLIST_COLOR_JS[e]};width:${pct}%;height:100%;" title="${ESTADOS_CHECKLIST_LABEL_JS[e]}: ${conteoEstados[e]} (${pct}%)"></div>`;
  }).join('') : '';

  return `
    <div class="field-row" style="align-items:center;margin-bottom:16px;">
      <div class="sub" style="margin:0;">Período de las estadísticas:</div>
      ${[[30, 'Último mes'], [90, 'Últimos 3 meses'], [365, 'Último año'], [3650, 'Todo']].map(([d, label]) =>
        `<button type="button" class="btn ${Number(state.mantenimientoDashboardRango || 90) === d ? 'btn-primary' : 'btn-ghost'}" style="padding:4px 10px;font-size:12px;" onclick="cambiarRangoDashboardMantenimiento(${d})">${label}</button>`
      ).join('')}
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:20px;">
      <div class="user-row" style="border:1px solid var(--line);flex-direction:column;align-items:flex-start;gap:4px;">
        <div class="u-sub">Clientes de mantenimiento</div><div style="font-size:26px;font-weight:700;">${clientesMantenimiento.length}</div>
      </div>
      <div class="user-row" style="border:1px solid var(--line);flex-direction:column;align-items:flex-start;gap:4px;">
        <div class="u-sub">Visitas realizadas (período)</div><div style="font-size:26px;font-weight:700;">${realizadosPeriodo.length}</div>
      </div>
      <div class="user-row" style="border:1px solid var(--line);flex-direction:column;align-items:flex-start;gap:4px;">
        <div class="u-sub">Visitas atrasadas</div><div style="font-size:26px;font-weight:700;color:${atrasados.length ? '#c0392b' : 'inherit'};">${atrasados.length}</div>
      </div>
      <div class="user-row" style="border:1px solid var(--line);flex-direction:column;align-items:flex-start;gap:4px;">
        <div class="u-sub">Órdenes sin enviar al cliente</div><div style="font-size:26px;font-weight:700;color:${ordenesPendientes ? '#b8860b' : 'inherit'};">${ordenesPendientes}</div>
      </div>
    </div>
    ${totalItems ? `
    <div style="margin-bottom:20px;">
      <div class="u-sub" style="margin-bottom:6px;">Estado general de los sistemas revisados en el período (${totalItems} ítems)</div>
      <div style="display:flex;height:22px;border-radius:6px;overflow:hidden;border:1px solid var(--line);">${barraEstados}</div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:12px;color:var(--ink-soft);">
        ${ESTADOS_CHECKLIST_ORDEN.map(e => `<div><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${ESTADOS_CHECKLIST_COLOR_JS[e]};margin-right:5px;"></span>${ESTADOS_CHECKLIST_LABEL_JS[e]}: ${conteoEstados[e]}</div>`).join('')}
      </div>
    </div>` : `<div class="hint-text" style="margin-bottom:20px;">Todavía no hay visitas realizadas con checklist en este período.</div>`}
    ${puntosAbiertos.length ? `
    <div style="margin-bottom:20px;">
      <div class="u-sub" style="margin-bottom:6px;">⚠️ Puntos abiertos (según la última visita de cada cliente)</div>
      <div class="stub-list">${puntosAbiertos.map(p => `
        <div class="user-row" style="border:1px solid var(--line);cursor:pointer;" onclick="abrirHistorialClienteMantenimiento('${p.clienteId}')">
          <div class="avatar">${p.estado === 'inmediata' ? '❌' : '⚠️'}</div>
          <div><div class="u-name">${escapeHtml(p.clienteNombre)} — ${escapeHtml(p.sistema)}</div>
            <div class="u-sub">${escapeHtml(p.texto)}${p.motivo ? ' — ' + escapeHtml(p.motivo) : ''}</div></div>
        </div>`).join('')}</div>
    </div>` : ''}
    <div>
      <div class="u-sub" style="margin-bottom:6px;">Clientes de mantenimiento</div>
      <div class="stub-list">${clientesMantenimiento.map(c => `
        <button type="button" class="user-row" style="width:100%;text-align:left;border:1px solid var(--line);cursor:pointer;" onclick="abrirHistorialClienteMantenimiento('${c.id}')">
          <div class="avatar">🔧</div>
          <div><div class="u-name">${escapeHtml(c.nombre)}</div><div class="u-sub">Ver historial de mantenimiento →</div></div>
        </button>`).join('')}</div>
    </div>
    ${state.mantenimientoClienteSeleccionado ? renderHistorialClienteMantenimiento(state.mantenimientoClienteSeleccionado) : ''}`;
}
const ESTADOS_CHECKLIST_LABEL_JS = { satisfactorio: 'Satisfactorio', atencion: 'Necesita atención', inmediata: 'Atención inmediata', no_aplica: 'No aplica' };
const ESTADOS_CHECKLIST_COLOR_JS = { satisfactorio: '#1e8e4f', atencion: '#b8860b', inmediata: '#c0392b', no_aplica: '#8a8a8a' };
function abrirHistorialClienteMantenimiento(clienteId) {
  state.mantenimientoClienteSeleccionado = clienteId;
  refrescarVistaServicioTecnico();
  cargarContratoMantenimientoCliente(clienteId);
  // Pequeño scroll para que se vea el historial recién abierto, sin tener que buscarlo en la página.
  setTimeout(() => { const el = document.getElementById('historial-mantenimiento-cliente'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 50);
}
function cerrarHistorialClienteMantenimiento() {
  state.mantenimientoClienteSeleccionado = null;
  refrescarVistaServicioTecnico();
}
async function cargarContratoMantenimientoCliente(clienteId) {
  cache.contratosMantenimientoPorCliente = cache.contratosMantenimientoPorCliente || {};
  if (cache.contratosMantenimientoPorCliente[clienteId] !== undefined) return;
  try { cache.contratosMantenimientoPorCliente[clienteId] = await api('GET', `/api/clientes/${clienteId}/contrato-mantenimiento`); }
  catch (e) { cache.contratosMantenimientoPorCliente[clienteId] = null; }
  refrescarVistaServicioTecnico();
}
// Historial de un cliente puntual: pensado como la pantalla que usás de base si te piden un reporte
// — acá está todo junto (visitas, checklist resumido, notas) sin tener que ir turno por turno.
function renderHistorialClienteMantenimiento(clienteId) {
  const cliente = (cache.clientes || []).find(c => c.id === clienteId);
  const contrato = (cache.contratosMantenimientoPorCliente || {})[clienteId];
  const visitas = turnosMantenimiento().filter(s => s.cliente_id === clienteId && s.estado === 'realizado').sort((a, b) => new Date(b.fecha_hora) - new Date(a.fecha_hora));
  return `<div id="historial-mantenimiento-cliente" style="margin-top:24px;border-top:2px solid var(--line);padding-top:16px;">
    <div class="page-head" style="margin-top:0;">
      <div><h1 style="font-size:18px;">🔧 ${escapeHtml(cliente ? cliente.nombre : '')}</h1>
        <div class="sub">${contrato ? `Frecuencia: ${frecuenciaMantenimientoLabel(contrato.frecuencia_meses)} · Próxima visita: ${new Date(contrato.proxima_fecha + 'T00:00:00-03:00').toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}` : (contrato === null ? 'Sin contrato de mantenimiento configurado' : 'Cargando contrato…')}</div></div>
      <button type="button" class="btn btn-ghost" onclick="cerrarHistorialClienteMantenimiento()">Cerrar</button>
    </div>
    ${visitas.length ? `<div class="stub-list">${visitas.map(s => {
      const conteo = { satisfactorio: 0, atencion: 0, inmediata: 0, no_aplica: 0 };
      for (const sistema of Object.keys(s.checklist_sistemas || {})) {
        for (const sec of ((s.checklist_sistemas[sistema] || {}).secciones || [])) {
          for (const item of (sec.items || [])) { if (item.estado && conteo.hasOwnProperty(item.estado)) conteo[item.estado]++; }
        }
      }
      return `<div class="user-row" style="border:1px solid var(--line);cursor:pointer;flex-direction:column;align-items:flex-start;gap:6px;" onclick="abrirDetalleServicioTecnico('${s.id}')">
        <div style="display:flex;justify-content:space-between;width:100%;">
          <div class="u-name">${new Date(s.fecha_hora).toLocaleDateString('es-UY', { dateStyle: 'medium', timeZone: 'America/Montevideo' })}${s.tecnico_realizo_nombre ? ' — ' + escapeHtml(s.tecnico_realizo_nombre) : ''}</div>
          ${s.orden_mantenimiento_enviada ? '<span class="tag tag-resuelto">Orden enviada</span>' : '<span class="tag tag-cat">Orden sin enviar</span>'}
        </div>
        <div class="u-sub">${Object.keys(s.checklist_sistemas || {}).join(', ')}</div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--ink-soft);">
          ${ESTADOS_CHECKLIST_ORDEN.filter(e => conteo[e]).map(e => `<span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${ESTADOS_CHECKLIST_COLOR_JS[e]};margin-right:4px;"></span>${ESTADOS_CHECKLIST_LABEL_JS[e]}: ${conteo[e]}</span>`).join('')}
        </div>
        ${(s.notas_mantenimiento || []).length ? `<div class="u-sub" style="font-style:italic;">📝 ${(s.notas_mantenimiento || []).length} nota${(s.notas_mantenimiento || []).length === 1 ? '' : 's'} de visita</div>` : ''}
      </div>`;
    }).join('')}</div>` : `<div class="hint-text">Este cliente todavía no tiene visitas de mantenimiento realizadas.</div>`}
  </div>`;
}
// --- Plantillas de mantenimiento: una por sistema, con secciones e ítems editables. Se copian tal
// cual al generar cada turno de mantenimiento, así una edición posterior no afecta visitas ya hechas.
async function cargarPlantillasMantenimiento() {
  if (cache.plantillasMantenimiento) { refrescarVistaServicioTecnico(); return; }
  try { cache.plantillasMantenimiento = await api('GET', '/api/plantillas-mantenimiento'); }
  catch (e) { cache.plantillasMantenimiento = []; }
  refrescarVistaServicioTecnico();
}
function renderPlantillasMantenimientoTab() {
  const plantillas = cache.plantillasMantenimiento;
  if (!plantillas) return '<div class="empty-state cargando">Cargando…</div>';
  return `<div class="page-head" style="margin-top:0;"><div></div><button type="button" class="btn btn-ghost" onclick="abrirNuevaPlantillaMantenimiento()">+ Nueva plantilla</button></div>
    <div class="stub-list">${plantillas.map(p => `
    <div class="user-row" style="border:1px solid var(--line);">
      <div class="avatar" style="cursor:pointer;" onclick="abrirEditarPlantillaMantenimiento('${escapeHtml(p.sistema)}')">🔧</div>
      <div style="flex:1;cursor:pointer;" onclick="abrirEditarPlantillaMantenimiento('${escapeHtml(p.sistema)}')"><div class="u-name">${escapeHtml(p.sistema)}</div>
        <div class="u-sub">${(p.secciones || []).length} sección${(p.secciones || []).length === 1 ? '' : 'es'} · ${(p.secciones || []).reduce((n, s) => n + (s.items || []).length, 0)} ítems</div></div>
      <button type="button" class="btn btn-ghost" onclick="event.stopPropagation(); window.open('/api/plantillas-mantenimiento/' + encodeURIComponent('${escapeHtml(p.sistema)}') + '/vista-previa-pdf', '_blank')">👁️ Vista previa</button>
      <button type="button" class="btn btn-ghost" onclick="event.stopPropagation(); duplicarPlantillaMantenimiento('${escapeHtml(p.sistema)}')">Duplicar</button>
      <button type="button" class="btn btn-ghost" onclick="abrirEditarPlantillaMantenimiento('${escapeHtml(p.sistema)}')">Editar</button>
    </div>`).join('')}</div>`;
}
function abrirEditarPlantillaMantenimiento(sistema) {
  state.editandoPlantillaSistema = sistema;
  state.plantillaEditorSecciones = null;
  state.modal = 'plantilla-mantenimiento';
  render();
}
// Para un sistema nuevo que no está en la lista (por ejemplo, uno específico de un solo cliente,
// como el sensor de cable perimetral de Canarias): se pide el nombre y arranca con una sección vacía
// para completar a mano.
function abrirNuevaPlantillaMantenimiento() {
  const nombre = (prompt('Nombre del sistema (ej: Intrepid MicroPoint II)') || '').trim();
  if (!nombre) return;
  if ((cache.plantillasMantenimiento || []).some(p => p.sistema === nombre)) { showToast('Ya existe una plantilla con ese nombre.'); return; }
  state.editandoPlantillaSistema = nombre;
  state.plantillaEditorSecciones = [{ nombre: '', items: [''] }];
  state.modal = 'plantilla-mantenimiento';
  render();
}
function agregarSeccionPlantillaEditor() {
  state.plantillaEditorSecciones.push({ nombre: '', items: [''] });
  render();
}
function quitarSeccionPlantillaEditor(idx) {
  state.plantillaEditorSecciones.splice(idx, 1);
  render();
}
// El textarea de ítems guarda un texto por línea; se separa recién al guardar (así no se pierden
// líneas vacías mientras se está escribiendo o pegando un bloque grande).
function actualizarItemsPlantillaEditorDesdeTextarea(secIdx, texto) {
  state.plantillaEditorSecciones[secIdx].itemsTexto = texto;
}
function renderPlantillaMantenimientoModal() {
  const sistema = state.editandoPlantillaSistema;
  if (!state.plantillaEditorSecciones) {
    const p = (cache.plantillasMantenimiento || []).find(x => x.sistema === sistema);
    state.plantillaEditorSecciones = JSON.parse(JSON.stringify((p && p.secciones) || []));
  }
  const secciones = state.plantillaEditorSecciones;
  return `<div class="modal-backdrop" onclick="if(event.target===this) cerrarPlantillaMantenimientoModal()"><div class="modal" style="max-width:620px;">
    <h2>🔧 Plantilla: ${escapeHtml(sistema)}</h2>
    <p class="sub">Estos son los puntos que se copian a cada visita de mantenimiento que use este sistema. En "Ítems" va uno por línea — podés pegar una lista entera de una sola vez.</p>
    <form onsubmit="return guardarPlantillaMantenimiento(event)">
      <div style="display:flex;flex-direction:column;gap:14px;margin-bottom:14px;">
        ${secciones.map((sec, secIdx) => `
          <div style="border:1px solid var(--line);border-radius:10px;padding:10px;">
            <div class="field-row" style="align-items:center;">
              <input type="text" value="${escapeHtml(sec.nombre)}" placeholder="Nombre de la sección" oninput="state.plantillaEditorSecciones[${secIdx}].nombre=this.value" style="flex:1;">
              <button type="button" class="btn btn-ghost" onclick="quitarSeccionPlantillaEditor(${secIdx})">Quitar sección</button>
            </div>
            <textarea rows="${Math.min(Math.max((sec.items || []).length, 3), 14)}" placeholder="Un ítem por línea" style="width:100%;margin-top:8px;font-family:inherit;font-size:13px;" oninput="actualizarItemsPlantillaEditorDesdeTextarea(${secIdx}, this.value)">${escapeHtml((sec.itemsTexto !== undefined ? sec.itemsTexto : (sec.items || []).join('\n')))}</textarea>
          </div>`).join('')}
      </div>
      <button type="button" class="btn btn-ghost btn-block" style="margin-bottom:16px;" onclick="agregarSeccionPlantillaEditor()">+ Agregar sección</button>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="cerrarPlantillaMantenimientoModal()">Cancelar</button><button type="submit" class="btn btn-primary">Guardar plantilla</button></div>
    </form></div></div>`;
}
function cerrarPlantillaMantenimientoModal() {
  state.modal = null;
  state.plantillaEditorSecciones = null;
  render();
}
async function guardarPlantillaMantenimiento(ev) {
  ev.preventDefault();
  const secciones = state.plantillaEditorSecciones.map(sec => ({
    nombre: sec.nombre,
    items: (sec.itemsTexto !== undefined ? sec.itemsTexto.split('\n') : (sec.items || [])).map(x => x.trim()).filter(Boolean)
  }));
  try {
    const actualizado = await api('PUT', `/api/plantillas-mantenimiento/${encodeURIComponent(state.editandoPlantillaSistema)}`, { secciones });
    const idx = (cache.plantillasMantenimiento || []).findIndex(x => x.sistema === actualizado.sistema);
    if (idx >= 0) cache.plantillasMantenimiento[idx] = actualizado; else cache.plantillasMantenimiento.push(actualizado);
    cerrarPlantillaMantenimientoModal();
  } catch (e) { showToast(e.message); }
  return false;
}
// Duplica una plantilla entera con otro nombre (por ejemplo, para armar la Torre D copiando la C) —
// se puede ajustar lo que cambie desde el editor una vez creada.
async function duplicarPlantillaMantenimiento(sistemaOrigen) {
  const nombre = (prompt(`Nombre de la nueva plantilla (copia de "${sistemaOrigen}")`) || '').trim();
  if (!nombre) return;
  if ((cache.plantillasMantenimiento || []).some(p => p.sistema === nombre)) { showToast('Ya existe una plantilla con ese nombre.'); return; }
  const origen = (cache.plantillasMantenimiento || []).find(p => p.sistema === sistemaOrigen);
  if (!origen) return;
  try {
    const actualizado = await api('PUT', `/api/plantillas-mantenimiento/${encodeURIComponent(nombre)}`, { secciones: origen.secciones });
    cache.plantillasMantenimiento.push(actualizado);
    showToast(`Plantilla "${nombre}" creada como copia de "${sistemaOrigen}".`);
    render();
  } catch (e) { showToast(e.message); }
}
// --- Reporte mensual de servicios técnicos realizados (control interno, no es factura DGI) ---
// Se puede ver como dashboard acá en la sección (tab "Reporte mensual") o bajar en PDF desde ese
// mismo dashboard, o desde el modal rápido que se abre con abrirReporteMensualServicios().
function mesActualDefault() {
  const hoy = new Date();
  return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}`;
}
function rangoDelMes(mes) {
  const [anio, mesNum] = mes.split('-').map(Number);
  const desde = `${mes}-01T00:00:00-03:00`;
  const siguiente = mesNum === 12 ? `${anio + 1}-01` : `${anio}-${String(mesNum + 1).padStart(2, '0')}`;
  const hasta = `${siguiente}-01T00:00:00-03:00`;
  return { desde, hasta };
}
// Agrupa las filas del reporte por cliente/edificio y calcula subtotales y total general por
// moneda, respetando si cada servicio tenía tildado o no el IVA. La usan tanto el dashboard en
// pantalla como el PDF, para no duplicar la lógica.
function agruparServiciosParaReporte(filas) {
  const porCliente = {};
  const totalGeneral = {};
  filas.forEach(s => {
    const nombre = s.cliente_nombre || 'Sin cliente';
    if (!porCliente[nombre]) porCliente[nombre] = { servicios: [], totales: {} };
    const subtotalesServicio = {};
    (s.costos || []).forEach(c => { subtotalesServicio[c.moneda] = (subtotalesServicio[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario); });
    Object.entries(subtotalesServicio).forEach(([m, sub]) => {
      const total = Math.round(s.aplica_iva !== false ? sub * (1 + IVA_RATE) : sub);
      porCliente[nombre].totales[m] = (porCliente[nombre].totales[m] || 0) + total;
      totalGeneral[m] = (totalGeneral[m] || 0) + total;
    });
    porCliente[nombre].servicios.push(s);
  });
  return { porCliente, totalGeneral };
}
async function cargarReporteMensualDashboard(mesNuevo) {
  const mes = mesNuevo || state.reporteMensualMes || mesActualDefault();
  state.reporteMensualMes = mes;
  cache.reporteMensualDatos = null;
  refrescarVistaServicioTecnico();
  try {
    const { desde, hasta } = rangoDelMes(mes);
    const filas = await api('GET', `/api/servicios-tecnicos/reporte?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}`);
    cache.reporteMensualDatos = { mes, filas };
  } catch (e) {
    cache.reporteMensualDatos = { mes, filas: [], error: e.message };
  }
  refrescarVistaServicioTecnico();
}
function cambiarMesReporteMensualDashboard(mes) {
  if (!mes) return;
  cargarReporteMensualDashboard(mes);
}
async function descargarPdfReporteMensualDashboard() {
  const mes = state.reporteMensualMes || mesActualDefault();
  try {
    let filas;
    if (cache.reporteMensualDatos && cache.reporteMensualDatos.mes === mes && !cache.reporteMensualDatos.error) {
      filas = cache.reporteMensualDatos.filas;
    } else {
      const { desde, hasta } = rangoDelMes(mes);
      filas = await api('GET', `/api/servicios-tecnicos/reporte?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}`);
    }
    await cargarJsPdf();
    construirPdfReporteMensualServicios(filas, mes);
  } catch (e) { showToast(e.message); }
}
function nombreMesReporte(mes) {
  const [anio, m] = mes.split('-').map(Number);
  const n = new Date(anio, m - 1, 1).toLocaleDateString('es-UY', { month: 'long' });
  return `${n.charAt(0).toUpperCase()}${n.slice(1)} ${anio}`;
}
function moverMesReporteMensual(delta) {
  const mes = state.reporteMensualMes || mesActualDefault();
  const [anio, m] = mes.split('-').map(Number);
  const d = new Date(anio, m - 1 + delta, 1);
  cambiarMesReporteMensualDashboard(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
}
function renderReporteMensualDashboardTab() {
  const mes = state.reporteMensualMes || mesActualDefault();
  const datos = cache.reporteMensualDatos;
  const cabecera = `
    <div class="rp-top">
      <div><div class="rp-ttl">Reporte mensual</div><div class="rp-sub">Servicios realizados, agrupados por cliente/edificio.</div></div>
      <div class="rp-acts">
        <div class="rp-mes">
          <button type="button" onclick="moverMesReporteMensual(-1)" aria-label="Mes anterior">${iconoLucide('chevron-left')}</button>
          <label>${iconoLucide('calendar')}<span>${nombreMesReporte(mes)}</span><input type="month" value="${mes}" onclick="try{this.showPicker()}catch(e){}" onchange="cambiarMesReporteMensualDashboard(this.value)"></label>
          <button type="button" onclick="moverMesReporteMensual(1)" aria-label="Mes siguiente">${iconoLucide('chevron-right')}</button>
        </div>
        <button type="button" class="btn btn-ghost btn-ubic" onclick="descargarPdfReporteMensualDashboard()">${ICONO_PDF} Bajar PDF</button>
      </div>
    </div>`;
  if (!datos || datos.mes !== mes) return `${cabecera}<div class="hint-text">Cargando reporte…</div>`;
  if (datos.error) return `${cabecera}<div class="hint-text">No se pudo cargar el reporte: ${escapeHtml(datos.error)}</div>`;
  const filas = datos.filas || [];
  if (!filas.length) return `${cabecera}<div class="hint-text">No hubo servicios técnicos marcados como realizados en este mes.</div>`;
  const { porCliente, totalGeneral } = agruparServiciosParaReporte(filas);
  const clientesOrdenados = Object.entries(porCliente).sort((a, b) => b[1].servicios.length - a[1].servicios.length);
  const maxServ = Math.max(...clientesOrdenados.map(([, d]) => d.servicios.length));
  const fmt = (v) => Number(v).toLocaleString('es-UY');
  const nombreMoneda = { UYU: 'Total en pesos', USD: 'Total en dólares' };
  const kpiMonedas = Object.entries(totalGeneral).map(([m, total]) => `
    <div class="rp-kpi"><span class="rp-ki ${m === 'USD' ? 'rp-ki-org' : 'rp-ki-grn'}">${iconoLucide(m === 'USD' ? 'circle-dollar-sign' : 'banknote')}</span>
      <div><small>${escapeHtml(nombreMoneda[m] || 'Total ' + m)}</small><b><i>${escapeHtml(m)}</i>${fmt(total)}</b></div></div>`).join('');
  const kpis = `<div class="rp-kpis">
    <div class="rp-kpi"><span class="rp-ki">${iconoLucide('clipboard-check')}</span><div><small>Servicios realizados</small><b>${filas.length}</b></div></div>
    ${kpiMonedas}</div>`;
  const clienteExpandido = state.reporteMensualClienteExpandido;
  const lista = clientesOrdenados.map(([nombre, d], i) => {
    const expandido = clienteExpandido === nombre;
    const nom = nombre.replace(/'/g, "\\'");
    const detalle = expandido ? `<div class="rp-det">${d.servicios.map(sv => {
      const f = sv.fecha_hora ? new Date(sv.fecha_hora) : null;
      const sub = {}; (sv.costos || []).forEach(c => { sub[c.moneda] = (sub[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario); });
      const entradas = Object.entries(sub);
      return `<div class="rp-srv">
        <div class="rp-dt"><b>${f ? f.toLocaleDateString('es-UY', { day: '2-digit', timeZone: 'America/Montevideo' }) : '—'}</b><i>${f ? f.toLocaleDateString('es-UY', { month: 'short', timeZone: 'America/Montevideo' }).replace('.', '') : ''}</i></div>
        <div class="rp-st">${escapeHtml(sv.titulo || 'Servicio técnico')}<small>${sv.ticket_numero ? escapeHtml(sv.ticket_numero) : 'Sin ticket'}</small></div>
        <div class="rp-sp">${entradas.length ? entradas.map(([m, v]) => `<div>${escapeHtml(m)} ${fmt(Math.round(sv.aplica_iva !== false ? v * (1 + IVA_RATE) : v))}</div>`).join('') : '<div class="rp-nocosto">Sin costo</div>'}</div>
      </div>`;
    }).join('')}</div>` : '';
    return `<div class="rp-cl">
      <div class="rp-h" onclick="toggleClienteReporteMensual('${nom}')">
        <span class="rp-rk ${i === 0 ? 'rp-rk-g' : ''}">${i + 1}</span>
        <div class="rp-hb"><div class="rp-nm">${escapeHtml(nombre)}</div><div class="rp-sb">${d.servicios.length} servicio${d.servicios.length === 1 ? '' : 's'} realizado${d.servicios.length === 1 ? '' : 's'}</div><div class="rp-bar"><u style="width:${Math.round(d.servicios.length / maxServ * 100)}%"></u></div></div>
        <div class="rp-mn">${Object.entries(d.totales).map(([m, total]) => `<div><i>${escapeHtml(m)}</i>${fmt(total)}</div>`).join('')}</div>
        <span class="rp-chev">${iconoLucide(expandido ? 'chevron-down' : 'chevron-right')}</span>
      </div>${detalle}</div>`;
  }).join('');
  return `${cabecera}${kpis}
    <div class="rp-sec">${clientesOrdenados.length} cliente${clientesOrdenados.length === 1 ? '' : 's'} · ${filas.length} servicio${filas.length === 1 ? '' : 's'}</div>
    ${lista}`;
}
function toggleClienteReporteMensual(nombre) {
  state.reporteMensualClienteExpandido = state.reporteMensualClienteExpandido === nombre ? null : nombre;
  refrescarVistaServicioTecnico();
}
function abrirReporteMensualServicios() {
  state.modal = 'reporte-mensual-servicios';
  render();
}
function renderReporteMensualServiciosModal() {
  const hoy = new Date();
  const mesDefault = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}`;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📊 Reporte mensual de servicios técnicos</h2>
    <div class="field"><label>Mes</label><input type="month" id="reporte-servicios-mes" value="${mesDefault}"></div>
    <div class="hint-text">Incluye los servicios marcados como realizados en ese mes, agrupados por cliente/edificio.</div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button type="button" class="btn btn-primary btn-ubic" onclick="generarReporteMensualServicios()">${ICONO_PDF} Generar PDF</button>
    </div>
  </div></div>`;
}
async function generarReporteMensualServicios() {
  const mes = document.getElementById('reporte-servicios-mes').value;
  if (!mes) { showToast('Elegí un mes.'); return; }
  const [anio, mesNum] = mes.split('-').map(Number);
  const desde = `${mes}-01T00:00:00-03:00`;
  const siguiente = mesNum === 12 ? `${anio + 1}-01` : `${anio}-${String(mesNum + 1).padStart(2, '0')}`;
  const hasta = `${siguiente}-01T00:00:00-03:00`;
  try {
    const filas = await api('GET', `/api/servicios-tecnicos/reporte?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}`);
    await cargarJsPdf();
    construirPdfReporteMensualServicios(filas, mes);
    closeModal();
  } catch (e) { showToast(e.message); }
}
function construirPdfReporteMensualServicios(filas, mes) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 15;
  let y = 20;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text(`Reporte mensual de Servicio Técnico — ${mes}`, marginX, y);
  y += 6;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(140);
  doc.text('Control interno de Borcam — no reemplaza la facturación oficial ante DGI.', marginX, y);
  doc.setTextColor(0);
  y += 10;

  if (!filas.length) {
    doc.setFontSize(11);
    doc.text('No hubo servicios técnicos marcados como realizados en este mes.', marginX, y);
    doc.save(`Reporte servicio tecnico ${mes}.pdf`);
    return;
  }

  // Agrupa por cliente y suma los totales (con o sin IVA según lo que tenía tildado cada servicio).
  const { porCliente, totalGeneral } = agruparServiciosParaReporte(filas);

  doc.setFontSize(10);
  Object.entries(porCliente).forEach(([nombre, datos]) => {
    if (y > pageHeight - 40) { doc.addPage(); y = 20; }
    doc.setFont('helvetica', 'bold');
    doc.text(nombre, marginX, y);
    y += 5.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    datos.servicios.forEach(s => {
      if (y > pageHeight - 25) { doc.addPage(); y = 20; }
      const fecha = new Date(s.fecha_hora).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' });
      doc.text(`${fecha} — ${s.titulo}${s.comprobante_numero ? ' (' + s.comprobante_numero + ')' : ''}${s.aplica_iva === false ? ' [sin IVA]' : ''}`, marginX + 4, y);
      y += 5;
    });
    doc.setFont('helvetica', 'bold');
    Object.entries(datos.totales).forEach(([m, total]) => {
      doc.text(`Subtotal ${nombre}: ${m} ${total}`, marginX + 4, y);
      y += 5.5;
    });
    doc.setFontSize(10);
    y += 3;
  });

  if (y > pageHeight - 30) { doc.addPage(); y = 20; }
  doc.setDrawColor(180);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 7;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('Total del mes', marginX, y);
  y += 6;
  doc.setFontSize(10);
  Object.entries(totalGeneral).forEach(([m, total]) => {
    doc.text(`${m} ${total}`, marginX, y);
    y += 6;
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(140);
  doc.text('BORCAM EQUIPAMIENTOS S.R.L — Av 8 de Octubre 2956, Montevideo — Tel.: 598+ 24878281 — administracion@borcam.com.uy', pageWidth / 2, pageHeight - 12, { align: 'center' });

  doc.save(`Reporte servicio tecnico ${mes}.pdf`);
}
function nombreClientePorId(id) { const c = cache.clientes.find(x => x.id === id); return c ? c.nombre : '—'; }
// Ilustración propia (hoja PDF con flecha de descarga) para los botones de PDF.
const ICONO_PDF = `<svg class="il-pdf" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M11 5h17l9 9v24a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z" fill="#fff" stroke="#9FB4D3" stroke-width="1.4"/><path d="M28 5v6a3 3 0 0 0 3 3h6z" fill="#DCE7F5" stroke="#9FB4D3" stroke-width="1.4" stroke-linejoin="round"/><rect x="12" y="17" width="20" height="10" rx="2.2" fill="#D93A3A"/><text x="22" y="24.6" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="800" font-size="7.2" fill="#fff">PDF</text><path d="M13 31h16M13 35h11" stroke="#C3D2E8" stroke-width="1.6" stroke-linecap="round"/><circle cx="36" cy="36" r="9" fill="#fff" stroke="#DCE7F5" stroke-width="1.2"/><circle cx="36" cy="36" r="7.2" fill="#1E56C7"/><path d="M36 31.6v7M32.8 36.2 36 39.4l3.2-3.2" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// Ilustración propia (pin sobre mapa plegado) para el botón "Ver ubicación".
const ICONO_UBICACION = `<svg class="il-ubic" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="gpUbic" x1="0" x2="1"><stop offset="0" stop-color="#F26A5E"/><stop offset="1" stop-color="#D93A3A"/></linearGradient></defs><polygon points="3,31 16,27 19,44 6,46" fill="#9EC1F2" stroke="#6C8FC4" stroke-width=".6"/><polygon points="16,27 32,31 35,46 19,44" fill="#F7EBCB" stroke="#C9B27A" stroke-width=".6"/><polygon points="32,31 45,27 42,46 35,46" fill="#A7D9A0" stroke="#6FAE68" stroke-width=".6"/><path d="M16 27 19 44" stroke="#fff" stroke-width=".8" opacity=".7"/><path d="M32 31 35 46" stroke="#fff" stroke-width=".8" opacity=".7"/><path d="M7 40 19 36 31 39 41 35" fill="none" stroke="#F2B544" stroke-width="1.3" stroke-linecap="round"/><ellipse cx="24" cy="32.5" rx="5.5" ry="1.6" fill="#0F2A4D" opacity=".22"/><path d="M24 3.5c-6.6 0-11 4.9-11 10.7 0 7.6 11 18.3 11 18.3s11-10.7 11-18.3C35 8.4 30.6 3.5 24 3.5z" fill="url(#gpUbic)"/><circle cx="24" cy="14.2" r="4.3" fill="#fff"/></svg>`;
// Link de "Ver ubicación": arma una búsqueda de Google Maps con la dirección tal cual está cargada en
// la ficha del cliente/edificio — sin usar ninguna API de mapas (que tendría costo), solo un enlace
// que abre Maps en el navegador o la app del celular de quien lo toque. Devuelve null si ese cliente
// no tiene dirección cargada, para no mostrar un botón que no lleve a ningún lado.
function urlUbicacionCliente(clienteId) {
  const c = cache.clientes.find(x => x.id === clienteId);
  if (!c || !c.direccion || !c.direccion.trim()) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(c.direccion.trim())}`;
}
function nombreUsuarioPorId(id) { const u = (cache.usuarios || []).find(x => x.id === id); return u ? `${u.nombre} ${u.apellido}` : '—'; }
// Técnico de un turno para la agenda y el calendario de Servicios Técnicos: iniciales + nombre corto,
// o "Sin asignar" si el turno no tiene a nadie (o si el usuario ya no existe).
function tecnicoParaCalendario(id) {
  const u = id ? (cache.usuarios || []).find(x => String(x.id) === String(id)) : null;
  if (!u) return { none: true, ini: '?', nombre: 'Sin asignar', completo: 'Sin asignar' };
  const ini = ((u.nombre || '').trim().charAt(0) + (u.apellido || '').trim().charAt(0)).toUpperCase() || '?';
  return { none: false, ini, nombre: (u.nombre || '').trim().split(/\s+/)[0] || u.nombre, completo: `${u.nombre} ${u.apellido}`.trim() };
}
function avatarTecnicoHtml(tec) {
  return `<span class="sv-tec" title="${escapeHtml(tec.completo)}"><span class="sv-av${tec.none ? ' sv-av-none' : ''}">${escapeHtml(tec.ini)}</span><small class="${tec.none ? 'sv-tec-none' : ''}">${escapeHtml(tec.nombre)}</small></span>`;
}
// Select de "Técnico asignado", reutilizado en Nuevo turno / Agendar / Editar servicio técnico —
// para elegir quién va a ir a la visita, y poder cambiarlo después si ese técnico no puede ir.
// Subcategoría: lista de valores válida solo cuando el ticket es de Categoría "Soporte Técnico".
// La lista se edita desde el sistema (Configuración → Subcategorías, o la opción "Agregar nueva" del propio ticket).
function subcatOptions(selected) {
  const lista = (CAT.SUBCATEGORIAS_SOPORTE_TECNICO || []).slice();
  // Si el ticket tiene una subcategoría que ya no está en la lista (se eliminó), se sigue mostrando.
  if (selected && !lista.includes(selected)) lista.push(selected);
  return `<option value="">Sin especificar</option>` +
    lista.map(v => `<option value="${escapeHtml(v)}" ${v === selected ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('') +
    `<option value="__nueva__">＋ Agregar nueva subcategoría…</option>`;
}
function opcionesTecnicos(selectedId) {
  return `<option value="" ${!selectedId ? 'selected' : ''}>Sin asignar</option>` +
    (cache.usuarios || []).map(u => `<option value="${u.id}" ${u.id === selectedId ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('');
}
// Un service "tiene costo" cuando lleva al menos un ítem cargado — solo esos entran en la lógica de
// pago; una visita sin costo no tiene nada que cobrar, así que no muestra badge de pago.
function servicioTieneCosto(s) { return (s.costos || []).length > 0; }
function renderServicioTecnicoLista(filtro, mensajeVacio, mostrarSubTabsPago, agrupar) {
  let turnos = (cache.serviciosTecnicos || []).filter(filtro);
  let subTabsHtml = '';
  if (mostrarSubTabsPago) {
    const subTab = state.serviciosRealizadosSubTab || 'todos';
    const conCosto = turnos.filter(servicioTieneCosto);
    const pendientes = conCosto.filter(s => !s.pagado).length;
    const pagados = conCosto.filter(s => s.pagado).length;
    if (subTab === 'pendientes') turnos = conCosto.filter(s => !s.pagado);
    else if (subTab === 'pagados') turnos = conCosto.filter(s => s.pagado);
    subTabsHtml = `<div class="reply-tabs" style="margin-bottom:10px;">
      ${[
        { v: 'todos', label: `Todos (${(cache.serviciosTecnicos || []).filter(filtro).length})` },
        { v: 'pendientes', label: `🟠 Pendientes de pago (${pendientes})` },
        { v: 'pagados', label: `🟢 Pagados (${pagados})` }
      ].map(t => `<button class="reply-tab ${subTab === t.v ? 'active' : ''}" type="button" onclick="cambiarServiciosRealizadosSubTab('${t.v}')">${t.label}</button>`).join('')}
    </div>`;
  }
  const TZ = 'America/Montevideo';
  const diaDe = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });
  const hoyStr = diaDe(new Date().toISOString());
  const fila = (s) => {
    const tieneCosto = servicioTieneCosto(s);
    let franjaColor = 'var(--brand)';
    let chipPago = '';
    if (tieneCosto) {
      if (s.pagado) { franjaColor = '#1E9E6B'; chipPago = `<span class="sv-chip sv-grn">${iconoLucide('circle-check')}Pagado${s.pagado_medio ? ' · ' + escapeHtml(s.pagado_medio) : ''}</span>`; }
      else { franjaColor = '#E8622C'; chipPago = `<span class="sv-chip sv-org">${iconoLucide('banknote')}Pendiente de pago</span>`; }
    }
    const f = new Date(s.fecha_hora);
    const horaTxt = s.todo_el_dia ? 'Todo<small>el día</small>' : `${f.toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ })}<small>${f.toLocaleDateString('es-UY', { day: 'numeric', month: 'short', timeZone: TZ }).replace('.', '')}</small>`;
    const chips = [
      s.contrato_mantenimiento_id ? `<span class="sv-chip sv-blue">${iconoLucide('wrench')}Mantenimiento</span>` : '',
      s.estado === 'realizado' ? `<span class="sv-chip sv-grn">${iconoLucide('circle-check')}Realizado</span>` : s.estado === 'en_curso' ? `<span class="sv-chip sv-pur">${iconoLucide('truck')}En curso</span>` : '',
      s.presupuesto_enviado ? (s.presupuesto_aprobado ? `<span class="sv-chip sv-grn">${iconoLucide('file-check')}Presupuesto aprobado</span>` : `<span class="sv-chip sv-blue">${iconoLucide('file-clock')}Presupuesto enviado</span>`) : '',
      chipPago
    ].filter(Boolean).join('');
    return `
    <div class="sv-tl">
      <div class="sv-hr">${horaTxt}</div>
      <button type="button" class="sv-row" onclick="abrirDetalleServicioTecnico('${s.id}')">
        <i class="sv-stripe" style="background:${franjaColor};"></i>
        <span class="sv-body">
          <span class="sv-nm">${escapeHtml(s.titulo)}</span>
          <span class="sv-ln">
            <span>${iconoLucide('building-2')}<b>${escapeHtml(nombreClientePorId(s.cliente_id))}</b></span>
            ${s.ticket_numero ? `<span>${iconoLucide('ticket')}${escapeHtml(s.ticket_numero)}</span>` : ''}
            <span>${iconoLucide('user')}${s.tecnico_asignado_id ? escapeHtml(nombreUsuarioPorId(s.tecnico_asignado_id)) : 'Sin técnico asignado'}</span>
          </span>
          ${chips ? `<span class="sv-chips">${chips}</span>` : ''}
        </span>
        <span class="sv-chev">${iconoLucide('chevron-right')}</span>
      </button>
    </div>`;
  };
  let html;
  if (!turnos.length) {
    html = `<div class="hint-text">${mensajeVacio}</div>`;
  } else if (agrupar) {
    const ordenados = turnos.slice().sort((a, b) => new Date(a.fecha_hora) - new Date(b.fecha_hora));
    const atrasados = ordenados.filter(s => diaDe(s.fecha_hora) < hoyStr);
    const hoy = ordenados.filter(s => diaDe(s.fecha_hora) === hoyStr);
    const proximos = ordenados.filter(s => diaDe(s.fecha_hora) > hoyStr);
    const grupo = (cls, icono, titulo, lista) => lista.length ? `<div class="sv-grp ${cls}">${iconoLucide(icono)}${titulo}<span class="sv-n">${lista.length}</span></div>${lista.map(fila).join('')}` : '';
    const hoyTxt = new Date().toLocaleDateString('es-UY', { day: 'numeric', month: 'short', timeZone: TZ }).replace('.', '');
    html = grupo('sv-grp-red', 'triangle-alert', 'Atrasados', atrasados) + grupo('sv-grp-blue', 'calendar', `Hoy · ${hoyTxt}`, hoy) + grupo('', 'calendar-days', 'Próximos días', proximos);
  } else {
    html = turnos.map(fila).join('');
  }
  return `<div class="sv-count">${turnos.length} turno${turnos.length === 1 ? '' : 's'}</div>
    ${subTabsHtml}
    <div class="sv-list">${html}</div>`;
}
function cambiarServiciosRealizadosSubTab(t) { state.serviciosRealizadosSubTab = t; render(); }
/* ---- Calendario visual — Servicio Técnico (servicio técnico agendado + Mantenimiento) ---- */
// Aplica los filtros de tipo (todos/mantenimiento/servicio) y de edificio del calendario. Se separa
// de eventosServicioTecnicoPorFecha() para poder reusarlo también en el detalle de "+N más" de un día.
function eventosServicioTecnicoFiltrados() {
  const tipoFiltro = state.stCalendarioFiltroTipo || 'todos';
  const edificioFiltro = state.stCalendarioEdificioFiltro || '';
  return (cache.serviciosTecnicos || []).filter(s => {
    const esMant = !!s.contrato_mantenimiento_id;
    if (tipoFiltro === 'mantenimiento' && !esMant) return false;
    if (tipoFiltro === 'servicio' && esMant) return false;
    if (edificioFiltro && String(s.cliente_id) !== String(edificioFiltro)) return false;
    return true;
  });
}
// Para Servicio Técnico (no mantenimiento) el color cuenta la historia del turno:
// azul = todavía no se realizó (y está en horario), rojo = se pasó la hora y no se marcó realizado
// ("atrasado", con la palabra al costado), verde = realizado, negro = realizado pero con pago pendiente.
// Mantenimiento sigue con su propia lógica de siempre (verde al día / rojo vencido), sin cambios acá.
function claseYLabelServicioTecnico(s, ahora) {
  const esMant = !!s.contrato_mantenimiento_id;
  const nombre = nombreClientePorId(s.cliente_id);
  const hora = s.todo_el_dia ? '' : ' · ' + new Date(s.fecha_hora).toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Montevideo' });
  if (esMant) {
    const clase = (s.estado !== 'realizado' && new Date(s.fecha_hora) < ahora) ? 'mant-vencido' : 'mant';
    return { clase, label: `${nombre}${hora}` };
  }
  const atrasado = s.estado !== 'realizado' && new Date(s.fecha_hora) < ahora;
  if (atrasado) return { clase: 'servicio-atrasado', label: `${nombre}${hora} · Atrasado` };
  if (s.estado === 'realizado') {
    const pendientePago = servicioTieneCosto(s) && !s.pagado;
    return { clase: pendientePago ? 'servicio-pago-pendiente' : 'servicio-realizado', label: `${nombre}${hora}` };
  }
  return { clase: 'servicio', label: `${nombre}${hora}` };
}
const CAL_COLOR = { b: 'var(--brand)', g: '#1E9E6B', d: '#1a1a1a', o: '#E8622C', m: '#1E9E6B' };
function horaCalendario(fechaHora, todoDia) {
  return todoDia ? '' : new Date(fechaHora).toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Montevideo' });
}
function eventosServicioTecnicoPorFecha() {
  const ahora = new Date();
  const mapa = {};
  for (const s of eventosServicioTecnicoFiltrados()) {
    const key = fechaLocalISO(s.fecha_hora);
    const { clase } = claseYLabelServicioTecnico(s, ahora);
    const cls = { 'servicio': 'b', 'servicio-atrasado': 'o', 'servicio-realizado': 'g', 'servicio-pago-pendiente': 'd', 'mant': 'g', 'mant-vencido': 'o' }[clase] || 'b';
    const esMant = !!s.contrato_mantenimiento_id;
    const chip = esMant ? (cls === 'o' ? 'Mantenimiento vencido' : 'Mantenimiento') : { b: 'Agendado', g: 'Realizado', d: 'Pendiente de pago', o: 'Atrasado' }[cls];
    (mapa[key] = mapa[key] || []).push({ cls, nombre: nombreClientePorId(s.cliente_id), hora: horaCalendario(s.fecha_hora, s.todo_el_dia), sub: s.titulo || '', chip, ico: esMant ? 'wrench' : 'building-2', tec: tecnicoParaCalendario(s.tecnico_asignado_id), onclick: `abrirDetalleServicioTecnico('${s.id}')` });
  }
  const tipoFiltro = state.stCalendarioFiltroTipo || 'todos';
  if (tipoFiltro !== 'servicio') {
    for (const p of (cache.mantenimientosProyectados || [])) {
      (mapa[p.fecha] = mapa[p.fecha] || []).push({ cls: 'm', nombre: p.clienteNombre, hora: '', sub: 'Visita de mantenimiento proyectada', chip: 'Mantenimiento proyectado', ico: 'wrench', onclick: `abrirDetalleMantenimientoProyectado('${p.contratoId}','${p.fecha}')` });
    }
  }
  return mapa;
}
// Trae las fechas proyectadas de mantenimiento (líneas punteadas del calendario) para el mes que se
// está mirando — se recalculan en el servidor en base a la frecuencia de cada contrato, respetando
// días hábiles y el cupo diario, igual que el turno real que se generaría. Se cachean por mes para
// no repetir el pedido en cada render.
async function asegurarMantenimientosProyectadosCargados(anio, mes) {
  const key = `${anio}-${mes}`;
  if (cache.mantenimientosProyectadosMesKey === key) return;
  try {
    const datos = await api('GET', `/api/calendario/mantenimientos-proyectados?anio=${anio}&mes=${mes}`);
    cache.mantenimientosProyectados = datos;
    cache.mantenimientosProyectadosMesKey = key;
  } catch (e) { cache.mantenimientosProyectados = cache.mantenimientosProyectados || []; }
  if (state.view === 'servicio-tecnico' && state.servicioTecnicoVista === 'calendario') refrescarVistaServicioTecnico();
}
function cambiarMesCalendarioServicio(delta) {
  const anio = state.calServicioAnio != null ? state.calServicioAnio : new Date().getFullYear();
  const mes = state.calServicioMes != null ? state.calServicioMes : new Date().getMonth();
  const d = new Date(anio, mes + delta, 1);
  state.calServicioAnio = d.getFullYear();
  state.calServicioMes = d.getMonth();
  render();
}
function cambiarVistaServicioTecnico(v) { state.servicioTecnicoVista = v; render(); }
function cambiarFiltroTipoCalendarioServicio(v) { state.stCalendarioFiltroTipo = v; render(); }
function abrirDetalleMantenimientoProyectado(contratoId, fecha) {
  state.modal = 'detalle-mantenimiento-proyectado';
  state.proyectadoContratoId = contratoId;
  state.proyectadoFecha = fecha;
  render();
}
function renderDetalleMantenimientoProyectadoModal() {
  const p = (cache.mantenimientosProyectados || []).find(x => String(x.contratoId) === String(state.proyectadoContratoId) && x.fecha === state.proyectadoFecha);
  if (!p) return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal"><div class="hint-text">Este mantenimiento proyectado ya no está disponible (puede que ya se haya generado el turno). </div><div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button></div></div></div>`;
  const fechaLegible = new Date(p.fecha + 'T00:00:00-03:00').toLocaleDateString('es-UY', { dateStyle: 'full', timeZone: 'America/Montevideo' });
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>🔧 Mantenimiento proyectado</h2>
    <div class="stub-list" style="margin-bottom:14px;">
      <div><strong>${escapeHtml(p.clienteNombre)}</strong></div>
      <div class="hint-text">Sistemas: ${escapeHtml(nombreSistemasParaTituloCliente(p.sistemas))}</div>
      <div class="hint-text">Fecha proyectada: ${fechaLegible}</div>
      <div class="hint-text" style="margin-top:8px;">Este turno todavía no existe — se generaría automáticamente cerca de esta fecha, o podés generarlo ahora mismo.</div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button>
      <button type="button" class="btn btn-primary" onclick="generarTurnoMantenimientoAhora('${p.contratoId}')">Generar turno ahora</button>
    </div>
  </div></div>`;
}
function nombreSistemasParaTituloCliente(sistemas) {
  return Array.isArray(sistemas) && sistemas.length ? sistemas.join(', ') : 'Mantenimiento';
}
async function generarTurnoMantenimientoAhora(contratoId) {
  try {
    await api('POST', `/api/contratos-mantenimiento/${contratoId}/generar-turno-ahora`);
    showToast('Turno de mantenimiento generado.');
    cache.mantenimientosProyectadosMesKey = null;
    closeModal();
    refrescarVistaServicioTecnico();
    const anio = state.calServicioAnio != null ? state.calServicioAnio : new Date().getFullYear();
    const mes = state.calServicioMes != null ? state.calServicioMes : new Date().getMonth();
    const [servicios] = await Promise.all([api('GET', '/api/servicios-tecnicos'), asegurarMantenimientosProyectadosCargados(anio, mes)]);
    cache.serviciosTecnicos = servicios;
    refrescarVistaServicioTecnico();
  } catch (e) { showToast(e.message); }
}
function renderServicioTecnicoCalendarioMes() {
  const anio = state.calServicioAnio != null ? state.calServicioAnio : new Date().getFullYear();
  const mes = state.calServicioMes != null ? state.calServicioMes : new Date().getMonth();
  const tipoFiltro = state.stCalendarioFiltroTipo || 'todos';
  const edificioFiltro = state.stCalendarioEdificioFiltro || '';
  asegurarMantenimientosProyectadosCargados(anio, mes);
  const chip = (v, label, ico) => `<div class="cal-chip ${tipoFiltro === v ? 'active' : ''}" onclick="cambiarFiltroTipoCalendarioServicio('${v}')">${ico ? iconoLucide(ico) : ''}${label}</div>`;
  const clientesOrdenados = [...(cache.clientes || [])].sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''));
  const edificioSelect = `<select class="cal-chip" style="padding:6px 12px;" onchange="state.stCalendarioEdificioFiltro=this.value; render();">
    <option value="">Por edificio (todos)</option>
    ${clientesOrdenados.map(c => `<option value="${c.id}" ${String(c.id) === String(edificioFiltro) ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('')}
  </select>`;
  const leyenda = [['b', 'Agendado'], ['g', 'Realizado'], ['d', 'Pendiente de pago'], ['o', 'Atrasado'], ['m', 'Mantenimiento proyectado']];
  return `
    <div class="cd-bar">
      ${calNavHtml('cambiarMesCalendarioServicio', anio, mes)}
      <div class="cd-sp"></div>
      <button type="button" class="btn btn-primary" onclick="openNuevoServicioTecnicoModal()">${iconoLucide('plus')}Nuevo turno</button>
    </div>
    <div class="cal-filtros">${chip('todos', 'Todos')}${chip('mantenimiento', 'Solo mantenimiento', 'wrench')}${chip('servicio', 'Solo servicio técnico')}${edificioSelect}</div>
    ${calLeyendaHtml(leyenda)}
    ${renderCalendarioMesConPanel('servicio', anio, mes, eventosServicioTecnicoPorFecha(), fechaStr => `openNuevoServicioTecnicoModal('${fechaStr}')`)}`;
}
/* ---- Nuevo turno sin partir de un ticket (siempre pide cliente/edificio) ---- */
// Editor de costos reutilizado en los modales de "Nuevo turno" (con o sin ticket): permite dejar
// cargado desde el arranque el costo de la visita (del catálogo o puntual), sin tener que entrar
// después al detalle del turno ya creado. Los ítems quedan en state.pendingCostosServicio y recién
// se mandan al servidor cuando se confirma la creación del turno.
async function asegurarCatalogoCostosCargado() {
  if (!cache.catalogoCostos || !cache.catalogoCostos.length) {
    try { cache.catalogoCostos = await api('GET', '/api/catalogo-costos'); } catch (e) { cache.catalogoCostos = cache.catalogoCostos || []; }
  }
}
// Al elegir un ítem del catálogo, completa Descripción/Precio/Moneda con lo que tiene cargado ese
// ítem (igual se pueden pisar a mano antes de agregar el costo). "prefijo" es 'pendiente' (turno nuevo)
// o 'costo' (servicio ya existente), porque los ids de los inputs no se llaman igual en cada editor.
function autocompletarCostoDesdeCatalogo(prefijo) {
  const ids = prefijo === 'pendiente'
    ? { select: 'pendiente-costo-catalogo', desc: 'pendiente-costo-descripcion', precio: 'pendiente-costo-precio', moneda: 'pendiente-costo-moneda' }
    : { select: 'costo-catalogo-select', desc: 'costo-descripcion', precio: 'costo-precio', moneda: 'costo-moneda' };
  const catalogoItemId = document.getElementById(ids.select).value;
  const descInput = document.getElementById(ids.desc);
  const precioInput = document.getElementById(ids.precio);
  const monedaInput = document.getElementById(ids.moneda);
  if (prefijo !== 'pendiente') {
    // El precio del catálogo siempre es sin IVA: se desmarca "ya incluye IVA" para no dividirlo dos veces.
    const incl = document.getElementById('costo-incluye-iva');
    if (incl && incl.checked) { incl.checked = false; toggleIvaIncluidoCosto(); }
  }
  if (!catalogoItemId) { descInput.value = ''; precioInput.value = ''; monedaInput.value = 'UYU'; return; }
  const item = (cache.catalogoCostos || []).find(c => String(c.id) === String(catalogoItemId));
  if (!item) return;
  descInput.value = item.nombre;
  precioInput.value = Number(item.precio);
  monedaInput.value = item.moneda;
}
function renderCostosPendientesEditor() {
  const items = state.pendingCostosServicio || [];
  const catalogoOptions = (cache.catalogoCostos || []).filter(c => c.activo).map(c => `<option value="${c.id}">${escapeHtml(c.nombre)} (${c.moneda} ${Math.round(Number(c.precio))} + IVA)</option>`).join('');
  return `<div id="costos-pendientes-editor" style="border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:14px 0;margin-bottom:14px;">
    <div style="font-weight:600;font-size:14px;margin-bottom:8px;">💲 Costos (opcional)</div>
    <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:${items.length ? '10px' : '0'};">
      ${items.map((c, i) => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:6px 10px;">
          <div style="font-size:13px;">${escapeHtml(c.descripcion)} x${c.cantidad} — <strong>${c.moneda} ${Math.round(Number(c.cantidad) * Number(c.precioUnitario))}</strong> <span style="color:var(--ink-soft);">+ IVA</span></div>
          <button type="button" class="btn btn-ghost" style="padding:4px 10px;font-size:12px;" onclick="quitarCostoPendiente(${i})">Quitar</button>
        </div>`).join('')}
    </div>
    <div class="field-row" style="align-items:flex-end;flex-wrap:wrap;">
      <div class="field" style="flex:1.4;min-width:180px;"><label>Del catálogo</label><select id="pendiente-costo-catalogo" onchange="autocompletarCostoDesdeCatalogo('pendiente')"><option value="">— Costo puntual (libre) —</option>${catalogoOptions}</select></div>
      <div class="field" style="flex:0.7;min-width:90px;"><label>Cant.</label><input type="number" id="pendiente-costo-cantidad" value="1" min="0.01" step="0.01"></div>
    </div>
    <div class="field-row" style="flex-wrap:wrap;">
      <div class="field" style="flex:1.6;min-width:160px;"><label style="display:block;min-height:28px;">Descripción</label><input type="text" id="pendiente-costo-descripcion" placeholder="Ej: Mano de obra"></div>
      <div class="field" style="flex:1;min-width:120px;"><label style="display:block;min-height:28px;">Precio (sin IVA)</label><input type="number" id="pendiente-costo-precio" min="0" step="0.01"></div>
      <div class="field" style="flex:0.6;min-width:100px;"><label style="display:block;min-height:28px;">Moneda</label><select id="pendiente-costo-moneda"><option value="UYU">$ UYU</option><option value="USD">US$</option></select></div>
    </div>
    <button type="button" class="btn btn-ghost" onclick="agregarCostoPendiente()">+ Agregar costo</button>
  </div>`;
}
function agregarCostoPendiente() {
  const catalogoItemId = document.getElementById('pendiente-costo-catalogo').value || null;
  const cantidad = document.getElementById('pendiente-costo-cantidad').value || 1;
  let descripcion = document.getElementById('pendiente-costo-descripcion').value;
  let precioUnitario = document.getElementById('pendiente-costo-precio').value;
  let moneda = document.getElementById('pendiente-costo-moneda').value;
  if (catalogoItemId) {
    const item = (cache.catalogoCostos || []).find(c => String(c.id) === String(catalogoItemId));
    if (!item) { showToast('Ese costo del catálogo ya no existe.'); return; }
    descripcion = descripcion && descripcion.trim() ? descripcion : item.nombre;
    precioUnitario = precioUnitario !== '' ? precioUnitario : item.precio;
    moneda = moneda || item.moneda;
  }
  if (!descripcion || !descripcion.trim()) { showToast('Escribí una descripción, o elegí un costo del catálogo.'); return; }
  if (precioUnitario === '' || isNaN(Number(precioUnitario))) { showToast('Escribí un precio.'); return; }
  state.pendingCostosServicio = state.pendingCostosServicio || [];
  state.pendingCostosServicio.push({ catalogoItemId, descripcion: descripcion.trim(), cantidad: Number(cantidad) || 1, precioUnitario: Number(precioUnitario), moneda: moneda === 'USD' ? 'USD' : 'UYU' });
  refrescarCostosPendientesEditor();
}
function quitarCostoPendiente(i) {
  state.pendingCostosServicio = (state.pendingCostosServicio || []).filter((_, idx) => idx !== i);
  refrescarCostosPendientesEditor();
}
// Solo repinta la sección de "Costos (opcional)" del modal, en vez de un render() completo: el modal
// (Nuevo turno / Agendar servicio técnico) tiene campos como título, descripción, fecha y hora que no
// están atados a "state" — un render() completo los reconstruye desde cero y borra lo que el usuario
// ya escribió. Si por algún motivo no se encuentra el bloque de costos en el DOM, se hace un render()
// normal como respaldo.
function refrescarCostosPendientesEditor() {
  const el = document.getElementById('costos-pendientes-editor');
  if (el) el.outerHTML = renderCostosPendientesEditor();
  else render();
}
// Aplica, después de crear el turno, los costos que se hayan dejado cargados en el modal.
async function aplicarCostosPendientes(servicioId) {
  const items = state.pendingCostosServicio || [];
  for (const c of items) {
    try { await api('POST', `/api/servicios-tecnicos/${servicioId}/costos`, c); } catch (e) { showToast(`No se pudo cargar el costo "${c.descripcion}": ${e.message}`); }
  }
  state.pendingCostosServicio = [];
}
function openNuevoServicioTecnicoModal(fechaPrefijada) {
  state.modal = 'nuevo-servicio-tecnico';
  state.nuevoServicioTicketBusqueda = '';
  state.nuevoServicioTicketId = '';
  state.pendingCostosServicio = [];
  state.nuevoServicioFechaPrefijada = fechaPrefijada || null;
  render();
  asegurarCatalogoCostosCargado().then(() => { if (state.modal === 'nuevo-servicio-tecnico') render(); });
}
function renderNuevoServicioTecnicoModal() {
  const ahora = new Date(Date.now() + 60 * 60000);
  const fechaDefault = state.nuevoServicioFechaPrefijada || ahora.toISOString().slice(0, 10);
  const horaDefault = ahora.toTimeString().slice(0, 5);
  const busqueda = (state.nuevoServicioTicketBusqueda || '').toLowerCase();
  const ticketsFiltrados = busqueda ? cache.tickets.filter(t => !esTicketDeReserva(t) && (t.numero.toLowerCase().includes(busqueda) || t.asunto.toLowerCase().includes(busqueda))).slice(0, 8) : [];
  const ticketElegido = cache.tickets.find(t => t.id === state.nuevoServicioTicketId);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>🛠️ Nuevo turno de servicio técnico</h2>
    <div class="field"><label>Cliente / edificio</label>
      <select id="nuevo-servicio-cliente">
        <option value="">Elegí un cliente…</option>
        ${cache.clientes.map(c => `<option value="${c.id}">${escapeHtml(c.nombre)}</option>`).join('')}
      </select>
    </div>
    <div class="field"><label>Ticket asociado (opcional)</label>
      ${ticketElegido
        ? `<div style="display:flex;align-items:center;gap:8px;"><span class="tag tag-cat">${escapeHtml(ticketElegido.numero)} — ${escapeHtml(ticketElegido.asunto)}</span><button type="button" class="btn btn-ghost" onclick="state.nuevoServicioTicketId='';render();">Quitar</button></div>`
        : `<input type="text" placeholder="Buscar por número o asunto…" value="${escapeHtml(state.nuevoServicioTicketBusqueda || '')}" oninput="state.nuevoServicioTicketBusqueda=this.value;refrescarBusquedaTicketNuevoServicio();">
           <div id="nuevo-servicio-ticket-resultados">${renderResultadosTicketNuevoServicio(ticketsFiltrados)}</div>`}
    </div>
    <div class="field"><label>Título del evento</label><input type="text" id="nuevo-servicio-titulo" placeholder="Ej: Revisión de cámaras"></div>
    <div class="field"><label>Descripción (opcional)</label><textarea id="nuevo-servicio-descripcion" rows="3" placeholder="Breve descripción del problema o del trabajo a realizar"></textarea></div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="nuevo-servicio-todo-el-dia" onchange="toggleTodoElDiaIcs('nuevo-servicio')"> Todo el día</label>
    <div class="field-row">
      <div class="field"><label>Fecha</label><input type="date" id="nuevo-servicio-fecha" value="${fechaDefault}"></div>
      <div class="field" id="nuevo-servicio-hora-wrap"><label>Hora</label><input type="time" id="nuevo-servicio-hora" value="${horaDefault}"></div>
    </div>
    <div class="field" id="nuevo-servicio-duracion-wrap"><label>Duración (minutos)</label><input type="number" id="nuevo-servicio-duracion" min="15" step="15" value="60"></div>
    <div class="field"><label>Técnico asignado</label><select id="nuevo-servicio-tecnico">${opcionesTecnicos(null)}</select></div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="nuevo-servicio-aplica-iva" checked> Aplicar IVA (22%)</label>
    ${renderCostosPendientesEditor()}
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="button" class="btn btn-primary" onclick="guardarNuevoServicioTecnico()">📅 Agendar</button></div>
  </div></div>`;
}
function renderResultadosTicketNuevoServicio(lista) {
  if (!state.nuevoServicioTicketBusqueda) return '';
  if (!lista.length) return `<div class="hint-text">Sin resultados.</div>`;
  return `<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;max-height:160px;overflow-y:auto;">
    ${lista.map(t => `<button type="button" class="user-row" style="width:100%;text-align:left;border:1px solid var(--line);cursor:pointer;padding:6px 10px;" onclick="state.nuevoServicioTicketId='${t.id}';state.nuevoServicioTicketBusqueda='';render();">
      <div style="font-size:13px;"><strong>${escapeHtml(t.numero)}</strong> — ${escapeHtml(t.asunto)}</div>
    </button>`).join('')}</div>`;
}
function refrescarBusquedaTicketNuevoServicio() {
  const el = document.getElementById('nuevo-servicio-ticket-resultados');
  if (!el) return;
  const busqueda = (state.nuevoServicioTicketBusqueda || '').toLowerCase();
  const lista = busqueda ? cache.tickets.filter(t => !esTicketDeReserva(t) && (t.numero.toLowerCase().includes(busqueda) || t.asunto.toLowerCase().includes(busqueda))).slice(0, 8) : [];
  el.innerHTML = renderResultadosTicketNuevoServicio(lista);
}
async function guardarNuevoServicioTecnico() {
  const clienteId = document.getElementById('nuevo-servicio-cliente').value;
  const titulo = document.getElementById('nuevo-servicio-titulo').value;
  const descripcion = document.getElementById('nuevo-servicio-descripcion').value;
  const fecha = document.getElementById('nuevo-servicio-fecha').value;
  const hora = document.getElementById('nuevo-servicio-hora').value;
  const duracion = document.getElementById('nuevo-servicio-duracion').value;
  const todoElDia = document.getElementById('nuevo-servicio-todo-el-dia').checked;
  const aplicaIva = document.getElementById('nuevo-servicio-aplica-iva').checked;
  const tecnicoAsignadoId = document.getElementById('nuevo-servicio-tecnico').value || null;
  if (!clienteId) { showToast('Elegí un cliente/edificio.'); return; }
  if (!titulo || !titulo.trim()) { showToast('Escribí un título para el evento.'); return; }
  if (!fecha) { showToast('Elegí una fecha.'); return; }
  if (!todoElDia && !hora) { showToast('Elegí una hora, o tildá "Todo el día".'); return; }
  const ticketElegido = cache.tickets.find(t => t.id === state.nuevoServicioTicketId);
  try {
    const nuevo = await api('POST', '/api/servicios-tecnicos', {
      clienteId, ticketId: ticketElegido ? ticketElegido.id : null, ticketNumero: ticketElegido ? ticketElegido.numero : null,
      titulo, descripcion, fecha, hora, duracion, todoElDia, aplicaIva, tecnicoAsignadoId
    });
    await aplicarCostosPendientes(nuevo.id);
    const filas = await api('GET', '/api/servicios-tecnicos');
    cache.serviciosTecnicos = filas;
    showToast('Servicio técnico agendado.');
    closeModal();
    refrescarVistaServicioTecnico();
  } catch (e) { showToast(e.message); }
}
function abrirDetalleServicioTecnico(id) {
  state.modal = 'detalle-servicio-tecnico';
  state.servicioTecnicoDetalleId = id;
  state.pendingPresupuestos = [];
  state.servicioReprogramaciones = null;
  render();
}
// Logo + datos de contacto de Borcam (para el encabezado del comprobante de servicio técnico en PDF).
const BORCAM_LOGO_DATAURI = 'data:image/png;base64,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';
// Los precios que se cargan (del catálogo o puntuales) son SIN IVA. El sistema calcula el IVA
// (22%, tasa básica en Uruguay) y lo muestra aparte, tanto acá adentro como en lo que ve el cliente.
const IVA_RATE = 0.22;
function totalesPorMoneda(costos) {
  const t = {};
  (costos || []).forEach(c => { t[c.moneda] = (t[c.moneda] || 0) + Number(c.cantidad) * Number(c.precio_unitario); });
  return t;
}
function renderTotalesPorMoneda(costos, aplicaIva = true) {
  const t = totalesPorMoneda(costos);
  const entradas = Object.entries(t);
  if (!entradas.length) return '<div class="hint-text">Todavía no hay costos cargados.</div>';
  return `<div style="display:flex;flex-direction:column;gap:6px;">${entradas.map(([m, subtotalRaw]) => {
    const subtotal = Math.round(subtotalRaw);
    if (!aplicaIva) return `<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:baseline;font-size:12.5px;color:var(--ink-soft);">
      <span class="tag tag-cat" style="font-weight:700;">Total (sin IVA): ${m} ${subtotal}</span>
    </div>`;
    const iva = Math.round(subtotal * IVA_RATE);
    const total = subtotal + iva;
    return `<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:baseline;font-size:12.5px;color:var(--ink-soft);">
      <span>Subtotal: <strong style="color:var(--ink);">${m} ${subtotal}</strong></span>
      <span>+ IVA (22%): <strong style="color:var(--ink);">${m} ${iva}</strong></span>
      <span class="tag tag-cat" style="font-weight:700;">Total: ${m} ${total}</span>
    </div>`;
  }).join('')}</div>`;
}
async function toggleAplicaIvaServicio(id, aplicaIva) {
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/aplica-iva`, { aplicaIva });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    render();
  } catch (e) { showToast(e.message); }
}
// Marca un service como "sin costo" (visita de diagnóstico/relevamiento) para que la barra de progreso
// no espere un presupuesto que nunca va a existir. Solo se puede tildar si todavía no tiene costos
// cargados — el servidor también lo valida por las dudas.
async function toggleSinCostoServicio(id, sinCosto) {
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${id}/sin-costo`, { sinCosto });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    render();
  } catch (e) { showToast(e.message); render(); }
}
const ESTADOS_CHECKLIST_MANTENIMIENTO = [
  { v: 'satisfactorio', label: '✅ Satisfactorio' },
  { v: 'atencion', label: '⚠️ Necesita atención' },
  { v: 'inmediata', label: '❌ Atención inmediata' },
  { v: 'no_aplica', label: '— No aplica' }
];
// Redibuja la pantalla pero deja la ventana (modal) en el mismo punto de scroll: sin esto, cada respuesta
// del checklist volvía al principio del detalle, sobre todo en el celular.
function renderConservandoScrollModal() {
  const antes = document.querySelector('.modal');
  const top = antes ? antes.scrollTop : 0;
  render();
  const despues = document.querySelector('.modal');
  if (despues && top) despues.scrollTop = top;
}
async function actualizarItemChecklistServicio(id, sistema, itemId, estado) {
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/checklist-item`, { sistema, itemId, estado });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = { ...cache.serviciosTecnicos[idx], ...actualizado };
    renderConservandoScrollModal();
  } catch (e) { showToast(e.message); }
}
async function guardarMotivoItemChecklistServicio(id, sistema, itemId, estadoActual, motivo) {
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/checklist-item`, { sistema, itemId, estado: estadoActual, motivo });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
  } catch (e) { showToast(e.message); }
}
// Detalle de lo realizado en la visita: se carga al marcar el service como realizado (firma) y se puede
// corregir después desde el detalle del ticket, sin necesidad de reabrir el service.
function renderDetalleRealizadoServicio(s) {
  return `<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <div style="font-weight:600;font-size:14px;">📝 Detalle de lo realizado</div>
      <button class="btn-sm" onclick="editarDetalleRealizadoServicio('${s.id}')">Editar</button>
    </div>
    <div id="detalle-realizado-view-${s.id}" style="font-size:13.5px;white-space:pre-wrap;background:var(--bg-soft);border:1px solid var(--line);border-radius:8px;padding:10px 12px;">${s.detalle_realizado ? escapeHtml(s.detalle_realizado) : '<span style="color:var(--ink-soft);">Sin detalle cargado.</span>'}</div>
  </div>`;
}
function editarDetalleRealizadoServicio(id) {
  const cont = document.getElementById(`detalle-realizado-view-${id}`);
  if (!cont) return;
  const actual = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(id));
  const valorActual = (actual && actual.detalle_realizado) || '';
  cont.outerHTML = `<div id="detalle-realizado-view-${id}">
    <textarea id="detalle-realizado-edit-${id}" rows="4" style="width:100%;font-size:13.5px;" placeholder="¿Qué se hizo en la visita? (ej: se cambió cámara del pasillo, se revisó cableado del portón, etc.)">${escapeHtml(valorActual)}</textarea>
    <div style="display:flex;gap:8px;margin-top:8px;justify-content:flex-end;">
      <button class="btn-sm btn-secondary" onclick="render()">Cancelar</button>
      <button class="btn-sm btn-primary" onclick="guardarDetalleRealizadoServicio('${id}')">Guardar</button>
    </div>
  </div>`;
}
async function guardarDetalleRealizadoServicio(id) {
  const input = document.getElementById(`detalle-realizado-edit-${id}`);
  const detalleRealizado = (input?.value || '').trim();
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${id}/detalle-realizado`, { detalleRealizado });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    render();
    showToast('Detalle guardado');
  } catch (e) { showToast(e.message); }
}
// Checklist detallado (secciones + ítems) para turnos generados desde un contrato de mantenimiento,
// copiado de la plantilla del sistema en el momento en que se generó la visita. Cada ítem se responde
// con Satisfactorio / Necesita atención / Atención inmediata / No aplica (con motivo si aplica).
function renderChecklistSistemasServicio(s) {
  const checklist = s.checklist_sistemas || {};
  const sistemas = Object.keys(checklist);
  if (!sistemas.length) return '';
  return sistemas.map(sistema => {
    const secciones = (checklist[sistema] && checklist[sistema].secciones) || [];
    if (!secciones.length) return '';
    return `<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
      <div style="font-weight:600;font-size:14px;margin-bottom:10px;">🔧 ${escapeHtml(sistema)}</div>
      ${secciones.map(sec => `
        <div style="margin-bottom:12px;">
          <div style="font-weight:600;font-size:12.5px;color:var(--ink-soft);text-transform:uppercase;margin-bottom:6px;">${escapeHtml(sec.nombre)}</div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${(sec.items || []).map(item => `
              <div style="border:1px solid var(--line);border-radius:8px;padding:8px 10px;">
                <div style="font-size:13.5px;margin-bottom:6px;">${escapeHtml(item.texto)}</div>
                <select onchange="actualizarItemChecklistServicio('${s.id}', '${escapeHtml(sistema)}', '${item.id}', this.value)" style="font-size:12.5px;">
                  <option value="">Sin responder</option>
                  ${ESTADOS_CHECKLIST_MANTENIMIENTO.map(e => `<option value="${e.v}" ${item.estado === e.v ? 'selected' : ''}>${e.label}</option>`).join('')}
                </select>
                ${['no_aplica', 'atencion', 'inmediata'].includes(item.estado) ? `<input type="text" placeholder="${item.estado === 'no_aplica' ? 'Motivo (opcional)' : 'Detalle qué se necesita (ej: cambio de cámara, cambio de balun, revisar cableado)'}" value="${escapeHtml(item.motivo || '')}" style="margin-top:6px;width:100%;" onblur="guardarMotivoItemChecklistServicio('${s.id}', '${escapeHtml(sistema)}', '${item.id}', '${item.estado}', this.value)">` : ''}
              </div>`).join('')}
          </div>
        </div>`).join('')}
    </div>`;
  }).join('');
}
// Notas libres de la visita de mantenimiento (observaciones generales, con fecha) — quedan guardadas
// solo en este turno/comprobante.
async function agregarNotaMantenimientoServicio(id) {
  const input = document.getElementById('nueva-nota-mantenimiento');
  const texto = (input.value || '').trim();
  if (!texto) return;
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/nota-mantenimiento`, { texto });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = { ...cache.serviciosTecnicos[idx], ...actualizado };
    renderConservandoScrollModal();
  } catch (e) { showToast(e.message); }
}
async function eliminarNotaMantenimientoServicio(id, idx) {
  try {
    const actualizado = await api('DELETE', `/api/servicios-tecnicos/${id}/nota-mantenimiento/${idx}`);
    const i = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (i >= 0) cache.serviciosTecnicos[i] = { ...cache.serviciosTecnicos[i], ...actualizado };
    renderConservandoScrollModal();
  } catch (e) { showToast(e.message); }
}
function renderNotasMantenimientoServicio(s) {
  if (!s.checklist_sistemas) return '';
  const notas = s.notas_mantenimiento || [];
  return `<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
    <div style="font-weight:600;font-size:14px;margin-bottom:8px;">📝 Notas de la visita</div>
    <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
      ${notas.length ? notas.map((n, idx) => `
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;border:1px solid var(--line);border-radius:8px;padding:6px 10px;">
          <div style="font-size:13px;"><span style="color:var(--ink-soft);">${fmtDateTime(n.fecha)}</span> — ${escapeHtml(n.texto)}</div>
          <button type="button" class="btn btn-ghost" style="padding:4px 8px;font-size:12px;" onclick="eliminarNotaMantenimientoServicio('${s.id}', ${idx})">✕</button>
        </div>`).join('') : `<div class="hint-text">Sin notas todavía.</div>`}
    </div>
    <div style="display:flex;gap:6px;">
      <input type="text" id="nueva-nota-mantenimiento" placeholder="Agregar una observación de la visita" style="flex:1;">
      <button type="button" class="btn btn-ghost" onclick="agregarNotaMantenimientoServicio('${s.id}')">Agregar</button>
    </div>
  </div>`;
}
// Fotos de la visita (máx. 5): se achican en el celular antes de subirlas y salen al final de la orden en PDF.
const MAX_FOTOS_VISITA_UI = 5;
function comprimirImagenParaVisita(file, maxLado = 1600, calidad = 0.78) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const esc = Math.min(1, maxLado / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * esc)), h = Math.max(1, Math.round(img.naturalHeight * esc));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', calidad));
      } catch (e) { URL.revokeObjectURL(url); reject(new Error('No se pudo preparar la foto.')); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo leer la imagen. Probá con otra foto.')); };
    img.src = url;
  });
}
function actualizarServicioEnCacheLocal(id, actualizado) {
  const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
  if (idx >= 0) cache.serviciosTecnicos[idx] = { ...cache.serviciosTecnicos[idx], ...actualizado };
}
async function elegirFotoVisita(servicioId, input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    showToast('Preparando la foto…');
    const dataUrl = await comprimirImagenParaVisita(file);
    state.fotoVisitaPendiente = { servicioId, dataUrl };
    renderConservandoScrollModal();
  } catch (e) { showToast(e.message); }
  input.value = '';
}
function cancelarFotoVisita() { state.fotoVisitaPendiente = null; renderConservandoScrollModal(); }
async function subirFotoVisita(servicioId) {
  const p = state.fotoVisitaPendiente;
  if (!p) return;
  const nota = ((document.getElementById('nota-foto-visita') || {}).value || '').trim();
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${servicioId}/fotos-visita`, { dataUrl: p.dataUrl, nota });
    state.fotoVisitaPendiente = null;
    actualizarServicioEnCacheLocal(servicioId, actualizado);
    renderConservandoScrollModal();
    showToast('Foto agregada.');
  } catch (e) { showToast(e.message); }
}
async function guardarNotaFotoVisita(servicioId, fotoId, nota) {
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${servicioId}/fotos-visita/${fotoId}`, { nota });
    actualizarServicioEnCacheLocal(servicioId, actualizado);
  } catch (e) { showToast(e.message); }
}
async function quitarFotoVisita(servicioId, fotoId) {
  if (!confirm('¿Quitar esta foto de la visita?')) return;
  try {
    const actualizado = await api('DELETE', `/api/servicios-tecnicos/${servicioId}/fotos-visita/${fotoId}`);
    actualizarServicioEnCacheLocal(servicioId, actualizado);
    renderConservandoScrollModal();
  } catch (e) { showToast(e.message); }
}
function renderFotosVisitaServicio(s) {
  if (!s.checklist_sistemas) return '';
  const fotos = s.fotos_visita || [];
  const pend = state.fotoVisitaPendiente && String(state.fotoVisitaPendiente.servicioId) === String(s.id) ? state.fotoVisitaPendiente : null;
  const lleno = fotos.length >= MAX_FOTOS_VISITA_UI;
  return `<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
    <div style="font-weight:600;font-size:14px;margin-bottom:4px;">📷 Fotos de la visita <span style="font-weight:400;color:var(--ink-soft);font-size:12.5px;">(${fotos.length}/${MAX_FOTOS_VISITA_UI})</span></div>
    <div class="hint-text" style="margin-bottom:10px;">Salen al final de la orden de mantenimiento que recibe el cliente, cada una con su nota.</div>
    ${fotos.length ? `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:10px;">
      ${fotos.map(f => `<div style="border:1px solid var(--line);border-radius:8px;padding:6px;">
        <img src="/api/servicios-tecnicos/${s.id}/fotos-visita/${f.id}/ver" alt="Foto de la visita" loading="lazy" style="width:100%;height:120px;object-fit:cover;border-radius:6px;display:block;margin-bottom:6px;">
        <input type="text" value="${escapeHtml(f.nota || '')}" maxlength="200" placeholder="Nota al pie (ej: cámara del pasillo dañada)" style="width:100%;font-size:12.5px;" onblur="guardarNotaFotoVisita('${s.id}', '${f.id}', this.value)">
        <button type="button" class="btn btn-ghost" style="padding:3px 8px;font-size:12px;margin-top:6px;" onclick="quitarFotoVisita('${s.id}', '${f.id}')">Quitar</button>
      </div>`).join('')}
    </div>` : `<div class="hint-text" style="margin-bottom:10px;">Sin fotos todavía.</div>`}
    ${pend ? `<div style="border:1px dashed var(--line-strong);border-radius:8px;padding:8px;">
      <img src="${pend.dataUrl}" alt="Vista previa" style="width:100%;max-height:200px;object-fit:contain;border-radius:6px;display:block;margin-bottom:8px;">
      <input type="text" id="nota-foto-visita" maxlength="200" placeholder="Nota al pie (opcional)" style="width:100%;margin-bottom:8px;">
      <div style="display:flex;gap:8px;"><button type="button" class="btn btn-primary" onclick="subirFotoVisita('${s.id}')">Subir foto</button><button type="button" class="btn btn-ghost" onclick="cancelarFotoVisita()">Cancelar</button></div>
    </div>`
      : lleno ? `<div class="hint-text">Ya está el máximo de ${MAX_FOTOS_VISITA_UI} fotos. Quitá una para agregar otra.</div>`
      : `<label class="btn btn-ghost" style="display:inline-block;cursor:pointer;">📷 Agregar foto<input type="file" accept="image/*" style="display:none;" onchange="elegirFotoVisita('${s.id}', this)"></label>`}
  </div>`;
}
// Envío de la orden completa (PDF con checklist + notas) al correo del cliente, por una casilla
// aparte de la de tickets. Solo tiene sentido una vez que el turno ya está marcado como realizado
// (con o sin firma) — antes no hay nada terminado que mandar.
async function enviarOrdenMantenimientoServicio(id) {
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/enviar-orden-mantenimiento`);
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    showToast('Orden de mantenimiento enviada al cliente.');
    render();
  } catch (e) { showToast(e.message); }
}
function renderEnvioOrdenMantenimiento(s) {
  if (s.estado !== 'realizado') return `<div class="hint-text" style="margin-bottom:14px;">La orden se puede mandar por correo una vez que el turno quede marcado como realizado.</div>`;
  const botonDescargar = `<a class="btn btn-ghost btn-ubic" href="/api/servicios-tecnicos/${s.id}/orden-mantenimiento-pdf" target="_blank" rel="noopener">${ICONO_PDF} Descargar PDF</a>`;
  if (s.orden_mantenimiento_enviada) {
    return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
      <div class="hint-text" style="margin:0;">✅ Orden enviada al cliente el ${fmtDateTime(s.orden_mantenimiento_enviada_fecha)}.</div>
      <button type="button" class="btn btn-ghost" style="padding:2px 8px;font-size:12px;" onclick="enviarOrdenMantenimientoServicio('${s.id}')">Reenviar</button>
      ${botonDescargar}
    </div>`;
  }
  return `<div style="margin-bottom:14px;">
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" class="btn btn-primary" onclick="enviarOrdenMantenimientoServicio('${s.id}')">📧 Enviar orden por correo al cliente</button>
      ${botonDescargar}
    </div>
    <div class="hint-text" style="margin-top:6px;">Si no la mandás a mano, se manda sola a las 2 horas.</div>
  </div>`;
}
// Barra de progreso + botón de "siguiente paso": antes había muchos botones al mismo nivel (editar,
// reprogramar, marcar en curso, enviar presupuesto, marcar realizado, marcar pagado...) sin que quedara
// claro cuál correspondía en cada momento. Ahora se calcula la etapa actual y se muestra un único botón
// grande con la acción que sigue; lo administrativo (editar/reprogramar/eliminar/ver ticket/comprobante)
// se movió aparte, abajo del todo, como "utilidades".
function renderEtapaServicioTecnico(s, tieneCosto) {
  const esMantenimientoSrv = !!s.contrato_mantenimiento_id;
  const usaPresupuesto = !esMantenimientoSrv && !s.sin_costo && !!(s.presupuesto_enviado || s.presupuesto_aprobado);
  const presupuestoAprobado = usaPresupuesto && s.presupuesto_aprobado;
  const presupuestoEsperando = usaPresupuesto && s.presupuesto_enviado && !s.presupuesto_aprobado;
  const etapas = ['Pendiente'];
  if (usaPresupuesto) etapas.push('Presupuesto');
  etapas.push('En curso', 'Realizado');
  if (tieneCosto) etapas.push('Pagado');

  // Estado de cada etapa calculado por nombre (no por índice): el caso "presupuesto ya aprobado pero
  // el service sigue Pendiente" no encajaba en una sola "etapa actual" prolija — acá se marca
  // "Presupuesto" como cumplida y "En curso" como destacada (el siguiente botón a tocar), aunque
  // técnicamente el estado en la base siga siendo "pendiente" hasta que se togue "Marcar en curso".
  const estadoEtapa = {};
  if (s.estado === 'realizado') {
    estadoEtapa['Pendiente'] = 'done';
    if (usaPresupuesto) estadoEtapa['Presupuesto'] = 'done';
    estadoEtapa['En curso'] = 'done';
    if (tieneCosto && s.pagado) { estadoEtapa['Realizado'] = 'done'; estadoEtapa['Pagado'] = 'done'; }
    else if (tieneCosto) { estadoEtapa['Realizado'] = 'done'; estadoEtapa['Pagado'] = 'actual'; }
    else { estadoEtapa['Realizado'] = 'done'; }
  } else if (s.estado === 'en_curso') {
    estadoEtapa['Pendiente'] = 'done';
    if (usaPresupuesto) estadoEtapa['Presupuesto'] = 'done';
    estadoEtapa['En curso'] = 'actual';
  } else {
    // estado === 'pendiente'
    if (!usaPresupuesto) estadoEtapa['Pendiente'] = 'actual';
    else if (presupuestoEsperando) { estadoEtapa['Pendiente'] = 'done'; estadoEtapa['Presupuesto'] = 'actual'; }
    else if (presupuestoAprobado) { estadoEtapa['Pendiente'] = 'done'; estadoEtapa['Presupuesto'] = 'done'; estadoEtapa['En curso'] = 'actual'; }
  }
  const completo = etapas[etapas.length - 1] && estadoEtapa[etapas[etapas.length - 1]] === 'done';

  const stepperHtml = `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11.5px;color:var(--ink-soft);margin-bottom:12px;">
    ${etapas.map((e, i) => {
      const est = estadoEtapa[e] || 'pendiente';
      return `${i > 0 ? '<span style="color:var(--line);">→</span>' : ''}
        <span style="display:flex;align-items:center;gap:4px;${est === 'actual' ? 'color:#3355ee;font-weight:700;' : ''}">
          <span style="width:8px;height:8px;border-radius:50%;background:${est === 'done' ? '#1b8a4a' : est === 'actual' ? '#3355ee' : 'var(--line)'};display:inline-block;"></span>
          ${e}
        </span>`;
    }).join('')}
  </div>`;

  let ctaHtml;
  if (s.estado === 'pendiente' && (s.sin_costo || esMantenimientoSrv)) {
    ctaHtml = `<div style="margin-bottom:14px;"><button type="button" class="btn btn-primary" onclick="iniciarServicioTecnico('${s.id}')">🚗 Marcar en curso</button></div>`;
  } else if (s.estado === 'pendiente' && presupuestoEsperando) {
    ctaHtml = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
      <button type="button" class="btn btn-primary" onclick="enviarPresupuestoServicioTecnico('${s.id}')">📤 Reenviar presupuesto al cliente</button>
      <button type="button" class="btn btn-ghost" style="font-size:12px;" onclick="iniciarServicioTecnico('${s.id}')">🚗 Marcar en curso</button>
    </div>`;
  } else if (s.estado === 'pendiente' && presupuestoAprobado) {
    ctaHtml = `<div style="margin-bottom:14px;"><button type="button" class="btn btn-primary" onclick="iniciarServicioTecnico('${s.id}')">🚗 Marcar en curso</button></div>`;
  } else if (s.estado === 'pendiente') {
    ctaHtml = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
      <button type="button" class="btn btn-primary" onclick="enviarPresupuestoServicioTecnico('${s.id}')">📤 Enviar presupuesto al cliente</button>
      <button type="button" class="btn btn-ghost" style="font-size:12px;" onclick="iniciarServicioTecnico('${s.id}')">🚗 Marcar en curso</button>
    </div>`;
  } else if (s.estado === 'en_curso') {
    ctaHtml = `<div style="margin-bottom:14px;"><button type="button" class="btn btn-primary" onclick="marcarServicioTecnicoRealizado('${s.id}')">✅ Marcar como realizado</button></div>`;
  } else if (s.estado === 'realizado' && tieneCosto && !s.pagado) {
    ctaHtml = `<div style="margin-bottom:14px;"><button type="button" class="btn btn-primary" onclick="abrirMarcarPagoServicio('${s.id}')">💰 Marcar como pagado</button></div>`;
  } else {
    ctaHtml = `<div style="margin-bottom:14px;font-size:13px;color:#1b8a4a;font-weight:600;">✅ Completado</div>`;
  }
  return `<div style="border-top:1px solid var(--line);padding-top:14px;">${stepperHtml}${ctaHtml}</div>`;
}
function renderDetalleServicioTecnicoModal() {
  const s = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(state.servicioTecnicoDetalleId));
  if (!s) return '';
  if (state.editandoServicioTecnicoId != null && String(state.editandoServicioTecnicoId) === String(s.id)) return renderEditarServicioTecnicoModal(s);
  const filas = [
    ['Cliente / edificio', escapeHtml(nombreClientePorId(s.cliente_id))],
    ['Título', escapeHtml(s.titulo)],
    ...(s.descripcion ? [['Descripción', escapeHtml(s.descripcion)]] : []),
    ['Ticket', s.ticket_numero ? escapeHtml(s.ticket_numero) : '—'],
    ['Fecha y hora', s.todo_el_dia ? new Date(s.fecha_hora).toLocaleDateString('es-UY', { dateStyle: 'full', timeZone: 'America/Montevideo' }) + ' (todo el día)' : new Date(s.fecha_hora).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo' })],
    ['Duración', s.todo_el_dia ? '—' : `${s.duracion_minutos || 60} min`],
    ['Cargado por', s.creado_por ? escapeHtml(s.creado_por) : '—'],
    ['Técnico asignado', s.tecnico_asignado_id ? escapeHtml(nombreUsuarioPorId(s.tecnico_asignado_id)) : '<span style="color:var(--ink-soft);font-weight:400;">Sin asignar</span>'],
    ...(s.tecnico_realizo_nombre ? [['Técnico que la realizó', escapeHtml(s.tecnico_realizo_nombre)]] : []),
    ['Estado', s.estado === 'realizado' ? 'Realizado' : s.estado === 'en_curso' ? '🚗 En curso' : 'Pendiente']
  ];
  const puedeMarcar = s.estado !== 'realizado';
  const puedeIniciar = s.estado === 'pendiente';
  const reprogramaciones = state.servicioReprogramaciones && String(state.servicioReprogramacionesId) === String(s.id) ? state.servicioReprogramaciones : null;
  const costos = s.costos || [];
  const catalogoOptions = (cache.catalogoCostos || []).filter(c => c.activo).map(c => `<option value="${c.id}">${escapeHtml(c.nombre)} (${c.moneda} ${Math.round(Number(c.precio))} + IVA)</option>`).join('');
  const adjuntos = s.presupuesto_adjuntos || [];
  const estadoPresupuesto = s.presupuesto_aprobado
    ? `<span class="tag tag-resuelto">✅ Aprobado por el cliente${s.presupuesto_aprobado_fecha ? ' el ' + fmtDateTime(s.presupuesto_aprobado_fecha) : ''}</span>`
    : (s.presupuesto_enviado ? `<span class="tag tag-cat">📤 Enviado${s.presupuesto_enviado_fecha ? ' el ' + fmtDateTime(s.presupuesto_enviado_fecha) : ''}${s.presupuesto_enviado_a ? ' a ' + escapeHtml(s.presupuesto_enviado_a) : ''}, esperando conformidad</span>` : `<span class="hint-text" style="margin:0;">Todavía no se envió al cliente.</span>`);
  const urlUbicacion = urlUbicacionCliente(s.cliente_id);
  const esMantModal = !!s.contrato_mantenimiento_id;
  const sinCostoEf = !esMantModal && !!s.sin_costo;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal" style="max-width:640px;">
    <h2>🛠️ Detalle del servicio técnico</h2>
    <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px;">
      ${filas.map(([label, valor]) => `<div style="display:flex;justify-content:space-between;gap:12px;font-size:13.5px;border-bottom:1px dashed var(--line);padding-bottom:6px;"><span style="color:var(--ink-soft);">${label}</span><strong>${valor}</strong></div>`).join('')}
    </div>
    ${urlUbicacion ? `<div style="margin-bottom:16px;"><a class="btn btn-ghost btn-ubic" href="${urlUbicacion}" target="_blank" rel="noopener">${ICONO_UBICACION} Ver ubicación</a></div>` : ''}
    ${s.estado === 'realizado' ? renderDetalleRealizadoServicio(s) : ''}
    ${s.checklist_sistemas ? renderChecklistSistemasServicio(s) : ''}
    ${s.checklist_sistemas ? renderNotasMantenimientoServicio(s) : ''}
    ${s.checklist_sistemas ? renderFotosVisitaServicio(s) : ''}
    ${s.checklist_sistemas ? renderEnvioOrdenMantenimiento(s) : ''}

    ${renderInsumosServicio(s)}

    <div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
      <div style="font-weight:600;font-size:14px;margin-bottom:8px;">💲 Costos</div>
      ${esMantModal ? `<div class="hint-text" style="margin-bottom:10px;">Si durante el mantenimiento se detecta un equipo dañado que requiere cambio inmediato, cargalo acá. Va a aparecer en la orden de mantenimiento que se le manda al cliente y se avisa al grupo de Telegram.</div>` : `<label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);">
        <input type="checkbox" ${s.sin_costo ? 'checked' : ''} ${costos.length ? 'disabled' : ''} onchange="toggleSinCostoServicio('${s.id}', this.checked)"> Sin costo (visita de diagnóstico / relevamiento — no se va a facturar)
      </label>`}
      ${sinCostoEf ? `<div class="hint-text">Marcado como sin costo. Para cargar costos, destildá esta opción.</div>` : `
      <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);">
        <input type="checkbox" id="costo-aplica-iva-chk" ${s.aplica_iva !== false ? 'checked' : ''} onchange="toggleAplicaIvaServicio('${s.id}', this.checked)"> Aplicar IVA (22%)
      </label>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
        ${costos.length ? costos.map(c => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:6px 10px;">
            <div style="font-size:13px;">${escapeHtml(c.descripcion)} x${c.cantidad} — <strong>${c.moneda} ${Math.round(Number(c.cantidad) * Number(c.precio_unitario))}</strong>${s.aplica_iva !== false ? ' <span style="color:var(--ink-soft);">+ IVA</span>' : ''}</div>
            <button type="button" class="btn btn-ghost" style="padding:4px 10px;font-size:12px;" onclick="borrarCostoServicioTecnico('${c.id}', '${s.id}')">Quitar</button>
          </div>`).join('') : `<div class="hint-text">Sin costos cargados todavía.</div>`}
      </div>
      ${costos.length ? `<div style="margin-bottom:10px;">${renderTotalesPorMoneda(costos, s.aplica_iva !== false)}</div>` : ''}
      ${costos.length ? `<div style="margin-bottom:10px;font-size:13px;">
        ${s.pagado
          ? `🟢 <strong>Pagado</strong>${s.pagado_medio ? ' · ' + escapeHtml(s.pagado_medio) : ''}${s.pagado_fecha ? ' · ' + fmtDateTime(s.pagado_fecha) : ''}${s.pagado_nota ? ` <span style="color:var(--ink-soft);">(${escapeHtml(s.pagado_nota)})</span>` : ''} <button type="button" class="btn btn-ghost" style="padding:2px 8px;font-size:11.5px;" onclick="revertirPagoServicio('${s.id}')">Revertir</button>`
          : `🟠 <strong>Pendiente de pago</strong>`}
      </div>` : ''}
      <div class="field-row" style="align-items:flex-end;flex-wrap:wrap;">
        <div class="field" style="flex:1.4;min-width:180px;"><label>Del catálogo</label><select id="costo-catalogo-select" onchange="autocompletarCostoDesdeCatalogo('costo')"><option value="">— Costo puntual (libre) —</option>${catalogoOptions}</select></div>
        <div class="field" style="flex:0.7;min-width:90px;"><label>Cant.</label><input type="number" id="costo-cantidad" value="1" min="0.01" step="0.01" oninput="actualizarVistaPreviaIvaIncluido()"></div>
      </div>
      <div class="field-row" style="flex-wrap:wrap;">
        <div class="field" style="flex:1.6;min-width:160px;"><label style="display:block;min-height:28px;">Descripción</label><input type="text" id="costo-descripcion" placeholder="Ej: Mano de obra"></div>
        <div class="field" style="flex:1;min-width:120px;"><label id="costo-precio-label" style="display:block;min-height:28px;">Precio (sin IVA)</label><input type="number" id="costo-precio" min="0" step="0.01" oninput="actualizarVistaPreviaIvaIncluido()"></div>
        <div class="field" style="flex:0.6;min-width:100px;"><label style="display:block;min-height:28px;">Moneda</label><select id="costo-moneda" onchange="actualizarVistaPreviaIvaIncluido()"><option value="UYU">$ UYU</option><option value="USD">US$</option></select></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="costo-incluye-iva" onchange="toggleIvaIncluidoCosto()"> Este precio ya incluye IVA</label>
      <div id="costo-iva-preview" class="hint-text" style="display:none;margin-bottom:10px;"></div>
      <button type="button" class="btn btn-ghost" onclick="agregarCostoServicioTecnico('${s.id}')">+ Agregar costo</button>`}
    </div>

    ${esMantModal ? '' : `<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
      <div style="font-weight:600;font-size:14px;margin-bottom:8px;">📎 Presupuesto adjunto</div>
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
        ${adjuntos.length ? adjuntos.map(a => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:6px 10px;">
            <a href="/api/servicios-tecnicos/${s.id}/presupuesto/${a.id}/descargar" target="_blank" rel="noopener" style="font-size:13px;">${attachIcon(tipoAdjunto(a.mime || ''))} ${escapeHtml(a.nombre)}</a>
            <button type="button" class="btn btn-ghost" style="padding:4px 10px;font-size:12px;" onclick="borrarPresupuestoAdjunto('${s.id}', '${a.id}')">Quitar</button>
          </div>`).join('') : `<div class="hint-text">Sin archivos de presupuesto todavía.</div>`}
      </div>
      <input type="file" multiple accept="image/*,application/pdf" onchange="addPendingPresupuestos(this)">
      <div id="pending-presupuestos">${renderPendingPresupuestosChips()}</div>
      ${(state.pendingPresupuestos || []).length ? `<button type="button" class="btn btn-ghost" style="margin-top:8px;" onclick="subirPresupuestosServicioTecnico('${s.id}')">Subir archivo(s)</button>` : ''}
      <div style="margin-top:10px;">${estadoPresupuesto}</div>
    </div>`}

    ${!puedeMarcar ? `<div class="hint-text" style="margin-bottom:10px;">${s.firma_sin_firma
      ? `✍️ Sin firma del cliente — ${escapeHtml(s.firma_motivo_sin_firma || 'no había nadie presente.')}`
      : s.firma_path
        ? `✍️ Firmado por ${escapeHtml(`${s.firma_nombre || ''} ${s.firma_apellido || ''}`.trim())} (C.I. ${escapeHtml(s.firma_cedula || '—')})${s.firma_fecha ? ' · ' + fmtDateTime(s.firma_fecha) : ''}`
        : ''}</div>` : ''}
    ${renderEtapaServicioTecnico(s, costos.length > 0)}
    <div style="border-top:1px solid var(--line);padding-top:10px;margin-bottom:10px;">
      ${reprogramaciones === null
        ? `<button type="button" class="btn btn-ghost" style="padding:4px 10px;font-size:12px;" onclick="verReprogramacionesServicio('${s.id}')">🔁 Ver historial de reprogramaciones</button>`
        : reprogramaciones.length
          ? `<div style="font-size:12.5px;color:var(--ink-soft);"><div style="font-weight:600;margin-bottom:4px;">🔁 Reprogramado ${reprogramaciones.length} vez${reprogramaciones.length === 1 ? '' : 'es'}:</div>
              ${reprogramaciones.map(r => `<div style="margin-bottom:2px;">${fmtDateTime(r.fecha_hora_anterior)} → ${fmtDateTime(r.fecha_hora_nueva)}${r.motivo ? ' — ' + escapeHtml(r.motivo) : ''}${r.reprogramado_por ? ' (' + escapeHtml(r.reprogramado_por) + ')' : ''}</div>`).join('')}</div>`
          : `<div class="hint-text">Este turno nunca se reprogramó.</div>`}
    </div>
    <div class="modal-actions modal-actions-fija" style="flex-wrap:wrap;">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button>
      ${s.ticket_id ? `<button type="button" class="btn btn-ghost" onclick="closeModal(); openTicket('${s.ticket_id}')">Ver ticket</button>` : ''}
      <button type="button" class="btn btn-ghost" onclick="state.editandoServicioTecnicoId='${s.id}'; render();">✏️ Editar</button>
      ${puedeMarcar ? `<button type="button" class="btn btn-ghost" onclick="abrirReprogramarServicio('${s.id}')">🔁 Reprogramar</button>` : ''}
      ${costos.length ? `<button type="button" class="btn btn-ghost" onclick="generarComprobanteServicioTecnico('${s.id}')">🧾 Generar comprobante</button>` : ''}
      <button type="button" class="btn btn-danger" onclick="eliminarServicioTecnico('${s.id}')">🗑️ Eliminar</button>
    </div>
  </div></div>`;
}
async function iniciarServicioTecnico(id) {
  try {
    const actualizado = await api('POST', `/api/servicios-tecnicos/${id}/iniciar`);
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = { ...cache.serviciosTecnicos[idx], ...actualizado };
    showToast('Servicio marcado como en curso.');
    render();
  } catch (e) { showToast(e.message); }
}
async function verReprogramacionesServicio(id) {
  try {
    const filas = await api('GET', `/api/servicios-tecnicos/${id}/reprogramaciones`);
    state.servicioReprogramaciones = filas;
    state.servicioReprogramacionesId = id;
    render();
  } catch (e) { showToast(e.message); }
}
function abrirReprogramarServicio(id) {
  state.modal = 'reprogramar-servicio';
  state.reprogramarServicioId = id;
  render();
}
function renderReprogramarServicioModal() {
  const s = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(state.reprogramarServicioId));
  if (!s) return '';
  const d = new Date(new Date(s.fecha_hora).getTime() + 24 * 60 * 60000);
  const fechaDefault = d.toISOString().slice(0, 10);
  const horaDefault = d.toTimeString().slice(0, 5);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>🔁 Reprogramar servicio técnico</h2>
    <p class="sub">${escapeHtml(s.titulo)} — fecha actual: ${s.todo_el_dia ? new Date(s.fecha_hora).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' }) : new Date(s.fecha_hora).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo' })}</p>
    <div class="field-row">
      <div class="field"><label>Nueva fecha</label><input type="date" id="reprogramar-fecha" value="${fechaDefault}"></div>
      <div class="field"><label>Nueva hora</label><input type="time" id="reprogramar-hora" value="${s.todo_el_dia ? '00:00' : horaDefault}"></div>
    </div>
    <div class="field"><label>Motivo (opcional)</label><input type="text" id="reprogramar-motivo" placeholder="Ej: el cliente pidió moverlo"></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="confirmarReprogramarServicio()">Reprogramar</button>
    </div>
  </div></div>`;
}
async function confirmarReprogramarServicio() {
  const s = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(state.reprogramarServicioId));
  if (!s) return;
  const fecha = document.getElementById('reprogramar-fecha').value;
  const hora = document.getElementById('reprogramar-hora').value;
  const motivo = document.getElementById('reprogramar-motivo').value;
  if (!fecha || !hora) { showToast('Elegí la nueva fecha y hora.'); return; }
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${s.id}`, {
      clienteId: s.cliente_id, titulo: s.titulo, fecha, hora, duracion: s.duracion_minutos, todoElDia: s.todo_el_dia, motivoReprogramacion: motivo, tecnicoAsignadoId: s.tecnico_asignado_id
    });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(s.id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    state.servicioReprogramaciones = null;
    showToast('Servicio técnico reprogramado.');
    state.modal = 'detalle-servicio-tecnico';
    render();
  } catch (e) { showToast(e.message); }
}
// Marcar un service como pagado: siempre por el total (visita + equipos), no se manejan pagos
// parciales. Medio y nota son opcionales.
function abrirMarcarPagoServicio(id) {
  state.modal = 'marcar-pago-servicio';
  state.marcarPagoServicioId = id;
  render();
}
function renderMarcarPagoServicioModal() {
  const s = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(state.marcarPagoServicioId));
  if (!s) return '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>💰 Marcar servicio como pagado</h2>
    <p class="sub">${escapeHtml(s.titulo)} — ${escapeHtml(nombreClientePorId(s.cliente_id))}</p>
    <div class="field"><label>Medio de pago (opcional)</label>
      <select id="pago-medio">
        <option value="">Sin especificar</option>
        <option value="Efectivo">Efectivo</option>
        <option value="Transferencia">Transferencia</option>
        <option value="Otro">Otro</option>
      </select>
    </div>
    <div class="field"><label>Nota (opcional)</label><textarea id="pago-nota" rows="2" placeholder="Ej: pagó junto con la cuota de mantenimiento"></textarea></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="state.modal='detalle-servicio-tecnico'; render();">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="confirmarMarcarPagoServicio()">Confirmar pago</button>
    </div>
  </div></div>`;
}
async function confirmarMarcarPagoServicio() {
  const s = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(state.marcarPagoServicioId));
  if (!s) return;
  const medioPago = document.getElementById('pago-medio').value;
  const nota = document.getElementById('pago-nota').value;
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${s.id}/pagado`, { medioPago, nota });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(s.id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    showToast('Pago registrado.');
    state.modal = 'detalle-servicio-tecnico';
    render();
  } catch (e) { showToast(e.message); }
}
async function revertirPagoServicio(id) {
  if (!confirm('¿Revertir la marca de pagado de este servicio?')) return;
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${id}/revertir-pago`);
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    showToast('Pago revertido.');
    render();
  } catch (e) { showToast(e.message); }
}
// Costos con "el precio ya incluye IVA": el sistema guarda siempre el precio neto (sin IVA) y calcula
// el IVA encima. Si el importe que se tipea ya trae IVA, se divide por 1 + IVA_RATE.
// OJO: nada de render() acá — reconstruiría el formulario y se perderían los campos tipeados.
function calcularIvaIncluido(cantidad, precioConIva) {
  const cant = Number(cantidad) || 1;
  const esperado = Math.round(cant * Number(precioConIva));
  // Se busca el subtotal entero que, con el IVA redondeado encima, dé exactamente el importe tipeado
  // (si no existe ninguno, queda el más cercano y la vista previa avisa de la diferencia).
  const base = Math.round(esperado / (1 + IVA_RATE));
  let sub = base;
  for (const d of [0, -1, 1, -2, 2]) { if (base + d + Math.round((base + d) * IVA_RATE) === esperado) { sub = base + d; break; } }
  const iva = Math.round(sub * IVA_RATE);
  return { netoUnit: sub / cant, sub, iva, total: sub + iva, esperado };
}
function toggleIvaIncluidoCosto() {
  const chk = document.getElementById('costo-incluye-iva');
  const lbl = document.getElementById('costo-precio-label');
  if (lbl) lbl.textContent = chk && chk.checked ? 'Precio (con IVA)' : 'Precio (sin IVA)';
  // Al decir que el precio incluye IVA, "Aplicar IVA" se tilda solo (sólo visual: se guarda al agregar el costo).
  const aplica = document.getElementById('costo-aplica-iva-chk');
  if (chk && chk.checked && aplica) aplica.checked = true;
  actualizarVistaPreviaIvaIncluido();
}
function actualizarVistaPreviaIvaIncluido() {
  const chk = document.getElementById('costo-incluye-iva');
  const box = document.getElementById('costo-iva-preview');
  if (!chk || !box) return;
  const precio = document.getElementById('costo-precio').value;
  if (!chk.checked || precio === '' || isNaN(Number(precio))) { box.style.display = 'none'; box.innerHTML = ''; return; }
  const moneda = document.getElementById('costo-moneda').value;
  const r = calcularIvaIncluido(document.getElementById('costo-cantidad').value, precio);
  box.style.display = 'block';
  box.innerHTML = `Se va a guardar como: Subtotal <strong>${moneda} ${r.sub}</strong> + IVA 22% <strong>${moneda} ${r.iva}</strong> = Total <strong>${moneda} ${r.total}</strong>${r.total !== r.esperado ? ` <span style="opacity:.8;">(difiere ${moneda} ${Math.abs(r.total - r.esperado)} de lo tipeado por redondeo)</span>` : ''}`;
}
async function agregarCostoServicioTecnico(servicioId) {
  const catalogoItemId = document.getElementById('costo-catalogo-select').value || null;
  const cantidad = document.getElementById('costo-cantidad').value;
  const descripcion = document.getElementById('costo-descripcion').value;
  let precioUnitario = document.getElementById('costo-precio').value;
  const moneda = document.getElementById('costo-moneda').value;
  const incluyeIva = !!(document.getElementById('costo-incluye-iva') || {}).checked;
  if (!catalogoItemId && (!descripcion || !descripcion.trim())) { showToast('Escribí una descripción, o elegí un costo del catálogo.'); return; }
  if (!catalogoItemId && (precioUnitario === '' || isNaN(Number(precioUnitario)))) { showToast('Escribí un precio.'); return; }
  try {
    if (incluyeIva && precioUnitario !== '' && !isNaN(Number(precioUnitario))) {
      // El IVA tiene que estar activado para que el total salga discriminado.
      const srv = (cache.serviciosTecnicos || []).find(x => String(x.id) === String(servicioId));
      if (srv && srv.aplica_iva === false) {
        const act = await api('POST', `/api/servicios-tecnicos/${servicioId}/aplica-iva`, { aplicaIva: true });
        const i = cache.serviciosTecnicos.findIndex(x => String(x.id) === String(servicioId));
        if (i >= 0) cache.serviciosTecnicos[i] = act;
      }
      precioUnitario = String(Number(calcularIvaIncluido(cantidad, precioUnitario).netoUnit.toFixed(6)));
    }
    await api('POST', `/api/servicios-tecnicos/${servicioId}/costos`, { catalogoItemId, descripcion, cantidad, precioUnitario: precioUnitario || null, moneda });
    await recargarServicioTecnico(servicioId);
    showToast('Costo agregado.');
  } catch (e) { showToast(e.message); }
}
async function borrarCostoServicioTecnico(costoId, servicioId) {
  try {
    await api('DELETE', `/api/costos-servicio/${costoId}`);
    await recargarServicioTecnico(servicioId);
  } catch (e) { showToast(e.message); }
}
async function recargarServicioTecnico(servicioId) {
  const filas = await api('GET', '/api/servicios-tecnicos');
  cache.serviciosTecnicos = filas;
  render();
  refrescarVistaServicioTecnico();
}
function renderPendingPresupuestosChips() {
  if (!(state.pendingPresupuestos || []).length) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">${state.pendingPresupuestos.map(a => `
    <span class="tag tag-cat" style="gap:6px;padding:6px 10px;">${attachIcon(a.tipo)} ${escapeHtml(a.nombre)} <span style="opacity:.7;">(${fmtSize(a.size)})</span>
    <button type="button" onclick="removePendingPresupuesto('${a.id}')" style="border:none;background:none;cursor:pointer;color:var(--stamp-red);font-weight:700;padding:0 0 0 4px;">&times;</button></span>`).join('')}</div>`;
}
function refreshPendingPresupuestosChips() { const el = document.getElementById('pending-presupuestos'); if (el) el.innerHTML = renderPendingPresupuestosChips(); }
function addPendingPresupuestos(input) {
  state.pendingPresupuestos = state.pendingPresupuestos || [];
  Array.from(input.files || []).forEach(file => {
    if (file.size > ATTACH_MAX_BYTES) { showToast(`"${file.name}" pesa demasiado (máx. 20 MB).`); return; }
    const reader = new FileReader();
    reader.onload = () => { state.pendingPresupuestos.push({ id: uid(), nombre: file.name, tipo: tipoAdjunto(file.type || ''), size: file.size, dataUrl: reader.result }); refreshPendingPresupuestosChips(); };
    reader.readAsDataURL(file);
  });
  input.value = '';
}
function removePendingPresupuesto(id) { state.pendingPresupuestos = (state.pendingPresupuestos || []).filter(a => a.id !== id); refreshPendingPresupuestosChips(); }
async function subirPresupuestosServicioTecnico(servicioId) {
  try {
    await api('POST', `/api/servicios-tecnicos/${servicioId}/presupuesto`, { adjuntos: state.pendingPresupuestos });
    state.pendingPresupuestos = [];
    await recargarServicioTecnico(servicioId);
    showToast('Presupuesto adjuntado.');
  } catch (e) { showToast(e.message); }
}
async function borrarPresupuestoAdjunto(servicioId, adjId) {
  try {
    await api('DELETE', `/api/servicios-tecnicos/${servicioId}/presupuesto/${adjId}`);
    await recargarServicioTecnico(servicioId);
  } catch (e) { showToast(e.message); }
}
async function enviarPresupuestoServicioTecnico(servicioId) {
  try {
    const respuesta = await api('POST', `/api/servicios-tecnicos/${servicioId}/enviar-presupuesto`);
    // Servicio sin ticket: el servidor manda el correo directo y no devuelve ningún ticket.
    if (!respuesta || !respuesta.sinTicket) {
      const mapeado = mapTicket(respuesta);
      const idx = cache.tickets.findIndex(x => x.id === mapeado.id);
      if (idx >= 0) cache.tickets[idx] = mapeado; else cache.tickets.push(mapeado);
    }
    await recargarServicioTecnico(servicioId);
    showToast('Presupuesto enviado al cliente.');
  } catch (e) { showToast(e.message); }
}
// Carga jsPDF desde CDN una sola vez (lazy, recién cuando hace falta generar un comprobante) y
// reusa la misma promesa si se pide más de una vez.
let _jsPdfLoadPromise = null;
function cargarJsPdf() {
  if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve();
  if (_jsPdfLoadPromise) return _jsPdfLoadPromise;
  _jsPdfLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
    script.onload = () => resolve();
    script.onerror = () => { _jsPdfLoadPromise = null; reject(new Error('No se pudo cargar el generador de PDF.')); };
    document.head.appendChild(script);
  });
  return _jsPdfLoadPromise;
}
// El comprobante de servicio técnico es un recibo interno de Borcam (NO una factura electrónica de
// DGI): se genera a pedido con un botón, tiene numeración correlativa propia (serie A, ej. A-00001)
// que el backend asigna y guarda para no repetirla, y reproduce el membrete real de Borcam.
async function generarComprobanteServicioTecnico(servicioId) {
  try {
    const { comprobante, servicio, cliente } = await api('POST', `/api/servicios-tecnicos/${servicioId}/comprobante`);
    await cargarJsPdf();
    let firmaDataUrl = null;
    if (servicio.firma_path) {
      try {
        const resp = await fetch(`/api/servicios-tecnicos/${servicioId}/firma`, { credentials: 'include' });
        if (resp.ok) firmaDataUrl = await blobToDataUrl(await resp.blob());
      } catch (e) { console.error('No se pudo cargar la firma para el comprobante:', e.message); }
    }
    construirPdfComprobante(comprobante, servicio, cliente, firmaDataUrl);
    await recargarServicioTecnico(servicioId);
  } catch (e) { showToast(e.message); }
}
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
function construirPdfComprobante(comprobante, servicio, cliente, firmaDataUrl) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const marginX = 15;
  let y = 18;

  // Membrete: logo + datos de contacto de Borcam, igual a la papelería real.
  doc.addImage(BORCAM_LOGO_DATAURI, 'PNG', marginX, y, 38, 31.6);

  // Número de comprobante y fecha, arriba a la derecha (como en una factura).
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text('Comprobante de Servicio Técnico', pageWidth - marginX, y + 4, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(11);
  doc.text(`N.° ${comprobante.numero}`, pageWidth - marginX, y + 11, { align: 'right' });
  doc.text(`Fecha: ${new Date(comprobante.creado).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}`, pageWidth - marginX, y + 17, { align: 'right' });

  y += 40;
  doc.setDrawColor(200);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 8;

  // Aviso de que no es una factura fiscal de DGI, bien visible debajo del membrete.
  doc.setFontSize(8.5);
  doc.setTextColor(140);
  doc.text('Este documento es un comprobante interno de Borcam y no tiene valor de Comprobante Fiscal Electrónico (CFE) ante DGI.', marginX, y);
  doc.setTextColor(0);
  y += 9;

  // Datos del cliente / edificio.
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('Cliente / edificio', marginX, y);
  y += 5.5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(cliente ? (cliente.nombre || '—') : '—', marginX, y);
  y += 5;
  if (cliente && cliente.direccion) { doc.text(cliente.direccion, marginX, y); y += 5; }
  if (cliente && cliente.contacto_nombre) { doc.text(`Contacto: ${cliente.contacto_nombre}`, marginX, y); y += 5; }
  y += 3;

  // Descripción del servicio realizado.
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('Servicio', marginX, y);
  y += 5.5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  const tituloLineas = doc.splitTextToSize(servicio.titulo || '—', pageWidth - marginX * 2);
  doc.text(tituloLineas, marginX, y);
  y += tituloLineas.length * 5 + 2;
  doc.text(`Fecha de la visita: ${new Date(servicio.fecha_hora).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}`, marginX, y);
  y += 9;

  // Trabajo realizado: detalle cargado por el técnico al cerrar el service (qué se hizo en la visita).
  if (servicio.detalle_realizado) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.text('Trabajo realizado', marginX, y);
    y += 5.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    const detalleLineas = doc.splitTextToSize(servicio.detalle_realizado, pageWidth - marginX * 2);
    doc.text(detalleLineas, marginX, y);
    y += detalleLineas.length * 5 + 4;
  }

  // Tabla de costos.
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('Detalle', marginX, y);
  y += 6;
  const colDesc = marginX, colCant = pageWidth - marginX - 62, colPrecio = pageWidth - marginX - 42, colImporte = pageWidth - marginX;
  doc.setFontSize(9);
  doc.text('Descripción', colDesc, y);
  doc.text('Cant.', colCant, y, { align: 'right' });
  doc.text('P. unitario', colPrecio, y, { align: 'right' });
  doc.text('Importe', colImporte, y, { align: 'right' });
  y += 2;
  doc.setDrawColor(210);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 5;
  doc.setFont('helvetica', 'normal');
  const aplicaIva = servicio.aplica_iva !== false;
  (servicio.costos || []).forEach(c => {
    const importe = Math.round(Number(c.cantidad) * Number(c.precio_unitario));
    const descLineas = doc.splitTextToSize(c.descripcion, colCant - colDesc - 4);
    doc.text(descLineas, colDesc, y);
    doc.text(String(c.cantidad), colCant, y, { align: 'right' });
    doc.text(`${c.moneda} ${Math.round(Number(c.precio_unitario))}`, colPrecio, y, { align: 'right' });
    doc.text(`${c.moneda} ${importe}`, colImporte, y, { align: 'right' });
    y += Math.max(descLineas.length, 1) * 5 + 1;
  });
  y += 3;
  doc.setDrawColor(210);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 8;

  // Totales por moneda, con el IVA (22%) discriminado — salvo que el service tenga el IVA
  // desactivado (cliente que solo pide el comprobante interno, sin factura oficial).
  const totales = totalesPorMoneda(servicio.costos || []);
  doc.setFontSize(10);
  Object.entries(totales).forEach(([moneda, subtotalRaw]) => {
    const subtotal = Math.round(subtotalRaw);
    doc.setFont('helvetica', 'normal');
    if (!aplicaIva) {
      doc.setFont('helvetica', 'bold');
      doc.text(`Total (${moneda}, sin IVA)`, colPrecio, y, { align: 'right' });
      doc.text(`${moneda} ${subtotal}`, colImporte, y, { align: 'right' });
      y += 8;
      return;
    }
    const iva = Math.round(subtotal * IVA_RATE);
    const total = subtotal + iva;
    doc.text(`Subtotal (${moneda})`, colPrecio, y, { align: 'right' });
    doc.text(`${moneda} ${subtotal}`, colImporte, y, { align: 'right' });
    y += 5.5;
    doc.text(`IVA 22% (${moneda})`, colPrecio, y, { align: 'right' });
    doc.text(`${moneda} ${iva}`, colImporte, y, { align: 'right' });
    y += 5.5;
    doc.setFont('helvetica', 'bold');
    doc.text(`Total (${moneda})`, colPrecio, y, { align: 'right' });
    doc.text(`${moneda} ${total}`, colImporte, y, { align: 'right' });
    y += 8;
  });

  // Conformidad del cliente: firma dibujada + aclaración, o la constancia del motivo si no había
  // nadie presente para firmar al cerrar el service.
  y += 6;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(0);
  doc.text('Conformidad del cliente', marginX, y);
  y += 6;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  if (firmaDataUrl) {
    doc.addImage(firmaDataUrl, 'PNG', marginX, y, 65, 26);
    doc.setDrawColor(180);
    doc.line(marginX, y + 28, marginX + 65, y + 28);
    doc.setFontSize(8);
    const nombreCompleto = `${servicio.firma_nombre || ''} ${servicio.firma_apellido || ''}`.trim();
    doc.text(`Aclaración: ${nombreCompleto || '—'}`, marginX, y + 33);
    doc.text(`C.I.: ${servicio.firma_cedula || '—'}`, marginX, y + 38);
    if (servicio.firma_fecha) doc.text(`Fecha: ${new Date(servicio.firma_fecha).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}`, marginX, y + 43);
    y += 48;
  } else if (servicio.firma_sin_firma) {
    doc.setTextColor(120);
    const motivoLineas = doc.splitTextToSize(`Sin firma del cliente — ${servicio.firma_motivo_sin_firma || 'no había nadie presente al finalizar el service.'}`, pageWidth - marginX * 2);
    doc.text(motivoLineas, marginX, y);
    doc.setTextColor(0);
    y += motivoLineas.length * 5 + 4;
  }

  const pageHeight = doc.internal.pageSize.getHeight();
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(140);
  doc.text('BORCAM EQUIPAMIENTOS S.R.L — Av 8 de Octubre 2956, Montevideo — Tel.: 598+ 24878281 — administracion@borcam.com.uy', pageWidth / 2, pageHeight - 12, { align: 'center' });

  doc.save(`Comprobante ${comprobante.numero} - ${(servicio.titulo || 'servicio').replace(/[\\/:*?"<>|]/g, '')}.pdf`);
}
function renderEditarServicioTecnicoModal(s) {
  const d = new Date(s.fecha_hora);
  const fechaDefault = d.toISOString().slice(0, 10);
  const horaDefault = d.toTimeString().slice(0, 5);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>✏️ Editar servicio técnico</h2>
    <div class="field"><label>Cliente / edificio</label>
      <select id="servicio-edit-cliente">${cache.clientes.map(c => `<option value="${c.id}" ${c.id === s.cliente_id ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('')}</select>
    </div>
    <div class="field"><label>Título del evento</label><input type="text" id="servicio-edit-titulo" value="${escapeHtml(s.titulo)}"></div>
    <div class="field"><label>Descripción (opcional)</label><textarea id="servicio-edit-descripcion" rows="3" placeholder="Breve descripción del problema o del trabajo a realizar">${s.descripcion ? escapeHtml(s.descripcion) : ''}</textarea></div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="servicio-edit-ics-todo-el-dia" ${s.todo_el_dia ? 'checked' : ''} onchange="toggleTodoElDiaIcs('servicio-edit')"> Todo el día</label>
    <div class="field-row">
      <div class="field"><label>Fecha</label><input type="date" id="servicio-edit-fecha" value="${fechaDefault}"></div>
      <div class="field" id="servicio-edit-ics-hora-wrap" style="${s.todo_el_dia ? 'display:none;' : ''}"><label>Hora</label><input type="time" id="servicio-edit-hora" value="${horaDefault}"></div>
    </div>
    <div class="field" id="servicio-edit-ics-duracion-wrap" style="${s.todo_el_dia ? 'display:none;' : ''}"><label>Duración (minutos)</label><input type="number" id="servicio-edit-duracion" min="15" step="15" value="${s.duracion_minutos || 60}"></div>
    <div class="field"><label>Técnico asignado</label><select id="servicio-edit-tecnico">${opcionesTecnicos(s.tecnico_asignado_id)}</select><div class="hint-text">Si el técnico asignado no puede ir, elegí otro acá y guardá los cambios.</div></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="state.editandoServicioTecnicoId=null; render();">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="guardarEdicionServicioTecnico('${s.id}')">Guardar cambios</button>
    </div>
  </div></div>`;
}
async function guardarEdicionServicioTecnico(id) {
  const clienteId = document.getElementById('servicio-edit-cliente').value;
  const titulo = document.getElementById('servicio-edit-titulo').value;
  const descripcion = document.getElementById('servicio-edit-descripcion').value;
  const fecha = document.getElementById('servicio-edit-fecha').value;
  const hora = document.getElementById('servicio-edit-hora').value;
  const duracion = document.getElementById('servicio-edit-duracion').value;
  const todoElDia = document.getElementById('servicio-edit-ics-todo-el-dia').checked;
  const tecnicoAsignadoId = document.getElementById('servicio-edit-tecnico').value || null;
  if (!clienteId) { showToast('Elegí un cliente/edificio.'); return; }
  if (!fecha) { showToast('Elegí una fecha.'); return; }
  if (!todoElDia && !hora) { showToast('Elegí una hora, o tildá "Todo el día".'); return; }
  try {
    const actualizado = await api('PUT', `/api/servicios-tecnicos/${id}`, { clienteId, titulo, descripcion, fecha, hora, duracion, todoElDia, tecnicoAsignadoId });
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    state.editandoServicioTecnicoId = null;
    showToast('Servicio técnico actualizado.');
    render();
  } catch (e) { showToast(e.message); }
}
async function eliminarServicioTecnico(id) {
  if (!confirm('¿Eliminar este servicio técnico? Se borran también sus costos y presupuesto adjunto. Esta acción no se puede deshacer.')) return;
  try {
    await api('DELETE', `/api/servicios-tecnicos/${id}`);
    cache.serviciosTecnicos = (cache.serviciosTecnicos || []).filter(x => String(x.id) !== String(id));
    closeModal();
    showToast('Servicio técnico eliminado.');
    render();
    refrescarVistaServicioTecnico();
  } catch (e) { showToast(e.message); }
}
/* ---- Catálogo de costos precargados (mano de obra, viáticos, etc.) ---- */
function renderCatalogoCostosTab() {
  const items = cache.catalogoCostos || [];
  return `<div class="page-head" style="margin-top:6px;"><div><h1 style="font-size:18px;">${items.length} costo${items.length === 1 ? '' : 's'} en el catálogo</h1><div class="sub">Se usan como atajo al cargar costos en una visita; siempre se puede cargar un costo puntual aparte.</div></div>
      <button type="button" class="btn btn-ghost" onclick="openCatalogoCostoModal()">+ Nuevo costo</button></div>
    <div class="user-list">${items.length ? items.map(c => `
      <div class="user-row" style="border:1px solid var(--line);">
        <div class="avatar">💲</div>
        <div style="flex:1;"><div class="u-name">${escapeHtml(c.nombre)} ${!c.activo ? '<span class="tag" style="margin-left:6px;">Inactivo</span>' : ''}</div>
        <div class="u-sub">${c.moneda} ${Math.round(Number(c.precio))} + IVA</div></div>
        <button type="button" class="btn btn-ghost" onclick="openCatalogoCostoModal('${c.id}')">Editar</button>
        <button type="button" class="btn btn-danger" onclick="borrarCatalogoCosto('${c.id}')">Eliminar</button>
      </div>`).join('') : `<div class="hint-text">Todavía no cargaste ningún costo al catálogo.</div>`}</div>`;
}
function openCatalogoCostoModal(id) {
  state.modal = 'catalogo-costo';
  state.catalogoCostoEditId = id || null;
  render();
}
function renderCatalogoCostoModal() {
  const item = state.catalogoCostoEditId ? (cache.catalogoCostos || []).find(c => String(c.id) === String(state.catalogoCostoEditId)) : null;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>${item ? '✏️ Editar costo' : '+ Nuevo costo del catálogo'}</h2>
    <div class="field"><label>Nombre</label><input type="text" id="catalogo-costo-nombre" value="${item ? escapeHtml(item.nombre) : ''}" placeholder="Ej: Mano de obra por visita"></div>
    <div class="field-row">
      <div class="field"><label>Precio (sin IVA)</label><input type="number" id="catalogo-costo-precio" min="0" step="1" value="${item ? Math.round(Number(item.precio)) : ''}"></div>
      <div class="field" style="flex:0.6;"><label>Moneda</label><select id="catalogo-costo-moneda"><option value="UYU" ${!item || item.moneda === 'UYU' ? 'selected' : ''}>$ UYU</option><option value="USD" ${item && item.moneda === 'USD' ? 'selected' : ''}>US$</option></select></div>
    </div>
    ${item ? `<label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="catalogo-costo-activo" ${item.activo ? 'checked' : ''}> Activo (visible al cargar costos)</label>` : ''}
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="button" class="btn btn-primary" onclick="guardarCatalogoCosto()">Guardar</button></div>
  </div></div>`;
}
async function guardarCatalogoCosto() {
  const nombre = document.getElementById('catalogo-costo-nombre').value;
  const precio = Math.round(Number(document.getElementById('catalogo-costo-precio').value));
  const moneda = document.getElementById('catalogo-costo-moneda').value;
  const activoEl = document.getElementById('catalogo-costo-activo');
  if (!nombre || !nombre.trim()) { showToast('Escribí un nombre.'); return; }
  if (isNaN(precio)) { showToast('Escribí un precio.'); return; }
  try {
    if (state.catalogoCostoEditId) {
      const actualizado = await api('PUT', `/api/catalogo-costos/${state.catalogoCostoEditId}`, { nombre, precio, moneda, activo: activoEl ? activoEl.checked : true });
      const idx = cache.catalogoCostos.findIndex(c => String(c.id) === String(state.catalogoCostoEditId));
      if (idx >= 0) cache.catalogoCostos[idx] = actualizado;
    } else {
      const nuevo = await api('POST', '/api/catalogo-costos', { nombre, precio, moneda });
      cache.catalogoCostos = [...(cache.catalogoCostos || []), nuevo];
    }
    showToast('Guardado.');
    closeModal();
    refrescarVistaServicioTecnico();
  } catch (e) { showToast(e.message); }
}
async function borrarCatalogoCosto(id) {
  if (!confirm('¿Eliminar este costo del catálogo?')) return;
  try {
    await api('DELETE', `/api/catalogo-costos/${id}`);
    cache.catalogoCostos = cache.catalogoCostos.filter(c => String(c.id) !== String(id));
    refrescarVistaServicioTecnico();
  } catch (e) { showToast(e.message); }
}
// Tarjeta que se ve dentro del ticket con los turnos de Servicio Técnico ya agendados desde acá,
// para no tener que ir a buscarlos a Calendario → Servicio Técnico.
function renderServiciosTecnicosDelTicket(t) {
  const turnos = t.serviciosTecnicos || [];
  if (!turnos.length) return '';
  return `<div class="card card-narrow" style="max-width:560px;margin:14px 0;">
    ${configSectionHead('🛠️', 'Servicio técnico agendado', 'Turnos cargados desde este ticket.')}
    <div style="display:flex;flex-direction:column;gap:8px;">
      ${turnos.map(s => `
        <div class="tkst-row" style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:8px 12px;">
          <div style="min-width:0;">
            <div style="font-weight:600;font-size:13.5px;">${escapeHtml(s.titulo)}</div>
            <div class="u-sub">${s.todo_el_dia ? new Date(s.fecha_hora).toLocaleDateString('es-UY', { dateStyle: 'medium', timeZone: 'America/Montevideo' }) + ' · Todo el día' : new Date(s.fecha_hora).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo' })}</div>
          </div>
          <div class="tkst-btns" style="display:flex;gap:8px;align-items:center;">
            <button type="button" class="btn btn-ghost" onclick="verDetalleServicioTecnicoDesdeTicket('${s.id}')">💲 Costos / presupuesto</button>
            ${s.estado === 'realizado' ? `<span class="tag tag-resuelto">Realizado</span>` : `<button type="button" class="btn btn-ghost" onclick="marcarServicioTecnicoRealizadoDesdeTicket('${s.id}', '${t.id}')">✅ Marcar realizado</button>`}
          </div>
        </div>`).join('')}
    </div>
  </div>`;
}
async function verDetalleServicioTecnicoDesdeTicket(servicioId) {
  try {
    // Ojo: no alcanza con mirar si cache.serviciosTecnicos está vacío — puede tener otros turnos
    // cargados de antes (de haber visitado la sección Servicio Técnico) pero no este en particular
    // (ej: se creó después, o directamente nunca se cargó desde acá). Si falta, el modal se abre
    // sin contenido y no pasa nada visible. Por eso se chequea que ESTE service esté en la lista.
    const yaLoTengo = (cache.serviciosTecnicos || []).some(s => String(s.id) === String(servicioId));
    if (!yaLoTengo || !cache.catalogoCostos) {
      const [servicios, catalogo] = await Promise.all([api('GET', '/api/servicios-tecnicos'), api('GET', '/api/catalogo-costos')]);
      cache.serviciosTecnicos = servicios;
      cache.catalogoCostos = catalogo;
    }
    abrirDetalleServicioTecnico(servicioId);
  } catch (e) { showToast(e.message); }
}
function marcarServicioTecnicoRealizadoDesdeTicket(servicioId, ticketId) {
  abrirModalFirmaServicio(servicioId, ticketId);
}
// Checklist de pasos según la categoría del ticket (plantillas configurables en Configuración → Checklists).
function renderChecklistTicket(t) {
  const pasos = (CAT.checklistsCategoria && CAT.checklistsCategoria[t.categoria]) || [];
  if (!pasos.length) return '';
  const estado = t.checklistEstado || {};
  return `<div class="card card-narrow" style="max-width:560px;margin:14px 0;">
    ${configSectionHead('✅', `Checklist — ${escapeHtml(t.categoria)}`, 'Pasos sugeridos para esta categoría. Se guardan solos al tildarlos.')}
    <div style="display:flex;flex-direction:column;gap:8px;">
      ${pasos.map(p => `
        <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;${estado[p] ? 'color:var(--ink-soft);text-decoration:line-through;' : ''}">
          <input type="checkbox" ${estado[p] ? 'checked' : ''} onchange="toggleChecklistItem('${t.id}', ${escapeHtml(JSON.stringify(p))}, this.checked)"> ${escapeHtml(p)}
        </label>`).join('')}
    </div>
  </div>`;
}
async function toggleChecklistItem(ticketId, paso, marcado) {
  try {
    await api('PATCH', `/api/tickets/${ticketId}/checklist`, { paso, marcado });
    const t = cache.tickets.find(x => x.id === ticketId);
    if (t) { t.checklistEstado = t.checklistEstado || {}; t.checklistEstado[paso] = marcado; }
    render();
  } catch (e) { showToast(e.message); }
}
// Historial: otros tickets previos del mismo correo remitente, para saber rápido si es un cliente
// recurrente o si ya tuvo un problema parecido antes.
function renderHistorialClienteTicket(t) {
  const hist = t.historialCliente || [];
  if (!hist.length) return '';
  return `<details class="card hist-det" ${state.histClienteAbierto ? 'open' : ''} ontoggle="state.histClienteAbierto=this.open">
    <summary class="hist-sum">
      <span class="hist-ico">${iconoLucide('history')}</span>
      <span class="hist-txt"><span class="hist-tit">Otros tickets de ${escapeHtml(t.remitenteEmail)}</span><span class="hist-sub">Historial de este mismo correo</span></span>
      <span class="hist-n">${hist.length}</span>
      <span class="hist-chev">${iconoLucide('chevron-down')}</span>
    </summary>
    <div class="hist-list">
      ${hist.map(h => `
        <button type="button" class="hist-row" onclick="openTicket('${h.id}')">
          <span class="hist-num">${escapeHtml(h.numero)}</span>
          <span class="hist-main"><span class="hist-asu">${escapeHtml(h.asunto)}</span><span class="hist-fecha">${fmtDateTime(h.creado)}</span></span>
          <span class="tk-estado hist-est"><i class="tk-dot tk-dot-${slug(h.estado)}"></i>${escapeHtml(h.estado)}</span>
        </button>`).join('')}
    </div>
  </details>`;
}
function marcarServicioTecnicoRealizado(id) {
  abrirModalFirmaServicio(id, null);
}
// --- Firma de conformidad al cerrar un service ---
// Cuadro que se abre al marcar un service como realizado: aclaración (nombre/apellido/cédula) y un
// recuadro para dibujar la firma con el dedo (celular) o el mouse (compu), usando Pointer Events para
// que funcione igual en ambos casos. Si no hay nadie presente para firmar, se puede igual cerrar el
// service dejando la constancia del motivo, sin firma.
let firmaCanvasCtx = null, firmaDibujando = false, firmaTieneTrazo = false;
function abrirModalFirmaServicio(servicioId, ticketId) {
  state.modal = 'firma-servicio';
  state.firmaServicioId = servicioId;
  state.firmaServicioTicketId = ticketId || null;
  state.firmaSinFirma = false;
  render();
  setTimeout(inicializarCanvasFirma, 0);
}
function renderModalFirmaServicio() {
  const sinFirma = state.firmaSinFirma;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>✍️ Conformidad del cliente</h2>
    <div class="hint-text" style="margin-bottom:10px;">Se le pide al cliente que firme para dejar constancia de que el service se realizó.</div>
    <div class="field"><label>Técnico que realizó la visita</label>
      <select id="firma-tecnico">${(cache.usuarios || []).map(u => `<option value="${escapeHtml(u.nombre + ' ' + u.apellido)}" ${currentUser() && currentUser().id === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('')}</select>
    </div>
    <div class="field"><label>Detalle de lo realizado</label><textarea id="firma-detalle-realizado" rows="4" placeholder="Ej: se reemplazó la cámara del hall por falla en el sensor, se probó grabación y se dejó funcionando."></textarea>
      <div class="hint-text">Queda guardado en el registro del service — se puede corregir después desde el detalle.</div>
    </div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:13px;color:var(--ink-soft);">
      <input type="checkbox" id="firma-sin-firma-check" ${sinFirma ? 'checked' : ''} onchange="toggleFirmaSinFirma(this.checked)"> No hay nadie presente para firmar
    </label>
    <div id="firma-con-datos" style="${sinFirma ? 'display:none;' : ''}">
      <div class="field-row">
        <div class="field"><label>Nombre</label><input type="text" id="firma-nombre"></div>
        <div class="field"><label>Apellido</label><input type="text" id="firma-apellido"></div>
      </div>
      <div class="field"><label>Cédula</label><input type="text" id="firma-cedula" placeholder="Ej: 4.123.456-7"></div>
      <div class="field"><label>Firma</label>
        <canvas id="firma-canvas" style="width:100%;height:160px;border:1px solid var(--line);border-radius:8px;background:#fff;touch-action:none;cursor:crosshair;display:block;"></canvas>
        <button type="button" class="btn btn-ghost" style="margin-top:6px;" onclick="limpiarFirmaCanvas()">Limpiar firma</button>
      </div>
    </div>
    <div id="firma-sin-datos" style="${sinFirma ? '' : 'display:none;'}">
      <div class="field"><label>Motivo (opcional)</label><textarea id="firma-motivo" rows="3" placeholder="Ej: no había nadie en el edificio al finalizar el service."></textarea></div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="confirmarMarcarServicioRealizado()">✅ Marcar como realizado</button>
    </div>
  </div></div>`;
}
function toggleFirmaSinFirma(checked) {
  state.firmaSinFirma = checked;
  render();
  if (!checked) setTimeout(inicializarCanvasFirma, 0);
}
function inicializarCanvasFirma() {
  const canvas = document.getElementById('firma-canvas');
  if (!canvas) return;
  // Ajusta la resolución interna del canvas al tamaño real en pantalla (x2, para que no se vea
  // pixelada la firma en celulares con pantalla de alta densidad).
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(rect.width, 200) * 2;
  canvas.height = Math.max(rect.height, 100) * 2;
  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);
  ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0F2A4D';
  firmaCanvasCtx = ctx; firmaTieneTrazo = false;
  let last = null;
  const posDesde = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.onpointerdown = (e) => { firmaDibujando = true; last = posDesde(e); try { canvas.setPointerCapture(e.pointerId); } catch (err) {} };
  canvas.onpointermove = (e) => {
    if (!firmaDibujando || !last) return;
    const p = posDesde(e);
    ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    last = p; firmaTieneTrazo = true;
  };
  const parar = () => { firmaDibujando = false; last = null; };
  canvas.onpointerup = parar; canvas.onpointerleave = parar; canvas.onpointercancel = parar;
}
function limpiarFirmaCanvas() {
  const canvas = document.getElementById('firma-canvas');
  if (!canvas || !firmaCanvasCtx) return;
  firmaCanvasCtx.clearRect(0, 0, canvas.width, canvas.height);
  firmaTieneTrazo = false;
}
async function confirmarMarcarServicioRealizado() {
  const servicioId = state.firmaServicioId;
  const ticketId = state.firmaServicioTicketId;
  try {
    const tecnicoNombre = (document.getElementById('firma-tecnico') || {}).value || '';
    const detalleRealizado = (document.getElementById('firma-detalle-realizado') || {}).value || '';
    let payload;
    if (state.firmaSinFirma) {
      const motivo = document.getElementById('firma-motivo').value;
      payload = { conFirma: false, motivoSinFirma: motivo, tecnicoNombre, detalleRealizado };
    } else {
      const nombre = document.getElementById('firma-nombre').value.trim();
      const apellido = document.getElementById('firma-apellido').value.trim();
      const cedula = document.getElementById('firma-cedula').value.trim();
      if (!nombre || !apellido || !cedula) { showToast('Completá nombre, apellido y cédula.'); return; }
      if (!firmaTieneTrazo) { showToast('Falta la firma — dibujala en el recuadro.'); return; }
      const canvas = document.getElementById('firma-canvas');
      payload = { conFirma: true, nombre, apellido, cedula, firmaDataUrl: canvas.toDataURL('image/png'), tecnicoNombre, detalleRealizado };
    }
    const actualizado = await api('POST', `/api/servicios-tecnicos/${servicioId}/marcar-realizado`, payload);
    const idx = (cache.serviciosTecnicos || []).findIndex(x => String(x.id) === String(servicioId));
    if (idx >= 0) cache.serviciosTecnicos[idx] = actualizado;
    showToast('Servicio técnico marcado como realizado.');
    closeModal();
    if (ticketId) await refreshTicket(ticketId);
    render();
  } catch (e) { showToast(e.message); }
}
/* ---------------- Configuración de la agenda de Domótica (tarjetas + asignación por edificio) ---------------- */
const CAL_PALETA = [['#3D7EF0', '#E3EDFE'], ['#0F8B8D', '#DDF3F3'], ['#7A4FA0', '#F1E7F7'], ['#E8622C', '#FDEBE1'], ['#B3811C', '#F5EAD4'], ['#C43D6E', '#FBE3EC']];
let calAsig = {};      // borrador: { jueves: { 1: 'Domus', ... }, ... }
let calEdif = [];      // borrador: lista de edificios
let calEditando = null;
function calInitBorrador(c) {
  calEdif = (cache.calendarioEdificios || []).slice();
  calAsig = {};
  const horarios = (c && c.diasHorarios) || {};
  DIAS_SEMANA.forEach(([key]) => {
    calAsig[key] = {};
    const a = (horarios[key] && horarios[key].asignacionOcurrencias) || {};
    [1, 2, 3, 4, 5].forEach(n => { if (a[n] && calEdif.includes(a[n])) calAsig[key][n] = a[n]; });
  });
  calEditando = null;
}
function calDiasActivos(c) {
  const form = document.getElementById('form-calendario');
  const activos = {};
  DIAS_SEMANA.forEach(([key]) => {
    if (form) { const el = form.querySelector(`input[name="activo_${key}"]`); activos[key] = !!(el && el.checked); }
    else activos[key] = !!(((c && c.diasHorarios) || {})[key] || {}).activo;
  });
  return activos;
}
function calResumenEdificio(nombre) {
  const partes = [];
  let total = 0;
  DIAS_SEMANA.forEach(([key, label]) => {
    const ns = [1, 2, 3, 4, 5].filter(n => calAsig[key] && calAsig[key][n] === nombre);
    if (!ns.length) return;
    total += ns.length;
    partes.push(ns.length === 5 ? `${label}, todas las semanas` : `${label} ${ns.map(n => n + '°').join(', ').replace(/, (\d°)$/, ' y $1')}`);
  });
  return partes.length ? `${partes.join(' · ')} · ${total} turno${total === 1 ? '' : 's'} al mes` : 'Sin semanas asignadas';
}
function renderCalAsignacionHtml(activos) {
  const diasAct = DIAS_SEMANA.filter(([key]) => activos[key]);
  const ocultos = DIAS_SEMANA.map(([key]) => [1, 2, 3, 4, 5].map(n => `<input type="hidden" name="oc_${key}_${n}" value="${escapeHtml((calAsig[key] && calAsig[key][n]) || '')}">`).join('')).join('');
  const tarjetas = calEdif.map((nombre, i) => {
    const [col, tint] = CAL_PALETA[i % CAL_PALETA.length];
    const filas = diasAct.map(([key, label]) => `
      <div class="dm-bd"><span class="dm-bd-n">${label}</span>
        ${[1, 2, 3, 4, 5].map(n => {
          const dueno = calAsig[key] && calAsig[key][n];
          if (dueno === nombre) return `<button type="button" class="dm-oc dm-oc-on" onclick="calToggleSemana('${key}', ${n}, ${i})">${n}°</button>`;
          if (dueno) return `<span class="dm-oc dm-oc-taken"><b>${n}°</b><small>${escapeHtml(dueno)}</small></span>`;
          return `<button type="button" class="dm-oc" onclick="calToggleSemana('${key}', ${n}, ${i})">${n}°</button>`;
        }).join('')}
      </div>`).join('');
    const editando = calEditando === i;
    return `<div class="dm-bcard" style="--c:${col};--ct:${tint};">
      <div class="dm-bh">
        <i class="dm-dot"></i>
        ${editando
          ? `<input id="cal-edit-input" class="dm-edit" type="text" value="${escapeHtml(nombre)}" maxlength="40" onkeydown="if(event.key==='Enter'){event.preventDefault();calGuardarNombre(${i});}else if(event.key==='Escape'){calCancelarNombre();}"><button type="button" class="btn btn-primary dm-mini" onclick="calGuardarNombre(${i})">Guardar</button><button type="button" class="btn btn-ghost dm-mini" onclick="calCancelarNombre()">Cancelar</button>`
          : `<b>${escapeHtml(nombre)}</b><span class="dm-res">${escapeHtml(calResumenEdificio(nombre))}</span>
             <button type="button" class="dm-ib" title="Renombrar" onclick="calEditarNombre(${i})">${iconoLucide('pencil')}</button>
             <button type="button" class="dm-ib dm-ib-del" title="Eliminar" onclick="calEliminarEdificio(${i})">${iconoLucide('trash-2')}</button>`}
      </div>
      ${diasAct.length ? filas : `<div class="hint-text" style="margin:6px 0 0;">Activá algún día arriba para poder asignarle semanas.</div>`}
    </div>`;
  }).join('');
  return `${ocultos}<textarea name="edificios" hidden>${escapeHtml(calEdif.join('\n'))}</textarea>
    ${tarjetas || `<div class="hint-text">Todavía no hay edificios. Agregá el primero abajo.</div>`}
    <div class="dm-add"><input id="cal-nuevo-edif" type="text" maxlength="40" placeholder="Nombre del edificio" onkeydown="if(event.key==='Enter'){event.preventDefault();calAgregarEdificio();}"><button type="button" class="btn btn-ghost" onclick="calAgregarEdificio()">${iconoLucide('plus')}Agregar edificio</button></div>`;
}
function calRefrescarAsignacion() {
  const el = document.getElementById('cal-asignacion');
  if (el) el.innerHTML = renderCalAsignacionHtml(calDiasActivos(cache.calendarioConfig));
}
function calToggleSemana(key, n, i) {
  const nombre = calEdif[i];
  if (!calAsig[key]) calAsig[key] = {};
  const dueno = calAsig[key][n];
  if (dueno && dueno !== nombre) return;
  if (dueno === nombre) delete calAsig[key][n]; else calAsig[key][n] = nombre;
  calRefrescarAsignacion();
}
function calAgregarEdificio() {
  const inp = document.getElementById('cal-nuevo-edif');
  const nombre = ((inp && inp.value) || '').replace(/\s+/g, ' ').trim();
  if (!nombre) return;
  if (calEdif.some(e => e.toLowerCase() === nombre.toLowerCase())) { showToast('Ese edificio ya está en la lista.'); return; }
  calEdif.push(nombre);
  calRefrescarAsignacion();
  const nuevo = document.getElementById('cal-nuevo-edif'); if (nuevo) nuevo.focus();
}
function calEditarNombre(i) { calEditando = i; calRefrescarAsignacion(); const e = document.getElementById('cal-edit-input'); if (e) { e.focus(); e.select(); } }
function calCancelarNombre() { calEditando = null; calRefrescarAsignacion(); }
function calGuardarNombre(i) {
  const e = document.getElementById('cal-edit-input');
  const nuevo = ((e && e.value) || '').replace(/\s+/g, ' ').trim();
  const viejo = calEdif[i];
  if (!nuevo) return;
  if (calEdif.some((x, j) => j !== i && x.toLowerCase() === nuevo.toLowerCase())) { showToast('Ya existe un edificio con ese nombre.'); return; }
  calEdif[i] = nuevo;
  Object.values(calAsig).forEach(d => Object.keys(d).forEach(n => { if (d[n] === viejo) d[n] = nuevo; }));
  calEditando = null;
  calRefrescarAsignacion();
}
function calEliminarEdificio(i) {
  const nombre = calEdif[i];
  if (!confirm(`¿Quitar "${nombre}" de la agenda? Se liberan las semanas que tenía asignadas. Los turnos ya reservados no se borran.`)) return;
  calEdif.splice(i, 1);
  Object.values(calAsig).forEach(d => Object.keys(d).forEach(n => { if (d[n] === nombre) delete d[n]; }));
  calRefrescarAsignacion();
}
function renderCalendarioConfigTab(c, filasDias) {
  calInitBorrador(c);
  const horarios = c.diasHorarios || {};
  const activos = calDiasActivos(c);
  const cab = (ico, titulo, sub, extra) => `<div class="dm-ch"><span class="dm-ci">${iconoLucide(ico)}</span><div style="flex:1;min-width:0;"><b>${titulo}</b><small>${sub}</small></div>${extra || ''}</div>`;
  const filasDiasHtml = DIAS_SEMANA.map(([key, label]) => {
    const h = horarios[key] || {};
    return `<div class="dm-day"><label class="dm-sw"><input type="checkbox" name="activo_${key}" ${h.activo ? 'checked' : ''} onchange="calRefrescarAsignacion()"><span></span></label><span class="dm-dn">${label}</span>
      <input type="time" name="inicio_${key}" value="${h.inicio || '09:00'}"><span class="dm-a">a</span><input type="time" name="fin_${key}" value="${h.fin || '18:00'}"></div>`;
  }).join('');
  return `<form id="form-calendario" class="dm-cfg" onsubmit="return submitCalendarioConfig(event)">
    <div class="dm-card">
      ${cab('link', 'Enlace para compartir con clientes', 'Desde acá reservan su turno de domótica.', `<label class="dm-sw-lbl"><span>Agenda activa</span><span class="dm-sw"><input type="checkbox" name="agendaActiva" ${c.activo ? 'checked' : ''}><span></span></span></label>`)}
      <div class="dm-link">${iconoLucide('globe')}<span>${window.location.origin}/agendar</span><button type="button" class="btn btn-ghost dm-mini" onclick="copiarEnlaceAgenda()">${iconoLucide('copy')}Copiar</button></div>
      <div class="hint-text" style="margin-top:8px;">Si la agenda está apagada, el enlace no deja reservar.</div>
    </div>
    <div class="dm-card">
      ${cab('timer', 'Duración y anticipación', 'Cuánto dura cada turno y con cuánto tiempo se puede reservar.')}
      <div class="dm-f3">
        <div><label>Duración del turno</label><div class="dm-inp"><input type="number" name="duracionMinutos" value="${c.duracionMinutos || 60}" min="15" step="15"><em>min</em></div></div>
        <div><label>Anticipación mínima</label><div class="dm-inp"><input type="number" name="minNoticeDays" value="${c.minNoticeDays ?? 1}" min="0"><em>días</em></div></div>
        <div><label>Días a mostrar</label><div class="dm-inp"><input type="number" name="diasVisibles" value="${c.diasVisibles || 21}" min="1"><em>días</em></div></div>
      </div>
      <div class="hint-text" style="margin-top:8px;">Con 1 día de anticipación, un cliente no puede agendar para hoy, recién desde mañana.</div>
    </div>
    <div class="dm-card">
      ${cab('clock', 'Días y horarios disponibles', 'Qué días se puede reservar y en qué horario (un bloque por día).')}
      ${filasDiasHtml}
    </div>
    <div class="dm-card">
      ${cab('building-2', 'Asignación de edificios', 'Cada edificio elige las semanas del mes que le tocan. Lo que ya es de otro aparece bloqueado.')}
      <div class="hint-text" style="margin-bottom:12px;">Las semanas que no asignes a nadie quedan abiertas para cualquier edificio. Si un edificio toma una fecha puntual, esa fecha queda bloqueada para los demás.</div>
      <div id="cal-asignacion">${renderCalAsignacionHtml(activos)}</div>
      <button type="button" class="btn btn-ghost btn-block" style="margin-top:14px;" onclick="generarVistaPreviaCalendario()">${iconoLucide('calendar-days')}Ver a qué edificio le toca cada fecha real (próximos meses)</button>
      <div id="vista-previa-calendario" style="margin-top:12px;"></div>
    </div>
    <div class="dm-card">
      ${cab('calendar', 'Google Calendar', 'Los turnos se copian a tu calendario.')}
      <div class="hint-text" style="margin-bottom:10px;">${cache.googleServiceEmail ? `Compartí tu calendario de Google con esta cuenta (permiso "Hacer cambios en los eventos"): <strong>${escapeHtml(cache.googleServiceEmail)}</strong>` : 'Todavía no está configurada la cuenta de servicio de Google.'}</div>
      <div class="field"><label>ID del calendario</label><input name="googleCalendarId" value="${escapeHtml(c.googleCalendarId || '')}" placeholder="tuemail@gmail.com o algo@group.calendar.google.com"></div>
      <button type="button" class="btn btn-ghost btn-block" onclick="probarGoogleCalendar()">Probar conexión con Google Calendar</button>
      <div id="resultado-google" style="margin-top:8px;"></div>
    </div>
    <button type="submit" class="btn btn-primary btn-block">Guardar configuración</button>
  </form>`;
}
function renderCalendarioListaCitas(filtro, mensajeVacio, agrupar) {
  const TZ = 'America/Montevideo';
  const citas = (cache.citas || []).filter(filtro).slice().sort((x, y) => agrupar ? new Date(x.fecha_hora) - new Date(y.fecha_hora) : new Date(y.fecha_hora) - new Date(x.fecha_hora));
  const diaDe = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });
  const hoyStr = diaDe(new Date().toISOString());
  const fila = (ci) => {
    const f = new Date(ci.fecha_hora);
    const dia = diaDe(ci.fecha_hora);
    const atrasada = ci.estado !== 'realizada' && ci.estado !== 'cancelada' && dia < hoyStr;
    const diasAtraso = atrasada ? Math.round((new Date(hoyStr) - new Date(dia)) / 86400000) : 0;
    const franja = ci.estado === 'realizada' ? '#1E9E6B' : ci.estado === 'cancelada' ? 'var(--gray)' : atrasada ? 'var(--stamp-red)' : 'var(--brand)';
    const hora = f.toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
    const fecha = f.toLocaleDateString('es-UY', { day: 'numeric', month: 'short', timeZone: TZ }).replace('.', '');
    const chip = ci.estado === 'realizada' ? `<span class="sv-chip sv-grn">${iconoLucide('circle-check')}Realizada</span>`
      : ci.estado === 'cancelada' ? `<span class="sv-chip" style="background:var(--gray-tint);color:var(--ink-soft);">${iconoLucide('circle-x')}Cancelado</span>`
      : atrasada ? `<span class="sv-chip" style="background:var(--stamp-red-tint);color:var(--stamp-red);">${iconoLucide('triangle-alert')}Atrasado ${diasAtraso} día${diasAtraso === 1 ? '' : 's'}</span>`
      : `<span class="sv-chip sv-blue">${iconoLucide('clock')}Pendiente</span>`;
    return `<div class="sv-tl">
      <div class="sv-hr">${hora}<small>${fecha}</small></div>
      <button type="button" class="sv-row" onclick="abrirDetalleCita('${ci.id}')">
        <i class="sv-stripe" style="background:${franja};"></i>
        <span class="sv-body">
          <span class="sv-nm">${escapeHtml(ci.nombre_cliente)}</span>
          <span class="sv-ln">
            <span>${iconoLucide('building-2')}<b>${escapeHtml(ci.edificio)}</b> · UD ${escapeHtml(ci.numero_unidad)}</span>
            <span>${iconoLucide('phone')}${escapeHtml(ci.telefono)}</span>
          </span>
          <span class="sv-chips">${chip}</span>
        </span>
        <span class="sv-chev">${iconoLucide('chevron-right')}</span>
      </button>
    </div>`;
  };
  let html;
  if (!citas.length) html = `<div class="hint-text">${mensajeVacio}</div>`;
  else if (agrupar) {
    const esPend = (ci) => ci.estado !== 'realizada' && ci.estado !== 'cancelada';
    const atrasados = citas.filter(ci => esPend(ci) && diaDe(ci.fecha_hora) < hoyStr);
    const hoy = citas.filter(ci => diaDe(ci.fecha_hora) === hoyStr);
    const resto = citas.filter(ci => diaDe(ci.fecha_hora) > hoyStr);
    const previas = citas.filter(ci => !esPend(ci) && diaDe(ci.fecha_hora) < hoyStr);
    const grupo = (cls, icono, titulo, lista) => lista.length ? `<div class="sv-grp ${cls}">${iconoLucide(icono)}${titulo}<span class="sv-n">${lista.length}</span></div>${lista.map(fila).join('')}` : '';
    const hoyTxt = new Date().toLocaleDateString('es-UY', { day: 'numeric', month: 'short', timeZone: TZ }).replace('.', '');
    html = grupo('sv-grp-red', 'triangle-alert', 'Atrasados', atrasados) + grupo('sv-grp-blue', 'calendar', `Hoy · ${hoyTxt}`, hoy) + grupo('', 'calendar-days', 'Próximos días', resto) + grupo('', 'history', 'Anteriores', previas);
  } else html = citas.map(fila).join('');
  return `<div class="sv-count">${citas.length} turno${citas.length === 1 ? '' : 's'}</div><div class="sv-list">${html}</div>`;
}
function abrirDetalleCita(id) {
  state.modal = 'detalle-cita';
  state.citaDetalleId = id;
  render();
}

/* ---------------- Calendario visual (grilla de mes) — componente reutilizable ----------------
   Usado por el calendario de Domótica (renderCalendarioDomoticaGrid) y el de Servicio Técnico
   (renderServicioTecnicoCalendarioMes). Toma un mapa { 'YYYY-MM-DD': ['<div class="cal-evento...">…</div>', …] }
   ya armado por el caller (cada chip trae su propio onclick) y arma la grilla de 7 columnas. */
const MESES_LABEL_CAL = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DOW_LABEL_CAL = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
function fechaISOCalendario(anio, mes, dia) {
  const d = new Date(anio, mes, dia);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Fecha (solo día) de un timestamp, en la zona horaria de Montevideo — para agrupar eventos por día
// de la misma forma que el resto de la app agrupa turnos/citas.
function fechaLocalISO(fechaHora) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(fechaHora));
}
function calNavHtml(fn, anio, mes) {
  return `<div class="cd-nav"><button type="button" onclick="${fn}(-1)">${iconoLucide('chevron-left')}</button><span>${MESES_LABEL_CAL[mes]} ${anio}</span><button type="button" onclick="${fn}(1)">${iconoLucide('chevron-right')}</button></div>`;
}
function calLeyendaHtml(items) {
  return `<div class="cd-lg">${items.map(([c, t]) => `<span class="cd-t-${c}"><i></i>${t}</span>`).join('')}</div>`;
}
function calSeleccionarDia(tipo, fechaStr) {
  state.calSel = state.calSel || {};
  state.calSel[tipo] = fechaStr;
  if (tipo === 'servicio') refrescarVistaServicioTecnico();
  else { const el = document.getElementById('cal-wrap-domotica'); if (el) el.innerHTML = renderCalendarioDomoticaInner(); }
}
// Calendario mensual con panel del día: la grilla muestra de un vistazo qué hay cada día (en pantalla
// ancha, pastillas con el nombre; en celular, puntitos de color) y debajo se despliega la agenda
// completa del día elegido (por defecto, hoy).
function renderCalendarioMesConPanel(tipo, anio, mes, eventosPorFecha, onAddDia) {
  const hoyStr = fechaLocalISO(new Date());
  const primerDia = new Date(anio, mes, 1);
  const inicioOffset = (primerDia.getDay() + 6) % 7;
  const diasEnMes = new Date(anio, mes + 1, 0).getDate();
  const totalCeldas = Math.ceil((inicioOffset + diasEnMes) / 7) * 7;
  const prefijoMes = `${anio}-${String(mes + 1).padStart(2, '0')}`;
  let sel = (state.calSel || {})[tipo];
  if (!sel || sel.slice(0, 7) !== prefijoMes) sel = hoyStr.slice(0, 7) === prefijoMes ? hoyStr : `${prefijoMes}-01`;
  let celdas = '';
  for (let i = 0; i < totalCeldas; i++) {
    const diaNum = i - inicioOffset + 1;
    const fechaStr = fechaISOCalendario(anio, mes, diaNum);
    const otroMes = diaNum < 1 || diaNum > diasEnMes;
    const eventos = eventosPorFecha[fechaStr] || [];
    const diaMostrar = Number(fechaStr.split('-')[2]);
    const pastillas = eventos.slice(0, 3).map(e => `<div class="cd-pl cd-${e.cls}" title="${escapeHtml((e.hora ? e.hora + ' · ' : '') + e.nombre + (e.tec ? ' · ' + e.tec.completo : ''))}">${e.tec ? `<i class="cd-tec${e.tec.none ? ' n' : ''}">${escapeHtml(e.tec.ini)}</i>` : ''}<s>${escapeHtml(e.nombre)}</s></div>`).join('');
    const mas = eventos.length > 3 ? `<div class="cd-mas">+${eventos.length - 3} más</div>` : '';
    const puntos = eventos.slice(0, 3).map(e => `<i style="background:${CAL_COLOR[e.cls]}"></i>`).join('') + (eventos.length > 3 ? '<small>+</small>' : '');
    celdas += `<div class="cd-day${otroMes ? ' otro' : ''}${fechaStr === hoyStr ? ' hoy' : ''}${fechaStr === sel ? ' sel' : ''}" onclick="calSeleccionarDia('${tipo}','${fechaStr}')"><span class="cd-num">${diaMostrar}</span><div class="cd-pls">${pastillas}${mas}</div><div class="cd-dots">${puntos}</div></div>`;
  }
  const grid = `<div class="cd-dow">${DOW_LABEL_CAL.map(d => `<div><span class="cd-dl">${d}</span><span class="cd-ds">${d[0]}</span></div>`).join('')}</div><div class="cd-grid">${celdas}</div>`;
  // Panel del día elegido
  const evs = (eventosPorFecha[sel] || []).slice().sort((a, b) => (a.hora || '99').localeCompare(b.hora || '99'));
  const fechaLegible = new Date(sel + 'T12:00:00-03:00').toLocaleDateString('es-UY', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Montevideo' });
  const fila = e => `<div class="sv-tl"><div class="sv-hr">${e.hora || 'Todo<small>el día</small>'}</div>
    <button type="button" class="sv-row" onclick="${e.onclick}"><i class="sv-stripe" style="background:${CAL_COLOR[e.cls]};"></i>
      <span class="sv-body"><span class="sv-nm">${escapeHtml(e.nombre)}</span>
        ${e.sub ? `<span class="sv-ln"><span>${iconoLucide(e.ico || 'building-2')}${escapeHtml(e.sub)}</span>${e.sub2 ? `<span>${iconoLucide('phone')}${escapeHtml(e.sub2)}</span>` : ''}</span>` : ''}
        <span class="sv-chips"><span class="sv-chip cd-chip-${e.cls}">${escapeHtml(e.chip)}</span></span></span>
      ${e.tec ? avatarTecnicoHtml(e.tec) : ''}
      <span class="sv-chev">${iconoLucide('chevron-right')}</span></button></div>`;
  const btnAgregar = onAddDia ? `<button type="button" class="btn btn-primary" onclick="${onAddDia(sel)}">${iconoLucide('plus')}Agendar este día</button>` : '';
  const panel = `<div class="cd-panel"><div class="cd-ph"><div><b>${fechaLegible.charAt(0).toUpperCase() + fechaLegible.slice(1)}${sel === hoyStr ? ' · hoy' : ''}</b><small>${evs.length ? `${evs.length} turno${evs.length === 1 ? '' : 's'} · tocá otro día para ver su agenda` : 'Sin turnos este día'}</small></div>${btnAgregar}</div>
    ${evs.length ? `<div class="cd-pl-list">${evs.map(fila).join('')}</div>` : ''}</div>`;
  return grid + panel;
}
function abrirDiaCalendario(fechaStr, tipo) { state.modal = 'dia-calendario'; state.diaCalendarioFecha = fechaStr; state.diaCalendarioTipo = tipo; render(); }
function renderDiaCalendarioModal() {
  const fechaStr = state.diaCalendarioFecha;
  const tipo = state.diaCalendarioTipo;
  const fechaLegible = new Date(fechaStr + 'T00:00:00-03:00').toLocaleDateString('es-UY', { dateStyle: 'full', timeZone: 'America/Montevideo' });
  let filas = [];
  if (tipo === 'domotica') {
    filas = (cache.citas || []).filter(ci => ci.estado !== 'cancelada' && fechaLocalISO(ci.fecha_hora) === fechaStr).map(ci => ({
      texto: `${escapeHtml(ci.edificio || ci.nombre_cliente)} · ${new Date(ci.fecha_hora).toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Montevideo' })}`,
      onclick: `abrirDetalleCita('${ci.id}')`
    }));
  } else {
    const ahoraModal = new Date();
    filas = eventosServicioTecnicoFiltrados().filter(s => fechaLocalISO(s.fecha_hora) === fechaStr).map(s => ({
      texto: `${s.contrato_mantenimiento_id ? '🔧 ' : '🛠️ '}${escapeHtml(claseYLabelServicioTecnico(s, ahoraModal).label)}`,
      onclick: `abrirDetalleServicioTecnico('${s.id}')`
    }));
    if ((state.stCalendarioFiltroTipo || 'todos') !== 'servicio') {
      for (const p of (cache.mantenimientosProyectados || [])) {
        if (p.fecha !== fechaStr) continue;
        filas.push({ texto: `🔧 ${escapeHtml(p.clienteNombre)} (proyectado)`, onclick: `abrirDetalleMantenimientoProyectado('${p.contratoId}','${p.fecha}')` });
      }
    }
  }
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📅 ${fechaLegible}</h2>
    <div class="stub-list" style="margin-bottom:14px;">
      ${filas.length ? filas.map(f => `<button type="button" class="user-row" style="width:100%;text-align:left;border:1px solid var(--line);cursor:pointer;" onclick="${f.onclick}">${f.texto}</button>`).join('') : `<div class="hint-text">No hay turnos ese día.</div>`}
    </div>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button></div>
  </div></div>`;
}
/* ---- Calendario visual — Domótica ---- */
function eventosDomoticaPorFecha() {
  const mapa = {};
  const hoyStr = fechaLocalISO(new Date());
  for (const ci of (cache.citas || [])) {
    if (ci.estado === 'cancelada') continue;
    const key = fechaLocalISO(ci.fecha_hora);
    const cls = ci.estado === 'realizada' ? 'g' : (key < hoyStr ? 'o' : 'b');
    (mapa[key] = mapa[key] || []).push({ cls, nombre: ci.nombre_cliente, hora: horaCalendario(ci.fecha_hora, false), sub: `${ci.edificio || ''}${ci.numero_unidad ? ' · UD ' + ci.numero_unidad : ''}`, sub2: ci.telefono || '', chip: cls === 'g' ? 'Realizada' : cls === 'o' ? 'Atrasado' : 'Pendiente', ico: 'building-2', onclick: `abrirDetalleCita('${ci.id}')` });
  }
  return mapa;
}
function cambiarMesCalendarioDomotica(delta) {
  const anio = state.calDomoticaAnio != null ? state.calDomoticaAnio : new Date().getFullYear();
  const mes = state.calDomoticaMes != null ? state.calDomoticaMes : new Date().getMonth();
  const d = new Date(anio, mes + delta, 1);
  state.calDomoticaAnio = d.getFullYear();
  state.calDomoticaMes = d.getMonth();
  render();
}
function cambiarVistaCalendarioDomotica(v) { state.calendarioDomoticaVista = v; render(); }
// Hoy no existe un modal de staff para crear una cita de domótica a mano — las citas se agendan
// solo desde el enlace público (/agendar). Hasta que eso se resuelva, el botón "+" del día vacío
// avisa y ofrece copiar el enlace, en vez de abrir un modal que todavía no existe.
function agendarDomoticaDesdeCalendario(fechaStr) {
  showToast('Los turnos de domótica se agendan desde el enlace público de reserva — todavía no hay una carga manual desde acá.');
  copiarEnlaceAgenda();
}
function renderCalendarioDomoticaInner() {
  const anio = state.calDomoticaAnio != null ? state.calDomoticaAnio : new Date().getFullYear();
  const mes = state.calDomoticaMes != null ? state.calDomoticaMes : new Date().getMonth();
  return `
    <div class="cd-bar">${calNavHtml('cambiarMesCalendarioDomotica', anio, mes)}</div>
    ${calLeyendaHtml([['b', 'Pendiente'], ['g', 'Realizada'], ['o', 'Atrasado']])}
    ${renderCalendarioMesConPanel('domotica', anio, mes, eventosDomoticaPorFecha(), null)}`;
}
function renderCalendarioDomoticaGrid() { return `<div id="cal-wrap-domotica">${renderCalendarioDomoticaInner()}</div>`; }
function renderDetalleCitaModal() {
  const ci = (cache.citas || []).find(x => String(x.id) === String(state.citaDetalleId));
  if (!ci) return '';
  const filas = [
    ['Cliente', escapeHtml(ci.nombre_cliente)],
    ['Correo', escapeHtml(ci.correo_cliente || '—')],
    ['Teléfono', escapeHtml(ci.telefono || '—')],
    ['Edificio', escapeHtml(ci.edificio || '—')],
    ['Unidad', escapeHtml(ci.numero_unidad || '—')],
    ['Tiene internet', ci.tiene_internet ? 'Sí' : 'No'],
    ['Fecha y hora', new Date(ci.fecha_hora).toLocaleString('es-UY', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Montevideo' })],
    ['Duración', `${ci.duracion_minutos || 60} min`],
    ['Estado', ci.estado === 'realizada' ? 'Realizada' : ci.estado === 'cancelada' ? 'Cancelada' : 'Confirmada']
  ];
  const puedeMarcar = ci.estado === 'confirmada';
  const notas = ci.notas_internas || [];
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📅 Detalle del turno</h2>
    <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px;">
      ${filas.map(([label, valor]) => `<div style="display:flex;justify-content:space-between;gap:12px;font-size:13.5px;border-bottom:1px dashed var(--line);padding-bottom:6px;"><span style="color:var(--ink-soft);">${label}</span><strong>${valor}</strong></div>`).join('')}
    </div>
    <div style="border:1px solid #e3d9a8;background:#fffbea;border-radius:10px;padding:14px;margin-bottom:${puedeMarcar ? '18px' : '4px'};">
      <div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:#8a6d00;text-transform:uppercase;letter-spacing:.03em;margin-bottom:2px;">🔒 Notas internas</div>
      <div style="font-size:11.5px;color:#9a8646;margin-bottom:10px;">Solo las ve el equipo — el cliente nunca las ve.</div>
      ${notas.map(n => `<div style="background:#fff;border:1px solid #eee0b0;border-radius:8px;padding:8px 10px;margin-bottom:8px;font-size:13px;">
        <div style="font-size:11px;color:#9a8646;margin-bottom:3px;">${escapeHtml(n.autor || 'Equipo')} · ${new Date(n.fecha).toLocaleString('es-UY', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Montevideo' })}</div>
        ${escapeHtml(n.texto)}</div>`).join('')}
      <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
        <textarea id="nueva-nota-cita" placeholder="Agregar una nota nueva..." style="width:100%;border:1px solid #e3d9a8;border-radius:8px;padding:8px 10px;font-family:inherit;font-size:13px;resize:vertical;min-height:52px;box-sizing:border-box;"></textarea>
        <button type="button" class="btn btn-ghost" style="align-self:flex-end;" onclick="agregarNotaCita('${ci.id}')">Agregar nota</button>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button>
      ${puedeMarcar ? `<button type="button" class="btn btn-primary" onclick="marcarCitaRealizada('${ci.id}')">✅ Marcar como realizada</button>` : ''}
    </div>
  </div></div>`;
}
async function marcarCitaRealizada(id) {
  try {
    await api('POST', `/api/citas/${id}/marcar-realizada`);
    const ci = cache.citas.find(x => String(x.id) === String(id));
    if (ci) ci.estado = 'realizada';
    showToast('Turno marcado como realizado.');
    closeModal();
  } catch (e) { showToast(e.message); }
}
async function agregarNotaCita(id) {
  const textarea = document.getElementById('nueva-nota-cita');
  const texto = (textarea.value || '').trim();
  if (!texto) return;
  try {
    const actualizada = await api('POST', `/api/citas/${id}/notas`, { texto });
    const idx = cache.citas.findIndex(x => String(x.id) === String(id));
    if (idx >= 0) cache.citas[idx] = actualizada;
    render();
  } catch (e) { showToast(e.message); }
}

/* ---------------- Configuración ---------------- */

async function submitConfiguracion(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const casillaEmail = fd.get('casillaEmail').trim();
  if (!casillaEmail) { showToast('Ingresá un correo electrónico válido.'); return false; }
  const payload = {
    casillaEmail, casillaNombre: fd.get('casillaNombre').trim(), correoActivo: fd.get('correoActivo') === 'on',
    imapHost: fd.get('imapHost').trim(), imapPort: Number(fd.get('imapPort')) || 993, imapUsuario: fd.get('imapUsuario').trim(), imapPassword: fd.get('imapPassword').trim(),
    smtpHost: fd.get('smtpHost').trim(), smtpPort: Number(fd.get('smtpPort')) || 465, smtpUsuario: fd.get('smtpUsuario').trim(), smtpPassword: fd.get('smtpPassword').trim(),
    avisoFindeActivo: fd.get('avisoFindeActivo') === 'on', avisoFindeMensaje: fd.get('avisoFindeMensaje').trim(),
    avisoFueraHorarioActivo: fd.get('avisoFueraHorarioActivo') === 'on', avisoFueraHorarioMensaje: fd.get('avisoFueraHorarioMensaje').trim(),
    avisoFueraHorarioInicio: fd.get('avisoFueraHorarioInicio'), avisoFueraHorarioFin: fd.get('avisoFueraHorarioFin'),
    avisoVacacionesActivo: fd.get('avisoVacacionesActivo') === 'on', avisoVacacionesDesde: fd.get('avisoVacacionesDesde') || '', avisoVacacionesRegreso: fd.get('avisoVacacionesRegreso') || '', avisoVacacionesMensaje: (fd.get('avisoVacacionesMensaje') || '').trim(),
    telegramActivo: fd.get('telegramActivo') === 'on', telegramChatId: fd.get('telegramChatId').trim(),
    seguimientoActivo: fd.get('seguimientoActivo') === 'on',
    seguimientoDiasRecordatorio: Number(fd.get('seguimientoDiasRecordatorio')) || 2,
    seguimientoRepetirDias: Number(fd.get('seguimientoRepetirDias')) || 2,
    seguimientoDiasEscalar: Number(fd.get('seguimientoDiasEscalar')) || 0,
    respaldoActivo: fd.get('respaldoActivo') === 'on',
    respaldoCorreoDestino: fd.get('respaldoCorreoDestino').trim(),
    respaldoFrecuenciaDias: Number(fd.get('respaldoFrecuenciaDias')) || 7,
    recordatorioSinAsignarActivo: fd.get('recordatorioSinAsignarActivo') === 'on',
    recordatorioSinAsignarHora: fd.get('recordatorioSinAsignarHora') || '18:00',
    correoMantenimientoActivo: fd.get('correoMantenimientoActivo') === 'on',
    casillaNombreMant: fd.get('casillaNombreMant').trim(), smtpHostMant: fd.get('smtpHostMant').trim(),
    smtpPortMant: Number(fd.get('smtpPortMant')) || 465, smtpUsuarioMant: fd.get('smtpUsuarioMant').trim(),
    smtpPasswordMant: fd.get('smtpPasswordMant').trim()
  };
  await api('PUT', '/api/configuracion', payload);
  cache.configuracion = await api('GET', '/api/configuracion');
  showToast('Configuración guardada.');
  render();
  return false;
}

async function probarConexionCorreo() {
  const el = document.getElementById('resultado-prueba');
  if (el) el.innerHTML = '<span class="hint-text">Probando conexión…</span>';
  try {
    const r = await api('POST', '/api/configuracion/probar');
    if (el) el.innerHTML = `
      <div class="hint-text">IMAP (recibir): ${r.imap.ok ? '<strong style="color:var(--stamp-green);">funciona ✓</strong>' : `<strong style="color:var(--stamp-red);">falló</strong> — ${escapeHtml(r.imap.error || '')}`}</div>
      <div class="hint-text">SMTP (enviar): ${r.smtp.ok ? '<strong style="color:var(--stamp-green);">funciona ✓</strong>' : `<strong style="color:var(--stamp-red);">falló</strong> — ${escapeHtml(r.smtp.error || '')}`}</div>`;
  } catch (e) { if (el) el.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`; }
}
async function probarConexionCorreoMantenimiento() {
  const el = document.getElementById('resultado-prueba-mant');
  if (el) el.innerHTML = '<span class="hint-text">Probando conexión…</span>';
  try {
    await api('POST', '/api/configuracion/probar-mantenimiento');
    if (el) el.innerHTML = `<span style="color:var(--stamp-green);font-weight:600;">Funciona ✓</span>`;
  } catch (e) { if (el) el.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`; }
}

async function probarTelegram() {
  const el = document.getElementById('resultado-telegram');
  if (el) el.innerHTML = '<span class="hint-text">Enviando mensaje de prueba…</span>';
  try {
    await api('POST', '/api/configuracion/probar-telegram');
    if (el) el.innerHTML = `<span style="color:var(--stamp-green);font-weight:600;">Mensaje enviado, revisá el grupo de Telegram ✓</span>`;
  } catch (e) { if (el) el.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`; }
}

async function probarSeguimiento() {
  const el = document.getElementById('resultado-seguimiento');
  if (el) el.innerHTML = '<span class="hint-text">Ejecutando revisión…</span>';
  try {
    await api('POST', '/api/configuracion/probar-seguimiento');
    if (el) el.innerHTML = `<span style="color:var(--stamp-green);font-weight:600;">Listo, revisión ejecutada ✓ (si correspondía algún aviso, ya se mandó)</span>`;
  } catch (e) { if (el) el.innerHTML = `<span class="error-text">${escapeHtml(e.message)}</span>`; }
}

async function eliminarTodosLosTickets() {
  const escrito = prompt('Esto borra TODOS los tickets del sistema, sin excepción, y no se puede deshacer.\n\nEscribí ELIMINAR (en mayúsculas) para confirmar:');
  if (escrito !== 'ELIMINAR') { if (escrito !== null) showToast('No se eliminó nada: el texto no coincidía.'); return; }
  try {
    const r = await api('DELETE', '/api/tickets');
    cache.tickets = [];
    showToast(`${r.eliminados} ticket${r.eliminados === 1 ? '' : 's'} eliminado${r.eliminados === 1 ? '' : 's'}.`);
    go('dashboard');
  } catch (e) { showToast(e.message); }
}

async function reiniciarImap() {
  const escrito = prompt('Esto hace que el sistema vuelva a bajar TODOS los correos de la casilla desde el principio, como si nunca la hubiera revisado (puede recrear muchos tickets de golpe, y las respuestas viejas no van a quedar agrupadas en el ticket original). Escribí REINICIAR para confirmar:');
  if (escrito !== 'REINICIAR') { if (escrito !== null) showToast('No se hizo ningún cambio: el texto no coincidía.'); return; }
  try {
    await api('POST', '/api/configuracion/reiniciar-imap');
    showToast('Listo. La próxima revisión de la casilla va a bajar todo desde cero (puede tardar unos minutos según cuántos correos haya).');
  } catch (e) { showToast(e.message); }
}

async function saltarAlFinalImap() {
  if (!confirm('Esto marca como "ya revisado" todo lo que hay ahora mismo en la casilla, sin recrear tickets viejos. De ahora en más, solo se van a procesar los correos que lleguen nuevos. ¿Continuar?')) return;
  try {
    await api('POST', '/api/configuracion/saltar-al-final-imap');
    showToast('Listo. A partir de ahora solo se procesan los correos nuevos que lleguen.');
  } catch (e) { showToast(e.message); }
}

async function limpiarTicketsAntiguos() {
  const mesesStr = prompt('¿A partir de cuántos meses sin actividad querés borrar tickets ya Resueltos o Cerrados? (los que sigan Abiertos, En progreso o Esperando al Cliente nunca se tocan)', '2');
  if (mesesStr === null) return;
  const meses = Number(mesesStr);
  if (!meses || meses <= 0) { showToast('Ingresá un número de meses válido.'); return; }
  const dias = Math.round(meses * 30);
  if (!confirm(`Esto borra definitivamente todos los tickets Resueltos o Cerrados con más de ${meses} mes(es) sin actividad, junto con sus adjuntos. No se puede deshacer. ¿Continuar?`)) return;
  try {
    const r = await api('POST', '/api/tickets/limpiar-antiguos', { dias });
    showToast(`${r.eliminados} ticket${r.eliminados === 1 ? '' : 's'} antiguo${r.eliminados === 1 ? '' : 's'} eliminado${r.eliminados === 1 ? '' : 's'}.`);
    cache.tickets = (await api('GET', '/api/tickets')).map(mapTicket);
    if (state.view === 'dashboard') render();
  } catch (e) { showToast(e.message); }
}

async function limpiarAdjuntosHuerfanos() {
  if (!confirm('Esto busca en Storage archivos adjuntos que quedaron sueltos de tickets ya borrados (de antes de este cambio) y los elimina para liberar espacio. No afecta a ningún ticket que siga existiendo. ¿Continuar?')) return;
  try {
    const r = await api('POST', '/api/storage/limpiar-huerfanos');
    showToast(`Se liberaron ${r.archivosEliminados} archivo${r.archivosEliminados === 1 ? '' : 's'} de ${r.carpetasEliminadas} ticket${r.carpetasEliminadas === 1 ? '' : 's'} ya borrado${r.carpetasEliminadas === 1 ? '' : 's'}.`);
  } catch (e) { showToast(e.message); }
}

async function descargarRespaldoAhora() {
  try {
    const r = await fetch('/api/respaldo/descargar', { credentials: 'same-origin' });
    if (!r.ok) { const data = await r.json().catch(() => ({})); throw new Error(data.error || 'No se pudo generar el respaldo.'); }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `respaldo-ticketera-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    showToast('Respaldo descargado.');
  } catch (e) { showToast(e.message); }
}

async function descargarRespaldoArchivos() {
  showToast('Armando el archivo, puede tardar unos segundos…');
  try {
    const r = await fetch('/api/respaldo/archivos', { credentials: 'same-origin' });
    if (!r.ok) { const data = await r.json().catch(() => ({})); throw new Error(data.error || 'No se pudo generar el respaldo de archivos.'); }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `respaldo-archivos-${new Date().toISOString().slice(0, 10)}.tar.gz`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    showToast('Archivos adjuntos descargados.');
  } catch (e) { showToast(e.message); }
}

async function restaurarRespaldo() {
  const input = document.getElementById('input-restaurar');
  const file = input.files && input.files[0];
  if (!file) { showToast('Elegí primero el archivo de respaldo.'); return; }
  const escrito = prompt('Esto BORRA todos los datos actuales del sistema y los reemplaza por los del archivo elegido. No se puede deshacer.\n\nEscribí RESTAURAR para confirmar:');
  if (escrito !== 'RESTAURAR') { if (escrito !== null) showToast('No se restauró nada: el texto no coincidía.'); return; }
  try {
    const texto = await file.text();
    const data = JSON.parse(texto);
    showToast('Restaurando… no cierres esta ventana.');
    await api('POST', '/api/respaldo/restaurar', data);
    showToast('¡Restaurado con éxito! Recargando…');
    setTimeout(() => window.location.reload(), 1500);
  } catch (e) { showToast('Error al restaurar: ' + e.message); }
}

/* ---------------- Portal de cliente ---------------- */

async function loadClienteTickets() {
  const [rows, edificios] = await Promise.all([
    api('GET', '/api/portal/tickets'),
    cache.edificiosCliente.length ? Promise.resolve(cache.edificiosCliente) : api('GET', '/api/portal/edificios')
  ]);
  cache.tickets = rows.map(mapTicket);
  cache.edificiosCliente = edificios;
}
function goCliente(view) {
  state.view = view;
  render();
  if (view === 'cliente-documentos' && !state.clienteDocumentosCargados) {
    state.clienteDocumentosCargados = true;
    loadClienteDocumentos();
  }
  if (view === 'cliente-perfil' && !cache.perfilCliente) loadClientePerfil();
  if (view === 'cliente-proveedores') loadClienteProveedores();
}
async function loadClienteProveedores() {
  const [proveedores, edificios] = await Promise.all([
    api('GET', '/api/portal/proveedores'),
    cache.edificiosCliente.length ? Promise.resolve(cache.edificiosCliente) : api('GET', '/api/portal/edificios')
  ]);
  cache.proveedores = proveedores;
  cache.edificiosCliente = edificios;
  render();
}
function renderClienteProveedores() {
  const edificios = (cache.edificiosCliente || []).filter(e => e.rolCliente === 'Edificio');
  const rows = (cache.proveedores || []).map(p => `
    <div class="card" style="margin-bottom:12px;"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">
      <div style="flex:1;min-width:200px;"><div style="font-weight:600;font-size:14.5px;">${escapeHtml(p.nombre)}</div>
        <div style="font-size:12.5px;color:var(--ink-soft);">${escapeHtml(p.edificio_nombre)}${[p.telefono, p.correo].filter(Boolean).length ? ' · ' + [p.telefono, p.correo].filter(Boolean).map(escapeHtml).join(' · ') : ''}</div></div>
      <button type="button" class="btn btn-danger" onclick="borrarProveedorCliente('${p.id}')">Eliminar</button>
    </div></div>`).join('');
  const list = (cache.proveedores || []).length ? rows : `<div class="empty-state"><div class="big">Todavía no cargaste proveedores</div></div>`;
  return `<div class="page-head"><div><h1>Proveedores y Servicios</h1><div class="sub">Empresas de mantenimiento de los edificios que administrás</div></div>
      ${edificios.length ? `<button type="button" class="btn btn-primary" onclick="state.modal='nuevo-proveedor-cliente'; render();">+ Nuevo proveedor</button>` : ''}</div>
    ${!edificios.length ? `<div class="hint-text">Todavía no tenés ningún edificio a cargo.</div>` : list}`;
}
function renderNuevoProveedorClienteModal() {
  const edificios = (cache.edificiosCliente || []).filter(e => e.rolCliente === 'Edificio');
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>+ Nuevo proveedor</h2>
    <form onsubmit="return submitNuevoProveedorCliente(event)">
      <div class="field"><label>Nombre de la empresa</label><input name="nombre" placeholder="Ej: Ascensores XYZ" required></div>
      <div class="field"><label>Edificio</label><select name="edificioClienteId" required><option value="" disabled selected>Elegí el edificio</option>${edificios.map(e => `<option value="${e.id}">${escapeHtml(e.nombre)}</option>`).join('')}</select></div>
      <div class="field-row">
        <div class="field"><label>Teléfono</label><input name="telefono"></div>
        <div class="field"><label>Correo</label><input name="correo" type="email"></div>
      </div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Crear proveedor</button></div>
    </form></div></div>`;
}
async function submitNuevoProveedorCliente(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    await api('POST', '/api/portal/proveedores', {
      nombre: fd.get('nombre').trim(), edificioClienteId: fd.get('edificioClienteId'),
      telefono: fd.get('telefono').trim(), correo: fd.get('correo').trim()
    });
    cache.proveedores = await api('GET', '/api/portal/proveedores');
    closeModal();
    showToast('Proveedor creado.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
async function borrarProveedorCliente(id) {
  if (!confirm('¿Eliminar este proveedor?')) return;
  try {
    await api('DELETE', `/api/portal/proveedores/${id}`);
    cache.proveedores = (cache.proveedores || []).filter(p => String(p.id) !== String(id));
    render();
  } catch (e) { showToast(e.message); }
}
async function loadClientePerfil() {
  cache.perfilCliente = await api('GET', '/api/portal/perfil');
  render();
}
function renderClientePerfil() {
  const p = cache.perfilCliente;
  if (!p) return `<div class="empty-state cargando">Cargando…</div>`;
  return `<div class="page-head"><div><h1>Mi perfil</h1><div class="sub">Tus datos de contacto y tu contraseña de acceso al portal</div></div></div>
    <div class="card" style="max-width:520px;">
      <form onsubmit="return submitClientePerfilDatos(event)">
        <div class="field"><label>Edificio / cuenta</label><input value="${escapeHtml(p.nombre)}" disabled></div>
        <div class="field"><label>Correo de acceso</label><input value="${escapeHtml(p.correo || '')}" disabled></div>
        <div class="field"><label>Nombre de contacto</label><input name="contactoNombre" value="${escapeHtml(p.contacto_nombre || '')}" placeholder="Quién responde habitualmente los tickets"></div>
        <div class="field"><label>Teléfono</label><input name="telefono" value="${escapeHtml(p.telefono || '')}"></div>
        <div class="modal-actions" style="justify-content:flex-start;"><button type="submit" class="btn btn-primary">Guardar cambios</button></div>
      </form>
    </div>
    <div class="card" style="max-width:520px;margin-top:16px;">
      <h3 style="margin-top:0;">Cambiar contraseña</h3>
      <form onsubmit="return submitClientePerfilPassword(event)">
        <div class="field"><label>Contraseña actual</label><input type="password" name="passwordActual" required></div>
        <div class="field"><label>Contraseña nueva</label><input type="password" name="passwordNueva" minlength="6" required></div>
        <div class="field"><label>Repetir contraseña nueva</label><input type="password" name="passwordNueva2" minlength="6" required></div>
        <div class="modal-actions" style="justify-content:flex-start;"><button type="submit" class="btn btn-primary">Actualizar contraseña</button></div>
      </form>
    </div>`;
}
async function submitClientePerfilDatos(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    await api('PUT', '/api/portal/perfil', { contactoNombre: fd.get('contactoNombre'), telefono: fd.get('telefono') });
    cache.perfilCliente = await api('GET', '/api/portal/perfil');
    showToast('Datos actualizados.');
  } catch (e) { showToast(e.message); }
  return false;
}
async function submitClientePerfilPassword(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const passwordActual = fd.get('passwordActual');
  const passwordNueva = fd.get('passwordNueva');
  const passwordNueva2 = fd.get('passwordNueva2');
  if (passwordNueva !== passwordNueva2) { showToast('Las contraseñas nuevas no coinciden.'); return false; }
  try {
    await api('PUT', '/api/portal/perfil', { passwordActual, passwordNueva });
    ev.target.reset();
    showToast('Contraseña actualizada.');
  } catch (e) { showToast(e.message); }
  return false;
}
async function loadClienteDocumentos() {
  cache.documentosCliente = await api('GET', '/api/portal/documentos');
  render();
}
function iconoDocumento(mime) {
  if ((mime || '').startsWith('image/')) return '&#128247;';
  if (mime === 'application/pdf') return '&#128196;';
  return '&#128196;';
}
function renderClienteDocumentos() {
  const rows = cache.documentosCliente.map(d => `
    <div class="card" style="margin-bottom:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;">
        <div style="flex:1;min-width:200px;display:flex;align-items:center;gap:10px;">
          <span style="font-size:20px;">${iconoDocumento(d.mime)}</span>
          <div><div style="font-weight:600;font-size:14.5px;">${escapeHtml(d.nombre)}</div>
            <div style="font-size:12.5px;color:var(--ink-soft);">${escapeHtml(d.categoria)} · ${fmtDateTime(d.creado)}</div></div>
        </div>
        <a class="btn btn-primary" href="/api/portal/documentos/${d.id}/descargar" target="_blank" rel="noopener">Ver / descargar</a>
      </div>
    </div>`).join('');
  const list = cache.documentosCliente.length ? rows : `<div class="empty-state"><div class="big">Todavía no hay documentos cargados</div><div class="sub">Acá vas a encontrar actas, manuales o contratos de tu edificio cuando los subamos.</div></div>`;
  return `<div class="page-head"><div><h1>Documentos</h1><div class="sub">Actas de servicio, manuales y contratos de tu edificio</div></div></div>${list}`;
}
function openClienteTicket(id) { state.view = 'cliente-ticket'; state.ticketId = id; state.pendingAttachments = []; render(); loadClienteTicketDetalle(id); }
async function loadClienteTicketDetalle(id) {
  const t = await api('GET', '/api/portal/tickets/' + id);
  const mapped = mapTicket(t);
  const idx = cache.tickets.findIndex(x => x.id === id);
  if (idx >= 0) cache.tickets[idx] = mapped; else cache.tickets.unshift(mapped);
  render();
}
async function submitClienteReply(ev, ticketId) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const cuerpo = fd.get('cuerpo').trim();
  if (!cuerpo) return false;
  try {
    await api('POST', `/api/portal/tickets/${ticketId}/mensajes`, { cuerpo, adjuntos: state.pendingAttachments });
    state.pendingAttachments = [];
    ev.target.reset();
    await loadClienteTicketDetalle(ticketId);
  } catch (e) { showToast(e.message); }
  return false;
}
function openNuevoTicketClienteModal() { state.modal = 'nuevo-ticket-cliente'; state.pendingAttachments = []; render(); }
async function submitNuevoTicketCliente(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const asunto = fd.get('asunto').trim();
  const cuerpo = fd.get('cuerpo').trim();
  const edificioClienteId = fd.get('edificioClienteId') || null;
  if (!asunto || !cuerpo) return false;
  try {
    const t = await api('POST', '/api/portal/tickets', { asunto, cuerpo, edificioClienteId, adjuntos: state.pendingAttachments });
    state.pendingAttachments = [];
    state.modal = null;
    await loadClienteTickets();
    showToast('Ticket creado.');
    openClienteTicket(t.id);
  } catch (e) { showToast(e.message); }
  return false;
}

/* ---------------- Render: piezas comunes ---------------- */

function logoSvg(variant) {
  const src = variant === 'white' ? '/logo-white.png' : '/logo.png';
  return `<img src="${src}" alt="Borcam" class="logo-img">`;
}
// Vistas que ahora viven adentro del desplegable "Configuración" en vez de tener renglón propio
// en el menú principal.
const NAV_CONFIG_SUBVISTAS = ['configuracion', 'usuarios', 'perfil', 'automatizaciones', 'respuestas'];
// Con el menú colapsado a solo iconos no hay lugar para desplegar el submenú angosto, así que ahí
// tocar "Configuración" navega directo a esa sección en vez de abrir el desplegable.
function toggleConfigMenu() {
  if (sidebarColapsado) { go('configuracion'); return; }
  state.configMenuAbierto = !state.configMenuAbierto; render();
}
const ICONOS_LUCIDE = {"inbox": "<polyline points=\"22 12 16 12 14 15 10 15 8 12 2 12\" /> <path d=\"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z\" />", "calendar-check": "<path d=\"M8 2v3\" /> <path d=\"M16 2v3\" /> <rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" /> <path d=\"M3 9h18\" /> <path d=\"m9 15 2 2 4-4\" />", "users": "<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" /> <path d=\"M16 3.128a4 4 0 0 1 0 7.744\" /> <path d=\"M22 21v-2a4 4 0 0 0-3-3.87\" /> <circle cx=\"9\" cy=\"7\" r=\"4\" />", "folder-open": "<path d=\"m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2\" />", "wrench": "<path d=\"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z\" />", "newspaper": "<path d=\"M15 18h-5\" /> <path d=\"M18 14h-8\" /> <path d=\"M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-4 0v-9a2 2 0 0 1 2-2h2\" /> <rect width=\"8\" height=\"4\" x=\"10\" y=\"6\" rx=\"1\" />", "tag": "<path d=\"M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z\" /> <circle cx=\"7.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\" />", "settings": "<path d=\"M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915\" /> <circle cx=\"12\" cy=\"12\" r=\"3\" />", "chevron-right": "<path d=\"m9 18 6-6-6-6\" />", "chart-column": "<path d=\"M3 3v16a2 2 0 0 0 2 2h16\" /> <path d=\"M18 17V9\" /> <path d=\"M13 17V5\" /> <path d=\"M8 17v-3\" />", "user": "<path d=\"M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2\" /> <circle cx=\"12\" cy=\"7\" r=\"4\" />", "zap": "<path d=\"M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z\" />", "message-square": "<path d=\"M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z\" />", "house": "<path d=\"M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8\" /> <path d=\"M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z\" />", "file-text": "<path d=\"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z\" /> <path d=\"M14 2v5a1 1 0 0 0 1 1h5\" /> <path d=\"M10 9H8\" /> <path d=\"M16 13H8\" /> <path d=\"M16 17H8\" />", "building-2": "<path d=\"M10 12h4\" /> <path d=\"M10 8h4\" /> <path d=\"M14 21v-3a2 2 0 0 0-4 0v3\" /> <path d=\"M6 10H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2\" /> <path d=\"M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16\" />", "sun": "<circle cx=\"12\" cy=\"12\" r=\"4\" /> <path d=\"M12 2v2\" /> <path d=\"M12 20v2\" /> <path d=\"m4.93 4.93 1.41 1.41\" /> <path d=\"m17.66 17.66 1.41 1.41\" /> <path d=\"M2 12h2\" /> <path d=\"M20 12h2\" /> <path d=\"m6.34 17.66-1.41 1.41\" /> <path d=\"m19.07 4.93-1.41 1.41\" />", "moon": "<path d=\"M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401\" />", "cloud-sun": "<path d=\"M12 2v2\" /> <path d=\"m4.93 4.93 1.41 1.41\" /> <path d=\"M20 12h2\" /> <path d=\"m19.07 4.93-1.41 1.41\" /> <path d=\"M15.947 12.65a4 4 0 0 0-5.925-4.128\" /> <path d=\"M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z\" />", "cloud-moon": "<path d=\"M13 16a3 3 0 0 1 0 6H7a5 5 0 1 1 4.9-6z\" /> <path d=\"M18.376 14.512a6 6 0 0 0 3.461-4.127c.148-.625-.659-.97-1.248-.714a4 4 0 0 1-5.259-5.26c.255-.589-.09-1.395-.716-1.248a6 6 0 0 0-4.594 5.36\" />", "cloud": "<path d=\"M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z\" />", "cloud-rain": "<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\" /> <path d=\"M16 14v6\" /> <path d=\"M8 14v6\" /> <path d=\"M12 16v6\" />", "cloud-drizzle": "<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\" /> <path d=\"M8 19v1\" /> <path d=\"M8 14v1\" /> <path d=\"M16 19v1\" /> <path d=\"M16 14v1\" /> <path d=\"M12 21v1\" /> <path d=\"M12 16v1\" />", "cloud-lightning": "<path d=\"M6 16.326A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.973\" /> <path d=\"m13 12-3 5h4l-3 5\" />", "cloud-fog": "<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\" /> <path d=\"M16 17H7\" /> <path d=\"M17 21H9\" />", "cloud-snow": "<path d=\"M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242\" /> <path d=\"M8 15h.01\" /> <path d=\"M8 19h.01\" /> <path d=\"M12 17h.01\" /> <path d=\"M12 21h.01\" /> <path d=\"M16 15h.01\" /> <path d=\"M16 19h.01\" />", "droplets": "<path d=\"M7 16.3c2.2 0 4-1.83 4-4.05 0-1.16-.57-2.26-1.71-3.19S7.29 6.75 7 5.3c-.29 1.45-1.14 2.84-2.29 3.76S3 11.1 3 12.25c0 2.22 1.8 4.05 4 4.05z\" /> <path d=\"M12.56 6.6A10.97 10.97 0 0 0 14 3.02c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a6.98 6.98 0 0 1-11.91 4.97\" />", "wind": "<path d=\"M12.8 19.6A2 2 0 1 0 14 16H2\" /> <path d=\"M17.5 8a2.5 2.5 0 1 1 2 4H2\" /> <path d=\"M9.8 4.4A2 2 0 1 1 11 8H2\" />", "circle-dollar-sign": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8\" /> <path d=\"M12 18V6\" />", "trending-up": "<path d=\"M16 7h6v6\" /> <path d=\"m22 7-8.5 8.5-5-5L2 17\" />", "trending-down": "<path d=\"M16 17h6v-6\" /> <path d=\"m22 17-8.5-8.5-5 5L2 7\" />", "package": "<path d=\"M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z\" /> <path d=\"M12 22V12\" /> <polyline points=\"3.29 7 12 12 20.71 7\" /> <path d=\"m7.5 4.27 9 5.15\" />", "map-pin": "<path d=\"M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0\" /> <circle cx=\"12\" cy=\"10\" r=\"3\" />", "circle-check": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"m16 9-5.5 5.5L8 12\" />", "circle-x": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"m15 9-6 6\" /> <path d=\"m9 9 6 6\" />", "clock": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"M12 6v6l4 2\" />", "triangle-alert": "<path d=\"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3\" /> <path d=\"M12 9v4\" /> <path d=\"M12 17h.01\" />", "camera": "<path d=\"M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z\" /> <circle cx=\"12\" cy=\"13\" r=\"3\" />", "send": "<path d=\"M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z\" /> <path d=\"m21.854 2.147-10.94 10.939\" />", "check": "<path d=\"M20 6 9 17l-5-5\" />", "x": "<path d=\"M18 6 6 18\" /> <path d=\"m6 6 12 12\" />", "image": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\" /> <circle cx=\"9\" cy=\"9\" r=\"2\" /> <path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\" />", "bell-ring": "<path d=\"M10.268 21a2 2 0 0 0 3.464 0\" /> <path d=\"M22 8c0-2.3-.8-4.3-2-6\" /> <path d=\"M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326\" /> <path d=\"M4 2C2.8 3.7 2 5.7 2 8\" />", "alarm-clock": "<circle cx=\"12\" cy=\"13\" r=\"8\" /> <path d=\"M12 9v4l2 2\" /> <path d=\"M5 3 2 6\" /> <path d=\"m22 6-3-3\" /> <path d=\"M6.38 18.7 4 21\" /> <path d=\"M17.64 18.67 20 21\" />", "flag": "<path d=\"M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528\" />", "user-check": "<path d=\"m16 11 2 2 4-4\" /> <path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" /> <circle cx=\"9\" cy=\"7\" r=\"4\" />", "calendar-plus": "<path d=\"M16 18h6\" /> <path d=\"M16 2v3\" /> <path d=\"M19 15v6\" /> <path d=\"M21 11.5V5a2 2 0 00-2-2H5a2 2 0 00-2 2v14a2 2 0 002 2h8.3\" /> <path d=\"M3 9h18\" /> <path d=\"M8 2v3\" />", "tags": "<path d=\"M13.172 2a2 2 0 0 1 1.414.586l6.71 6.71a2.4 2.4 0 0 1 0 3.408l-4.592 4.592a2.4 2.4 0 0 1-3.408 0l-6.71-6.71A2 2 0 0 1 6 9.172V3a1 1 0 0 1 1-1z\" /> <path d=\"M2 7v6.172a2 2 0 0 0 .586 1.414l6.71 6.71a2.4 2.4 0 0 0 3.191.193\" /> <circle cx=\"10.5\" cy=\"6.5\" r=\".5\" fill=\"currentColor\" />", "git-merge": "<circle cx=\"18\" cy=\"18\" r=\"3\" /> <circle cx=\"6\" cy=\"6\" r=\"3\" /> <path d=\"M6 21V9a9 9 0 0 0 9 9\" />", "trash-2": "<path d=\"M10 11v6\" /> <path d=\"M14 11v6\" /> <path d=\"M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6\" /> <path d=\"M3 6h18\" /> <path d=\"M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2\" />", "ellipsis": "<circle cx=\"12\" cy=\"12\" r=\"1\" /> <circle cx=\"19\" cy=\"12\" r=\"1\" /> <circle cx=\"5\" cy=\"12\" r=\"1\" />", "info": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"M12 16v-4\" /> <path d=\"M12 8h.01\" />", "mail": "<path d=\"m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7\" /> <rect x=\"2\" y=\"4\" width=\"20\" height=\"16\" rx=\"2\" />", "calendar": "<path d=\"M8 2v3\" /> <path d=\"M16 2v3\" /> <rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" /> <path d=\"M3 9h18\" />", "corner-up-left": "<path d=\"M20 20v-7a4 4 0 0 0-4-4H4\" /> <path d=\"M9 14 4 9l5-5\" />", "chevron-down": "<path d=\"m6 9 6 6 6-6\" />", "smile": "<path d=\"M15 10V9\" /> <path d=\"M16.472 15a6 6 0 01-8.943 0\" /> <path d=\"M9 10V9\" /> <circle cx=\"12\" cy=\"12\" r=\"10\" />", "frown": "<path d=\"M15 10V9\" /> <path d=\"M9 10V9\" /> <path d=\"M9 16a5 5 0 016 0\" /> <circle cx=\"12\" cy=\"12\" r=\"10\" />", "pencil": "<path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\" /> <path d=\"m15 5 4 4\" />", "plus": "<path d=\"M5 12h14\" /> <path d=\"M12 5v14\" />", "history": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\" /> <path d=\"M3 3v5h5\" /> <path d=\"M12 7v5l4 2\" />", "phone": "<path d=\"M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384\" />", "upload": "<path d=\"M12 3v12\" /> <path d=\"m17 8-5-5-5 5\" /> <path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\" />", "search": "<path d=\"m21 21-4.34-4.34\" /> <circle cx=\"11\" cy=\"11\" r=\"8\" />", "lock": "<rect width=\"18\" height=\"11\" x=\"3\" y=\"11\" rx=\"2\" ry=\"2\" /> <path d=\"M7 11V7a5 5 0 0 1 10 0v4\" />", "ticket": "<path d=\"M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z\" /> <path d=\"M13 5v2\" /> <path d=\"M13 17v2\" /> <path d=\"M13 11v2\" />", "truck": "<path d=\"M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2\" /> <path d=\"M15 18H9\" /> <path d=\"M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14\" /> <circle cx=\"17\" cy=\"18\" r=\"2\" /> <circle cx=\"7\" cy=\"18\" r=\"2\" />", "file-check": "<path d=\"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z\" /> <path d=\"M14 2v5a1 1 0 0 0 1 1h5\" /> <path d=\"m9 15 2 2 4-4\" />", "file-clock": "<path d=\"M16 22h2a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v2.85\" /> <path d=\"M14 2v5a1 1 0 0 0 1 1h5\" /> <path d=\"M8 14v2.2l1.6 1\" /> <circle cx=\"8\" cy=\"16\" r=\"6\" />", "banknote": "<rect width=\"20\" height=\"12\" x=\"2\" y=\"6\" rx=\"2\" /> <circle cx=\"12\" cy=\"12\" r=\"2\" /> <path d=\"M6 12h.01M18 12h.01\" />", "calendar-days": "<path d=\"M8 2v3\" /> <path d=\"M16 2v3\" /> <rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" /> <path d=\"M3 9h18\" /> <path d=\"M8 13h.01\" /> <path d=\"M12 13h.01\" /> <path d=\"M16 13h.01\" /> <path d=\"M8 17h.01\" /> <path d=\"M12 17h.01\" /> <path d=\"M16 17h.01\" />", "list": "<path d=\"M3 5h.01\" /> <path d=\"M3 12h.01\" /> <path d=\"M3 19h.01\" /> <path d=\"M8 5h13\" /> <path d=\"M8 12h13\" /> <path d=\"M8 19h13\" />", "chevron-left": "<path d=\"m15 18-6-6 6-6\" />", "clipboard-check": "<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\" /> <path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\" /> <path d=\"m9 14 2 2 4-4\" />", "link": "<path d=\"M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71\" /> <path d=\"M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71\" />", "timer": "<line x1=\"10\" x2=\"14\" y1=\"2\" y2=\"2\" /> <line x1=\"12\" x2=\"15\" y1=\"14\" y2=\"11\" /> <circle cx=\"12\" cy=\"14\" r=\"8\" />", "globe": "<circle cx=\"12\" cy=\"12\" r=\"10\" /> <path d=\"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20\" /> <path d=\"M2 12h20\" />", "copy": "<rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\" /> <path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\" />", "sliders-horizontal": "<path d=\"M10 5H3\" /> <path d=\"M12 19H3\" /> <path d=\"M14 3v4\" /> <path d=\"M16 17v4\" /> <path d=\"M21 12h-9\" /> <path d=\"M21 19h-5\" /> <path d=\"M21 5h-7\" /> <path d=\"M8 10v4\" /> <path d=\"M8 12H3\" />", "chevron-up": "<path d=\"m18 15-6-6-6 6\" />"};
// Íconos Lucide (ISC) en línea: ya no hay que cargar ninguna librería externa.
// Íconos extra (Lucide, ISC) para el borrador automático y la clave de la API.
ICONOS_LUCIDE['sparkles'] = '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" /> <path d="M20 3v4" /> <path d="M22 5h-4" /> <path d="M4 17v2" /> <path d="M5 18H3" />';
ICONOS_LUCIDE['shield'] = '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />';
ICONOS_LUCIDE['corner-down-left'] = '<polyline points="9 10 4 15 9 20" /> <path d="M20 4v7a4 4 0 0 1-4 4H4" />';
ICONOS_LUCIDE['key-round'] = '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" /> <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />';
function iconoLucide(nombre, cls) {
  return `<svg class="lu${cls ? ' ' + cls : ''}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONOS_LUCIDE[nombre] || ''}</svg>`;
}
/* ---------------- Pedidos de insumos ----------------
   El técnico pide un insumo desde el servicio técnico; administración aprueba (Telegram, correo o acá),
   carga dónde se compra / costo / si está pago, y el técnico retira. El costo es solo de referencia:
   NO se convierte solo en costo del servicio (para no perder el margen). */
const INSUMO_ESTADOS = {
  pendiente: { label: 'Pendiente', cls: 'pe', ico: 'clock' },
  aprobado: { label: 'Aprobado', cls: 'ap', ico: 'circle-check' },
  listo_retirar: { label: 'Para retirar', cls: 'li', ico: 'map-pin' },
  retirado: { label: 'Retirado', cls: 're', ico: 'package' },
  rechazado: { label: 'Rechazado', cls: 'rz', ico: 'circle-x' },
};
const INSUMOS_CSS = `<style>
.ins-chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:700;padding:3px 9px;border-radius:20px;white-space:nowrap}.ins-chip .lu{width:13px;height:13px}
.ins-chip.pe{background:var(--stamp-amber-tint);color:var(--stamp-amber)}.ins-chip.ap{background:var(--stamp-green-tint);color:var(--stamp-green)}
.ins-chip.li{background:var(--brand-tint);color:var(--brand)}.ins-chip.re{background:var(--gray-tint);color:var(--ink-soft)}.ins-chip.rz{background:var(--stamp-red-tint);color:var(--stamp-red)}
.ins-urg{display:inline-flex;align-items:center;gap:4px;color:var(--stamp-red);font-size:12px;font-weight:700}.ins-urg .lu{width:13px;height:13px}
.ins-card{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--card);margin-bottom:8px}
.ins-box{background:var(--brand-tint);border-radius:8px;padding:10px 12px;margin-top:8px;font-size:13px}
.ins-seg{display:flex;border:1px solid var(--line-strong);border-radius:8px;overflow:hidden}.ins-seg button{flex:1;border:0;background:transparent;padding:8px;font:inherit;font-weight:700;font-size:13px;color:var(--ink-soft);cursor:pointer}
.ins-seg button.on{background:var(--ink);color:#fff}.ins-seg button.on.rojo{background:var(--stamp-red)}
.ins-lbl{display:block;font-size:11.5px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-soft);margin:12px 0 4px}
.ins-two{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}
.ins-tr{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 70px 112px 50px;gap:10px;align-items:center;padding:11px 12px;border-bottom:1px solid var(--line);cursor:pointer}
.ins-tr:last-child{border-bottom:0}.ins-tr.h{cursor:default;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-soft);font-weight:700;background:var(--paper)}
.ins-tr.sel{background:var(--brand-tint)}.ins-tr .t{font-weight:700;font-size:13.5px}.ins-tr .s{font-size:12.5px;color:var(--ink-soft)}
.ins-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:4px 0 14px}.ins-tabs button{border:1px solid var(--line-strong);background:var(--card);color:var(--ink-soft);border-radius:20px;padding:7px 13px;font:inherit;font-weight:700;font-size:13px;cursor:pointer}
.ins-tabs button.on{background:var(--ink);color:#fff;border-color:var(--ink)}.ins-tabs b{background:var(--stamp-red);color:#fff;border-radius:10px;font-size:11px;padding:1px 6px;margin-left:5px}
.ins-badge{background:var(--stamp-red);color:#fff;border-radius:10px;font-size:10.5px;font-weight:800;padding:1px 6px;margin-left:6px;line-height:1.4}
.ins-in{width:100%;box-sizing:border-box;font:inherit;font-size:14px;padding:9px 11px;border:1px solid var(--line-strong);border-radius:8px;background:var(--card);color:var(--ink)}.ins-in:focus{outline:2px solid var(--brand-tint);border-color:var(--brand)}
@media(min-width:881px){.ins-handle,.ins-dim{display:none}}
@media(max-width:900px){.ins-two{grid-template-columns:1fr}
.ins-list{background:none !important;border:0 !important;box-shadow:none !important;overflow:visible !important}
.ins-tr.h{display:none}
.ins-tr,.ins-tr.sel{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:5px 8px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:10px;border-bottom:1px solid var(--line)}
.ins-tr:last-child{border-bottom:1px solid var(--line)}
.ins-tr>:nth-child(1){grid-area:1/1}.ins-tr>:nth-child(4){grid-area:1/2}.ins-tr>:nth-child(2){grid-area:2/1/3/3;display:block}.ins-tr>:nth-child(3){display:none}.ins-tr>:nth-child(5){grid-area:3/1/4/3;display:block;text-align:left !important}
.ins-tr .t{font-size:15px}.ins-chip{padding:6px 11px;font-size:12.5px}
.ins-tabs{flex-wrap:nowrap;overflow-x:auto;margin:4px -16px 14px;padding:0 16px 2px;scrollbar-width:none}.ins-tabs::-webkit-scrollbar{display:none}
.ins-tabs button{flex:none;white-space:nowrap;padding:10px 15px;font-size:13.5px}.ins-tabs b{font-size:12px;padding:2px 7px}
.ins-dim{display:none}
.ins-det{display:none}
.ins-det.open{display:block;position:fixed;left:0;right:0;bottom:0;z-index:300;max-height:88vh;overflow-y:auto;background:var(--card);border-radius:22px 22px 0 0;padding:8px 4px calc(14px + env(safe-area-inset-bottom));box-shadow:0 -10px 30px rgba(0,0,0,.25);animation:sheetUp .22s ease}
.ins-det.open .card{border:0 !important;box-shadow:none !important;background:none !important}
.ins-det.open .ins-handle{display:block;width:44px;height:5px;border-radius:99px;background:var(--line-strong);margin:4px auto 4px;position:relative}.ins-det.open .ins-handle:before{content:"";position:absolute;left:-30px;right:-30px;top:-14px;bottom:-14px}
.ins-det.open .btn{min-height:46px}
.ins-dim.open{display:block;position:fixed;inset:0;z-index:299;background:rgba(10,20,40,.45)}}
</style>`;
function insumoMontoTxt(moneda, n) { return (moneda === 'USD' ? 'U$S ' : '$ ') + Number(n).toLocaleString('es-UY', { maximumFractionDigits: 2 }); }
function insumoHace(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 60) return `${m} min`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} d`;
}
function insumoChip(est) { const e = INSUMO_ESTADOS[est] || INSUMO_ESTADOS.pendiente; return `<span class="ins-chip ${e.cls}">${iconoLucide(e.ico)}${e.label}</span>`; }
function insumoBadgeHtml() { const n = state.insumosContador || 0; return `<span class="ins-badge" style="${n ? '' : 'display:none'}">${n}</span>`; }
async function cargarContadorInsumos() {
  try {
    const d = await api('GET', '/api/pedidos-insumos/contador');
    state.insumosContador = d.n;
    document.querySelectorAll('.ins-badge').forEach(el => { el.textContent = d.n; el.style.display = d.n ? '' : 'none'; });
  } catch (e) { /* el globito es solo un aviso: si falla, no molestamos */ }
}
async function cargarInsumos() {
  if (state.insumosCargando) return;
  state.insumosCargando = true;
  try {
    const d = await api('GET', '/api/pedidos-insumos');
    state.insumos = d.pedidos; state.insumosPuedeAprobar = d.puede_aprobar; state.insumosUsuarioId = d.usuario_id;
  } catch (e) { state.insumos = state.insumos || []; }
  state.insumosCargado = true; state.insumosCargando = false;
  const a = document.activeElement;
  if (!(a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName))) render();
  cargarContadorInsumos();
}
/* --- Desde el servicio técnico (celular del técnico) --- */
function renderInsumosServicio(s) {
  if (!state.insumosCargado) { cargarInsumos(); return `${INSUMOS_CSS}<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;"><div style="font-weight:600;font-size:14px;">📦 Insumos pedidos</div><div class="hint-text">Cargando…</div></div>`; }
  const mios = (state.insumos || []).filter(p => String(p.servicio_id) === String(s.id)).sort((a, b) => new Date(b.creado) - new Date(a.creado));
  const f = state.insumoForm && String(state.insumoForm.servicioId) === String(s.id) ? state.insumoForm : null;
  const tarjetas = mios.map(p => {
    let detalle = '';
    if (p.estado === 'pendiente') detalle = `<div class="hint-text" style="margin-top:4px;">Esperando que lo apruebe administración · <a href="#" onclick="insumoCancelar(${p.id});return false;" style="color:var(--stamp-red);">Cancelar pedido</a></div>`;
    else if (p.estado === 'aprobado') detalle = `<div class="hint-text" style="margin-top:4px;">Aprobado por ${escapeHtml(p.decidido_por_nombre || '')}. Administración está gestionando la compra; te avisamos cuando esté listo para retirar.</div>`;
    else if (p.estado === 'listo_retirar') detalle = `<div class="ins-box"><div style="color:var(--ink-soft)">Retirar en</div><div style="font-weight:800;font-size:14.5px;">${escapeHtml(p.compra_lugar || '—')}</div>${p.compra_direccion ? `<div style="color:var(--ink-soft)">${escapeHtml(p.compra_direccion)}</div>` : ''}${p.compra_costo != null ? `<div style="margin-top:6px;color:var(--ink-soft)">Monto pagado</div><div style="font-weight:800;font-size:18px;">${escapeHtml(insumoMontoTxt(p.compra_moneda, p.compra_costo))}</div>` : ''}<div class="ins-chip ap" style="margin-top:6px;">${iconoLucide('circle-check')}Pagado por administración</div></div>
      <button type="button" class="btn btn-primary" style="width:100%;margin-top:8px;" onclick="insumoRetirado(${p.id})">${iconoLucide('package')} Ya lo retiré</button>`;
    else if (p.estado === 'rechazado') detalle = `<div class="hint-text" style="margin-top:4px;color:var(--stamp-red);">Rechazado por ${escapeHtml(p.decidido_por_nombre || '')}${p.motivo_rechazo ? ': ' + escapeHtml(p.motivo_rechazo) : ''}</div>`;
    else if (p.estado === 'retirado') detalle = `<div class="hint-text" style="margin-top:4px;">Retirado${p.retirado_fecha ? ' · ' + fmtDateTime(p.retirado_fecha) : ''}</div>`;
    return `<div class="ins-card" ${p.estado === 'rechazado' ? 'style="background:var(--stamp-red-tint)"' : ''}><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><div style="font-weight:700;font-size:14px;">${escapeHtml(p.insumo)} × ${Number(p.cantidad)}</div>${insumoChip(p.estado)}</div>${p.urgencia === 'bloquea' ? `<div class="ins-urg">${iconoLucide('triangle-alert')}Bloquea el trabajo</div>` : ''}${detalle}</div>`;
  }).join('');
  const form = f ? `<div class="ins-card" style="border-color:var(--line-strong);">
    <label class="ins-lbl" style="margin-top:0;">¿Qué necesitás?</label><input type="text" class="ins-in" maxlength="200" placeholder="Ej: Teléfono IP Akuvox" value="${escapeHtml(f.insumo)}" oninput="insumoCampo('insumo', this.value)">
    <label class="ins-lbl">Cantidad</label><input type="number" class="ins-in" min="1" step="1" value="${escapeHtml(String(f.cantidad))}" oninput="insumoCampo('cantidad', this.value)">
    <label class="ins-lbl">Motivo (opcional)</label><textarea class="ins-in" rows="2" maxlength="500" placeholder="Ej: se quemó la fuente, no enciende" oninput="insumoCampo('motivo', this.value)">${escapeHtml(f.motivo)}</textarea>
    <label class="ins-lbl">Urgencia</label><div class="ins-seg"><button type="button" class="${f.urgencia === 'normal' ? 'on' : ''}" onclick="insumoUrgencia('normal')">Normal</button><button type="button" class="${f.urgencia === 'bloquea' ? 'on rojo' : ''}" onclick="insumoUrgencia('bloquea')">Bloquea el trabajo</button></div>
    <label class="ins-lbl">Foto (opcional)</label>
    ${f.foto ? `<img src="${f.foto}" alt="Foto del insumo" style="width:100%;max-height:200px;object-fit:contain;border-radius:8px;display:block;margin-bottom:6px;"><button type="button" class="btn btn-ghost" style="padding:4px 10px;font-size:12px;" onclick="insumoQuitarFoto()">Quitar foto</button>`
      : `<label class="btn btn-ghost" style="display:flex;justify-content:center;gap:6px;cursor:pointer;border-style:dashed;">${iconoLucide('camera')} Sacar o elegir foto<input type="file" accept="image/*" style="display:none;" onchange="insumoElegirFoto(this)"></label>`}
    <div style="display:flex;gap:8px;margin-top:14px;"><button type="button" class="btn btn-primary" style="flex:1;" onclick="insumoEnviar()">${iconoLucide('send')} Enviar pedido</button><button type="button" class="btn btn-ghost" onclick="insumoCerrarForm()">Cancelar</button></div>
    <div class="hint-text" style="text-align:center;margin-top:6px;">Se avisa a administración por Telegram y correo.</div></div>`
    : `<button type="button" class="btn btn-primary" style="width:100%;" onclick="insumoAbrirForm('${s.id}')">${iconoLucide('package')} Pedir insumo</button>`;
  return `${INSUMOS_CSS}<div style="border-top:1px solid var(--line);padding-top:14px;margin-bottom:14px;">
    <div style="font-weight:600;font-size:14px;margin-bottom:8px;">📦 Insumos pedidos</div>
    ${tarjetas || '<div class="hint-text" style="margin-bottom:8px;">Todavía no se pidió ningún insumo para este servicio.</div>'}${form}</div>`;
}
function insumoAbrirForm(servicioId) { state.insumoForm = { servicioId, insumo: '', cantidad: 1, motivo: '', urgencia: 'normal', foto: null }; render(); }
function insumoCerrarForm() { state.insumoForm = null; render(); }
function insumoCampo(k, v) { if (state.insumoForm) state.insumoForm[k] = v; }
function insumoUrgencia(u) { if (state.insumoForm) { state.insumoForm.urgencia = u; render(); } }
function insumoQuitarFoto() { if (state.insumoForm) { state.insumoForm.foto = null; render(); } }
function insumoFotoADataUrl(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1600 / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo leer la foto.')); };
    img.src = url;
  });
}
async function insumoElegirFoto(input) {
  const file = input.files && input.files[0]; if (!file || !state.insumoForm) return;
  try { state.insumoForm.foto = await insumoFotoADataUrl(file); render(); } catch (e) { showToast(e.message); }
}
async function insumoEnviar() {
  const f = state.insumoForm; if (!f) return;
  if (!String(f.insumo || '').trim()) { showToast('Escribí qué insumo necesitás.'); return; }
  try {
    await api('POST', `/api/servicios-tecnicos/${f.servicioId}/insumos`, { insumo: f.insumo, cantidad: f.cantidad, motivo: f.motivo, urgencia: f.urgencia, fotoDataUrl: f.foto });
    state.insumoForm = null; state.insumosCargado = false;
    await cargarInsumos();
    showToast('Pedido enviado a administración.');
  } catch (e) { showToast(e.message); }
}
async function insumoRetirado(id) {
  try { await api('POST', `/api/pedidos-insumos/${id}/retirado`); await cargarInsumos(); showToast('Marcado como retirado.'); } catch (e) { showToast(e.message); }
}
async function insumoCancelar(id) {
  if (!confirm('¿Cancelar este pedido de insumo?')) return;
  try { await api('DELETE', `/api/pedidos-insumos/${id}`); await cargarInsumos(); showToast('Pedido cancelado.'); } catch (e) { showToast(e.message); }
}
/* --- Pantalla "Pedidos de insumos" (administración y técnicos) --- */
const INSUMO_TABS = [['pendiente', 'Pendientes'], ['aprobado', 'Aprobados (para comprar)'], ['listo_retirar', 'Listos para retirar'], ['retirado', 'Retirados'], ['rechazado', 'Rechazados']];
function insumoCerrarSheet() { state.insumoSheet = false; state.insumoRechazando = null; render(); }
function insumoTab(t) { state.insumoTab = t; state.insumoSheet = false; state.insumoSelId = null; state.insumoRechazando = null; render(); }
function insumoSel(id) { state.insumoSheet = true; state.insumoSelId = id; state.insumoRechazando = null; render(); }
function insumoCompraDe(p) {
  if (!state.insumoCompra || state.insumoCompra.id !== p.id) {
    state.insumoCompra = { id: p.id, lugar: p.compra_lugar || '', direccion: p.compra_direccion || '', costo: p.compra_costo != null ? String(Number(p.compra_costo)) : '', moneda: p.compra_moneda || 'UYU', pagado: !!p.compra_pagado };
  }
  return state.insumoCompra;
}
function insumoCompraCampo(k, v) { if (state.insumoCompra) state.insumoCompra[k] = v; }
function insumoCompraPago(v) { if (state.insumoCompra) { state.insumoCompra.pagado = v; render(); } }
async function insumoGuardarCompra(id) {
  const c = state.insumoCompra; if (!c || c.id !== id) return;
  try {
    await api('PUT', `/api/pedidos-insumos/${id}/compra`, { lugar: c.lugar, direccion: c.direccion, costo: c.costo, moneda: c.moneda, pagado: c.pagado });
    state.insumoCompra = null; await cargarInsumos();
    showToast(c.pagado ? 'Guardado. Se avisó al técnico para que retire.' : 'Datos de compra guardados.');
  } catch (e) { showToast(e.message); }
}
async function insumoResolver(id, accion) {
  if (accion === 'rechazar' && state.insumoRechazando !== id) { state.insumoRechazando = id; state.insumoMotivoRech = ''; render(); return; }
  try {
    await api('POST', `/api/pedidos-insumos/${id}/decidir`, { accion, motivo: accion === 'rechazar' ? state.insumoMotivoRech : '' });
    state.insumoRechazando = null;
    if (window.innerWidth <= 880) { if (accion === 'aprobar') { state.insumoTab = 'aprobado'; state.insumoSelId = id; state.insumoSheet = true; } else state.insumoSheet = false; }
    await cargarInsumos();
    showToast(accion === 'aprobar' ? 'Aprobado. Cargá ahora los datos de compra.' : 'Rechazado. Se avisó al técnico.');
  } catch (e) { showToast(e.message); await cargarInsumos(); }
}
function renderInsumosModulo() {
  if (!state.insumosCargado) { cargarInsumos(); return `${INSUMOS_CSS}<div class="page-head"><div><h1>Pedidos de insumos</h1></div></div><div class="empty-state cargando">Cargando…</div>`; }
  const lista = (state.insumos || []);
  const tab = state.insumoTab || 'pendiente';
  const cuenta = e => lista.filter(p => p.estado === e).length;
  // Número rojo en la pestaña que le toca a cada uno: quien aprueba ve "Pendientes" (por aprobar) y
  // "Aprobados" (falta cargar la compra); el técnico ve "Listos para retirar" de sus propios pedidos.
  const cuentaAviso = k => {
    if (k === 'pendiente' || (k === 'aprobado' && state.insumosPuedeAprobar)) return cuenta(k);
    if (k === 'listo_retirar' && !state.insumosPuedeAprobar) return lista.filter(p => p.estado === k && p.pedido_por === state.insumosUsuarioId).length;
    return 0;
  };
  const filas = lista.filter(p => p.estado === tab);
  const sel = filas.find(p => p.id === state.insumoSelId) || filas[0] || null;
  const tabs = INSUMO_TABS.map(([k, n]) => `<button type="button" class="${tab === k ? 'on' : ''}" onclick="insumoTab('${k}')">${n}${cuentaAviso(k) ? `<b>${cuentaAviso(k)}</b>` : ''}</button>`).join('');
  const tabla = filas.length ? `<div class="ins-tr h"><div>Insumo</div><div>Cliente / servicio</div><div>Pidió</div><div>Estado</div><div style="text-align:right">Hace</div></div>
    ${filas.map(p => `<div class="ins-tr ${sel && sel.id === p.id ? 'sel' : ''}" onclick="insumoSel(${p.id})"><div><div class="t">${escapeHtml(p.insumo)} × ${Number(p.cantidad)}</div>${p.urgencia === 'bloquea' ? `<div class="ins-urg">${iconoLucide('triangle-alert')}Bloquea el trabajo</div>` : ''}</div>
      <div><div class="t" style="font-size:13px;">${escapeHtml(p.cliente_nombre || '—')}</div><div class="s">${escapeHtml(p.servicio_titulo || '')}</div></div>
      <div style="font-size:13px;">${escapeHtml(String(p.pedido_por_nombre || '').split(' ')[0])}</div><div>${insumoChip(p.estado)}</div><div class="s" style="text-align:right;">${insumoHace(p.creado)}</div></div>`).join('')}`
    : `<div class="empty-state" style="padding:30px;">No hay pedidos en esta pestaña.</div>`;
  return `${INSUMOS_CSS}<div class="page-head"><div><h1>Pedidos de insumos</h1><div class="sub">Lo que piden los técnicos y qué falta comprar o retirar</div></div></div>
    <div class="ins-tabs">${tabs}</div>
    <div class="ins-two"><div class="card ins-list" style="padding:0;overflow:hidden;">${tabla}</div>${sel ? `<div class="ins-dim ${state.insumoSheet ? 'open' : ''}" onclick="insumoCerrarSheet()"></div><div class="ins-det ${state.insumoSheet ? 'open' : ''}"><div class="ins-handle" onclick="insumoCerrarSheet()"></div>${renderInsumoDetalle(sel)}</div>` : ''}</div>`;
}
function renderInsumoDetalle(p) {
  const puede = !!state.insumosPuedeAprobar;
  const linea = (t, n) => n ? `<div style="font-size:12.5px;color:var(--ink-soft);margin-top:3px;">${t}: <b style="color:var(--ink)">${escapeHtml(n)}</b></div>` : '';
  let accion = '';
  if (p.estado === 'pendiente') {
    if (!puede) accion = `<div class="hint-text" style="margin-top:12px;">Esperando que lo apruebe administración.</div>`;
    else if (state.insumoRechazando === p.id) accion = `<label class="ins-lbl">Motivo del rechazo (opcional)</label><input type="text" class="ins-in" maxlength="300" placeholder="Ej: ya hay uno en el depósito" value="${escapeHtml(state.insumoMotivoRech || '')}" oninput="state.insumoMotivoRech=this.value">
      <div style="display:flex;gap:8px;margin-top:10px;"><button type="button" class="btn btn-danger" style="flex:1;" onclick="insumoResolver(${p.id},'rechazar')">${iconoLucide('x')} Confirmar rechazo</button><button type="button" class="btn btn-ghost" onclick="state.insumoRechazando=null;render()">Volver</button></div>`;
    else accion = `<div style="display:flex;gap:8px;margin-top:14px;"><button type="button" class="btn btn-primary" style="flex:1;background:var(--stamp-green);" onclick="insumoResolver(${p.id},'aprobar')">${iconoLucide('check')} Aprobar</button><button type="button" class="btn btn-danger" style="flex:1;" onclick="insumoResolver(${p.id},'rechazar')">${iconoLucide('x')} Rechazar</button></div>`;
  } else if ((p.estado === 'aprobado' || p.estado === 'listo_retirar') && puede) {
    const c = insumoCompraDe(p);
    accion = `<div style="border-top:1px solid var(--line);margin-top:14px;padding-top:4px;"><div style="font-weight:700;margin-top:10px;">Datos de compra</div>
      <label class="ins-lbl">Dónde se compra</label><input type="text" class="ins-in" maxlength="200" placeholder="Ej: Telecom Uruguay" value="${escapeHtml(c.lugar)}" oninput="insumoCompraCampo('lugar', this.value)">
      <label class="ins-lbl">Dirección / cómo retirar</label><input type="text" class="ins-in" maxlength="300" placeholder="Dirección, a quién preguntar, horario" value="${escapeHtml(c.direccion)}" oninput="insumoCompraCampo('direccion', this.value)">
      <div style="display:flex;gap:8px;"><div style="flex:1;"><label class="ins-lbl">Costo</label><input type="number" class="ins-in" min="0" step="0.01" value="${escapeHtml(c.costo)}" oninput="insumoCompraCampo('costo', this.value)"></div>
      <div style="width:96px;"><label class="ins-lbl">Moneda</label><select class="ins-in" onchange="insumoCompraCampo('moneda', this.value)"><option value="UYU" ${c.moneda === 'UYU' ? 'selected' : ''}>$ UYU</option><option value="USD" ${c.moneda === 'USD' ? 'selected' : ''}>U$S</option></select></div></div>
      <label class="ins-lbl">Pago</label><div class="ins-seg"><button type="button" class="${!c.pagado ? 'on rojo' : ''}" onclick="insumoCompraPago(false)">Pendiente</button><button type="button" class="${c.pagado ? 'on' : ''}" onclick="insumoCompraPago(true)">Pagado</button></div>
      <button type="button" class="btn btn-primary" style="width:100%;margin-top:12px;" onclick="insumoGuardarCompra(${p.id})">${iconoLucide('send')} ${c.pagado ? 'Guardar y avisar al técnico' : 'Guardar'}</button>
      <div class="hint-text" style="margin-top:6px;">El monto es solo de referencia: <b>no se carga como costo del servicio</b>. Lo usás al armar el presupuesto con tu margen.</div></div>`;
  } else if (p.estado === 'aprobado' || p.estado === 'listo_retirar') {
    accion = p.estado === 'listo_retirar'
      ? `<div class="ins-box"><div style="font-weight:800">${escapeHtml(p.compra_lugar || '')}</div>${p.compra_direccion ? `<div>${escapeHtml(p.compra_direccion)}</div>` : ''}${p.compra_costo != null ? `<div style="margin-top:4px;font-weight:800">${escapeHtml(insumoMontoTxt(p.compra_moneda, p.compra_costo))}</div>` : ''}</div>${(p.pedido_por === state.insumosUsuarioId) ? `<button type="button" class="btn btn-primary" style="width:100%;margin-top:8px;" onclick="insumoRetirado(${p.id})">${iconoLucide('package')} Ya lo retiré</button>` : ''}`
      : `<div class="hint-text" style="margin-top:12px;">Administración está gestionando la compra.</div>`;
  } else if (p.estado === 'rechazado') {
    accion = `<div class="hint-text" style="margin-top:12px;color:var(--stamp-red);">Rechazado por ${escapeHtml(p.decidido_por_nombre || '')}${p.motivo_rechazo ? ': ' + escapeHtml(p.motivo_rechazo) : ''}</div>`;
  } else if (p.estado === 'retirado') {
    accion = `<div class="ins-box">${p.compra_lugar ? escapeHtml(p.compra_lugar) : ''}${p.compra_costo != null ? ` · <b>${escapeHtml(insumoMontoTxt(p.compra_moneda, p.compra_costo))}</b>` : ''}</div>`;
  }
  const cronologia = `<div style="margin-top:12px;font-size:12.5px;color:var(--ink-soft);">
    <div>Pedido · ${fmtDateTime(p.creado)}</div>${p.decidido_fecha ? `<div>${p.estado === 'rechazado' ? 'Rechazado' : 'Aprobado'} · ${fmtDateTime(p.decidido_fecha)} · ${escapeHtml(p.decidido_por_nombre || '')}</div>` : ''}${p.listo_fecha ? `<div>Listo para retirar · ${fmtDateTime(p.listo_fecha)}</div>` : ''}${p.retirado_fecha ? `<div>Retirado · ${fmtDateTime(p.retirado_fecha)}</div>` : ''}</div>`;
  return `<div class="card" style="padding:16px;"><div style="font-weight:800;font-size:16px;">${escapeHtml(p.insumo)} × ${Number(p.cantidad)}</div>
    <div style="font-size:12.5px;color:var(--ink-soft);">Pedido #P-${String(p.id).padStart(4, '0')} · ${escapeHtml(p.pedido_por_nombre || '')}</div>
    <label class="ins-lbl">Cliente / servicio</label><div style="font-weight:700">${escapeHtml(p.cliente_nombre || '—')}</div><div style="font-size:12.5px;color:var(--ink-soft);">${escapeHtml(p.servicio_titulo || '')}</div>
    ${p.motivo ? `<label class="ins-lbl">Motivo</label><div>${escapeHtml(p.motivo)}</div>` : ''}
    ${p.urgencia === 'bloquea' ? `<div class="ins-urg" style="margin-top:8px;">${iconoLucide('triangle-alert')}Bloquea el trabajo</div>` : ''}
    ${p.tiene_foto ? `<label class="ins-lbl">Foto</label><a href="/api/pedidos-insumos/${p.id}/foto" target="_blank" rel="noopener"><img src="/api/pedidos-insumos/${p.id}/foto" alt="Foto del insumo" style="width:100%;max-height:200px;object-fit:cover;border-radius:8px;display:block;"></a>` : ''}
    ${accion}${cronologia}</div>`;
}

const NAV_ST_SUBVISTAS = ['servicio-tecnico', 'calendario', 'pedidos-insumos'];
function toggleStMenu() {
  if (sidebarColapsado) { go('servicio-tecnico'); return; }
  state.stMenuAbierto = !state.stMenuAbierto; render();
}
const NAV_DOC_SUBVISTAS = ['documentos', 'documentos-edificio'];
function toggleDocMenu() {
  if (sidebarColapsado) { go('documentos'); return; }
  state.docMenuAbierto = !state.docMenuAbierto; render();
}
function navItems(activeView) {
  if (activeView === 'obra') activeView = 'obras';
  const items = [
    { v: 'dashboard', label: 'Tickets', ico: iconoLucide('inbox') }, { v: 'reservas', label: 'Reservas', ico: iconoLucide('calendar-check') },
    { v: 'grupos', label: 'Clientes', ico: iconoLucide('users') },
    { v: '__docs' },
    { v: 'newsletter', label: 'Newsletter', ico: iconoLucide('newspaper') },
    { v: 'tags', label: 'Tags', ico: iconoLucide('tag') },
  ];
  if (currentUser().acceso_obras) items.push({ v: 'obras', label: 'Obras', ico: iconoLucide('hard-hat') });
  if (currentUser().es_superadmin) items.push({ v: 'estadisticas', label: 'Estadísticas', ico: iconoLucide('chart-column') });
  // "Documentos" es un desplegable con "Documentos Tipo" y "Documentos edificio".
  const docAbierto = state.docMenuAbierto || NAV_DOC_SUBVISTAS.includes(activeView);
  const docSub = [
    { v: 'documentos', label: 'Documentos Tipo', ico: iconoLucide('file-text') },
    { v: 'documentos-edificio', label: 'Documentos edificio', ico: iconoLucide('building-2') },
  ];
  const docBtn = `<button class="nav-btn nav-btn-config ${docAbierto ? 'open' : ''} ${NAV_DOC_SUBVISTAS.includes(activeView) ? 'active' : ''}" onclick="toggleDocMenu()" title="Documentos"><span class="ico">${iconoLucide('folder-open')}</span><span class="nav-btn-label">Documentos</span><span class="nav-btn-chev">${iconoLucide('chevron-right')}</span></button>
    <div class="nav-submenu ${docAbierto ? 'open' : ''}">
      ${docSub.map(it => `<button class="nav-subbtn ${activeView === it.v ? 'active' : ''}" onclick="go('${it.v}')" title="${it.label}"><span class="ico">${it.ico}</span><span class="nav-btn-label">${it.label}</span></button>`).join('')}
    </div>`;
  const btnNav = it => it.v === '__docs' ? docBtn : `<button class="nav-btn ${activeView === it.v ? 'active' : ''}" onclick="go('${it.v}')" title="${it.label}"><span class="ico">${it.ico}</span><span class="nav-btn-label">${it.label}</span></button>`;
  // "Dep. Técnico" es un desplegable (como Configuración) que va justo después de "Documentos".
  const stAbierto = state.stMenuAbierto || NAV_ST_SUBVISTAS.includes(activeView);
  const stSub = [
    { v: 'servicio-tecnico', label: 'Servicios Técnicos', ico: iconoLucide('wrench') },
    { v: 'calendario', label: 'Domótica', ico: iconoLucide('house') },
    { v: 'pedidos-insumos', label: 'Pedidos de insumos', ico: iconoLucide('package'), badge: true },
  ];
  const stBtn = `<button class="nav-btn nav-btn-config ${stAbierto ? 'open' : ''} ${NAV_ST_SUBVISTAS.includes(activeView) ? 'active' : ''}" onclick="toggleStMenu()" title="Dep. Técnico"><span class="ico">${iconoLucide('wrench')}</span><span class="nav-btn-label">Dep. Técnico</span>${insumoBadgeHtml()}<span class="nav-btn-chev">${iconoLucide('chevron-right')}</span></button>
    <div class="nav-submenu ${stAbierto ? 'open' : ''}">
      ${stSub.map(it => `<button class="nav-subbtn ${activeView === it.v ? 'active' : ''}" onclick="go('${it.v}')" title="${it.label}"><span class="ico">${it.ico}</span><span class="nav-btn-label">${it.label}</span>${it.badge ? insumoBadgeHtml() : ''}</button>`).join('')}
    </div>`;
  const idxDoc = items.findIndex(it => it.v === '__docs');
  const botonesPrincipales = items.slice(0, idxDoc + 1).map(btnNav).join('') + stBtn + items.slice(idxDoc + 1).map(btnNav).join('');

  // "Configuración" se abre solo si ya estás parado en alguna de sus subvistas, o si lo abriste a mano.
  const abierto = state.configMenuAbierto || NAV_CONFIG_SUBVISTAS.includes(activeView);
  const subItems = [
    { v: 'configuracion', label: 'General', ico: iconoLucide('settings') },
    { v: 'usuarios', label: 'Usuarios', ico: iconoLucide('users') },
    { v: 'perfil', label: 'Mi perfil', ico: iconoLucide('user') },
    { v: 'automatizaciones', label: 'Automatizaciones', ico: iconoLucide('zap') },
    { v: 'respuestas', label: 'Respuestas', ico: iconoLucide('message-square') },
  ];
  const configBtn = `<button class="nav-btn nav-btn-config ${abierto ? 'open' : ''} ${NAV_CONFIG_SUBVISTAS.includes(activeView) ? 'active' : ''}" onclick="toggleConfigMenu()" title="Configuración"><span class="ico">${iconoLucide('settings')}</span><span class="nav-btn-label">Configuración</span><span class="nav-btn-chev">${iconoLucide('chevron-right')}</span></button>
    <div class="nav-submenu ${abierto ? 'open' : ''}">
      ${subItems.map(it => `<button class="nav-subbtn ${activeView === it.v ? 'active' : ''}" onclick="go('${it.v}')" title="${it.label}"><span class="ico">${it.ico}</span><span class="nav-btn-label">${it.label}</span></button>`).join('')}
    </div>`;

  // Solo el Superadmin ve el menú completo de Configuración; el resto únicamente "Mi perfil".
  if (!currentUser().es_superadmin) return botonesPrincipales + btnNav({ v: 'perfil', label: 'Mi perfil', ico: iconoLucide('user') });
  return botonesPrincipales + configBtn;
}
// Barra inferior (celular): solo los accesos más usados + "Más" con el resto, para que no queden
// 13+ botones apretados en una sola fila ilegible. El resto del menú completo vive en el modal
// "menu-movil" (ver renderMenuMovilModal).
const NAV_ITEMS_BOTTOM_PRINCIPALES = ['dashboard', 'grupos', 'servicio-tecnico', 'calendario', 'pedidos-insumos', 'reservas'];
function navItemsBottom(activeView) {
  const todos = [
    { v: 'dashboard', label: 'Tickets', ico: iconoLucide('inbox') }, { v: 'grupos', label: 'Clientes', ico: iconoLucide('users') },
    { v: 'servicio-tecnico', label: 'Dep. Técnico', ico: iconoLucide('wrench') }, { v: 'reservas', label: 'Reservas', ico: iconoLucide('calendar-check') },
  ];
  const enMenuMovil = NAV_ITEMS_BOTTOM_PRINCIPALES.includes(activeView) ? false : true;
  const botonesPrincipales = todos.map(it => `<button class="nav-btn ${(activeView === it.v || (it.v === 'servicio-tecnico' && (activeView === 'calendario' || activeView === 'pedidos-insumos'))) ? 'active' : ''}" onclick="${it.v === 'servicio-tecnico' ? 'openMenuDepTecnico()' : `go('${it.v}')`}"><span class="ico">${it.ico}</span><span>${it.label}</span></button>`).join('');
  return `${botonesPrincipales}<button class="nav-btn ${enMenuMovil ? 'active' : ''}" onclick="openMenuMovil()"><span class="ico">&#8942;</span><span>Más</span></button>`;
}
function openMenuDocumentos() { abrirSheet('menu-documentos'); }
function renderMenuDocumentosModal() {
  const view = state.view;
  const items = [
    { v: 'documentos', label: 'Documentos Tipo', ico: iconoLucide('file-text') },
    { v: 'documentos-edificio', label: 'Documentos edificio', ico: iconoLucide('building-2') }
  ];
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <button type="button" class="sheet-back" onclick="sheetVolver()">${iconoLucide('chevron-left')} Volver</button>
    <h2>Documentos</h2>
    <div style="display:flex;flex-direction:column;gap:2px;margin-top:4px;">
      ${items.map(it => `<button class="nav-btn ${view === it.v ? 'active' : ''}" style="color:var(--ink);justify-content:flex-start;" onclick="irDesdeMenuMovil('${it.v}')"><span class="ico" style="background:var(--gray-tint);">${it.ico}</span><span>${it.label}</span></button>`).join('')}
    </div>
  </div></div>`;
}
function openMenuConfig() { abrirSheet('menu-config'); }
function renderMenuConfigModal() {
  const view = state.view;
  const items = [
    { v: 'configuracion', label: 'General', ico: iconoLucide('settings') },
    { v: 'usuarios', label: 'Usuarios', ico: iconoLucide('users') },
    { v: 'perfil', label: 'Mi perfil', ico: iconoLucide('user') },
    { v: 'automatizaciones', label: 'Automatizaciones', ico: iconoLucide('zap') },
    { v: 'respuestas', label: 'Respuestas', ico: iconoLucide('message-square') }
  ];
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <button type="button" class="sheet-back" onclick="sheetVolver()">${iconoLucide('chevron-left')} Volver</button>
    <h2>Configuración</h2>
    <div style="display:flex;flex-direction:column;gap:2px;margin-top:4px;">
      ${items.map(it => `<button class="nav-btn ${view === it.v ? 'active' : ''}" style="color:var(--ink);justify-content:flex-start;" onclick="irDesdeMenuMovil('${it.v}')"><span class="ico" style="background:var(--gray-tint);">${it.ico}</span><span>${it.label}</span></button>`).join('')}
    </div>
  </div></div>`;
}
function openMenuDepTecnico() { abrirSheet('menu-dep-tecnico'); }
function renderMenuDepTecnicoModal() {
  const view = state.view;
  const items = [
    { v: 'servicio-tecnico', label: 'Servicios Técnicos', ico: iconoLucide('wrench') },
    { v: 'calendario', label: 'Domótica', ico: iconoLucide('house') },
    { v: 'pedidos-insumos', label: 'Pedidos de insumos', ico: iconoLucide('package') }
  ];
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <h2>Dep. Técnico</h2>
    <div style="display:flex;flex-direction:column;gap:2px;margin-top:4px;">
      ${items.map(it => `<button class="nav-btn ${view === it.v ? 'active' : ''}" style="color:var(--ink);justify-content:flex-start;" onclick="irDesdeMenuMovil('${it.v}')"><span class="ico" style="background:var(--gray-tint);">${it.ico}</span><span>${it.label}</span></button>`).join('')}
    </div>
  </div></div>`;
}
function openMenuCliente(id) { state.menuClienteId = id; abrirSheet('menu-cliente'); }
function renderMenuClienteModal() {
  const id = state.menuClienteId;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
      <button class="btn btn-ghost" style="min-height:50px;font-size:15px;" onclick="salirDeSheets(() => openEditarGrupoModal('${id}'))">${iconoLucide('pencil')} Editar cliente</button>
      <button class="btn btn-danger" style="min-height:50px;font-size:15px;" onclick="salirDeSheets(() => deleteGrupo('${id}'))">${iconoLucide('trash-2')} Eliminar cliente</button>
    </div></div></div>`;
}
function openMenuMovil() { abrirSheet('menu-movil'); }
function irDesdeMenuMovil(view) { salirDeSheets(() => go(view)); }
function renderMenuMovilModal() {
  const items = [
    { sub: 'documentos', label: 'Documentos', ico: iconoLucide('folder-open') },
    { v: 'newsletter', label: 'Newsletter', ico: iconoLucide('newspaper') }, { v: 'tags', label: 'Tags', ico: iconoLucide('tag') },
  ];
  if (currentUser().acceso_obras) items.push({ v: 'obras', label: 'Obras', ico: iconoLucide('hard-hat') });
  if (currentUser().es_superadmin) items.push({ v: 'estadisticas', label: 'Estadísticas', ico: iconoLucide('chart-column') });
  if (currentUser().es_superadmin) items.push({ sub: 'config', label: 'Configuración', ico: iconoLucide('settings') });
  else items.push({ v: 'perfil', label: 'Mi perfil', ico: iconoLucide('user') });
  const esOscuro = document.documentElement.getAttribute('data-theme') === 'dark';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <h2>Más opciones</h2>
    <div style="display:flex;flex-direction:column;gap:2px;margin-top:4px;">
      <button class="nav-btn" style="color:var(--ink);justify-content:flex-start;" onclick="toggleTema()"><span class="ico" style="background:var(--gray-tint);">${esOscuro ? '&#9728;' : '&#127769;'}</span><span>Modo ${esOscuro ? 'claro' : 'oscuro'}</span></button>
      ${items.map(it => it.sub
        ? `<button class="nav-btn" style="color:var(--ink);justify-content:flex-start;" onclick="${it.sub === 'config' ? 'openMenuConfig()' : 'openMenuDocumentos()'}"><span class="ico" style="background:var(--gray-tint);">${it.ico}</span><span>${it.label}</span><span style="margin-left:auto;display:inline-flex;color:var(--ink-soft);">${iconoLucide('chevron-right')}</span></button>`
        : `<button class="nav-btn" style="color:var(--ink);justify-content:flex-start;" onclick="irDesdeMenuMovil('${it.v}')"><span class="ico" style="background:var(--gray-tint);">${it.ico}</span><span>${it.label}</span></button>`).join('')}
      <button class="nav-btn" style="color:var(--stamp-red);justify-content:flex-start;" onclick="logout()"><span class="ico" style="background:var(--gray-tint);">&#8630;</span><span>Cerrar sesión</span></button>
    </div>
  </div></div>`;
}
function renderShell(inner) {
  const u = currentUser();
  return `
  <style>
    /* Tarjetas de totales del dashboard de Reporte mensual (Servicio Técnico). */
    /* Mismo estilo "vidrio sobre azul marino" del panel de Estadísticas, aplicado acá también.
       El fondo degradé de .kpi-panel va acá (en el <style> global) y no solo en Estadísticas, porque
       esta página lo necesita también — si no, el panel queda transparente y el texto blanco no se ve. */
    .kpi-panel{background:linear-gradient(135deg,#0A1830 0%,#16345F 55%,#0F2A4D 100%);border-radius:14px;padding:20px;}
    @media print { .kpi-panel{ background:#fff !important; } }
    .stat-card{background:rgba(255,255,255,.08);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.16);border-radius:14px;padding:14px 18px;min-width:180px;flex:1;box-shadow:0 14px 28px -14px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.12);}
    .stat-card-label{font-size:12px;color:#AEC0DE;margin-bottom:6px;}
    .stat-card-value{font-size:22px;font-weight:700;color:#fff;}
    @media print { .kpi-panel.stat-cards{ background:#fff !important; } .stat-card{ background:#fff !important; box-shadow:none !important; border:1px solid #ddd !important; } .stat-card-label{ color:var(--muted,#6b7280) !important; } .stat-card-value{ color:var(--ink) !important; } }
    /* Arreglo: el menú lateral usaba "position: sticky", que se "despega" de su lugar cerca del
       final de una página muy larga (como la bandeja de Tickets, con hasta 20 tickets por página).
       Con "fixed" queda anclado a la pantalla siempre, sin importar cuánto scroll tenga el contenido. */
    @media (min-width: 881px) {
      .sidebar { position: fixed !important; top: 0; left: 0; height: 100vh; overflow-y: auto; }
      .main { margin-left: 220px; }
    }
    /* Rediseño del menú lateral: degradé oscuro, borde con brillo animado, ítems tipo "pill" con
       badge circular para el ícono, indicador activo con degradé + glow, avatar de usuario. */
    .sidebar{background:linear-gradient(190deg,#0A1830 0%,#0F2A4D 55%,#132F5C 100%);position:relative;box-shadow:2px 0 24px rgba(0,0,0,.25);}
    .sidebar::after{content:'';position:absolute;top:0;right:0;width:1px;height:100%;background:linear-gradient(180deg,transparent,rgba(61,126,240,.55),transparent);}
    .sidebar .brand-mark{position:relative;padding-bottom:16px;margin-bottom:14px;flex-direction:column;align-items:flex-start;gap:8px;}
    .sidebar .brand-mark::after{content:'';position:absolute;left:0;right:0;bottom:0;height:1px;background:linear-gradient(90deg,rgba(255,255,255,.22),transparent);}
    .sidebar .brand-mark .name{letter-spacing:.05em;font-size:11px;white-space:normal;line-height:1.4;width:100%;transition:opacity .15s ease;}
    .sidebar nav{gap:4px;}

    /* Menú colapsado a solo iconos. El botón usa flechas «/» (no el mismo símbolo que el ícono de
       Tickets) para que no se confundan estando uno arriba del otro. El logo con el nombre "BORCAM"
       se oculta al colapsar (si no, queda recortado feo en un espacio tan angosto) y en su lugar
       queda solo el botón, centrado. */
    .sidebar{width:230px;flex:none;transition:width .2s ease;overflow-x:hidden;}
    .sidebar.collapsed{width:78px;}
    @media (min-width: 881px) { .sidebar.collapsed + .main{margin-left:78px;} }
    .brand-mark{position:relative;}
    .sidebar-collapse-toggle{position:absolute;top:0;right:0;border:none;background:rgba(255,255,255,.1);color:#fff;width:26px;height:26px;border-radius:7px;font-size:13px;cursor:pointer;flex:none;display:flex;align-items:center;justify-content:center;transition:background .15s ease;}
    .sidebar-collapse-toggle:hover{background:rgba(255,255,255,.2);}
    .sidebar:not(.collapsed) .brand-mark{padding-right:32px;}
    .sidebar.collapsed .brand-mark{display:flex;align-items:center;justify-content:center;min-height:26px;}
    .sidebar.collapsed .brand-mark .logo-img,.sidebar.collapsed .brand-mark .name{display:none;}
    .sidebar.collapsed .brand-mark::after{display:none;}
    .sidebar.collapsed .sidebar-collapse-toggle{position:static;}
    .sidebar.collapsed .nav-btn-label,.sidebar.collapsed .who-text{display:none;}
    /* La fila de "quién soy" (avatar + botón de modo oscuro) no entra lado a lado en el ancho
       colapsado, así que ahí se apilan uno arriba del otro en vez de desbordar con scrollbar. */
    .sidebar.collapsed .who{flex-direction:column;justify-content:center;gap:8px;padding:4px 0 12px;}
    .sidebar.collapsed .sidebar-theme-toggle{margin-left:0;}
    .sidebar.collapsed .nav-btn{justify-content:center;padding:9px;}
    .nav-btn{position:relative;border-radius:10px;padding:9px 12px 9px 10px;transition:background .15s ease,color .15s ease,transform .15s ease;}
    .nav-btn .ico{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:8px;background:rgba(255,255,255,.06);font-size:13px;flex:none;transition:background .15s ease,transform .15s ease;}
    .nav-btn:hover{background:rgba(255,255,255,.08);color:#fff;transform:translateX(2px);}
    .nav-btn:hover .ico{background:rgba(255,255,255,.14);transform:scale(1.06);}
    .nav-btn.active{background:linear-gradient(90deg,var(--brand) 0%,var(--brand-2) 130%);color:#fff;box-shadow:0 4px 14px -2px rgba(30,86,199,.55);}
    .nav-btn.active .ico{background:rgba(255,255,255,.22);}
    .nav-btn.active::before{content:'';position:absolute;left:-14px;top:50%;transform:translateY(-50%);width:4px;height:22px;border-radius:0 4px 4px 0;background:#fff;box-shadow:0 0 10px 2px rgba(255,255,255,.6);}

    /* Desplegable de "Configuración": agrupa Usuarios, Mi perfil y Automatizaciones para que no
       ocupen renglón propio en el menú principal. */
    .nav-btn-chev{margin-left:auto;font-size:9px;opacity:.65;transition:transform .15s ease;flex:none;}
    .nav-btn-config.open .nav-btn-chev{transform:rotate(90deg);}
    .nav-submenu{overflow:hidden;max-height:0;transition:max-height .2s ease;}
    .nav-submenu.open{max-height:260px;}
    .nav-subbtn{display:flex;align-items:center;gap:10px;width:100%;border:none;background:none;border-radius:8px;padding:7px 12px 7px 34px;font-size:12.5px;font-weight:600;color:#AEC0DE;transition:background .15s ease,color .15s ease;margin-bottom:2px;cursor:pointer;text-align:left;}
    .nav-subbtn:hover{background:rgba(255,255,255,.07);color:#fff;}
    .nav-subbtn.active{background:rgba(61,126,240,.28);color:#fff;}
    .nav-subbtn .ico{display:inline-flex;align-items:center;justify-content:center;width:18px;font-size:11px;flex:none;}
    .lu{width:16px;height:16px;flex:none;display:block;}
    .nav-subbtn .ico .lu{width:14px;height:14px;}
    .nav-btn-chev .lu{width:12px;height:12px;}
    .bottomnav .nav-btn .ico .lu{width:20px;height:20px;}
    .modal .nav-btn .ico .lu{width:16px;height:16px;}
    .sidebar.collapsed .nav-submenu,.sidebar.collapsed .nav-btn-chev{display:none;}
    .sidebar-foot{border-top-color:rgba(255,255,255,.1);}
    .sidebar-foot .who{display:flex;align-items:center;gap:10px;padding:4px 4px 12px;}
    .sidebar-avatar{width:34px;height:34px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-family:var(--font-display);font-weight:600;font-size:13px;color:#fff;background:linear-gradient(135deg,var(--brand-2),#8B5CF6);box-shadow:0 0 0 2px rgba(255,255,255,.15);overflow:hidden;}
    .sidebar-avatar img,.dash-profile-avatar img,.perfil-avatar img{width:100%;height:100%;border-radius:50%;object-fit:cover;}
    .sidebar-foot .who-text strong{display:block;color:#fff;font-size:13.5px;}
    .sidebar-foot .who-text{font-size:12px;color:#8FAAD4;}
    .sidebar-theme-toggle{margin-left:auto;flex:none;width:30px;height:30px;border-radius:50%;border:none;background:rgba(255,255,255,.08);color:#EDF3FF;font-size:14px;display:flex;align-items:center;justify-content:center;transition:background .15s ease,transform .15s ease;}
    .sidebar-theme-toggle:hover{background:rgba(255,255,255,.18);transform:scale(1.06);}

    /* Sistema de diseño general (aplica a toda la app: botones, etiquetas, sello del número de
       ticket) — degradés + sombra tipo "3D" y animaciones sutiles al interactuar. */
    .card{border-radius:16px !important;box-shadow:0 1px 2px rgba(15,42,77,.05),0 4px 14px -10px rgba(15,42,77,.15) !important;transition:box-shadow .15s ease,transform .15s ease;}
    .card:hover{box-shadow:0 10px 26px -14px rgba(15,42,77,.22) !important;}
    .btn{transition:transform .15s ease,box-shadow .15s ease,filter .15s ease,background .15s ease,border-color .15s ease;border-radius:999px !important;gap:8px;}
    .btn-primary{background:linear-gradient(135deg,var(--brand) 0%,#2E6BE0 55%,var(--brand-2) 100%);box-shadow:0 4px 12px -4px rgba(30,86,199,.5);border:none;}
    .btn-primary:hover{transform:translateY(-1px);box-shadow:0 8px 18px -4px rgba(30,86,199,.6);filter:brightness(1.04);}
    .btn-primary:active{transform:translateY(0);box-shadow:0 2px 6px -2px rgba(30,86,199,.5);}
    /* Outline: fondo transparente, borde de color — para acciones secundarias (jerarquía clara
       frente al botón principal, que va relleno con degradé). */
    .btn-ghost{background:#fff;border:1.5px solid var(--brand-2) !important;color:var(--brand);box-shadow:0 1px 2px rgba(15,42,77,.04);}
    .btn-ghost:hover{transform:translateY(-1px);box-shadow:0 6px 14px -6px rgba(30,86,199,.3);background:var(--brand-tint);}
    .btn-danger{background:#fff;border:1.5px solid var(--stamp-red) !important;color:var(--stamp-red);box-shadow:0 1px 2px rgba(196,61,61,.05);}
    .btn-danger:hover{transform:translateY(-1px);box-shadow:0 6px 14px -6px rgba(196,61,61,.3);background:var(--stamp-red-tint);}

    /* Botón nativo "Elegir archivos" — mismo estilo píldora/degradé que "Enviar respuesta",
       en un color distinto (violeta) para diferenciarlo como acción secundaria de adjuntar. */
    input[type=file]::file-selector-button{border:none;border-radius:999px;padding:9px 18px;margin-right:10px;font-weight:600;font-size:13.5px;color:#fff;background:linear-gradient(135deg,#7C3AED 0%,#9D5CFF 55%,#B47CFF 100%);box-shadow:0 4px 12px -4px rgba(124,58,237,.5);cursor:pointer;transition:transform .15s ease,box-shadow .15s ease,filter .15s ease;}
    input[type=file]::file-selector-button:hover{transform:translateY(-1px);box-shadow:0 8px 18px -4px rgba(124,58,237,.6);filter:brightness(1.05);}
    input[type=file]::file-selector-button:active{transform:translateY(0);}

    .tag{position:relative;padding-left:20px;font-weight:700;box-shadow:0 1px 2px rgba(15,42,77,.06);transition:transform .12s ease;border:1px solid currentColor;}
    .tag::before{content:'';position:absolute;left:9px;top:50%;transform:translateY(-50%);width:6px;height:6px;border-radius:50%;background:currentColor;}
    .tag-urgente{animation:tagPulseUrgente 1.8s ease-in-out infinite;}
    @keyframes tagPulseUrgente{0%,100%{box-shadow:0 0 0 0 rgba(196,61,61,.35);}50%{box-shadow:0 0 0 5px rgba(196,61,61,0);}}
    .badge-atencion{box-shadow:0 1px 3px rgba(196,61,61,.25);animation:badgeGlow 2s ease-in-out infinite;}
    @keyframes badgeGlow{0%,100%{box-shadow:0 0 0 0 rgba(196,61,61,.3);}50%{box-shadow:0 0 0 6px rgba(196,61,61,0);}}
    .badge-vencido{display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:700;background:var(--stamp-red-tint);color:var(--stamp-red);border:1px solid var(--stamp-red);}
    @media (prefers-reduced-motion: reduce){.tag-urgente,.badge-atencion{animation:none;}}

    .stub{border-radius:12px;transition:transform .15s ease,box-shadow .15s ease,border-color .15s ease;border-left:4px solid var(--line);}
    .stub-asunto{color:var(--ink);}
    /* Franja izquierda de color según prioridad, para ubicarla de un vistazo sin tener que leer el
       texto del pill (rojo=alta, naranja=media, gris=baja). El pill de prioridad toma el mismo color. */
    .stub[data-prioridad="alta"]{border-left-color:#E0473C;}
    .stub[data-prioridad="media"]{border-left-color:#E8952C;}
    .stub[data-prioridad="baja"]{border-left-color:#9AA6B8;}
    .tag-alta{color:#E0473C;}
    .tag-media{color:#E8952C;}
    .tag-baja{color:#9AA6B8;}
    .stub:hover{transform:translateY(-2px);box-shadow:0 10px 24px -8px rgba(15,42,77,.22);border-color:var(--line-strong);}
    .stub-num{background:linear-gradient(160deg,#0F2A4D 0%,#1B3F73 100%);position:relative;overflow:hidden;}
    .stub-num::before,.stub-num::after{background:var(--paper);}
    .stub-num > *{position:relative;z-index:1;}

    .stamp{border-radius:8px;padding:7px 16px;box-shadow:0 4px 10px -4px currentColor;background:#fff;}

    /* ---------------- Modo oscuro ---------------- */
    :root[data-theme="dark"]{
      --ink:#E8EEF7; --ink-soft:#9FB3CC; --paper:#0B1626; --card:#121F35;
      --line:#22334D; --line-strong:#33496B; --brand:#4C86E8; --brand-2:#6FA0F5; --brand-tint:#1B2C46;
      --stamp-red:#E2726B; --stamp-red-tint:#3A1F22; --stamp-amber:#E0B75C; --stamp-amber-tint:#3A331C;
      --stamp-green:#4FCB94; --stamp-green-tint:#173729; --gray:#8CA0BC; --gray-tint:#1C2A3F;
      color-scheme: dark; /* así el navegador dibuja en oscuro sus propios controles: el reloj de
      los campos de hora, el calendario de los campos de fecha, y la barra de scroll. */
    }
    :root:not([data-theme="dark"]){ color-scheme: light; }
    :root[data-theme="dark"] body{background:var(--paper);color:var(--ink);}
    :root[data-theme="dark"] .field input,:root[data-theme="dark"] .field select,:root[data-theme="dark"] .field textarea,
    :root[data-theme="dark"] .filters select,:root[data-theme="dark"] .filters input[type=search],:root[data-theme="dark"] .filters input[type=date],
    :root[data-theme="dark"] .btn-ghost,:root[data-theme="dark"] .btn-danger,:root[data-theme="dark"] .stamp,
    :root[data-theme="dark"] .msg-entrante,:root[data-theme="dark"] .msg-html-frame,:root[data-theme="dark"] .reply-tab.active,
    :root[data-theme="dark"] .modal,:root[data-theme="dark"] .sign-editor
    { background:var(--card) !important; color:var(--ink); border-color:var(--line-strong) !important; }
    :root[data-theme="dark"] .btn-primary,:root[data-theme="dark"] .msg-saliente{color:#fff;}
    :root[data-theme="dark"] .sidebar-theme-toggle{background:rgba(255,255,255,.08);color:#EDF3FF;}
    :root[data-theme="dark"] .sidebar-theme-toggle:hover{background:rgba(255,255,255,.16);}
    /* Estas barras siempre son azul marino de marca, en los dos modos (igual que el menú lateral,
       que ya usa un color fijo): sin este ajuste, se aclaraban solas al invertirse --ink. */
    :root[data-theme="dark"] .topbar,:root[data-theme="dark"] .bottomnav,:root[data-theme="dark"] .toast
    { background:#0F2A4D !important; }
    :root[data-theme="dark"] ::selection{background:var(--brand);color:#fff;}
  </style>
  <div class="shell">
    <aside class="sidebar ${sidebarColapsado ? 'collapsed' : ''}"><div class="brand-mark"><button type="button" class="sidebar-collapse-toggle" onclick="toggleSidebar()" title="${sidebarColapsado ? 'Expandir menú' : 'Colapsar menú'}">${sidebarColapsado ? '&#187;' : '&#171;'}</button>${logoSvg('white')}<span class="name">Sistema de Tickets</span></div>
      <nav>${navItems(state.view)}</nav>
      <div class="sidebar-foot"><div class="who"><div class="sidebar-avatar">${avatarInner(u)}</div><div class="who-text"><strong>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</strong>${escapeHtml(u.cargo)}</div>
      <button type="button" class="sidebar-theme-toggle" onclick="toggleTema()" title="Cambiar a modo ${document.documentElement.getAttribute('data-theme') === 'dark' ? 'claro' : 'oscuro'}">${document.documentElement.getAttribute('data-theme') === 'dark' ? '☀️' : '🌙'}</button></div>
      <button class="nav-btn" onclick="logout()" title="Cerrar sesión"><span class="ico">&#8630;</span><span class="nav-btn-label">Cerrar sesión</span></button></div>
    </aside>
    <div class="main">
      <div class="topbar">${state.view !== 'dashboard' ? `<button class="nav-btn" style="color:#fff;width:34px;height:34px;padding:0;flex:none;justify-content:center;border-radius:50%;background:rgba(255,255,255,.14);margin-right:10px;" onclick="volverAtras()" title="Volver" aria-label="Volver"><span style="font-size:19px;line-height:1;">&#8592;</span></button>` : ''}<div class="brand-mark">${logoSvg('white')}<span class="name">Sistema de Tickets</span></div><button class="nav-btn" style="color:#fff" onclick="logout()">Salir</button></div>
      <div class="content">${renderBannerVacaciones()}${inner}</div>
      <div class="bottomnav">${navItemsBottom(state.view)}</div>
    </div>
  </div>
  ${renderActiveModal()}
  ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}`;
}

/* ---------------- Dashboard / stub ---------------- */

// Estilos del rediseño de la bandeja: se inyectan una sola vez por render (id checa duplicados).
// Autocontenido — se puede sacar borrando esta función y su llamada en renderDashboard().
function dashboardStyleTag() {
  return `<style id="dash-style-v2">
    .dash-saludo{font-family:var(--font-display);font-size:14.5px;font-weight:600;color:var(--ink-soft);margin-bottom:6px;}
    .dash-saludo-fecha{font-family:var(--font-body);font-weight:500;}
    /* Widgets de clima y dólar (compactos) */
    .wdg-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px;margin-bottom:12px;}
    .wdg{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:9px 12px;box-shadow:var(--shadow);min-width:0;}
    .wdg h4{margin:0 0 6px;font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-soft);display:flex;align-items:center;gap:6px;}
    .wdg h4 .lu{width:13px;height:13px;} .wdg h4 em{margin-left:auto;font-style:normal;text-transform:none;letter-spacing:0;font-weight:600;font-size:10.5px;}
    .wdg-row{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;}
    .wdg-big{font-size:24px;font-weight:800;letter-spacing:-.03em;line-height:1.15;display:flex;align-items:center;gap:8px;}
    .wdg-big .lu{width:26px;height:26px;color:#F2A100;} .wdg-big small{font-size:12px;font-weight:600;color:var(--ink-soft);letter-spacing:0;}
    .wdg-meta{display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--ink-soft);margin-top:2px;} .wdg-meta span{display:inline-flex;align-items:center;gap:4px;} .wdg-meta .lu{width:12px;height:12px;}
    .wdg-dias{display:flex;gap:5px;} .wdg-dia{text-align:center;font-size:10.5px;font-weight:700;color:var(--ink-soft);background:var(--paper);border-radius:8px;padding:3px 8px;}
    .wdg-dia .lu{width:16px;height:16px;margin:1px auto;color:#F2A100;} .wdg-dia b{display:block;color:var(--ink);font-size:11.5px;}
    .wdg-rates{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;} .wdg-rate{background:var(--paper);border-radius:8px;padding:5px 9px;}
    .wdg-rate small{display:block;font-size:10px;font-weight:700;color:var(--ink-soft);} .wdg-rate b{font-size:16px;font-weight:800;}
    .wdg-var{font-size:10.5px;font-weight:700;margin-left:3px;display:inline-flex;align-items:center;gap:2px;} .wdg-var .lu{width:11px;height:11px;}
    .wdg-up{color:var(--stamp-green);} .wdg-down{color:var(--stamp-red);}
    .wdg-fuente{font-size:10px;color:var(--ink-soft);margin-top:5px;opacity:.85;} .wdg-fuente a{color:inherit;}
    .filters{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow);}
    .filters select,.filters input[type=date]{transition:border-color .15s ease,box-shadow .15s ease;}
    .filters select:focus,.filters input:focus{outline:none;border-color:var(--brand-2);box-shadow:0 0 0 3px rgba(61,126,240,.15);}
    .filters input[type=search]{border-radius:99px;padding-left:14px;}

    .stub{border-radius:12px;transition:transform .15s ease,box-shadow .15s ease,border-color .15s ease;border-left:4px solid var(--line);}
    .stub-asunto{color:var(--ink);}
    /* Franja izquierda de color según prioridad, para ubicarla de un vistazo sin tener que leer el
       texto del pill (rojo=alta, naranja=media, gris=baja). El pill de prioridad toma el mismo color. */
    .stub[data-prioridad="alta"]{border-left-color:#E0473C;}
    .stub[data-prioridad="media"]{border-left-color:#E8952C;}
    .stub[data-prioridad="baja"]{border-left-color:#9AA6B8;}
    .tag-alta{color:#E0473C;}
    .tag-media{color:#E8952C;}
    .tag-baja{color:#9AA6B8;}
    .stub:hover{transform:translateY(-2px);box-shadow:0 10px 24px -8px rgba(15,42,77,.22);border-color:var(--line-strong);}
    .stub-num{background:linear-gradient(160deg,#0F2A4D 0%,#1B3F73 100%);}
    .stub-num::before,.stub-num::after{background:var(--paper);}

    .tag{position:relative;padding-left:20px;font-weight:700;box-shadow:0 1px 2px rgba(15,42,77,.06);border:1px solid currentColor;}
    .tag::before{content:'';position:absolute;left:9px;top:50%;transform:translateY(-50%);width:6px;height:6px;border-radius:50%;background:currentColor;}
    .tag-urgente{animation:tagPulseUrgente 1.8s ease-in-out infinite;}
    @keyframes tagPulseUrgente{0%,100%{box-shadow:0 0 0 0 rgba(196,61,61,.35);}50%{box-shadow:0 0 0 5px rgba(196,61,61,0);}}

    .badge-atencion{box-shadow:0 1px 3px rgba(196,61,61,.25);animation:badgeGlow 2s ease-in-out infinite;}
    @keyframes badgeGlow{0%,100%{box-shadow:0 0 0 0 rgba(196,61,61,.3);}50%{box-shadow:0 0 0 6px rgba(196,61,61,0);}}
    .badge-vencido{display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:700;background:var(--stamp-red-tint);color:var(--stamp-red);border:1px solid var(--stamp-red);}
    @media (prefers-reduced-motion: reduce){.tag-urgente,.badge-atencion{animation:none;}}

    .dash-profile-chip{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:99px;padding:5px 14px 5px 5px;box-shadow:0 1px 2px rgba(15,42,77,.05),0 8px 18px -10px rgba(15,42,77,.25);transition:transform .15s ease,box-shadow .15s ease;}
    .dash-profile-chip:hover{transform:translateY(-2px);box-shadow:0 1px 2px rgba(15,42,77,.05),0 12px 22px -8px rgba(15,42,77,.32);border-color:var(--line-strong);}
    .dash-profile-avatar{width:30px;height:30px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-family:var(--font-display);font-weight:600;font-size:12px;color:#fff;background:linear-gradient(135deg,var(--brand-2),#8B5CF6);box-shadow:0 2px 6px rgba(30,86,199,.4);overflow:hidden;}
    .dash-profile-name{font-size:13.5px;font-weight:600;color:var(--ink);}
    @media (max-width:600px){.dash-profile-name{display:none;} .dash-profile-chip{padding:5px;}}

    .carga-trabajo{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:14px;}
    .carga-trabajo-label{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--ink-soft);margin-right:2px;}
    .carga-chip{display:inline-flex;align-items:center;gap:6px;background:var(--card);border:1px solid var(--line-strong);border-radius:99px;padding:5px 6px 5px 12px;font-size:12.5px;font-weight:600;color:var(--ink);transition:transform .12s ease,box-shadow .12s ease;}
    .carga-chip:hover{transform:translateY(-1px);box-shadow:0 4px 10px -4px rgba(15,42,77,.25);border-color:var(--brand-2);}
    .carga-chip .n{background:var(--brand-tint);color:var(--brand);border-radius:99px;min-width:20px;height:20px;display:flex;align-items:center;justify-content:center;font-size:11.5px;font-weight:700;padding:0 6px;}
    .carga-chip-alerta{border-color:var(--stamp-red);}
    .carga-chip-alerta .n{background:var(--stamp-red-tint);color:var(--stamp-red);}
  </style>`;
}
// Etiquetas del ticket en la bandeja (equipo): lo que pide acción va arriba, en franja propia y de color
// fuerte; abajo, una sola línea ordenada con estado, prioridad, contexto y quién lo tiene.
function renderStubMetaStaff(t, grupo, agente) {
  const alertas = [];
  if (t.necesitaAtencion) alertas.push(`<span class="stub-al stub-al-r">${iconoLucide('bell-ring')}Respondió el cliente</span>`);
  if (ticketVencido(t)) alertas.push(`<span class="stub-al stub-al-a">${iconoLucide('alarm-clock')}Vencido</span>`);
  if (t.reservasPendientes > 0) alertas.push(`<span class="stub-al stub-al-g">${iconoLucide('calendar-check')}${t.reservasPendientes > 1 ? t.reservasPendientes + ' reservas agendadas' : 'Reserva agendada'}</span>`);
  const ctx = [`${iconoLucide('tag')}${escapeHtml(t.categoria)}${t.subcategoria ? ` <span class="stub-sep">›</span> ${escapeHtml(t.subcategoria)}` : ''}`];
  if (grupo) ctx.push(`${iconoLucide('building-2')}${escapeHtml(grupo.nombre)}`);
  return `${alertas.length ? `<div class="stub-alerts">${alertas.join('')}</div>` : ''}
      <div class="stub-row2">
        <span class="stub-est"><i class="est-${slug(t.estado)}"></i>${escapeHtml(t.estado)}</span>
        <span class="stub-pri pri-${slug(t.prioridad)}">${iconoLucide('flag')}${escapeHtml(t.prioridad)}</span>
        <span class="stub-divv"></span>
        <span class="stub-ctx">${ctx.join('<span class="stub-sep">·</span>')}</span>
        <span class="stub-who">${agente ? `<span class="stub-av">${escapeHtml(initials(agente.nombre, agente.apellido))}</span>${escapeHtml(agente.nombre)} ${escapeHtml(agente.apellido)}` : `<span class="stub-av no">?</span><span class="stub-nadie">Sin asignar</span>`}</span>
      </div>`;
}
function renderStub(t, clientMode, selectable) {
  const lastMsg = t.mensajes[t.mensajes.length - 1];
  const grupo = t.grupoId ? cache.clientes.find(g => g.id === t.grupoId) : null;
  const agente = t.asignadoA ? cache.usuarios.find(u => u.id === t.asignadoA) : null;
  const onclick = clientMode ? `openClienteTicket('${t.id}')` : `openTicket('${t.id}')`;
  const checked = selectable && state.selectedTickets.has(t.id);
  return `
  <div class="stub" data-prioridad="${slug(t.prioridad)}" role="button" tabindex="0" onclick="${onclick}" onkeydown="if(event.key==='Enter'){${onclick}}">
    ${selectable ? `<label class="stub-check" onclick="event.stopPropagation()"><input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleSeleccionTicket('${t.id}', this.checked)"></label>` : ''}
    <div class="stub-num"><div class="n">${t.numero.split('-').slice(1).join('-')}</div><div class="y">${t.numero.split('-')[0]}</div></div>
    <div class="stub-body">
      <div class="stub-top"><div class="stub-asunto">${escapeHtml(t.asunto)}</div><div class="stub-time">${fmtRel(t.actualizado)}</div></div>
      <div class="stub-remitente">${escapeHtml(t.remitenteNombre)} · ${escapeHtml(t.remitenteEmail)}${lastMsg ? ' · última respuesta: ' + escapeHtml(lastMsg.autor) : ''}</div>
      <div class="stub-snippet">${escapeHtml(lastMsg ? lastMsg.cuerpo : '')}</div>
      ${clientMode ? `<div class="stub-meta">
        <span class="tag tag-${slug(t.estado)}">${t.estado}</span><span class="tag tag-${slug(t.prioridad)}">${t.prioridad}</span><span class="tag tag-cat">${escapeHtml(t.categoria)}</span>${t.subcategoria ? `<span class="tag tag-cat">${escapeHtml(t.subcategoria)}</span>` : ''}
        ${cache.edificiosCliente.length > 1 && t.edificioNombre ? `<span class="tag tag-cliente">${escapeHtml(t.edificioNombre)}</span>` : ''}
      </div>` : renderStubMetaStaff(t, grupo, agente)}
    </div>
  </div>`;
}

function renderBulkActionBar() {
  const n = state.selectedTickets.size;
  const estOpts = `<option value="">Cambiar estado a…</option>` + CAT.ESTADOS.map(e => `<option value="${e}">${e}</option>`).join('');
  const agenteOpts = `<option value="" disabled selected>Elegí un agente…</option><option value="ninguno">Sin asignar</option>` + cache.usuarios.map(u => `<option value="${u.id}">${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('');
  const selectStyle = 'height:38px;padding:0 10px;border:1px solid var(--line-strong);border-radius:var(--radius);font-size:13.5px;background:#fff;';
  const btnStyle = 'height:38px;';
  return `
  <div class="card" style="margin-bottom:16px;">
    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px;">
      <strong style="font-size:13.5px;">${n} ticket${n === 1 ? '' : 's'} seleccionado${n === 1 ? '' : 's'}</strong>
      <select id="bulk-estado" style="${selectStyle}">${estOpts}</select>
      <button class="btn btn-ghost" style="${btnStyle}" onclick="aplicarAccionMasivaEstado()">Aplicar estado</button>
      <select id="bulk-agente" style="${selectStyle}">${agenteOpts}</select>
      <button class="btn btn-ghost" style="${btnStyle}" onclick="aplicarAccionMasivaAgente()">Aplicar asignación</button>
    </div>
    <div style="display:flex;justify-content:center;align-items:center;gap:10px;padding-top:10px;border-top:1px dashed var(--line-strong);">
      <button class="btn btn-danger" style="${btnStyle}" onclick="aplicarAccionMasivaEliminar()">Eliminar seleccionados</button>
      <button class="btn btn-ghost" style="${btnStyle}" onclick="limpiarSeleccion()">Deseleccionar todo</button>
    </div>
  </div>`;
}

function esTicketDeReserva(t) {
  return t.asunto.toLowerCase().includes('reserva');
}
/* ---------------- Agendar reserva (calendario propio) ----------------
   Antes este bloque generaba un .ics para descargar y el sistema no se enteraba de nada. Ahora
   guarda la reserva en la tabla reservas_calendario (igual que "Agendar servicio técnico" hace con
   servicios_tecnicos) y queda visible/gestionable en Reservas → Calendario de reservas. */
function renderReservaCalendario(t) {
  const ahora = new Date();
  const fechaDefault = ahora.toISOString().slice(0, 10);
  return `<div class="card card-narrow" style="max-width:560px;margin:14px 0;">
    ${configSectionHead('📅', 'Agendar esta reserva', 'Queda guardada en el calendario de reservas del sistema (sección Reservas → Calendario de reservas).')}
    <div class="field"><label>Fecha</label><input type="date" id="reserva-fecha" value="${fechaDefault}"></div>
    <div class="field"><label>Horario</label><input type="text" id="reserva-horario" placeholder="Ej: Turno nocturno"></div>
    <div class="field"><label>Servicio</label><input type="text" id="reserva-servicio" placeholder="Ej: Barbacoas, Barbacoa 02"></div>
    <div class="field"><label>Edificio</label><input type="text" id="reserva-edificio" placeholder="Ej: Edificio Estrellas de Malvín"></div>
    <div class="field"><label>Realizada por</label><input type="text" id="reserva-realizado-por" placeholder="Nombre de quien hace la reserva"></div>
    <div style="margin-top:10px;"><button type="button" class="btn btn-primary" onclick="guardarReservaCalendario('${t.id}')">📅 Agendar reserva</button></div>
  </div>`;
}
// Al tildar "Todo el día" se ocultan hora/duración, ya que no aplican a un evento de día completo
// (así queda igual que la opción "Todo el día" de One Calendar / Windows Calendar / Outlook).
function toggleTodoElDiaIcs(prefijo) {
  // Algunos formularios usan ids con "-ics-" (editar servicio, ICS) y el de "Nuevo turno" no.
  const check = document.getElementById(`${prefijo}-ics-todo-el-dia`) || document.getElementById(`${prefijo}-todo-el-dia`);
  if (!check) return;
  const marcado = check.checked;
  const horaWrap = document.getElementById(`${prefijo}-ics-hora-wrap`) || document.getElementById(`${prefijo}-hora-wrap`);
  const duracionWrap = document.getElementById(`${prefijo}-ics-duracion-wrap`) || document.getElementById(`${prefijo}-duracion-wrap`);
  if (horaWrap) horaWrap.style.display = marcado ? 'none' : '';
  if (duracionWrap) duracionWrap.style.display = marcado ? 'none' : '';
}
async function guardarReservaCalendario(ticketId) {
  const t = cache.tickets.find(x => x.id === ticketId);
  if (!t) return;
  const fecha = document.getElementById('reserva-fecha').value;
  const horario = document.getElementById('reserva-horario').value;
  const servicio = document.getElementById('reserva-servicio').value;
  const edificio = document.getElementById('reserva-edificio').value;
  const realizadoPor = document.getElementById('reserva-realizado-por').value;
  if (!fecha) { showToast('Elegí una fecha.'); return; }
  try {
    await api('POST', '/api/reservas-calendario', { ticketId: t.id, ticketNumero: t.numero, clienteId: t.grupoId || null, titulo: t.asunto, fecha, horario, servicio, edificio, realizadoPor });
    showToast('Reserva agendada.');
    // Después de agendar, vuelve directo a Reservas → Tickets de reserva, en vez de dejarte en el ticket.
    state.view = 'reservas';
    state.reservasTab = 'tickets';
    render();
  } catch (e) { showToast(e.message); }
}
/* ---------------- Calendario de reservas (vista propia dentro de "Reservas") ----------------
   Convive con la lista de tickets con "reserva" en el asunto (pestañas separadas), pero es
   independiente: acá viven las reservas ya agendadas, con su propio estado y gestión. */
async function cargarReservasCalendario() {
  cache.reservasCalendario = await api('GET', '/api/reservas-calendario');
}
async function recargarReservasCalendario() {
  await cargarReservasCalendario();
  refrescarVistaReservas();
}
function refrescarVistaReservas() {
  const el = document.querySelector('.content');
  if (el && state.view === 'reservas') el.innerHTML = renderReservas();
}
function cambiarReservasTab(t) { state.reservasTab = t; render(); }
function filaReservaCalendario(r) {
  return `
    <button type="button" class="user-row" style="width:100%;text-align:left;border:1px solid var(--line);cursor:pointer;" onclick="abrirDetalleReservaCalendario(${r.id})">
      <div class="avatar">📅</div>
      <div><div class="u-name">${escapeHtml(r.servicio || r.titulo)}${r.estado === 'realizada' ? ' <span class="tag tag-resuelto" style="margin-left:6px;">Realizada</span>' : r.estado === 'cancelada' ? ' <span class="tag" style="margin-left:6px;background:var(--stamp-red-bg,#fde8e8);color:var(--stamp-red,#b42318);">Cancelada</span>' : ''}</div>
      <div class="u-sub">${new Date(r.fecha_hora).toLocaleDateString('es-UY', { dateStyle: 'medium', timeZone: 'America/Montevideo' })}${r.horario ? ' · ' + escapeHtml(r.horario) : ''}${r.edificio ? ' · ' + escapeHtml(r.edificio) : ''}${r.realizado_por ? ' · ' + escapeHtml(r.realizado_por) : ''}${r.ticket_numero ? ` · Ticket ${escapeHtml(r.ticket_numero)}` : ''}</div></div>
    </button>`;
}
function renderCalendarioReservasTab() {
  const pendientes = (cache.reservasCalendario || []).filter(r => r.estado === 'pendiente').sort((a, b) => new Date(a.fecha_hora) - new Date(b.fecha_hora));
  const listaPendientes = pendientes.length ? pendientes.map(filaReservaCalendario).join('') : `<div class="hint-text">No hay reservas agendadas.</div>`;
  return `
    <div class="page-head" style="margin-top:6px;"><div><h1 style="font-size:18px;">${pendientes.length} reserva${pendientes.length === 1 ? '' : 's'} agendada${pendientes.length === 1 ? '' : 's'}</h1></div></div>
    <div class="hint-text" style="margin-bottom:10px;">Cuando pasa la fecha de una reserva pendiente, el sistema la marca sola como realizada y cierra su ticket — la vas a encontrar en "Reservas cerradas".</div>
    <div class="user-list">${listaPendientes}</div>`;
}
function renderReservasCerradasTab() {
  const cerradas = (cache.reservasCalendario || []).filter(r => r.estado !== 'pendiente').sort((a, b) => new Date(b.fecha_hora) - new Date(a.fecha_hora));
  const lista = cerradas.length ? cerradas.map(filaReservaCalendario).join('') : `<div class="hint-text">Todavía no hay reservas realizadas ni canceladas.</div>`;
  return `
    <div class="page-head" style="margin-top:6px;"><div><h1 style="font-size:18px;">${cerradas.length} reserva${cerradas.length === 1 ? '' : 's'} cerrada${cerradas.length === 1 ? '' : 's'}</h1></div></div>
    <div class="hint-text" style="margin-bottom:10px;">Realizadas y canceladas. Entrá a una para borrarla definitivamente si hace falta.</div>
    <div class="user-list">${lista}</div>`;
}
function abrirDetalleReservaCalendario(id) {
  state.modal = 'detalle-reserva-calendario';
  state.detalleReservaId = id;
  render();
}
function renderDetalleReservaCalendarioModal() {
  const r = (cache.reservasCalendario || []).find(x => x.id === state.detalleReservaId);
  if (!r) return '';
  const puedeGestionar = r.estado === 'pendiente';
  const filaDato = (label, valor) => valor ? `
    <div style="display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line);">
      <span style="color:var(--ink-soft);">${escapeHtml(label)}</span>
      <strong>${escapeHtml(valor)}</strong>
    </div>` : '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📅 ${escapeHtml(r.titulo)}</h2>
    ${r.ticket_numero ? `<p class="sub">Ticket ${escapeHtml(r.ticket_numero)}</p>` : ''}
    <div style="margin:8px 0 4px;">
      ${filaDato('Fecha', new Date(r.fecha_hora).toLocaleDateString('es-UY', { dateStyle: 'medium', timeZone: 'America/Montevideo' }))}
      ${filaDato('Horario', r.horario)}
      ${filaDato('Servicio', r.servicio)}
      ${filaDato('Edificio', r.edificio)}
      ${filaDato('Realizada por', r.realizado_por)}
      ${filaDato('Estado', r.estado === 'realizada' ? 'Realizada' : r.estado === 'cancelada' ? 'Cancelada' : 'Pendiente')}
    </div>
    <div class="modal-actions" style="flex-wrap:wrap;">
      ${r.ticket_id ? `<button type="button" class="btn btn-ghost" onclick="closeModal(); openTicket('${r.ticket_id}')">Ver ticket</button>` : ''}
      <button type="button" class="btn btn-ghost" onclick="abrirReprogramarReserva(${r.id})">✏️ Editar</button>
      ${puedeGestionar ? `<button type="button" class="btn btn-primary" onclick="marcarReservaRealizada(${r.id})">✅ Marcar realizada</button>` : ''}
      ${puedeGestionar ? `<button type="button" class="btn btn-danger" onclick="cancelarReserva(${r.id})">Cancelar reserva</button>` : ''}
      <button type="button" class="btn btn-danger" onclick="eliminarReservaCalendario(${r.id})">🗑️ Eliminar</button>
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cerrar</button>
    </div>
  </div></div>`;
}
async function eliminarReservaCalendario(id) {
  if (!confirm('¿Eliminar esta reserva? Esta acción no se puede deshacer.')) return;
  try {
    await api('DELETE', `/api/reservas-calendario/${id}`);
    await recargarReservasCalendario();
    showToast('Reserva eliminada.');
    closeModal();
  } catch (e) { showToast(e.message); }
}
async function marcarReservaRealizada(id) {
  try {
    await api('POST', `/api/reservas-calendario/${id}/marcar-realizada`);
    await recargarReservasCalendario();
    showToast('Reserva marcada como realizada.');
    closeModal();
  } catch (e) { showToast(e.message); }
}
async function cancelarReserva(id) {
  if (!confirm('¿Cancelar esta reserva?')) return;
  try {
    await api('POST', `/api/reservas-calendario/${id}/cancelar`);
    await recargarReservasCalendario();
    showToast('Reserva cancelada.');
    closeModal();
  } catch (e) { showToast(e.message); }
}
function abrirReprogramarReserva(id) {
  state.modal = 'reprogramar-reserva';
  state.reprogramarReservaId = id;
  render();
}
function renderReprogramarReservaModal() {
  const r = (cache.reservasCalendario || []).find(x => x.id === state.reprogramarReservaId);
  if (!r) return '';
  const fechaDefault = new Date(r.fecha_hora).toISOString().slice(0, 10);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>✏️ Editar reserva</h2>
    <p class="sub">${escapeHtml(r.titulo)}</p>
    <div class="field"><label>Fecha</label><input type="date" id="reprog-reserva-fecha" value="${fechaDefault}"></div>
    <div class="field"><label>Horario</label><input type="text" id="reprog-reserva-horario" value="${escapeHtml(r.horario || '')}" placeholder="Ej: Turno nocturno"></div>
    <div class="field"><label>Servicio</label><input type="text" id="reprog-reserva-servicio" value="${escapeHtml(r.servicio || '')}" placeholder="Ej: Barbacoas, Barbacoa 02"></div>
    <div class="field"><label>Edificio</label><input type="text" id="reprog-reserva-edificio" value="${escapeHtml(r.edificio || '')}" placeholder="Ej: Edificio Estrellas de Malvín"></div>
    <div class="field"><label>Realizada por</label><input type="text" id="reprog-reserva-realizado-por" value="${escapeHtml(r.realizado_por || '')}"></div>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="button" class="btn btn-primary" onclick="confirmarReprogramarReserva()">Guardar</button></div>
  </div></div>`;
}
async function confirmarReprogramarReserva() {
  const id = state.reprogramarReservaId;
  const r = (cache.reservasCalendario || []).find(x => x.id === id);
  if (!r) return;
  const fecha = document.getElementById('reprog-reserva-fecha').value;
  const horario = document.getElementById('reprog-reserva-horario').value;
  const servicio = document.getElementById('reprog-reserva-servicio').value;
  const edificio = document.getElementById('reprog-reserva-edificio').value;
  const realizadoPor = document.getElementById('reprog-reserva-realizado-por').value;
  if (!fecha) { showToast('Elegí una fecha.'); return; }
  try {
    await api('PUT', `/api/reservas-calendario/${id}`, { titulo: r.titulo, fecha, horario, servicio, edificio, realizadoPor });
    await cargarReservasCalendario();
    showToast('Reserva actualizada.');
    state.modal = 'detalle-reserva-calendario';
    render();
  } catch (e) { showToast(e.message); }
}
// Atajo "🏷️ Pedido de Tag" desde la ficha del ticket: te lleva directo a Tags → Nuevo pedido
// con el número de ticket (y el nombre del solicitante) ya cargados.
function irAPedidoDeTagDesdeTicket(ticketId) {
  const t = cache.tickets.find(x => x.id === ticketId);
  if (!t) return;
  // Si el ticket ya tiene asignado un Cliente con rol Edificio, se precarga ese edificio en el
  // pedido (los residentes casi nunca tienen cuenta de cliente propia: el Cliente del ticket
  // normalmente ES el edificio).
  const clienteDelTicket = t.grupoId ? cache.clientes.find(c => c.id === t.grupoId) : null;
  const edificioPrecarga = clienteDelTicket && clienteDelTicket.rolCliente === 'Edificio' ? clienteDelTicket.nombre : '';
  // Torre y Apartamento del ticket (si están cargados) precargan Torre/Unidad del pedido; si el
  // ticket no los tiene cargados, quedan vacíos y se pueden completar a mano en el pedido.
  state.tagsPrecarga = { ticket: t.numero, cliente: t.remitenteNombre || '', edificio: edificioPrecarga, torre: t.torre || '', unidad: t.edificio || '' };
  state.tagsTab = 'nuevo';
  state.view = 'tags';
  render();
  renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
}
/* ---------------- Agendar servicio técnico (botón + modal, cualquier ticket) ----------------
   Igual de autocontenido que el bloque de Reservas: no toca la base de datos, se puede sacar
   borrando este bloque, la llamada al botón en renderTicket() y la línea en renderActiveModal(). */
function openAgendarServicioModal(ticketId) {
  state.modal = 'agendar-servicio';
  state.agendarServicioTicketId = ticketId;
  state.pendingCostosServicio = [];
  render();
  asegurarCatalogoCostosCargado().then(() => { if (state.modal === 'agendar-servicio') render(); });
}
function renderAgendarServicioModal() {
  const t = cache.tickets.find(x => x.id === state.agendarServicioTicketId);
  if (!t) { return ''; }
  const ahora = new Date(Date.now() + 60 * 60000);
  const fechaDefault = ahora.toISOString().slice(0, 10);
  const horaDefault = ahora.toTimeString().slice(0, 5);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📅 Agendar servicio técnico</h2>
    <p class="sub">Ticket ${escapeHtml(t.numero)} — ${escapeHtml(t.asunto)}</p>
    <div class="field"><label>Título del evento</label><input type="text" id="servicio-ics-titulo" value="${escapeHtml(`Servicio técnico — ${t.asunto}`)}"></div>
    <div class="field"><label>Descripción (opcional)</label><textarea id="servicio-ics-descripcion" rows="3" placeholder="Breve descripción del problema o del trabajo a realizar"></textarea></div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="servicio-ics-todo-el-dia" onchange="toggleTodoElDiaIcs('servicio')"> Todo el día</label>
    <div class="field-row">
      <div class="field"><label>Fecha</label><input type="date" id="servicio-ics-fecha" value="${fechaDefault}"></div>
      <div class="field" id="servicio-ics-hora-wrap"><label>Hora</label><input type="time" id="servicio-ics-hora" value="${horaDefault}"></div>
    </div>
    <div class="field" id="servicio-ics-duracion-wrap"><label>Duración (minutos)</label><input type="number" id="servicio-ics-duracion" min="15" step="15" value="60"></div>
    <div class="field"><label>Técnico asignado</label><select id="servicio-ics-tecnico">${opcionesTecnicos(null)}</select></div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" id="servicio-ics-aplica-iva" checked> Aplicar IVA (22%)</label>
    ${renderCostosPendientesEditor()}
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="button" class="btn btn-primary" onclick="guardarServicioTecnico()">📅 Agendar</button></div>
  </div></div>`;
}
async function guardarServicioTecnico() {
  const t = cache.tickets.find(x => x.id === state.agendarServicioTicketId);
  if (!t) return;
  const fecha = document.getElementById('servicio-ics-fecha').value;
  const hora = document.getElementById('servicio-ics-hora').value;
  const duracion = document.getElementById('servicio-ics-duracion').value;
  const titulo = document.getElementById('servicio-ics-titulo').value;
  const descripcion = document.getElementById('servicio-ics-descripcion').value;
  const todoElDia = document.getElementById('servicio-ics-todo-el-dia').checked;
  const aplicaIva = document.getElementById('servicio-ics-aplica-iva').checked;
  const tecnicoAsignadoId = document.getElementById('servicio-ics-tecnico').value || null;
  if (!fecha) { showToast('Elegí una fecha.'); return; }
  if (!todoElDia && !hora) { showToast('Elegí una hora, o tildá "Todo el día".'); return; }
  if (!t.grupoId) { showToast('Este ticket no está vinculado a ningún cliente/edificio. Asignalo a un cliente antes de agendar el servicio técnico.'); return; }
  // Ya no se descarga ningún .ics: el turno queda guardado en el sistema, visible en Servicio Técnico.
  try {
    const nuevo = await api('POST', '/api/servicios-tecnicos', { ticketId: t.id, ticketNumero: t.numero, clienteId: t.grupoId, titulo, descripcion, fecha, hora, duracion, todoElDia, aplicaIva, tecnicoAsignadoId });
    await aplicarCostosPendientes(nuevo.id);
    await refreshTicket(t.id);
    showToast('Servicio técnico agendado.');
    closeModal();
  } catch (e) { showToast(e.message); }
}
// soloAgendados=true -> tickets de reserva que ya tienen una reserva pendiente agendada (pestaña
// "Reserva Agendada"). soloAgendados=false -> el resto, los que todavía no se agendaron (pestaña
// "Tickets de reserva"). Así se separan sin duplicar tickets entre las dos pestañas.
function filteredReservas(soloAgendados) {
  const f = state.filtersReservas;
  return cache.tickets
    .filter(esTicketDeReserva)
    .filter(t => soloAgendados ? t.reservasPendientes > 0 : !(t.reservasPendientes > 0))
    .filter(t => f.estado === 'todos' ? (t.estado !== 'Cerrado' && t.estado !== 'Resuelto') : t.estado === f.estado)
    .filter(t => f.prioridad === 'todas' || t.prioridad === f.prioridad)
    .filter(t => { if (!f.search) return true; const s = f.search.toLowerCase(); return t.asunto.toLowerCase().includes(s) || t.numero.toLowerCase().includes(s) || t.remitenteNombre.toLowerCase().includes(s) || t.remitenteEmail.toLowerCase().includes(s); })
    .sort((a, b) => new Date(b.actualizado) - new Date(a.actualizado));
}
function setFilterReservas(k, v) { state.filtersReservas[k] = v; state.paginaReservas = 1; state.paginaReservasAgendadas = 1; render(); }
function irAPaginaReservas(n) { state.paginaReservas = n; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
function irAPaginaReservasAgendadas(n) { state.paginaReservasAgendadas = n; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); }

function renderTicketsReservaTab(soloAgendados) {
  const todos = filteredReservas(soloAgendados);
  const paginaKey = soloAgendados ? 'paginaReservasAgendadas' : 'paginaReservas';
  const irAPagina = soloAgendados ? 'irAPaginaReservasAgendadas' : 'irAPaginaReservas';
  const totalPaginas = Math.max(1, Math.ceil(todos.length / TICKETS_POR_PAGINA));
  if (!state[paginaKey]) state[paginaKey] = 1; // por si la clave no estaba inicializada en state
  if (state[paginaKey] > totalPaginas) state[paginaKey] = totalPaginas;
  if (state[paginaKey] < 1) state[paginaKey] = 1;
  const desde = (state[paginaKey] - 1) * TICKETS_POR_PAGINA;
  const tickets = todos.slice(desde, desde + TICKETS_POR_PAGINA);

  const estOptions = ['todos', ...CAT.ESTADOS].map(e => `<option value="${e}" ${state.filtersReservas.estado === e ? 'selected' : ''}>${e === 'todos' ? 'Todo estado (sin cerrados ni resueltos)' : e}</option>`).join('');
  const prioOptions = ['todas', ...CAT.PRIORIDADES].map(p => `<option value="${p}" ${state.filtersReservas.prioridad === p ? 'selected' : ''}>${p === 'todas' ? 'Toda prioridad' : p}</option>`).join('');
  const mensajeVacio = soloAgendados ? 'Acá aparecen los tickets de reserva que ya tienen una reserva pendiente agendada.' : 'Acá aparecen automáticamente los tickets cuyo asunto contiene la palabra "reserva" y todavía no tienen una reserva agendada.';
  const list = tickets.length ? `<div class="stub-list">${tickets.map(t => renderStub(t, false, true)).join('')}</div>` : `<div class="empty-state"><div class="big">No hay reservas que coincidan</div><div>${mensajeVacio}</div></div>`;

  const paginacion = todos.length > TICKETS_POR_PAGINA ? `
    <div style="display:flex;align-items:center;justify-content:center;gap:14px;margin-top:18px;">
      <button class="btn btn-ghost" ${state[paginaKey] <= 1 ? 'disabled' : ''} onclick="${irAPagina}(${state[paginaKey] - 1})">&larr; Anterior</button>
      <span style="font-size:13.5px;color:var(--ink-soft);">Página ${state[paginaKey]} de ${totalPaginas}</span>
      <button class="btn btn-ghost" ${state[paginaKey] >= totalPaginas ? 'disabled' : ''} onclick="${irAPagina}(${state[paginaKey] + 1})">Siguiente &rarr;</button>
    </div>` : '';

  return `
    <div class="sub" style="margin-bottom:10px;">${todos.length} ticket${todos.length === 1 ? '' : 's'} con "reserva" en el asunto</div>
    <div class="filters">
      <select onchange="setFilterReservas('estado', this.value)">${estOptions}</select>
      <select onchange="setFilterReservas('prioridad', this.value)">${prioOptions}</select>
      <input type="search" placeholder="Buscar y presioná Enter…" value="${escapeHtml(state.filtersReservas.search)}" onkeydown="if(event.key==='Enter'){ setFilterReservas('search', this.value); }" onsearch="setFilterReservas('search', this.value)">
    </div>
    ${state.selectedTickets.size ? renderBulkActionBar() : ''}
    ${list}
    ${paginacion}`;
}
// Celular: búsqueda + botón "Filtros" (con contador) + chips de estado; el resto de los filtros vive en
// una ventana que sube desde abajo (renderFiltrosMovilModal). En pantalla ancha no se ve.
function filtrosAvanzadosActivos() {
  const f = state.filters;
  return (f.fecha ? 1 : 0) + (f.categoria !== 'todas' ? 1 : 0) + (f.prioridad !== 'todas' ? 1 : 0) + (f.grupo !== 'todos' ? 1 : 0) + (f.agente !== 'todos' ? 1 : 0);
}
function renderFiltrosMovilBloque() {
  const n = filtrosAvanzadosActivos();
  const chips = ['todos', ...CAT.ESTADOS].map(e => `<button type="button" class="fl-chip ${state.filters.estado === e ? 'on' : ''}" onclick="setFilter('estado','${e}')">${e === 'todos' ? 'Activos' : escapeHtml(e)}</button>`).join('');
  return `<div class="fl-m">
    <div class="fl-m-row">
      <label class="fl-m-search">${iconoLucide('search')}<input type="search" placeholder="Buscar y presioná Enter…" value="${escapeHtml(state.filters.search)}" onkeydown="if(event.key==='Enter'){ setFilter('search', this.value); }" onsearch="setFilter('search', this.value)"></label>
      <button type="button" class="fl-m-btn ${n ? 'on' : ''}" onclick="openFiltrosMovil()">${iconoLucide('sliders-horizontal')}Filtros${n ? `<b>${n}</b>` : ''}</button>
    </div>
    <div class="fl-chips">${chips}</div>
  </div>`;
}
function openFiltrosMovil() { abrirSheet('filtros-movil'); }
function setFilterMovil(k, v) { state.filters[k] = v; state.paginaTickets = 1; render(); }
function limpiarFiltrosMovil() { Object.assign(state.filters, { fecha: '', categoria: 'todas', prioridad: 'todas', grupo: 'todos', agente: 'todos' }); state.paginaTickets = 1; render(); }
function renderFiltrosMovilModal() {
  const opt = (arr, cur, lab) => arr.map(v => `<option value="${escapeHtml(v)}" ${cur === v ? 'selected' : ''}>${escapeHtml(lab(v))}</option>`).join('');
  const f = state.filters;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal sheet"><div class="sheet-handle" aria-hidden="true"></div>
    <h2>Filtros</h2>
    <button type="button" class="btn ${f.fecha === hoyStr() ? 'btn-primary' : 'btn-ghost'}" style="width:100%;margin-bottom:12px;" onclick="setFilterMovil('fecha', hoyStr())">Tickets de hoy</button>
    <div class="field"><label>Otro día</label><input type="date" value="${f.fecha}" onchange="setFilterMovil('fecha', this.value)"></div>
    <div class="field"><label>Categoría</label><select onchange="setFilterMovil('categoria', this.value)">${opt(['todas', ...CAT.CATEGORIAS], f.categoria, c => c === 'todas' ? 'Todas las categorías' : c)}</select></div>
    <div class="field"><label>Prioridad</label><select onchange="setFilterMovil('prioridad', this.value)">${opt(['todas', ...CAT.PRIORIDADES], f.prioridad, c => c === 'todas' ? 'Toda prioridad' : c)}</select></div>
    <div class="field"><label>Cliente</label><select onchange="setFilterMovil('grupo', this.value)"><option value="todos">Todos los clientes</option>${cache.clientes.map(g => `<option value="${g.id}" ${f.grupo === g.id ? 'selected' : ''}>${escapeHtml(g.nombre)}</option>`).join('')}</select></div>
    <div class="field"><label>Equipo</label><select onchange="setFilterMovil('agente', this.value)"><option value="todos">Todo el equipo</option><option value="sin-asignar" ${f.agente === 'sin-asignar' ? 'selected' : ''}>Sin asignar</option>${cache.usuarios.map(u => `<option value="${u.id}" ${f.agente === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('')}</select></div>
    <div class="modal-actions"><button type="button" class="btn btn-primary" onclick="closeModal()">Ver tickets</button><button type="button" class="btn btn-ghost" onclick="limpiarFiltrosMovil()">Limpiar filtros</button></div>
  </div></div>`;
}
// Tickets de reserva SIN agendar todavía (no tienen ninguna reserva pendiente cargada en el calendario)
// cuya fecha se pudo leer automáticamente del correo (ver extraerFechaReservaDeCorreo en el servidor) y
// vencen en 1 día o menos — son los urgentes, porque nadie los cargó y el sistema no avisa de otro modo.
function reservasSinAgendarPorVencer() {
  const hoyStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Montevideo' }); // YYYY-MM-DD
  return (cache.tickets || [])
    .filter(esTicketDeReserva)
    .filter(t => !(t.reservasPendientes > 0))
    .filter(t => t.estado !== 'Cerrado' && t.estado !== 'Resuelto')
    .filter(t => t.fechaReservaDetectada)
    .map(t => ({ t, diffDias: Math.round((new Date(t.fechaReservaDetectada + 'T00:00:00') - new Date(hoyStr + 'T00:00:00')) / 86400000) }))
    .filter(x => x.diffDias <= 1)
    .sort((a, b) => a.diffDias - b.diffDias);
}
function renderAlertaReservasSinAgendar() {
  const items = reservasSinAgendarPorVencer();
  if (!items.length) return '';
  return `<div style="background:#fff0eb;border:1px solid #f0b0a0;border-radius:12px;padding:14px 16px;margin-bottom:16px;">
    <div style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:14.5px;color:#b5450f;margin-bottom:8px;">⚠️ ${items.length} reserva${items.length === 1 ? '' : 's'} por vencer sin agendar todavía</div>
    ${items.map(({ t, diffDias }) => {
      const label = diffDias < 0 ? 'Venció' : diffDias === 0 ? 'Vence hoy' : 'Vence mañana';
      const fechaFmt = new Date(t.fechaReservaDetectada + 'T00:00:00').toLocaleDateString('es-UY', { dateStyle: 'medium', timeZone: 'America/Montevideo' });
      return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;background:#fff;border:1px solid #f0d9cd;border-radius:8px;padding:8px 12px;margin-bottom:6px;">
        <div>
          <div style="font-weight:600;font-size:13.5px;">${escapeHtml(t.asunto)}</div>
          <div style="font-size:12px;color:var(--ink-soft);">Ticket ${escapeHtml(t.numero)} · fecha detectada en el correo: ${fechaFmt}</div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="background:#ffe2d3;color:#c0392b;font-weight:700;font-size:11px;padding:3px 9px;border-radius:20px;white-space:nowrap;">⚠️ ${label} · sin agendar</span>
          <button type="button" class="btn btn-ghost" style="white-space:nowrap;" onclick="openTicket('${t.id}')">Ver ticket</button>
        </div>
      </div>`;
    }).join('')}
  </div>`;
}
function renderReservas() {
  const tab = state.reservasTab || 'calendario';
  const tabsHtml = [
    { v: 'tickets', label: 'Tickets de reserva' },
    { v: 'calendario', label: '📅 Calendario de reservas' },
    { v: 'cerradas', label: 'Reservas cerradas' },
    { v: 'agendados', label: '📅 Reserva Agendada' }
  ].map(t => `<button class="reply-tab ${tab === t.v ? 'active' : ''}" type="button" onclick="cambiarReservasTab('${t.v}')">${t.label}</button>`).join('');
  const contenido = tab === 'tickets' ? renderTicketsReservaTab(false) : tab === 'agendados' ? renderTicketsReservaTab(true) : tab === 'cerradas' ? renderReservasCerradasTab() : renderCalendarioReservasTab();
  return `
    <div class="page-head"><div><h1>Reservas</h1><div class="sub">Reservas agendadas desde tickets, y los tickets de reserva que las originan.</div></div></div>
    ${renderAlertaReservasSinAgendar()}
    <div class="reply-tabs" style="margin-bottom:14px;">${tabsHtml}</div>
    ${contenido}`;
}

// Carga de trabajo actual: cuenta, por cada agente, cuántos tickets tiene abiertos ahora mismo
// (sin contar Cerrados ni Resueltos), para poder repartir mejor al asignar uno nuevo.
function cargaTrabajoPorAgente() {
  const activos = cache.tickets.filter(t => !esTicketDeReserva(t) && t.estado !== 'Cerrado' && t.estado !== 'Resuelto');
  const conteos = {};
  let sinAsignar = 0;
  activos.forEach(t => {
    if (!t.asignadoA) { sinAsignar++; return; }
    conteos[t.asignadoA] = (conteos[t.asignadoA] || 0) + 1;
  });
  const filas = cache.usuarios
    .map(u => ({ id: u.id, label: `${u.nombre} ${u.apellido}`, count: conteos[u.id] || 0 }))
    .filter(f => f.count > 0)
    .sort((a, b) => b.count - a.count);
  if (sinAsignar > 0) filas.push({ id: 'sin-asignar', label: 'Sin asignar', count: sinAsignar, alerta: true });
  return filas;
}
function renderCargaTrabajo() {
  const filas = cargaTrabajoPorAgente();
  if (!filas.length) return '';
  const chips = filas.map(f => `<button type="button" class="carga-chip${f.alerta ? ' carga-chip-alerta' : ''}" onclick="setFilter('agente','${f.id}')" title="Ver los tickets de ${escapeHtml(f.label)}">${escapeHtml(f.label)}<span class="n">${f.count}</span></button>`).join('');
  return `<div class="carga-trabajo"><span class="carga-trabajo-label">Carga actual:</span>${chips}</div>`;
}

/* ---------------- Widgets de clima y dólar ---------------- */
function wdgHace(iso) {
  if (!iso) return '';
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  return `hace ${Math.round(min / 60)} h`;
}
function wdgPesos(n) { return '$ ' + Number(n).toLocaleString('es-UY', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function renderWidgetsHtml() {
  const w = state.widgets;
  if (!w || (!w.clima && !w.dolar)) return '';
  let clima = '', dolar = '';
  if (w.clima) {
    const c = w.clima;
    const dias = (c.proximos || []).map(d => `<div class="wdg-dia">${escapeHtml(d.dia)}${iconoLucide(d.icono)}<b>${d.max}°</b></div>`).join('');
    clima = `<div class="wdg"><h4>${iconoLucide('cloud-sun')} Clima · Montevideo<em>${wdgHace(c.actualizado)}</em></h4>
      <div class="wdg-row"><div>
        <div class="wdg-big">${iconoLucide(c.icono)}<span>${c.temp}°C</span><small>${escapeHtml(c.desc)}</small></div>
        <div class="wdg-meta">${c.lluviaMm !== null ? `<span>${iconoLucide('droplets')} ${String(c.lluviaMm).replace('.', ',')} mm hoy</span>` : ''}${c.vientoKmh !== null ? `<span>${iconoLucide('wind')} ${c.vientoKmh} km/h</span>` : ''}${c.max !== null ? `<span>Máx ${c.max}° · Mín ${c.min}°</span>` : ''}</div>
      </div><div class="wdg-dias">${dias}</div></div>
      <div class="wdg-fuente">Datos: <a href="https://www.met.no/en" target="_blank" rel="noopener">MET Norway</a></div></div>`;
  }
  if (w.dolar) {
    const d = w.dolar;
    const variacion = d.bcu && d.bcu.variacion !== null && d.bcu.variacion !== undefined
      ? `<span class="wdg-var ${d.bcu.variacion >= 0 ? 'wdg-up' : 'wdg-down'}">${iconoLucide(d.bcu.variacion >= 0 ? 'trending-up' : 'trending-down')}${Math.abs(d.bcu.variacion).toFixed(1).replace('.', ',')}%</span>` : '';
    dolar = `<div class="wdg"><h4>${iconoLucide('circle-dollar-sign')} Dólar · Uruguay<em>${wdgHace(d.actualizado)}</em></h4>
      <div class="wdg-rates">
        ${d.bcu ? `<div class="wdg-rate"><small>BCU (oficial)</small><b>${wdgPesos(d.bcu.valor)}</b>${variacion}</div>` : ''}
        ${d.brou ? `<div class="wdg-rate"><small>BROU compra</small><b>${wdgPesos(d.brou.compra)}</b></div><div class="wdg-rate"><small>BROU venta</small><b>${wdgPesos(d.brou.venta)}</b></div>` : ''}
      </div>
      <div class="wdg-fuente">Fuente: BCU y BROU · <a href="https://datosuruguay.com/dolar" target="_blank" rel="noopener">datosUruguay.com</a> (CC BY 4.0)</div></div>`;
  }
  const n2 = (v) => Number(v).toLocaleString('es-UY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const resClima = w.clima ? `<div class="wdg-m-l"><span class="wdg-m-ic">${iconoLucide(w.clima.icono)}</span><b class="wdg-m-t">${w.clima.temp}°</b><span>${escapeHtml(w.clima.desc)}${w.clima.max !== null ? ` · Mín ${w.clima.min}° Máx ${w.clima.max}°` : ''}</span><span class="wdg-m-chev">${iconoLucide('chevron-down')}</span></div>` : '';
  const resDolar = (w.dolar && (w.dolar.bcu || w.dolar.brou)) ? `<div class="wdg-m-l">${iconoLucide('circle-dollar-sign')}<span>${w.dolar.bcu ? `BCU <b>${n2(w.dolar.bcu.valor)}</b>` : ''}${w.dolar.bcu && w.dolar.brou ? ' · ' : ''}${w.dolar.brou ? `BROU <b>${n2(w.dolar.brou.compra)} / ${n2(w.dolar.brou.venta)}</b>` : ''}</span></div>` : '';
  return `<div class="wdg-wrap${state.wdgMovilAbierto ? ' open' : ''}"><div class="wdg-m" onclick="toggleWdgMovil()">${resClima}${resClima && resDolar ? '<hr>' : ''}${resDolar}</div><div class="wdg-grid">${clima}${dolar}</div></div>`;
}
function toggleWdgMovil() { state.wdgMovilAbierto = !state.wdgMovilAbierto; const el = document.querySelector('.wdg-wrap'); if (el) el.classList.toggle('open', !!state.wdgMovilAbierto); }
// Se piden al servidor como mucho cada 5 minutos y se pintan SIN render() (así no se pierde nada de lo
// que se esté tipeando en filtros ni se parpadea la bandeja).
async function cargarWidgets() {
  if (state.widgetsCargando) return;
  if (state.widgets && Date.now() - state.widgetsT < 5 * 60 * 1000) return;
  state.widgetsCargando = true;
  try {
    state.widgets = await api('GET', '/api/widgets');
    state.widgetsT = Date.now();
    const slot = document.getElementById('widgets-slot');
    if (slot) slot.innerHTML = renderWidgetsHtml();
  } catch (e) { /* los widgets son un extra: si fallan, no se muestra nada */ }
  state.widgetsCargando = false;
}

function renderDashboard() {
  const todos = filteredTickets();
  const totalPaginas = Math.max(1, Math.ceil(todos.length / TICKETS_POR_PAGINA));
  if (state.paginaTickets > totalPaginas) state.paginaTickets = totalPaginas;
  if (state.paginaTickets < 1) state.paginaTickets = 1;
  const desde = (state.paginaTickets - 1) * TICKETS_POR_PAGINA;
  const tickets = todos.slice(desde, desde + TICKETS_POR_PAGINA);

  const catOptions = ['todas', ...CAT.CATEGORIAS].map(c => `<option value="${c}" ${state.filters.categoria === c ? 'selected' : ''}>${c === 'todas' ? 'Todas las categorías' : c}</option>`).join('');
  const prioOptions = ['todas', ...CAT.PRIORIDADES].map(p => `<option value="${p}" ${state.filters.prioridad === p ? 'selected' : ''}>${p === 'todas' ? 'Toda prioridad' : p}</option>`).join('');
  const estOptions = ['todos', ...CAT.ESTADOS].map(e => `<option value="${e}" ${state.filters.estado === e ? 'selected' : ''}>${e === 'todos' ? 'Todo estado (sin cerrados ni resueltos)' : e}</option>`).join('');
  const grupoOptions = `<option value="todos">Todos los clientes</option>` + cache.clientes.map(g => `<option value="${g.id}" ${state.filters.grupo === g.id ? 'selected' : ''}>${escapeHtml(g.nombre)}</option>`).join('');
  const agenteOptions = `<option value="todos">Todo el equipo</option><option value="sin-asignar">Sin asignar</option>` + cache.usuarios.map(u => `<option value="${u.id}" ${state.filters.agente === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('');
  const list = tickets.length ? `<div class="stub-list">${tickets.map(t => renderStub(t, false, true)).join('')}</div>` : `<div class="empty-state"><div class="big">No hay tickets que coincidan</div><div>Probá cambiar los filtros o simulá un correo entrante nuevo.</div></div>`;

  const paginacion = todos.length > TICKETS_POR_PAGINA ? `
    <div style="display:flex;align-items:center;justify-content:center;gap:14px;margin-top:18px;">
      <button class="btn btn-ghost" ${state.paginaTickets <= 1 ? 'disabled' : ''} onclick="irAPagina(${state.paginaTickets - 1})">&larr; Anterior</button>
      <span style="font-size:13.5px;color:var(--ink-soft);">Página ${state.paginaTickets} de ${totalPaginas}</span>
      <button class="btn btn-ghost" ${state.paginaTickets >= totalPaginas ? 'disabled' : ''} onclick="irAPagina(${state.paginaTickets + 1})">Siguiente &rarr;</button>
    </div>` : '';

  const u = currentUser();
  const vencidosCount = cache.tickets.filter(t => !esTicketDeReserva(t) && ticketVencido(t)).length;
  cargarWidgets();
  return `${dashboardStyleTag()}
    <div class="dash-saludo">${saludoDelDia()}, ${escapeHtml(u.nombre)} 👋 <span class="dash-saludo-fecha">· ${fechaLargaHoy()}</span></div>
    <div class="page-head"><div><h1>Bandeja de entrada general</h1><div class="sub">${todos.length} ticket${todos.length === 1 ? '' : 's'} visibles${state.filters.fecha ? ` · mostrando tickets del ${state.filters.fecha.split('-').reverse().join('/')}` : ''}${vencidosCount ? ` · <span class="badge-vencido">⏰ ${vencidosCount} vencido${vencidosCount === 1 ? '' : 's'}</span>` : ''}</div></div>
      <div style="display:flex;align-items:center;gap:12px;">
        <button class="btn btn-primary" onclick="openNuevoCorreoModal()">+ Simular correo entrante</button>
        <button type="button" class="dash-profile-chip" onclick="go('perfil')" title="Ir a mi perfil">
          <span class="dash-profile-avatar">${avatarInner(u)}</span>
          <span class="dash-profile-name">${escapeHtml(u.nombre)}</span>
        </button>
      </div></div>
    <div id="widgets-slot">${renderWidgetsHtml()}</div>
    ${renderCargaTrabajo()}
    <div class="filters filters-dash">
      <button class="btn ${state.filters.fecha === hoyStr() ? 'btn-primary' : 'btn-ghost'}" onclick="setFilter('fecha', hoyStr())">Tickets de hoy</button>
      <label class="fecha-picker" title="Buscar tickets de un día específico"><span class="mes-icon">📅</span><input type="date" class="input-fecha" value="${state.filters.fecha}" onchange="setFilter('fecha', this.value)"></label>
      ${state.filters.fecha ? `<button class="btn btn-ghost" onclick="setFilter('fecha','')">Ver todos los días</button>` : ''}
      <select onchange="setFilter('estado', this.value)">${estOptions}</select>
      <select onchange="setFilter('categoria', this.value)">${catOptions}</select>
      <select onchange="setFilter('prioridad', this.value)">${prioOptions}</select>
      <select onchange="setFilter('grupo', this.value)">${grupoOptions}</select>
      <select onchange="setFilter('agente', this.value)">${agenteOptions}</select>
      <input type="search" placeholder="Buscar y presioná Enter…" value="${escapeHtml(state.filters.search)}" onkeydown="if(event.key==='Enter'){ setFilter('search', this.value); }" onsearch="setFilter('search', this.value)">
    </div>
    ${renderFiltrosMovilBloque()}
    ${state.selectedTickets.size ? renderBulkActionBar() : ''}
    ${list}
    ${paginacion}`;
}

/* ---------------- Ticket detail ---------------- */

function recortarCitas(texto) {
  const lineas = texto.split('\n');
  let corte = -1;
  for (let i = 0; i < lineas.length; i++) {
    const l = lineas[i].trim();
    if (/^>{1,}/.test(l)) { corte = i; break; }
    if (/^-{3,}\s*(mensaje original|original message)/i.test(l)) { corte = i; break; }
    if (/^_{5,}$/.test(l)) { corte = i; break; }
    if (/^(el|on)\s.+(escribió|wrote)\s*:?\s*$/i.test(l)) { corte = i; break; }
    if (/^(de|from):\s*.+/i.test(l)) {
      const siguientes = lineas.slice(i + 1, i + 5).join('\n');
      if (/^(enviado|sent|fecha|date):/im.test(siguientes) && /^(para|to):/im.test(siguientes)) { corte = i; break; }
    }
  }
  if (corte === -1) return texto;
  let resultado = lineas.slice(0, corte);
  while (resultado.length && /^[-_]{3,}$/.test(resultado[resultado.length - 1].trim())) resultado.pop();
  return resultado.join('\n').trim();
}
function limpiarCuerpo(texto) {
  const sinCitas = recortarCitas(texto || '');
  return sinCitas.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function renderThreadHtml(t) {
  return t.mensajes.map(m => {
    if (m.tipo === 'nota') {
      return `<div class="msg msg-nota"><div class="msg-head"><span class="msg-autor">🔒 ${escapeHtml(m.autor)} <span class="auto-badge" style="background:var(--stamp-amber-tint);color:var(--stamp-amber);">Nota interna</span></span><span>${fmtDateTime(m.fecha)}</span></div>
        <div class="msg-body">${escapeHtml(limpiarCuerpo(m.cuerpo))}</div></div>`;
    }
    if (m.tipo === 'sistema') {
      return `<div class="msg msg-sistema"><div class="msg-head"><span class="msg-autor">&#9993; ${escapeHtml(m.autor)}</span><span>${fmtDateTime(m.fecha)}</span></div>
        <div class="msg-body">${escapeHtml(limpiarCuerpo(m.cuerpo))}</div>${m.destinatarios.length ? `<div class="msg-destinatarios">Enviado a: ${m.destinatarios.map(escapeHtml).join(', ')}</div>` : ''}</div>`;
    }
    return `<div class="msg msg-${m.tipo}"><div class="msg-head">
        <span class="msg-autor">${escapeHtml(m.autor)}${m.tipo === 'entrante' ? ' · ' + escapeHtml(t.remitenteEmail) : ''}${m.automatico ? ' <span class="auto-badge">&#9889; Automático</span>' : ''}</span>
        <span>${fmtDateTime(m.fecha)}</span></div>
      ${m.cc.length ? `<div class="msg-cc">CC: ${m.cc.map(escapeHtml).join(', ')}</div>` : ''}
      <div class="msg-body">${escapeHtml(limpiarCuerpo(m.cuerpo))}</div>
      ${m.cuerpoHtml ? `<iframe class="msg-html-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" srcdoc="${escapeHtml(m.cuerpoHtml)}" onload="try{var __d=this.contentWindow.document;var __h=Math.max(__d.body ? __d.body.scrollHeight : 0, __d.documentElement ? __d.documentElement.scrollHeight : 0);this.style.height=(__h+16)+'px';}catch(e){}"></iframe>` : ''}
      ${m.adjuntos.length ? renderAdjuntos(t.id, m.id, m.adjuntos) : ''}
      ${m.firmaHtml ? `<div class="msg-firma">${m.firmaHtml}</div>` : ''}</div>`;
  }).join('');
}
// Abre una foto de un mensaje (mail o portal) en grande, tapando la pantalla, en vez de descargarla
// directo — la mayoría de las veces solo hace falta mirarla. Si igual se necesita el archivo, abajo
// queda un botón de descarga aparte. Reutiliza la misma imagen que ya está cargada (mismo <img> src),
// así que no genera ningún pedido nuevo al servidor.
function ampliarImagenAdjunto(url, nombre) {
  const existente = document.getElementById('lightbox-imagen-adjunto');
  if (existente) existente.remove();
  const div = document.createElement('div');
  div.id = 'lightbox-imagen-adjunto';
  div.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(10,15,25,.88);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;cursor:zoom-out;padding:24px;box-sizing:border-box;';
  div.innerHTML = `
    <img src="${url}" alt="${escapeHtml(nombre)}" style="max-width:100%;max-height:82vh;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,.5);cursor:default;">
    <div style="display:flex;gap:10px;cursor:default;">
      <a href="${url}" download="${escapeHtml(nombre)}" class="btn btn-ghost" style="background:#fff;" onclick="event.stopPropagation();">⬇ Descargar</a>
      <button type="button" class="btn btn-ghost" style="background:#fff;" onclick="document.getElementById('lightbox-imagen-adjunto').remove();">✕ Cerrar</button>
    </div>`;
  div.onclick = () => div.remove();
  document.body.appendChild(div);
}
function renderAdjuntos(ticketId, mensajeId, adjuntos) {
  return `<div class="msg-attachments">${adjuntos.map(a => {
    const url = `/api/adjuntos/${ticketId}/${mensajeId}/${a.id}`;
    if (a.tipo === 'imagen') return `<img src="${url}" alt="${escapeHtml(a.nombre)}" class="adjunto-imagen-click" onclick="ampliarImagenAdjunto('${url}','${escapeHtml(a.nombre).replace(/'/g, "\\'")}')">`;
    if (a.tipo === 'video') return `<div class="attach-video-wrap">
        <video controls src="${url}" class="attach-video"></video>
        <a class="attach-file" href="${url}" download="${escapeHtml(a.nombre)}">⬇ Descargar ${escapeHtml(a.nombre)} <span style="opacity:.7;">(${fmtSize(a.size)})</span></a>
      </div>`;
    return `<a class="attach-file" href="${url}" download="${escapeHtml(a.nombre)}">${attachIcon(a.tipo)} ${escapeHtml(a.nombre)} <span style="opacity:.7;">(${fmtSize(a.size)})</span></a>`;
  }).join('')}</div>`;
}

// Estilos propios de la ficha de ticket: burbujas de mensaje estilo WhatsApp (con "colita") y
// caja de respuesta con look más moderno (pestañas subrayadas, tipo Outlook nuevo).
function ticketStyleTag() {
  return `<style id="ticket-style-v2">
    .adjunto-imagen-click{cursor:zoom-in;}
    .thread{gap:10px !important;}
    .msg{border-radius:16px !important;box-shadow:0 1px 2px rgba(15,42,77,.06),0 4px 10px -6px rgba(15,42,77,.12) !important;position:relative;max-width:100%;}
    /* Evita que una URL larga sin espacios (frecuente en correos con imágenes embebidas) empuje
       el ancho de la burbuja y desborde la pantalla. */
    .msg-body{overflow-wrap:anywhere;word-break:break-word;}
    .msg-html-frame{max-width:100%;width:100%;min-height:40px;border:none;display:block;}
    .msg-entrante{border-top-left-radius:4px !important;}
    .msg-entrante::before{content:'';position:absolute;left:-7px;top:0;width:0;height:0;border:8px solid transparent;border-top-color:#fff;border-left:0;transform:rotate(-8deg);}
    .msg-saliente{border-top-right-radius:4px !important;}
    .msg-saliente::before{content:'';position:absolute;right:-7px;top:0;width:0;height:0;border:8px solid transparent;border-top-color:var(--brand);border-right:0;transform:rotate(8deg);}
    .msg-nota{border-radius:12px !important;}
    .msg-sistema{border-radius:12px !important;}

    .reply-box{border-radius:16px !important;box-shadow:0 1px 2px rgba(15,42,77,.05),0 10px 24px -14px rgba(15,42,77,.25) !important;}
    .reply-tabs{background:none !important;padding:0 !important;border-bottom:1px solid var(--line);border-radius:0 !important;width:100% !important;gap:18px !important;margin-bottom:18px !important;display:flex;}
    .reply-tab{background:none !important;border:none !important;padding:8px 2px 12px !important;font-size:13.5px;font-weight:600;color:var(--ink-soft);border-bottom:2px solid transparent !important;border-radius:0 !important;position:relative;top:1px;transition:color .15s ease,border-color .15s ease;box-shadow:none !important;}
    .reply-tab:hover{color:var(--brand);}
    .reply-tab.active{color:var(--brand) !important;border-bottom-color:var(--brand) !important;background:none !important;box-shadow:none !important;}
    .reply-box textarea{border-radius:12px !important;}
    .reply-box textarea:focus,.reply-box input:focus,.reply-box select:focus{outline:none;border-color:var(--brand-2);box-shadow:0 0 0 3px rgba(61,126,240,.15);}
    .reply-actions{display:flex;justify-content:flex-end;}

    /* Fila Categoría / Prioridad / Estado / Asignado a / Cliente — selects con más presencia:
       tarjeta redondeada, flecha propia, brillo al enfocar. */
    .meta-grid{gap:14px !important;}
    .meta-grid .field label{color:var(--brand) !important;font-size:11.5px !important;}
    .meta-grid .field select{appearance:none;-webkit-appearance:none;width:100%;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%231E56C7'%3E%3Cpath fill-rule='evenodd' d='M5.23 7.21a.75.75 0 011.06.02L10 10.94l3.71-3.71a.75.75 0 111.06 1.06l-4.24 4.24a.75.75 0 01-1.06 0L5.21 8.29a.75.75 0 01.02-1.08z' clip-rule='evenodd'/%3E%3C/svg%3E") no-repeat right 12px center/16px;border:1.5px solid var(--line-strong) !important;border-radius:10px !important;padding:10px 34px 10px 12px !important;font-weight:600;color:var(--ink);box-shadow:0 1px 2px rgba(15,42,77,.04);transition:border-color .15s ease,box-shadow .15s ease,transform .15s ease;cursor:pointer;}
    .meta-grid .field select:hover{border-color:var(--brand-2) !important;transform:translateY(-1px);}
    .meta-grid .field select:focus{outline:none;border-color:var(--brand-2) !important;box-shadow:0 0 0 3px rgba(61,126,240,.18);}
    .meta-grid .field input[list]{width:100%;border:1.5px solid var(--line-strong) !important;border-radius:10px !important;padding:10px 12px !important;font-weight:600;color:var(--ink);box-shadow:0 1px 2px rgba(15,42,77,.04);transition:border-color .15s ease,box-shadow .15s ease,transform .15s ease;box-sizing:border-box;}
    .meta-grid .field input[list]:hover{border-color:var(--brand-2) !important;transform:translateY(-1px);}
    .meta-grid .field input[list]:focus{outline:none;border-color:var(--brand-2) !important;box-shadow:0 0 0 3px rgba(61,126,240,.18);}

    /* Cuadro del número de ticket (arriba de la ficha) — antes era solo texto gris, ahora un
       "sello" a juego con el resto del diseño (mismo estilo que el número en la bandeja). */
    .ticket-num-big{display:inline-block;font-family:var(--font-mono) !important;font-size:13px !important;font-weight:700;letter-spacing:.03em;color:#fff !important;background:linear-gradient(160deg,#0F2A4D 0%,#1B3F73 100%);padding:6px 14px;border-radius:8px;box-shadow:0 4px 10px -4px rgba(15,42,77,.4);margin-bottom:6px;}
  </style>`;
}
function toggleTkPanel() { state.tkPanelAbierto = !state.tkPanelAbierto; const p = document.querySelector('.tk-panel'); if (p) p.classList.toggle('tk-abierto', !!state.tkPanelAbierto); const b = document.querySelector('.tk-sum'); if (b) b.setAttribute('aria-expanded', state.tkPanelAbierto ? 'true' : 'false'); }
function toggleTkMenu(ev) {
  ev.stopPropagation();
  const m = ev.currentTarget.closest('.tk-more');
  const abierto = m.classList.contains('open');
  document.querySelectorAll('.tk-more.open').forEach(x => x.classList.remove('open'));
  if (!abierto) m.classList.add('open');
}
document.addEventListener('click', () => document.querySelectorAll('.tk-more.open').forEach(x => x.classList.remove('open')));
function renderTicket(id) {
  const t = cache.tickets.find(x => x.id === id);
  if (!t) return `<button class="back-link" onclick="go('dashboard')">&larr; Volver</button><div class="empty-state cargando">Cargando…</div>`;
  const catOptions = CAT.CATEGORIAS.map(c => `<option value="${c}" ${t.categoria === c ? 'selected' : ''}>${c}</option>`).join('');
  const prioOptions = CAT.PRIORIDADES.map(p => `<option value="${p}" ${t.prioridad === p ? 'selected' : ''}>${p}</option>`).join('');
  const estOptions = CAT.ESTADOS.map(e => `<option value="${e}" ${t.estado === e ? 'selected' : ''}>${e}</option>`).join('');
  const asignOptions = `<option value="">Sin asignar</option>` + cache.usuarios.map(u => `<option value="${u.id}" ${t.asignadoA === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)} (${u.cargo})</option>`).join('');
  const grupoOptions = `<option value="">Sin cliente asignado</option>` + cache.clientes.map(g => `<option value="${g.id}" ${t.grupoId === g.id ? 'selected' : ''}>${escapeHtml(g.nombre)}</option>`).join('');
  const thread = renderThreadHtml(t);
  const lastMsg = t.mensajes[t.mensajes.length - 1];
  const uid_ = currentUser().id;
  const u = currentUser();
  return `${ticketStyleTag()}
    <button class="back-link tk-back" onclick="volverDesdeTicket()">&larr; ${state.ticketVolverA === 'reservas' ? 'Volver a Reservas' : 'Volver a la bandeja general'}</button>
    <div class="ticket-head tk-head">
      ${t.necesitaAtencion ? `<div class="tk-alert">${iconoLucide('bell-ring')}Respondió el cliente<span>Requiere tu respuesta</span></div>` : ''}
      <div class="tk-top">
        <span class="tk-num">${t.numero}</span>
        <span class="tk-estado"><i class="tk-dot tk-dot-${slug(t.estado)}"></i>${escapeHtml(t.estado)}</span>
        ${t.satisfaccion === 'si' ? `<span class="tk-pill tk-pill-ok">${iconoLucide('smile')}Cliente conforme</span>` : ''}
        ${t.satisfaccion === 'no' ? `<span class="tk-pill tk-pill-bad">${iconoLucide('frown')}Cliente no conforme</span>` : ''}
        ${t.reservasPendientes > 0 ? `<span class="tk-pill tk-pill-ok">${iconoLucide('calendar')}${t.reservasPendientes > 1 ? t.reservasPendientes + ' reservas agendadas' : 'Reserva agendada'}</span>` : ''}
      </div>
      <h1>${escapeHtml(t.asunto)}</h1>
      <div class="tk-meta">
        <span>${iconoLucide('user')}<b>${escapeHtml(t.remitenteNombre)}</b></span>
        <span>${iconoLucide('mail')}${escapeHtml(t.remitenteEmail)}</span>
        <span>${iconoLucide('calendar')}Creado ${fmtDateTime(t.creado)}</span>
        ${lastMsg ? `<span>${iconoLucide('corner-up-left')}Última respuesta: <b>${escapeHtml(lastMsg.autor)}</b> · ${fmtDateTime(lastMsg.fecha)}</span>` : ''}
      </div>
      <div class="tk-acts">
        ${t.asignadoA !== uid_ ? `<button type="button" class="btn btn-primary tk-btn" onclick="tomarTicket('${t.id}')">${iconoLucide('user-check')}Tomar este ticket</button>` : ''}
        ${(!esTicketDeReserva(t) && !(t.serviciosTecnicos || []).some(s => s.estado !== 'realizado')) ? `<button type="button" class="btn btn-ghost tk-btn" onclick="openAgendarServicioModal('${t.id}')">${iconoLucide('calendar-plus')}Agendar servicio técnico</button>` : ''}
        ${!esTicketDeReserva(t) ? `<button type="button" class="btn btn-ghost tk-btn tk-sec" onclick="irAPedidoDeTagDesdeTicket('${t.id}')">${iconoLucide('tags')}Pedido de Tag</button>` : ''}
        <a class="btn btn-ghost tk-btn btn-ubic tk-sec" href="/api/tickets/${t.id}/pdf" target="_blank" rel="noopener">${ICONO_PDF} Exportar PDF</a>
        ${urlUbicacionCliente(t.grupoId) ? `<a class="btn btn-ghost tk-btn btn-ubic tk-sec" href="${urlUbicacionCliente(t.grupoId)}" target="_blank" rel="noopener">${ICONO_UBICACION} Ver ubicación</a>` : ''}
        <div class="tk-more">
          <button type="button" class="btn btn-ghost tk-btn tk-btn-mas" onclick="toggleTkMenu(event)" aria-haspopup="true">${iconoLucide('ellipsis')}<span class="tk-mas-t">Más</span></button>
          <div class="tk-menu">
            ${!esTicketDeReserva(t) ? `<button type="button" class="tk-menu-m" onclick="irAPedidoDeTagDesdeTicket('${t.id}')">${iconoLucide('tags')}Pedido de Tag</button>` : ''}
            <a class="tk-menu-m tk-menu-a" href="/api/tickets/${t.id}/pdf" target="_blank" rel="noopener">${ICONO_PDF} Exportar PDF</a>
            ${urlUbicacionCliente(t.grupoId) ? `<a class="tk-menu-m tk-menu-a" href="${urlUbicacionCliente(t.grupoId)}" target="_blank" rel="noopener">${ICONO_UBICACION} Ver ubicación</a>` : ''}
            <hr class="tk-menu-m">
            <button type="button" onclick="openFusionarTicketModal('${t.id}')">${iconoLucide('git-merge')}Fusionar con otro ticket</button>
            <hr>
            <button type="button" class="tk-del" onclick="eliminarTicket('${t.id}')">${iconoLucide('trash-2')}Eliminar ticket</button>
          </div>
        </div>
      </div>
      <button type="button" class="tk-sum" onclick="toggleTkPanel()" aria-expanded="${state.tkPanelAbierto ? 'true' : 'false'}"><b>Clasificación</b><span class="tk-sum-pr tk-sum-pr-${slug(t.prioridad)}">${escapeHtml(t.prioridad)}</span><span class="tk-sum-t">${escapeHtml(t.categoria)}${t.categoria === 'Soporte Técnico' && t.subcategoria ? ' · ' + escapeHtml(t.subcategoria) : ''}</span><span class="tk-sum-ch">${iconoLucide('chevron-down')}</span></button>
      <div class="tk-panel${state.tkPanelAbierto ? ' tk-abierto' : ''}">
        <div class="tk-group tk-g-clas">
          <p class="tk-grp">Clasificación</p>
          <div class="tk-fields">
            <div class="field"><label>Categoría</label><select onchange="updateTicketField('${t.id}','categoria', this.value)">${catOptions}</select></div>
            ${t.categoria === 'Soporte Técnico' ? `<div class="field" id="subcategoria-field-${t.id}"><label>Subcategoría</label><select onchange="onSubcatChange('${t.id}', this)">${subcatOptions(t.subcategoria)}</select></div>` : ''}
            <div class="field"><label>Prioridad</label><select onchange="updateTicketField('${t.id}','prioridad', this.value)">${prioOptions}</select></div>
            <div class="field"><label>Estado</label><select onchange="updateTicketField('${t.id}','estado', this.value)">${estOptions}</select></div>
          </div>
        </div>
        <div class="tk-group">
          <p class="tk-grp">Responsable</p>
          <div class="tk-fields">
            <div class="field"><label>Asignado a</label><select onchange="updateTicketField('${t.id}','asignadoA', this.value)">${asignOptions}</select></div>
            <div class="field"><label>Cliente</label><select onchange="updateTicketField('${t.id}','clienteId', this.value)">${grupoOptions}</select></div>
          </div>
        </div>
        <div class="tk-group">
          <p class="tk-grp">Ubicación <span class="tk-info" tabindex="0" title="Datos descriptivos: la Torre se usa para precargar el Pedido de Tag y el Apto. es la unidad. No reemplazan al Cliente asignado.">${iconoLucide('info')}</span></p>
          <div class="tk-fields">
            <div class="field"><label>Torre</label><input value="${escapeHtml(t.torre || '')}" placeholder="Ej: Torre 1" onchange="updateTicketField('${t.id}','torre', this.value)"></div>
            <div class="field"><label>Apto.</label><input value="${escapeHtml(t.edificio || '')}" placeholder="Ej: 804" onchange="updateTicketField('${t.id}','edificio', this.value)"></div>
          </div>
        </div>
      </div>
    </div>
    ${esTicketDeReserva(t) ? renderReservaCalendario(t) : ''}
    ${renderServiciosTecnicosDelTicket(t)}
    ${renderChecklistTicket(t)}
    ${renderHistorialClienteTicket(t)}
    ${renderAceptacionesTicket(t)}
    <div class="thread">${thread}${renderBorradorAuto(t)}</div>
    <div class="reply-box">
      <div class="reply-tabs">
        <button class="reply-tab ${state.replyTab === 'saliente' ? 'active' : ''}" onclick="setReplyTab('saliente')">Responder como agente</button>
        <button class="reply-tab ${state.replyTab === 'entrante' ? 'active' : ''}" onclick="setReplyTab('entrante')">Simular respuesta del solicitante</button>
        <button class="reply-tab ${state.replyTab === 'nota' ? 'active' : ''}" onclick="setReplyTab('nota')">🔒 Nota interna</button>
      </div>
      <form onsubmit="return submitReply(event, '${t.id}')">
        ${state.replyTab === 'saliente' && cache.respuestas.length ? `
        <div class="field"><label>Respuesta predefinida</label><select onchange="insertCanned(this)"><option value="">Elegir una respuesta…</option>${cache.respuestas.map(r => `<option value="${r.id}">${escapeHtml(r.titulo)}</option>`).join('')}</select></div>` : ''}
        ${state.replyTab === 'nota' ? `<div class="hint-text" style="margin-bottom:10px;">Esta nota es solo para uso interno del equipo. El cliente nunca la ve, ni en el portal ni por correo.</div>` : ''}
        <div class="field" style="margin-bottom:0;"><textarea name="cuerpo" placeholder="${state.replyTab === 'saliente' ? 'Escribí tu respuesta…' : state.replyTab === 'nota' ? 'Escribí la nota interna…' : 'Escribí el correo que llegaría del solicitante…'}" oninput="state.replyDraftCuerpo=this.value;" required>${escapeHtml(state.replyDraftCuerpo || '')}</textarea></div>
        ${state.replyTab === 'saliente' && u.firma_html ? `<label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:13px;color:var(--ink-soft);"><input type="checkbox" name="incluirFirma" checked> Incluir mi firma</label>` : ''}
        ${state.replyTab === 'saliente' ? `
        <div class="field" style="margin-top:12px;"><label>CC (copia a)</label><input name="cc" type="text" value="${escapeHtml(ccSugeridoParaTicket(t))}" placeholder="otro-correo@ejemplo.com, otro2@ejemplo.com"><div class="hint-text">Se completa solo con quienes estuvieron en copia en este ticket. Podés editarlo antes de enviar.</div></div>
        <div class="field"><label>Adjuntar archivos</label><input type="file" multiple accept="image/*,video/*,application/pdf" onchange="addPendingAttachments(this)"><div class="hint-text">Imágenes, PDF o video, máx. 20 MB.</div><div id="pending-attachments">${renderPendingChips()}</div></div>
        ${cache.documentosLegales.filter(d => d.activo).length ? `
        <div class="field"><label>Pedir aceptación de un documento (opcional)</label><select name="documentoLegalId"><option value="">Ninguno</option>${cache.documentosLegales.filter(d => d.activo).map(d => `<option value="${d.id}">${escapeHtml(d.nombre)}</option>`).join('')}</select><div class="hint-text">Se le agrega al cliente un enlace para leer y aceptar ese documento, con registro de fecha, hora e IP.</div></div>` : ''}` : ''}
        <div class="reply-actions"><button type="submit" class="btn btn-primary">${state.replyTab === 'saliente' ? 'Enviar respuesta' : state.replyTab === 'nota' ? 'Guardar nota interna' : 'Simular correo entrante'}</button></div>
      </form>
    </div>`;
}

/* ---------------- Clientes ---------------- */

// Estilos de la fila de cliente: se separan de ".stub" (pensado para tickets, con el motivo del
// "número de ticket" recortado tipo boleto) porque ese diseño no funciona para clientes — en
// celular quedaba una franja angosta con el texto "portal" cortado y el botón Eliminar gigante y
// rojo ocupando todo el ancho, fácil de tocar sin querer. Acá el ícono es un círculo chico y
// "Eliminar" se movió a la ficha del cliente (ya estaba ahí también), para no arriesgar un borrado
// accidental al scrollear la lista en el celular.
function clientesRowStyleTag() {
  return `<style id="clientes-row-style-v1">
    .cliente-row{display:flex;align-items:center;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;box-shadow:var(--shadow);cursor:pointer;text-align:left;width:100%;transition:border-color .15s ease,transform .15s ease;}
    .cliente-row:hover{border-color:var(--line-strong);transform:translateY(-1px);}
    .cliente-row-icon{width:38px;height:38px;border-radius:50%;background:var(--brand-tint);color:var(--brand);display:flex;align-items:center;justify-content:center;font-size:16px;flex:none;}
    .cliente-row-body{flex:1;min-width:0;}
    .cliente-row-nombre{font-weight:600;font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .cliente-row-sub{font-size:12.5px;color:var(--ink-soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px;}
    .cliente-row-meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;}
    .cliente-row-chevron{flex:none;color:var(--gray);font-size:20px;}
  </style>`;
}
const ICONO_EDIFICIO_CLIENTE = `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="ecgl" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#D5E1F2"/></linearGradient><linearGradient id="ecgr" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#EEF4FC"/><stop offset="1" stop-color="#B9CBE4"/></linearGradient><linearGradient id="ecgw" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5FA2F5"/><stop offset="1" stop-color="#1E56C7"/></linearGradient></defs>
<path d="M8 40 32 52v8L8 48z" fill="url(#ecgl)" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<path d="M32 52 56 40v8L32 60z" fill="url(#ecgr)" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<path d="M32 28 56 40 32 52 8 40z" fill="#fff" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<g fill="url(#ecgw)"><path d="M11 43.5 29 52.5v3L11 46.5z"/><path d="M35 52.5 53 43.5v3L35 55.5z" opacity=".85"/></g>
<path d="M20 8 32 14v30L20 38z" fill="url(#ecgl)" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<path d="M32 14 44 8v30L32 44z" fill="url(#ecgr)" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<path d="M32 2 44 8 32 14 20 8z" fill="#fff" stroke="#9FB4D3" stroke-width=".7" stroke-linejoin="round"/>
<path d="M32 5 38 8 32 11 26 8z" fill="#E1EAF7"/>
<g fill="url(#ecgw)"><path d="M22 9 30 13v2.5L22 11.5z"/><path d="M22 15 30 19v2.5L22 17.5z"/><path d="M22 21 30 25v2.5L22 23.5z"/><path d="M22 27 30 31v2.5L22 29.5z"/><path d="M22 33 30 37v2.5L22 35.5z"/></g><g fill="url(#ecgw)"><path d="M34 13 42 9v2.5L34 15.5z" opacity=".85"/><path d="M34 19 42 15v2.5L34 21.5z" opacity=".85"/><path d="M34 25 42 21v2.5L34 27.5z" opacity=".85"/><path d="M34 31 42 27v2.5L34 33.5z" opacity=".85"/><path d="M34 37 42 33v2.5L34 39.5z" opacity=".85"/></g></svg>`;
const IMG_CLIENTE_ADMIN = "data:image/png;base64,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";
const IMG_CLIENTE_OTROS = "data:image/png;base64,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";
function renderGrupoRow(g) {
  const rol = g.rolCliente;
  const tile = rol === 'Edificio' ? ICONO_EDIFICIO_CLIENTE
    : rol === 'Administración' ? `<img src="${IMG_CLIENTE_ADMIN}" alt="" class="cr-img cr-img-adm">`
    : rol === 'Apartamento' ? iconoLucide('house', 'cr-lu')
    : `<img src="${IMG_CLIENTE_OTROS}" alt="" class="cr-img">`;
  const nEdif = rol === 'Administración' ? cache.clientes.filter(c => c.administradoPorId === g.id && c.rolCliente === 'Edificio').length : 0;
  const chips = [
    rol === 'Administración' ? `<span class="cr-chip">${iconoLucide('building-2')}${nEdif} ${nEdif === 1 ? 'edificio' : 'edificios'}</span>` : '',
    rol && !['Edificio', 'Administración'].includes(rol) ? `<span class="cr-chip">${escapeHtml(rol)}</span>` : '',
    g.administradoPorNombre ? `<span class="cr-chip cr-chip-soft">Adm. por ${escapeHtml(g.administradoPorNombre)}</span>` : '',
    g.tienePortal ? `<span class="cr-chip cr-chip-ok">${iconoLucide('lock')}Portal</span>` : ''
  ].filter(Boolean).join('');
  const lineas = [
    g.direccion ? `<span>${iconoLucide('map-pin')}${escapeHtml(g.direccion)}</span>` : '',
    g.telefono ? `<span>${iconoLucide('phone')}${escapeHtml(g.telefono)}</span>` : ''
  ].filter(Boolean).join('');
  return `
    <button type="button" class="cr-row" onclick="openGrupoDetail('${g.id}')">
      <span class="cr-ico ${rol === 'Administración' ? 'cr-ico-adm' : ''}">${tile}</span>
      <span class="cr-body">
        <span class="cr-nombre">${escapeHtml(g.nombre)}</span>
        ${lineas ? `<span class="cr-ln">${lineas}</span>` : `<span class="cr-ln cr-ln-vacio">Sin dirección cargada</span>`}
        ${chips ? `<span class="cr-chips">${chips}</span>` : ''}
      </span>
      <span class="cr-chev">${iconoLucide('chevron-right')}</span>
    </button>`;
}
// Clientes separados en Edificios / Administraciones / Otros, porque hoy conviven dos niveles de
// agrupamiento (Administración → Edificios que gestiona, y Edificio → Apartamentos que lo integran)
// usando el mismo campo "administrado por"; separarlos en pestañas evita que una lista larga mezcle
// edificios, administraciones y apartamentos sin distinción.
function renderGrupos() {
  const tab = state.clientesTab || 'edificios';
  const edificios = cache.clientes.filter(c => c.rolCliente === 'Edificio');
  const administraciones = cache.clientes.filter(c => c.rolCliente === 'Administración');
  const apartamentosSueltos = cache.clientes.filter(c => c.rolCliente === 'Apartamento' && !c.administradoPorId);
  const otros = cache.clientes.filter(c => !['Edificio', 'Administración'].includes(c.rolCliente) && !(c.rolCliente === 'Apartamento' && c.administradoPorId));
  const tabsHtml = [
    { v: 'edificios', ico: 'building-2', label: 'Edificios', n: edificios.length },
    { v: 'administraciones', ico: 'folder-open', label: 'Administraciones', n: administraciones.length },
    { v: 'otros', ico: 'users', label: 'Otros clientes', n: otros.length }
  ].map(t => `<button class="cl-seg-b ${tab === t.v ? 'on' : ''}" type="button" onclick="state.clientesTab='${t.v}'; render();">${iconoLucide(t.ico)}${t.label}<b>${t.n}</b></button>`).join('');
  const grupoCompleto = tab === 'edificios' ? edificios : tab === 'administraciones' ? administraciones : otros;
  const avisoApartamentosSueltos = tab === 'otros' && apartamentosSueltos.length
    ? `<div class="hint-text" style="margin-bottom:10px;">Hay ${apartamentosSueltos.length} apartamento${apartamentosSueltos.length === 1 ? '' : 's'} sin edificio asignado (rol "Apartamento" sin "Administrado por"); quedan listados acá abajo, en Otros.</div>` : '';
  return `${clientesRowStyleTag()}<div class="page-head"><div><h1>Clientes</h1><div class="sub">Edificios con sus apartamentos, administraciones con los edificios que gestionan, y el resto de los clientes.</div></div>
      <div class="page-head-actions">
        <button class="btn btn-ghost cl-btn" onclick="openImportarClientesModal()">${iconoLucide('upload')}Importar desde Excel</button>
        <button class="btn btn-primary cl-btn" onclick="openNuevoGrupoModal()">${iconoLucide('plus')}Nuevo cliente</button>
      </div></div>
    <div class="cl-seg">${tabsHtml}</div>
    <div class="cl-search">${iconoLucide('search')}
      <input type="search" placeholder="Buscar por nombre, dirección o teléfono…" value="${escapeHtml(state.clientesBusqueda || '')}" oninput="refrescarBusquedaClientes(this.value)">
    </div>
    ${avisoApartamentosSueltos}<div id="clientes-lista">${renderListaGrupos(grupoCompleto, tab)}</div>`;
}
// Recalcula solo la lista de clientes filtrada (no toda la página), para que el input de búsqueda
// no pierda el foco ni el cursor con cada letra que se escribe — a diferencia de un render() completo.
function refrescarBusquedaClientes(valor) {
  state.clientesBusqueda = valor;
  const el = document.getElementById('clientes-lista');
  if (!el) return;
  const tab = state.clientesTab || 'edificios';
  const edificios = cache.clientes.filter(c => c.rolCliente === 'Edificio');
  const administraciones = cache.clientes.filter(c => c.rolCliente === 'Administración');
  const otros = cache.clientes.filter(c => !['Edificio', 'Administración'].includes(c.rolCliente) && !(c.rolCliente === 'Apartamento' && c.administradoPorId));
  const grupoCompleto = tab === 'edificios' ? edificios : tab === 'administraciones' ? administraciones : otros;
  el.innerHTML = renderListaGrupos(grupoCompleto, tab);
}
function renderListaGrupos(grupoCompleto, tab) {
  const busqueda = (state.clientesBusqueda || '').trim().toLowerCase();
  const grupo = busqueda
    ? grupoCompleto.filter(g => [g.nombre, g.direccion, g.telefono, g.correo, g.administradoPorNombre].filter(Boolean).some(v => v.toLowerCase().includes(busqueda)))
    : grupoCompleto;
  const mensajeVacio = busqueda ? `No hay ningún cliente que coincida con "${escapeHtml(state.clientesBusqueda.trim())}".` : tab === 'edificios' ? 'Todavía no diste de alta ningún edificio.' : tab === 'administraciones' ? 'Todavía no diste de alta ninguna administración.' : 'No hay otros clientes cargados.';
  return grupo.length ? `<div class="cr-list">${grupo.map(renderGrupoRow).join('')}</div>` : `<div class="empty-state"><div class="big">${mensajeVacio}</div></div>`;
}

async function renderGrupoDetailAsync(id) {
  const g = cache.clientes.find(x => x.id === id);
  if (!g) return `<div class="empty-state">Cliente no encontrado.</div>`;
  const tickets = await loadClienteDetalleTickets(id);
  const list = tickets.length ? `<div class="stub-list">${tickets.map(t => renderStub(t)).join('')}</div>` : `<div class="empty-state"><div class="big">Este cliente todavía no tiene tickets</div></div>`;
  // Proveedores y Servicios: por ahora solo lo cargan/ven cuentas Administración, para los edificios
  // que ellas mismas administran.
  if (g.rolCliente === 'Administración') { cache.proveedores = await api('GET', '/api/proveedores'); }
  const serviciosTecnicosCliente = await api('GET', `/api/clientes/${id}/servicios-tecnicos`).catch(() => []);
  const contratoMantenimiento = g.esMantenimiento ? await api('GET', `/api/clientes/${id}/contrato-mantenimiento`).catch(() => null) : null;
  return `${ticketStyleTag()}${clientesRowStyleTag()}<div class="cd-detalle">
    <button class="back-link" onclick="go('grupos')">&larr; Volver a clientes</button>
    <div class="ticket-head">
      <div class="ticket-head-top"><div><div class="cd-tag">${escapeHtml(String(g.rolCliente || 'Cliente').toUpperCase())}</div><div class="ticket-num-big">CLIENTE</div><h1>${escapeHtml(g.nombre)}</h1>
        <div class="ticket-from">${[g.direccion, g.telefono, g.correo].filter(Boolean).map(escapeHtml).join(' · ')}</div>
        ${g.correoInformes ? `<div class="ticket-from">📧 Informes a: <strong>${escapeHtml(g.correoInformes)}</strong></div>` : ''}
        <div class="ticket-from">Portal de cliente: ${g.tienePortal ? `<strong style="color:var(--stamp-green);">habilitado</strong>` : '<strong style="color:var(--gray);">sin configurar</strong>'}</div>
        ${g.administradoPorNombre ? `<div class="ticket-from">Administrado por: <strong>${escapeHtml(g.administradoPorNombre)}</strong></div>` : ''}
      </div>
        ${g.rolCliente ? `<div class="stamp stamp-abierto">${escapeHtml(g.rolCliente)}</div>` : ''}</div>
      <div class="cd-desk" style="display:flex;gap:8px;margin-top:16px;padding-top:16px;border-top:1px dashed var(--line-strong);">
        <button class="btn btn-ghost" onclick="openEditarGrupoModal('${g.id}')">Editar cliente</button>
        <button class="btn btn-danger" onclick="deleteGrupo('${g.id}')">Eliminar</button></div>
      <div class="cd-mob"><button class="btn btn-primary cd-edit" onclick="openEditarGrupoModal('${g.id}')">${iconoLucide('pencil')} Editar cliente</button><button class="cd-more" aria-label="Más opciones" onclick="openMenuCliente('${g.id}')">${iconoLucide('ellipsis')}</button></div>
    </div>
    ${renderDependientesGrupo(g)}
    ${g.rolCliente === 'Administración' ? renderProveedoresGrupo(g) : ''}
    ${g.esMantenimiento ? renderContratoMantenimientoGrupo(g, contratoMantenimiento) : ''}
    ${renderHistorialServiciosTecnicosCliente(serviciosTecnicosCliente)}
    <div class="page-head"><div><h1 style="font-size:18px;">Tickets de este cliente</h1><div class="sub">${tickets.length} en total</div></div></div>
    ${list}</div>`;
}
// Historial de servicios técnicos hechos a este cliente/edificio a lo largo del tiempo, con su
// comprobante si ya se generó uno — para responder rápido "¿cuántas veces vinieron?".
function renderHistorialServiciosTecnicosCliente(servicios) {
  if (!servicios || !servicios.length) return '';
  return `<div class="page-head"><div><h1 style="font-size:18px;">🛠️ Servicios técnicos</h1><div class="sub">${servicios.length} en total</div></div></div>
    <div class="stub-list" style="margin-bottom:18px;">${servicios.map(s => `
      <div class="user-row" style="border:1px solid var(--line);cursor:pointer;" onclick="verDetalleServicioTecnicoDesdeTicket('${s.id}')">
        <div class="avatar">${s.estado === 'realizado' ? '✅' : s.estado === 'en_curso' ? '🚗' : '🕒'}</div>
        <div style="flex:1;"><div class="u-name">${escapeHtml(s.titulo)}</div>
          <div class="u-sub">${s.todo_el_dia ? new Date(s.fecha_hora).toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' }) : new Date(s.fecha_hora).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Montevideo' })}${s.comprobante_numero ? ' · Comprobante ' + escapeHtml(s.comprobante_numero) : ''}</div></div>
        <span class="stamp stamp-${s.estado === 'realizado' ? 'resuelto' : s.estado === 'en_curso' ? 'en-progreso' : 'abierto'}">${s.estado === 'realizado' ? 'Realizado' : s.estado === 'en_curso' ? 'En curso' : 'Pendiente'}</span>
      </div>`).join('')}</div>`;
}
// Si este cliente es un "padre" (Administración o Edificio), lista a los clientes que tiene a cargo
// (edificios o apartamentos, según el caso) para poder entrar a cada uno con un clic.
function renderDependientesGrupo(g) {
  const dependientes = cache.clientes.filter(c => c.administradoPorId === g.id);
  if (!dependientes.length) return '';
  const titulo = g.rolCliente === 'Administración' ? 'Edificios que administra' : g.rolCliente === 'Edificio' ? 'Apartamentos' : 'Clientes a cargo';
  return `<div class="page-head"><div><h1 style="font-size:18px;">${titulo}</h1><div class="sub">${dependientes.length} en total</div></div></div>
    <div class="cr-list">${dependientes.map(renderGrupoRow).join('')}</div>`;
}
// Empresas de mantenimiento cargadas para los edificios que administra esta Administración. Por
// ahora solo campos mínimos (nombre, edificio, teléfono, correo) — se va a ir ampliando.
function edificiosDeAdministracion(administracionId) {
  return cache.clientes.filter(c => c.administradoPorId === administracionId && c.rolCliente === 'Edificio');
}
function renderProveedoresGrupo(g) {
  const edificioIds = edificiosDeAdministracion(g.id).map(e => e.id);
  const proveedores = (cache.proveedores || []).filter(p => edificioIds.includes(p.edificio_cliente_id));
  const rows = proveedores.map(p => `
    <div class="user-row" style="border:1px solid var(--line);">
      <div class="avatar">🔧</div>
      <div style="flex:1;"><div class="u-name">${escapeHtml(p.nombre)}</div>
        <div class="u-sub">${escapeHtml(p.edificio_nombre)}${[p.telefono, p.correo].filter(Boolean).length ? ' · ' + [p.telefono, p.correo].filter(Boolean).map(escapeHtml).join(' · ') : ''}</div></div>
      <button type="button" class="btn btn-danger" onclick="borrarProveedor('${p.id}', '${g.id}')">Eliminar</button>
    </div>`).join('');
  return `<div class="page-head"><div><h1 style="font-size:18px;">🔧 Proveedores y Servicios</h1><div class="sub">Empresas de mantenimiento por edificio</div></div>
      ${edificioIds.length ? `<button type="button" class="btn btn-ghost" onclick="openNuevoProveedorModal('${g.id}')">+ Nuevo proveedor</button>` : ''}</div>
    ${!edificioIds.length ? `<div class="hint-text" style="margin-bottom:14px;">Esta administración todavía no tiene edificios a cargo; asignale al menos uno antes de cargar proveedores.</div>` : ''}
    ${proveedores.length ? rows : (edificioIds.length ? `<div class="hint-text" style="margin-bottom:14px;">Todavía no hay proveedores cargados.</div>` : '')}`;
}
/* ---------------- Contrato de mantenimiento (clientes marcados "Cliente de mantenimiento") ----------------
   Un solo contrato por cliente, que cubre uno o varios sistemas (CCTV, Portería, Redes, Control de
   acceso, Sistema de Incendio, u otro que se agregue a mano). El cobro es mensual y aparte — acá solo
   se agenda: cuando falten 7 días para la "próxima visita", el sistema genera solo el turno de
   Servicio Técnico correspondiente (sin ticket ni costos) y calcula la siguiente fecha. */
const FRECUENCIAS_MANTENIMIENTO = [{ v: 1, label: 'Mensual' }, { v: 2, label: 'Bimestral' }, { v: 3, label: 'Trimestral' }, { v: 4, label: 'Cuatrimestral' }];
function frecuenciaMantenimientoLabel(meses) {
  const f = FRECUENCIAS_MANTENIMIENTO.find(x => x.v === Number(meses));
  return f ? f.label : `Cada ${meses} meses`;
}
function renderContratoMantenimientoGrupo(g, contrato) {
  return `<div class="page-head"><div><h1 style="font-size:18px;">🔧 Contrato de mantenimiento</h1><div class="sub">${contrato ? (contrato.activo ? 'Activo' : 'Pausado') : 'Todavía no configurado'}</div></div>
      <button type="button" class="btn btn-ghost" onclick="openContratoMantenimientoModal('${g.id}')">${contrato ? 'Editar contrato' : '+ Configurar contrato'}</button></div>
    ${contrato ? `
    <div class="user-row" style="border:1px solid var(--line);align-items:flex-start;">
      <div class="avatar">🔧</div>
      <div style="flex:1;">
        <div class="u-name">${(contrato.sistemas || []).map(s => `<span class="tag" style="margin-right:6px;">${escapeHtml(s)}</span>`).join('')}</div>
        <div class="u-sub" style="margin-top:6px;">Frecuencia: ${frecuenciaMantenimientoLabel(contrato.frecuencia_meses)} · Próxima visita: ${new Date(contrato.proxima_fecha + 'T00:00:00-03:00').toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">
        ${contrato.activo
          ? `<button type="button" class="btn btn-ghost" onclick="pausarContratoMantenimiento('${contrato.id}')">Pausar</button>`
          : `<button type="button" class="btn btn-ghost" onclick="reactivarContratoMantenimiento('${contrato.id}')">Reactivar</button>`}
        <button type="button" class="btn btn-danger" onclick="eliminarContratoMantenimiento('${contrato.id}')">Eliminar</button>
      </div>
    </div>` : `<div class="hint-text" style="margin-bottom:14px;">Este cliente está marcado como "Cliente de mantenimiento" pero todavía no tiene un contrato configurado.</div>`}`;
}
async function openContratoMantenimientoModal(clienteId) {
  state.contratoMantenimientoClienteId = clienteId;
  cache.contratoMantenimientoEdit = await api('GET', `/api/clientes/${clienteId}/contrato-mantenimiento`).catch(() => null);
  // Los checkboxes de "Sistemas que cubre" salen de las plantillas de mantenimiento ya cargadas
  // (mismas que se ven en Servicio Técnico → Plantillas), no de una lista fija — así, el día que se
  // agregue una plantilla nueva, ya aparece acá para tildar, sin tocar código.
  if (!cache.plantillasMantenimiento) {
    cache.plantillasMantenimiento = await api('GET', '/api/plantillas-mantenimiento').catch(() => []);
  }
  state.modal = 'contrato-mantenimiento';
  render();
}
async function submitContratoMantenimiento(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const sistemas = fd.getAll('sistemas').map(s => (s || '').trim()).filter(Boolean);
  const otro = (fd.get('sistemaOtro') || '').trim();
  if (otro) sistemas.push(...otro.split(',').map(s => s.trim()).filter(Boolean));
  if (!sistemas.length) { showToast('Elegí al menos un sistema.'); return false; }
  const payload = { sistemas, frecuenciaMeses: Number(fd.get('frecuenciaMeses')), proximaFecha: fd.get('proximaFecha') };
  try {
    await api('POST', `/api/clientes/${state.contratoMantenimientoClienteId}/contrato-mantenimiento`, payload);
    state.modal = null;
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
async function pausarContratoMantenimiento(id) {
  try { await api('POST', `/api/contratos-mantenimiento/${id}/pausar`); render(); } catch (e) { showToast(e.message); }
}
async function reactivarContratoMantenimiento(id) {
  try { await api('POST', `/api/contratos-mantenimiento/${id}/reactivar`); render(); } catch (e) { showToast(e.message); }
}
async function eliminarContratoMantenimiento(id) {
  if (!confirm('¿Eliminar este contrato de mantenimiento? No se puede deshacer.')) return;
  try { await api('DELETE', `/api/contratos-mantenimiento/${id}`); render(); } catch (e) { showToast(e.message); }
}
function renderContratoMantenimientoModal() {
  const contrato = cache.contratoMantenimientoEdit;
  const sistemasActuales = contrato ? (contrato.sistemas || []) : [];
  // Lista de opciones: todas las plantillas de mantenimiento cargadas hoy (ordenadas alfabéticamente
  // por el propio endpoint). Si un contrato viejo tiene guardado un sistema que no tiene plantilla
  // (por ejemplo uno cargado a mano antes de este cambio), no aparece como checkbox — sigue
  // mostrándose en "Otro sistema", igual que antes, para no perder lo ya guardado.
  const opcionesSistemas = (cache.plantillasMantenimiento || []).map(p => p.sistema);
  const sistemasExtra = sistemasActuales.filter(s => !opcionesSistemas.includes(s));
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>${contrato ? 'Editar contrato de mantenimiento' : 'Configurar contrato de mantenimiento'}</h2>
    <form onsubmit="return submitContratoMantenimiento(event)">
      <div class="field"><label>Sistemas que cubre</label>
        ${opcionesSistemas.map((s, i) => `<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
          <input type="checkbox" id="contrato-sistema-${i}" name="sistemas" value="${escapeHtml(s)}" style="width:16px !important;min-width:16px !important;flex:0 0 auto !important;padding:0 !important;" ${sistemasActuales.includes(s) ? 'checked' : ''}>
          <label for="contrato-sistema-${i}" style="display:inline !important;text-transform:none !important;font-weight:400 !important;font-size:13.5px !important;color:inherit !important;letter-spacing:normal !important;text-align:left !important;margin:0 !important;">${escapeHtml(s)}</label>
        </div>`).join('')}
        <input name="sistemaOtro" placeholder="Otro sistema (opcional)" value="${escapeHtml(sistemasExtra.join(', '))}">
        <div class="hint-text">Si hay más de uno, separalos con coma.</div></div>
      <div class="field"><label>Frecuencia de visitas</label>
        <select name="frecuenciaMeses">${FRECUENCIAS_MANTENIMIENTO.map(f => `<option value="${f.v}" ${contrato && Number(contrato.frecuencia_meses) === f.v ? 'selected' : ''}>${f.label}</option>`).join('')}</select></div>
      <div class="field"><label>Próxima visita</label><input type="date" name="proximaFecha" value="${contrato ? contrato.proxima_fecha : ''}" required></div>
      <div class="hint-text">El sistema va a generar solo el turno de Servicio Técnico 7 días antes de esta fecha, y va a calcular la siguiente sumando la frecuencia — sin crear ticket ni costos.</div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Guardar contrato</button></div>
    </form></div></div>`;
}
function openNuevoProveedorModal(administracionId) {
  state.modal = 'nuevo-proveedor';
  state.proveedorAdministracionId = administracionId;
  render();
}
function renderNuevoProveedorModal() {
  const administracionId = state.proveedorAdministracionId;
  const edificios = edificiosDeAdministracion(administracionId);
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>+ Nuevo proveedor</h2>
    <form onsubmit="return submitNuevoProveedor(event)">
      <div class="field"><label>Nombre de la empresa</label><input name="nombre" placeholder="Ej: Ascensores XYZ" required></div>
      <div class="field"><label>Edificio</label><select name="edificioClienteId" required><option value="" disabled selected>Elegí el edificio</option>${edificios.map(e => `<option value="${e.id}">${escapeHtml(e.nombre)}</option>`).join('')}</select></div>
      <div class="field-row">
        <div class="field"><label>Teléfono</label><input name="telefono"></div>
        <div class="field"><label>Correo</label><input name="correo" type="email"></div>
      </div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Crear proveedor</button></div>
    </form></div></div>`;
}
async function submitNuevoProveedor(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const administracionId = state.proveedorAdministracionId;
  try {
    await api('POST', '/api/proveedores', {
      nombre: fd.get('nombre').trim(), edificioClienteId: fd.get('edificioClienteId'),
      telefono: fd.get('telefono').trim(), correo: fd.get('correo').trim()
    });
    cache.proveedores = await api('GET', '/api/proveedores');
    closeModal();
    state.view = 'grupo'; state.grupoId = administracionId;
    showToast('Proveedor creado.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}
async function borrarProveedor(id, administracionId) {
  if (!confirm('¿Eliminar este proveedor?')) return;
  try {
    await api('DELETE', `/api/proveedores/${id}`);
    cache.proveedores = (cache.proveedores || []).filter(p => String(p.id) !== String(id));
    render();
  } catch (e) { showToast(e.message); }
}

/* ---------------- Respuestas / Automatizaciones / Usuarios / Perfil / Config ---------------- */

function renderRespuestas() {
  const rows = cache.respuestas.map(c => `
    <div class="card" style="margin-bottom:12px;"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">
      <div style="flex:1;min-width:200px;"><div style="font-weight:600;font-size:14.5px;margin-bottom:4px;">${escapeHtml(c.titulo)}</div>
      <div style="font-size:13px;color:var(--ink-soft);white-space:pre-wrap;">${escapeHtml(c.cuerpo)}</div></div>
      <div style="display:flex;gap:8px;flex:none;"><button class="btn btn-ghost" onclick="openEditarRespuestaModal('${c.id}')">Editar</button><button class="btn btn-danger" onclick="deleteRespuesta('${c.id}')">Eliminar</button></div>
    </div></div>`).join('');
  const list = cache.respuestas.length ? rows : `<div class="empty-state"><div class="big">Todavía no hay respuestas predefinidas</div></div>`;
  return `<div class="page-head"><div><h1>Respuestas predefinidas</h1><div class="sub">Plantillas listas para usar al responder tickets</div></div><button class="btn btn-primary" onclick="openNuevaRespuestaModal()">+ Nueva respuesta</button></div>${list}`;
}

function renderPasosEditor() {
  const estadoOpts = sel => ['Sin cambio', ...CAT.ESTADOS].map(e => `<option value="${e}" ${sel === e ? 'selected' : ''}>${e}</option>`).join('');
  const respOpts = sel => cache.respuestas.map(r => `<option value="${r.id}" ${sel === r.id ? 'selected' : ''}>${escapeHtml(r.titulo)}</option>`).join('');
  const asignadoOpts = sel => `<option value="">No asignar</option>` + (cache.usuarios || []).map(u => `<option value="${u.id}" ${sel === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</option>`).join('');
  return state.editandoPasos.map((p, idx) => `
    <div class="paso-row" data-paso-id="${p.id}">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;">Paso ${idx + 1}${idx === 0 ? ' · primer disparador' : ' · en base a la respuesta anterior'}</strong>
        ${state.editandoPasos.length > 1 ? `<button type="button" class="btn btn-ghost" style="padding:4px 9px;font-size:12px;" onclick="quitarPasoEditor('${p.id}')">Quitar</button>` : ''}
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:10px;"><input type="checkbox" data-field="matchAny" ${p.matchAny ? 'checked' : ''} onchange="onPasoMatchAnyChange('${p.id}', this.checked)"> Se dispara con cualquier respuesta del cliente</label>
      <div class="field" data-field-wrap="palabras" style="${p.matchAny ? 'display:none;' : ''}"><label>Palabras clave</label><input type="text" data-field="palabras" value="${escapeHtml(p.palabras)}" placeholder="tag, llave, sticker vehicular"></div>
      ${idx === 0 ? `<label style="display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:10px;background:var(--brand-tint);padding:8px 10px;border-radius:6px;">
        <input type="checkbox" data-field="soloNuevoTicket" ${p.soloNuevoTicket ? 'checked' : ''}> Disparar solo al crear el ticket (no en respuestas posteriores)
      </label>` : ''}
      <div class="field"><label>Respuesta a enviar</label><select data-field="respuestaId">${respOpts(p.respuestaId)}</select></div>
      <div class="field-row">
        <div class="field"><label>Cambiar estado a</label><select data-field="accionEstado">${estadoOpts(p.accionEstado)}</select></div>
        <div class="field" style="margin-bottom:0;"><label>Asignar a</label><select data-field="asignadoA">${asignadoOpts(p.asignadoA)}</select></div>
      </div>
    </div>`).join('');
}

function renderAutomatizaciones() {
  const rows = cache.automatizaciones.map((a, idx) => {
    const pasosHtml = a.pasos.map((p, i) => {
      const resp = cache.respuestas.find(r => r.id === p.respuestaId);
      const disparador = p.soloNuevoTicket ? 'al crear el ticket (siempre)' : p.matchAny ? 'cualquier respuesta del cliente' : (p.palabras || []).join(', ');
      const asignado = p.asignadoA ? nombreUsuarioPorId(p.asignadoA) : null;
      return `<div class="hint-text" style="margin-top:4px;"><strong>Paso ${i + 1}:</strong> ${escapeHtml(disparador)} &rarr; ${resp ? escapeHtml(resp.titulo) : 'respuesta eliminada'}${p.accionEstado !== 'Sin cambio' ? ` · estado: <strong>${escapeHtml(p.accionEstado)}</strong>` : ''}${asignado ? ` · asigna a: <strong>${escapeHtml(asignado)}</strong>` : ''}</div>`;
    }).join('');
    return `<div class="card" style="margin-bottom:12px;opacity:${a.activo ? '1' : '.55'};"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">
      <div style="flex:1;min-width:220px;"><div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
        <span style="font-weight:600;font-size:14.5px;">${escapeHtml(a.nombre)}</span><span class="tag ${a.activo ? 'tag-resuelto' : 'tag-cerrado'}">${a.activo ? 'Activa' : 'Pausada'}</span>
        <span class="tag tag-cat">${a.pasos.length} paso${a.pasos.length === 1 ? '' : 's'}</span>
        ${a.enCurso ? `<span class="tag" title="Tickets esperando el próximo paso de esta automatización">${a.enCurso} en curso</span>` : ''}</div>${pasosHtml}</div>
      <div style="display:flex;gap:8px;flex:none;align-items:center;">
        <div style="display:flex;flex-direction:column;gap:2px;">
          <button class="btn btn-ghost" style="padding:2px 7px;font-size:11px;" title="Subir prioridad" ${idx === 0 ? 'disabled' : ''} onclick="moverAutomatizacion('${a.id}','arriba')">▲</button>
          <button class="btn btn-ghost" style="padding:2px 7px;font-size:11px;" title="Bajar prioridad" ${idx === cache.automatizaciones.length - 1 ? 'disabled' : ''} onclick="moverAutomatizacion('${a.id}','abajo')">▼</button>
        </div>
        <button class="btn btn-ghost" onclick="toggleAutomatizacion('${a.id}')">${a.activo ? 'Pausar' : 'Activar'}</button>
        <button class="btn btn-ghost" onclick="abrirHistorialAutomatizacion('${a.id}')">Historial</button>
        <button class="btn btn-ghost" onclick="duplicarAutomatizacion('${a.id}')">Duplicar</button>
        <button class="btn btn-ghost" onclick="openEditarAutomatizacionModal('${a.id}')">Editar</button><button class="btn btn-danger" onclick="deleteAutomatizacion('${a.id}')">Eliminar</button>
      </div>
    </div></div>`;
  }).join('');
  const list = cache.automatizaciones.length ? rows : `<div class="empty-state"><div class="big">Todavía no hay automatizaciones</div></div>`;
  return `<div class="page-head"><div><h1>Automatizaciones</h1><div class="sub">Cadenas de pasos que responden solas ante ciertas palabras. El orden de la lista es la prioridad: si dos podrían coincidir con el mismo texto, gana la de más arriba.</div></div><button class="btn btn-primary" onclick="openNuevaAutomatizacionModal()">+ Nueva automatización</button></div>${list}`;
}
// Precarga el modal de "Nueva automatización" con los mismos pasos que una ya existente, para
// modificarla y guardarla como otra distinta en vez de armarla de cero.
function duplicarAutomatizacion(id) {
  const a = cache.automatizaciones.find(x => x.id === id);
  if (!a) return;
  state.modal = 'nueva-automatizacion'; state.editAutomatizacionId = null;
  state.editandoPasos = a.pasos.map(p => ({ id: uid(), matchAny: !!p.matchAny, palabras: (p.palabras || []).join(', '), respuestaId: p.respuestaId, accionEstado: p.accionEstado || 'Sin cambio', asignadoA: p.asignadoA || null, soloNuevoTicket: !!p.soloNuevoTicket }));
  state.duplicarNombreBase = a.nombre;
  render();
}
function abrirHistorialAutomatizacion(id) {
  state.modal = 'historial-automatizacion';
  state.historialAutomatizacionId = id;
  state.historialAutomatizacionDatos = null;
  render();
  api('GET', `/api/automatizaciones/${id}/historial`).then(filas => {
    state.historialAutomatizacionDatos = filas;
    if (state.modal === 'historial-automatizacion') render();
  }).catch(e => { state.historialAutomatizacionDatos = []; showToast(e.message); if (state.modal === 'historial-automatizacion') render(); });
}
function renderHistorialAutomatizacionModal() {
  const a = cache.automatizaciones.find(x => x.id === state.historialAutomatizacionId);
  if (!a) return '';
  const datos = state.historialAutomatizacionDatos;
  let cuerpo;
  if (datos === null) cuerpo = `<div class="empty-state cargando">Cargando…</div>`;
  else if (!datos.length) cuerpo = `<div class="empty-state">Esta automatización todavía no se disparó en ningún ticket.</div>`;
  else cuerpo = `<div style="display:flex;flex-direction:column;gap:8px;max-height:50vh;overflow:auto;">
    ${datos.map(f => `<div style="border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:13px;cursor:pointer;" onclick="closeModal(); openTicket('${f.ticket_id}')">
      <div style="display:flex;justify-content:space-between;gap:10px;"><strong>${escapeHtml(f.numero)}</strong><span class="hint-text">${fmtDateTime(f.fecha)}</span></div>
      <div class="hint-text" style="margin-top:2px;">${escapeHtml(f.asunto)}</div>
    </div>`).join('')}
  </div>`;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Historial de "${escapeHtml(a.nombre)}"</h2>
    <p class="sub">Últimos tickets donde se disparó (máx. 25). Tocá uno para abrirlo.</p>
    ${cuerpo}
    <div class="modal-actions"><button type="button" class="btn btn-primary" onclick="closeModal()">Cerrar</button></div>
  </div></div>`;
}
async function moverAutomatizacion(id, direccion) {
  try {
    await api('POST', `/api/automatizaciones/${id}/mover`, { direccion });
    const autos = await api('GET', '/api/automatizaciones');
    cache.automatizaciones = autos.map(mapAutomatizacion);
    render();
  } catch (e) { showToast(e.message); }
}

function openNuevoUsuarioModal() {
  state.modal = 'nuevo-usuario';
  render();
}

async function submitNuevoUsuario(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const password = fd.get('password'), password2 = fd.get('password2');
  if (password !== password2) { showToast('Las contraseñas no coinciden.'); return false; }
  try {
    await api('POST', '/api/usuarios', {
      nombre: fd.get('nombre').trim(), apellido: fd.get('apellido').trim(), telefono: fd.get('telefono').trim(),
      email: fd.get('email').trim(), cargo: fd.get('cargo'), password, esSuperadmin: fd.get('esSuperadmin') === 'on', accesoObras: currentUser().es_admin_obras ? fd.get('accesoObras') === 'on' : undefined
    });
    cache.usuarios = await api('GET', '/api/usuarios');
    state.modal = null;
    showToast('Usuario creado.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}

function renderNuevoUsuarioModal() {
  const cargoOptions = CAT.CARGOS.map(c => `<option value="${c}">${c}</option>`).join('');
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Nuevo usuario</h2>
    <p class="sub">Da de alta a alguien del equipo directamente, sin que tenga que registrarse.</p>
    <form onsubmit="return submitNuevoUsuario(event)">
      <div class="field-row">
        <div class="field"><label>Nombre</label><input name="nombre" required></div>
        <div class="field"><label>Apellido</label><input name="apellido" required></div>
      </div>
      <div class="field"><label>Teléfono</label><input name="telefono"></div>
      <div class="field"><label>Correo electrónico</label><input name="email" type="email" required></div>
      <div class="field"><label>Cargo</label><select name="cargo" required><option value="" disabled selected>Elegí un cargo</option>${cargoOptions}</select></div>
      <div class="field-row">
        <div class="field"><label>Contraseña</label><input name="password" type="password" required></div>
        <div class="field"><label>Repetir contraseña</label><input name="password2" type="password" required></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:10px;">
        <input type="checkbox" name="esSuperadmin"> Es Superadmin (puede editar a otros usuarios)
      </label>
      ${currentUser().es_admin_obras ? `<label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:16px;"><input type="checkbox" name="accesoObras"> Acceso al módulo de Obras</label>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
        <button type="submit" class="btn btn-primary">Crear usuario</button>
      </div>
    </form>
  </div></div>`;
}

function openEditarUsuarioModal(id) {
  state.modal = 'editar-usuario';
  state.editUsuarioId = id;
  render();
}

async function submitEditarUsuario(ev) {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    await api('PUT', '/api/usuarios/' + state.editUsuarioId, {
      nombre: fd.get('nombre').trim(), apellido: fd.get('apellido').trim(), telefono: fd.get('telefono').trim(),
      cargo: fd.get('cargo'), esSuperadmin: fd.get('esSuperadmin') === 'on', password: fd.get('password').trim() || undefined,
      accesoObras: currentUser().es_admin_obras ? fd.get('accesoObras') === 'on' : undefined
    });
    cache.usuarios = await api('GET', '/api/usuarios');
    state.modal = null;
    showToast('Usuario actualizado.');
    render();
  } catch (e) { showToast(e.message); }
  return false;
}

function renderEditarUsuarioModal() {
  const u = cache.usuarios.find(x => x.id === state.editUsuarioId);
  if (!u) return '';
  const cargoOptions = CAT.CARGOS.map(c => `<option value="${c}" ${u.cargo === c ? 'selected' : ''}>${c}</option>`).join('');
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Editar usuario</h2>
    <p class="sub">${escapeHtml(u.email)} — solo un Superadmin puede modificar estos datos.</p>
    <form onsubmit="return submitEditarUsuario(event)">
      <div class="field-row">
        <div class="field"><label>Nombre</label><input name="nombre" value="${escapeHtml(u.nombre)}" required></div>
        <div class="field"><label>Apellido</label><input name="apellido" value="${escapeHtml(u.apellido)}" required></div>
      </div>
      <div class="field"><label>Teléfono</label><input name="telefono" value="${escapeHtml(u.telefono || '')}"></div>
      <div class="field"><label>Cargo</label><select name="cargo">${cargoOptions}</select></div>
      <div class="field"><label>Nueva contraseña (opcional)</label><input name="password" type="password" placeholder="Dejar en blanco para no cambiarla"></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:16px;">
        <input type="checkbox" name="esSuperadmin" ${u.es_superadmin ? 'checked' : ''}> Es Superadmin (puede editar a otros usuarios)
      </label>
      ${currentUser().es_admin_obras ? `<label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:16px;"><input type="checkbox" name="accesoObras" ${u.acceso_obras ? 'checked' : ''}> Acceso al módulo de Obras</label>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
        <button type="submit" class="btn btn-primary">Guardar cambios</button>
      </div>
    </form>
  </div></div>`;
}

function usuariosStyleTag() {
  return `<style id="usuarios-style-v1">
    .user-row{border-radius:14px !important;box-shadow:0 1px 2px rgba(15,42,77,.05),0 4px 12px -10px rgba(15,42,77,.15);transition:box-shadow .15s ease,transform .15s ease;}
    .user-row:hover{box-shadow:0 8px 20px -12px rgba(15,42,77,.22);transform:translateY(-1px);}
    .user-row .avatar{background:linear-gradient(135deg,var(--brand-2),#8B5CF6);color:#fff;overflow:hidden;box-shadow:0 2px 6px rgba(30,86,199,.35);}
    .user-row .avatar img{width:100%;height:100%;border-radius:50%;object-fit:cover;}
  </style>`;
}
function renderUsuarios() {
  const soyAdmin = currentUser().es_superadmin;
  const miId = currentUser().id;
  const rows = cache.usuarios.map(u => `<div class="user-row"><div class="avatar">${avatarInner(u)}</div>
    <div><div class="u-name">${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}${u.es_superadmin ? ' <span class="tag tag-esperando-al-cliente" style="margin-left:4px;">Superadmin</span>' : ''}</div>
    <div class="u-sub">${escapeHtml(u.email)}${u.telefono ? ' · ' + escapeHtml(u.telefono) : ''}</div></div>
    <span class="tag tag-cat cargo-pill">${escapeHtml(u.cargo)}</span>
    ${soyAdmin ? `<button class="btn btn-ghost" style="margin-left:10px;" onclick="openEditarUsuarioModal('${u.id}')">Editar</button>` : ''}
    ${soyAdmin && u.id !== miId ? `<button class="btn btn-danger" style="margin-left:6px;" onclick="eliminarUsuario('${u.id}')">Eliminar</button>` : ''}
    </div>`).join('');
  return `${usuariosStyleTag()}<div class="page-head"><div><h1>Usuarios</h1><div class="sub">${cache.usuarios.length} personas con acceso a la plataforma</div></div>
    ${soyAdmin ? `<button class="btn btn-primary" onclick="openNuevoUsuarioModal()">+ Nuevo usuario</button>` : ''}</div>
    <div class="user-list">${rows}</div>`;
}

async function eliminarUsuario(id) {
  const u = cache.usuarios.find(x => x.id === id);
  if (!confirm(`¿Eliminar a ${u ? u.nombre + ' ' + u.apellido : 'este usuario'}? Los tickets que tenía asignados quedarán sin asignar.`)) return;
  try {
    await api('DELETE', '/api/usuarios/' + id);
    cache.usuarios = cache.usuarios.filter(x => x.id !== id);
    showToast('Usuario eliminado.');
    render();
  } catch (e) { showToast(e.message); }
}

function perfilStyleTag() {
  return `<style id="perfil-style-v1">
    .perfil-hero{position:relative;overflow:hidden;border-radius:20px;padding:28px 26px;margin-bottom:22px;
      background:linear-gradient(135deg,#0F2A4D 0%,#1B3F73 55%,var(--brand-2) 100%);color:#fff;
      display:flex;align-items:center;gap:20px;box-shadow:0 16px 34px -16px rgba(15,42,77,.45);}
    .perfil-hero::before{content:'';position:absolute;top:-60px;right:-60px;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,rgba(255,255,255,.16),transparent 70%);}
    .perfil-hero::after{content:'';position:absolute;bottom:-80px;left:20%;width:200px;height:200px;border-radius:50%;background:radial-gradient(circle,rgba(139,92,246,.25),transparent 70%);}
    .perfil-avatar{position:relative;z-index:1;flex:none;width:76px;height:76px;border-radius:50%;display:flex;align-items:center;justify-content:center;
      font-family:var(--font-display);font-weight:700;font-size:26px;color:#fff;background:linear-gradient(135deg,var(--brand-2),#8B5CF6);
      box-shadow:0 0 0 4px rgba(255,255,255,.18),0 10px 20px -6px rgba(0,0,0,.35);cursor:pointer;}
    .perfil-avatar-wrap{position:relative;z-index:1;flex:none;}
    .perfil-avatar-cam{position:absolute;bottom:-8px;right:-6px;width:28px;height:28px;border-radius:50%;background:#fff;color:var(--brand);z-index:2;
      display:flex;align-items:center;justify-content:center;font-size:13px;box-shadow:0 3px 8px rgba(0,0,0,.4);border:2.5px solid var(--ink);cursor:pointer;}
    .perfil-avatar-quitar{position:relative;z-index:1;display:block;margin-top:6px;font-size:11.5px;color:rgba(255,255,255,.75);text-decoration:underline;cursor:pointer;text-align:center;}
    .perfil-hero-info{position:relative;z-index:1;}
    .perfil-hero-info h1{margin:0 0 4px;font-family:var(--font-display);font-size:22px;}
    .perfil-hero-cargo{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.25);padding:4px 12px;border-radius:999px;font-size:12.5px;font-weight:600;margin-top:4px;}
    .perfil-hero-email{opacity:.8;font-size:13px;margin-top:6px;}

    .perfil-section-head{display:flex;align-items:center;gap:10px;margin-bottom:4px;}
    .perfil-section-icon{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:16px;flex:none;
      background:var(--brand-tint);box-shadow:inset 0 0 0 1px var(--line);}
    .perfil-section-head h3{margin:0;font-family:var(--font-display);font-weight:600;font-size:15.5px;}

    .card-narrow{border-radius:16px !important;transition:box-shadow .15s ease;}
    .card-narrow:hover{box-shadow:0 10px 24px -14px rgba(15,42,77,.2);}
    #perfil-cargo{appearance:none;-webkit-appearance:none;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%231E56C7'%3E%3Cpath fill-rule='evenodd' d='M5.23 7.21a.75.75 0 011.06.02L10 10.94l3.71-3.71a.75.75 0 111.06 1.06l-4.24 4.24a.75.75 0 01-1.06 0L5.21 8.29a.75.75 0 01.02-1.08z' clip-rule='evenodd'/%3E%3C/svg%3E") no-repeat right 14px center/16px;padding-right:38px;}
  </style>`;
}
function renderPerfil() {
  const u = currentUser();
  const cargoOptions = CAT.CARGOS.map(c => `<option value="${c}" ${u.cargo === c ? 'selected' : ''}>${c}</option>`).join('');
  return `${perfilStyleTag()}
    <div class="perfil-hero">
      <div class="perfil-avatar-wrap">
        <div class="perfil-avatar" title="Cambiar foto" onclick="document.getElementById('perfil-foto-input').click()">${avatarInner(u)}</div>
        <div class="perfil-avatar-cam" title="Cambiar foto" onclick="document.getElementById('perfil-foto-input').click()">📷</div>
        <input type="file" id="perfil-foto-input" accept="image/*" style="display:none" onchange="subirFotoPerfil(this)">
        ${u.foto_path ? `<span class="perfil-avatar-quitar" onclick="quitarFotoPerfil()">Quitar foto</span>` : ''}
      </div>
      <div class="perfil-hero-info">
        <h1>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</h1>
        <div class="perfil-hero-cargo">💼 ${escapeHtml(u.cargo)}</div>
        <div class="perfil-hero-email">${escapeHtml(u.email)}</div>
      </div>
    </div>
    <div class="card card-narrow"><form onsubmit="return submitPerfil(event)">
      <div class="perfil-section-head"><div class="perfil-section-icon">👤</div><h3>Datos personales</h3></div>
      <div class="hint-text" style="margin-bottom:16px;">Se usan dentro de la plataforma y en tu firma de correo.</div>
      <div class="field-row"><div class="field"><label>Nombre</label><input name="nombre" value="${escapeHtml(u.nombre)}" required></div><div class="field"><label>Apellido</label><input name="apellido" value="${escapeHtml(u.apellido)}" required></div></div>
      <div class="field"><label>Teléfono</label><input name="telefono" value="${escapeHtml(u.telefono || '')}"></div>
      <div class="field"><label>Correo electrónico</label><input value="${escapeHtml(u.email)}" disabled></div>
      <div class="field"><label>Cargo</label><select id="perfil-cargo" name="cargo">${cargoOptions}</select></div>
      <div class="field"><label>Nueva contraseña (opcional)</label><input name="password" type="password" placeholder="Dejar en blanco para no cambiarla"></div>
      <button type="submit" class="btn btn-primary btn-block">Guardar cambios</button>
    </form></div>
    <div class="card card-narrow" style="margin-top:18px;">
      <div class="perfil-section-head"><div class="perfil-section-icon">✍️</div><h3>Firma</h3></div>
      <div class="hint-text" style="margin:4px 0 12px;">Se agrega automáticamente al responder tickets.</div>
      <div class="sign-toolbar">
        <button type="button" class="btn btn-ghost" onclick="signCmd('bold')"><b>N</b></button>
        <button type="button" class="btn btn-ghost" onclick="signCmd('italic')"><i>K</i></button>
        <button type="button" class="btn btn-ghost" onclick="signCmd('underline')"><u>S</u></button>
        <button type="button" class="btn btn-ghost" onclick="document.getElementById('firma-img-input').click()">Insertar imagen</button>
        <input type="file" id="firma-img-input" accept="image/*" style="display:none" onchange="insertFirmaImage(this)">
        <button type="button" class="btn btn-ghost" onclick="clearFirma()">Vaciar</button>
      </div>
      <div id="firma-editor" class="sign-editor" contenteditable="true">${u.firma_html || ''}</div>
      <div class="reply-actions" style="margin-top:12px;"><button type="button" class="btn btn-primary" onclick="saveFirma()">Guardar firma</button></div>
    </div>
    <div class="card card-narrow" style="margin-top:18px;">
      <div class="perfil-section-head"><div class="perfil-section-icon">📨</div><h3>Telegram: recordatorios y respuestas</h3></div>
      ${u.telegram_chat_id ? `
        <div class="hint-text" style="margin:8px 0 12px;color:var(--stamp-green);font-weight:600;">✅ Tu Telegram ya está vinculado.</div>
        <div class="hint-text" style="margin-bottom:12px;">Recibís ahí, por privado, el aviso cuando tomás un ticket y los recordatorios de los que llevan varios días sin atender. Para responderle al cliente, simplemente mantené presionado ese aviso y elegí <strong>"Responder"</strong> — no hace falta escribir ningún número, el sistema reconoce a qué ticket corresponde por el mensaje que citaste. (Si preferís escribir el número a mano igual funciona: <strong>T-2026-0001 tu mensaje</strong>). Esa respuesta le llega al cliente exactamente igual que si la hubieras escrito desde la plataforma.</div>
        <button type="button" class="btn btn-ghost btn-block" onclick="desvincularTelegram()">Desvincular Telegram</button>
      ` : `
        <div class="hint-text" style="margin:8px 0 12px;">Vinculá tu Telegram para recibir avisos privados de tickets sin atender, y para poder responder tickets directamente por Telegram sin necesidad de entrar a la plataforma.</div>
        <button type="button" class="btn btn-primary btn-block" onclick="generarCodigoTelegram()">Generar código para vincular</button>
        <div id="codigo-telegram" style="margin-top:10px;"></div>
      `}
    </div>`;
}

function configStyleTag() {
  return `<style id="config-style-v1">
    .config-section-head{display:flex;align-items:center;gap:10px;margin-bottom:4px;}
    .config-section-icon{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:17px;flex:none;
      background:var(--brand-tint);box-shadow:inset 0 0 0 1px var(--line);}
    .config-section-head span.title{font-family:var(--font-display);font-weight:600;font-size:16.5px;}

    .card-narrow{border-radius:16px !important;box-shadow:0 1px 2px rgba(15,42,77,.05),0 4px 14px -10px rgba(15,42,77,.15) !important;transition:box-shadow .15s ease;}
    .card-narrow:hover{box-shadow:0 10px 26px -14px rgba(15,42,77,.22) !important;}

    /* Interruptores en vez de checkboxes planos, para las opciones de activar/desactivar. */
    .switch-row{display:flex;align-items:center;gap:10px;font-size:13.5px;margin-bottom:10px;cursor:pointer;}
    .switch-row input[type=checkbox]{appearance:none;-webkit-appearance:none;width:38px;height:22px;border-radius:999px;background:var(--line-strong);position:relative;flex:none;cursor:pointer;transition:background .15s ease;outline:none;}
    .switch-row input[type=checkbox]::before{content:'';position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .15s ease;}
    .switch-row input[type=checkbox]:checked{background:linear-gradient(135deg,var(--brand),var(--brand-2));}
    .switch-row input[type=checkbox]:checked::before{transform:translateX(16px);}

    .card-peligro{border:1.5px solid var(--stamp-red-tint) !important;background:linear-gradient(180deg,var(--card) 0%,var(--stamp-red-tint) 250%);}
    :root[data-theme="dark"] .card-peligro .config-section-head *{color:var(--ink) !important;}
    :root[data-theme="dark"] .card-peligro .hint-text{color:var(--ink-soft) !important;}
  </style>`;
}
ICONOS_LUCIDE['plane'] = '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z" />';
/* Aviso de vacaciones / oficina cerrada */
const VAC_MENSAJE_BASE = 'Estamos de vacaciones y nuestra oficina permanece cerrada. Recibimos tu consulta y te responderemos a nuestro regreso, el {regreso}. ¡Gracias por tu paciencia!';
function vacFechaLarga(iso) { if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '(fecha de regreso)'; const d = new Date(iso + 'T12:00:00Z'); return `${d.toLocaleDateString('es-UY', { weekday: 'long', timeZone: 'UTC' })} ${iso.split('-').reverse().join('/')}`; }
function vacSumaDias(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function vacTextoVista(msg, regreso, desde) { return (msg.trim() || VAC_MENSAJE_BASE).replace(/\{regreso\}/gi, vacFechaLarga(regreso)).replace(/\{desde\}/gi, desde ? desde.split('-').reverse().join('/') : ''); }
function vacInfoTexto(desde, regreso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(regreso || '')) return 'Elegí la fecha de regreso para activar el aviso.';
  return `Se avisa ${desde ? 'desde el ' + desde.split('-').reverse().join('/') : 'desde ahora'} hasta el ${vacFechaLarga(vacSumaDias(regreso, -1))}. El ${vacFechaLarga(regreso)} se atiende normal.`;
}
function vacRefrescar() {
  const g = id => document.getElementById(id); if (!g('vac-vista')) return;
  const regreso = g('vac-regreso').value, desde = g('vac-desde').value, msg = g('vac-msg').value;
  g('vac-vista-txt').textContent = vacTextoVista(msg, regreso, desde);
  g('vac-info').textContent = vacInfoTexto(desde, regreso);
}
function vacAtajo(semanas) { const d = document.getElementById('vac-desde'), r = document.getElementById('vac-regreso'); const base = d.value || new Date().toISOString().slice(0, 10); r.value = vacSumaDias(base, semanas * 7); vacRefrescar(); }
function vacInsertar() { const t = document.getElementById('vac-msg'); const i = t.selectionStart || t.value.length; t.value = t.value.slice(0, i) + '{regreso}' + t.value.slice(t.selectionEnd || i); t.focus(); vacRefrescar(); }
function renderBannerVacaciones() {
  const c = cache.configuracion; if (!c || !c.avisoVacacionesVigente) return '';
  const u = currentUser();
  return `<div class="vac-bar" role="status">${iconoLucide('plane')}<span>Aviso de vacaciones activo · volvemos el ${escapeHtml(vacFechaLarga(c.avisoVacacionesRegreso))}</span>${u && u.es_superadmin ? `<a href="#" onclick="state.configTab='notificaciones';go('configuracion');return false;">Editar</a>` : ''}</div>`;
}
function renderTarjetaVacaciones(c) {
  const hoy = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const estado = c.avisoVacacionesVigente ? '<span class="vac-pill on">Activo ahora</span>' : c.avisoVacacionesActivo && c.avisoVacacionesDesde > hoy ? '<span class="vac-pill prog">Programado</span>' : '<span class="vac-pill off">Desactivado</span>';
  const mensaje = c.avisoVacacionesMensaje || '';
  return `<div class="card card-narrow vac-card" style="max-width:560px;">
    <div class="vac-hd"><div class="vac-ic">${iconoLucide('plane')}</div><div><b>Aviso de vacaciones / oficina cerrada</b><small>Reemplaza a los avisos de fin de semana y fuera de horario mientras esté vigente</small></div>${estado}</div>
    <label class="switch-row"><input type="checkbox" name="avisoVacacionesActivo" ${c.avisoVacacionesActivo ? 'checked' : ''}> Activar aviso de vacaciones</label>
    <div class="field-row">
      <div class="field"><label>Cerramos desde</label><input type="date" id="vac-desde" name="avisoVacacionesDesde" value="${escapeHtml(c.avisoVacacionesDesde || '')}" oninput="vacRefrescar()"></div>
      <div class="field"><label>Volvemos el</label><input type="date" id="vac-regreso" name="avisoVacacionesRegreso" value="${escapeHtml(c.avisoVacacionesRegreso || '')}" oninput="vacRefrescar()"></div>
    </div>
    <div class="vac-chips"><button type="button" class="vac-chip" onclick="vacAtajo(1)">+ 1 semana</button><button type="button" class="vac-chip" onclick="vacAtajo(2)">+ 2 semanas</button><button type="button" class="vac-chip" onclick="vacAtajo(3)">+ 3 semanas</button></div>
    <div class="hint-text" id="vac-info" style="margin:-2px 0 12px;">${escapeHtml(vacInfoTexto(c.avisoVacacionesDesde, c.avisoVacacionesRegreso))}</div>
    <div class="field"><label>Mensaje para el cliente</label><textarea id="vac-msg" name="avisoVacacionesMensaje" oninput="vacRefrescar()" placeholder="${escapeHtml(VAC_MENSAJE_BASE)}">${escapeHtml(mensaje)}</textarea></div>
    <div class="vac-chips"><button type="button" class="vac-chip" onclick="vacInsertar()">Insertar {regreso}</button></div>
    <div class="field"><label>Así lo recibe el cliente</label>
      <div class="vac-mail" id="vac-vista"><div class="vac-mail-t">Asunto: [T-0123] Consulta por cámaras</div><div class="vac-mail-b" id="vac-vista-txt">${escapeHtml(vacTextoVista(mensaje, c.avisoVacacionesRegreso || '', c.avisoVacacionesDesde || ''))}</div></div>
      <div class="hint-text" style="margin-top:6px;">Se manda una sola vez por ticket durante el cierre. El día de regreso ya se atiende normal. Dejá el mensaje vacío para usar el texto de ejemplo.</div></div>
  </div>`;
}
function configSectionHead(icon, title, hint) {
  return `<div class="config-section-head">
      <div class="config-section-icon">${icon}</div>
      <span class="title">${title}</span>
    </div>
    ${hint ? `<div class="hint-text" style="margin:8px 0 16px;">${hint}</div>` : '<div style="margin-bottom:12px;"></div>'}`;
}

function renderConfigTabs() {
  const tabs = [
    { v: 'correo', label: '📧 Correo' },
    { v: 'telegram', label: '✈️ Telegram' },
    { v: 'notificaciones', label: '🔔 Notificaciones al cliente' },
    { v: 'respaldo', label: '💾 Respaldo' },
    { v: 'checklists', label: '✅ Checklists' },
    { v: 'subcategorias', label: '🗂️ Subcategorías' },
  ];
  if (currentUser().es_superadmin) tabs.push({ v: 'api', label: '🔑 API' });
  if (currentUser().es_superadmin) tabs.push({ v: 'peligro', label: '⚠️ Zona de peligro' });
  const activa = state.configTab || 'correo';
  return `<div class="reply-tabs" style="flex-wrap:wrap;width:auto;">
    ${tabs.map(t => `<button type="button" class="reply-tab ${activa === t.v ? 'active' : ''}" onclick="setConfigTab('${t.v}')">${t.label}</button>`).join('')}
  </div>`;
}
function setConfigTab(v) { state.configTab = v; render(); if (v === 'subcategorias') cargarSubcategoriasConfig(); if (v === 'api') cargarApiAuto(); }
// ---- Clave de la API de automatización (solo superadmin) ----
async function cargarApiAuto() {
  try { state.apiAuto = await api('GET', '/api/config/api-automatizacion'); } catch (e) { state.apiAuto = { error: e.message }; }
  if (state.view === 'configuracion' && state.configTab === 'api') render();
}
async function generarClaveApiAuto() {
  const hay = state.apiAuto && state.apiAuto.tieneClave;
  if (hay && !confirm('Ya hay una clave. Si generás una nueva, la anterior deja de funcionar y hay que cambiarla donde se use. ¿Seguir?')) return;
  try {
    const r = await api('POST', '/api/config/api-automatizacion/generar');
    state.apiAutoClaveNueva = r.clave;
    await cargarApiAuto();
    render();
  } catch (e) { showToast(e.message); }
}
async function activarApiAuto(activa) {
  if (!activa && !confirm('¿Desactivar la clave? La automatización deja de funcionar hasta que la actives de nuevo.')) return;
  try { await api('PUT', '/api/config/api-automatizacion/activa', { activa }); await cargarApiAuto(); } catch (e) { showToast(e.message); }
}
async function guardarPermisosApiAuto(cambio) {
  try { await api('PUT', '/api/config/api-automatizacion/permisos', cambio); } catch (e) { showToast(e.message); }
  await cargarApiAuto();
}
function cambiarAutorApiAuto() { state.apiAutoEditandoAutor = !state.apiAutoEditandoAutor; render(); }
function elegirAutorApiAuto(id) { state.apiAutoEditandoAutor = false; guardarPermisosApiAuto({ usuarioId: id || null }); }
function alternarEnviosApiAuto() {
  const d = state.apiAuto; if (!d || !d.usuarioId) return;
  if (!d.envios && !confirm('¿Encender los envíos a clientes? La automatización va a poder mandar correos reales a clientes (solo el texto de un borrador revisado) y pasar tickets a "Esperando al Cliente". Podés apagarlo cuando quieras.')) return;
  guardarPermisosApiAuto({ envios: !d.envios });
}
function renderPermisosApiAuto(d) {
  const u = d.usuarioId ? (cache.usuarios || []).find(x => String(x.id) === String(d.usuarioId)) : null;
  const editando = state.apiAutoEditandoAutor || !u;
  const opciones = (cache.usuarios || []).map(x => `<option value="${escapeHtml(String(x.id))}" ${u && String(x.id) === String(u.id) ? 'selected' : ''}>${escapeHtml(`${x.nombre} ${x.apellido}`.trim())}</option>`).join('');
  const puedeEnvios = !!u;
  return `<div class="api-perm">
    <div class="api-perm-tit">${iconoLucide('shield')}Permisos de la clave</div>
    <div class="api-perm-row">
      <div class="api-perm-izq"><span class="api-av${u ? '' : ' api-av-none'}">${u ? escapeHtml(initials(u.nombre, u.apellido)) : '?'}</span>
        <div><b>Actúa como</b><span class="hint-text">${u ? escapeHtml(`${u.nombre} ${u.apellido}`.trim()) : 'Sin elegir: es el autor de lo que envíe la API'}</span></div></div>
      ${u ? `<button type="button" class="btn btn-ghost" onclick="cambiarAutorApiAuto()">${state.apiAutoEditandoAutor ? 'Cancelar' : 'Cambiar'}</button>` : ''}
    </div>
    ${editando ? `<select class="api-perm-sel" onchange="elegirAutorApiAuto(this.value)"><option value="">Elegí un usuario…</option>${opciones}</select>` : ''}
    <div class="api-perm-row">
      <div class="api-perm-izq"><span class="api-perm-ico">${iconoLucide('send')}</span>
        <div><b>Envíos a clientes</b><span class="hint-text">${!puedeEnvios ? 'Primero elegí con qué usuario actúa la clave.' : d.envios ? 'Encendido' : 'Apagado: la API no puede enviar respuestas ni pasar a "Esperando al Cliente".'}</span></div></div>
      <button type="button" class="sw sm${d.envios ? ' on' : ''}" role="switch" aria-checked="${d.envios ? 'true' : 'false'}" aria-label="Envíos a clientes" ${puedeEnvios ? '' : 'disabled'} onclick="alternarEnviosApiAuto()"></button>
    </div>
    ${d.envios ? `<div class="api-perm-aviso">${iconoLucide('triangle-alert')}<span>Encendido: la automatización puede mandar correos reales a clientes (solo el texto del borrador revisado). Apagalo para frenar todo al instante.</span></div>` : ''}
  </div>`;
}
function copiarClaveApiAuto() {
  const k = state.apiAutoClaveNueva; if (!k) return;
  if (navigator.clipboard) navigator.clipboard.writeText(k).then(() => showToast('Clave copiada.'), () => showToast('No se pudo copiar: seleccionala y copiala a mano.'));
}
function ocultarClaveApiAuto() { state.apiAutoClaveNueva = null; render(); }
function renderTarjetaApiAuto() {
  const d = state.apiAuto;
  let cuerpo;
  if (!d) cuerpo = '<div class="hint-text">Cargando…</div>';
  else if (d.error) cuerpo = `<div class="error-text">${escapeHtml(d.error)}</div>`;
  else {
    const estado = !d.tieneClave ? '<span class="tag">Sin clave</span>' : d.activa ? '<span class="tag tag-resuelto">✅ Activa</span>' : '<span class="tag">⏸ Desactivada</span>';
    cuerpo = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;">${estado}
        ${d.creada ? `<span class="hint-text" style="margin:0;">Creada ${fmtDateTime(d.creada)}</span>` : ''}
        ${d.ultimoUso ? `<span class="hint-text" style="margin:0;">· Último uso ${fmtDateTime(d.ultimoUso)}</span>` : (d.tieneClave ? '<span class="hint-text" style="margin:0;">· Todavía sin usar</span>' : '')}</div>
      ${state.apiAutoClaveNueva ? `<div class="api-clave-nueva">
        <div style="font-weight:700;margin-bottom:6px;">Esta es la clave. Copiala ahora: no se vuelve a mostrar.</div>
        <code>${escapeHtml(state.apiAutoClaveNueva)}</code>
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;"><button type="button" class="btn btn-primary" onclick="copiarClaveApiAuto()">${iconoLucide('copy')}Copiar clave</button><button type="button" class="btn btn-ghost" onclick="ocultarClaveApiAuto()">Ya la guardé</button></div></div>` : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" onclick="generarClaveApiAuto()">${iconoLucide('key-round')}${d.tieneClave ? 'Generar clave nueva' : 'Generar clave'}</button>
        ${d.tieneClave ? (d.activa ? `<button type="button" class="btn btn-danger" onclick="activarApiAuto(false)">Desactivar</button>` : `<button type="button" class="btn btn-ghost" onclick="activarApiAuto(true)">Activar</button>`) : ''}
      </div>
      ${d.tieneClave ? renderPermisosApiAuto(d) : ''}
      <div class="hint-text" style="margin-top:12px;">Esta clave solo sirve para la automatización: leer tickets activos, guardar borradores de respuesta y cambiar categoría, estado y técnico. Con "Envíos a clientes" apagado nunca le escribe al cliente. No abre el sistema.</div>
      ${d.log && d.log.length ? `<div style="font-weight:600;font-size:13.5px;margin:16px 0 8px;padding-top:12px;border-top:1px dashed var(--line-strong);">Últimos usos</div>
        <div class="api-log">${d.log.map(l => `<div><span>${fmtDateTime(l.fecha)}</span><span>${escapeHtml(l.metodo)} ${escapeHtml(l.ruta)}${l.ticket ? ' · ' + escapeHtml(l.ticket) : ''}</span><b class="${l.codigo >= 400 ? 'err' : ''}">${l.codigo}</b></div>`).join('')}</div>` : ''}`;
  }
  return configSectionHead('🔑', 'API de automatización', 'Para que una automatización (por ejemplo, la de la noche) clasifique tickets y deje borradores de respuesta para revisar a la mañana.') + cuerpo;
}

/* ---------------- Newsletter ---------------- */

function renderNewsletterChips() {
  if (!state.newsletterDestinatarios.length) return '<div class="hint-text">Todavía no agregaste destinatarios.</div>';
  return `<div style="display:flex;flex-wrap:wrap;gap:8px;">${state.newsletterDestinatarios.map(d => `
    <span class="tag tag-cat" style="gap:6px;padding:6px 10px;">${d.esCliente ? '&#128100; ' : ''}${escapeHtml(d.nombre ? d.nombre + ' — ' : '')}${escapeHtml(d.email)}
    <button type="button" onclick="removerDestinatarioNewsletter('${d.email.replace(/'/g, "\\'")}')" style="border:none;background:none;cursor:pointer;color:var(--stamp-red);font-weight:700;padding:0 0 0 4px;">&times;</button></span>`).join('')}</div>`;
}
function refreshNewsletterChips() {
  const el = document.getElementById('newsletter-destinatarios');
  if (el) el.innerHTML = renderNewsletterChips();
}
function agregarDestinatarioNewsletter(inputEl) {
  const raw = (inputEl.value || '').trim().toLowerCase();
  inputEl.value = '';
  if (!raw) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) { showToast('Ingresá un email válido.'); return; }
  if (state.newsletterDestinatarios.some(d => d.email === raw)) { showToast('Ese destinatario ya fue agregado.'); return; }
  const cliente = cache.clientes.find(g => (g.correo || '').trim().toLowerCase() === raw);
  state.newsletterDestinatarios.push({ email: raw, esCliente: !!cliente, nombre: cliente ? cliente.nombre : '' });
  refreshNewsletterChips();
}
function removerDestinatarioNewsletter(email) {
  state.newsletterDestinatarios = state.newsletterDestinatarios.filter(d => d.email !== email);
  refreshNewsletterChips();
}
function newsletterInputKeydown(ev) {
  if (ev.key === 'Enter' || ev.key === ',') { ev.preventDefault(); agregarDestinatarioNewsletter(ev.target); }
}
function renderNewsletterAdjuntosChips() {
  if (!state.newsletterAdjuntos.length) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">${state.newsletterAdjuntos.map(a => `
    <span class="tag tag-cat" style="gap:6px;padding:6px 10px;">${attachIcon(a.tipo)} ${escapeHtml(a.nombre)} <span style="opacity:.7;">(${fmtSize(a.size)})</span>
    <button type="button" onclick="removeNewsletterAttachment('${a.id}')" style="border:none;background:none;cursor:pointer;color:var(--stamp-red);font-weight:700;padding:0 0 0 4px;">&times;</button></span>`).join('')}</div>`;
}
function refreshNewsletterAdjuntos() {
  const el = document.getElementById('newsletter-adjuntos');
  if (el) el.innerHTML = renderNewsletterAdjuntosChips();
}
function addNewsletterAttachments(input) {
  Array.from(input.files || []).forEach(file => {
    if (file.size > ATTACH_MAX_BYTES) { showToast(`"${file.name}" pesa demasiado (máx. 20 MB).`); return; }
    const reader = new FileReader();
    reader.onload = () => {
      state.newsletterAdjuntos.push({ id: uid(), nombre: file.name, tipo: tipoAdjunto(file.type || ''), size: file.size, dataUrl: reader.result });
      refreshNewsletterAdjuntos();
    };
    reader.readAsDataURL(file);
  });
  input.value = '';
}
function removeNewsletterAttachment(id) {
  state.newsletterAdjuntos = state.newsletterAdjuntos.filter(a => a.id !== id);
  refreshNewsletterAdjuntos();
}
async function enviarNewsletter() {
  const asunto = (document.getElementById('newsletter-asunto') || {}).value || '';
  const cuerpo = (document.getElementById('newsletter-cuerpo') || {}).value || '';
  if (!state.newsletterDestinatarios.length) { showToast('Agregá al menos un destinatario.'); return; }
  if (!asunto.trim()) { showToast('Falta el asunto.'); return; }
  if (!cuerpo.trim()) { showToast('Falta el mensaje.'); return; }
  const btn = document.getElementById('newsletter-enviar-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
  try {
    const r = await api('POST', '/api/newsletter/enviar', {
      destinatarios: state.newsletterDestinatarios.map(d => ({ email: d.email })),
      asunto: asunto.trim(),
      cuerpo,
      adjuntos: state.newsletterAdjuntos.map(a => ({ nombre: a.nombre, dataUrl: a.dataUrl }))
    });
    showToast(`Enviado a ${r.enviados} de ${r.total} destinatarios.${r.errores && r.errores.length ? ' Errores: ' + r.errores.join(' | ') : ''}`);
    if (!r.errores || !r.errores.length) {
      state.newsletterDestinatarios = [];
      state.newsletterAdjuntos = [];
      render();
    }
  } catch (e) {
    showToast(e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Enviar newsletter'; }
  }
}
function renderNewsletter() {
  const opcionesClientes = cache.clientes.filter(g => g.correo).map(g => `<option value="${escapeHtml(g.correo)}">${escapeHtml(g.nombre)}</option>`).join('');
  return `<div class="page-head"><div><h1>Newsletter</h1><div class="sub">Enviá un correo a varios destinatarios a la vez, con texto e imágenes</div></div></div>
    <div class="card card-narrow" style="max-width:560px;">
      ${configSectionHead('📰', 'Destinatarios', 'Escribí un email y presioná Enter (o coma) para agregarlo. Si coincide con un cliente cargado, se marca automáticamente.')}
      <div class="field">
        <label>Agregar destinatario</label>
        <input type="text" list="newsletter-clientes-list" placeholder="nombre@correo.com" onkeydown="newsletterInputKeydown(event)">
        <datalist id="newsletter-clientes-list">${opcionesClientes}</datalist>
      </div>
      <div id="newsletter-destinatarios" style="margin-top:6px;">${renderNewsletterChips()}</div>
    </div>
    <div class="card card-narrow" style="max-width:560px;margin-top:16px;">
      ${configSectionHead('✉️', 'Mensaje', '')}
      <div class="field"><label>Asunto</label><input type="text" id="newsletter-asunto" placeholder="Asunto del correo"></div>
      <div class="field"><label>Mensaje</label><textarea id="newsletter-cuerpo" rows="8" placeholder="Escribí el mensaje..."></textarea></div>
      <div class="field">
        <label>Imágenes / adjuntos</label>
        <input type="file" multiple accept="image/*,application/pdf" onchange="addNewsletterAttachments(this)">
        <div class="hint-text">Imágenes o PDF, máx. 20 MB cada uno.</div>
        <div id="newsletter-adjuntos">${renderNewsletterAdjuntosChips()}</div>
      </div>
      <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
        <button type="button" id="newsletter-enviar-btn" class="btn btn-primary btn-block" onclick="enviarNewsletter()">Enviar newsletter</button>
      </div>
    </div>`;
}

/* ---------------- Tags de acceso (edificios / pedidos) ---------------- */
async function renderTagsAsync() {
  if (!state.tagsTab) state.tagsTab = 'nuevo';
  const [edificios, pedidos, lotes] = await Promise.all([
    api('GET', '/api/tags/edificios').catch(() => []),
    api('GET', '/api/tags/pedidos').catch(() => []),
    api('GET', '/api/tags/lotes').catch(() => [])
  ]);
  cache.tagsEdificios = edificios; cache.tagsPedidos = pedidos; cache.tagsLotes = lotes;
  return renderTags();
}
// Clientes/edificios que pueden aparecer como "Edificio" en Tags: los cargados en el módulo Clientes
// con rol Edificio o Administración (antes era una lista aparte tipeada a mano, y con nombres que no
// coincidían exactamente entre un lado y otro se rompía el cálculo de stock disponible).
function clientesParaTags() {
  return (cache.clientes || []).filter(c => c.rolCliente === 'Edificio' || c.rolCliente === 'Administración')
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}
function renderTags() {
  const tab = state.tagsTab || 'nuevo';
  const esSuper = currentUser().es_superadmin;
  const tabs = [
    { v: 'nuevo', label: 'Nuevo pedido' }, { v: 'pedidos', label: 'Pedidos pendientes' },
    { v: 'historial', label: 'Historial' }, { v: 'lote', label: 'Venta por lote' },
  ];
  if (esSuper) tabs.push({ v: 'edificios', label: 'Edificios' });
  const tabsHtml = tabs.map(t => `<button class="reply-tab ${tab === t.v ? 'active' : ''}" type="button" onclick="cambiarTagsTab('${t.v}')">${t.label}</button>`).join('');
  let body = '';
  if (tab === 'nuevo') body = renderTagsNuevo();
  else if (tab === 'pedidos') body = renderTagsPedidos();
  else if (tab === 'lote') body = renderTagsLote();
  else if (tab === 'historial') body = renderTagsHistorial();
  else if (tab === 'edificios') body = renderTagsEdificios();
  return `<div class="page-head"><div><h1>Tags</h1><div class="sub">Control de stock y entrega de tags de acceso por edificio</div></div></div>
    ${renderTagsAvisoStockBajo()}
    ${renderTagsResumenKpis()}
    <div class="reply-tabs">${tabsHtml}</div>
    ${body}`;
}
function renderTagsResumenKpis() {
  const pedidos = cache.tagsPedidos || [];
  const ahora = new Date();
  const esEsteMes = (fecha) => { const d = new Date(fecha); return d.getFullYear() === ahora.getFullYear() && d.getMonth() === ahora.getMonth(); };
  const entregadosMes = pedidos.filter(p => p.entregado && p.fecha_entrega && esEsteMes(p.fecha_entrega));
  const pendientes = pedidos.filter(p => !p.entregado);
  const lotesMes = (cache.tagsLotes || []).filter(l => l.fecha && esEsteMes(l.fecha));
  const ingresoPedidosMes = entregadosMes.reduce((acc, p) => acc + (Number(p.costo) || 0), 0);
  const ingresoLotesMes = lotesMes.reduce((acc, l) => acc + (Number(l.costo) || 0), 0);
  const ingresoMes = ingresoPedidosMes + ingresoLotesMes;
  const kpi = (label, valor, extra) => `<div style="flex:1;min-width:140px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;">
    <div style="font-size:12px;color:var(--ink-soft);margin-bottom:2px;">${label}</div>
    <div style="font-size:20px;font-weight:700;">${valor}</div>
    ${extra ? `<div style="font-size:11.5px;color:var(--ink-soft);margin-top:2px;">${extra}</div>` : ''}
  </div>`;
  return `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
    ${kpi('Entregados este mes', entregadosMes.length)}
    ${kpi('Pedidos pendientes', pendientes.length)}
    ${kpi('Ingreso del mes', `$${ingresoMes.toLocaleString('es-UY')}`, 'Pedidos entregados + ventas por lote, este mes')}
  </div>`;
}
const TAGS_STOCK_MINIMO = 10;
function renderTagsAvisoStockBajo() {
  const edificios = cache.tagsEdificios || [];
  const bajos = [];
  edificios.forEach(e => {
    if (e.restante_peatonal <= TAGS_STOCK_MINIMO) bajos.push(`${e.edificio} (peatonales: ${e.restante_peatonal})`);
    if (e.restante_vehicular <= TAGS_STOCK_MINIMO) bajos.push(`${e.edificio} (vehiculares: ${e.restante_vehicular})`);
  });
  if (!bajos.length) return '';
  // Se limita la altura del aviso (con scroll interno) para que la lista de edificios en 0 no estire
  // toda la página y empuje el menú lateral fuera de la pantalla cuando hay muchos casos a la vez.
  return `<div class="card card-narrow" style="max-width:100%;border-color:var(--stamp-red-tint);margin-bottom:14px;">
    <strong style="color:var(--stamp-red);">⚠️ Stock bajo de tags (${bajos.length})</strong>
    <div class="hint-text" style="margin-top:4px;max-height:90px;overflow-y:auto;">Quedan ${TAGS_STOCK_MINIMO} unidades o menos en: ${bajos.map(b => escapeHtml(b)).join(' · ')}.</div>
    <div class="hint-text" style="margin-top:4px;">Hay que cargar nuevos tags al lote.</div>
  </div>`;
}
function cambiarTagsTab(t) { state.tagsTab = t; render(); actualizarCostoTags(); }
const PRECIOS_TAGS_UYU = { peatonales: 250, vehiculares: 350 };
function actualizarCostoTags() {
  const tipoEl = document.getElementById('tags-tipo');
  const cantEl = document.getElementById('tags-cantidad');
  const costoEl = document.getElementById('tags-costo');
  if (!tipoEl || !cantEl || !costoEl) return;
  const precioUnitario = tipoEl.value.toLowerCase().startsWith('peat') ? PRECIOS_TAGS_UYU.peatonales : PRECIOS_TAGS_UYU.vehiculares;
  const cantidad = Number(cantEl.value) || 0;
  costoEl.value = (precioUnitario * cantidad).toFixed(2);
}
// Opciones para los selects de "Edificio" en Tags: se arman con los Clientes cargados con rol
// Edificio o Administración, para que el nombre sea siempre el mismo que en el módulo Clientes.
function opcionesEdificiosTagsHtml(selected) {
  const clientes = clientesParaTags();
  if (!clientes.length) return `<option value="">-- No hay clientes con rol Edificio/Administración cargados --</option>`;
  return `<option value="">-- Seleccioná un edificio --</option>` +
    clientes.map(c => `<option value="${escapeHtml(c.nombre)}" ${selected === c.nombre ? 'selected' : ''}>${escapeHtml(c.nombre)}${c.rolCliente === 'Administración' ? ' (Administración)' : ''}</option>`).join('');
}
function renderTagsNuevo() {
  const precarga = state.tagsPrecarga || {};
  return `<div class="card card-narrow" style="max-width:560px;">
    ${configSectionHead('🏷️', 'Ingresar pedido', 'Al guardar se descuenta automáticamente del stock disponible de ese edificio.')}
    ${precarga.ticket ? `<div class="hint-text" style="margin-bottom:10px;">Datos precargados desde el ticket ${escapeHtml(precarga.ticket)}.</div>` : ''}
    <div class="field"><label>Cliente</label><input type="text" id="tags-cliente" placeholder="Nombre del cliente" value="${escapeHtml(precarga.cliente || '')}"></div>
    <div class="field"><label>Edificio</label>
      <select id="tags-edificio">${opcionesEdificiosTagsHtml(precarga.edificio || '')}</select>
      ${precarga.edificio ? `<div class="hint-text">Precargado del Cliente asignado al ticket; cambialo si no corresponde.</div>` : ''}
    </div>
    <div class="field-row">
      <div class="field"><label>Torre</label><input type="text" id="tags-torre" placeholder="Torre" value="${escapeHtml(precarga.torre || '')}"></div>
      <div class="field"><label>Unidad</label><input type="text" id="tags-unidad" placeholder="Unidad" value="${escapeHtml(precarga.unidad || '')}"></div>
    </div>
    ${precarga.ticket && (!precarga.torre || !precarga.unidad) ? `<div class="hint-text" style="margin-top:-6px;margin-bottom:10px;">El ticket no tenía cargado${!precarga.torre && !precarga.unidad ? ' Torre ni Apartamento' : !precarga.torre ? ' Torre' : ' Apartamento'}; completalo a mano si corresponde.</div>` : ''}
    <div class="field"><label>Tipo de tags</label>
      <select id="tags-tipo" onchange="actualizarCostoTags()"><option value="Peatonales">Peatonales</option><option value="Vehiculares">Vehiculares</option></select>
    </div>
    <div class="field-row">
      <div class="field"><label>Cantidad</label><input type="number" id="tags-cantidad" min="1" placeholder="Cantidad" oninput="actualizarCostoTags()"></div>
      <div class="field"><label>Costo total (UYU)</label><input type="number" id="tags-costo" step="0.01" placeholder="Costo" readonly style="background:var(--bg-soft,#f2f2f2);"></div>
    </div>
    <div class="hint-text">Tags peatonales: $250 c/u · Tags vehiculares: $350 c/u. El costo se calcula solo según el tipo y la cantidad.</div>
    <div class="field"><label>Ticket</label><input type="text" id="tags-ticket" placeholder="Número de ticket (ej: T-2026-0001)" value="${escapeHtml(precarga.ticket || '')}" required></div>
    <div class="hint-text">Al marcar el pedido como entregado, este ticket se cierra solo (pasa a Resuelto) con una respuesta automática al cliente.</div>
    <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
      <button type="button" class="btn btn-primary btn-block" onclick="guardarPedidoTags()">Guardar pedido</button>
    </div>
  </div>`;
}
async function guardarPedidoTags() {
  const nombreCliente = document.getElementById('tags-cliente').value.trim();
  const edificio = document.getElementById('tags-edificio').value.trim();
  const torre = document.getElementById('tags-torre').value.trim();
  const unidad = document.getElementById('tags-unidad').value.trim();
  const tipoTags = document.getElementById('tags-tipo').value;
  const cantidadTags = Number(document.getElementById('tags-cantidad').value);
  const costo = document.getElementById('tags-costo').value;
  const ticket = document.getElementById('tags-ticket').value.trim();
  if (!nombreCliente || !edificio || !cantidadTags) { showToast('Completá cliente, edificio y cantidad.'); return; }
  if (!ticket) { showToast('Falta el número de ticket.'); return; }
  try {
    await api('POST', '/api/tags/pedidos', { nombreCliente, edificio, torre, unidad, tipoTags, cantidadTags, costo, ticket });
    state.tagsPrecarga = null;
    showToast('Pedido guardado.');
    state.tagsTab = 'pedidos';
    render();
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
function filtroTagsCoincide(p, texto) {
  if (!texto) return true;
  const q = texto.toLowerCase();
  return [p.nombre_cliente, p.edificio, p.ticket, p.tag_num].some(v => (v || '').toLowerCase().includes(q));
}
function buscadorTagsHtml(id, valor, onInputFn) {
  return `<div class="field" style="max-width:320px;margin-bottom:10px;">
    <input type="text" id="${id}" placeholder="Buscar por cliente, edificio o ticket..." value="${escapeHtml(valor || '')}" oninput="${onInputFn}(this.value)">
  </div>`;
}
function filtrarTagsPedidos(v) { state.tagsFiltroPedidos = v; renderTagsListaSoloTabla('pedidos'); }
// Filtro avanzado (texto + edificio + rango de fechas) usado en Historial y Venta por lote.
// campoFecha indica qué campo de la fila se compara contra desde/hasta.
function filtroTagsAvanzado(row, filtros, campoFecha) {
  filtros = filtros || {};
  if (filtros.texto) {
    const q = filtros.texto.toLowerCase();
    const campos = [row.nombre_cliente, row.cliente, row.edificio, row.ticket, row.tag_num, row.notas];
    if (!campos.some(v => (v || '').toLowerCase().includes(q))) return false;
  }
  if (filtros.edificio) {
    const campoEdif = row.edificio !== undefined && row.edificio !== null ? row.edificio : row.cliente;
    if (campoEdif !== filtros.edificio) return false;
  }
  if (filtros.desde || filtros.hasta) {
    const fechaRaw = row[campoFecha];
    const fecha = fechaRaw ? new Date(fechaRaw) : null;
    if (filtros.desde && (!fecha || fecha < new Date(filtros.desde + 'T00:00:00'))) return false;
    if (filtros.hasta && (!fecha || fecha > new Date(filtros.hasta + 'T23:59:59'))) return false;
  }
  return true;
}
// Barra de filtros con buscador de texto (opcional), edificio y rango de fechas. Cada campo llama a
// su propia función on-change para no perder el foco de lo que se está escribiendo en los demás.
function filtrosTagsAvanzadosHtml(opts) {
  return `<div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:10px;align-items:flex-end;">
    ${opts.mostrarTexto ? `<div class="field" style="max-width:240px;min-width:180px;margin-bottom:0;"><label>Buscar</label><input type="text" id="${opts.textoId}" placeholder="Cliente, edificio, ticket..." value="${escapeHtml(opts.textoValor || '')}" oninput="${opts.onTexto}(this.value)"></div>` : ''}
    <div class="field" style="max-width:220px;min-width:160px;margin-bottom:0;"><label>Edificio</label>
      <select id="${opts.edificioId}" onchange="${opts.onEdificio}(this.value)"><option value="">Todos</option>${clientesParaTags().map(c => `<option value="${escapeHtml(c.nombre)}" ${opts.edificioValor === c.nombre ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('')}</select>
    </div>
    <div class="field" style="max-width:150px;margin-bottom:0;"><label>Desde</label><input type="date" id="${opts.desdeId}" value="${opts.desdeValor || ''}" onchange="${opts.onDesde}(this.value)"></div>
    <div class="field" style="max-width:150px;margin-bottom:0;"><label>Hasta</label><input type="date" id="${opts.hastaId}" value="${opts.hastaValor || ''}" onchange="${opts.onHasta}(this.value)"></div>
  </div>`;
}
function filtrarTagsHistorialTexto(v) { state.tagsFiltroHistorial.texto = v; renderTagsListaSoloTabla('historial'); }
function filtrarTagsHistorialEdificio(v) { state.tagsFiltroHistorial.edificio = v; renderTagsListaSoloTabla('historial'); }
function filtrarTagsHistorialDesde(v) { state.tagsFiltroHistorial.desde = v; renderTagsListaSoloTabla('historial'); }
function filtrarTagsHistorialHasta(v) { state.tagsFiltroHistorial.hasta = v; renderTagsListaSoloTabla('historial'); }
function filtrarTagsLoteEdificio(v) { state.tagsFiltroLote.edificio = v; renderTagsListaSoloTabla('lote'); }
function filtrarTagsLoteDesde(v) { state.tagsFiltroLote.desde = v; renderTagsListaSoloTabla('lote'); }
function filtrarTagsLoteHasta(v) { state.tagsFiltroLote.hasta = v; renderTagsListaSoloTabla('lote'); }
// Vuelve a pintar solo la tabla (no todo el formulario) para no perder el foco del buscador mientras se escribe.
function renderTagsListaSoloTabla(tab) {
  const el = document.getElementById('tags-tabla-wrap');
  if (!el) return;
  el.innerHTML = tab === 'pedidos' ? renderTagsPedidosTabla() : tab === 'lote' ? renderTagsLoteTabla() : renderTagsHistorialTabla();
}
function renderTagsPedidos() {
  return `${buscadorTagsHtml('tags-buscar-pedidos', state.tagsFiltroPedidos, 'filtrarTagsPedidos')}
    <div id="tags-tabla-wrap">${renderTagsPedidosTabla()}</div>`;
}
function renderTagsPedidosTabla() {
  const todos = (cache.tagsPedidos || []).filter(p => !p.entregado);
  const pendientes = todos.filter(p => filtroTagsCoincide(p, state.tagsFiltroPedidos));
  if (!todos.length) return `<div class="empty-state">No hay pedidos pendientes.</div>`;
  if (!pendientes.length) return `<div class="empty-state">Ningún pedido pendiente coincide con la búsqueda.</div>`;
  const filas = pendientes.map(p => `<tr>
    <td>${escapeHtml(p.ticket || '')}</td><td>${escapeHtml(p.nombre_cliente)}</td><td>${escapeHtml(p.edificio || '')}</td>
    <td>${escapeHtml(p.tipo_tags || '')}</td><td>${p.cantidad_tags}</td><td>${p.costo != null ? p.costo : ''}</td>
    <td style="white-space:nowrap;"><button class="btn btn-sm" onclick="marcarEntregadoTags(${p.id})">Marcar entregado</button>
    <button class="btn btn-sm btn-ghost" onclick="abrirEditarPedidoTags(${p.id})">Editar</button>
    ${currentUser().es_superadmin ? `<button class="btn btn-sm btn-danger" onclick="eliminarPedidoTags(${p.id})">Eliminar</button>` : ''}</td>
  </tr>`).join('');
  return `<div class="card"><div class="table-scroll"><table class="reportes-table">
    <thead><tr><th>Ticket</th><th>Cliente</th><th>Edificio</th><th>Tipo</th><th>Cant.</th><th>Costo</th><th>Acción</th></tr></thead>
    <tbody>${filas}</tbody></table></div></div>`;
}
function marcarEntregadoTags(id) {
  state.modal = 'tags-entregar';
  state.tagsEntregarId = id;
  render();
}
function renderTagsEntregarModal() {
  const p = (cache.tagsPedidos || []).find(x => x.id === state.tagsEntregarId);
  if (!p) return '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>🏷️ Marcar tag entregado</h2>
    <p class="sub">${escapeHtml(p.nombre_cliente)} — ${escapeHtml(p.edificio || '')} · ${escapeHtml(p.tipo_tags || '')} x${p.cantidad_tags}</p>
    <div class="field"><label>Número de tag entregado</label><input type="text" id="tags-entregar-num" placeholder="Ej: 0452" autofocus></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="confirmarEntregarTags(${p.id})">Confirmar entrega</button>
    </div>
  </div></div>`;
}
async function confirmarEntregarTags(id) {
  const tagNum = document.getElementById('tags-entregar-num').value.trim();
  if (!tagNum) { showToast('Ingresá un número de tag válido.'); return; }
  // La pestaña del recibo se abre ANTES de llamar al servidor: así el navegador la asocia al clic
  // del usuario y no la bloquea como pop-up (si se abriera recién después del await, varios
  // navegadores la bloquean por no venir "directo" de una acción del usuario).
  const reciboWin = window.open('', '_blank');
  try {
    const pedido = await api('POST', `/api/tags/pedidos/${id}/entregar`, { tagNum });
    closeModal();
    showToast('Marcado como entregado.');
    if (reciboWin && pedido.recibo) {
      reciboWin.document.write(construirReciboTagHtml(pedido, pedido.recibo));
      reciboWin.document.close();
      // El contenido (incluido el logo, ya embebido como data URI) queda listo al instante con
      // document.write, así que no hace falta esperar ningún evento de carga: alcanza un pequeño
      // margen para que el navegador termine de pintar la pestaña antes de abrir el diálogo.
      setTimeout(() => { try { reciboWin.focus(); reciboWin.print(); } catch (e) {} }, 250);
    } else if (reciboWin) {
      reciboWin.close();
    }
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) {
    if (reciboWin) reciboWin.close();
    showToast(e.message);
  }
}
// Recibo no fiscal de entrega de tag: se arma como HTML (no PDF) y se imprime con el diálogo nativo
// del navegador, que ya incluye la opción "Guardar como PDF" — más confiable entre navegadores que
// generar un PDF con una librería y esperar que se abra solo el diálogo de impresión.
function construirReciboTagHtml(pedido, recibo) {
  const fecha = pedido.fecha_entrega ? new Date(pedido.fecha_entrega) : new Date();
  const filaOpc = (label, val) => val ? `<div class="fila"><span>${escapeHtml(label)}</span><span>${escapeHtml(val)}</span></div>` : '';
  const torreUnidad = [pedido.torre, pedido.unidad].filter(Boolean).join(' · ');
  const importe = pedido.costo != null ? Math.round(Number(pedido.costo)) : null;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Recibo ${escapeHtml(recibo.numero)}</title>
<style>
  @page { size: A4; margin: 18mm 15mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; margin: 0; padding: 24px; }
  .membrete { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0F2A4D; padding-bottom: 14px; margin-bottom: 14px; }
  .membrete img { width: 110px; }
  .membrete .titulo { text-align: right; }
  .membrete .titulo h1 { font-size: 16px; margin: 0 0 4px; color: #0F2A4D; }
  .membrete .titulo div { font-size: 12px; color: #555; }
  .aviso { font-size: 9.5px; color: #888; margin-bottom: 16px; }
  .bloque { margin-bottom: 14px; }
  .bloque h2 { font-size: 11.5px; text-transform: uppercase; letter-spacing: .04em; color: #0F2A4D; margin: 0 0 6px; border-bottom: 1px dashed #ccc; padding-bottom: 4px; }
  .fila { display: flex; justify-content: space-between; font-size: 12.5px; padding: 3px 0; }
  .fila span:first-child { color: #666; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 6px; }
  th { text-align: left; font-size: 10.5px; color: #666; text-transform: uppercase; border-bottom: 1px solid #ccc; padding: 6px 4px; }
  td { padding: 7px 4px; border-bottom: 1px solid #eee; }
  td.num, th.num { text-align: right; }
  .totales { margin-top: 10px; display: flex; justify-content: flex-end; }
  .totales table { width: 220px; }
  .totales td { border: none; padding: 3px 4px; }
  .totales tr.total td { font-weight: bold; font-size: 13.5px; border-top: 1px solid #0F2A4D; padding-top: 6px; }
  .footer { margin-top: 30px; text-align: center; font-size: 9.5px; color: #999; border-top: 1px solid #eee; padding-top: 10px; }
</style>
</head>
<body>
  <div class="membrete">
    <img src="${BORCAM_LOGO_DATAURI}" alt="Borcam">
    <div class="titulo">
      <h1>Recibo de entrega de Tag</h1>
      <div>N.° ${escapeHtml(recibo.numero)}</div>
      <div>Fecha: ${fecha.toLocaleDateString('es-UY', { timeZone: 'America/Montevideo' })}</div>
    </div>
  </div>
  <div class="aviso">Este documento es un comprobante interno de Borcam por la entrega del tag de acceso y no tiene valor de Comprobante Fiscal Electrónico (CFE) ante DGI.</div>

  <div class="bloque">
    <h2>Cliente / Edificio</h2>
    ${filaOpc('Cliente', pedido.nombre_cliente)}
    ${filaOpc('Edificio', pedido.edificio)}
    ${torreUnidad ? `<div class="fila"><span>Torre / Unidad</span><span>${escapeHtml(torreUnidad)}</span></div>` : ''}
    ${filaOpc('Ticket', pedido.ticket)}
  </div>

  <div class="bloque">
    <h2>Detalle</h2>
    <table>
      <thead><tr><th>Descripción</th><th class="num">Cant.</th><th class="num">Importe</th></tr></thead>
      <tbody>
        <tr><td>Tag ${escapeHtml((pedido.tipo_tags || '').toLowerCase())} — N.° entregado: ${escapeHtml(pedido.tag_num || '—')}</td><td class="num">${pedido.cantidad_tags}</td><td class="num">${importe != null ? 'UYU ' + importe : '—'}</td></tr>
      </tbody>
    </table>
    ${importe != null ? `<div class="totales"><table><tr class="total"><td>Total</td><td class="num">UYU ${importe}</td></tr></table></div>` : ''}
  </div>

  <div class="footer">BORCAM EQUIPAMIENTOS S.R.L — Av 8 de Octubre 2956, Montevideo — Tel.: 598+ 24878281 — administracion@borcam.com.uy</div>
</body>
</html>`;
}
function abrirEditarPedidoTags(id) {
  state.modal = 'tags-editar-pedido';
  state.tagsEditarPedidoId = id;
  render();
}
function renderTagsEditarPedidoModal() {
  const p = (cache.tagsPedidos || []).find(x => x.id === state.tagsEditarPedidoId);
  if (!p) return '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>✏️ Editar pedido de tags</h2>
    <div class="field"><label>Cliente</label><input type="text" id="tags-edit-cliente" value="${escapeHtml(p.nombre_cliente)}"></div>
    <div class="field"><label>Edificio</label>
      <select id="tags-edit-edificio">${opcionesEdificiosTagsHtml(p.edificio || '')}</select>
    </div>
    <div class="field-row">
      <div class="field"><label>Torre</label><input type="text" id="tags-edit-torre" value="${escapeHtml(p.torre || '')}"></div>
      <div class="field"><label>Unidad</label><input type="text" id="tags-edit-unidad" value="${escapeHtml(p.unidad || '')}"></div>
    </div>
    <div class="field"><label>Tipo de tags</label>
      <select id="tags-edit-tipo" onchange="actualizarCostoTagsEdit()">
        <option value="Peatonales" ${(p.tipo_tags || '').toLowerCase().startsWith('peat') ? 'selected' : ''}>Peatonales</option>
        <option value="Vehiculares" ${(p.tipo_tags || '').toLowerCase().startsWith('veh') ? 'selected' : ''}>Vehiculares</option>
      </select>
    </div>
    <div class="field-row">
      <div class="field"><label>Cantidad</label><input type="number" id="tags-edit-cantidad" min="1" value="${p.cantidad_tags}" oninput="actualizarCostoTagsEdit()"></div>
      <div class="field"><label>Costo total (UYU)</label><input type="number" id="tags-edit-costo" step="0.01" value="${p.costo != null ? p.costo : ''}" readonly style="background:var(--bg-soft,#f2f2f2);"></div>
    </div>
    <div class="field"><label>Ticket</label><input type="text" id="tags-edit-ticket" value="${escapeHtml(p.ticket || '')}"></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
      <button type="button" class="btn btn-primary" onclick="guardarEdicionPedidoTags(${p.id})">Guardar cambios</button>
    </div>
  </div></div>`;
}
function actualizarCostoTagsEdit() {
  const tipoEl = document.getElementById('tags-edit-tipo');
  const cantEl = document.getElementById('tags-edit-cantidad');
  const costoEl = document.getElementById('tags-edit-costo');
  if (!tipoEl || !cantEl || !costoEl) return;
  const precioUnitario = tipoEl.value.toLowerCase().startsWith('peat') ? PRECIOS_TAGS_UYU.peatonales : PRECIOS_TAGS_UYU.vehiculares;
  const cantidad = Number(cantEl.value) || 0;
  costoEl.value = (precioUnitario * cantidad).toFixed(2);
}
async function guardarEdicionPedidoTags(id) {
  const nombreCliente = document.getElementById('tags-edit-cliente').value.trim();
  const edificio = document.getElementById('tags-edit-edificio').value.trim();
  const torre = document.getElementById('tags-edit-torre').value.trim();
  const unidad = document.getElementById('tags-edit-unidad').value.trim();
  const tipoTags = document.getElementById('tags-edit-tipo').value;
  const cantidadTags = Number(document.getElementById('tags-edit-cantidad').value);
  const costo = document.getElementById('tags-edit-costo').value;
  const ticket = document.getElementById('tags-edit-ticket').value.trim();
  if (!nombreCliente || !edificio || !cantidadTags) { showToast('Completá cliente, edificio y cantidad.'); return; }
  if (!ticket) { showToast('Falta el número de ticket.'); return; }
  try {
    await api('PUT', `/api/tags/pedidos/${id}`, { nombreCliente, edificio, torre, unidad, tipoTags, cantidadTags, costo, ticket });
    closeModal();
    showToast('Pedido actualizado.');
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
async function eliminarPedidoTags(id) {
  if (!confirm('¿Eliminar este pedido?')) return;
  try {
    await api('DELETE', `/api/tags/pedidos/${id}`);
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
function renderTagsHistorial() {
  if (!state.tagsFiltroHistorial) state.tagsFiltroHistorial = { texto: '', edificio: '', desde: '', hasta: '' };
  const f = state.tagsFiltroHistorial;
  return `${filtrosTagsAvanzadosHtml({
    mostrarTexto: true, textoId: 'tags-buscar-historial', textoValor: f.texto, onTexto: 'filtrarTagsHistorialTexto',
    edificioId: 'tags-historial-edificio', edificioValor: f.edificio, onEdificio: 'filtrarTagsHistorialEdificio',
    desdeId: 'tags-historial-desde', desdeValor: f.desde, onDesde: 'filtrarTagsHistorialDesde',
    hastaId: 'tags-historial-hasta', hastaValor: f.hasta, onHasta: 'filtrarTagsHistorialHasta'
  })}
    <div id="tags-tabla-wrap">${renderTagsHistorialTabla()}</div>`;
}
function renderTagsHistorialTabla() {
  const todos = (cache.tagsPedidos || []).filter(p => p.entregado);
  const f = state.tagsFiltroHistorial || {};
  const entregados = todos.filter(p => filtroTagsAvanzado(p, f, 'fecha_entrega'));
  if (!todos.length) return `<div class="empty-state">Todavía no hay tags entregados.</div>`;
  if (!entregados.length) return `<div class="empty-state">Ningún tag entregado coincide con el filtro.</div>`;
  const filas = entregados.map(p => `<tr>
    <td>${escapeHtml(p.nombre_cliente)}</td><td>${escapeHtml(p.edificio || '')}</td><td>${escapeHtml(p.tipo_tags || '')}</td><td>${p.cantidad_tags}</td>
    <td>${escapeHtml(p.tag_num || '')}</td><td>${p.fecha_entrega ? new Date(p.fecha_entrega).toLocaleString('es-AR') : ''}</td>
    <td><button class="btn btn-sm btn-ghost" onclick="revertirEntregaTags(${p.id})" title="Vuelve el pedido a Pendiente, por si se marcó entregado por error">↩️ Revertir</button></td>
  </tr>`).join('');
  return `<div class="card"><div class="table-scroll"><table class="reportes-table">
    <thead><tr><th>Cliente</th><th>Edificio</th><th>Tipo</th><th>Cant.</th><th>Tag N°</th><th>Fecha entrega</th><th>Acción</th></tr></thead>
    <tbody>${filas}</tbody></table></div></div>`;
}
async function revertirEntregaTags(id) {
  if (!confirm('¿Marcar este tag como no entregado y devolverlo a Pedidos pendientes? Usalo solo si se marcó "Entregado" por error.')) return;
  try {
    await api('POST', `/api/tags/pedidos/${id}/revertir-entrega`);
    showToast('Pedido devuelto a pendientes.');
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
// "Venta por lote": una Administración compra de una sola vez una cantidad de tags que gestiona
// por su cuenta. No se descuenta del stock de peatonales/vehiculares (ese stock es para lo que
// Borcam entrega puerta a puerta con pedidos individuales) — es solo un registro de la venta.
// Una misma compra puede incluir los dos tipos a la vez (ej: 50 peatonales + 20 vehiculares juntos),
// así que se cargan las dos cantidades en el mismo formulario en vez de tener que hacerlo dos veces.
function actualizarCostoTagsLote() {
  const manualEl = document.getElementById('tags-lote-precio-manual');
  if (manualEl && manualEl.checked) return; // precio manual: no se pisa con el cálculo automático
  const peatEl = document.getElementById('tags-lote-peatonal');
  const vehEl = document.getElementById('tags-lote-vehicular');
  const costoEl = document.getElementById('tags-lote-costo');
  if (!peatEl || !vehEl || !costoEl) return;
  const peatonal = Number(peatEl.value) || 0;
  const vehicular = Number(vehEl.value) || 0;
  costoEl.value = (peatonal * PRECIOS_TAGS_UYU.peatonales + vehicular * PRECIOS_TAGS_UYU.vehiculares).toFixed(2);
}
// Las Administraciones no siempre pagan el precio de lista de los apartamentos: a veces hay un
// descuento o se acuerda un precio manual para todo el lote. Al tildar la opción, el campo de costo
// se habilita para escribir libremente y se deja de recalcular solo con las cantidades.
function toggleTagsLotePrecioManual() {
  const manualEl = document.getElementById('tags-lote-precio-manual');
  const costoEl = document.getElementById('tags-lote-costo');
  if (!manualEl || !costoEl) return;
  if (manualEl.checked) {
    costoEl.readOnly = false;
    costoEl.style.background = '';
    costoEl.focus();
  } else {
    costoEl.readOnly = true;
    costoEl.style.background = 'var(--bg-soft,#f2f2f2)';
    actualizarCostoTagsLote();
  }
}
function renderTagsLoteTabla() {
  const todos = cache.tagsLotes || [];
  const f = state.tagsFiltroLote || {};
  const lotes = todos.filter(l => filtroTagsAvanzado(l, f, 'fecha'));
  if (!todos.length) return `<div class="empty-state">Todavía no se registró ninguna venta por lote.</div>`;
  if (!lotes.length) return `<div class="empty-state">Ninguna venta por lote coincide con el filtro.</div>`;
  const filas = lotes.map(l => `<tr>
    <td>${escapeHtml(l.cliente)}</td>
    <td>${l.cantidad_peatonal ? l.cantidad_peatonal : '—'}</td>
    <td>${l.cantidad_vehicular ? l.cantidad_vehicular : '—'}</td>
    <td>${l.costo != null ? l.costo : ''}</td><td>${l.notas ? escapeHtml(l.notas) : ''}</td>
    <td>${l.fecha ? new Date(l.fecha).toLocaleDateString('es-UY') : ''}</td>
    <td>${currentUser().es_superadmin ? `<button class="btn btn-sm btn-danger" onclick="eliminarLoteTags(${l.id})">Eliminar</button>` : ''}</td>
  </tr>`).join('');
  return `<div class="table-scroll"><table class="reportes-table">
    <thead><tr><th>Cliente</th><th>Peat.</th><th>Veh.</th><th>Costo</th><th>Notas</th><th>Fecha</th><th>Acción</th></tr></thead>
    <tbody>${filas}</tbody></table></div>`;
}
function renderTagsLote() {
  if (!state.tagsFiltroLote) state.tagsFiltroLote = { edificio: '', desde: '', hasta: '' };
  return `<div class="card card-narrow" style="max-width:560px;">
    ${configSectionHead('📦', 'Registrar venta por lote', 'Para cuando una Administración compra una tanda de tags y los reparte ella misma. No afecta el stock de pedidos individuales.')}
    <div class="field"><label>Cliente / Administración</label>
      <select id="tags-lote-cliente">${opcionesEdificiosTagsHtml('')}</select>
    </div>
    <div class="field-row">
      <div class="field"><label>Cant. peatonales</label><input type="number" id="tags-lote-peatonal" min="0" value="0" oninput="actualizarCostoTagsLote()"></div>
      <div class="field"><label>Cant. vehiculares</label><input type="number" id="tags-lote-vehicular" min="0" value="0" oninput="actualizarCostoTagsLote()"></div>
    </div>
    <div class="hint-text">Podés cargar los dos tipos juntos si la Administración los compró en la misma tanda.</div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:13px;color:var(--ink-soft);">
      <input type="checkbox" id="tags-lote-precio-manual" onchange="toggleTagsLotePrecioManual()"> Fijar precio manual para todo el lote (descuento u otro acuerdo)
    </label>
    <div class="field"><label>Costo total (UYU)</label><input type="number" id="tags-lote-costo" step="0.01" placeholder="Costo" readonly style="background:var(--bg-soft,#f2f2f2);"></div>
    <div class="field"><label>Notas (opcional)</label><input type="text" id="tags-lote-notas" placeholder="Ej: N° de factura, detalle del pedido..."></div>
    <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
      <button type="button" class="btn btn-primary btn-block" onclick="guardarLoteTags()">Registrar venta</button>
    </div>
  </div>
  <div style="margin-top:16px;">
    ${filtrosTagsAvanzadosHtml({
      mostrarTexto: false,
      edificioId: 'tags-lote-filtro-edificio', edificioValor: state.tagsFiltroLote.edificio, onEdificio: 'filtrarTagsLoteEdificio',
      desdeId: 'tags-lote-filtro-desde', desdeValor: state.tagsFiltroLote.desde, onDesde: 'filtrarTagsLoteDesde',
      hastaId: 'tags-lote-filtro-hasta', hastaValor: state.tagsFiltroLote.hasta, onHasta: 'filtrarTagsLoteHasta'
    })}
    <div class="card" id="tags-tabla-wrap">${renderTagsLoteTabla()}</div>
  </div>`;
}
async function guardarLoteTags() {
  const cliente = document.getElementById('tags-lote-cliente').value.trim();
  const cantidadPeatonal = Number(document.getElementById('tags-lote-peatonal').value) || 0;
  const cantidadVehicular = Number(document.getElementById('tags-lote-vehicular').value) || 0;
  const costo = document.getElementById('tags-lote-costo').value;
  const notas = document.getElementById('tags-lote-notas').value.trim();
  if (!cliente) { showToast('Elegí un cliente/Administración.'); return; }
  if (!cantidadPeatonal && !cantidadVehicular) { showToast('Ingresá al menos una cantidad (peatonales o vehiculares).'); return; }
  try {
    await api('POST', '/api/tags/lotes', { cliente, cantidadPeatonal, cantidadVehicular, costo, notas });
    showToast('Venta por lote registrada.');
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
async function eliminarLoteTags(id) {
  if (!confirm('¿Eliminar este registro de venta por lote?')) return;
  try {
    await api('DELETE', `/api/tags/lotes/${id}`);
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
function renderTagsEdificios() {
  const edificios = cache.tagsEdificios || [];
  const filas = edificios.map(e => `<tr>
    <td>${escapeHtml(e.edificio)}</td>
    <td>${e.restante_peatonal} / ${e.cantidad_peatonal} ${e.restante_peatonal <= TAGS_STOCK_MINIMO ? '<span style="color:var(--stamp-red);font-weight:700;">⚠️</span>' : ''}</td>
    <td>${e.restante_vehicular} / ${e.cantidad_vehicular} ${e.restante_vehicular <= TAGS_STOCK_MINIMO ? '<span style="color:var(--stamp-red);font-weight:700;">⚠️</span>' : ''}</td>
    <td><button class="btn btn-sm" onclick="editarEdificioTags(${e.id}, '${e.edificio.replace(/'/g, "\\'")}', ${e.cantidad_peatonal}, ${e.cantidad_vehicular})">Editar</button>
    <button class="btn btn-sm btn-danger" onclick="eliminarEdificioTags(${e.id})">Eliminar</button></td>
  </tr>`).join('');
  return `<div class="card card-narrow" style="max-width:560px;">
    ${configSectionHead('🏢', 'Agregar / actualizar edificio', 'Si el edificio ya existe, se actualiza su stock total. La lista sale de los Clientes cargados con rol Edificio o Administración.')}
    <div class="field"><label>Edificio</label><select id="tags-nuevo-edificio">${opcionesEdificiosTagsHtml('')}</select></div>
    <div class="field-row">
      <div class="field"><label>Peatonales (total)</label><input type="number" id="tags-nuevo-peatonal" min="0" value="0"></div>
      <div class="field"><label>Vehiculares (total)</label><input type="number" id="tags-nuevo-vehicular" min="0" value="0"></div>
    </div>
    <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
      <button type="button" class="btn btn-primary btn-block" onclick="guardarEdificioTags()">Guardar edificio</button>
    </div>
  </div>
  <div class="card" style="margin-top:16px;"><div class="table-scroll"><table class="reportes-table">
    <thead><tr><th>Edificio</th><th>Peatonales (disp./total)</th><th>Vehiculares (disp./total)</th><th>Acción</th></tr></thead>
    <tbody>${filas}</tbody></table></div></div>`;
}
async function guardarEdificioTags() {
  const edificio = document.getElementById('tags-nuevo-edificio').value.trim();
  const cantidadPeatonal = document.getElementById('tags-nuevo-peatonal').value;
  const cantidadVehicular = document.getElementById('tags-nuevo-vehicular').value;
  if (!edificio) { showToast('Falta el nombre del edificio.'); return; }
  try {
    await api('POST', '/api/tags/edificios', { edificio, cantidadPeatonal, cantidadVehicular });
    showToast('Edificio guardado.');
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}
function editarEdificioTags(id, edificio, peatonal, vehicular) {
  const p = prompt(`Cantidad total de tags peatonales en ${edificio}:`, peatonal);
  if (p === null) return;
  const v = prompt(`Cantidad total de tags vehiculares en ${edificio}:`, vehicular);
  if (v === null) return;
  api('PUT', `/api/tags/edificios/${id}`, { cantidadPeatonal: Number(p) || 0, cantidadVehicular: Number(v) || 0 }).then(() => {
    showToast('Edificio actualizado.');
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  }).catch(e => showToast(e.message));
}
async function eliminarEdificioTags(id) {
  if (!confirm('¿Eliminar este edificio del control de stock?')) return;
  try {
    await api('DELETE', `/api/tags/edificios/${id}`);
    renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } });
  } catch (e) { showToast(e.message); }
}

/* ---------------- Estadísticas / reportes de productividad (solo Superadmin) ---------------- */

function calcularRangoPreset(preset) {
  const hoy = new Date();
  const y = hoy.getFullYear(), m = hoy.getMonth();
  const fmt = d => d.toISOString().slice(0, 10);
  if (preset === 'mes-pasado') return { desde: fmt(new Date(y, m - 1, 1)), hasta: fmt(new Date(y, m, 0)) };
  if (preset === 'ultimos-3-meses') return { desde: fmt(new Date(y, m - 2, 1)), hasta: fmt(hoy) };
  if (preset === 'ultimos-6-meses') return { desde: fmt(new Date(y, m - 5, 1)), hasta: fmt(hoy) };
  return { desde: fmt(new Date(y, m, 1)), hasta: fmt(hoy) }; // este-mes
}
async function cargarReportes() {
  state.reportesCargando = true; render();
  let desde, hasta;
  if (state.reportesRango === 'personalizado') {
    desde = state.reportesDesde; hasta = state.reportesHasta;
    if (!desde || !hasta) { showToast('Elegí las dos fechas del período.'); state.reportesCargando = false; render(); return; }
  } else {
    const r = calcularRangoPreset(state.reportesRango);
    desde = r.desde; hasta = r.hasta;
  }
  try {
    state.reportes = await api('GET', `/api/reportes?desde=${desde}&hasta=${hasta}`);
  } catch (e) { showToast(e.message); }
  state.reportesCargando = false;
  render();
}
function setReportesRango(v) { state.reportesRango = v; if (v !== 'personalizado') cargarReportes(); else render(); }
function setReportesFechaPersonalizada(campo, v) { state[campo] = v; }
function setReportesUsuario(v) { state.reportesUsuario = v; render(); }
function fmtHoras(h) {
  if (h === null || h === undefined) return '—';
  if (h < 1) return Math.round(h * 60) + ' min';
  if (h < 48) return h.toFixed(1) + ' h';
  return (h / 24).toFixed(1) + ' d';
}
function fmtDateShort(iso) { return new Date(iso).toLocaleDateString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric' }); }
// Saludo del dashboard: cambia según la hora del día, y la fecha larga en español para que la
// bandeja no arranque directo con la lista fría de tickets.
function saludoDelDia() {
  const h = new Date().getHours();
  return h < 12 ? 'Buen día' : h < 20 ? 'Buenas tardes' : 'Buenas noches';
}
function fechaLargaHoy() {
  const s = new Date().toLocaleDateString('es-UY', { weekday: 'long', day: 'numeric', month: 'long' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function pctReporte(a, b) { return b ? Math.round((a / b) * 100) : 0; }
// Ícono + color de acento según el texto del label — puramente cosmético, no cambia los datos.
function kpiIconYColor(label) {
  const l = label.toLowerCase();
  if (l.includes('recibidos')) return ['📥', '#1E56C7'];
  if (l.includes('resueltos/cerrados') || l === 'resueltos/cerrados') return ['✅', '#1F8A5F'];
  if (l.includes('% resueltos')) return ['📈', '#B3811C'];
  if (l.includes('sin asignar')) return ['⚠️', '#C43D3D'];
  if (l.includes('abiertos')) return ['🗂️', '#3D7EF0'];
  if (l.includes('1ra respuesta')) return ['⏱️', '#8B5CF6'];
  if (l.includes('resolución')) return ['⏳', '#0D9488'];
  if (l.includes('atendidos')) return ['🎯', '#1E56C7'];
  if (l.includes('mensajes')) return ['💬', '#0D9488'];
  return ['📊', '#1E56C7'];
}
function kpiCard(label, value) {
  const [icon, color] = kpiIconYColor(label);
  return `<div class="kpi-tile">
    <div class="ico-badge" style="background:${color};">${icon}</div>
    <div class="v">${value}</div><div class="l">${escapeHtml(label)}</div>
  </div>`;
}
function barChartSvg(datos) {
  if (!datos.length || datos.every(d => d.value === 0)) return '<div class="hint-text">Sin tickets resueltos en este período.</div>';
  const max = Math.max(1, ...datos.map(d => d.value));
  const barH = 28, gap = 14, leftW = 150, chartW = 380;
  const height = datos.length * (barH + gap) + gap;
  const bars = datos.map((d, i) => {
    const y = gap + i * (barH + gap);
    const w = Math.max(2, Math.round((d.value / max) * chartW));
    const label = d.label.length > 22 ? d.label.slice(0, 21) + '…' : d.label;
    return `<text x="0" y="${y + barH / 2 + 4}" font-size="12.5" fill="var(--ink)">${escapeHtml(label)}</text>
      <rect x="${leftW}" y="${y}" width="${chartW}" height="${barH}" rx="7" fill="var(--paper)"></rect>
      <rect class="chart-bar-3d" x="${leftW}" y="${y}" width="${w}" height="${barH}" rx="7" fill="url(#barGrad3d)" filter="url(#barShadow3d)" style="transform-origin:${leftW}px ${y}px;animation-delay:${i * 70}ms;"></rect>
      <rect x="${leftW}" y="${y}" width="${w}" height="${Math.round(barH * .4)}" rx="6" fill="rgba(255,255,255,.28)"></rect>
      <text x="${leftW + w + 8}" y="${y + barH / 2 + 4}" font-size="12.5" font-weight="600" fill="var(--ink)">${d.value}</text>`;
  }).join('');
  return `<style>
    .chart-bar-3d{animation:chartBarGrow .6s cubic-bezier(.2,.9,.25,1) both;}
    @keyframes chartBarGrow{from{transform:scaleX(0);}to{transform:scaleX(1);}}
    @media (prefers-reduced-motion: reduce){.chart-bar-3d{animation:none;}}
  </style>
  <svg viewBox="0 0 ${leftW + chartW + 50} ${height}" style="width:100%;height:auto;max-width:620px;display:block;">
    <defs>
      <linearGradient id="barGrad3d" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#4C8CF5"/><stop offset="55%" stop-color="#1E56C7"/><stop offset="100%" stop-color="#163F94"/>
      </linearGradient>
      <filter id="barShadow3d" x="-20%" y="-40%" width="140%" height="220%">
        <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#1E56C7" flood-opacity="0.35"/>
      </filter>
    </defs>
    ${bars}
  </svg>`;
}
function lineChartSvg(serie) {
  if (!serie.length) return '<div class="hint-text">Sin datos suficientes.</div>';
  const w = 640, h = 220, padL = 30, padB = 26, padT = 14, padR = 10;
  const max = Math.max(1, ...serie.map(s => Math.max(s.recibidos, s.resueltos)));
  const stepX = serie.length > 1 ? (w - padL - padR) / (serie.length - 1) : 0;
  const x = i => padL + i * stepX;
  const y = v => padT + (h - padT - padB) * (1 - v / max);
  const pathFor = key => serie.map((s, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(s[key]).toFixed(1)}`).join(' ');
  const gridLines = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const yy = padT + (h - padT - padB) * (1 - f);
    return `<line x1="${padL}" y1="${yy}" x2="${w - padR}" y2="${yy}" stroke="#e4e8ef" stroke-width="1"></line>`;
  }).join('');
  const labels = serie.map((s, i) => `<text x="${x(i)}" y="${h - 6}" font-size="11" text-anchor="middle" fill="#6b7280">${escapeHtml(s.mes.slice(5))}/${escapeHtml(s.mes.slice(2, 4))}</text>`).join('');
  const areaFor = key => `${pathFor(key)} L ${x(serie.length - 1).toFixed(1)} ${(h - padB).toFixed(1)} L ${x(0).toFixed(1)} ${(h - padB).toFixed(1)} Z`;
  const dotsFor = (key, color) => serie.map((s, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(s[key]).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5" filter="url(#lineDotShadow)"></circle>`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;max-width:680px;display:block;">
      <defs>
        <linearGradient id="areaGradRecibidos" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#8aa4c8" stop-opacity="0.35"/><stop offset="100%" stop-color="#8aa4c8" stop-opacity="0"/></linearGradient>
        <linearGradient id="areaGradResueltos" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1E56C7" stop-opacity="0.4"/><stop offset="100%" stop-color="#1E56C7" stop-opacity="0"/></linearGradient>
        <filter id="lineDotShadow" x="-60%" y="-60%" width="220%" height="220%"><feDropShadow dx="0" dy="1.5" stdDeviation="1.5" flood-color="#0F2A4D" flood-opacity="0.3"/></filter>
      </defs>
      ${gridLines}
      <path d="${areaFor('recibidos')}" fill="url(#areaGradRecibidos)" stroke="none"></path>
      <path d="${areaFor('resueltos')}" fill="url(#areaGradResueltos)" stroke="none"></path>
      <path d="${pathFor('recibidos')}" fill="none" stroke="#8aa4c8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"></path>
      <path d="${pathFor('resueltos')}" fill="none" stroke="#1E56C7" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"></path>
      ${dotsFor('recibidos', '#8aa4c8')}
      ${dotsFor('resueltos', '#1E56C7')}
      ${labels}
    </svg>
    <div style="display:flex;gap:16px;margin-top:8px;font-size:12.5px;">
      <span><span style="display:inline-block;width:10px;height:10px;background:#8aa4c8;border-radius:2px;margin-right:6px;"></span>Recibidos</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#1E56C7;border-radius:2px;margin-right:6px;"></span>Resueltos</span>
    </div>`;
}
function csvEscape(v) {
  const s = String(v ?? '');
  return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// Arma un .csv (se abre directo en Excel) con todos los números del reporte que está en pantalla
// en ese momento (mismo período y filtro de agente que tengas elegidos).
function descargarReporteExcel() {
  if (!state.reportes) return;
  const r = state.reportes;
  const filas = [];
  filas.push(['Reporte de Estadísticas']);
  filas.push(['Período', `${fmtDateShort(r.rango.desde)} - ${fmtDateShort(r.rango.hasta)}`]);
  filas.push(['Emitido', fmtDateShort(new Date().toISOString())]);
  filas.push([]);
  filas.push(['Resumen general']);
  filas.push(['Tickets recibidos', r.general.recibidos]);
  filas.push(['Resueltos/Cerrados', r.general.resueltos]);
  filas.push(['% resueltos', pctReporte(r.general.resueltos, r.general.recibidos) + '%']);
  filas.push(['Sin asignar (hoy)', r.general.sinAsignar]);
  filas.push(['Abiertos actuales', r.general.abiertosActuales]);
  filas.push(['Prom. 1ra respuesta', fmtHoras(r.general.promedioPrimeraRespuestaHoras)]);
  filas.push(['Prom. resolución', fmtHoras(r.general.promedioResolucionHoras)]);
  filas.push([]);
  filas.push(['Tickets resueltos por técnico']);
  filas.push(['Agente', 'Tickets resueltos']);
  [...r.porUsuario].sort((a, b) => b.ticketsResueltos - a.ticketsResueltos).forEach(u => filas.push([`${u.nombre} ${u.apellido}`, u.ticketsResueltos]));
  filas.push([]);
  filas.push(['Tickets recibidos por categoría']);
  filas.push(['Categoría', 'Cantidad']);
  (r.porCategoria || []).forEach(c => filas.push([c.categoria, c.cantidad]));
  filas.push([]);
  filas.push(['Tickets recibidos por edificio']);
  filas.push(['Edificio', 'Cantidad']);
  (r.porEdificio || []).forEach(e => filas.push([e.edificio, e.cantidad]));
  filas.push([]);
  filas.push(['Evolución mensual']);
  filas.push(['Mes', 'Recibidos', 'Resueltos']);
  (r.evolucion || []).forEach(m => filas.push([m.mes, m.recibidos, m.resueltos]));
  const csv = '﻿' + filas.map(fila => fila.map(csvEscape).join(';')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `estadisticas-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  showToast('Excel descargado.');
}
// Tarjeta de resultados de la encuesta de satisfacción, dentro de Estadísticas. "s" es r.satisfaccion:
// { enviadas, conformes, noConformes, sinResponder, ticketsNoConformes: [{id, numero, asunto, remitente_nombre}] }
function renderCardSatisfaccion(s, rangoTexto) {
  if (!s || !s.enviadas) {
    return `<div class="card" style="margin-bottom:18px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Encuesta de satisfacción — ${rangoTexto}</div>
      <div class="hint-text">No se mandó ninguna encuesta de satisfacción en este período.</div>
    </div>`;
  }
  const pctConformes = pctReporte(s.conformes, s.enviadas);
  const noConformesLista = (s.ticketsNoConformes || []).length
    ? `<div style="margin-top:14px;">
        <div style="font-weight:600;font-size:12.5px;margin-bottom:8px;color:var(--danger, #c62828);">Tickets con "No conforme" para revisar</div>
        ${s.ticketsNoConformes.map(t => `<div style="font-size:13px;padding:7px 0;border-bottom:1px dashed var(--line-strong);">
          <strong>#${escapeHtml(String(t.numero))}</strong> — ${escapeHtml(t.asunto || '')}${t.remitente_nombre ? ` <span class="hint-text">(${escapeHtml(t.remitente_nombre)})</span>` : ''}
        </div>`).join('')}
      </div>`
    : '';
  return `<div class="card" style="margin-bottom:18px;">
    <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Encuesta de satisfacción — ${rangoTexto}</div>
    <div class="kpi-panel"><div class="kpi-grid">
      ${kpiCard('Encuestas mandadas', s.enviadas)}
      ${kpiCard('Conformes', s.conformes)}
      ${kpiCard('No conformes', s.noConformes)}
      ${kpiCard('Sin responder', s.sinResponder)}
      ${kpiCard('% conformes', pctConformes + '%')}
    </div></div>
    ${noConformesLista}
  </div>`;
}
function renderEstadisticas() {
  const rangoOpts = [
    ['este-mes', 'Este mes'], ['mes-pasado', 'Mes pasado'], ['ultimos-3-meses', 'Últimos 3 meses'],
    ['ultimos-6-meses', 'Últimos 6 meses'], ['personalizado', 'Personalizado']
  ].map(([v, l]) => `<option value="${v}" ${state.reportesRango === v ? 'selected' : ''}>${l}</option>`).join('');
  const usuarioOpts = `<option value="todos" ${state.reportesUsuario === 'todos' ? 'selected' : ''}>Todo el equipo</option>` +
    (state.reportes ? state.reportes.porUsuario.map(u => `<option value="${u.id}" ${state.reportesUsuario === u.id ? 'selected' : ''}>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}${u.id === currentUser().id ? ' (Yo)' : ''}</option>`).join('') : '');
  const filtros = `<div class="filters no-print">
      <select onchange="setReportesRango(this.value)">${rangoOpts}</select>
      ${state.reportesRango === 'personalizado' ? `
        <label class="fecha-picker"><span class="mes-icon">📅</span><input type="date" class="input-fecha" value="${escapeHtml(state.reportesDesde)}" onchange="setReportesFechaPersonalizada('reportesDesde', this.value)"></label>
        <label class="fecha-picker"><span class="mes-icon">📅</span><input type="date" class="input-fecha" value="${escapeHtml(state.reportesHasta)}" onchange="setReportesFechaPersonalizada('reportesHasta', this.value)"></label>
        <button class="btn btn-ghost" onclick="cargarReportes()">Aplicar</button>` : ''}
      <select onchange="setReportesUsuario(this.value)">${usuarioOpts}</select>
      <button class="btn btn-ghost" onclick="descargarReporteExcel()">📊 Exportar Excel</button>
      <button class="btn btn-primary btn-ubic" onclick="window.print()">${ICONO_PDF} Exportar PDF</button>
    </div>`;
  const estilos = `<style>
      @media print {
        .sidebar, .topbar, .bottomnav, .no-print { display:none !important; }
        .main { margin:0 !important; }
        .report-print-head { display:block !important; }
        .card { box-shadow:none !important; border:1px solid #ddd !important; break-inside:avoid; }
      }
      .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:14px; }
      /* Panel de vidrio esmerilado sobre fondo azul marino (opción elegida) — reemplaza la tarjeta
         blanca simple que envolvía estos números. */
      .kpi-panel { background:linear-gradient(135deg,#0A1830 0%,#16345F 55%,#0F2A4D 100%); border-radius:14px; padding:20px; }
      .kpi-tile { position:relative; overflow:hidden; background:rgba(255,255,255,.08); backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px); border:1px solid rgba(255,255,255,.16); border-radius:16px; padding:16px 18px;
        box-shadow:0 14px 28px -14px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.12);
        transition:transform .18s ease, box-shadow .18s ease; }
      .kpi-tile:hover { transform:translateY(-3px); box-shadow:0 20px 36px -14px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.16); }
      .kpi-tile::before { content:''; position:absolute; top:-24px; right:-24px; width:88px; height:88px; border-radius:50%; background:#fff; opacity:.05; }
      .kpi-tile .ico-badge { position:relative; z-index:1; width:36px; height:36px; border-radius:11px; display:flex; align-items:center; justify-content:center; font-size:15px; margin-bottom:12px; color:#fff !important; box-shadow:0 6px 14px -4px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.35); }
      .kpi-tile .v { position:relative; z-index:1; font-family:var(--font-display); font-weight:700; font-size:25px; color:#fff; }
      .kpi-tile .l { position:relative; z-index:1; font-size:12px; color:#AEC0DE; margin-top:2px; }
      @media print { .kpi-panel{ background:#fff !important; } .kpi-tile{ box-shadow:none !important; background:#fff !important; border:1px solid #ddd !important; } .kpi-tile .v,.kpi-tile .l{ color:var(--ink) !important; } .kpi-tile::before{ display:none; } }
      .reportes-table { width:100%; border-collapse:collapse; font-size:13px; }
      .reportes-table th, .reportes-table td { padding:9px 10px; border-bottom:1px solid var(--line-strong); }
      .reportes-table th { text-align:left; font-size:11.5px; text-transform:uppercase; letter-spacing:.03em; color:var(--ink-soft); }
      .report-print-head { display:none; margin-bottom:18px; }
    </style>`;
  if (state.reportesCargando || !state.reportes) {
    return `${estilos}<div class="page-head"><div><h1>Estadísticas</h1><div class="sub">Rendimiento del equipo</div></div></div>${filtros}<div class="empty-state cargando">Cargando reporte…</div>`;
  }
  const r = state.reportes;
  const rangoTexto = `${fmtDateShort(r.rango.desde)} — ${fmtDateShort(r.rango.hasta)}`;
  if (state.reportesUsuario !== 'todos') {
    const u = r.porUsuario.find(x => x.id === state.reportesUsuario);
    if (!u) { state.reportesUsuario = 'todos'; return renderEstadisticas(); }
    return `${estilos}
      <div class="page-head"><div><h1>Estadísticas</h1><div class="sub">Reporte individual — ${rangoTexto}</div></div></div>
      ${filtros}
      <div class="report-print-head"><h2 style="font-family:var(--font-display);">Reporte de productividad — ${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</h2>
        <div class="hint-text">Período: ${rangoTexto} · Emitido: ${fmtDateShort(new Date().toISOString())}</div></div>
      <div class="card" style="margin-bottom:18px;">
        <div style="font-family:var(--font-display);font-weight:700;font-size:20px;">${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}</div>
        <div class="hint-text" style="margin-bottom:16px;">${escapeHtml(u.cargo || '')}</div>
        <div class="kpi-panel"><div class="kpi-grid">
          ${kpiCard('Tickets atendidos', u.ticketsAsignados)}
          ${kpiCard('Resueltos/Cerrados', u.ticketsResueltos)}
          ${kpiCard('% resueltos', pctReporte(u.ticketsResueltos, u.ticketsAsignados) + '%')}
          ${kpiCard('Mensajes enviados', u.mensajesEnviados)}
          ${kpiCard('Prom. 1ra respuesta', fmtHoras(u.promedioPrimeraRespuestaHoras))}
          ${kpiCard('Prom. resolución', fmtHoras(u.promedioResolucionHoras))}
        </div></div>
      </div>
      <div class="card">
        <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Evolución del equipo — últimos 6 meses</div>
        ${lineChartSvg(r.evolucion)}
      </div>`;
  }
  const ordenado = [...r.porUsuario].sort((a, b) => b.ticketsResueltos - a.ticketsResueltos);
  const ranking = ordenado.map(u => ({ label: `${u.nombre} ${u.apellido}`, value: u.ticketsResueltos }));
  const filas = ordenado.map(u => `<tr>
      <td>${escapeHtml(u.nombre)} ${escapeHtml(u.apellido)}${u.id === currentUser().id ? ' <span class="hint-text">(Yo)</span>' : ''}</td>
      <td style="text-align:center;">${u.ticketsAsignados}</td>
      <td style="text-align:center;">${u.ticketsResueltos}</td>
      <td style="text-align:center;">${pctReporte(u.ticketsResueltos, u.ticketsAsignados)}%</td>
      <td style="text-align:center;">${u.mensajesEnviados}</td>
      <td style="text-align:center;">${fmtHoras(u.promedioPrimeraRespuestaHoras)}</td>
      <td style="text-align:center;">${fmtHoras(u.promedioResolucionHoras)}</td>
    </tr>`).join('');
  return `${estilos}
    <div class="page-head"><div><h1>Estadísticas</h1><div class="sub">Rendimiento del equipo — ${rangoTexto}</div></div></div>
    ${filtros}
    <div class="report-print-head"><h2 style="font-family:var(--font-display);">Reporte de productividad del equipo</h2>
      <div class="hint-text">Período: ${rangoTexto} · Emitido: ${fmtDateShort(new Date().toISOString())}</div></div>
    <div class="kpi-panel" style="margin-bottom:18px;">
      <div class="kpi-grid">
        ${kpiCard('Tickets recibidos', r.general.recibidos)}
        ${kpiCard('Resueltos/Cerrados', r.general.resueltos)}
        ${kpiCard('% resueltos', pctReporte(r.general.resueltos, r.general.recibidos) + '%')}
        ${kpiCard('Sin asignar (hoy)', r.general.sinAsignar)}
        ${kpiCard('Abiertos actuales', r.general.abiertosActuales)}
        ${kpiCard('Prom. 1ra respuesta', fmtHoras(r.general.promedioPrimeraRespuestaHoras))}
        ${kpiCard('Prom. resolución', fmtHoras(r.general.promedioResolucionHoras))}
      </div>
    </div>
    <div class="card" style="margin-bottom:18px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Tickets resueltos por técnico</div>
      ${barChartSvg(ranking)}
    </div>
    <div class="card" style="margin-bottom:18px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Tickets recibidos por categoría — ${rangoTexto}</div>
      ${(r.porCategoria || []).length ? barChartSvg((r.porCategoria || []).map(c => ({ label: c.categoria, value: c.cantidad }))) : `<div class="hint-text">No hay tickets en este período.</div>`}
    </div>
    <div class="card" style="margin-bottom:18px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Tickets recibidos por edificio — ${rangoTexto}</div>
      ${(r.porEdificio || []).length ? barChartSvg((r.porEdificio || []).map(e => ({ label: e.edificio, value: e.cantidad }))) : `<div class="hint-text">No hay datos de edificio en este período.</div>`}
    </div>
    <div class="card" style="margin-bottom:18px;">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Evolución mensual — recibidos vs. resueltos</div>
      ${lineChartSvg(r.evolucion)}
    </div>
    ${renderCardSatisfaccion(r.satisfaccion, rangoTexto)}
    <div class="card">
      <div style="font-weight:600;font-size:13.5px;margin-bottom:12px;">Detalle por usuario</div>
      <div style="overflow-x:auto;">
      <table class="reportes-table">
        <thead><tr><th>Usuario</th><th style="text-align:center;">Atendidos</th><th style="text-align:center;">Resueltos</th><th style="text-align:center;">% resueltos</th><th style="text-align:center;">Mensajes</th><th style="text-align:center;">1ra respuesta</th><th style="text-align:center;">Resolución</th></tr></thead>
        <tbody>${filas}</tbody>
      </table>
      </div>
    </div>`;
}

function renderConfiguracion() {
  const c = cache.configuracion;
  const tab = state.configTab || 'correo';
  return `${configStyleTag()}<div class="page-head"><div><h1>Configuración</h1><div class="sub">Ajustes generales del sistema, agrupados por tema</div></div></div>
    ${renderConfigTabs()}
    <div style="height:16px;"></div>
    <form onsubmit="return submitConfiguracion(event)">

      <div class="card card-narrow" style="max-width:560px;${tab === 'correo' ? '' : 'display:none;'}">
        ${configSectionHead('📧', 'Casilla de correo de soporte', 'Conectá tu casilla real para que reciba correos y cree tickets solos, y para que las respuestas le lleguen de verdad al cliente.')}
        <div class="field"><label>Correo electrónico de la casilla</label><input name="casillaEmail" type="email" value="${escapeHtml(c.casillaEmail || '')}" placeholder="tickets@borcam.com.uy" required></div>
        <div class="field"><label>Nombre para mostrar</label><input name="casillaNombre" value="${escapeHtml(c.casillaNombre || '')}" placeholder="Ej: Mesa de Soporte"></div>

        <label class="switch-row" style="margin:6px 0 16px;padding-top:12px;border-top:1px dashed var(--line-strong);">
          <input type="checkbox" name="correoActivo" ${c.correoActivo ? 'checked' : ''}> Activar recepción y envío real (si está apagado, todo sigue funcionando como demo)
        </label>

        <div style="font-weight:600;font-size:13.5px;margin-bottom:8px;">Recibir correo (IMAP)</div>
        <div class="field-row">
          <div class="field"><label>Servidor IMAP</label><input name="imapHost" value="${escapeHtml(c.imapHost || '')}" placeholder="mail.borcam.com.uy"></div>
          <div class="field"><label>Puerto</label><input name="imapPort" type="number" value="${c.imapPort || 993}"></div>
        </div>
        <div class="field"><label>Usuario (normalmente el correo completo)</label><input name="imapUsuario" value="${escapeHtml(c.imapUsuario || '')}" placeholder="tickets@borcam.com.uy"></div>
        <div class="field"><label>Contraseña</label><input name="imapPassword" type="password" placeholder="${c.tieneImapPassword ? 'Dejar en blanco para no cambiarla' : 'Contraseña del correo'}"></div>

        <div style="font-weight:600;font-size:13.5px;margin:12px 0 8px;padding-top:12px;border-top:1px dashed var(--line-strong);">Enviar correo (SMTP)</div>
        <div class="field-row">
          <div class="field"><label>Servidor SMTP</label><input name="smtpHost" value="${escapeHtml(c.smtpHost || '')}" placeholder="mail.borcam.com.uy"></div>
          <div class="field"><label>Puerto</label><input name="smtpPort" type="number" value="${c.smtpPort || 465}"></div>
        </div>
        <div class="field"><label>Usuario</label><input name="smtpUsuario" value="${escapeHtml(c.smtpUsuario || '')}" placeholder="tickets@borcam.com.uy"></div>
        <div class="field"><label>Contraseña</label><input name="smtpPassword" type="password" placeholder="${c.tieneSmtpPassword ? 'Dejar en blanco para no cambiarla' : 'Contraseña del correo'}"></div>

        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
          <button type="button" class="btn btn-ghost btn-block" onclick="probarConexionCorreo()">Probar conexión de correo</button>
          <div id="resultado-prueba" style="margin-top:8px;"></div>
        </div>
      </div>

      <div class="card card-narrow" style="max-width:560px;${tab === 'correo' ? '' : 'display:none;'}">
        ${configSectionHead('🔧', 'Casilla para órdenes de mantenimiento', 'Casilla aparte, solo para mandar las órdenes de mantenimiento por correo — nunca la de tickets. Así, si el cliente contesta ese mail, no se genera un ticket sin querer (esta casilla no se revisa nunca).')}
        <label class="switch-row" style="margin-bottom:16px;">
          <input type="checkbox" name="correoMantenimientoActivo" ${c.correoMantenimientoActivo ? 'checked' : ''}> Activar el envío de órdenes de mantenimiento
        </label>
        <div class="field"><label>Correo de esta casilla</label><input name="smtpUsuarioMant" type="email" value="${escapeHtml(c.smtpUsuarioMant || '')}" placeholder="mantenimiento@borcam.com.uy"></div>
        <div class="field"><label>Nombre para mostrar</label><input name="casillaNombreMant" value="${escapeHtml(c.casillaNombreMant || '')}" placeholder="Ej: Borcam Mantenimiento"></div>
        <div class="field-row">
          <div class="field"><label>Servidor SMTP</label><input name="smtpHostMant" value="${escapeHtml(c.smtpHostMant || '')}" placeholder="mail.borcam.com.uy"></div>
          <div class="field"><label>Puerto</label><input name="smtpPortMant" type="number" value="${c.smtpPortMant || 465}"></div>
        </div>
        <div class="field"><label>Contraseña</label><input name="smtpPasswordMant" type="password" placeholder="${c.tieneSmtpPasswordMant ? 'Dejar en blanco para no cambiarla' : 'Contraseña del correo'}"></div>
        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
          <button type="button" class="btn btn-ghost btn-block" onclick="probarConexionCorreoMantenimiento()">Probar conexión de esta casilla</button>
          <div id="resultado-prueba-mant" style="margin-top:8px;"></div>
        </div>
      </div>

      <div class="card card-narrow" style="max-width:560px;${tab === 'telegram' ? '' : 'display:none;'}">
        ${configSectionHead('✈️', 'Notificaciones en Telegram', `Cada vez que llega un ticket nuevo (no en respuestas posteriores), se manda un aviso a un grupo de Telegram con un resumen y un enlace para abrirlo. Los tickets que contengan la palabra "reserva" no se avisan por acá.${c.telegramConfiguradoServidor ? '' : '<br><strong style="color:var(--stamp-red);">Falta configurar el bot en el servidor (variable TELEGRAM_BOT_TOKEN).</strong>'}`)}
        <label class="switch-row">
          <input type="checkbox" name="telegramActivo" ${c.telegramActivo ? 'checked' : ''}> Activar notificaciones en Telegram
        </label>
        <div class="field"><label>Chat ID del grupo</label><input name="telegramChatId" value="${escapeHtml(c.telegramChatId || '')}" placeholder="-1001234567890"></div>

        <div style="font-weight:600;font-size:13.5px;margin:12px 0 8px;padding-top:12px;border-top:1px dashed var(--line-strong);">Recordatorio diario de tickets sin asignar</div>
        <div class="hint-text" style="margin-bottom:10px;">Todos los días, después de esta hora, se manda al grupo un mensaje aparte por cada ticket sin asignar (excepto los de reserva), para que cualquiera lo pueda tomar. Como mucho se manda una vez por día.</div>
        <label class="switch-row">
          <input type="checkbox" name="recordatorioSinAsignarActivo" ${c.recordatorioSinAsignarActivo !== false ? 'checked' : ''}> Activar recordatorio diario
        </label>
        <div class="field"><label>Mandarlo después de las</label><input type="time" name="recordatorioSinAsignarHora" value="${c.recordatorioSinAsignarHora || '18:00'}" style="max-width:140px;"></div>

        <div style="font-weight:600;font-size:13.5px;margin:12px 0 8px;padding-top:12px;border-top:1px dashed var(--line-strong);">Seguimiento de tickets asignados</div>
        <div class="hint-text" style="margin-bottom:10px;">Si un ticket asignado a alguien lleva varios días sin actividad, se le avisa por Telegram al técnico (necesita vincular su Telegram desde "Mi perfil"). Si sigue sin resolverse, se puede escalar al grupo general.</div>
        <label class="switch-row">
          <input type="checkbox" name="seguimientoActivo" ${c.seguimientoActivo !== false ? 'checked' : ''}> Activar seguimiento de tickets asignados
        </label>
        <div class="field-row">
          <div class="field"><label>Días sin actividad para el 1er recordatorio</label><input type="number" name="seguimientoDiasRecordatorio" min="1" value="${c.seguimientoDiasRecordatorio || 2}"></div>
          <div class="field"><label>Repetir cada (días)</label><input type="number" name="seguimientoRepetirDias" min="1" value="${c.seguimientoRepetirDias || 2}"></div>
        </div>
        <div class="field"><label>Escalar al grupo de Telegram a los (días) — 0 para desactivar</label><input type="number" name="seguimientoDiasEscalar" min="0" value="${c.seguimientoDiasEscalar || 0}"></div>

        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
          <button type="button" class="btn btn-ghost btn-block" onclick="probarTelegram()">Enviar mensaje de prueba a Telegram</button>
          <div id="resultado-telegram" style="margin-top:8px;"></div>
        </div>
        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
          <button type="button" class="btn btn-ghost btn-block" onclick="probarSeguimiento()">Ejecutar revisión de seguimiento ahora (prueba)</button>
          <div class="hint-text" style="margin-top:6px;">Fuerza la revisión al instante, sin esperar los 30 minutos habituales. Útil solo para probar.</div>
          <div id="resultado-seguimiento" style="margin-top:8px;"></div>
        </div>
      </div>

      <div style="${tab === 'notificaciones' ? '' : 'display:none;'}">${renderTarjetaVacaciones(c)}</div>

      <div class="card card-narrow" style="max-width:560px;${tab === 'notificaciones' ? '' : 'display:none;'}">
        ${configSectionHead('🔔', 'Aviso automático de fin de semana', 'Los sábados y domingos, cuando llega un mensaje nuevo, el sistema responde solo con este texto (una vez por día por ticket).')}
        <label class="switch-row">
          <input type="checkbox" name="avisoFindeActivo" ${c.avisoFindeActivo !== false ? 'checked' : ''}> Activar aviso de fin de semana
        </label>
        <div class="field"><label>Mensaje del aviso</label><textarea name="avisoFindeMensaje">${escapeHtml(c.avisoFindeMensaje || '')}</textarea></div>

        <div style="font-weight:600;font-size:13.5px;margin:12px 0 8px;padding-top:12px;border-top:1px dashed var(--line-strong);">Aviso automático fuera de horario (días hábiles)</div>
        <div class="hint-text" style="margin-bottom:10px;">De lunes a viernes, fuera del horario que definas acá, el sistema responde solo con este texto (una vez por día por ticket). Los fines de semana los cubre el aviso de arriba, no este.</div>
        <label class="switch-row">
          <input type="checkbox" name="avisoFueraHorarioActivo" ${c.avisoFueraHorarioActivo !== false ? 'checked' : ''}> Activar aviso fuera de horario
        </label>
        <div class="field-row">
          <div class="field"><label>Horario de atención desde</label><input type="time" name="avisoFueraHorarioInicio" value="${c.avisoFueraHorarioInicio || '09:00'}"></div>
          <div class="field"><label>Hasta</label><input type="time" name="avisoFueraHorarioFin" value="${c.avisoFueraHorarioFin || '18:00'}"></div>
        </div>
        <div class="field"><label>Mensaje del aviso</label><textarea name="avisoFueraHorarioMensaje">${escapeHtml(c.avisoFueraHorarioMensaje || '')}</textarea></div>
      </div>

      <div class="card card-narrow" style="max-width:560px;${tab === 'respaldo' ? '' : 'display:none;'}">
        ${configSectionHead('💾', 'Respaldo automático del sistema', 'Manda por correo, cada tantos días, una copia completa de los datos (tickets, conversaciones, clientes, configuración) y un archivo comprimido con los adjuntos guardados (fotos, PDFs, videos). Si los adjuntos pesan demasiado para enviarlos por correo, se avisa en el mismo correo y se pueden descargar a mano abajo.')}
        <label class="switch-row">
          <input type="checkbox" name="respaldoActivo" ${c.respaldoActivo ? 'checked' : ''}> Enviarme un respaldo automático por correo
        </label>
        <div class="field-row">
          <div class="field"><label>Correo de destino</label><input name="respaldoCorreoDestino" type="email" value="${escapeHtml(c.respaldoCorreoDestino || '')}" placeholder="tu-correo-personal@gmail.com"></div>
          <div class="field"><label>Cada cuántos días</label><input type="number" name="respaldoFrecuenciaDias" min="1" value="${c.respaldoFrecuenciaDias || 7}"></div>
        </div>
        ${c.respaldoUltimo ? `<div class="hint-text" style="margin-top:-6px;">Último respaldo enviado: ${new Date(c.respaldoUltimo).toLocaleString('es-UY', { dateStyle: 'medium', timeStyle: 'short' })}</div>` : ''}

        ${currentUser().es_superadmin ? `
        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);display:flex;flex-direction:column;gap:8px;">
          <button type="button" class="btn btn-ghost btn-block" onclick="descargarRespaldoAhora()">Descargar respaldo (datos)</button>
          <button type="button" class="btn btn-ghost btn-block" onclick="descargarRespaldoArchivos()">Descargar archivos adjuntos</button>
        </div>
        <div style="margin-top:14px;padding-top:14px;border-top:1px dashed var(--line-strong);">
          <label style="font-weight:600;font-size:13px;color:var(--stamp-red);display:block;margin-bottom:6px;">Restaurar desde un archivo de respaldo</label>
          <div class="hint-text" style="margin-bottom:8px;">Borra TODOS los datos actuales y los reemplaza por los del archivo. Usar solo en una recuperación real.</div>
          <input type="file" id="input-restaurar" accept="application/json">
          <button type="button" class="btn btn-danger btn-block" style="margin-top:8px;" onclick="restaurarRespaldo()">Restaurar este archivo</button>
        </div>` : ''}
      </div>

      <div class="card card-narrow" style="max-width:560px;margin-top:0;${tab === 'subcategorias' || tab === 'api' ? 'display:none;' : ''}">
        <button type="submit" class="btn btn-primary btn-block">Guardar configuración</button>
        <div class="hint-text" style="margin-top:8px;text-align:center;">Guarda los cambios de todas las pestañas de arriba a la vez.</div>
      </div>
    </form>

    ${currentUser().es_superadmin ? `
    ${tab === 'api' && currentUser().es_superadmin ? `<div class="card card-narrow" style="max-width:560px;">${renderTarjetaApiAuto()}</div>` : ''}
    <div class="card card-narrow card-peligro" style="max-width:560px;margin-top:18px;${tab === 'peligro' ? '' : 'display:none;'}">
      ${configSectionHead('⚠️', 'Zona de peligro', 'Solo visible para Superadmin.')}
      <div class="hint-text" style="margin-bottom:12px;">Borra absolutamente todos los tickets del sistema (y sus conversaciones). No se puede deshacer.</div>
      <button type="button" class="btn btn-danger btn-block" onclick="eliminarTodosLosTickets()">Eliminar TODOS los tickets</button>
      <button type="button" class="btn btn-ghost btn-block" style="margin-top:10px;" onclick="saltarAlFinalImap()">Saltar al final de la casilla (recomendado, solo procesa lo nuevo)</button>
      <button type="button" class="btn btn-danger btn-block" style="margin-top:10px;" onclick="reiniciarImap()">Reprocesar toda la casilla de correo desde cero</button>

      <div style="font-weight:600;font-size:13.5px;margin:18px 0 8px;padding-top:14px;border-top:1px dashed var(--line-strong);">Liberar espacio de almacenamiento</div>
      <div class="hint-text" style="margin-bottom:10px;">Al borrar un ticket (arriba o desde el propio ticket), sus adjuntos ya se borran solos de Storage. Marcar un ticket como Resuelto o Cerrado NO libera espacio por sí solo — para eso hay que borrarlo.</div>
      <button type="button" class="btn btn-danger btn-block" onclick="limpiarTicketsAntiguos()">Borrar tickets Resueltos/Cerrados antiguos (elegís desde cuántos meses)</button>
      <button type="button" class="btn btn-ghost btn-block" style="margin-top:10px;" onclick="limpiarAdjuntosHuerfanos()">Limpiar adjuntos huérfanos en Storage (de tickets ya borrados antes de este cambio)</button>
    </div>` : ''}

    <div class="card card-narrow" style="max-width:560px;margin-top:18px;${tab === 'checklists' ? '' : 'display:none;'}">
      ${configSectionHead('✅', 'Checklists por categoría', 'Un paso por línea. Se muestran como checklist dentro de cada ticket de esa categoría, y quedan tildados por ticket.')}
      ${CAT.CATEGORIAS.map(cat => `
        <div class="field">
          <label>${escapeHtml(cat)}</label>
          <textarea id="checklist-cat-${slug(cat)}" style="min-height:90px;">${escapeHtml(((CAT.checklistsCategoria || {})[cat] || []).join('\n'))}</textarea>
        </div>`).join('')}
      <button type="button" class="btn btn-primary btn-block" onclick="guardarChecklistsCategoria()">Guardar checklists</button>
    </div>
    ${renderSubcategoriasCard(tab)}`;
}
async function guardarChecklistsCategoria() {
  const checklists = {};
  CAT.CATEGORIAS.forEach(cat => {
    const pasos = (document.getElementById(`checklist-cat-${slug(cat)}`).value || '').split('\n').map(s => s.trim()).filter(Boolean);
    if (pasos.length) checklists[cat] = pasos;
  });
  try {
    await api('PUT', '/api/checklists-categoria', { checklists });
    CAT.checklistsCategoria = checklists;
    showToast('Checklists guardados.');
  } catch (e) { showToast(e.message); }
}

/* ---------------- Modales ---------------- */

/* ================= Obras (instalaciones de obra) ================= */
ICONOS_LUCIDE['hard-hat'] = '<path d="M10 10V5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v5" /> <path d="M14 6a6 6 0 0 1 6 6v3" /> <path d="M4 15v-3a6 6 0 0 1 6-6" /> <rect x="2" y="15" width="20" height="4" rx="1" />';
const OB_ESTADOS = { planificada: 'Planificada', en_curso: 'En curso', pausada: 'Pausada', terminada: 'Terminada' };
state.obras = null; state.obraDet = null; state.obraId = null; state.obraForm = null; state.obraTexto = null;
state.jornadaForm = null; state.jornadaVerId = null; state.obraFotoVer = null;
function obRender() { const c = document.querySelector('.content'); const y = c ? c.scrollTop : 0, wy = window.scrollY; render(); const c2 = document.querySelector('.content'); if (c2) c2.scrollTop = y; window.scrollTo(0, wy); }
function obFecha(iso, corto) { if (!iso) return '—'; const d = new Date(iso + 'T12:00:00'); return d.toLocaleDateString('es-UY', corto ? { day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }); }
function obHoy() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function obHoras(h) { const n = Number(h) || 0; return (Math.round(n * 10) / 10).toString().replace('.', ',') + ' h'; }
function obIniciales(n) { return String(n || '?').trim().split(/\s+/).slice(0, 2).map(x => x[0]).join('').toUpperCase(); }
function obChipEstado(e) { return `<span class="ob-estado ob-e-${e}">${OB_ESTADOS[e] || e}</span>`; }
function obAvatares(personas) { return (personas || []).slice(0, 5).map((p, i) => `<span class="ob-av ${i % 3 === 1 ? 'g' : i % 3 === 2 ? 'a' : ''}" title="${escapeHtml(p.nombre)}">${escapeHtml(obIniciales(p.nombre))}</span>`).join('') + ((personas || []).length > 5 ? `<span class="ob-av">+${personas.length - 5}</span>` : ''); }
function obFotoUrl(jid, fid) { return `/api/obras/jornadas/${jid}/fotos/${fid}/ver`; }
async function cargarObras() { try { const [o, p] = await Promise.all([api('GET', '/api/obras'), api('GET', '/api/obras/pendientes').catch(() => null)]); state.obras = o; state.obrasPend = p; } catch (e) { state.obras = []; showToast(e.message); } obRender(); }
async function cargarObraDetalle(id) { try { state.obraDet = await api('GET', '/api/obras/' + id); } catch (e) { showToast(e.message); state.view = 'obras'; state.obras = null; } obRender(); }
function abrirObra(id) { state.obraTab = 'obra'; state.obraId = id; state.obraDet = null; state.view = 'obra'; render(); }
function obActualizar(d) { if (d && d.obra) { state.obraDet = d; state.obras = null; } }
function renderObrasLista() {
  if (state.obras === null) { cargarObras(); return '<div class="empty-state cargando">Cargando…</div>'; }
  const cards = state.obras.map(o => `<div class="ob-card" onclick="abrirObra('${o.id}')">
      <div class="ob-card-top"><div class="ob-card-t">${escapeHtml(o.nombre)}</div>${obChipEstado(o.estado)}</div>
      <div class="ob-card-s">${o.cliente_nombre ? escapeHtml(o.cliente_nombre) : 'Sin cliente asignado'}${o.direccion ? ' · ' + escapeHtml(o.direccion) : ''}</div>
      <div class="ob-prog"><b style="width:${o.avance}%"></b></div>
      <div class="ob-card-f"><span><b>${o.avance}%</b> de avance</span><span>${o.jornadas} jornada${o.jornadas === 1 ? '' : 's'} · ${obHoras(o.horas)}</span><span>${o.ultima_jornada ? 'Última: ' + obFecha(o.ultima_jornada, true) : 'Sin jornadas'}</span></div>
    </div>`).join('');
  return `<div class="page-head"><div><h1>Obras</h1><div class="sub">Seguimiento de cada instalación: etapas, jornadas, quiénes fueron y fotos.</div></div>
    <div class="page-head-actions"><button class="btn ${esGestorObras() ? 'btn-ghost' : 'btn-primary'}" onclick="abrirParteDia()">${iconoLucide('clipboard-check')} Parte del día</button>${esGestorObras() ? `<button class="btn btn-ghost" onclick="agAbrir()">${iconoLucide('calendar-days')} Agenda</button><button class="btn btn-primary" onclick="abrirObraForm()">${iconoLucide('plus')} Nueva obra</button>` : ''}</div></div>
    ${renderObrasPendientes()}
    ${state.obras.length ? `<div class="ob-grid">${cards}</div>` : `<div class="empty-state">${esGestorObras() ? 'Todavía no hay obras. Creá la primera con “Nueva obra”.' : 'Todavía no tenés obras asignadas.'}</div>`}`;
}
function renderObraDetalle() {
  if (!state.obraDet || String(state.obraDet.obra.id) !== String(state.obraId)) { cargarObraDetalle(state.obraId); return '<div class="empty-state cargando">Cargando…</div>'; }
  const { obra: o, etapas, jornadas } = state.obraDet;
  const u = currentUser(); const gest = esGestorObras();
  const actual = etapas.find(e => e.tareas.length && e.avance < 100);
  const etapasHtml = etapas.map(e => {
    const hecha = e.tareas.length > 0 && e.avance === 100;
    return `<div class="ob-etapa ${hecha ? 'done' : actual && actual.id === e.id ? 'cur' : ''}">
      <h4><span>${escapeHtml(e.nombre)}</span><span class="ob-etapa-pct">${e.tareas.length ? e.avance + '%' : '—'}</span></h4>
      <div class="ob-prog sm"><b style="width:${e.avance}%"></b></div>
      <div class="ob-tareas">${e.tareas.map(t => `<div class="ob-tarea ${t.hecha ? 'd' : ''}"><button type="button" class="ob-chk ${t.hecha ? 'on' : ''}" onclick="obToggleTarea('${t.id}', ${!t.hecha})" aria-label="${t.hecha ? 'Desmarcar' : 'Marcar'} tarea">${t.hecha ? iconoLucide('check') : ''}</button><span ${gest ? `onclick="obTextoAbrir('editar-tarea','${t.id}')"` : ''} title="${t.hecha && t.hecha_por ? 'Hecha por ' + escapeHtml(t.hecha_por) : gest ? 'Tocá para editar' : ''}">${escapeHtml(t.texto)}</span></div>`).join('') || '<div class="ob-vacio">Sin tareas todavía</div>'}</div>
      <div class="ob-minij">${iconoLucide('clock')}<span>${e.jornadas} jornada${e.jornadas === 1 ? '' : 's'} · ${obHoras(e.horas)}</span></div>
      ${gest ? `<div class="ob-etapa-acc"><button class="ob-link" onclick="obTextoAbrir('tarea','${e.id}')">${iconoLucide('plus')} Tarea</button><button class="ob-link" onclick="obTextoAbrir('editar-etapa','${e.id}')">${iconoLucide('pencil')} Renombrar</button><button class="ob-link red" onclick="obBorrarEtapa('${e.id}')">${iconoLucide('trash-2')}</button></div>` : ''}
    </div>`;
  }).join('');
  const fotos = jornadas.flatMap(j => j.fotos.map(f => ({ jid: j.id, fid: f.id }))).slice(0, 8);
  const jornadasHtml = jornadas.map(j => {
    const et = etapas.find(e => String(e.id) === String(j.etapa_id));
    return `<div class="ob-jor" onclick="obJornadaVer('${j.id}')"><div class="ob-jor-f"><b>${obFecha(j.fecha, true)}</b><small>${new Date(j.fecha + 'T12:00:00').toLocaleDateString('es-UY', { weekday: 'short' })}</small></div>
      <div class="ob-jor-b"><div class="ob-jor-t">${et ? escapeHtml(et.nombre) : 'Jornada'} · ${obHoras(j.horas)}</div><div class="ob-jor-s">${escapeHtml((j.tareas_realizadas || j.observaciones || 'Sin detalle').split('\n')[0]).slice(0, 140)}</div></div>
      <div class="ob-jor-r"><div class="ob-avs">${obAvatares(j.personas)}</div>${j.fotos.length ? `<span class="ob-fotos-n">${iconoLucide('camera')}${j.fotos.length}</span>` : ''}</div></div>`;
  }).join('');
  return `<div class="ob-back"><button class="ob-link" onclick="go('obras')">${iconoLucide('chevron-left')} Obras</button></div>
    <div class="page-head"><div><h1>${escapeHtml(o.nombre)} ${obChipEstado(o.estado)}</h1>
      <div class="sub">${[o.cliente_nombre ? escapeHtml(o.cliente_nombre) : '', o.direccion ? escapeHtml(o.direccion) : '', o.fecha_inicio ? 'Desde ' + obFecha(o.fecha_inicio, true) : '', o.fecha_fin_estimada ? 'Fin estimado ' + obFecha(o.fecha_fin_estimada, true) : '', o.responsable_nombre ? 'Responsable: ' + escapeHtml(o.responsable_nombre) : ''].filter(Boolean).join(' · ')}</div></div>
      <div class="page-head-actions">${gest ? `<button class="btn btn-ghost" onclick="abrirObraForm('${o.id}')">${iconoLucide('pencil')} Editar</button>` : ''}<button class="btn btn-primary" onclick="obJornadaForm()">${iconoLucide('plus')} Nueva jornada</button></div></div>
    ${o.notas ? `<div class="ob-notas">${escapeHtml(o.notas)}</div>` : ''}
    <div class="ob-avance"><div class="ob-avance-h"><b>Avance general</b><span>${o.avance}%</span></div><div class="ob-prog"><b style="width:${o.avance}%"></b></div>
      <div class="ob-kpis"><span><b>${o.tareas_hechas}/${o.total_tareas}</b> tareas</span><span><b>${o.jornadas}</b> jornadas</span><span><b>${obHoras(o.horas)}</b> trabajadas</span></div></div>
    <div class="ob-tabs"><button class="ob-tab ${state.obraTab !== 'remitos' ? 'on' : ''}" onclick="obTab('obra')">Etapas y jornadas</button><button class="ob-tab ${state.obraTab === 'remitos' ? 'on' : ''}" onclick="obTab('remitos')">Remitos (${(state.obraDet.remitos || []).filter(r => r.estado !== 'anulado').length})</button></div>
    ${state.obraTab === 'remitos' ? renderObraRemitos() : `<div class="ob-sec"><h3>Etapas</h3>${gest ? `<div><button class="btn btn-ghost sm" onclick="obAlcanceAbrir()">Cargar alcance</button> <button class="btn btn-ghost sm" onclick="obTextoAbrir('etapa')">${iconoLucide('plus')} Etapa</button></div>` : ''}</div>
    <div class="ob-etapas">${etapasHtml || '<div class="empty-state">Agregá la primera etapa.</div>'}</div>
    <div class="ob-sec"><h3>Jornadas</h3></div>
    <div class="ob-jors">${jornadasHtml || '<div class="empty-state">Todavía no hay jornadas. Registrá la primera con “Nueva jornada”.</div>'}</div>
    ${fotos.length ? `<div class="ob-sec"><h3>Últimas fotos</h3></div><div class="ob-thumbs">${fotos.map(f => `<img src="${obFotoUrl(f.jid, f.fid)}" loading="lazy" alt="Foto de obra" onclick="obFotoAbrir('${f.jid}','${f.fid}')">`).join('')}</div>` : ''}`}
    ${u && u.es_admin_obras ? `<div class="ob-peligro"><button class="ob-link red" onclick="obBorrarObra('${o.id}')">${iconoLucide('trash-2')} Eliminar esta obra</button></div>` : ''}`;
}
async function obToggleTarea(id, hecha) { try { obActualizar(await api('PUT', '/api/obras/tareas/' + id, { hecha })); obRender(); } catch (e) { showToast(e.message); } }
async function obBorrarEtapa(id) { if (!confirm('¿Eliminar esta etapa y sus tareas? No se puede deshacer.')) return; try { obActualizar(await api('DELETE', '/api/obras/etapas/' + id)); obRender(); } catch (e) { showToast(e.message); } }
async function obBorrarObra(id) { if (!confirm('¿Eliminar la obra completa con sus jornadas y fotos? No se puede deshacer.')) return; try { await api('DELETE', '/api/obras/' + id); state.obras = null; state.obraDet = null; go('obras'); showToast('Obra eliminada.'); } catch (e) { showToast(e.message); } }
/* Obra: crear / editar */
function abrirObraForm(id) {
  const o = id && state.obraDet ? state.obraDet.obra : null;
  state.obraForm = o ? { id: o.id, nombre: o.nombre, clienteId: o.cliente_id || '', direccion: o.direccion, fechaInicio: o.fecha_inicio || '', fechaFinEstimada: o.fecha_fin_estimada || '', responsableId: o.responsable_id || '', estado: o.estado, notas: o.notas }
    : { id: null, nombre: '', clienteId: '', direccion: '', fechaInicio: obHoy(), fechaFinEstimada: '', responsableId: '', estado: 'planificada', notas: '' };
  state.modal = 'obra-form'; render();
}
async function obSubmitObra(ev) {
  ev.preventDefault(); const fd = new FormData(ev.target); const f = state.obraForm;
  const body = { nombre: fd.get('nombre').trim(), clienteId: fd.get('clienteId') || null, direccion: fd.get('direccion').trim(), fechaInicio: fd.get('fechaInicio') || null, fechaFinEstimada: fd.get('fechaFinEstimada') || null, responsableId: fd.get('responsableId') || null, notas: fd.get('notas').trim() };
  if (f.id) body.estado = fd.get('estado'); else if ((fd.get('alcance') || '').trim()) body.alcance = fd.get('alcance');
  try {
    const d = await api(f.id ? 'PUT' : 'POST', f.id ? '/api/obras/' + f.id : '/api/obras', body);
    state.obras = null; state.modal = null;
    if (f.id) { obActualizar(d); showToast('Obra actualizada.'); render(); } else { state.obraDet = d; state.obraId = d.obra.id; state.view = 'obra'; showToast('Obra creada.'); render(); }
  } catch (e) { showToast(e.message); }
  return false;
}
function renderObraFormModal() {
  const f = state.obraForm; if (!f) return '';
  const cl = cache.clientes.filter(c => c.rolCliente !== 'Apartamento').map(c => `<option value="${c.id}" ${String(f.clienteId) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('');
  const us = cache.usuarios.map(x => `<option value="${x.id}" ${String(f.responsableId) === String(x.id) ? 'selected' : ''}>${escapeHtml(x.nombre + ' ' + x.apellido)}</option>`).join('');
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>${f.id ? 'Editar obra' : 'Nueva obra'}</h2>
    <p class="sub">${f.id ? 'Datos generales de la obra.' : 'Se crea con las etapas habituales (Canalización, Cableado, Montaje, Configuración y pruebas, Entrega); después las podés cambiar.'}</p>
    <form onsubmit="return obSubmitObra(event)">
      <div class="field"><label>Nombre de la obra</label><input name="nombre" value="${escapeHtml(f.nombre)}" required maxlength="200" placeholder="Ej: CCTV y control de acceso — Edificio Bader"></div>
      <div class="field"><label>Cliente</label><select name="clienteId"><option value="">Sin cliente</option>${cl}</select></div>
      <div class="field"><label>Dirección</label><input name="direccion" value="${escapeHtml(f.direccion)}" maxlength="300"></div>
      <div class="field-row"><div class="field"><label>Inicio</label><input type="date" name="fechaInicio" value="${escapeHtml(f.fechaInicio)}"></div><div class="field"><label>Fin estimado</label><input type="date" name="fechaFinEstimada" value="${escapeHtml(f.fechaFinEstimada)}"></div></div>
      <div class="field-row"><div class="field"><label>Responsable</label><select name="responsableId"><option value="">Sin responsable</option>${us}</select></div>
      ${f.id ? `<div class="field"><label>Estado</label><select name="estado">${Object.entries(OB_ESTADOS).map(([k, v]) => `<option value="${k}" ${f.estado === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>` : ''}</div>
      <div class="field"><label>Notas</label><textarea name="notas" rows="3" maxlength="4000">${escapeHtml(f.notas)}</textarea></div>
      ${f.id ? '' : `<div class="field"><label>Alcance de la cotización (opcional)</label><textarea name="alcance" rows="5" placeholder="CANALIZACIÓN&#10;Tendido de caño 1° a 3° piso&#10;CABLEADO&#10;Cable UTP Cat6 a 8 cámaras"></textarea><div class="sub" style="margin:4px 0 0">Una línea por tarea; en MAYÚSCULAS abre una etapa. Si lo dejás vacío se usan las etapas habituales.</div></div>`}
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">${f.id ? 'Guardar' : 'Crear obra'}</button></div>
    </form></div></div>`;
}
/* Etapas y tareas (texto corto) */
function obTextoAbrir(tipo, id) {
  const d = state.obraDet; let valor = '';
  if (tipo === 'editar-etapa') valor = d.etapas.find(e => e.id === id).nombre;
  if (tipo === 'editar-tarea') valor = d.etapas.flatMap(e => e.tareas).find(t => t.id === id).texto;
  state.obraTexto = { tipo, id, valor }; state.modal = 'obra-texto'; render();
  setTimeout(() => { const i = document.getElementById('ob-texto-in'); if (i) i.focus(); }, 60);
}
async function obSubmitTexto(ev) {
  ev.preventDefault(); const { tipo, id } = state.obraTexto; const texto = new FormData(ev.target).get('texto').trim(); if (!texto) return false;
  try {
    let d;
    if (tipo === 'etapa') d = await api('POST', `/api/obras/${state.obraId}/etapas`, { nombre: texto });
    else if (tipo === 'editar-etapa') d = await api('PUT', '/api/obras/etapas/' + id, { nombre: texto });
    else if (tipo === 'tarea') d = await api('POST', `/api/obras/etapas/${id}/tareas`, { texto });
    else d = await api('PUT', '/api/obras/tareas/' + id, { texto });
    obActualizar(d); state.modal = null; obRender();
  } catch (e) { showToast(e.message); }
  return false;
}
async function obBorrarTareaActual() { const { id } = state.obraTexto; if (!confirm('¿Eliminar esta tarea?')) return; try { obActualizar(await api('DELETE', '/api/obras/tareas/' + id)); state.modal = null; obRender(); } catch (e) { showToast(e.message); } }
function renderObraTextoModal() {
  const t = state.obraTexto; if (!t) return '';
  const tit = { etapa: 'Nueva etapa', 'editar-etapa': 'Renombrar etapa', tarea: 'Nueva tarea', 'editar-tarea': 'Editar tarea' }[t.tipo];
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal"><h2>${tit}</h2>
    <form onsubmit="return obSubmitTexto(event)"><div class="field"><input id="ob-texto-in" name="texto" value="${escapeHtml(t.valor)}" required maxlength="300" autocomplete="off"></div>
    <div class="modal-actions">${t.tipo === 'editar-tarea' ? `<button type="button" class="btn btn-ghost" style="margin-right:auto;color:var(--stamp-red)" onclick="obBorrarTareaActual()">Eliminar</button>` : ''}<button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Guardar</button></div></form></div></div>`;
}
/* Jornadas */
function obJornadaForm(id) {
  const d = state.obraDet; const j = id ? d.jornadas.find(x => x.id === id) : null;
  const actual = d.etapas.find(e => e.tareas.length && e.avance < 100) || d.etapas[0];
  const personas = j ? j.personas : [];
  state.jornadaForm = { id: j ? j.id : null, fecha: j ? j.fecha : obHoy(), etapaId: j ? (j.etapa_id || '') : (actual ? actual.id : ''), horaInicio: j ? (j.hora_inicio || '') : '', horaFin: j ? (j.hora_fin || '') : '', horas: j && !j.hora_inicio ? j.horas : '',
    usuarios: personas.filter(p => p.usuarioId).map(p => p.usuarioId), otros: personas.filter(p => !p.usuarioId).map(p => p.nombre).join(', '),
    tareasIds: [], tareasRealizadas: j ? j.tareas_realizadas : '', observaciones: j ? j.observaciones : '', fotosNuevas: [], fotosExistentes: j ? j.fotos.map(f => ({ ...f })) : [] };
  state.modal = 'obra-jornada'; render();
}
function jfLeer() {
  const f = state.jornadaForm, fm = document.getElementById('jf-form'); if (!f || !fm) return;
  const fd = new FormData(fm);
  f.fecha = fd.get('fecha') || f.fecha; f.etapaId = fd.get('etapaId') || ''; f.horaInicio = fd.get('horaInicio') || ''; f.horaFin = fd.get('horaFin') || ''; f.horas = fd.get('horas') || '';
  f.usuarios = fd.getAll('usuario'); f.otros = fd.get('otros') || ''; f.tareasIds = fd.getAll('tarea');
  f.tareasRealizadas = fd.get('tareasRealizadas') || ''; f.observaciones = fd.get('observaciones') || '';
}
function jfCambioEtapa() { jfLeer(); state.jornadaForm.tareasIds = []; render(); }
async function jfElegirFotos(input) {
  jfLeer(); const f = state.jornadaForm; const max = 12 - f.fotosExistentes.length - f.fotosNuevas.length;
  const files = Array.from(input.files || []).slice(0, Math.max(0, max)); input.value = '';
  try { for (const file of files) f.fotosNuevas.push(await comprimirImagenParaVisita(file)); } catch (e) { showToast(e.message); }
  render();
}
function jfQuitarNueva(i) { jfLeer(); state.jornadaForm.fotosNuevas.splice(i, 1); render(); }
async function jfQuitarExistente(fid) {
  if (!confirm('¿Eliminar esta foto?')) return; jfLeer(); const f = state.jornadaForm;
  try { obActualizar(await api('DELETE', `/api/obras/jornadas/${f.id}/fotos/${fid}`)); f.fotosExistentes = f.fotosExistentes.filter(x => x.id !== fid); render(); } catch (e) { showToast(e.message); }
}
async function jfGuardar(ev) {
  ev.preventDefault(); jfLeer(); const f = state.jornadaForm; const btn = ev.target.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
  const personas = f.usuarios.map(id => { const u = cache.usuarios.find(x => String(x.id) === String(id)); return u ? { usuarioId: u.id, nombre: u.nombre + ' ' + u.apellido } : null; }).filter(Boolean)
    .concat(f.otros.split(',').map(s => s.trim()).filter(Boolean).map(nombre => ({ nombre })));
  const body = { fecha: f.fecha, etapaId: f.etapaId || null, horaInicio: f.horaInicio, horaFin: f.horaFin, horas: f.horas, personas, tareasIds: f.tareasIds, tareasRealizadas: f.tareasRealizadas, observaciones: f.observaciones };
  try {
    let d = await api(f.id ? 'PUT' : 'POST', f.id ? '/api/obras/jornadas/' + f.id : `/api/obras/${state.obraId}/jornadas`, body);
    const jid = f.id || d.jornadaId; let fallas = 0;
    for (let i = 0; i < f.fotosNuevas.length; i++) {
      showToast(`Subiendo foto ${i + 1} de ${f.fotosNuevas.length}…`);
      try { d = await api('POST', `/api/obras/jornadas/${jid}/fotos`, { dataUrl: f.fotosNuevas[i] }); } catch (e) { fallas++; }
    }
    obActualizar(d); state.modal = null; state.jornadaForm = null; obRender();
    showToast(fallas ? `Jornada guardada, pero ${fallas} foto${fallas > 1 ? 's' : ''} no se pudo subir.` : 'Jornada guardada.');
  } catch (e) { showToast(e.message); if (btn) btn.disabled = false; }
  return false;
}
function renderJornadaFormModal() {
  const f = state.jornadaForm, d = state.obraDet; if (!f || !d) return '';
  const et = d.etapas.find(e => String(e.id) === String(f.etapaId));
  const pend = et ? et.tareas.filter(t => !t.hecha) : [];
  const us = cache.usuarios.map(u => `<label class="ob-pick"><input type="checkbox" name="usuario" value="${u.id}" ${f.usuarios.map(String).includes(String(u.id)) ? 'checked' : ''}><span>${escapeHtml(u.nombre + ' ' + u.apellido)}</span></label>`).join('');
  const cuenta = f.fotosExistentes.length + f.fotosNuevas.length;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal ob-modal">
    <h2>${f.id ? 'Editar jornada' : 'Nueva jornada'}</h2><p class="sub">${escapeHtml(d.obra.nombre)}</p>
    <form id="jf-form" onsubmit="return jfGuardar(event)">
      <div class="field-row"><div class="field"><label>Fecha</label><input type="date" name="fecha" value="${escapeHtml(f.fecha)}" required></div>
        <div class="field"><label>Etapa</label><select name="etapaId" onchange="jfCambioEtapa()"><option value="">Sin etapa</option>${d.etapas.map(e => `<option value="${e.id}" ${String(f.etapaId) === String(e.id) ? 'selected' : ''}>${escapeHtml(e.nombre)}</option>`).join('')}</select></div></div>
      <div class="field-row3"><div class="field"><label>Desde</label><input type="time" name="horaInicio" value="${escapeHtml(f.horaInicio)}"></div><div class="field"><label>Hasta</label><input type="time" name="horaFin" value="${escapeHtml(f.horaFin)}"></div><div class="field"><label>o total de horas</label><input type="number" name="horas" min="0" max="24" step="0.25" value="${escapeHtml(String(f.horas))}" placeholder="Ej: 6"></div></div>
      <div class="field"><label>Quiénes fueron</label><div class="ob-picks">${us}</div><input name="otros" value="${escapeHtml(f.otros)}" placeholder="Otras personas (separadas por coma)" style="margin-top:8px"></div>
      ${pend.length ? `<div class="field"><label>Tareas que se terminaron hoy</label><div class="ob-picks col">${pend.map(t => `<label class="ob-pick"><input type="checkbox" name="tarea" value="${t.id}" ${f.tareasIds.includes(t.id) ? 'checked' : ''}><span>${escapeHtml(t.texto)}</span></label>`).join('')}</div></div>` : ''}
      <div class="field"><label>Qué se hizo</label><textarea name="tareasRealizadas" rows="3" maxlength="4000" placeholder="Detalle del trabajo del día">${escapeHtml(f.tareasRealizadas)}</textarea></div>
      <div class="field"><label>Observaciones</label><textarea name="observaciones" rows="2" maxlength="4000" placeholder="Pendientes, problemas, materiales que faltan…">${escapeHtml(f.observaciones)}</textarea></div>
      <div class="field"><label>Fotos (${cuenta}/12)</label><div class="ob-thumbs edit">
        ${f.fotosExistentes.map(x => `<div class="ob-th"><img src="${obFotoUrl(f.id, x.id)}" alt="Foto"><button type="button" onclick="jfQuitarExistente('${x.id}')" aria-label="Quitar foto">${iconoLucide('x')}</button></div>`).join('')}
        ${f.fotosNuevas.map((src, i) => `<div class="ob-th"><img src="${src}" alt="Foto nueva"><button type="button" onclick="jfQuitarNueva(${i})" aria-label="Quitar foto">${iconoLucide('x')}</button></div>`).join('')}
        ${cuenta < 12 ? `<label class="ob-th add">${iconoLucide('camera')}<span>Agregar</span><input type="file" accept="image/*" multiple hidden onchange="jfElegirFotos(this)"></label>` : ''}</div></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Guardar jornada</button></div>
    </form></div></div>`;
}
function obJornadaVer(id) { state.jornadaVerId = id; state.modal = 'obra-jornada-ver'; render(); }
async function obBorrarJornada(id) { if (!confirm('¿Eliminar esta jornada y sus fotos? No se puede deshacer.')) return; try { obActualizar(await api('DELETE', '/api/obras/jornadas/' + id)); state.modal = null; obRender(); showToast('Jornada eliminada.'); } catch (e) { showToast(e.message); } }
function renderJornadaVerModal() {
  const d = state.obraDet; const j = d && d.jornadas.find(x => x.id === state.jornadaVerId); if (!j) return '';
  const et = d.etapas.find(e => String(e.id) === String(j.etapa_id));
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal ob-modal">
    <div class="ob-hoja"><h2>${obFecha(j.fecha)}</h2><div class="sub">${escapeHtml(d.obra.nombre)}${et ? ' · ' + escapeHtml(et.nombre) : ''}</div>
      <div class="ob-hoja-r">${iconoLucide('clock')}<b>${obHoras(j.horas)}</b>${j.hora_inicio && j.hora_fin ? `<span>${j.hora_inicio} a ${j.hora_fin}</span>` : ''}</div>
      <h4>Quiénes fueron</h4><div>${j.personas.length ? j.personas.map(p => `<span class="ob-chip"><span class="ob-av">${escapeHtml(obIniciales(p.nombre))}</span>${escapeHtml(p.nombre)}</span>`).join('') : '<span class="ob-vacio">Sin registrar</span>'}</div>
      <h4>Qué se hizo</h4><p>${j.tareas_realizadas ? escapeHtml(j.tareas_realizadas).replace(/\n/g, '<br>') : '<span class="ob-vacio">Sin detalle</span>'}</p>
      ${j.observaciones ? `<h4>Observaciones</h4><p>${escapeHtml(j.observaciones).replace(/\n/g, '<br>')}</p>` : ''}
      ${j.fotos.length ? `<h4>Fotos (${j.fotos.length})</h4><div class="ob-thumbs">${j.fotos.map(f => `<img src="${obFotoUrl(j.id, f.id)}" loading="lazy" alt="Foto de la jornada" onclick="obFotoAbrir('${j.id}','${f.id}')">`).join('')}</div>` : ''}
      <div class="ob-hoja-f">Cargada por ${escapeHtml(j.creado_por || '—')}</div></div>
    <div class="modal-actions"><button class="btn btn-ghost" style="margin-right:auto;color:var(--stamp-red)" onclick="obBorrarJornada('${j.id}')">${iconoLucide('trash-2')} Eliminar</button><button class="btn btn-ghost" onclick="closeModal()">Cerrar</button><button class="btn btn-primary" onclick="obJornadaForm('${j.id}')">${iconoLucide('pencil')} Editar</button></div></div></div>`;
}
function obFotoAbrir(jid, fid) { state.obraFotoVer = { jid, fid, volver: state.modal }; state.modal = 'obra-foto'; render(); }
function obFotoCerrar() { const v = state.obraFotoVer && state.obraFotoVer.volver; state.modal = v || null; state.obraFotoVer = null; render(); }
function renderObraFotoModal() {
  const v = state.obraFotoVer; if (!v) return '';
  return `<div class="modal-backdrop ob-lb" onclick="obFotoCerrar()"><img src="${obFotoUrl(v.jid, v.fid)}" alt="Foto de obra"><button class="ob-lb-x" aria-label="Cerrar">${iconoLucide('x')}</button></div>`;
}
/* ---- Remitos de obra ---- */
state.obraTab = 'obra'; state.remitoForm = null; state.remitoVerId = null; state.remitoAccion = null;
const RM_UNIDADES = ['u', 'm', 'kg', 'l', 'rollo', 'caja', 'par', 'juego'];
const rmCodigo = n => 'R-' + String(n).padStart(4, '0');
function obTab(t) { state.obraTab = t; obRender(); }
function obChipRemito(e) { return `<span class="ob-estado ${e === 'firmado' ? 'ob-e-terminada' : e === 'anulado' ? 'ob-e-anulado' : 'ob-e-pausada'}">${e === 'firmado' ? 'Firmado' : e === 'anulado' ? 'Anulado' : 'Pendiente'}</span>`; }
function renderObraRemitos() {
  const rs = state.obraDet.remitos || [];
  return `<div class="ob-sec"><h3>Remitos de entrega</h3><button class="btn btn-primary sm" onclick="rmNuevo()">${iconoLucide('plus')} Nuevo remito</button></div>
    <div class="ob-jors">${rs.map(r => `<div class="ob-jor" onclick="rmVer('${r.id}')"><div class="ob-jor-f"><b class="ob-mono">${rmCodigo(r.numero)}</b><small>${obFecha(r.fecha, true)}</small></div>
      <div class="ob-jor-b"><div class="ob-jor-t">${r.items.length} material${r.items.length === 1 ? '' : 'es'}</div><div class="ob-jor-s">${r.estado === 'firmado' ? 'Recibió: ' + escapeHtml(r.recibe_nombre) : r.estado === 'anulado' ? 'Anulado: ' + escapeHtml(r.anulado_motivo || '') : 'Sin firma todavía'}</div></div>
      <div class="ob-jor-r">${obChipRemito(r.estado)}${r.estado === 'firmado' ? `<span class="ob-fotos-n" title="${r.enviado_ok ? 'Enviado a ' + escapeHtml(r.enviar_a || '') : 'No se envió por correo'}">${iconoLucide('send')}${r.enviado_ok ? 'Enviado' : 'Sin enviar'}</span>` : ''}</div></div>`).join('') || '<div class="empty-state">Todavía no hay remitos. Creá el primero con “Nuevo remito”.</div>'}</div>`;
}
function rmNuevo() {
  state.remitoForm = { id: null, paso: 1, items: [{ material: '', cantidad: '', unidad: 'u' }], nombre: '', cedula: '', enviarA: state.obraDet.obra.cliente_correo || '', error: '', resultado: null, enviando: false };
  state.modal = 'obra-remito'; render();
}
function rmFirmarPendiente(id) {
  const r = state.obraDet.remitos.find(x => x.id === id);
  state.remitoForm = { id, codigo: rmCodigo(r.numero), paso: 2, items: r.items, nombre: '', cedula: '', enviarA: r.enviar_a || state.obraDet.obra.cliente_correo || '', error: '', resultado: null, enviando: false };
  state.modal = 'obra-remito'; render();
}
function rmLeer() {
  const f = state.remitoForm; if (!f) return;
  if (f.paso === 1) {
    f.items = Array.from(document.querySelectorAll('.rm-row')).map(r => ({ material: r.querySelector('[data-k=material]').value, cantidad: r.querySelector('[data-k=cantidad]').value, unidad: r.querySelector('[data-k=unidad]').value }));
  } else if (f.paso === 2) {
    f.nombre = document.getElementById('rm-nombre').value; f.cedula = document.getElementById('rm-cedula').value; f.enviarA = document.getElementById('rm-correo').value;
  }
}
function rmError(msg) { const e = document.getElementById('rm-err'); if (e) { e.textContent = msg; e.style.display = msg ? 'block' : 'none'; } }
function rmAgregarItem() { rmLeer(); state.remitoForm.items.push({ material: '', cantidad: '', unidad: 'u' }); render(); setTimeout(() => { const l = document.querySelectorAll('.rm-row [data-k=material]'); if (l.length) l[l.length - 1].focus(); }, 40); }
function rmQuitarItem(i) { rmLeer(); const f = state.remitoForm; f.items.splice(i, 1); if (!f.items.length) f.items.push({ material: '', cantidad: '', unidad: 'u' }); render(); }
function rmCant(i, delta) { rmLeer(); const it = state.remitoForm.items[i]; const n = Math.max(0, (Number(String(it.cantidad).replace(',', '.')) || 0) + delta); it.cantidad = n ? String(n) : ''; render(); }
function rmSiguiente() {
  rmLeer(); const f = state.remitoForm;
  if (f.paso === 1) {
    const ok = f.items.filter(i => i.material.trim() || i.cantidad);
    if (!ok.length) return rmError('Agregá al menos un material.');
    for (const it of ok) { if (!it.material.trim()) return rmError('Hay una cantidad sin nombre de material.'); if (!(Number(String(it.cantidad).replace(',', '.')) > 0)) return rmError(`Falta la cantidad de “${it.material}”.`); }
    f.items = ok;
  }
  if (f.paso === 2) {
    if (!f.nombre.trim() || !f.cedula.trim()) return rmError('Completá el nombre y la cédula de quien recibe.');
    if (f.enviarA.trim() && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(f.enviarA.trim())) return rmError('El correo no es válido.');
  }
  f.paso++; render(); if (f.paso === 3) setTimeout(rmInitCanvas, 30);
}
function rmAtras() { rmLeer(); const f = state.remitoForm; f.paso = Math.max(f.id ? 2 : 1, f.paso - 1); render(); }
function rmCancelar() { state.remitoForm = null; closeModal(); }
let rmCtx = null, rmTrazo = false, rmDibujando = false;
function rmInitCanvas() {
  const c = document.getElementById('rm-canvas'); if (!c) return;
  const rect = c.getBoundingClientRect(); c.width = Math.max(rect.width, 200) * 2; c.height = Math.max(rect.height, 100) * 2;
  const ctx = c.getContext('2d'); ctx.scale(2, 2); ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0F2A4D';
  rmCtx = ctx; rmTrazo = false; let last = null;
  const pos = e => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  c.onpointerdown = e => { e.preventDefault(); rmDibujando = true; last = pos(e); try { c.setPointerCapture(e.pointerId); } catch (x) {} };
  c.onpointermove = e => { if (!rmDibujando || !last) return; e.preventDefault(); const p = pos(e); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p; rmTrazo = true; const h = document.getElementById('rm-hint'); if (h) h.style.display = 'none'; };
  const fin = () => { rmDibujando = false; last = null; }; c.onpointerup = fin; c.onpointerleave = fin; c.onpointercancel = fin;
}
function rmBorrarFirma() { const c = document.getElementById('rm-canvas'); if (!c || !rmCtx) return; rmCtx.clearRect(0, 0, c.width, c.height); rmTrazo = false; const h = document.getElementById('rm-hint'); if (h) h.style.display = ''; }
async function rmFirmar(dejarPendiente) {
  const f = state.remitoForm; if (f.enviando) return;
  const c = document.getElementById('rm-canvas');
  if (!dejarPendiente && !rmTrazo) return rmError('Falta la firma: dibujala en el recuadro.');
  f.enviando = true; document.querySelectorAll('.rm-acc button').forEach(b => b.disabled = true); rmError('');
  const items = f.items.map(i => ({ material: i.material.trim(), cantidad: Number(String(i.cantidad).replace(',', '.')), unidad: i.unidad }));
  try {
    let d;
    if (f.id) d = await api('POST', `/api/obras/remitos/${f.id}/firmar`, { nombre: f.nombre.trim(), cedula: f.cedula.trim(), firmaDataUrl: c.toDataURL('image/png'), enviarA: f.enviarA.trim() });
    else d = await api('POST', `/api/obras/${state.obraId}/remitos`, dejarPendiente ? { items, enviarA: f.enviarA.trim() } : { items, enviarA: f.enviarA.trim(), nombre: f.nombre.trim(), cedula: f.cedula.trim(), firmaDataUrl: c.toDataURL('image/png') });
    obActualizar(d); const r = d.remitos.find(x => x.id === d.remitoId);
    f.resultado = { id: d.remitoId, codigo: rmCodigo(r.numero), pendiente: !!dejarPendiente, correo: d.correoEnviado, enviarA: f.enviarA.trim() }; f.paso = 4; f.enviando = false; render();
  } catch (e) { f.enviando = false; document.querySelectorAll('.rm-acc button').forEach(b => b.disabled = false); rmError(e.message); }
}
function renderRemitoModal() {
  const f = state.remitoForm; if (!f) return '';
  const barra = `<div class="rm-steps">${[1, 2, 3, 4].map(n => `<i class="${n < f.paso ? 'd' : n === f.paso ? 'c' : ''}"></i>`).join('')}</div>`;
  const err = `<div id="rm-err" class="rm-err" style="display:none" role="alert"></div>`;
  const sugerencias = [...new Set((state.obraDet.remitos || []).flatMap(r => r.items.map(i => i.material)))].map(m => `<option value="${escapeHtml(m)}">`).join('');
  let cuerpo = '';
  if (f.paso === 1) cuerpo = `<h2>1 de 4 · Materiales</h2><p class="sub">Qué se entrega en esta visita.</p><datalist id="rm-sug">${sugerencias}</datalist>
    ${f.items.map((it, i) => `<div class="rm-row"><input data-k="material" list="rm-sug" placeholder="Material (ej: Cable UTP Cat6)" value="${escapeHtml(it.material)}" maxlength="120">
      <div class="rm-q"><button type="button" onclick="rmCant(${i},-1)" aria-label="Menos">−</button><input data-k="cantidad" inputmode="decimal" placeholder="0" value="${escapeHtml(String(it.cantidad))}"><button type="button" onclick="rmCant(${i},1)" aria-label="Más">+</button>
      <select data-k="unidad">${RM_UNIDADES.map(u => `<option ${u === it.unidad ? 'selected' : ''}>${u}</option>`).join('')}</select><button type="button" class="rm-x" onclick="rmQuitarItem(${i})" aria-label="Quitar">${iconoLucide('trash-2')}</button></div></div>`).join('')}
    <button type="button" class="btn btn-ghost sm" onclick="rmAgregarItem()">${iconoLucide('plus')} Agregar material</button>${err}
    <div class="modal-actions rm-acc"><button type="button" class="btn btn-ghost" onclick="rmCancelar()">Cancelar</button><button type="button" class="btn btn-primary" onclick="rmSiguiente()">Siguiente</button></div>`;
  else if (f.paso === 2) cuerpo = `<h2>2 de 4 · Quién recibe</h2><p class="sub">${f.id ? 'Remito ' + f.codigo : 'Datos de la persona que firma.'}</p>
    <div class="field"><label>Nombre completo</label><input id="rm-nombre" value="${escapeHtml(f.nombre)}" maxlength="100" autocomplete="off"></div>
    <div class="field"><label>Cédula</label><input id="rm-cedula" value="${escapeHtml(f.cedula)}" maxlength="20" inputmode="text" autocomplete="off"></div>
    <div class="field"><label>Enviar copia en PDF a</label><input id="rm-correo" type="email" value="${escapeHtml(f.enviarA)}" placeholder="correo del cliente (opcional)"></div>${err}
    <div class="modal-actions rm-acc"><button type="button" class="btn btn-ghost" onclick="${f.id ? 'rmCancelar()' : 'rmAtras()'}">${f.id ? 'Cancelar' : 'Atrás'}</button><button type="button" class="btn btn-primary" onclick="rmSiguiente()">Siguiente</button></div>`;
  else if (f.paso === 3) cuerpo = `<h2>3 de 4 · Firma</h2><p class="sub">${escapeHtml(f.nombre)} firma con el dedo o el mouse.</p>
    <div class="rm-sig"><canvas id="rm-canvas"></canvas><span id="rm-hint">Firmá acá</span></div>${err}
    <div class="modal-actions rm-acc"><button type="button" class="btn btn-ghost" onclick="rmAtras()">Atrás</button><button type="button" class="btn btn-ghost" onclick="rmBorrarFirma()">Borrar</button>${f.id ? '' : `<button type="button" class="btn btn-ghost" onclick="rmFirmar(true)">Firmar después</button>`}<button type="button" class="btn btn-primary rm-ok" onclick="rmFirmar(false)">${iconoLucide('check')} Firmar</button></div>`;
  else { const r = f.resultado; cuerpo = `<div class="rm-listo"><div class="rm-big">${iconoLucide('check')}</div><h2>${r.pendiente ? `Remito ${r.codigo} guardado` : `Remito ${r.codigo} firmado`}</h2>
    <p class="sub">${r.pendiente ? 'Quedó pendiente de firma. Lo podés firmar después desde la lista.' : r.correo === true ? 'Se envió el PDF a ' + escapeHtml(r.enviarA) + '.' : r.correo === false ? 'Quedó firmado, pero no se pudo enviar el correo. Reintentá desde el detalle del remito.' : 'Quedó firmado (sin envío por correo).'}</p></div>
    <div class="modal-actions">${r.pendiente ? '' : `<a class="btn btn-ghost" href="/api/obras/remitos/${r.id}/pdf">Descargar PDF</a>`}<button type="button" class="btn btn-primary" onclick="rmCancelar()">Listo</button></div>`; }
  return `<div class="modal-backdrop"><div class="modal ob-modal">${barra}${cuerpo}</div></div>`;
}
function rmVer(id) { state.remitoVerId = id; state.remitoAccion = null; state.modal = 'obra-remito-ver'; render(); }
function rmAccion(a) { state.remitoAccion = a; render(); }
async function rmReenviar(id) { const v = document.getElementById('rm-re-correo').value.trim(); if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(v)) return showToast('El correo no es válido.'); try { const d = await api('POST', `/api/obras/remitos/${id}/reenviar`, { enviarA: v }); obActualizar(d); state.remitoAccion = null; render(); showToast(d.correoEnviado ? 'Correo enviado.' : 'No se pudo enviar el correo. Reintentá en un rato.'); } catch (e) { showToast(e.message); } }
async function rmAnular(id) { const m = document.getElementById('rm-motivo').value.trim(); if (!m) return showToast('Escribí el motivo.'); try { obActualizar(await api('POST', `/api/obras/remitos/${id}/anular`, { motivo: m })); state.remitoAccion = null; render(); showToast('Remito anulado.'); } catch (e) { showToast(e.message); } }
function renderRemitoVerModal() {
  const d = state.obraDet; const r = d && d.remitos.find(x => x.id === state.remitoVerId); if (!r) return '';
  const a = state.remitoAccion;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal ob-modal"><h2><span class="ob-mono">${rmCodigo(r.numero)}</span> ${obChipRemito(r.estado)}</h2>
    <p class="sub">${obFecha(r.fecha)} · ${escapeHtml(d.obra.nombre)}</p>
    <table class="rm-tabla"><tr><th>Material</th><th style="text-align:right">Cantidad</th></tr>${r.items.map(i => `<tr><td>${escapeHtml(i.material)}</td><td style="text-align:right">${String(i.cantidad).replace('.', ',')} ${escapeHtml(i.unidad)}</td></tr>`).join('')}</table>
    ${r.estado === 'firmado' ? `<div class="ob-notas">Recibió <b>${escapeHtml(r.recibe_nombre)}</b> · C.I. ${escapeHtml(r.recibe_cedula)}<br>Firmado el ${new Date(r.firma_fecha).toLocaleString('es-UY')}<br>${r.enviado_ok ? 'Enviado a ' + escapeHtml(r.enviar_a) + ' el ' + new Date(r.enviado_fecha).toLocaleString('es-UY') : 'No se envió por correo' + (r.enviar_a ? ' (el último intento a ' + escapeHtml(r.enviar_a) + ' falló)' : '')}</div>` : ''}
    ${r.estado === 'anulado' ? `<div class="ob-notas">Anulado: ${escapeHtml(r.anulado_motivo || '')}</div>` : ''}
    ${a === 'reenviar' ? `<div class="field"><label>Enviar a</label><input id="rm-re-correo" type="email" value="${escapeHtml(r.enviar_a || d.obra.cliente_correo || '')}"></div><div class="modal-actions"><button class="btn btn-ghost" onclick="rmAccion(null)">Cancelar</button><button class="btn btn-primary" onclick="rmReenviar('${r.id}')">Enviar PDF</button></div>`
    : a === 'anular' ? `<div class="field"><label>Motivo de la anulación</label><input id="rm-motivo" maxlength="300" placeholder="Ej: error de carga"></div><div class="modal-actions"><button class="btn btn-ghost" onclick="rmAccion(null)">Cancelar</button><button class="btn btn-primary" style="background:var(--stamp-red)" onclick="rmAnular('${r.id}')">Anular remito</button></div>`
    : `<div class="modal-actions">${r.estado !== 'anulado' ? `<button class="btn btn-ghost" style="margin-right:auto;color:var(--stamp-red)" onclick="rmAccion('anular')">Anular</button>` : ''}<button class="btn btn-ghost" onclick="closeModal()">Cerrar</button>${r.estado === 'firmado' ? `<button class="btn btn-ghost" onclick="rmAccion('reenviar')">${iconoLucide('send')} Reenviar</button>` : ''}${r.estado === 'pendiente' ? `<button class="btn btn-primary" onclick="rmFirmarPendiente('${r.id}')">Firmar ahora</button>` : `<a class="btn btn-primary" href="/api/obras/remitos/${r.id}/pdf">PDF</a>`}</div>`}
  </div></div>`;
}
/* ---- Parte del día, agenda opcional y tablero ---- */
ICONOS_LUCIDE['clipboard-check'] = ICONOS_LUCIDE['clipboard-check'] || '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>';
state.obrasPend = null; state.parteDia = null; state.agendaForm = null; state.alcanceForm = null;
const esGestorObras = () => !!(currentUser() && currentUser().es_superadmin);
function sumaDiasLocal(f, n) { const [y, m, d] = f.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
function obEsLaborable(f) { const d = new Date(f + 'T12:00:00Z').getUTCDay(); return d >= 1 && d <= 5; }
/* Parte del día */
async function abrirParteDia(fecha, noTrabajo) {
  try {
    const hoy = obHoy(); fecha = fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : hoy;
    const d = await api('GET', '/api/obras/parte-dia?fecha=' + fecha);
    if (noTrabajo) {
      if (confirm(`¿Confirmás que el ${obFecha(d.fecha)} no trabajaste en ninguna obra?`)) { await api('POST', '/api/obras/parte-dia', { fecha: d.fecha, estado: 'no_trabajo' }); state.obrasPend = null; if (state.view === 'obras') cargarObras(); showToast('Listo, quedó registrado que no trabajaste en obra.'); }
      return;
    }
    const sel = {};
    d.obras.forEach(o => { sel[o.id] = { on: !!(o.agendada && !o.cargada), etapaId: o.etapaActual || '', tareasIds: [], horas: '', obs: '', personas: [d.yo.id], otros: '', fotos: [], enviada: false }; });
    state.parteDia = { data: d, sel, enviando: false }; state.modal = 'parte-dia';
    if (state.view !== 'obras') state.view = 'obras';
    render();
  } catch (e) { showToast(e.message); }
}
async function abrirParteDesdeUrl() {
  const q = new URLSearchParams(window.location.search), p = q.get('parte'); if (!p) return;
  const nt = q.get('nt') === '1';
  try { history.replaceState(null, '', window.location.pathname); } catch (e) {}
  if (!(currentUser() && currentUser().acceso_obras)) return;
  await abrirParteDia(p === 'hoy' ? obHoy() : p, nt);
}
function pdRender() { const m = document.querySelector('.pd-modal'); const y = m ? m.scrollTop : 0; render(); const m2 = document.querySelector('.pd-modal'); if (m2) m2.scrollTop = y; }
function pdLeer() {
  const s = state.parteDia, fm = document.getElementById('pd-form'); if (!s || !fm) return; const fd = new FormData(fm);
  Object.entries(s.sel).forEach(([oid, v]) => {
    if (!v.on) return;
    v.etapaId = fd.get('et_' + oid) || v.etapaId; v.tareasIds = fd.getAll('ta_' + oid); v.horas = fd.get('ho_' + oid) || ''; v.obs = fd.get('ob_' + oid) || '';
    v.personas = fd.getAll('pe_' + oid); v.otros = fd.get('ot_' + oid) || '';
  });
}
function pdToggle(oid) { pdLeer(); const v = state.parteDia.sel[oid]; const o = state.parteDia.data.obras.find(x => x.id === oid); if (!v || (o && o.cargada) || v.enviada) return; v.on = !v.on; pdRender(); }
function pdCambioEtapa(oid) { pdLeer(); state.parteDia.sel[oid].tareasIds = []; pdRender(); }
async function pdFotos(oid, input) { pdLeer(); const v = state.parteDia.sel[oid]; const files = Array.from(input.files || []).slice(0, Math.max(0, 12 - v.fotos.length)); input.value = ''; try { for (const f of files) v.fotos.push(await comprimirImagenParaVisita(f)); } catch (e) { showToast(e.message); } pdRender(); }
function pdQuitarFoto(oid, i) { pdLeer(); state.parteDia.sel[oid].fotos.splice(i, 1); pdRender(); }
async function pdNoTrabaje() {
  const s = state.parteDia; if (!s || s.enviando) return;
  if (!confirm(`¿Confirmás que el ${obFecha(s.data.fecha)} no trabajaste en ninguna obra?`)) return;
  try { await api('POST', '/api/obras/parte-dia', { fecha: s.data.fecha, estado: 'no_trabajo' }); pdCerrar('Listo, quedó registrado que no trabajaste en obra.'); } catch (e) { showToast(e.message); }
}
function pdCerrar(msg) { state.modal = null; state.parteDia = null; state.obrasPend = null; state.obras = null; state.obraDet = null; state.view = 'obras'; render(); if (msg) showToast(msg); }
async function pdEnviar(ev) {
  ev.preventDefault(); pdLeer(); const s = state.parteDia; if (!s || s.enviando) return false;
  const d = s.data, elegidas = d.obras.filter(o => s.sel[o.id].on && !s.sel[o.id].enviada);
  if (!elegidas.length) return showToast('Tildá al menos una obra, o tocá “Hoy no trabajé en obra”.'), false;
  for (const o of elegidas) { const v = s.sel[o.id]; if (!v.personas.length && !v.otros.trim()) return showToast(`Marcá quién fue en ${o.nombre}.`), false; }
  s.enviando = true; const btn = ev.target.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
  let fallas = 0, fotosFalla = 0;
  for (const o of elegidas) {
    const v = s.sel[o.id];
    const personas = v.personas.map(id => { const e = d.equipo.find(x => String(x.id) === String(id)); return e ? { usuarioId: e.id, nombre: e.nombre } : null; }).filter(Boolean)
      .concat(v.otros.split(',').map(x => x.trim()).filter(Boolean).map(nombre => ({ nombre })));
    try {
      let r = await api('POST', `/api/obras/${o.id}/jornadas`, { fecha: d.fecha, etapaId: v.etapaId || null, horas: v.horas, personas, tareasIds: v.tareasIds, tareasRealizadas: '', observaciones: v.obs });
      v.enviada = true;
      for (let i = 0; i < v.fotos.length; i++) { try { r = await api('POST', `/api/obras/jornadas/${r.jornadaId}/fotos`, { dataUrl: v.fotos[i] }); } catch (e) { fotosFalla++; } }
    } catch (e) { fallas++; showToast(`${o.nombre}: ${e.message}`); }
  }
  s.enviando = false;
  if (fallas) { pdRender(); return false; }
  pdCerrar(fotosFalla ? `Parte enviado, pero ${fotosFalla} foto(s) no se pudieron subir.` : '¡Parte enviado! Gracias.');
  return false;
}
function renderParteDiaModal() {
  const s = state.parteDia; if (!s) return ''; const d = s.data;
  const esHoy = d.fecha === d.hoy;
  const card = o => {
    const v = s.sel[o.id], bloq = o.cargada || v.enviada;
    const et = o.etapas.find(e => String(e.id) === String(v.etapaId)); const pend = et ? et.tareas.filter(t => !t.hecha) : [];
    const mini = v.on ? `<div class="pd-mini">
      ${o.etapas.length > 1 ? `<div class="field"><label>Etapa</label><select name="et_${o.id}" onchange="pdCambioEtapa('${o.id}')">${o.etapas.map(e => `<option value="${e.id}" ${String(v.etapaId) === String(e.id) ? 'selected' : ''}>${escapeHtml(e.nombre)}</option>`).join('')}</select></div>` : o.etapas.length ? `<input type="hidden" name="et_${o.id}" value="${o.etapas[0].id}">` : ''}
      ${pend.length ? `<div class="field"><label>¿Qué terminaste?</label><div class="ob-picks col">${pend.map(t => `<label class="ob-pick"><input type="checkbox" name="ta_${o.id}" value="${t.id}" ${v.tareasIds.includes(t.id) ? 'checked' : ''}><span>${escapeHtml(t.texto)}</span></label>`).join('')}</div></div>` : ''}
      <div class="field"><label>Horas trabajadas</label><input type="number" name="ho_${o.id}" min="0" max="24" step="0.25" value="${escapeHtml(String(v.horas))}" placeholder="Ej: 4"></div>
      <div class="field"><label>Con quién</label><div class="ob-picks">${d.equipo.map(u => `<label class="ob-pick"><input type="checkbox" name="pe_${o.id}" value="${u.id}" ${v.personas.map(String).includes(String(u.id)) ? 'checked' : ''}><span>${escapeHtml(u.nombre)}</span></label>`).join('')}</div><input name="ot_${o.id}" value="${escapeHtml(v.otros)}" placeholder="Otra persona (si fue alguien más)" style="margin-top:8px"></div>
      <div class="field"><label>Observaciones (opcional)</label><textarea name="ob_${o.id}" rows="2" maxlength="4000" placeholder="Pendientes, problemas, lo que faltó…">${escapeHtml(v.obs)}</textarea></div>
      <div class="field"><label>Fotos (${v.fotos.length}/12)</label><div class="ob-thumbs edit">${v.fotos.map((src, i) => `<div class="ob-th"><img src="${src}" alt="Foto"><button type="button" onclick="pdQuitarFoto('${o.id}',${i})" aria-label="Quitar">${iconoLucide('x')}</button></div>`).join('')}${v.fotos.length < 12 ? `<label class="ob-th add">${iconoLucide('camera')}<span>Agregar</span><input type="file" accept="image/*" multiple hidden onchange="pdFotos('${o.id}',this)"></label>` : ''}</div></div></div>` : '';
    return `<div class="pd-card ${v.on ? 'on' : ''} ${bloq ? 'done' : ''}"><div class="pd-head" onclick="pdToggle('${o.id}')"><span class="pd-chk">${iconoLucide('check')}</span>
      <div class="pd-t"><b>${escapeHtml(o.nombre)}</b><small>${bloq ? 'Parte ya cargado' : (o.etapas.find(e => String(e.id) === String(o.etapaActual)) || {}).nombre ? 'Etapa: ' + escapeHtml(o.etapas.find(e => String(e.id) === String(o.etapaActual)).nombre) : escapeHtml(o.cliente)}</small></div>
      ${o.agendada && !bloq ? '<span class="ob-estado ob-e-planificada">Agendada</span>' : bloq ? `<span class="ob-estado ob-e-terminada">Cargado</span>` : ''}</div>${mini}</div>`;
  };
  const n = d.obras.filter(o => s.sel[o.id].on && !s.sel[o.id].enviada).length;
  return `<div class="modal-backdrop"><div class="modal ob-modal pd-modal"><h2>Parte ${esHoy ? 'de hoy' : 'del ' + obFecha(d.fecha, true)}</h2>
    <p class="sub">${esHoy ? obFecha(d.fecha) + ' · ' : ''}¿A cuáles obras fuiste? Tildá y completá.</p>
    ${d.estado === 'no_trabajo' ? '<div class="ob-notas">Habías marcado que este día no trabajaste en obra. Si cargás un parte, se corrige solo.</div>' : ''}
    <form id="pd-form" onsubmit="return pdEnviar(event)">
      ${d.obras.length ? d.obras.map(card).join('') : '<div class="empty-state">No hay obras activas para cargar.</div>'}
      <div class="modal-actions pd-acc"><button type="button" class="btn btn-ghost" onclick="state.parteDia=null;closeModal()">Más tarde</button><button type="submit" class="btn btn-primary rm-ok">${iconoLucide('check')} Enviar parte${n ? ` (${n})` : ''}</button></div>
      ${d.estado !== 'trabajo' ? `<button type="button" class="btn btn-ghost pd-nt" onclick="pdNoTrabaje()">Hoy no trabajé en obra</button>`.replace('Hoy no', esHoy ? 'Hoy no' : 'Ese día no') : ''}</form></div></div>`;
}
/* Agenda opcional */
async function agAbrir(fecha) {
  try {
    const d = await api('GET', '/api/obras/agenda' + (fecha ? '?fecha=' + fecha : ''));
    const sel = {}; d.usuarios.forEach(u => { sel[u.id] = (d.asignaciones[u.id] || []).map(String); });
    state.agendaForm = { ...d, sel }; state.modal = 'obra-agenda'; render();
  } catch (e) { showToast(e.message); }
}
function agFecha(v) { if (v) agAbrir(v); }
function agToggle(uid, oid) { const s = state.agendaForm.sel; const l = s[uid] || (s[uid] = []); const i = l.indexOf(oid); if (i >= 0) l.splice(i, 1); else l.push(oid); const m = document.querySelector('.ag-modal'); const y = m ? m.scrollTop : 0; render(); const m2 = document.querySelector('.ag-modal'); if (m2) m2.scrollTop = y; }
async function agGuardar() {
  const f = state.agendaForm; if (!f) return;
  try { await api('PUT', '/api/obras/agenda', { fecha: f.fecha, asignaciones: f.sel }); state.modal = null; state.agendaForm = null; render(); showToast('Agenda guardada.'); } catch (e) { showToast(e.message); }
}
function renderAgendaModal() {
  const f = state.agendaForm; if (!f) return '';
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal ob-modal ag-modal"><h2>Agenda</h2>
    <p class="sub">Opcional. Marcá a qué obras va cada uno en esa fecha: el parte del día les llega con esas obras ya tildadas. Si no cargás nada, cada uno elige al cierre.</p>
    <div class="field"><label>Fecha</label><input type="date" value="${f.fecha}" min="${obHoy()}" onchange="agFecha(this.value)"></div>
    ${f.usuarios.length ? f.usuarios.map(u => `<div class="pd-card on"><div class="pd-t" style="padding:10px 12px"><b>${escapeHtml(u.nombre)}</b>${u.tiene_telegram ? '' : '<small style="color:var(--stamp-amber)">Sin Telegram vinculado: no recibe los avisos</small>'}</div>
      <div class="chips" style="padding:0 12px 12px">${f.obras.length ? f.obras.map(o => `<button type="button" class="chip ${(f.sel[u.id] || []).includes(String(o.id)) ? 'on' : ''}" onclick="agToggle('${u.id}','${o.id}')">${escapeHtml(o.nombre)}</button>`).join('') : '<small>No hay obras activas.</small>'}</div></div>`).join('') : '<div class="empty-state">Ningún usuario tiene acceso a Obras todavía.</div>'}
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="button" class="btn btn-primary" onclick="agGuardar()">Guardar agenda</button></div></div></div>`;
}
/* Alcance */
function obAlcanceAbrir() { state.alcanceForm = { texto: '', limpiar: false }; state.modal = 'obra-alcance'; render(); }
async function obAlcanceGuardar(ev) {
  ev.preventDefault(); const fd = new FormData(ev.target); const texto = fd.get('texto');
  if (!texto.trim()) return showToast('Pegá al menos una línea del alcance.'), false;
  try { const d = await api('POST', `/api/obras/${state.obraId}/alcance`, { texto, limpiarVacias: fd.get('limpiar') === 'on' }); obActualizar(d); state.modal = null; obRender(); showToast(`Se agregaron ${d.alcanceCreado.etapas} etapa(s) y ${d.alcanceCreado.tareas} tarea(s).`); } catch (e) { showToast(e.message); }
  return false;
}
function renderAlcanceModal() {
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal ob-modal"><h2>Cargar alcance de la cotización</h2>
    <p class="sub">Pegá una línea por tarea. Una línea en MAYÚSCULAS abre una etapa nueva. Lo que ya existe no se duplica.</p>
    <form onsubmit="return obAlcanceGuardar(event)"><div class="field"><textarea name="texto" rows="10" placeholder="CANALIZACIÓN&#10;Tendido de caño 1° a 3° piso&#10;Cajas de paso en cada piso&#10;CABLEADO&#10;Cable UTP Cat6 a 8 cámaras"></textarea></div>
    <label class="ob-pick" style="margin-bottom:12px"><input type="checkbox" name="limpiar"><span>Quitar las etapas vacías que no figuren en el alcance</span></label>
    <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Crear etapas y tareas</button></div></form></div></div>`;
}
/* Tablero */
function renderObrasPendientes() {
  const p = state.obrasPend; if (!p) return '';
  const gest = esGestorObras(), hoy = obHoy();
  if (!gest) {
    if (!p.atrasados.length) return '';
    return `<div class="ob-sec"><h3>Tus partes pendientes</h3></div><div class="ob-jors" style="margin-bottom:18px">${p.atrasados.map(x => `<div class="ob-pend"><div style="flex:1"><b>${obFecha(x.fecha)}</b><br><small>Parte del día sin cargar</small></div><button class="btn btn-primary sm" onclick="abrirParteDia('${x.fecha}')">Completar parte</button></div>`).join('')}</div>`;
  }
  const chip = x => x.estado === 'trabajo' ? '<span class="ob-estado ob-e-terminada">Cargó parte</span>' : x.estado === 'no_trabajo' ? '<span class="ob-estado ob-e-planificada">No trabajó en obra</span>' : x.estado === 'espera' ? '<span class="ob-estado ob-e-planificada">Aún no es la hora</span>' : `<span class="ob-estado ob-e-anulado">Sin respuesta${x.avisos ? ' · avisado' : ''}</span>`;
  const filas = p.personas.map(x => `<div class="ob-pend ${x.estado === 'pendiente' ? '' : 'a ok'}"><div style="flex:1"><b>${escapeHtml(x.nombre)}</b> ${chip(x)}<br><small>${x.obras.length ? x.obras.map(escapeHtml).join(' · ') : (x.tiene_telegram ? '—' : 'Sin Telegram vinculado: no recibe los avisos')}</small></div></div>`).join('');
  const resp = p.personas.filter(x => x.estado === 'trabajo' || x.estado === 'no_trabajo').length;
  return `<div class="ob-sec"><h3>Partes de hoy</h3><small>${p.personas.length ? `${resp} de ${p.personas.length} respondieron` : ''}</small></div><div class="ob-jors" style="margin-bottom:18px">
    ${filas || '<div class="empty-state">Ningún instalador tiene acceso a Obras todavía. Habilitalo desde Usuarios.</div>'}
    ${p.atrasados.map(x => `<div class="ob-pend"><div style="flex:1"><b>${escapeHtml(x.nombre)}</b> <span class="ob-estado ob-e-anulado">Sin parte del ${obFecha(x.fecha, true)}</span></div></div>`).join('')}
    ${p.sinMovimiento.map(o => `<div class="ob-pend a" onclick="abrirObra('${o.id}')" style="cursor:pointer"><div style="flex:1"><b>${escapeHtml(o.nombre)}</b> <span class="ob-estado ob-e-pausada">${o.dias} días sin movimiento</span></div></div>`).join('')}</div>`;
}
function renderActiveModal() {
  if (state.modal === 'obra-agenda') return renderAgendaModal();
  if (state.modal === 'obra-alcance') return renderAlcanceModal();
  if (state.modal === 'parte-dia') return renderParteDiaModal();
  if (state.modal === 'obra-remito') return renderRemitoModal();
  if (state.modal === 'obra-remito-ver') return renderRemitoVerModal();
  if (state.modal === 'obra-form') return renderObraFormModal();
  if (state.modal === 'obra-texto') return renderObraTextoModal();
  if (state.modal === 'obra-jornada') return renderJornadaFormModal();
  if (state.modal === 'obra-jornada-ver') return renderJornadaVerModal();
  if (state.modal === 'obra-foto') return renderObraFotoModal();
  if (state.modal === 'nuevo-correo') return renderNuevoCorreoModal();
  if (state.modal === 'nueva-respuesta' || state.modal === 'editar-respuesta') return renderRespuestaModal();
  if (state.modal === 'nuevo-grupo' || state.modal === 'editar-grupo') return renderGrupoModal();
  if (state.modal === 'importar-clientes') return renderImportarClientesModal();
  if (state.modal === 'menu-movil') return renderMenuMovilModal();
  if (state.modal === 'menu-dep-tecnico') return renderMenuDepTecnicoModal();
  if (state.modal === 'menu-documentos') return renderMenuDocumentosModal();
  if (state.modal === 'menu-config') return renderMenuConfigModal();
  if (state.modal === 'menu-cliente') return renderMenuClienteModal();
  if (state.modal === 'filtros-movil') return renderFiltrosMovilModal();
  if (state.modal === 'contrato-mantenimiento') return renderContratoMantenimientoModal();
  if (state.modal === 'plantilla-mantenimiento') return renderPlantillaMantenimientoModal();
  if (state.modal === 'nueva-automatizacion' || state.modal === 'editar-automatizacion') return renderAutomatizacionModal();
  if (state.modal === 'editar-usuario') return renderEditarUsuarioModal();
  if (state.modal === 'nuevo-usuario') return renderNuevoUsuarioModal();
  if (state.modal === 'nuevo-documento' || state.modal === 'editar-documento') return renderDocumentoModal();
  if (state.modal === 'agendar-servicio') return renderAgendarServicioModal();
  if (state.modal === 'detalle-cita') return renderDetalleCitaModal();
  if (state.modal === 'dia-calendario') return renderDiaCalendarioModal();
  if (state.modal === 'detalle-mantenimiento-proyectado') return renderDetalleMantenimientoProyectadoModal();
  if (state.modal === 'detalle-servicio-tecnico') return renderDetalleServicioTecnicoModal();
  if (state.modal === 'nuevo-servicio-tecnico') return renderNuevoServicioTecnicoModal();
  if (state.modal === 'catalogo-costo') return renderCatalogoCostoModal();
  if (state.modal === 'nuevo-ticket-cliente') return renderNuevoTicketClienteModal();
  if (state.modal === 'nuevo-documento-edificio') return renderNuevoDocumentoEdificioModal();
  if (state.modal === 'nuevo-proveedor') return renderNuevoProveedorModal();
  if (state.modal === 'nuevo-proveedor-cliente') return renderNuevoProveedorClienteModal();
  if (state.modal === 'fusionar-ticket') return renderFusionarTicketModal();
  if (state.modal === 'nueva-subcategoria') return renderNuevaSubcategoriaModal();
  if (state.modal === 'firma-servicio') return renderModalFirmaServicio();
  if (state.modal === 'reprogramar-servicio') return renderReprogramarServicioModal();
  if (state.modal === 'marcar-pago-servicio') return renderMarcarPagoServicioModal();
  if (state.modal === 'reporte-mensual-servicios') return renderReporteMensualServiciosModal();
  if (state.modal === 'detalle-reserva-calendario') return renderDetalleReservaCalendarioModal();
  if (state.modal === 'reprogramar-reserva') return renderReprogramarReservaModal();
  if (state.modal === 'historial-automatizacion') return renderHistorialAutomatizacionModal();
  if (state.modal === 'tags-entregar') return renderTagsEntregarModal();
  if (state.modal === 'tags-editar-pedido') return renderTagsEditarPedidoModal();
  return '';
}
function renderDocumentoModal() {
  const editing = state.modal === 'editar-documento';
  const d = editing ? cache.documentosLegales.find(x => x.id === state.editDocumentoId) : null;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal" style="max-width:640px;">
    <h2>${editing ? 'Editar documento' : 'Nuevo documento'}</h2>
    <p class="sub">Este texto se le muestra al cliente para que lo lea y acepte con firma electrónica al responder un ticket.</p>
    <form onsubmit="return submitDocumento(event)">
      <div class="field"><label>Nombre</label><input name="nombre" value="${d ? escapeHtml(d.nombre) : ''}" placeholder="Ej: Descargo de Responsabilidad — Entrega de grabaciones CCTV" required></div>
      <div class="field"><label>Contenido</label><textarea name="texto" style="min-height:260px;" required>${d ? escapeHtml(d.texto) : ''}</textarea></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:16px;"><input type="checkbox" name="activo" ${!d || d.activo ? 'checked' : ''}> Documento activo (disponible para elegir al responder)</label>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">${editing ? 'Guardar cambios' : 'Crear documento'}</button></div>
    </form>
  </div></div>`;
}

function renderAceptacionesTicket(t) {
  const lista = t.aceptaciones || [];
  if (!lista.length) return '';
  return `<div class="card" style="margin-bottom:18px;">
    <div style="font-weight:600;font-size:13.5px;margin-bottom:10px;">Documentos enviados para firma</div>
    ${lista.map(a => {
      if (a.estado === 'aceptado') {
        const fecha = fmtDateTime(a.fecha_aceptacion);
        return `<div style="padding:10px 0;border-bottom:1px dashed var(--line-strong);">
          <div><span class="tag tag-resuelto">✅ Aceptado</span> <strong>${escapeHtml(a.documento_nombre)}</strong></div>
          <div class="hint-text" style="margin-top:6px;">Firmado por <strong>${escapeHtml(a.nombre_solicitante || '')}</strong> el ${fecha} · IP: ${escapeHtml(a.ip_aceptante || '—')}</div>
          ${a.motivo_solicitud ? `<div class="hint-text">Motivo: ${escapeHtml(a.motivo_solicitud)}</div>` : ''}
          ${a.descripcion_material ? `<div class="hint-text">Material: ${escapeHtml(a.descripcion_material)}</div>` : ''}
        </div>`;
      }
      return `<div style="padding:10px 0;border-bottom:1px dashed var(--line-strong);">
        <div><span class="tag tag-en-progreso">⏳ Pendiente</span> <strong>${escapeHtml(a.documento_nombre)}</strong></div>
        <div class="hint-text" style="margin-top:6px;">Todavía no fue aceptado por el cliente.</div>
      </div>`;
    }).join('')}
  </div>`;
}

function renderNuevoTicketClienteModal() {
  const multiEdificio = cache.edificiosCliente.length > 1;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Nuevo ticket</h2><p class="sub">Contanos qué necesitás y, si hace falta, adjuntá fotos o un video.</p>
    <form onsubmit="return submitNuevoTicketCliente(event)">
      ${multiEdificio ? `<div class="field"><label>Edificio</label><select name="edificioClienteId" required><option value="" disabled selected>Elegí para qué edificio es</option>${cache.edificiosCliente.map(e => `<option value="${e.id}">${escapeHtml(e.nombre)}</option>`).join('')}</select></div>` : ''}
      <div class="field"><label>Asunto</label><input name="asunto" placeholder="Ej: Cámara del garage sin imagen" required></div>
      <div class="field"><label>Descripción</label><textarea name="cuerpo" placeholder="Contanos con el mayor detalle posible qué está pasando…" required></textarea></div>
      <div class="field"><label>Adjuntar fotos o video (opcional)</label><input type="file" multiple accept="image/*,video/*,application/pdf" onchange="addPendingAttachments(this)"><div class="hint-text">Imágenes, PDF o video, máx. 20 MB.</div><div id="pending-attachments">${renderPendingChips()}</div></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Crear ticket</button></div>
    </form></div></div>`;
}
function renderNuevoCorreoModal() {
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>Simular correo entrante</h2><p class="sub">Crea un ticket nuevo como si llegara a ${cache.configuracion.casillaEmail ? `<strong>${escapeHtml(cache.configuracion.casillaEmail)}</strong>` : 'la casilla de soporte'}.</p>
    <form onsubmit="return submitNuevoCorreo(event)">
      <div class="field-row"><div class="field"><label>Nombre del remitente</label><input name="remitenteNombre" required></div><div class="field"><label>Correo del remitente</label><input name="remitenteEmail" type="email" required></div></div>
      <div class="field"><label>Asunto</label><input name="asunto" required></div>
      <div class="field"><label>Mensaje</label><textarea name="cuerpo" required></textarea></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">Crear ticket</button></div>
    </form></div></div>`;
}
function renderRespuestaModal() {
  const editing = state.modal === 'editar-respuesta';
  const c = editing ? cache.respuestas.find(x => x.id === state.editRespuestaId) : null;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>${editing ? 'Editar respuesta' : 'Nueva respuesta predefinida'}</h2>
    <form onsubmit="return submitRespuesta(event)">
      <div class="field"><label>Título</label><input name="titulo" value="${c ? escapeHtml(c.titulo) : ''}" required></div>
      <div class="field"><label>Contenido</label><textarea name="cuerpo" required>${c ? escapeHtml(c.cuerpo) : ''}</textarea></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">${editing ? 'Guardar cambios' : 'Crear respuesta'}</button></div>
    </form></div></div>`;
}
// Qué puede elegirse como "padre" (Administrado por) depende del Rol elegido: un Apartamento cuelga
// de un Edificio, y cualquier otro rol (Edificio, etc.) cuelga de una Administración. Se usa tanto
// para armar el select la primera vez como para recalcularlo cuando cambia el Rol (onchange), así
// nunca se mezclan edificios y administraciones en la misma lista.
function opcionesAdministradoPorHtml(rolSeleccionado, excludeId, selectedId) {
  const rolPadre = rolSeleccionado === 'Apartamento' ? 'Edificio' : 'Administración';
  const candidatos = cache.clientes.filter(c => c.rolCliente === rolPadre && c.id !== excludeId);
  const vacio = rolSeleccionado === 'Apartamento' ? 'Ninguno (no depende de un edificio)' : 'Ninguno (cliente independiente)';
  return `<option value="">${vacio}</option>${candidatos.map(c => `<option value="${c.id}" ${selectedId === c.id ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`).join('')}`;
}
function actualizarAdministradoPorSegunRol() {
  const rolSelect = document.getElementById('grupo-rol-select');
  const administradoSelect = document.getElementById('grupo-administrado-por-select');
  if (!rolSelect || !administradoSelect) return;
  administradoSelect.innerHTML = opcionesAdministradoPorHtml(rolSelect.value, state.editGrupoId, null);
}
// Carga por lote de clientes desde la planilla Excel: se lee el archivo en el navegador (a base64,
// igual que las otras subidas de archivos del sistema) y el servidor hace el parseo e inserta uno
// por uno, en el orden de las filas — así un edificio puede quedar "Administrado por" una
// administración que esté en una fila anterior de la misma planilla.
function openImportarClientesModal() {
  state.modal = 'importar-clientes';
  state.importarClientesResultado = null;
  state.importarClientesCargando = false;
  render();
}
function onImportarClientesArchivoChange(input) {
  state.importarClientesArchivoNombre = input.files && input.files[0] ? input.files[0].name : '';
}
async function submitImportarClientes(ev) {
  ev.preventDefault();
  const input = document.getElementById('importar-clientes-archivo');
  const file = input && input.files && input.files[0];
  if (!file) { showToast('Elegí un archivo primero.'); return false; }
  state.importarClientesCargando = true;
  render();
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const resultado = await api('POST', '/api/clientes/importar', { archivo: dataUrl });
    state.importarClientesResultado = resultado;
    cache.clientes = (await api('GET', '/api/clientes')).map(c => ({ id: c.id, nombre: c.nombre, direccion: c.direccion, telefono: c.telefono, correo: c.correo, correoInformes: c.correo_informes, rol: c.rol, contactoNombre: c.contacto_nombre, rolCliente: c.rol_cliente, tienePortal: c.tiene_portal, administradoPorId: c.administrado_por_id, administradoPorNombre: c.administrado_por_nombre, esMantenimiento: c.es_mantenimiento, tieneApiKey: c.tiene_api_key }));
  } catch (e) { showToast(e.message); }
  state.importarClientesCargando = false;
  render();
  return false;
}
function renderImportarClientesModal() {
  const r = state.importarClientesResultado;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>📥 Importar clientes desde Excel</h2>
    <p class="sub">Subí la planilla ya completa (misma que la plantilla que se les da). Un cliente con el mismo nombre que uno ya cargado se omite, no se duplica.</p>
    ${!r ? `
    <form onsubmit="return submitImportarClientes(event)">
      <div class="field"><label>Archivo (.xlsx)</label>
        <input type="file" id="importar-clientes-archivo" accept=".xlsx" onchange="onImportarClientesArchivoChange(this)" required></div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button>
        <button type="submit" class="btn btn-primary" ${state.importarClientesCargando ? 'disabled' : ''}>${state.importarClientesCargando ? 'Importando…' : 'Importar'}</button></div>
    </form>` : `
    <div style="margin-bottom:14px;">
      <div style="font-weight:600;color:var(--stamp-green);margin-bottom:6px;">✅ ${r.creados.length} cliente${r.creados.length === 1 ? '' : 's'} creado${r.creados.length === 1 ? '' : 's'}</div>
      ${r.creados.length ? `<div class="hint-text">${r.creados.map(escapeHtml).join(', ')}</div>` : ''}
    </div>
    ${r.omitidos.length ? `<div style="margin-bottom:14px;">
      <div style="font-weight:600;margin-bottom:6px;">⏭️ ${r.omitidos.length} omitido${r.omitidos.length === 1 ? '' : 's'}</div>
      <div class="hint-text">${r.omitidos.map(o => `${escapeHtml(o.nombre)} — ${escapeHtml(o.motivo)}`).join('<br>')}</div>
    </div>` : ''}
    ${r.administradorNoEncontrado.length ? `<div style="margin-bottom:14px;">
      <div style="font-weight:600;color:#b8860b;margin-bottom:6px;">⚠️ ${r.administradorNoEncontrado.length} sin poder vincular "Administrado por"</div>
      <div class="hint-text">${r.administradorNoEncontrado.map(a => `${escapeHtml(a.nombre)}: no se encontró "${escapeHtml(a.buscado)}" — se creó sin ese vínculo, se puede asignar a mano editando el cliente.`).join('<br>')}</div>
    </div>` : ''}
    <div class="modal-actions"><button type="button" class="btn btn-primary" onclick="closeModal(); render();">Listo</button></div>
    `}
  </div></div>`;
}
// ---- Clave API (integración con Convive): solo lectura, se pide al servidor recién al tocar Mostrar/Copiar ----
const apiKeyTmp = {};
function apiKeyBloqueHtml(g) {
  const id = escapeHtml(g.id);
  const titulo = '<div style="font-weight:700;font-size:13px;margin-bottom:8px;">🔑 Clave API (integración con Convive)</div>';
  if (!g.tieneApiKey) {
    return `${titulo}<div class="hint-text" style="margin-bottom:10px;">Este cliente todavía no tiene clave API.</div>
      <button type="button" class="btn btn-primary" id="apikey-generar-btn" onclick="apiKeyGenerar('${id}')">✨ Generar clave</button>`;
  }
  return `${titulo}<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <div id="apikey-valor" style="flex:1;min-width:160px;font-family:'IBM Plex Mono',monospace;font-size:14px;border:1px solid var(--line-strong);border-radius:10px;padding:10px 12px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;letter-spacing:1px;">••••••••••••••••••••</div>
      <button type="button" class="btn btn-ghost" id="apikey-mostrar-btn" onclick="apiKeyMostrar('${id}')">👁 Mostrar</button>
      <button type="button" class="btn btn-primary" id="apikey-copiar-btn" onclick="apiKeyCopiar('${id}')">📋 Copiar</button></div>
    <div class="hint-text" style="margin-top:8px;">Solo lectura. Copiala y pegala en Convive al dar de alta esta Administración. Tratala como una contraseña.</div>`;
}
async function apiKeyObtener(id) {
  if (apiKeyTmp[id]) return apiKeyTmp[id];
  const r = await api('GET', `/api/clientes/${id}/api-key`);
  if (!r.apiKey) throw new Error('Este cliente no tiene clave API.');
  apiKeyTmp[id] = r.apiKey;
  return r.apiKey;
}
async function apiKeyMostrar(id) {
  const valor = document.getElementById('apikey-valor');
  const btn = document.getElementById('apikey-mostrar-btn');
  if (!valor || !btn) return;
  try {
    if (btn.dataset.visible === '1') {
      valor.textContent = '••••••••••••••••••••';
      btn.dataset.visible = '0'; btn.textContent = '👁 Mostrar';
      return;
    }
    valor.textContent = await apiKeyObtener(id);
    btn.dataset.visible = '1'; btn.textContent = '🙈 Ocultar';
  } catch (e) { valor.textContent = e.message; }
}
async function apiKeyCopiar(id) {
  const btn = document.getElementById('apikey-copiar-btn');
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(await apiKeyObtener(id));
    btn.textContent = '✅ Copiada';
  } catch (e) { btn.textContent = '⚠️ No se pudo copiar'; }
  setTimeout(() => { if (btn.isConnected) btn.textContent = '📋 Copiar'; }, 2000);
}
async function apiKeyGenerar(id) {
  const btn = document.getElementById('apikey-generar-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Generando…'; }
  try {
    const r = await api('POST', `/api/clientes/${id}/api-key`);
    apiKeyTmp[id] = r.apiKey;
    const g = cache.clientes.find(x => x.id === id);
    if (g) g.tieneApiKey = true;
    const bloque = document.getElementById('apikey-bloque');
    if (bloque && g) bloque.innerHTML = apiKeyBloqueHtml(g);
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '✨ Generar clave'; }
    alert(e.message);
  }
}
function renderGrupoModal() {
  const editing = state.modal === 'editar-grupo';
  const g = editing ? cache.clientes.find(x => x.id === state.editGrupoId) : null;
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">
    <h2>${editing ? 'Editar cliente' : 'Nuevo cliente'}</h2>
    <form onsubmit="return submitGrupo(event)">
      <div class="field"><label>Nombre de cliente</label><input name="nombre" value="${g ? escapeHtml(g.nombre) : ''}" required></div>
      <div class="field"><label>Dirección</label><input name="direccion" value="${g ? escapeHtml(g.direccion || '') : ''}"></div>
      <div class="field"><label>Correo electrónico</label><input name="correo" type="email" value="${g ? escapeHtml(g.correo || '') : ''}"></div>
      <div class="field"><label>Correo para informes (opcional)</label><input name="correoInformes" type="email" placeholder="Se usa el de arriba si lo dejás en blanco" value="${g ? escapeHtml(g.correoInformes || '') : ''}">
        <div class="hint-text">A esta casilla se mandan los informes y notificaciones (ej: la orden de mantenimiento) si el cliente quiere que le lleguen a otro lado que no sea el correo de arriba.</div></div>
      <div class="field"><label>Rol</label><select name="rolCliente" id="grupo-rol-select" onchange="actualizarAdministradoPorSegunRol()"><option value="" ${!g || !g.rolCliente ? 'selected' : ''}>Sin especificar</option>${CAT.ROLES_CLIENTE.map(r => `<option value="${r}" ${g && g.rolCliente === r ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
      <div class="field"><label>Administrado por</label>
        <select name="administradoPorId" id="grupo-administrado-por-select">${opcionesAdministradoPorHtml(g ? g.rolCliente : '', g ? g.id : null, g ? g.administradoPorId : null)}</select>
        <div class="hint-text">Si este cliente es un edificio que gestiona una administración, elegila acá; si es un apartamento, elegí a qué edificio pertenece. La lista cambia según el Rol de arriba.</div></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin:12px 0 4px;padding-top:12px;border-top:1px dashed var(--line-strong);"><input type="checkbox" name="esMantenimiento" ${g && g.esMantenimiento ? 'checked' : ''}> 🔧 Cliente de mantenimiento</label>
      <div class="hint-text" style="margin-bottom:8px;">Tiene un contrato de visitas periódicas de mantenimiento (se configura desde la ficha del cliente una vez creado).</div>
      <div class="field-row"><div class="field"><label>Teléfono</label><input name="telefono" value="${g ? escapeHtml(g.telefono || '') : ''}"></div><div class="field"><label>Nombre</label><input name="contactoNombre" placeholder="Quién atiende ese número" value="${g ? escapeHtml(g.contactoNombre || '') : ''}"></div></div>
      <div class="field" style="margin-top:6px;padding-top:14px;border-top:1px dashed var(--line-strong);"><label>Acceso al portal (contraseña)</label>
        <input name="portalPassword" type="password" placeholder="${editing ? 'Dejar en blanco para no cambiarla' : 'Definí una contraseña de acceso'}" autocomplete="new-password">
        <div class="hint-text">Con el correo de arriba y esta contraseña, el cliente entra al portal a ver sus tickets.</div></div>
      ${editing && g && g.rolCliente === 'Administración' ? `<div id="apikey-bloque" style="margin-top:16px;padding:14px;border:1px dashed var(--line-strong);border-radius:12px;">${apiKeyBloqueHtml(g)}</div>` : ''}
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">${editing ? 'Guardar cambios' : 'Crear cliente'}</button></div>
    </form></div></div>`;
}
function renderAutomatizacionModal() {
  const editing = state.modal === 'editar-automatizacion';
  const a = editing ? cache.automatizaciones.find(x => x.id === state.editAutomatizacionId) : null;
  if (!cache.respuestas.length) {
    return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal"><h2>Necesitás una respuesta predefinida primero</h2>
      <p class="sub">Creá al menos una en "Respuestas" antes de armar la cadena.</p><div class="modal-actions"><button type="button" class="btn btn-primary" onclick="closeModal()">Entendido</button></div></div></div>`;
  }
  return `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal" style="max-width:560px;">
    <h2>${editing ? 'Editar automatización' : 'Nueva automatización'}</h2>
    <p class="sub">Cada paso responde solo, espera la próxima respuesta del cliente y ahí se dispara el siguiente.</p>
    <form onsubmit="return submitAutomatizacion(event)">
      <div class="field"><label>Nombre</label><input name="nombre" value="${a ? escapeHtml(a.nombre) : (state.duplicarNombreBase ? escapeHtml(state.duplicarNombreBase + ' (copia)') : '')}" required></div>
      <div id="pasos-container">${renderPasosEditor()}</div>
      <button type="button" class="btn btn-ghost btn-block" style="margin-bottom:16px;" onclick="agregarPasoEditor()">+ Agregar paso a la cadena</button>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:16px;"><input type="checkbox" name="activo" ${!a || a.activo ? 'checked' : ''}> Automatización activa</label>
      <div style="border-top:1px dashed var(--line-strong);padding-top:12px;margin-bottom:16px;">
        <div class="field" style="margin-bottom:8px;"><label>Probar con este texto</label><textarea id="automatizacion-texto-prueba" rows="2" placeholder="Pegá acá un mensaje de ejemplo del cliente para ver qué paso dispararía"></textarea></div>
        <button type="button" class="btn btn-ghost" onclick="probarAutomatizacionTexto()">🧪 Probar</button>
        <div id="automatizacion-resultado-prueba" style="margin-top:8px;"></div>
      </div>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" onclick="closeModal()">Cancelar</button><button type="submit" class="btn btn-primary">${editing ? 'Guardar cambios' : 'Crear automatización'}</button></div>
    </form></div></div>`;
}
// Simula, sin guardar nada ni mandar nada real, si el texto ingresado dispararía alguno de los
// pasos que se están editando ahora mismo (mismo criterio de coincidencia que usa el servidor:
// "cualquier respuesta" o que el texto contenga alguna de las palabras clave).
function probarAutomatizacionTexto() {
  const resultadoEl = document.getElementById('automatizacion-resultado-prueba');
  if (!resultadoEl) return;
  const texto = document.getElementById('automatizacion-texto-prueba').value.trim();
  if (!texto) { resultadoEl.innerHTML = `<div class="hint-text">Escribí un texto de prueba primero.</div>`; return; }
  const low = texto.toLowerCase();
  const pasos = leerPasosDesdeDom();
  const coincide = p => p.matchAny || (p.palabras || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).some(w => low.includes(w));
  let html;
  if (pasos[0] && coincide(pasos[0])) {
    html = `<div class="hint-text" style="color:var(--brand);font-weight:600;">✅ El Paso 1 se dispararía (es el que arranca la automatización con un ticket nuevo o sin cadena activa).</div>`;
  } else {
    html = `<div class="hint-text">❌ El Paso 1 no se dispararía con este texto como primer mensaje.</div>`;
  }
  const otros = pasos.slice(1).map((p, i) => coincide(p) ? `Paso ${i + 2}` : null).filter(Boolean);
  if (otros.length) html += `<div class="hint-text" style="margin-top:4px;">Si un ticket ya estuviera esperando ese paso, este texto también coincidiría con: ${otros.join(', ')}.</div>`;
  resultadoEl.innerHTML = html;
}

/* ---------------- Portal de cliente ---------------- */

function navItemsCliente(activeView, corto) {
  const items = [
    { v: 'cliente-dashboard', label: corto ? 'Tickets' : 'Mis tickets', ico: iconoLucide('inbox') },
    { v: 'cliente-documentos', label: 'Documentos', ico: iconoLucide('folder-open') },
    // Por ahora solo lo ve una cuenta con rol "Administración" (puede cargar proveedores para los
    // edificios que administra).
    ...(cache.perfilCliente && cache.perfilCliente.rol_cliente === 'Administración' ? [{ v: 'cliente-proveedores', label: corto ? 'Proveedores' : 'Proveedores y Servicios', ico: iconoLucide('wrench') }] : []),
    { v: 'cliente-perfil', label: corto ? 'Perfil' : 'Mi perfil', ico: iconoLucide('user') }
  ];
  const activo = (v) => v === activeView || (v === 'cliente-dashboard' && activeView === 'cliente-ticket');
  return items.map(it => `<button class="nav-btn ${activo(it.v) ? 'active' : ''}" onclick="goCliente('${it.v}')"><span class="ico">${it.ico}</span><span>${it.label}</span></button>`).join('');
}
function renderClientShell(inner) {
  const g = currentGrupo();
  return `<div class="shell ${state.view === 'cliente-ticket' ? 'cp-ticket' : ''}">
    <aside class="sidebar"><div class="brand-mark">${logoSvg('white')}<span class="name">Sistema de Tickets</span></div>
      <nav>${navItemsCliente(state.view)}</nav>
      <div class="sidebar-foot"><div class="who"><strong>${escapeHtml(g.nombre)}</strong>Portal de cliente</div><button class="nav-btn" onclick="logout()"><span class="ico">&#8630;</span><span>Cerrar sesión</span></button></div>
    </aside>
    <div class="main"><div class="topbar">${state.view !== 'cliente-dashboard' && state.view !== 'dashboard' ? `<button class="nav-btn" style="color:#fff;width:34px;height:34px;padding:0;flex:none;justify-content:center;border-radius:50%;background:rgba(255,255,255,.14);margin-right:10px;" onclick="volverAtras()" title="Volver" aria-label="Volver"><span style="font-size:19px;line-height:1;">&#8592;</span></button>` : ''}<div class="brand-mark">${logoSvg('white')}<span class="name">Sistema de Tickets</span></div><button class="nav-btn" style="color:#fff" onclick="logout()">Salir</button></div>
      <div class="content">${inner}</div>
      <div class="bottomnav">${navItemsCliente(state.view, true)}</div>
    </div></div>
  ${renderActiveModal()}
  ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}`;
}
function clienteResumenStyleTag() {
  if (document.getElementById('cliente-resumen-style-v2')) return '';
  return `<style id="cliente-resumen-style-v2">
    .cliente-resumen{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin-bottom:22px;}
    .cliente-resumen-card{
      position:relative;display:flex;align-items:center;gap:12px;background:var(--card);
      border:1px solid var(--line);border-radius:14px;padding:16px 18px;overflow:hidden;
      box-shadow:0 1px 2px rgba(15,42,77,.04),0 6px 16px -8px rgba(15,42,77,.18);
      transition:transform .15s ease,box-shadow .15s ease;
    }
    .cliente-resumen-card:hover{transform:translateY(-3px);box-shadow:0 2px 4px rgba(15,42,77,.06),0 14px 26px -10px rgba(15,42,77,.26);}
    .cliente-resumen-card::after{content:'';position:absolute;inset:0;border-radius:14px;pointer-events:none;
      background:linear-gradient(160deg,rgba(255,255,255,.35),rgba(255,255,255,0) 45%);}
    :root[data-theme="dark"] .cliente-resumen-card::after{background:linear-gradient(160deg,rgba(255,255,255,.06),rgba(255,255,255,0) 45%);}
    .cliente-resumen-ico{
      flex:none;width:42px;height:42px;border-radius:11px;display:flex;align-items:center;justify-content:center;
      font-size:19px;box-shadow:inset 0 1px 1px rgba(255,255,255,.4),0 3px 8px -2px rgba(0,0,0,.25);
    }
    .cliente-resumen-ico-total{background:linear-gradient(145deg,#3D7EF0,#1E56C7);}
    .cliente-resumen-ico-resueltos{background:linear-gradient(145deg,#4CAF6E,#2E7D32);}
    .cliente-resumen-ico-curso{background:linear-gradient(145deg,#FFB84D,#E08A00);}
    .cliente-resumen-ico-tiempo{background:linear-gradient(145deg,#8E7CF0,#6247C7);}
    .cliente-resumen-num{font-size:22px;font-weight:700;line-height:1.15;}
    .cliente-resumen-label{font-size:12px;color:var(--ink-soft);margin-top:1px;}
    @media (max-width:480px){.cliente-resumen{grid-template-columns:repeat(2,1fr);}}
  </style>`;
}
// Resumen simple para que el cliente vea de un vistazo cómo le viene funcionando el soporte:
// cuántos tickets tuvo, cuántos ya se resolvieron, y en cuánto tiempo en promedio (aproximado por
// la diferencia entre "creado" y "actualizado" del ticket, que se pisa cada vez que cambia de
// estado, así que en un ticket resuelto queda muy cerca del momento real de resolución).
function renderClienteResumen(tickets) {
  const total = tickets.length;
  if (!total) return '';
  const resueltos = tickets.filter(t => t.estado === 'Resuelto' || t.estado === 'Cerrado');
  const abiertos = total - resueltos.length;
  let promedioTexto = '—';
  if (resueltos.length) {
    const horasProm = resueltos.reduce((acc, t) => acc + (new Date(t.actualizado) - new Date(t.creado)), 0) / resueltos.length / 3600000;
    promedioTexto = horasProm < 24 ? `${Math.max(1, Math.round(horasProm))} h` : `${(horasProm / 24).toFixed(1)} días`;
  }
  const tarjetas = [
    { ico: '&#127919;', clase: 'total', num: total, label: 'Tickets totales' },
    { ico: '&#9989;', clase: 'resueltos', num: resueltos.length, label: 'Resueltos' },
    { ico: '&#9203;', clase: 'curso', num: abiertos, label: 'En curso' },
    { ico: '&#9889;', clase: 'tiempo', num: promedioTexto, label: 'Tiempo prom. de resolución' }
  ];
  return `${clienteResumenStyleTag()}<div class="cliente-resumen">${tarjetas.map(t => `
    <div class="cliente-resumen-card">
      <div class="cliente-resumen-ico cliente-resumen-ico-${t.clase}">${t.ico}</div>
      <div><div class="cliente-resumen-num">${t.num}</div><div class="cliente-resumen-label">${t.label}</div></div>
    </div>`).join('')}</div>`;
}
function renderClienteDashboard() {
  const g = currentGrupo();
  const tickets = [...cache.tickets].sort((a, b) => new Date(b.actualizado) - new Date(a.actualizado));
  const razon = t => t.presupuestoPendiente ? 'Presupuesto para dar conformidad' : (t.estado === 'Esperando al Cliente' ? 'Te pedimos una respuesta' : '');
  const atencion = tickets.filter(t => razon(t));
  const resto = tickets.filter(t => !razon(t));
  const resueltos = tickets.filter(t => t.estado === 'Resuelto' || t.estado === 'Cerrado').length;
  const bloqueAtencion = atencion.length ? `<div class="cp-alert"><div class="cp-alert-h">${iconoLucide('triangle-alert')}Necesita tu atención (${atencion.length})</div>
    ${atencion.map(t => `<button type="button" class="cp-alert-it" onclick="openClienteTicket('${t.id}')"><div><div class="cp-alert-t">${escapeHtml(t.asunto)}</div><div class="cp-alert-s">${razon(t)}</div></div>${iconoLucide('chevron-right')}</button>`).join('')}</div>` : '';
  const list = resto.length ? `<div class="stub-list">${resto.map(t => renderStub(t, true)).join('')}</div>` : (tickets.length ? '' : `<div class="empty-state"><div class="big">Todavía no tenés tickets</div></div>`);
  const tituloLista = atencion.length ? 'Otros tickets' : 'Todos mis tickets';
  return `${clientePortalStyleTag()}<div class="cp-wrap">
    <div class="page-head"><div><div class="cp-hola">Hola 👋</div><h1>${escapeHtml(g.nombre)}</h1><div class="sub">Tus tickets de soporte</div></div>
      <button class="btn btn-primary cp-nuevo-d" onclick="openNuevoTicketClienteModal()">+ Nuevo ticket</button></div>
    ${bloqueAtencion}
    <div class="cp-desk-resumen">${renderClienteResumen(tickets)}</div>
    ${tickets.length ? `<div class="cp-lista-h"><b>${tituloLista}</b><span>${resueltos} ${resueltos === 1 ? 'resuelto' : 'resueltos'} · ${tickets.length - resueltos} en curso</span></div>` : ''}
    ${list}
    <button type="button" class="btn btn-primary cp-nuevo-m" onclick="openNuevoTicketClienteModal()">${iconoLucide('plus')} Nuevo ticket</button></div>`;
}
function clientePortalStyleTag() {
  return `<style id="cliente-portal-style-v1">
    .cp-hola{font-size:13px;color:var(--ink-soft);font-weight:600;}
    .cp-alert{background:#FFF6DC;border:1px solid #F0D78A;border-radius:16px;padding:14px;margin-bottom:18px;}
    .cp-alert-h{display:flex;align-items:center;gap:8px;font-weight:800;color:#8A6200;margin-bottom:10px;} .cp-alert-h .lu{width:20px;height:20px;}
    .cp-alert-it{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;text-align:left;background:#fff;border:0;border-radius:12px;padding:12px 14px;margin-top:8px;cursor:pointer;font:inherit;color:var(--ink);min-height:56px;}
    .cp-alert-it .lu{width:18px;height:18px;color:var(--ink-soft);flex:none;}
    .cp-alert-t{font-weight:800;font-size:14.5px;} .cp-alert-s{font-size:12.5px;color:var(--ink-soft);margin-top:2px;}
    .cp-lista-h{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin:4px 2px 10px;} .cp-lista-h span{font-size:12.5px;color:var(--ink-soft);}
    .cp-nuevo-m{display:none;}
    @media(max-width:880px){
      .cp-nuevo-d{display:none !important;} .cp-desk-resumen{display:none;}
      .cp-nuevo-m{display:flex !important;position:fixed;left:16px;right:16px;bottom:calc(76px + env(safe-area-inset-bottom));z-index:15;height:50px;align-items:center;justify-content:center;gap:8px;border-radius:14px;font-size:15px;box-shadow:0 10px 24px -8px rgba(30,86,199,.6);} .cp-nuevo-m .lu{width:18px;height:18px;}
      .cp-wrap{padding-bottom:70px;}
    }
  </style>`;
}
function clienteTicketStyleTag() {
  if (document.getElementById('cliente-ticket-style-v1')) return '';
  return `<style id="cliente-ticket-style-v1">
    .estado-timeline{display:flex;align-items:flex-start;margin-top:18px;padding-top:16px;border-top:1px dashed var(--line-strong);}
    .estado-paso{display:flex;flex-direction:column;align-items:center;gap:6px;flex:none;width:110px;text-align:center;}
    .estado-paso-punto{width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;border:2px solid var(--line-strong);color:var(--ink-soft);background:var(--card);}
    .estado-paso-label{font-size:11.5px;font-weight:600;color:var(--ink-soft);}
    .estado-paso-hecho .estado-paso-punto{background:var(--stamp-green);border-color:var(--stamp-green);color:#fff;}
    .estado-paso-hecho .estado-paso-label{color:var(--stamp-green);}
    .estado-paso-activo .estado-paso-punto{background:var(--brand);border-color:var(--brand);color:#fff;box-shadow:0 0 0 4px var(--brand-tint);}
    .estado-paso-activo .estado-paso-label{color:var(--brand);}
    .estado-paso-linea{flex:1;height:2px;background:var(--line-strong);margin-top:14px;min-width:16px;}
    @media (max-width:560px){.estado-paso{width:auto;}.estado-paso-label{font-size:10px;}}
  </style>`;
}
// Traduce el estado real del ticket a un paso (0 a 3) de una línea de tiempo simple, pensada para
// que el cliente entienda de un vistazo en qué anda su ticket sin tener que leer el nombre técnico
// del estado. "Cerrado" se muestra igual que "Resuelto" (para el cliente es lo mismo: ya terminó).
const ESTADO_TIMELINE_PASOS = ['Recibido', 'En progreso', 'Esperando tu respuesta', 'Resuelto'];
function pasoDeEstadoCliente(estado) {
  if (estado === 'En progreso') return 1;
  if (estado === 'Esperando al Cliente') return 2;
  if (estado === 'Resuelto' || estado === 'Cerrado') return 3;
  return 0; // Abierto
}
function renderEstadoTimelineCliente(estado) {
  const actual = pasoDeEstadoCliente(estado);
  const pasos = ESTADO_TIMELINE_PASOS.map((label, i) => {
    const clase = i < actual ? 'hecho' : i === actual ? 'activo' : 'pendiente';
    return `<div class="estado-paso estado-paso-${clase}"><div class="estado-paso-punto">${i < actual ? '✓' : i + 1}</div><div class="estado-paso-label">${label}</div></div>`;
  }).join('<div class="estado-paso-linea"></div>');
  return `<div class="estado-timeline">${pasos}</div>`;
}
function renderClienteTicket(id) {
  const t = cache.tickets.find(x => x.id === id);
  if (!t) return `<button class="back-link" onclick="go('cliente-dashboard')">&larr; Volver</button><div class="empty-state cargando">Cargando…</div>`;
  const thread = renderThreadHtml(t);
  const edificio = cache.edificiosCliente.length > 1 ? cache.edificiosCliente.find(e => e.id === t.grupoId) : null;
  const pendientes = (t.serviciosTecnicos || []).filter(s => s.presupuesto_enviado && !s.presupuesto_aprobado);
  const barraAcciones = `<div class="cp-bar"><div class="cp-bar-in">${pendientes.length === 1 ? `<button type="button" class="btn cp-ok" onclick="aprobarPresupuestoCliente('${pendientes[0].id}')">${iconoLucide('check')} Dar conformidad</button>` : ''}<button type="button" class="btn ${pendientes.length === 1 ? 'btn-ghost' : 'btn-primary'}" onclick="cpResponder()">${iconoLucide('send')} Responder</button></div></div>`;
  return `${clienteTicketStyleTag()}${clientePortalTicketStyleTag()}<button class="back-link" onclick="go('cliente-dashboard')">&larr; Volver a mis tickets</button>
    <div class="ticket-head"><div class="ticket-head-top"><div><div class="ticket-num-big">${t.numero}</div><h1>${escapeHtml(t.asunto)}</h1>
      <div class="ticket-from">${edificio ? `Edificio: <strong>${escapeHtml(edificio.nombre)}</strong> · ` : ''}Categoría: ${escapeHtml(t.categoria)} · Prioridad: ${t.prioridad} · Creado ${fmtDateTime(t.creado)}</div></div>
      <div class="stamp stamp-${slug(t.estado)}">${t.estado}</div></div>
      ${renderEstadoTimelineCliente(t.estado)}<div class="cp-estado-txt">${ESTADO_TIMELINE_PASOS[pasoDeEstadoCliente(t.estado)]}</div></div>
    ${renderPresupuestosClienteTicket(t, pendientes.length === 1)}
    <div class="thread">${thread}</div>
    <div class="reply-box" id="cp-reply"><form onsubmit="return submitClienteReply(event, '${t.id}')">
      <div class="field" style="margin-bottom:0;"><textarea name="cuerpo" placeholder="Escribí tu respuesta…" required></textarea></div>
      <div class="field" style="margin-top:12px;"><label>Adjuntar fotos o video (opcional)</label><input type="file" multiple accept="image/*,video/*,application/pdf" onchange="addPendingAttachments(this)"><div class="hint-text">Imágenes, PDF o video, máx. 20 MB.</div><div id="pending-attachments">${renderPendingChips()}</div></div>
      <div class="reply-actions"><button type="submit" class="btn btn-primary">Enviar respuesta</button></div>
    </form></div>${barraAcciones}`;
}
function cpResponder() {
  const box = document.getElementById('cp-reply'); if (!box) return;
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const ta = box.querySelector('textarea'); if (ta) setTimeout(() => ta.focus(), 350);
}
function clientePortalTicketStyleTag() {
  return `<style id="cliente-portal-ticket-style-v1">
    .cp-estado-txt,.cp-bar{display:none;}
    @media(max-width:880px){
      .cp-ticket .bottomnav,.cp-ticket .back-link{display:none !important;}
      .cp-ticket .content{padding-bottom:150px !important;}
      .cp-ticket .ticket-head .stamp{display:none !important;}
      .cp-ticket .ticket-head .ticket-num-big{background:none !important;color:var(--ink-soft) !important;box-shadow:none !important;padding:0 !important;font-size:12.5px !important;margin-bottom:2px !important;}
      .cp-ticket .ticket-head h1{font-size:21px !important;margin:0 0 6px !important;}
      .cp-ticket .estado-timeline{margin-top:14px !important;padding-top:14px !important;align-items:center !important;}
      .cp-ticket .estado-paso{width:auto !important;gap:0 !important;} .cp-ticket .estado-paso-label{display:none !important;}
      .cp-ticket .estado-paso-punto{width:24px !important;height:24px !important;font-size:12px !important;}
      .cp-ticket .estado-paso-linea{margin-top:0 !important;}
      .cp-estado-txt{display:block;margin-top:10px;font-weight:800;font-size:14px;color:var(--brand);}
      .cp-ticket .cp-pres-btn{display:none !important;}
      .cp-bar{display:block;position:fixed;left:0;right:0;bottom:0;z-index:40;background:var(--card);border-top:1px solid var(--line);padding:12px 16px calc(14px + env(safe-area-inset-bottom));}
      .cp-bar-in{display:flex;flex-direction:column;gap:8px;max-width:640px;margin:0 auto;}
      .cp-bar .btn{width:100%;min-height:50px;font-size:15.5px;display:flex;align-items:center;justify-content:center;gap:8px;border-radius:14px;} .cp-bar .btn .lu{width:19px;height:19px;}
      .cp-bar .cp-ok{background:var(--stamp-green);color:#fff;border-color:var(--stamp-green);}
    }
  </style>`;
}
// Presupuestos de servicio técnico que el equipo ya envió sobre este ticket: costos, archivos
// adjuntos, y el botón para dar conformidad (obligatorio antes de que se avance con la tarea).
function renderPresupuestosClienteTicket(t, unSoloPendiente) {
  const servicios = (t.serviciosTecnicos || []).filter(s => s.presupuesto_enviado);
  if (!servicios.length) return '';
  return servicios.map(s => {
    const costos = s.costos || [];
    const adjuntos = s.presupuesto_adjuntos || [];
    return `<div class="card card-narrow" style="max-width:560px;margin:14px 0;">
      ${configSectionHead('📋', `Presupuesto — ${escapeHtml(s.titulo)}`, 'Revisá el detalle y dá tu conformidad para que podamos avanzar con la tarea.')}
      <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
        ${costos.length ? costos.map(c => `<div style="display:flex;justify-content:space-between;font-size:13.5px;border-bottom:1px dashed var(--line);padding-bottom:6px;"><span>${escapeHtml(c.descripcion)} x${c.cantidad}</span><strong>${c.moneda} ${Math.round(Number(c.cantidad) * Number(c.precio_unitario))}${s.aplica_iva !== false ? ' <span style="font-weight:400;color:var(--ink-soft);">+ IVA</span>' : ''}</strong></div>`).join('') : ''}
      </div>
      <div style="margin-bottom:10px;">${renderTotalesPorMoneda(costos, s.aplica_iva !== false)}</div>
      ${adjuntos.length ? `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">${adjuntos.map(a => `<a href="/api/servicios-tecnicos/${s.id}/presupuesto/${a.id}/descargar" target="_blank" rel="noopener" class="btn btn-ghost" style="width:fit-content;">${attachIcon(tipoAdjunto(a.mime || ''))} ${escapeHtml(a.nombre)}</a>`).join('')}</div>` : ''}
      ${s.presupuesto_aprobado
        ? `<div class="tag tag-resuelto">✅ Diste tu conformidad${s.presupuesto_aprobado_fecha ? ' el ' + fmtDateTime(s.presupuesto_aprobado_fecha) : ''}</div>`
        : `<button type="button" class="btn btn-primary ${unSoloPendiente ? 'cp-pres-btn' : ''}" onclick="aprobarPresupuestoCliente('${s.id}')">✅ Dar conformidad con este presupuesto</button>`}
    </div>`;
  }).join('');
}
async function aprobarPresupuestoCliente(servicioId) {
  if (!confirm('¿Confirmás que das conformidad con este presupuesto? El equipo va a poder avanzar con la tarea.')) return;
  try {
    const t = await api('POST', `/api/portal/servicios/${servicioId}/aprobar`);
    const idx = cache.tickets.findIndex(x => x.id === t.id);
    const mapeado = mapTicket(t);
    if (idx >= 0) cache.tickets[idx] = mapeado; else cache.tickets.push(mapeado);
    showToast('¡Gracias! Ya avisamos al equipo.');
    render();
  } catch (e) { showToast(e.message); }
}

/* ---------------- Auth screens ---------------- */

// Estilos + fondo animado de las pantallas de auth, sin tocar index.html — se incluyen en cada render
// de renderAuth() (dentro del mismo string que se asigna a innerHTML). Ojo: NO chequear si ya existe
// en el DOM y devolver '' en ese caso — cada render() reemplaza TODO el contenido de #app (incluido
// este <style>), así que al fallar el login el viejo se destruye igual, y si acá no se lo vuelve a
// incluir la pantalla queda sin ningún estilo aplicado (íconos gigantes, todo desalineado).
function authStyleTag() {
  return `<style id="auth-style-v2">
    .auth-wrap{position:relative;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;overflow:hidden;background:linear-gradient(160deg,#0A1830 0%,#0F2A4D 45%,#132F5C 100%);}
    .auth-bg-anim{position:absolute;inset:0;overflow:hidden;z-index:0;}
    .auth-blob{position:absolute;border-radius:50%;filter:blur(60px);opacity:.55;animation:authBlobFloat 18s ease-in-out infinite;}
    .auth-blob-1{width:420px;height:420px;background:radial-gradient(circle,#3D7EF0,transparent 70%);top:-120px;left:-100px;animation-duration:22s;}
    .auth-blob-2{width:360px;height:360px;background:radial-gradient(circle,#8B5CF6,transparent 70%);bottom:-100px;right:-80px;animation-duration:26s;animation-delay:-6s;}
    .auth-blob-3{width:280px;height:280px;background:radial-gradient(circle,#1E9E7C,transparent 70%);bottom:20%;left:8%;animation-duration:20s;animation-delay:-11s;}
    @keyframes authBlobFloat{0%,100%{transform:translate(0,0) scale(1);}33%{transform:translate(30px,-40px) scale(1.08);}66%{transform:translate(-25px,25px) scale(.95);}}
    .auth-grid-overlay{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:42px 42px;mask-image:radial-gradient(ellipse at center,#000 0%,transparent 75%);}
    @media (prefers-reduced-motion: reduce){.auth-blob{animation:none;}}

    .auth-card{position:relative;z-index:1;width:100%;max-width:400px;background:rgba(255,255,255,.9);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,.5);border-radius:20px;box-shadow:0 25px 60px -15px rgba(0,0,0,.45),0 0 0 1px rgba(255,255,255,.04);padding:0;overflow:hidden;animation:authCardIn .55s cubic-bezier(.2,.9,.25,1);}
    @keyframes authCardIn{from{opacity:0;transform:translateY(18px) scale(.98);}to{opacity:1;transform:translateY(0) scale(1);}}
    .auth-card-brand{position:relative;background:linear-gradient(135deg,#0F2A4D 0%,#1B3F73 60%,#264d8f 100%);padding:26px 28px;display:flex;justify-content:center;align-items:center;overflow:hidden;}
    .auth-card-brand::after{content:'';position:absolute;inset:0;background:linear-gradient(120deg,transparent 30%,rgba(255,255,255,.12) 50%,transparent 70%);background-size:220% 100%;animation:authSheen 5s ease-in-out infinite;}
    @keyframes authSheen{0%{background-position:150% 0;}100%{background-position:-50% 0;}}
    .auth-card-brand img{position:relative;z-index:1;height:36px;width:auto;max-width:100%;display:block;}
    .auth-card-body{padding:34px 30px 30px;}
    .auth-card h1{font-family:var(--font-display);font-size:23px;font-weight:600;margin:0 0 4px;letter-spacing:.01em;}
    .auth-card .sub{color:var(--ink-soft);font-size:13.5px;margin:0 0 24px;}
    .auth-field-icon{position:relative;}
    .auth-field-icon svg{position:absolute;left:12px;top:38px;width:16px;height:16px;color:var(--ink-soft);opacity:.7;pointer-events:none;}
    .auth-field-icon input{padding-left:36px !important;}
    .field input:focus,.field select:focus,.field textarea:focus{outline:none;border-color:var(--brand-2);box-shadow:0 0 0 4px rgba(61,126,240,.15);}
    .field input,.field select,.field textarea{transition:box-shadow .15s ease,border-color .15s ease;}
    .auth-card .btn-primary{background:linear-gradient(135deg,var(--brand) 0%,#2E6BE0 55%,#3D7EF0 100%);box-shadow:0 8px 20px -6px rgba(30,86,199,.55);transition:transform .15s ease,box-shadow .15s ease,filter .15s ease;}
    .auth-card .btn-primary:hover{transform:translateY(-1px);box-shadow:0 12px 26px -6px rgba(30,86,199,.65);filter:brightness(1.05);}
    .auth-card .btn-primary:active{transform:translateY(0);}
    .auth-toggle{text-align:center;margin-top:16px;font-size:13.5px;color:var(--ink-soft);} .auth-toggle button{background:none;border:none;color:var(--brand);font-weight:600;padding:0;font-size:13.5px;}
    @media (max-width:480px){.auth-blob{filter:blur(40px);}}
  </style>`;
}
function authBgHtml() {
  return `<div class="auth-bg-anim"><div class="auth-blob auth-blob-1"></div><div class="auth-blob auth-blob-2"></div><div class="auth-blob auth-blob-3"></div><div class="auth-grid-overlay"></div></div>`;
}
const icoMail = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6 8.5 7 8.5-7"/></svg>`;
const icoLock = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>`;
function renderAuth() {
  const mode = state.authView || 'login';
  if (mode === 'login') {
    return `${authStyleTag()}<div class="auth-wrap">${authBgHtml()}<div class="auth-card">
      <div class="auth-card-brand">${logoSvg('white')}</div>
      <div class="auth-card-body">
      <h1>Iniciar sesión</h1><p class="sub">Accedé con tu correo y contraseña.</p>
      <form onsubmit="return handleLogin(event)">
        <div class="field auth-field-icon">${icoMail}<label>Correo electrónico</label><input name="email" type="email" required></div>
        <div class="field auth-field-icon">${icoLock}<label>Contraseña</label><input name="password" type="password" required></div>
        ${state.authError ? `<div class="error-text">${escapeHtml(state.authError)}</div>` : ''}
        <button type="submit" class="btn btn-primary btn-block">Ingresar</button>
      </form>
      </div>
    </div></div>`;
  }
  if (mode === 'register-choice') {
    return `${authStyleTag()}<div class="auth-wrap">${authBgHtml()}<div class="auth-card">
      <div class="auth-card-brand">${logoSvg('white')}</div>
      <div class="auth-card-body">
      <h1>Crear cuenta</h1><p class="sub">Contanos primero quién sos, así te llevamos al formulario correcto.</p>
      <button type="button" class="btn btn-primary btn-block" style="margin-bottom:12px;" onclick="goAuth('register-cliente')">Soy cliente</button>
      <div class="hint-text" style="margin:-6px 0 14px;">Para ver tus tickets y responder consultas del servicio técnico.</div>
      <button type="button" class="btn btn-ghost btn-block" onclick="goAuth('register')">Soy empleado de Borcam</button>
      <div class="hint-text" style="margin-top:6px;">Para gestionar tickets desde la plataforma interna.</div>
      <div class="auth-toggle">¿Ya tenés cuenta? <button onclick="goAuth('login')">Iniciar sesión</button></div>
      </div>
    </div></div>`;
  }
  if (mode === 'register-cliente') {
    const rolOptions = (CAT.ROLES_CLIENTE && CAT.ROLES_CLIENTE.length ? CAT.ROLES_CLIENTE : ['Administración', 'Integrante de Comisión', 'Intendente', 'Edificio', 'Apartamento', 'Cliente Particular']).map(r => `<option value="${r}">${r}</option>`).join('');
    return `${authStyleTag()}<div class="auth-wrap">${authBgHtml()}<div class="auth-card">
    <div class="auth-card-brand">${logoSvg('white')}</div>
    <div class="auth-card-body">
    <h1>Crear cuenta de cliente</h1><p class="sub">Registrate para ver y responder tus tickets desde el portal.</p>
    <form onsubmit="return handleRegisterCliente(event)">
      <div class="field"><label>Nombre</label><input name="nombre" required></div>
      <div class="field"><label>Dirección</label><input name="direccion"></div>
      <div class="field-row"><div class="field"><label>Teléfono</label><input name="telefono"></div><div class="field"><label>Correo electrónico</label><input name="correo" type="email" required></div></div>
      <div class="field"><label>Rol</label><select name="rol" required><option value="" disabled selected>Elegí un rol</option>${rolOptions}</select></div>
      <div class="field-row"><div class="field"><label>Contraseña</label><input name="password" type="password" required></div><div class="field"><label>Repetir contraseña</label><input name="password2" type="password" required></div></div>
      ${state.regError ? `<div class="error-text">${escapeHtml(state.regError)}</div>` : ''}
      <button type="submit" class="btn btn-primary btn-block">Crear cuenta</button>
    </form>
    <div class="auth-toggle"><button onclick="goAuth('register-choice')">&larr; Volver</button> · ¿Ya tenés cuenta? <button onclick="goAuth('login')">Iniciar sesión</button></div>
    </div>
  </div></div>`;
  }
  return `${authStyleTag()}<div class="auth-wrap">${authBgHtml()}<div class="auth-card">
    <div class="auth-card-brand">${logoSvg('white')}</div>
    <div class="auth-card-body">
    <h1>Crear cuenta de empleado</h1><p class="sub">Registrate para gestionar tickets.</p>
    <form onsubmit="return handleRegister(event)">
      <div class="field-row"><div class="field"><label>Nombre</label><input name="nombre" required></div><div class="field"><label>Apellido</label><input name="apellido" required></div></div>
      <div class="field"><label>Teléfono</label><input name="telefono"></div>
      <div class="field"><label>Correo electrónico</label><input name="email" type="email" required></div>
      <div class="field"><label>Cargo</label><select name="cargo" required><option value="" disabled selected>Elegí un cargo</option>${(CAT.CARGOS.length ? CAT.CARGOS : ['Técnico', 'Encargado', 'Administrativo', 'Director']).map(c => `<option value="${c}">${c}</option>`).join('')}</select></div>
      <div class="field-row"><div class="field"><label>Contraseña</label><input name="password" type="password" required></div><div class="field"><label>Repetir contraseña</label><input name="password2" type="password" required></div></div>
      ${state.regError ? `<div class="error-text">${escapeHtml(state.regError)}</div>` : ''}
      <button type="submit" class="btn btn-primary btn-block">Crear cuenta</button>
    </form>
    <div class="auth-toggle"><button onclick="goAuth('register-choice')">&larr; Volver</button> · ¿Ya tenés cuenta? <button onclick="goAuth('login')">Iniciar sesión</button></div>
    </div>
  </div></div>`;
}

/* ---------------- Master render ---------------- */

// Integración con el botón "atrás" del navegador/celular: antes, moverse entre pantallas de la app
// (Tickets, Clientes, Servicio Técnico, etc.) no dejaba rastro en el historial del navegador, así
// que al tocar "atrás" en el celular no había nada propio de la app para volver y terminaba saliendo
// de la página. Ahora, cada vez que cambia la pantalla (state.view), se guarda un paso en el
// historial; "atrás" primero recorre esos pasos dentro de la app, y solo sale si ya no queda nada.
let ultimoHistorialView = null;
let suprimirPushHistorial = false;
function actualizarHistorial() {
  if (!session) return;
  if (suprimirPushHistorial) return;
  const st = { view: state.view, ticketId: state.ticketId || null };
  try {
    if (ultimoHistorialView === null) { history.replaceState(st, ''); }
    else if (state.view !== ultimoHistorialView) { history.pushState(st, ''); }
  } catch (e) { /* algunos navegadores en modo privado bloquean history.* */ }
  ultimoHistorialView = state.view;
}
/* Hojas inferiores del celular (menú Más, Dep. Técnico, Documentos, Configuración, filtros...): cada una
   suma una entrada al historial del navegador, así el botón "atrás" del teléfono las cierra (o vuelve
   a la hoja anterior) en vez de sacar al usuario de la app. */
const SHEETS_MOVIL = ['menu-movil', 'menu-dep-tecnico', 'menu-documentos', 'menu-config', 'filtros-movil', 'menu-cliente'];
let sheetDepth = 0;
let despuesDePop = null;
function abrirSheet(nombre) {
  state.modal = nombre;
  try {
    history.pushState({ view: state.view, ticketId: state.ticketId || null, sheet: nombre, depth: sheetDepth + 1 }, '');
    sheetDepth++;
  } catch (e) { /* sin historial: la hoja igual funciona, solo no responde al botón atrás */ }
  render();
}
// Cierra todas las hojas abiertas (volviendo en el historial) y, cuando termina, ejecuta cb.
function salirDeSheets(cb) {
  const n = sheetDepth;
  const fin = () => { state.modal = null; sheetDepth = 0; if (cb) cb(); else render(); };
  if (n <= 0) { fin(); return; }
  despuesDePop = fin;
  try { history.go(-n); } catch (e) { despuesDePop = null; fin(); return; }
  setTimeout(() => { if (despuesDePop === fin) { despuesDePop = null; fin(); } }, 600);
}
// "Volver" dentro de una hoja: si hay una hoja anterior (ej. Más), vuelve a ella; si no, la cierra.
function sheetVolver() { if (sheetDepth > 1) history.back(); else closeModal(); }
window.addEventListener('popstate', (e) => {
  if (!session) return;
  if (despuesDePop) { const f = despuesDePop; despuesDePop = null; f(); return; }
  suprimirPushHistorial = true;
  if (e.state && e.state.view) { state.view = e.state.view; state.ticketId = e.state.ticketId || null; }
  else { state.view = 'dashboard'; state.ticketId = null; }
  state.modal = (e.state && e.state.sheet) || null;
  sheetDepth = (e.state && e.state.depth) || 0;
  ultimoHistorialView = state.view;
  render();
  suprimirPushHistorial = false;
});
function volverAtras() { history.back(); }
function render() {
  renderInterno();
  actualizarHistorial();
}
function renderInterno() {
  const app = document.getElementById('app');
  if (!session) { app.innerHTML = renderAuth(); return; }
  if (session.type === 'cliente') {
    let inner;
    if (state.view === 'cliente-ticket' && state.ticketId) inner = renderClienteTicket(state.ticketId);
    else if (state.view === 'cliente-documentos') inner = renderClienteDocumentos();
    else if (state.view === 'cliente-proveedores') inner = renderClienteProveedores();
    else if (state.view === 'cliente-perfil') inner = renderClientePerfil();
    else inner = renderClienteDashboard();
    app.innerHTML = renderClientShell(inner);
    return;
  }
  state.view = vistaPermitida(state.view);
  let inner = '';
  if (state.view === 'ticket' && state.ticketId) inner = renderTicket(state.ticketId);
  else if (state.view === 'perfil') inner = renderPerfil();
  else if (state.view === 'usuarios') inner = renderUsuarios();
  else if (state.view === 'respuestas') inner = renderRespuestas();
  else if (state.view === 'grupos') inner = renderGrupos();
  else if (state.view === 'reservas') { inner = renderReservas(); cargarReservasCalendario().then(() => { if (state.view === 'reservas') refrescarVistaReservas(); }); }
  else if (state.view === 'documentos') inner = renderDocumentos();
  else if (state.view === 'documentos-edificio') inner = renderDocumentosEdificio();
  else if (state.view === 'grupo') { inner = '<div class="empty-state cargando">Cargando…</div>'; renderGrupoDetailAsync(state.grupoId).then(html => { const el = document.querySelector('.content'); if (el && state.view === 'grupo') el.innerHTML = html; }); }
  else if (state.view === 'calendario') { inner = '<div class="empty-state cargando">Cargando…</div>'; renderCalendarioAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'calendario') el.innerHTML = html; }); }
  else if (state.view === 'servicio-tecnico') { inner = '<div class="empty-state cargando">Cargando…</div>'; renderServicioTecnicoModuloAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'servicio-tecnico') el.innerHTML = html; }); }
  else if (state.view === 'pedidos-insumos') inner = renderInsumosModulo();
  else if (state.view === 'obras') inner = renderObrasLista();
  else if (state.view === 'obra') inner = renderObraDetalle();
  else if (state.view === 'automatizaciones') inner = renderAutomatizaciones();
  else if (state.view === 'newsletter') inner = renderNewsletter();
  else if (state.view === 'estadisticas') inner = renderEstadisticas();
  else if (state.view === 'tags') { inner = '<div class="empty-state cargando">Cargando…</div>'; renderTagsAsync().then(html => { const el = document.querySelector('.content'); if (el && state.view === 'tags') { el.innerHTML = html; actualizarCostoTags(); } }); }
  else if (state.view === 'configuracion') inner = renderConfiguracion();
  else inner = renderDashboard();
  app.innerHTML = renderShell(inner);
}

boot();


// Celular: la barra de arriba se esconde al bajar y vuelve al subir, para ganar pantalla.
(function () {
  if (window.__topbarScrollInit) return; window.__topbarScrollInit = true;
  let ultimo = window.scrollY || 0;
  window.addEventListener('scroll', () => {
    const y = window.scrollY || 0;
    const tb = document.querySelector('.topbar');
    if (tb) tb.classList.toggle('oculta', y > ultimo && y > 90);
    ultimo = y;
  }, { passive: true });
})();


// Celular: en las tiras de pestañas deslizables, deja centrada la pestaña activa después de cada cambio de pantalla.
(function () {
  if (window.__tabsCentrarInit) return; window.__tabsCentrarInit = true;
  let pendiente = false;
  const centrar = () => {
    pendiente = false;
    if (window.innerWidth > 880) return;
    document.querySelectorAll('.content .reply-tabs, .content .cl-seg').forEach(c => {
      if (c.scrollWidth <= c.clientWidth + 2) return;
      const a = c.querySelector('.active, .on');
      if (a) c.scrollLeft = a.offsetLeft - (c.clientWidth - a.offsetWidth) / 2;
    });
  };
  new MutationObserver(() => { if (!pendiente) { pendiente = true; requestAnimationFrame(centrar); } }).observe(document.body, { childList: true, subtree: true });
})();


// Celular: las ventanas que suben desde abajo ("sheet") se pueden cerrar arrastrando la rayita hacia abajo.
(function () {
  if (window.__sheetDragInit) return; window.__sheetDragInit = true;
  let y0 = null, sheet = null;
  document.addEventListener('touchstart', e => {
    const h = e.target.closest && e.target.closest('.sheet-handle, .sheet > h2');
    if (!h) return;
    sheet = h.closest('.sheet'); y0 = e.touches[0].clientY;
    if (sheet) sheet.style.transition = 'none';
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (y0 === null || !sheet) return;
    const dy = Math.max(0, e.touches[0].clientY - y0);
    sheet.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (y0 === null || !sheet) return;
    const dy = Math.max(0, (e.changedTouches[0].clientY) - y0);
    const el = sheet; y0 = null; sheet = null;
    if (dy > 90) { closeModal(); } else { el.style.transition = 'transform .2s ease'; el.style.transform = ''; }
  }, { passive: true });
})();
