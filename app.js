/* ============================================================================
   ARCHIVO: app.js
   CAPA DE APLICACIÓN E INTERFAZ MINIMALISTA

   PROPÓSITO:
   Conecta el HTML minimalista con CapaFisica y CapaEnlace:
   1. Genera y pinta las 16 celdas Blanco/Negro de la matriz 4x4 del Emisor.
   2. Activa la webcam en <video>, muestrea los 16 puntos en un canvas oculto
      y dibuja la cuadrícula de alineación (verde = 1, rojo = 0) en <canvas>.
   3. Dispara el destello blanco ACK (400 ms) mediante clase CSS en <body>.
   4. Actualiza las 3 métricas en línea (Bits/s, Errores, Reenvíos) y exporta CSV.
   ============================================================================ */

(function () {
  "use strict";

  const CapaFisica = window.CapaFisica;
  const CapaEnlace = window.CapaEnlace;

  /** Tamaño relativo de la cuadrícula de lectura respecto al lado menor del vídeo. */
  const PORCENTAJE_GUIA_LECTURA = 68;

  // ==========================================================================
  // 1. REFERENCIAS DIRECTAS AL DOM MINIMALISTA
  // ==========================================================================
  const matrizEmisor = document.getElementById("matriz-emisor");
  const estadoEmisor = document.getElementById("estado-emisor");
  const entradaMensaje = document.getElementById("entrada-mensaje");
  const botonEnviar = document.getElementById("boton-enviar");
  const deslizadorPulso = document.getElementById("deslizador-pulso");
  const valorPulso = document.getElementById("valor-pulso");

  const visorCamara = document.getElementById("visor-camara");
  const videoWebcam = document.getElementById("video-webcam");
  const canvasGuia = document.getElementById("canvas-receptor");
  const textoRecibido = document.getElementById("texto-recibido");
  const metricaVelocidad = document.getElementById("metrica-velocidad");
  const metricaErrores = document.getElementById("metrica-errores");
  const metricaReenvios = document.getElementById("metrica-reenvios");
  const botonCsv = document.getElementById("boton-csv");

  const ctxGuia = canvasGuia.getContext("2d");

  // Canvas interno fuera del DOM para muestrear los píxeles limpios del <video>
  const canvasMuestreo = document.createElement("canvas");
  const ctxMuestreo = canvasMuestreo.getContext("2d", { willReadFrequently: true });

  // ==========================================================================
  // 2. ESTADO DE LA INTERFAZ Y TELEMETRÍA
  // ==========================================================================
  const celdasMatriz = [];
  let camaraActiva = false;
  let temporizadorAck = null;
  let ultimaVelocidadBps = 0;

  // Últimos valores físicos de autocalibración (incluidos en el informe CSV)
  const calibracionFisica = {
    brilloBlanco: null,
    brilloNegro: null,
    umbral: null
  };

  // ==========================================================================
  // 3. INSTANCIAS DE CAPA DE ENLACE (EMISOR Y RECEPTOR)
  // ==========================================================================
  const gestorEmisor = new CapaEnlace.GestorEmisorStopAndWait({
    onPintarMatriz: pintarMatrizEmisor,
    onCambiarEstado: actualizarEstadoEmisor,
    onActualizarTelemetria: function () {
      if (gestorEmisor.velocidadUtilBps > 0) {
        ultimaVelocidadBps = gestorEmisor.velocidadUtilBps;
      }
      actualizarMetricasDom();
    },
    onFinalizar: function () {
      botonEnviar.textContent = "Enviar";
      entradaMensaje.disabled = false;
    }
  });

  const gestorReceptor = new CapaEnlace.GestorReceptorStopAndWait({
    onActualizarMensaje: function (texto) {
      textoRecibido.textContent = texto;
    },
    onEnviarAck: mostrarDestelloAck,
    onActualizarTelemetria: function () {
      if (gestorReceptor.velocidadRecepcionBps > 0) {
        ultimaVelocidadBps = gestorReceptor.velocidadRecepcionBps;
      }
      actualizarMetricasDom();
    }
  });

  // ==========================================================================
  // 4. MATRIZ ÓPTICA 4x4 DEL EMISOR (BLANCO #FFFFFF / NEGRO #000000)
  // ==========================================================================

  /** Crea las 16 celdas de la matriz y muestra el patrón inicial REPOSO. */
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

  /** Aplica el arreglo de 16 bits (0=negro, 1=blanco) sobre las celdas. */
  function pintarMatrizEmisor(bits16) {
    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      celdasMatriz[i].className = bits16[i] === 1 ? "celda-bit-1" : "celda-bit-0";
    }
  }

  /** Actualiza la etiqueta corta de estado y su atributo semántico para CSS. */
  function actualizarEstadoEmisor(codigoEstado, textoCorto) {
    estadoEmisor.textContent = textoCorto;

    if (codigoEstado === CapaEnlace.ESTADOS_EMISOR.ESPERANDO_ACK) {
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

  /** Muestra el cuadrado blanco brillante ACK durante 400 ms usando CSS puro. */
  function mostrarDestelloAck(duracionMs) {
    if (temporizadorAck !== null) {
      clearTimeout(temporizadorAck);
    }
    document.body.classList.add("ack-activo");
    temporizadorAck = setTimeout(function () {
      document.body.classList.remove("ack-activo");
      temporizadorAck = null;
    }, duracionMs || CapaEnlace.DURACION_ACK_MS);
  }

  // ==========================================================================
  // 5. WEBCAM, LECTURA DE BRILLOS Y CUADRÍCULA SUPERPUESTA EN <canvas>
  // ==========================================================================

  /** Dibuja un aviso limpio en el canvas cuando la cámara todavía no está activa. */
  function dibujarAvisoCamara(mensaje) {
    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);
    ctxGuia.fillStyle = "rgba(255, 255, 255, 0.55)";
    ctxGuia.font = "500 15px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctxGuia.textAlign = "center";
    ctxGuia.textBaseline = "middle";
    ctxGuia.fillText(mensaje, canvasGuia.width / 2, canvasGuia.height / 2);
  }

  /** Solicita acceso a la webcam con getUserMedia() y arranca el bucle de lectura. */
  async function activarWebcam() {
    if (camaraActiva) {
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      dibujarAvisoCamara("Requiere HTTPS o localhost para usar la webcam");
      return;
    }

    try {
      const flujo = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });

      videoWebcam.srcObject = flujo;
      await videoWebcam.play();

      const ancho = videoWebcam.videoWidth || 640;
      const alto = videoWebcam.videoHeight || 480;

      canvasGuia.width = ancho;
      canvasGuia.height = alto;
      canvasMuestreo.width = ancho;
      canvasMuestreo.height = alto;
      visorCamara.style.aspectRatio = `${ancho} / ${alto}`;

      camaraActiva = true;
      requestAnimationFrame(bucleLecturaOptica);
    } catch (error) {
      dibujarAvisoCamara("Haz clic aquí para permitir acceso a la webcam");
    }
  }

  /**
   * Bucle continuo (~30-60 FPS):
   * 1) Copia el fotograma del <video> en el canvas interno de muestreo.
   * 2) Lee los 16 brillos y calcula el umbral dinámico Blanco/Negro (Capa Física).
   * 3) Entrega la lectura al Receptor y el brillo central al Emisor (Capa de Enlace).
   * 4) Dibuja únicamente la cuadrícula y los 16 puntos verde (1) / rojo (0) en <canvas>.
   */
  function bucleLecturaOptica(ahoraMs) {
    if (!camaraActiva) {
      return;
    }

    const ancho = canvasMuestreo.width;
    const alto = canvasMuestreo.height;

    ctxMuestreo.drawImage(videoWebcam, 0, 0, ancho, alto);

    const geometria = CapaFisica.calcularCoordenadasCuadricula(ancho, alto, PORCENTAJE_GUIA_LECTURA);
    const brillos = CapaFisica.leerBrillosMatriz4x4(ctxMuestreo, ancho, alto, geometria);
    const lectura = CapaFisica.decodificarMatrizDesdeBrillos(brillos);

    calibracionFisica.brilloBlanco = lectura.brilloBlanco;
    calibracionFisica.brilloNegro = lectura.brilloNegro;
    calibracionFisica.umbral = lectura.umbral;

    // Detección de ACK en el Emisor + decodificación de tramas en el Receptor
    const brilloCentral = CapaFisica.calcularBrilloZonaCentral(ctxMuestreo, ancho, alto);
    gestorEmisor.notificarBrilloCentralWebcam(brilloCentral);
    gestorReceptor.procesarLecturaMatriz(lectura, ahoraMs);

    // Superposición limpia sobre el <video>
    dibujarCuadriculaAlineacion(geometria, lectura);

    requestAnimationFrame(bucleLecturaOptica);
  }

  /** Dibuja sobre el canvas transparente la rejilla 4x4 y puntos verde (1) / rojo (0). */
  function dibujarCuadriculaAlineacion(geometria, lectura) {
    const x0 = geometria.origenX;
    const y0 = geometria.origenY;
    const lado = geometria.ladoCuadricula;
    const paso = geometria.tamanoCelda;

    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);

    // Marco exterior (cian si hay contraste válido, gris tenue si aún no está alineado)
    ctxGuia.strokeStyle = lectura.senalValida
      ? "rgba(56, 189, 248, 0.9)"
      : "rgba(255, 255, 255, 0.35)";
    ctxGuia.lineWidth = 1.5;
    ctxGuia.strokeRect(x0, y0, lado, lado);

    // Líneas internas de la cuadrícula 4x4
    ctxGuia.strokeStyle = "rgba(255, 255, 255, 0.25)";
    ctxGuia.lineWidth = 1;
    ctxGuia.beginPath();
    for (let i = 1; i < CapaFisica.TAMANO_MATRIZ; i++) {
      ctxGuia.moveTo(x0 + i * paso, y0);
      ctxGuia.lineTo(x0 + i * paso, y0 + lado);
      ctxGuia.moveTo(x0, y0 + i * paso);
      ctxGuia.lineTo(x0 + lado, y0 + i * paso);
    }
    ctxGuia.stroke();

    // 16 puntos de lectura: verde = 1 (blanco), rojo = 0 (negro)
    for (let i = 0; i < geometria.centrosCeldas.length; i++) {
      const punto = geometria.centrosCeldas[i];
      const bit = lectura.bitsMatriz[i];

      ctxGuia.beginPath();
      ctxGuia.arc(punto.x, punto.y, 5.5, 0, Math.PI * 2);
      ctxGuia.fillStyle = bit === 1 ? "#30d158" : "#ff453a";
      ctxGuia.fill();
      ctxGuia.lineWidth = 1.5;
      ctxGuia.strokeStyle = "#000000";
      ctxGuia.stroke();
    }

    // Marcas mínimas en las 4 esquinas de referencia y control
    ctxGuia.font = "600 10px ui-monospace, SFMono-Regular, Consolas, monospace";
    ctxGuia.fillStyle = "rgba(255, 255, 255, 0.78)";
    ctxGuia.textAlign = "left";
    ctxGuia.textBaseline = "top";
    ctxGuia.fillText("B", x0 + 5, y0 + 5);
    ctxGuia.fillText("SEQ", x0 + 3 * paso + 5, y0 + 5);
    ctxGuia.fillText("N", x0 + 5, y0 + 3 * paso + 5);
    ctxGuia.fillText("PAR", x0 + 3 * paso + 5, y0 + 3 * paso + 5);
  }

  // ==========================================================================
  // 6. TELEMETRÍA EN LÍNEA Y DESCARGA DE INFORME (.CSV)
  // ==========================================================================

  /** Refresca las 3 métricas en línea: Bits/s, Errores y Reenvíos. */
  function actualizarMetricasDom() {
    metricaVelocidad.textContent = ultimaVelocidadBps.toFixed(1);
    metricaErrores.textContent = String(gestorReceptor.tramasCorruptasDescartadas);
    metricaReenvios.textContent = String(gestorEmisor.retransmisiones);
  }

  /** Genera y descarga el informe completo en formato CSV (compatible con Excel). */
  function descargarInformeCsv() {
    const fecha = new Date().toISOString();
    const blanco = calibracionFisica.brilloBlanco !== null ? calibracionFisica.brilloBlanco.toFixed(1) : "N/A";
    const negro = calibracionFisica.brilloNegro !== null ? calibracionFisica.brilloNegro.toFixed(1) : "N/A";
    const umbral = calibracionFisica.umbral !== null ? calibracionFisica.umbral.toFixed(1) : "N/A";
    const textoLimpio = (textoRecibido.textContent || "").replace(/"/g, '""');

    const filas = [
      ["Metrica", "Valor"],
      ["Fecha", fecha],
      ["Tiempo por pulso (ms)", gestorEmisor.tiempoPulsoMs],
      ["Velocidad util real (Bits/s)", ultimaVelocidadBps.toFixed(2)],
      ["Tramas enviadas", gestorEmisor.tramasEnviadas],
      ["Tramas recibidas correctamente", gestorReceptor.tramasRecibidasOk],
      ["Errores descartados por paridad", gestorReceptor.tramasCorruptasDescartadas],
      ["Reenvios (Retransmisiones ARQ)", gestorEmisor.retransmisiones],
      ["Brillo Blanco referencia - Celda 0 (0-255)", blanco],
      ["Brillo Negro referencia - Celda 12 (0-255)", negro],
      ["Umbral dinamico calculado (0-255)", umbral],
      ["Mensaje recibido", `"${textoLimpio}"`]
    ];

    const contenido = "\uFEFF" + filas.map((f) => f.join(",")).join("\r\n");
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
  // 7. EVENTOS DE USUARIO Y ARRANQUE
  // ==========================================================================

  function alternarEnvio() {
    if (gestorEmisor.estaTransmitiendo()) {
      gestorEmisor.detenerTransmision();
      return;
    }

    const texto = entradaMensaje.value.trim();
    if (texto.length === 0) {
      return;
    }

    if (gestorEmisor.iniciarTransmision(texto)) {
      botonEnviar.textContent = "Detener";
      entradaMensaje.disabled = true;
    }
  }

  botonEnviar.addEventListener("click", alternarEnvio);
  entradaMensaje.addEventListener("keydown", function (evento) {
    if (evento.key === "Enter" && !gestorEmisor.estaTransmitiendo()) {
      alternarEnvio();
    }
  });

  deslizadorPulso.addEventListener("input", function () {
    const ms = Number(deslizadorPulso.value);
    valorPulso.textContent = `${ms} ms`;
    gestorEmisor.establecerTiempoPulso(ms);
    gestorReceptor.establecerTiempoPulsoReferencia(ms);
  });

  visorCamara.addEventListener("click", activarWebcam);
  botonCsv.addEventListener("click", descargarInformeCsv);

  // Arranque inicial
  inicializarMatriz();
  actualizarMetricasDom();
  dibujarAvisoCamara("Haz clic para activar la webcam");
  activarWebcam();
})();
