# Protocolo BLE del DSP LD8A10P

Reconstruido a partir de la app Android `com.dsp.ld8a10p` v5.4.6 (código descompilado,
clases `com.ble.*`, `com.dsp.comm.*`, `com.dsp.mode.*`, `com.ui.*`).

**Leyenda de confianza**
- ✅ **Confirmado**: leído directamente del código que construye o interpreta las tramas.
- 🔶 **Inferido**: deducido del uso en la interfaz, de nombres o de valores por defecto. Hay que validarlo con el equipo real.

Implementación de referencia: [`src/protocol.js`](../src/protocol.js) · pruebas: [`test/protocol.test.mjs`](../test/protocol.test.mjs)

---

## 1. Capa Bluetooth LE ✅

| Elemento | UUID | Uso |
|---|---|---|
| Servicio | `0000ae30-0000-1000-8000-00805f9b34fb` | Único servicio usado |
| Característica de escritura | `0000ae01-0000-1000-8000-00805f9b34fb` | App → DSP |
| Característica de notificación | `0000ae02-0000-1000-8000-00805f9b34fb` | DSP → App (hay que activar *notify*) |

- **Fragmentación de envío**: la app usa la librería FastBle con su valor por defecto: cada trama se parte en **paquetes de 20 bytes**, y cada paquete se envía cuando termina el anterior.
- **Recepción**: las respuestas pueden llegar en varias notificaciones. Hay que acumular bytes hasta tener una trama completa (ver §2.3).
- No hay emparejamiento ni cifrado en la capa BLE.
- La característica 0xAE30/AE01/AE02 es la típica de los módulos BLE "puerto serie" de chips chinos (p. ej. JieLi).

**Confirmado con el equipo real** (AK810, firmware 1.1.39, prueba del 2026-12-03 con Bluefy en iPhone):
- Nombre BLE anunciado: **`Car Music(BLE)`**. **No anuncia el servicio 0xAE30** en el escaneo: hay que filtrar por nombre o mostrar todos los dispositivos.
- `AE01` solo admite **escritura sin respuesta** (`writeWithoutResponse`).
- El servicio tiene además `AE03` [writeWithoutResponse], `AE04` [notify], `AE05` [indicate] y `AE10` [read, write]. La app no los usa; probablemente sean del módulo BLE (OTA o configuración).
- Cada notificación llega **rellenada con ceros hasta 20 bytes**. Hay que descartar los bytes sobrantes tras una trama completa.

## 2. Formato de trama ✅

Todos los enteros de 16 bits van en **little-endian** (primero el byte bajo).

```
 0    1    2    3    4    5    6    7    8 ......... 8+N-1  8+N  9+N
+----+----+---------+---------+---------+--------------+----------+
| 55 | FF |  ADDR   |   CMD   |   LEN   |   PAYLOAD    |   CHK    |
+----+----+---------+---------+---------+--------------+----------+
            u16 LE    u16 LE    u16 LE     LEN bytes      u16 LE
```

| Campo | Descripción |
|---|---|
| `55 FF` | Cabecera. Las peticiones llevan `55 FF`. **En las respuestas el segundo byte es un contador** que aumenta con cada respuesta (`55 01`, `55 03`, `55 04`…), confirmado con el equipo real. El receptor solo busca el `0x55` para sincronizar y no comprueba el segundo byte |
| `ADDR` | **ProId** del equipo (identificador de modelo, ver §4). `0xFFFF` = difusión |
| `CMD` | Código de función (§3) |
| `LEN` | Longitud del payload. Longitud total de la trama = `LEN + 10` |
| `PAYLOAD` | Datos del comando |
| `CHK` | Checksum: `(-(suma de los bytes del payload)) & 0xFFFF`, es decir, el complemento a dos de 16 bits de la suma. Con payload vacío vale `0x0000` |

### 2.1 Ejemplos reales (generados con `protocol.js`, ProId `0xF101`)

