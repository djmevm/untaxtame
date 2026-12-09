const express = require('express');
const router = express.Router();
const { db, auth } = require('../firebase');
const verifyToken = require('../middleware/verifyToken');
const verifyAdmin = require('../middleware/verifyAdmin');

// Listar conductores disponibles
router.get('/conductores/disponibles', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('usuarios')
      .where('rol', '==', 'conductor')
      .where('disponible', '==', true)
      .get();

    const conductores = snapshot.docs.map(d => d.data());
    res.json(conductores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// La app informa qué versión tiene instalada (el panel admin muestra quién ya actualizó)
router.put('/app-version', verifyToken, async (req, res) => {
  const { version, versionCode, plataforma } = req.body || {};
  const code = parseInt(versionCode, 10);
  if (!version || !code) return res.status(400).json({ error: 'Versión inválida' });
  try {
    await db.collection('usuarios').doc(req.user.uid).update({
      appVersion: String(version).slice(0, 20),
      appVersionCode: code,
      appPlataforma: String(plataforma || '').slice(0, 20),
      appVersionEn: new Date().toISOString(),
    });
    res.json({ message: 'Versión registrada' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Avisar por notificación a quienes aún no tienen la versión nueva (admin).
// Body: { grupo: 'conductor' | 'cliente', titulo?, mensaje?, soloContar? }
const VERSION_CODE_ACTUAL = 24;
const COOLDOWN_AVISO_MS = 6 * 60 * 60 * 1000; // evita mandar el mismo aviso varias veces seguidas
router.post('/notificar-actualizacion', verifyToken, verifyAdmin, async (req, res) => {
  const { grupo, titulo, mensaje, soloContar } = req.body || {};
  if (!['conductor', 'cliente'].includes(grupo)) return res.status(400).json({ error: 'Grupo inválido' });
  try {
    const snap = await db.collection('usuarios').where('rol', '==', grupo).get();
    const pendientes = snap.docs.map((d) => d.data())
      .filter((u) => !(u.appVersionCode >= VERSION_CODE_ACTUAL) && !u.bloqueado);
    const conPush = pendientes.filter((u) => u.pushToken && String(u.pushToken).startsWith('ExponentPushToken'));

    const ref = db.collection('configuracion').doc('avisoActualizacion_' + grupo);
    const ultimo = await ref.get();
    const hace = ultimo.exists ? Date.now() - new Date(ultimo.data().enviadoEn).getTime() : Infinity;

    if (soloContar) {
      return res.json({
        pendientes: pendientes.length, conPush: conPush.length, sinPush: pendientes.length - conPush.length,
        ultimoAviso: ultimo.exists ? ultimo.data().enviadoEn : null,
        puedeEnviar: hace >= COOLDOWN_AVISO_MS,
      });
    }
    if (hace < COOLDOWN_AVISO_MS) {
      const horas = Math.ceil((COOLDOWN_AVISO_MS - hace) / 3600000);
      return res.status(429).json({ error: `Ya se envió un aviso hace poco. Podrás enviar otro en ${horas} h.` });
    }

    const titulos = {
      conductor: '🚕 Actualiza UntaXtame',
      cliente: '🚕 Nueva versión de UntaXtame',
    };
    const cuerpos = {
      conductor: 'Hay una versión nueva con mapa en vivo y aviso de llegada. Entra a Play Store y toca "Actualizar" para seguir ofertando.',
      cliente: 'Ahora puedes ver tu taxi en el mapa en vivo. Entra a Play Store y toca "Actualizar" UntaXtame.',
    };
    const { enviarPush } = require('../services/pushNotifications');
    const enviados = await enviarPush(conPush.map((u) => u.pushToken), {
      titulo: String(titulo || titulos[grupo]).slice(0, 80),
      cuerpo: String(mensaje || cuerpos[grupo]).slice(0, 200),
      datos: { tipo: 'actualizar_app' },
    });
    await ref.set({ enviadoEn: new Date().toISOString(), enviados: enviados || 0, por: req.user.uid });
    res.json({ message: 'Aviso enviado', enviados: enviados || 0, sinPush: pendientes.length - conPush.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualización obligatoria para pedir taxi: ver y activar/desactivar (admin)
router.get('/config-actualizacion', verifyToken, verifyAdmin, async (req, res) => {
  try {
    res.json(await require('../utils/versionMinima').obtenerPolitica(true));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.put('/config-actualizacion', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const parcial = { activo: !!req.body.activo };
    res.json(await require('../utils/versionMinima').guardarPolitica(parcial));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Listar todos los usuarios (admin)
router.get('/todos', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const snapshot = await db.collection('usuarios').orderBy('creadoEn', 'desc').get();
    const usuarios = snapshot.docs.map(d => d.data());

    // Agregar email desde Firebase Auth si no está en Firestore
    const usuariosConEmail = await Promise.all(usuarios.map(async (u) => {
      if (u.email) return u;
      try {
        const authUser = await auth.getUser(u.uid);
        return { ...u, email: authUser.email || '' };
      } catch {
        return u;
      }
    }));

    res.json(usuariosConEmail);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualizar disponibilidad conductor
router.put('/conductor/:uid/disponibilidad', verifyToken, async (req, res) => {
  const { disponible, serviciosOfrecidos } = req.body;
  try {
    const update = { disponible };
    if (Array.isArray(serviciosOfrecidos)) update.serviciosOfrecidos = serviciosOfrecidos;
    await db.collection('usuarios').doc(req.params.uid).update(update);
    res.json({ message: 'Actualizado' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Aprobar o rechazar conductor (admin)
router.put('/conductor/:uid/verificacion', verifyToken, verifyAdmin, async (req, res) => {
  const { estado } = req.body; // 'aprobado' | 'rechazado'
  if (!['aprobado', 'rechazado'].includes(estado)) {
    return res.status(400).json({ error: 'Estado inválido' });
  }
  try {
    const update = { estadoVerificacion: estado };
    if (estado === 'aprobado') update.disponible = true;
    if (estado === 'rechazado') update.disponible = false;
    await db.collection('usuarios').doc(req.params.uid).update(update);
    res.json({ message: `Conductor ${estado}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualizar servicios ofrecidos (admin)
router.put('/conductor/:uid/servicios', verifyToken, verifyAdmin, async (req, res) => {
  const { serviciosOfrecidos } = req.body;
  try {
    var datos = Array.isArray(serviciosOfrecidos) ? serviciosOfrecidos : [];
    await db.collection('usuarios').doc(req.params.uid).update({ serviciosOfrecidos: datos });
    res.json({ message: 'Servicios actualizados' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Editar datos del perfil de un usuario (admin) — ej: cambio de taxi/placa
router.put('/:uid/datos', verifyToken, verifyAdmin, async (req, res) => {
  const uid = req.params.uid;
  // Campos que el admin puede editar
  const camposPermitidos = [
    'nombre', 'telefono', 'cedula', 'placa', 'direccion',
    'fotoVehiculo', 'serviciosOfrecidos', 'vencimientoDocumentos',
  ];
  const actualizacion = {};
  for (const campo of camposPermitidos) {
    if (req.body[campo] !== undefined && req.body[campo] !== null) {
      actualizacion[campo] = campo === 'placa'
        ? String(req.body[campo]).trim().toUpperCase()
        : req.body[campo];
    }
  }
  if (Object.keys(actualizacion).length === 0) {
    return res.status(400).json({ error: 'No hay campos para actualizar' });
  }
  actualizacion.actualizadoEn = new Date().toISOString();
  try {
    await db.collection('usuarios').doc(uid).update(actualizacion);
    const docActualizado = await db.collection('usuarios').doc(uid).get();
    res.json({ message: 'Perfil actualizado por admin', usuario: docActualizado.data() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualizar ubicación y estado del conductor
router.put('/conductor/:uid/ubicacion', verifyToken, async (req, res) => {
  const { lat, lng, enServicio } = req.body;
  try {
    const ahora = new Date().toISOString();
    const update = {
      ubicacionActual: { lat, lng, actualizadoEn: ahora },
      ultimaActividadEn: ahora, // heartbeat para detectar conductores desconectados
    };
    if (enServicio !== undefined) {
      update.enServicio = enServicio;
      update.disponible = enServicio;
    }
    await db.collection('usuarios').doc(req.params.uid).update(update);
    res.json({ message: 'Ubicación actualizada' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener conductores en servicio con ubicación (para cliente y admin)
router.get('/conductores/en-servicio', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('usuarios')
      .where('rol', '==', 'conductor')
      .where('enServicio', '==', true)
      .get();

    const conductores = snapshot.docs.map(d => {
      const data = d.data();
      return {
        uid: data.uid,
        nombre: data.nombre,
        placa: data.placa,
        telefono: data.telefono,
        ubicacionActual: data.ubicacionActual || null,
        fotoPerfil: data.fotoPerfil || null,
      };
    });
    res.json(conductores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener TODOS los conductores con su ubicación (mapa admin)
router.get('/conductores/ubicaciones', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('usuarios')
      .where('rol', '==', 'conductor')
      .where('estadoVerificacion', '==', 'aprobado')
      .get();

    const conductores = snapshot.docs.map(d => {
      const data = d.data();
      return {
        uid: data.uid,
        nombre: data.nombre,
        placa: data.placa,
        telefono: data.telefono,
        ubicacionActual: data.ubicacionActual || null,
        ultimaUbicacion: data.ultimaUbicacion || data.ubicacionActual || null,
        enServicio: data.enServicio || false,
        disponible: data.disponible || false,
      };
    });
    res.json(conductores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bloquear o desbloquear usuario (admin)
router.put('/:uid/bloquear', verifyToken, verifyAdmin, async (req, res) => {
  const { bloqueado, motivo } = req.body;
  const uid = req.params.uid;

  try {
    const userDoc = await db.collection('usuarios').doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ error: 'Usuario no encontrado' });

    const update = {
      bloqueado: !!bloqueado,
      activo: !bloqueado,
      actualizadoEn: new Date().toISOString(),
    };

    if (bloqueado) {
      update.motivoBloqueo = motivo || 'Falta grave';
      update.bloqueadoEn = new Date().toISOString();
      update.bloqueadoPor = req.user.uid;
      // Si es conductor, desactivar disponibilidad
      if (userDoc.data().rol === 'conductor') {
        update.disponible = false;
      }
    } else {
      update.motivoBloqueo = null;
      update.bloqueadoEn = null;
      update.bloqueadoPor = null;
    }

    await db.collection('usuarios').doc(uid).update(update);
    res.json({ message: bloqueado ? 'Usuario bloqueado' : 'Usuario desbloqueado' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Obtener notificaciones no leídas
router.get('/notificaciones/:uid', verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection('notificaciones')
      .where('uid', '==', req.params.uid)
      .where('leida', '==', false)
      .orderBy('creadoEn', 'desc')
      .limit(10)
      .get();

    const notificaciones = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json(notificaciones);
  } catch (err) {
    // Fallback sin índice
    try {
      const snapshot = await db.collection('notificaciones')
        .where('uid', '==', req.params.uid)
        .orderBy('creadoEn', 'desc')
        .limit(10)
        .get();
      const notificaciones = snapshot.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(n => !n.leida);
      res.json(notificaciones);
    } catch (err2) {
      res.status(500).json({ error: err2.message });
    }
  }
});

// Marcar notificación como leída
router.put('/notificaciones/:notifId/leer', verifyToken, async (req, res) => {
  try {
    await db.collection('notificaciones').doc(req.params.notifId).update({ leida: true });
    res.json({ message: 'Notificación leída' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Conductor se re-postula después de ser rechazado
router.put('/conductor/:uid/repostularse', verifyToken, async (req, res) => {
  const uid = req.params.uid;

  // Solo el propio conductor puede re-postularse
  if (req.user.uid !== uid) {
    return res.status(403).json({ error: 'No puedes re-postular a otro usuario' });
  }

  try {
    const userDoc = await db.collection('usuarios').doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ error: 'Usuario no encontrado' });

    const data = userDoc.data();
    if (data.rol !== 'conductor') {
      return res.status(400).json({ error: 'Solo conductores pueden re-postularse' });
    }
    if (data.estadoVerificacion !== 'rechazado') {
      return res.status(400).json({ error: 'Solo puedes re-postularte si fuiste rechazado' });
    }

    await db.collection('usuarios').doc(uid).update({
      estadoVerificacion: 'pendiente',
      repostuladoEn: new Date().toISOString(),
    });

    const updated = await db.collection('usuarios').doc(uid).get();
    res.json({ message: 'Re-postulación enviada. Tus documentos serán revisados nuevamente.', perfil: updated.data() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Eliminar usuario (admin) — borra TODO el historial
router.delete('/:uid', verifyToken, verifyAdmin, async (req, res) => {
  const uid = req.params.uid;

  try {
    const userDoc = await db.collection('usuarios').doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ error: 'Usuario no encontrado' });

    const userData = userDoc.data();

    // No permitir eliminar admins
    if (userData.rol === 'admin') {
      return res.status(403).json({ error: 'No se puede eliminar un administrador' });
    }

    // No permitir eliminar si está bloqueado (bloqueado conserva historial)
    if (userData.bloqueado) {
      return res.status(400).json({
        error: 'Este usuario está bloqueado. Los usuarios bloqueados conservan su historial. Si deseas eliminarlo, primero desbloquéalo.',
      });
    }

    const eliminados = { servicios: 0, mensajes: 0, ofertas: 0, emergencias: 0, billetera: 0, radio: 0 };

    // 1. Eliminar servicios donde participó
    const campoUid = userData.rol === 'cliente' ? 'clienteUid' : 'conductorUid';
    const serviciosSnap = await db.collection('servicios').where(campoUid, '==', uid).get();

    for (const servicioDoc of serviciosSnap.docs) {
      // Eliminar mensajes del chat
      const mensajesSnap = await servicioDoc.ref.collection('mensajes').get();
      for (const m of mensajesSnap.docs) { await m.ref.delete(); eliminados.mensajes++; }
      await servicioDoc.ref.delete();
      eliminados.servicios++;
    }

    // 2. Eliminar ofertas del conductor
    if (userData.rol === 'conductor') {
      const ofertasSnap = await db.collection('ofertas').where('conductorUid', '==', uid).get();
      for (const d of ofertasSnap.docs) { await d.ref.delete(); eliminados.ofertas++; }
    }

    // 3. Eliminar emergencias
    const emergenciasSnap = await db.collection('emergencias').where('uid', '==', uid).get();
    for (const d of emergenciasSnap.docs) { await d.ref.delete(); eliminados.emergencias++; }

    // 4. Eliminar billetera y movimientos
    const billeteraRef = db.collection('billeteras').doc(uid);
    const billeteraDoc = await billeteraRef.get();
    if (billeteraDoc.exists) {
      const movSnap = await billeteraRef.collection('movimientos').get();
      for (const d of movSnap.docs) { await d.ref.delete(); }
      await billeteraRef.delete();
      eliminados.billetera = 1;
    }

    // 5. Eliminar códigos de radio
    const radioSnap = await db.collection('codigos_radio').where('uid', '==', uid).get();
    for (const d of radioSnap.docs) { await d.ref.delete(); eliminados.radio++; }

    // 6. Eliminar de Firebase Auth
    try {
      await auth.deleteUser(uid);
    } catch (authErr) {
      if (authErr.code !== 'auth/user-not-found') {
        console.error('Error eliminando de Auth:', authErr.message);
      }
    }

    // 7. Eliminar perfil de Firestore
    await db.collection('usuarios').doc(uid).delete();

    res.json({
      message: `Usuario ${userData.nombre} eliminado completamente`,
      eliminados,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
