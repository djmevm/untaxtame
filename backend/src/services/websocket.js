const { WebSocketServer } = require('ws');
const url = require('url');
const { db } = require('../firebase');

// ═══ SERVIDOR WEBSOCKET — Tiempo Real ═══
// Canales: ubicacion, chat, alertas, servicios

const clientes = new Map(); // uid → Set<ws>
const conductoresActivos = new Map(); // uid → { lat, lng, nombre, placa, timestamp }
const ultimaPersistencia = new Map(); // uid → timestamp (throttle de escrituras a Firestore)
const INTERVALO_PERSISTIR_MS = 15000; // persistir en Firestore máx 1 vez cada 15s por conductor
const versionMarcada = new Set(); // uids de clientes ya marcados con la versión nueva
const trackingViajes = new Map(); // servicioId → { conductor, cliente, actualizadoEn }
const ESTADOS_TRACKING = new Set(['aceptado', 'conductor_en_sitio', 'en_curso']);
const CACHE_SERVICIO_MS = 10000;
const cacheServicios = new Map(); // servicioId → { data, ts } (evita leer Firestore en cada tick GPS)

function inicializarWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const params = url.parse(req.url, true).query;
    const uid = params.uid;
    const rol = params.rol || 'cliente';

    if (!uid) {
      ws.close(4001, 'UID requerido');
      return;
    }

    // Registrar cliente
    if (!clientes.has(uid)) clientes.set(uid, new Set());
    clientes.get(uid).add(ws);

    console.log(`[WS] Conectado: ${uid} (${rol}) — Total: ${clientes.size}`);

    ws.isAlive = true;
    ws.uid = uid;
    ws.rol = rol;

    // Solo la app 2.10.0 (versionCode 24) de los clientes abre este WebSocket al entrar
    // (la 2.9.0 no lo usaba): sirve para que el panel admin sepa quién ya actualizó.
    if (rol === 'cliente' && !versionMarcada.has(uid)) {
      versionMarcada.add(uid);
      db.collection('usuarios').doc(uid).get().then((d) => {
        if (d.exists && d.data().rol === 'cliente' && !(d.data().appVersionCode >= 24)) {
          return d.ref.update({ appVersion: '2.10.0', appVersionCode: 24, appVersionEn: new Date().toISOString() });
        }
      }).catch(() => {});
    }

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        manejarMensaje(ws, uid, rol, msg);
      } catch (err) {
        console.warn('[WS] Mensaje inválido:', err.message);
      }
    });

    ws.on('close', () => {
      const set = clientes.get(uid);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          clientes.delete(uid);
          conductoresActivos.delete(uid);
        }
      }
      console.log(`[WS] Desconectado: ${uid} — Total: ${clientes.size}`);
    });

    ws.on('error', () => {
      ws.terminate();
    });

    // Enviar estado inicial
    ws.send(JSON.stringify({ tipo: 'conectado', uid, timestamp: Date.now() }));
  });

  // Ping/pong para detectar conexiones muertas
  const intervalo = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on('close', () => clearInterval(intervalo));

  // Broadcast ubicaciones de conductores cada 3 segundos
  setInterval(() => {
    if (conductoresActivos.size === 0) return;
    const ubicaciones = Array.from(conductoresActivos.entries()).map(([uid, data]) => ({
      uid, ...data,
    }));
    broadcastARol('cliente', { tipo: 'ubicaciones_conductores', conductores: ubicaciones });
    broadcastARol('admin', { tipo: 'ubicaciones_conductores', conductores: ubicaciones });
  }, 3000);

  console.log('[WS] WebSocket server inicializado en /ws');
  return wss;
}

