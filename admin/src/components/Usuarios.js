import React, { useEffect, useState } from 'react';
import api from '../api';
import { firestore } from '../firebase';
import { doc, updateDoc } from 'firebase/firestore';

const VERIFICACION_COLOR = {
  pendiente: '#FFC107',
  aprobado: '#2E7D32',
  rechazado: '#E53935',
};

const BACKEND_URL = 'https://untaxtame-production.up.railway.app';

// Resolver URL de imagen: si es relativa (/uploads/...), agregar el host del backend
// Si es URL completa de Firebase Storage, usarla directamente
function resolverUrl(url) {
  if (!url) return null;
  if (url.startsWith('http')) return url;
  if (url.startsWith('/uploads')) return `${BACKEND_URL}${url}`;
  return url;
}

export default function Usuarios() {
  const [usuarios, setUsuarios] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [filtro, setFiltro] = useState('todos');
  const [seleccionado, setSeleccionado] = useState(null);
  const [actObligatoria, setActObligatoria] = useState(null); // null = cargando | true | false

  useEffect(() => {
    api.get('/users/config-actualizacion').then(r => setActObligatoria(!!r.data.activo)).catch(() => {});
  }, []);

  const cambiarActObligatoria = async () => {
    const nuevo = !actObligatoria;
    const msg = nuevo
      ? '🔒 ¿ACTIVAR la actualización obligatoria?\n\nLos clientes que no tengan la versión nueva NO podrán pedir taxi por la app (les saldrá un aviso para actualizar y la opción de pedir por WhatsApp).'
      : '🔓 ¿DESACTIVAR la actualización obligatoria?\n\nTodos los clientes podrán pedir taxi aunque tengan una versión anterior.';
    if (!window.confirm(msg)) return;
    try {
      const r = await api.put('/users/config-actualizacion', { activo: nuevo });
      setActObligatoria(!!r.data.activo);
    } catch (err) {
      alert('Error: ' + (err.response?.data?.error || err.message));
    }
  };

  const cargar = () => {
    api.get('/users/todos')
      .then(res => setUsuarios(res.data))
      .catch(() => {})
      .finally(() => setCargando(false));
  };

  useEffect(() => { cargar(); }, []);

  const verificar = async (uid, estado) => {
    try {
      await api.put(`/users/conductor/${uid}/verificacion`, { estado });
      cargar();
      setSeleccionado(null);
    } catch {
      alert('Error al actualizar verificación');
    }
  };

  const bloquearUsuario = async (uid, nombre, estaBloqueado) => {
    if (estaBloqueado) {
      if (window.confirm(`¿Desbloquear a ${nombre}?`)) {
        try {
          await api.put(`/users/${uid}/bloquear`, { bloqueado: false });
          cargar();
          setSeleccionado(null);
        } catch { alert('Error al desbloquear'); }
      }
    } else {
      const motivo = window.prompt(`Motivo para bloquear a ${nombre}:`, 'Falta grave');
      if (motivo !== null) {
        try {
          await api.put(`/users/${uid}/bloquear`, { bloqueado: true, motivo });
          cargar();
          setSeleccionado(null);
        } catch { alert('Error al bloquear'); }
      }
    }
  };

  const eliminarUsuario = async (uid, nombre, rol) => {
    if (!window.confirm(`⚠️ ¿Estás seguro de ELIMINAR a ${nombre} (${rol})?\n\nEsta acción es IRREVERSIBLE. Se eliminará de Firebase Auth y Firestore.`)) {
      return;
    }
    if (!window.confirm(`🔴 ÚLTIMA CONFIRMACIÓN\n\nSe eliminará permanentemente a:\n${nombre}\n\n¿Continuar?`)) {
      return;
    }
    try {
      await api.delete(`/users/${uid}`);
      alert(`✅ ${nombre} ha sido eliminado correctamente.`);
      cargar();
      setSeleccionado(null);
    } catch (err) {
      alert('Error al eliminar: ' + (err.response?.data?.error || err.message));
    }
  };

  // Versión actual de la app en Play Store: quien no la haya reportado sigue con una versión anterior
  const VERSION_ACTUAL = { code: 24, nombre: '2.10.0' };
  const estadoApp = (u) => {
    if (u.appVersionCode >= VERSION_ACTUAL.code) return 'actualizada';
    if (u.appVersionCode) return 'anterior';
    return 'sin_reportar';
  };
  const conductoresTodos = usuarios.filter(u => u.rol === 'conductor');
  const conductoresActualizados = conductoresTodos.filter(u => estadoApp(u) === 'actualizada').length;
  const clientesTodos = usuarios.filter(u => u.rol === 'cliente');
  const clientesActualizados = clientesTodos.filter(u => estadoApp(u) === 'actualizada').length;

  // Aviso por notificación a quienes aún no tienen la versión nueva
  const avisarActualizacion = async (grupo) => {
    const nombreGrupo = grupo === 'conductor' ? 'taxistas' : 'clientes';
    try {
      const { data: c } = await api.post('/users/notificar-actualizacion', { grupo, soloContar: true });
      if (!c.pendientes) return alert('No hay ' + nombreGrupo + ' pendientes por actualizar.');
      if (!c.puedeEnviar) return alert('Ya enviaste un aviso a los ' + nombreGrupo + ' hace menos de 6 horas. Espera un poco para no molestarlos.');
      const ok = window.confirm(
        '📣 Avisar a los ' + nombreGrupo + ' que faltan por actualizar\n\n' +
        '• Sin la versión nueva detectada: ' + c.pendientes + '\n' +
        '• Les llegará la notificación: ' + c.conPush + '\n' +
        '• No se les puede notificar (sin permiso de notificaciones): ' + c.sinPush + '\n\n' +
        'Incluye a quienes ya actualizaron pero aún no han abierto la app. ¿Enviar ahora?'
      );
      if (!ok) return;
      const { data: r } = await api.post('/users/notificar-actualizacion', { grupo });
      alert('✅ Aviso enviado a ' + r.enviados + ' ' + nombreGrupo + '.');
    } catch (err) {
      alert('Error: ' + (err.response?.data?.error || err.message));
    }
  };

  const filtrados = filtro === 'todos' ? usuarios
    : filtro === 'sin_actualizar' ? conductoresTodos.filter(u => estadoApp(u) !== 'actualizada')
    : filtro === 'clientes_nueva' ? clientesTodos.filter(u => estadoApp(u) === 'actualizada')
    : usuarios.filter(u => u.rol === filtro);
  const pendientesVerificacion = usuarios.filter(u => u.rol === 'conductor' && u.estadoVerificacion === 'pendiente').length;

  if (cargando) return <p className="loading">Cargando usuarios...</p>;

  // ── DETALLE DE PERFIL (cliente o conductor) ──
  if (seleccionado) {
    const u = seleccionado || {};
    const esConductor = u.rol === 'conductor';

    // Protección: si el objeto no tiene uid, no renderizar
    if (!u.uid) {
      return (
        <div>
          <button onClick={() => setSeleccionado(null)} style={styles.btnVolver}>← Volver a la lista</button>
          <p>Error: este usuario no tiene datos válidos.</p>
        </div>
      );
    }

    try {
    return (
      <div>
        <button onClick={() => setSeleccionado(null)} style={styles.btnVolver}>← Volver a la lista</button>
        <h2 className="titulo">
          {esConductor ? '🚕 Perfil del Conductor' : '👤 Perfil del Cliente'}
        </h2>

        <div style={styles.perfilCard}>
          {/* Foto de perfil */}
          <div style={styles.fotoSection}>
            <FotoPerfilAdmin uid={u.uid} fotoActual={u.fotoPerfil} nombre={u.nombre} onUpdate={() => {
              api.get('/users/todos').then(res => {
                setUsuarios(res.data);
                var actualizado = res.data.find(x => x.uid === u.uid);
                if (actualizado) setSeleccionado(actualizado);
              }).catch(() => {});
            }} />
            <div>
              <h3 style={{ margin: 0, fontSize: 22 }}>{u.nombre || 'Sin nombre'}</h3>
              <span className={`badge ${u.rol || 'cliente'}`} style={{ marginTop: 4, display: 'inline-block' }}>{(u.rol || 'usuario').toUpperCase()}</span>
            </div>
          </div>

          {/* Datos personales */}
          <h3 style={styles.subtitulo}>📋 Datos personales</h3>
          <div style={styles.perfilGrid}>
            <div style={styles.perfilItem}>
              <span style={styles.perfilLabel}>Nombre completo</span>
              <EditableField uid={u.uid} campo="nombre" valorActual={u.nombre || '—'} onUpdate={() => {
                api.get('/users/todos').then(res => {
                  setUsuarios(res.data);
                  var actualizado = res.data.find(x => x.uid === u.uid);
                  if (actualizado) setSeleccionado(actualizado);
                }).catch(() => {});
              }} />
            </div>
            <div style={styles.perfilItem}>
              <span style={styles.perfilLabel}>Número de cédula</span>
              <EditableField uid={u.uid} campo="cedula" valorActual={u.cedula || '—'} onUpdate={() => {
                api.get('/users/todos').then(res => {
                  setUsuarios(res.data);
                  var actualizado = res.data.find(x => x.uid === u.uid);
                  if (actualizado) setSeleccionado(actualizado);
                }).catch(() => {});
              }} />
            </div>
            <div style={styles.perfilItem}>
              <span style={styles.perfilLabel}>Número de celular</span>
              <EditableField uid={u.uid} campo="telefono" valorActual={u.telefono || '—'} onUpdate={() => {
                api.get('/users/todos').then(res => {
                  setUsuarios(res.data);
                  var actualizado = res.data.find(x => x.uid === u.uid);
                  if (actualizado) setSeleccionado(actualizado);
                }).catch(() => {});
              }} />
            </div>
            <div style={styles.perfilItem}>
              <span style={styles.perfilLabel}>Correo electrónico</span>
              <span style={styles.perfilValor}>{u.email || '—'}</span>
            </div>
            <div style={styles.perfilItem}>
              <span style={styles.perfilLabel}>Fecha de registro</span>
              <span style={styles.perfilValor}>{u.creadoEn ? new Date(u.creadoEn).toLocaleDateString('es-CO') : '—'}</span>
            </div>

            {/* Campos de cliente */}
            {!esConductor && (
              <div style={styles.perfilItem}>
                <span style={styles.perfilLabel}>Dirección</span>
                <span style={styles.perfilValor}>{u.direccion || '—'}</span>
              </div>
            )}

            {/* Campos de conductor */}
            {esConductor && (
              <>
                <div style={styles.perfilItem}>
                  <span style={styles.perfilLabel}>Placa del taxi</span>
                  <EditableField uid={u.uid} campo="placa" valorActual={u.placa || '—'} transform="upper" onUpdate={() => {
                    api.get('/users/todos').then(res => {
                      setUsuarios(res.data);
                      var actualizado = res.data.find(x => x.uid === u.uid);
                      if (actualizado) setSeleccionado(actualizado);
                    }).catch(() => {});
                  }} />
                </div>
                <div style={styles.perfilItem}>
                  <span style={styles.perfilLabel}>Estado verificación</span>
                  <span style={{
                    background: VERIFICACION_COLOR[u.estadoVerificacion] || '#999',
                    color: u.estadoVerificacion === 'pendiente' ? '#000' : '#fff',
                    padding: '4px 14px', borderRadius: 12, fontWeight: 'bold', fontSize: 13,
                    display: 'inline-block',
                  }}>
                    {u.estadoVerificacion?.toUpperCase() || 'PENDIENTE'}
                  </span>
                </div>
                <div style={styles.perfilItem}>
                  <span style={styles.perfilLabel}>Disponible</span>
                  <span style={styles.perfilValor}>{u.disponible ? '✅ Sí' : '🔴 No'}</span>
                </div>
                <div style={styles.perfilItem}>
                  <span style={styles.perfilLabel}>Push Token (notificaciones)</span>
                  <span style={{ ...styles.perfilValor, color: u.pushToken ? '#2E7D32' : '#E53935', fontSize: 12 }}>
                    {u.pushToken ? '✅ Registrado' : '❌ Sin token — no recibe push'}
                  </span>
                </div>
                {u.pushToken && (
                  <div style={styles.perfilItem}>
                    <button onClick={async () => {
                      try {
                        const res = await api.post(`/admin/test-push/${u.uid}`);
                        alert('Push enviado: ' + JSON.stringify(res.data.result));
                      } catch (err) {
                        alert('Error: ' + (err.response?.data?.error || err.message));
                      }
                    }} style={{ background: '#F97316', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 'bold', fontSize: 12 }}>
                      🔔 Enviar push de prueba
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Reputación del conductor */}
          {esConductor && u.reputacion && typeof u.reputacion === 'object' && (
            <div style={{ marginTop: 20 }}>
              <h3 style={styles.subtitulo}>⭐ Reputación</h3>
              <div style={{ display: 'flex', gap: 20, alignItems: 'center', background: '#f9f9f9', borderRadius: 12, padding: 16 }}>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: 36, fontWeight: 'bold', color: (u.reputacion.porcentaje || 0) >= 70 ? '#2E7D32' : (u.reputacion.porcentaje || 0) >= 50 ? '#FFC107' : '#E53935' }}>
                    {u.reputacion.porcentaje || 0}%
                  </div>
                  <div style={{ fontSize: 13, color: '#888' }}>Reputación</div>
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ height: 12, background: '#eee', borderRadius: 6, overflow: 'hidden', marginBottom: 8 }}>
                    <div style={{ height: 12, borderRadius: 6, width: `${u.reputacion.porcentaje || 0}%`, background: (u.reputacion.porcentaje || 0) >= 70 ? '#2E7D32' : (u.reputacion.porcentaje || 0) >= 50 ? '#FFC107' : '#E53935' }} />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#888' }}>
                    <span>Promedio: {u.reputacion.promedio || 0}/10</span>
                    <span>{u.reputacion.totalCalificaciones || 0} calificaciones</span>
                    <span>{u.reputacion.totalServicios || 0} servicios</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Documentos del conductor */}
          {/* Vencimiento de documentos */}
          {esConductor && u.vencimientoDocumentos && typeof u.vencimientoDocumentos === 'object' && (
            <div style={{ marginTop: 20 }}>
              <h3 style={styles.subtitulo}>📅 Vencimiento de documentos</h3>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                {[
                  { key: 'licencia', label: 'Licencia de conducción', icon: '📄' },
                  { key: 'soat', label: 'SOAT', icon: '🛡️' },
                  { key: 'tecnicomecanica', label: 'Revisión técnico-mecánica', icon: '🔧' },
                  { key: 'tarjetaOperacion', label: 'Tarjeta de operación', icon: '🚕' },
                ].map(({ key, label, icon }) => {
                  const fecha = u.vencimientoDocumentos?.[key];
                  const dias = fecha ? Math.ceil((new Date(fecha) - new Date()) / (1000 * 60 * 60 * 24)) : null;
                  const color = dias === null ? '#999' : dias < 0 ? '#B71C1C' : dias <= 30 ? '#E53935' : dias <= 60 ? '#FFC107' : '#2E7D32';
                  const texto = dias === null ? 'Sin fecha' : dias < 0 ? `VENCIDO (${Math.abs(dias)}d)` : `${dias} días`;

                  return (
                    <div key={key} style={{ background: '#f9f9f9', borderRadius: 10, padding: 12, borderLeft: `4px solid ${color}` }}>
                      <p style={{ margin: 0, fontSize: 13, fontWeight: '600' }}>{icon} {label}</p>
                      <p style={{ margin: '4px 0 0', fontSize: 14, fontWeight: 'bold', color }}>{texto}</p>
                      {fecha && <p style={{ margin: '2px 0 0', fontSize: 11, color: '#aaa' }}>Vence: {new Date(fecha).toLocaleDateString('es-CO')}</p>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Chat directo con el usuario */}
          <ChatDirectoAdmin uid={u.uid} nombre={u.nombre || 'Usuario'} />

          {esConductor && (
            <>
              {/* Mi Taxi - Servicios y foto del vehículo */}
              <MiTaxiAdmin uid={u.uid} perfil={u} onUpdate={() => {
                api.get('/users/todos').then(res => {
                  setUsuarios(res.data);
                  var actualizado = res.data.find(x => x.uid === u.uid);
                  if (actualizado) setSeleccionado(actualizado);
                }).catch(() => {});
              }} />

              <h3 style={styles.subtitulo}>📄 Documentos adjuntos</h3>
              <div style={styles.docsGrid}>
                {[
                  { key: 'cedulaFrente', label: 'Cédula (frente)' },
                  { key: 'cedulaReverso', label: 'Cédula (reverso)' },
                  { key: 'licencia', label: 'Licencia de conducción' },
                  { key: 'tarjetaPropiedad', label: 'Tarjeta de propiedad' },
                  { key: 'tarjetaOperacion', label: 'Tarjeta de operación' },
                ].map(({ key, label }) => (
                  <div key={key} style={styles.docItem}>
                    <p style={styles.docLabel}>{label}</p>
                    {u.documentos && u.documentos[key] ? (
                      <img src={resolverUrl(u.documentos[key])} alt={label} style={styles.docImg}
                        onClick={() => window.open(resolverUrl(u.documentos[key]), '_blank')} />
                    ) : (
                      <div style={styles.docVacio}>⚠️ Sin imagen</div>
                    )}
                  </div>
                ))}
              </div>

              {/* Acciones de verificación */}
              {u.estadoVerificacion === 'pendiente' && (
                <div style={styles.accionesVerif}>
                  <button style={styles.btnAprobar} onClick={() => verificar(u.uid, 'aprobado')}>
                    ✅ Aprobar conductor
                  </button>
                  <button style={styles.btnRechazar} onClick={() => verificar(u.uid, 'rechazado')}>
                    ❌ Rechazar
                  </button>
                </div>
              )}
              {u.estadoVerificacion === 'rechazado' && (
                <div style={styles.accionesVerif}>
                  <button style={styles.btnAprobar} onClick={() => verificar(u.uid, 'aprobado')}>
                    ✅ Cambiar a Aprobado
                  </button>
                </div>
              )}
              {u.estadoVerificacion === 'aprobado' && (
                <div style={styles.accionesVerif}>
                  <button style={styles.btnRechazar} onClick={() => verificar(u.uid, 'rechazado')}>
                    ❌ Revocar aprobación
                  </button>
                </div>
              )}
            </>
          )}

          {/* Estado de bloqueo */}
          {u.bloqueado && (
            <div style={{ background: '#FFEBEE', borderRadius: 12, padding: 16, marginTop: 20, borderLeft: '5px solid #B71C1C' }}>
              <p style={{ fontWeight: 'bold', color: '#B71C1C', margin: 0 }}>🚫 USUARIO BLOQUEADO</p>
              <p style={{ color: '#666', margin: '4px 0 0', fontSize: 14 }}>Motivo: {u.motivoBloqueo || '—'}</p>
              {u.bloqueadoEn && <p style={{ color: '#999', margin: '2px 0 0', fontSize: 12 }}>Desde: {new Date(u.bloqueadoEn).toLocaleString('es-CO')}</p>}
            </div>
          )}

          {/* Botón bloquear/desbloquear */}
          <div style={{ marginTop: 20, paddingTop: 20, borderTop: '2px solid #f0f0f0', display: 'flex', gap: 12 }}>
            <button
              onClick={() => bloquearUsuario(u.uid, u.nombre, u.bloqueado)}
              style={{
                background: u.bloqueado ? '#2E7D32' : '#B71C1C',
                color: '#fff', border: 'none', borderRadius: 8,
                padding: '12px 24px', cursor: 'pointer', fontWeight: 'bold', fontSize: 14,
              }}
            >
              {u.bloqueado ? '✅ Desbloquear usuario' : '🚫 Bloquear usuario'}
            </button>
            <button
              onClick={() => eliminarUsuario(u.uid, u.nombre, u.rol)}
              style={{
                background: '#fff', color: '#B71C1C', border: '2px solid #B71C1C',
                borderRadius: 8, padding: '12px 24px', cursor: 'pointer',
                fontWeight: 'bold', fontSize: 14,
              }}
            >
              🗑️ Eliminar usuario
            </button>
          </div>
        </div>
      </div>
    );
    } catch (error) {
      return (
        <div>
          <button onClick={() => setSeleccionado(null)} style={styles.btnVolver}>← Volver a la lista</button>
          <div style={{ padding: 40, textAlign: 'center' }}>
            <p style={{ fontSize: 18, color: '#E53935' }}>⚠️ Error al cargar el perfil</p>
            <p style={{ color: '#666' }}>Este conductor tiene datos incompletos o corruptos.</p>
            <p style={{ color: '#999', fontSize: 12 }}>{error?.message || 'Error desconocido'}</p>
          </div>
        </div>
      );
    }
  }

  // ── EXPORTAR CSV ──
  const exportarUsuariosCSV = () => {
    const headers = ['Nombre', 'Cédula', 'Celular', 'Rol', 'Placa', 'Dirección', 'Verificación', 'Disponible', 'Registro', 'Versión app'];
    const filas = filtrados.map(u => [
      u.nombre || '', u.cedula || '', u.telefono || '', u.rol || '',
      u.placa || '', u.direccion || '', u.estadoVerificacion || '',
      u.rol === 'conductor' ? (u.disponible ? 'Sí' : 'No') : '',
      new Date(u.creadoEn).toLocaleDateString('es-CO'),
      estadoApp(u) === 'sin_reportar' ? 'Sin confirmar (versión nueva no detectada)' : (u.appVersion || '') + (estadoApp(u) === 'actualizada' ? '' : ' (desactualizada)'),
    ]);
    const csv = [headers.join(','), ...filas.map(f => f.join(','))].join('\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `usuarios_untaxtame_${new Date().toISOString().split('T')[0]}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // ── LISTA DE USUARIOS ──
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
        <h2 className="titulo" style={{ marginBottom: 0 }}>
          Usuarios Registrados
          {pendientesVerificacion > 0 && (
            <span style={styles.alertaBadge}>{pendientesVerificacion} pendientes</span>
          )}
        </h2>
        <button onClick={exportarUsuariosCSV} style={styles.btnExportar}>📥 Exportar CSV</button>
      </div>

      <div className="stats">
        <div className="stat-card"><div className="num">{usuarios.length}</div><div className="label">Total</div></div>
        <div className="stat-card"><div className="num">{usuarios.filter(u => u.rol === 'cliente').length}</div><div className="label">Clientes</div></div>
        <div className="stat-card"><div className="num">{usuarios.filter(u => u.rol === 'conductor').length}</div><div className="label">Conductores</div></div>
        <div className="stat-card"><div className="num">{pendientesVerificacion}</div><div className="label">Por verificar</div></div>
        <div className="stat-card"><div className="num" style={{ color: '#2E7D32' }}>{conductoresActualizados}</div><div className="label">Taxistas con v{VERSION_ACTUAL.nombre}</div></div>
        <div className="stat-card"><div className="num" style={{ color: '#E53935' }}>{conductoresTodos.length - conductoresActualizados}</div><div className="label">Taxistas sin confirmar</div></div>
        <div className="stat-card"><div className="num" style={{ color: '#1565C0' }}>{clientesActualizados}</div><div className="label">Clientes con v{VERSION_ACTUAL.nombre}</div></div>
      </div>

      <div style={{ marginBottom: 16, display: 'flex', gap: 8 }}>
        {['todos', 'cliente', 'conductor', 'sin_actualizar', 'clientes_nueva'].map(f => (
          <button key={f} onClick={() => setFiltro(f)} style={{
            padding: '8px 18px', borderRadius: 8, border: '2px solid #FFC107',
            background: filtro === f ? '#FFC107' : '#fff', fontWeight: 'bold', cursor: 'pointer'
          }}>
            {f === 'sin_actualizar' ? '⏳ Taxistas sin confirmar' : f === 'clientes_nueva' ? '✅ Clientes con v' + VERSION_ACTUAL.nombre : f.charAt(0).toUpperCase() + f.slice(1) + 's'}
          </button>
        ))}
      </div>

      <div style={{ marginBottom: 16, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontSize: 13, color: '#666', fontWeight: 'bold' }}>Pedir que actualicen la app:</span>
        <button onClick={() => avisarActualizacion('conductor')} style={{ background: '#1565C0', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', fontWeight: 'bold', cursor: 'pointer' }}>
          📣 Avisar a taxistas pendientes
        </button>
        <button onClick={cambiarActObligatoria} disabled={actObligatoria === null} style={{ background: actObligatoria ? '#B71C1C' : '#757575', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', fontWeight: 'bold', cursor: 'pointer', marginLeft: 'auto' }} title='Si está activada, los clientes sin la versión nueva no pueden pedir taxi por la app'>
          {actObligatoria === null ? '...' : actObligatoria ? '🔒 Actualización obligatoria: ACTIVADA' : '�� Actualización obligatoria: apagada'}
        </button>
        <button onClick={() => avisarActualizacion('cliente')} style={{ background: '#2E7D32', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', fontWeight: 'bold', cursor: 'pointer' }}>
          📣 Avisar a clientes pendientes
        </button>
      </div>

      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Foto</th>
            <th>Nombre</th>
            <th>Cédula</th>
            <th>Celular</th>
            <th>Rol</th>
            <th>Placa</th>
            <th>App</th>
            <th>Verificación</th>
            <th>Servicios</th>
            <th>Acciones</th>
          </tr>
        </thead>
        <tbody>
          {filtrados.length === 0 && (
            <tr><td colSpan="11" style={{ textAlign: 'center', color: '#999' }}>Sin usuarios</td></tr>
          )}
          {filtrados.map((u, index) => (
            <tr key={u.uid}>
              <td style={{ fontWeight: 'bold', color: '#666', textAlign: 'center' }}>{index + 1}</td>
              <td>
                {u.fotoPerfil ? (
                  <img src={resolverUrl(u.fotoPerfil)} alt="" style={{ width: 36, height: 36, borderRadius: 18, objectFit: 'cover' }} />
                ) : (
                  <div style={{
                    width: 36, height: 36, borderRadius: 18,
                    background: u.rol === 'conductor' ? '#FFC107' : '#1565C0',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    color: '#fff', fontWeight: 'bold', fontSize: 14,
                  }}>
                    {u.nombre?.charAt(0)?.toUpperCase() || '?'}
                  </div>
                )}
              </td>
              <td>{u.nombre}</td>
              <td>{u.cedula || '—'}</td>
              <td>{u.telefono}</td>
              <td><span className={`badge ${u.rol}`}>{u.rol}</span></td>
              <td>{u.placa || '—'}</td>
              <td>
                {estadoApp(u) === 'actualizada' && (
                  <span style={{ background: '#E8F5E9', color: '#2E7D32', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 'bold' }}>✅ v{u.appVersion}</span>
                )}
                {estadoApp(u) === 'anterior' && (
                  <span style={{ background: '#FFF3E0', color: '#E65100', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 'bold' }}>⚠️ v{u.appVersion}</span>
                )}
                {estadoApp(u) === 'sin_reportar' && (
                  <span style={{ background: '#FFEBEE', color: '#C62828', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 'bold' }} title='Aún no se ha detectado la versión nueva (no ha actualizado o no ha abierto la app desde entonces)'>⏳ sin confirmar</span>
                )}
              </td>
              <td>
                {u.rol === 'conductor'
                  ? <span style={{
                      background: VERIFICACION_COLOR[u.estadoVerificacion] || '#999',
                      color: u.estadoVerificacion === 'pendiente' ? '#000' : '#fff',
                      padding: '3px 10px', borderRadius: 10, fontSize: 12, fontWeight: 'bold'
                    }}>{u.estadoVerificacion?.toUpperCase() || 'PENDIENTE'}</span>
                  : '—'
                }
              </td>
              <td>
                {u.rol === 'conductor' && Array.isArray(u.serviciosOfrecidos) && u.serviciosOfrecidos.length > 0
                  ? <span style={{ fontSize: 11, color: '#16A34A' }}>{u.serviciosOfrecidos.length} activos</span>
                  : u.rol === 'conductor' ? <span style={{ fontSize: 11, color: '#999' }}>Sin config</span> : '—'
                }
              </td>
              <td>
                <button onClick={() => setSeleccionado(u)} style={styles.btnVer}>
                  Ver perfil
                </button>
                {u.bloqueado && <span style={{ marginLeft: 6, color: '#B71C1C', fontWeight: 'bold', fontSize: 11 }}>🚫</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Componente para editar campos inline
function EditableField({ uid, campo, valorActual, onUpdate, transform }) {
  const [editando, setEditando] = React.useState(false);
  const [valor, setValor] = React.useState(valorActual);
  const [guardando, setGuardando] = React.useState(false);

  // Mantener el valor sincronizado cuando cambia el valor original
  React.useEffect(() => { setValor(valorActual); }, [valorActual]);

  const guardar = async () => {
    let limpio = (valor || '').trim();
    if (transform === 'upper') limpio = limpio.toUpperCase();

    if (!limpio || limpio === (valorActual || '').trim()) {
      setEditando(false);
      return;
    }
    setGuardando(true);
    try {
      // Vía principal: endpoint de admin (valida permisos y normaliza datos).
      // La app lee el perfil del backend/Firestore, por lo que el cambio
      // se refleja al refrescar el perfil del conductor.
      await api.put(`/users/${uid}/datos`, { [campo]: limpio });
      setEditando(false);
      if (onUpdate) onUpdate();
    } catch (err) {
      // Respaldo: escribir directo a Firestore (fuente de verdad que lee la app).
      try {
        await updateDoc(doc(firestore, 'usuarios', uid), {
          [campo]: limpio,
          actualizadoEn: new Date().toISOString(),
        });
        setEditando(false);
        if (onUpdate) onUpdate();
      } catch (err2) {
        alert('Error al guardar: ' + (err2.message || err.message || 'Error desconocido'));
      }
    } finally {
      setGuardando(false);
    }
  };

  if (editando) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <input
          type="text"
          value={valor}
          onChange={e => setValor(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') guardar(); if (e.key === 'Escape') setEditando(false); }}
          autoFocus
          disabled={guardando}
          style={{ padding: '6px 10px', borderRadius: 6, border: '2px solid #FFC107', fontSize: 15, fontWeight: '600', width: '100%' }}
        />
        <button onClick={guardar} disabled={guardando} style={{ background: '#2E7D32', color: '#fff', border: 'none', borderRadius: 6, padding: '6px 12px', cursor: 'pointer', fontWeight: 'bold', fontSize: 12 }}>✓</button>
        <button onClick={() => { setEditando(false); setValor(valorActual); }} style={{ background: '#E53935', color: '#fff', border: 'none', borderRadius: 6, padding: '6px 12px', cursor: 'pointer', fontWeight: 'bold', fontSize: 12 }}>✕</button>
      </div>
    );
  }

  return (
    <span style={{ ...styles.perfilValor, display: 'flex', alignItems: 'center', gap: 8 }}>
      {valorActual}
      <button onClick={() => setEditando(true)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 16, padding: 0 }} title="Editar">✏️</button>
    </span>
  );
}

// Componente de chat directo admin → usuario
function ChatDirectoAdmin({ uid, nombre }) {
  const [mensajes, setMensajes] = React.useState([]);
  const [texto, setTexto] = React.useState('');
  const [enviando, setEnviando] = React.useState(false);
  const [mostrar, setMostrar] = React.useState(false);

  const cargar = async () => {
    try {
      const res = await api.get(`/chat/directo/${uid}/mensajes`);
      setMensajes(res.data);
    } catch {}
  };

  React.useEffect(() => {
    if (mostrar) {
      cargar();
      const intervalo = setInterval(cargar, 3000);
      return () => clearInterval(intervalo);
    }
  }, [mostrar, uid]);

  const enviar = async () => {
    if (!texto.trim() || enviando) return;
    setEnviando(true);
    try {
      await api.post(`/chat/directo/${uid}/mensaje`, { texto: texto.trim() });
      setTexto('');
      cargar();
    } catch (err) {
      alert('Error: ' + (err.response?.data?.error || err.message));
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div style={{ marginTop: 20, marginBottom: 20 }}>
      <button onClick={() => setMostrar(!mostrar)} style={{
        background: '#1565C0', color: '#fff', border: 'none', borderRadius: 10,
        padding: '10px 20px', cursor: 'pointer', fontWeight: 'bold', fontSize: 14,
      }}>
        💬 {mostrar ? 'Ocultar chat' : `Mensaje directo a ${nombre}`}
      </button>

      {mostrar && (
        <div style={{ marginTop: 12, background: '#f9f9f9', borderRadius: 14, padding: 16, border: '1px solid #eee' }}>
          <div style={{ maxHeight: 300, overflowY: 'auto', marginBottom: 12 }}>
            {mensajes.length === 0 ? (
              <p style={{ color: '#999', textAlign: 'center' }}>Sin mensajes</p>
            ) : (
              mensajes.map((msg, i) => (
                <div key={msg.id || i} style={{
                  padding: '8px 12px', borderRadius: 10, marginBottom: 6, maxWidth: '80%',
                  background: msg.rol === 'admin' ? '#FFF3E0' : '#E3F2FD',
                  marginLeft: msg.rol === 'admin' ? 'auto' : 0,
                  borderLeft: `3px solid ${msg.rol === 'admin' ? '#F97316' : '#1565C0'}`,
                }}>
                  <span style={{ fontSize: 11, color: '#888', fontWeight: '600' }}>
                    {msg.rol === 'admin' ? '🛡️ Admin' : `👤 ${msg.nombre || nombre}`}
                  </span>
                  <p style={{ margin: '4px 0 2px', fontSize: 14, color: '#333' }}>{msg.texto}</p>
                  <span style={{ fontSize: 10, color: '#bbb' }}>
                    {msg.creadoEn ? new Date(msg.creadoEn).toLocaleString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true }) : ''}
                  </span>
                </div>
              ))
            )}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              value={texto}
              onChange={e => setTexto(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') enviar(); }}
              placeholder="Escribir mensaje..."
              style={{ flex: 1, padding: '10px 14px', borderRadius: 10, border: '1px solid #ddd', fontSize: 14 }}
              disabled={enviando}
            />
            <button onClick={enviar} disabled={!texto.trim() || enviando} style={{
              background: texto.trim() ? '#F97316' : '#ddd', color: '#fff', border: 'none',
              borderRadius: 10, padding: '10px 18px', cursor: texto.trim() ? 'pointer' : 'default',
              fontWeight: 'bold',
            }}>
              Enviar
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Componente Mi Taxi para admin
function MiTaxiAdmin({ uid, perfil, onUpdate }) {
  const [servicios, setServicios] = React.useState(Array.isArray(perfil?.serviciosOfrecidos) ? perfil.serviciosOfrecidos : []);
  const [guardando, setGuardando] = React.useState(false);

  // Sincronizar cuando el perfil se recarga
  React.useEffect(() => {
    if (Array.isArray(perfil?.serviciosOfrecidos)) {
      setServicios(perfil.serviciosOfrecidos);
    }
  }, [perfil?.serviciosOfrecidos]);

  const OPCIONES = [
    { key: 'maletas', label: '🧳 Maletas extras' },
    { key: 'discapacitado', label: '♿ Pasajero discapacitado' },
    { key: 'bicicleta', label: '🚲 Soporte bicicleta' },
    { key: 'aireAcondicionado', label: '❄️ Aire acondicionado' },
    { key: 'mascotas', label: '🐾 Mascotas permitidas' },
  ];

  const toggle = (key) => {
    const nuevos = servicios.includes(key)
      ? servicios.filter(s => s !== key)
      : [...servicios, key];
    setServicios(nuevos);
  };

  const guardar = async () => {
    setGuardando(true);
    try {
      var datos = Array.isArray(servicios) ? servicios : [];
      await updateDoc(doc(firestore, 'usuarios', uid), { serviciosOfrecidos: datos });
      alert('Servicios guardados correctamente');
      if (onUpdate) onUpdate();
    } catch (err) {
      alert('Error: ' + (err.message || 'No se pudo guardar'));
    } finally {
      setGuardando(false);
    }
  };

  if (!uid) return null;

  return (
    <div style={{ marginTop: 20, marginBottom: 20 }}>
      <h3 style={{ fontSize: 16, marginBottom: 12 }}>🚕 Mi Taxi — Servicios que ofrece</h3>
      <p style={{ fontSize: 13, color: '#666', marginBottom: 16 }}>
        Configura los servicios que este conductor ofrece. Los clientes verán esta información al recibir ofertas.
      </p>

      {/* Foto del vehículo */}
      <FotoVehiculoAdmin uid={uid} fotoActual={perfil?.fotoVehiculo} onUpdate={onUpdate} />

      {/* Servicios */}
      <div style={{ display: 'grid', gap: 8 }}>
        {OPCIONES.map(({ key, label }) => (
          <div
            key={key}
            onClick={() => toggle(key)}
            style={{
              display: 'flex', alignItems: 'center', padding: '12px 16px',
              borderRadius: 10, cursor: 'pointer',
              backgroundColor: servicios.includes(key) ? '#F0FDF4' : '#F8FAFC',
              border: `2px solid ${servicios.includes(key) ? '#16A34A' : '#E2E8F0'}`,
              transition: 'all 0.2s',
            }}
          >
            <span style={{ flex: 1, fontSize: 15 }}>{label}</span>
            <div style={{
              width: 26, height: 26, borderRadius: 7,
              backgroundColor: servicios.includes(key) ? '#16A34A' : '#fff',
              border: `2px solid ${servicios.includes(key) ? '#16A34A' : '#CBD5E1'}`,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              {servicios.includes(key) && <span style={{ color: '#fff', fontWeight: 'bold', fontSize: 14 }}>✓</span>}
            </div>
          </div>
        ))}
      </div>

      <button
        onClick={guardar}
        disabled={guardando}
        style={{
          marginTop: 16, padding: '12px 24px', backgroundColor: '#FFC107',
          border: 'none', borderRadius: 10, fontWeight: 'bold', fontSize: 15,
          cursor: 'pointer', width: '100%',
        }}
      >
        {guardando ? 'Guardando...' : '💾 Guardar servicios'}
      </button>
    </div>
  );
}

// Componente para subir/cambiar foto de perfil desde el admin
function FotoPerfilAdmin({ uid, fotoActual, nombre, onUpdate }) {
  const [subiendo, setSubiendo] = React.useState(false);
  const fileRef = React.useRef(null);

  const subirFoto = async (e) => {
    const archivo = e.target.files[0];
    if (!archivo) return;

    if (!archivo.type.startsWith('image/')) {
      alert('Solo se permiten imágenes');
      return;
    }

    if (archivo.size > 5 * 1024 * 1024) {
      alert('La imagen no puede superar 5 MB');
      return;
    }

    setSubiendo(true);
    try {
      const formData = new FormData();
      formData.append('foto', archivo);
      formData.append('uid', uid);
      formData.append('tipo', 'perfil');

      const res = await api.post('/upload/foto-perfil-admin', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      if (res.data.url) {
        await updateDoc(doc(firestore, 'usuarios', uid), { fotoPerfil: res.data.url });
        alert('✅ Foto de perfil actualizada');
        if (onUpdate) onUpdate();
      }
    } catch (err) {
      alert('Error al subir: ' + (err.response?.data?.error || err.message));
    } finally {
      setSubiendo(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div style={{ position: 'relative', cursor: 'pointer' }} onClick={() => fileRef.current?.click()}>
      {fotoActual && fotoActual.startsWith && fotoActual.startsWith('http') ? (
        <img src={resolverUrl(fotoActual)} alt="Foto de perfil" style={styles.fotoPerfil} />
      ) : (
        <div style={styles.fotoPlaceholder}>
          <span style={styles.fotoLetra}>{(nombre || '?').charAt(0).toUpperCase()}</span>
        </div>
      )}
      <div style={{
        position: 'absolute', bottom: 0, right: 0,
        background: '#FFC107', borderRadius: '50%', width: 28, height: 28,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: '2px solid #fff', fontSize: 14,
      }}>
        {subiendo ? '⏳' : '📷'}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={subirFoto}
      />
    </div>
  );
}

// Componente para subir/cambiar foto del vehículo desde el admin
function FotoVehiculoAdmin({ uid, fotoActual, onUpdate }) {
  const [subiendo, setSubiendo] = React.useState(false);
  const fileRef = React.useRef(null);

  const subirFoto = async (e) => {
    const archivo = e.target.files[0];
    if (!archivo) return;

    if (!archivo.type.startsWith('image/')) {
      alert('Solo se permiten imágenes');
      return;
    }

    if (archivo.size > 5 * 1024 * 1024) {
      alert('La imagen no puede superar 5 MB');
      return;
    }

    setSubiendo(true);
    try {
      const formData = new FormData();
      formData.append('foto', archivo);
      formData.append('uid', uid);
      formData.append('tipo', 'vehiculo');

      const res = await api.post('/upload/foto-vehiculo', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      if (res.data.url) {
        await updateDoc(doc(firestore, 'usuarios', uid), { fotoVehiculo: res.data.url });
        alert('✅ Foto del vehículo actualizada');
        if (onUpdate) onUpdate();
      }
    } catch (err) {
      alert('Error al subir: ' + (err.response?.data?.error || err.message));
    } finally {
      setSubiendo(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const eliminarFoto = async () => {
    if (!window.confirm('¿Eliminar la foto del vehículo?')) return;
    try {
      await updateDoc(doc(firestore, 'usuarios', uid), { fotoVehiculo: '' });
      alert('Foto eliminada');
      if (onUpdate) onUpdate();
    } catch (err) {
      alert('Error: ' + err.message);
    }
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: 13, fontWeight: '600', marginBottom: 8 }}>Foto del vehículo:</p>
      {fotoActual ? (
        <div>
          <img
            src={resolverUrl(fotoActual)}
            alt="Vehículo"
            style={{ width: '100%', maxWidth: 400, height: 180, objectFit: 'cover', borderRadius: 12, border: '2px solid #FFC107', marginBottom: 8 }}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              onClick={() => fileRef.current?.click()}
              disabled={subiendo}
              style={{ background: '#1565C0', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 'bold', fontSize: 12 }}
            >
              {subiendo ? 'Subiendo...' : '📷 Cambiar foto'}
            </button>
            <button
              onClick={eliminarFoto}
              style={{ background: '#fff', color: '#E53935', border: '2px solid #E53935', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 'bold', fontSize: 12 }}
            >
              🗑️ Eliminar
            </button>
          </div>
        </div>
      ) : (
        <div style={{ width: '100%', maxWidth: 400, height: 180, background: '#f5f5f5', borderRadius: 12, border: '2px dashed #ccc', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          <span style={{ fontSize: 36 }}>📷</span>
          <p style={{ margin: 0, color: '#999', fontSize: 13 }}>Sin foto del vehículo</p>
          <button
            onClick={() => fileRef.current?.click()}
            disabled={subiendo}
            style={{ background: '#FFC107', color: '#000', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontWeight: 'bold', fontSize: 13, marginTop: 4 }}
          >
            {subiendo ? 'Subiendo...' : '📷 Subir foto del taxi'}
          </button>
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={subirFoto}
      />
    </div>
  );
}

const styles = {
  alertaBadge: {
    marginLeft: 12, background: '#FFC107', color: '#000',
    padding: '4px 12px', borderRadius: 12, fontSize: 13, fontWeight: 'bold'
  },
  btnExportar: {
    background: '#2E7D32', color: '#fff', border: 'none',
    borderRadius: 8, padding: '10px 20px', cursor: 'pointer', fontWeight: 'bold', fontSize: 14,
  },
  btnVolver: {
    background: 'none', border: 'none', color: '#E53935',
    cursor: 'pointer', fontSize: 15, marginBottom: 16, fontWeight: 'bold'
  },
  btnVer: {
    background: '#1565C0', color: '#fff', border: 'none',
    borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: 13, fontWeight: 'bold'
  },
  perfilCard: {
    background: '#fff', borderRadius: 16, padding: 28,
    boxShadow: '0 2px 12px rgba(0,0,0,0.08)'
  },
  fotoSection: {
    display: 'flex', alignItems: 'center', gap: 20, marginBottom: 24,
    paddingBottom: 20, borderBottom: '2px solid #f0f0f0',
  },
  fotoPerfil: {
    width: 80, height: 80, borderRadius: 40, objectFit: 'cover',
    border: '3px solid #FFC107',
  },
  fotoPlaceholder: {
    width: 80, height: 80, borderRadius: 40, background: '#FFC107',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
  },
  fotoLetra: { fontSize: 32, fontWeight: 'bold', color: '#000' },
  subtitulo: { marginTop: 24, marginBottom: 16, fontSize: 16, color: '#333' },
  perfilGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 16 },
  perfilItem: { display: 'flex', flexDirection: 'column', gap: 4 },
  perfilLabel: { fontSize: 11, color: '#999', textTransform: 'uppercase', letterSpacing: 0.5 },
  perfilValor: { fontSize: 15, fontWeight: '600', color: '#222' },
  docsGrid: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 },
  docItem: { background: '#f9f9f9', borderRadius: 10, padding: 12 },
  docLabel: { fontSize: 13, fontWeight: '600', marginBottom: 8, color: '#444' },
  docImg: {
    width: '100%', height: 160, objectFit: 'contain', borderRadius: 8,
    background: '#fff', cursor: 'pointer', border: '1px solid #eee',
  },
  docVacio: {
    height: 120, background: '#eee', borderRadius: 8,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    color: '#999', fontSize: 13
  },
  accionesVerif: { display: 'flex', gap: 12, marginTop: 24 },
  btnAprobar: {
    background: '#2E7D32', color: '#fff', border: 'none',
    borderRadius: 8, padding: '12px 28px', cursor: 'pointer', fontWeight: 'bold', fontSize: 15
  },
  btnRechazar: {
    background: '#E53935', color: '#fff', border: 'none',
    borderRadius: 8, padding: '12px 28px', cursor: 'pointer', fontWeight: 'bold', fontSize: 15
  },
};
