import React, { useEffect, useState } from 'react';
import {
  View, Text, FlatList, TouchableOpacity, StyleSheet,
  Alert, ActivityIndicator, RefreshControl, Linking, TextInput, Modal,
  KeyboardAvoidingView, Platform, ScrollView, Keyboard, TouchableWithoutFeedback
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';
import * as Location from 'expo-location';
import { useNavigation } from '@react-navigation/native';
import { useAuth } from '../../context/AuthContext';
import api from '../../config/api';
import { useConductorServiciosListener, useConductorOfertaAceptada } from '../../hooks/useServicioListener';
import BotonSOS from '../../components/BotonSOS';
import AlertasConductores from '../../components/AlertasConductores';
import ReconocimientoVozSOS from '../../components/ReconocimientoVozSOS';
import BarraConductor, { useSaldoConductor } from '../../components/BarraConductor';
import { reproducirSonido } from '../../services/sonido';

export default function ServiciosPendientesScreen() {
  const { perfil } = useAuth();
  const navigation = useNavigation();
  const firmaPendientesRef = React.useRef('');
  const [servicios, setServicios] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [nuevos, setNuevos] = useState(0);
  const [error, setError] = useState(null);
  const [servicioActivo, setServicioActivo] = useState(null);
  const [penalizado, setPenalizado] = useState(false);
  const [penalizadoHasta, setPenalizadoHasta] = useState(null);

  // Modal de oferta
  const [modalVisible, setModalVisible] = useState(false);
  const [servicioSeleccionado, setServicioSeleccionado] = useState(null);
  const [montoOferta, setMontoOferta] = useState('');
  const [mensajeOferta, setMensajeOferta] = useState('');
  const [enviandoOferta, setEnviandoOferta] = useState(false);

  // Saldo del conductor
  const { saldo, sinSaldo } = useSaldoConductor(perfil?.uid);

  // GPS obligatorio: permiso concedido + ubicación del teléfono encendida
  const [gpsOk, setGpsOk] = useState(true);
  const verificarGPS = async (pedirPermiso = false) => {
    try {
      let { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted' && pedirPermiso) {
        ({ status } = await Location.requestForegroundPermissionsAsync());
      }
      const servicioActivoGPS = await Location.hasServicesEnabledAsync();
      const ok = status === 'granted' && servicioActivoGPS;
      setGpsOk(ok); // React ignora el setState si el valor no cambió
      return ok;
    } catch {
      setGpsOk(false);
      return false;
    }
  };
  useEffect(() => {
    verificarGPS(true);
    const intervalo = setInterval(() => verificarGPS(false), 10000);
    return () => clearInterval(intervalo);
  }, []);
  // Ubicación del conductor (para estimar distancia al cliente y ofertar mejor)
  const [miUbicacion, setMiUbicacion] = useState(null);
  useEffect(() => {
    let activo = true;
    const obtener = async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') return;
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (!activo) return;
        const nueva = { lat: loc.coords.latitude, lng: loc.coords.longitude };
        // Solo redibujar la lista (con sus mini-mapas) si se movió más de ~100 m
        setMiUbicacion(prev => (
          prev && Math.abs(prev.lat - nueva.lat) < 0.001 && Math.abs(prev.lng - nueva.lng) < 0.001 ? prev : nueva
        ));
      } catch {}
    };
    obtener();
    const intervalo = setInterval(obtener, 30000); // refrescar cada 30s
    return () => { activo = false; clearInterval(intervalo); };
  }, []);

  // Distancia en km entre el conductor y un punto (Haversine)
  const distanciaA = (lat, lng) => {
    if (!miUbicacion || lat == null || lng == null) return null;
    const R = 6371;
    const dLat = (lat - miUbicacion.lat) * Math.PI / 180;
    const dLng = (lng - miUbicacion.lng) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(miUbicacion.lat * Math.PI / 180) * Math.cos(lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    const km = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(km * 10) / 10;
  };

  const verificarServicioActivo = async () => {
    try {
      const res = await api.get(`/services/activo/${perfil?.uid}`);
      const nuevo = res.data.tieneActivo ? res.data.servicio : null;
      setServicioActivo(prev => (
        (prev?.id || null) === (nuevo?.id || null) && prev?.estado === nuevo?.estado ? prev : nuevo
      ));
      return res.data.tieneActivo;
    } catch {
      return false;
    }
  };

  const cargar = async () => {
    setError(null);
    try {
      // Verificar penalización
      const perfilRes = await api.get('/auth/perfil/' + perfil?.uid);
      const p = perfilRes.data;
      if (p.penalizado && p.penalizadoHasta && new Date(p.penalizadoHasta) > new Date()) {
        setPenalizado(true);
        setPenalizadoHasta(p.penalizadoHasta);
      } else {
        setPenalizado(false);
        setPenalizadoHasta(null);
      }

      await verificarServicioActivo();
      const res = await api.get('/services/pendientes');
      const pendientes = res.data.filter(s => s.estado === 'pendiente');
      // Solo redibujar la lista (y sus mini-mapas) si cambió
      const firma = pendientes.map(s => `${s.id}:${s.totalOfertas || 0}`).join('|');
      if (firma !== firmaPendientesRef.current) {
        firmaPendientesRef.current = firma;
        setServicios(pendientes);
      }
      setNuevos(0);
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setCargando(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    cargar();
    const intervalo = setInterval(cargar, 60000);
    return () => clearInterval(intervalo);
  }, []);

  useConductorServiciosListener(perfil?.uid, () => {
    setNuevos(prev => prev + 1);
    cargar();
  });

  useConductorOfertaAceptada(perfil?.uid, () => {
    cargar();
  });

  const abrirOferta = async (servicio) => {
    if (!(await verificarGPS(true))) {
      return Alert.alert(
        '📡 GPS obligatorio',
        'Debes tener el GPS (ubicación) encendido y dar el permiso a la app para poder ofertar.',
        [{ text: 'Abrir ajustes', onPress: () => Linking.openSettings() }, { text: 'Cancelar', style: 'cancel' }]
      );
    }
    if (perfil?.estadoVerificacion !== 'aprobado') {
      return Alert.alert('Cuenta no verificada', 'Tu cuenta debe ser aprobada por el administrador.');
    }
    if (sinSaldo) {
      return Alert.alert(
        '💰 Saldo insuficiente',
        'Tu saldo es $0. Necesitas recargar tu billetera para poder ofertar servicios.\n\nContacta al administrador para recargar.',
        [{ text: 'Entendido' }]
      );
    }
    if (penalizado) {
      var horas = penalizadoHasta ? Math.ceil((new Date(penalizadoHasta) - new Date()) / (1000 * 60 * 60)) : 0;
      return Alert.alert(
        '🚫 Penalización activa',
        'Estás penalizado por 5 cancelaciones frecuentes.\n\nNo puedes ofertar servicios hasta cumplir la penalización.\n\n⏱️ Tiempo restante: ' + horas + ' hora' + (horas > 1 ? 's' : ''),
        [{ text: 'Entendido' }]
      );
    }
    if (servicioActivo) {
      return Alert.alert(
        '🚕 Servicio en curso',
        `Ya tienes un servicio activo con ${servicioActivo.clienteNombre}.\n\nDebes completarlo o cancelarlo antes de ofertar otro.`,
        [{ text: 'Entendido' }]
      );
    }
    // Obligatorio informar si el cliente pagó en los servicios ya terminados
    try {
      const pend = await api.get('/services/pagos-pendientes');
      if (pend.data?.length > 0) {
        const p = pend.data[0];
        return Alert.alert(
          '💰 Falta informar un pago',
          `Antes de ofertar debes informar si ${p.clienteNombre} pagó o no pagó el servicio anterior.`,
          [{ text: 'Ir a Mis Servicios', onPress: () => navigation.navigate('MisServicios') }],
          { cancelable: false }
        );
      }
    } catch {}
    setServicioSeleccionado(servicio);
    setMontoOferta(servicio.tarifaEstimada?.tarifaEstimada?.toString() || '8000');
    setMensajeOferta('');
    setModalVisible(true);
  };

  const enviarOferta = async () => {
    const monto = parseInt(montoOferta);
    if (!monto || monto < 8000) {
      return Alert.alert('Error', 'La tarifa mínima es $8,000 COP');
    }

    setEnviandoOferta(true);
    try {
      await api.post(`/ofertas/${servicioSeleccionado.id}`, {
        conductorUid: perfil.uid,
        conductorNombre: perfil.nombre,
        monto,
        mensaje: mensajeOferta,
      });
      Alert.alert('¡Oferta enviada!', `Ofreciste ${monto.toLocaleString('es-CO')} para llevar a ${servicioSeleccionado.clienteNombre}. Espera a que el cliente acepte.`);
      setModalVisible(false);
      cargar();
    } catch (err) {
      Alert.alert('Error', err.response?.data?.error || 'No se pudo enviar la oferta');
    } finally {
      setEnviandoOferta(false);
    }
  };

  if (cargando) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#F97316" />
      </View>
    );
  }

  const noVerificado = perfil?.estadoVerificacion !== 'aprobado';

  const renderServiceCard = ({ item }) => (
    <View style={styles.card}>
      {/* Client name */}
      <View style={styles.cardHeader}>
        <View style={styles.clientRow}>
          <View style={styles.avatarCircle}>
            <Feather name="user" size={16} color="#64748B" />
          </View>
          <Text style={styles.clientName} numberOfLines={1}>{item.clienteNombre}</Text>
        </View>
        {item.totalOfertas > 0 && (
          <View style={styles.offersbadge}>
            <Feather name="tag" size={11} color="#F97316" />
            <Text style={styles.offersBadgeText}>{item.totalOfertas}</Text>
          </View>
        )}
      </View>

      {/* Route */}
      <View style={styles.routeContainer}>
        <View style={styles.routeDotsColumn}>
          <View style={styles.routeDotGreen} />
          <View style={styles.routeLine} />
          <View style={styles.routeDotRed} />
        </View>
        <View style={styles.routeTexts}>
          <Text style={styles.routeLabel}>RECOGER EN</Text>
          <Text style={styles.routeText} numberOfLines={2}>{item.origen}</Text>
          <Text style={[styles.routeLabel, { marginTop: 8 }]}>DESTINO</Text>
          <Text style={styles.routeText} numberOfLines={2}>{item.destino}</Text>
        </View>
      </View>

      {/* Distancia del conductor al punto de recogida (para estimar la oferta) */}
      {item.ubicacionGPS?.lat && distanciaA(item.ubicacionGPS.lat, item.ubicacionGPS.lng) != null && (
        <View style={styles.distanciaPill}>
          <Feather name="navigation" size={13} color="#1565C0" />
          <Text style={styles.distanciaTexto}>
            A {distanciaA(item.ubicacionGPS.lat, item.ubicacionGPS.lng)} km de ti
          </Text>
        </View>
      )}

      {/* Mini mapa: muestra el punto del cliente (y destino si existe) */}
      {item.ubicacionGPS?.lat && (
        <MapView
          style={{ height: 130, borderRadius: 10, marginVertical: 8 }}
          provider={PROVIDER_GOOGLE}
          initialRegion={{
            latitude: item.destinoLat ? (item.ubicacionGPS.lat + item.destinoLat) / 2 : item.ubicacionGPS.lat,
            longitude: item.destinoLng ? (item.ubicacionGPS.lng + item.destinoLng) / 2 : item.ubicacionGPS.lng,
            latitudeDelta: item.destinoLat ? Math.abs(item.ubicacionGPS.lat - item.destinoLat) * 1.8 + 0.006 : 0.008,
            longitudeDelta: item.destinoLng ? Math.abs(item.ubicacionGPS.lng - item.destinoLng) * 1.8 + 0.006 : 0.008,
          }}
          scrollEnabled={false}
          zoomEnabled={false}
          rotateEnabled={false}
          pitchEnabled={false}
          liteMode={true}
        >
          <Marker coordinate={{ latitude: item.ubicacionGPS.lat, longitude: item.ubicacionGPS.lng }} pinColor="#2E7D32" title="Recoger aquí" description={item.origen} />
          {item.destinoLat && item.destinoLng && (
            <Marker coordinate={{ latitude: item.destinoLat, longitude: item.destinoLng }} pinColor="#E53935" title="Destino" description={item.destino} />
          )}
        </MapView>
      )}

      {/* Info row: payment + fare */}
      <View style={styles.cardInfoRow}>
        <View style={styles.paymentPill}>
          <Feather name={item.metodoPago === 'efectivo' ? 'dollar-sign' : 'credit-card'} size={11} color="#64748B" />
          <Text style={styles.paymentText}>{item.metodoPago?.toUpperCase()}</Text>
        </View>
        {item.tarifaEstimada && (
          <Text style={styles.fareText}>
            ${item.tarifaEstimada.tarifaEstimada?.toLocaleString('es-CO')}
          </Text>
        )}
      </View>

      {/* Requisitos */}
      {item.requisitos && item.requisitos.length > 0 && (
        <View style={styles.requisitosRow}>
          {item.requisitos.map(r => (
            <View key={r} style={styles.requisitoChip}>
              <Feather
                name={r === 'maletas' ? 'briefcase' : r === 'discapacitado' ? 'heart' : r === 'bicicleta' ? 'wind' : r === 'aireAcondicionado' ? 'thermometer' : r === 'mascotas' ? 'github' : 'check'}
                size={11}
                color="#64748B"
              />
              <Text style={styles.requisitoText}>
                {r === 'maletas' ? 'Maletas' : r === 'discapacitado' ? 'Discapacitado' : r === 'bicicleta' ? 'Bicicleta' : r === 'aireAcondicionado' ? 'A/C' : r === 'mascotas' ? 'Mascotas' : r}
              </Text>
            </View>
          ))}
        </View>
      )}

      {/* Action buttons row */}
      <View style={styles.cardActions}>
        {item.ubicacionGPS?.lat && (
          <TouchableOpacity
            style={styles.btnComoLlegar}
            onPress={() => {
              // Abrir navegación turn-by-turn hacia el punto de recogida
              const { lat, lng } = item.ubicacionGPS;
              const navUrl = Platform.OS === 'android'
                ? `google.navigation:q=${lat},${lng}`
                : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
              Linking.openURL(navUrl).catch(() =>
                Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`)
              );
            }}
            activeOpacity={0.8}
          >
            <Feather name="navigation" size={14} color="#1565C0" />
            <Text style={styles.btnComoLlegarTexto}>Cómo llegar</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          style={[styles.ofertarBtn, (noVerificado || servicioActivo || penalizado || sinSaldo) && styles.ofertarBtnDisabled]}
          onPress={() => abrirOferta(item)}
          activeOpacity={0.8}
        >
          <Text style={[styles.ofertarBtnText, (noVerificado || servicioActivo || penalizado || sinSaldo) && styles.ofertarBtnTextDisabled]}>
            {noVerificado ? 'PENDIENTE' : penalizado ? 'PENALIZADO' : sinSaldo ? 'SIN SALDO' : servicioActivo ? 'EN SERVICIO' : 'OFERTAR'}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Text style={styles.brandName}>Untax</Text>
          <View style={styles.countBadge}>
            <Text style={styles.countBadgeText}>{servicios.length}</Text>
          </View>
        </View>
        {nuevos > 0 && (
          <View style={styles.newBadge}>
            <Feather name="bell" size={12} color="#fff" />
            <Text style={styles.newBadgeText}>{nuevos}</Text>
          </View>
        )}
      </View>

      {/* Wallet bar */}
      <BarraConductor uid={perfil?.uid} />

      {/* Verification notice */}
      {noVerificado && (
        <View style={styles.noticeCard}>
          <Feather name="clock" size={20} color="#F97316" />
          <View style={styles.noticeContent}>
            <Text style={styles.noticeTitle}>Cuenta en revisión</Text>
            <Text style={styles.noticeText}>Podrás ofertar cuando el administrador apruebe tus documentos.</Text>
          </View>
        </View>
      )}

      {/* GPS obligatorio */}
      {!gpsOk && (
        <View style={[styles.noticeCard, styles.noticeCardRed]}>
          <Feather name="map-pin" size={20} color="#DC2626" />
          <View style={styles.noticeContent}>
            <Text style={[styles.noticeTitle, { color: '#DC2626' }]}>GPS apagado</Text>
            <Text style={styles.noticeText}>Enciende la ubicación y da el permiso a la app. Sin GPS no puedes ofertar.</Text>
          </View>
          <TouchableOpacity onPress={() => verificarGPS(true).then(ok => { if (!ok) Linking.openSettings(); })}>
            <Text style={styles.errorRetry}>Activar</Text>
          </TouchableOpacity>
        </View>
      )}
      {/* Penalization notice */}
      {penalizado && (
        <View style={[styles.noticeCard, styles.noticeCardRed]}>
          <Feather name="slash" size={20} color="#DC2626" />
          <View style={styles.noticeContent}>
            <Text style={[styles.noticeTitle, { color: '#DC2626' }]}>Penalización activa</Text>
            <Text style={styles.noticeText}>
              5 cancelaciones frecuentes. Hasta: {penalizadoHasta ? new Date(penalizadoHasta).toLocaleString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—'}
            </Text>
          </View>
        </View>
      )}

      {/* Active service notice */}
      {servicioActivo && (
        <View style={[styles.noticeCard, styles.noticeCardBlue]}>
          <Feather name="navigation" size={20} color="#2563EB" />
          <View style={styles.noticeContent}>
            <Text style={[styles.noticeTitle, { color: '#2563EB' }]}>Servicio en curso</Text>
            <Text style={styles.noticeText} numberOfLines={1}>
              {servicioActivo.clienteNombre} — {servicioActivo.origen}
            </Text>
          </View>
        </View>
      )}

      {/* Alertas de emergencia */}
      <AlertasConductores />

      {/* Error */}
      {error && (
        <View style={styles.errorCard}>
          <Feather name="alert-triangle" size={16} color="#DC2626" />
          <Text style={styles.errorText} numberOfLines={2}>{error}</Text>
          <TouchableOpacity onPress={cargar}>
            <Text style={styles.errorRetry}>Reintentar</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Service list */}
      <FlatList
        data={servicios}
        keyExtractor={item => item.id}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => { setRefreshing(true); cargar(); }}
            colors={['#F97316']}
            tintColor="#F97316"
          />
        }
        contentContainerStyle={servicios.length === 0 ? styles.emptyListContainer : styles.listContent}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Feather name="radio" size={64} color="#CBD5E1" />
            <Text style={styles.emptyTitle}>Sin servicios disponibles</Text>
            <Text style={styles.emptySubtitle}>Desliza hacia abajo para actualizar</Text>
          </View>
        }
        renderItem={renderServiceCard}
      />

      {/* FAB buttons */}
      <BotonSOS servicioId={null} />
      <ReconocimientoVozSOS servicioId={null} usuarioUid={perfil?.uid} />

      {/* Modal de oferta */}
      <Modal visible={modalVisible} transparent animationType="slide" onRequestClose={() => setModalVisible(false)}>
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <TouchableWithoutFeedback onPress={Keyboard.dismiss}>
            <View style={styles.modalOverlayInner}>
              <ScrollView
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ justifyContent: 'flex-end', flexGrow: 1 }}
              >
                <View style={styles.modalCard}>
                  {/* Modal handle */}
                  <View style={styles.modalHandle} />

                  <Text style={styles.modalTitle}>Tu oferta</Text>
                  <Text style={styles.modalSubtitle} numberOfLines={2}>
                    {servicioSeleccionado?.clienteNombre} — {servicioSeleccionado?.origen} → {servicioSeleccionado?.destino}
                  </Text>

                  {servicioSeleccionado?.tarifaEstimada && (
                    <View style={styles.suggestedFareRow}>
                      <Feather name="info" size={14} color="#16A34A" />
                      <Text style={styles.suggestedFareText}>
                        Sugerida: ${servicioSeleccionado.tarifaEstimada.tarifaEstimada?.toLocaleString('es-CO')}
                      </Text>
                    </View>
                  )}

                  {/* Precio grande y visible que verá el cliente */}
                  <Text style={styles.precioPreviewLabel}>El cliente verá</Text>
                  <Text style={styles.precioPreview}>
                    ${parseInt(montoOferta || 0).toLocaleString('es-CO')}
                  </Text>

                  <Text style={styles.modalLabel}>¿Cuánto cobras? (mínimo $8,000)</Text>
                  <View style={styles.montoInputWrapper}>
                    <Text style={styles.montoPrefix}>$</Text>
                    <TextInput
                      style={styles.montoInput}
                      value={montoOferta}
                      onChangeText={(t) => setMontoOferta(t.replace(/[^0-9]/g, ''))}
                      keyboardType="number-pad"
                      placeholder="8000"
                      placeholderTextColor="#94A3B8"
                      maxLength={7}
                      selectTextOnFocus
                    />
                  </View>

                  {/* Botones rápidos de ajuste de precio */}
                  <View style={styles.ajusteRow}>
                    {[-1000, -500, 500, 1000].map((delta) => (
                      <TouchableOpacity
                        key={delta}
                        style={styles.ajusteBtn}
                        onPress={() => {
                          const base = parseInt(montoOferta || 0) + delta;
                          setMontoOferta(String(base < 0 ? 0 : base));
                        }}
                        activeOpacity={0.7}
                      >
                        <Text style={styles.ajusteBtnText}>{delta > 0 ? `+${delta}` : `${delta}`}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  <Text style={styles.modalLabel}>Mensaje al cliente (opcional)</Text>
                  <TextInput
                    style={[styles.modalInput, { height: 64, textAlignVertical: 'top' }]}
                    value={mensajeOferta}
                    onChangeText={setMensajeOferta}
                    placeholder="Ej: Estoy cerca, llego en 5 min"
                    placeholderTextColor="#94A3B8"
                    multiline
                  />

                  <TouchableOpacity
                    style={styles.modalSubmitBtn}
                    onPress={enviarOferta}
                    disabled={enviandoOferta}
                    activeOpacity={0.8}
                  >
                    {enviandoOferta
                      ? <ActivityIndicator color="#fff" />
                      : <Text style={styles.modalSubmitText}>ENVIAR OFERTA ${parseInt(montoOferta || 0).toLocaleString('es-CO')}</Text>
                    }
                  </TouchableOpacity>

                  <TouchableOpacity style={styles.modalCancelBtn} onPress={() => setModalVisible(false)}>
                    <Text style={styles.modalCancelText}>Cancelar</Text>
                  </TouchableOpacity>
                </View>
              </ScrollView>
            </View>
          </TouchableWithoutFeedback>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}


const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    justifyContent: 'center',
    alignItems: 'center',
  },

  // Header
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
    paddingTop: 4,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandName: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#1E293B',
  },
  countBadge: {
    backgroundColor: '#F1F5F9',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  countBadgeText: {
    fontSize: 12,
    fontWeight: 'bold',
    color: '#64748B',
  },
  newBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#F97316',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  newBadgeText: {
    fontSize: 12,
    fontWeight: 'bold',
    color: '#fff',
  },

  // Notice cards
  noticeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#FFF7ED',
    borderWidth: 1,
    borderColor: '#FED7AA',
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
  },
  noticeCardRed: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  noticeCardBlue: {
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
  },
  noticeContent: {
    flex: 1,
  },
  noticeTitle: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#F97316',
    marginBottom: 2,
  },
  noticeText: {
    fontSize: 12,
    color: '#64748B',
  },

  // Error
  errorCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    color: '#DC2626',
  },
  errorRetry: {
    fontSize: 12,
    fontWeight: 'bold',
    color: '#2563EB',
  },

  // List
  listContent: {
    paddingBottom: 100,
  },
  emptyListContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },

  // Empty state
  emptyState: {
    alignItems: 'center',
    paddingTop: 60,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#94A3B8',
    marginTop: 16,
  },
  emptySubtitle: {
    fontSize: 12,
    color: '#CBD5E1',
    marginTop: 4,
  },

  // Service card
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 20,
    marginBottom: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  clientRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  avatarCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  clientName: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#1E293B',
    flex: 1,
  },
  offersbadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#FFF7ED',
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  offersBadgeText: {
    fontSize: 12,
    fontWeight: 'bold',
    color: '#F97316',
  },

  // Route
  routeContainer: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 14,
  },
  routeDotsColumn: {
    alignItems: 'center',
    paddingTop: 4,
    width: 12,
  },
  routeDotGreen: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#16A34A',
  },
  routeLine: {
    width: 1.5,
    flex: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: 3,
  },
  routeDotRed: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#DC2626',
  },
  routeTexts: {
    flex: 1,
    justifyContent: 'space-between',
    gap: 8,
  },
  routeText: {
    fontSize: 13,
    color: '#1E293B',
    fontWeight: '600',
  },
  routeLabel: {
    fontSize: 10,
    color: '#94A3B8',
    fontWeight: '700',
    letterSpacing: 0.5,
  },

  // Distancia al cliente
  distanciaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    backgroundColor: '#E3F2FD',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginBottom: 4,
  },
  distanciaTexto: {
    fontSize: 13,
    color: '#1565C0',
    fontWeight: 'bold',
  },

  // Botón "cómo llegar" (navegación GPS)
  btnComoLlegar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#E3F2FD',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  btnComoLlegarTexto: {
    fontSize: 13,
    color: '#1565C0',
    fontWeight: 'bold',
  },

  // Info row
  cardInfoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  paymentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  paymentText: {
    fontSize: 12,
    color: '#64748B',
    fontWeight: '600',
  },
  fareText: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#16A34A',
  },

  // Requisitos
  requisitosRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 12,
  },
  requisitoChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  requisitoText: {
    fontSize: 12,
    color: '#64748B',
  },

  // Card actions
  cardActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  ofertarBtn: {
    flex: 1,
    backgroundColor: '#F97316',
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
  },
  ofertarBtnDisabled: {
    backgroundColor: '#E2E8F0',
  },
  ofertarBtnText: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  ofertarBtnTextDisabled: {
    color: '#94A3B8',
  },

  // FAB container
  fabContainer: {
    position: 'absolute',
    bottom: 80,
    right: 20,
    alignItems: 'center',
    gap: 12,
  },

  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'flex-end',
  },
  modalOverlayInner: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  precioPreviewLabel: {
    fontSize: 12,
    color: '#64748B',
    textAlign: 'center',
    marginTop: 4,
  },
  precioPreview: {
    fontSize: 38,
    fontWeight: 'bold',
    color: '#16A34A',
    textAlign: 'center',
    marginBottom: 14,
  },
  montoInputWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 2,
    borderColor: '#F97316',
    borderRadius: 12,
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 14,
    marginBottom: 12,
  },
  montoPrefix: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#1E293B',
    marginRight: 6,
  },
  montoInput: {
    flex: 1,
    fontSize: 26,
    fontWeight: 'bold',
    color: '#1E293B',
    paddingVertical: 12,
  },
  ajusteRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 16,
  },
  ajusteBtn: {
    flex: 1,
    backgroundColor: '#F1F5F9',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  ajusteBtnText: {
    fontSize: 13,
    fontWeight: 'bold',
    color: '#1E293B',
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 24,
    paddingTop: 16,
  },
  modalHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#E2E8F0',
    alignSelf: 'center',
    marginBottom: 16,
  },
  modalTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#1E293B',
    textAlign: 'center',
    marginBottom: 4,
  },
  modalSubtitle: {
    fontSize: 12,
    color: '#64748B',
    textAlign: 'center',
    marginBottom: 16,
  },
  suggestedFareRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginBottom: 20,
  },
  suggestedFareText: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#16A34A',
  },
  modalLabel: {
    fontSize: 12,
    color: '#64748B',
    marginBottom: 6,
    fontWeight: '600',
  },
  modalInput: {
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 12,
    padding: 14,
    fontSize: 15,
    color: '#1E293B',
    backgroundColor: '#F8FAFC',
    marginBottom: 14,
  },
  modalSubmitBtn: {
    backgroundColor: '#F97316',
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 8,
  },
  modalSubmitText: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  modalCancelBtn: {
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
  },
  modalCancelText: {
    fontSize: 15,
    color: '#94A3B8',
    fontWeight: '600',
  },
});