function manejarMensaje(ws, uid, rol, msg) {
  switch (msg.tipo) {
    case 'ubicacion':
      // Conductor envía su ubicación
      if (rol === 'conductor' && msg.lat && msg.lng) {
        conductoresActivos.set(uid, {
          lat: msg.lat,
          lng: msg.lng,
          nombre: msg.nombre || '',
          placa: msg.placa || '',
          timestamp: Date.now(),
        });

        // Persistir en Firestore (con throttle) para que el panel admin
        // (pestaña Mapa, que lee por HTTP) también vea los GPS activos.
        const ahora = Date.now();
        const ultima = ultimaPersistencia.get(uid) || 0;
        if (ahora - ultima >= INTERVALO_PERSISTIR_MS) {
          ultimaPersistencia.set(uid, ahora);
          const iso = new Date(ahora).toISOString();
          db.collection('usuarios').doc(uid).update({
            ubicacionActual: { lat: msg.lat, lng: msg.lng, actualizadoEn: iso },
            ultimaActividadEn: iso,
          }).catch(() => {});
        }

        // Si va en un viaje, reenviar la posición al cliente del servicio
        if (msg.servicioId) {
          reenviarUbicacionViaje(uid, { servicioId: msg.servicioId, lat: msg.lat, lng: msg.lng });
        }
      }
      break;

    case 'ubicacion_viaje':
      // Ubicación de una de las partes (cliente o conductor) durante el viaje
      reenviarUbicacionViaje(uid, msg);
      break;

    case 'chat_mensaje':
      // Reenviar mensaje al destinatario
      if (msg.destinoUid && msg.texto) {
        enviarAUsuario(msg.destinoUid, {
          tipo: 'chat_mensaje',
          servicioId: msg.servicioId,
          texto: msg.texto,
          senderUid: uid,
          senderNombre: msg.nombre || 'Usuario',
          senderRol: rol,
          timestamp: Date.now(),
        });
      }
      break;

    case 'chat_directo':
      // Chat directo admin ↔ usuario (instantáneo)
      if (msg.destinoUid && msg.texto) {
        enviarAUsuario(msg.destinoUid, {
          tipo: 'chat_directo',
          texto: msg.texto,
          senderUid: uid,
          senderNombre: msg.nombre || (rol === 'admin' ? 'Administrador' : 'Usuario'),
          senderRol: rol,
          timestamp: Date.now(),
        });
        // Confirmar al remitente que se envió
        enviarAUsuario(uid, {
          tipo: 'chat_directo_confirmado',
          destinoUid: msg.destinoUid,
          texto: msg.texto,
          timestamp: Date.now(),
        });
      }
      break;

    case 'suscribir_servicio':
      // Cliente se suscribe a actualizaciones de un servicio
      ws.servicioId = msg.servicioId;
      // Enviar la última posición conocida para que el mapa no arranque vacío
      if (msg.servicioId && trackingViajes.has(msg.servicioId)) {
        ws.send(JSON.stringify({
          tipo: 'ubicacion_viaje_snapshot',
          servicioId: msg.servicioId,
          ...trackingViajes.get(msg.servicioId),
        }));
      }
      break;

    case 'ping':
      ws.send(JSON.stringify({ tipo: 'pong', timestamp: Date.now() }));
      break;

    default:
      break;
  }
}

// ═══ TRACKING POR VIAJE ═══

/**
 * Devuelve el servicio solo si está en un estado de seguimiento y el uid
 * es el cliente o el conductor de ese servicio (null en cualquier otro caso).
 */
async function validarParticipanteServicio(uid, servicioId) {
  if (!servicioId || typeof servicioId !== 'string') return null;
  try {
    let entrada = cacheServicios.get(servicioId);
    if (!entrada || Date.now() - entrada.ts > CACHE_SERVICIO_MS) {
      const doc = await db.collection('servicios').doc(servicioId).get();
      entrada = { data: doc.exists ? doc.data() : null, ts: Date.now() };
      cacheServicios.set(servicioId, entrada);
    }
    const data = entrada.data;
    if (!data) return null;
    if (data.clienteUid !== uid && data.conductorUid !== uid) return null;
    if (!ESTADOS_TRACKING.has(data.estado)) return null;
    return data;
  } catch {
    return null;
  }
}

function reenviarUbicacionViaje(uid, msg) {
  const { servicioId, lat, lng } = msg || {};
  if (!servicioId || typeof lat !== 'number' || typeof lng !== 'number') return;

  validarParticipanteServicio(uid, servicioId).then((servicio) => {
    if (!servicio) return;

    const rolEmisor = servicio.conductorUid === uid ? 'conductor' : 'cliente';
    const destinoUid = rolEmisor === 'conductor' ? servicio.clienteUid : servicio.conductorUid;

    const actual = trackingViajes.get(servicioId) || {};
    actual[rolEmisor] = { lat, lng, timestamp: Date.now() };
    actual.actualizadoEn = Date.now();
    trackingViajes.set(servicioId, actual);

    if (!destinoUid) return;
    enviarAUsuario(destinoUid, {
      tipo: 'ubicacion_viaje',
      servicioId,
      rolEmisor,
      lat,
      lng,
      timestamp: Date.now(),
    });
  }).catch(() => {});
}

