/* ============================================================================
   ARCHIVO: capa_fisica.js
   CAPA DEL MODELO OSI / TCP-IP: CAPA 1 — CAPA FÍSICA (PHYSICAL LAYER)

   PROPÓSITO DEL ARCHIVO:
   Implementa todo lo necesario para convertir información lógica (texto y bits)
   en señales físicas ópticas (luz blanca / ausencia de luz negra en pantalla)
   y, en el extremo receptor, muestrear la luz captada por la webcam para
   decidir si cada celda de la matriz 4x4 representa un bit '1' o un bit '0'.

   DECISIONES DE DISEÑO A NIVEL DE REDES:
   1. Modulación OOK espacial en paralelo (On-Off Keying 4x4):
      En lugar de enviar 1 bit por pulso con un único LED, enviamos 16 celdas
      en paralelo (12 bits de datos + 4 celdas de control y calibración).
      - Bit '0' = Negro (#000000)
      - Bit '1' = Blanco (#FFFFFF)
   2. Autocalibración dinámica en cada fotograma:
      La luz ambiental del aula y el ajuste automático de exposición de la
      webcam cambian constantemente. Por eso fijamos dos celdas piloto:
      - Celda 0  (esquina superior-izquierda) = SIEMPRE Blanca ('1')
      - Celda 12 (esquina inferior-izquierda) = SIEMPRE Negra  ('0')
      Con ellas calculamos en cada fotograma el umbral óptimo de decisión:
          umbral = (brilloBlanco + brilloNegro) / 2
   3. Muestreo promediado por región:
      En vez de leer un solo píxel central (sensible al ruido del sensor CMOS),
      promediamos un pequeño cuadrado de píxeles en el centro de cada celda.
   ============================================================================ */

