#!/usr/bin/env bash
# Prepara el proyecto Android (Capacitor) con la web ya empaquetada en ../dist.
set -euo pipefail
cd "$(dirname "$0")"
rm -rf www && mkdir -p www
cp node_modules/@capacitor/core/dist/capacitor.js www/capacitor.js
# capacitor.js debe cargarse antes que la app (el puente Bluetooth lo usa al arrancar)
sed 's#<head>#<head><script src="capacitor.js"></script>#' ../dist/dsp-diagnostico.html > www/index.html
grep -q 'src="capacitor.js"' www/index.html
cp ../pink-noise.wav www/
[ -d android ] || npx cap add android
M=android/app/src/main/AndroidManifest.xml
grep -q RECORD_AUDIO "$M" || sed -i 's#<application#<uses-permission android:name="android.permission.RECORD_AUDIO" />\n    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />\n\n    <application#' "$M"
# Icono propio (se quita el adaptativo para usar el PNG en todas las densidades)
rm -rf android/app/src/main/res/mipmap-anydpi-v26
for d in android/app/src/main/res/mipmap-*; do
  for f in ic_launcher.png ic_launcher_round.png ic_launcher_foreground.png; do [ -f "$d/$f" ] && cp ../desktop/icon.png "$d/$f"; done
done
# Plugin propio "Entrar con Google" (Credential Manager) y su registro en MainActivity.
J=android/app/src/main/java/io/github/windradefarren/dspweb
cp native/GoogleSignInPlugin.java native/MainActivity.java "$J/"
G=android/app/build.gradle
grep -q 'androidx.credentials:credentials:' "$G" || sed -i '0,/^dependencies {/s##dependencies {\n    implementation "androidx.credentials:credentials:1.5.0"\n    implementation "androidx.credentials:credentials-play-services-auth:1.5.0"\n    implementation "com.google.android.libraries.identity.googleid:googleid:1.1.1"#' "$G"
grep -q 'googleid:googleid' "$G"
# Número de versión (Google Play exige que suba en cada envío): VERSION_CODE lo pone Actions.
if [ -n "${VERSION_CODE:-}" ]; then
  sed -i -E "s/versionCode [0-9]+/versionCode ${VERSION_CODE}/; s/versionName \"[^\"]*\"/versionName \"1.0.${VERSION_CODE}\"/" android/app/build.gradle
  grep -E "versionCode|versionName" android/app/build.gradle
fi
npx cap sync android
