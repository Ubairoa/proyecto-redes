/* ============================================================================
   ARCHIVO: capa_fisica.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 1 — CAPA FÍSICA (PHYSICAL LAYER)

   PROPÓSITO DEL ARCHIVO:
   Gestiona la codificación óptica Blanco/Negro en la matriz 4x4 alineada
   exactamente a 1 byte ASCII (8 bits = 1 letra por fotograma) y la lectura
   autocalibrada desde la webcam.

   DISTRIBUCIÓN FIJA DE LAS 16 CELDAS (ÍNDICES 0 A 15):
   +--------------------+--------------------+--------------------+--------------------+
   | 0: REF BLANCO (1)  | 1: RELOJ A (0/1)   | 2: RELOJ B (1/0)   | 3: REF BLANCO (1)  |
   +--------------------+--------------------+--------------------+--------------------+
   | 4: Dato b7 (MSB)   | 5: Dato b6         | 6: Dato b5         | 7: Dato b4         |
   +--------------------+--------------------+--------------------+--------------------+
   | 8: Dato b3         | 9: Dato b2         | 10: Dato b1        | 11: Dato b0 (LSB)  |
   +--------------------+--------------------+--------------------+--------------------+
   | 12: REF NEGRO (0)  | 13: PARIDAD FILA 1 | 14: PARIDAD FILA 2 | 15: REF NEGRO (0)  |
   +--------------------+--------------------+--------------------+--------------------+

   VENTAJAS PARA LA DEFENSA EN CLASE:
   1. Sin "bit-slip": cada trama transporta 1 carácter ASCII completo (8 bits).
      Si un fotograma se pierde o corrompe, nunca desplaza las letras siguientes.
   2. 4 esquinas de anclaje (Arriba=Blanco, Abajo=Negro): permiten calibrar el
      umbral dinámico en cada fotograma y rechazar la lectura si la cámara está
      girada, tapada o desalineada.
   3. Filtro ASCII imprimible estricto (códigos 32 a 126): impide que aparezcan
      símbolos basura ("ÿ", "£", "Í") en la pantalla del receptor.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  // ==========================================================================
  // CONSTANTES DE LA MATRIZ ÓPTICA 4x4 ALINEADA A BYTES
  // ==========================================================================
  const TAMANO_MATRIZ = 4;
  const TOTAL_CELDAS = 16;

  // 4 esquinas fijas de anclaje y autocalibración (Blanco arriba, Negro abajo)
  const INDICE_ESQUINA_SUP_IZQ = 0;   // Siempre Blanco (1)
  const INDICE_ESQUINA_SUP_DER = 3;   // Siempre Blanco (1)
  const INDICE_ESQUINA_INF_IZQ = 12;  // Siempre Negro  (0)
  const INDICE_ESQUINA_INF_DER = 15;  // Siempre Negro  (0)

  // 2 celdas de reloj/secuencia diferencial: alternan "01" <-> "10" en cada letra nueva
  const INDICES_RELOJ = [1, 2];

  // 8 celdas centrales = 1 byte exacto (1 carácter ASCII completo por fotograma)
  const INDICES_DATOS_FILA_1 = [4, 5, 6, 7];     // 4 bits altos (b7..b4)
  const INDICES_DATOS_FILA_2 = [8, 9, 10, 11];   // 4 bits bajos (b3..b0)
  const INDICES_CELDAS_DATOS = [4, 5, 6, 7, 8, 9, 10, 11];

  // 2 celdas de paridad par (una por cada fila de 4 bits de datos)
  const INDICE_PARIDAD_FILA_1 = 13;
  const INDICE_PARIDAD_FILA_2 = 14;

  const BITS_POR_CARACTER = 8;

  // Rango ASCII imprimible estricto (espacio ' ' = 32 hasta '~' = 126)
  const ASCII_MIN_IMPRIMIBLE = 32;
  const ASCII_MAX_IMPRIMIBLE = 126;

  // Contraste mínimo (0-255) entre esquinas blancas y negras para aceptar la lectura
  const CONTRASTE_MINIMO_VALIDO = 22;

  // Radio en píxeles de la ventana promediada en el centro de cada celda
  const RADIO_MUESTRA_CELDA_PX = 4;

  // ==========================================================================
  // 1. CONVERSIÓN CARÁCTER ASCII (8 BITS) <-> BITS CON FILTRO ESTRICTO
  // ==========================================================================

  /**
   * Comprueba si un código numérico pertenece al rango ASCII imprimible (32 a 126).
   * Evita imprimir caracteres de control o basura UTF-8/Latin-1 ("ÿ", "£", "Í").
   */
  function esAsciiImprimible(codigoAscii) {
    return codigoAscii >= ASCII_MIN_IMPRIMIBLE && codigoAscii <= ASCII_MAX_IMPRIMIBLE;
  }

  /**
   * Normaliza un carácter antes de transmitirlo para que pertenezca a ASCII imprimible (32-126).
   * Sustituye tildes comunes por su letra base (ej. 'á' -> 'a', 'ñ' -> 'n') y otros por '?'.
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
   * Convierte un carácter ASCII en su cadena binaria exacta de 8 bits.
   * Ejemplo: 'A' (65) -> "01000001".
   */
  function codificarCaracterABits(caracter) {
    const caracterSeguro = normalizarCaracterAscii(caracter);
    const codigoAscii = caracterSeguro.charCodeAt(0);
    return codigoAscii.toString(2).padStart(BITS_POR_CARACTER, "0");
  }

  /**
   * Convierte una cadena completa de texto a bits ASCII de 8 bits por carácter.
   */
  function codificarTextoABits(texto) {
    let bits = "";
    for (let i = 0; i < texto.length; i++) {
      bits += codificarCaracterABits(texto[i]);
    }
    return bits;
  }

  /**
   * Decodifica un bloque exacto de 8 bits a 1 carácter ASCII imprimible (32..126).
   * Si el byte queda fuera del rango imprimible, devuelve null para descartarlo.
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

  /**
   * Decodifica una cadena de bits (múltiplo de 8) aplicando el filtro ASCII estricto.
   */
  function decodificarBitsATexto(cadenaBits) {
    let texto = "";
    const totalCaracteres = Math.floor(cadenaBits.length / BITS_POR_CARACTER);
    for (let i = 0; i < totalCaracteres; i++) {
      const byteBits = cadenaBits.slice(i * BITS_POR_CARACTER, (i + 1) * BITS_POR_CARACTER);
      const caracter = decodificarByteACaracter(byteBits);
      if (caracter !== null) {
        texto += caracter;
      }
    }
    return texto;
  }

  // ==========================================================================
  // 2. LECTURA DE BRILLO (ESCALA DE GRISES 0-255) Y AUTOCALIBRACIÓN 4 ESQUINAS
  // ==========================================================================

  /** Calcula la luminancia (0-255) de un píxel RGB con pesos ITU-R BT.601. */
  function calcularLuminanciaPixel(rojo, verde, azul) {
    return 0.299 * rojo + 0.587 * verde + 0.114 * azul;
  }

  /** Promedia la luminancia en una ventana cuadrada alrededor de (centroX, centroY). */
  function leerBrilloPromedioRegion(datosPixeles, anchoImagen, altoImagen, centroX, centroY, radio) {
    const xInicio = Math.max(0, Math.floor(centroX - radio));
    const xFin = Math.min(anchoImagen - 1, Math.floor(centroX + radio));
    const yInicio = Math.max(0, Math.floor(centroY - radio));
    const yFin = Math.min(altoImagen - 1, Math.floor(centroY + radio));

    let suma = 0;
    let contador = 0;

    for (let y = yInicio; y <= yFin; y++) {
      for (let x = xInicio; x <= xFin; x++) {
        const idx = (y * anchoImagen + x) * 4;
        suma += calcularLuminanciaPixel(datosPixeles[idx], datosPixeles[idx + 1], datosPixeles[idx + 2]);
        contador++;
      }
    }

    return contador > 0 ? suma / contador : 0;
  }

  /** Calcula las coordenadas exactas de los 16 centros de la cuadrícula 4x4. */
  function calcularCoordenadasCuadricula(anchoCanvas, altoCanvas, porcentajeTamano) {
    const ladoMenor = Math.min(anchoCanvas, altoCanvas);
    const ladoCuadricula = ladoMenor * (porcentajeTamano / 100);
    const tamanoCelda = ladoCuadricula / TAMANO_MATRIZ;

    const origenX = (anchoCanvas - ladoCuadricula) / 2;
    const origenY = (altoCanvas - ladoCuadricula) / 2;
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

  /** Lee los 16 valores promedio de brillo (0-255) del fotograma actual. */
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

  /** Calcula el umbral dinámico de decisión binaria: (brilloBlanco + brilloNegro) / 2. */
  function calcularUmbralBrillo(brilloBlanco, brilloNegro) {
    return (brilloBlanco + brilloNegro) / 2;
  }

  /**
   * Decodifica los 16 brillos a bits usando las 4 esquinas de anclaje:
   * - Esquinas superiores (0 y 3) = referencia de Blanco (1)
   * - Esquinas inferiores (12 y 15) = referencia de Negro (0)
   * Verifica que el contraste sea suficiente y que las 4 esquinas coincidan
   * con el patrón [1, 1, 0, 0] para rechazar cámaras giradas o desalineadas.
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

    // Decisión binaria (1 = Blanco, 0 = Negro)
    const bitsMatriz = [];
    for (let i = 0; i < TOTAL_CELDAS; i++) {
      bitsMatriz.push(listaBrillos[i] > umbral ? 1 : 0);
    }

    // Validación estricta de las 4 esquinas de anclaje (arriba blancas, abajo negras)
    const esquinasCorrectas =
      bitsMatriz[INDICE_ESQUINA_SUP_IZQ] === 1 &&
      bitsMatriz[INDICE_ESQUINA_SUP_DER] === 1 &&
      bitsMatriz[INDICE_ESQUINA_INF_IZQ] === 0 &&
      bitsMatriz[INDICE_ESQUINA_INF_DER] === 0;

    // También comprobamos que la esquina blanca más oscura supere claramente a la negra más clara
    const minimoBlanco = Math.min(brilloSupIzq, brilloSupDer);
    const maximoNegro = Math.max(brilloInfIzq, brilloInfDer);
    const senalValida = esquinasCorrectas && minimoBlanco - maximoNegro >= CONTRASTE_MINIMO_VALIDO;

    // Extraemos las 2 celdas de reloj ("01" o "10")
    const bitsReloj = String(bitsMatriz[INDICES_RELOJ[0]]) + String(bitsMatriz[INDICES_RELOJ[1]]);

    // Extraemos los 8 bits de datos (1 byte exacto)
    let bitsDatos = "";
    for (let i = 0; i < INDICES_CELDAS_DATOS.length; i++) {
      bitsDatos += String(bitsMatriz[INDICES_CELDAS_DATOS[i]]);
    }

    return {
      brillos: listaBrillos,
      bitsMatriz: bitsMatriz,
      bitsDatos: bitsDatos,
      bitsReloj: bitsReloj,
      bitParidad1: bitsMatriz[INDICE_PARIDAD_FILA_1],
      bitParidad2: bitsMatriz[INDICE_PARIDAD_FILA_2],
      brilloBlanco: brilloBlanco,
      brilloNegro: brilloNegro,
      umbral: umbral,
      contraste: contraste,
      esquinasCorrectas: esquinasCorrectas,
      senalValida: senalValida
    };
  }

  /** Mide el brillo medio de la zona central (40% x 40%) para detectar ACKs ópticos. */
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

  // Exportación pública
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
    INDICE_PARIDAD_FILA_1: INDICE_PARIDAD_FILA_1,
    INDICE_PARIDAD_FILA_2: INDICE_PARIDAD_FILA_2,
    BITS_POR_CARACTER: BITS_POR_CARACTER,
    ASCII_MIN_IMPRIMIBLE: ASCII_MIN_IMPRIMIBLE,
    ASCII_MAX_IMPRIMIBLE: ASCII_MAX_IMPRIMIBLE,
    CONTRASTE_MINIMO_VALIDO: CONTRASTE_MINIMO_VALIDO,

    esAsciiImprimible: esAsciiImprimible,
    normalizarCaracterAscii: normalizarCaracterAscii,
    codificarCaracterABits: codificarCaracterABits,
    codificarTextoABits: codificarTextoABits,
    decodificarByteACaracter: decodificarByteACaracter,
    decodificarBitsATexto: decodificarBitsATexto,
    calcularLuminanciaPixel: calcularLuminanciaPixel,
    leerBrilloPromedioRegion: leerBrilloPromedioRegion,
    calcularCoordenadasCuadricula: calcularCoordenadasCuadricula,
    leerBrillosMatriz4x4: leerBrillosMatriz4x4,
    calcularUmbralBrillo: calcularUmbralBrillo,
    decodificarMatrizDesdeBrillos: decodificarMatrizDesdeBrillos,
    calcularBrilloZonaCentral: calcularBrilloZonaCentral
  };
})(window);