```
DEV_INFO_GET (difusión)        55 ff ff ff 03 00 00 00 00 00
Keep-alive                     55 ff 01 f1 02 00 00 00 00 00
Volumen maestro −10 dB         55 ff 01 f1 01 11 04 00 18 fc 00 00 ec fe
Ganancia Out2 −3.5 dB, mute    55 ff 01 f1 01 03 06 00 00 02 a2 fe 01 00 5d fe
HPF Out0 80 Hz LR 24 dB/oct    55 ff 01 f1 01 09 06 00 00 00 50 00 0b 00 a5 ff
EQ Out1 banda 5 63 Hz +4 dB    55 ff 01 f1 01 07 0c 00 00 01 05 00 3f 00 90 01 b0 01 00 00 79 fe
Retardo Out3 1.25 ms           55 ff 01 f1 01 05 05 00 00 03 7d 00 00 80 ff
Cargar preset 2                55 ff 01 f1 06 01 01 00 02 fe ff
```

### 2.2 Control de flujo ✅

La app envía **un comando cada vez** y espera la respuesta antes de enviar el siguiente:

1. Envía la trama.
2. Espera una trama válida (cualquier comando, con checksum correcto) durante el *timeout*:
   - 2000 ms por defecto (keep-alive, info, preset info, mix multi get…)
   - 3000 ms para los `*_MULTI_GET`, `*_MULTI_SET`, `PRESET_LOAD` y `EQ_BYPASS_SET`
3. Si no llega nada, **reenvía hasta 2 veces más**.
4. Tras 3 fallos marca el equipo como **desconectado**. Excepción: `DEV_INFO_GET`, que solo deja de reintentarse.

✅ Los comandos `SET` reciben como respuesta una trama `ACK` (cmd `0x0001`) con **payload de 1 byte**; `00` significa correcto. La app original no analiza su contenido, solo la usa para avanzar en la cola. Respuesta real a `MASTERVOL_SET`:
`55 5a 07 f1 01 00 01 00 | 00 | 00 00` (len 1, código 0, checksum 0).
Tras el ACK, un `MASTERVOL_GET` devuelve el valor escrito.

### 2.3 Reensamblado de la recepción ✅

- Se acumulan bytes en un búfer de 2048 bytes.
- Si el búfer está vacío, se descarta todo lo anterior al primer `0x55`.
- Con 8 bytes o más se lee `LEN`. Cuando hay `LEN + 10` bytes, se valida el checksum y se despacha la trama según `CMD`.
- Si la cabecera no empieza por `0x55` o el checksum falla, se vacía el búfer.

## 3. Comandos

**Convención**: el byte alto del código indica la operación. Si es **par** es *GET*; si es **impar** (+0x100) es el *SET* correspondiente. El byte bajo `01` actúa sobre un elemento y `02` sobre todos a la vez (*multi*).

Las respuestas a un *GET* usan **el mismo código** de comando y su payload tiene el formato que se indica en la columna "Respuesta".

**Abreviaturas**
- `G`: grupo. La app siempre envía `0`, que significa salidas.
- `ch`: número de salida, de 0 a N−1.
- `n`: número de elementos.
- `s16` / `u16`: entero de 16 bits con o sin signo, en LE.

### 3.1 Sistema

| Cmd | Nombre | Payload petición | Respuesta |
|---|---|---|---|
| `0x0001` | ACK | — | ✅ `code u8` (0 = correcto) |
| `0x0002` | LINK_STATUS_GET (keep-alive) | vacío | (la app ignora el contenido) |
| `0x0003` | DEV_INFO_GET | vacío, **ADDR = 0xFFFF** | `ProId u16, Seq u8, Ver1 u8, Ver2 u8, Ver3 u8, Año u8, Mes u8, Día u8` → firmware `Ver1.Ver2.Ver3`, fecha `20AA-MM-DD`. La app lo llama "Addr", pero en el equipo real **`Seq` coincide con el contador de la cabecera** (0x01 en una prueba, 0x0A en otra) |
| `0x0004` | DEV_INFO_SET | no usado por la app | — |
| `0x0005` | PASSWORD_GET | vacío | 8 bytes ASCII (contraseña; vacía = sin contraseña) |
| `0x0006` | PASSWORD_SET | 8 bytes | ACK |
| `0x0007` | DEV_RESET (fábrica) | vacío | ACK |

### 3.2 Presets (memorias del equipo)

