// Versión de escritorio para Windows (Electron): abre la misma web empaquetada y resuelve la
// elección del dispositivo Bluetooth (Electron no trae el selector de Chrome).
const { app, BrowserWindow, dialog, shell } = require('electron');
const path = require('path');

let pick = null;
function finishPick(id) {
  if (!pick) return;
  clearTimeout(pick.timer);
  const cb = pick.cb;
  pick = null;
  cb(id || '');
}

function createWindow() {
  const win = new BrowserWindow({
    width: 520, height: 940, minWidth: 360, backgroundColor: '#000000', autoHideMenuBar: true,
    title: 'DSP Car Music', icon: path.join(__dirname, 'icon.png'),
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  const ses = win.webContents.session;
  // Micrófono (auto-EQ), Bluetooth y portapapeles: se permiten sin preguntar.
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));
  ses.setPermissionCheckHandler(() => true);
  ses.setDevicePermissionHandler((d) => d.deviceType === 'bluetooth');
  ses.setBluetoothPairingHandler?.((_d, cb) => cb({ confirmed: true }));

  win.webContents.on('select-bluetooth-device', (event, list, cb) => {
    event.preventDefault();
    const dsp = list.find((d) => /car music/i.test(d.deviceName || ''));
    if (!pick) {
      pick = { cb, list, timer: null, asked: false };
      // Si en 6 s no aparece el DSP, se muestra la lista de lo encontrado.
      pick.timer = setTimeout(async () => {
        if (!pick) return;
        pick.asked = true;
        const found = pick.list.filter((d) => d.deviceName);
        if (!found.length) { dialog.showMessageBox(win, { type: 'info', message: 'No se encontró ningún dispositivo Bluetooth. Enciende el DSP y vuelve a intentarlo.' }); finishPick(''); return; }
        const r = await dialog.showMessageBox(win, {
          type: 'question', message: 'Elige el dispositivo', buttons: [...found.slice(0, 8).map((d) => d.deviceName), 'Cancelar'], cancelId: Math.min(found.length, 8),
        });
        finishPick(found[r.response]?.deviceId);
      }, 6000);
    }
    pick.cb = cb; pick.list = list;
    if (dsp && !pick.asked) finishPick(dsp.deviceId);
  });
  // Enlaces externos (ayuda, GitHub) en el navegador del sistema.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.loadFile(path.join(__dirname, 'app', 'index.html'));
}

app.commandLine.appendSwitch('enable-experimental-web-platform-features'); // getDevices() para reconectar
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
