---
title: Etiketten-Webhook
description: "Ein Etikett an einen eigenen Druckdienst schicken statt im Browser zu drucken: einrichten, was Kept sendet, wie es signiert wird und Drucken über die API."
---

Ein **Etiketten-Webhook** sorgt dafür, dass **Drucken** bei einem Etikett dieses Etikett an eine Adresse sendet, die du betreibst, etwa eine Druckbrücke, einen kleinen Dienst vor einem Drucker oder eine Automatisierung in n8n. Kept spricht nicht selbst mit dem Drucker und erstellt das Etikett auch nicht selbst: Es sendet die Daten des Etiketts, und dein Empfänger bestimmt Layout und Drucker.

Ein Standort hat höchstens einen. Sobald er einen hat, öffnet **Drucken** bei einem Etikett nicht mehr den Druckdialog des Browsers: Es fragt nach der Anzahl der Kopien und sendet das Etikett an den Webhook. **Stattdessen im Browser drucken** im selben Dialog bietet weiterhin den alten Weg. Ohne Etiketten-Webhook ändert sich nichts. Auch die Stellen, an denen mehrere Etiketten auf einmal gedruckt werden, nutzen ihn (Abschnitt „Mehrere Etiketten drucken“).

Optional: nur, wenn Etiketten von etwas anderem als dem Browser gedruckt werden sollen.

## Einrichten

Das geht für Eigentümer und Admins des Standorts: **Standorteinstellungen → Etiketten-Webhook**, dann **Webhook einrichten**.

| Feld | Was es ist |
|---|---|
| **Webhook-Adresse** | Pflicht. Wohin Kept das Etikett sendet, etwa `https://labels.example.com/print`. `http` oder `https`, bis zu 500 Zeichen, kein `#Fragment`. |
| **Header-Name** | Optional. Der Header, in dem das Geheimnis mitgeschickt wird, etwa `Authorization`. Buchstaben, Ziffern und Bindestriche, beginnend mit einem Buchstaben. Kein Name, den HTTP oder Kept selbst verwendet, etwa `Host`, `Cookie`, `Content-*`, `Proxy-*` oder `Kept-*`. |
| **Geheimnis** | Optional. Wird im Header oben gesendet und zum Signieren jeder Anfrage verwendet. Druckbare Zeichen, höchstens 512; Leerzeichen nur in der Mitte, keines am Anfang oder Ende. Bei einem `Authorization`-Header gib den ganzen Wert ein, etwa `Bearer abc123`. |
| **Parameter** | Optional. Bis zu 20 Name-Wert-Paare, die mit jeder Anfrage als `params` gesendet werden: ein Druckername, eine Etikettengröße, alles, was dein Empfänger braucht. Namen bestehen aus Buchstaben, Ziffern und `_ . -`; ein Wert hat bis zu 200 Zeichen. |

**Webhook testen** sendet ein Beispieletikett an die gespeicherte Adresse und zeigt den Status, mit dem der Empfänger geantwortet hat. Das Beispiel ist eine echte `label.print`-Anfrage mit erfundenen Daten (eine „Cordless drill“ in „Home“). Es ist als Test markiert, mit `test: true` im Body und dem Header `Kept-Test: true`: Ein Empfänger, der die Markierung beachtet, simuliert nur, einer, der sie nicht beachtet, **druckt möglicherweise wirklich ein Etikett**. Bis zu sechs Tests pro Minute.

## Signatur und Authentifizierung sind optional

Nur die Adresse ist Pflicht. Was Kept sendet, hängt davon ab, was du ausgefüllt hast:

| Header-Name | Geheimnis | Kept sendet |
|---|---|---|
| gesetzt | gesetzt | Das Geheimnis in diesem Header und `Kept-Signature` |
| leer | gesetzt | Nur `Kept-Signature` |
| gesetzt | leer | Nichts zusätzlich: Ein Header ohne Geheimnis wird nie gesendet |
| leer | leer | Nichts zusätzlich |

