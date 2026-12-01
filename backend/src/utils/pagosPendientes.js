const { db } = require('../firebase');

// Servicios completados por el conductor en los que NO informó si el cliente pagó.
// Se ignoran los completados por el admin y los de hace más de 14 días (histórico).
const VENTANA_MS = 14 * 24 * 60 * 60 * 1000;

async function obtenerPagosPendientes(conductorUid) {
  const snap = await db.collection('servicios')
    .where('conductorUid', '==', conductorUid)
    .where('estado', '==', 'completado')
    .get();

  const limite = Date.now() - VENTANA_MS;
  const pendientes = [];
  snap.forEach((doc) => {
    const d = doc.data();
    if (d.clientePago === true || d.clientePago === false) return;
    if (d.completadoPor === 'admin') return;
    const t = d.completadoEn ? new Date(d.completadoEn).getTime() : 0;
    if (!t || t < limite) return;
    pendientes.push({
      id: doc.id,
      clienteNombre: d.clienteNombre || 'Cliente',
      origen: d.origen || '',
      destino: d.destino || '',
      tarifaAcordada: d.tarifaAcordada || d.tarifaMinima || null,
      metodoPago: d.metodoPago || null,
      completadoEn: d.completadoEn,
    });
  });
  pendientes.sort((a, b) => new Date(a.completadoEn) - new Date(b.completadoEn));
  return pendientes;
}

module.exports = { obtenerPagosPendientes };
