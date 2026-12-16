import React, { useEffect, useState } from 'react';
import {
  View, Text, FlatList, TouchableOpacity,
  StyleSheet, Alert, ActivityIndicator, Linking, RefreshControl, Modal, TextInput, ScrollView
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../../context/AuthContext';
import api from '../../config/api';
import { ubicacionParaAccion } from '../../services/gps';
import ChatServicio from '../../components/ChatServicio';
import BotonSOS from '../../components/BotonSOS';
import AlertasConductores from '../../components/AlertasConductores';
import ReconocimientoVozSOS from '../../components/ReconocimientoVozSOS';
import { reproducirSonido } from '../../services/sonido';
import MapaViajeConductor from '../../components/MapaViajeConductor';
import useWebSocket from '../../hooks/useWebSocket';
import useChatNotificacion from '../../hooks/useChatNotificacion';

export default function MisServiciosScreen() {
  const { perfil } = useAuth();
  const [servicios, setServicios] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [chatServicioId, setChatServicioId] = useState(null);
  const [pagosPendientes, setPagosPendientes] = useState([]);

  const cargarPagosPendientes = async () => {
    try {
      const res = await api.get('/services/pagos-pendientes');
      setPagosPendientes(res.data || []);
    } catch {}
  };

  const informarPago = async (servicioId, clientePago) => {
    try {
      await api.put(`/services/pago-conductor/${servicioId}`, { clientePago });
      setPagosPendientes((prev) => prev.filter((p) => p.id !== servicioId));
    } catch (err) {
      Alert.alert('Error', err.response?.data?.error || 'No se pudo registrar el pago');
    }
  };

  const servicioActivoAnterior = React.useRef(null);
  const firmaRef = React.useRef('');
  const [procesando, setProcesando] = useState(false);

  // Cambiar el estado en pantalla al instante (sin esperar al servidor)
  const actualizarLocal = (id, cambios) => {
    setServicios(prev => prev.map(s => (s.id === id ? { ...s, ...cambios } : s)));
    firmaRef.current = '';
  };

  // Notificar mensajes de chat cuando el chat está cerrado
  const servicioActivoParaChat = servicios.find(function(s) { return ['aceptado', 'conductor_en_sitio', 'en_curso'].includes(s.estado); });
  useChatNotificacion(servicioActivoParaChat?.id, perfil?.uid, !!chatServicioId);

  const cargar = async () => {
    try {
      // Solo los últimos 30: el historial completo hacía lenta cada recarga
      const res = await api.get(`/services/historial/${perfil?.uid}/conductor?limit=30`);
      const nuevos = res.data || [];
      // El aviso "¡Oferta aceptada!" lo muestra useConductorOfertaAceptada (evita alertas dobles)
      const activoNuevo = nuevos.find(s => s.estado === 'aceptado');
      servicioActivoAnterior.current = activoNuevo?.id || null;

      // No redibujar (ni el mapa) si nada cambió — evita el parpadeo
      const firma = nuevos.map(s => `${s.id}:${s.estado}:${s.actualizadoEn || ''}:${s.clientePago}`).join('|');
      if (firma !== firmaRef.current) {
        firmaRef.current = firma;
        setServicios(nuevos);
      }
      cargarPagosPendientes();
    } catch {}
    finally { setCargando(false); setRefreshing(false); }
  };

  // Cambios de estado en vivo (llegada automática por GPS, cancelación del cliente, etc.)
  const { onMensaje: onMensajeWS, conectado: wsConectado } = useWebSocket(perfil?.uid, 'conductor');
  useEffect(() => {
    if (!wsConectado) return;
    return onMensajeWS('servicio_actualizado', (data) => {
      const s = data.servicio;
      if (!s?.id) return;
      setServicios(prev => {
        if (!prev.some(x => x.id === s.id)) return prev;
        return prev.map(x => (x.id === s.id ? { ...x, ...s } : x));
      });
      firmaRef.current = '';
    });
  }, [wsConectado, onMensajeWS]);

  // Al entrar a la pestaña (p. ej. redirigido al aceptar el cliente), recargar el servicio
  useFocusEffect(
    React.useCallback(() => {
      if (perfil?.uid) cargar();
    }, [perfil?.uid])
  );

  useEffect(() => {
    cargar();
    const intervalo = setInterval(cargar, 20000);

    // Verificar notificaciones de calificación
    const verificarNotificaciones = async () => {
      if (!perfil?.uid) return;
      try {
        const res = await api.get(`/users/notificaciones/${perfil.uid}`);
        const calificaciones = res.data.filter(n => n.tipo === 'calificacion');
        for (const notif of calificaciones) {
          reproducirSonido();
          Alert.alert(notif.titulo, notif.mensaje);
          // Marcar como leída
          try { await api.put(`/users/notificaciones/${notif.id}/leer`); } catch {}
        }
      } catch {}
    };

    verificarNotificaciones();
    const intervaloNotif = setInterval(verificarNotificaciones, 60000);

    return () => { clearInterval(intervalo); clearInterval(intervaloNotif); };
    return () => clearInterval(intervalo);
  }, []);

  const completar = async (servicio) => {
    Alert.alert(
      '✅ ¿Finalizar servicio?',
      `¿Confirmas que el viaje con ${servicio.clienteNombre} terminó?`,
      [
        { text: 'No', style: 'cancel' },
        {
          text: 'Sí, terminó', onPress: () => {
            // Ahora preguntar si pagó
            setTimeout(() => {
              Alert.alert(
                '💰 ¿El cliente pagó?',
                `Método de pago: ${servicio.metodoPago?.toUpperCase() || 'EFECTIVO'}`,
                [
                  {
                    text: '✅ Sí pagó', onPress: () => confirmarCompletado(servicio, true)
                  },
                  {
                    text: '❌ No pagó', style: 'destructive', onPress: () => confirmarCompletado(servicio, false)
                  },
                ],
                { cancelable: false }
              );
            }, 500);
          }
        },
      ]
    );
  };

  const calificarCliente = (servicio) => {
    // Calificación simple 1-5 estrellas (se mapea a 1-10 como el resto del sistema)
    Alert.alert(
      '⭐ Califica al pasajero',
      `¿Cómo fue el viaje con ${servicio.clienteNombre}?`,
      [
        { text: '⭐ Malo', onPress: () => enviarCalifCliente(servicio, 2) },
        { text: '⭐⭐⭐ Regular', onPress: () => enviarCalifCliente(servicio, 6) },
        { text: '⭐⭐⭐⭐⭐ Excelente', onPress: () => enviarCalifCliente(servicio, 10) },
      ]
    );
  };

  const enviarCalifCliente = async (servicio, puntuacion) => {
    try {
      await api.put(`/services/calificar-cliente/${servicio.id}`, { calificacion: puntuacion });
      Alert.alert('¡Gracias!', 'Tu calificación del pasajero fue registrada.');
    } catch {
      // Silencioso: no bloquear al conductor si falla
    }
  };

  const confirmarCompletado = async (servicio, clientePago) => {
    try {
      await api.put(`/services/completar/${servicio.id}`, {
        clientePago,
        metodoPagoConfirmado: servicio.metodoPago,
      });
      reproducirSonido();
      if (clientePago) {
        Alert.alert('✅ Servicio completado', 'Pago confirmado. El cliente recibirá una notificación para calificar.');
      } else {
        Alert.alert('⚠️ Servicio completado', 'Se registró que el cliente NO pagó. Esto quedará en su historial.');
      }
      // Pedir al conductor que califique al pasajero (para el "mejor cliente")
      setTimeout(() => calificarCliente(servicio), 600);
      cargar();
    } catch {
      Alert.alert('Error', 'No se pudo completar el servicio');
    }
  };

  const [motivoCancelacion, setMotivoCancelacion] = useState('');
  const [modalCancelar, setModalCancelar] = useState(null);

  const cancelar = (servicio) => {
    setMotivoCancelacion('');
    setModalCancelar(servicio);
  };

  const confirmarCancelacion = async () => {
    if (!motivoCancelacion.trim() || motivoCancelacion.trim().length < 5) {
      return Alert.alert('Error', 'Escribe el motivo de la cancelación (mínimo 5 caracteres)');
    }
    try {
      const res = await api.put(`/services/cancelar/${modalCancelar.id}`, {
        motivo: motivoCancelacion.trim(),
        canceladoPor: 'conductor',
      });
      setModalCancelar(null);

      if (res.data.penalizado) {
        Alert.alert(
          '🚫 Penalización activada',
          'Has acumulado ' + res.data.cancelaciones + ' cancelaciones en los últimos 30 días.\n\n' +
          'Tu cuenta está BLOQUEADA por 12 horas.\n' +
          'No podrás ofertar ni aceptar servicios hasta:\n' +
          new Date(res.data.penalizadoHasta).toLocaleString('es-CO') + '\n\n' +
          'Estado: FUERA DE SERVICIO',
        );
      } else {
        Alert.alert('Servicio cancelado', res.data.cancelaciones
          ? 'Cancelaciones acumuladas: ' + res.data.cancelaciones + '/5\n\nAl llegar a 5 serás penalizado por 12 horas.'
          : 'El cliente ha sido notificado.');
      }
      cargar();
    } catch (err) {
      Alert.alert('Error', err.response?.data?.error || 'No se pudo cancelar');
    }
  };

  // Separar servicios activos de historial
  const servicioActivo = servicios.find(s => ['aceptado', 'conductor_en_sitio', 'en_curso'].includes(s.estado));
  const historial = servicios.filter(s => !['aceptado', 'conductor_en_sitio', 'en_curso'].includes(s.estado));

  if (cargando) return <ActivityIndicator style={{ flex: 1 }} size="large" color="#FFC107" />;

  // Ubicación rápida: la última conocida (instantánea) o una lectura con tope de 4 s.
  // Antes se pedía precisión "High", que podía tardar 10-30 s con mala señal.
  const ubicacionRapida = async () => {
    const pos = await ubicacionParaAccion(4000, true);
    return pos ? { lat: pos.lat, lng: pos.lng } : null;
  };

  const confirmarLlegada = async () => {
    if (procesando) return;
    const servicio = servicioActivo;
    setProcesando(true);
    actualizarLocal(servicio.id, { estado: 'conductor_en_sitio' });
    reproducirSonido();
    try {
      const ubicacionConductor = await ubicacionRapida();
      await api.put(`/services/llegada/${servicio.id}`, { conductorUid: perfil.uid, ubicacionConductor });
    } catch (err) {
      // Si el servidor ya tiene otro estado (p. ej. llegada automática), sincronizar sin asustar al conductor
      if (err.response?.status === 400) { cargar(); return; }
      actualizarLocal(servicio.id, { estado: 'aceptado' });
      Alert.alert('Error', err.response?.data?.error || 'No se pudo confirmar la llegada. Revisa tu señal e intenta de nuevo.');
    } finally {
      setProcesando(false);
    }
  };

  // Un toque: el botón ya dice "El pasajero subió"; sin diálogos extra
  const iniciarViaje = async () => {
    if (procesando) return;
    const servicio = servicioActivo;
    setProcesando(true);
    actualizarLocal(servicio.id, { estado: 'en_curso' });
    reproducirSonido();
    try {
      await api.put(`/services/iniciar/${servicio.id}`, { conductorUid: perfil.uid });
    } catch (err) {
      actualizarLocal(servicio.id, { estado: 'conductor_en_sitio' });
      Alert.alert('Error', err.response?.data?.error || 'No se pudo iniciar el viaje. Revisa tu señal e intenta de nuevo.');
    } finally {
      setProcesando(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* Toda la pantalla se desplaza (en celulares pequeños el servicio activo no cabía entero) */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 120 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); cargar(); }} />}
      >
      <Text style={styles.titulo}>Mis Servicios</Text>

      <AlertasConductores />

      {/* Pagos sin informar: obligatorio para poder ofertar */}
      {pagosPendientes.length > 0 && (
        <View style={{ backgroundColor: '#FEF2F2', borderColor: '#DC2626', borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 12 }}>
          <Text style={{ color: '#B91C1C', fontWeight: 'bold', fontSize: 15, marginBottom: 4 }}>💰 Informa si te pagaron</Text>
          <Text style={{ color: '#7F1D1D', fontSize: 12, marginBottom: 8 }}>Es obligatorio para poder ofertar nuevos servicios.</Text>
          {pagosPendientes.map((p) => (
            <View key={p.id} style={{ backgroundColor: '#fff', borderRadius: 10, padding: 10, marginBottom: 8 }}>
              <Text style={{ fontWeight: 'bold', color: '#333' }}>
                {p.clienteNombre}{p.tarifaAcordada ? ` — $${Number(p.tarifaAcordada).toLocaleString('es-CO')}` : ''}
              </Text>
              <Text style={{ color: '#666', fontSize: 12 }} numberOfLines={1}>📍 {p.origen}</Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                <TouchableOpacity style={{ flex: 1, backgroundColor: '#2E7D32', borderRadius: 8, padding: 10, alignItems: 'center' }} onPress={() => informarPago(p.id, true)}>
                  <Text style={{ color: '#fff', fontWeight: 'bold' }}>✅ Sí pagó</Text>
                </TouchableOpacity>
                <TouchableOpacity style={{ flex: 1, backgroundColor: '#DC2626', borderRadius: 8, padding: 10, alignItems: 'center' }} onPress={() => informarPago(p.id, false)}>
                  <Text style={{ color: '#fff', fontWeight: 'bold' }}>❌ No pagó</Text>
                </TouchableOpacity>
              </View>
            </View>
          ))}
        </View>
      )}

      {/* Servicio activo / en proceso */}
      {servicioActivo ? (
        <View style={styles.activoCard}>
          <View style={styles.activoHeader}>
            <Text style={styles.activoTitulo}>🚕 Servicio en proceso</Text>
            <View style={styles.enProcesoBadge}>
              <Text style={styles.enProcesoTexto}>EN PROCESO</Text>
            </View>
          </View>

          <View style={styles.activoInfo}>
            <Text style={styles.activoCliente}>👤 {servicioActivo.clienteNombre}</Text>
            {servicioActivo.clienteCelular && (
              <TouchableOpacity onPress={() => Linking.openURL(`tel:${servicioActivo.clienteCelular}`)}>
                <Text style={styles.activoTelefono}>📞 {servicioActivo.clienteCelular}</Text>
              </TouchableOpacity>
            )}
          </View>

          <View style={styles.activoRuta}>
            <Text style={styles.rutaTexto}>📍 {servicioActivo.origen}</Text>
            <Text style={styles.rutaFlecha}>↓</Text>
            <Text style={styles.rutaTexto}>🏁 {servicioActivo.destino}</Text>
          </View>

          <View style={styles.activoDetalles}>
            <Text style={styles.activoPago}>💳 {servicioActivo.metodoPago?.toUpperCase()}</Text>
            {servicioActivo.tarifaAcordada && (
              <Text style={styles.activoTarifa}>💰 ${servicioActivo.tarifaAcordada.toLocaleString('es-CO')}</Text>
            )}
          </View>

          {/* Acciones: arriba del mapa para que siempre se vean, aunque la pantalla sea pequeña */}
          <View style={styles.activoAcciones}>
            <TouchableOpacity style={styles.btnChat} onPress={() => setChatServicioId(servicioActivo.id)}>
              <Text style={styles.btnChatTexto}>💬 Chat</Text>
            </TouchableOpacity>
            {servicioActivo.estado === 'aceptado' && (
              <TouchableOpacity style={[styles.btnLlegue, procesando && { opacity: 0.6 }]} onPress={confirmarLlegada} disabled={procesando}>
                <Text style={styles.btnLlegueTexto}>📍 Llegué</Text>
              </TouchableOpacity>
            )}
            {servicioActivo.estado === 'conductor_en_sitio' && (
              <TouchableOpacity style={[styles.btnIniciar, procesando && { opacity: 0.6 }]} onPress={iniciarViaje} disabled={procesando}>
                <Text style={styles.btnIniciarTexto}>🚗 Pasajero subió — Iniciar</Text>
              </TouchableOpacity>
            )}
            {servicioActivo.estado === 'en_curso' && (
              <TouchableOpacity style={styles.btnCompletar} onPress={() => completar(servicioActivo)}>
                <Text style={styles.btnCompletarTexto}>✅ Completar</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Mapa en vivo conductor ↔ cliente */}
          <MapaViajeConductor servicioActivo={servicioActivo} />

          {/* Botón de navegación GPS al cliente */}
          {servicioActivo.ubicacionGPS ? (
            <TouchableOpacity style={[styles.btnMapa, { backgroundColor: '#1565C0' }]}
              onPress={() => Linking.openURL(`google.navigation:q=${servicioActivo.ubicacionGPS.lat},${servicioActivo.ubicacionGPS.lng}`)}>
              <Text style={[styles.btnMapaTexto, { color: '#fff' }]}>🗺️ Navegar GPS hacia el cliente</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity style={[styles.btnMapa, { backgroundColor: '#1565C0' }]}
              onPress={() => Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(servicioActivo.origen)}`)}>
              <Text style={[styles.btnMapaTexto, { color: '#fff' }]}>🗺️ Buscar dirección en el mapa</Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity style={styles.btnCancelarServicio} onPress={() => cancelar(servicioActivo)}>
            <Text style={styles.btnCancelarTexto}>❌ No puedo ir — Cancelar servicio</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.sinServicioCard}>
          <Text style={styles.sinServicioIcon}>🚕</Text>
          <Text style={styles.sinServicioTexto}>No tienes servicios en proceso</Text>
          <Text style={styles.sinServicioSub}>Ve a "Disponibles" para aceptar un servicio</Text>
        </View>
      )}

      {/* Historial */}
      <Text style={styles.subtitulo}>Historial ({historial.length})</Text>
      <FlatList
        data={historial}
        keyExtractor={item => item.id}
        scrollEnabled={false}
        ListEmptyComponent={<Text style={styles.vacio}>Sin servicios anteriores</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardCliente}>👤 {item.clienteNombre}</Text>
              <View style={[styles.estadoBadge, {
                backgroundColor: item.estado === 'completado' ? '#2E7D32' : item.estado === 'cancelado' ? '#E53935' : '#FFC107'
              }]}>
                <Text style={styles.estadoTexto}>{item.estado?.toUpperCase()}</Text>
              </View>
            </View>
            <Text style={styles.cardRuta}>📍 {item.origen} → 🏁 {item.destino}</Text>
            <View style={styles.cardFooter}>
              <Text style={styles.cardPago}>💳 {item.metodoPago?.toUpperCase()}</Text>
              {item.tarifaAcordada && <Text style={styles.cardTarifa}>${item.tarifaAcordada.toLocaleString('es-CO')}</Text>}
              <Text style={styles.cardFecha}>{new Date(item.creadoEn).toLocaleDateString('es-CO')}</Text>
            </View>
            {item.calificacion?.puntuacion && (
              <Text style={styles.cardCalificacion}>⭐ {item.calificacion.puntuacion}/10 {item.calificacion.comentario ? `"${item.calificacion.comentario}"` : ''}</Text>
            )}
          </View>
        )}
      />
      </ScrollView>

      {/* Chat */}
      <ChatServicio servicioId={chatServicioId} visible={!!chatServicioId} onCerrar={() => setChatServicioId(null)} />

      {/* SOS */}
      {servicioActivo && <BotonSOS servicioId={servicioActivo.id} />}

      {/* Reconocimiento de voz H1/H2 y códigos 20-X */}
      <ReconocimientoVozSOS servicioId={servicioActivo?.id} usuarioUid={perfil?.uid} />

      {/* Modal de cancelación con motivo */}
      <Modal visible={!!modalCancelar} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitulo}>❌ Cancelar servicio</Text>
            <Text style={styles.modalSub}>
              Servicio con {modalCancelar?.clienteNombre}
            </Text>
            <Text style={styles.modalLabel}>¿Por qué cancelas? (obligatorio)</Text>
            <TextInput
              style={styles.modalInput}
              value={motivoCancelacion}
              onChangeText={setMotivoCancelacion}
              placeholder="Ej: Problemas mecánicos, emergencia personal..."
              multiline
              maxLength={200}
            />
            <Text style={styles.modalAviso}>
              ⚠️ Al acumular 5 cancelaciones serás penalizado por 24 horas
            </Text>
            <TouchableOpacity style={styles.btnConfirmarCancelar} onPress={confirmarCancelacion}>
              <Text style={styles.btnConfirmarTexto}>Confirmar cancelación</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btnVolverModal} onPress={() => setModalCancelar(null)}>
              <Text style={styles.btnVolverTexto}>Volver</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f5f5f5', padding: 16 },
  titulo: { fontSize: 22, fontWeight: 'bold', marginBottom: 12 },
  subtitulo: { fontSize: 17, fontWeight: 'bold', marginBottom: 8, marginTop: 12, color: '#555' },

  // Servicio activo
  activoCard: {
    backgroundColor: '#fff', borderRadius: 16, padding: 18,
    marginBottom: 12, elevation: 4, borderLeftWidth: 5, borderLeftColor: '#FFC107',
  },
  activoHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  activoTitulo: { fontSize: 17, fontWeight: 'bold', color: '#333' },
  enProcesoBadge: { backgroundColor: '#1565C0', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 4 },
  enProcesoTexto: { color: '#fff', fontWeight: 'bold', fontSize: 12 },
  activoInfo: { marginBottom: 10 },
  activoCliente: { fontSize: 16, fontWeight: '600', color: '#222', marginBottom: 4 },
  activoTelefono: { fontSize: 14, color: '#1565C0', fontWeight: '600' },
  activoRuta: { backgroundColor: '#f9f9f9', borderRadius: 10, padding: 12, marginBottom: 10 },
  rutaTexto: { fontSize: 14, color: '#333' },
  rutaFlecha: { textAlign: 'center', color: '#999', fontSize: 16, marginVertical: 2 },
  activoDetalles: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10 },
  activoPago: { fontSize: 14, color: '#666' },
  activoTarifa: { fontSize: 16, fontWeight: 'bold', color: '#2E7D32' },
  btnMapa: { backgroundColor: '#E3F2FD', borderRadius: 8, padding: 10, alignItems: 'center', marginBottom: 12 },
  btnMapaTexto: { color: '#1565C0', fontWeight: '600', fontSize: 13 },
  activoAcciones: { flexDirection: 'row', gap: 10, marginBottom: 10 },
  btnChat: { flex: 1, backgroundColor: '#1565C0', borderRadius: 10, padding: 14, alignItems: 'center' },
  btnChatTexto: { color: '#fff', fontWeight: 'bold', fontSize: 15 },
  btnCompletar: { flex: 1, backgroundColor: '#2E7D32', borderRadius: 10, padding: 14, alignItems: 'center' },
  btnCompletarTexto: { color: '#fff', fontWeight: 'bold', fontSize: 15 },
  btnLlegue: { flex: 1, backgroundColor: '#FF9800', borderRadius: 10, padding: 14, alignItems: 'center' },
  btnLlegueTexto: { color: '#fff', fontWeight: 'bold', fontSize: 15 },
  btnIniciar: { flex: 1, backgroundColor: '#2E7D32', borderRadius: 10, padding: 14, alignItems: 'center' },
  btnIniciarTexto: { color: '#fff', fontWeight: 'bold', fontSize: 15 },
  enSitioBadgeCard: { flex: 1, backgroundColor: '#FFF3E0', borderRadius: 10, padding: 14, alignItems: 'center', borderWidth: 2, borderColor: '#FF9800' },
  enSitioBadgeTexto: { color: '#E65100', fontWeight: 'bold', fontSize: 12 },
  btnCancelarServicio: { borderWidth: 2, borderColor: '#E53935', borderRadius: 10, padding: 12, alignItems: 'center' },
  btnCancelarTexto: { color: '#E53935', fontWeight: '600', fontSize: 13 },

  // Sin servicio
  sinServicioCard: { backgroundColor: '#fff', borderRadius: 16, padding: 30, alignItems: 'center', marginBottom: 12, elevation: 2 },
  sinServicioIcon: { fontSize: 48, marginBottom: 10 },
  sinServicioTexto: { fontSize: 16, fontWeight: 'bold', color: '#999' },
  sinServicioSub: { fontSize: 13, color: '#bbb', marginTop: 4 },

  // Historial
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, marginBottom: 10, elevation: 2 },
  cardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  cardCliente: { fontSize: 15, fontWeight: 'bold', color: '#222' },
  estadoBadge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  estadoTexto: { color: '#fff', fontWeight: 'bold', fontSize: 11 },
  cardRuta: { fontSize: 13, color: '#555', marginBottom: 6 },
  cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardPago: { fontSize: 13, color: '#888' },
  cardTarifa: { fontSize: 14, fontWeight: 'bold', color: '#2E7D32' },
  cardFecha: { fontSize: 12, color: '#aaa' },
  cardCalificacion: { fontSize: 13, color: '#FFC107', marginTop: 6 },
  vacio: { textAlign: 'center', color: '#999', marginTop: 20, fontSize: 14 },

  // Modal cancelación
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalCard: { backgroundColor: '#fff', borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 24 },
  modalTitulo: { fontSize: 20, fontWeight: 'bold', textAlign: 'center', marginBottom: 4 },
  modalSub: { fontSize: 14, color: '#666', textAlign: 'center', marginBottom: 16 },
  modalLabel: { fontSize: 13, fontWeight: '600', color: '#555', marginBottom: 6 },
  modalInput: { borderWidth: 2, borderColor: '#ddd', borderRadius: 10, padding: 12, fontSize: 15, minHeight: 80, textAlignVertical: 'top', marginBottom: 10 },
  modalAviso: { fontSize: 12, color: '#E53935', textAlign: 'center', marginBottom: 16 },
  btnConfirmarCancelar: { backgroundColor: '#E53935', borderRadius: 10, padding: 16, alignItems: 'center', marginBottom: 8 },
  btnConfirmarTexto: { color: '#fff', fontWeight: 'bold', fontSize: 15 },
  btnVolverModal: { padding: 12, alignItems: 'center' },
  btnVolverTexto: { color: '#999', fontWeight: 'bold' },
});
