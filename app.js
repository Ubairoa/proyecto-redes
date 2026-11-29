/* ============================================================================
   ARCHIVO: app.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA DE APLICACIÓN E INTERFAZ DE USUARIO

   PROPÓSITO DEL ARCHIVO:
   Orquesta la interfaz optimizada para dos portátiles enfrentados conectando
   los controles del DOM con CapaFisica y CapaEnlace:
   1. Selector de rol superior: Modo Emisor, Modo Receptor y Modo Ambos.
   2. Panel Emisor: pinta la matriz 4x4 (Blanco #FFFFFF / Negro #000000),
      permite ajustar su tamaño (150px a 85vh), la velocidad de pulso
      (150 ms a 1500 ms, defecto 500 ms) y elegir Simplex o Stop-and-Wait ARQ.
   3. Panel Receptor: captura la webcam con getUserMedia(), soporta inversión
      horizontal ("Voltear cámara (Espejo)"), superpone los 16 puntos de lectura
      (borde negro y centro verde=1 / rojo=0) y permite calibrar la rejilla con
      el ratón mediante 3 deslizadores (Tamaño 20%-95%, Posición X, Posición Y).
   4. Telemetría en línea (Bits/s, Errores, Reenvíos) y exportación a CSV.
   ============================================================================ */

