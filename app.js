/* ============================================================================
   ARCHIVO: app.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA DE APLICACIÓN E INTERFAZ DE USUARIO

   PROPÓSITO DEL ARCHIVO:
   Actúa como puente entre el usuario (navegador web, pantalla y webcam) y los
   módulos de red separados por capas (CapaFisica y CapaEnlace):
   1. Dibuja y actualiza la matriz óptica 4x4 del Panel Emisor.
   2. Captura el vídeo en vivo de la webcam con getUserMedia().
   3. Procesa cada fotograma en un <canvas>, lee los brillos mediante CapaFisica
      y dibuja la cuadrícula de alineación con puntitos VERDES (1) y ROJOS (0).
   4. Muestra el cuadrado grande Blanco brillante (ACK) durante 400 ms cuando
      CapaEnlace confirma la recepción válida de una trama.
   5. Actualiza los contadores de telemetría en tiempo real y genera el archivo
      descargable "Informe (.CSV)" para documentar pruebas en la defensa oral.
   ============================================================================ */

(function () {
  "use strict";

  // Referencias a los módulos de capas inferiores
  const CapaFisica = window.CapaFisica;
  const CapaEnlace = window.CapaEnlace;

  // ==========================================================================
  // 1. REFERENCIAS A LOS ELEMENTOS DEL DOM (INTERFAZ HTML)
  // ==========================================================================
  const dom = {
    // Overlay ACK
    overlayAck: document.getElementById("overlay-ack"),

    // Control global Simplex
    interruptorSimplex: document.getElementById("interruptor-simplex"),

    // Panel Emisor
    matrizEmisor: document.getElementById("matriz-emisor"),
    badgeEstadoEmisor: document.getElementById("badge-estado-emisor"),
    textoProgresoEmisor: document.getElementById("texto-progreso-emisor"),
    porcentajeProgresoEmisor: document.getElementById("porcentaje-progreso-emisor"),
    barraProgresoRelleno: document.getElementById("barra-progreso-relleno"),
    barraProgresoAria: document.getElementById("barra-progreso-aria"),
    entradaMensaje: document.getElementById("entrada-mensaje"),
    botonEnviar: document.getElementById("boton-enviar"),
    botonDetener: document.getElementById("boton-detener"),
    deslizadorPulso: document.getElementById("deslizador-pulso"),
    valorPulso: document.getElementById("valor-pulso"),
    deslizadorTimeout: document.getElementById("deslizador-timeout"),
    valorTimeout: document.getElementById("valor-timeout"),

    // Panel Receptor
    badgeEstadoReceptor: document.getElementById("badge-estado-receptor"),
    botonCamara: document.getElementById("boton-camara"),
    deslizadorTamanoGuia: document.getElementById("deslizador-tamano-guia"),
    valorTamanoGuia: document.getElementById("valor-tamano-guia"),
    checkboxEspejo: document.getElementById("checkbox-espejo"),
    videoWebcam: document.getElementById("video-webcam"),
    canvasReceptor: document.getElementById("canvas-receptor"),
    avisoCamaraApagada: document.getElementById("aviso-camara-apagada"),
    salidaMensajeRecibido: document.getElementById("salida-mensaje-recibido"),
    botonLimpiarRecibido: document.getElementById("boton-limpiar-recibido"),
    contenedorLog: document.getElementById("contenedor-log"),
    botonLimpiarLog: document.getElementById("boton-limpiar-log"),

    // Panel de Telemetría y CSV
    botonReiniciarMetricas: document.getElementById("boton-reiniciar-metricas"),
    botonDescargarCsv: document.getElementById("boton-descargar-csv"),
    metricaPulso: document.getElementById("metrica-pulso"),
    metricaVelocidad: document.getElementById("metrica-velocidad"),
    metricaTramasEnviadas: document.getElementById("metrica-tramas-enviadas"),
    metricaTramasRecibidas: document.getElementById("metrica-tramas-recibidas"),
    metricaTramasCorruptas: document.getElementById("metrica-tramas-corruptas"),
    metricaRetransmisiones: document.getElementById("metrica-retransmisiones"),
    metricaBrilloBlanco: document.getElementById("metrica-brillo-blanco"),
    metricaBrilloNegro: document.getElementById("metrica-brillo-negro"),
    metricaUmbral: document.getElementById("metrica-umbral")
  };

  // Contexto 2D del canvas del receptor (willReadFrequently optimiza getImageData)
  const contextoCanvas = dom.canvasReceptor.getContext("2d", {
    willReadFrequently: true
  });

  // ==========================================================================
  // 2. ESTADO GLOBAL DE LA INTERFAZ Y TELEMETRÍA
  // ==========================================================================

  /** Arreglo con los 16 elementos <div> de la matriz óptica 4x4 del Emisor. */
  const celdasDomMatriz = [];

  /** Flujo de vídeo activo devuelto por getUserMedia(), o null si está apagada. */
  let flujoWebcamActivo = null;

  /** Identificador de requestAnimationFrame para detener el bucle limpiamente. */
  let idBucleAnimacion = null;

  /** Temporizador para ocultar el cuadrado blanco ACK a los 400 ms. */
  let temporizadorOcultarAck = null;

  /** Últimos valores medidos en Capa Física (para mostrar en pantalla y exportar a CSV). */
  const ultimaTelemetriaFisica = {
    brilloBlanco: null,
    brilloNegro: null,
    umbral: null,
    contraste: null,
    senalValida: false
  };

  /** Historial de eventos en memoria para incluirlos en el informe CSV descargable. */
  const historialEventosCsv = [];

  /** Control para refrescar los números de brillo en el DOM ~10 veces por segundo (más legible). */
  let tiempoUltimoRefrescoBrilloMs = 0;

  /** Última velocidad útil registrada (bps) ya sea por emisión o por recepción. */
  let ultimaVelocidadUtilBps = 0;

  // ==========================================================================
  // 3. INSTANCIACIÓN DE LOS GESTORES DE CAPA DE ENLACE (EMISOR Y RECEPTOR)
  // ==========================================================================

  const gestorEmisor = new CapaEnlace.GestorEmisorStopAndWait({
    onPintarMatriz: pintarMatrizEmisor,
    onCambiarEstado: actualizarBadgeEstadoEmisor,
    onActualizarProgreso: actualizarBarraProgresoEmisor,
    onRegistrarLog: registrarEventoLog,
    onActualizarTelemetria: function () {
      if (gestorEmisor.velocidadUtilBps > 0) {
        ultimaVelocidadUtilBps = gestorEmisor.velocidadUtilBps;
      }
      actualizarPanelTelemetria();
    },
    onFinalizar: function () {
      dom.botonEnviar.disabled = false;
      dom.botonDetener.disabled = true;
      dom.entradaMensaje.disabled = false;
    }
  });

  const gestorReceptor = new CapaEnlace.GestorReceptorStopAndWait({
    onCambiarEstado: actualizarBadgeEstadoReceptor,
    onActualizarMensaje: function (textoDecodificado) {
      dom.salidaMensajeRecibido.value = textoDecodificado;
    },
    onEnviarAck: mostrarDestelloAckVisual,
    onRegistrarLog: registrarEventoLog,
    onActualizarTelemetria: function () {
      if (gestorReceptor.velocidadRecepcionBps > 0) {
        ultimaVelocidadUtilBps = gestorReceptor.velocidadRecepcionBps;
      }
      actualizarPanelTelemetria();
    }
  });

  // ==========================================================================
  // 4. CONSTRUCCIÓN Y ACTUALIZACIÓN DE LA MATRIZ 4x4 DEL EMISOR
  // ==========================================================================

  /**
   * Crea dinámicamente las 16 celdas <div> dentro de #matriz-emisor y las
   * inicializa en estado REPOSO (esquinas de calibración activas).
   */
  function inicializarMatrizEmisor() {
    dom.matrizEmisor.innerHTML = "";
    celdasDomMatriz.length = 0;

    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      const celda = document.createElement("div");
      celda.className = "celda-matriz celda-bit-0";
      celda.dataset.indice = String(i);
      celda.title = obtenerDescripcionCelda(i);

      dom.matrizEmisor.appendChild(celda);
      celdasDomMatriz.push(celda);
    }

    // Estado inicial REPOSO: Celda 0 blanca y Celda 12 negra para alinear las cámaras
    pintarMatrizEmisor(CapaEnlace.obtenerMatrizReposo());
  }

  /**
   * Devuelve una etiqueta pedagógica (tooltip) explicando la función de cada celda.
   */
  function obtenerDescripcionCelda(indice) {
    if (indice === CapaFisica.INDICE_REFERENCIA_BLANCO) {
      return "Celda 0: Referencia de Blanco fija (siempre 1)";
    }
    if (indice === CapaFisica.INDICE_REFERENCIA_NEGRO) {
      return "Celda 12: Referencia de Negro fija (siempre 0)";
    }
    if (indice === CapaFisica.INDICE_BIT_SECUENCIA) {
      return "Celda 3: Bit de Secuencia / Reloj (alterna 0/1 en cada trama)";
    }
    if (indice === CapaFisica.INDICE_BIT_PARIDAD) {
      return "Celda 15: Bit de Paridad Par (control de errores)";
    }
    const posicionDato = CapaFisica.INDICES_CELDAS_DATOS.indexOf(indice);
    return `Celda ${indice}: Bit de datos #${posicionDato + 1} de 12`;
  }

  /**
   * Actualiza instantáneamente el color (Negro=0 / Blanco=1) de las 16 celdas.
   *
   * ENTRADAS:
   * - arreglo16Bits (number[]): Arreglo de 16 ceros o unos generado por CapaEnlace.
   */
  function pintarMatrizEmisor(arreglo16Bits) {
    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      const celda = celdasDomMatriz[i];
      if (!celda) {
        continue;
      }

      if (arreglo16Bits[i] === 1) {
        celda.classList.remove("celda-bit-0");
        celda.classList.add("celda-bit-1");
      } else {
        celda.classList.remove("celda-bit-1");
        celda.classList.add("celda-bit-0");
      }
    }
  }

  // ==========================================================================
  // 5. CONFIRMACIÓN VISUAL ACK (CUADRADO GRANDE BLANCO BRILLANTE 400 ms)
  // ==========================================================================

  /**
   * Muestra el cuadrado grande Blanco brillante (#FFFFFF) en el centro de la
   * pantalla durante 400 ms para que la webcam del portátil Emisor lo detecte.
   *
   * ENTRADAS:
   * - duracionMs (number): Duración del destello en milisegundos (por defecto 400 ms).
   */
  function mostrarDestelloAckVisual(duracionMs) {
    const duracion = duracionMs || CapaEnlace.DURACION_ACK_MS;

    if (temporizadorOcultarAck !== null) {
      clearTimeout(temporizadorOcultarAck);
    }

    dom.overlayAck.classList.remove("oculto");

    temporizadorOcultarAck = setTimeout(function () {
      dom.overlayAck.classList.add("oculto");
      temporizadorOcultarAck = null;
    }, duracion);
  }

  // ==========================================================================
  // 6. MANEJO DE WEBCAM (getUserMedia) Y BUCLE DE VISIÓN ARTIFICIAL EN CANVAS
  // ==========================================================================

  /**
   * Enciende o apaga la cámara del portátil Receptor/Emisor.
   */
  async function alternarWebcam() {
    if (flujoWebcamActivo !== null) {
      detenerWebcam();
      return;
    }

    // Verificamos compatibilidad y contexto seguro (HTTPS o localhost)
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      registrarEventoLog(
        "CÁMARA",
        "No se puede acceder a getUserMedia(). Abre la aplicación desde http://localhost o HTTPS (ej. GitHub Pages).",
        "error"
      );
      return;
    }

    try {
      dom.botonCamara.disabled = true;
      dom.botonCamara.textContent = "Iniciando cámara...";

      flujoWebcamActivo = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 640 },
          height: { ideal: 480 }
        },
        audio: false
      });

      dom.videoWebcam.srcObject = flujoWebcamActivo;
      await dom.videoWebcam.play();

      // Ajustamos la resolución interna del canvas al tamaño real del vídeo capturado
      if (dom.videoWebcam.videoWidth > 0 && dom.videoWebcam.videoHeight > 0) {
        dom.canvasReceptor.width = dom.videoWebcam.videoWidth;
        dom.canvasReceptor.height = dom.videoWebcam.videoHeight;
      }

      dom.avisoCamaraApagada.classList.add("oculto");
      dom.botonCamara.textContent = "Detener Webcam";
      dom.botonCamara.disabled = false;

      registrarEventoLog(
        "CÁMARA",
        `Webcam activada (${dom.canvasReceptor.width}x${dom.canvasReceptor.height}). Alinea la matriz 4x4 del otro portátil con la cuadrícula.`,
        "exito"
      );

      // Arrancamos el bucle continuo de análisis fotograma a fotograma
      idBucleAnimacion = requestAnimationFrame(bucleProcesamientoVideo);
    } catch (error) {
      flujoWebcamActivo = null;
      dom.botonCamara.textContent = "Activar Webcam";
      dom.botonCamara.disabled = false;
      registrarEventoLog(
        "CÁMARA",
        `Error al abrir la webcam: ${error.message}. Revisa los permisos del navegador.`,
        "error"
      );
    }
  }

  /**
   * Libera la webcam y detiene el bucle de procesamiento de vídeo.
   */
  function detenerWebcam() {
    if (idBucleAnimacion !== null) {
      cancelAnimationFrame(idBucleAnimacion);
      idBucleAnimacion = null;
    }

    if (flujoWebcamActivo !== null) {
      const pistas = flujoWebcamActivo.getTracks();
      for (let i = 0; i < pistas.length; i++) {
        pistas[i].stop();
      }
      flujoWebcamActivo = null;
    }

    dom.videoWebcam.srcObject = null;
    contextoCanvas.clearRect(0, 0, dom.canvasReceptor.width, dom.canvasReceptor.height);
    dom.avisoCamaraApagada.classList.remove("oculto");
    dom.botonCamara.textContent = "Activar Webcam";

    registrarEventoLog("CÁMARA", "Webcam detenida.", "info");
  }

  /**
   * Bucle principal ejecutado en cada fotograma de la webcam (~30-60 FPS):
   * 1. Pinta el fotograma del vídeo en el <canvas>.
   * 2. Lee los 16 brillos de la matriz 4x4 (ANTES de dibujar líneas/puntos encima).
   * 3. Decodifica los 16 bits con el umbral dinámico de CapaFisica.
   * 4. Entrega la lectura a CapaEnlace (Receptor) y, si estamos esperando ACK,
   *    entrega el brillo central a CapaEnlace (Emisor).
   * 5. Dibuja la cuadrícula de alineación y los puntos VERDE (1) / ROJO (0).
   */
  function bucleProcesamientoVideo(ahoraMs) {
    if (flujoWebcamActivo === null) {
      return;
    }

    const ancho = dom.canvasReceptor.width;
    const alto = dom.canvasReceptor.height;

    // 1. Pintamos la imagen en bruto de la webcam (con inversión horizontal si el usuario marcó "Espejo")
    contextoCanvas.save();
    if (dom.checkboxEspejo.checked) {
      contextoCanvas.translate(ancho, 0);
      contextoCanvas.scale(-1, 1);
    }
    contextoCanvas.drawImage(dom.videoWebcam, 0, 0, ancho, alto);
    contextoCanvas.restore();

    // 2. Calculamos las coordenadas exactas de las 16 celdas y muestreamos sus brillos (0-255)
    const porcentajeTamano = Number(dom.deslizadorTamanoGuia.value);
    const geometria = CapaFisica.calcularCoordenadasCuadricula(ancho, alto, porcentajeTamano);
    const listaBrillos = CapaFisica.leerBrillosMatriz4x4(contextoCanvas, ancho, alto, geometria);

    // 3. Aplicamos autocalibración dinámica Blanco/Negro en Capa Física
    const lecturaFisica = CapaFisica.decodificarMatrizDesdeBrillos(listaBrillos);

    // Guardamos los datos de calibración para la telemetría y el informe CSV
    ultimaTelemetriaFisica.brilloBlanco = lecturaFisica.brilloBlanco;
    ultimaTelemetriaFisica.brilloNegro = lecturaFisica.brilloNegro;
    ultimaTelemetriaFisica.umbral = lecturaFisica.umbral;
    ultimaTelemetriaFisica.contraste = lecturaFisica.contraste;
    ultimaTelemetriaFisica.senalValida = lecturaFisica.senalValida;

    // 4A. Medimos el brillo central y lo enviamos al Emisor (mantiene línea base oscura y detecta ACK)
    const emisorEsperandoAck = gestorEmisor.estaEsperandoAck();
    const brilloCentral = CapaFisica.calcularBrilloZonaCentral(contextoCanvas, ancho, alto);
    gestorEmisor.notificarBrilloCentralWebcam(brilloCentral);

    // 4B. Entregamos la lectura física al Receptor de Capa de Enlace
    gestorReceptor.procesarLecturaMatriz(lecturaFisica, ahoraMs);

    // 5. Dibujamos sobre el vídeo la cuadrícula 4x4 y los 16 puntitos verde (1) / rojo (0)
    dibujarGuiaSuperpuesta(geometria, lecturaFisica, emisorEsperandoAck);

    // 6. Refrescamos las cifras de brillo en la interfaz cada 100 ms (evita parpadeo visual)
    if (ahoraMs - tiempoUltimoRefrescoBrilloMs >= 100) {
      tiempoUltimoRefrescoBrilloMs = ahoraMs;
      actualizarMetricasBrilloDom();
    }

    idBucleAnimacion = requestAnimationFrame(bucleProcesamientoVideo);
  }

  /**
   * Superpone en el <canvas> la guía visual de alineación:
   * - Marco exterior y divisiones de la cuadrícula 4x4.
   * - Etiquetas pequeñas en las 4 esquinas especiales (B, SEQ, N, PAR).
   * - Punto VERDE (#22c55e) en cada celda leída como '1' y ROJO (#ef4444) en cada '0'.
   * - Recuadro discontinuo cian en el centro cuando el Emisor busca un destello ACK.
   */
  function dibujarGuiaSuperpuesta(geometria, lecturaFisica, emisorEsperandoAck) {
    const origenX = geometria.origenX;
    const origenY = geometria.origenY;
    const lado = geometria.ladoCuadricula;
    const tamanoCelda = geometria.tamanoCelda;

    contextoCanvas.save();

    // Marco exterior de la matriz (verde suave si hay buen contraste Blanco/Negro, gris si no)
    contextoCanvas.strokeStyle = lecturaFisica.senalValida
      ? "rgba(56, 189, 248, 0.9)"
      : "rgba(255, 255, 255, 0.55)";
    contextoCanvas.lineWidth = 2;
    contextoCanvas.strokeRect(origenX, origenY, lado, lado);

    // Líneas interiores de la cuadrícula 4x4
    contextoCanvas.strokeStyle = "rgba(255, 255, 255, 0.45)";
    contextoCanvas.lineWidth = 1;
    contextoCanvas.beginPath();
    for (let i = 1; i < CapaFisica.TAMANO_MATRIZ; i++) {
      // Línea vertical
      const x = origenX + i * tamanoCelda;
      contextoCanvas.moveTo(x, origenY);
      contextoCanvas.lineTo(x, origenY + lado);
      // Línea horizontal
      const y = origenY + i * tamanoCelda;
      contextoCanvas.moveTo(origenX, y);
      contextoCanvas.lineTo(origenX + lado, y);
    }
    contextoCanvas.stroke();

    // Dibujamos los 16 puntos exactos de lectura: VERDE = 1, ROJO = 0
    for (let i = 0; i < geometria.centrosCeldas.length; i++) {
      const punto = geometria.centrosCeldas[i];
      const bitLeido = lecturaFisica.bitsMatriz[i];

      // Círculo de estado (verde para 1, rojo para 0)
      contextoCanvas.beginPath();
      contextoCanvas.arc(punto.x, punto.y, 7, 0, Math.PI * 2);
      contextoCanvas.fillStyle = bitLeido === 1 ? "#22c55e" : "#ef4444";
      contextoCanvas.fill();
      contextoCanvas.lineWidth = 2;
      contextoCanvas.strokeStyle = "#0b0d12";
      contextoCanvas.stroke();

      // Pequeña etiqueta identificativa en las 4 esquinas de calibración/control
      const etiquetaEsquina = obtenerEtiquetaEsquinaCanvas(i);
      if (etiquetaEsquina !== "") {
        contextoCanvas.font = "bold 11px Consolas, monospace";
        contextoCanvas.fillStyle = "#38bdf8";
        contextoCanvas.textAlign = "left";
        contextoCanvas.textBaseline = "top";
        const celdaX = origenX + punto.columna * tamanoCelda + 4;
        const celdaY = origenY + punto.fila * tamanoCelda + 4;
        contextoCanvas.fillText(etiquetaEsquina, celdaX, celdaY);
      }
    }

    // Si el Emisor está esperando confirmación ACK, resaltamos la zona central analizada
    if (emisorEsperandoAck) {
      const ancho = dom.canvasReceptor.width;
      const alto = dom.canvasReceptor.height;
      const anchoZona = ancho * 0.4;
      const altoZona = alto * 0.4;
      const zonaX = (ancho - anchoZona) / 2;
      const zonaY = (alto - altoZona) / 2;

      contextoCanvas.setLineDash([6, 4]);
      contextoCanvas.strokeStyle = "#f59e0b";
      contextoCanvas.lineWidth = 2;
      contextoCanvas.strokeRect(zonaX, zonaY, anchoZona, altoZona);

      contextoCanvas.setLineDash([]);
      contextoCanvas.font = "bold 12px Segoe UI, sans-serif";
      contextoCanvas.fillStyle = "#fcd34d";
      contextoCanvas.textAlign = "center";
      contextoCanvas.fillText("ESPERANDO DESTELLO ACK", ancho / 2, zonaY - 8);
    }

    contextoCanvas.restore();
  }

  /**
   * Devuelve una etiqueta corta para marcar visualmente las 4 esquinas clave en el canvas.
   */
  function obtenerEtiquetaEsquinaCanvas(indice) {
    if (indice === CapaFisica.INDICE_REFERENCIA_BLANCO) return "B(1)";
    if (indice === CapaFisica.INDICE_REFERENCIA_NEGRO) return "N(0)";
    if (indice === CapaFisica.INDICE_BIT_SECUENCIA) return "SEQ";
    if (indice === CapaFisica.INDICE_BIT_PARIDAD) return "PAR";
    return "";
  }

  // ==========================================================================
  // 7. ACTUALIZACIÓN DE ESTADOS, BARRA DE PROGRESO, LOG Y TELEMETRÍA
  // ==========================================================================

  /**
   * Actualiza la insignia de estado del Emisor con el color adecuado.
   */
  function actualizarBadgeEstadoEmisor(codigoEstado, textoVisible) {
    dom.badgeEstadoEmisor.textContent = textoVisible;
    dom.badgeEstadoEmisor.className = "badge-estado";

    if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.REPOSO) {
      dom.badgeEstadoEmisor.classList.add("estado-reposo");
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.ESPERANDO_ACK) {
      dom.badgeEstadoEmisor.classList.add("estado-espera-ack");
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.RETRANSMITIENDO) {
      dom.badgeEstadoEmisor.classList.add("estado-retransmitiendo");
    } else if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.COMPLETADO) {
      dom.badgeEstadoEmisor.classList.add("estado-completado");
    } else {
      dom.badgeEstadoEmisor.classList.add("estado-activo");
    }
  }

  /**
   * Actualiza la insignia de estado del Receptor.
   */
  function actualizarBadgeEstadoReceptor(codigoEstado, textoVisible) {
    dom.badgeEstadoReceptor.textContent = textoVisible;
    dom.badgeEstadoReceptor.className = "badge-estado";

    if (codigoEstado === CapaEnlace.ESTADOS_RECEPTOR.RECIBIENDO) {
      dom.badgeEstadoReceptor.classList.add("estado-activo");
    } else {
      dom.badgeEstadoReceptor.classList.add("estado-reposo");
    }
  }

  /**
   * Actualiza la barra de progreso y el contador de tramas del Emisor.
   */
  function actualizarBarraProgresoEmisor(tramasCompletadas, totalTramas, descripcion) {
    let porcentaje = 0;
    if (totalTramas > 0) {
      porcentaje = Math.min(100, Math.round((tramasCompletadas / totalTramas) * 100));
    }

    dom.textoProgresoEmisor.textContent = descripcion;
    dom.porcentajeProgresoEmisor.textContent = `${porcentaje}%`;
    dom.barraProgresoRelleno.style.width = `${porcentaje}%`;
    dom.barraProgresoAria.setAttribute("aria-valuenow", String(porcentaje));
  }

  /**
   * Añade una línea con hora exacta al Log de Eventos y la guarda para el CSV.
   */
  function registrarEventoLog(origen, mensaje, tipo) {
    const ahora = new Date();
    const horaTexto = ahora.toTimeString().slice(0, 8);
    const tipoValido = tipo || "info";

    // Guardamos en memoria para el informe CSV
    historialEventosCsv.push({
      hora: horaTexto,
      origen: origen,
      tipo: tipoValido.toUpperCase(),
      mensaje: mensaje
    });

    // Creamos el elemento visual en el contenedor de log
    const linea = document.createElement("div");
    linea.className = `linea-log log-${tipoValido}`;

    const spanHora = document.createElement("span");
    spanHora.className = "log-hora";
    spanHora.textContent = horaTexto;

    const spanOrigen = document.createElement("span");
    spanOrigen.className = "log-origen";
    spanOrigen.textContent = `[${origen}]`;

    const spanTexto = document.createElement("span");
    spanTexto.textContent = mensaje;

    linea.appendChild(spanHora);
    linea.appendChild(spanOrigen);
    linea.appendChild(spanTexto);

    dom.contenedorLog.appendChild(linea);

    // Mantenemos un máximo razonable de 200 líneas visibles en pantalla
    while (dom.contenedorLog.children.length > 200) {
      dom.contenedorLog.removeChild(dom.contenedorLog.firstChild);
    }

    // Desplazamiento automático al último evento
    dom.contenedorLog.scrollTop = dom.contenedorLog.scrollHeight;
  }

  /**
   * Actualiza los contadores numéricos de telemetría de Capa de Enlace y rendimiento.
   */
  function actualizarPanelTelemetria() {
    dom.metricaPulso.textContent = `${gestorEmisor.tiempoPulsoMs} ms`;
    dom.metricaVelocidad.textContent = `${ultimaVelocidadUtilBps.toFixed(2)} bps`;
    dom.metricaTramasEnviadas.textContent = String(gestorEmisor.tramasEnviadas);
    dom.metricaTramasRecibidas.textContent = String(gestorReceptor.tramasRecibidasOk);
    dom.metricaTramasCorruptas.textContent = String(gestorReceptor.tramasCorruptasDescartadas);
    dom.metricaRetransmisiones.textContent = String(gestorEmisor.retransmisiones);
    actualizarMetricasBrilloDom();
  }

  /**
   * Actualiza en pantalla los tres indicadores de autocalibración de brillo (0-255).
   */
  function actualizarMetricasBrilloDom() {
    if (ultimaTelemetriaFisica.brilloBlanco === null) {
      dom.metricaBrilloBlanco.textContent = "---";
      dom.metricaBrilloNegro.textContent = "---";
      dom.metricaUmbral.textContent = "---";
      return;
    }

    dom.metricaBrilloBlanco.textContent = ultimaTelemetriaFisica.brilloBlanco.toFixed(1);
    dom.metricaBrilloNegro.textContent = ultimaTelemetriaFisica.brilloNegro.toFixed(1);
    dom.metricaUmbral.textContent = ultimaTelemetriaFisica.umbral.toFixed(1);
  }

  // ==========================================================================
  // 8. EXPORTACIÓN DEL INFORME DE TELEMETRÍA A ARCHIVO (.CSV)
  // ==========================================================================

  /**
   * Escapa correctamente un campo de texto para cumplir el estándar RFC 4180 de CSV.
   */
  function escaparCampoCsv(valor) {
    const texto = String(valor === null || valor === undefined ? "" : valor);
    if (texto.includes(",") || texto.includes('"') || texto.includes("\n")) {
      return `"${texto.replace(/"/g, '""')}"`;
    }
    return texto;
  }

  /**
   * Genera y descarga un archivo .CSV completo con todas las métricas exigidas
   * para la defensa académica + el registro cronológico de eventos de red.
   */
  function descargarInformeCSV() {
    const fechaIso = new Date().toISOString();
    const modoProtocolo = gestorEmisor.modoSimplex
      ? "Modo sin ACK (Simplex)"
      : "Stop-and-Wait ARQ (con ACK)";

    const brilloBlancoTxt =
      ultimaTelemetriaFisica.brilloBlanco !== null
        ? ultimaTelemetriaFisica.brilloBlanco.toFixed(2)
        : "N/A";
    const brilloNegroTxt =
      ultimaTelemetriaFisica.brilloNegro !== null
        ? ultimaTelemetriaFisica.brilloNegro.toFixed(2)
        : "N/A";
    const umbralTxt =
      ultimaTelemetriaFisica.umbral !== null
        ? ultimaTelemetriaFisica.umbral.toFixed(2)
        : "N/A";

    const filas = [];

    // Sección 1: Resumen de Telemetría
    filas.push(["=== INFORME DE TELEMETRIA LI-FI VISUAL (BLANCO Y NEGRO) ===", ""]);
    filas.push(["Fecha y hora de exportacion", fechaIso]);
    filas.push(["Protocolo de Capa de Enlace", modoProtocolo]);
    filas.push(["Tiempo por pulso (ms)", gestorEmisor.tiempoPulsoMs]);
    filas.push(["Timeout ACK configurado (ms)", gestorEmisor.timeoutAckMs]);
    filas.push(["Velocidad real alcanzada (bps utiles)", ultimaVelocidadUtilBps.toFixed(2)]);
    filas.push(["Tramas enviadas", gestorEmisor.tramasEnviadas]);
    filas.push(["Tramas recibidas correctamente", gestorReceptor.tramasRecibidasOk]);
    filas.push(["Tramas corruptas descartadas por bit de paridad", gestorReceptor.tramasCorruptasDescartadas]);
    filas.push(["Retransmisiones realizadas", gestorEmisor.retransmisiones]);
    filas.push(["Brillo Blanco de referencia - Celda 0 (0-255)", brilloBlancoTxt]);
    filas.push(["Brillo Negro de referencia - Celda 12 (0-255)", brilloNegroTxt]);
    filas.push(["Umbral dinamico calculado (0-255)", umbralTxt]);
    filas.push(["Mensaje decodificado actual", dom.salidaMensajeRecibido.value]);
    filas.push([]);

    // Sección 2: Log cronológico de eventos
    filas.push(["=== REGISTRO CRONOLOGICO DE EVENTOS ===", "", "", ""]);
    filas.push(["Hora", "Origen", "Nivel", "Descripcion"]);

    for (let i = 0; i < historialEventosCsv.length; i++) {
      const evento = historialEventosCsv[i];
      filas.push([evento.hora, evento.origen, evento.tipo, evento.mensaje]);
    }

    // Construimos el contenido CSV con BOM UTF-8 (\uFEFF) para que Excel muestre bien tildes y ñ
    const contenidoCsv =
      "\uFEFF" +
      filas
        .map(function (fila) {
          return fila.map(escaparCampoCsv).join(",");
        })
        .join("\r\n");

    const blob = new Blob([contenidoCsv], { type: "text/csv;charset=utf-8;" });
    const urlDescarga = URL.createObjectURL(blob);

    const nombreArchivo = `informe_lifi_${fechaIso.slice(0, 19).replace(/[:T]/g, "-")}.csv`;
    const enlaceDescarga = document.createElement("a");
    enlaceDescarga.href = urlDescarga;
    enlaceDescarga.download = nombreArchivo;
    document.body.appendChild(enlaceDescarga);
    enlaceDescarga.click();
    document.body.removeChild(enlaceDescarga);

    // Liberamos el objeto temporal de memoria
    setTimeout(function () {
      URL.revokeObjectURL(urlDescarga);
    }, 1000);

    registrarEventoLog("TELEMETRÍA", `Informe CSV exportado como "${nombreArchivo}".`, "exito");
  }

  // ==========================================================================
  // 9. ASIGNACIÓN DE EVENTOS DE INTERFAZ Y ARRANQUE INICIAL
  // ==========================================================================

  function iniciarEnvioDesdeInterfaz() {
    const texto = dom.entradaMensaje.value.trim();
    if (texto.length === 0) {
      registrarEventoLog("EMISOR", "Introduce algún texto antes de enviar.", "aviso");
      return;
    }

    // Aviso útil si estamos en Stop-and-Wait y el usuario olvidó encender su webcam para leer ACKs
    if (!gestorEmisor.modoSimplex && flujoWebcamActivo === null) {
      registrarEventoLog(
        "AVISO",
        "La webcam local está apagada: actívala para que el Emisor pueda detectar los ACK del otro portátil (o activa 'Modo sin ACK').",
        "aviso"
      );
    }

    const iniciado = gestorEmisor.iniciarTransmision(texto);
    if (iniciado) {
      dom.botonEnviar.disabled = true;
      dom.botonDetener.disabled = false;
      dom.entradaMensaje.disabled = true;
    }
  }

  function configurarEventosInterfaz() {
    // Botones de transmisión del Emisor
    dom.botonEnviar.addEventListener("click", iniciarEnvioDesdeInterfaz);
    dom.botonDetener.addEventListener("click", function () {
      gestorEmisor.detenerTransmision();
    });

    dom.entradaMensaje.addEventListener("keydown", function (evento) {
      if (evento.key === "Enter" && !dom.botonEnviar.disabled) {
        iniciarEnvioDesdeInterfaz();
      }
    });

    // Deslizador de tiempo por pulso (150 ms - 1000 ms)
    dom.deslizadorPulso.addEventListener("input", function () {
      const pulsoMs = Number(dom.deslizadorPulso.value);
      dom.valorPulso.textContent = `${pulsoMs} ms`;
      gestorEmisor.establecerTiempoPulso(pulsoMs);
      gestorReceptor.establecerTiempoPulsoReferencia(pulsoMs);
      actualizarPanelTelemetria();
    });

    // Deslizador de timeout ACK (800 ms - 4000 ms)
    dom.deslizadorTimeout.addEventListener("input", function () {
      const timeoutMs = Number(dom.deslizadorTimeout.value);
      dom.valorTimeout.textContent = `${timeoutMs} ms`;
      gestorEmisor.establecerTimeoutAck(timeoutMs);
      gestorReceptor.establecerTimeoutAckReferencia(timeoutMs);
    });

    // Interruptor "Modo sin ACK (Simplex)"
    dom.interruptorSimplex.addEventListener("change", function () {
      const modoSimplexActivo = dom.interruptorSimplex.checked;
      gestorEmisor.establecerModoSimplex(modoSimplexActivo);
      gestorReceptor.establecerModoSimplex(modoSimplexActivo);

      registrarEventoLog(
        "PROTOCOLO",
        modoSimplexActivo
          ? "Activado Modo sin ACK (Simplex): envío rápido unidireccional sin confirmación."
          : "Activado Protocolo Stop-and-Wait ARQ: espera confirmación óptica ACK por cada trama.",
        "info"
      );
    });

    // Controles de la webcam y guía de alineación
    dom.botonCamara.addEventListener("click", alternarWebcam);

    dom.deslizadorTamanoGuia.addEventListener("input", function () {
      dom.valorTamanoGuia.textContent = `${dom.deslizadorTamanoGuia.value}%`;
    });

    // Limpieza de texto decodificado y log
    dom.botonLimpiarRecibido.addEventListener("click", function () {
      gestorReceptor.limpiarRecepcionActual();
      registrarEventoLog("RECEPTOR", "Caja de texto decodificado limpiada.", "info");
    });

    dom.botonLimpiarLog.addEventListener("click", function () {
      dom.contenedorLog.innerHTML = "";
      historialEventosCsv.length = 0;
      registrarEventoLog("SISTEMA", "Log de eventos reiniciado.", "info");
    });

    // Controles de Telemetría y Exportación CSV
    dom.botonReiniciarMetricas.addEventListener("click", function () {
      gestorEmisor.reiniciarMetricas();
      gestorReceptor.reiniciarMetricas();
      ultimaVelocidadUtilBps = 0;
      actualizarPanelTelemetria();
      registrarEventoLog("TELEMETRÍA", "Contadores de telemetría puestos a cero.", "info");
    });

    dom.botonDescargarCsv.addEventListener("click", descargarInformeCSV);
  }

  // Arranque de la aplicación cuando el DOM está listo
  inicializarMatrizEmisor();
  configurarEventosInterfaz();
  actualizarPanelTelemetria();
})();
