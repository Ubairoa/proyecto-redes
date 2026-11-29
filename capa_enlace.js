/* ============================================================================
   ARCHIVO: capa_enlace.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 2 — CAPA DE ENLACE DE DATOS

   PROPÓSITO DEL ARCHIVO:
   Implementa una trama robusta alineada exactamente a 1 byte ASCII (8 bits =
   1 letra por fotograma) para eliminar por completo el "bit-slip" (desplazamiento
   de bits que genera basura como "ÿ", "£", "Í"):
   - 4 esquinas fijas de anclaje y calibración (Blanco arriba, Negro abajo).
   - 2 celdas de reloj diferencial ("01" / "10") que parpadean en cada letra nueva.
     Si la cámara lee "00" o "11", la trama se descarta automáticamente.
   - 2 celdas de paridad par (Celda 13 para la fila 1 de datos, Celda 14 para la fila 2).
   - Preámbulo de Inicio: las 8 celdas de datos en Blanco ("11111111") durante
     2 pulsos seguidos ("01" y luego "10") antes de empezar a decodificar nada.
   - Patrón de Fin: las 8 celdas de datos en Negro ("00000000") para detenerse.
   - Modo Simplex exacto: avanza estrictamente cada T ms con await esperarMs(T),
     sin esperar ACK ni timeouts.
   - Modo Stop-and-Wait ARQ: espera confirmación óptica ACK (400 ms) con timeout
     de 1500 ms y retransmisión automática.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  const CapaFisica = ambitoGlobal.CapaFisica;

  // ==========================================================================
  // CONSTANTES DEL PROTOCOLO DE ENLACE
  // ==========================================================================
  const PATRON_INICIO_MENSAJE = "11111111"; // Preámbulo: 8 celdas de datos en Blanco
  const PATRON_FIN_MENSAJE = "00000000";    // Fin / Reposo: 8 celdas de datos en Negro

  const RELOJ_PAR = "01";                   // Estado de reloj 0: Celda 1=0, Celda 2=1
  const RELOJ_IMPAR = "10";                 // Estado de reloj 1: Celda 1=1, Celda 2=0

  const PULSOS_PREAMBULO = 2;               // 2 pulsos seguidos obligatorios de Preámbulo
  const DURACION_ACK_MS = 400;              // Destello blanco brillante ACK en Stop-and-Wait
  const TIMEOUT_ACK_DEFECTO_MS = 1500;      // Timeout de retransmisión en Stop-and-Wait
  const TIEMPO_GUARDA_POST_ACK_MS = 460;    // Guarda tras detectar ACK para evitar doble disparo
  const UMBRAL_SALTO_BRILLO_ACK = 35;       // Subida brusca de brillo central = ACK
  const FOTOGRAMAS_ESTABILIDAD = 2;         // 2 fotogramas iguales seguidos evitan rolling shutter
  const MARGEN_REENVIO_ACK_MS = 150;        // Enfriamiento antes de re-confirmar un duplicado
  const MAX_RETRANSMISIONES = 12;           // Tope de seguridad en Stop-and-Wait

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
  // 1. FUNCIONES AUXILIARES DE PARIDAD DOBLE, RELOJ Y CONSTRUCCIÓN DE TRAMA
  // ==========================================================================

  /** Promesa sencilla para esperar exactamente `milisegundos` en Modo Simplex. */
  function esperarMs(milisegundos) {
    return new Promise(function (resolver) {
      setTimeout(resolver, milisegundos);
    });
  }

  /** Devuelve el código de reloj de 2 bits ("01" o "10") a partir de 0 o 1. */
  function obtenerBitsReloj(indiceReloj) {
    return indiceReloj % 2 === 0 ? RELOJ_PAR : RELOJ_IMPAR;
  }

  /** Comprueba si el par de celdas de reloj tiene un valor diferencial válido ("01" o "10"). */
  function esRelojValido(bitsReloj) {
    return bitsReloj === RELOJ_PAR || bitsReloj === RELOJ_IMPAR;
  }

  /**
   * Calcula la paridad par de una cadena corta de bits (4 bits de cada fila de datos).
   * Devuelve 1 si la cantidad de unos es impar y 0 si es par.
   */
  function calcularParidadParBloque(cadenaBits) {
    let unos = 0;
    for (let i = 0; i < cadenaBits.length; i++) {
      if (cadenaBits[i] === "1") {
        unos++;
      }
    }
    return unos % 2 === 1 ? 1 : 0;
  }

  /**
   * Calcula los 2 bits de paridad par de un byte (8 bits):
   * - paridad1: paridad par de la fila superior de datos (4 bits altos: b7..b4).
   * - paridad2: paridad par de la fila inferior de datos (4 bits bajos: b3..b0).
   */
  function calcularParidadesByte(bits8) {
    const fila1 = bits8.slice(0, 4);
    const fila2 = bits8.slice(4, 8);
    return {
      paridad1: calcularParidadParBloque(fila1),
      paridad2: calcularParidadParBloque(fila2)
    };
  }

  /**
   * Verifica las 2 celdas de paridad del byte recibido.
   * Si cualquiera de las dos filas falla, el carácter se descarta sin imprimirse.
   */
  function verificarParidadesByte(bits8, bitParidad1, bitParidad2) {
    const esperadas = calcularParidadesByte(bits8);
    return esperadas.paridad1 === bitParidad1 && esperadas.paridad2 === bitParidad2;
  }

  /**
   * Construye la matriz física 4x4 (16 celdas) para 1 byte (8 bits):
   * - Esquinas: Celda 0=1, Celda 3=1 (Blanco); Celda 12=0, Celda 15=0 (Negro).
   * - Reloj:    Celdas 1 y 2 = "01" o "10".
   * - Datos:    Celdas 4..11 = 8 bits del carácter ASCII.
   * - Paridad:  Celda 13 = paridad fila 1; Celda 14 = paridad fila 2.
   */
  function construirMatriz4x4(bits8, bitsReloj) {
    const matriz = new Array(CapaFisica.TOTAL_CELDAS).fill(0);
    const paridades = calcularParidadesByte(bits8);

    // 4 esquinas fijas de anclaje y calibración
    matriz[CapaFisica.INDICE_ESQUINA_SUP_IZQ] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_SUP_DER] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_INF_IZQ] = 0;
    matriz[CapaFisica.INDICE_ESQUINA_INF_DER] = 0;

    // 2 celdas de reloj/secuencia ("01" o "10")
    matriz[CapaFisica.INDICES_RELOJ[0]] = bitsReloj[0] === "1" ? 1 : 0;
    matriz[CapaFisica.INDICES_RELOJ[1]] = bitsReloj[1] === "1" ? 1 : 0;

    // 8 celdas centrales de datos (1 carácter ASCII exacto)
    for (let i = 0; i < CapaFisica.INDICES_CELDAS_DATOS.length; i++) {
      const celda = CapaFisica.INDICES_CELDAS_DATOS[i];
      matriz[celda] = bits8[i] === "1" ? 1 : 0;
    }

    // 2 celdas de paridad por fila
    matriz[CapaFisica.INDICE_PARIDAD_FILA_1] = paridades.paridad1;
    matriz[CapaFisica.INDICE_PARIDAD_FILA_2] = paridades.paridad2;

    return matriz;
  }

  /** Matriz en estado REPOSO: 4 esquinas activas para alinear y 8 celdas de datos en Negro. */
  function obtenerMatrizReposo() {
    return construirMatriz4x4(PATRON_FIN_MENSAJE, RELOJ_PAR);
  }

  /** Matriz de PREÁMBULO: 8 celdas de datos en Blanco con el reloj del pulso (0="01", 1="10"). */
  function obtenerMatrizPreambulo(numeroPulso) {
    const reloj = obtenerBitsReloj(numeroPulso || 0);
    return construirMatriz4x4(PATRON_INICIO_MENSAJE, reloj);
  }

  /**
   * Convierte el texto en la lista exacta de tramas (1 trama = 1 carácter ASCII de 8 bits)
   * más la trama final FIN_MENSAJE (8 celdas de datos en Negro).
   */
  function prepararTramasDesdeTexto(texto) {
    const tramas = [];

    // El Preámbulo termina su 2º pulso con reloj "10" (impar), así que
    // la Trama 1 empieza siempre con reloj "01" (par) para asegurar transición.
    let indiceReloj = 0;

    for (let i = 0; i < texto.length; i++) {
      const caracterLimpio = CapaFisica.normalizarCaracterAscii(texto[i]);
      const bits8 = CapaFisica.codificarCaracterABits(caracterLimpio);
      const bitsReloj = obtenerBitsReloj(indiceReloj);
      const paridades = calcularParidadesByte(bits8);

      tramas.push({
        numeroTrama: i + 1,
        caracter: caracterLimpio,
        bitsDatos: bits8,
        bitsReloj: bitsReloj,
        bitParidad1: paridades.paridad1,
        bitParidad2: paridades.paridad2,
        matriz16: construirMatriz4x4(bits8, bitsReloj),
        esFin: false
      });

      indiceReloj = indiceReloj === 0 ? 1 : 0;
    }

    // Trama final FIN_MENSAJE: las 8 celdas de datos en Negro ("00000000")
    const relojFin = obtenerBitsReloj(indiceReloj);
    tramas.push({
      numeroTrama: tramas.length + 1,
      caracter: "",
      bitsDatos: PATRON_FIN_MENSAJE,
      bitsReloj: relojFin,
      bitParidad1: 0,
      bitParidad2: 0,
      matriz16: construirMatriz4x4(PATRON_FIN_MENSAJE, relojFin),
      esFin: true
    });

    return {
      totalBitsUtiles: texto.length * CapaFisica.BITS_POR_CARACTER,
      tramasDatos: texto.length,
      tramas: tramas
    };
  }

  // ==========================================================================
  // 2. GESTOR DEL EMISOR (SIMPLEX PUNTUAL CON await esperarMs Y STOP-AND-WAIT)
  // ==========================================================================

  class GestorEmisorStopAndWait {
    constructor(callbacks) {
      this.onPintarMatriz = callbacks.onPintarMatriz || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onFinalizar = callbacks.onFinalizar || function () {};

      this.tiempoPulsoMs = 300;
      this.timeoutAckMs = TIMEOUT_ACK_DEFECTO_MS;
      this.modoSimplex = true; // Simplex activado por defecto para envío directo y puntual

      this.estado = ESTADOS_EMISOR.REPOSO;
      this.idEjecucion = 0; // Permite cancelar instantáneamente cualquier envío en curso
      this.tramasPendientes = [];
      this.indiceActual = 0;
      this.totalTramasDatos = 0;
      this.totalBitsUtiles = 0;
      this.intentosTramaActual = 0;

      this.temporizadorArq = null;
      this.temporizadorTimeout = null;

      // Detección óptica de ACK en Stop-and-Wait
      this.esperandoSubidaAck = false;
      this.brilloBaseContinuo = null;
      this.brilloBaseAck = null;

      // Métricas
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
      if (this.temporizadorArq !== null) {
        clearTimeout(this.temporizadorArq);
        this.temporizadorArq = null;
      }
      if (this.temporizadorTimeout !== null) {
        clearTimeout(this.temporizadorTimeout);
        this.temporizadorTimeout = null;
      }
    }

    /** Inicia el envío en Modo Simplex (temporizador exacto) o Stop-and-Wait ARQ. */
    iniciarTransmision(texto) {
      if (!texto || texto.length === 0) {
        return false;
      }

      this.limpiarTemporizadores();
      this.idEjecucion++;
      const ejecucionActual = this.idEjecucion;

      const paquete = prepararTramasDesdeTexto(texto);
      this.tramasPendientes = paquete.tramas;
      this.totalTramasDatos = paquete.tramasDatos;
      this.totalBitsUtiles = paquete.totalBitsUtiles;
      this.indiceActual = 0;
      this.intentosTramaActual = 0;
      this.tiempoInicioMs = performance.now();

      if (this.modoSimplex) {
        this.ejecutarEnvioSimplexExacto(ejecucionActual);
      } else {
        this.ejecutarEnvioStopAndWait(ejecucionActual);
      }

      return true;
    }

    /**
     * MODO SIMPLEX (SIN ACK):
     * Avanza estrictamente cada T milisegundos (valor actual del deslizador)
     * usando await esperarMs(this.tiempoPulsoMs), sin esperar ACK ni timeout.
     */
    async ejecutarEnvioSimplexExacto(ejecucionActual) {
      // 1. Preámbulo de Inicio: 2 pulsos exactos con todas las celdas de datos en Blanco
      //    Pulso 1 usa reloj "01" y Pulso 2 usa reloj "10" para sincronizar al receptor.
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucionActual) return;
        this.estado = ESTADOS_EMISOR.ENVIANDO_PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `PREÁMBULO ${pulso + 1}/${PULSOS_PREAMBULO}`);
        await esperarMs(this.tiempoPulsoMs);
      }

      // 2. Envío puntual de cada carácter (1 trama = 1 letra ASCII de 8 bits)
      for (let i = 0; i < this.tramasPendientes.length; i++) {
        if (this.idEjecucion !== ejecucionActual) return;

        const trama = this.tramasPendientes[i];
        this.onPintarMatriz(trama.matriz16);

        if (trama.esFin) {
          // Patrón de Fin: todas las celdas de datos en Negro durante 2 pulsos
          this.estado = ESTADOS_EMISOR.ENVIANDO_FIN;
          this.onCambiarEstado(this.estado, "FIN");
          await esperarMs(this.tiempoPulsoMs * 2);
        } else {
          this.tramasEnviadas++;
          this.estado = ESTADOS_EMISOR.ENVIANDO_TRAMA;
          this.onCambiarEstado(
            this.estado,
            `Trama ${trama.numeroTrama}/${this.totalTramasDatos} (${trama.caracter})`
          );
          this.onActualizarTelemetria();
          await esperarMs(this.tiempoPulsoMs);
        }
      }

      if (this.idEjecucion !== ejecucionActual) return;
      this.completarTransmision();
    }

    /** MODO STOP-AND-WAIT ARQ: emite los 2 pulsos de Preámbulo y luego trama a trama con ACK. */
    async ejecutarEnvioStopAndWait(ejecucionActual) {
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucionActual) return;
        this.estado = ESTADOS_EMISOR.ENVIANDO_PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `PREÁMBULO ${pulso + 1}/${PULSOS_PREAMBULO}`);
        await esperarMs(this.tiempoPulsoMs);
      }

      if (this.idEjecucion !== ejecucionActual) return;
      this.enviarTramaArq(false, ejecucionActual);
    }

    /** Muestra una trama en Stop-and-Wait ARQ y espera ACK óptico o retransmite tras timeout. */
    enviarTramaArq(esRetransmision, ejecucionActual) {
      if (this.idEjecucion !== ejecucionActual) return;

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

      this.esperandoSubidaAck = true;
      this.brilloBaseAck = this.brilloBaseContinuo;

      this.temporizadorTimeout = setTimeout(() => {
        this.esperandoSubidaAck = false;
        if (this.idEjecucion !== ejecucionActual) return;

        if (this.intentosTramaActual >= MAX_RETRANSMISIONES) {
          this.detenerTransmision();
          return;
        }
        this.enviarTramaArq(true, ejecucionActual);
      }, this.timeoutAckMs);
    }

    /** Recibe el brillo central de la webcam para detectar la subida brusca del ACK. */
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

    /** Procesa ACK detectado en Stop-and-Wait y avanza tras el tiempo de guarda. */
    procesarAckRecibido() {
      const ejecucionActual = this.idEjecucion;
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
      this.temporizadorArq = setTimeout(() => {
        this.enviarTramaArq(false, ejecucionActual);
      }, espera);
    }

    /** Cierra la transmisión, calcula los Bits/s reales y vuelve a REPOSO. */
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

    /** Detiene inmediatamente cualquier envío en curso y devuelve la matriz a REPOSO. */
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
  // 3. GESTOR DEL RECEPTOR (PREÁMBULO 2 PULSOS + DOBLE PARIDAD + FILTRO ASCII)
  // ==========================================================================

  class GestorReceptorStopAndWait {
    constructor(callbacks) {
      this.onActualizarMensaje = callbacks.onActualizarMensaje || function () {};
      this.onEnviarAck = callbacks.onEnviarAck || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};

      this.modoSimplex = true;
      this.tiempoPulsoReferenciaMs = 300;
      this.timeoutAckReferenciaMs = TIMEOUT_ACK_DEFECTO_MS;

      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.preambuloPulso1Detectado = false;
      this.textoAcumulado = "";
      this.ultimoRelojAceptado = null;
      this.tiempoInicioRecepcionMs = 0;

      // Estabilidad de 2 fotogramas seguidos
      this.ultimaFirma = "";
      this.fotogramasEstables = 0;

      // Anti-rebote de errores y reenvío de ACK en duplicados
      this.tiempoUltimoErrorMs = 0;
      this.tiempoUltimoAckMs = 0;

      // Métricas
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
     * Procesa la lectura física de la matriz 4x4 en cada fotograma:
     * 1) Exige las 4 esquinas de anclaje válidas y contraste mínimo.
     * 2) Exige 2 fotogramas consecutivos idénticos (estabilidad).
     * 3) Exige reloj diferencial válido ("01" o "10").
     * 4) Comprueba las 2 celdas de paridad por fila (descarta si falla).
     * 5) No decodifica nada hasta confirmar los 2 pulsos del Preámbulo de Inicio,
     *    filtra ASCII imprimible (32..126) y se detiene al leer el Patrón de Fin.
     */
    procesarLecturaMatriz(lectura, ahoraMs) {
      if (!lectura.senalValida) {
        this.ultimaFirma = "";
        this.fotogramasEstables = 0;
        return;
      }

      const bitsDatos = lectura.bitsDatos;
      const bitsReloj = lectura.bitsReloj;
      const p1 = lectura.bitParidad1;
      const p2 = lectura.bitParidad2;

      // 1. Filtro de estabilidad de 2 fotogramas seguidos
      const firma = `${bitsDatos}|${bitsReloj}|${p1}${p2}`;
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

      // 2. Reloj diferencial válido ("01" o "10") y verificación de las 2 celdas de paridad
      const relojOk = esRelojValido(bitsReloj);
      const paridadOk = verificarParidadesByte(bitsDatos, p1, p2);

      if (!relojOk || !paridadOk) {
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

      // 3. Estado REPOSO: NO decodificamos nada hasta detectar el Preámbulo (2 pulsos seguidos)
      if (this.estado === ESTADOS_RECEPTOR.REPOSO) {
        if (bitsDatos === PATRON_INICIO_MENSAJE) {
          if (bitsReloj === RELOJ_PAR) {
            // Primer pulso del Preámbulo detectado ("11111111" + reloj "01")
            this.preambuloPulso1Detectado = true;
            this.ultimoRelojAceptado = RELOJ_PAR;
          } else if (bitsReloj === RELOJ_IMPAR && this.preambuloPulso1Detectado) {
            // Segundo pulso del Preámbulo confirmado ("11111111" + reloj "10") -> ¡Arrancamos!
            this.estado = ESTADOS_RECEPTOR.RECIBIENDO;
            this.preambuloPulso1Detectado = false;
            this.textoAcumulado = "";
            this.ultimoRelojAceptado = RELOJ_IMPAR;
            this.tiempoInicioRecepcionMs = ahoraMs;
            this.tiempoUltimoAckMs = 0;
            this.onActualizarMensaje("");
          }
        } else {
          // Si aparece cualquier otro patrón antes del 2º pulso, reiniciamos la espera
          this.preambuloPulso1Detectado = false;
        }
        return;
      }

      // --- ESTADO: RECIBIENDO ---

      // Ignoramos fotogramas repetidos del 2º pulso del preámbulo
      if (bitsDatos === PATRON_INICIO_MENSAJE) {
        this.ultimoRelojAceptado = bitsReloj;
        return;
      }

      // 4. Patrón de Fin (todas las 8 celdas de datos en Negro): detenemos automáticamente
      if (bitsDatos === PATRON_FIN_MENSAJE) {
        this.emitirAckSiProcede(ahoraMs);
        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps =
          (this.textoAcumulado.length * CapaFisica.BITS_POR_CARACTER) / segundos;

        this.estado = ESTADOS_RECEPTOR.REPOSO;
        this.preambuloPulso1Detectado = false;
        this.onActualizarTelemetria();
        return;
      }

      // 5. Trama de carácter NUEVO (el reloj cambió de "01" a "10" o de "10" a "01")
      if (bitsReloj !== this.ultimoRelojAceptado) {
        // Filtro ASCII estricto: ignoramos bytes fuera de 32..126 para nunca imprimir basura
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

      // 6. Mismo reloj -> trama duplicada (nunca duplicamos la letra; en ARQ reenviamos ACK)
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
    PATRON_INICIO_MENSAJE: PATRON_INICIO_MENSAJE,
    PATRON_FIN_MENSAJE: PATRON_FIN_MENSAJE,
    RELOJ_PAR: RELOJ_PAR,
    RELOJ_IMPAR: RELOJ_IMPAR,
    DURACION_ACK_MS: DURACION_ACK_MS,
    ESTADOS_EMISOR: ESTADOS_EMISOR,
    ESTADOS_RECEPTOR: ESTADOS_RECEPTOR,

    esperarMs: esperarMs,
    obtenerBitsReloj: obtenerBitsReloj,
    esRelojValido: esRelojValido,
    calcularParidadesByte: calcularParidadesByte,
    verificarParidadesByte: verificarParidadesByte,
    construirMatriz4x4: construirMatriz4x4,
    obtenerMatrizReposo: obtenerMatrizReposo,
    obtenerMatrizPreambulo: obtenerMatrizPreambulo,
    prepararTramasDesdeTexto: prepararTramasDesdeTexto,
    GestorEmisorStopAndWait: GestorEmisorStopAndWait,
    GestorReceptorStopAndWait: GestorReceptorStopAndWait
  };
})(window);
