const express = require('express');
const router = express.Router();
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const { db } = require('../firebase');
const verifyToken = require('../middleware/verifyToken');
const verifyAdmin = require('../middleware/verifyAdmin');
const {
  parsearFechaHora,
  validarCantidadPasajeros,
  estaEnZonaCobertura,
  TARIFA_MADRUGADA,
} = require('../services/viajesProgramados');

// ═══ ESTADOS DE CONVERSACIÓN PARA SOLICITUD DE TAXI VÍA WHATSAPP ═══
// Estados: idle | esperando_pago | esperando_ubicacion | servicio_activo
const estadosConversacion = new Map(); // telefono → { estado, datos, timestamp }

// Limpiar estados viejos cada 30 minutos
setInterval(() => {
  const ahora = Date.now();
  estadosConversacion.forEach((val, key) => {
    if (ahora - val.timestamp > 30 * 60 * 1000) {
      estadosConversacion.delete(key);
    }
  });
}, 30 * 60 * 1000);

function getEstado(telefono) {
  return estadosConversacion.get(telefono) || { estado: 'idle', datos: {}, timestamp: Date.now() };
}

function setEstado(telefono, estado, datos = {}) {
  const actual = estadosConversacion.get(telefono) || { datos: {} };
  estadosConversacion.set(telefono, {
    estado,
    datos: { ...actual.datos, ...datos },
    timestamp: Date.now(),
  });
}

function limpiarEstado(telefono) {
  estadosConversacion.delete(telefono);
}

const VERIFY_TOKEN = 'untaxtame2026';
const PHONE_NUMBER_ID = '1242386332287027';
const WABA_ID = '225661571844047';

// Token permanente de WhatsApp Business API (nunca expira)
function getToken() {
  return 'EAAOdCkPftXYBRwurCy3ZAX4vAtPuLK3X9zMmoWTga6zklGdmpELcXARG7vnaG9wnIBlIa6dIhgFXEaJZCujGYdes8axKUG8uPXDIyKOZBIhZAHuteXEj6FGKJ2xNusoJmsXvRbNBfo6bQ6mKXWpJZB0xw4voOkZCALUbzSg0tSgG159ZBELbZCNj7G3XAddKvkeIVgZDZD';
}

