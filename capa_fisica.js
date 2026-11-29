/* ============================================================================
   ARCHIVO: capa_fisica.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 1 — CAPA FÍSICA (PHYSICAL LAYER)

   PROPÓSITO DEL ARCHIVO:
   Se encarga de todo el nivel físico de la transmisión óptica pantalla -> webcam:
   1. Convierte cada carácter ASCII imprimible (32..126) en exactamente 8 bits
      (1 byte completo por trama para eliminar el desfase de bits o "bit-slip").
   2. Calcula las coordenadas exactas de los 16 puntos de muestreo sobre la
      imagen de la webcam, permitiendo ajustar tamaño (20%-95%) y posición (X/Y)
      desde la interfaz sin mover físicamente los portátiles.
   3. Lee el brillo real (escala de grises 0-255, estándar ITU-R BT.601) de cada
      celda promediando una pequeña ventana cuadrada de píxeles para filtrar el
      ruido del sensor CMOS de la cámara.
   4. Autocalibra dinámicamente el umbral de decisión en cada fotograma usando
      las 4 esquinas fijas de anclaje:
          umbral = (brilloBlanco + brilloNegro) / 2
   5. Mide el brillo medio de la zona central de la webcam del Emisor para
      detectar el destello blanco brillante de confirmación (ACK) en ARQ.

   DISTRIBUCIÓN FIJA DE LAS 16 CELDAS DE LA MATRIZ 4x4 (ÍNDICES 0 A 15):
   +--------------------+--------------------+--------------------+--------------------+
   | 0: REF BLANCO (1)  | 1: RELOJ A (0/1)   | 2: RELOJ B (1/0)   | 3: REF BLANCO (1)  |
   +--------------------+--------------------+--------------------+--------------------+
   | 4: Dato b7 (MSB)   | 5: Dato b6         | 6: Dato b5         | 7: Dato b4         |
   +--------------------+--------------------+--------------------+--------------------+
   | 8: Dato b3         | 9: Dato b2         | 10: Dato b1        | 11: Dato b0 (LSB)  |
   +--------------------+--------------------+--------------------+--------------------+
   | 12: REF NEGRO (0)  | 13: PARIDAD ALTOS  | 14: PARIDAD BAJOS  | 15: REF NEGRO (0)  |
   +--------------------+--------------------+--------------------+--------------------+
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  // ==========================================================================
  // CONSTANTES DE CAPA FÍSICA
  // ==========================================================================

  /** Dimensiones de la matriz cuadrada óptica (4 filas x 4 columnas = 16 celdas). */
  const TAMANO_MATRIZ = 4;
  const TOTAL_CELDAS = 16;

  /**
   * 4 esquinas fijas de anclaje y autocalibración:
   * - Arriba (celdas 0 y 3) siempre Blancas (1) -> referencia de brillo máximo.
   * - Abajo  (celdas 12 y 15) siempre Negras (0) -> referencia de brillo mínimo.
   * Decisión de redes: fijar las 4 esquinas compensa los cambios de iluminación
   * del aula y permite descartar automáticamente tomas giradas o desalineadas.
   */
  const INDICE_ESQUINA_SUP_IZQ = 0;
  const INDICE_ESQUINA_SUP_DER = 3;
  const INDICE_ESQUINA_INF_IZQ = 12;
  const INDICE_ESQUINA_INF_DER = 15;

  /** 2 celdas superiores centrales de reloj diferencial ("01" <-> "10"). */
  const INDICES_RELOJ = [1, 2];

  /** 8 celdas centrales de datos: 1 byte ASCII exacto dividido en 2 filas de 4 bits. */
  const INDICES_DATOS_FILA_1 = [4, 5, 6, 7];     // 4 bits altos (b7..b4)
  const INDICES_DATOS_FILA_2 = [8, 9, 10, 11];   // 4 bits bajos (b3..b0)
  const INDICES_CELDAS_DATOS = [4, 5, 6, 7, 8, 9, 10, 11];

  /** 2 celdas inferiores centrales de paridad par (una por cada grupo de 4 bits). */
  const INDICE_PARIDAD_ALTOS = 13;
  const INDICE_PARIDAD_BAJOS = 14;

  /** Cada carácter ocupa exactamente 8 bits (1 byte por trama óptica). */
  const BITS_POR_CARACTER = 8;

  /** Filtro ASCII imprimible estricto: desde espacio (32) hasta tilde '~' (126). */
  const ASCII_MIN_IMPRIMIBLE = 32;
  const ASCII_MAX_IMPRIMIBLE = 126;

  /** Diferencia mínima de brillo (0-255) exigida entre esquinas blancas y negras (SNR mínimo). */
  const CONTRASTE_MINIMO_VALIDO = 22;

  /** Radio en píxeles de la ventana promediada en cada punto de lectura (9x9 píxeles). */
  const RADIO_MUESTRA_CELDA_PX = 4;

  // ==========================================================================
  // 1. CODIFICACIÓN Y DECODIFICACIÓN ASCII ESTRICTA (8 BITS = 1 CARÁCTER)
  // ==========================================================================

  /**
   * Comprueba si un código numérico pertenece al rango ASCII imprimible (32 a 126).
   *
   * ENTRADAS:
   * - codigoAscii (number): Entero entre 0 y 255.
   *
   * SALIDA:
   * - (boolean): true si es un carácter imprimible seguro; false en caso contrario.
   */
  function esAsciiImprimible(codigoAscii) {
    return codigoAscii >= ASCII_MIN_IMPRIMIBLE && codigoAscii <= ASCII_MAX_IMPRIMIBLE;
  }

  /**
   * Normaliza un carácter antes de enviarlo para garantizar compatibilidad con ASCII 32..126.
   *
   * ENTRADAS:
   * - caracter (string): Carácter escrito por el usuario.
   *
   * PROCESO:
   * Sustituye letras españolas con tilde o 'ñ' por su equivalente ASCII base y
   * reemplaza cualquier símbolo fuera de 32..126 por '?'.
   *
   * SALIDA:
   * - (string): Carácter único perteneciente al rango ASCII 32..126.
   */
  function normalizarCaracterAscii(caracter) {
    const mapaAcentos = {
      á: "a", é: "e", í: "i", ó: "o", ú: "u", ü: "u", ñ: "n",
      Á: "A", É: "E", Í: "I", Ó: "O", Ú: "U", Ü: "U", Ñ: "N"
    };
    const limpio = mapaAcentos[caracter] || caracter;
    const codigo = limpio.charCodeAt(0);
    return esAsciiImprimible(codigo) ? limpio : "?";
  }

  /**
   * Convierte un carácter ASCII en su representación binaria exacta de 8 bits.
   *
   * ENTRADAS:
   * - caracter (string): Un carácter (ej. "H").
   *
   * PROCESO:
   * Normaliza el carácter, obtiene su código decimal (ej. 72) y lo pasa a
   * binario de 8 dígitos rellenando con ceros a la izquierda ("01001000").
   *
   * SALIDA:
   * - (string): Cadena exacta de 8 bits ('0' y '1').
   */
  function codificarCaracterABits(caracter) {
    const caracterSeguro = normalizarCaracterAscii(caracter);
    const codigoAscii = caracterSeguro.charCodeAt(0);
    return codigoAscii.toString(2).padStart(BITS_POR_CARACTER, "0");
  }

  /**
   * Decodifica una cadena de 8 bits en un carácter ASCII aplicando el filtro estricto 32..126.
   *
   * ENTRADAS:
   * - bits8 (string): Cadena de 8 bits leídos en las celdas de datos (4..11).
   *
   * PROCESO:
   * Convierte el binario a entero decimal (0..255). Si queda fuera de 32..126
   * devuelve null para que el receptor lo descarte y nunca muestre símbolos basura.
   *
   * SALIDA:
   * - (string | null): El carácter imprimible o null si el byte no es válido.
   */
  function decodificarByteACaracter(bits8) {
    if (!bits8 || bits8.length !== BITS_POR_CARACTER) {
      return null;
    }
    const codigo = parseInt(bits8, 2);
    if (!esAsciiImprimible(codigo)) {
      return null;
    }
    return String.fromCharCode(codigo);
  }

  // ==========================================================================
  // 2. GEOMETRÍA DE REJILLA AJUSTABLE (TAMAÑO + POSICIÓN X/Y) Y LECTURA ÓPTICA
  // ==========================================================================

  /**
   * Calcula la luminancia (escala de grises 0-255) de un píxel RGB.
   *
   * DECISIÓN DE TELECOMUNICACIONES:
   * Se emplea la ponderación ITU-R BT.601 (0.299 R + 0.587 G + 0.114 B),
   * estándar en procesamiento de vídeo para medir brillo percibido real.
   */
  function calcularLuminanciaPixel(rojo, verde, azul) {
    return 0.299 * rojo + 0.587 * verde + 0.114 * azul;
  }

  /**
   * Promedia el brillo en un cuadrado pequeño centrado en (centroX, centroY).
   *
   * ENTRADAS:
   * - datosPixeles (Uint8ClampedArray): Buffer RGBA obtenido de getImageData().
   * - anchoImagen, altoImagen (number): Dimensiones del fotograma en píxeles.
   * - centroX, centroY (number): Coordenadas centrales de la celda.
   * - radio (number): Radio en píxeles de la ventana de promediado.
   *
   * PROCESO:
   * Suma la luminancia de todos los píxeles de la ventana y calcula la media
   * aritmética para suavizar el ruido puntual de la cámara web.
   *
   * SALIDA:
   * - (number): Brillo promedio de la celda en escala 0..255.
   */
  function leerBrilloPromedioRegion(datosPixeles, anchoImagen, altoImagen, centroX, centroY, radio) {
    const xInicio = Math.max(0, Math.floor(centroX - radio));
    const xFin = Math.min(anchoImagen - 1, Math.floor(centroX + radio));
    const yInicio = Math.max(0, Math.floor(centroY - radio));
    const yFin = Math.min(altoImagen - 1, Math.floor(centroY + radio));

    let sumaBrillo = 0;
    let totalPixeles = 0;

    for (let y = yInicio; y <= yFin; y++) {
      for (let x = xInicio; x <= xFin; x++) {
        const posicion = (y * anchoImagen + x) * 4;
        sumaBrillo += calcularLuminanciaPixel(
          datosPixeles[posicion],
          datosPixeles[posicion + 1],
          datosPixeles[posicion + 2]
        );
        totalPixeles++;
      }
    }

    return totalPixeles > 0 ? sumaBrillo / totalPixeles : 0;
  }

  /**
   * Calcula las coordenadas exactas de la rejilla 4x4 sobre el vídeo de la webcam,
   * permitiendo encajar los 16 puntos con el ratón (Tamaño, Posición X y Posición Y)
   * sin tener que mover físicamente ninguno de los dos portátiles.
   *
   * ENTRADAS:
   * - anchoCanvas, altoCanvas (number): Resolución real del vídeo en píxeles.
   * - porcentajeTamano (number): Tamaño de la rejilla respecto al lado menor (20..95).
   * - desplazamientoX (number): Desplazamiento horizontal en % del ancho (-45..+45).
   * - desplazamientoY (number): Desplazamiento vertical en % del alto (-45..+45).
   *
   * SALIDA:
   * - (Object): { origenX, origenY, ladoCuadricula, tamanoCelda, centrosCeldas[] }.
   */
  function calcularCoordenadasCuadricula(
    anchoCanvas,
    altoCanvas,
    porcentajeTamano,
    desplazamientoX,
    desplazamientoY
  ) {
    const ladoMenor = Math.min(anchoCanvas, altoCanvas);
    const ladoCuadricula = ladoMenor * (porcentajeTamano / 100);
    const tamanoCelda = ladoCuadricula / TAMANO_MATRIZ;

    const offsetX = ((desplazamientoX || 0) / 100) * anchoCanvas;
    const offsetY = ((desplazamientoY || 0) / 100) * altoCanvas;

    // Centramos y aplicamos el desplazamiento del usuario sin salirnos del fotograma
    const origenBrutoX = (anchoCanvas - ladoCuadricula) / 2 + offsetX;
    const origenBrutoY = (altoCanvas - ladoCuadricula) / 2 + offsetY;
    const origenX = Math.max(0, Math.min(anchoCanvas - ladoCuadricula, origenBrutoX));
    const origenY = Math.max(0, Math.min(altoCanvas - ladoCuadricula, origenBrutoY));

    const centrosCeldas = [];
    for (let fila = 0; fila < TAMANO_MATRIZ; fila++) {
      for (let columna = 0; columna < TAMANO_MATRIZ; columna++) {
        centrosCeldas.push({
          indice: fila * TAMANO_MATRIZ + columna,
          fila: fila,
          columna: columna,
          x: origenX + (columna + 0.5) * tamanoCelda,
          y: origenY + (fila + 0.5) * tamanoCelda
        });
      }
    }

    return {
      origenX: origenX,
      origenY: origenY,
      ladoCuadricula: ladoCuadricula,
      tamanoCelda: tamanoCelda,
      centrosCeldas: centrosCeldas
    };
  }

  /**
   * Muestrea el brillo promedio (0-255) de las 16 celdas del fotograma actual.
   *
   * ENTRADAS:
   * - contextoCanvas (CanvasRenderingContext2D): Contexto con el fotograma limpio.
   * - anchoCanvas, altoCanvas (number): Resolución en píxeles.
   * - geometria (Object): Resultado de calcularCoordenadasCuadricula().
   *
   * SALIDA:
   * - (number[]): Arreglo de 16 valores de brillo (índices 0 a 15).
   */
  function leerBrillosMatriz4x4(contextoCanvas, anchoCanvas, altoCanvas, geometria) {
    const datosPixeles = contextoCanvas.getImageData(0, 0, anchoCanvas, altoCanvas).data;
    const listaBrillos = [];
    const radioEfectivo = Math.max(
      2,
      Math.min(RADIO_MUESTRA_CELDA_PX, Math.floor(geometria.tamanoCelda * 0.16))
    );

    for (let i = 0; i < geometria.centrosCeldas.length; i++) {
      const punto = geometria.centrosCeldas[i];
      listaBrillos.push(
        leerBrilloPromedioRegion(datosPixeles, anchoCanvas, altoCanvas, punto.x, punto.y, radioEfectivo)
      );
    }

    return listaBrillos;
  }

  /**
   * Calcula dinámicamente el umbral de decisión binario para el fotograma actual.
   *
   * FÓRMULA DE AUTOCALIBRACIÓN:
   *   umbral = (brilloBlanco + brilloNegro) / 2
   *
   * ENTRADAS:
   * - brilloBlanco (number): Brillo medido en las esquinas blancas de referencia.
   * - brilloNegro  (number): Brillo medido en las esquinas negras de referencia.
   *
   * SALIDA:
   * - (number): Umbral dinámico (0..255). Por encima = bit 1; por debajo = bit 0.
   */
  function calcularUmbralBrillo(brilloBlanco, brilloNegro) {
    return (brilloBlanco + brilloNegro) / 2;
  }

  /**
   * Convierte las 16 lecturas de brillo (0-255) en bits digitales ('0' o '1')
   * validando las 4 esquinas fijas de anclaje y el contraste mínimo.
   *
   * ENTRADAS:
   * - listaBrillos (number[]): 16 brillos medidos por leerBrillosMatriz4x4().
   *
   * PROCESO:
   * 1. Promedia las dos esquinas blancas (0 y 3) y las dos negras (12 y 15).
   * 2. Calcula el umbral dinámico con calcularUmbralBrillo().
   * 3. Clasifica cada celda como 1 (brillo > umbral) o 0 (brillo <= umbral).
   * 4. Verifica que las 4 esquinas cumplan exactamente [1, 1, 0, 0] y que la
   *    esquina blanca más oscura supere a la negra más clara en >= 22 puntos.
   * 5. Extrae los 2 bits de reloj, los 8 bits de datos y los 2 bits de paridad.
   *
   * SALIDA:
   * - (Object): Lectura física completa lista para la Capa de Enlace.
   */
  function decodificarMatrizDesdeBrillos(listaBrillos) {
    const brilloSupIzq = listaBrillos[INDICE_ESQUINA_SUP_IZQ];
    const brilloSupDer = listaBrillos[INDICE_ESQUINA_SUP_DER];
    const brilloInfIzq = listaBrillos[INDICE_ESQUINA_INF_IZQ];
    const brilloInfDer = listaBrillos[INDICE_ESQUINA_INF_DER];

    const brilloBlanco = (brilloSupIzq + brilloSupDer) / 2;
    const brilloNegro = (brilloInfIzq + brilloInfDer) / 2;
    const umbral = calcularUmbralBrillo(brilloBlanco, brilloNegro);
    const contraste = brilloBlanco - brilloNegro;

    const bitsMatriz = [];
    for (let i = 0; i < TOTAL_CELDAS; i++) {
      bitsMatriz.push(listaBrillos[i] > umbral ? 1 : 0);
    }

    // Validación estricta de las 4 esquinas de anclaje (Blanco arriba, Negro abajo)
    const esquinasCorrectas =
      bitsMatriz[INDICE_ESQUINA_SUP_IZQ] === 1 &&
      bitsMatriz[INDICE_ESQUINA_SUP_DER] === 1 &&
      bitsMatriz[INDICE_ESQUINA_INF_IZQ] === 0 &&
      bitsMatriz[INDICE_ESQUINA_INF_DER] === 0;

    const minimoBlanco = Math.min(brilloSupIzq, brilloSupDer);
    const maximoNegro = Math.max(brilloInfIzq, brilloInfDer);
    const senalValida = esquinasCorrectas && minimoBlanco - maximoNegro >= CONTRASTE_MINIMO_VALIDO;

    const bitsReloj = String(bitsMatriz[INDICES_RELOJ[0]]) + String(bitsMatriz[INDICES_RELOJ[1]]);

    let bitsDatos = "";
    for (let i = 0; i < INDICES_CELDAS_DATOS.length; i++) {
      bitsDatos += String(bitsMatriz[INDICES_CELDAS_DATOS[i]]);
    }

    return {
      brillos: listaBrillos,
      bitsMatriz: bitsMatriz,
      bitsDatos: bitsDatos,
      bitsReloj: bitsReloj,
      bitParidadAltos: bitsMatriz[INDICE_PARIDAD_ALTOS],
      bitParidadBajos: bitsMatriz[INDICE_PARIDAD_BAJOS],
      brilloBlanco: brilloBlanco,
      brilloNegro: brilloNegro,
      umbral: umbral,
      contraste: contraste,
      senalValida: senalValida
    };
  }

  /**
   * Mide el brillo promedio del área central (40% x 40%) de la webcam para
   * detectar el destello blanco brillante ACK emitido por el Receptor en ARQ.
   *
   * ENTRADAS:
   * - contextoCanvas (CanvasRenderingContext2D): Fotograma actual de la webcam.
   * - anchoCanvas, altoCanvas (number): Resolución en píxeles.
   *
   * SALIDA:
   * - (number): Brillo medio del centro de la imagen (0..255).
   */
  function calcularBrilloZonaCentral(contextoCanvas, anchoCanvas, altoCanvas) {
    const anchoZona = Math.floor(anchoCanvas * 0.4);
    const altoZona = Math.floor(altoCanvas * 0.4);
    const origenX = Math.floor((anchoCanvas - anchoZona) / 2);
    const origenY = Math.floor((altoCanvas - altoZona) / 2);

    const datos = contextoCanvas.getImageData(origenX, origenY, anchoZona, altoZona).data;
    const paso = 4;
    let suma = 0;
    let muestras = 0;

    for (let y = 0; y < altoZona; y += paso) {
      for (let x = 0; x < anchoZona; x += paso) {
        const idx = (y * anchoZona + x) * 4;
        suma += calcularLuminanciaPixel(datos[idx], datos[idx + 1], datos[idx + 2]);
        muestras++;
      }
    }

    return muestras > 0 ? suma / muestras : 0;
  }

  // ==========================================================================
  // EXPORTACIÓN PÚBLICA DE CAPA FÍSICA
  // ==========================================================================
  ambitoGlobal.CapaFisica = {
    TAMANO_MATRIZ: TAMANO_MATRIZ,
    TOTAL_CELDAS: TOTAL_CELDAS,
    INDICE_ESQUINA_SUP_IZQ: INDICE_ESQUINA_SUP_IZQ,
    INDICE_ESQUINA_SUP_DER: INDICE_ESQUINA_SUP_DER,
    INDICE_ESQUINA_INF_IZQ: INDICE_ESQUINA_INF_IZQ,
    INDICE_ESQUINA_INF_DER: INDICE_ESQUINA_INF_DER,
    INDICES_RELOJ: INDICES_RELOJ,
    INDICES_DATOS_FILA_1: INDICES_DATOS_FILA_1,
    INDICES_DATOS_FILA_2: INDICES_DATOS_FILA_2,
    INDICES_CELDAS_DATOS: INDICES_CELDAS_DATOS,
    INDICE_PARIDAD_ALTOS: INDICE_PARIDAD_ALTOS,
    INDICE_PARIDAD_BAJOS: INDICE_PARIDAD_BAJOS,
    BITS_POR_CARACTER: BITS_POR_CARACTER,
    ASCII_MIN_IMPRIMIBLE: ASCII_MIN_IMPRIMIBLE,
    ASCII_MAX_IMPRIMIBLE: ASCII_MAX_IMPRIMIBLE,
    CONTRASTE_MINIMO_VALIDO: CONTRASTE_MINIMO_VALIDO,

    esAsciiImprimible: esAsciiImprimible,
    normalizarCaracterAscii: normalizarCaracterAscii,
    codificarCaracterABits: codificarCaracterABits,
    decodificarByteACaracter: decodificarByteACaracter,
    calcularLuminanciaPixel: calcularLuminanciaPixel,
    leerBrilloPromedioRegion: leerBrilloPromedioRegion,
    calcularCoordenadasCuadricula: calcularCoordenadasCuadricula,
    leerBrillosMatriz4x4: leerBrillosMatriz4x4,
    calcularUmbralBrillo: calcularUmbralBrillo,
    decodificarMatrizDesdeBrillos: decodificarMatrizDesdeBrillos,
    calcularBrilloZonaCentral: calcularBrilloZonaCentral
  };
})(window);