| Cmd | Nombre | Petición | Respuesta |
|---|---|---|---|
| `0x0101` | PRESET_INFO_GET | vacío | `StartUp u8, Current u8, Valid u16` (máscara de bits: presets ocupados, 16 máx.) |
| `0x0102` | PRESET_INFO_SET | `idx u8` 🔶 (preset de arranque) | ACK |
| `0x0103` | PRESET_NAME_GET | `idx u8` | `idx u8, nombre[20]` |
| `0x0104` | PRESET_NAME_MULTI_GET | vacío | `n u8`, y luego `n ×` (`idx u8, nombre[20]`) |
| `0x0105` | PRESET_SAVE | `idx u8, nombre[20]` (UTF-8, rellenado con espacios) | ACK |
| `0x0106` | PRESET_LOAD | `idx u8` | ACK (después la app vuelve a leer todo) |
| `0x0107` | PRESET_DEL | `idx u8` | ACK |
| `0x0108` | PRESET_COPY ("WR") | `a u8, b u8` 🔶 (origen y destino, orden sin confirmar) | ACK |

### 3.3 Por canal de salida

| Cmd GET / SET | Función | Petición GET | Datos (en SET y en la respuesta del GET) |
|---|---|---|---|
| `0x0201` / `0x0301` | Ganancia de canal | `G, ch` | `G, ch, gain s16, mute u8, phase u8` |
| `0x0202` / `0x0302` | Ganancia (todos) | `G, n` | `G, n`, y luego `n ×` (`gain s16, mute u8, phase u8`) |
| `0x0401` / `0x0501` | Retardo | `G, ch` | `G, ch, time u16, bypass u8` |
| `0x0402` / `0x0502` | Retardo (todos) | `G, n` | `G, n`, y luego `n ×` (`time u16, bypass u8`) |
| `0x0403` / `0x0503` | Posición de escucha | `G, 0` | `G, 0, X s16, Y s16, mode u8` |
| — / `0x0504` | Bypass de retardo (todos) | — | `G, n`, y luego `n × bypass u8` |
| `0x0601` / `0x0701` | Banda de EQ | `G, ch, banda, 0` | `G, ch, banda, 0, fc u16, gain s16, q u16, type u8, bypass u8` |
| `0x0602` / `0x0702` | EQ (todas las bandas) | `G, ch, n, 0` | `G, ch, n, 0`, y luego `n ×` (`fc u16, gain s16, q u16, type u8, bypass u8`). El SET (`0x0702`) usa el mismo payload que esta respuesta (`ChEqMultiSet`) y contesta ACK. |
| — / `0x0703` | Bypass EQ (todas las bandas) | — | `G, ch, n`, y luego `n × bypass u8` |
| — / `0x0704` | Reset de EQ del canal | — | `G, ch` |
| `0x0801` / `0x0901` | Filtro paso alto (HPF) | `G, ch` | `G, ch, fc u16, type u8, bypass u8` |
| `0x0802` / `0x0902` | HPF (todos) | `G, n` | `G, n`, y luego `n ×` (`fc u16, type u8, bypass u8`) |
| `0x0A01` / `0x0B01` | Filtro paso bajo (LPF) | `G, ch` | `G, ch, fc u16, type u8, bypass u8` |
| `0x0A02` / `0x0B02` | LPF (todos) | `G, n` | `G, n`, y luego `n ×` (`fc u16, type u8, bypass u8`) |
| `0x0C01` / `0x0D01` | Modo de salida | `ch` | `ch, site u8, side u8, spk u8` |
| `0x0C02` / `0x0D02` | Modo de salida (todos) | `n` | `n`, y luego `n ×` (`site, side, spk`) |
| `0x1801` / `0x1901` | Mezclador de una salida | `ch` | `ch, n`, y luego `n × gain u8` (una por entrada) |
| `0x1802` / `0x1902` | Mezclador (todas) | vacío | `nOut`, y luego por cada salida: `nIn u8, nIn × gain u8` |

> ⚠️ Bug de la app original: al decodificar la respuesta de `HPF_GET` (0x0801) individual
> lee `fc` desde el byte del número de canal (desplazado un byte). La app nunca lo usa porque
> siempre pide `HPF_MULTI_GET`. `protocol.js` usa la estructura coherente con `LPF_GET`.

### 3.4 Globales

