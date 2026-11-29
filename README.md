# Sistema de Comunicación Óptica Bidireccional (Li-Fi Visual 4×4)

Aplicación web en **HTML, CSS y JavaScript puro** (sin librerías externas) que implementa un enlace óptico **pantalla &rarr; webcam** entre dos portátiles enfrentados, organizada por capas del modelo OSI / TCP-IP para su exposición y defensa en **Redes de Ordenadores**.

---

## 1. Estructura Modular del Proyecto

| Archivo | Capa del Modelo | Responsabilidad |
| :--- | :--- | :--- |
| `capa_fisica.js` | **Capa 1 — Física** | Codificación ASCII de 8 bits con filtro estricto (`32–126`), cálculo de coordenadas de rejilla ajustable (Tamaño, X, Y), lectura promediada de brillo (ITU-R BT.601) y autocalibración dinámica con 4 esquinas. |
| `capa_enlace.js` | **Capa 2 — Enlace** | Entramado alineado a **1 Byte exacto (1 carácter por fotograma)**, reloj diferencial de 2 celdas (`01`/`10`), doble paridad par (`P1`/`P2`), estados `REPOSO` / `PREAMBULO` / `DATOS` / `FIN (10101010)`, **Modo Simplex exacto** y **Stop-and-Wait ARQ**. |
| `app.js` | **Aplicación / UI** | Selector de rol (**Emisor**, **Receptor**, **Ambos**), tamaño dinámico de matriz (`150px`–`85vh`), captura de webcam (`getUserMedia`), inversión espejo, guía superpuesta en `<canvas>` y exportación `.CSV`. |
| `index.html` | **Estructura** | HTML semántico mínimo y limpio sin `<div>` decorativos extra. |
| `style.css` | **Diseño Óptico** | Estética de instrumentación de laboratorio sobre negro puro (`#000000`) con celdas estrictamente `#FFFFFF` y `#000000` sin efectos que alteren la lectura. |

---

## 2. Guion Paso a Paso para la Defensa Oral

### A. Capa Física (`capa_fisica.js`): Matriz 4×4 Alineada a 1 Byte

Cada fotograma transmite **exactamente 1 carácter ASCII (8 bits)**. Así, si un fotograma se pierde por un movimiento o reflejo, las letras siguientes no sufren desfase de bits (*bit-slip*).

```text
+--------------------+--------------------+--------------------+--------------------+
| 0: REF BLANCO (1)  | 1: RELOJ A (0/1)   | 2: RELOJ B (1/0)   | 3: REF BLANCO (1)  |
+--------------------+--------------------+--------------------+--------------------+
| 4: Dato b7 (MSB)   | 5: Dato b6         | 6: Dato b5         | 7: Dato b4         |
+--------------------+--------------------+--------------------+--------------------+
| 8: Dato b3         | 9: Dato b2         | 10: Dato b1        | 11: Dato b0 (LSB)  |
+--------------------+--------------------+--------------------+--------------------+
| 12: REF NEGRO (0)  | 13: PARIDAD ALTOS  | 14: PARIDAD BAJOS  | 15: REF NEGRO (0)  |
+--------------------+--------------------+--------------------+--------------------+
```

1. **Autocalibración dinámica por fotograma:**
   - Las 2 esquinas superiores (`0` y `3`) son siempre **Blancas (`1`)** y las 2 inferiores (`12` y `15`) siempre **Negras (`0`)**.
   - En cada fotograma, el receptor mide el brillo medio (0–255) bajo la iluminación real del aula y calcula:

     $$\text{umbral} = \frac{\text{brilloBlanco} + \text{brilloNegro}}{2}$$

   - Toda celda con brillo superior al umbral es `1` (punto **verde** con borde negro en el canvas) y el resto `0` (punto **rojo** con borde negro).
   - Además, si las 4 esquinas no se decodifican como `[1, 1, 0, 0]` o falta contraste mínimo (`>= 22`), el fotograma se ignora (protección contra cámara girada o desalineada).
2. **Filtro ASCII imprimible estricto (`32` a `126`):**
   - Cualquier byte fuera de `32..126` se descarta en `decodificarByteACaracter()`, evitando que aparezcan caracteres basura (`ÿ`, `£`, `Í`).

---

### B. Capa de Enlace (`capa_enlace.js`): Sincronización y Stop-and-Wait ARQ

1. **Señalización visual de estados:**
   - `REPOSO`: las 8 celdas de datos en Negro (`00000000`) manteniendo las 4 esquinas encendidas para alinear las cámaras antes de empezar.
   - `PREAMBULO` (`START_OF_FRAME`): las 8 celdas de datos en Blanco (`11111111`, decimal 255) durante **2 pulsos seguidos** (`01` y luego `10`) para despertar al receptor. Hasta no ver los 2 pulsos, el receptor no decodifica nada.
   - `DATOS`: 1 carácter ASCII imprimible por pulso.
   - `FIN` (`END_OF_FRAME`): patrón alterno fijo **`10101010`** (decimal 170, imposible en ASCII imprimible `32..126`) durante **2 pulsos** para cerrar el mensaje y detener la escucha.
2. **Reloj diferencial de 2 celdas (`1` y `2`):**
   - Alterna `01` &rarr; `10` &rarr; `01` en cada letra nueva para que la cámara (30–60 FPS) no lea dos veces la misma letra.
   - Si el ruido produce `00` o `11`, se descarta la trama al instante.
3. **Doble paridad par (`verificarParidadByte`):**
   - Celda `13` (`P1`): paridad par de los 4 bits altos (`b7..b4`).
   - Celda `14` (`P2`): paridad par de los 4 bits bajos (`b3..b0`).
   - Si falla cualquiera de las dos, el receptor descarta la trama corrupta y suma +1 en **Errores**.
4. **Dos modos de transmisión:**
   - **Modo Simplex (Sin ACK):** avanza estrictamente cada `T` ms del deslizador (`150 ms` a `1500 ms`, defecto `500 ms`) mediante `await esperarMs(T)` mostrando `Trama 1/5`, `Trama 2/5`...
   - **Modo Stop-and-Wait ARQ (Con ACK):** tras validar una trama, el receptor emite un destello **Blanco brillante (ACK) durante `350 ms`**. Cuando la webcam del emisor detecta la subida de brillo central, pasa al siguiente carácter; si expira el `timeout` (`1500 ms`), retransmite automáticamente y suma +1 en **Reenvíos**.

---

## 3. Procedimiento de Demostración con 2 Portátiles Frente a Frente

1. Abre la web en ambos portátiles (Vercel HTTPS o `python -m http.server 8000` en `http://localhost:8000`).
2. En el **Portátil 1**, pulsa **Modo Emisor**: la matriz 4×4 se expandirá ocupando casi toda la pantalla (`80vh–85vh`, ajustable desde `150px`) para dar máximo margen espacial.
3. En el **Portátil 2**, pulsa **Modo Receptor**: verás la webcam en grande. Si la imagen aparece invertida izquierda/derecha, pulsa **Voltear cámara (Espejo)**.
4. Sin mover físicamente el portátil, ajusta los 3 deslizadores bajo el vídeo (**Rejilla**, **Pos X** y **Pos Y**) hasta encajar los 16 puntos sobre la matriz del Portátil 1 y ver el marco en **verde** (2 puntos verdes arriba `B`, 2 puntos rojos abajo `N`).
5. Escribe un mensaje en el Portátil 1 y pulsa **Enviar**. Al terminar, pulsa **Descargar CSV** en el Portátil 2 para guardar las métricas (`Bits/s`, `Errores`, `Reenvíos` y brillos de calibración) de la prueba.
