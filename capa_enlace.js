/* ============================================================================
   ARCHIVO: capa_enlace.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 2 — CAPA DE ENLACE DE DATOS (DATA LINK)

   PROPÓSITO DEL ARCHIVO:
   Garantiza una comunicación fiable punto a punto sobre el canal óptico ruidoso
   que ofrece la Capa Física. Se encarga de:
   1. Entramado (Framing):
      Trocear la corriente de bits ASCII en bloques fijos de 12 bits y añadir
      señalización visual de inicio (PREÁMBULO) y fin (FIN_MENSAJE).
   2. Detección de errores (Control de Errores):
      Añadir un Bit de Paridad Par (Celda 15). Si el ruido óptico invierte un
      bit durante el vuelo por el aire, el receptor detecta paridad impar y
      descarta la trama corrupta sin enviar ACK.
   3. Control de duplicados y sincronización de tramas:
      Alternar un Bit de Secuencia / Reloj (Celda 3: 0 -> 1 -> 0 -> 1) en cada
      trama nueva. Así el receptor sabe cuándo ha llegado una trama distinta
      (aunque contenga los mismos 12 bits) y evita leer dos veces la misma trama.
   4. Protocolo Stop-and-Wait ARQ (Automatic Repeat reQuest):
      El Emisor muestra una trama y se detiene esperando confirmación visual
      (destello blanco brillante ACK durante 400 ms). Si el temporizador
      (timeout, 1500 ms por defecto) expira sin recibir ACK, retransmite la
      misma trama automáticamente. También soporta "Modo sin ACK (Simplex)".

   PROPIEDAD MATEMÁTICA DESTACABLE PARA LA DEFENSA EN CLASE:
   En ASCII estándar de 7 bits (0x00 a 0x7F), el bit más significativo de cada
   carácter siempre es '0' (0xxxxxxx). Al agrupar los bits de 12 en 12:
   - Los bloques pares empiezan en el bit 0 de un carácter -> su bit 0 es '0'.
   - Los bloques impares empiezan en el bit 4 de un carácter -> su bit 4 es '0'.
   Por tanto, ni el PREÁMBULO ("111111111111") ni FIN_MENSAJE ("101010101010",
   que tiene '1' en las posiciones 0 y 4) pueden aparecer por casualidad dentro
   de un mensaje ASCII estándar.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  // Referencia al módulo de Capa Física (cargado previamente en index.html)
  const CapaFisica = ambitoGlobal.CapaFisica;

  // ==========================================================================
  // CONSTANTES DEL PROTOCOLO DE CAPA DE ENLACE
  // ==========================================================================

  /** Patrón de las 12 celdas de datos en estado REPOSO (todo negro). */
  const PATRON_REPOSO = "000000000000";

  /** Patrón de PREÁMBULO (INICIO_MENSAJE): 12 celdas de datos en blanco durante 2 pulsos. */
  const PATRON_INICIO_MENSAJE = "111111111111";

  /** Patrón fijo de FIN_MENSAJE: alternancia 101010101010. */
  const PATRON_FIN_MENSAJE = "101010101010";

  /** Número de pulsos que permanece visible el preámbulo INICIO_MENSAJE. */
  const PULSOS_PREAMBULO = 2;

  /** Duración en milisegundos del cuadrado blanco brillante ACK del Receptor. */
  const DURACION_ACK_MS = 400;

  /**
   * Tiempo de guarda (ms) que espera el Emisor tras detectar un ACK antes de
   * mostrar la siguiente trama, asegurando que el destello blanco de 400 ms
   * del Receptor ya se haya apagado y no se confunda con un segundo ACK.
   */
  const TIEMPO_GUARDA_POST_ACK_MS = 460;

  /**
   * Subida mínima de brillo (escala 0-255) en la zona central de la webcam del
   * Emisor respecto a la línea base oscura para dar por recibido el ACK.
   */
  const UMBRAL_SALTO_BRILLO_ACK = 35;

  /**
   * Número de fotogramas consecutivos idénticos exigidos por el Receptor para
   * dar por estable una lectura óptica. Evita leer fotogramas capturados a
   * mitad de un cambio de pantalla (efecto rolling shutter).
   */
  const FOTOGRAMAS_ESTABILIDAD = 2;

  /**
   * Margen extra (ms) sobre el timeout del Emisor antes de reenviar ACK por una
   * trama duplicada, garantizando que el Emisor complete su retransmisión y esté
   * listo para escuchar el nuevo destello blanco.
   */
  const MARGEN_REENVIO_ACK_DUPLICADO_MS = 150;

  /** Límite de seguridad de retransmisiones consecutivas para una misma trama. */
  const MAX_RETRANSMISIONES_POR_TRAMA = 12;

  /** Estados posibles de la máquina de estados del Emisor. */
  const ESTADOS_EMISOR = {
    REPOSO: "REPOSO",
    ENVIANDO_PREAMBULO: "ENVIANDO_PREAMBULO",
    ENVIANDO_TRAMA: "ENVIANDO_TRAMA",
    ESPERANDO_ACK: "ESPERANDO_ACK",
    RETRANSMITIENDO: "RETRANSMITIENDO",
    ENVIANDO_FIN: "ENVIANDO_FIN",
    COMPLETADO: "COMPLETADO"
  };

  /** Estados posibles de la máquina de estados del Receptor. */
  const ESTADOS_RECEPTOR = {
    REPOSO: "REPOSO",
    RECIBIENDO: "RECIBIENDO"
  };

  // ==========================================================================
  // 1. FUNCIONES PURAS DE ENTRAMADO, PARIDAD Y CONSTRUCCIÓN DE LA MATRIZ 4x4
  // ==========================================================================

  /**
   * Trocea una cadena continua de bits en bloques exactos de 12 bits.
   *
   * ENTRADAS:
   * - cadenaBits (string): Secuencia binaria generada por CapaFisica.codificarTextoABits().
   *
   * PROCESO:
   * 1. Si la longitud no es múltiplo de 12, añade ceros ('0') de relleno al final.
   * 2. Corta la cadena en subcadenas de 12 caracteres cada una.
   *
   * SALIDA:
   * - (string[]): Arreglo de bloques de 12 bits listos para empaquetarse en tramas.
   */
  function dividirBitsEnBloquesDe12(cadenaBits) {
    const tamanoBloque = CapaFisica.BITS_DATOS_POR_TRAMA; // 12 bits
    let bitsRellenados = cadenaBits;

    const resto = bitsRellenados.length % tamanoBloque;
    if (resto !== 0) {
      const cerosFaltantes = tamanoBloque - resto;
      bitsRellenados += "0".repeat(cerosFaltantes);
    }

    const listaBloques = [];
    for (let i = 0; i < bitsRellenados.length; i += tamanoBloque) {
      listaBloques.push(bitsRellenados.slice(i, i + tamanoBloque));
    }

    return listaBloques;
  }

  /**
   * Calcula el Bit de Paridad Par para un bloque de 12 bits de datos.
   *
   * REGLA DE PARIDAD PAR (EVEN PARITY):
   * - Si la cantidad de unos ('1') en los 12 bits es IMPAR -> devuelve 1.
   * - Si la cantidad de unos ('1') en los 12 bits es PAR   -> devuelve 0.
   * De este modo, sumando los 12 bits de datos más el bit de paridad, el total
   * de unos en la trama SIEMPRE es un número par.
   *
   * ENTRADAS:
   * - bitsDatos12 (string): Cadena de 12 bits ('0' o '1').
   *
   * SALIDA:
   * - (number): 0 o 1.
   */
  function calcularBitParidadPar(bitsDatos12) {
    let cantidadUnos = 0;

    for (let i = 0; i < bitsDatos12.length; i++) {
      if (bitsDatos12[i] === "1") {
        cantidadUnos++;
      }
    }

    // Si el resto de dividir entre 2 es 1 (impar), añadimos un '1' para hacerlo par
    return cantidadUnos % 2 === 1 ? 1 : 0;
  }

  /**
   * Verifica en el Receptor si los 12 bits recibidos cumplen la paridad par
   * con respecto al Bit de Paridad leído en la Celda 15.
   *
   * ENTRADAS:
   * - bitsDatos12 (string): Los 12 bits decodificados de las celdas de datos.
   * - bitParidadRecibido (number): El bit (0 o 1) leído en la Celda 15.
   *
   * SALIDA:
   * - (boolean): true si la paridad es válida; false si hubo error de transmisión.
   */
  function verificarBitParidad(bitsDatos12, bitParidadRecibido) {
    const paridadEsperada = calcularBitParidadPar(bitsDatos12);
    return paridadEsperada === bitParidadRecibido;
  }

  /**
   * Ensambla el arreglo de 16 bits (0 o 1) que se pintará en la matriz física 4x4.
   *
   * DISTRIBUCIÓN FIJA:
   * - Celda 0  = 1 (Referencia de Blanco siempre activa)
   * - Celda 12 = 0 (Referencia de Negro siempre activa)
   * - Celda 3  = bitSecuencia (0 o 1 alternante)
   * - Celda 15 = bitParidadPar calculado automáticamente sobre bitsDatos12
   * - Resto de 12 celdas = bitsDatos12
   *
   * ENTRADAS:
   * - bitsDatos12 (string): Cadena de exactamente 12 bits ('0' o '1').
   * - bitSecuencia (number): 0 o 1.
   *
   * SALIDA:
   * - (number[]): Arreglo de 16 enteros (0 o 1) listos para la pantalla.
   */
  function construirMatriz4x4(bitsDatos12, bitSecuencia) {
    const matriz = new Array(CapaFisica.TOTAL_CELDAS).fill(0);
    const bitParidad = calcularBitParidadPar(bitsDatos12);

    // 1. Esquinas fijas de autocalibración (Capa Física)
    matriz[CapaFisica.INDICE_REFERENCIA_BLANCO] = 1;
    matriz[CapaFisica.INDICE_REFERENCIA_NEGRO] = 0;

    // 2. Esquinas de control de Capa de Enlace
    matriz[CapaFisica.INDICE_BIT_SECUENCIA] = bitSecuencia;
    matriz[CapaFisica.INDICE_BIT_PARIDAD] = bitParidad;

    // 3. Relleno de las 12 celdas de datos útiles
    for (let i = 0; i < CapaFisica.INDICES_CELDAS_DATOS.length; i++) {
      const indiceCelda = CapaFisica.INDICES_CELDAS_DATOS[i];
      matriz[indiceCelda] = bitsDatos12[i] === "1" ? 1 : 0;
    }

    return matriz;
  }

  /**
   * Devuelve la matriz 4x4 correspondiente al estado REPOSO:
   * 12 celdas de datos en negro, manteniendo las dos esquinas de referencia
   * (Celda 0 blanca y Celda 12 negra) para alinear las cámaras antes de empezar.
   */
  function obtenerMatrizReposo() {
    return construirMatriz4x4(PATRON_REPOSO, 0);
  }

  /**
   * Devuelve la matriz 4x4 del preámbulo INICIO_MENSAJE:
   * 12 celdas de datos en blanco y bit de secuencia = 1.
   * Así la primera trama real (que usará bit de secuencia = 0) siempre provocará
   * un cambio claro de secuencia (1 -> 0) en el receptor.
   */
  function obtenerMatrizPreambulo() {
    return construirMatriz4x4(PATRON_INICIO_MENSAJE, 1);
  }

  /**
   * Convierte un mensaje de texto en la lista completa de tramas de enlace
   * (tramas de datos de 12 bits + trama final FIN_MENSAJE).
   *
   * ENTRADAS:
   * - texto (string): Mensaje del usuario.
   *
   * SALIDA:
   * - (Object): { bitsOriginales, totalBitsUtiles, tramas[] }
   */
  function prepararTramasDesdeTexto(texto) {
    const bitsOriginales = CapaFisica.codificarTextoABits(texto);
    const bloquesDe12 = dividirBitsEnBloquesDe12(bitsOriginales);
    const listaTramas = [];

    // El preámbulo usa bitSecuencia = 1, por lo que la trama 0 empieza en 0
    let bitSecuenciaActual = 0;

    for (let i = 0; i < bloquesDe12.length; i++) {
      const bitsDatos = bloquesDe12[i];
      const bitParidad = calcularBitParidadPar(bitsDatos);
      const matriz16 = construirMatriz4x4(bitsDatos, bitSecuenciaActual);

      listaTramas.push({
        numeroTrama: i + 1,
        bitsDatos: bitsDatos,
        bitSecuencia: bitSecuenciaActual,
        bitParidad: bitParidad,
        matriz16: matriz16,
        esFin: false
      });

      // Alternamos el bit de secuencia (0 -> 1 -> 0 -> 1...) para la siguiente trama
      bitSecuenciaActual = bitSecuenciaActual === 0 ? 1 : 0;
    }

    // Añadimos la trama especial FIN_MENSAJE al final con el siguiente bit de secuencia
    listaTramas.push({
      numeroTrama: listaTramas.length + 1,
      bitsDatos: PATRON_FIN_MENSAJE,
      bitSecuencia: bitSecuenciaActual,
      bitParidad: calcularBitParidadPar(PATRON_FIN_MENSAJE),
      matriz16: construirMatriz4x4(PATRON_FIN_MENSAJE, bitSecuenciaActual),
      esFin: true
    });

    return {
      bitsOriginales: bitsOriginales,
      totalBitsUtiles: bitsOriginales.length,
      tramasDatos: bloquesDe12.length,
      tramas: listaTramas
    };
  }

  // ==========================================================================
  // 2. GESTOR DEL EMISOR (MÁQUINA DE ESTADOS STOP-AND-WAIT ARQ / SIMPLEX)
  // ==========================================================================

  /**
   * Clase que controla todo el ciclo de vida de transmisión del Portátil Emisor.
   * Soporta tanto Stop-and-Wait ARQ (con detección óptica de ACK y retransmisión
   * por timeout) como el Modo sin ACK (Simplex).
   */
  class GestorEmisorStopAndWait {
    constructor(callbacks) {
      // Callbacks hacia la interfaz (app.js) para mantener la separación por capas
      this.onPintarMatriz = callbacks.onPintarMatriz || function () {};
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarProgreso = callbacks.onActualizarProgreso || function () {};
      this.onRegistrarLog = callbacks.onRegistrarLog || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};
      this.onFinalizar = callbacks.onFinalizar || function () {};

      // Parámetros configurables desde la interfaz
      this.tiempoPulsoMs = 300;
      this.timeoutAckMs = 1500;
      this.modoSimplex = false;

      // Estado interno de transmisión
      this.estado = ESTADOS_EMISOR.REPOSO;
      this.tramasPendientes = [];
      this.indiceTramaActual = 0;
      this.totalTramasDatos = 0;
      this.totalBitsUtiles = 0;
      this.intentosTramaActual = 0;

      // Control de temporizadores
      this.temporizadorPrincipal = null;
      this.temporizadorTimeoutAck = null;

      // Variables para detección de ACK (subida brusca de brillo central)
      this.esperandoSubidaAck = false;
      this.brilloBaseContinuo = null;
      this.brilloBaseAck = null;

      // Métricas de telemetría del Emisor
      this.tiempoInicioTransmisionMs = 0;
      this.tramasEnviadas = 0;
      this.retransmisiones = 0;
      this.velocidadUtilBps = 0;
    }

    /** Actualiza el tiempo de pulso en milisegundos (150 ms - 1000 ms). */
    establecerTiempoPulso(milisegundos) {
      this.tiempoPulsoMs = milisegundos;
    }

    /** Actualiza el tiempo máximo de espera de ACK (timeout). */
    establecerTimeoutAck(milisegundos) {
      this.timeoutAckMs = milisegundos;
    }

    /** Activa o desactiva el modo sin ACK (Simplex). */
    establecerModoSimplex(activado) {
      this.modoSimplex = Boolean(activado);
    }

    /** Indica si actualmente hay una transmisión en curso. */
    estaTransmitiendo() {
      return (
        this.estado !== ESTADOS_EMISOR.REPOSO &&
        this.estado !== ESTADOS_EMISOR.COMPLETADO
      );
    }

    /** Indica si el Emisor necesita leer el brillo central de su webcam buscando un ACK. */
    estaEsperandoAck() {
      return (
        this.estado === ESTADOS_EMISOR.ESPERANDO_ACK ||
        this.estado === ESTADOS_EMISOR.RETRANSMITIENDO
      );
    }

    /** Reinicia los contadores acumulados del Emisor. */
    reiniciarMetricas() {
      this.tramasEnviadas = 0;
      this.retransmisiones = 0;
      this.velocidadUtilBps = 0;
    }

    /** Cancela todos los temporizadores activos de forma segura. */
    limpiarTemporizadores() {
      if (this.temporizadorPrincipal !== null) {
        clearTimeout(this.temporizadorPrincipal);
        this.temporizadorPrincipal = null;
      }
      if (this.temporizadorTimeoutAck !== null) {
        clearTimeout(this.temporizadorTimeoutAck);
        this.temporizadorTimeoutAck = null;
      }
    }

    /**
     * Inicia la transmisión óptica de un mensaje de texto completo.
     *
     * PROCESO:
     * 1. Codifica el texto a tramas de 12 bits + FIN_MENSAJE.
     * 2. Envía el Preámbulo INICIO_MENSAJE durante 2 pulsos (2 * tiempoPulsoMs).
     * 3. Lanza el envío secuencial de cada trama según el modo elegido.
     */
    iniciarTransmision(texto) {
      if (!texto || texto.length === 0) {
        this.onRegistrarLog("EMISOR", "Escribe un mensaje antes de pulsar Enviar.", "aviso");
        return false;
      }

      this.limpiarTemporizadores();

      const paquete = prepararTramasDesdeTexto(texto);
      this.tramasPendientes = paquete.tramas;
      this.totalTramasDatos = paquete.tramasDatos;
      this.totalBitsUtiles = paquete.totalBitsUtiles;
      this.indiceTramaActual = 0;
      this.intentosTramaActual = 0;
      this.tiempoInicioTransmisionMs = performance.now();

      const modoTexto = this.modoSimplex ? "Simplex (sin ACK)" : "Stop-and-Wait ARQ";
      this.onRegistrarLog(
        "EMISOR",
        `Iniciando envío (${modoTexto}): "${texto}" -> ${this.totalBitsUtiles} bits útiles en ${this.totalTramasDatos} tramas de 12 bits.`,
        "info"
      );

      // Fase 1: Emitir Preámbulo (INICIO_MENSAJE) durante exactamente 2 pulsos
      this.estado = ESTADOS_EMISOR.ENVIANDO_PREAMBULO;
      this.onPintarMatriz(obtenerMatrizPreambulo());
      this.onCambiarEstado(this.estado, "ENVIANDO PREÁMBULO (2 PULSOS)");
      this.onActualizarProgreso(0, this.totalTramasDatos, "Enviando preámbulo INICIO_MENSAJE...");

      const duracionPreambuloMs = this.tiempoPulsoMs * PULSOS_PREAMBULO;
      this.temporizadorPrincipal = setTimeout(() => {
        this.enviarTramaActual(false);
      }, duracionPreambuloMs);

      return true;
    }

    /**
     * Muestra en la matriz 4x4 la trama actual y gestiona su confirmación o avance.
     *
     * ENTRADAS:
     * - esRetransmision (boolean): true si se reenvía tras vencer el timeout de ACK.
     */
    enviarTramaActual(esRetransmision) {
      if (this.indiceTramaActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.limpiarTemporizadores();

      const trama = this.tramasPendientes[this.indiceTramaActual];
      this.tramasEnviadas++;

      if (esRetransmision) {
        this.retransmisiones++;
        this.intentosTramaActual++;
      } else {
        this.intentosTramaActual = 1;
      }

      // Pintamos los 16 bits físicos en la pantalla del Emisor
      this.onPintarMatriz(trama.matriz16);
      this.onActualizarTelemetria();

      const etiquetaTrama = trama.esFin
        ? "FIN_MENSAJE"
        : `TRAMA ${trama.numeroTrama}/${this.totalTramasDatos}`;

      // ----------------------------------------------------------------------
      // RAMA A: MODO SIN ACK (SIMPLEX) — Envío continuo temporizado por pulso
      // ----------------------------------------------------------------------
      if (this.modoSimplex) {
        this.estado = trama.esFin ? ESTADOS_EMISOR.ENVIANDO_FIN : ESTADOS_EMISOR.ENVIANDO_TRAMA;
        const textoEstado = trama.esFin
          ? "ENVIANDO FIN DE MENSAJE"
          : `ENVIANDO ${etiquetaTrama}`;

        this.onCambiarEstado(this.estado, textoEstado);
        this.onActualizarProgreso(
          trama.esFin ? this.totalTramasDatos : trama.numeroTrama,
          this.totalTramasDatos,
          `${textoEstado} (Seq=${trama.bitSecuencia}, Par=${trama.bitParidad})`
        );

        this.onRegistrarLog(
          "EMISOR",
          `[Simplex] ${etiquetaTrama} enviada -> Datos=${trama.bitsDatos}, Seq=${trama.bitSecuencia}, Par=${trama.bitParidad}.`,
          "info"
        );

        // El patrón FIN_MENSAJE se mantiene 2 pulsos en Simplex para máxima seguridad
        const duracionEstaTrama = trama.esFin ? this.tiempoPulsoMs * 2 : this.tiempoPulsoMs;
        this.temporizadorPrincipal = setTimeout(() => {
          this.indiceTramaActual++;
          this.enviarTramaActual(false);
        }, duracionEstaTrama);
        return;
      }

      // ----------------------------------------------------------------------
      // RAMA B: PROTOCOLO STOP-AND-WAIT ARQ — Espera confirmación óptica ACK
      // ----------------------------------------------------------------------
      if (esRetransmision) {
        this.estado = ESTADOS_EMISOR.RETRANSMITIENDO;
        this.onCambiarEstado(
          this.estado,
          `RETRANSMITIENDO ${etiquetaTrama} (#${this.intentosTramaActual})`
        );
        this.onRegistrarLog(
          "EMISOR",
          `Timeout (${this.timeoutAckMs} ms) sin ACK. Retransmitiendo ${etiquetaTrama} (intento ${this.intentosTramaActual}).`,
          "aviso"
        );
      } else {
        this.estado = ESTADOS_EMISOR.ESPERANDO_ACK;
        this.onCambiarEstado(this.estado, `ESPERANDO ACK (${etiquetaTrama})`);
        this.onRegistrarLog(
          "EMISOR",
          `${etiquetaTrama} en pantalla (Datos=${trama.bitsDatos}, Seq=${trama.bitSecuencia}, Par=${trama.bitParidad}). Esperando ACK...`,
          "info"
        );
      }

      this.onActualizarProgreso(
        trama.esFin ? this.totalTramasDatos : trama.numeroTrama - 1,
        this.totalTramasDatos,
        esRetransmision
          ? `Retransmitiendo ${etiquetaTrama} (intento ${this.intentosTramaActual})...`
          : `Esperando ACK de ${etiquetaTrama}...`
      );

      // Fijamos la línea base oscura del detector de brillo central usando la referencia
      // medida justo antes de mostrar la trama (así un ACK rápido no contamina la base)
      this.esperandoSubidaAck = true;
      this.brilloBaseAck = this.brilloBaseContinuo;

      // Programamos el temporizador de TIMEOUT del protocolo Stop-and-Wait ARQ
      this.temporizadorTimeoutAck = setTimeout(() => {
        this.esperandoSubidaAck = false;

        if (this.intentosTramaActual >= MAX_RETRANSMISIONES_POR_TRAMA) {
          this.onRegistrarLog(
            "EMISOR",
            `Transmisión abortada: se superó el límite de ${MAX_RETRANSMISIONES_POR_TRAMA} retransmisiones sin recibir ACK.`,
            "error"
          );
          this.detenerTransmision();
          return;
        }

        // Retransmitimos exactamente la misma trama (mismo bit de secuencia y datos)
        this.enviarTramaActual(true);
      }, this.timeoutAckMs);
    }

    /**
     * Recibe el brillo promedio actual del centro de la webcam del Emisor:
     * - Cuando NO está esperando ACK: actualiza suavemente la línea base oscura
     *   de la pantalla del otro portátil.
     * - Cuando SÍ está esperando ACK: comprueba si se ha producido la subida
     *   brusca de brillo causada por el cuadrado blanco ACK del Receptor.
     *
     * ENTRADAS:
     * - brilloCentralActual (number): Brillo medio (0..255) devuelto por CapaFisica.
     */
    notificarBrilloCentralWebcam(brilloCentralActual) {
      // Mientras no esperamos ACK, mantenemos actualizada la línea base oscura
      // (filtrando suavemente con media móvil exponencial)
      if (!this.esperandoSubidaAck || !this.estaEsperandoAck()) {
        if (this.brilloBaseContinuo === null) {
          this.brilloBaseContinuo = brilloCentralActual;
        } else if (brilloCentralActual < this.brilloBaseContinuo + UMBRAL_SALTO_BRILLO_ACK * 0.6) {
          // Solo adaptamos la línea base si la pantalla está oscura (ignoramos restos de un ACK)
          this.brilloBaseContinuo =
            0.8 * this.brilloBaseContinuo + 0.2 * brilloCentralActual;
        }
        return;
      }

      // Si todavía no había línea base previa (ej. cámara recién encendida), tomamos esta lectura
      if (this.brilloBaseAck === null) {
        this.brilloBaseAck = brilloCentralActual;
        return;
      }

      // Comprobamos si se ha producido la subida brusca de brillo del ACK blanco
      const saltoBrillo = brilloCentralActual - this.brilloBaseAck;
      if (saltoBrillo >= UMBRAL_SALTO_BRILLO_ACK) {
        this.procesarAckRecibido(saltoBrillo);
      }
    }

    /**
     * Procesa la confirmación ACK detectada y planifica el envío de la siguiente trama.
     */
    procesarAckRecibido(saltoBrillo) {
      this.esperandoSubidaAck = false;
      this.limpiarTemporizadores();

      const trama = this.tramasPendientes[this.indiceTramaActual];
      const etiquetaTrama = trama.esFin
        ? "FIN_MENSAJE"
        : `TRAMA ${trama.numeroTrama}/${this.totalTramasDatos}`;

      this.onRegistrarLog(
        "EMISOR",
        `ACK óptico detectado (+${saltoBrillo.toFixed(1)} brillo) para ${etiquetaTrama}.`,
        "exito"
      );

      this.onActualizarProgreso(
        trama.esFin ? this.totalTramasDatos : trama.numeroTrama,
        this.totalTramasDatos,
        `ACK recibido para ${etiquetaTrama}. Preparando siguiente trama...`
      );

      // Avanzamos al siguiente índice y esperamos a que termine el destello ACK de 400 ms
      this.indiceTramaActual++;
      const esperaAntesDeSiguiente = Math.max(TIEMPO_GUARDA_POST_ACK_MS, this.tiempoPulsoMs);

      if (this.indiceTramaActual >= this.tramasPendientes.length) {
        this.completarTransmision();
        return;
      }

      this.estado = ESTADOS_EMISOR.ENVIANDO_TRAMA;
      this.onCambiarEstado(this.estado, `ACK OK — SIGUIENTE TRAMA`);

      this.temporizadorPrincipal = setTimeout(() => {
        this.enviarTramaActual(false);
      }, esperaAntesDeSiguiente);
    }

    /**
     * Finaliza con éxito la transmisión, calcula la velocidad útil real (bps)
     * y devuelve la matriz al estado REPOSO.
     */
    completarTransmision() {
      this.limpiarTemporizadores();
      this.esperandoSubidaAck = false;

      const duracionSegundos = Math.max(
        0.001,
        (performance.now() - this.tiempoInicioTransmisionMs) / 1000
      );
      this.velocidadUtilBps = this.totalBitsUtiles / duracionSegundos;

      this.estado = ESTADOS_EMISOR.COMPLETADO;
      this.onPintarMatriz(obtenerMatrizReposo());
      this.onCambiarEstado(this.estado, "COMPLETADO");
      this.onActualizarProgreso(
        this.totalTramasDatos,
        this.totalTramasDatos,
        `Transmisión completada en ${duracionSegundos.toFixed(2)} s (${this.velocidadUtilBps.toFixed(2)} bps útiles)`
      );

      this.onRegistrarLog(
        "EMISOR",
        `Transmisión finalizada correctamente. Velocidad útil real: ${this.velocidadUtilBps.toFixed(2)} bps (${duracionSegundos.toFixed(2)} s).`,
        "exito"
      );

      this.onActualizarTelemetria();
      this.onFinalizar(true);
    }

    /**
     * Detiene manualmente una transmisión en curso y devuelve la matriz a REPOSO.
     */
    detenerTransmision() {
      this.limpiarTemporizadores();
      this.esperandoSubidaAck = false;
      this.estado = ESTADOS_EMISOR.REPOSO;

      this.onPintarMatriz(obtenerMatrizReposo());
      this.onCambiarEstado(this.estado, "REPOSO");
      this.onActualizarProgreso(0, 0, "Transmisión detenida (REPOSO)");
      this.onRegistrarLog("EMISOR", "Transmisión detenida. Matriz en estado REPOSO.", "aviso");
      this.onFinalizar(false);
    }
  }

  // ==========================================================================
  // 3. GESTOR DEL RECEPTOR (DECODIFICACIÓN, PARIDAD, SECUENCIA Y ENVÍO DE ACK)
  // ==========================================================================

  /**
   * Clase que implementa la Capa de Enlace del Portátil Receptor.
   * Recibe fotograma a fotograma las lecturas binarias de CapaFisica, filtra
   * transiciones inestables, verifica la paridad par, controla el bit de
   * secuencia, reconstruye el mensaje en tiempo real y dispara el ACK visual.
   */
  class GestorReceptorStopAndWait {
    constructor(callbacks) {
      this.onCambiarEstado = callbacks.onCambiarEstado || function () {};
      this.onActualizarMensaje = callbacks.onActualizarMensaje || function () {};
      this.onEnviarAck = callbacks.onEnviarAck || function () {};
      this.onRegistrarLog = callbacks.onRegistrarLog || function () {};
      this.onActualizarTelemetria = callbacks.onActualizarTelemetria || function () {};

      // Configuración compartida
      this.modoSimplex = false;
      this.tiempoPulsoReferenciaMs = 300;
      this.timeoutAckReferenciaMs = 1500;

      // Estado interno del protocolo receptor
      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.bitsAcumulados = "";
      this.ultimoBitSecuenciaAceptado = null;
      this.tiempoInicioRecepcionMs = 0;

      // Filtro de estabilidad (debounce de fotogramas de cámara)
      this.ultimaFirmaLectura = "";
      this.contadorFotogramasEstables = 0;

      // Control anti-rebote para conteo de errores y reenvío de ACK en duplicados
      this.tiempoUltimoErrorParidadMs = 0;
      this.tiempoUltimoAckEnviadoMs = 0;

      // Métricas de telemetría del Receptor
      this.tramasRecibidasOk = 0;
      this.tramasCorruptasDescartadas = 0;
      this.velocidadRecepcionBps = 0;
    }

    /** Activa o desactiva el modo sin ACK (Simplex) en el Receptor. */
    establecerModoSimplex(activado) {
      this.modoSimplex = Boolean(activado);
    }

    /** Informa del tiempo de pulso configurado para ajustar el enfriamiento de errores. */
    establecerTiempoPulsoReferencia(milisegundos) {
      this.tiempoPulsoReferenciaMs = milisegundos;
    }

    /** Informa del timeout ACK configurado para sincronizar el reenvío de ACK ante duplicados. */
    establecerTimeoutAckReferencia(milisegundos) {
      this.timeoutAckReferenciaMs = milisegundos;
    }

    /** Reinicia el texto acumulado y vuelve a REPOSO sin borrar las métricas globales. */
    limpiarRecepcionActual() {
      this.estado = ESTADOS_RECEPTOR.REPOSO;
      this.bitsAcumulados = "";
      this.ultimoBitSecuenciaAceptado = null;
      this.ultimaFirmaLectura = "";
      this.contadorFotogramasEstables = 0;
      this.onCambiarEstado(this.estado, "REPOSO");
      this.onActualizarMensaje("");
    }

    /** Reinicia los contadores de telemetría del Receptor. */
    reiniciarMetricas() {
      this.tramasRecibidasOk = 0;
      this.tramasCorruptasDescartadas = 0;
      this.velocidadRecepcionBps = 0;
    }

    /**
     * Evalúa una lectura de la matriz 4x4 entregada por CapaFisica en cada fotograma.
     *
     * ENTRADAS:
     * - lecturaFisica (Object): Resultado de CapaFisica.decodificarMatrizDesdeBrillos().
     * - ahoraMs (number): Marca temporal actual (performance.now()).
     */
    procesarLecturaMatriz(lecturaFisica, ahoraMs) {
      // 1. Si no hay suficiente contraste entre Blanco (Celda 0) y Negro (Celda 12),
      //    la cámara no está alineada con una matriz válida -> ignoramos el fotograma.
      if (!lecturaFisica.senalValida) {
        this.ultimaFirmaLectura = "";
        this.contadorFotogramasEstables = 0;
        return;
      }

      const bitsDatos = lecturaFisica.bitsDatos;
      const bitSecuencia = lecturaFisica.bitSecuencia;
      const bitParidad = lecturaFisica.bitParidad;

      // 2. Filtro de estabilidad: exigimos 2 fotogramas seguidos idénticos para evitar
      //    procesar un fotograma capturado justo a mitad del refresco de la pantalla emisora.
      const firmaActual = `${bitsDatos}|${bitSecuencia}|${bitParidad}`;
      if (firmaActual === this.ultimaFirmaLectura) {
        this.contadorFotogramasEstables++;
      } else {
        this.ultimaFirmaLectura = firmaActual;
        this.contadorFotogramasEstables = 1;
        return;
      }

      if (this.contadorFotogramasEstables < FOTOGRAMAS_ESTABILIDAD) {
        return;
      }

      // 3. Verificación del Bit de Paridad Par (detección de errores en Capa de Enlace)
      const paridadCorrecta = verificarBitParidad(bitsDatos, bitParidad);

      if (!paridadCorrecta) {
        // Solo contabilizamos errores mientras estamos recibiendo un mensaje activo
        // y aplicamos un enfriamiento de 1 pulso para no contar el mismo error 30 veces/s
        const tiempoDesdeUltimoError = ahoraMs - this.tiempoUltimoErrorParidadMs;
        if (
          this.estado === ESTADOS_RECEPTOR.RECIBIENDO &&
          tiempoDesdeUltimoError >= this.tiempoPulsoReferenciaMs
        ) {
          this.tramasCorruptasDescartadas++;
          this.tiempoUltimoErrorParidadMs = ahoraMs;
          this.onRegistrarLog(
            "RECEPTOR",
            `Error de paridad par (Datos=${bitsDatos}, Par=${bitParidad}). Trama corrupta descartada (NO se envía ACK).`,
            "error"
          );
          this.onActualizarTelemetria();
        }
        return;
      }

      // 4. Lógica de estados según si estamos en REPOSO o RECIBIENDO
      if (this.estado === ESTADOS_RECEPTOR.REPOSO) {
        // En REPOSO únicamente buscamos el preámbulo INICIO_MENSAJE (12 unos en blanco)
        if (bitsDatos === PATRON_INICIO_MENSAJE) {
          this.estado = ESTADOS_RECEPTOR.RECIBIENDO;
          this.bitsAcumulados = "";
          this.ultimoBitSecuenciaAceptado = bitSecuencia; // El preámbulo lleva Seq = 1
          this.tiempoInicioRecepcionMs = ahoraMs;
          this.tiempoUltimoAckEnviadoMs = 0;

          this.onCambiarEstado(this.estado, "RECIBIENDO");
          this.onActualizarMensaje("");
          this.onRegistrarLog(
            "RECEPTOR",
            "Preámbulo INICIO_MENSAJE (111111111111) detectado. Iniciando recepción de tramas.",
            "info"
          );
        }
        return;
      }

      // --- ESTADO: RECIBIENDO ---

      // Mientras el emisor sigue mostrando el segundo pulso del preámbulo, esperamos sin hacer nada
      if (
        bitsDatos === PATRON_INICIO_MENSAJE &&
        bitSecuencia === this.ultimoBitSecuenciaAceptado
      ) {
        return;
      }

      // 5. Comprobamos el Bit de Secuencia (Celda 3) para distinguir trama NUEVA vs DUPLICADA
      if (bitSecuencia !== this.ultimoBitSecuenciaAceptado) {
        // ¡TRAMA NUEVA Y CON PARIDAD CORRECTA!
        this.ultimoBitSecuenciaAceptado = bitSecuencia;

        // ¿Es la trama de fin de mensaje?
        if (bitsDatos === PATRON_FIN_MENSAJE) {
          this.dispararAckSiCorresponde(ahoraMs);

          const duracionSegundos = Math.max(
            0.001,
            (ahoraMs - this.tiempoInicioRecepcionMs) / 1000
          );
          const textoFinal = CapaFisica.decodificarBitsATexto(this.bitsAcumulados);
          const bitsUtilesReales = textoFinal.length * CapaFisica.BITS_POR_CARACTER;
          this.velocidadRecepcionBps = bitsUtilesReales / duracionSegundos;

          this.estado = ESTADOS_RECEPTOR.REPOSO;
          this.onCambiarEstado(this.estado, "REPOSO");
          this.onActualizarMensaje(textoFinal);
          this.onRegistrarLog(
            "RECEPTOR",
            `FIN_MENSAJE (101010101010) recibido. Mensaje completo: "${textoFinal}" (${this.velocidadRecepcionBps.toFixed(2)} bps útiles).`,
            "exito"
          );
          this.onActualizarTelemetria();
          return;
        }

        // Trama de datos normal de 12 bits
        this.bitsAcumulados += bitsDatos;
        this.tramasRecibidasOk++;

        const textoParcial = CapaFisica.decodificarBitsATexto(this.bitsAcumulados);
        const duracionActualSeg = Math.max(
          0.001,
          (ahoraMs - this.tiempoInicioRecepcionMs) / 1000
        );
        this.velocidadRecepcionBps = this.bitsAcumulados.length / duracionActualSeg;

        this.onActualizarMensaje(textoParcial);
        this.dispararAckSiCorresponde(ahoraMs);

        this.onRegistrarLog(
          "RECEPTOR",
          `Trama OK (Seq=${bitSecuencia}, Par=${bitParidad}, Datos=${bitsDatos}). Texto actual: "${textoParcial}"`,
          "exito"
        );
        this.onActualizarTelemetria();
      } else {
        // Mismo Bit de Secuencia -> Es la misma trama que ya guardamos (posible retransmisión
        // del Emisor porque nuestro ACK anterior se perdió en el aire).
        // Regla Stop-and-Wait ARQ: NO duplicamos los datos, pero si pasó tiempo suficiente
        // reenviamos el ACK para desbloquear al Emisor.
        const tiempoDesdeUltimoAck = ahoraMs - this.tiempoUltimoAckEnviadoMs;
        const cooldownReenvioAck = this.timeoutAckReferenciaMs + MARGEN_REENVIO_ACK_DUPLICADO_MS;
        if (
          !this.modoSimplex &&
          this.tiempoUltimoAckEnviadoMs > 0 &&
          tiempoDesdeUltimoAck >= cooldownReenvioAck
        ) {
          this.dispararAckSiCorresponde(ahoraMs);
          this.onRegistrarLog(
            "RECEPTOR",
            `Trama duplicada (Seq=${bitSecuencia} repetido). Datos descartados y ACK reenviado al Emisor.`,
            "aviso"
          );
        }
      }
    }

    /**
     * Solicita a la interfaz mostrar el cuadrado blanco ACK durante 400 ms
     * (salvo que esté activado el Modo sin ACK / Simplex).
     */
    dispararAckSiCorresponde(ahoraMs) {
      if (this.modoSimplex) {
        return;
      }
      this.tiempoUltimoAckEnviadoMs = ahoraMs;
      this.onEnviarAck(DURACION_ACK_MS);
    }
  }

  // ==========================================================================
  // EXPORTACIÓN PÚBLICA DEL MÓDULO CAPA DE ENLACE
  // ==========================================================================
  ambitoGlobal.CapaEnlace = {
    // Constantes del protocolo
    PATRON_REPOSO: PATRON_REPOSO,
    PATRON_INICIO_MENSAJE: PATRON_INICIO_MENSAJE,
    PATRON_FIN_MENSAJE: PATRON_FIN_MENSAJE,
    PULSOS_PREAMBULO: PULSOS_PREAMBULO,
    DURACION_ACK_MS: DURACION_ACK_MS,
    UMBRAL_SALTO_BRILLO_ACK: UMBRAL_SALTO_BRILLO_ACK,
    ESTADOS_EMISOR: ESTADOS_EMISOR,
    ESTADOS_RECEPTOR: ESTADOS_RECEPTOR,

    // Funciones puras de entramado y control de errores
    dividirBitsEnBloquesDe12: dividirBitsEnBloquesDe12,
    calcularBitParidadPar: calcularBitParidadPar,
    verificarBitParidad: verificarBitParidad,
    construirMatriz4x4: construirMatriz4x4,
    obtenerMatrizReposo: obtenerMatrizReposo,
    obtenerMatrizPreambulo: obtenerMatrizPreambulo,
    prepararTramasDesdeTexto: prepararTramasDesdeTexto,

    // Clases de control del protocolo Stop-and-Wait ARQ
    GestorEmisorStopAndWait: GestorEmisorStopAndWait,
    GestorReceptorStopAndWait: GestorReceptorStopAndWait
  };
})(window);