| Cmd GET / SET | Función | Petición GET | Datos |
|---|---|---|---|
| `0x0E01` / `0x0F01` | Booster (EQ rápido) de una banda | `idx` | `idx u8, value s16` |
| `0x0E02` / `0x0F02` | Booster (todas) | vacío | `n`, y luego `n × value s16` |
| `0x1001` / `0x1101` | Volumen maestro | vacío | `gain s16, mute u8, phase u8` |
| `0x1201` / `0x1301` | Retardo de encendido/apagado del remote 🔶 | vacío | `TimeOn u16, TimeOff u16` |
| `0x1401` / `0x1501` | Puerta de ruido (noise gate) | vacío | `Thd s16, bypass u8` |
| `0x1601` / `0x1701` | Fuentes de entrada | vacío | `principal u8, mezcla u8` |
| `0x1B01` / `0x1C01` | Atenuación de la fuente principal | vacío | `value u8` |

## 4. Unidades y valores

| Parámetro | Codificación | Rango en la app | Notas |
|---|---|---|---|
| Ganancia de canal | `s16` = dB × 100 | −60 … +6 dB | ✅ |
| Volumen maestro | `s16` = dB × 100 | −60 … +6 dB | ✅ |
| Ganancia de EQ | `s16` = dB × 100 | −15 … +15 dB, paso 0.1 | ✅ |
| Q de EQ | `u16` = Q × 100 | por defecto 4.32 | ✅ |
| Frecuencia (EQ, HPF, LPF) | `u16` en Hz | 20 … 20000 | ✅ |
| Retardo | `u16` = ms × 100 | — | ✅ La app convierte a cm/pulgadas solo para mostrarlo |
| Booster | `s16` en dB (×1) | −6 … +6 dB | ✅ Enteros; 4 bandas: 0 agudos, 1 medios, 2 graves, 3 subwoofer (comprobado a oído en el equipo real) |
| Mute | `u8` | 0 = sonando, 1 = silenciado | ✅ |
| Phase | `u8` | 0 = 0°, 1 = 180° | ✅ |
| Bypass | `u8` | 0 = filtro activo, 1 = desactivado ("OFF") | ✅ |
| Mezcla | `u8` | 0 … 100 (%) 🔶 | Por defecto 50 o 100 |
| Noise gate `Thd` | `s16` | por defecto −120 🔶 (dB) | |

### 4.1 Tipo de filtro HPF/LPF (`type`) ✅

El valor es el **índice** en esta lista. Viene del campo `typelist` del XML, del que la app solo usa la primera parte.

| type | Filtro | type | Filtro |
|---|---|---|---|
| 0 | Butterworth 6 dB/oct | 7 | Bessel 24 dB/oct |
| 1 | Butterworth 12 dB/oct | 8 | Bessel 36 dB/oct |
| 2 | Butterworth 18 dB/oct | 9 | Bessel 48 dB/oct |
| 3 | Butterworth 24 dB/oct | 10 | Linkwitz-Riley 12 dB/oct |
| 4 | Butterworth 36 dB/oct | 11 | Linkwitz-Riley 24 dB/oct |
| 5 | Butterworth 48 dB/oct | 12 | Linkwitz-Riley 36 dB/oct |
| 6 | Bessel 12 dB/oct | 13 | Linkwitz-Riley 48 dB/oct |

Para poner un filtro en "OFF" se envía `bypass = 1`.

### 4.2 Tipo de banda de EQ (`type`) 🔶

La app siempre usa el valor por defecto `0`, que presumiblemente es un filtro *peaking*. No se ha encontrado una lista de otros tipos.

### 4.3 Fuentes de entrada (`INSRC`) ✅

`0 OFF · 1 HiLevel · 2 AUX · 3 Bluetooth · 4 Player · 5 TypeC · 6 S/PDIF · 7 LowLevel · 8 COAX`

Cada modelo solo admite algunas fuentes (campo `insrc` de `devs_app.xml`).

### 4.4 Modo de salida (`site`, `side`, `spk`) 🔶

Deducido de los valores por defecto de `devs_app.xml`:

- `site` (ubicación): 0 delantero · 1 trasero · 2 central · 3 subwoofer
- `side` (lado): 0 sin asignar · 1 izquierdo · 2 derecho · 3 centro/mono
- `spk` (tipo de altavoz, de `spkset_app.xml`), con los filtros que la app propone por defecto:

