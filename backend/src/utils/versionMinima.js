const { db } = require('../firebase');

// Política: los clientes deben tener la app actualizada para pedir un taxi.
// Se guarda en configuracion/appObligatoria { activo, codigoMinimo }. El admin puede apagarla.
const POR_DEFECTO = { activo: true, codigoMinimo: 24 };
let cache = { valor: POR_DEFECTO, ts: 0 };

async function obtenerPolitica(forzar = false) {
  if (!forzar && Date.now() - cache.ts < 60000) return cache.valor;
  try {
    const doc = await db.collection('configuracion').doc('appObligatoria').get();
    cache = { valor: doc.exists ? { ...POR_DEFECTO, ...doc.data() } : POR_DEFECTO, ts: Date.now() };
  } catch {
    // ante un error de lectura, no bloquear a nadie
    cache = { valor: { ...POR_DEFECTO, activo: false }, ts: Date.now() - 50000 };
  }
  return cache.valor;
}

async function guardarPolitica(parcial) {
  await db.collection('configuracion').doc('appObligatoria').set(parcial, { merge: true });
  return obtenerPolitica(true);
}

const MENSAJE =
  '🔄 Debes actualizar UntaXtame para pedir un taxi.\n\n' +
  'Entra a Play Store, busca "UntaXtame" y toca "Actualizar".\n\n' +
  '¿Ya actualizaste? Cierra la app, ábrela de nuevo y vuelve a intentar.\n\n' +
  'También puedes pedir tu taxi por WhatsApp: +57 322 3221058';

/**
 * Devuelve un mensaje si este cliente debe actualizar antes de pedir un taxi; null si puede seguir.
 * La app 2.9.0 no informa su versión, pero tampoco abre el WebSocket de clientes (la 2.10.0 sí),
 * así que "tiene el WebSocket abierto" cuenta como versión nueva.
 */
async function bloqueoPorVersion(uid) {
  const politica = await obtenerPolitica();
  if (!politica.activo) return null;
  try {
    const ref = db.collection('usuarios').doc(uid);
    const doc = await ref.get();
    if (!doc.exists) return null;
    const u = doc.data();
    if (u.rol !== 'cliente') return null;
    if (u.appVersionCode >= politica.codigoMinimo) return null;

    let conectado = false;
    try { conectado = require('../services/websocket').estaConectado(uid); } catch {}
    if (conectado) {
      ref.update({ appVersion: '2.10.0', appVersionCode: 24, appVersionEn: new Date().toISOString() }).catch(() => {});
      return null;
    }
    return MENSAJE;
  } catch {
    return null; // ante un error, mejor dejar pedir el taxi que bloquear por falla nuestra
  }
}

module.exports = { bloqueoPorVersion, obtenerPolitica, guardarPolitica };
