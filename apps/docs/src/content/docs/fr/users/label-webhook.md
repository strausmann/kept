---
title: Webhook d’étiquettes
description: "Envoyer une étiquette à votre propre service d’impression au lieu d’imprimer dans le navigateur : le mettre en place, ce que Kept envoie, comment c’est signé et l’impression par l’API."
---

Un **webhook d’étiquettes** fait en sorte que **Imprimer** sur une étiquette envoie cette étiquette à une adresse que vous exploitez, comme un pont d’impression, un petit service devant une imprimante ou une automatisation dans n8n. Kept ne dialogue pas avec l’imprimante et ne dessine pas l’étiquette : il envoie les données de l’étiquette, et votre récepteur décide de la mise en page et de l’imprimante.

Un lieu en a au plus un. Une fois qu’il en a un, **Imprimer** sur une étiquette n’ouvre plus la boîte de dialogue d’impression du navigateur : il demande le nombre d’exemplaires et envoie l’étiquette au webhook. **Imprimer dans le navigateur à la place**, dans la même boîte de dialogue, offre toujours l’ancienne méthode. Sans webhook d’étiquettes, rien ne change. Les endroits qui impriment plusieurs étiquettes à la fois l’utilisent aussi (section « Imprimer plusieurs étiquettes »).

Facultatif : seulement si vous voulez que les étiquettes soient imprimées par autre chose que le navigateur.

## Le mettre en place

Un propriétaire ou un administrateur du lieu : **Paramètres du lieu → Webhook d’étiquettes**, puis **Configurer un webhook**.

| Champ | Ce que c’est |
|---|---|
| **Adresse du webhook** | Obligatoire. Où Kept envoie l’étiquette, comme `https://labels.example.com/print`. `http` ou `https`, 500 caractères au plus, sans `#fragment`. |
| **Nom de l’en-tête** | Facultatif. L’en-tête dans lequel voyage le secret, comme `Authorization`. Lettres, chiffres et traits d’union, en commençant par une lettre. Pas un nom que HTTP ou Kept utilise lui-même, comme `Host`, `Cookie`, `Content-*`, `Proxy-*` ou `Kept-*`. |
| **Secret** | Facultatif. Envoyé dans l’en-tête ci-dessus et utilisé pour signer chaque requête. Caractères imprimables, 512 au plus ; des espaces seulement à l’intérieur, aucun au début ni à la fin. Pour un en-tête `Authorization`, saisissez la valeur complète, par exemple `Bearer abc123`. |
| **Paramètres** | Facultatifs. Jusqu’à 20 paires nom-valeur, envoyées avec chaque requête sous `params` : le nom d’une imprimante, un format d’étiquette, tout ce dont votre récepteur a besoin. Les noms sont des lettres, des chiffres et `_ . -` ; une valeur compte jusqu’à 200 caractères. |

**Tester le webhook** envoie une étiquette d’exemple à l’adresse enregistrée et affiche le statut avec lequel le récepteur a répondu. L’exemple est une vraie requête `label.print` avec des données inventées (une « Cordless drill » dans « Home »). Il est marqué comme test, avec `test: true` dans le corps et l’en-tête `Kept-Test: true` : un récepteur qui respecte ce marquage simule sans imprimer, un autre **peut vraiment imprimer** une étiquette. Six tests par minute au plus.

## La signature et l’authentification sont facultatives

Seule l’adresse est obligatoire. Ce que Kept envoie dépend de ce que vous avez rempli :

| Nom de l’en-tête | Secret | Kept envoie |
|---|---|---|
| renseigné | renseigné | Le secret dans cet en-tête, et `Kept-Signature` |
| vide | renseigné | `Kept-Signature` seulement |
| renseigné | vide | Rien de plus : un en-tête sans secret n’est jamais envoyé |
| vide | vide | Rien de plus |

Sans secret, une requête part **sans signature et sans aucune authentification**, et la page des réglages le signale. Quiconque connaît l’adresse pourrait alors y envoyer des données ; utilisez donc un secret, sauf si le récepteur se trouve sur un réseau que vous seul atteignez.