| spk | Tipo | HPF por defecto | LPF por defecto |
|---|---|---|---|
| 1 | Graves (低频) | OFF (20 Hz) | 500 Hz |
| 2 | Medios (中频) | 600 Hz | 1500 Hz |
| 3 | Medio-graves (中低) | OFF | 1600 Hz |
| 4 | Agudos (高频) | 2200 Hz | OFF (20 kHz) |
| 6 | Medio-agudos (中高) | 600 Hz | OFF |
| 7 | Rango completo (全频) | OFF | OFF |
| 8 | Subwoofer (超低) | 25 Hz | 100 Hz |

## 5. Modelos (ProId)

El campo `ADDR` de todas las tramas es el **ProId** que devuelve `DEV_INFO_GET`. La app tiene una tabla de modelos (`assets/devs_app.xml`) con el número de entradas y salidas, las bandas de EQ y los valores por defecto:

| ProId | Modelo | Salidas | Entradas | Bandas EQ |
|---|---|---|---|---|
| 0xF101 | AK0608 | 8 | 12 | 31 |
| 0xF102 | AK1216 | 16 | 22 | 31 |
| 0xF103 | AK68C | 8 | 18 | 31 |
| 0xF104 | AKF8 | 8 | 12 | 31 |
| 0xF105 | AK610 | 10 | 14 | 31 |
| 0xF106 | AK608BS | 8 | 14 | 31 |
| 0xF107 | AK810 | 10 | 14 | 31 |
| 0xF108 | AK610P | 10 | 16 | 31 |
| 0xF109 | AK810BS | 10 | 18 | 31 |
| 0xF10A | AK600 | 6 | 12 | 31 |
| 0xF10B | AK808 | 8 | 12 | 31 |
| 0xF110 | AX-812 | 12 | 14 | 31 |
| 0xF111 | DB100.4 | 10 | 16 | 31 |
| 0xF114 | DAP810 | 10 | 12 | 31 |
| 0xF115 | DB100.6 | 8 | 20 | 31 |
| 0xF117 | TAG812-60.8 | 12 | 10 | 31 |
| 0xF118 | OT480S | 8 | 14 | 31 |
| 0xF119 | DSP-810S | 10 | 14 | 31 |
| 0xF11A | TAG812-80.6 | 10 | 10 | 31 |
| 0xF120 | G-142 | 10 | 16 | 31 |
| 0xF121 | KCK-8 | 10 | 18 | 31 |
| 0xF123 | ONE-100.8 | 10 | 14 | 31 |

- Frecuencias de las 31 bandas de EQ (ISO 1/3 de octava): 20, 25, 31, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1k, 1.25k, 1.6k, 2k, 2.5k, 3.15k, 4k, 5k, 6.3k, 8k, 10k, 12.5k, 16k, 20k Hz.
- **No hay ningún modelo llamado "LD8A10P"** en la tabla. Tu DSP debe de responder con uno de estos ProId: es lo primero que hay que comprobar (§7).
- La app arranca con ProId `0xF101` por defecto.

## 6. Secuencia de conexión ✅

```
1. Conectar GATT, activar notify en 0xAE02
2. DEV_INFO_GET  (ADDR=0xFFFF)          → ProId, firmware
   (la app lo repite cada 2 s hasta obtener respuesta)
3. Cargar la configuración del modelo según ProId (nº de salidas, bandas EQ…)
4. Leer todo el estado, en este orden y de uno en uno:
     PRESET_INFO_GET
     PRESET_NAME_MULTI_GET
     PASSWORD_GET
     BOOSTER_MULTI_GET
     DELAY_MULTI_GET   (G=0, n=salidas)
     DELAY_MODE_GET    (G=0)
     SRC_ATTEN_GET
     EQ_MULTI_GET      (G=0, ch, n=bandas)   ← una vez por cada salida
     GAIN_MULTI_GET    (G=0, n=salidas)
     HPF_MULTI_GET     (G=0, n=salidas)
     LPF_MULTI_GET     (G=0, n=salidas)
     INSRC_GET
     MASTERVOL_GET
     MIX_MULTI_GET
     NOISEGATE_GET
     OUTMODE_MULTI_GET (n=salidas)
     REMOUT_GET
5. Keep-alive: LINK_STATUS_GET cada 6 s si no hay otros comandos pendientes
```

