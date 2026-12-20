# Bibliografía

App de Mac para organizar tus artículos científicos, buscarlos por su contenido y estudiarlos chateando con Gemini.

Es la versión 2 del antiguo programa de terminal (que sigue en la carpeta `legacy/`). Ya funciona con la **API nueva de Gemini**:
el paquete `google-generativeai` y los modelos `gemini-1.5` ya no existen, y ahora se usa `google-genai`.

## Qué hace

- **Organiza tus PDFs.** Al escanear una carpeta, cada `Artículo.pdf` se mueve a `Artículo/Artículo.pdf`, en el mismo sitio donde
  estaba. Los PDFs que ya estaban en una carpeta con su mismo nombre no se tocan. Cada movimiento queda anotado en `movimientos.log`.
  Si luego mueves o renombras un archivo, la app lo reconoce por su contenido y no lo analiza otra vez.
- **Analiza cada artículo con Gemini.** Le envía el PDF completo, con figuras y tablas, y obtiene:
  - título, autores, año, revista y DOI;
  - palabras clave;
  - un resumen, el problema que estudian, el método y los resultados;
  - **una descripción de cada figura**: qué magnitud se representa frente a cuál.
  Los PDFs escaneados sin texto también funcionan, porque Gemini los lee como imagen.
- **Busca de tres formas:**
  - **Rápida:** en el título, los autores, las palabras clave, el resumen y las figuras, mientras escribes.
  - **Texto exacto:** dentro del texto completo de los PDFs. Usa comillas para buscar una frase exacta, por ejemplo
    `"spin-orbit coupling"`. Te muestra la página y el párrafo donde aparece.
  - **Por contenido (IA):** escribe algo como *«resultados de conductancia frente a interacción espín-órbita»* y encuentra los
    artículos que lo contienen, aunque no sea su tema principal ni aparezca en el título. Compara tu frase con cada párrafo, con el
    resumen y con las descripciones de las figuras. El botón **«Verificar con Gemini»** revisa los mejores resultados y te dice cuáles
    cumplen de verdad y dónde (figura, página…).
- **Chatea con un artículo.** Gemini recibe el PDF completo, incluidas las gráficas. Las respuestas se muestran como en las apps de
  IA: ecuaciones bien dibujadas (KaTeX), código resaltado con botón «Copiar», tablas y listas. Cada conversación se guarda **dentro de
  la carpeta del artículo** (`Artículo/chats/`), en un `.json` para la app y en un `.md` que puedes leer con cualquier editor. Puedes
  continuar cualquier conversación más tarde y tener varias por artículo.
- **Guarda fragmentos.** Selecciona un trozo de una respuesta (o la respuesta entera) y pulsa **🔖 Guardar**. Ponle un título
  (*«Definición de acoplamiento espín-órbita»*), un tipo (Definición, Explicación, Fórmula…), etiquetas y una nota. En **Fragmentos
  guardados** los puedes buscar, filtrar por tipo o etiqueta, volver a la conversación de la que salieron y exportarlos a Markdown. Las
  fórmulas se guardan en LaTeX, así no se pierden.
- **Crea listas** como «Tesis» o «Artículo en preparación» y añade artículos de cualquier carpeta. Cada lista aparece en la barra
  lateral.
- **Filtra por estado:** en la biblioteca puedes ver todos los artículos o solo los analizados, los pendientes o los que
  dieron error. Esto funciona también dentro de cada carpeta o lista y al buscar.
- **Pantalla «Procesamiento».** Muestra qué falta por analizar, qué falló y por qué:
  - El progreso en vivo: el artículo actual, el paso en que está (subiendo el PDF, analizando, calculando embeddings) y por
    qué está esperando, si espera. Por ejemplo: *«Límite de peticiones por minuto — reintento 2/5 (quedan 37 s)»*. También
    muestra el tiempo restante aproximado.
  - Los errores agrupados por causa, con una explicación y qué hacer, y un botón para reintentar cada grupo. Las causas
    posibles son: cuota diaria agotada, límite por minuto, sin conexión, tiempo de espera agotado, servidores saturados,
    artículo demasiado largo (tokens), PDF demasiado grande o dañado, respuesta bloqueada por «recitación», respuesta
    cortada, clave no válida y modelo no disponible.
  - Por cada artículo con error: el paso en que falló, el número de intentos y los detalles técnicos (código HTTP, modelo,
    cuota, tokens y mensaje original de Google).
  - Un **diagnóstico de conexión** que comprueba, paso a paso, la clave, la conexión, los modelos y una respuesta de prueba.
  - El registro de actividad, con la duración y los tokens de cada paso.
- Si el problema afecta a todos los artículos (cuota diaria, clave, red caída…), el análisis **se pausa y te dice el
  motivo**, en vez de quedarse intentándolo sin avanzar.
- **Edita los datos** de un artículo y escribe tus propias notas. La ficha de cada artículo muestra también su historial
  de procesamiento y, si falló, la causa.
- **Importa tu `data.json` antiguo.** Si la carpeta tiene el `data.json` del programa anterior, se aprovecha para no gastar cuota de la
  API. Después, en Ajustes, puedes re-analizar esos artículos para obtener también las descripciones de figuras.

## Instalación en tu MacBook Pro (Intel, macOS 11 Big Sur)

La app se construye una sola vez en tu Mac, con un script. Después se abre como cualquier otra app y no hace falta la terminal.

1. **Instala Python 3.13** desde <https://www.python.org/downloads/macos/>. Elige el instalador «macOS 64-bit universal2», que
   funciona en Big Sur. El `python3` que trae macOS 11 es demasiado viejo (3.8).
   Si aparece la ventana de Python al terminar, ejecuta también `Install Certificates.command`.
