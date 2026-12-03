---
title: Webhook de etiquetas
description: "Envía una etiqueta a un servicio de impresión propio en lugar de imprimir en el navegador: cómo configurarlo, qué envía Kept, cómo se firma y cómo imprimir por la API."
---

Un **webhook de etiquetas** hace que **Imprimir** en una etiqueta envíe esa etiqueta a una dirección que tú gestionas, como un puente de impresión, un pequeño servicio delante de una impresora o una automatización en n8n. Kept no habla con la impresora ni dibuja la etiqueta: envía los datos de la etiqueta, y tu receptor decide el diseño y la impresora.

Una ubicación tiene como máximo uno. Una vez que lo tiene, **Imprimir** en una etiqueta ya no abre el diálogo de impresión del navegador: pregunta el número de copias y envía la etiqueta al webhook. **Imprimir en el navegador en su lugar**, en el mismo diálogo, sigue ofreciendo el modo anterior. Sin webhook de etiquetas, nada cambia. Los lugares que imprimen varias etiquetas a la vez lo usan también (apartado «Imprimir varias etiquetas»).

Opcional: solo si quieres que las etiquetas las imprima algo distinto del navegador.

## Configurarlo

Un propietario o administrador de la ubicación: **Configuración de ubicación → Webhook de etiquetas** y luego **Configurar un webhook**.

| Campo | Qué es |
|---|---|
| **Dirección del webhook** | Obligatoria. Adónde envía Kept la etiqueta, como `https://labels.example.com/print`. `http` o `https`, hasta 500 caracteres, sin `#fragmento`. |
| **Nombre del encabezado** | Opcional. El encabezado en el que viaja el secreto, como `Authorization`. Letras, dígitos y guiones, empezando por una letra. No puede ser un nombre que usen HTTP o Kept, como `Host`, `Cookie`, `Content-*`, `Proxy-*` o `Kept-*`. |
| **Secreto** | Opcional. Se envía en el encabezado de arriba y sirve para firmar cada solicitud. Caracteres imprimibles, como máximo 512; espacios solo en medio, ninguno al principio ni al final. Para una cabecera `Authorization`, escribe el valor completo, por ejemplo `Bearer abc123`. |
| **Parámetros** | Opcionales. Hasta 20 pares de nombre y valor, que se envían en cada solicitud como `params`: el nombre de una impresora, un tamaño de etiqueta, lo que tu receptor necesite. Los nombres son letras, dígitos y `_ . -`; un valor tiene hasta 200 caracteres. |

**Probar webhook** envía una etiqueta de muestra a la dirección guardada y muestra el estado con el que respondió el receptor. La muestra es una solicitud `label.print` real con datos inventados (un «Cordless drill» en «Home»). Está marcada como prueba, con `test: true` en el cuerpo y la cabecera `Kept-Test: true`: un receptor que respeta la marca simula y no imprime nada; uno que no, **puede imprimir una etiqueta de verdad**. Hasta seis pruebas por minuto.

## La firma y la autenticación son opcionales

Solo la dirección es obligatoria. Lo que envía Kept depende de lo que hayas rellenado:

| Nombre del encabezado | Secreto | Kept envía |
|---|---|---|
| indicado | indicado | El secreto en ese encabezado y `Kept-Signature` |
| vacío | indicado | Solo `Kept-Signature` |
| indicado | vacío | Nada más: un encabezado sin secreto nunca se envía |
| vacío | vacío | Nada más |

Sin secreto, la solicitud sale **sin firma y sin ninguna autenticación**, y la página de ajustes lo avisa. Cualquiera que conozca la dirección podría enviarle datos, así que usa un secreto, salvo que el receptor esté en una red a la que solo tú llegas.