// Proxy para servir media de WhatsApp (audio, imagen, video, documentos)
// Meta solo mantiene las URLs temporales ~14 días, este endpoint re-descarga on-demand
router.get('/media/:mediaId', async (req, res) => {
  const { mediaId } = req.params;

  // CORS headers para permitir acceso desde el panel admin
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  try {
    // Paso 1: Obtener URL temporal de Meta
    const mediaResponse = await fetch(`https://graph.facebook.com/v25.0/${mediaId}`, {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    const mediaData = await mediaResponse.json();

    if (mediaData.error || !mediaData.url) {
      return res.status(404).json({ error: 'Media no disponible o expirado' });
    }

    // Paso 2: Descargar de Meta
    const fileResponse = await fetch(mediaData.url, {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });

    if (!fileResponse.ok) {
      return res.status(502).json({ error: 'Error descargando media de Meta' });
    }

    // Paso 3: Servir al cliente con el content-type correcto
    const contentType = mediaData.mime_type || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400'); // Cache 24h

    const buffer = await fileResponse.buffer();
    res.send(buffer);
  } catch (e) {
    console.error('[WA] Error proxy media:', e.message);
    res.status(500).json({ error: 'Error obteniendo media' });
  }
});

// Webhook verification (GET)
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('[WA] Webhook verificado');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// Recibir mensajes (POST)
router.post('/webhook', async (req, res) => {
  try {
    const body = req.body;

    // Diagnóstico: registrar cada aviso que llega de Meta (remitente, tipo), aunque falle el proceso.
    // Se guarda en 'whatsapp_webhook_log' y se borra solo lo de más de 7 días (ver limpieza abajo).
    try {
      for (const e of body?.entry || []) for (const ch of e.changes || []) {
        const v = ch.value || {};
        for (const m of v.messages || []) {
          db.collection('whatsapp_webhook_log').add({
            from: m.from || null, tipo: m.type || null, field: ch.field || null,
            contacto: (v.contacts || []).map((c) => ({ wa_id: c.wa_id || null, user_id: c.user_id || null })),
            creadoEn: new Date().toISOString(),
          }).catch(() => {});
        }
        for (const st of v.statuses || []) {
          if (st.status === 'failed') {
            db.collection('whatsapp_webhook_log').add({
              from: st.recipient_id || null, tipo: 'status_failed', errores: st.errors || null,
              creadoEn: new Date().toISOString(),
            }).catch(() => {});
          }
        }
      }
    } catch (e) {}

    if (body.object === 'whatsapp_business_account') {
      const entries = body.entry || [];
      for (const entry of entries) {
        const changes = entry.changes || [];
        for (const change of changes) {
          if (change.field === 'messages') {
            const messages = change.value.messages || [];
            const contacts = change.value.contacts || [];
            for (const msg of messages) {
             try {
              // Usuarios con "nombre de usuario" de WhatsApp llegan SIN número (from = null) y solo
              // con su BSUID (user_id, ej. "CO.2965532917143288"). En ese caso usamos el BSUID como
              // identificador del cliente; enviarMensaje() le responde con "recipient" en vez de "to".
              if (!msg.from) {
                const porContacto = contacts.length === 1 ? contacts[0] : null;
                msg.from = msg.from_user_id || msg.user_id || porContacto?.wa_id || porContacto?.user_id || null;
              }
              if (!msg.from) throw new Error('Mensaje sin remitente (ni número ni BSUID)');
              const contacto = contacts.find(c => c.wa_id === msg.from || c.user_id === msg.from)
                || (contacts.length === 1 ? contacts[0] : {});
              const nombre = contacto.profile?.name || msg.from;

              // Obtener contenido según tipo de mensaje
              let texto = `[${msg.type}]`;
              let mediaUrl = null;

              if (msg.type === 'text') {
                texto = msg.text.body;
              } else if (['image', 'video', 'audio', 'document', 'sticker'].includes(msg.type)) {
                const mediaId = msg[msg.type]?.id;
                const caption = msg[msg.type]?.caption || '';
                texto = caption || `[${msg.type}]`;

                // Obtener URL del media y descargarlo
                if (mediaId) {
                  try {
                    // Obtener URL temporal de Meta y guardar el mediaId para re-descarga futura
                    const mediaResponse = await fetch(`https://graph.facebook.com/v25.0/${mediaId}`, {
                      headers: { 'Authorization': 'Bearer ' + getToken() },
                    });
                    const mediaData = await mediaResponse.json();

                    if (mediaData.url) {
                      // Guardar URL proxy sin /api para evitar CORS/Helmet
                      mediaUrl = `https://untaxtame-production.up.railway.app/whatsapp/media/${mediaId}`;
                    }
                  } catch (e) {
                    console.error('[WA] Error obteniendo media URL:', e.message);
                  }
                }
              } else if (msg.type === 'location') {
                texto = `📍 Ubicación: ${msg.location.latitude}, ${msg.location.longitude}`;
                
                // Procesar ubicación para solicitud de taxi
                const estadoConv = getEstado(msg.from);
                if (estadoConv.estado === 'esperando_ubicacion') {
                  const respuestaUbi = await procesarUbicacion(msg.from, msg.location.latitude, msg.location.longitude, nombre);
                  if (respuestaUbi) {
                    try {
                      await db.collection('whatsapp_mensajes').add({
                        telefono: msg.from, nombre: 'UntaXtame Bot', texto: respuestaUbi,
                        tipo: 'enviado', tipoMensaje: 'text', enviadoPor: 'bot', creadoEn: new Date().toISOString(),
                      });
                      await db.collection('whatsapp_conversaciones').doc(msg.from).set({
                        ultimoMensaje: respuestaUbi, ultimoTipo: 'enviado', actualizadoEn: new Date().toISOString(),
                      }, { merge: true });
                    } catch (e) {}
                  }
                } else {
                  // Ubicación recibida sin contexto, ofrecer servicio
                  const resp = await procesarUbicacionDirecta(msg.from, msg.location.latitude, msg.location.longitude, nombre);
                  if (resp) {
                    try {
                      await db.collection('whatsapp_mensajes').add({
                        telefono: msg.from, nombre: 'UntaXtame Bot', texto: resp,
                        tipo: 'enviado', tipoMensaje: 'text', enviadoPor: 'bot', creadoEn: new Date().toISOString(),
                      });
                      await db.collection('whatsapp_conversaciones').doc(msg.from).set({
                        ultimoMensaje: resp, ultimoTipo: 'enviado', actualizadoEn: new Date().toISOString(),
                      }, { merge: true });
                    } catch (e) {}
                  }
                }
              } else if (msg.type === 'contacts') {
                texto = `👤 Contacto compartido`;
              } else if (msg.type === 'unsupported') {
                texto = `⚠️ Mensaje no soportado`;
              } else if (msg.type === 'interactive') {
                // Respuesta a botones/listas interactivas
                const respInteractiva = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '[interactivo]';
                texto = respInteractiva;
              } else if (msg.type === 'button') {
                texto = msg.button?.text || '[botón]';
              } else if (msg.type === 'reaction') {
                texto = `${msg.reaction?.emoji || '👍'} (reacción)`;
              } else if (msg.type === 'order') {
                texto = `🛒 Pedido recibido`;
              } else {
                texto = `[${msg.type || 'desconocido'}]`;
              }

              // Guardar mensaje en Firestore
              try {
                await db.collection('whatsapp_mensajes').add({
                  telefono: msg.from,
                  nombre,
                  texto,
                  tipo: 'recibido',
                  tipoMensaje: msg.type,
                  mediaUrl,
                  timestamp: msg.timestamp ? new Date(parseInt(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
                  creadoEn: new Date().toISOString(),
                });

                // Actualizar o crear conversación
                const convRef = db.collection('whatsapp_conversaciones').doc(msg.from);
                await convRef.set({
                  telefono: msg.from,
                  nombre,
                  ultimoMensaje: msg.type === 'text' ? msg.text.body : `[${msg.type}]`,
                  ultimoTipo: 'recibido',
                  actualizadoEn: new Date().toISOString(),
                  noLeidos: (await convRef.get()).exists
                    ? ((await convRef.get()).data().noLeidos || 0) + 1
                    : 1,
                }, { merge: true });
              } catch (e) {
                console.error('[WA] Error guardando mensaje:', e.message);
              }

              // Guardar el nombre del perfil de WhatsApp en el estado (si Meta lo envía)
              // para poder mostrarlo en servicios, ranking y panel admin.
              if (nombre && nombre !== msg.from) {
                const est = getEstado(msg.from);
                setEstado(msg.from, est.estado, { nombrePerfilWA: nombre });
              }

              // Cliente bloqueado desde el panel admin: el mensaje queda guardado, pero el bot no responde
              if (await estaBloqueadoWA(msg.from)) continue;

              // Bot automático responde
              if (msg.type === 'text') {
                const respuesta = await procesarMensaje(msg.from, msg.text.body);

                // Guardar respuesta del bot
                if (respuesta) {
                  try {
                    await db.collection('whatsapp_mensajes').add({
                      telefono: msg.from,
                      nombre: 'UntaXtame Bot',
                      texto: respuesta,
                      tipo: 'enviado',
                      tipoMensaje: 'text',
                      enviadoPor: 'bot',
                      creadoEn: new Date().toISOString(),
                    });

                    await db.collection('whatsapp_conversaciones').doc(msg.from).set({
                      ultimoMensaje: respuesta,
                      ultimoTipo: 'enviado',
                      actualizadoEn: new Date().toISOString(),
                    }, { merge: true });
                  } catch (e) {}
                }
              }
             } catch (errMsg) {
              // Un mensaje con error no debe impedir procesar los demás
              console.error('[WA] Error procesando mensaje:', errMsg.message);
              db.collection('whatsapp_webhook_log').add({
                from: msg?.from || null, tipo: 'error_mensaje', tipoMensaje: msg?.type || null,
                error: String(errMsg.message).slice(0, 300), creadoEn: new Date().toISOString(),
              }).catch(() => {});
             }
            }
          }
        }
      }
    }
  } catch (e) {
    console.error('[WA] Error:', e.message);
    db.collection('whatsapp_webhook_log').add({
      tipo: 'error_proceso', error: String(e.message).slice(0, 300), creadoEn: new Date().toISOString(),
    }).catch(() => {});
  }
  res.sendStatus(200);
});

// Limpiar el registro de diagnóstico del webhook (más de 7 días), cada 12 h
setInterval(async () => {
  try {
    const limite = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const viejos = await db.collection('whatsapp_webhook_log').where('creadoEn', '<', limite).limit(400).get();
    const batch = db.batch();
    viejos.docs.forEach((d) => batch.delete(d.ref));
    if (!viejos.empty) await batch.commit();
  } catch (e) {}
}, 12 * 60 * 60 * 1000).unref();

// Procesar mensaje de texto con flujo conversacional
async function procesarMensaje(telefono, texto) {
  const textoLower = texto.trim().toLowerCase();
  let estadoConv = getEstado(telefono);

  // Si el servicio que el bot recuerda ya fue cancelado (auto-cancelación, panel admin, app) o
  // completado, soltar ese estado: antes el cliente seguía viendo 'Ya tienes un servicio activo'.
  if (estadoConv.estado === 'servicio_activo' && estadoConv.datos?.servicioId) {
    try {
      const sDoc = await db.collection('servicios').doc(estadoConv.datos.servicioId).get();
      if (!sDoc.exists || ['cancelado', 'completado'].includes(sDoc.data().estado)) {
        limpiarEstado(telefono);
        estadoConv = getEstado(telefono);
      }
    } catch (e) {}
  }
  let respuesta = '';

  // ═══ ESTADO: ESPERANDO CALIFICACIÓN (escala 1-10) ═══
  if (estadoConv.estado === 'esperando_calificacion') {
    // Omitir calificación
    if (textoLower === '0' || textoLower.includes('omitir') || textoLower === 'no') {
      limpiarEstado(telefono);
      respuesta = '👍 Sin problema. ¡Gracias por usar UntaXtame!\n\nEscribe *1* cuando necesites otro taxi.';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }

    const calificacion = parseInt(textoLower);
    if (calificacion >= 1 && calificacion <= 10) {
      const servicioId = estadoConv.datos.servicioId;
      const conductorNombre = estadoConv.datos.conductorNombre;

      // Guardar calificación 1-10 (misma escala que la app y el backend)
      try {
        await db.collection('servicios').doc(servicioId).update({
          calificacion: {
            puntuacion: calificacion,
            comentario: '',
            fecha: new Date().toISOString(),
          },
          calificadoEn: new Date().toISOString(),
        });

        // Recalcular reputación del conductor y notificarlo (push)
        const sdoc = await db.collection('servicios').doc(servicioId).get();
        const svc = sdoc.exists ? sdoc.data() : null;
        if (svc && svc.conductorUid) {
          try {
            const serviciosSnap = await db.collection('servicios')
              .where('conductorUid', '==', svc.conductorUid)
              .where('estado', '==', 'completado')
              .get();
            const califs = serviciosSnap.docs
              .map(d => d.data().calificacion?.puntuacion)
              .filter(p => p && p > 0);
            if (califs.length > 0) {
              const prom = califs.reduce((a, b) => a + b, 0) / califs.length;
              await db.collection('usuarios').doc(svc.conductorUid).update({
                reputacion: {
                  promedio: Math.round(prom * 10) / 10,
                  porcentaje: Math.round(prom * 10),
                  totalCalificaciones: califs.length,
                  totalServicios: serviciosSnap.size,
                  actualizadoEn: new Date().toISOString(),
                },
              });
            }
            const { enviarPushAUsuario } = require('../services/pushNotifications');
            enviarPushAUsuario(svc.conductorUid, {
              titulo: `⭐ Te calificaron con ${calificacion}/10`,
              cuerpo: `${svc.clienteNombre || 'Un cliente'} calificó tu servicio.`,
              datos: { tipo: 'calificacion', servicioId },
            });
          } catch (e) {}
        }
      } catch (e) {}

      limpiarEstado(telefono);
      respuesta = `⭐ *${calificacion}/10*\n\n` +
        `¡Gracias por calificar a *${conductorNombre}*!\n\n` +
        `🚕 ¡Gracias por usar UntaXtame! Escribe *1* cuando necesites otro taxi.`;
    } else {
      respuesta = '⭐ *¿Cómo calificas el servicio?*\n\n' +
        'Responde con un número del *1* al *10*:\n' +
        '1 = Muy malo  ·  10 = Excelente\n\n' +
        '_O escribe *0* para omitir._';
    }
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ ESTADO: ESPERANDO MÉTODO DE PAGO ═══
  if (estadoConv.estado === 'esperando_pago') {
    if (textoLower === '1' || textoLower.includes('efectivo')) {
      // Si ya tiene ubicación guardada (envió ubicación primero), pedir destino
      if (estadoConv.datos.ubicacionDirecta) {
        const ubi = estadoConv.datos.ubicacionDirecta;
        let direccion = `${ubi.lat.toFixed(5)}, ${ubi.lng.toFixed(5)}`;
        try {
          const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${ubi.lat},${ubi.lng}&key=AIzaSyCz_s1BIBL0E9rJfQRXQ4lgnPb6GR9IiJE`);
          const geoData = await geoRes.json();
          if (geoData.results && geoData.results[0]) direccion = geoData.results[0].formatted_address;
        } catch (e) {}
        setEstado(telefono, 'esperando_destino', { origen: direccion, lat: ubi.lat, lng: ubi.lng, metodoPago: 'efectivo', nombre: estadoConv.datos.nombre || telefono });
        respuesta = '✅ Método de pago: *Efectivo*\n' +
          '📍 Recogida: *' + direccion + '*\n\n' +
          '🏁 ¿Hacia dónde vas?\n\n' +
          'Escribe la dirección de destino:\n' +
          '👉 Ej: _Barrio el Centro, frente al parque_\n\n' +
          '0️⃣ Cancelar';
      } else {
        setEstado(telefono, 'esperando_ubicacion', { metodoPago: 'efectivo' });
        respuesta = '✅ Método de pago: *Efectivo*\n\n' +
          '📍 ¿Dónde te recogemos?\n\n' +
          'Escribe tu dirección de recogida:\n' +
          '👉 Ej: _Calle 20 con Carrera 15, barrio Centro_\n\n' +
          '0️⃣ Cancelar';
      }
    } else if (textoLower === '2' || textoLower.includes('electr') || textoLower.includes('nequi') || textoLower.includes('daviplata')) {
      if (estadoConv.datos.ubicacionDirecta) {
        const ubi = estadoConv.datos.ubicacionDirecta;
        let direccion = `${ubi.lat.toFixed(5)}, ${ubi.lng.toFixed(5)}`;
        try {
          const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${ubi.lat},${ubi.lng}&key=AIzaSyCz_s1BIBL0E9rJfQRXQ4lgnPb6GR9IiJE`);
          const geoData = await geoRes.json();
          if (geoData.results && geoData.results[0]) direccion = geoData.results[0].formatted_address;
        } catch (e) {}
        setEstado(telefono, 'esperando_destino', { origen: direccion, lat: ubi.lat, lng: ubi.lng, metodoPago: 'daviplata', nombre: estadoConv.datos.nombre || telefono });
        respuesta = '✅ Método de pago: *Electrónico*\n' +
          '📍 Recogida: *' + direccion + '*\n\n' +
          '🏁 ¿Hacia dónde vas?\n\n' +
          'Escribe la dirección de destino:\n' +
          '👉 Ej: _Barrio el Centro, frente al parque_\n\n' +
          '0️⃣ Cancelar';
      } else {
        setEstado(telefono, 'esperando_ubicacion', { metodoPago: 'daviplata' });
        respuesta = '✅ Método de pago: *Electrónico (Nequi/Daviplata)*\n\n' +
          '📍 ¿Dónde te recogemos?\n\n' +
          'Escribe tu dirección de recogida:\n' +
          '👉 Ej: _Calle 20 con Carrera 15, barrio Centro_\n\n' +
          '0️⃣ Cancelar';
      }
    } else if (textoLower === '0' || textoLower.includes('cancelar')) {
      limpiarEstado(telefono);
      respuesta = '❌ Solicitud cancelada.\n\nEscribe *1* si deseas pedir un taxi nuevamente.';
    } else {
      respuesta = '⚠️ Por favor selecciona tu método de pago:\n\n' +
        '1️⃣ Efectivo 💵\n' +
        '2️⃣ Electrónico (Nequi/Daviplata) 💳\n\n' +
        '0️⃣ Cancelar';
    }
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ ESTADO: ESPERANDO UBICACIÓN (si envían texto en vez de ubicación) ═══
  if (estadoConv.estado === 'esperando_ubicacion') {
    if (textoLower === '0' || textoLower.includes('cancelar')) {
      limpiarEstado(telefono);
      respuesta = '❌ Solicitud cancelada.\n\nEscribe *1* si deseas pedir un taxi nuevamente.';
    } else if (texto.trim().length >= 5) {
      // Guardar origen y pedir destino (preservar datos del flujo)
      const datos = estadoConv.datos;
      setEstado(telefono, 'esperando_destino', { origen: texto.trim(), lat: null, lng: null, metodoPago: datos.metodoPago, nombre: datos.nombre || telefono });
      respuesta = '✅ Recogida: *' + texto.trim() + '*\n\n' +
        '🏁 ¿Hacia dónde vas?\n\n' +
        'Escribe la dirección de destino:\n' +
        '👉 Ej: _Barrio el Centro, frente al parque_\n\n' +
        '0️⃣ Cancelar';
    } else {
      respuesta = '📍 ¿Dónde te recogemos?\n\n' +
        'Escribe tu dirección de recogida:\n' +
        '👉 Ej: _Calle 20 con Carrera 15, barrio Centro_\n\n' +
        '0️⃣ Cancelar';
    }
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ ESTADO: ESPERANDO DESTINO ═══
  if (estadoConv.estado === 'esperando_destino') {
    if (textoLower === '0' || textoLower.includes('cancelar')) {
      limpiarEstado(telefono);
      respuesta = '❌ Solicitud cancelada.\n\nEscribe *1* si deseas pedir un taxi nuevamente.';
    } else if (texto.trim().length >= 3) {
      // Crear servicio con origen y destino
      const datos = estadoConv.datos;
      respuesta = await crearServicioWhatsApp(telefono, {
        nombre: datos.nombre || telefono,
        metodoPago: datos.metodoPago || 'efectivo',
        direccion: datos.origen,
        destino: texto.trim(),
        lat: datos.lat || null,
        lng: datos.lng || null,
        programado: datos.programado || false,
        horaProgramada: datos.horaProgramada || null,
        horaTexto: datos.horaTexto || null,
      });
    } else {
      respuesta = '🏁 ¿Hacia dónde vas? Escribe la dirección de destino.\n\n0️⃣ Cancelar';
    }
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ ESTADO: SERVICIO ACTIVO (cliente tiene un servicio en curso) ═══
  if (estadoConv.estado === 'servicio_activo') {
    // Verificar si hay ofertas disponibles para elegir
    const ofertasLista = estadoConv.datos.ofertasLista || [];
    
    if (ofertasLista.length > 0) {
      // Verificar si el cliente respondió con un número para elegir oferta
      const numero = parseInt(textoLower);
      if (numero >= 1 && numero <= ofertasLista.length) {
        const ofertaElegida = ofertasLista[numero - 1];
        await aceptarOfertaDesdeWhatsApp(telefono, ofertaElegida);
        return '';
      }
      
      // Compatibilidad: "si" acepta la primera oferta
      if (textoLower === 'si' || textoLower === 'sí' || textoLower === 'acepto' || textoLower === 'aceptar') {
        const ofertaElegida = ofertasLista[0];
        await aceptarOfertaDesdeWhatsApp(telefono, ofertaElegida);
        return '';
      }
    }

    // Compatibilidad con ofertaPendiente antigua
    if (estadoConv.datos.ofertaPendiente) {
      if (textoLower === 'si' || textoLower === 'sí' || textoLower === '1' || textoLower === 'aceptar' || textoLower === 'acepto') {
        await aceptarOfertaDesdeWhatsApp(telefono, estadoConv.datos.ofertaPendiente);
        return '';
      } else if (textoLower === 'no' || textoLower === 'rechazar') {
        setEstado(telefono, 'servicio_activo', { servicioId: estadoConv.datos.servicioId, ofertaPendiente: null, ofertasLista: [] });
        respuesta = '❌ Oferta rechazada. Seguimos buscando otro conductor para ti...\n\n0️⃣ Cancelar servicio';
        await enviarMensaje(telefono, respuesta);
        return respuesta;
      }
    }

    if (textoLower === '0' || textoLower.includes('cancelar')) {
      // Cancelar servicio activo
      const servicioId = estadoConv.datos.servicioId;
      if (servicioId) {
        try {
          const ref = db.collection('servicios').doc(servicioId);
          const doc = await ref.get();
          if (doc.exists && ['pendiente', 'aceptado'].includes(doc.data().estado)) {
            await ref.update({ estado: 'cancelado', canceladoPor: 'cliente_whatsapp', motivoCancelacion: 'Cancelado por WhatsApp', actualizadoEn: new Date().toISOString() });
            limpiarEstado(telefono);
            respuesta = '❌ Tu servicio ha sido cancelado.\n\nEscribe *1* para pedir un nuevo taxi.';
          } else if (!doc.exists) {
            limpiarEstado(telefono);
            respuesta = '❌ Servicio cancelado.\n\nEscribe *1* para pedir un nuevo taxi.';
          } else {
            limpiarEstado(telefono);
            respuesta = '❌ Servicio cancelado.\n\nEscribe *1* para pedir un nuevo taxi.';
          }
        } catch (e) {
          limpiarEstado(telefono);
          respuesta = '❌ Servicio cancelado.\n\nEscribe *1* para pedir un nuevo taxi.';
        }
      } else {
        limpiarEstado(telefono);
        respuesta = '❌ Solicitud cancelada.\n\nEscribe *1* para pedir un nuevo taxi.';
      }
    } else {
      respuesta = '🚕 Ya tienes un servicio activo.\n\n' +
        '⏳ Estamos buscando conductor para ti...\n\n' +
        '0️⃣ Cancelar servicio';
    }
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ FLUJO DE VIAJES PROGRAMADOS DE MADRUGADA (estados prog_*) ═══
  if (estadoConv.estado && estadoConv.estado.startsWith('prog_')) {
    return await procesarFlujoProgramado(telefono, texto, estadoConv);
  }

  // ═══ ESTADO IDLE: MENÚ PRINCIPAL ═══
  if (textoLower === '1' || textoLower.includes('taxi ahora') || textoLower.includes('necesito un taxi')) {
    setEstado(telefono, 'esperando_pago', { nombre: '' });
    respuesta = '🚕 *¡Solicitar Taxi UntaXtame!*\n\n' +
      'Selecciona tu método de pago:\n\n' +
      '1️⃣ Efectivo 💵\n' +
      '2️⃣ Electrónico (Nequi/Daviplata) 💳\n\n' +
      '0️⃣ Cancelar';
  } else if (textoLower === '2' || textoLower.includes('programar')) {
    // Entrada al flujo de viaje programado (cualquier fecha y hora)
    setEstado(telefono, 'prog_fecha_hora', { nombre: '' });
    respuesta = '⏰ *VIAJES PROGRAMADOS — UntaXtame*\n\n' +
      'Programa tu viaje para *cualquier fecha y hora*. 🚕\n\n' +
      '¿Para qué fecha y hora necesitas el servicio?\n' +
      '_Ejemplo: 15/06 04:30 AM_ o _15/06 02:30 PM_\n\n' +
      '0️⃣ Cancelar';
  } else if (textoLower === '3' || textoLower.includes('descarga') || textoLower.includes('instalar') || (textoLower.includes('app') && !textoLower.includes('programar'))) {
    respuesta = '📲 Descarga UntaXtame y pide tu taxi facil!\n\n' +
      '🔗 Play Store: https://play.google.com/store/apps/details?id=com.untaxtame.taxi\n\n' +
      '🔗 Descarga directa: https://untaxtame.vercel.app/descargar.html\n\n' +
      '⚠️ _La app aún no está disponible para iPhone (iOS). Próximamente._\n\n' +
      '✅ GPS en tiempo real\n' +
      '✅ Chat con tu conductor\n' +
      '✅ Paga con Daviplata, Nequi o Efectivo\n' +
      '✅ Servicio 24/7';
  } else if (textoLower === '4' || textoLower.includes('soporte') || textoLower.includes('queja') || textoLower.includes('reclamo')) {
    respuesta = '📋 *Soporte y quejas UntaXtame*\n\n' +
      'Para atenderte mejor, por favor diligencia nuestro formulario de soporte y quejas. Es rápido y nos ayuda a dar seguimiento a tu caso:\n\n' +
      '📝 https://forms.gle/zkBgY9ksSsTrAetHA\n\n' +
      'También puedes escribirnos directamente:\n' +
      '📧 untaxtameapp@gmail.com\n' +
      '📱 WhatsApp: +57 322 7487094\n' +
      '📱 WhatsApp: +57 322 3221058\n\n' +
      'Servicio de atención 24/7. 💛🖤';
  } else if (textoLower === '5' || textoLower.includes('encendido') || textoLower.includes('bater') || textoLower.includes('carga elect')) {
    respuesta = '🔋 *Encendidos y carga eléctrica*\n\n' +
      'Servicio de encendidos o carga eléctrica para *vehículos y motos* (baterías).\n\n' +
      '👨‍🔧 *Jhon Jairo*\n' +
      '📱 WhatsApp: +57 318 3023984\n' +
      '👉 https://wa.me/573183023984\n\n' +
      'Escríbele directamente para coordinar el servicio. 💛🖤';
  } else if (textoLower === '6' || textoLower.includes('producto') || textoLower.includes('accesorio') || textoLower.includes('repuesto')) {
    respuesta = '🛒 *Productos para carro y moto*\n\n' +
      'Venta de productos y accesorios para *carro y moto*.\n\n' +
      '👩‍💼 *Gisella*\n' +
      '📱 WhatsApp: +57 313 3234242\n' +
      '👉 https://wa.me/573133234242\n\n' +
      'Escríbele directamente para ver el catálogo y precios. 💛🖤';
  } else {
    respuesta = mostrarMenuPrincipal();
  }

  await enviarMensaje(telefono, respuesta);
  return respuesta;
}

// ═══════════════════════════════════════════════════════════════════
// MENÚ PRINCIPAL (texto fijo)
// ═══════════════════════════════════════════════════════════════════
function mostrarMenuPrincipal() {
  return '¡Hola! Bienvenido a *UntaXtame S.A.S* 🚕\n\n' +
    'Este Chatbot Empresarial de WhatsApp Business se comunica con la Aplicación de la Play Store y el Panel Admin Web para brindarles una mejor experiencia a nuestros clientes.\n\n' +
    'Somos tu servicio de taxi seguro en Tame, Arauca. Servicio 24/7.\n' +
    '💰 Tarifa mínima: *$8.000 COP*\n' +
    '🌙 Recargo nocturno de 6:00 PM a 6:00 AM\n' +
    '📅 Recargo días festivos\n\n' +
    '¿En qué podemos ayudarte?\n\n' +
    '1️⃣ *Necesito un taxi ahora* 🚕\n' +
    '2️⃣ *Programar un viaje* (a cualquier hora) ⏰\n' +
    '3️⃣ Descargar la app 📲\n' +
    '4️⃣ Soporte / Quejas 📋\n' +
    '5️⃣ Encendidos / carga eléctrica (baterías) 🔋\n' +
    '6️⃣ Productos para carro y moto 🛒\n\n' +
    '🌧️ _¡Aviso! Con lluvia seguimos activos 24/7, pero los tiempos pueden ser más lentos por seguridad vial. ¡Gracias por tu paciencia! 💛🖤_';
}

// ═══════════════════════════════════════════════════════════════════
// FLUJO DE VIAJES PROGRAMADOS DE MADRUGADA
// Estados: prog_fecha_hora, prog_origen, prog_destino, prog_pasajero,
//          prog_contacto, prog_cantidad, prog_equipaje, prog_resumen
// ═══════════════════════════════════════════════════════════════════
async function procesarFlujoProgramado(telefono, texto, estadoConv) {
  const textoLower = texto.trim().toLowerCase();
  const datos = estadoConv.datos || {};
  let respuesta = '';

  // Cancelación global del flujo
  if (textoLower === '0' || textoLower === 'cancelar') {
    limpiarEstado(telefono);
    respuesta = '❌ Programación cancelada.\n\n' + mostrarMenuPrincipal();
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 1: FECHA Y HORA ═══
  if (estadoConv.estado === 'prog_fecha_hora') {
    const r = parsearFechaHora(texto, new Date());
    if (!r.ok) {
      respuesta = '⚠️ No entendí la fecha y hora. Escríbela así:\n\n' +
        '_Ejemplo: 15/06 04:30 AM_ o _15/06 02:30 PM_\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }

    setEstado(telefono, 'prog_origen', {
      horaProgramada: r.horaProgramada.toISOString(),
      horaProgramadaTexto: formatearFechaHoraBogota(r.horaProgramada),
    });
    respuesta = 'Perfecto ✅ Vamos a agendar tu viaje programado.\n\n' +
      '📍 ¿Desde dónde te recogemos?\n' +
      '_(Escribe la dirección o envía tu ubicación 📎)_\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2a: ORIGEN ═══
  if (estadoConv.estado === 'prog_origen') {
    if (texto.trim().length < 3) {
      respuesta = '📍 Por favor escribe la dirección de recogida.\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    if (!estaEnZonaCobertura(texto)) {
      limpiarEstado(telefono);
      respuesta = '📍 Lo sentimos, por ahora solo cubrimos *Tame y sus veredas autorizadas*.\n\n' +
        'Si tu dirección está en zona de cobertura, vuelve a intentarlo escribiendo *2️⃣*.\n\n' +
        mostrarMenuPrincipal();
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    setEstado(telefono, 'prog_destino', { origen: texto.trim() });
    respuesta = '🎯 ¿Cuál es tu destino?\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2b: DESTINO ═══
  if (estadoConv.estado === 'prog_destino') {
    if (texto.trim().length < 3) {
      respuesta = '🎯 Por favor escribe la dirección de destino.\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    if (!estaEnZonaCobertura(texto)) {
      limpiarEstado(telefono);
      respuesta = '🎯 Lo sentimos, por ahora solo cubrimos *Tame y sus veredas autorizadas*.\n\n' +
        'Si tu destino está en zona de cobertura, vuelve a intentarlo escribiendo *2️⃣*.\n\n' +
        mostrarMenuPrincipal();
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    setEstado(telefono, 'prog_pasajero', { destino: texto.trim() });
    respuesta = '👤 ¿A nombre de quién va el servicio?\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2c: NOMBRE DEL PASAJERO ═══
  if (estadoConv.estado === 'prog_pasajero') {
    if (texto.trim().length < 2) {
      respuesta = '👤 Por favor escribe el nombre del pasajero.\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    setEstado(telefono, 'prog_contacto', { pasajeroNombre: texto.trim() });
    respuesta = '📞 Número de contacto _(si es diferente a este WhatsApp)_:\n\n' +
      '_Escribe "mismo" para usar este número._\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2d: CONTACTO ═══
  if (estadoConv.estado === 'prog_contacto') {
    const contacto = (textoLower === 'mismo' || textoLower === 'este')
      ? telefono
      : texto.trim();
    setEstado(telefono, 'prog_cantidad', { contacto });
    respuesta = '🚗 ¿Cuántos pasajeros viajan? _(1-4)_\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2e: CANTIDAD DE PASAJEROS ═══
  if (estadoConv.estado === 'prog_cantidad') {
    const v = validarCantidadPasajeros(texto);
    if (!v.ok) {
      respuesta = '🚗 Por favor indica un número de pasajeros entre *1* y *4*.\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
    setEstado(telefono, 'prog_equipaje', { cantidadPasajeros: v.cantidad });
    respuesta = '🧳 ¿Llevas equipaje o algún detalle adicional?\n\n' +
      '_Escribe "no" si no aplica._\n\n0️⃣ Cancelar';
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 2f: EQUIPAJE → RESUMEN ═══
  if (estadoConv.estado === 'prog_equipaje') {
    const equipaje = (textoLower === 'no' || textoLower === 'ninguno') ? 'Ninguno' : texto.trim();
    const d = { ...datos, equipaje };
    setEstado(telefono, 'prog_resumen', { equipaje });
    respuesta = construirResumenProgramado(d);
    await enviarMensaje(telefono, respuesta);
    return respuesta;
  }

  // ═══ PASO 3: CONFIRMACIÓN DEL RESUMEN ═══
  if (estadoConv.estado === 'prog_resumen') {
    if (textoLower === '1' || textoLower.includes('confirmar') || textoLower === 'si' || textoLower === 'sí') {
      respuesta = await confirmarReservaProgramada(telefono, datos);
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    } else if (textoLower === '2' || textoLower.includes('corregir')) {
      // Reiniciar la captura de datos manteniendo fecha/hora
      setEstado(telefono, 'prog_origen', {});
      respuesta = '✏️ Volvamos a los datos del viaje.\n\n' +
        '📍 ¿Desde dónde te recogemos?\n\n0️⃣ Cancelar';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    } else if (textoLower === '3' || textoLower.includes('cancelar')) {
      limpiarEstado(telefono);
      respuesta = '❌ Programación cancelada.\n\n' + mostrarMenuPrincipal();
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    } else {
      respuesta = '¿Confirmas el viaje?\n\n' +
        '1️⃣ Sí, confirmar ✅\n' +
        '2️⃣ Corregir datos ✏️\n' +
        '3️⃣ Cancelar ❌';
      await enviarMensaje(telefono, respuesta);
      return respuesta;
    }
  }

  // Fallback: estado prog_* desconocido → volver al menú
  limpiarEstado(telefono);
  respuesta = mostrarMenuPrincipal();
  await enviarMensaje(telefono, respuesta);
  return respuesta;
}

// Formatea un Date (instante UTC) a texto legible en zona Bogotá
function formatearFechaHoraBogota(fecha) {
  const f = fecha.toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Bogota' });
  const h = fecha.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'America/Bogota' });
  return `${f} ${h}`;
}

// Construye el texto del resumen del viaje programado (Paso 3)
function construirResumenProgramado(d) {
  return '📋 *RESUMEN DE TU VIAJE PROGRAMADO*\n\n' +
    `📅 Fecha y hora: ${d.horaProgramadaTexto || ''}\n` +
    `📍 Origen: ${d.origen || ''}\n` +
    `🎯 Destino: ${d.destino || ''}\n` +
    `👤 Pasajero: ${d.pasajeroNombre || ''}\n` +
    `📞 Contacto: ${d.contacto || ''}\n` +
    `🚗 Pasajeros: ${d.cantidadPasajeros || ''}\n` +
    `🧳 Equipaje: ${d.equipaje || 'Ninguno'}\n\n` +
    `💰 Tarifa viaje programado: *$${TARIFA_MADRUGADA.toLocaleString('es-CO')} COP*\n` +
    '_(El valor final puede variar según condiciones del servicio)_\n\n' +
    '¿Confirmas el viaje?\n\n' +
    '1️⃣ Sí, confirmar ✅\n' +
    '2️⃣ Corregir datos ✏️\n' +
    '3️⃣ Cancelar ❌';
}

// Confirma la reserva: crea el Viaje_Programado y responde al cliente
async function confirmarReservaProgramada(telefono, datos) {
  try {
    const { crearViajeProgramado } = require('./programados');
    await crearViajeProgramado({
      horaProgramada: new Date(datos.horaProgramada),
      horaProgramadaTexto: datos.horaProgramadaTexto,
      clienteUid: null,
      clienteNombre: datos.pasajeroNombre || null,
      clienteCelular: telefono,
      origen: datos.origen,
      destino: datos.destino,
      pasajeroNombre: datos.pasajeroNombre,
      contacto: datos.contacto,
      cantidadPasajeros: datos.cantidadPasajeros,
      equipaje: datos.equipaje,
    });

    limpiarEstado(telefono);
    // NO revelar placa/vehículo/código aún (R8.2) — solo cuando un conductor acepte
    return '✅ *¡Viaje registrado con éxito!* 🌙\n\n' +
      `📅 ${datos.horaProgramadaTexto || ''}\n` +
      `📍 ${datos.origen} → ${datos.destino}\n\n` +
      '🔍 Estamos *buscando un conductor* para tu viaje programado.\n' +
      'Te avisaremos por aquí apenas un taxista acepte, con los datos del vehículo y la placa. 🚖\n\n' +
      '_Recibirás recordatorios automáticos antes de tu viaje._';
  } catch (e) {
    console.error('[WA] Error confirmando reserva programada:', e.message);
    limpiarEstado(telefono);
    return '⚠️ Tuvimos un problema registrando tu viaje. Por favor intenta de nuevo o contáctanos:\n\n' +
      '📱 WhatsApp: +57 322 3221058\n📧 untaxtameapp@gmail.com';
  }
}

// ═══════════════════════════════════════════════════════════════════
// NOTIFICACIONES AL CLIENTE (invocadas desde programados.js y cron)
// ═══════════════════════════════════════════════════════════════════

// Un conductor aceptó: enviar código de reserva + datos del vehículo
async function notificarAsignacionCliente(telefono, viaje) {
  if (!telefono) return;
  const msg = '✅ *¡Viaje programado confirmado!* 🚖\n\n' +
    `🎫 Código de reserva: *${viaje.codigoReserva || ''}*\n` +
    `🚕 Taxista asignado: *${viaje.conductorNombre || 'Asignado'}*\n` +
    `🚖 Vehículo: ${viaje.conductorVehiculo || 'Por confirmar'} — Placa *${viaje.conductorPlaca || 'N/D'}*\n` +
    `📞 Contacto: ${viaje.conductorCelular || 'N/D'}\n\n` +
    `⏰ Te recogeremos el ${viaje.horaProgramadaTexto || ''}\n` +
    `📍 Punto de encuentro: ${viaje.puntoEncuentro || viaje.origen || ''}\n\n` +
    'Te enviaremos recordatorios:\n' +
    '🔔 30 minutos antes\n' +
    '🔔 15 minutos antes\n' +
    '🔔 5 minutos antes\n\n' +
    '¡Gracias por confiar en UntaXtame! 🚖💛🖤';
  await enviarMensaje(telefono, msg);
}

// Recordatorio automático (30/15/5 min antes)
async function notificarRecordatorioCliente(telefono, viaje, minutos) {
  if (!telefono) return;
  const msg = `🔔 *Recordatorio de tu viaje programado*\n\n` +
    `Tu taxi llegará en aproximadamente *${minutos} minutos*. 🚖\n\n` +
    `🎫 ${viaje.codigoReserva || ''}\n` +
    `📍 Punto de encuentro: ${viaje.puntoEncuentro || viaje.origen || ''}\n` +
    `🚖 Placa: ${viaje.conductorPlaca || 'N/D'}\n\n` +
    'Por favor, prepárate para tu viaje. ¡Gracias! 💛🖤';
  await enviarMensaje(telefono, msg);
}

// El conductor marcó llegada
async function notificarLlegadaCliente(telefono, viaje) {
  if (!telefono) return;
  const msg = '📍 *¡Tu taxi ha llegado!* 🚖\n\n' +
    `Tu conductor *${viaje.conductorNombre || ''}* está en el punto de encuentro.\n` +
    `🚖 Placa: *${viaje.conductorPlaca || 'N/D'}*\n` +
    `📍 ${viaje.puntoEncuentro || viaje.origen || ''}\n\n` +
    '¡Buen viaje con UntaXtame! 💛🖤';
  await enviarMensaje(telefono, msg);
}

// El viaje fue cancelado
async function notificarCancelacionCliente(telefono, viaje) {
  if (!telefono) return;
  const msg = '❌ *Tu viaje programado fue cancelado*\n\n' +
    `🎫 ${viaje.codigoReserva || ''}\n` +
    `📅 ${viaje.horaProgramadaTexto || ''}\n\n` +
    'Si necesitas un taxi, escribe *1* para pedirlo ahora o *2* para programar otro viaje.';
  await enviarMensaje(telefono, msg);
}

// Procesar ubicación cuando el usuario está en flujo de solicitud
async function procesarUbicacion(telefono, lat, lng, nombre) {
  const estadoConv = getEstado(telefono);
  const datos = estadoConv.datos;

  // Reverse geocode para obtener dirección
  let direccion = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  try {
    const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=AIzaSyCz_s1BIBL0E9rJfQRXQ4lgnPb6GR9IiJE`);
    const geoData = await geoRes.json();
    if (geoData.results && geoData.results[0]) {
      direccion = geoData.results[0].formatted_address;
    }
  } catch (e) {}

  // Guardar origen GPS y pedir destino
  setEstado(telefono, 'esperando_destino', { origen: direccion, lat, lng, metodoPago: datos.metodoPago, nombre: nombre || telefono });

  const respuesta = '✅ Recogida: *' + direccion + '*\n' +
    `📍 Ver mapa: https://www.google.com/maps?q=${lat},${lng}\n\n` +
    '🏁 ¿Hacia dónde vas?\n\n' +
    'Escribe la dirección de destino:\n' +
    '👉 Ej: _Barrio el Centro, frente al parque_\n\n' +
    '0️⃣ Cancelar';

  await enviarMensaje(telefono, respuesta);
  return respuesta;
}

// Procesar ubicación directa (sin flujo previo - pide taxi directo)
async function procesarUbicacionDirecta(telefono, lat, lng, nombre) {
  // Si envía ubicación sin flujo, guardar y pedir método de pago
  setEstado(telefono, 'esperando_pago', { nombre, ubicacionDirecta: { lat, lng } });
  
  // Reverse geocode
  let direccion = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  try {
    const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=AIzaSyCz_s1BIBL0E9rJfQRXQ4lgnPb6GR9IiJE`);
    const geoData = await geoRes.json();
    if (geoData.results && geoData.results[0]) direccion = geoData.results[0].formatted_address;
  } catch (e) {}

  const respuesta = '📍 ¡Ubicación recibida!\n' +
    `📌 ${direccion}\n\n` +
    '¿Cómo deseas pagar tu servicio?\n\n' +
    '1️⃣ Efectivo 💵\n' +
    '2️⃣ Electrónico (Nequi/Daviplata) 💳\n\n' +
    '0️⃣ Cancelar';
  
  await enviarMensaje(telefono, respuesta);
  return respuesta;
}

// Crear servicio de taxi desde WhatsApp
async function crearServicioWhatsApp(telefono, datos) {
  const { nombre, metodoPago, direccion, destino, lat, lng, programado, horaProgramada, horaTexto } = datos;
  const { v4: uuidv4 } = require('uuid');

  try {
    // Un cliente solo puede tener UN servicio en proceso a la vez (evita que dos
    // taxistas lleguen al mismo punto). Los programados no cuentan.
    if (!programado) {
      const previos = await db.collection('servicios').where('clienteUid', '==', `whatsapp_${telefono}`).get();
      const ACTIVOS = ['pendiente', 'aceptado', 'conductor_en_sitio', 'en_curso'];
      const activo = previos.docs
        .map((d) => d.data())
        .filter((s) => ACTIVOS.includes(s.estado))
        .sort((a, b) => String(b.creadoEn).localeCompare(String(a.creadoEn)))[0];
      if (activo) {
        if (activo.estado === 'pendiente') {
          // Sigue buscando conductor: dejar que elija entre las ofertas de ese mismo servicio
          setEstado(telefono, 'servicio_activo', { servicioId: activo.id, nombre });
          return '⚠️ *Ya tienes un taxi solicitado.*\n\n' +
            'Solo puedes pedir un taxi a la vez. Estamos buscando conductor para tu solicitud y te llegarán las ofertas en un momento. ⏳\n\n' +
            '_Si ya no lo necesitas, responde *0* para cancelar._';
        }
        return '⚠️ *Ya tienes un taxi en camino.*\n\n' +
          `Tu conductor *${activo.conductorNombre || ''}* (placa ${activo.conductorPlaca || 'N/D'}) ya fue asignado. ` +
          'Solo puedes pedir otro taxi cuando termine este servicio. 🚕';
      }
    }

    const servicioId = uuidv4();
    // Usar el nombre real del perfil de WhatsApp si está disponible.
    const est = getEstado(telefono);
    const nombreCliente = est?.datos?.nombrePerfilWA || nombre || 'Usuario WhatsApp';
    const servicio = {
      id: servicioId,
      clienteUid: `whatsapp_${telefono}`,
      clienteNombre: nombreCliente,
      clienteCelular: telefono,
      clienteDireccion: direccion,
      ubicacionGPS: lat && lng ? { lat, lng, texto: direccion } : null,
      destinoLat: null,
      destinoLng: null,
      origen: direccion,
      destino: destino || 'Por definir con el conductor',
      metodoPago: metodoPago,
      estado: programado ? 'programado' : 'pendiente',
      conductorUid: null,
      conductorNombre: null,
      conductorPlaca: null,
      conductorCelular: null,
      calificacion: null,
      tarifaMinima: 8000,
      tarifaAcordada: null,
      totalOfertas: 0,
      requisitos: [],
      fuenteSolicitud: 'whatsapp',
      programado: programado || false,
      horaProgramada: horaProgramada || null,
      horaTexto: horaTexto || null,
      creadoEn: new Date().toISOString(),
      actualizadoEn: new Date().toISOString(),
    };

    await db.collection('servicios').doc(servicioId).set(servicio);

    // Marcar estado como servicio activo
    setEstado(telefono, 'servicio_activo', { servicioId, nombre });

    // Si NO es programado, notificar a conductores inmediatamente
    let conductoresDisponibles = 0;
    if (!programado) {
      try {
        const snap = await db.collection('usuarios')
          .where('rol', '==', 'conductor')
          .where('disponible', '==', true)
          .get();
        conductoresDisponibles = snap.size;
      } catch (e) {}
      try {
        const { enviarPushAConductores } = require('../services/pushNotifications');
        enviarPushAConductores({
          titulo: '🚕 Nuevo servicio (WhatsApp)',
          cuerpo: `Usuario WhatsApp: ${direccion} → ${destino || 'Por definir'} | Pago: ${metodoPago}`,
          datos: { tipo: 'nuevo_servicio', servicioId },
        });
      } catch (e) {}
    }

    const mapa = lat && lng ? `\n📍 Ver mapa: https://www.google.com/maps?q=${lat},${lng}` : '';
    
    if (programado) {
      const respuesta = '✅ *¡Servicio programado exitosamente!* 🌙\n\n' +
        `📍 Recogida: ${direccion}${mapa}\n` +
        `🏁 Destino: ${destino || 'Por definir'}\n` +
        `💰 Pago: ${metodoPago === 'efectivo' ? 'Efectivo 💵' : 'Electrónico 💳'}\n` +
        `⏰ Hora: *${horaTexto}*\n\n` +
        '🔔 15 minutos antes de la hora programada enviaremos tu servicio a los conductores.\n' +
        'Te notificaremos cuando un conductor acepte.\n\n' +
        '_Para cancelar, responde *0*_';
      return respuesta;
    }

    // Mensaje base de confirmación
    let estadoBusqueda;
    if (conductoresDisponibles > 0) {
      estadoBusqueda =
        `🔍 Estamos avisando a *${conductoresDisponibles} taxista(s)* disponible(s).\n\n` +
        '⏳ En un momento te llegarán las ofertas. Responde con el *número* de la que prefieras.';
    } else {
      estadoBusqueda =
        '🔍 En este momento no hay taxistas disponibles, pero seguiremos buscando por unos minutos.\n\n' +
        '⏳ Te avisaremos apenas uno se conecte. Gracias por tu paciencia. 💛';
    }

    const respuesta = '✅ *¡Solicitud recibida!*\n\n' +
      `📍 Recogida: ${direccion}${mapa}\n` +
      `🏁 Destino: ${destino || 'Por definir'}\n` +
      `💰 Pago: ${metodoPago === 'efectivo' ? 'Efectivo 💵' : 'Electrónico 💳'}\n\n` +
      estadoBusqueda + '\n\n' +
      '_Para cancelar, responde *0*_';

    return respuesta;
  } catch (e) {
    console.error('[WA] Error creando servicio:', e.message);
    limpiarEstado(telefono);
    return '❌ Error al solicitar el servicio. Por favor intenta de nuevo escribiendo *1*.';
  }
}

// Notificar al cliente de WhatsApp cuando un conductor acepta su servicio
async function notificarClienteWhatsApp(telefono, conductorNombre, conductorPlaca, conductorCelular) {
  const mensaje = `🚕 *¡Conductor asignado!*\n\n` +
    `👤 Conductor: *${conductorNombre}*\n` +
    `🚗 Placa: *${conductorPlaca || 'N/A'}*\n` +
    `📱 WhatsApp: https://wa.me/${conductorCelular ? (conductorCelular.startsWith('57') ? conductorCelular : '57' + conductorCelular) : ''}\n\n` +
    `Tu conductor va en camino. ¡Buen viaje! 🙌`;
  
  await enviarMensaje(telefono, mensaje);
  limpiarEstado(telefono);
}

// Notificar al cliente de WhatsApp cuando llega una oferta de un conductor
async function enviarOfertaWhatsApp(telefono, datos) {
  const { servicioId, ofertaId, conductorNombre, conductorPlaca, monto, mensaje } = datos;

  // Obtener estado actual y agregar oferta a la lista
  const estadoConv = getEstado(telefono);
  const ofertasLista = estadoConv.datos.ofertasLista || [];
  ofertasLista.push({ ofertaId, servicioId, conductorNombre, conductorPlaca, monto });

  // Actualizar estado con la lista de ofertas
  setEstado(telefono, 'servicio_activo', { 
    servicioId, 
    ofertasLista,
    ofertaPendiente: null,
  });

  // Construir mensaje con todas las ofertas disponibles.
  // Lenguaje simple y directo, pensado para personas mayores / poca
  // experiencia digital: un solo paso claro (responder con el número).
  let msg = `🚕 *Un taxi quiere llevarte*\n\n`;
  if (ofertasLista.length === 1) {
    msg += `Un conductor te ofrece este viaje:\n\n`;
  } else {
    msg += `Tienes *${ofertasLista.length} conductores* disponibles:\n\n`;
  }

  ofertasLista.forEach((oferta, i) => {
    msg += `*${i + 1}️⃣*  ${oferta.conductorNombre}\n`;
    msg += `     🚗 Placa ${oferta.conductorPlaca}\n`;
    msg += `     💰 Precio: $${oferta.monto.toLocaleString('es-CO')}\n\n`;
  });

  msg += `━━━━━━━━━━━━━━━━━━━\n`;
  msg += `👉 *Para aceptar, escribe el número.*\n`;
  if (ofertasLista.length === 1) {
    msg += `Escribe *1* y presiona enviar. ✅\n\n`;
  } else {
    msg += `Ejemplo: escribe *1* para el primero, *2* para el segundo. ✅\n\n`;
  }
  msg += `_(Si no deseas el taxi, escribe *0* para cancelar.)_`;

  await enviarMensaje(telefono, msg);
}

const aceptandoOferta = new Set(); // teléfonos con una aceptación en curso

// Aceptar oferta desde WhatsApp
async function aceptarOfertaDesdeWhatsApp(telefono, ofertaData) {
  const { ofertaId, servicioId } = ofertaData;

  // Candado por teléfono: si el cliente escribe dos números seguidos, solo se procesa el primero
  if (aceptandoOferta.has(telefono)) return;
  aceptandoOferta.add(telefono);

  try {
    const servicioRef = db.collection('servicios').doc(servicioId);
    const ofertaRef = db.collection('servicios').doc(servicioId).collection('ofertas').doc(ofertaId);

    // Transacción: solo UNA oferta puede quedar aceptada para el servicio
    const resultado = await db.runTransaction(async (tx) => {
      const sDoc = await tx.get(servicioRef);
      if (!sDoc.exists || sDoc.data().estado !== 'pendiente') return { ok: false, motivo: 'servicio' };
      const oDoc = await tx.get(ofertaRef);
      if (!oDoc.exists) return { ok: false, motivo: 'oferta' };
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
      return { ok: true, oferta: o, servicio: sDoc.data() };
    });

    if (!resultado.ok) {
      if (resultado.motivo === 'oferta') {
        await enviarMensaje(telefono, '⚠️ Esta oferta ya no está disponible.');
      } else {
        await enviarMensaje(telefono, '⚠️ Este servicio ya no está disponible. Si ya elegiste un taxista, él va en camino. 🚕');
        limpiarEstado(telefono);
      }
      return;
    }

    const oferta = resultado.oferta;
    const servicioDoc = { data: () => resultado.servicio };

    // Rechazar las demás ofertas
    const todasOfertas = await db.collection('servicios').doc(servicioId).collection('ofertas').get();
    const batch = db.batch();
    todasOfertas.docs.forEach(doc => {
      if (doc.id !== ofertaId) batch.update(doc.ref, { estado: 'rechazada' });
    });
    await batch.commit();

    // Marcar conductor como no disponible
    await db.collection('usuarios').doc(oferta.conductorUid).update({ disponible: false });

    // Push al conductor
    try {
      const { enviarPushAUsuario } = require('../services/pushNotifications');
      enviarPushAUsuario(oferta.conductorUid, { 
        titulo: '✅ Oferta aceptada', 
        cuerpo: 'Tu oferta fue aceptada. Ve al punto de recogida.', 
        datos: { tipo: 'oferta_aceptada', servicioId } 
      });
    } catch (e) {}

    // Push al cliente (si pidió por la app): para que su app se actualice
    // aunque haya aceptado la oferta por WhatsApp.
    try {
      const servicioActual = servicioDoc.data();
      if (servicioActual.clienteUid) {
        const { enviarPushAUsuario } = require('../services/pushNotifications');
        enviarPushAUsuario(servicioActual.clienteUid, {
          titulo: '✅ Conductor asignado',
          cuerpo: `${oferta.conductorNombre} (placa ${oferta.conductorPlaca || 'N/A'}) va en camino.`,
          datos: { tipo: 'oferta_aceptada', servicioId },
        });
      }
    } catch (e) {}

    // Notificar al cliente
    limpiarEstado(telefono);
    const msg = `✅ *¡Conductor aceptado!*\n\n` +
      `👤 Conductor: *${oferta.conductorNombre}*\n` +
      `🚗 Placa: *${oferta.conductorPlaca || 'N/A'}*\n` +
      `💰 Tarifa: *$${oferta.monto.toLocaleString('es-CO')} COP*\n` +
      `📱 WhatsApp: https://wa.me/${oferta.conductorCelular ? (oferta.conductorCelular.startsWith('57') ? oferta.conductorCelular : '57' + oferta.conductorCelular) : ''}\n\n` +
      `🚕 Tu conductor va en camino. ¡Buen viaje! 🙌`;

    await enviarMensaje(telefono, msg);
  } catch (e) {
    console.error('[WA] Error aceptando oferta:', e.message);
    await enviarMensaje(telefono, '⚠️ Error al aceptar. Intenta de nuevo respondiendo *SI*.');
  } finally {
    aceptandoOferta.delete(telefono);
  }
}

// Destinatario para la Cloud API: un número va en "to"; un BSUID (usuario con nombre de
// usuario de WhatsApp, ej. "CO.2965532917143288") va en "recipient".
function destinatarioWA(id) {
  const s = String(id || '');
  return /^\+?\d+$/.test(s) ? { to: s } : { recipient: s };
}

// Enviar mensaje via WhatsApp Cloud API
async function enviarMensaje(telefono, texto) {
  try {
    const response = await fetch(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + getToken(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...destinatarioWA(telefono),
        type: 'text',
        text: { body: texto },
      }),
    });
    const data = await response.json();
    if (data?.error) {
      db.collection('whatsapp_webhook_log').add({
        from: String(telefono), tipo: 'error_envio', error: String(data.error.message || JSON.stringify(data.error)).slice(0, 300),
        creadoEn: new Date().toISOString(),
      }).catch(() => {});
    }
    return data;
  } catch (e) {
    console.error('[WA] Error enviando:', e.message);
    return { error: e.message };
  }
}

// Enviar plantilla via WhatsApp Cloud API
async function enviarPlantilla(telefono, templateName, languageCode, parameters, headerImageUrl) {
  try {
    const components = [];

    // Header con imagen (para plantillas de marketing con imagen)
    if (headerImageUrl) {
      components.push({
        type: 'header',
        parameters: [{ type: 'image', image: { link: headerImageUrl } }],
      });
    }

    // Body con parámetros de texto
    if (parameters && parameters.length > 0) {
      components.push({
        type: 'body',
        parameters: parameters.map(p => ({ type: 'text', text: p })),
      });
    }

    const body = {
      messaging_product: 'whatsapp',
      ...destinatarioWA(telefono),
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode || 'es_CO' },
      },
    };

    if (components.length > 0) {
      body.template.components = components;
    }

    console.log(`[WA] Enviando plantilla "${templateName}" (idioma: ${languageCode}) a ${telefono}`);
    const response = await fetch(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + getToken(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (data.error) {
      console.error(`[WA] Error Meta API para ${telefono}:`, data.error.message, `(code: ${data.error.code})`);
    }
    return data;
  } catch (e) {
    console.error('[WA] Error enviando plantilla:', e.message);
    return { error: e.message };
  }
}

// Número de WhatsApp (con 57) a partir del celular guardado en el perfil. null si no sirve.
function celularAWhatsApp(cel) {
  const d = String(cel || '').replace(/[^0-9]/g, '');
  if (d.length === 10 && d.startsWith('3')) return '57' + d;
  if (d.length === 12 && d.startsWith('57')) return d;
  return null;
}

// Plantilla aprobada en Meta para avisar cuando la ventana de 24 h está cerrada (cliente que nunca
// escribió o no escribe hace más de un día). Se crea en WhatsApp Manager con este nombre exacto.
const PLANTILLA_CANCELACION = 'servicio_cancelado_sin_conductor';

// Avisa al cliente que su solicitud fue cancelada por no encontrar taxista.
// 1) Texto normal (funciona si el cliente escribió en las últimas 24 h).
// 2) Si Meta lo rechaza por la ventana de 24 h, usa la plantilla aprobada.
async function notificarCancelacionAutomatica(celular, minutos) {
  const destino = celularAWhatsApp(celular) || (String(celular || '').includes('.') ? String(celular) : null);
  if (!destino) return { omitido: 'sin_numero' };
  const texto = '⏰ *No encontramos taxi disponible*\n\n' +
    'Tu solicitud de taxi fue cancelada porque ningún taxista la tomó en ' + minutos + ' minutos.\n\n' +
    '🚕 Escribe *1* para pedir de nuevo.\n' +
    '📞 O llámanos: +57 322 7487094';
  const r = await enviarMensaje(destino, texto);
  if (!r?.error) return { enviado: 'texto' };
  console.log('[WA] Texto de cancelación rechazado (' + (r.error.code || '') + '), probando plantilla:', r.error.message);
  const p = await enviarPlantilla(destino, PLANTILLA_CANCELACION, 'es_CO', [], null);
  if (!p?.error) return { enviado: 'plantilla' };
  return { error: p.error.message || String(p.error) };
}

// ═══ RUTAS DE BANDEJA DE ENTRADA (inbox) ═══

// ═══ CLIENTES BLOQUEADOS DEL CHATBOT (solo admin) ═══
// El bloqueado puede escribir, pero el bot no le responde ni le crea servicios.

async function estaBloqueadoWA(telefono) {
  try {
    const doc = await db.collection('whatsapp_bloqueados').doc(String(telefono)).get();
    return doc.exists;
  } catch {
    return false; // ante un error de lectura, mejor atender que dejar a un cliente sin respuesta
  }
}

// Número (solo dígitos) o BSUID de usuarios con nombre de usuario (ej. "CO.2965532917143288")
const normalizarTelefono = (t) => {
  const s = String(t || '').trim();
  return /^[A-Za-z]{2}\.\d+$/.test(s) ? s.toUpperCase() : s.replace(/[^0-9]/g, '');
};

// Ver los bloqueados
router.get('/bloqueados', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const snap = await db.collection('whatsapp_bloqueados').get();
    const lista = snap.docs.map((d) => ({ telefono: d.id, ...d.data() }))
      .sort((a, b) => String(b.bloqueadoEn).localeCompare(String(a.bloqueadoEn)));
    res.json(lista);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bloquear a un cliente del chatbot
router.post('/bloquear', verifyToken, verifyAdmin, async (req, res) => {
  const telefono = normalizarTelefono(req.body.telefono);
  if (telefono.length < 10) return res.status(400).json({ error: 'Número de teléfono inválido' });
  try {
    let nombre = req.body.nombre || '';
    if (!nombre) {
      const conv = await db.collection('whatsapp_conversaciones').doc(telefono).get();
      nombre = conv.exists ? conv.data().nombre || '' : '';
    }
    await db.collection('whatsapp_bloqueados').doc(telefono).set({
      nombre,
      motivo: String(req.body.motivo || '').trim().slice(0, 200),
      bloqueadoPor: req.user?.uid || null,
      bloqueadoEn: new Date().toISOString(),
    });

    // Cancelar solicitudes pendientes que tuviera y limpiar su conversación en curso
    let canceladas = 0;
    try {
      const pend = await db.collection('servicios').where('clienteUid', '==', `whatsapp_${telefono}`).get();
      for (const d of pend.docs) {
        if (d.data().estado === 'pendiente') {
          await d.ref.update({
            estado: 'cancelado', canceladoPor: 'admin', motivoCancelacion: 'Cliente bloqueado por el administrador',
            actualizadoEn: new Date().toISOString(),
          });
          canceladas += 1;
        }
      }
    } catch {}
    limpiarEstado(telefono);

    res.json({ message: 'Cliente bloqueado', telefono, solicitudesCanceladas: canceladas });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Desbloquear
router.delete('/bloqueados/:telefono', verifyToken, verifyAdmin, async (req, res) => {
  const telefono = normalizarTelefono(req.params.telefono);
  try {
    await db.collection('whatsapp_bloqueados').doc(telefono).delete();
    res.json({ message: 'Cliente desbloqueado', telefono });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener todas las conversaciones
router.get('/conversaciones', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('whatsapp_conversaciones')
      .orderBy('actualizadoEn', 'desc')
      .limit(50)
      .get();

    const conversaciones = [];
    snapshot.forEach(doc => conversaciones.push({ id: doc.id, ...doc.data() }));
    res.json(conversaciones);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener mensajes de una conversación
router.get('/conversaciones/:telefono/mensajes', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('whatsapp_mensajes')
      .where('telefono', '==', req.params.telefono)
      .orderBy('creadoEn', 'asc')
      .limit(100)
      .get();

    const mensajes = [];
    snapshot.forEach(doc => mensajes.push({ id: doc.id, ...doc.data() }));

    // Marcar como leídos
    await db.collection('whatsapp_conversaciones').doc(req.params.telefono).update({
      noLeidos: 0,
    }).catch(() => {});

    res.json(mensajes);
  } catch (err) {
    // Si falla por índice, intentar sin orderBy
    try {
      const snapshot = await db.collection('whatsapp_mensajes')
        .where('telefono', '==', req.params.telefono)
        .limit(100)
        .get();

      const mensajes = [];
      snapshot.forEach(doc => mensajes.push({ id: doc.id, ...doc.data() }));
      // Ordenar manualmente
      mensajes.sort((a, b) => (a.creadoEn || '').localeCompare(b.creadoEn || ''));

      await db.collection('whatsapp_conversaciones').doc(req.params.telefono).update({
        noLeidos: 0,
      }).catch(() => {});

      res.json(mensajes);
    } catch (err2) {
      res.status(500).json({ error: err2.message });
    }
  }
});

// Responder manualmente a una conversación (admin)
router.post('/conversaciones/:telefono/responder', verifyToken, async (req, res) => {
  const { mensaje } = req.body;
  if (!mensaje) return res.status(400).json({ error: 'Se requiere mensaje' });

  try {
    const telefono = req.params.telefono;
    const result = await enviarMensaje(telefono, mensaje);

    if (result.error) {
      return res.status(500).json({ error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error) });
    }

    // Guardar mensaje enviado
    await db.collection('whatsapp_mensajes').add({
      telefono,
      nombre: 'Admin',
      texto: mensaje,
      tipo: 'enviado',
      tipoMensaje: 'text',
      enviadoPor: 'admin',
      creadoEn: new Date().toISOString(),
    });

    // Actualizar conversación
    await db.collection('whatsapp_conversaciones').doc(telefono).set({
      ultimoMensaje: mensaje,
      ultimoTipo: 'enviado',
      actualizadoEn: new Date().toISOString(),
    }, { merge: true });

    res.json({ message: 'Mensaje enviado', result });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error interno' });
  }
});

// ═══ RUTAS DE ADMINISTRACIÓN (envío masivo) ═══

// Enviar archivo/imagen a un número (admin)
const multer = require('multer');
const uploadWA = multer({ dest: path.join(__dirname, '../../uploads/whatsapp/') });

router.post('/enviar-archivo', verifyToken, uploadWA.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se envió archivo' });
  const { telefono } = req.body;
  if (!telefono) return res.status(400).json({ error: 'Se requiere telefono' });

  try {
    // Subir el archivo a Meta
    const FormData = require('form-data') || null;
    const formData = new (require('node-fetch').default ? Object : Object)();

    // Determinar tipo de media
    const mime = req.file.mimetype;
    let mediaType = 'document';
    if (mime.startsWith('image/')) mediaType = 'image';
    else if (mime.startsWith('video/')) mediaType = 'video';
    else if (mime.startsWith('audio/')) mediaType = 'audio';

    // Subir media a WhatsApp
    const fileStream = fs.createReadStream(req.file.path);
    const uploadResponse = await fetch(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/media`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + getToken(),
      },
      body: (() => {
        const form = new (require('stream').Readable)();
        // Use node-fetch compatible multipart
        return undefined; // Fallback below
      })(),
    });

    // Método alternativo: enviar URL del archivo hosteado
    const fileUrl = `https://untaxtame-production.up.railway.app/uploads/whatsapp/${req.file.filename}`;

    // Enviar media por URL
    const sendResponse = await fetch(`https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + getToken(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        ...destinatarioWA(telefono),
        type: mediaType,
        [mediaType]: {
          link: fileUrl,
          filename: req.file.originalname,
        },
      }),
    });
    const result = await sendResponse.json();

    if (result.error) {
      return res.status(500).json({ error: result.error.message || JSON.stringify(result.error) });
    }

    // Guardar en historial
    await db.collection('whatsapp_mensajes').add({
      telefono,
      nombre: 'Admin',
      texto: `📎 ${req.file.originalname}`,
      tipo: 'enviado',
      tipoMensaje: mediaType,
      enviadoPor: 'admin',
      archivoUrl: fileUrl,
      creadoEn: new Date().toISOString(),
    });

    await db.collection('whatsapp_conversaciones').doc(telefono).set({
      ultimoMensaje: `📎 ${req.file.originalname}`,
      ultimoTipo: 'enviado',
      actualizadoEn: new Date().toISOString(),
    }, { merge: true });

    res.json({ message: 'Archivo enviado', mediaType, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Enviar mensaje de texto a un número específico (admin)
router.post('/enviar', verifyToken, async (req, res) => {
  const { telefono, mensaje } = req.body;
  if (!telefono || !mensaje) {
    return res.status(400).json({ error: 'Se requiere telefono y mensaje' });
  }

  try {
    const numero = telefono.replace(/[^0-9]/g, '');
    const result = await enviarMensaje(numero, mensaje);

    if (result.error) {
      return res.status(500).json({ error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error) });
    }
    res.json({ message: 'Mensaje enviado', result });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error interno' });
  }
});

// Enviar plantilla a un número específico (admin)
router.post('/enviar-plantilla', verifyToken, async (req, res) => {
  const { telefono, plantilla, idioma, parametros } = req.body;
  if (!telefono || !plantilla) {
    return res.status(400).json({ error: 'Se requiere telefono y plantilla' });
  }

  const numero = telefono.replace(/[^0-9]/g, '');
  const result = await enviarPlantilla(numero, plantilla, idioma || 'es_CO', parametros || []);

  if (result.error) {
    return res.status(500).json({ error: result.error });
  }
  res.json({ message: 'Plantilla enviada', result });
});

// Enviar plantilla masiva a todos los clientes (admin)
router.post('/enviar-masivo', verifyToken, async (req, res) => {
  const { plantilla, idioma, parametros, headerImageUrl } = req.body;
  if (!plantilla) {
    return res.status(400).json({ error: 'Se requiere nombre de plantilla' });
  }

  try {
    // Obtener todos los clientes con número de teléfono
    const snapshot = await db.collection('usuarios')
      .where('rol', '==', 'cliente')
      .get();

    const clientes = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      if (data.telefono && !data.bloqueado) {
        clientes.push({
          uid: doc.id,
          nombre: data.nombre || 'Cliente',
          telefono: data.telefono.replace(/[^0-9]/g, ''),
        });
      }
    });

    if (clientes.length === 0) {
      return res.json({ message: 'No hay clientes con número registrado', enviados: 0, errores: 0 });
    }

    let enviados = 0;
    let errores = 0;
    const detalles = [];

    for (const cliente of clientes) {
      // Solo enviar parámetros si la plantilla los requiere (si se pasan explícitamente)
      const params = parametros && parametros.length > 0
        ? parametros
        : [];

      const result = await enviarPlantilla(cliente.telefono, plantilla, idioma || 'es_CO', params, headerImageUrl || null);

      if (result.messages) {
        enviados++;
        detalles.push({ nombre: cliente.nombre, telefono: cliente.telefono, estado: 'enviado' });
      } else {
        errores++;
        detalles.push({ nombre: cliente.nombre, telefono: cliente.telefono, estado: 'error', error: result.error?.message || JSON.stringify(result) });
      }

      // Esperar 100ms entre mensajes para no saturar la API
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Guardar registro del envío masivo
    await db.collection('enviosMasivos').add({
      plantilla,
      idioma: idioma || 'es_CO',
      totalClientes: clientes.length,
      enviados,
      errores,
      enviadoPor: req.user?.uid || 'admin',
      creadoEn: new Date().toISOString(),
    });

    res.json({
      message: `Envío masivo completado`,
      totalClientes: clientes.length,
      enviados,
      errores,
      detalles,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener historial de envíos masivos
router.get('/historial-masivos', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('enviosMasivos')
      .orderBy('creadoEn', 'desc')
      .limit(20)
      .get();

    const historial = [];
    snapshot.forEach(doc => historial.push({ id: doc.id, ...doc.data() }));
    res.json(historial);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener plantillas disponibles
router.get('/plantillas', verifyToken, async (req, res) => {
  try {
    const response = await fetch(`https://graph.facebook.com/v25.0/${WABA_ID}/message_templates?limit=50`, {
      headers: { 'Authorization': 'Bearer ' + getToken() },
    });
    const data = await response.json();

    if (data.error || !data.data) {
      // Si la API falla, devolver plantillas conocidas como fallback
      console.log('[WA] Error obteniendo plantillas de API, usando fallback:', data.error?.message || 'sin datos');
      return res.json([
        { id: '1', name: 'bienvenida_cliente', status: 'APPROVED', category: 'MARKETING', language: 'es_CO' },
        { id: '2', name: 'descarga_app', status: 'APPROVED', category: 'MARKETING', language: 'es_CO' },
        { id: '3', name: 'confirmacion_servicio', status: 'APPROVED', category: 'UTILITY', language: 'es_CO' },
        { id: '4', name: 'hello_world', status: 'APPROVED', category: 'UTILITY', language: 'en_US' },
      ]);
    }

    res.json(data.data);
  } catch (err) {
    // Fallback en caso de error
    res.json([
      { id: '1', name: 'bienvenida_cliente', status: 'APPROVED', category: 'MARKETING', language: 'es_CO' },
      { id: '2', name: 'descarga_app', status: 'APPROVED', category: 'MARKETING', language: 'es_CO' },
      { id: '3', name: 'confirmacion_servicio', status: 'APPROVED', category: 'UTILITY', language: 'es_CO' },
      { id: '4', name: 'hello_world', status: 'APPROVED', category: 'UTILITY', language: 'en_US' },
    ]);
  }
});

// Notificar al cliente de WhatsApp que el servicio terminó y pedir calificación
async function notificarServicioCompletadoWhatsApp(telefono, datos) {
  const { servicioId, conductorNombre, tarifa, metodoPago } = datos;

  // Cambiar estado a esperando calificación
  setEstado(telefono, 'esperando_calificacion', { servicioId, conductorNombre });

  const msg = `✅ *¡Servicio completado!*\n\n` +
    `👤 Conductor: *${conductorNombre}*\n` +
    `💰 Tarifa: *$${tarifa.toLocaleString('es-CO')} COP*\n` +
    `💳 Pago: ${metodoPago === 'efectivo' ? 'Efectivo' : 'Electrónico'}\n\n` +
    `⭐ *¿Cómo calificas el servicio?*\n\n` +
    `Responde con un número del *1* al *10*:\n` +
    `1 = Muy malo  ·  10 = Excelente ⭐\n\n` +
    `_O escribe *0* para omitir._\n` +
    `_Gracias por usar UntaXtame 🚕_`;

  await enviarMensaje(telefono, msg);
}

// NOTA: El cron viejo de "servicios programados" fue reemplazado por el nuevo
// flujo de Viajes Programados de Madrugada (cronRecordatorios.js + programados.js).

module.exports = router;
module.exports.notificarClienteWhatsApp = notificarClienteWhatsApp;
module.exports.enviarOfertaWhatsApp = enviarOfertaWhatsApp;
module.exports.notificarServicioCompletadoWhatsApp = notificarServicioCompletadoWhatsApp;
// Notificaciones del flujo de Viajes Programados de Madrugada
module.exports.enviarMensaje = enviarMensaje;
module.exports.notificarCancelacionAutomatica = notificarCancelacionAutomatica;
module.exports.notificarAsignacionCliente = notificarAsignacionCliente;
module.exports.notificarRecordatorioCliente = notificarRecordatorioCliente;
module.exports.notificarLlegadaCliente = notificarLlegadaCliente;
module.exports.notificarCancelacionCliente = notificarCancelacionCliente;