// Limpieza de memoria: tracking viejo (> 6 h) y caché de servicios
setInterval(() => {
  const limite = Date.now() - 6 * 60 * 60 * 1000;
  trackingViajes.forEach((v, id) => { if ((v.actualizadoEn || 0) < limite) trackingViajes.delete(id); });
  cacheServicios.forEach((v, id) => { if (Date.now() - v.ts > 60000) cacheServicios.delete(id); });
}, 10 * 60 * 1000).unref();

// ═══ FUNCIONES DE BROADCAST ═══

/**
 * Enviar mensaje a un usuario específico (todas sus conexiones)
 */
function enviarAUsuario(uid, data) {
  const conexiones = clientes.get(uid);
  if (!conexiones) return false;
  const mensaje = JSON.stringify(data);
  conexiones.forEach(ws => {
    if (ws.readyState === 1) ws.send(mensaje);
  });
  return true;
}

/**
 * Broadcast a todos los usuarios de un rol
 */
function broadcastARol(rol, data) {
  const mensaje = JSON.stringify(data);
  clientes.forEach((conexiones, uid) => {
    conexiones.forEach(ws => {
      if (ws.readyState === 1 && ws.rol === rol) {
        ws.send(mensaje);
      }
    });
  });
}

/**
 * Broadcast a todos los conectados
 */
function broadcastATodos(data) {
  const mensaje = JSON.stringify(data);
  clientes.forEach((conexiones) => {
    conexiones.forEach(ws => {
      if (ws.readyState === 1) ws.send(mensaje);
    });
  });
}

/**
 * Notificar nuevo servicio a conductores conectados
 */
function notificarNuevoServicio(servicio) {
  broadcastARol('conductor', {
    tipo: 'nuevo_servicio',
    servicio: {
      id: servicio.id,
      clienteNombre: servicio.clienteNombre,
      origen: servicio.origen,
      destino: servicio.destino,
      metodoPago: servicio.metodoPago,
      ubicacionGPS: servicio.ubicacionGPS,
      tarifaMinima: servicio.tarifaMinima,
      requisitos: servicio.requisitos,
    },
  });
}

/**
 * Notificar alerta de emergencia a todos los conductores
 */
function notificarEmergencia(alerta) {
  broadcastARol('conductor', {
    tipo: 'emergencia',
    alerta,
  });
}

/**
 * Notificar código de radio a todos los conductores
 */
function notificarCodigoRadio(codigo) {
  broadcastARol('conductor', {
    tipo: 'codigo_radio',
    codigo,
  });
}

/**
 * Notificar actualización de servicio a un usuario
 */
function notificarServicioActualizado(uid, servicio) {
  enviarAUsuario(uid, {
    tipo: 'servicio_actualizado',
    servicio,
  });
  if (servicio?.id) {
    cacheServicios.delete(servicio.id);
    if (servicio.estado === 'completado' || servicio.estado === 'cancelado') {
      trackingViajes.delete(servicio.id);
    }
  }
}

/**
 * Releer un servicio y avisar por WebSocket a su cliente y su conductor
 * (para que el mapa en vivo cambie de estado al instante). Nunca lanza error.
 */
function notificarServicioPorId(servicioId) {
  if (!servicioId) return;
  db.collection('servicios').doc(servicioId).get().then((doc) => {
    if (!doc.exists) return;
    const servicio = { id: doc.id, ...doc.data() };
    if (servicio.clienteUid) notificarServicioActualizado(servicio.clienteUid, servicio);
    if (servicio.conductorUid) notificarServicioActualizado(servicio.conductorUid, servicio);
  }).catch(() => {});
}

/**
 * Obtener ubicaciones de conductores activos
 */
function estaConectado(uid) {
  const set = clientes.get(uid);
  return !!set && set.size > 0;
}

function obtenerUbicacionesConductores() {
  return Array.from(conductoresActivos.entries()).map(([uid, data]) => ({
    uid, ...data,
  }));
}

/**
 * Estadísticas de conexiones
 */
function obtenerEstadisticas() {
  return {
    totalConexiones: clientes.size,
    conductoresActivos: conductoresActivos.size,
    timestamp: Date.now(),
  };
}

module.exports = {
  inicializarWebSocket,
  enviarAUsuario,
  broadcastARol,
  broadcastATodos,
  notificarNuevoServicio,
  notificarEmergencia,
  notificarCodigoRadio,
  notificarServicioActualizado,
  notificarServicioPorId,
  estaConectado,
  obtenerUbicacionesConductores,
  obtenerEstadisticas,
};