`Kept-Signature` se comprueba como el de [cualquier webhook](/es/users/webhooks/#verificación-de-la-firma): `t=<segundos Unix>,v1=<HMAC-SHA256 de "<t>.<body>">`. Cada solicitud lleva además `Content-Type: application/json`, `Kept-Event: label.print` y un id `Kept-Delivery` que es el mismo para una solicitud enviada con el mismo `Idempotency-Key` y nuevo en cualquier otro envío, de modo que un receptor que ya aceptó una entrega puede descartar su repetición.

El secreto se guarda sellado, no se vuelve a mostrar y nunca se escribe en un registro ni en el historial de actividad. Deja el campo vacío para conservar el secreto guardado, o usa **Eliminar el secreto** para borrarlo.

**Cambiar la dirección o el nombre del encabezado elimina el secreto guardado**, salvo que escribas uno nuevo con el cambio. Un secreto nunca se envía a un receptor distinto de aquel para el que lo diste.

## Qué envía Kept

Un POST por impresión, en JSON. Un objeto y un contenedor tienen la misma forma, el contenedor con `details.contents`; un lugar tiene sus propios `details`.

| Campo | Significado |
|---|---|
| `event` | Siempre `label.print` |
| `kind` | `thing`, `container` o `place` |
| `id` | El id del objeto o del lugar |
| `short_code` | Su [ID corto](/es/users/short-ids/), como `K7D2QX` |
| `label_url` | Lo que abre el código QR de la etiqueta: `<tu dirección de Kept>/l/<short_code>` |
| `url` | La página del objeto o del lugar en Kept |
| `own_codes` | Tus propios códigos en él, en orden alfabético; vacío si no hay |
| `name` | Su nombre |
| `path` | Dónde está: primero el nombre de la ubicación, luego los lugares y contenedores por encima |
| `location` | `id` y `name` de la ubicación |
| `copies` | Cuántas imprimir, de 1 a 99 |
| `job` | El trabajo de impresión al que pertenece esta etiqueta: `id`, `index` (desde 1) y `total`. Una impresión suelta es 1 de 1. Véase «Imprimir varias etiquetas» |
| `test` | `true` si la persona eligió **Enviar como prueba** (y en **Probar webhook**), `false` en una impresión real. Una prueba lleva además la cabecera `Kept-Test: true` |
| `params` | Los parámetros que definiste, tal cual; `{}` si no hay |
| `sent_at` | Cuándo lo envió Kept, ISO 8601 en UTC |
| `quantity` | Solo objetos y contenedores |
| `details` | Véase abajo |

`details` de un **objeto** o **contenedor**: `type`, `brand`, `model`, `serial` y `condition` (texto o `null`), `lifecycle` (como `in_use`), `container` (`true` en un contenedor), `tags` (nombres) y `purchase`, que es `null` o contiene solo `purchased_on` (una fecha o `null`). Un **contenedor** tiene además `contents`, el número de objetos directamente dentro. `details` de un **lugar**: `place_kind`, `children` (sus sublugares directos) y `things` (objetos que están directamente en él). `compartment_of` es `null`, o, para un compartimento de un mueble (un cubo de una estantería), contiene `short_code` y `name` de ese mueble, de modo que un receptor distinga el mueble, sus compartimentos y cualquier otro lugar.

**Lo que nunca se envía:** notas, precios, recibos y archivos, fotos, ni nada de un objeto que no figure aquí. Kept elige campos de una lista fija; no reenvía el registro.

Un objeto:

```json
{
  "event": "label.print",
  "kind": "thing",
  "id": "0190f3a2-5b7c-7d10-9e21-3c4d5e6f7a8b",
  "short_code": "K7D2QX",
  "label_url": "https://kept.example.invalid/l/K7D2QX",
  "url": "https://kept.example.invalid/t/K7D2QX",
  "own_codes": ["G-03"],
  "name": "Cordless drill",
  "path": ["Home", "Garage", "Shelf 2"],
  "location": { "id": "0190f3a2-0000-7000-8000-000000000001", "name": "Home" },
  "quantity": 1,
  "copies": 1,
  "job": { "id": "0190f3a2-5b7c-7d10-9e21-3c4d5e6f7a8c", "index": 1, "total": 1 },
  "test": false,
  "details": {
    "type": "Power tool",
    "brand": "ExampleBrand",
    "model": "X200",
    "serial": "SN-0000-EXAMPLE",
    "lifecycle": "in_use",
    "condition": "good",
    "container": false,
    "tags": ["tools"],
    "purchase": { "purchased_on": "2026-01-15" }
  },
  "params": { "printer": "garage" },
  "sent_at": "2026-12-02T09:30:00.000Z"
}
```

Un contenedor (una caja, un cajonero) lleva `"kind": "container"`, `"container": true` y un campo más en `details`:

```json
{
  "event": "label.print",
  "kind": "container",
  "id": "0190f3a2-6c1d-7e22-8a33-4d5e6f7a8b9c",
  "short_code": "M4PH8N",
  "label_url": "https://kept.example.invalid/l/M4PH8N",
  "url": "https://kept.example.invalid/t/M4PH8N",
  "own_codes": [],
  "name": "Winter clothes",
  "path": ["Home", "Attic"],
  "location": { "id": "0190f3a2-0000-7000-8000-000000000001", "name": "Home" },
  "quantity": 1,
  "copies": 2,
  "job": { "id": "0190f3a2-6c1d-7e22-8a33-4d5e6f7a8b9d", "index": 1, "total": 1 },
  "test": false,
  "details": {
    "type": "Box",
    "brand": null,
    "model": null,
    "serial": null,
    "lifecycle": "in_use",
    "condition": null,
    "container": true,
    "tags": [],
    "purchase": null,
    "contents": 12
  },
  "params": {},
  "sent_at": "2026-12-02T09:31:10.000Z"
}
```

Un lugar:

```json
{
  "event": "label.print",
  "kind": "place",
  "id": "0190f3a2-7d2e-7f33-9b44-5e6f7a8b9c0d",
  "short_code": "R9WT3C",
  "label_url": "https://kept.example.invalid/l/R9WT3C",
  "url": "https://kept.example.invalid/p/R9WT3C",
  "own_codes": [],
  "name": "Shelf 2",
  "path": ["Home", "Garage"],
  "location": { "id": "0190f3a2-0000-7000-8000-000000000001", "name": "Home" },
  "copies": 1,
  "job": { "id": "0190f3a2-7d2e-7f33-9b44-5e6f7a8b9c0e", "index": 1, "total": 1 },
  "test": false,
  "details": { "place_kind": "shelf", "compartment_of": null, "children": 0, "things": 14 },
  "params": {},
  "sent_at": "2026-12-02T09:32:05.000Z"
}
```

## Imprimir

**Imprimir** en una etiqueta (la etiqueta de un objeto o contenedor, la de un lugar, una caja de mudanza) abre **Imprimir etiqueta**. Elige el número de copias, de 1 a 99, y **Imprimir**. Kept envía la etiqueta y el diálogo se cierra con un mensaje; si algo falla, permanece abierto, dice qué y ofrece **Intentar de nuevo**. Pueden usarlo todos los que pueden imprimir etiquetas en la ubicación. El módulo de etiquetas debe estar activado.

- **Tu receptor responde 2xx.** La etiqueta cuenta como impresa, igual que con **¿Impreso OK?** para una hoja: se conserva la primera vez.
- **Cualquier otra cosa.** Un rechazo, una redirección (Kept no sigue redirecciones), ninguna respuesta en 10 segundos o una dirección inalcanzable aparece como «La impresora no aceptó la etiqueta», con el estado con el que respondió tu receptor si lo hubo. Kept nunca muestra lo que escribió el receptor. La etiqueta queda sin imprimir.
- **Sin reintentos.** Kept envía una vez por clic. Una impresión fallida no se pone en cola; pulsa **Intentar de nuevo**.
- **Enviar como prueba.** El interruptor de la hoja de impresión envía exactamente la misma etiqueta, marcada como prueba (`test: true`, `Kept-Test: true`). No se marca nada como impreso y el historial de actividad dice que fue una prueba. Cuenta para el límite como una impresión.
- **Límites.** Como máximo 300 etiquetas por minuto y ubicación; cada etiqueta cuenta una, así que imprimir diez son diez.
- **Una etiqueta sin ID corto aún** (una que todavía se está creando) no se puede enviar. Inténtalo de nuevo en un momento.

Cada impresión, y configurar, cambiar y eliminar el webhook, figura en el historial de actividad: qué se imprimió, cuántas copias y si salió, nunca la dirección, un parámetro ni el secreto.

## Imprimir varias etiquetas

Con un webhook de etiquetas, los lugares que imprimen más de una etiqueta también lo usan:

- **Imprimir etiquetas** en una selección de una lista, también con un solo objeto.
- **Imprimir sus etiquetas** en los compartimentos de un mueble. La etiqueta del mueble va primero, un interruptor la deja fuera.
- **Etiqueta todo aquí** en un lugar o una caja: elige **cuáles** (aún sin imprimir, o todas), **hasta dónde** (solo lo que está ahí, o todo lo que contiene, lugares incluidos) y si la etiqueta del propio lugar o caja va primero.

La hoja dice cuántas etiquetas antes de enviar, y toma las copias (de 1 a 99, para cada etiqueta) y **Enviar como prueba**. **Imprimir** crea en el servidor **un trabajo de impresión** de como máximo 500 etiquetas y responde al instante; la hoja muestra cuánto lleva («12 de 40 enviadas») y puedes cerrarla: las etiquetas siguen saliendo. El servidor comprueba cada etiqueta al crear el trabajo, como tú, y luego envía **una petición por etiqueta**, una tras otra, en el orden mostrado: cada una es exactamente lo que envía una impresión suelta de esa etiqueta, más su `job`. Todas las peticiones de un trabajo comparten el `id` del trabajo; `index` cuenta desde 1 sobre las etiquetas que se envían y `total` es su número, así que un receptor que llena una hoja puede reunir las etiquetas de un trabajo y nunca espera una que no va a llegar. Con 300 etiquetas por minuto y ubicación el trabajo **se frena** y espera al minuto siguiente en lugar de fallar, así que un trabajo largo puede tardar unos minutos.

Qué impresora toma qué etiqueta lo decide tu receptor, a partir del contenido: `kind` (contenedor, objeto, lugar), `details.place_kind` y `details.compartment_of` (una estantería, sus compartimentos) o cualquier cosa de `params`. Kept tiene un webhook por ubicación, no uno por impresora.

- **Una etiqueta que el receptor rechaza** (un error HTTP) no detiene a las demás.
- **Una etiqueta que no se puede enviar en absoluto** (sin conexión, sin respuesta a tiempo, una dirección privada) detiene el resto: no se intentan, porque se encontrarían con lo mismo.
- Una etiqueta que la persona no puede ver, una de la papelera o de otra ubicación y un objeto que aún no tiene ID corto no se envían ni se numeran; las demás sí. Aparecen al instante en la respuesta del trabajo. En una prueba tampoco se envía un lugar sin ID corto: una prueba no cambia nada, así que no le da uno.
- Cada etiqueta que el receptor aceptó se marca como impresa (no en una prueba) y se registra justo después de salir, una fila de historial por etiqueta. Un lugar sin ID corto recibe uno cuando se envía su etiqueta.

Si algunas etiquetas no fueron aceptadas, la hoja sigue abierta y dice «7 de 10 impresas», con las que no lo fueron y por qué. **Volver a enviar las no impresas** envía justo esas, como una impresión nueva. **Imprimir en el navegador** abre el generador de hojas con la misma lista; imprime un solo tipo por tanda, así que el contenido de un lugar va allí como sus objetos.

## Imprimir por la API

Un token personal con acceso de escritura puede imprimir sin la app. Crea uno en **Configuración → Conexiones**; la llamada necesita el id de la ubicación:

```
POST /api/v1/locations/<location id>/label-webhook/print
Authorization: Bearer kpt_…
Idempotency-Key: print-drill-1
Content-Type: application/json

{ "target": { "kind": "thing", "id": "<thing id>" }, "copies": 2 }
```

`kind` es `thing` (un contenedor es un objeto) o `place`; `copies` es opcional, de 1 a 99, y por defecto 1; `test: true` la envía como prueba (no se marca nada como impreso). La respuesta es `{"ok": true, "status": 200}`, donde `status` es lo que respondió tu receptor. Si la etiqueta salió pero Kept no pudo escribir su fila de historial, la respuesta incluye además `"auditRecorded": false`; la etiqueta se envió, y una repetición con la misma clave vuelve a enviar, con el mismo `Kept-Delivery`.

Envía un `Idempotency-Key`: una repetición de la misma solicitud con la misma clave, una vez respondida la primera, se responde a partir de la primera, con `Idempotent-Replayed: true`, y no envía una segunda etiqueta ni escribe una segunda fila de historial ([idempotencia](/developers/api/#idempotency)). Una repetición que llega mientras la primera aún espera a tu receptor puede enviar una segunda etiqueta; ambos envíos llevan el mismo `Kept-Delivery`, así que un receptor que descarta una entrega que ya aceptó imprime una sola vez. Sin clave, cada llamada imprime, cada una con su propio `Kept-Delivery`.

| Respuesta | Significa |
|---|---|
| `403` | El usuario del token no puede imprimir etiquetas en esta ubicación (sin `labels.use`) |
| `404` | La ubicación no tiene webhook de etiquetas, o el objeto o lugar no es uno que puedas ver |
| `409 conflict` | El webhook guardado no se puede usar: ya no coincide con su copia sellada, o este servidor no puede abrirlo. Un propietario o administrador lo guarda de nuevo en la app, o lo elimina |
| `409 label_code_pending` | La etiqueta aún no tiene ID corto |
| `429` | Más de 300 etiquetas por minuto en esta ubicación |
| `502 webhook_failed` | El receptor no lo aceptó. `reason` es `timeout`, `network`, `private_address`, `redirect_refused` o `http_<status>` |

Un token no puede leer ni cambiar los ajustes del webhook: eso se hace en la app, por un propietario o administrador.

### Varias etiquetas en una llamada

```
POST /api/v1/locations/<location id>/label-webhook/print-many
Authorization: Bearer kpt_…
Idempotency-Key: print-shelf-1
Content-Type: application/json

{ "targets": [ { "kind": "thing", "id": "<thing id>" }, { "kind": "place", "id": "<place id>" } ],
  "copies": 1 }
```

De 1 a 500 destinos, en el orden de impresión, las mismas `copies` (y opcionalmente `test`) para todos. En lugar de `targets` puedes indicar una `source` que el servidor lista por sí mismo: `{"type": "contents", "root": {"kind": "place", "id": "<id>"}, "which": "unprinted", "depth": "all", "self": false}` (lo que imprime **Etiquetar todo aquí**; `root.kind` es `place` o `container`) o `{"type": "compartments", "placeId": "<id>", "self": true}` (los compartimentos de un mueble en orden de numeración, con `self` su propia etiqueta primero). La llamada comprueba cada destino como quien llama, crea el trabajo y responde al instante con `202`; desde la llamada no se envía nada:

```json
{ "printJobId": "…", "total": 1,
  "notSendable": [ { "kind": "place", "id": "…", "status": "failed", "error": "not_found" } ] }
```

`total` es el número de etiquetas que envía el trabajo; `notSendable` nombra los destinos que nunca enviará: `failed` con `not_found` o `label_code_pending`, o `skipped` con `needs_label_code` (una prueba de un lugar sin ID corto). Nunca se numeran. Más de 500 etiquetas da `400`. La `Idempotency-Key` cubre toda la llamada: la misma clave responde con el mismo trabajo (`Idempotent-Replayed: true`) y no envía nada dos veces. Sigue el trabajo con:

```
GET /api/v1/locations/<location id>/label-webhook/print-jobs/<printJobId>
```

```json
{ "id": "…", "status": "running", "test": false, "copies": 1, "total": 40, "processed": 12,
  "results": [ { "kind": "thing", "id": "…", "index": 1, "status": "sent", "receiverStatus": 200 },
               { "kind": "place", "id": "…", "index": 2, "status": "rejected", "receiverStatus": 500, "error": "http_500" } ],
  "error": null, "createdAt": "…", "finishedAt": null }
```

El `status` del trabajo es `queued`, `running`, `done` o `failed` (`error` dice por qué, por ejemplo `webhook_unusable`). `results` tiene una entrada por destino, en el orden pedido: `status` es `pending`, `sending`, `sent`, `rejected` (tu receptor respondió con un error HTTP), `failed` (no enviada: `error` es `not_found`, `label_code_pending`, `timeout`, `network`, `private_address` o `redirect_refused`) o `skipped` (no intentada: una etiqueta anterior no se pudo enviar, o `needs_label_code`); `index` es el número de la etiqueta en el trabajo y `shortCode` el código que recibió un lugar. `processed` cuenta las etiquetas ya tratadas. La `Kept-Delivery` de cada etiqueta se deriva de la clave. Si Kept se reinicia, el trabajo sigue por la primera etiqueta sin respuesta; una que se estaba enviando en ese momento puede salir una segunda vez con la misma `Kept-Delivery`, que un receptor que descarta una entrega ya aceptada imprime una sola vez. Leer un trabajo requiere acceso de lectura, crearlo acceso de escritura, y solo lo ven los miembros de la ubicación. Un token no puede listar lo que imprimiría el contenido de un lugar: eso es de la app.

## Direcciones en tu propia red

Kept se niega a enviar a direcciones privadas (como `192.168.x.x`). Para un receptor en tu propia red, un administrador de instancia las permite en **Administrador → Registro** (**Permitir direcciones privadas**). El mismo interruptor permite que un proveedor de IA, una importación de Homebox, un inicio de sesión de OIDC y cualquier otro webhook alcancen esa red, así que actívalo sabiendo quién puede agregarlos. Consulta el [modelo de seguridad](/es/admin/security-model/#solicitudes-salientes-ssrf).

## Si algo falla

- **«Hay que volver a guardar los ajustes guardados».** El webhook guardado no se puede leer: su fila se cambió fuera de Kept, o este servidor no puede abrirlo, lo que ocurre tras restaurar la base de datos sin la clave secreta (`KEPT_SECRET_KEY`) y cuando esa clave se perdió o cambió. El envío se detiene y **Imprimir** vuelve a la impresión del navegador hasta que un propietario o administrador abra **Configuración de ubicación → Webhook de etiquetas** y elija **Guardar el webhook de nuevo** o **Eliminar webhook**. El secreto guardado y los parámetros no se conservan: introdúcelos otra vez.
- **Kept rechaza la dirección por ser privada.** Véase arriba.
- **La prueba funciona, una impresión no.** Una impresión envía los datos de un objeto real: busca en los registros del receptor el id de `Kept-Delivery`.
