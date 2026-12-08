import React, { useState, useEffect } from 'react';
import { NavigationContainer, createNavigationContainerRef, DefaultTheme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Text, ActivityIndicator, View, StatusBar } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import CustomTabBar from '../components/CustomTabBar';
import { useEnviarUbicacion } from '../hooks/useWebSocket';
import api from '../config/api';
import { iniciarGPS, detenerGPS } from '../services/gps';

// Bienvenida
import BienvenidaScreen from '../screens/auth/BienvenidaScreen';

// Auth screens
import LoginScreen from '../screens/auth/LoginScreen';
import SeleccionRolScreen from '../screens/auth/SeleccionRolScreen';
import RegistroClienteScreen from '../screens/auth/RegistroClienteScreen';
import RegistroConductorScreen from '../screens/auth/RegistroConductorScreen';

// Cliente screens
import PedirTaxiScreen from '../screens/cliente/PedirTaxiScreen';
import ProgramarViajeScreen from '../screens/cliente/ProgramarViajeScreen';
import HistorialClienteScreen from '../screens/cliente/HistorialClienteScreen';
import HistorialPagosScreen from '../screens/cliente/HistorialPagosScreen';
import ServiciosAliadosScreen from '../screens/cliente/ServiciosAliadosScreen';
import PerfilClienteScreen from '../screens/cliente/PerfilClienteScreen';

// Conductor screens
import ServiciosPendientesScreen from '../screens/conductor/ServiciosPendientesScreen';
import MisServiciosScreen from '../screens/conductor/MisServiciosScreen';
import ViajesProgramadosScreen from '../screens/conductor/ViajesProgramadosScreen';
import PerfilConductorScreen from '../screens/conductor/PerfilConductorScreen';

export const navigationRef = createNavigationContainerRef();
// Fondo de navegación igual al de las pantallas (evita destellos blancos al cambiar de pestaña)
const TEMA = { ...DefaultTheme, colors: { ...DefaultTheme.colors, background: '#f5f5f5' } };
const Stack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();

function ClienteTabs() {
  return (
    <Tab.Navigator
      tabBar={(props) => <CustomTabBar {...props} />}
      screenOptions={{ headerShown: false }}
    >
      <Tab.Screen name="PedirTaxi" component={PedirTaxiScreen} />
      <Tab.Screen name="ProgramarViaje" component={ProgramarViajeScreen} />
      <Tab.Screen name="ServiciosAliados" component={ServiciosAliadosScreen} />
      <Tab.Screen name="HistorialCliente" component={HistorialClienteScreen} />
      <Tab.Screen name="HistorialPagos" component={HistorialPagosScreen} />
      <Tab.Screen name="PerfilCliente" component={PerfilClienteScreen} />
    </Tab.Navigator>
  );
}