`Kept-Signature` se vérifie comme celle de [tout webhook](/fr/users/webhooks/#vérification-de-la-signature) : `t=<secondes Unix>,v1=<HMAC-SHA256 de "<t>.<body>">`. Chaque requête porte aussi `Content-Type: application/json`, `Kept-Event: label.print` et un identifiant `Kept-Delivery` identique pour une requête envoyée avec la même `Idempotency-Key` et nouveau pour tout autre envoi, de sorte qu’un récepteur qui a déjà accepté une livraison peut en écarter la répétition.

Le secret est stocké scellé, jamais réaffiché et jamais écrit dans un journal ni dans l’historique d’activité. Laissez le champ vide pour garder le secret enregistré, ou **Retirer le secret** pour l’effacer.

**Modifier l’adresse ou le nom de l’en-tête supprime le secret enregistré**, sauf si vous en saisissez un nouveau avec la modification. Un secret n’est jamais envoyé à un autre récepteur que celui pour lequel vous l’avez donné.

## Ce que Kept envoie

Un POST par impression, en JSON. Un objet et un contenant ont la même forme, le contenant avec `details.contents` ; un emplacement a ses propres `details`.

| Champ | Signification |
|---|---|
| `event` | Toujours `label.print` |
| `kind` | `thing`, `container` ou `place` |
| `id` | L’identifiant de l’objet ou de l’emplacement |
| `short_code` | Son [ID court](/fr/users/short-ids/), comme `K7D2QX` |
| `label_url` | Ce que le code QR de l’étiquette ouvre : `<votre adresse Kept>/l/<short_code>` |
| `url` | La page de l’objet ou de l’emplacement dans Kept |
| `own_codes` | Vos propres codes dessus, par ordre alphabétique ; vide s’il n’y en a pas |
| `name` | Son nom |
| `path` | Où il se trouve : le nom du lieu d’abord, puis les emplacements et contenants au-dessus |
| `location` | `id` et `name` du lieu |
| `copies` | Combien en imprimer, de 1 à 99 |
| `job` | Le travail d’impression auquel appartient cette étiquette : `id`, `index` (à partir de 1) et `total`. Une impression seule vaut 1 sur 1. Voir « Imprimer plusieurs étiquettes » |
| `test` | `true` si la personne a choisi **Envoyer comme test** (et pour **Tester le webhook**), `false` pour une vraie impression. Un test porte aussi l’en-tête `Kept-Test: true` |
| `params` | Les paramètres que vous avez définis, tels quels ; `{}` s’il n’y en a pas |
| `sent_at` | Quand Kept l’a envoyé, ISO 8601 en UTC |
| `quantity` | Objets et contenants seulement |
| `details` | Voir ci-dessous |

`details` d’un **objet** ou d’un **contenant** : `type`, `brand`, `model`, `serial` et `condition` (texte ou `null`), `lifecycle` (comme `in_use`), `container` (`true` pour un contenant), `tags` (noms) et `purchase`, qui vaut `null` ou contient seulement `purchased_on` (une date ou `null`). Un **contenant** a aussi `contents`, le nombre d’objets directement dedans. `details` d’un **emplacement** : `place_kind`, `children` (ses sous-emplacements directs) et `things` (les objets qui s’y trouvent directement). `compartment_of` vaut `null`, ou, pour un compartiment d’un meuble (un cube d’une étagère), contient `short_code` et `name` de ce meuble : un récepteur distingue ainsi le meuble, ses compartiments et tout autre lieu.

**Ce qui n’est jamais envoyé :** les notes, les prix, les reçus et fichiers, les photos, ni rien d’un objet qui ne figure pas ici. Kept choisit des champs dans une liste fixe ; il ne transmet pas l’enregistrement.

Un objet :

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

Un contenant (une caisse, un bloc de tiroirs) porte `"kind": "container"`, `"container": true` et un champ de plus dans `details` :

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

Un emplacement :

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

## Imprimer

**Imprimer** sur une étiquette (l’étiquette d’un objet ou d’un contenant, celle d’un emplacement, un carton de déménagement) ouvre **Imprimer l’étiquette**. Choisissez le nombre d’exemplaires, de 1 à 99, puis **Imprimer**. Kept envoie l’étiquette et la boîte de dialogue se ferme avec un message ; en cas de problème, elle reste ouverte, dit lequel et propose **Réessayer**. Toute personne autorisée à imprimer des étiquettes dans le lieu peut l’utiliser. Le module d’étiquettes doit être activé.

- **Votre récepteur répond 2xx.** L’étiquette compte comme imprimée, comme avec **Bien imprimé ?** pour une planche : la première fois est conservée.
- **Tout autre cas.** Un refus, une redirection (Kept ne suit pas les redirections), aucune réponse en 10 secondes ou une adresse injoignable s’affiche comme « L’imprimante n’a pas pris l’étiquette », avec le statut de la réponse de votre récepteur s’il y en a eu un. Kept n’affiche jamais ce que le récepteur a répondu. L’étiquette reste non imprimée.
- **Pas de nouvel essai.** Kept envoie une fois par clic. Une impression ratée n’est pas mise en file ; appuyez sur **Réessayer**.
- **Envoyer comme test.** L’interrupteur de la feuille d’impression envoie exactement la même étiquette, marquée comme test (`test: true`, `Kept-Test: true`). Rien n’est marqué comme imprimé et l’historique d’activité indique qu’il s’agissait d’un test. Il compte pour la limite comme une impression.
- **Limites.** 300 étiquettes par minute au plus et par lieu ; chaque étiquette compte pour une, en imprimer dix en compte donc dix.
- **Une étiquette sans ID court** (encore en cours de création) ne peut pas être envoyée. Réessayez dans un instant.

Chaque impression, ainsi que la mise en place, la modification et le retrait du webhook, figure dans l’historique d’activité : ce qui a été imprimé, combien d’exemplaires et si cela est passé, jamais l’adresse, un paramètre ni le secret.

## Imprimer plusieurs étiquettes

Avec un webhook d’étiquettes, les endroits qui impriment plus d’une étiquette l’utilisent aussi :

- **Imprimer les étiquettes** sur une sélection dans une liste, même pour un seul objet.
- **Imprimer leurs étiquettes** sur les compartiments d’un meuble. L’étiquette du meuble vient en premier, un interrupteur la retire.
- **Tout étiqueter ici** sur un lieu ou une boîte : choisissez **lesquelles** (pas encore imprimées, ou toutes), **jusqu’où** (seulement ce qui est là, ou tout ce qu’il contient, lieux compris) et si l’étiquette du lieu ou de la boîte vient en premier.

La feuille indique le nombre d’étiquettes avant d’envoyer, et prend les copies (1 à 99, pour chaque étiquette) et **Envoyer comme test**. **Imprimer** crée sur le serveur **un travail d’impression** d’au plus 500 étiquettes et répond aussitôt ; la feuille montre où il en est (« 12 sur 40 envoyées ») et vous pouvez la fermer : les étiquettes continuent de partir. Le serveur vérifie chaque étiquette à la création du travail, en tant que vous, puis envoie **une requête par étiquette**, l’une après l’autre, dans l’ordre affiché : chacune est exactement ce qu’envoie une impression seule de cette étiquette, plus son `job`. Toutes les requêtes d’un travail partagent l’`id` du travail ; `index` compte à partir de 1 sur les étiquettes envoyées et `total` est leur nombre, si bien qu’un récepteur qui remplit une planche peut rassembler les étiquettes d’un travail sans jamais en attendre une qui ne viendra pas. À 300 étiquettes par minute et par lieu, le travail **ralentit** et attend la minute suivante au lieu d’échouer ; un long travail peut donc durer quelques minutes.

C’est à votre récepteur de décider quelle imprimante prend quelle étiquette, d’après le contenu : `kind` (conteneur, objet, lieu), `details.place_kind` et `details.compartment_of` (une étagère, ses compartiments) ou tout ce qui est dans `params`. Kept a un webhook par lieu, pas un par imprimante.

- **Une étiquette que le récepteur refuse** (une erreur HTTP) n’arrête pas les autres.
- **Une étiquette qui ne peut pas être envoyée du tout** (pas de connexion, pas de réponse à temps, une adresse privée) arrête les suivantes : elles ne sont pas tentées, car elles rencontreraient la même chose.
- Une étiquette que la personne ne peut pas voir, une qui est dans la corbeille ou dans un autre lieu, et un objet qui n’a pas encore d’ID court ne sont ni envoyés ni numérotés ; les autres le sont. Ils sont nommés aussitôt dans la réponse du travail. Dans un test, un lieu sans ID court n’est pas envoyé non plus : un test ne change rien, il n’en donne donc pas.
- Chaque étiquette prise par le récepteur est marquée comme imprimée (pas pour un test) et consignée juste après son envoi, une ligne d’historique chacune. Un lieu sans ID court en reçoit un quand son étiquette est envoyée.

Si certaines étiquettes n’ont pas été prises, la feuille reste ouverte et indique « 7 sur 10 imprimées », avec celles qui ne l’ont pas été et pourquoi. **Renvoyer celles qui ne sont pas imprimées** envoie exactement celles-ci, comme une nouvelle impression. **Imprimer dans le navigateur à la place** ouvre le générateur de planches avec la même liste ; il imprime un seul type par planche, le contenu d’un lieu y va donc sous forme de ses objets.

## Imprimer par l’API

Un jeton personnel avec accès en écriture peut imprimer sans l’application. Créez-en un dans **Paramètres → Connexions** ; l’appel a besoin de l’identifiant du lieu :

```
POST /api/v1/locations/<location id>/label-webhook/print
Authorization: Bearer kpt_…
Idempotency-Key: print-drill-1
Content-Type: application/json

{ "target": { "kind": "thing", "id": "<thing id>" }, "copies": 2 }
```

`kind` vaut `thing` (un contenant est un objet) ou `place` ; `copies` est facultatif, de 1 à 99, et vaut 1 par défaut ; `test: true` l’envoie comme test (rien n’est marqué comme imprimé). La réponse est `{"ok": true, "status": 200}`, où `status` est ce que votre récepteur a répondu. Si l’étiquette est partie mais que Kept n’a pas pu écrire sa ligne d’historique, la réponse porte en plus `"auditRecorded": false` ; l’étiquette a été envoyée, et une répétition avec la même clé envoie de nouveau, avec le même `Kept-Delivery`.

Envoyez une `Idempotency-Key` : une répétition de la même requête avec la même clé, une fois la première répondue, reçoit la réponse de la première, avec `Idempotent-Replayed: true`, et n’envoie pas une seconde étiquette ni n’écrit une seconde ligne d’historique ([idempotence](/developers/api/#idempotency)). Une répétition qui arrive pendant que la première attend encore votre récepteur peut envoyer une seconde étiquette ; les deux envois portent le même `Kept-Delivery`, si bien qu’un récepteur qui écarte une livraison déjà acceptée n’imprime qu’une fois. Sans clé, chaque appel imprime, chacun avec son propre `Kept-Delivery`.

| Réponse | Signification |
|---|---|
| `403` | L’utilisateur du jeton n’a pas le droit d’imprimer des étiquettes dans ce lieu (pas de `labels.use`) |
| `404` | Le lieu n’a pas de webhook d’étiquettes, ou l’objet ou l’emplacement n’est pas de ceux que vous pouvez voir |
| `409 conflict` | Le webhook enregistré est inutilisable : il ne correspond plus à sa copie scellée, ou ce serveur ne peut pas l’ouvrir. Un propriétaire ou un administrateur l’enregistre de nouveau dans l’application, ou le supprime |
| `409 label_code_pending` | L’étiquette n’a pas encore d’ID court |
| `429` | Plus de 300 étiquettes par minute dans ce lieu |
| `502 webhook_failed` | Le récepteur ne l’a pas pris. `reason` vaut `timeout`, `network`, `private_address`, `redirect_refused` ou `http_<status>` |

Un jeton ne peut ni lire ni modifier les réglages du webhook : cela se fait dans l’application, par un propriétaire ou un administrateur.

### Plusieurs étiquettes en un appel

```
POST /api/v1/locations/<location id>/label-webhook/print-many
Authorization: Bearer kpt_…
Idempotency-Key: print-shelf-1
Content-Type: application/json

{ "targets": [ { "kind": "thing", "id": "<thing id>" }, { "kind": "place", "id": "<place id>" } ],
  "copies": 1 }
```

De 1 à 500 cibles, dans l’ordre d’impression, les mêmes `copies` (et éventuellement `test`) pour toutes. À la place de `targets`, vous pouvez nommer une `source` que le serveur liste lui-même : `{"type": "contents", "root": {"kind": "place", "id": "<id>"}, "which": "unprinted", "depth": "all", "self": false}` (ce qu’imprime **Étiqueter tout ici** ; `root.kind` vaut `place` ou `container`) ou `{"type": "compartments", "placeId": "<id>", "self": true}` (les compartiments d’un meuble dans l’ordre de numérotation, avec `self` sa propre étiquette en premier). L’appel vérifie chaque cible en tant qu’appelant, crée le travail et répond aussitôt `202` ; rien n’est envoyé depuis l’appel :

```json
{ "printJobId": "…", "total": 1,
  "notSendable": [ { "kind": "place", "id": "…", "status": "failed", "error": "not_found" } ] }
```

`total` est le nombre d’étiquettes que le travail envoie ; `notSendable` nomme les cibles qu’il n’enverra jamais : `failed` avec `not_found` ou `label_code_pending`, ou `skipped` avec `needs_label_code` (un test d’un lieu sans ID court). Elles ne sont jamais numérotées. Plus de 500 étiquettes donne `400`. L’`Idempotency-Key` couvre tout l’appel : la même clé renvoie le même travail (`Idempotent-Replayed: true`) et n’envoie rien deux fois. Suivez le travail avec :

```
GET /api/v1/locations/<location id>/label-webhook/print-jobs/<printJobId>
```

```json
{ "id": "…", "status": "running", "test": false, "copies": 1, "total": 40, "processed": 12,
  "results": [ { "kind": "thing", "id": "…", "index": 1, "status": "sent", "receiverStatus": 200 },
               { "kind": "place", "id": "…", "index": 2, "status": "rejected", "receiverStatus": 500, "error": "http_500" } ],
  "error": null, "createdAt": "…", "finishedAt": null }
```

Le `status` du travail est `queued`, `running`, `done` ou `failed` (`error` dit pourquoi, par exemple `webhook_unusable`). `results` a une entrée par cible, dans l’ordre demandé : `status` vaut `pending`, `sending`, `sent`, `rejected` (votre récepteur a répondu par une erreur HTTP), `failed` (non envoyée : `error` vaut `not_found`, `label_code_pending`, `timeout`, `network`, `private_address` ou `redirect_refused`) ou `skipped` (non tentée : une étiquette précédente n’a pas pu être envoyée, ou `needs_label_code`) ; `index` est le numéro de l’étiquette dans le travail et `shortCode` le code qu’un lieu a reçu. `processed` compte les étiquettes traitées. La `Kept-Delivery` de chaque étiquette est dérivée de la clé. Si Kept redémarre, le travail reprend à la première étiquette sans réponse ; celle qui était en cours d’envoi à ce moment-là peut partir une seconde fois avec la même `Kept-Delivery`, qu’un récepteur qui écarte une livraison déjà prise n’imprime qu’une fois. Lire un travail demande l’accès en lecture, en créer un l’accès en écriture, et seuls les membres du lieu le voient. Un jeton ne peut pas lister ce que le contenu d’un lieu imprimerait : cela revient à l’app.

## Adresses sur votre propre réseau

Kept refuse d’envoyer vers des adresses privées (comme `192.168.x.x`). Pour un récepteur sur votre propre réseau, un administrateur d’instance les autorise dans **Administration → Inscription** (**Autoriser les adresses privées**). Le même interrupteur permet à un fournisseur d’IA, à une importation Homebox, à une connexion OIDC et à tout autre webhook d’atteindre ce réseau : activez-le en sachant qui peut les ajouter. Voir le [modèle de sécurité](/fr/admin/security-model/#requêtes-sortantes-ssrf).

## En cas de problème

- **« Les réglages enregistrés doivent être enregistrés de nouveau ».** Le webhook enregistré est illisible : sa ligne a été modifiée en dehors de Kept, ou ce serveur ne peut pas l’ouvrir, ce qui arrive après une restauration de la base sans la clé secrète (`KEPT_SECRET_KEY`) et quand cette clé a été perdue ou changée. L’envoi s’arrête et **Imprimer** revient à l’impression du navigateur, jusqu’à ce qu’un propriétaire ou un administrateur ouvre **Paramètres du lieu → Webhook d’étiquettes** et choisisse **Enregistrer de nouveau le webhook** ou **Retirer le webhook**. Le secret enregistré et les paramètres ne sont pas conservés : saisissez-les de nouveau.
- **Kept refuse l’adresse parce qu’elle est privée.** Voir ci-dessus.
- **Le test fonctionne, une impression non.** Une impression envoie les données d’un vrai objet : cherchez dans les journaux du récepteur l’identifiant de `Kept-Delivery`.