(function () {
  "use strict";

  const CapaFisica = window.CapaFisica;
  const CapaEnlace = window.CapaEnlace;

  // ==========================================================================
  // 1. REFERENCIAS DIRECTAS A LOS ELEMENTOS DEL DOM
  // ==========================================================================
  const botonesRol = document.querySelectorAll("#selector-rol button");

  // Emisor
  const matrizEmisor = document.getElementById("matriz-emisor");
  const estadoEmisor = document.getElementById("estado-emisor");
  const formularioEmisor = document.getElementById("controles-emisor");
  const entradaMensaje = document.getElementById("entrada-mensaje");
  const botonEnviar = document.getElementById("boton-enviar");
  const deslizadorPulso = document.getElementById("deslizador-pulso");
  const valorPulso = document.getElementById("valor-pulso");
  const deslizadorTamanoMatriz = document.getElementById("deslizador-tamano-matriz");
  const valorTamanoMatriz = document.getElementById("valor-tamano-matriz");
  const checkboxSimplex = document.getElementById("modo-simplex");

  // Receptor
  const botonEspejo = document.getElementById("boton-espejo");
  const botonCsv = document.getElementById("boton-csv");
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

  const ctxGuia = canvasGuia.getContext("2d");

  // Canvas oculto fuera del DOM para muestrear los píxeles limpios del <video>
  const canvasMuestreo = document.createElement("canvas");
  const ctxMuestreo = canvasMuestreo.getContext("2d", { willReadFrequently: true });

  // ==========================================================================
  // 2. ESTADO DE INTERFAZ Y CALIBRACIÓN EN MEMORIA
  // ==========================================================================
  const celdasMatriz = [];
  let camaraActiva = false;
  let espejoActivo = false;
  let temporizadorAck = null;
  let ultimaVelocidadBps = 0;

  // Parámetros ajustables de la rejilla receptora (sin mover el portátil)
  const ajusteRejilla = {
    tamanoPorcentaje: 65,
    posicionX: 0,
    posicionY: 0
  };

  // Últimos valores de autocalibración física para incluir en el informe CSV
  const calibracionFisica = {
    brilloBlanco: null,
    brilloNegro: null,
    umbral: null
  };

  // ==========================================================================
  // 3. INSTANCIACIÓN DE CAPA DE ENLACE (EMISOR Y RECEPTOR)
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
      checkboxSimplex.disabled = false;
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
  // 4. SELECTOR DE ROL (MODO EMISOR / MODO RECEPTOR / MODO AMBOS)
  // ==========================================================================

  /**
   * Cambia el rol visible de la interfaz mediante el atributo `data-rol` en <body>.
   *
   * ENTRADAS:
   * - nuevoRol (string): "emisor", "receptor" o "ambos".
   */
  function seleccionarRol(nuevoRol) {
    document.body.dataset.rol = nuevoRol;

    for (let i = 0; i < botonesRol.length; i++) {
      const boton = botonesRol[i];
      const activo = boton.dataset.rol === nuevoRol;
      boton.setAttribute("aria-pressed", String(activo));
    }

    // Si el usuario entra a Receptor o Ambos y la cámara aún no arrancó, la activamos
    if (nuevoRol !== "emisor" && !camaraActiva) {
      activarWebcam();
    }
  }

  // ==========================================================================
  // 5. MATRIZ ÓPTICA 4x4 DEL EMISOR Y TAMAÑO REGULABLE (150px a 85vh)
  // ==========================================================================

  /** Crea las 16 celdas de la matriz 4x4 y pinta el estado inicial REPOSO. */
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

  /** Actualiza instantáneamente las 16 celdas: 1 = Blanco (#FFFFFF), 0 = Negro (#000000). */
  function pintarMatrizEmisor(bits16) {
    for (let i = 0; i < CapaFisica.TOTAL_CELDAS; i++) {
      celdasMatriz[i].className = bits16[i] === 1 ? "celda-bit-1" : "celda-bit-0";
    }
  }

  /**
   * Ajusta la variable CSS `--escala-matriz` (0 = 150px, 1 = 85vh) según el deslizador.
   */
  function actualizarTamanoMatriz() {
    const porcentaje = Number(deslizadorTamanoMatriz.value);
    const escala = porcentaje / 100;
    document.documentElement.style.setProperty("--escala-matriz", String(escala));

    if (porcentaje === 0) {
      valorTamanoMatriz.textContent = "150px";
    } else if (porcentaje === 100) {
      valorTamanoMatriz.textContent = "85vh";
    } else {
      const vhAproximado = Math.round(20 + escala * 65);
      valorTamanoMatriz.textContent = `${vhAproximado}vh`;
    }
  }

  /** Actualiza la etiqueta corta de estado y su color semántico. */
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

  /** Muestra el cuadrado blanco brillante ACK durante 350 ms mediante CSS puro. */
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
  // 6. WEBCAM, CORRECCIÓN ESPEJO Y REJILLA SUPERPUESTA AJUSTABLE (X, Y, TAMAÑO)
  // ==========================================================================

  /** Dibuja un aviso claro centrado sobre el canvas si la cámara no está encendida. */
  function dibujarAvisoCamara(mensaje) {
    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);
    ctxGuia.fillStyle = "rgba(255, 255, 255, 0.58)";
    ctxGuia.font = "500 15px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctxGuia.textAlign = "center";
    ctxGuia.textBaseline = "middle";
    ctxGuia.fillText(mensaje, canvasGuia.width / 2, canvasGuia.height / 2);
  }

  /** Solicita la webcam mediante getUserMedia() e inicia el bucle de lectura óptica. */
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
      dibujarAvisoCamara("Haz clic aquí para activar la webcam");
    }
  }

  /**
   * Bucle de visión artificial ejecutado en cada fotograma (~30-60 FPS):
   * 1) Dibuja el fotograma actual en el canvas interno (aplicando espejo si está activo).
   * 2) Calcula las 16 coordenadas usando Tamaño, Pos X y Pos Y actuales.
   * 3) Lee los 16 brillos y aplica autocalibración dinámica en CapaFisica.
   * 4) Entrega el brillo central al Emisor (ACK) y la lectura al Receptor (CapaEnlace).
   * 5) Dibuja en el canvas superpuesto la rejilla y los 16 puntos (borde negro,
   *    centro verde si lee 1 o rojo si lee 0).
   */
  function bucleLecturaOptica(ahoraMs) {
    if (!camaraActiva) {
      return;
    }

    const ancho = canvasMuestreo.width;
    const alto = canvasMuestreo.height;

    ctxMuestreo.save();
    if (espejoActivo) {
      ctxMuestreo.translate(ancho, 0);
      ctxMuestreo.scale(-1, 1);
    }
    ctxMuestreo.drawImage(videoWebcam, 0, 0, ancho, alto);
    ctxMuestreo.restore();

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

    const brilloCentral = CapaFisica.calcularBrilloZonaCentral(ctxMuestreo, ancho, alto);
    gestorEmisor.notificarBrilloCentralWebcam(brilloCentral);
    gestorReceptor.procesarLecturaMatriz(lectura, ahoraMs);

    dibujarRejillaSuperpuesta(geometria, lectura);

    requestAnimationFrame(bucleLecturaOptica);
  }

  /**
   * Pinta sobre el <canvas> transparente la cuadrícula 4x4 y los 16 puntos exactos
   * de lectura con borde negro y centro verde (1) o rojo (0).
   */
  function dibujarRejillaSuperpuesta(geometria, lectura) {
    const x0 = geometria.origenX;
    const y0 = geometria.origenY;
    const lado = geometria.ladoCuadricula;
    const paso = geometria.tamanoCelda;

    ctxGuia.clearRect(0, 0, canvasGuia.width, canvasGuia.height);

    // Marco exterior: verde brillante si las 4 esquinas de anclaje están bien encajadas
    ctxGuia.strokeStyle = lectura.senalValida
      ? "rgba(48, 209, 88, 0.95)"
      : "rgba(255, 255, 255, 0.4)";
    ctxGuia.lineWidth = lectura.senalValida ? 2 : 1.5;
    ctxGuia.strokeRect(x0, y0, lado, lado);

    // Divisiones internas de la rejilla 4x4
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

    // 16 puntos de lectura: borde negro y centro verde (1) o rojo (0)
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

    // Marcas compactas de las esquinas de anclaje, reloj y paridades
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
  // 7. TELEMETRÍA EN LÍNEA Y EXPORTACIÓN CSV
  // ==========================================================================

  /** Actualiza los 3 contadores en línea: Bits/s, Errores y Reenvíos. */
  function actualizarMetricasDom() {
    metricaVelocidad.textContent = ultimaVelocidadBps.toFixed(1);
    metricaErrores.textContent = String(gestorReceptor.tramasCorruptasDescartadas);
    metricaReenvios.textContent = String(gestorEmisor.retransmisiones);
  }

  /** Genera y descarga el informe experimental completo en formato .CSV (UTF-8 con BOM). */
  function descargarInformeCsv() {
    const fecha = new Date().toISOString();
    const modo = gestorEmisor.modoSimplex ? "Simplex (sin ACK)" : "Stop-and-Wait ARQ (con ACK)";
    const blanco = calibracionFisica.brilloBlanco !== null ? calibracionFisica.brilloBlanco.toFixed(1) : "N/A";
    const negro = calibracionFisica.brilloNegro !== null ? calibracionFisica.brilloNegro.toFixed(1) : "N/A";
    const umbral = calibracionFisica.umbral !== null ? calibracionFisica.umbral.toFixed(1) : "N/A";
    const textoLimpio = (textoRecibido.textContent || "").replace(/"/g, '""');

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
      ["Mensaje decodificado", `"${textoLimpio}"`]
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
  // 8. ASIGNACIÓN DE EVENTOS Y ARRANQUE INICIAL
  // ==========================================================================

  // Selector de rol superior
  for (let i = 0; i < botonesRol.length; i++) {
    botonesRol[i].addEventListener("click", function () {
      seleccionarRol(this.dataset.rol);
    });
  }

  // Formulario del Emisor (botón Enviar / Detener y tecla Enter)
  formularioEmisor.addEventListener("submit", function (evento) {
    evento.preventDefault();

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
      checkboxSimplex.disabled = true;
    }
  });

  // Deslizador de velocidad de pulso (150 ms a 1500 ms, defecto 500 ms)
  deslizadorPulso.addEventListener("input", function () {
    const ms = Number(deslizadorPulso.value);
    valorPulso.textContent = `${ms} ms`;
    gestorEmisor.establecerTiempoPulso(ms);
    gestorReceptor.establecerTiempoPulsoReferencia(ms);
  });

  // Deslizador de tamaño de matriz (150px hasta 85vh)
  deslizadorTamanoMatriz.addEventListener("input", actualizarTamanoMatriz);

  // Interruptor Simplex / Con ACK
  checkboxSimplex.addEventListener("change", function () {
    const esSimplex = checkboxSimplex.checked;
    gestorEmisor.establecerModoSimplex(esSimplex);
    gestorReceptor.establecerModoSimplex(esSimplex);
  });

  // Botón "Voltear cámara (Espejo)"
  botonEspejo.addEventListener("click", function () {
    espejoActivo = !espejoActivo;
    visorCamara.classList.toggle("espejo", espejoActivo);
    botonEspejo.setAttribute("aria-pressed", String(espejoActivo));
  });

  // 3 deslizadores de calibración fina de rejilla debajo del vídeo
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

  visorCamara.addEventListener("click", activarWebcam);
  botonCsv.addEventListener("click", descargarInformeCsv);

  // Inicialización de valores por defecto y arranque
  gestorEmisor.establecerTiempoPulso(Number(deslizadorPulso.value));
  gestorReceptor.establecerTiempoPulsoReferencia(Number(deslizadorPulso.value));
  gestorEmisor.establecerModoSimplex(checkboxSimplex.checked);
  gestorReceptor.establecerModoSimplex(checkboxSimplex.checked);

  inicializarMatriz();
  actualizarTamanoMatriz();
  actualizarMetricasDom();
  dibujarAvisoCamara("Haz clic para activar la webcam");
  activarWebcam();
})();
