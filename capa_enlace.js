/* ============================================================================
   ARCHIVO: capa_enlace.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 2 — CAPA DE ENLACE DE DATOS

   PROPÓSITO:
   Implementa el entramado en bloques de 12 bits, control de errores mediante
   Bit de Paridad Par (Celda 15), control de duplicados con Bit de Secuencia
   (Celda 3) y el protocolo Stop-and-Wait ARQ con ACK visual (400 ms) y
   retransmisión automática tras timeout (1500 ms).
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  const CapaFisica = ambitoGlobal.CapaFisica;

  // ==========================================================================
  // CONSTANTES DEL PROTOCOLO DE ENLACE
  // ==========================================================================
  const PATRON_REPOSO = "000000000000";
  const PATRON_INICIO_MENSAJE = "111111111111"; // Preámbulo: 12 unos durante 2 pulsos
  const PATRON_FIN_MENSAJE = "101010101010";    // Delimitador de fin de mensaje

  const PULSOS_PREAMBULO = 2;
  const DURACION_ACK_MS = 400;                  // Destello blanco brillante del Receptor
  const TIMEOUT_ACK_DEFECTO_MS = 1500;          // Espera máxima antes de retransmitir
  const TIEMPO_GUARDA_POST_ACK_MS = 460;        // Espera a que termine el destello ACK
  const UMBRAL_SALTO_BRILLO_ACK = 35;           // Subida brusca de brillo (0-255) = ACK
  const FOTOGRAMAS_ESTABILIDAD = 2;             // Evita leer fotogramas a medio refresco
  const MARGEN_REENVIO_ACK_MS = 150;            // Margen antes de re-confirmar duplicado
  const MAX_RETRANSMISIONES = 12;               // Límite de reintentos por seguridad

  const ESTADOS_EMISOR = {
    REPOSO: "REPOSO",
    ENVIANDO_PREAMBULO: "ENVIANDO_PREAMBULO",
    ENVIANDO_TRAMA: "ENVIANDO_TRAMA",
    ESPERANDO_ACK: "ESPERANDO_ACK",
    RETRANSMITIENDO: "RETRANSMITIENDO",
    ENVIANDO_FIN: "ENVIANDO_FIN",
    COMPLETADO: "COMPLETADO"
  };

  const ESTADOS_RECEPTOR = {
    REPOSO: "REPOSO",
    RECIBIENDO: "RECIBIENDO"
  };

  // ==========================================================================
  // 1. FUNCIONES PURAS: BLOQUES DE 12 BITS, PARIDAD PAR Y MATRIZ 4x4
  // ==========================================================================

  /**
   * Divide una cadena de bits ASCII en bloques exactos de 12 bits,
   * añadiendo ceros de relleno al final si hace falta.
   */
  function dividirBitsEnBloquesDe12(cadenaBits) {
    const tamano = CapaFisica.BITS_DATOS_POR_TRAMA;
    let bits = cadenaBits;
    const resto = bits.length % tamano;

    if (resto !== 0) {
      bits += "0".repeat(tamano - resto);
    }

    const bloques = [];
    for (let i = 0; i < bits.length; i += tamano) {
      bloques.push(bits.slice(i, i + tamano));
    }
    return bloques;
  }

  /**
   * Calcula el Bit de Paridad Par para 12 bits de datos:
   * devuelve 1 si el número de unos es impar y 0 si es par.
   */
  function calcularBitParidadPar(bitsDatos12) {
    let unos = 0;
    for (let i = 0; i < bitsDatos12.length; i++) {
      if (bitsDatos12[i] === "1") {
        unos++;
      }
    }
    return unos % 2 === 1 ? 1 : 0;
  }

  /**
   * Comprueba si los 12 bits recibidos cumplen la paridad par con la Celda 15.
   */
  function verificarBitParidad(bitsDatos12, bitParidadRecibido) {
    return calcularBitParidadPar(bitsDatos12) === bitParidadRecibido;
  }

  /**
   * Coloca los 12 bits de datos y los 4 bits fijos/control en la matriz 4x4:
   * Celda 0 = 1 (Blanco), Celda 12 = 0 (Negro), Celda 3 = Secuencia, Celda 15 = Paridad.
   */
  function construirMatriz4x4(bitsDatos12, bitSecuencia) {
    const matriz = new Array(CapaFisica.TOTAL_CELDAS).fill(0);

    matriz[CapaFisica.INDICE_REFERENCIA_BLANCO] = 1;
    matriz[CapaFisica.INDICE_REFERENCIA_NEGRO] = 0;
    matriz[CapaFisica.INDICE_BIT_SECUENCIA] = bitSecuencia;
    matriz[CapaFisica.INDICE_BIT_PARIDAD] = calcularBitParidadPar(bitsDatos12);

    for (let i = 0; i < CapaFisica.INDICES_CELDAS_DATOS.length; i++) {
      const celda = CapaFisica.INDICES_CELDAS_DATOS[i];
      matriz[celda] = bitsDatos12[i] === "1" ? 1 : 0;
    }

    return matriz;
  }

  /** Matriz en estado REPOSO (esquinas de calibración activas, 12 datos en negro). */
  function obtenerMatrizReposo() {
    return construirMatriz4x4(PATRON_REPOSO, 0);
  }

  /** Matriz de PREÁMBULO (12 datos en blanco, secuencia = 1). */
  function obtenerMatrizPreambulo() {
    return construirMatriz4x4(PATRON_INICIO_MENSAJE, 1);
  }

  /**
   * Convierte un texto en la lista ordenada de tramas de datos + trama FIN_MENSAJE.
   */
  function prepararTramasDesdeTexto(texto) {
    const bitsOriginales = CapaFisica.codificarTextoABits(texto);
    const bloques = dividirBitsEnBloquesDe12(bitsOriginales);
    const tramas = [];

    // El preámbulo usa secuencia 1 -> la primera trama empieza en 0
    let secuencia = 0;

    for (let i = 0; i < bloques.length; i++) {
      tramas.push({
        numeroTrama: i + 1,
        bitsDatos: bloques[i],
        bitSecuencia: secuencia,
        bitParidad: calcularBitParidadPar(bloques[i]),
        matriz16: construirMatriz4x4(bloques[i], secuencia),
        esFin: false
      });
      secuencia = secuencia === 0 ? 1 : 0;
    }

    // Trama final FIN_MENSAJE con el siguiente bit de secuencia
    tramas.push({
      numeroTrama: tramas.length + 1,
      bitsDatos: PATRON_FIN_MENSAJE,
      bitSecuencia: secuencia,
      bitParidad: calcularBitParidadPar(PATRON_FIN_MENSAJE),
      matriz16: construirMatriz4x4(PATRON_FIN_MENSAJE, secuencia),
      esFin: true
    });

    return {
      bitsOriginales: bitsOriginales,
      totalBitsUtiles: bitsOriginales.length,
      tramasDatos: bloques.length,
      tramas: tramas
    };
  }

  // ==========================================================================
  // 2. EMISOR STOP-AND-WAIT ARQ (CON SOPORTE OPCIONAL SIMPLEX)
  // ==========================================================================

  class GestorEmisorStopAndWait {
    constructor(callbacks) {
      this.onPintarMatriz = callbacks.onPintarMatriz || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onFinalizar = callbacks.onFinalizar || function () {};

      this.tiempoPulsoMs = 300;
      this.timeoutAckMs = TIMEOUT_ACK_DEFECTO_MS;
      this.modoSimplex = false;

      this.estado = ESTADOS_EMISOR.REPOSO;
      this.tramasPendientes = [];
      this.indiceActual = 0;
      this.totalTramasDatos = 0;
      this.totalBitsUtiles = 0;
      this.intentosTramaActual = 0;

      this.temporizadorPaso = null;
      this.temporizadorTimeout = null;

      // Detección de ACK por subida brusca de brillo central
      this.esperandoSubidaAck = false;
      this.brilloBaseContinuo = null;
      this.brilloBaseAck = null;

      // Métricas de telemetría
      this.tiempoInicioMs = 0;
      this.tramasEnviadas = 0;
      this.retransmisiones = 0;
      this.velocidadUtilBps = 0;
    }

    establecerTiempoPulso(ms) {
      this.tiempoPulsoMs = ms;
    }

    establecerTimeoutAck(ms) {
      this.timeoutAckMs = ms;
    }

    establecerModoSimplex(activado) {
      this.modoSimplex = Boolean(activado);
    }

    estaTransmitiendo() {
      return this.estado !== ESTADOS_EMISOR.REPOSO && this.estado !== ESTADOS_EMISOR.COMPLETADO;
    }

    estaEsperandoAck() {
      return this.estado === ESTADOS_EMISOR.ESPERANDO_ACK || this.estado === ESTADOS_EMISOR.RETRANSMITIENDO;
    }

    limpiarTemporizadores() {
      if (this.temporizadorPaso !== null) {
        clearTimeout(this.temporizadorPaso);
        this.temporizadorPaso = null;
      }
      if (this.temporizadorTimeout !== null) {
        clearTimeout(this.temporizadorTimeout);
        this.temporizadorTimeout = null;
      }
    }

    /** Inicia el envío: 2 pulsos de preámbulo + tramas de datos + FIN_MENSAJE. */
    iniciarTransmision(texto) {
      if (!texto || texto.length === 0) {
        return false;
      }

      this.limpiarTemporizadores();

      const paquete = prepararTramasDesdeTexto(texto);
      this.tramasPendientes = paquete.tramas;
      this.totalTramasDatos = paquete.tramasDatos;
      this.totalBitsUtiles = paquete.totalBitsUtiles;
      this.indiceActual = 0;
      this.intentosTramaActual = 0;
      this.tiempoInicioMs = performance.now();

      // Emitimos PREÁMBULO (12 celdas blancas) durante 2 pulsos
      this.estado = ESTADOS_EMISOR.ENVIANDO_PREAMBULO;
      this.onPintarMatriz(obtenerMatrizPreambulo());
      this.onCambiarEstado(this.estado, "PREÁMBULO");

      this.temporizadorPaso = setTimeout(() => {
        this.enviarTramaActual(false);
      }, this.tiempoPulsoMs * PULSOS_PREAMBULO);

      return true;
    }

    /** Muestra la trama actual en la matriz 4x4 y espera ACK (o avanza en Simplex). */
    enviarTramaActual(esRetransmision) {
      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.limpiarTemporizadores();

      const trama = this.tramasPendientes[this.indiceActual];
      this.tramasEnviadas++;

      if (esRetransmision) {
        this.retransmisiones++;
        this.intentosTramaActual++;
      } else {
        this.intentosTramaActual = 1;
      }

      this.onPintarMatriz(trama.matriz16);
      this.onActualizarTelemetria();

      const etiqueta = trama.esFin ? "FIN" : `${trama.numeroTrama}/${this.totalTramasDatos}`;

      // MODO SIMPLEX (sin confirmación ACK)
      if (this.modoSimplex) {
        this.estado = trama.esFin ? ESTADOS_EMISOR.ENVIANDO_FIN : ESTADOS_EMISOR.ENVIANDO_TRAMA;
        this.onCambiarEstado(this.estado, `ENVIANDO ${etiqueta}`);

        const espera = trama.esFin ? this.tiempoPulsoMs * 2 : this.tiempoPulsoMs;
        this.temporizadorPaso = setTimeout(() => {
          this.indiceActual++;
          this.enviarTramaActual(false);
        }, espera);
        return;
      }

      // MODO STOP-AND-WAIT ARQ (esperando destello blanco ACK)
      if (esRetransmision) {
        this.estado = ESTADOS_EMISOR.RETRANSMITIENDO;
        this.onCambiarEstado(this.estado, `REENVÍO ${etiqueta}`);
      } else {
        this.estado = ESTADOS_EMISOR.ESPERANDO_ACK;
        this.onCambiarEstado(this.estado, `ESPERANDO ACK ${etiqueta}`);
      }

      // Congelamos la referencia oscura previa para detectar el salto de brillo ACK
      this.esperandoSubidaAck = true;
      this.brilloBaseAck = this.brilloBaseContinuo;

      this.temporizadorTimeout = setTimeout(() => {
        this.esperandoSubidaAck = false;

        if (this.intentosTramaActual >= MAX_RETRANSMISIONES) {
          this.detenerTransmision();
          return;
        }

        this.enviarTramaActual(true);
      }, this.timeoutAckMs);
    }

    /**
     * Procesa el brillo central de la webcam del Emisor:
     * actualiza la base oscura en reposo y detecta el salto de brillo del ACK.
     */
    notificarBrilloCentralWebcam(brilloActual) {
      if (!this.esperandoSubidaAck || !this.estaEsperandoAck()) {
        if (this.brilloBaseContinuo === null) {
          this.brilloBaseContinuo = brilloActual;
        } else if (brilloActual < this.brilloBaseContinuo + UMBRAL_SALTO_BRILLO_ACK * 0.6) {
          this.brilloBaseContinuo = 0.8 * this.brilloBaseContinuo + 0.2 * brilloActual;
        }
        return;
      }

      if (this.brilloBaseAck === null) {
        this.brilloBaseAck = brilloActual;
        return;
      }

      if (brilloActual - this.brilloBaseAck >= UMBRAL_SALTO_BRILLO_ACK) {
        this.procesarAckRecibido();
      }
    }

    /** Confirma la trama actual y espera el fin del destello ACK antes de seguir. */
    procesarAckRecibido() {
      this.esperandoSubidaAck = false;
      this.limpiarTemporizadores();
      this.indiceActual++;

      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.estado = ESTADOS_EMISOR.ENVIANDO_TRAMA;
      this.onCambiarEstado(this.estado, "ACK OK");

      const espera = Math.max(TIEMPO_GUARDA_POST_ACK_MS, this.tiempoPulsoMs);
      this.temporizadorPaso = setTimeout(() => {
        this.enviarTramaActual(false);
      }, espera);
    }

    /** Calcula la velocidad útil real (bps) y devuelve la matriz a REPOSO. */
    completarTransmision() {
      this.limpiarTemporizadores();
      this.esperandoSubidaAck = false;

      const segundos = Math.max(0.001, (performance.now() - this.tiempoInicioMs) / 1000);
      this.velocidadUtilBps = this.totalBitsUtiles / segundos;

      this.estado = ESTADOS_EMISOR.COMPLETADO;
      this.onPintarMatriz(obtenerMatrizReposo());
      this.onCambiarEstado(this.estado, "COMPLETADO");
      this.onActualizarTelemetria();
      this.onFinalizar(true);
    }

    /** Detiene la transmisión en curso y vuelve a REPOSO. */
    detenerTransmision() {
      this.limpiarTemporizadores();
      this.esperandoSubidaAck = false;
      this.estado = ESTADOS_EMISOR.REPOSO;

      this.onPintarMatriz(obtenerMatrizReposo());
      this.onCambiarEstado(this.estado, "REPOSO");
      this.onFinalizar(false);
    }
  }

  // ==========================================================================
  // 3. RECEPTOR STOP-AND-WAIT ARQ
  // ==========================================================================

  class GestorReceptorStopAndWait {
    constructor(callbacks) {
      this.onActualizarMensaje = callbacks.onActualizarMensaje || function () {};
      this.onEnviarAck = callbacks.onEnviarAck || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};

      this.modoSimplex = false;
      this.tiempoPulsoReferenciaMs = 300;
      this.timeoutAckReferenciaMs = TIMEOUT_ACK_DEFECTO_MS;

      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.bitsAcumulados = "";
      this.ultimoBitSecuencia = null;
      this.tiempoInicioRecepcionMs = 0;

      // Filtro de estabilidad de 2 fotogramas consecutivos
      this.ultimaFirma = "";
      this.fotogramasEstables = 0;

      // Control anti-rebote para errores de paridad y reenvío de ACK duplicado
      this.tiempoUltimoErrorMs = 0;
      this.tiempoUltimoAckMs = 0;

      // Métricas de telemetría
      this.tramasRecibidasOk = 0;
      this.tramasCorruptasDescartadas = 0;
      this.velocidadRecepcionBps = 0;
    }

    establecerModoSimplex(activado) {
      this.modoSimplex = Boolean(activado);
    }

    establecerTiempoPulsoReferencia(ms) {
      this.tiempoPulsoReferenciaMs = ms;
    }

    establecerTimeoutAckReferencia(ms) {
      this.timeoutAckReferenciaMs = ms;
    }

    /**
     * Evalúa cada lectura física de la matriz 4x4:
     * 1) Exige señal válida y 2 fotogramas estables.
     * 2) Comprueba la paridad par (si falla, descarta y cuenta error).
     * 3) Gestiona PREÁMBULO, tramas nuevas (cambio de secuencia), duplicados y FIN.
     */
    procesarLecturaMatriz(lectura, ahoraMs) {
      if (!lectura.senalValida) {
        this.ultimaFirma = "";
        this.fotogramasEstables = 0;
        return;
      }

      const bitsDatos = lectura.bitsDatos;
      const secuencia = lectura.bitSecuencia;
      const paridad = lectura.bitParidad;

      // 1. Estabilidad de 2 fotogramas seguidos
      const firma = `${bitsDatos}|${secuencia}|${paridad}`;
      if (firma === this.ultimaFirma) {
        this.fotogramasEstables++;
      } else {
        this.ultimaFirma = firma;
        this.fotogramasEstables = 1;
        return;
      }

      if (this.fotogramasEstables < FOTOGRAMAS_ESTABILIDAD) {
        return;
      }

      // 2. Comprobación de Bit de Paridad Par
      if (!verificarBitParidad(bitsDatos, paridad)) {
        if (
          this.estado === ESTADOS_RECEPTOR.RECIBIENDO &&
          ahoraMs - this.tiempoUltimoErrorMs >= this.tiempoPulsoReferenciaMs
        ) {
          this.tramasCorruptasDescartadas++;
          this.tiempoUltimoErrorMs = ahoraMs;
          this.onActualizarTelemetria();
        }
        return;
      }

      // 3. Estado REPOSO: esperamos el preámbulo INICIO_MENSAJE
      if (this.estado === ESTADOS_RECEPTOR.REPOSO) {
        if (bitsDatos === PATRON_INICIO_MENSAJE) {
          this.estado = ESTADOS_RECEPTOR.RECIBIENDO;
          this.bitsAcumulados = "";
          this.ultimoBitSecuencia = secuencia;
          this.tiempoInicioRecepcionMs = ahoraMs;
          this.tiempoUltimoAckMs = 0;
          this.onActualizarMensaje("");
        }
        return;
      }

      // Ignoramos el resto de pulsos del preámbulo inicial
      if (bitsDatos === PATRON_INICIO_MENSAJE && secuencia === this.ultimoBitSecuencia) {
        return;
      }

      // 4. Trama NUEVA (cambió el Bit de Secuencia)
      if (secuencia !== this.ultimoBitSecuencia) {
        this.ultimoBitSecuencia = secuencia;

        if (bitsDatos === PATRON_FIN_MENSAJE) {
          this.emitirAckSiProcede(ahoraMs);
          const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
          const textoFinal = CapaFisica.decodificarBitsATexto(this.bitsAcumulados);
          this.velocidadRecepcionBps = (textoFinal.length * CapaFisica.BITS_POR_CARACTER) / segundos;

          this.estado = ESTADOS_RECEPTOR.REPOSO;
          this.onActualizarMensaje(textoFinal);
          this.onActualizarTelemetria();
          return;
        }

        this.bitsAcumulados += bitsDatos;
        this.tramasRecibidasOk++;

        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps = this.bitsAcumulados.length / segundos;

        this.onActualizarMensaje(CapaFisica.decodificarBitsATexto(this.bitsAcumulados));
        this.emitirAckSiProcede(ahoraMs);
        this.onActualizarTelemetria();
        return;
      }

      // 5. Trama DUPLICADA (mismo Bit de Secuencia -> posible ACK perdido)
      const cooldown = this.timeoutAckReferenciaMs + MARGEN_REENVIO_ACK_MS;
      if (!this.modoSimplex && this.tiempoUltimoAckMs > 0 && ahoraMs - this.tiempoUltimoAckMs >= cooldown) {
        this.emitirAckSiProcede(ahoraMs);
      }
    }

    emitirAckSiProcede(ahoraMs) {
      if (this.modoSimplex) {
        return;
      }
      this.tiempoUltimoAckMs = ahoraMs;
      this.onEnviarAck(DURACION_ACK_MS);
    }
  }

  // Exportación pública
  ambitoGlobal.CapaEnlace = {
    PATRON_REPOSO: PATRON_REPOSO,
    PATRON_INICIO_MENSAJE: PATRON_INICIO_MENSAJE,
    PATRON_FIN_MENSAJE: PATRON_FIN_MENSAJE,
    DURACION_ACK_MS: DURACION_ACK_MS,
    ESTADOS_EMISOR: ESTADOS_EMISOR,
    ESTADOS_RECEPTOR: ESTADOS_RECEPTOR,
    dividirBitsEnBloquesDe12: dividirBitsEnBloquesDe12,
    calcularBitParidadPar: calcularBitParidadPar,
    verificarBitParidad: verificarBitParidad,
    construirMatriz4x4: construirMatriz4x4,
    obtenerMatrizReposo: obtenerMatrizReposo,
    obtenerMatrizPreambulo: obtenerMatrizPreambulo,
    prepararTramasDesdeTexto: prepararTramasDesdeTexto,
    GestorEmisorStopAndWait: GestorEmisorStopAndWait,
    GestorReceptorStopAndWait: GestorReceptorStopAndWait
  };
})(window);
