/* ============================================================================
   ARCHIVO: app.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA DE APLICACIÓN E INTERFAZ DE USUARIO

   PROPÓSITO DEL ARCHIVO:
   Conecta la interfaz minimalista con CapaFisica y CapaEnlace:
   1. Selector de rol superior: Modo Emisor, Modo Receptor y Modo Ambos.
   2. `reiniciarEstadoEmisor()`: limpieza total de temporizadores, banderas y
      controles al pulsar Detener, al finalizar y al inicio de cada Enviar.
   3. `iniciarCamara()`: enciende la webcam de forma garantizada (tanto para el
      Receptor como para la mini-vista previa ACK del Emisor) y muestra errores
      claros en rojo en la etiqueta de estado si falla o se deniega el permiso.
   4. Monitor en vivo "Brillo vs. Umbral ACK" y logs detallados de estado.
   ============================================================================ */

(function () {
  "use strict";

  const CapaFisica = window.CapaFisica;
  const CapaEnlace = window.CapaEnlace;

  // ==========================================================================
  // 1. REFERENCIAS A LOS ELEMENTOS DEL DOM
  // ==========================================================================
  const flashAck = document.getElementById("flash-ack");
  const botonesRol = document.querySelectorAll("#selector-rol button");

  // Emisor y su mini-monitor de brillo ACK
  const matrizEmisor = document.getElementById("matriz-emisor");
  const estadoEmisor = document.getElementById("estado-emisor");
  const monitorAck = document.getElementById("monitor-ack");
  const videoEmisorAck = document.getElementById("video-emisor-ack");
  const textoBrilloAck = document.getElementById("texto-brillo-ack");
  const barraBrilloAck = document.getElementById("barra-brillo-ack");
  const deslizadorSensibilidadAck = document.getElementById("deslizador-sensibilidad-ack");
  const valorSensibilidadAck = document.getElementById("valor-sensibilidad-ack");
  const formularioEmisor = document.getElementById("controles-emisor");
  const entradaMensaje = document.getElementById("entrada-mensaje");
  const botonEnviar = document.getElementById("boton-enviar");
  const deslizadorPulso = document.getElementById("deslizador-pulso");
  const valorPulso = document.getElementById("valor-pulso");
  const deslizadorTamanoMatriz = document.getElementById("deslizador-tamano-matriz");
  const valorTamanoMatriz = document.getElementById("valor-tamano-matriz");
  const checkboxSimplex = document.getElementById("modo-simplex");
  const etiquetaModoSimplex = document.querySelector('label[for="modo-simplex"]');

  // Receptor
  const botonCambiarCamara = document.getElementById("boton-cambiar-camara");
  const etiquetaBotonCamara = botonCambiarCamara ? botonCambiarCamara.querySelector(".etiqueta-boton") : null;
  const avisoCamaraTrasera = document.getElementById("aviso-camara-trasera");
  const botonEspejo = document.getElementById("boton-espejo");
  const botonProbarAck = document.getElementById("boton-probar-ack");
  const botonCsv = document.getElementById("boton-csv");
  const estadoReceptor = document.getElementById("estado-receptor");
  const visorCamara = document.getElementById("visor-camara");
  const videoWebcam = document.getElementById("video-webcam");
  const canvasGuia = document.getElementById("canvas-receptor");
  const deslizadorTamanoRejilla = document.getElementById("deslizador-tamano-rejilla");
  const valorTamanoRejilla = document.getElementById("valor-tamano-rejilla");
  const deslizadorPosX = document.getElementById("deslizador-pos-x");
  const valorPosX = document.getElementById("valor-pos-x");
  const deslizadorPosY = document.getElementById("deslizador-pos-y");
  const valorPosY = document.getElementById("valor-pos-y");
  const textoRecibido = document.getElementById("texto-recibido");
  const metricaVelocidad = document.getElementById("metrica-velocidad");
  const metricaErrores = document.getElementById("metrica-errores");
  const metricaReenvios = document.getElementById("metrica-reenvios");

  // Tabla persistente de historial de pruebas
  const contadorPruebas = document.getElementById("contador-pruebas");
  const cuerpoHistorial = document.getElementById("cuerpo-historial");
  const botonCsvHistorial = document.getElementById("boton-csv-historial");
  const botonLimpiarHistorial = document.getElementById("boton-limpiar-historial");

  const CLAVE_STORAGE_HISTORIAL = "lifi_historial_metricas_v1";

  const ctxGuia = canvasGuia.getContext("2d");

  // Canvas interno fuera del DOM para muestrear píxeles limpios sin interferir con la guía
  const canvasMuestreo = document.createElement("canvas");
  const ctxMuestreo = canvasMuestreo.getContext("2d", { willReadFrequently: true });

  // ==========================================================================
  // 2. ESTADO GLOBAL DE LA INTERFAZ Y CÁMARA
  // ==========================================================================
  const celdasMatriz = [];
  let flujoWebcam = null;
  let camaraActiva = false;
  let promesaInicioCamara = null;
  let ultimoNombreErrorCamara = "";
  let bucleVideoEnMarcha = false;
  let espejoActivo = false;
  let facingModeActual = "user";
  let camaraTraseraActiva = false;
  let tieneVariasCamaras = false;
  let cambiandoCamara = false;
  let temporizadorAckVisual = null;
  let temporizadorResaltadoAviso = null;
  let ultimaVelocidadBps = 0;

  const ajusteRejilla = {
    tamanoPorcentaje: 65,
    posicionX: 0,
    posicionY: 0
  };

  const calibracionFisica = {
    brilloBlanco: null,
    brilloNegro: null,
    umbral: null
  };

  /** Lista persistente de pruebas completadas (se guarda en localStorage). */
  let historialPruebas = [];

  // ==========================================================================
  // 3. INSTANCIACIÓN DE LOS GESTORES DE CAPA DE ENLACE
  // ==========================================================================
  const gestorEmisor = new CapaEnlace.GestorEmisorStopAndWait({
    onPintarMatriz: pintarMatrizEmisor,
    onCambiarEstado: actualizarEstadoEmisor,
    onActualizarBrilloAck: actualizarMonitorBrilloAck,
    onActualizarTelemetria: function () {
      if (gestorEmisor.velocidadUtilBps > 0) {
        ultimaVelocidadBps = gestorEmisor.velocidadUtilBps;
      }
      actualizarMetricasDom();
    },
    onPruebaCompletada: guardarPruebaEnHistorial,
    onFinalizar: function () {
      habilitarControlesEmisor();
    }
  });

  const gestorReceptor = new CapaEnlace.GestorReceptorStopAndWait({
    onActualizarMensaje: function (texto) {
      textoRecibido.textContent = texto;
    },
    onCambiarEstado: actualizarEstadoReceptor,
    onEnviarAck: mostrarDestelloAck,
    onActualizarTelemetria: function () {
      if (gestorReceptor.velocidadRecepcionBps > 0) {
        ultimaVelocidadBps = gestorReceptor.velocidadRecepcionBps;
      }
      actualizarMetricasDom();
    },
    onPruebaCompletada: guardarPruebaEnHistorial
  });

  // ==========================================================================
  // 4. REINICIO LIMPIO DEL EMISOR (SOLUCIÓN RAÍZ A BLOQUEOS ENTRE PRUEBAS)
  // ==========================================================================

  /** Rehabilita el botón Enviar y los controles del Emisor tras detener o terminar. */
  function habilitarControlesEmisor() {
    botonEnviar.textContent = "Enviar";
    botonEnviar.disabled = false;
    entradaMensaje.disabled = false;
    checkboxSimplex.disabled = camaraTraseraActiva;
  }

  /**
   * REINICIO COMPLETO DEL ESTADO DEL EMISOR:
   * - Limpia todos los setTimeout/setInterval activos en CapaEnlace.
   * - Restablece `transmitiendo = false` y `esperandoACK = false`.
   * - Devuelve la matriz 4x4 a REPOSO.
   * - Rehabilita el botón "Enviar" y los campos de entrada.
   * Se llama al pulsar "Detener", al acabar un mensaje y al empezar cada "Enviar".
   */
  function reiniciarEstadoEmisor(mantenerEstadoVisual) {
    gestorEmisor.reiniciarEstadoEmisor(Boolean(mantenerEstadoVisual));
    habilitarControlesEmisor();
  }

  // ==========================================================================
  // 5. SELECTOR DE ROL Y VISIBILIDAD DEL MINI-MONITOR ACK
  // ==========================================================================

  function seleccionarRol(nuevoRol) {
    document.body.dataset.rol = nuevoRol;

    for (let i = 0; i < botonesRol.length; i++) {
      const boton = botonesRol[i];
      boton.setAttribute("aria-pressed", String(boton.dataset.rol === nuevoRol));
    }

    // Si pasamos a Modo Emisor puro con la cámara trasera activa, liberamos la trasera
    // y volvemos a modo frontal para no dejar bloqueado ACK sin botón visible para revertir.
    if (nuevoRol === "emisor" && camaraTraseraActiva && !cambiandoCamara) {
      detenerFlujoCamaraActual();
      facingModeActual = "user";
      camaraTraseraActiva = false;
      sincronizarEstadoCamaraTrasera();
    }

    // Aseguramos reproducción en el <video> visible del nuevo rol
    sincronizarVisibilidadMonitorAck();
    if (nuevoRol !== "emisor" || !checkboxSimplex.checked) {
      iniciarCamara(false);
    }
  }

  /** Detecta si el usuario está en un dispositivo móvil o táctil (para ofrecer girar cámara). */
  function esDispositivoMovil() {
    const uaMovil = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(
      navigator.userAgent || ""
    );
    const punteroTactil =
      typeof window.matchMedia === "function" &&
      (window.matchMedia("(pointer: coarse)").matches ||
        window.matchMedia("(hover: none)").matches);
    const pantallaTactil = (navigator.maxTouchPoints || 0) > 0 && window.innerWidth <= 1024;
    return uaMovil || punteroTactil || pantallaTactil;
  }

  /** Muestra u oculta el botón de cambio de cámara según el dispositivo o cámaras disponibles. */
  function actualizarVisibilidadCambioCamara() {
    if (!botonCambiarCamara) {
      return;
    }
    const mostrar = esDispositivoMovil() || tieneVariasCamaras || camaraTraseraActiva;
    botonCambiarCamara.hidden = !mostrar;
  }

  /** Comprueba de forma segura si el dispositivo cuenta con más de una cámara de vídeo. */
  async function detectarMultiplesCamaras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      actualizarVisibilidadCambioCamara();
      return;
    }
    try {
      const dispositivos = await navigator.mediaDevices.enumerateDevices();
      const camaras = dispositivos.filter(function (d) {
        return d.kind === "videoinput";
      });
      tieneVariasCamaras = camaras.length > 1;
    } catch (_errorDispositivos) {
      // Mantenemos el estado actual si el navegador restringe enumerateDevices
    }
    actualizarVisibilidadCambioCamara();
  }

  /** Resalta brevemente el aviso de cámara trasera si el usuario intenta activar ACK. */
  function resaltarAvisoCamaraTrasera() {
    if (!avisoCamaraTrasera || avisoCamaraTrasera.hidden) {
      return;
    }
    if (temporizadorResaltadoAviso !== null) {
      clearTimeout(temporizadorResaltadoAviso);
    }
    avisoCamaraTrasera.classList.add("resaltado");
    temporizadorResaltadoAviso = setTimeout(function () {
      avisoCamaraTrasera.classList.remove("resaltado");
      temporizadorResaltadoAviso = null;
    }, 700);
  }

  /**
   * Sincroniza la UI y las reglas del protocolo cuando el Receptor usa la cámara trasera:
   * - Fuerza modo Simplex (sin ACK) porque la pantalla apunta al usuario y el otro
   *   dispositivo no puede ver el destello ACK.
   * - Bloquea el interruptor Simplex/ACK y el botón "Probar Flash ACK".
   * - Muestra el aviso explicativo bajo la cabecera del Receptor.
   */
  function sincronizarEstadoCamaraTrasera() {
    if (botonCambiarCamara) {
      botonCambiarCamara.setAttribute("aria-pressed", String(camaraTraseraActiva));
      botonCambiarCamara.disabled = cambiandoCamara;
      if (etiquetaBotonCamara) {
        etiquetaBotonCamara.textContent = cambiandoCamara
          ? "Cambiando cámara..."
          : camaraTraseraActiva
          ? "Usar cámara frontal"
          : "Usar cámara trasera";
      }
    }

    if (avisoCamaraTrasera) {
      avisoCamaraTrasera.hidden = !camaraTraseraActiva;
    }

    if (camaraTraseraActiva) {
      if (gestorEmisor.estaTransmitiendo() && !gestorEmisor.modoSimplex) {
        reiniciarEstadoEmisor(false);
      }

      checkboxSimplex.checked = true;
      checkboxSimplex.disabled = true;
      gestorEmisor.establecerModoSimplex(true);
      gestorReceptor.establecerModoSimplex(true);

      botonProbarAck.disabled = true;
      botonProbarAck.title =
        "No disponible con la cámara trasera porque el otro dispositivo no podrá ver el destello ACK";

      if (etiquetaModoSimplex) {
        etiquetaModoSimplex.dataset.bloqueadoAck = "true";
        etiquetaModoSimplex.title =
          "No se podrá activar el ACK con la cámara trasera porque el otro dispositivo no podrá verlo";
      }
    } else {
      checkboxSimplex.disabled = gestorEmisor.estaTransmitiendo();
      botonProbarAck.disabled = false;
      botonProbarAck.removeAttribute("title");

      if (etiquetaModoSimplex) {
        delete etiquetaModoSimplex.dataset.bloqueadoAck;
        etiquetaModoSimplex.removeAttribute("title");
      }
    }

    actualizarVisibilidadCambioCamara();
    sincronizarVisibilidadMonitorAck();
  }

  /** Muestra la mini-vista previa + barra de brillo ACK siempre que Con ACK esté activo. */
  function sincronizarVisibilidadMonitorAck() {
    const modoConAck = !checkboxSimplex.checked;
    monitorAck.hidden = !modoConAck;

    if (modoConAck && flujoWebcam !== null) {
      asegurarReproduccionVideo(videoEmisorAck);
    }
  }

  /** Actualiza la barra y lectura en vivo "Brillo detectado vs. Umbral ACK". */
  function actualizarMonitorBrilloAck(info) {
    if (monitorAck.hidden) {
      return;
    }
    textoBrilloAck.textContent = `Brillo: ${info.brilloActual} / Umbral: ${info.umbralAck}`;
    barraBrilloAck.value = Math.max(0, Math.min(255, info.brilloActual));
    barraBrilloAck.high = Math.max(1, Math.min(254, info.umbralAck));
  }

  // ==========================================================================
  // 6. MATRIZ ÓPTICA 4x4 DEL EMISOR Y ESTADOS DE DEPURACIÓN VISIBLES
  // ==========================================================================

  function inicializarMatriz() {
    matrizEmisor.innerHTML = "";
    celdasMatriz.length = 0;

    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      const celda = document.createElement("div");
      celda.className = "celda-bit-0";
      matrizEmisor.appendChild(celda);
      celdasMatriz.push(celda);
    }

    pintarMatrizEmisor(CapaEnlace.obtenerMatrizReposo());
  }

  function pintarMatrizEmisor(bits16) {
    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      celdasMatriz[i].className = bits16[i] === 1 ? "celda-bit-1" : "celda-bit-0";
    }
  }

  function actualizarTamanoMatriz() {
    const porcentaje = Number(deslizadorTamanoMatriz.value);
    const escala = porcentaje / 100;
    document.documentElement.style.setProperty("--escala-matriz", String(escala));

    if (porcentaje === 0) {
      valorTamanoMatriz.textContent = "150px";
    } else if (porcentaje === 100) {
      valorTamanoMatriz.textContent = "85vh";
    } else {
      valorTamanoMatriz.textContent = `${Math.round(20 + escala * 65)}vh`;
    }
  }

  /**
   * Muestra en la etiqueta superior del Emisor exactamente qué ocurre en cada paso
   * (ej. "Iniciando cámara...", "Enviando Preámbulo...", "Trama 1/4: Esperando ACK...",
   * o en rojo si ocurre algún error de permisos o de cámara).
   */
  function actualizarEstadoEmisor(codigoEstado, textoVisible) {
    estadoEmisor.textContent = textoVisible;

    if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.ERROR) {
      estadoEmisor.dataset.estado = "error";
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.ESPERANDO_ACK) {
      estadoEmisor.dataset.estado = "ack";
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.RETRANSMITIENDO) {
      estadoEmisor.dataset.estado = "retransmitiendo";
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.COMPLETADO) {
      estadoEmisor.dataset.estado = "completado";
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.REPOSO) {
      estadoEmisor.dataset.estado = "reposo";
    } else {
      estadoEmisor.dataset.estado = "enviando";
    }
  }

  /** Actualiza la línea de diagnóstico visible en el panel Receptor. */
  function actualizarEstadoReceptor(tipoEstado, textoVisible) {
    estadoReceptor.textContent = textoVisible;
    estadoReceptor.dataset.estado = tipoEstado || "reposo";
  }

  /** Muestra el contenedor explícito `#flash-ack` (#FFFFFF / #000000) durante 450 ms. */
  function mostrarDestelloAck(duracionMs) {
    if (camaraTraseraActiva) {
      return;
    }
    if (temporizadorAckVisual !== null) {
      clearTimeout(temporizadorAckVisual);
    }
    flashAck.hidden = false;
    temporizadorAckVisual = setTimeout(function () {
      flashAck.hidden = true;
      temporizadorAckVisual = null;
    }, duracionMs || CapaEnlace.DURACION_ACK_MS);
  }

  // ==========================================================================
  // 7. ENCENDIDO GARANTIZADO DE WEBCAM (`iniciarCamara`) Y LECTURA ÓPTICA
  // ==========================================================================

  function dibujarAvisoCamara(mensaje) {
    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);
    ctxGuia.fillStyle = "rgba(255, 255, 255, 0.58)";
    ctxGuia.font = "500 15px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctxGuia.textAlign = "center";
    ctxGuia.textBaseline = "middle";
    ctxGuia.fillText(mensaje, canvasGuia.width / 2, canvasGuia.height / 2);
  }

  /** Asigna el flujo de webcam a un elemento <video> y garantiza su reproducción. */
  async function asegurarReproduccionVideo(elementoVideo) {
    if (!elementoVideo || flujoWebcam === null) {
      return;
    }
    if (elementoVideo.srcObject !== flujoWebcam) {
      elementoVideo.srcObject = flujoWebcam;
    }
    try {
      await elementoVideo.play();
    } catch (_errorAutoplay) {
      // Si el <video> está oculto por rol, se reproducirá al hacerse visible
    }
  }

  /**
   * Devuelve el elemento <video> actualmente visible y con fotogramas listos.
   * Decisión clave: en Modo Emisor el panel Receptor tiene `display: none`, así
   * que leemos directamente de `#video-emisor-ack` (siempre visible en modo ACK)
   * para evitar que el navegador pause los fotogramas de vídeo.
   */
  function obtenerVideoActivoParaMuestreo() {
    const rolActual = document.body.dataset.rol;
    if (rolActual === "emisor" && videoEmisorAck.readyState >= 2 && videoEmisorAck.videoWidth > 0) {
      return videoEmisorAck;
    }
    if (videoWebcam.readyState >= 2 && videoWebcam.videoWidth > 0) {
      return videoWebcam;
    }
    if (videoEmisorAck.readyState >= 2 && videoEmisorAck.videoWidth > 0) {
      return videoEmisorAck;
    }
    return null;
  }

  /** Detiene todas las pistas activas de la cámara actual antes de cambiar de sensor. */
  function detenerFlujoCamaraActual() {
    if (flujoWebcam !== null) {
      const pistas = flujoWebcam.getTracks();
      for (let i = 0; i < pistas.length; i++) {
        pistas[i].stop();
      }
      flujoWebcam = null;
    }
    videoWebcam.srcObject = null;
    videoEmisorAck.srcObject = null;
    camaraActiva = false;
  }

  /**
   * Solicita el flujo de vídeo correspondiente al sensor elegido ("user" o "environment"),
   * con alternativas seguras para navegadores móviles iOS/Android.
   */
  async function solicitarFlujoCamara(modoObjetivo, idDispositivoAnterior) {
    if (modoObjetivo === "environment") {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { exact: "environment" },
            width: { ideal: 640 },
            height: { ideal: 480 }
          },
          audio: false
        });
      } catch (errorExacto) {
        if (
          errorExacto &&
          (errorExacto.name === "NotAllowedError" || errorExacto.name === "PermissionDeniedError")
        ) {
          throw errorExacto;
        }

        // Alternativa 1: seleccionar explícitamente un videoinput trasero o distinto al actual
        if (navigator.mediaDevices.enumerateDevices) {
          const dispositivos = await navigator.mediaDevices.enumerateDevices();
          const camaras = dispositivos.filter(function (d) {
            return d.kind === "videoinput";
          });
          const candidata =
            camaras.find(function (d) {
              return /back|rear|traser|environment/i.test(d.label || "");
            }) ||
            camaras.find(function (d) {
              return idDispositivoAnterior && d.deviceId && d.deviceId !== idDispositivoAnterior;
            });

          if (candidata && candidata.deviceId) {
            return await navigator.mediaDevices.getUserMedia({
              video: {
                deviceId: { exact: candidata.deviceId },
                width: { ideal: 640 },
                height: { ideal: 480 }
              },
              audio: false
            });
          }
        }

        // Alternativa 2: petición flexible verificando que realmente sea cámara trasera
        const flujoFlexible = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false
        });
        const pista = flujoFlexible.getVideoTracks()[0];
        const ajustes = pista && pista.getSettings ? pista.getSettings() : {};
        if (ajustes.facingMode === "user" || (!tieneVariasCamaras && ajustes.facingMode !== "environment")) {
          flujoFlexible.getTracks().forEach(function (t) {
            t.stop();
          });
          const err = new Error("No se encontró cámara trasera");
          err.name = "RearCameraNotFoundError";
          throw err;
        }
        return flujoFlexible;
      }
    }

    // Modo frontal ("user"): comportamiento estándar compatible con PC y móvil
    try {
      const flujoFrontal = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      const pista = flujoFrontal.getVideoTracks()[0];
      const ajustes = pista && pista.getSettings ? pista.getSettings() : {};
      if (ajustes.facingMode === "environment") {
        flujoFrontal.getTracks().forEach(function (t) {
          t.stop();
        });
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { exact: "user" }, width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false
        });
      }
      return flujoFrontal;
    } catch (errorFrontal) {
      if (
        errorFrontal &&
        (errorFrontal.name === "NotAllowedError" || errorFrontal.name === "PermissionDeniedError")
      ) {
        throw errorFrontal;
      }
      return await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
    }
  }

  /**
   * Enciende la webcam de forma segura y compartida entre el Receptor y el
   * mini-monitor ACK del Emisor.
   *
   * ENTRADAS:
   * - mostrarErrorEnEmisor (boolean): si es true (al pulsar Enviar con ACK),
   *   muestra cualquier error en rojo directamente en la etiqueta del Emisor.
   * - modoSolicitado (string, opcional): "user" (frontal) o "environment" (trasera).
   * - idDispositivoAnterior (string, opcional): deviceId previo para ayudar al cambio.
   *
   * SALIDA:
   * - (Promise<boolean>): true si la cámara está lista; false si falló.
   */
  async function iniciarCamara(mostrarErrorEnEmisor, modoSolicitado, idDispositivoAnterior) {
    const modoObjetivo = modoSolicitado || facingModeActual;

    // Si ya está encendida con pistas activas y el mismo sensor, aseguramos ambos <video>
    if (
      camaraActiva &&
      flujoWebcam !== null &&
      flujoWebcam.active &&
      modoObjetivo === facingModeActual
    ) {
      await asegurarReproduccionVideo(videoWebcam);
      await asegurarReproduccionVideo(videoEmisorAck);
      return true;
    }

    // Evita lanzar dos peticiones getUserMedia simultáneas
    if (promesaInicioCamara !== null) {
      return promesaInicioCamara;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const msg = "Error: La webcam requiere HTTPS o localhost";
      dibujarAvisoCamara(msg);
      if (mostrarErrorEnEmisor) {
        actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.ERROR, msg);
      }
      return false;
    }

    promesaInicioCamara = (async function () {
      try {
        flujoWebcam = await solicitarFlujoCamara(modoObjetivo, idDispositivoAnterior);
        facingModeActual = modoObjetivo;

        await asegurarReproduccionVideo(videoWebcam);
        await asegurarReproduccionVideo(videoEmisorAck);

        const videoRef = obtenerVideoActivoParaMuestreo() || videoWebcam;
        const ancho = videoRef.videoWidth || 640;
        const alto = videoRef.videoHeight || 480;

        canvasGuia.width = ancho;
        canvasGuia.height = alto;
        canvasMuestreo.width = ancho;
        canvasMuestreo.height = alto;
        visorCamara.style.aspectRatio = `${ancho} / ${alto}`;

        camaraActiva = true;
        ultimoNombreErrorCamara = "";
        detectarMultiplesCamaras();

        if (!bucleVideoEnMarcha) {
          bucleVideoEnMarcha = true;
          requestAnimationFrame(bucleLecturaOptica);
        }

        return true;
      } catch (error) {
        camaraActiva = false;
        flujoWebcam = null;
        ultimoNombreErrorCamara = error && error.name ? error.name : "Error";

        let mensajeError = "Error: No se pudo activar la webcam";
        if (error && (error.name === "NotAllowedError" || error.name === "PermissionDeniedError")) {
          mensajeError = "Error: Permiso de cámara denegado";
        } else if (error && (error.name === "NotFoundError" || error.name === "RearCameraNotFoundError")) {
          mensajeError =
            modoObjetivo === "environment"
              ? "Error: No se encontró cámara trasera en este dispositivo"
              : "Error: No se encontró ninguna webcam";
        }

        dibujarAvisoCamara(mensajeError + " (haz clic para reintentar)");
        if (mostrarErrorEnEmisor) {
          actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.ERROR, mensajeError);
        }
        return false;
      } finally {
        promesaInicioCamara = null;
      }
    })();

    return promesaInicioCamara;
  }

  /**
   * Alterna entre cámara frontal ("user") y cámara trasera ("environment") en móvil.
   * Al activar la cámara trasera se desactiva automáticamente el espejo y se bloquea ACK.
   */
  async function cambiarCamara(modoObjetivo) {
    if (cambiandoCamara) {
      return false;
    }

    cambiandoCamara = true;
    sincronizarEstadoCamaraTrasera();

    if (promesaInicioCamara !== null) {
      await promesaInicioCamara;
    }

    const modoAnterior = facingModeActual;
    const teniaCamaraActiva = camaraActiva;
    const pistaActual = flujoWebcam ? flujoWebcam.getVideoTracks()[0] : null;
    const idAnterior =
      pistaActual && pistaActual.getSettings ? pistaActual.getSettings().deviceId : null;

    actualizarEstadoReceptor(
      "activo",
      modoObjetivo === "environment"
        ? "Cambiando a cámara trasera..."
        : "Cambiando a cámara frontal..."
    );

    detenerFlujoCamaraActual();
    const ok = await iniciarCamara(false, modoObjetivo, idAnterior);

    if (ok) {
      facingModeActual = modoObjetivo;
      camaraTraseraActiva = modoObjetivo === "environment";

      // Con la cámara trasera mirando directamente al emisor no hace falta espejo
      if (camaraTraseraActiva && espejoActivo) {
        espejoActivo = false;
        visorCamara.classList.remove("espejo");
        botonEspejo.setAttribute("aria-pressed", "false");
      }

      cambiandoCamara = false;
      sincronizarEstadoCamaraTrasera();

      if (camaraTraseraActiva) {
        actualizarEstadoReceptor("alerta", "Cámara trasera activa (solo Simplex, sin ACK)");
      } else {
        actualizarEstadoReceptor(
          "reposo",
          checkboxSimplex.checked
            ? "Esperando Preámbulo (Simplex)..."
            : "Esperando Preámbulo (Con ACK)..."
        );
      }
      return true;
    }

    // Si falló el cambio, recuperamos el estado anterior sin re-pedir permiso si fue denegado
    const permisoDenegado =
      ultimoNombreErrorCamara === "NotAllowedError" ||
      ultimoNombreErrorCamara === "PermissionDeniedError";

    facingModeActual = modoAnterior;
    camaraTraseraActiva = modoAnterior === "environment";
    cambiandoCamara = false;

    if (!permisoDenegado && teniaCamaraActiva) {
      await iniciarCamara(false, modoAnterior);
    }

    sincronizarEstadoCamaraTrasera();
    actualizarEstadoReceptor(
      "error",
      permisoDenegado
        ? "Error: Permiso de cámara denegado"
        : modoObjetivo === "environment"
        ? "No se detectó cámara trasera en este dispositivo"
        : "No se pudo volver a la cámara frontal"
    );
    return false;
  }

  /** Bucle continuo (~30-60 FPS) de muestreo de brillo ACK y decodificación de matriz 4x4. */
  function bucleLecturaOptica(ahoraMs) {
    if (!camaraActiva) {
      bucleVideoEnMarcha = false;
      return;
    }

    const videoFuente = obtenerVideoActivoParaMuestreo();
    if (videoFuente !== null) {
      const ancho = videoFuente.videoWidth || 640;
      const alto = videoFuente.videoHeight || 480;

      if (canvasMuestreo.width !== ancho || canvasMuestreo.height !== alto) {
        canvasMuestreo.width = ancho;
        canvasMuestreo.height = alto;
        canvasGuia.width = ancho;
        canvasGuia.height = alto;
        visorCamara.style.aspectRatio = `${ancho} / ${alto}`;
      }

      ctxMuestreo.save();
      if (espejoActivo) {
        ctxMuestreo.translate(ancho, 0);
        ctxMuestreo.scale(-1, 1);
      }
      ctxMuestreo.drawImage(videoFuente, 0, 0, ancho, alto);
      ctxMuestreo.restore();

      // 1. Lectura del brillo central para el monitor y la detección de ACK del Emisor
      const brilloCentral = CapaFisica.calcularBrilloZonaCentral(ctxMuestreo, ancho, alto);
      gestorEmisor.notificarBrilloCentralWebcam(brilloCentral);

      // 2. Si el panel Receptor está visible (Modo Receptor o Ambos), decodificamos la matriz 4x4
      if (document.body.dataset.rol !== "emisor") {
        const geometria = CapaFisica.calcularCoordenadasCuadricula(
          ancho,
          alto,
          ajusteRejilla.tamanoPorcentaje,
          ajusteRejilla.posicionX,
          ajusteRejilla.posicionY
        );
        const brillos = CapaFisica.leerBrillosMatriz4x4(ctxMuestreo, ancho, alto, geometria);
        const lectura = CapaFisica.decodificarMatrizDesdeBrillos(brillos);

        calibracionFisica.brilloBlanco = lectura.brilloBlanco;
        calibracionFisica.brilloNegro = lectura.brilloNegro;
        calibracionFisica.umbral = lectura.umbral;

        gestorReceptor.procesarLecturaMatriz(lectura, ahoraMs);
        dibujarRejillaSuperpuesta(geometria, lectura);
      }
    }

    requestAnimationFrame(bucleLecturaOptica);
  }

  function dibujarRejillaSuperpuesta(geometria, lectura) {
    const x0 = geometria.origenX;
    const y0 = geometria.origenY;
    const lado = geometria.ladoCuadricula;
    const paso = geometria.tamanoCelda;

    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);

    ctxGuia.strokeStyle = lectura.senalValida
      ? "rgba(48, 209, 88, 0.95)"
      : "rgba(255, 255, 255, 0.4)";
    ctxGuia.lineWidth = lectura.senalValida ? 2 : 1.5;
    ctxGuia.strokeRect(x0, y0, lado, lado);

    ctxGuia.strokeStyle = "rgba(255, 255, 255, 0.28)";
    ctxGuia.lineWidth = 1;
    ctxGuia.beginPath();
    for (let i = 1; i < CapaFisica.TAMANO_MATRIZ; i++) {
      ctxGuia.moveTo(x0 + i * paso, y0);
      ctxGuia.lineTo(x0 + i * paso, y0 + lado);
      ctxGuia.moveTo(x0, y0 + i * paso);
      ctxGuia.lineTo(x0 + lado, y0 + i * paso);
    }
    ctxGuia.stroke();

    for (let i = 0; i < geometria.centrosCeldas.length; i++) {
      const punto = geometria.centrosCeldas[i];
      const bit = lectura.bitsMatriz[i];

      ctxGuia.beginPath();
      ctxGuia.arc(punto.x, punto.y, 6, 0, Math.PI * 2);
      ctxGuia.fillStyle = bit === 1 ? "#30d158" : "#ff453a";
      ctxGuia.fill();
      ctxGuia.lineWidth = 2;
      ctxGuia.strokeStyle = "#000000";
      ctxGuia.stroke();
    }

    ctxGuia.font = "700 10px ui-monospace, SFMono-Regular, Consolas, monospace";
    ctxGuia.fillStyle = "rgba(255, 255, 255, 0.88)";
    ctxGuia.textAlign = "left";
    ctxGuia.textBaseline = "top";
    ctxGuia.fillText("B", x0 + 4, y0 + 4);
    ctxGuia.fillText("CLK", x0 + paso + 4, y0 + 4);
    ctxGuia.fillText("CLK", x0 + 2 * paso + 4, y0 + 4);
    ctxGuia.fillText("B", x0 + 3 * paso + 4, y0 + 4);
    ctxGuia.fillText("N", x0 + 4, y0 + 3 * paso + 4);
    ctxGuia.fillText("P1", x0 + paso + 4, y0 + 3 * paso + 4);
    ctxGuia.fillText("P2", x0 + 2 * paso + 4, y0 + 3 * paso + 4);
    ctxGuia.fillText("N", x0 + 3 * paso + 4, y0 + 3 * paso + 4);
  }

  // ==========================================================================
  // 8. TELEMETRÍA EN LÍNEA, TABLA DE HISTORIAL (localStorage) Y EXPORTACIÓN CSV
  // ==========================================================================

  /** Recupera las pruebas guardadas previamente en localStorage al cargar la página. */
  function cargarHistorialPruebas() {
    try {
      const guardado = localStorage.getItem(CLAVE_STORAGE_HISTORIAL);
      if (guardado) {
        const parsed = JSON.parse(guardado);
        if (Array.isArray(parsed)) {
          historialPruebas = parsed;
        }
      }
    } catch (_errorStorage) {
      historialPruebas = [];
    }
    renderizarTablaHistorial();
  }

  /** Persiste el arreglo de pruebas en localStorage de forma segura. */
  function persistirHistorialPruebas() {
    try {
      localStorage.setItem(CLAVE_STORAGE_HISTORIAL, JSON.stringify(historialPruebas));
    } catch (_errorStorage) {
      // Si el navegador bloquea localStorage, la tabla sigue funcionando en memoria
    }
  }

  /**
   * Registra una transmisión completada (de Emisor o de Receptor) en el historial
   * persistente y actualiza la tabla visible al instante.
   */
  function guardarPruebaEnHistorial(resumen) {
    const ahora = new Date();
    const registro = {
      hora: ahora.toTimeString().slice(0, 8),
      fechaIso: ahora.toISOString(),
      rol: resumen.rol,
      modo: resumen.modo,
      pulsoMs: resumen.pulsoMs,
      velocidadBps: resumen.velocidadBps,
      tramas: resumen.tramas,
      errores: resumen.errores,
      reenvios: resumen.reenvios,
      mensaje: resumen.mensaje,
      brilloBlanco:
        calibracionFisica.brilloBlanco !== null ? Number(calibracionFisica.brilloBlanco.toFixed(1)) : "N/A",
      brilloNegro:
        calibracionFisica.brilloNegro !== null ? Number(calibracionFisica.brilloNegro.toFixed(1)) : "N/A",
      umbral: calibracionFisica.umbral !== null ? Number(calibracionFisica.umbral.toFixed(1)) : "N/A"
    };

    historialPruebas.push(registro);
    persistirHistorialPruebas();
    renderizarTablaHistorial();
  }

  /** Dibuja todas las filas guardadas en `#cuerpo-historial` (más reciente primero). */
  function renderizarTablaHistorial() {
    contadorPruebas.textContent = String(historialPruebas.length);
    cuerpoHistorial.innerHTML = "";

    if (historialPruebas.length === 0) {
      const filaVacia = document.createElement("tr");
      const celda = document.createElement("td");
      celda.colSpan = 10;
      celda.className = "fila-vacia";
      celda.textContent = "Aún no hay pruebas guardadas. Completa un envío o recepción para registrarlo aquí.";
      filaVacia.appendChild(celda);
      cuerpoHistorial.appendChild(filaVacia);
      return;
    }

    // Mostramos primero la prueba más reciente para consultarla de inmediato
    for (let i = historialPruebas.length - 1; i >= 0; i--) {
      const item = historialPruebas[i];
      const fila = document.createElement("tr");
      const valores = [
        String(i + 1),
        item.hora,
        item.rol,
        item.modo,
        `${item.pulsoMs} ms`,
        `${Number(item.velocidadBps).toFixed(2)}`,
        String(item.tramas),
        String(item.errores),
        String(item.reenvios),
        item.mensaje
      ];

      for (let j = 0; j < valores.length; j++) {
        const td = document.createElement("td");
        td.textContent = valores[j];
        fila.appendChild(td);
      }

      cuerpoHistorial.appendChild(fila);
    }
  }

  /** Borra el historial guardado tanto de la tabla como de localStorage. */
  function limpiarHistorialPruebas() {
    historialPruebas = [];
    persistirHistorialPruebas();
    renderizarTablaHistorial();
  }

  function actualizarMetricasDom() {
    metricaVelocidad.textContent = ultimaVelocidadBps.toFixed(1);
    metricaErrores.textContent = String(gestorReceptor.tramasCorruptasDescartadas);
    metricaReenvios.textContent = String(gestorEmisor.retransmisiones);
  }

  function escaparCsv(valor) {
    const texto = String(valor === null || valor === undefined ? "" : valor);
    if (texto.includes(",") || texto.includes('"') || texto.includes("\n")) {
      return `"${texto.replace(/"/g, '""')}"`;
    }
    return texto;
  }

  function descargarInformeCsv() {
    const fecha = new Date().toISOString();
    const modo = gestorEmisor.modoSimplex ? "Simplex (sin ACK)" : "Stop-and-Wait ARQ (con ACK)";
    const blanco = calibracionFisica.brilloBlanco !== null ? calibracionFisica.brilloBlanco.toFixed(1) : "N/A";
    const negro = calibracionFisica.brilloNegro !== null ? calibracionFisica.brilloNegro.toFixed(1) : "N/A";
    const umbral = calibracionFisica.umbral !== null ? calibracionFisica.umbral.toFixed(1) : "N/A";

    const filas = [
      ["Metrica", "Valor"],
      ["Fecha", fecha],
      ["Modo de enlace", modo],
      ["Tiempo por pulso (ms)", gestorEmisor.tiempoPulsoMs],
      ["Velocidad util real (Bits/s)", ultimaVelocidadBps.toFixed(2)],
      ["Tramas enviadas (1 byte/trama)", gestorEmisor.tramasEnviadas],
      ["Tramas recibidas correctamente", gestorReceptor.tramasRecibidasOk],
      ["Errores descartados (paridad/ASCII)", gestorReceptor.tramasCorruptasDescartadas],
      ["Reenvios ARQ", gestorEmisor.retransmisiones],
      ["Brillo Blanco referencia (0-255)", blanco],
      ["Brillo Negro referencia (0-255)", negro],
      ["Umbral dinamico calculado (0-255)", umbral],
      ["Ajuste rejilla (% / X / Y)", `${ajusteRejilla.tamanoPorcentaje}% / ${ajusteRejilla.posicionX}% / ${ajusteRejilla.posicionY}%`],
      ["Mensaje decodificado", textoRecibido.textContent || ""],
      [],
      ["=== HISTORIAL DE PRUEBAS GUARDADAS ==="],
      ["#", "Hora", "Rol", "Modo", "Pulso (ms)", "Bits/s", "Tramas", "Errores", "Reenvios", "Mensaje", "Ref Blanco", "Ref Negro", "Umbral"]
    ];

    for (let i = 0; i < historialPruebas.length; i++) {
      const p = historialPruebas[i];
      filas.push([
        i + 1,
        p.hora,
        p.rol,
        p.modo,
        p.pulsoMs,
        Number(p.velocidadBps).toFixed(2),
        p.tramas,
        p.errores,
        p.reenvios,
        p.mensaje,
        p.brilloBlanco,
        p.brilloNegro,
        p.umbral
      ]);
    }

    const contenido = "\uFEFF" + filas.map((f) => f.map(escaparCsv).join(",")).join("\r\n");
    const blob = new Blob([contenido], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = `informe_lifi_${fecha.slice(0, 19).replace(/[:T]/g, "-")}.csv`;
    document.body.appendChild(enlace);
    enlace.click();
    document.body.removeChild(enlace);

    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  // ==========================================================================
  // 9. MANEJADOR DE ENVÍO / DETENCIÓN Y EVENTOS DE INTERFAZ
  // ==========================================================================

  /**
   * Gestiona el clic en Enviar / Detener:
   * - Si ya está transmitiendo -> llama a reiniciarEstadoEmisor() para detener limpio.
   * - Si va a enviar -> llama primero a reiniciarEstadoEmisor() para limpiar restos,
   *   enciende la cámara si estamos Con ACK y arranca la transmisión con logs en vivo.
   */
  async function manejarAccionEnviarODetener(evento) {
    evento.preventDefault();

    // Si estaba transmitiendo, este clic actúa como "Detener"
    if (gestorEmisor.estaTransmitiendo()) {
      reiniciarEstadoEmisor(false);
      return;
    }

    // Limpieza preventiva total antes de cada nuevo intento de envío
    reiniciarEstadoEmisor(false);

    const texto = entradaMensaje.value.trim();
    if (texto.length === 0) {
      actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.ERROR, "Error: Escribe un mensaje primero");
      return;
    }

    const modoConAck = !checkboxSimplex.checked && !camaraTraseraActiva;
    gestorEmisor.establecerModoSimplex(!modoConAck);
    gestorReceptor.establecerModoSimplex(!modoConAck);

    // Si está en modo Con ACK (Stop-and-Wait), garantizamos que la webcam esté encendida
    if (modoConAck) {
      sincronizarVisibilidadMonitorAck();
      actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.PREAMBULO, "Iniciando cámara...");
      botonEnviar.disabled = true;

      const camaraLista = await iniciarCamara(true);
      botonEnviar.disabled = false;

      if (!camaraLista) {
        // El error exacto ya se mostró en rojo en la etiqueta de estado
        return;
      }
    }

    const iniciado = gestorEmisor.iniciarTransmision(texto);
    if (iniciado) {
      botonEnviar.textContent = "Detener";
      entradaMensaje.disabled = true;
      checkboxSimplex.disabled = true;
    }
  }

  // Selector de rol superior
  for (let i = 0; i < botonesRol.length; i++) {
    botonesRol[i].addEventListener("click", function () {
      seleccionarRol(this.dataset.rol);
    });
  }

  // Envío / Detención (tanto clic en botón como Enter en el campo de texto)
  formularioEmisor.addEventListener("submit", manejarAccionEnviarODetener);

  // Deslizador de velocidad de pulso (150 ms a 1500 ms, defecto 500 ms)
  deslizadorPulso.addEventListener("input", function () {
    const ms = Number(deslizadorPulso.value);
    valorPulso.textContent = `${ms} ms`;
    gestorEmisor.establecerTiempoPulso(ms);
    gestorReceptor.establecerTiempoPulsoReferencia(ms);
  });

  // Deslizador de tamaño de matriz (150px a 85vh)
  deslizadorTamanoMatriz.addEventListener("input", actualizarTamanoMatriz);

  // Deslizador de Sensibilidad ACK (2 a 30, por defecto +4: umbral = brilloBase + valor)
  deslizadorSensibilidadAck.addEventListener("input", function () {
    const sensibilidad = Number(deslizadorSensibilidadAck.value);
    valorSensibilidadAck.textContent = `+${sensibilidad}`;
    gestorEmisor.establecerSensibilidadAck(sensibilidad);
    actualizarMonitorBrilloAck(gestorEmisor.obtenerEstadoBrilloAck());
  });

  // Interruptor Simplex / Con ACK: al activar Con ACK encendemos la cámara y el mini-monitor
  checkboxSimplex.addEventListener("change", function () {
    if (camaraTraseraActiva) {
      checkboxSimplex.checked = true;
      resaltarAvisoCamaraTrasera();
      return;
    }

    const esSimplex = checkboxSimplex.checked;
    gestorEmisor.establecerModoSimplex(esSimplex);
    gestorReceptor.establecerModoSimplex(esSimplex);
    sincronizarVisibilidadMonitorAck();

    if (!esSimplex) {
      actualizarEstadoReceptor("reposo", "Esperando Preámbulo (Con ACK)...");
      actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.PREAMBULO, "Iniciando cámara...");
      iniciarCamara(true).then(function (ok) {
        if (ok && !gestorEmisor.estaTransmitiendo()) {
          actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.REPOSO, "REPOSO (Cámara ACK lista)");
        }
      });
    } else {
      actualizarEstadoReceptor("reposo", "Esperando Preámbulo (Simplex)...");
      if (!gestorEmisor.estaTransmitiendo()) {
        actualizarEstadoEmisor(CapaEnlace.ESTADOS_EMISOR.REPOSO, "REPOSO");
      }
    }
  });

  if (etiquetaModoSimplex) {
    etiquetaModoSimplex.addEventListener("click", function (evento) {
      if (camaraTraseraActiva) {
        evento.preventDefault();
        resaltarAvisoCamaraTrasera();
      }
    });
  }

  // Botón móvil para alternar entre cámara frontal (selfie) y cámara trasera
  if (botonCambiarCamara) {
    botonCambiarCamara.addEventListener("click", function () {
      const siguienteModo = camaraTraseraActiva ? "user" : "environment";
      cambiarCamara(siguienteModo);
    });
  }

  window.addEventListener("resize", actualizarVisibilidadCambioCamara);
  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === "function") {
    navigator.mediaDevices.addEventListener("devicechange", detectarMultiplesCamaras);
  }

  // Controles del Receptor
  botonEspejo.addEventListener("click", function () {
    espejoActivo = !espejoActivo;
    visorCamara.classList.toggle("espejo", espejoActivo);
    botonEspejo.setAttribute("aria-pressed", String(espejoActivo));
  });

  // Botón manual "Probar Flash ACK": dispara el flash blanco de 450 ms sin transmitir
  botonProbarAck.addEventListener("click", function () {
    if (camaraTraseraActiva) {
      resaltarAvisoCamaraTrasera();
      return;
    }
    actualizarEstadoReceptor("ack", "Probando Flash ACK (450 ms)...");
    mostrarDestelloAck(CapaEnlace.DURACION_ACK_MS);
  });

  deslizadorTamanoRejilla.addEventListener("input", function () {
    ajusteRejilla.tamanoPorcentaje = Number(deslizadorTamanoRejilla.value);
    valorTamanoRejilla.textContent = `${ajusteRejilla.tamanoPorcentaje}%`;
  });

  deslizadorPosX.addEventListener("input", function () {
    ajusteRejilla.posicionX = Number(deslizadorPosX.value);
    valorPosX.textContent = `${ajusteRejilla.posicionX}%`;
  });

  deslizadorPosY.addEventListener("input", function () {
    ajusteRejilla.posicionY = Number(deslizadorPosY.value);
    valorPosY.textContent = `${ajusteRejilla.posicionY}%`;
  });

  visorCamara.addEventListener("click", function () {
    iniciarCamara(false);
  });
  botonCsv.addEventListener("click", descargarInformeCsv);
  botonCsvHistorial.addEventListener("click", descargarInformeCsv);
  botonLimpiarHistorial.addEventListener("click", limpiarHistorialPruebas);

  // Arranque inicial limpio
  gestorEmisor.establecerTiempoPulso(Number(deslizadorPulso.value));
  gestorReceptor.establecerTiempoPulsoReferencia(Number(deslizadorPulso.value));
  gestorEmisor.establecerSensibilidadAck(Number(deslizadorSensibilidadAck.value));
  gestorEmisor.establecerModoSimplex(checkboxSimplex.checked);
  gestorReceptor.establecerModoSimplex(checkboxSimplex.checked);

  inicializarMatriz();
  actualizarTamanoMatriz();
  sincronizarEstadoCamaraTrasera();
  detectarMultiplesCamaras();
  cargarHistorialPruebas();
  actualizarEstadoReceptor(
    "reposo",
    checkboxSimplex.checked ? "Esperando Preámbulo (Simplex)..." : "Esperando Preámbulo (Con ACK)..."
  );
  actualizarMetricasDom();
  dibujarAvisoCamara("Haz clic para activar la webcam");
  iniciarCamara(false);
})();
