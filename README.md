# Sistema de Comunicación Óptica Bidireccional (Li-Fi Visual B/N)

Aplicación web desarrollada en **HTML, CSS y JavaScript puro** (sin librerías externas) que implementa un enlace de comunicación óptica **pantalla &rarr; webcam** entre dos portátiles colocados frente a frente, siguiendo una arquitectura limpia separada por capas del modelo de **Redes de Ordenadores** (**Capa Física**, **Capa de Enlace** e **Interfaz / Aplicación**).

---

## 1. Arquitectura de Archivos (Separación por Capas)

| Archivo | Capa / Rol | Responsabilidad Principal |
| :--- | :--- | :--- |
| `capa_fisica.js` | **Capa 1 — Capa Física** | Conversión Texto &harr; Bits ASCII (8 bits), lectura de brillo en escala de grises (0–255), autocalibración dinámica del umbral Blanco/Negro y medición del brillo central para detectar ACKs. |
| `capa_enlace.js` | **Capa 2 — Capa de Enlace** | Troceado en bloques de 12 bits, cálculo y verificación del Bit de Paridad Par, alternancia del Bit de Secuencia (Reloj), delimitadores `REPOSO` / `INICIO_MENSAJE` / `FIN_MENSAJE`, protocolo **Stop-and-Wait ARQ** y **Modo sin ACK (Simplex)**. |
| `app.js` | **Capa de Aplicación / UI** | Captura de vídeo con `getUserMedia()`, dibujo en `<canvas>` de la cuadrícula 4&times;4 y puntos verde/rojo, destello visual ACK (400 ms), log de eventos, telemetría en tiempo real y exportación `.CSV`. |
| `index.html` | **Estructura Visual** | Dos paneles principales (Emisor a la izquierda, Receptor a la derecha), panel inferior de telemetría y overlay de confirmación ACK. |
| `style.css` | **Estilos (Tema Oscuro)** | Diseño oscuro de alto contraste para maximizar la relación señal/ruido (SNR) entre el blanco puro (`#FFFFFF`) y el negro puro (`#000000`). |

---

## 2. Cómo Explicar el Sistema Paso a Paso en la Defensa Oral

### Paso 1: Capa Física — Matriz 4&times;4 en Blanco y Negro (`capa_fisica.js`)

En lugar de transmitir 1 bit cada vez con un único destello (OOK serie), utilizamos **transmisión óptica paralela en una matriz 4&times;4** (16 celdas simultáneas por pulso):

- **Codificación binaria:**
  - `0` = Negro puro (`#000000`)
  - `1` = Blanco puro (`#FFFFFF`)
- **Distribución fija de las 16 celdas (índices 0 a 15):**

```text
+-----------------------+---------------+---------------+-----------------------+
| Celda 0               | Celda 1       | Celda 2       | Celda 3               |
| REF. BLANCO (siempre 1)| Dato 0        | Dato 1        | BIT SECUENCIA (Reloj) |
+-----------------------+---------------+---------------+-----------------------+
| Celda 4               | Celda 5       | Celda 6       | Celda 7               |
| Dato 2                | Dato 3        | Dato 4        | Dato 5                |
+-----------------------+---------------+---------------+-----------------------+
| Celda 8               | Celda 9       | Celda 10      | Celda 11              |
| Dato 6                | Dato 7        | Dato 8        | Dato 9                |
+-----------------------+---------------+---------------+-----------------------+
| Celda 12              | Celda 13      | Celda 14      | Celda 15              |
| REF. NEGRO (siempre 0)| Dato 10       | Dato 11       | BIT PARIDAD PAR       |
+-----------------------+---------------+---------------+-----------------------+
```

