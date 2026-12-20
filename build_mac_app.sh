#!/bin/bash
# Crea "Bibliografia.app" para macOS (probado para Mac Intel con macOS 11 Big Sur).
#
#   ./build_mac_app.sh             app autónoma con PyInstaller (recomendado)
#   ./build_mac_app.sh --launcher  app ligera que usa el entorno de esta carpeta
#                                  (plan B si PyInstaller diera problemas)
#
# Requisito: Python 3.11, 3.12 o 3.13 instalado desde https://www.python.org
set -e
cd "$(dirname "$0")"
HERE="$(pwd)"
APP_NAME="Bibliografia"
VENV="$HERE/.venv-mac"
MODE="${1:-}"

say() { printf "\n\033[1;34m==> %s\033[0m\n" "$1"; }

# 1) Buscar un Python adecuado (>= 3.11). El python3 que trae macOS 11 es 3.8: no sirve.
PY=""
for cand in python3.13 python3.12 python3.11 python3.14 \
            /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 \
            /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 \
            /Library/Frameworks/Python.framework/Versions/3.11/bin/python3 \
            python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then
      PY="$(command -v "$cand")"; break
    fi
  fi
done
if [ -z "$PY" ]; then
  echo "No se encontró Python 3.11 o superior."
  echo "Instala Python 3.13 desde https://www.python.org/downloads/macos/ (instalador 'macOS 64-bit universal2')"
  echo "y vuelve a ejecutar este script."
  exit 1
fi
say "Usando $("$PY" --version) en $PY"

# 2) Entorno virtual con las dependencias
if [ ! -x "$VENV/bin/python" ]; then
  say "Creando entorno virtual en .venv-mac"
  "$PY" -m venv "$VENV"
fi
say "Instalando dependencias (la primera vez tarda unos minutos)"
"$VENV/bin/python" -m pip install --upgrade pip wheel setuptools >/dev/null
"$VENV/bin/python" -m pip install -r requirements.txt

say "Comprobando que todo se importa bien"
"$VENV/bin/python" -c "import webview, pymupdf, numpy; from google import genai; import bibliografia.api; print('OK')"

rm -rf "dist/$APP_NAME.app"
mkdir -p dist

if [ "$MODE" = "--launcher" ]; then
  say "Creando app ligera (usa el entorno de esta carpeta: no la borres)"
  APP="dist/$APP_NAME.app"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  cat > "$APP/Contents/MacOS/$APP_NAME" <<LAUNCH
#!/bin/bash
exec "$VENV/bin/python" "$HERE/Bibliografia.py"
LAUNCH
  chmod +x "$APP/Contents/MacOS/$APP_NAME"
else
  say "Empaquetando con PyInstaller"
  "$VENV/bin/python" -m pip install "pyinstaller>=6.5" >/dev/null
  "$VENV/bin/python" -m PyInstaller --noconfirm --clean --windowed \
    --name "$APP_NAME" \
    --osx-bundle-identifier "org.bibliografia.qr" \
    --add-data "bibliografia/web:bibliografia/web" \
    --collect-data webview \
    --hidden-import webview.platforms.cocoa \
    --collect-all pymupdf \
    --collect-data certifi \
    Bibliografia.py
  rm -f "$APP_NAME.spec"
fi

# Info.plist con el nombre visible, modo oscuro y versión mínima de macOS
PLIST="dist/$APP_NAME.app/Contents/Info.plist"
if [ "$MODE" = "--launcher" ] || [ ! -f "$PLIST" ]; then
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>Bibliografía</string>
  <key>CFBundleExecutable</key><string>$APP_NAME</string>
  <key>CFBundleIdentifier</key><string>org.bibliografia.qr</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>2.1.0</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSRequiresAquaSystemAppearance</key><false/>
</dict></plist>
PL
else
  /usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string Bibliografía" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :NSRequiresAquaSystemAppearance bool false" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString 2.1.0" "$PLIST" 2>/dev/null || true
  codesign --force --deep --sign - "dist/$APP_NAME.app" >/dev/null 2>&1 || true
fi

say "Listo: dist/$APP_NAME.app"
read -r -p "¿Copiarla a la carpeta Aplicaciones? [s/N] " ans
if [ "$ans" = "s" ] || [ "$ans" = "S" ]; then
  DEST="/Applications"
  [ -w "$DEST" ] || DEST="$HOME/Applications"
  mkdir -p "$DEST"
  rm -rf "$DEST/$APP_NAME.app"
  cp -R "dist/$APP_NAME.app" "$DEST/"
  echo "Copiada a $DEST/$APP_NAME.app. Ábrela desde Launchpad o el Finder."
  open -R "$DEST/$APP_NAME.app" || true
else
  open -R "dist/$APP_NAME.app" || true
fi
