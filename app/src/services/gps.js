// ═══ GPS ÚNICO Y COMPARTIDO ═══
// Antes, 7 partes de la app pedían permiso + una lectura GPS nueva cada 6-10 s.
// En Android cada petición puede abrir por un instante una ventana invisible del
// sistema (permisos / ajustes de ubicación) y eso hacía parpadear las barras de
// arriba y abajo. Ahora hay UNA sola suscripción (watchPositionAsync) y todos leen
// la última posición conocida. El permiso solo se pide cuando no está concedido.
import * as Location from 'expo-location';

let ultima = null;          // { lat, lng, timestamp }
let suscripcion = null;     // LocationSubscription
let iniciando = null;       // Promise en curso
let permisoConcedido = false;
const oyentes = new Set();

/** Revisa el permiso sin abrir ventanas. Solo lo pide si `pedir` y aún no está concedido. */
export async function asegurarPermiso(pedir = false) {
  try {
    let { status } = await Location.getForegroundPermissionsAsync();
    if (status !== 'granted' && pedir) {
      ({ status } = await Location.requestForegroundPermissionsAsync());
    }
    permisoConcedido = status === 'granted';
  } catch {
    permisoConcedido = false;
  }
  return permisoConcedido;
}

/** GPS listo = permiso concedido + ubicación del teléfono encendida (no abre ventanas). */
export async function gpsDisponible() {
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status !== 'granted') return false;
    return await Location.hasServicesEnabledAsync();
  } catch {
    return false;
  }
}

/** Inicia la única suscripción de GPS (si no está ya activa). */
export function iniciarGPS(pedirPermiso = false) {
  if (suscripcion) return Promise.resolve(true);
  if (iniciando) return iniciando;
  iniciando = (async () => {
    try {
      const ok = permisoConcedido || (await asegurarPermiso(pedirPermiso));
      if (!ok) return false;
      // Arrancar con la última posición del sistema (instantánea, sin GPS nuevo)
      try {
        const previa = await Location.getLastKnownPositionAsync({ maxAge: 120000 });
        if (previa && !ultima) publicar(previa);
      } catch {}
      suscripcion = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.Balanced, timeInterval: 5000, distanceInterval: 10 },
        publicar
      );
      return true;
    } catch {
      return false;
    } finally {
      iniciando = null;
    }
  })();
  return iniciando;
}

function publicar(loc) {
  ultima = { lat: loc.coords.latitude, lng: loc.coords.longitude, timestamp: Date.now() };
  oyentes.forEach((cb) => { try { cb(ultima); } catch {} });
}

/** Detener el GPS (al cerrar sesión). */
export function detenerGPS() {
  try { suscripcion?.remove(); } catch {}
  suscripcion = null;
}

/** Última posición conocida o null (no toca el GPS). */
export function obtenerUltima(maxEdadMs = 60000) {
  if (!ultima) return null;
  return Date.now() - ultima.timestamp <= maxEdadMs ? ultima : null;
}

/** Escuchar cada posición nueva. Devuelve la función para dejar de escuchar. */
export function suscribirGPS(cb) {
  oyentes.add(cb);
  if (ultima) { try { cb(ultima); } catch {} }
  iniciarGPS(false);
  return () => oyentes.delete(cb);
}

/** Posición para una acción puntual (SOS, Llegué, pedir taxi): la última, o espera hasta `esperaMs`. */
export async function ubicacionParaAccion(esperaMs = 5000, pedirPermiso = true) {
  const reciente = obtenerUltima(30000);
  if (reciente) return reciente;
  const ok = await iniciarGPS(pedirPermiso);
  if (!ok) return null;
  if (ultima) return ultima;
  return new Promise((resolve) => {
    const t = setTimeout(() => { quitar(); resolve(ultima); }, esperaMs);
    const quitar = suscribirGPS((p) => { clearTimeout(t); quitar(); resolve(p); });
  });
}
