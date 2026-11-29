# Sistema de Comunicación Óptica Bidireccional (Li-Fi Visual 4×4)

Aplicación web en **HTML, CSS y JavaScript puro** (sin librerías externas) que implementa un enlace óptico **pantalla &rarr; webcam** entre dos portátiles enfrentados, separado por capas del modelo de **Redes de Ordenadores** (**Capa Física**, **Capa de Enlace** e **Interfaz**).

---

## 1. Arquitectura de Archivos

| Archivo | Capa | Función Principal |
| :--- | :--- | :--- |
| `capa_fisica.js` | **Capa 1 — Capa Física** | Codificación ASCII de 8 bits con filtro imprimible estricto (`32–126`), muestreo de luminancia por celda y autocalibración dinámica usando las 4 esquinas de anclaje. |
| `capa_enlace.js` | **Capa 2 — Capa de Enlace** | Trama alineada a **1 byte exacto (1 letra por fotograma)**, 2 celdas de reloj diferencial (`01`/`10`), 2 celdas de paridad por fila, Preámbulo de 2 pulsos, Patrón de Fin, **Modo Simplex puntual** y **Stop-and-Wait ARQ**. |
| `app.js` | **Capa de Aplicación / UI** | Captura de webcam (`getUserMedia`), corrección horizontal (**Voltear cámara / Espejo**), cuadrícula superpuesta en `<canvas>` (verde=`1`, rojo=`0`), métricas en línea y exportación `.CSV`. |
| `index.html` | **Estructura Mínima** | HTML semántico mínimo sin `<div>` decorativos extra. |
| `style.css` | **Diseño de Laboratorio** | Interfaz en negro puro (`#000000`) con celdas estrictamente `#FFFFFF` / `#000000` sin efectos que alteren la lectura óptica. |

---

## 2. Diseño de la Matriz 4×4 Alineada a Bytes (Sin *Bit-Slip*)

Cada fotograma transporta **exactamente 1 carácter ASCII completo (8 bits)**, evitando que un fallo puntual desplace las letras siguientes:

```text
+--------------------+--------------------+--------------------+--------------------+
| 0: REF BLANCO (1)  | 1: RELOJ A (0/1)   | 2: RELOJ B (1/0)   | 3: REF BLANCO (1)  |
+--------------------+--------------------+--------------------+--------------------+
| 4: Dato b7 (MSB)   | 5: Dato b6         | 6: Dato b5         | 7: Dato b4         |
+--------------------+--------------------+--------------------+--------------------+
| 8: Dato b3         | 9: Dato b2         | 10: Dato b1        | 11: Dato b0 (LSB)  |
+--------------------+--------------------+--------------------+--------------------+
| 12: REF NEGRO (0)  | 13: PARIDAD FILA 1 | 14: PARIDAD FILA 2 | 15: REF NEGRO (0)  |
+--------------------+--------------------+--------------------+--------------------+
```

### Decisiones clave para la defensa oral

1. **4 esquinas de anclaje y autocalibración:**
   - Esquinas superiores (`0` y `3`) siempre **Blancas (`1`)**; esquinas inferiores (`12` y `15`) siempre **Negras (`0`)**.
   - El umbral dinámico en cada fotograma es $\text{umbral} = (\text{brilloBlanco} + \text{brilloNegro}) / 2$.
   - Si las 4 esquinas no se leen como `[1, 1, 0, 0]` o falta contraste, la cámara ignora el fotograma (evita lecturas basura al mover o desalinear el portátil).
2. **2 celdas de reloj diferencial (`01` / `10`):**
   - En cada letra nueva, las celdas `1` y `2` alternan de `01` a `10` y viceversa para que el receptor nunca duplique una letra aunque la webcam capture a 30–60 FPS.
   - Si el ruido provoca `00` o `11`, la trama se descarta como inválida.
3. **2 celdas de paridad par por filas (`13` y `14`):**
   - `P1` (Celda 13) protege los 4 bits altos (`4..7`) y `P2` (Celda 14) protege los 4 bits bajos (`8..11`).
   - Si alguna paridad no cuadra, el carácter se descarta e incrementa `Errores`.
4. **Filtro ASCII imprimible estricto (`32` a `126`):**
   - Cualquier byte fuera del rango ASCII imprimible se descarta automáticamente para que nunca aparezcan símbolos raros (`ÿ`, `£`, `Í`).
5. **Preámbulo de Inicio y Patrón de Fin:**
   - El receptor **no decodifica nada** hasta confirmar el **Preámbulo de Inicio**: todas las 8 celdas de datos en Blanco (`11111111`) durante **2 pulsos seguidos** (`01` y luego `10`).
   - Se detiene automáticamente al detectar el **Patrón de Fin**: todas las 8 celdas de datos en Negro (`00000000`).
6. **Modo Simplex puntual vs. Stop-and-Wait ARQ:**
   - **Simplex (sin ACK):** avanza estrictamente cada `T` milisegundos del deslizador mediante `await esperarMs(T)`, mostrando el contador en vivo (`Trama 1/4`, `Trama 2/4`...).
   - **Stop-and-Wait ARQ:** desmarcando *Simplex*, cada carácter espera el destello blanco ACK de `400 ms` y retransmite tras `1500 ms` si se pierde.

---

## 3. Uso Rápido entre Dos Portátiles

1. Abre la aplicación (HTTPS en Vercel/GitHub Pages o `http://localhost:8000`) en ambos portátiles enfrentados.
2. Si la imagen de la webcam aparece invertida izquierda/derecha, pulsa **Voltear cámara (Espejo)** encima del vídeo.
3. Alinea la matriz hasta que el marco de la cuadrícula se ponga **verde** (las 2 esquinas superiores `B` con punto verde y las 2 inferiores `N` con punto rojo).
4. Elige la velocidad en milisegundos, escribe tu mensaje y pulsa **Enviar**. Al terminar puedes exportar los datos con **Descargar CSV**.
