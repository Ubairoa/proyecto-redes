/* ============================================================================
   ARCHIVO: capa_enlace.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 2 — CAPA DE ENLACE DE DATOS (DATA LINK)

   PROPÓSITO DEL ARCHIVO:
   Implementa el entramado alineado a 1 Byte exacto (8 bits = 1 carácter ASCII),
   la sincronización visual (REPOSO, PREAMBULO, DATOS, FIN 10101010), la doble
   paridad par, el reloj diferencial (01/10) y los dos modos de transmisión:
   - Modo Simplex (Sin ACK): avance puntual cada T ms (150..1500 ms).
   - Modo Stop-and-Wait ARQ (Con ACK): espera destello blanco de 350 ms en la
     webcam del emisor y retransmite automáticamente tras timeout de 1500 ms.

   SOLUCIÓN AL BLOQUEO ENTRE ENVÍOS:
   Todos los temporizadores (incluidas las esperas de Simplex y los timeouts
   de ARQ) se registran en una lista controlada y se limpian de raíz en
   `reiniciarEstadoEmisor()`, poniendo `transmitiendo = false` y
   `esperandoACK = false` para garantizar que se puedan repetir pruebas sin fin.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  const CapaFisica = ambitoGlobal.CapaFisica;

  // ==========================================================================
  // CONSTANTES DEL PROTOCOLO DE ENLACE
  // ==========================================================================
  const PATRON_REPOSO = "00000000";     // 8 celdas de datos en Negro (reposo)
  const PATRON_PREAMBULO = "11111111";  // START_OF_FRAME: 8 celdas Blancas (2 pulsos)
  const PATRON_FIN = "10101010";        // END_OF_FRAME: patrón alterno fijo (2 pulsos)

  const RELOJ_PAR = "01";               // Estado de reloj 0: Celda 1=0, Celda 2=1
  const RELOJ_IMPAR = "10";             // Estado de reloj 1: Celda 1=1, Celda 2=0

  const PULSOS_PREAMBULO = 2;
  const PULSOS_FIN = 2;
  const PULSO_DEFECTO_MS = 500;
  const DURACION_ACK_MS = 450;          // Flash blanco a pantalla completa (#flash-ack) durante 450 ms
  const TIEMPO_GUARDA_POST_ACK_MS = 520;// Guarda tras recibir ACK para que termine el flash de 450 ms
  const TIMEOUT_ACK_MS = 1500;          // Espera máxima antes de retransmitir en ARQ
  const SENSIBILIDAD_ACK_DEFECTO = 4;   // Salto fino por defecto (umbral = brilloBase + 4, ideal a 40-50 cm)
  const FOTOGRAMAS_ESTABILIDAD = 2;     // 2 fotogramas iguales seguidos evitan rolling shutter
  const MARGEN_REENVIO_ACK_MS = 150;
  const MAX_RETRANSMISIONES = 12;

  const ESTADOS_EMISOR = {
    REPOSO: "REPOSO",
    PREAMBULO: "PREAMBULO",
    DATOS: "DATOS",
    ESPERANDO_ACK: "ESPERANDO_ACK",
    RETRANSMITIENDO: "RETRANSMITIENDO",
    FIN: "FIN",
    COMPLETADO: "COMPLETADO",
    ERROR: "ERROR"
  };

  const ESTADOS_RECEPTOR = {
    REPOSO: "REPOSO",
    RECIBIENDO: "RECIBIENDO"
  };

  // ==========================================================================
  // 1. FUNCIONES PURAS DE PARIDAD, RELOJ Y CONSTRUCCIÓN DE TRAMAS
  // ==========================================================================

  /** Devuelve "01" para índice par y "10" para índice impar. */
  function obtenerBitsReloj(indice) {
    return indice % 2 === 0 ? RELOJ_PAR : RELOJ_IMPAR;
  }

  /** Comprueba si las 2 celdas de reloj forman un código diferencial válido ("01" o "10"). */
  function esRelojValido(bitsReloj) {
    return bitsReloj === RELOJ_PAR || bitsReloj === RELOJ_IMPAR;
  }

  /** Calcula la paridad par de 4 bits (1 si el número de unos es impar, 0 si es par). */
  function calcularParidadPar4Bits(bits4) {
    let unos = 0;
    for (let i = 0; i < bits4.length; i++) {
      if (bits4[i] === "1") {
        unos++;
      }
    }
    return unos % 2 === 1 ? 1 : 0;
  }

  /** Calcula las 2 paridades pares de un byte: bits altos (0..3) y bits bajos (4..7). */
  function calcularParidadByte(bits8) {
    return {
      paridadAltos: calcularParidadPar4Bits(bits8.slice(0, 4)),
      paridadBajos: calcularParidadPar4Bits(bits8.slice(4, 8))
    };
  }

  /** Verifica si las 2 celdas de paridad recibidas coinciden con los 8 bits de datos. */
  function verificarParidadByte(bits8, bitParidadAltos, bitParidadBajos) {
    const esperada = calcularParidadByte(bits8);
    return (
      esperada.paridadAltos === bitParidadAltos &&
      esperada.paridadBajos === bitParidadBajos
    );
  }

  /** Construye el arreglo de 16 bits (0=Negro, 1=Blanco) de la matriz física 4x4. */
  function construirMatriz4x4(bits8, bitsReloj) {
    const matriz = new Array(CapaFisica.TOTAL_CELDAS).fill(0);
    const paridad = calcularParidadByte(bits8);

    // 4 esquinas fijas de anclaje y autocalibración
    matriz[CapaFisica.INDICE_ESQUINA_SUP_IZQ] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_SUP_DER] = 1;
    matriz[CapaFisica.INDICE_ESQUINA_INF_IZQ] = 0;
    matriz[CapaFisica.INDICE_ESQUINA_INF_DER] = 0;

    // 2 celdas de reloj diferencial ("01" o "10")
    matriz[CapaFisica.INDICES_RELOJ[0]] = bitsReloj[0] === "1" ? 1 : 0;
    matriz[CapaFisica.INDICES_RELOJ[1]] = bitsReloj[1] === "1" ? 1 : 0;

    // 8 celdas de datos (1 carácter ASCII exacto)
    for (let i = 0; i < CapaFisica.INDICES_CELDAS_DATOS.length; i++) {
      const celda = CapaFisica.INDICES_CELDAS_DATOS[i];
      matriz[celda] = bits8[i] === "1" ? 1 : 0;
    }

    // 2 celdas de paridad par (bits altos y bits bajos)
    matriz[CapaFisica.INDICE_PARIDAD_ALTOS] = paridad.paridadAltos;
    matriz[CapaFisica.INDICE_PARIDAD_BAJOS] = paridad.paridadBajos;

    return matriz;
  }

  function obtenerMatrizReposo() {
    return construirMatriz4x4(PATRON_REPOSO, RELOJ_PAR);
  }

  function obtenerMatrizPreambulo(numeroPulso) {
    return construirMatriz4x4(PATRON_PREAMBULO, obtenerBitsReloj(numeroPulso || 0));
  }

  function obtenerMatrizFin(bitsReloj) {
    return construirMatriz4x4(PATRON_FIN, bitsReloj || RELOJ_PAR);
  }

  /** Convierte un texto en la lista ordenada de tramas de 1 byte + trama FIN (10101010). */
  function prepararTramasDesdeTexto(texto) {
    const tramas = [];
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
  // 2. GESTOR DEL EMISOR (REINICIO LIMPIO + SIMPLEX EXACTO + STOP-AND-WAIT ARQ)
  // ==========================================================================

  class GestorEmisorStopAndWait {
    constructor(callbacks) {
      this.onPintarMatriz = callbacks.onPintarMatriz || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onActualizarBrilloAck = callbacks.onActualizarBrilloAck || function () {};
      this.onPruebaCompletada = callbacks.onPruebaCompletada || function () {};
      this.onFinalizar = callbacks.onFinalizar || function () {};

      this.tiempoPulsoMs = PULSO_DEFECTO_MS;
      this.timeoutAckMs = TIMEOUT_ACK_MS;
      this.sensibilidadAck = SENSIBILIDAD_ACK_DEFECTO; // Rango configurable: 2 a 30 (defecto +4)
      this.modoSimplex = true;

      // Banderas explícitas de control (se resetean siempre en reiniciarEstadoEmisor)
      this.transmitiendo = false;
      this.esperandoACK = false;
      this.estado = ESTADOS_EMISOR.REPOSO;
      this.idEjecucion = 0;

      // Registro centralizado de todos los setTimeout/setInterval activos para limpieza total
      this.temporizadoresTimeout = new Set();
      this.temporizadoresInterval = new Set();

      // Datos de la transmisión en curso
      this.tramasPendientes = [];
      this.indiceActual = 0;
      this.totalTramasDatos = 0;
      this.totalBitsUtiles = 0;
      this.intentosTramaActual = 0;
      this.etiquetaTramaActual = "";

      // Calibración y lectura en vivo del brillo central para detección de ACK
      this.brilloActualCentral = 0;
      this.brilloBaseContinuo = null;
      this.brilloBaseAck = null;

      // Métricas acumuladas y contadores específicos de la prueba actual (para la tabla)
      this.tiempoInicioMs = 0;
      this.textoActual = "";
      this.tramasEnviadas = 0;
      this.retransmisiones = 0;
      this.tramasEnviadasPrueba = 0;
      this.retransmisionesPrueba = 0;
      this.velocidadUtilBps = 0;
    }

    establecerTiempoPulso(ms) {
      this.tiempoPulsoMs = ms;
    }

    establecerTimeoutAck(ms) {
      this.timeoutAckMs = ms;
    }

    /** Ajusta la sensibilidad del detector ACK (2 a 30, por defecto +4). */
    establecerSensibilidadAck(valor) {
      this.sensibilidadAck = Math.max(2, Math.min(30, Number(valor) || SENSIBILIDAD_ACK_DEFECTO));
    }

    establecerModoSimplex(activado) {
      this.modoSimplex = Boolean(activado);
    }

    estaTransmitiendo() {
      return this.transmitiendo === true;
    }

    estaEsperandoAck() {
      return this.esperandoACK === true;
    }

    /** Programa un setTimeout rastreado para poder cancelarlo limpiamente al reiniciar. */
    programarTimeout(funcion, ms) {
      const id = setTimeout(() => {
        this.temporizadoresTimeout.delete(id);
        funcion();
      }, ms);
      this.temporizadoresTimeout.add(id);
      return id;
    }

    /** Promesa de espera exacta que queda registrada y cancelable por reiniciarEstadoEmisor(). */
    esperarMsControlado(ms, ejecucion) {
      return new Promise((resolver) => {
        this.programarTimeout(() => {
          resolver(this.idEjecucion === ejecucion);
        }, ms);
      });
    }

    /** Limpia TODOS los setTimeout y setInterval activos sin dejar temporizadores huérfanos. */
    limpiarTodosLosTemporizadores() {
      this.temporizadoresTimeout.forEach((id) => clearTimeout(id));
      this.temporizadoresTimeout.clear();

      this.temporizadoresInterval.forEach((id) => clearInterval(id));
      this.temporizadoresInterval.clear();
    }

    /**
     * REINICIO LIMPIO DE ESTADO DEL EMISOR:
     * Limpia cualquier temporizador activo, pone `transmitiendo = false` y
     * `esperandoACK = false`, limpia las referencias temporales de ACK y
     * devuelve la matriz óptica a REPOSO.
     *
     * ENTRADAS:
     * - mantenerEstadoVisual (boolean): si es true (al terminar con éxito), no
     *   sobrescribe el texto "COMPLETADO" por "REPOSO".
     */
    reiniciarEstadoEmisor(mantenerEstadoVisual) {
      this.idEjecucion++;
      this.limpiarTodosLosTemporizadores();

      this.transmitiendo = false;
      this.esperandoACK = false;
      this.brilloBaseAck = null;
      this.etiquetaTramaActual = "";
      this.tramasPendientes = [];
      this.indiceActual = 0;
      this.intentosTramaActual = 0;

      this.onPintarMatriz(obtenerMatrizReposo());

      if (!mantenerEstadoVisual) {
        this.estado = ESTADOS_EMISOR.REPOSO;
        this.onCambiarEstado(this.estado, "REPOSO");
      }

      this.onFinalizar(Boolean(mantenerEstadoVisual));
    }

    /** Devuelve los valores en vivo de brillo central y umbral ACK (brilloBase + sensibilidadAck). */
    obtenerEstadoBrilloAck() {
      const base =
        this.brilloBaseAck !== null
          ? this.brilloBaseAck
          : this.brilloBaseContinuo !== null
          ? this.brilloBaseContinuo
          : this.brilloActualCentral;
      const umbralAck = Math.min(250, base + this.sensibilidadAck);

      return {
        brilloActual: Math.round(this.brilloActualCentral),
        brilloBase: Math.round(base),
        umbralAck: Math.round(umbralAck),
        sensibilidadAck: this.sensibilidadAck,
        esperandoACK: this.esperandoACK
      };
    }

    /**
     * Inicia una nueva transmisión desde un estado 100% limpio.
     * Siempre reinicia primero cualquier resto de una prueba anterior.
     */
    iniciarTransmision(texto) {
      if (!texto || texto.length === 0) {
        return false;
      }

      // 1. Limpieza preventiva total antes de arrancar una nueva prueba
      this.reiniciarEstadoEmisor(false);

      this.idEjecucion++;
      const ejecucion = this.idEjecucion;

      const paquete = prepararTramasDesdeTexto(texto);
      this.textoActual = texto;
      this.tramasPendientes = paquete.tramas;
      this.totalTramasDatos = paquete.tramasDatos;
      this.totalBitsUtiles = paquete.totalBitsUtiles;
      this.indiceActual = 0;
      this.intentosTramaActual = 0;
      this.tramasEnviadasPrueba = 0;
      this.retransmisionesPrueba = 0;
      this.tiempoInicioMs = performance.now();
      this.transmitiendo = true;

      if (this.modoSimplex) {
        this.ejecutarEnvioSimplex(ejecucion);
      } else {
        this.ejecutarEnvioStopAndWait(ejecucion);
      }

      return true;
    }

    /**
     * MODO SIMPLEX (SIN ACK):
     * Avanza estrictamente cada T ms según el deslizador de velocidad.
     */
    async ejecutarEnvioSimplex(ejecucion) {
      // 1. Preámbulo: 2 pulsos de todas las celdas de datos en Blanco
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucion) return;
        this.estado = ESTADOS_EMISOR.PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `Enviando Preámbulo (${pulso + 1}/${PULSOS_PREAMBULO})...`);
        const sigue = await this.esperarMsControlado(this.tiempoPulsoMs, ejecucion);
        if (!sigue) return;
      }

      // 2. Tramas de datos (1 letra/pulso) y 3. Patrón FIN (10101010 durante 2 pulsos)
      for (let i = 0; i < this.tramasPendientes.length; i++) {
        if (this.idEjecucion !== ejecucion) return;

        const trama = this.tramasPendientes[i];

        if (trama.esFin) {
          this.estado = ESTADOS_EMISOR.FIN;
          const segundoReloj = trama.bitsReloj === RELOJ_PAR ? RELOJ_IMPAR : RELOJ_PAR;
          for (let p = 0; p < PULSOS_FIN; p++) {
            if (this.idEjecucion !== ejecucion) return;
            const reloj = p === 0 ? trama.bitsReloj : segundoReloj;
            this.onPintarMatriz(obtenerMatrizFin(reloj));
            this.onCambiarEstado(this.estado, `Enviando Fin (${p + 1}/${PULSOS_FIN})...`);
            const sigue = await this.esperarMsControlado(this.tiempoPulsoMs, ejecucion);
            if (!sigue) return;
          }
        } else {
          this.tramasEnviadas++;
          this.tramasEnviadasPrueba++;
          this.estado = ESTADOS_EMISOR.DATOS;
          this.onPintarMatriz(trama.matriz16);
          this.onCambiarEstado(
            this.estado,
            `Trama ${trama.numeroTrama}/${this.totalTramasDatos} (${trama.caracter})`
          );
          this.onActualizarTelemetria();
          const sigue = await this.esperarMsControlado(this.tiempoPulsoMs, ejecucion);
          if (!sigue) return;
        }
      }

      if (this.idEjecucion !== ejecucion) return;
      this.completarTransmision();
    }

    /** MODO STOP-AND-WAIT ARQ: emite 2 pulsos de Preámbulo y luego trama a trama esperando ACK. */
    async ejecutarEnvioStopAndWait(ejecucion) {
      for (let pulso = 0; pulso < PULSOS_PREAMBULO; pulso++) {
        if (this.idEjecucion !== ejecucion) return;
        this.estado = ESTADOS_EMISOR.PREAMBULO;
        this.onPintarMatriz(obtenerMatrizPreambulo(pulso));
        this.onCambiarEstado(this.estado, `Enviando Preámbulo (${pulso + 1}/${PULSOS_PREAMBULO})...`);
        const sigue = await this.esperarMsControlado(this.tiempoPulsoMs, ejecucion);
        if (!sigue) return;
      }

      if (this.idEjecucion !== ejecucion) return;
      this.enviarTramaArq(false, ejecucion);
    }

    /** Muestra una trama en ARQ, espera el salto de brillo ACK y retransmite si vence timeout. */
    enviarTramaArq(esRetransmision, ejecucion) {
      if (this.idEjecucion !== ejecucion) return;

      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.limpiarTodosLosTemporizadores();

      const trama = this.tramasPendientes[this.indiceActual];
      if (!trama.esFin) {
        this.tramasEnviadas++;
        this.tramasEnviadasPrueba++;
      }

      if (esRetransmision) {
        this.retransmisiones++;
        this.retransmisionesPrueba++;
        this.intentosTramaActual++;
      } else {
        this.intentosTramaActual = 1;
      }

      this.onPintarMatriz(trama.matriz16);
      this.onActualizarTelemetria();

      this.etiquetaTramaActual = trama.esFin
        ? "FIN"
        : `Trama ${trama.numeroTrama}/${this.totalTramasDatos}`;

      // Tomamos la lectura actual en el momento de entrar a esperar ACK (si la pantalla
      // del Emisor estaba más brillante durante el Preámbulo, el suelo se ajusta abajo al bajar).
      this.brilloBaseAck =
        this.brilloBaseContinuo !== null
          ? Math.min(this.brilloBaseContinuo, this.brilloActualCentral)
          : this.brilloActualCentral;
      this.esperandoACK = true;

      const info = this.obtenerEstadoBrilloAck();
      if (esRetransmision) {
        this.estado = ESTADOS_EMISOR.RETRANSMITIENDO;
        this.onCambiarEstado(
          this.estado,
          `Reenvío ${this.etiquetaTramaActual}: Esperando ACK (Brillo: ${info.brilloActual} / Umbral: ${info.umbralAck})`
        );
      } else {
        this.estado = ESTADOS_EMISOR.ESPERANDO_ACK;
        this.onCambiarEstado(
          this.estado,
          `${this.etiquetaTramaActual}: Esperando ACK (Brillo: ${info.brilloActual} / Umbral: ${info.umbralAck})`
        );
      }

      this.programarTimeout(() => {
        this.esperandoACK = false;
        if (this.idEjecucion !== ejecucion) return;

        if (this.intentosTramaActual >= MAX_RETRANSMISIONES) {
          this.reiniciarEstadoEmisor(false);
          this.onCambiarEstado(
            ESTADOS_EMISOR.ERROR,
            "Error: Sin respuesta ACK tras 12 reintentos"
          );
          return;
        }
        this.enviarTramaArq(true, ejecucion);
      }, this.timeoutAckMs);
    }

    /**
     * Recibe el brillo promedio central de la webcam del Emisor en cada fotograma:
     * - En REPOSO o PREAMBULO: sigue suavemente la luz ambiente actual (hacia arriba y abajo)
     *   para evitar que la base quede desfasada entre pruebas.
     * - En ESPERANDO_ACK / RETRANSMITIENDO: compara en vivo con el umbral ACK y notifica
     *   a la interfaz el brillo actual frente al umbral.
     */
    notificarBrilloCentralWebcam(brilloActual) {
      this.brilloActualCentral = brilloActual;

      if (!this.esperandoACK) {
        // Adaptamos la base en REPOSO / COMPLETADO (evitamos subirla durante el Preámbulo
        // blanco para que el reflejo de nuestra propia pantalla no dispare el umbral ACK)
        const puedeAdaptarLibre =
          this.estado === ESTADOS_EMISOR.REPOSO ||
          this.estado === ESTADOS_EMISOR.COMPLETADO;

        if (this.brilloBaseContinuo === null) {
          this.brilloBaseContinuo = brilloActual;
        } else if (puedeAdaptarLibre) {
          this.brilloBaseContinuo = 0.75 * this.brilloBaseContinuo + 0.25 * brilloActual;
        } else if (brilloActual < this.brilloBaseContinuo) {
          this.brilloBaseContinuo = 0.7 * this.brilloBaseContinuo + 0.3 * brilloActual;
        }

        this.onActualizarBrilloAck(this.obtenerEstadoBrilloAck());
        return;
      }

      // Si el brillo baja (por ejemplo al terminar el reflejo del Preámbulo blanco),
      // ajustamos inmediatamente el suelo oscuro para no arrastrar un umbral inflado.
      if (this.brilloBaseAck === null || brilloActual < this.brilloBaseAck) {
        this.brilloBaseAck = brilloActual;
      }

      const info = this.obtenerEstadoBrilloAck();
      this.onActualizarBrilloAck(info);

      // Actualizamos la etiqueta de estado con el brillo y umbral en vivo
      const prefijo =
        this.estado === ESTADOS_EMISOR.RETRANSMITIENDO
          ? `Reenvío ${this.etiquetaTramaActual}`
          : this.etiquetaTramaActual;
      this.onCambiarEstado(
        this.estado,
        `${prefijo}: Esperando ACK (Brillo: ${info.brilloActual} / Umbral: ${info.umbralAck})`
      );

      if (brilloActual >= info.umbralAck) {
        this.procesarAckRecibido();
      }
    }

    /** Procesa la detección de ACK y espera el fin del destello de 350 ms antes de avanzar. */
    procesarAckRecibido() {
      const ejecucion = this.idEjecucion;
      this.esperandoACK = false;
      this.limpiarTodosLosTemporizadores();
      this.indiceActual++;

      if (this.indiceActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.estado = ESTADOS_EMISOR.DATOS;
      this.onCambiarEstado(this.estado, `ACK OK (${this.etiquetaTramaActual})`);

      const espera = Math.max(TIEMPO_GUARDA_POST_ACK_MS, Math.min(this.tiempoPulsoMs, 500));
      this.programarTimeout(() => {
        this.enviarTramaArq(false, ejecucion);
      }, espera);
    }

    /** Calcula la velocidad útil real, guarda la prueba en el historial y reinicia el Emisor. */
    completarTransmision() {
      const segundos = Math.max(0.001, (performance.now() - this.tiempoInicioMs) / 1000);
      this.velocidadUtilBps = this.totalBitsUtiles / segundos;

      const resumenPrueba = {
        rol: "Emisor",
        modo: this.modoSimplex ? "Simplex" : "Con ACK",
        pulsoMs: this.tiempoPulsoMs,
        velocidadBps: Number(this.velocidadUtilBps.toFixed(2)),
        tramas: this.tramasEnviadasPrueba,
        errores: 0,
        reenvios: this.retransmisionesPrueba,
        mensaje: this.textoActual
      };

      this.estado = ESTADOS_EMISOR.COMPLETADO;
      this.onCambiarEstado(this.estado, "COMPLETADO");
      this.onActualizarTelemetria();
      this.onPruebaCompletada(resumenPrueba);

      // Limpieza total de banderas y temporizadores conservando "COMPLETADO" en pantalla
      this.reiniciarEstadoEmisor(true);
    }

    /** Detiene manualmente la transmisión llamando al reinicio limpio completo. */
    detenerTransmision() {
      this.reiniciarEstadoEmisor(false);
    }
  }

  // ==========================================================================
  // 3. GESTOR DEL RECEPTOR (PREÁMBULO 2 PULSOS, DOBLE PARIDAD, ASCII Y FIN 10101010)
  // ==========================================================================

  class GestorReceptorStopAndWait {
    constructor(callbacks) {
      this.onActualizarMensaje = callbacks.onActualizarMensaje || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onEnviarAck = callbacks.onEnviarAck || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onPruebaCompletada = callbacks.onPruebaCompletada || function () {};

      this.modoSimplex = true;
      this.tiempoPulsoReferenciaMs = PULSO_DEFECTO_MS;
      this.timeoutAckReferenciaMs = TIMEOUT_ACK_MS;

      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.textoAcumulado = "";
      this.ultimoRelojAceptado = null;
      this.numeroTramaRecibida = 0;
      this.erroresPruebaActual = 0;
      this.tiempoInicioRecepcionMs = 0;

      this.ultimaFirma = "";
      this.fotogramasEstables = 0;
      this.tiempoUltimoErrorMs = 0;
      this.tiempoUltimoAckMs = 0;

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

      // 1. Estabilidad de 2 fotogramas consecutivos iguales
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

      // 2. Reloj diferencial válido y doble paridad par
      if (!esRelojValido(bitsReloj) || !verificarParidadByte(bitsDatos, pAltos, pBajos)) {
        if (
          this.estado === ESTADOS_RECEPTOR.RECIBIENDO &&
          ahoraMs - this.tiempoUltimoErrorMs >= this.tiempoPulsoReferenciaMs
        ) {
          this.tramasCorruptasDescartadas++;
          this.erroresPruebaActual++;
          this.tiempoUltimoErrorMs = ahoraMs;
          this.onCambiarEstado("error", "Error de paridad (descartada)");
          this.onActualizarTelemetria();
        }
        return;
      }

      // 3. Estado REPOSO: en cuanto detectamos el PREAMBULO ("11111111"), pasamos
      //    inmediatamente a RECIBIENDO con `ultimoRelojAceptado = null` para aceptar
      //    la Trama 1 al instante aunque el emisor se quede estático esperando el ACK.
      if (this.estado === ESTADOS_RECEPTOR.REPOSO) {
        if (bitsDatos === PATRON_PREAMBULO) {
          this.estado = ESTADOS_RECEPTOR.RECIBIENDO;
          this.textoAcumulado = "";
          this.ultimoRelojAceptado = null;
          this.numeroTramaRecibida = 0;
          this.erroresPruebaActual = 0;
          this.tiempoInicioRecepcionMs = ahoraMs;
          this.tiempoUltimoAckMs = 0;
          this.onActualizarMensaje("");
          this.onCambiarEstado("activo", "Preámbulo OK -> Leyendo Trama 1");
        }
        return;
      }

      // --- ESTADO: RECIBIENDO ---

      // Mientras el emisor siga mostrando los pulsos de PREAMBULO, seguimos listos para Trama 1
      if (bitsDatos === PATRON_PREAMBULO) {
        return;
      }

      // 4. Patrón FIN ("10101010"): enviamos ACK de cierre (en ARQ), registramos la prueba y volvemos a REPOSO
      if (bitsDatos === PATRON_FIN) {
        this.emitirAckSiProcede(ahoraMs);
        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps =
          (this.textoAcumulado.length * CapaFisica.BITS_POR_CARACTER) / segundos;

        const resumenPrueba = {
          rol: "Receptor",
          modo: this.modoSimplex ? "Simplex" : "Con ACK",
          pulsoMs: this.tiempoPulsoReferenciaMs,
          velocidadBps: Number(this.velocidadRecepcionBps.toFixed(2)),
          tramas: this.numeroTramaRecibida,
          errores: this.erroresPruebaActual,
          reenvios: 0,
          mensaje: this.textoAcumulado
        };

        this.estado = ESTADOS_RECEPTOR.REPOSO;
        this.ultimoRelojAceptado = null;
        this.onCambiarEstado("completado", "FIN recibido -> Esperando Preámbulo...");
        this.onActualizarTelemetria();
        this.onPruebaCompletada(resumenPrueba);
        return;
      }

      if (bitsDatos === PATRON_REPOSO) {
        this.estado = ESTADOS_RECEPTOR.REPOSO;
        this.ultimoRelojAceptado = null;
        this.onCambiarEstado("reposo", "Esperando Preámbulo...");
        return;
      }

      // 5. Trama NUEVA: primera trama tras preámbulo (`ultimoRelojAceptado === null`)
      //    o cualquier trama siguiente con cambio de reloj diferencial ("01" <-> "10")
      if (this.ultimoRelojAceptado === null || bitsReloj !== this.ultimoRelojAceptado) {
        const caracter = CapaFisica.decodificarByteACaracter(bitsDatos);
        if (caracter === null) {
          if (ahoraMs - this.tiempoUltimoErrorMs >= this.tiempoPulsoReferenciaMs) {
            this.tramasCorruptasDescartadas++;
            this.erroresPruebaActual++;
            this.tiempoUltimoErrorMs = ahoraMs;
            this.onActualizarTelemetria();
          }
          return;
        }

        this.ultimoRelojAceptado = bitsReloj;
        this.textoAcumulado += caracter;
        this.numeroTramaRecibida++;
        this.tramasRecibidasOk++;

        const segundos = Math.max(0.001, (ahoraMs - this.tiempoInicioRecepcionMs) / 1000);
        this.velocidadRecepcionBps =
          (this.textoAcumulado.length * CapaFisica.BITS_POR_CARACTER) / segundos;

        this.onActualizarMensaje(this.textoAcumulado);

        if (this.modoSimplex) {
          this.onCambiarEstado("activo", `Trama ${this.numeroTramaRecibida} recibida ('${caracter}')`);
        } else {
          this.onCambiarEstado("ack", `Trama ${this.numeroTramaRecibida} recibida -> Enviando ACK`);
          this.emitirAckSiProcede(ahoraMs);
        }

        this.onActualizarTelemetria();
        return;
      }

      // 6. Trama DUPLICADA (mismo reloj -> posible ACK perdido en el aire, reenviamos ACK)
      const cooldown = this.timeoutAckReferenciaMs + MARGEN_REENVIO_ACK_MS;
      if (
        !this.modoSimplex &&
        this.tiempoUltimoAckMs > 0 &&
        ahoraMs - this.tiempoUltimoAckMs >= cooldown
      ) {
        this.onCambiarEstado("ack", `Trama ${this.numeroTramaRecibida} repetida -> Reenviando ACK`);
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

  ambitoGlobal.CapaEnlace = {
    PATRON_REPOSO: PATRON_REPOSO,
    PATRON_PREAMBULO: PATRON_PREAMBULO,
    PATRON_FIN: PATRON_FIN,
    RELOJ_PAR: RELOJ_PAR,
    RELOJ_IMPAR: RELOJ_IMPAR,
    PULSO_DEFECTO_MS: PULSO_DEFECTO_MS,
    DURACION_ACK_MS: DURACION_ACK_MS,
    TIMEOUT_ACK_MS: TIMEOUT_ACK_MS,
    SENSIBILIDAD_ACK_DEFECTO: SENSIBILIDAD_ACK_DEFECTO,
    ESTADOS_EMISOR: ESTADOS_EMISOR,
    ESTADOS_RECEPTOR: ESTADOS_RECEPTOR,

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