- **Contraseña**: si `PASSWORD_GET` devuelve algo no vacío, la app pide esa contraseña antes de abrir los ajustes avanzados. La comprobación **se hace solo en la app**: el DSP no la valida.
- **Después de `PRESET_LOAD`**, la app vuelve a leer los datos de canal: retardos, EQ, ganancias, HPF y LPF.
- La app agrupa los cambios rápidos (deslizadores) con un temporizador de unos 500 ms antes de enviar el *SET*.

## 7. Pendiente de validar con el equipo real

Ya confirmado:
- ✅ ProId **0xF107 = AK810** (10 salidas, 14 entradas, 31 bandas). Respuesta real a `DEV_INFO_GET`:
  `55 01 07 f1 03 00 09 00 | 07 f1 01 01 01 27 18 08 14 | aa fe` → ProId 0xF107, addr 1, firmware 1.1.39, fecha 2024-08-20.
- ✅ Escritura en AE01: solo sin respuesta.
- ✅ Keep-alive (`0x0002`): el DSP responde con payload de 1 byte `01`, p. ej. `55 03 07 f1 02 00 01 00 01 ff ff`.

- ✅ **Lectura completa** (26 comandos GET, 0 fallos, unos 3,5 s): todos los formatos de respuesta coinciden con §3.
  - `PRESET_NAME_MULTI_GET`: 8 presets × 21 bytes (len 169). Los nombres van rellenados con `00` o con espacios.
  - Al guardar la memoria 8 con el nombre "OFAR", la memoria 1 (índice 0) también pasó a llamarse "OFAR" (antes "6"). Parece que el índice 0 refleja el nombre del último guardado; no se ha comprobado si también se copian sus ajustes.
  - `EQ_MULTI_GET`: len 252 = 4 + 31 × 8.
  - `MIX_MULTI_GET`: len 151 = 1 + 10 × (1 + 14). Valores 0 o 100 (`0x64`) → confirma que son porcentajes.
  - `OUTMODE_MULTI_GET`: los valores reales confirman `site`/`side`/`spk` (§4.4): agudos L/R, medio-graves L/R, traseros completos L/R, 2 sin usar y subwoofer L/R.
  - ⚠️ `DELAY_MULTI_GET` devuelve **len 42** para 10 canales, cuando corresponderían 2 + 10 × 3 = 32. Los 30 primeros bytes tienen el formato esperado (3 bytes por canal) y **sobran 10 bytes**, aparentemente basura (`00 08 02 00 00 44 00 20 02 00`). La app original también los ignora. Leerlos como 4 bytes por canal daría valores absurdos. Además **cambian entre lecturas** sin que cambie nada (`00 08 02…` y luego `01 08 02…`), lo que confirma que son restos del búfer del DSP.
  - `REMOUT_GET`: `on = 5000`, `off = 20` (🔶 probablemente en ms).
  - `NOISEGATE_GET`: `thd = −90`, activa.

- ✅ **Escritura**: `MASTERVOL_SET` con el mismo valor → ACK `00` y la relectura coincide. Si se pierde una respuesta, el reintento funciona (visto en `MIX_MULTI_GET`).

- ✅ Los cambios enviados con `SET` **se conservan al apagar y encender el DSP** (comprobado por el usuario).
- Rangos de la app original (controles deslizantes): volumen maestro y ganancia por canal **−60 a +6 dB** (pasos de 1 dB); booster −6 a +6 dB; EQ: ganancia **±15 dB** (pasos de 0,1), Q 0,3 a 15, frecuencia 20 Hz a 20 kHz.

Pendiente:
1. `EQ_MULTI_SET` (0x0702) no se ha probado aún con el equipo real. La web lo verifica la primera vez releyendo la salida y, si no coincide, pasa a enviar banda por banda (`EQ_SET`).
2. Si hay un **MTU** mayor de 20 bytes disponible (enviaría más rápido).
3. Significado exacto de `site`/`side`, `mix gain`, `noise gate Thd`, `REMOUT` y `PRESET_COPY`.
4. Tipos de banda de EQ distintos de 0.

Cómo validarlo:
- Con la propia web (modo "consola" que muestre las tramas en hexadecimal), o
- Capturando el tráfico de la app Android: en el teléfono, Opciones de desarrollador → "Habilitar registro de Bluetooth HCI", usar la app, extraer el `btsnoop_hci.log` y abrirlo con Wireshark.