- **¿Por qué necesitamos autocalibración dinámica?**
  En un aula real cambian la luz solar, los fluorescentes y la autoexposición de la webcam. Un umbral fijo (como `128`) fallaría en cuanto alguien proyecte una sombra o cambie el brillo de la pantalla.
  Por eso dedicamos **2 celdas piloto fijas** (Celda 0 siempre blanca y Celda 12 siempre negra) y en **cada fotograma** calculamos dinámicamente:

  $$\text{umbral} = \frac{\text{brilloBlanco} + \text{brilloNegro}}{2}$$

  - Si el brillo promedio de una celda supera `umbral` &rarr; se decodifica como **`1`** (punto **verde** en el canvas).
  - Si es menor o igual que `umbral` &rarr; se decodifica como **`0`** (punto **rojo** en el canvas).
  - Además, comprobamos un contraste mínimo (`brilloBlanco - brilloNegro >= 20`) para descartar lecturas sin señal válida (control básico de relación señal/ruido).
  - Para leer cada celda, no tomamos un único píxel (que podría tener ruido del sensor CMOS), sino que **promediamos una pequeña ventana cuadrada** alrededor del centro de la celda usando la luminancia estándar **ITU-R BT.601** (`0.299 R + 0.587 G + 0.114 B`).

---

### Paso 2: Capa de Enlace — Entramado, Paridad y Secuencia (`capa_enlace.js`)

1. **Conversión Texto &rarr; Tramas de 12 bits:**
   - Cada carácter se convierte a **ASCII de 8 bits** (`codificarTextoABits`).
   - La secuencia total de bits se divide en bloques de **12 bits** (`dividirBitsEnBloquesDe12`), rellenando con ceros (`0`) el último bloque si no es múltiplo de 12.
2. **Delimitadores visuales de inicio y fin:**
   - `REPOSO`: las 12 celdas de datos en negro (`000000000000`), manteniendo activas las dos esquinas de referencia (Blanco arriba-izquierda y Negro abajo-izquierda) para alinear las cámaras antes de transmitir.
   - `INICIO_MENSAJE` (**Preámbulo**): todas las 12 celdas de datos en blanco (`111111111111`) durante **2 pulsos** consecutivos para despertar al Receptor.
   - `FIN_MENSAJE`: patrón alterno fijo `101010101010` que indica el final del mensaje.
   - **Dato clave para preguntas del profesor:** En ASCII estándar de 7 bits (`0x00–0x7F`), el bit más significativo de cada carácter es siempre `0` (`0xxxxxxx`). Al trocear los bits de 12 en 12, las posiciones 0 (en bloques pares) o 4 (en bloques impares) siempre valen `0`. Como `111111111111` y `101010101010` tienen un `1` tanto en el bit 0 como en el bit 4, **ningún texto ASCII estándar puede colisionar accidentalmente con el preámbulo ni con el fin de mensaje**.
3. **Bit de Paridad Par (Celda 15 — Control de Errores):**
   - Cuenta los unos en las 12 celdas de datos:
     - Si hay un número **impar** de unos &rarr; Celda 15 = `1`.
     - Si hay un número **par** de unos &rarr; Celda 15 = `0`.
   - Así, el total de unos (12 datos + 1 paridad) es siempre par. Si una interferencia óptica voltea un bit en el aire, el Receptor detecta paridad impar, **descarta la trama corrupta** e incrementa el contador de errores sin enviar ACK.
4. **Bit de Secuencia / Reloj (Celda 3 — Control de Duplicados):**
   - La webcam captura ~30 fotogramas por segundo (cada ~33 ms), mucho más rápido que un pulso óptico (150–1000 ms).
   - Alternando la Celda 3 (`0 -> 1 -> 0 -> 1`) en cada trama nueva, el Receptor sabe exactamente cuándo ha llegado una trama distinta y nunca guarda dos veces la misma trama (ni aunque dos bloques de 12 bits consecutivos sean idénticos).
   - Además, el Receptor exige **2 fotogramas consecutivos idénticos** antes de validar una lectura para evitar errores por el refresco progresivo de la pantalla (*rolling shutter*).

---

### Paso 3: Protocolo Stop-and-Wait ARQ y Modo Simplex (`capa_enlace.js`)

