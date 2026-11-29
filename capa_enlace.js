/* ============================================================================
   ARCHIVO: capa_enlace.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 2 — CAPA DE ENLACE DE DATOS (DATA LINK)

   PROPÓSITO DEL ARCHIVO:
   Garantiza la sincronización de tramas, la detección de errores y la fiabilidad
   punto a punto sobre el canal óptico de la Capa Física:
   1. Entramado alineado a 1 Byte exacto (8 bits = 1 carácter ASCII por trama):
      Elimina por completo el desfase de bits ("bit-slip") entre caracteres.
   2. Señalización visual de estados:
      - REPOSO:    8 celdas de datos en Negro ("00000000") + 4 esquinas activas.
      - PREAMBULO: 8 celdas de datos en Blanco ("11111111") durante 2 pulsos
                   seguidos (reloj "01" y luego "10") para despertar al receptor.
      - DATOS:     1 carácter ASCII imprimible (32..126) por pulso.
      - FIN:       Patrón alterno fijo ("10101010", decimal 170, fuera de ASCII
                   imprimible) durante 2 pulsos para cerrar el mensaje.
   3. Control de duplicados (Reloj diferencial de 2 celdas):
      Las celdas 1 y 2 alternan "01" <-> "10" en cada trama nueva. Si la cámara
      captura "00" o "11" por ruido o reflejo, la lectura se descarta al instante.
   4. Control de errores (Doble paridad par):
      - Celda 13: paridad par de los 4 bits altos (b7..b4).
      - Celda 14: paridad par de los 4 bits bajos (b3..b0).
      Si la paridad no cuadra, se descarta la trama sin imprimir basura.
   5. Dos modos de operación:
      - Modo Simplex (Sin ACK): avanza estrictamente cada T ms (150..1500 ms,
        defecto 500 ms) con temporizador exacto, mostrando "Trama 1/5", etc.
      - Modo Stop-and-Wait ARQ (Con ACK): espera confirmación óptica (destello
        blanco brillante de 350 ms del Receptor) y retransmite tras 1500 ms.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  const CapaFisica = ambitoGlobal.CapaFisica;

  // ==========================================================================
  // CONSTANTES DEL PROTOCOLO DE ENLACE
  // ==========================================================================
  const PATRON_REPOSO = "00000000";     // 8 celdas de datos en Negro (reposo)
  const PATRON_PREAMBULO = "11111111";  // START_OF_FRAME: 8 celdas en Blanco (2 pulsos)
  const PATRON_FIN = "10101010";        // END_OF_FRAME: patrón alterno fijo (2 pulsos)

  const RELOJ_PAR = "01";               // Estado de reloj 0: Celda 1=0, Celda 2=1
  const RELOJ_IMPAR = "10";             // Estado de reloj 1: Celda 1=1, Celda 2=0

  const PULSOS_PREAMBULO = 2;           // Duración en pulsos del Preámbulo de inicio
  const PULSOS_FIN = 2;                 // Duración en pulsos del Patrón de fin
  const PULSO_DEFECTO_MS = 500;         // Tiempo por pulso inicial (150 ms a 1500 ms)
  const DURACION_ACK_MS = 350;          // Duración del destello blanco ACK del Receptor
  const TIEMPO_GUARDA_POST_ACK_MS = 420;// Pausa tras recibir ACK para que termine el destello
  const TIMEOUT_ACK_MS = 1500;          // Tiempo máximo esperando ACK antes de retransmitir
  const UMBRAL_SALTO_BRILLO_ACK = 35;   // Subida mínima de brillo central (0-255) = ACK
  const FOTOGRAMAS_ESTABILIDAD = 2;     // 2 fotogramas iguales seguidos evitan rolling shutter
  const MARGEN_REENVIO_ACK_MS = 150;    // Margen extra antes de reenviar ACK a duplicado
  const MAX_RETRANSMISIONES = 12;       // Tope de seguridad por trama en Stop-and-Wait

  const ESTADOS_EMISOR = {
    REPOSO: "REPOSO",
    PREAMBULO: "PREAMBULO",
    DATOS: "DATOS",
    ESPERANDO_ACK: "ESPERANDO_ACK",
    RETRANSMITIENDO: "RETRANSMITIENDO",
    FIN: "FIN",
    COMPLETADO: "COMPLETADO"
  };

  const ESTADOS_RECEPTOR = {
    REPOSO: "REPOSO",
    RECIBIENDO: "RECIBIENDO"
  };

  // ==========================================================================
  // 1. FUNCIONES PURAS DE TEMPORIZACIÓN, PARIDAD Y ARMADO DE TRAMAS
  // ==========================================================================

  /**
   * Espera exactamente `milisegundos` antes de continuar (temporizador exacto Simplex).
   *
   * ENTRADAS:
   * - milisegundos (number): Duración exacta del pulso actual.
   *
   * SALIDA:
   * - (Promise<void>): Promesa que se resuelve tras transcurrir `milisegundos`.
   */
  function esperarMs(milisegundos) {
    return new Promise(function (resolver) {
      setTimeout(resolver, milisegundos);
    });
  }

  /** Devuelve "01" para índice par y "10" para índice impar. */
  function obtenerBitsReloj(indice) {
    return indice % 2 === 0 ? RELOJ_PAR : RELOJ_IMPAR;
  }

  /** Comprueba si el reloj diferencial leído es válido ("01" o "10"). */
  function esRelojValido(bitsReloj) {
    return bitsReloj === RELOJ_PAR || bitsReloj === RELOJ_IMPAR;
  }

  /**
   * Calcula la paridad par de una subcadena de 4 bits.
   * Devuelve 1 si el número de unos es impar y 0 si es par.
   */
  function calcularParidadPar4Bits(bits4) {
    let cantidadUnos = 0;
    for (let i = 0; i < bits4.length; i++) {
      if (bits4[i] === "1") {
        cantidadUnos++;
      }
    }
    return cantidadUnos % 2 === 1 ? 1 : 0;
  }

  /**
   * Calcula los 2 bits de paridad par de un byte (8 bits):
   * - paridadAltos: paridad par de los 4 bits altos (posiciones 0..3).
   * - paridadBajos: paridad par de los 4 bits bajos (posiciones 4..7).
   *
   * ENTRADAS:
   * - bits8 (string): Cadena binaria de 8 bits.
   *
   * SALIDA:
   * - (Object): { paridadAltos: 0|1, paridadBajos: 0|1 }.
   */
  function calcularParidadByte(bits8) {
    return {
      paridadAltos: calcularParidadPar4Bits(bits8.slice(0, 4)),
      paridadBajos: calcularParidadPar4Bits(bits8.slice(4, 8))
    };
  }

  /**
   * Verifica en el Receptor si los 2 bits de paridad recibidos coinciden con los 8 bits de datos.
   *
   * ENTRADAS:
   * - bits8 (string): Los 8 bits leídos en las celdas de datos (4..11).
   * - bitParidadAltos (number): Bit leído en la Celda 13 (0 o 1).
   * - bitParidadBajos (number): Bit leído en la Celda 14 (0 o 1).
   *
   * SALIDA:
   * - (boolean): true si ambas paridades son correctas; false si hay error de transmisión.
   */
  function verificarParidadByte(bits8, bitParidadAltos, bitParidadBajos) {
    const esperada = calcularParidadByte(bits8);
    return (
      esperada.paridadAltos === bitParidadAltos &&
      esperada.paridadBajos === bitParidadBajos
    );
  }

  /**
   * Construye el arreglo de 16 bits (0/1) de la matriz física 4x4 para una trama.
   *
   * ENTRADAS:
   * - bits8 (string): 8 bits de datos (o patrón PREAMBULO / FIN / REPOSO).
   * - bitsReloj (string): "01" o "10" para las 2 celdas de reloj.
   *
   * SALIDA:
   * - (number[]): Arreglo de 16 enteros (0=Negro, 1=Blanco) listos para pintar.
   */
  function construirMatriz4x4(bits8, bitsReloj) {
    const matriz = new Array(CapaFisica.TOTAL_CELDAS).fill(0);
    const paridad = calcularParidadByte(bits8);

    // 1. 4 esquinas fijas de anclaje y autocalibración (Arriba=Blanco, Abajo=Negro)
    matriz[CapaFisica.INDICE_ESQUINA_SUP_IZQ] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_SUP_DER] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_INF_IZQ] = 0;
    matriz[CapaFisica.INDICE_ESQUINA_INF_DER] = 0;

    // 2. 2 celdas de reloj diferencial ("01" o "10")
    matriz[CapaFisica.INDICES_RELOJ[0]] = bitsReloj[0] === "1" ? 1 : 0;
    matriz[CapaFisica.INDICES_RELOJ[1]] = bitsReloj[1] === "1" ? 1 : 0;

    // 3. 8 celdas de datos (1 carácter ASCII exacto)
    for (let i = 0; i < CapaFisica.INDICES_CELDAS_DATOS.length; i++) {
      const celda = CapaFisica.INDICES_CELDAS_DATOS[i];
      matriz[celda] = bits8[i] === "1" ? 1 : 0;
    }

    // 4. 2 celdas de paridad par (bits altos y bits bajos)
    matriz[CapaFisica.INDICE_PARIDAD_ALTOS] = paridad.paridadAltos;
    matriz[CapaFisica.INDICE_PARIDAD_BAJOS] = paridad.paridadBajos;

    return matriz;
  }

  /** Matriz de estado REPOSO: 8 datos en Negro con las 4 esquinas encendidas para alinear. */
  function obtenerMatrizReposo() {
    return construirMatriz4x4(PATRON_REPOSO, RELOJ_PAR);
  }

  /** Matriz de PREAMBULO (START_OF_FRAME): 8 datos en Blanco con reloj del pulso (0="01", 1="10"). */
  function obtenerMatrizPreambulo(numeroPulso) {
    return construirMatriz4x4(PATRON_PREAMBULO, obtenerBitsReloj(numeroPulso || 0));
  }

  /** Matriz de FIN (END_OF_FRAME): patrón alterno fijo "10101010". */
  function obtenerMatrizFin(bitsReloj) {
    return construirMatriz4x4(PATRON_FIN, bitsReloj || RELOJ_PAR);
  }

  /**
   * Transforma un texto en la secuencia ordenada de tramas de datos (1 carácter = 1 trama)
   * más la trama de cierre FIN ("10101010").
   *
   * ENTRADAS:
   * - texto (string): Mensaje escrito por el usuario.
   *
   * SALIDA:
   * - (Object): { totalBitsUtiles, tramasDatos, tramas[] }.
   */
  function prepararTramasDesdeTexto(texto) {
    const tramas = [];

    // El 2º pulso de PREAMBULO termina con reloj "10", por eso Trama 1 arranca en "01"
    let indiceReloj = 0;

    for (let i = 0; i < texto.length; i++) {
      const caracter = CapaFisica.normalizarCaracterAscii(texto[i]);
      const bits8 = CapaFisica.codificarCaracterABits(caracter);
      const bitsReloj = obtenerBitsReloj(indiceReloj);
      const paridad = calcularParidadByte(bits8);

      tramas.push({
        numeroTrama: i + 1,
        caracter: caracter,
        bitsDatos: bits8,
        bitsReloj: bitsReloj,
        bitParidadAltos: paridad.paridadAltos,
        bitParidadBajos: paridad.paridadBajos,
        matriz16: construirMatriz4x4(bits8, bitsReloj),
        esFin: false
      });

      indiceReloj = indiceReloj === 0 ? 1 : 0;
    }

    // Trama especial FIN (END_OF_FRAME = "10101010") con el siguiente reloj alterno
    const relojFin = obtenerBitsReloj(indiceReloj);
    tramas.push({
      numeroTrama: tramas.length + 1,
      caracter: "",
      bitsDatos: PATRON_FIN,
      bitsReloj: relojFin,
      bitParidadAltos: 0,
      bitParidadBajos: 0,
      matriz16: obtenerMatrizFin(relojFin),
      esFin: true
    });

    return {
      totalBitsUtiles: texto.length * CapaFisica.BITS_POR_CARACTER,
      tramasDatos: texto.length,
      tramas: tramas
    };
  }

  // ==========================================================================
  // 2. GESTOR DEL EMISOR (MODO SIMPLEX EXACTO Y STOP-AND-WAIT ARQ)
  // ==========================================================================

  class GestorEmisorStopAndWait {
    constructor(callbacks) {
      this.onPintarMatriz = callbacks.onPintarMatriz || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onFinalizar = callbacks.onFinalizar || function () {};

      this.tiempoPulsoMs = PULSO_DEFECTO_MS;
      this.timeoutAckMs = TIMEOUT_ACK_MS;
      this.modoSimplex = true;

      this.estado = ESTADOS_EMISOR.REPOSO;
      this.idEjecucion = 0; // Identificador para cancelar envíos de forma limpia e inmediata
      this.tramasPendientes = [];
      this.indiceActual = 0;
      this.totalTramasDatos = 0;
      this.totalBitsUtiles = 0;
      this.intentosTramaActual = 0;

      this.temporizadorArq = null;
      this.temporizadorTimeout = null;

      // Detección de subida brusca de brillo central (ACK óptico de 350 ms)
      this.esperandoSubidaAck = false;
      this.brilloBaseContinuo = null;
      this.brilloBaseAck = null;

      // Contadores de telemetría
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
      return (
        this.estado === ESTADOS_EMISOR.ESPERANDO_ACK ||
        this.estado === ESTADOS_EMISOR.RETRANSMITIENDO
      );
    }

    limpiarTemporizadores() {
      if (this.temporizadorArq !== null) {
        clearTimeout(this.temporizadorArq);
        this.temporizadorArq = null;
      }
      if (this.temporizadorTimeout !== null) {
        clearTimeout(this.temporizadorTimeout);
        this.temporizadorTimeout = null;
      }
    }

    /** Inicia la transmisión del texto en el modo seleccionado (Simplex o Stop-and-Wait ARQ). */
    iniciarTransmision(texto) {
      if (!texto || texto.length === 0) {
        return false;
      }

      this.limpiarTemporizadores();
      this.idEjecucion++;
      const ejecucion = this.idEjecucion;

      const paquete = prepararTramasDesdeTexto(texto);
      this.tramasPendientes = paquete.tramas;
      this.totalTramasDatos = paquete.tramasDatos;
      this.totalBitsUtiles = paquete.totalBitsUtiles;
      this.indiceActual = 0;
      this.intentosTramaActual = 0;
      this.tiempoInicioMs = performance.now();

      if (this.modoSimplex) {
        this.ejecutarEnvioSimplex(ejecucion);
      } else {
        this.ejecutarEnvioStopAndWait(ejecucion);
      }

      return true;
    }

    /**
     * MODO SIMPLEX (SIN ACK):
     * Avanza estrictamente cada T milisegundos según el deslizador de velocidad,
     * emitiendo PREAMBULO (2 pulsos), DATOS (1 letra/pulso) y FIN 10101010 (2 pulsos).
     */
    async ejecutarEnvioSimplex(ejecucion) {
      // 1. PREAMBULO (START_OF_FRAME): 8 celdas blancas durante 2 pulsos ("01" -> "10")
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucion) return;
        this.estado = ESTADOS_EMISOR.PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `PREÁMBULO ${pulso + 1}/${PULSOS_PREAMBULO}`);
        await esperarMs(this.tiempoPulsoMs);
      }

      // 2. DATOS (1 carácter ASCII por pulso) y 3. FIN ("10101010" durante 2 pulsos)
      for (let i = 0; i < this.tramasPendientes.length; i++) {
        if (this.idEjecucion !== ejecucion) return;

        const trama = this.tramasPendientes[i];

        if (trama.esFin) {
          this.estado = ESTADOS_EMISOR.FIN;
          const relojSegundoPulsoFin = trama.bitsReloj === RELOJ_PAR ? RELOJ_IMPAR : RELOJ_PAR;
          for (let p = 0; p < PULSOS_FIN; p++) {
            if (this.idEjecucion !== ejecucion) return;
            const reloj = p === 0 ? trama.bitsReloj : relojSegundoPulsoFin;
            this.onPintarMatriz(obtenerMatrizFin(reloj));
            this.onCambiarEstado(this.estado, `FIN ${p + 1}/${PULSOS_FIN}`);
            await esperarMs(this.tiempoPulsoMs);
          }
        } else {
          this.tramasEnviadas++;
          this.estado = ESTADOS_EMISOR.DATOS;
          this.onPintarMatriz(trama.matriz16);
          this.onCambiarEstado(
            this.estado,
            `Trama ${trama.numeroTrama}/${this.totalTramasDatos} (${trama.caracter})`
          );
          this.onActualizarTelemetria();
          await esperarMs(this.tiempoPulsoMs);
        }
      }

      if (this.idEjecucion !== ejecucion) return;
      this.completarTransmision();
    }

    /** MODO STOP-AND-WAIT ARQ: emite PREAMBULO (2 pulsos) y luego trama a trama esperando ACK. */
    async ejecutarEnvioStopAndWait(ejecucion) {
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucion) return;
        this.estado = ESTADOS_EMISOR.PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `PREÁMBULO ${pulso + 1}/${PULSOS_PREAMBULO}`);
        await esperarMs(this.tiempoPulsoMs);
      }

      if (this.idEjecucion !== ejecucion) return;
      this.enviarTramaArq(false, ejecucion);
    }

    /** Muestra una trama en Stop-and-Wait y espera el destello ACK o retransmite al vencer timeout. */
    enviarTramaArq(esRetransmision, ejecucion) {
      if (this.idEjecucion !== ejecucion) return;

      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.limpiarTemporizadores();

      const trama = this.tramasPendientes[this.indiceActual];
      if (!trama.esFin) {
        this.tramasEnviadas++;
      }

      if (esRetransmision) {
        this.retransmisiones++;
        this.intentosTramaActual++;
      } else {
        this.intentosTramaActual = 1;
      }

      this.onPintarMatriz(trama.matriz16);
      this.onActualizarTelemetria();

      const etiqueta = trama.esFin
        ? "FIN"
        : `Trama ${trama.numeroTrama}/${this.totalTramasDatos}`;

      if (esRetransmision) {
        this.estado = ESTADOS_EMISOR.RETRANSMITIENDO;
        this.onCambiarEstado(this.estado, `REENVÍO ${etiqueta}`);
      } else {
        this.estado = ESTADOS_EMISOR.ESPERANDO_ACK;
        this.onCambiarEstado(this.estado, `ACK ${etiqueta}`);
      }

      // Usamos la referencia oscura previa para detectar el salto brusco del ACK de 350 ms
      this.esperandoSubidaAck = true;
      this.brilloBaseAck = this.brilloBaseContinuo;

      this.temporizadorTimeout = setTimeout(() => {
        this.esperandoSubidaAck = false;
        if (this.idEjecucion !== ejecucion) return;

        if (this.intentosTramaActual >= MAX_RETRANSMISIONES) {
          this.detenerTransmision();
          return;
        }
        this.enviarTramaArq(true, ejecucion);
      }, this.timeoutAckMs);
    }

    /** Procesa el brillo central de la webcam del Emisor para calibrar base oscura y detectar ACK. */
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

    /** Confirma la trama actual y avanza tras una breve guarda para que termine el destello ACK. */
    procesarAckRecibido() {
      const ejecucion = this.idEjecucion;
      this.esperandoSubidaAck = false;
      this.limpiarTemporizadores();
      this.indiceActual++;

      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.estado = ESTADOS_EMISOR.DATOS;
      this.onCambiarEstado(this.estado, "ACK OK");

      const espera = Math.max(TIEMPO_GUARDA_POST_ACK_MS, Math.min(this.tiempoPulsoMs, 500));
      this.temporizadorArq = setTimeout(() => {
        this.enviarTramaArq(false, ejecucion);
      }, espera);
    }

    /** Calcula la velocidad útil real (Bits/s) y devuelve la matriz a REPOSO. */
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

    /** Cancela inmediatamente la transmisión actual y devuelve la matriz a REPOSO. */
    detenerTransmision() {
      this.idEjecucion++;
      this.limpiarTemporizadores();
      this.esperandoSubidaAck = false;
      this.estado = ESTADOS_EMISOR.REPOSO;

      this.onPintarMatriz(obtenerMatrizReposo());
      this.onCambiarEstado(this.estado, "REPOSO");
      this.onFinalizar(false);
    }
  }

  // ==========================================================================
  // 3. GESTOR DEL RECEPTOR (PREÁMBULO 2 PULSOS, DOBLE PARIDAD, ASCII Y FIN 10101010)
  // ==========================================================================

  class GestorReceptorStopAndWait {
    constructor(callbacks) {
      this.onActualizarMensaje = callbacks.onActualizarMensaje || function () {};
      this.onEnviarAck = callbacks.onEnviarAck || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};

      this.modoSimplex = true;
      this.tiempoPulsoReferenciaMs = PULSO_DEFECTO_MS;
      this.timeoutAckReferenciaMs = TIMEOUT_ACK_MS;

      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.preambuloPulso1Detectado = false;
      this.textoAcumulado = "";
      this.ultimoRelojAceptado = null;
      this.tiempoInicioRecepcionMs = 0;

      // Debounce de 2 fotogramas consecutivos idénticos
      this.ultimaFirma = "";
      this.fotogramasEstables = 0;

      // Control anti-rebote para conteo de errores y reenvío de ACK en duplicados
      this.tiempoUltimoErrorMs = 0;
      this.tiempoUltimoAckMs = 0;

      // Telemetría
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
     * 1) Exige las 4 esquinas de anclaje válidas y contraste suficiente.
     * 2) Exige 2 fotogramas consecutivos iguales (evita fotogramas a medio refrescar).
     * 3) Valida el reloj diferencial ("01" o "10") y las 2 celdas de paridad par.
     * 4) No decodifica nada hasta confirmar 2 pulsos seguidos de PREAMBULO ("11111111").
     * 5) Cierra la recepción automáticamente al leer FIN ("10101010").
     * 6) Aplica filtro ASCII estricto (32..126) a cada carácter nuevo.
     */
    procesarLecturaMatriz(lectura, ahoraMs) {
      if (!lectura.senalValida) {
        this.ultimaFirma = "";
        this.fotogramasEstables = 0;
        return;
      }

      const bitsDatos = lectura.bitsDatos;
      const bitsReloj = lectura.bitsReloj;
      const pAltos = lectura.bitParidadAltos;
      const pBajos = lectura.bitParidadBajos;

      // 1. Estabilidad de 2 fotogramas consecutivos
      const firma = `${bitsDatos}|${bitsReloj}|${pAltos}${pBajos}`;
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

      // 2. Reloj diferencial válido y doble paridad par (bits altos y bits bajos)
      const relojValido = esRelojValido(bitsReloj);
      const paridadValida = verificarParidadByte(bitsDatos, pAltos, pBajos);

      if (!relojValido || !paridadValida) {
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

      // 3. Estado REPOSO: esperamos los 2 pulsos seguidos del PREAMBULO ("11111111")
      if (this.estado === ESTADOS_RECEPTOR.REPOSO) {
        if (bitsDatos === PATRON_PREAMBULO) {
          if (bitsReloj === RELOJ_PAR) {
            this.preambuloPulso1Detectado = true;
            this.ultimoRelojAceptado = RELOJ_PAR;
          } else if (bitsReloj === RELOJ_IMPAR && this.preambuloPulso1Detectado) {
            this.estado = ESTADOS_RECEPTOR.RECIBIENDO;
            this.preambuloPulso1Detectado = false;
            this.textoAcumulado = "";
            this.ultimoRelojAceptado = RELOJ_IMPAR;
            this.tiempoInicioRecepcionMs = ahoraMs;
            this.tiempoUltimoAckMs = 0;
            this.onActualizarMensaje("");
          }
        } else {
          this.preambuloPulso1Detectado = false;
        }
        return;
      }

      // --- ESTADO: RECIBIENDO ---

      // Ignoramos fotogramas residuales del 2º pulso de PREAMBULO
      if (bitsDatos === PATRON_PREAMBULO) {
        this.ultimoRelojAceptado = bitsReloj;
        return;
      }

      // 4. Patrón de FIN ("10101010", END_OF_FRAME): cerramos el mensaje y detenemos la escucha
      if (bitsDatos === PATRON_FIN) {
        this.emitirAckSiProcede(ahoraMs);
        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps =
          (this.textoAcumulado.length * CapaFisica.BITS_POR_CARACTER) / segundos;

        this.estado = ESTADOS_RECEPTOR.REPOSO;
        this.preambuloPulso1Detectado = false;
        this.onActualizarTelemetria();
        return;
      }

      // Si el emisor se detuvo manualmente y volvió a REPOSO ("00000000"), cerramos limpiamente
      if (bitsDatos === PATRON_REPOSO) {
        this.estado = ESTADOS_RECEPTOR.REPOSO;
        this.preambuloPulso1Detectado = false;
        return;
      }

      // 5. Trama NUEVA (el reloj cambió de "01" a "10" o viceversa)
      if (bitsReloj !== this.ultimoRelojAceptado) {
        // Filtro ASCII estricto (32..126): nunca imprimimos símbolos basura
        const caracter = CapaFisica.decodificarByteACaracter(bitsDatos);
        if (caracter === null) {
          if (ahoraMs - this.tiempoUltimoErrorMs >= this.tiempoPulsoReferenciaMs) {
            this.tramasCorruptasDescartadas++;
            this.tiempoUltimoErrorMs = ahoraMs;
            this.onActualizarTelemetria();
          }
          return;
        }

        this.ultimoRelojAceptado = bitsReloj;
        this.textoAcumulado += caracter;
        this.tramasRecibidasOk++;

        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps =
          (this.textoAcumulado.length * CapaFisica.BITS_POR_CARACTER) / segundos;

        this.onActualizarMensaje(this.textoAcumulado);
        this.emitirAckSiProcede(ahoraMs);
        this.onActualizarTelemetria();
        return;
      }

      // 6. Trama DUPLICADA (mismo reloj): no repetimos letra; en ARQ reenviamos ACK si toca
      const cooldown = this.timeoutAckReferenciaMs + MARGEN_REENVIO_ACK_MS;
      if (
        !this.modoSimplex &&
        this.tiempoUltimoAckMs > 0 &&
        ahoraMs - this.tiempoUltimoAckMs >= cooldown
      ) {
        this.emitirAckSiProcede(ahoraMs);
      }
    }

    /** Dispara el destello blanco ACK de 350 ms si estamos en modo Stop-and-Wait ARQ. */
    emitirAckSiProcede(ahoraMs) {
      if (this.modoSimplex) {
        return;
      }
      this.tiempoUltimoAckMs = ahoraMs;
      this.onEnviarAck(DURACION_ACK_MS);
    }
  }

  // ==========================================================================
  // EXPORTACIÓN PÚBLICA DE CAPA DE ENLACE
  // ==========================================================================
  ambitoGlobal.CapaEnlace = {
    PATRON_REPOSO: PATRON_REPOSO,
    PATRON_PREAMBULO: PATRON_PREAMBULO,
    PATRON_FIN: PATRON_FIN,
    RELOJ_PAR: RELOJ_PAR,
    RELOJ_IMPAR: RELOJ_IMPAR,
    PULSO_DEFECTO_MS: PULSO_DEFECTO_MS,
    DURACION_ACK_MS: DURACION_ACK_MS,
    TIMEOUT_ACK_MS: TIMEOUT_ACK_MS,
    ESTADOS_EMISOR: ESTADOS_EMISOR,
    ESTADOS_RECEPTOR: ESTADOS_RECEPTOR,

    esperarMs: esperarMs,
    obtenerBitsReloj: obtenerBitsReloj,
    esRelojValido: esRelojValido,
    calcularParidadByte: calcularParidadByte,
    verificarParidadByte: verificarParidadByte,
    construirMatriz4x4: construirMatriz4x4,
    obtenerMatrizReposo: obtenerMatrizReposo,
    obtenerMatrizPreambulo: obtenerMatrizPreambulo,
    obtenerMatrizFin: obtenerMatrizFin,
    prepararTramasDesdeTexto: prepararTramasDesdeTexto,
    GestorEmisorStopAndWait: GestorEmisorStopAndWait,
    GestorReceptorStopAndWait: GestorReceptorStopAndWait
  };
})(window);