(function (ambitoGlobal) {
  "use strict";

  // ==========================================================================
  // CONSTANTES DE LA CAPA FÍSICA
  // ==========================================================================

  /** Número de filas y columnas de nuestra matriz óptica cuadrada (4x4 = 16). */
  const TAMANO_MATRIZ = 4;

  /** Total de celdas que forman la matriz física. */
  const TOTAL_CELDAS = 16;

  /**
   * Posiciones fijas (índices 0 a 15, recorridos por filas de izquierda a derecha):
   *
   *   [ 0: REF BLANCO (1) ] [ 1: Dato 0  ] [ 2: Dato 1  ] [ 3: BIT SECUENCIA ]
   *   [ 4: Dato 2         ] [ 5: Dato 3  ] [ 6: Dato 4  ] [ 7: Dato 5        ]
   *   [ 8: Dato 6         ] [ 9: Dato 7  ] [10: Dato 8  ] [11: Dato 9        ]
   *   [12: REF NEGRO (0)  ] [13: Dato 10 ] [14: Dato 11 ] [15: BIT PARIDAD   ]
   */
  const INDICE_REFERENCIA_BLANCO = 0;
  const INDICE_BIT_SECUENCIA = 3;
  const INDICE_REFERENCIA_NEGRO = 12;
  const INDICE_BIT_PARIDAD = 15;

  /** Lista ordenada de los 12 índices reservados para transportar bits de datos. */
  const INDICES_CELDAS_DATOS = [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14];

  /** Cada carácter ASCII se codifica exactamente con 8 bits (1 byte). */
  const BITS_POR_CARACTER = 8;

  /** Cantidad de bits de datos útiles transportados en cada trama óptica 4x4. */
  const BITS_DATOS_POR_TRAMA = 12;

  /**
   * Diferencia mínima de brillo (escala 0-255) exigida entre la Celda 0 (Blanco)
   * y la Celda 12 (Negro) para considerar que la cámara está enfocando una
   * señal óptica real y no ruido o una pared uniforme (control mínimo de SNR).
   */
  const CONTRASTE_MINIMO_VALIDO = 20;

  /**
   * Radio en píxeles de la ventana cuadrada que se promedia alrededor del
   * centro de cada celda (radio 4 => bloque de 9x9 = 81 píxeles promediados).
   */
  const RADIO_MUESTRA_CELDA_PX = 4;

  // ==========================================================================
  // 1. CONVERSIÓN TEXTO <-> BITS (ASCII DE 8 BITS)
  // ==========================================================================

  /**
   * Convierte una cadena de texto en una secuencia continua de bits ASCII (8 bits por carácter).
   *
   * ENTRADAS:
   * - texto (string): Mensaje escrito por el usuario (ej. "Hola").
   *
   * PROCESO:
   * 1. Recorre cada carácter del texto.
   * 2. Obtiene su código numérico (0-255) con charCodeAt().
   *    Si el carácter superase 255 (ej. un emoji), se sustituye por '?' (63)
   *    para respetar estrictamente la codificación de 8 bits por carácter.
   * 3. Convierte ese número a binario base 2 y rellena con ceros a la izquierda
   *    hasta completar exactamente 8 bits.
   *
   * SALIDA:
   * - (string): Cadena compuesta únicamente por '0' y '1' (longitud = texto.length * 8).
   */
  function codificarTextoABits(texto) {
    let cadenaBits = "";

    for (let i = 0; i < texto.length; i++) {
      let codigoAscii = texto.charCodeAt(i);

      // Aseguramos que cada símbolo quepa exactamente en 1 byte (0 a 255)
      if (codigoAscii > 255) {
        codigoAscii = 63; // Código ASCII del carácter '?'
      }

      const bitsDeUnCaracter = codigoAscii.toString(2).padStart(BITS_POR_CARACTER, "0");
      cadenaBits += bitsDeUnCaracter;
    }

    return cadenaBits;
  }

  /**
   * Reconstruye una cadena de texto legible a partir de una secuencia de bits ASCII.
   *
   * ENTRADAS:
   * - cadenaBits (string): Secuencia de '0' y '1' acumulada por el receptor.
   *
   * PROCESO:
   * 1. Divide la secuencia en bloques exactos de 8 bits (1 byte por carácter).
   * 2. Si sobran menos de 8 bits al final (por una transmisión todavía en curso
   *    o por el relleno de la última trama de 12 bits), esos bits incompletos se ignoran.
   * 3. Si un byte completo vale 0 ("00000000", carácter nulo NUL), corresponde al
   *    relleno (padding) añadido por la Capa de Enlace para completar 12 bits y se omite.
   * 4. Convierte cada byte válido a su carácter con String.fromCharCode().
   *
   * SALIDA:
   * - (string): Texto decodificado hasta el momento.
   */
  function decodificarBitsATexto(cadenaBits) {
    let textoDecodificado = "";
    const cantidadCaracteresCompletos = Math.floor(cadenaBits.length / BITS_POR_CARACTER);

    for (let i = 0; i < cantidadCaracteresCompletos; i++) {
      const inicio = i * BITS_POR_CARACTER;
      const byteBits = cadenaBits.slice(inicio, inicio + BITS_POR_CARACTER);
      const codigoAscii = parseInt(byteBits, 2);

      // El byte 00000000 (0) se usa como relleno al final de los bloques de 12 bits
      if (codigoAscii === 0) {
        continue;
      }

      textoDecodificado += String.fromCharCode(codigoAscii);
    }

    return textoDecodificado;
  }

  // ==========================================================================
  // 2. LECTURA DE BRILLO (ESCALA DE GRISES 0-255) Y AUTOCALIBRACIÓN
  // ==========================================================================

  /**
   * Calcula la luminancia (escala de grises 0-255) de un píxel RGB.
   *
   * DECISIÓN TÉCNICA:
   * Utilizamos los pesos estándar ITU-R BT.601 (0.299 R + 0.587 G + 0.114 B)
   * que reflejan la sensibilidad real del ojo humano y de las pantallas LCD.
   *
   * ENTRADAS:
   * - rojo, verde, azul (number): Componentes RGB en rango 0..255.
   *
   * SALIDA:
   * - (number): Valor de brillo en escala de grises de 0 (negro) a 255 (blanco).
   */
  function calcularLuminanciaPixel(rojo, verde, azul) {
    return 0.299 * rojo + 0.587 * verde + 0.114 * azul;
  }

  /**
   * Calcula el brillo medio en una pequeña región cuadrada centrada en (centroX, centroY).
   *
   * ENTRADAS:
   * - datosPixeles (Uint8ClampedArray): Buffer RGBA obtenido de canvas.getImageData().data.
   * - anchoImagen (number): Ancho del canvas en píxeles.
   * - altoImagen (number): Alto del canvas en píxeles.
   * - centroX (number): Coordenada X del centro de la celda a muestrear.
   * - centroY (number): Coordenada Y del centro de la celda a muestrear.
   * - radioMuestra (number): Radio en píxeles de la ventana de promediado.
   *
   * PROCESO:
   * Recorre los píxeles dentro del cuadrado [centroX - radio, centroX + radio] x
   * [centroY - radio, centroY + radio], suma su luminancia y divide entre el total
   * de píxeles leídos para filtrar el ruido puntual de la cámara.
   *
   * SALIDA:
   * - (number): Brillo promedio de la región (0 a 255).
   */
  function leerBrilloPromedioRegion(datosPixeles, anchoImagen, altoImagen, centroX, centroY, radioMuestra) {
    const xInicio = Math.max(0, Math.floor(centroX - radioMuestra));
    const xFin = Math.min(anchoImagen - 1, Math.floor(centroX + radioMuestra));
    const yInicio = Math.max(0, Math.floor(centroY - radioMuestra));
    const yFin = Math.min(altoImagen - 1, Math.floor(centroY + radioMuestra));

    let sumaLuminancia = 0;
    let totalPixeles = 0;

    for (let y = yInicio; y <= yFin; y++) {
      for (let x = xInicio; x <= xFin; x++) {
        // Cada píxel ocupa 4 posiciones en el array ImageData: [R, G, B, A]
        const posicionArray = (y * anchoImagen + x) * 4;
        const rojo = datosPixeles[posicionArray];
        const verde = datosPixeles[posicionArray + 1];
        const azul = datosPixeles[posicionArray + 2];

        sumaLuminancia += calcularLuminanciaPixel(rojo, verde, azul);
        totalPixeles++;
      }
    }

    if (totalPixeles === 0) {
      return 0;
    }

    return sumaLuminancia / totalPixeles;
  }

  /**
   * Calcula la geometría exacta de la cuadrícula 4x4 centrada sobre el canvas de la webcam.
   *
   * ENTRADAS:
   * - anchoCanvas (number): Ancho actual del canvas en píxeles.
   * - altoCanvas (number): Alto actual del canvas en píxeles.
   * - porcentajeTamano (number): Porcentaje del lado menor del canvas que ocupará
   *   la cuadrícula cuadrada (ej. 65 significa 65% de min(ancho, alto)).
   *
   * PROCESO:
   * Centra un cuadrado de lado `ladoCuadricula` en medio del fotograma y calcula
   * las coordenadas (x, y) exactas del centro de cada una de las 16 celdas.
   *
   * SALIDA:
   * - (Object): { origenX, origenY, ladoCuadricula, tamanoCelda, centrosCeldas[] }
   */
  function calcularCoordenadasCuadricula(anchoCanvas, altoCanvas, porcentajeTamano) {
    const ladoMenor = Math.min(anchoCanvas, altoCanvas);
    const ladoCuadricula = ladoMenor * (porcentajeTamano / 100);
    const tamanoCelda = ladoCuadricula / TAMANO_MATRIZ;

    const origenX = (anchoCanvas - ladoCuadricula) / 2;
    const origenY = (altoCanvas - ladoCuadricula) / 2;

    const centrosCeldas = [];

    for (let fila = 0; fila < TAMANO_MATRIZ; fila++) {
      for (let columna = 0; columna < TAMANO_MATRIZ; columna++) {
        const indice = fila * TAMANO_MATRIZ + columna;
        const centroX = origenX + (columna + 0.5) * tamanoCelda;
        const centroY = origenY + (fila + 0.5) * tamanoCelda;

        centrosCeldas.push({
          indice: indice,
          fila: fila,
          columna: columna,
          x: centroX,
          y: centroY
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
   * Lee el brillo promedio (0-255) de las 16 celdas de la matriz 4x4 en un fotograma.
   *
   * ENTRADAS:
   * - contextoCanvas (CanvasRenderingContext2D): Contexto donde se acaba de pintar el vídeo.
   * - anchoCanvas (number): Ancho del canvas en píxeles.
   * - altoCanvas (number): Alto del canvas en píxeles.
   * - geometriaCuadricula (Object): Resultado de calcularCoordenadasCuadricula().
   *
   * PROCESO:
   * Extrae una única vez la imagen completa de la región de la cuadrícula con
   * getImageData() (más rápido que hacer 16 llamadas separadas) y promedia cada celda.
   *
   * SALIDA:
   * - (number[]): Arreglo de 16 números (brillo 0..255 de cada celda, índices 0 a 15).
   */
  function leerBrillosMatriz4x4(contextoCanvas, anchoCanvas, altoCanvas, geometriaCuadricula) {
    const imagenCompleta = contextoCanvas.getImageData(0, 0, anchoCanvas, altoCanvas);
    const datosPixeles = imagenCompleta.data;
    const listaBrillos = [];

    // Ajustamos el radio de muestreo para que nunca se salga de la celda aunque sea pequeña
    const radioEfectivo = Math.max(
      2,
      Math.min(RADIO_MUESTRA_CELDA_PX, Math.floor(geometriaCuadricula.tamanoCelda * 0.15))
    );

    for (let i = 0; i < geometriaCuadricula.centrosCeldas.length; i++) {
      const punto = geometriaCuadricula.centrosCeldas[i];
      const brilloCelda = leerBrilloPromedioRegion(
        datosPixeles,
        anchoCanvas,
        altoCanvas,
        punto.x,
        punto.y,
        radioEfectivo
      );
      listaBrillos.push(brilloCelda);
    }

    return listaBrillos;
  }

  /**
   * Calcula dinámicamente el umbral de decisión binario a partir de las dos celdas de referencia.
   *
   * FÓRMULA DE AUTOCALIBRACIÓN:
   *   umbral = (brilloBlanco + brilloNegro) / 2
   *
   * ENTRADAS:
   * - brilloBlanco (number): Brillo medido en la Celda 0 (esquina superior-izquierda).
   * - brilloNegro  (number): Brillo medido en la Celda 12 (esquina inferior-izquierda).
   *
   * SALIDA:
   * - (number): Umbral dinámico en escala 0..255. Todo brillo estrictamente mayor
   *   que este umbral se interpretará como bit '1'; en caso contrario, bit '0'.
   */
  function calcularUmbralBrillo(brilloBlanco, brilloNegro) {
    return (brilloBlanco + brilloNegro) / 2;
  }

  /**
   * Transforma las 16 lecturas analógicas de brillo en bits digitales ('0' o '1')
   * aplicando el umbral autocalibrado del fotograma actual.
   *
   * ENTRADAS:
   * - listaBrillos (number[]): Arreglo con los 16 brillos medidos (0..255).
   *
   * PROCESO:
   * 1. Extrae brilloBlanco (Celda 0) y brilloNegro (Celda 12).
   * 2. Calcula el umbral dinámico con calcularUmbralBrillo().
   * 3. Verifica que exista suficiente contraste (brilloBlanco - brilloNegro >= CONTRASTE_MINIMO_VALIDO)
   *    para descartar lecturas cuando la cámara no apunta a la matriz.
   * 4. Convierte cada una de las 16 celdas en bit 1 (brillo > umbral) o bit 0 (brillo <= umbral).
   * 5. Separa el bit de secuencia (Celda 3), el bit de paridad (Celda 15) y los 12 bits de datos.
   *
   * SALIDA:
   * - (Object): Lectura física completa lista para entregarse a la Capa de Enlace.
   */
  function decodificarMatrizDesdeBrillos(listaBrillos) {
    const brilloBlanco = listaBrillos[INDICE_REFERENCIA_BLANCO];
    const brilloNegro = listaBrillos[INDICE_REFERENCIA_NEGRO];
    const umbral = calcularUmbralBrillo(brilloBlanco, brilloNegro);
    const contraste = brilloBlanco - brilloNegro;
    const senalValida = contraste >= CONTRASTE_MINIMO_VALIDO;

    // Decisión binaria (demodulación OOK) para las 16 celdas
    const bitsMatriz = [];
    for (let i = 0; i < TOTAL_CELDAS; i++) {
      const bitLeido = listaBrillos[i] > umbral ? 1 : 0;
      bitsMatriz.push(bitLeido);
    }

    // Extraemos las 12 celdas de datos en el orden fijo acordado entre Emisor y Receptor
    let bitsDatos = "";
    for (let i = 0; i < INDICES_CELDAS_DATOS.length; i++) {
      const indiceCelda = INDICES_CELDAS_DATOS[i];
      bitsDatos += String(bitsMatriz[indiceCelda]);
    }

    return {
      brillos: listaBrillos,
      bitsMatriz: bitsMatriz,
      bitsDatos: bitsDatos,
      bitSecuencia: bitsMatriz[INDICE_BIT_SECUENCIA],
      bitParidad: bitsMatriz[INDICE_BIT_PARIDAD],
      brilloBlanco: brilloBlanco,
      brilloNegro: brilloNegro,
      umbral: umbral,
      contraste: contraste,
      senalValida: senalValida
    };
  }

  /**
   * Mide el brillo promedio de la zona central de la webcam (40% ancho x 40% alto)
   * para detectar el destello blanco brillante de confirmación (ACK) emitido por
   * el portátil Receptor.
   *
   * ENTRADAS:
   * - contextoCanvas (CanvasRenderingContext2D): Contexto con el fotograma actual.
   * - anchoCanvas (number): Ancho del canvas en píxeles.
   * - altoCanvas (number): Alto del canvas en píxeles.
   *
   * PROCESO:
   * Recorre la región central con pasos de 4 píxeles (submuestreo ligero para
   * mantener 30-60 FPS fluidos sin sobrecargar la CPU) y devuelve el brillo medio.
   *
   * SALIDA:
   * - (number): Brillo promedio del área central (0..255).
   */
  function calcularBrilloZonaCentral(contextoCanvas, anchoCanvas, altoCanvas) {
    const anchoZona = Math.floor(anchoCanvas * 0.4);
    const altoZona = Math.floor(altoCanvas * 0.4);
    const origenX = Math.floor((anchoCanvas - anchoZona) / 2);
    const origenY = Math.floor((altoCanvas - altoZona) / 2);

    const datosImagen = contextoCanvas.getImageData(origenX, origenY, anchoZona, altoZona).data;
    const pasoMuestreo = 4; // Evaluamos 1 de cada 4 píxeles en X e Y (suficiente y muy rápido)

    let sumaLuminancia = 0;
    let totalMuestras = 0;

    for (let y = 0; y < altoZona; y += pasoMuestreo) {
      for (let x = 0; x < anchoZona; x += pasoMuestreo) {
        const idx = (y * anchoZona + x) * 4;
        sumaLuminancia += calcularLuminanciaPixel(
          datosImagen[idx],
          datosImagen[idx + 1],
          datosImagen[idx + 2]
        );
        totalMuestras++;
      }
    }

    if (totalMuestras === 0) {
      return 0;
    }

    return sumaLuminancia / totalMuestras;
  }

  // ==========================================================================
  // EXPORTACIÓN PÚBLICA DEL MÓDULO CAPA FÍSICA
  // ==========================================================================
  ambitoGlobal.CapaFisica = {
    // Constantes físicas de la matriz 4x4
    TAMANO_MATRIZ: TAMANO_MATRIZ,
    TOTAL_CELDAS: TOTAL_CELDAS,
    INDICE_REFERENCIA_BLANCO: INDICE_REFERENCIA_BLANCO,
    INDICE_BIT_SECUENCIA: INDICE_BIT_SECUENCIA,
    INDICE_REFERENCIA_NEGRO: INDICE_REFERENCIA_NEGRO,
    INDICE_BIT_PARIDAD: INDICE_BIT_PARIDAD,
    INDICES_CELDAS_DATOS: INDICES_CELDAS_DATOS,
    BITS_POR_CARACTER: BITS_POR_CARACTER,
    BITS_DATOS_POR_TRAMA: BITS_DATOS_POR_TRAMA,
    CONTRASTE_MINIMO_VALIDO: CONTRASTE_MINIMO_VALIDO,

    // Funciones de codificación/decodificación de texto
    codificarTextoABits: codificarTextoABits,
    decodificarBitsATexto: decodificarBitsATexto,

    // Funciones de visión artificial y autocalibración óptica
    calcularLuminanciaPixel: calcularLuminanciaPixel,
    leerBrilloPromedioRegion: leerBrilloPromedioRegion,
    calcularCoordenadasCuadricula: calcularCoordenadasCuadricula,
    leerBrillosMatriz4x4: leerBrillosMatriz4x4,
    calcularUmbralBrillo: calcularUmbralBrillo,
    decodificarMatrizDesdeBrillos: decodificarMatrizDesdeBrillos,
    calcularBrilloZonaCentral: calcularBrilloZonaCentral
  };
})(window);