2. **Descarga este proyecto.** En GitHub, *Code → Download ZIP*, y descomprímelo. También puedes usar `git clone`.
3. **Abre la Terminal**, ve a la carpeta y ejecuta el script. Por ejemplo:

   ```bash
   cd ~/Downloads/Indexing-QR-Bibliography
   ```

   ```bash
   ./build_mac_app.sh
   ```

   La primera vez tarda unos minutos, porque descarga las dependencias y empaqueta la app. Al final te pregunta si quieres copiarla a
   **Aplicaciones**.
4. Abre **Bibliografia** desde Launchpad o desde Aplicaciones. Si macOS avisa de que la app es de un desarrollador no identificado,
   haz clic derecho sobre la app, elige **Abrir** y confirma. Solo hace falta la primera vez.

**Si el paso 3 falla con PyInstaller**, usa el plan B. Crea una app ligera que usa el entorno de la carpeta del proyecto, así que no
borres esa carpeta:

```bash
./build_mac_app.sh --launcher
```

**Para usarla sin construir la app**, desde la terminal:

```bash
.venv-mac/bin/python Bibliografia.py
```

## Primeros pasos

1. **Clave de Gemini.** Créala gratis en <https://aistudio.google.com/apikey> y pégala en **Ajustes**. Se guarda en el Llavero de
   macOS. Ya no hace falta la variable `GEMINI_API_KEY`, que además una app abierta desde el Finder no ve.
2. **Añade tu carpeta de bibliografía** con el **+** de «Carpetas». Puedes añadir varias. La app:
   1. busca los PDFs y los organiza en sus carpetas. Esto es rápido y no usa internet;
   2. los analiza con Gemini en segundo plano. La barra de la izquierda muestra el progreso y puedes seguir usando la app.
3. Al abrir la app, busca automáticamente PDFs nuevos. Puedes desactivarlo en Ajustes.

### Si el análisis no termina

Abre **Procesamiento** en la barra lateral. Ahí ves en qué artículo y en qué paso está, o por qué se pausó. Las causas
más comunes son:

- **Cuota diaria agotada:** espera al día siguiente o cambia el «Modelo para analizar» en Ajustes. Cada modelo tiene su
  propia cuota.
- **Límite por minuto:** la app espera y reintenta sola. Si pasa mucho, baja «Peticiones por minuto» en Ajustes.
- **Tiempo de espera agotado o sin conexión:** es habitual con una conexión lenta y PDFs grandes. Sube «Espera máxima por
  respuesta» en Ajustes.
- **Clave no válida o modelo no disponible:** usa «Diagnóstico de conexión» para confirmarlo.

### Sobre la cuota gratuita de Gemini

El nivel gratuito limita cuántas peticiones puedes hacer por minuto y por día. Con muchos artículos, el primer análisis puede tardar
horas o repartirse en varios días. No pasa nada: si se alcanza el límite, el análisis se pausa y continúa la próxima vez, sin perder
nada. Para gastar menos, la app usa **Flash-Lite** para analizar (una vez por artículo) y **Flash** para el chat. Lo puedes cambiar en
Ajustes. Los modelos terminados en `-latest` siempre apuntan al modelo vigente de Google, así la app no se rompe cuando retiran
modelos antiguos.

Ten en cuenta que, para analizar un artículo o chatear sobre él, el PDF se envía a Google. La API de archivos lo borra a las 48 h, y la
app lo vuelve a subir cuando hace falta.

### iCloud Drive

Si tu bibliografía está en iCloud y algún PDF no está descargado en el Mac, la app pide a macOS que lo descargue y te avisa. En ese
caso vuelve a escanear unos minutos después.

## Dónde se guarda cada cosa

| Qué | Dónde |
|---|---|
| PDFs y conversaciones | En tus carpetas: `Artículo/Artículo.pdf` y `Artículo/chats/` |
| Base de datos (análisis, listas, fragmentos) | `~/Library/Application Support/BibliografiaQR/biblioteca.db` |
| Registro de archivos movidos | `~/Library/Application Support/BibliografiaQR/movimientos.log` |
| Registro de errores de la app | `~/Library/Application Support/BibliografiaQR/registro.log` |

Quitar una carpeta de la app, o borrar la base de datos, **nunca borra tus PDFs ni tus chats**.

## Para desarrollar

```
bibliografia/
  main.py         abre la ventana (pywebview usa el WebKit de macOS)
  api.py          funciones que llama la interfaz y trabajos en segundo plano
  scanner.py      busca PDFs, los organiza en carpetas y extrae el texto (PyMuPDF)
  gemini.py       conexión con Gemini (google-genai): análisis, chat, embeddings, reintentos
  diagnostics.py  clasifica cada error (cuota, red, tokens…) con su explicación
  processing.py   análisis y embeddings de cada artículo
  search.py       búsqueda rápida, de texto (SQLite FTS5) y semántica (numpy)
  chats.py        conversaciones guardadas en la carpeta de cada artículo
  db.py, config.py
  web/            interfaz (HTML/CSS/JS, iconos SVG propios) y librerías incluidas sin internet:
                  marked, KaTeX, highlight.js, DOMPurify
tests/test_backend.py   pruebas con un Gemini simulado
```

Para ejecutar las pruebas:

```bash
.venv-mac/bin/python -m unittest discover -s tests
```

Notas de compatibilidad con Big Sur:

- **PyMuPDF** tiene que quedarse en la versión `1.x`, porque la 2.x ya no tiene versión para Mac Intel.
- **marked** está fijado en la versión 15. Las versiones nuevas usan expresiones regulares que el Safari de Big Sur no entiende.
