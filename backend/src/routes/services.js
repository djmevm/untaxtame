const express = require('express');
const router = express.Router();
const { db } = require('../firebase');
const { v4: uuidv4 } = require('uuid');
const verifyToken = require('../middleware/verifyToken');
const verifyAdmin = require('../middleware/verifyAdmin');
const { TARIFA_MINIMA } = require('../utils/tarifa');
const { descontarComision } = require('./billetera');
const { notificarServicioPorId } = require('../services/websocket');
const { obtenerPagosPendientes } = require('../utils/pagosPendientes');
const { bloqueoPorVersion } = require('../utils/versionMinima');

// Estados posibles: pendiente | aceptado | en_curso | conductor_en_sitio | completado | cancelado

// Obtener tarifa mínima
router.get('/tarifas', (req, res) => {
  res.json({ tarifaMinima: TARIFA_MINIMA });
});

// Cliente solicita un taxi
router.post('/solicitar', verifyToken, async (req, res) => {
  const { clienteUid, clienteNombre, clienteCelular, clienteDireccion, origen, destino, metodoPago, ubicacionGPS, destinoLat, destinoLng } = req.body;

  if (!clienteUid || !clienteNombre || !origen || !destino || !metodoPago) {
    return res.status(400).json({ error: 'Faltan campos requeridos' });
  }

  const metodosPagoValidos = ['daviplata', 'nequi', 'efectivo'];
  if (!metodosPagoValidos.includes(metodoPago.toLowerCase())) {
    return res.status(400).json({ error: 'Método de pago inválido: ' + metodoPago });
  }

  // Actualización obligatoria: sin la versión nueva no se puede pedir un taxi
  const debeActualizar = await bloqueoPorVersion(req.user.uid);
  if (debeActualizar) {
    return res.status(426).json({ error: debeActualizar, requiereActualizar: true });
  }

  try {
    const servicioId = uuidv4();

    // Si el origen es texto de coordenadas pero hay GPS, convertir a
    // dirección legible para que el conductor sepa a dónde ir.
    let origenLegible = origen;
    try {
      const pareceCoords = /^-?\d+\.\d+\s*,\s*-?\d+\.\d+$/.test(String(origen || '').trim());
      if ((pareceCoords || !origen) && ubicacionGPS?.lat) {
        const { direccionLegible } = require('../services/geocoding');
        const dir = await direccionLegible(ubicacionGPS.lat, ubicacionGPS.lng);
        if (dir) origenLegible = dir;
      }
    } catch (e) {}

    const servicio = {
      id: servicioId,
      clienteUid,
      clienteNombre,
      clienteCelular:   clienteCelular   || null,
      clienteDireccion: clienteDireccion || null,
      ubicacionGPS:     ubicacionGPS     || null,
      destinoLat:       destinoLat       || null,
      destinoLng:       destinoLng       || null,
      origen:           origenLegible,
      destino,
      metodoPago: metodoPago.toLowerCase(),
      estado: 'pendiente',
      conductorUid:     null,
      conductorNombre:  null,
      conductorPlaca:   null,
      conductorCelular: null,
      calificacion:     null,
      tarifaMinima:     TARIFA_MINIMA,
      tarifaAcordada:   null,
      totalOfertas:     0,
      requisitos:       req.body.requisitos || [],
      creadoEn: new Date().toISOString(),
      actualizadoEn: new Date().toISOString(),
    };

    await db.collection('servicios').doc(servicioId).set(servicio);

    // Contar conductores disponibles (aprobados y marcados como disponibles)
    let conductoresDisponibles = 0;
    try {
      const snap = await db.collection('usuarios')
        .where('rol', '==', 'conductor')
        .where('disponible', '==', true)
        .get();
      conductoresDisponibles = snap.size;
    } catch (e) {}

    // Push a conductores disponibles
    try {
      const { enviarPushAConductores } = require('../services/pushNotifications');
      enviarPushAConductores({ titulo: 'Nuevo servicio', cuerpo: clienteNombre + ': ' + origen + ' -> ' + destino, datos: { tipo: 'nuevo_servicio', servicioId } });
    } catch (e) {}

    // Respuesta con info del estado de la búsqueda (para que la app avise
    // al cliente de inmediato y sepa qué esperar).
    res.status(201).json({
      message: 'Servicio solicitado',
      servicio,
      conductoresDisponibles,
      sinConductores: conductoresDisponibles === 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Conductor acepta un servicio
router.put('/aceptar/:servicioId', verifyToken, async (req, res) => {
  const { conductorUid, conductorNombre } = req.body;

  if (!conductorUid || !conductorNombre) {
    return res.status(400).json({ error: 'Faltan datos del conductor' });
  }

  try {
    // Verificar si el conductor tiene un servicio activo
    const activoSnap = await db.collection('servicios')
      .where('conductorUid', '==', conductorUid)
      .where('estado', 'in', ['aceptado', 'en_curso'])
      .limit(1)
      .get();

    if (!activoSnap.empty) {
      const activo = activoSnap.docs[0].data();
      return res.status(403).json({
        error: 'Ya tienes un servicio en curso. Debes completarlo o cancelarlo antes de aceptar otro.',
        servicioActivoId: activo.id,
      });
    }

    // Verificar si el conductor está penalizado
    const conductorCheck = await db.collection('usuarios').doc(conductorUid).get();
    if (conductorCheck.exists) {
      const cData = conductorCheck.data();
      if (cData.penalizado && cData.penalizadoHasta) {
        if (new Date(cData.penalizadoHasta) > new Date()) {
          const horasRestantes = Math.ceil((new Date(cData.penalizadoHasta) - new Date()) / (1000 * 60 * 60));
          return res.status(403).json({
            error: `Estás penalizado por cancelaciones frecuentes. Podrás volver en ${horasRestantes} hora${horasRestantes > 1 ? 's' : ''}.`
          });
        } else {
          await db.collection('usuarios').doc(conductorUid).update({
            penalizado: false, penalizadoHasta: null, motivoPenalizacion: null,
          });
        }
      }
    }

    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();

    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });
    if (doc.data().estado !== 'pendiente') {
      return res.status(400).json({ error: 'El servicio ya no está disponible' });
    }

    // Obtener datos completos del conductor
    const conductorDoc = await db.collection('usuarios').doc(conductorUid).get();
    const conductorData = conductorDoc.exists ? conductorDoc.data() : {};

    await ref.update({
      conductorUid,
      conductorNombre,
      conductorPlaca:   conductorData.placa   || null,
      conductorCelular: conductorData.telefono || null,
      estado: 'aceptado',
      actualizadoEn: new Date().toISOString(),
    });

    // Marcar conductor como no disponible
    await db.collection('usuarios').doc(conductorUid).update({ disponible: false });

    notificarServicioPorId(req.params.servicioId);
    res.json({ message: 'Servicio aceptado', servicioId: req.params.servicioId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Conductor inicia el viaje (pasajero subió al taxi)
router.put('/iniciar/:servicioId', verifyToken, async (req, res) => {
  const { conductorUid } = req.body;
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    if (data.conductorUid !== conductorUid) return res.status(403).json({ error: 'No eres el conductor de este servicio' });
    if (data.estado !== 'conductor_en_sitio') return res.status(400).json({ error: 'El servicio no está en estado "conductor_en_sitio"' });

    await ref.update({
      estado: 'en_curso',
      iniciadoEn: new Date().toISOString(),
      actualizadoEn: new Date().toISOString(),
    });

    notificarServicioPorId(req.params.servicioId);
    res.json({ message: 'Viaje iniciado' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Conductor confirma llegada al punto de recogida
router.put('/llegada/:servicioId', verifyToken, async (req, res) => {
  const { conductorUid, ubicacionConductor } = req.body;
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    if (data.conductorUid !== conductorUid) return res.status(403).json({ error: 'No eres el conductor de este servicio' });
    // Ya marcado (p. ej. por la llegada automática por GPS): responder OK sin repetir avisos
    if (data.estado === 'conductor_en_sitio') {
      return res.json({ message: 'Llegada ya confirmada', yaConfirmada: true, gpsValidado: !!data.gpsValidadoLlegada });
    }
    if (!['aceptado', 'en_curso'].includes(data.estado)) return res.status(400).json({ error: 'El servicio no está en un estado válido para confirmar llegada' });

    // Validar GPS: si el cliente tiene ubicación, verificar que el conductor esté cerca (500m)
    let gpsValidado = false;
    if (ubicacionConductor && data.ubicacionGPS) {
      const dist = calcularDistanciaMetros(
        ubicacionConductor.lat, ubicacionConductor.lng,
        data.ubicacionGPS.lat, data.ubicacionGPS.lng
      );
      gpsValidado = dist <= 500; // 500 metros de tolerancia
    }

    await ref.update({
      estado: 'conductor_en_sitio',
      conductorEnSitioEn: new Date().toISOString(),
      gpsValidadoLlegada: gpsValidado,
      ubicacionConductorLlegada: ubicacionConductor || null,
      actualizadoEn: new Date().toISOString(),
    });

    notificarServicioPorId(req.params.servicioId);

    // Avisar al cliente que su taxi ya llegó (push en la app y WhatsApp si pidió por el chatbot)
    try {
      if (data.clienteUid) {
        const { enviarPushAUsuario } = require('../services/pushNotifications');
        enviarPushAUsuario(data.clienteUid, {
          titulo: '📍 ¡Tu taxi ya llegó!',
          cuerpo: `${data.conductorNombre || 'Tu conductor'}${data.conductorPlaca ? ` (placa ${data.conductorPlaca})` : ''} te espera en el punto. 🚕`,
          datos: { tipo: 'conductor_en_sitio', servicioId: req.params.servicioId },
        });
      }
      if (data.fuenteSolicitud === 'whatsapp' && data.clienteCelular) {
        require('./whatsapp').notificarLlegadaCliente(data.clienteCelular, {
          conductorNombre: data.conductorNombre,
          conductorPlaca: data.conductorPlaca,
          origen: data.origen,
        }).catch(() => {});
      }
    } catch (e) {}

    res.json({ message: 'Llegada confirmada', gpsValidado });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Verificar si aplica penalización antes de cancelar (para el cliente)
router.get('/verificar-penalizacion/:servicioId', verifyToken, async (req, res) => {
  try {
    const doc = await db.collection('servicios').doc(req.params.servicioId).get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    const configDoc = await db.collection('configuracion').doc('penalizaciones').get();
    const config = configDoc.exists ? configDoc.data() : { tiempoGraciaMinutos: 3, porcentajePenalizacion: 30, activo: true };

    if (!config.activo || data.estado !== 'conductor_en_sitio') {
      return res.json({ aplicaPenalizacion: false, motivo: 'No aplica penalización' });
    }

    // Verificar tiempo de gracia
    const llegadaEn = new Date(data.conductorEnSitioEn);
    const ahora = new Date();
    const minutosTranscurridos = (ahora - llegadaEn) / (1000 * 60);

    if (minutosTranscurridos <= (config.tiempoGraciaMinutos || 3)) {
      return res.json({
        aplicaPenalizacion: false,
        motivo: `Estás dentro del tiempo de gracia (${config.tiempoGraciaMinutos} min)`,
        minutosRestantes: Math.ceil((config.tiempoGraciaMinutos || 3) - minutosTranscurridos),
      });
    }

    // Verificar GPS real del conductor
    if (!data.gpsValidadoLlegada) {
      return res.json({
        aplicaPenalizacion: false,
        motivo: 'No se pudo validar la ubicación del conductor',
      });
    }

    const tarifa = data.tarifaAcordada || data.tarifaMinima || 8000;
    const porcentaje = config.porcentajePenalizacion || 30;
    const montoPenalizacion = Math.round((tarifa * porcentaje / 100) * 100) / 100;

    res.json({
      aplicaPenalizacion: true,
      montoPenalizacion,
      porcentaje,
      tarifa,
      tiempoGracia: config.tiempoGraciaMinutos,
      minutosEnSitio: Math.round(minutosTranscurridos),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Utilidad: calcular distancia en metros entre dos coordenadas
function calcularDistanciaMetros(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Servicios completados con el pago sin informar (obligatorio para poder ofertar)
const versionMarcada = new Set(); // uids ya marcados (evita una escritura por cada consulta)
router.get('/pagos-pendientes', verifyToken, async (req, res) => {
  try {
    // Solo la app 2.10.0 (versionCode 24) en adelante consulta esta ruta: sirve para saber
    // quién ya actualizó, aunque esa versión todavía no informe su número de versión.
    if (!versionMarcada.has(req.user.uid)) {
      versionMarcada.add(req.user.uid);
      db.collection('usuarios').doc(req.user.uid).get().then((d) => {
        if (d.exists && !(d.data().appVersionCode >= 24)) {
          return d.ref.update({ appVersion: '2.10.0', appVersionCode: 24, appVersionEn: new Date().toISOString() });
        }
      }).catch(() => {});
    }
    res.json(await obtenerPagosPendientes(req.user.uid));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// El conductor informa si el cliente pagó un servicio ya completado
router.put('/pago-conductor/:servicioId', verifyToken, async (req, res) => {
  const { clientePago } = req.body || {};
  if (typeof clientePago !== 'boolean') {
    return res.status(400).json({ error: 'Debes indicar si el cliente pagó (true o false)' });
  }
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });
    const data = doc.data();
    if (data.conductorUid !== req.user.uid) return res.status(403).json({ error: 'No eres el conductor de este servicio' });
    if (data.estado !== 'completado') return res.status(400).json({ error: 'El servicio aún no está completado' });
    await ref.update({ clientePago, pagoInformadoEn: new Date().toISOString(), actualizadoEn: new Date().toISOString() });
    res.json({ message: 'Pago registrado' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Marcar servicio como completado
router.put('/completar/:servicioId', verifyToken, async (req, res) => {
  const { clientePago, metodoPagoConfirmado } = req.body || {};
  if (typeof clientePago !== 'boolean') {
    return res.status(400).json({ error: 'Debes informar si el cliente pagó o no pagó para finalizar el servicio' });
  }

  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();

    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    await ref.update({
      estado: 'completado',
      completadoEn: new Date().toISOString(),
      actualizadoEn: new Date().toISOString(),
      clientePago: clientePago !== undefined ? clientePago : null,
      metodoPagoConfirmado: metodoPagoConfirmado || data.metodoPago,
    });
    notificarServicioPorId(req.params.servicioId);

    // Descontar comisión de la billetera del conductor
    let comisionResult = null;
    if (data.conductorUid) {
      const tarifa = data.tarifaAcordada || data.tarifaMinima || 8000;
      comisionResult = await descontarComision(data.conductorUid, req.params.servicioId, tarifa);
      await ref.update({ comision: comisionResult });
    }

    // Liberar conductor
    if (data.conductorUid) {
      await db.collection('usuarios').doc(data.conductorUid).update({ disponible: true });
    }

    // Notificar al cliente de WhatsApp que el servicio terminó y pedir calificación
    if (data.fuenteSolicitud === 'whatsapp' && data.clienteCelular) {
      try {
        const { notificarServicioCompletadoWhatsApp } = require('./whatsapp');
        await notificarServicioCompletadoWhatsApp(data.clienteCelular, {
          servicioId: req.params.servicioId,
          conductorNombre: data.conductorNombre,
          tarifa: data.tarifaAcordada || data.tarifaMinima || 8000,
          metodoPago: data.metodoPago,
        });
      } catch (e) {
        console.error('[SERVICES] Error notificando WhatsApp completado:', e.message);
      }
    }

    res.json({ message: 'Servicio completado', comision: comisionResult, clientePago });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancelar servicio (requiere motivo)
router.put('/cancelar/:servicioId', verifyToken, async (req, res) => {
  const { motivo, canceladoPor } = req.body;

  if (!motivo || motivo.trim().length < 5) {
    return res.status(400).json({ error: 'Debes escribir el motivo de la cancelación (mínimo 5 caracteres)' });
  }

  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();

    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    const uid = req.user.uid;
    const esConductor = uid === data.conductorUid;
    const esCliente = uid === data.clienteUid;

    // ═══ PENALIZACIÓN AL CLIENTE ═══
    let penalizacionCliente = null;
    if (esCliente && data.estado === 'conductor_en_sitio') {
      const configDoc = await db.collection('configuracion').doc('penalizaciones').get();
      const config = configDoc.exists ? configDoc.data() : { tiempoGraciaMinutos: 3, porcentajePenalizacion: 30, activo: true };

      if (config.activo && data.gpsValidadoLlegada) {
        const llegadaEn = new Date(data.conductorEnSitioEn);
        const ahora = new Date();
        const minutosTranscurridos = (ahora - llegadaEn) / (1000 * 60);

        if (minutosTranscurridos > (config.tiempoGraciaMinutos || 3)) {
          // Verificar que no haya doble penalización
          if (!data.penalizacionAplicada) {
            const tarifa = data.tarifaAcordada || data.tarifaMinima || 8000;
            const porcentaje = config.porcentajePenalizacion || 30;
            const montoPenalizacion = Math.round((tarifa * porcentaje / 100) * 100) / 100;

            penalizacionCliente = {
              monto: montoPenalizacion,
              porcentaje,
              tarifa,
              minutosEnSitio: Math.round(minutosTranscurridos),
              tiempoGracia: config.tiempoGraciaMinutos || 3,
              aplicadaEn: new Date().toISOString(),
            };

            // Registrar penalización en historial del cliente
            await db.collection('penalizaciones').add({
              clienteUid: data.clienteUid,
              clienteNombre: data.clienteNombre,
              conductorUid: data.conductorUid,
              conductorNombre: data.conductorNombre,
              servicioId: req.params.servicioId,
              monto: montoPenalizacion,
              porcentaje,
              tarifa,
              motivo: `Cancelación con conductor en sitio (${Math.round(minutosTranscurridos)} min esperando)`,
              estado: 'aplicada', // aplicada | disputada | revertida
              creadoEn: new Date().toISOString(),
            });

            // Transferir al conductor (agregar a su billetera)
            if (data.conductorUid) {
              const billRef = db.collection('billeteras').doc(data.conductorUid);
              const billDoc = await billRef.get();
              const saldoActual = billDoc.exists ? (billDoc.data().saldo || 0) : 0;
              const nuevoSaldo = Math.round((saldoActual + montoPenalizacion) * 100) / 100;

              await billRef.set({
                saldo: nuevoSaldo,
                actualizadoEn: new Date().toISOString(),
              }, { merge: true });

              await billRef.collection('movimientos').add({
                tipo: 'penalizacion_cliente',
                monto: montoPenalizacion,
                saldoAnterior: saldoActual,
                saldoNuevo: nuevoSaldo,
                servicioId: req.params.servicioId,
                clienteNombre: data.clienteNombre,
                descripcion: `Penalización por cancelación de ${data.clienteNombre}`,
                creadoEn: new Date().toISOString(),
              });

              // Notificar al conductor
              await db.collection('notificaciones').add({
                uid: data.conductorUid,
                tipo: 'penalizacion_recibida',
                titulo: '💰 Compensación recibida',
                mensaje: `${data.clienteNombre} canceló el servicio. Recibiste $${montoPenalizacion.toLocaleString('es-CO')} como compensación.`,
                leida: false,
                creadoEn: new Date().toISOString(),
              });
            }

            // Notificar al cliente
            await db.collection('notificaciones').add({
              uid: data.clienteUid,
              tipo: 'penalizacion_cobrada',
              titulo: '⚠️ Penalización aplicada',
              mensaje: `Se aplicó un cargo de $${montoPenalizacion.toLocaleString('es-CO')} por cancelar con el conductor en el punto de recogida.`,
              leida: false,
              creadoEn: new Date().toISOString(),
            });
          }
        }
      }
    }

    await ref.update({
      estado: 'cancelado',
      motivoCancelacion: motivo.trim(),
      canceladoPor: esConductor ? 'conductor' : 'cliente',
      canceladoUid: uid,
      penalizacionAplicada: penalizacionCliente || null,
      actualizadoEn: new Date().toISOString(),
    });
    notificarServicioPorId(req.params.servicioId);

    // Liberar conductor
    if (data.conductorUid) {
      await db.collection('usuarios').doc(data.conductorUid).update({ disponible: true });
    }

    // Si el conductor canceló, verificar penalización al conductor
    if (esConductor && data.conductorUid) {
      const hace30dias = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const cancelacionesSnap = await db.collection('servicios')
        .where('conductorUid', '==', data.conductorUid)
        .where('estado', '==', 'cancelado')
        .where('canceladoPor', '==', 'conductor')
        .get();

      const cancelacionesRecientes = cancelacionesSnap.docs
        .filter(d => d.data().actualizadoEn > hace30dias).length;

      if (cancelacionesRecientes >= 5) {
        const penalizadoHasta = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
        await db.collection('usuarios').doc(data.conductorUid).update({
          penalizado: true, penalizadoHasta, disponible: false, enServicio: false,
          motivoPenalizacion: '5 cancelaciones en los últimos 30 días — bloqueado 12 horas',
        });
        return res.json({ message: 'Servicio cancelado', penalizado: true, penalizadoHasta, cancelaciones: cancelacionesRecientes, penalizacionCliente });
      }
      res.json({ message: 'Servicio cancelado', cancelaciones: cancelacionesRecientes, penalizacionCliente });
    } else {
      res.json({ message: 'Servicio cancelado', penalizacionCliente });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Listar servicios pendientes (para conductores)
router.get('/pendientes', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('servicios')
      .where('estado', '==', 'pendiente')
      .orderBy('creadoEn', 'desc')
      .get();

    // No exponer clienteCelular a conductores antes de aceptar oferta
    const servicios = snapshot.docs.map(d => {
      const data = d.data();
      const { clienteCelular, ...sinCelular } = data;
      return sinCelular;
    });
    res.json(servicios);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Historial de servicios de un usuario
router.get('/historial/:uid/:rol', verifyToken, async (req, res) => {
  const { uid, rol } = req.params;
  const campo = rol === 'conductor' ? 'conductorUid' : 'clienteUid';

  // ?limit=N (opcional) — los sondeos frecuentes de la app piden pocos registros;
  // sin limit se devuelve todo (compatibilidad con versiones anteriores de la app)
  const limite = Math.min(parseInt(req.query.limit, 10) || 0, 500);

  try {
    let consulta = db.collection('servicios')
      .where(campo, '==', uid)
      .orderBy('creadoEn', 'desc');
    if (limite > 0) consulta = consulta.limit(limite);
    const snapshot = await consulta.get();

    const servicios = snapshot.docs.map(d => d.data());
    res.json(servicios);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Calificar un servicio completado
router.put('/calificar/:servicioId', verifyToken, async (req, res) => {
  const { calificacion, comentario } = req.body;
  const puntuacion = parseInt(calificacion);
  if (!puntuacion || puntuacion < 1 || puntuacion > 10) {
    return res.status(400).json({ error: 'La calificación debe ser entre 1 y 10' });
  }
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });
    if (doc.data().estado !== 'completado') {
      return res.status(400).json({ error: 'Solo se pueden calificar servicios completados' });
    }
    await ref.update({
      calificacion: {
        puntuacion,
        comentario: comentario || '',
        fecha: new Date().toISOString(),
      },
      actualizadoEn: new Date().toISOString(),
    });

    // Crear notificación para el conductor que REALIZÓ el servicio
    const servicio = doc.data();
    if (servicio.conductorUid) {
      await db.collection('notificaciones').add({
        uid: servicio.conductorUid,
        tipo: 'calificacion',
        titulo: `⭐ Nueva calificación: ${puntuacion}/10`,
        mensaje: comentario
          ? `${servicio.clienteNombre} te calificó con ${puntuacion}/10: "${comentario}"`
          : `${servicio.clienteNombre} te calificó con ${puntuacion}/10`,
        puntuacion,
        servicioId: req.params.servicioId,
        leida: false,
        creadoEn: new Date().toISOString(),
      });

      // Push al teléfono del conductor (según su perfil) para que lo vea al instante
      try {
        const { enviarPushAUsuario } = require('../services/pushNotifications');
        enviarPushAUsuario(servicio.conductorUid, {
          titulo: `⭐ Te calificaron con ${puntuacion}/10`,
          cuerpo: comentario
            ? `${servicio.clienteNombre}: "${comentario}"`
            : `${servicio.clienteNombre} calificó tu servicio.`,
          datos: { tipo: 'calificacion', servicioId: req.params.servicioId },
        });
      } catch (e) {}

      // Actualizar reputación del conductor
      try {
        const serviciosSnap = await db.collection('servicios')
          .where('conductorUid', '==', servicio.conductorUid)
          .where('estado', '==', 'completado')
          .get();

        const calificaciones = serviciosSnap.docs
          .map(d => d.data().calificacion?.puntuacion)
          .filter(p => p && p > 0);

        if (calificaciones.length > 0) {
          const promedio = calificaciones.reduce((a, b) => a + b, 0) / calificaciones.length;
          const reputacion = Math.round(promedio * 10); // porcentaje sobre 100

          await db.collection('usuarios').doc(servicio.conductorUid).update({
            reputacion: {
              promedio: Math.round(promedio * 10) / 10,
              porcentaje: reputacion,
              totalCalificaciones: calificaciones.length,
              totalServicios: serviciosSnap.size,
              actualizadoEn: new Date().toISOString(),
            },
          });
        }
      } catch (repErr) {
        console.error('Error actualizando reputación:', repErr.message);
      }
    }

    res.json({ message: 'Calificación guardada' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Calificar al CLIENTE (el conductor califica al pasajero tras completar)
router.put('/calificar-cliente/:servicioId', verifyToken, async (req, res) => {
  const { calificacion, comentario } = req.body;
  const puntuacion = parseInt(calificacion);
  if (!puntuacion || puntuacion < 1 || puntuacion > 10) {
    return res.status(400).json({ error: 'La calificación debe ser entre 1 y 10' });
  }
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });
    const servicio = doc.data();
    if (servicio.estado !== 'completado') {
      return res.status(400).json({ error: 'Solo se pueden calificar servicios completados' });
    }

    await ref.update({
      calificacionCliente: {
        puntuacion,
        comentario: comentario || '',
        fecha: new Date().toISOString(),
      },
      actualizadoEn: new Date().toISOString(),
    });

    // Recalcular la reputación del cliente
    if (servicio.clienteUid) {
      try {
        const serviciosSnap = await db.collection('servicios')
          .where('clienteUid', '==', servicio.clienteUid)
          .where('estado', '==', 'completado')
          .get();

        const calificaciones = serviciosSnap.docs
          .map(d => d.data().calificacionCliente?.puntuacion)
          .filter(p => p && p > 0);

        if (calificaciones.length > 0) {
          const promedio = calificaciones.reduce((a, b) => a + b, 0) / calificaciones.length;
          await db.collection('usuarios').doc(servicio.clienteUid).update({
            reputacionCliente: {
              promedio: Math.round(promedio * 10) / 10,
              porcentaje: Math.round(promedio * 10),
              totalCalificaciones: calificaciones.length,
              totalServicios: serviciosSnap.size,
              actualizadoEn: new Date().toISOString(),
            },
          });
        }
      } catch (repErr) {
        console.error('Error actualizando reputación del cliente:', repErr.message);
      }

      // Notificar al cliente (interna + push)
      try {
        await db.collection('notificaciones').add({
          uid: servicio.clienteUid,
          tipo: 'calificacion_cliente',
          titulo: `⭐ El conductor te calificó: ${puntuacion}/10`,
          mensaje: comentario
            ? `${servicio.conductorNombre || 'Tu conductor'}: "${comentario}"`
            : `${servicio.conductorNombre || 'Tu conductor'} calificó tu comportamiento como pasajero.`,
          puntuacion,
          servicioId: req.params.servicioId,
          leida: false,
          creadoEn: new Date().toISOString(),
        });
        const { enviarPushAUsuario } = require('../services/pushNotifications');
        enviarPushAUsuario(servicio.clienteUid, {
          titulo: `⭐ Te calificaron con ${puntuacion}/10`,
          cuerpo: 'Tu conductor calificó tu viaje. ¡Gracias por usar UntaXtame!',
          datos: { tipo: 'calificacion_cliente', servicioId: req.params.servicioId },
        });
      } catch (e) {}
    }

    res.json({ message: 'Calificación del cliente guardada' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ranking: mejor taxista y mejor cliente (admin) — para premiación
router.get('/ranking', verifyToken, async (req, res) => {
  try {
    // Rango de fechas opcional (?desde=ISO&hasta=ISO). Por defecto, año en curso.
    const ahora = new Date();
    const desde = req.query.desde
      ? new Date(req.query.desde)
      : new Date(Date.UTC(ahora.getUTCFullYear(), 0, 1));
    const hasta = req.query.hasta ? new Date(req.query.hasta) : ahora;

    const snap = await db.collection('servicios')
      .where('estado', '==', 'completado')
      .get();

    // Acumuladores por conductor y por cliente
    const conductores = {}; // uid → { nombre, placa, sumaCalif, nCalif, nServicios }
    const clientes = {};    // uid → { nombre, sumaCalif, nCalif, nServicios }

    snap.docs.forEach((d) => {
      const s = d.data();
      const fecha = s.creadoEn ? new Date(s.creadoEn) : null;
      if (fecha && (fecha < desde || fecha > hasta)) return;

      // Conductor
      if (s.conductorUid) {
        const c = conductores[s.conductorUid] || {
          uid: s.conductorUid, nombre: s.conductorNombre || '—', placa: s.conductorPlaca || '',
          sumaCalif: 0, nCalif: 0, nServicios: 0,
        };
        c.nServicios += 1;
        const p = s.calificacion?.puntuacion;
        if (p && p > 0) { c.sumaCalif += p; c.nCalif += 1; }
        conductores[s.conductorUid] = c;
      }

      // Cliente
      if (s.clienteUid) {
        // Clasificar fuente: WhatsApp (uid "whatsapp_..." o fuenteSolicitud) vs App
        const esWhatsApp = s.fuenteSolicitud === 'whatsapp' || String(s.clienteUid).startsWith('whatsapp_');
        const cl = clientes[s.clienteUid] || {
          uid: s.clienteUid,
          nombre: s.clienteNombre || '—',
          fuente: esWhatsApp ? 'whatsapp' : 'app',
          celular: s.clienteCelular || null,
          sumaCalif: 0, nCalif: 0, nServicios: 0,
        };
        cl.nServicios += 1;
        const pc = s.calificacionCliente?.puntuacion;
        if (pc && pc > 0) { cl.sumaCalif += pc; cl.nCalif += 1; }
        clientes[s.clienteUid] = cl;
      }
    });

    const armar = (obj) => Object.values(obj).map((x) => ({
      ...x,
      promedio: x.nCalif > 0 ? Math.round((x.sumaCalif / x.nCalif) * 10) / 10 : 0,
    }));

    // Orden: primero por promedio, luego por cantidad de servicios
    const rankConductores = armar(conductores).sort((a, b) =>
      b.promedio - a.promedio || b.nServicios - a.nServicios
    );
    const rankClientes = armar(clientes).sort((a, b) =>
      b.promedio - a.promedio || b.nServicios - a.nServicios
    );

    res.json({
      desde: desde.toISOString(),
      hasta: hasta.toISOString(),
      conductores: rankConductores,
      clientes: rankClientes,
    });
  } catch (err) {
    console.error('[ranking] Error:', err.message);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Configuración de penalizaciones (admin)
router.get('/penalizaciones/config', verifyToken, async (req, res) => {
  try {
    const doc = await db.collection('configuracion').doc('penalizaciones').get();
    res.json(doc.exists ? doc.data() : { tiempoGraciaMinutos: 3, porcentajePenalizacion: 30, activo: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/penalizaciones/config', verifyToken, verifyAdmin, async (req, res) => {
  try {
    await db.collection('configuracion').doc('penalizaciones').set(req.body, { merge: true });
    const doc = await db.collection('configuracion').doc('penalizaciones').get();
    res.json({ message: 'Configuración actualizada', config: doc.data() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reporte de penalizaciones (admin)
router.get('/penalizaciones/reporte', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('penalizaciones').orderBy('creadoEn', 'desc').limit(100).get();
    const penalizaciones = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    const totalIngresos = penalizaciones.filter(p => p.estado === 'aplicada').reduce((a, p) => a + (p.monto || 0), 0);
    const totalDisputadas = penalizaciones.filter(p => p.estado === 'disputada').length;
    res.json({ penalizaciones, totalIngresos, totalDisputadas, total: penalizaciones.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Disputar penalización (admin puede revertir)
router.put('/penalizaciones/:penId/revertir', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const ref = db.collection('penalizaciones').doc(req.params.penId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Penalización no encontrada' });
    await ref.update({ estado: 'revertida', revertidaEn: new Date().toISOString(), revertidaPor: req.user.uid });
    res.json({ message: 'Penalización revertida' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Verificar si el conductor tiene un servicio activo
router.get('/activo/:uid', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('servicios')
      .where('conductorUid', '==', req.params.uid)
      .where('estado', 'in', ['aceptado', 'conductor_en_sitio', 'en_curso'])
      .limit(1)
      .get();

    if (snapshot.empty) {
      return res.json({ tieneActivo: false, servicio: null });
    }

    const servicio = snapshot.docs[0].data();
    res.json({ tieneActivo: true, servicio });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Todos los servicios (admin)
router.get('/todos', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('servicios')
      .orderBy('creadoEn', 'desc')
      .get();

    const servicios = snapshot.docs.map(d => d.data());
    res.json(servicios);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancelar servicio desde el panel admin
router.put('/admin-cancelar/:servicioId', verifyToken, verifyAdmin, async (req, res) => {
  const { motivo } = req.body;
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    if (['completado', 'cancelado'].includes(data.estado)) {
      return res.status(400).json({ error: 'Este servicio ya está finalizado' });
    }

    await ref.update({
      estado: 'cancelado',
      motivoCancelacion: motivo || 'Cancelado por administrador',
      canceladoPor: 'admin',
      canceladoUid: req.user.uid,
      actualizadoEn: new Date().toISOString(),
    });

    // Liberar conductor
    if (data.conductorUid) {
      await db.collection('usuarios').doc(data.conductorUid).update({ disponible: true });
    }

    res.json({ message: 'Servicio cancelado por administrador' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Marcar pago de servicio (admin)
router.put('/pago/:servicioId', verifyToken, verifyAdmin, async (req, res) => {
  const { clientePago } = req.body;
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    await ref.update({ clientePago: clientePago === true, actualizadoEn: new Date().toISOString() });
    res.json({ message: 'Estado de pago actualizado' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Completar servicio desde el panel admin
router.put('/admin-completar/:servicioId', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    const data = doc.data();
    if (['completado', 'cancelado'].includes(data.estado)) {
      return res.status(400).json({ error: 'Este servicio ya está finalizado' });
    }

    await ref.update({
      estado: 'completado',
      completadoPor: 'admin',
      completadoUid: req.user.uid,
      actualizadoEn: new Date().toISOString(),
    });

    // Liberar conductor
    if (data.conductorUid) {
      await db.collection('usuarios').doc(data.conductorUid).update({ disponible: true });
    }

    res.json({ message: 'Servicio completado por administrador' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Eliminar servicio permanentemente (admin)
router.delete('/:servicioId', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const ref = db.collection('servicios').doc(req.params.servicioId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Servicio no encontrado' });

    // Eliminar subcolecciones (ofertas, chat)
    const ofertasSnap = await ref.collection('ofertas').get();
    const chatSnap = await ref.collection('chat').get();
    const batch = db.batch();
    ofertasSnap.forEach(d => batch.delete(d.ref));
    chatSnap.forEach(d => batch.delete(d.ref));
    batch.delete(ref);
    await batch.commit();

    res.json({ message: 'Servicio eliminado permanentemente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