function ConductorTabs() {
  const { perfil } = useAuth();
  // Transmitir la ubicación del conductor por WebSocket (rastreo en tiempo
  // real del panel admin). Activo mientras el conductor esté disponible o
  // en servicio. Corre a nivel de las tabs, sin importar la pestaña abierta.
  const [servicioActivo, setServicioActivo] = useState(null);
  const servicioActivoId = servicioActivo?.id || null;
  const idPrevioRef = React.useRef(undefined);
  const llegadaEnviadaRef = React.useRef(null);

  // Detectar el servicio activo para reenviar el GPS al cliente (mapa en vivo)
  useEffect(() => {
    if (!perfil?.uid) return;
    let cancelado = false;
    const cargar = async () => {
      try {
        const res = await api.get(`/services/activo/${perfil.uid}`);
        if (cancelado) return;
        const nuevo = res.data?.tieneActivo ? res.data.servicio || null : null;
        // Solo actualizar si cambió el servicio o su estado (evita redibujar las pestañas cada 15 s)
        setServicioActivo((prev) => (
          (prev?.id || null) === (nuevo?.id || null) && prev?.estado === nuevo?.estado ? prev : nuevo
        ));
      } catch {
        // Sin señal: se conserva el último valor para no cortar el rastreo
      }
    };
    cargar();
    const intervalo = setInterval(cargar, 15000);
    return () => {
      cancelado = true;
      clearInterval(intervalo);
    };
  }, [perfil?.uid]);

  // Al aparecer un servicio nuevo (el cliente aceptó la oferta) llevar al conductor a "Mis Servicios"
  useEffect(() => {
    const previo = idPrevioRef.current;
    idPrevioRef.current = servicioActivoId;
    if (previo === undefined) return; // primera carga: no mover al abrir la app
    if (servicioActivoId && servicioActivoId !== previo && navigationRef.isReady()) {
      navigationRef.navigate('MisServicios');
    }
  }, [servicioActivoId]);

  // Llegada automática: si el conductor está a <= 80 m del cliente, avisar "ya llegó el taxi"
  const detectarLlegada = React.useCallback(async ({ lat, lng }) => {
    const s = servicioActivo;
    if (!s?.id || s.estado !== 'aceptado' || !s.ubicacionGPS?.lat) return;
    if (llegadaEnviadaRef.current === s.id) return;
    const R = 6371000;
    const dLat = (s.ubicacionGPS.lat - lat) * Math.PI / 180;
    const dLng = (s.ubicacionGPS.lng - lng) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat * Math.PI / 180) * Math.cos(s.ubicacionGPS.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    const metros = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (metros > 80) return;
    llegadaEnviadaRef.current = s.id;
    try {
      await api.put(`/services/llegada/${s.id}`, { conductorUid: perfil.uid, ubicacionConductor: { lat, lng } });
      setServicioActivo((prev) => (prev?.id === s.id ? { ...prev, estado: 'conductor_en_sitio' } : prev));
    } catch {
      llegadaEnviadaRef.current = null; // reintentar en la próxima lectura
    }
  }, [servicioActivo, perfil?.uid]);

  const activo = !!(perfil && (perfil.disponible || perfil.enServicio || servicioActivoId));
  useEnviarUbicacion(perfil?.uid, perfil?.nombre, perfil?.placa, activo, servicioActivoId, detectarLlegada);

  return (
    <Tab.Navigator
      tabBar={(props) => <CustomTabBar {...props} />}
      screenOptions={{ headerShown: false }}
    >
      <Tab.Screen name="Pendientes" component={ServiciosPendientesScreen} />
      <Tab.Screen name="MisServicios" component={MisServiciosScreen} />
      <Tab.Screen name="Programados" component={ViajesProgramadosScreen} />
      <Tab.Screen name="PerfilConductor" component={PerfilConductorScreen} />
    </Tab.Navigator>
  );
}

function AuthStack() {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      <Stack.Screen name="Login" component={LoginScreen} />
      <Stack.Screen name="SeleccionRol" component={SeleccionRolScreen} />
      <Stack.Screen name="RegistroCliente" component={RegistroClienteScreen} />
      <Stack.Screen name="RegistroConductor" component={RegistroConductorScreen} />
    </Stack.Navigator>
  );
}

export default function AppNavigator() {
  const { usuario, perfil, cargando } = useAuth();
  const insets = useSafeAreaInsets();
  const [bienvenidaVista, setBienvenidaVista] = useState(false);

  // GPS compartido: se enciende una sola vez al iniciar sesión (el permiso solo
  // se pide si aún no está concedido) y se apaga al cerrar sesión.
  useEffect(() => {
    if (usuario?.uid) iniciarGPS(true);
    else detenerGPS();
  }, [usuario?.uid]);

  // Informar al servidor qué versión de la app tiene este usuario (una vez por sesión)
  useEffect(() => {
    if (!usuario?.uid) return;
    try {
      const Constants = require('expo-constants').default;
      const cfg = Constants.expoConfig || {};
      const versionCode = cfg.android?.versionCode;
      if (!cfg.version || !versionCode) return;
      api.put('/users/app-version', {
        version: cfg.version, versionCode, plataforma: require('react-native').Platform.OS,
      }).catch(() => {});
    } catch {}
  }, [usuario?.uid]);

  // Siempre mostrar bienvenida primero al abrir la app
  if (!bienvenidaVista) {
    return <BienvenidaScreen onTerminar={() => setBienvenidaVista(true)} />;
  }

  // Después de la bienvenida, mostrar loading si aún carga auth
  if (cargando) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#111' }}>
        <ActivityIndicator size="large" color="#FFC107" />
      </View>
    );
  }

  // Franja superior fija y del mismo color de la app: el contenido ya no se dibuja
  // debajo de la barra de estado (hora, batería). En Android 15 (Samsung A17) esa
  // barra es transparente y cualquier redibujado del contenido se veía como parpadeo.
  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: '#f5f5f5' }}>
      <StatusBar barStyle="dark-content" backgroundColor="#f5f5f5" />
      <NavigationContainer ref={navigationRef} theme={TEMA}>
        {!usuario ? (
          <AuthStack />
        ) : perfil?.rol === 'conductor' ? (
          <ConductorTabs />
        ) : (
          <ClienteTabs />
        )}
      </NavigationContainer>
    </View>
  );
}
