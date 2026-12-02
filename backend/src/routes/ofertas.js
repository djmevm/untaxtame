const express = require('express');
const router = express.Router();
const { db } = require('../firebase');
const verifyToken = require('../middleware/verifyToken');
const { obtenerPagosPendientes } = require('../utils/pagosPendientes');

// Conductor hace una oferta para un servicio
router.post('/:servicioId', verifyToken, async (req, res) => {
  const { servicioId } = req.params;
  const { conductorUid, conductorNombre, monto, mensaje } = req.body;

  if (!conductorUid || !conductorNombre || !monto) {
    return res.status(400).json({ error: 'Se requiere conductorUid, conductorNombre y monto' });
  }

  if (monto < 8000) {
    return res.status(400).json({ error: 'La tarifa mínima es $8,000 COP' });
  }

  try {
    // Verificar que el conductor no tenga un servicio activo
    const activoSnap = await db.collection('servicios')
      .where('conductorUid', '==', conductorUid)
      .where('estado', 'in', ['aceptado', 'conductor_en_sitio', 'en_curso'])
      .limit(1)
      .get();

    if (!activoSnap.empty) {
      const activo = activoSnap.docs[0].data();
      return res.status(403).json({
        error: 'Ya tienes un servicio en curso. Debes completarlo o cancelarlo antes de ofertar otro.',
        servicioActivoId: activo.id,
      });
    }

    // Obligatorio informar si el cliente pagó en los servicios ya terminados
    const pagosPendientes = await obtenerPagosPendientes(conductorUid);
    if (pagosPendientes.length > 0) {
      const p = pagosPendientes[0];
      return res.status(403).json({
        error: `Antes de ofertar debes informar si ${p.clienteNombre} pagó el servicio anterior (Mis Servicios).`,
        pagoPendiente: true,
        servicioId: p.id,
        totalPendientes: pagosPendientes.length,
      });
    }

    // Verificar si el conductor está penalizado
    const conductorPenDoc = await db.collection('usuarios').doc(conductorUid).get();
    if (conductorPenDoc.exists) {
      const cData = conductorPenDoc.data();
      if (cData.penalizado && cData.penalizadoHasta) {
        if (new Date(cData.penalizadoHasta) > new Date()) {
          const horasRestantes = Math.ceil((new Date(cData.penalizadoHasta) - new Date()) / (1000 * 60 * 60));
          return res.status(403).json({
            error: 'Estás penalizado por cancelaciones frecuentes. Podrás volver a ofertar en ' + horasRestantes + ' hora' + (horasRestantes > 1 ? 's' : '') + '.',
            penalizado: true,
            penalizadoHasta: cData.penalizadoHasta,
          });
        } else {
          // Penalización expirada, limpiar
          await db.collection('usuarios').doc(conductorUid).update({
            penalizado: false, penalizadoHasta: null, motivoPenalizacion: null,
          });
        }
      }
    }

    // Verificar saldo de billetera
    const configDoc = await db.collection('configuracion').doc('billetera').get();
    const billeteraConfig = configDoc.exists ? configDoc.data() : { activo: false };
    if (billeteraConfig.activo) {
      const saldoDoc = await db.collection('billeteras').doc(conductorUid).get();
      const saldo = saldoDoc.exists ? saldoDoc.data().saldo : 0;
      if (saldo <= 0) {
        return res.status(403).json({
          error: 'Tu saldo es $0. Recarga tu billetera para poder ofertar servicios.',
          saldo: 0,
        });
      }
    }

    // Verificar que el servicio existe y está pendiente
    const servicioRef = db.collection('servicios').doc(servicioId);
    const servicioDoc = await servicioRef.get();

    if (!servicioDoc.exists) {
      return res.status(404).json({ error: 'Servicio no encontrado' });
    }
    if (servicioDoc.data().estado !== 'pendiente') {
      return res.status(400).json({ error: 'El servicio ya no está disponible' });
    }

    // Verificar que el conductor no haya ofertado ya
    const ofertaExistente = await db.collection('servicios').doc(servicioId)
      .collection('ofertas')
      .where('conductorUid', '==', conductorUid)
      .get();

    if (!ofertaExistente.empty) {
      return res.status(400).json({ error: 'Ya hiciste una oferta para este servicio' });
    }

    // Obtener datos del conductor
    const conductorDoc = await db.collection('usuarios').doc(conductorUid).get();
    const conductorData = conductorDoc.exists ? conductorDoc.data() : {};

    const oferta = {
      conductorUid,
      conductorNombre,
      conductorPlaca: conductorData.placa || null,
      conductorCelular: conductorData.telefono || null,
      fotoVehiculo: conductorData.fotoVehiculo || null,
      serviciosOfrecidos: conductorData.serviciosOfrecidos || [],
      monto: parseInt(monto),
      mensaje: mensaje || '',
      estado: 'pendiente', // pendiente | aceptada | rechazada
      creadoEn: new Date().toISOString(),
    };

    const docRef = await db.collection('servicios').doc(servicioId)
      .collection('ofertas').add(oferta);

    // Actualizar contador de ofertas en el servicio
    const ofertasSnapshot = await db.collection('servicios').doc(servicioId)
      .collection('ofertas').get();

    await servicioRef.update({
      totalOfertas: ofertasSnapshot.size,
      actualizadoEn: new Date().toISOString(),
    });

    // Push al cliente: llegó una oferta
    try {
      const { enviarPushAUsuario } = require('../services/pushNotifications');
      const servicioData = servicioDoc.data();
      if (servicioData.clienteUid) {
        const totalOfertas = ofertasSnapshot.size;
        enviarPushAUsuario(servicioData.clienteUid, {
          titulo: '🚕 ¡Tienes una oferta de taxi!',
          cuerpo: `${conductorNombre} te ofrece llevarte por $${parseInt(monto).toLocaleString('es-CO')}. ¡Toca aquí para aceptar!`,
          datos: { tipo: 'nueva_oferta', servicioId, ofertaId: docRef.id, totalOfertas }
        });
      }

      // ═══ AVISO POR WHATSAPP (refuerzo para todos los clientes) ═══
      // Garantiza que el cliente se entere de las ofertas por WhatsApp,
      // aunque haya pedido por la app y no sepa navegarla (adultos mayores,
      // poca cultura digital). Puede elegir respondiendo el número por WhatsApp.
      // Obtener el celular: del servicio o, si falta, del perfil del cliente.
      let celularCliente = servicioData.clienteCelular;
      if (!celularCliente && servicioData.clienteUid) {
        try {
          const clienteDoc = await db.collection('usuarios').doc(servicioData.clienteUid).get();
          if (clienteDoc.exists) celularCliente = clienteDoc.data().telefono || null;
        } catch {}
      }

      if (celularCliente) {
        const numero = String(celularCliente).replace(/[^0-9]/g, '');
        // Normalizar a formato internacional de Colombia (57...) si viene local.
        const numeroWA = numero.length === 10 ? `57${numero}` : numero;
        const { enviarOfertaWhatsApp } = require('./whatsapp');
        await enviarOfertaWhatsApp(numeroWA, {
          servicioId,
          ofertaId: docRef.id,
          conductorNombre,
          conductorPlaca: conductorData.placa || 'N/A',
          monto: parseInt(monto),
          mensaje: mensaje || '',
        });
      }
    } catch (e) {
      console.error('[ofertas] Error notificando oferta al cliente:', e.message);
    }

    res.status(201).json({ message: 'Oferta enviada', ofertaId: docRef.id, oferta });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener ofertas de un servicio (para el cliente)
router.get('/:servicioId', verifyToken, async (req, res) => {
  const { servicioId } = req.params;

  try {
    const snapshot = await db.collection('servicios').doc(servicioId)
      .collection('ofertas')
      .orderBy('monto', 'asc')
      .get();

    const ofertas = [];
    for (const d of snapshot.docs) {
      const oferta = { id: d.id, ...d.data() };
      // Agregar reputación del conductor
      try {
        const conductorDoc = await db.collection('usuarios').doc(oferta.conductorUid).get();
        if (conductorDoc.exists) {
          const cData = conductorDoc.data();
          const rep = cData.reputacion;
          oferta.reputacion = typeof rep === 'object' ? rep : null;
          oferta.viajesCompletados = rep?.totalServicios || 0;
        }
      } catch {}
      ofertas.push(oferta);
    }

    res.json(ofertas);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cliente acepta una oferta
router.put('/:servicioId/aceptar/:ofertaId', verifyToken, async (req, res) => {
  const { servicioId, ofertaId } = req.params;

  try {
    const servicioRef = db.collection('servicios').doc(servicioId);
    const ofertaRef = db.collection('servicios').doc(servicioId)
      .collection('ofertas').doc(ofertaId);

    // Transacción: solo UNA oferta puede quedar aceptada para el servicio
    const resultado = await db.runTransaction(async (tx) => {
      const sDoc = await tx.get(servicioRef);
      if (!sDoc.exists) return { error: 404, mensaje: 'Servicio no encontrado' };
      if (sDoc.data().estado !== 'pendiente') return { error: 400, mensaje: 'El servicio ya no está disponible' };
      const oDoc = await tx.get(ofertaRef);
      if (!oDoc.exists) return { error: 404, mensaje: 'Oferta no encontrada' };
      const o = oDoc.data();
      tx.update(ofertaRef, { estado: 'aceptada' });
      tx.update(servicioRef, {
        conductorUid: o.conductorUid,
        conductorNombre: o.conductorNombre,
        conductorPlaca: o.conductorPlaca,
        conductorCelular: o.conductorCelular,
        tarifaAcordada: o.monto,
        estado: 'aceptado',
        actualizadoEn: new Date().toISOString(),
      });
      return { oferta: o, servicio: sDoc.data() };
    });

    if (resultado.error) {
      return res.status(resultado.error).json({ error: resultado.mensaje });
    }
    const oferta = resultado.oferta;
    const servicioDoc = { data: () => resultado.servicio };

    // Rechazar las demás ofertas
    const todasOfertas = await db.collection('servicios').doc(servicioId)
      .collection('ofertas').get();
    
    const batch = db.batch();
    todasOfertas.docs.forEach(doc => {
      if (doc.id !== ofertaId) {
        batch.update(doc.ref, { estado: 'rechazada' });
      }
    });
    await batch.commit();

    try { require('../services/websocket').notificarServicioPorId(servicioId); } catch (e) {}

    // Marcar conductor como no disponible
    await db.collection('usuarios').doc(oferta.conductorUid).update({ disponible: false });

    // Push al conductor: oferta aceptada
    try {
      const { enviarPushAUsuario } = require('../services/pushNotifications');
      enviarPushAUsuario(oferta.conductorUid, { titulo: 'Oferta aceptada', cuerpo: 'Tu oferta fue aceptada. Ve al punto de recogida.', datos: { tipo: 'oferta_aceptada', servicioId } });
    } catch (e) {}

    // Si el servicio fue solicitado por WhatsApp, notificar al cliente por WhatsApp
    const servicioData = servicioDoc.data();
    if (servicioData.fuenteSolicitud === 'whatsapp' && servicioData.clienteCelular) {
      try {
        const { notificarClienteWhatsApp } = require('./whatsapp');
        await notificarClienteWhatsApp(
          servicioData.clienteCelular,
          oferta.conductorNombre,
          oferta.conductorPlaca,
          oferta.conductorCelular
        );
      } catch (e) {
        console.error('[OFERTAS] Error notificando cliente WhatsApp:', e.message);
      }
    }

    res.json({
      message: 'Oferta aceptada',
      conductor: oferta.conductorNombre,
      tarifa: oferta.monto,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