- **Funcionamiento de Stop-and-Wait ARQ (por defecto):**
  1. El **Emisor** muestra el preámbulo durante 2 pulsos y después coloca la **Trama 1** en su matriz 4&times;4 pasando a estado `ESPERANDO_ACK`.
  2. El **Receptor** lee la matriz, calcula el umbral dinámico y verifica paridad y bit de secuencia:
     - **Si la paridad es correcta y el bit de secuencia cambió:** guarda los 12 bits, actualiza el texto decodificado en tiempo real y muestra en pantalla un **cuadrado grande Blanco brillante (ACK) durante 400 ms**.
     - **Si la paridad falla:** descarta la trama y **no envía ACK**.
     - **Si llega una trama con el mismo bit de secuencia (retransmisión tras perderse un ACK):** no duplica los bits, pero reenvía el ACK pasado un breve enfriamiento para desbloquear al Emisor.
  3. El **Emisor** mide con su propia webcam el brillo del área central. Cuando detecta la **subida brusca de brillo** provocada por el cuadrado blanco ACK, espera a que termine el destello de 400 ms y pasa a la siguiente trama.
  4. Si expira el **`timeout`** (configurable, por defecto `1500 ms`) sin detectar ACK, el Emisor incrementa el contador de retransmisiones y **retransmite automáticamente la misma trama**.
- **Modo sin ACK (Simplex):**
  - Interruptor en la cabecera para pruebas rápidas en un solo sentido: el Emisor avanza trama a trama según el deslizador de pulso (`150 ms` a `1000 ms`, por defecto `300 ms`) sin detenerse a esperar ACK.

---

## 3. Cómo Ejecutar y Probar con 2 Portátiles Frente a Frente

> **Importante sobre permisos de cámara (`getUserMedia`):** Los navegadores modernos solo permiten acceder a la webcam desde **HTTPS** (por ejemplo, GitHub Pages) o desde **`http://localhost`**.

### Opción A: Abrir desde servidor local (recomendado en el aula)

En la carpeta del proyecto, ejecuta cualquiera de estos comandos en ambos portátiles:

```bash
# Con Python 3:
python -m http.server 8000

# O con Node.js:
npx serve .
```

Después abre `http://localhost:8000` en el navegador de ambos portátiles.

### Opción B: Abrir desde GitHub Pages (HTTPS)

Si activas GitHub Pages en el repositorio, podrás abrir la URL HTTPS directamente en ambos portátiles sin instalar nada.

### Guía rápida de alineación (en menos de 10 segundos)

1. Coloca los dos portátiles enfrentados a unos **30–50 cm** de distancia, con el brillo de pantalla alto (80–100%).
2. Pulsa **Activar Webcam** en ambos portátiles.
3. Ajusta el deslizador **Tamaño guía** hasta que la cuadrícula 4&times;4 del canvas coincida exactamente con la matriz del otro portátil (en estado `REPOSO`, debes ver un **punto verde** en la esquina superior-izquierda `B(1)` y un **punto rojo** en la esquina inferior-izquierda `N(0)`).
4. Comprueba en la telemetría que **Ref. Blanco** es claramente mayor que **Ref. Negro** (idealmente > 60 puntos de diferencia).
5. Escribe un mensaje en el Portátil Emisor y pulsa **Enviar**.
6. Al finalizar, pulsa **Descargar Informe (.CSV)** para guardar los resultados experimentales y adjuntarlos a tu memoria o presentación.

---

## 4. Cálculos Útiles para Preguntas en la Defensa

- **Tasa bruta teórica en modo Simplex (sin contar preámbulo ni fin):**
  - Con pulso de `300 ms`: $12 \text{ bits} / 0{,}3 \text{ s} = 40 \text{ bps}$ útiles teóricos.
  - Con pulso de `150 ms`: $12 \text{ bits} / 0{,}15 \text{ s} = 80 \text{ bps}$ útiles teóricos.
  - Con pulso de `1000 ms`: $12 \text{ bits} / 1{,}0 \text{ s} = 12 \text{ bps}$ útiles teóricos.
- **Eficiencia de la trama física 4&times;4:**
  - 12 bits de datos útiles frente a 16 celdas totales $\rightarrow 12 / 16 = 75\%$ de eficiencia espacial (25% de sobrecarga o *overhead* destinada a 2 celdas de autocalibración física, 1 bit de secuencia y 1 bit de paridad).
- **Compromiso Velocidad vs. Fiabilidad (Stop-and-Wait vs. Simplex):**
  - En **Stop-and-Wait ARQ**, el rendimiento útil real (*throughput*) es menor porque cada trama introduce un tiempo de ida y vuelta (*RTT óptico*: detección en cámara + destello ACK de 400 ms + tiempo de guarda), pero a cambio garantiza **fiabilidad** mediante retransmisión automática ante errores de paridad o bloqueos momentáneos de la luz.