Ohne Geheimnis geht eine Anfrage **unsigniert und ohne jede Authentifizierung** hinaus, und die Einstellungsseite weist darauf hin. Wer die Adresse kennt, kann dann Anfragen dorthin schicken; nimm also ein Geheimnis, außer der Empfänger steht in einem Netz, das nur du erreichst.

`Kept-Signature` wird so geprüft wie bei [jedem Webhook](/de/users/webhooks/#die-signatur-prüfen): `t=<Unix-Sekunden>,v1=<HMAC-SHA256 von "<t>.<body>">`. Jede Anfrage trägt außerdem `Content-Type: application/json`, `Kept-Event: label.print` und eine `Kept-Delivery`-ID, die für eine Anfrage mit demselben `Idempotency-Key` gleich und bei jedem anderen Senden neu ist; so kann ein Empfänger, der eine Zustellung schon angenommen hat, ihre Wiederholung verwerfen.

Das Geheimnis wird versiegelt gespeichert, nie wieder angezeigt und nie in ein Log oder den Aktivitätsverlauf geschrieben. Lass das Feld leer, um das gespeicherte Geheimnis zu behalten, oder wähle **Geheimnis entfernen**, um es zu löschen.

**Wenn du die Adresse oder den Header-Namen änderst, entfällt das gespeicherte Geheimnis**, es sei denn, du gibst mit der Änderung ein neues ein. Ein Geheimnis wird nie an einen anderen Empfänger weitergereicht als den, für den du es angegeben hast.

## Was Kept sendet

Ein POST pro Druck, als JSON. Ein Gegenstand und ein Behälter haben dieselbe Form, der Behälter mit `details.contents`; ein Ort hat eigene `details`.

| Feld | Bedeutung |
|---|---|
| `event` | Immer `label.print` |
| `kind` | `thing`, `container` oder `place` |
| `id` | Die ID des Gegenstands oder Ortes |
| `short_code` | Seine [Kurz-ID](/de/users/short-ids/), etwa `K7D2QX` |
| `label_url` | Was der QR-Code des Etiketts öffnet: `<deine Kept-Adresse>/l/<short_code>` |
| `url` | Die Seite des Gegenstands oder Ortes in Kept |
| `own_codes` | Deine eigenen Codes darauf, alphabetisch; leer, wenn keine |
| `name` | Sein Name |
| `path` | Wo er ist: zuerst der Name des Standorts, dann die Orte und Behälter darüber |
| `location` | `id` und `name` des Standorts |
| `copies` | Wie viele gedruckt werden sollen, 1 bis 99 |
| `job` | Der Druckauftrag, zu dem dieses Etikett gehört: `id`, `index` (ab 1) und `total`. Ein einzelner Druck ist 1 von 1. Siehe „Mehrere Etiketten drucken“ |
| `test` | `true`, wenn die Person **Als Test senden** gewählt hat (und bei **Webhook testen**), `false` bei einem echten Druck. Ein Test trägt außerdem den Header `Kept-Test: true` |
| `params` | Die Parameter, die du gesetzt hast, unverändert; `{}` wenn keine |
| `sent_at` | Wann Kept es gesendet hat, ISO 8601 in UTC |
| `quantity` | Nur bei Gegenständen und Behältern |
| `details` | Siehe unten |

`details` eines **Gegenstands** oder **Behälters**: `type`, `brand`, `model`, `serial` und `condition` (Text oder `null`), `lifecycle` (etwa `in_use`), `container` (`true` bei einem Behälter), `tags` (Namen) und `purchase`, das `null` ist oder nur `purchased_on` enthält (ein Datum oder `null`). Ein **Behälter** hat zusätzlich `contents`, die Anzahl der Gegenstände direkt darin. `details` eines **Ortes**: `place_kind`, `children` (seine direkten Unterorte) und `things` (Gegenstände, die direkt darin liegen). `compartment_of` ist `null`, bei einem Fach eines Möbelstücks (ein Würfel eines Regals) enthält es `short_code` und `name` dieses Möbelstücks, damit ein Empfänger Möbelstück, Fächer und jeden anderen Ort unterscheiden kann.

**Was nie gesendet wird:** Notizen, Preise, Belege und Dateien, Fotos und alles an einem Gegenstand, das hier nicht aufgeführt ist. Kept wählt Felder aus einer festen Liste aus; es leitet den Datensatz nicht weiter.

Ein Gegenstand:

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

Ein Behälter (eine Kiste, ein Schubladenelement) hat `"kind": "container"`, `"container": true` und ein weiteres Feld in `details`:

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

Ein Ort:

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

## Drucken

**Drucken** bei einem Etikett (dem Etikett eines Gegenstands oder Behälters, dem Etikett eines Ortes, einer Umzugskiste) öffnet **Etikett drucken**. Wähle die Anzahl der Kopien, 1 bis 99, und **Drucken**. Kept sendet das Etikett, und der Dialog schließt sich mit einer Meldung; ging etwas schief, bleibt er offen, sagt was, und bietet **Erneut versuchen** an. Jeder, der im Standort Etiketten drucken darf, kann es nutzen. Das Etiketten-Modul muss eingeschaltet sein.

- **Dein Empfänger antwortet mit 2xx.** Das Etikett gilt als gedruckt, genauso wie bei **Gut gedruckt?** für einen Bogen: Das erste Mal bleibt erhalten.
- **Alles andere.** Eine Ablehnung, eine Weiterleitung (Kept folgt keinen Weiterleitungen), keine Antwort innerhalb von 10 Sekunden oder eine Adresse, die nicht erreichbar ist, erscheint als „Der Drucker hat das Etikett nicht angenommen“, mit dem Status, den dein Empfänger geantwortet hat, sofern es einen gab. Kept zeigt nie, was der Empfänger zurückgeschrieben hat. Das Etikett bleibt ungedruckt.
- **Keine automatische Wiederholung.** Kept sendet einmal pro Klick. Ein fehlgeschlagener Druck wird nicht in eine Warteschlange gestellt; wähle **Erneut versuchen**.
- **Als Test senden.** Der Schalter im Druckblatt sendet genau dasselbe Etikett, als Test markiert (`test: true`, `Kept-Test: true`). Nichts wird als gedruckt markiert, und der Aktivitätsverlauf sagt, dass es ein Test war. Es zählt wie ein Druck zur Grenze.
- **Grenzen.** Höchstens 300 Etiketten pro Minute und Standort; jedes Etikett zählt eins, zehn zu drucken sind also zehn.
- **Ein Etikett ohne Kurz-ID** (eine, die noch erzeugt wird) lässt sich nicht senden. Versuche es gleich noch einmal.

Jeder Druck sowie Einrichten, Ändern und Entfernen des Webhooks stehen im Aktivitätsverlauf: was gedruckt wurde, wie viele Kopien und ob es durchging, nie die Adresse, ein Parameter oder das Geheimnis.

## Mehrere Etiketten drucken

Mit einem Etiketten-Webhook senden auch die Stellen, an denen mehr als ein Etikett gedruckt wird, an ihn:

- **Etiketten drucken** bei einer Auswahl in einer Liste, auch bei einem einzelnen Gegenstand.
- **Ihre Etiketten drucken** bei den Fächern eines Möbelstücks. Das Etikett des Möbelstücks kommt zuerst, ein Schalter lässt es weg.
- **Alles hier etikettieren** bei einem Ort oder einer Kiste: Wähle, **welche** Etiketten (noch nicht gedruckte oder alle), **wie weit** (nur, was direkt dort liegt, oder alles darin, auch Orte) und ob das Etikett des Ortes oder der Kiste selbst zuerst kommt.

Das Blatt nennt die Anzahl der Etiketten, bevor es sendet, und nimmt die Kopien (1 bis 99, für jedes Etikett) sowie **Als Test senden**. **Drucken** legt auf dem Server **einen Druckauftrag** an, mit höchstens 500 Etiketten, und antwortet sofort; das Blatt zeigt, wie weit er ist („12 von 40 gesendet“), und du kannst es schließen: Die Etiketten gehen weiter hinaus. Der Server prüft jedes Etikett beim Anlegen des Auftrags, als du, und sendet dann **eine Anfrage pro Etikett**, nacheinander, in der angezeigten Reihenfolge: Jede ist genau das, was ein einzelner Druck dieses Etiketts sendet, plus ihr `job`. Alle Anfragen eines Auftrags teilen die `id` des Auftrags; `index` zählt ab 1 über die gesendeten Etiketten, `total` ist ihre Zahl, sodass ein Empfänger, der einen Bogen füllt, die Etiketten eines Auftrags sammeln kann und nie auf eines wartet, das nicht kommt. Bei 300 Etiketten pro Minute und Standort wird der Auftrag **langsamer** und wartet auf die nächste Minute, statt zu scheitern; ein langer Auftrag kann deshalb ein paar Minuten dauern.

Welcher Drucker welches Etikett nimmt, entscheidet dein Empfänger anhand der Nutzdaten: `kind` (Behälter, Gegenstand, Ort), `details.place_kind` und `details.compartment_of` (ein Regal, seine Fächer) oder alles in `params`. Kept hat einen Webhook pro Standort, nicht einen pro Drucker.

- **Ein Etikett, das der Empfänger ablehnt** (ein HTTP-Fehler), hält die anderen nicht auf.
- **Ein Etikett, das gar nicht gesendet werden kann** (keine Verbindung, keine rechtzeitige Antwort, eine private Adresse), stoppt den Rest: Er wird nicht versucht, weil er dasselbe erleben würde.
- Ein Etikett, das die Person nicht sehen darf, eines im Papierkorb oder an einem anderen Standort und ein Gegenstand ohne Kurz-ID werden nicht gesendet und nicht nummeriert; die anderen schon. Sie stehen sofort in der Antwort auf den Auftrag. Bei einem Test wird auch ein Ort ohne Kurz-ID nicht gesendet: Ein Test ändert nichts, deshalb vergibt er keine.
- Jedes Etikett, das der Empfänger angenommen hat, wird gleich danach als gedruckt markiert (nicht bei einem Test) und protokolliert, eine Verlaufszeile je Etikett. Ein Ort ohne Kurz-ID bekommt eine, wenn sein Etikett gesendet wird.

Wurden einige Etiketten nicht angenommen, bleibt das Blatt offen und sagt „7 von 10 gedruckt“, mit den nicht gedruckten und warum. **Nicht gedruckte erneut senden** sendet genau diese, als neuen Druck. **Stattdessen im Browser drucken** öffnet den Stapel-Editor mit derselben Liste; er druckt pro Stapel eine Art, deshalb gehen die Inhalte eines Ortes dorthin als seine Gegenstände.

## Drucken über die API

Ein persönliches Token mit Schreibzugriff kann ohne die App drucken. Erstelle eines unter **Einstellungen → Verbindungen**; der Aufruf braucht die ID des Standorts:

```
POST /api/v1/locations/<location id>/label-webhook/print
Authorization: Bearer kpt_…
Idempotency-Key: print-drill-1
Content-Type: application/json

{ "target": { "kind": "thing", "id": "<thing id>" }, "copies": 2 }
```

`kind` ist `thing` (ein Behälter ist ein Gegenstand) oder `place`; `copies` ist optional, 1 bis 99, und beträgt standardmäßig 1; `test: true` sendet es als Test (nichts wird als gedruckt markiert). Die Antwort lautet `{"ok": true, "status": 200}`, wobei `status` das ist, was dein Empfänger geantwortet hat. Ging das Etikett hinaus, aber Kept konnte seine Verlaufszeile nicht schreiben, enthält die Antwort zusätzlich `"auditRecorded": false`; das Etikett wurde gesendet, und eine Wiederholung mit demselben Key sendet erneut, mit derselben `Kept-Delivery`.

Sende einen `Idempotency-Key`: Eine Wiederholung derselben Anfrage mit demselben Key wird, sobald die erste beantwortet ist, aus der ersten beantwortet, mit `Idempotent-Replayed: true`, und sendet weder ein zweites Etikett noch schreibt sie eine zweite Verlaufszeile ([Idempotenz](/developers/api/#idempotency)). Eine Wiederholung, die ankommt, während die erste noch auf deinen Empfänger wartet, kann ein zweites Etikett senden; beide Sendungen tragen dieselbe `Kept-Delivery`, sodass ein Empfänger, der eine schon angenommene Zustellung verwirft, einmal druckt. Ohne Key druckt jeder Aufruf, jeder mit eigener `Kept-Delivery`.

| Antwort | Bedeutung |
|---|---|
| `403` | Der Benutzer des Tokens darf in diesem Standort keine Etiketten drucken (kein `labels.use`) |
| `404` | Der Standort hat keinen Etiketten-Webhook, oder der Gegenstand oder Ort ist keiner, den du sehen kannst |
| `409 conflict` | Der gespeicherte Webhook ist nicht nutzbar: Er stimmt nicht mehr mit seiner verschlüsselten Kopie überein, oder dieser Server kann ihn nicht öffnen. Ein Inhaber oder Admin speichert ihn in der App erneut oder entfernt ihn |
| `409 label_code_pending` | Das Etikett hat noch keine Kurz-ID |
| `429` | Mehr als 300 Etiketten pro Minute in diesem Standort |
| `502 webhook_failed` | Der Empfänger hat es nicht angenommen. `reason` ist `timeout`, `network`, `private_address`, `redirect_refused` oder `http_<status>` |

Ein Token kann die Einstellungen des Webhooks weder lesen noch ändern: Das geschieht in der App, durch einen Eigentümer oder Admin.

### Mehrere Etiketten in einem Aufruf

```
POST /api/v1/locations/<location id>/label-webhook/print-many
Authorization: Bearer kpt_…
Idempotency-Key: print-shelf-1
Content-Type: application/json

{ "targets": [ { "kind": "thing", "id": "<thing id>" }, { "kind": "place", "id": "<place id>" } ],
  "copies": 1 }
```

Ein bis 500 Ziele, in der Reihenfolge des Drucks, dieselben `copies` (und optional `test`) für alle. Statt `targets` kannst du eine `source` nennen, die der Server selbst auflistet: `{"type": "contents", "root": {"kind": "place", "id": "<id>"}, "which": "unprinted", "depth": "all", "self": false}` (was **Alles hier etikettieren** druckt; `root.kind` ist `place` oder `container`) oder `{"type": "compartments", "placeId": "<id>", "self": true}` (die Fächer eines Möbelstücks in Zählreihenfolge, mit `self` zuerst sein eigenes Etikett). Der Aufruf prüft jedes Ziel als Aufrufer, legt den Auftrag an und antwortet sofort mit `202`; aus dem Aufruf wird nichts gesendet:

```json
{ "printJobId": "…", "total": 1,
  "notSendable": [ { "kind": "place", "id": "…", "status": "failed", "error": "not_found" } ] }
```

`total` ist die Zahl der Etiketten, die der Auftrag sendet; `notSendable` nennt die Ziele, die er nie sendet: `failed` mit `not_found` oder `label_code_pending`, oder `skipped` mit `needs_label_code` (ein Test eines Ortes ohne Kurz-ID). Sie werden nie nummeriert. Mehr als 500 Etiketten ergibt `400`. Der `Idempotency-Key` gilt für den ganzen Aufruf: Derselbe Schlüssel beantwortet mit demselben Auftrag (`Idempotent-Replayed: true`) und sendet nichts doppelt. Den Auftrag verfolgst du mit:

```
GET /api/v1/locations/<location id>/label-webhook/print-jobs/<printJobId>
```

```json
{ "id": "…", "status": "running", "test": false, "copies": 1, "total": 40, "processed": 12,
  "results": [ { "kind": "thing", "id": "…", "index": 1, "status": "sent", "receiverStatus": 200 },
               { "kind": "place", "id": "…", "index": 2, "status": "rejected", "receiverStatus": 500, "error": "http_500" } ],
  "error": null, "createdAt": "…", "finishedAt": null }
```

Der `status` des Auftrags ist `queued`, `running`, `done` oder `failed` (`error` sagt warum, etwa `webhook_unusable`). `results` hat je Ziel einen Eintrag, in der erfragten Reihenfolge: `status` ist `pending`, `sending`, `sent`, `rejected` (dein Empfänger antwortete mit einem HTTP-Fehler), `failed` (nicht gesendet: `error` ist `not_found`, `label_code_pending`, `timeout`, `network`, `private_address` oder `redirect_refused`) oder `skipped` (nicht versucht: ein früheres Etikett konnte nicht gesendet werden, oder `needs_label_code`); `index` ist die Nummer des Etiketts im Auftrag, `shortCode` der Code, den ein Ort bekam. `processed` zählt die erledigten Etiketten. Die `Kept-Delivery` jedes Etiketts wird aus dem Schlüssel abgeleitet. Startet Kept neu, macht der Auftrag beim ersten Etikett ohne Antwort weiter; eines, das in dem Moment gesendet wurde, kann ein zweites Mal mit derselben `Kept-Delivery` hinausgehen, die ein Empfänger, der eine schon angenommene Lieferung verwirft, einmal druckt. Einen Auftrag zu lesen braucht Lesezugriff, ihn anzulegen Schreibzugriff, und nur Mitglieder des Standorts sehen ihn. Ein Token kann nicht auflisten, was der Inhalt eines Ortes drucken würde: Das ist der App vorbehalten.

## Adressen in deinem eigenen Netzwerk

Kept verweigert das Senden an private Adressen (wie `192.168.x.x`). Für einen Empfänger in deinem eigenen Netzwerk erlaubt ein Instanz-Admin sie in **Admin → Registrierung** (**Private Adressen erlauben**). Derselbe Schalter lässt einen KI-Anbieter, einen Homebox-Import, eine OIDC-Anmeldung und jeden anderen Webhook dieses Netzwerk erreichen, also schalte ihn nur ein, wenn du weißt, wer solche hinzufügen darf. Siehe das [Sicherheitsmodell](/de/admin/security-model/#ausgehende-anfragen-ssrf).

## Wenn etwas nicht stimmt

- **„Gespeicherte Einstellungen müssen erneut gespeichert werden“.** Der gespeicherte Webhook lässt sich nicht lesen: Seine Zeile wurde außerhalb von Kept geändert, oder dieser Server kann ihn nicht öffnen, was nach einer Datenbankwiederherstellung ohne den geheimen Schlüssel (`KEPT_SECRET_KEY`) passiert und wenn dieser Schlüssel verloren ging oder geändert wurde. Das Senden stoppt, und **Drucken** fällt auf den Browser zurück, bis ein Inhaber oder Admin **Standorteinstellungen → Etiketten-Webhook** öffnet und entweder **Webhook erneut speichern** oder **Webhook entfernen** wählt. Das gespeicherte Geheimnis und die Parameter bleiben nicht erhalten: Gib sie erneut ein.
- **Kept lehnt die Adresse als privat ab.** Siehe oben.
- **Der Test klappt, ein Druck nicht.** Ein Druck sendet die Daten eines echten Gegenstands: Sieh in den Logs des Empfängers nach der ID in `Kept-Delivery`.
