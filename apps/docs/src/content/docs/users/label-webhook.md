---
title: Label webhook
description: "Send a label to a print service of your own instead of printing in the browser: setting it up, what Kept sends, how it is signed, and printing through the API."
---

A **label webhook** makes **Print** on a label send that label to an address you run, such as a
print bridge, a small service in front of a printer, or an automation in n8n. Kept doesn't
talk to the printer itself and doesn't draw the label: it posts the label's data, and your receiver
decides the layout and the printer.

A location has at most one. Once it has one, **Print** on a label no longer opens the browser's
print dialog: it asks for the number of copies and sends the label to the webhook. **Print in browser
instead** in the same dialog still gives you the old way. The places that print several labels at once
use it too: see [Printing several labels](#printing-several-labels). Without a label webhook,
nothing changes.

Optional: only if you want labels printed by something else than the browser.

## Set it up

An owner or admin of the location: **Location settings → Label webhook**, then **Set up a webhook**.

| Field | What it is |
|---|---|
| **Webhook address** | Required. Where Kept sends the label, such as `https://labels.example.com/print`. `http` or `https`, up to 500 characters, no `#fragment`. |
| **Header name** | Optional. The header the secret travels in, such as `Authorization`. Letters, digits and hyphens, starting with a letter. Not a name HTTP or Kept uses itself, such as `Host`, `Cookie`, `Content-*`, `Proxy-*` or `Kept-*`. |
| **Secret** | Optional. Sent in the header above, and used to sign every request. Printable characters, at most 512; spaces only inside, none at the start or end. For an `Authorization` header enter the whole value, such as `Bearer abc123`. |
| **Parameters** | Optional. Up to 20 name and value pairs, sent in every request as `params`: a printer name, a label size, anything your receiver wants. Names are letters, digits and `_ . -`; a value is up to 200 characters. |

**Test webhook** sends a sample label to the saved address and shows the status the receiver
answered with. The sample is a real `label.print` request with invented data (a "Cordless drill" in
"Home"). It is marked as a test, with `test: true` in the body and a `Kept-Test: true` header: a
receiver that honours the mark simulates and prints nothing, one that doesn't **may really print a
label**. Up to six tests a minute.

## Signing and authentication are optional

Only the address is required. What Kept sends depends on what you filled in:

| Header name | Secret | Kept sends |
|---|---|---|
| set | set | The secret in that header, and `Kept-Signature` |
| empty | set | `Kept-Signature` only |
| set | empty | Nothing extra: a header with no secret in it is never sent |
| empty | empty | Nothing extra |

With no secret, a request goes out **unsigned and without any authentication**, and the settings
page says so. Anyone who learns the address could then post to it, so use a secret unless the
receiver sits on a network only you reach.

`Kept-Signature` is checked the way [every webhook's](/users/webhooks/#checking-the-signature) is:
`t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<body>">`. Every request also carries `Content-Type:
application/json`, `Kept-Event: label.print` and a `Kept-Delivery` id that is the same for a request sent
with the same `Idempotency-Key` and fresh for every other send, so a receiver that has already
taken a delivery can drop its repeat.

The secret is stored sealed, never shown again and never written to a log or the activity history.
Leave the field empty to keep the saved secret, or **Remove secret** to clear it.

**Changing the address or the header name drops the saved secret**, unless you type a new one with
the change. A secret is never sent on to a different receiver than the one you gave it for.

## What Kept sends

One POST per print, as JSON. A thing and a container have the same shape, a container with
`details.contents`; a place has its own `details`.

| Field | Meaning |
|---|---|
| `event` | Always `label.print` |
| `kind` | `thing`, `container` or `place` |
| `id` | The id of the thing or place |
| `short_code` | Its [short ID](/users/short-ids/), such as `K7D2QX` |
| `label_url` | What the label's QR code opens: `<your Kept address>/l/<short_code>` |
| `url` | The thing's or place's page in Kept |
| `own_codes` | Your own codes on it, alphabetical; empty if none |
| `name` | Its name |
| `path` | Where it is: the location's name first, then the places and containers above it |
| `location` | `id` and `name` of the location |
| `copies` | How many to print, 1 to 99 |
| `job` | The print job this label belongs to: `id`, `index` (from 1) and `total`. A single print is 1 of 1. See [Printing several labels](#printing-several-labels) |
| `test` | `true` if the person chose **Send as test** (and for **Test webhook**), `false` for a real print. A test also carries the header `Kept-Test: true` |
| `params` | The parameters you set, as they are; `{}` if none |
| `sent_at` | When Kept sent it, ISO 8601 in UTC |
| `quantity` | Things and containers only |
| `details` | See below |

`details` of a **thing** or **container**: `type`, `brand`, `model`, `serial` and `condition` (text
or `null`), `lifecycle` (such as `in_use`), `container` (`true` for a container), `tags` (names) and
`purchase`, which is `null` or holds only `purchased_on` (a date, or `null`). A **container** also has
`contents`, the number of things directly in it. `details` of a **place**: `place_kind`, `compartment_of`, `children`
(its direct sub-places) and `things` (things lying directly in it). `compartment_of` is `null`, or for a
compartment of a piece of furniture (a cube of a shelf unit) holds `short_code` and `name` of that
furniture, so a receiver can tell the furniture, its compartments and any other place apart.

**What is never sent:** notes, prices, receipts and files, photos, and anything of a thing that
isn't listed here. Kept picks fields from a fixed list; it doesn't forward the record.

A thing:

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

A container (a box, a drawer unit) has `"kind": "container"`, `"container": true` and one more
field in `details`:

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

A place:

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

## Printing

**Print** on a label (a thing's or container's label, a place's label, a moving box) opens **Print
label**. Choose the number of copies, 1 to 99, and **Print**. Kept sends the label and the dialog
closes with a message; if something went wrong it stays open, says what, and offers **Try again**.
Everyone who may print labels in the location can use it. It needs the **Labels** module to be on.

- **Your receiver answered 2xx.** The label counts as printed, the same as **Printed OK?** does for
  a sheet: the first time is kept.
- **Anything else.** A refusal, a redirect (Kept doesn't follow redirects), no answer within 10
  seconds or an address it can't reach, shows as "The printer didn't take the label", with the
  status your receiver answered when there was one. Kept never shows what the receiver wrote back.
  The label stays unprinted.
- **No retry.** Kept sends once per click. A failed print isn't queued; press **Try again**.
- **Send as test.** The switch in the print sheet sends the very same label, marked as a test (`test:
  true`, `Kept-Test: true`). Nothing is marked as printed and the activity history says it was a test.
  It counts against the limit like a print.
- **Limits.** At most 300 labels a minute per location; every label counts one, so printing ten is
  ten.
- **A label with no short ID yet** (one still being made) can't be sent. Try again in a moment.

Every print, and setting the webhook up, changing it and removing it, is in the activity history:
what was printed, how many copies and whether it went, never the address, a parameter or the
secret.

## Printing several labels

With a label webhook, the places that print more than one label send them to it too:

- **Print labels** on a selection in a list, also when it is a single thing.
- **Print their labels** on a piece of furniture's compartments. The furniture's own label comes
  first, a switch leaves it out.
- **Label everything here** on a place or a box: choose **which** labels (not printed yet, or all),
  **how far** (only what lies right there, or everything inside, places too) and whether the place's
  or box's own label comes first.

The sheet says how many labels before it sends, and takes the copies (1 to 99, for every label)
and **Send as test**. **Print** makes **one print job** on the server, of at most 500 labels, and
answers at once; the sheet shows how far it is ("12 of 40 sent"), and you can close it: the labels
keep going out. The server checks every label when the job is made, as you, then sends **one request
per label**, one after another, in the order shown: each is exactly what a single print of that label
sends, plus its `job`. All requests of one job share the job's `id`; `index` counts from 1 over the
labels that are sent and `total` is their number, so a receiver that fills a sheet can collect the
labels of one job and never waits for one that is not coming. At 300 labels a minute per location the
job **slows down** and waits for the next minute instead of failing, so a long job can take a few
minutes.

Which printer takes which label is for your receiver to decide, from the payload: `kind` (a
container, a thing, a place), `details.place_kind` and `details.compartment_of` (a shelf, its
compartments), or anything in `params`. Kept has one webhook per location, not one per printer.

- **A label the receiver refuses** (an HTTP error) doesn't stop the others.
- **A label that can't be sent at all** (no connection, no answer in time, a private address) stops
  the rest: they are not tried, because they would meet the same.
- A label the person may not see, one in the trash or in another location, and a thing with no short ID yet are not sent and not numbered; the others are. They are named in the job's answer at once. In a test, a place with no short ID is not sent either: a test changes nothing, so it gives none.
- Each label the receiver took is marked printed (not for a test) and audited right after it went, one history row each. A place with no short ID is given one when its label is sent.

When some labels were not taken, the sheet stays open and says "7 of 10 printed" with the ones that
weren't and why. **Send the unprinted again** sends exactly those, as a new print. **Print in browser
instead** opens the batch builder with the same list; it prints one kind a batch, so the contents of
a place go there as its things.

## Print through the API

A personal token with write access can print without the app. Make one in **Settings →
Connections**; the call needs the location's id:

```
POST /api/v1/locations/<location id>/label-webhook/print
Authorization: Bearer kpt_…
Idempotency-Key: print-drill-1
Content-Type: application/json

{ "target": { "kind": "thing", "id": "<thing id>" }, "copies": 2 }
```

`kind` is `thing` (a container is a thing) or `place`; `copies` is optional, 1 to 99, and defaults
to 1; `test: true` sends it as a test (nothing is marked printed). The answer is `{"ok": true, "status": 200}`, where `status` is what your receiver answered. If the label went out but Kept couldn't write its history row, the answer also has `"auditRecorded": false`; the label was sent, and a repeat with the same key sends again, with the same `Kept-Delivery`.

Send an `Idempotency-Key`: a repeat of the same request with the same key, once the first has
been answered, is answered from the first one, with `Idempotent-Replayed: true`, and neither sends
a second label nor writes a second history row ([idempotency](/developers/api/#idempotency)). A
repeat that arrives while the first is still waiting for your receiver can send a second label;
both sends carry the same `Kept-Delivery`, so a receiver that drops a delivery it has already taken
prints once. Without a key every call prints, each with its own `Kept-Delivery`.

| Answer | Meant |
|---|---|
| `403` | The token's user may not print labels in this location (no `labels.use`) |
| `404` | The location has no label webhook, or the thing or place isn't one you can see |
| `409 conflict` | The saved webhook can't be used: it no longer matches its sealed copy, or this server can't open it. An owner or admin saves it again in the app, or removes it |
| `409 label_code_pending` | The label has no short ID yet |
| `429` | More than 300 labels a minute in this location |
| `502 webhook_failed` | The receiver didn't take it. `reason` is `timeout`, `network`, `private_address`, `redirect_refused` or `http_<status>` |

A token can't read or change the webhook's settings: that is done in the app, by an owner or admin.

### Several labels in one call

```
POST /api/v1/locations/<location id>/label-webhook/print-many
Authorization: Bearer kpt_…
Idempotency-Key: print-shelf-1
Content-Type: application/json

{ "targets": [ { "kind": "thing", "id": "<thing id>" }, { "kind": "place", "id": "<place id>" } ],
  "copies": 1 }
```

One to 500 targets, in the order to print, the same `copies` (and optionally `test`) for all. Instead of
`targets` you can name a `source` the server lists itself: `{"type": "contents", "root": {"kind": "place", "id": "<id>"}, "which": "unprinted", "depth": "all", "self": false}` (what **Label everything here** prints; `root.kind` is `place` or
`container`) or `{"type": "compartments", "placeId": "<id>", "self": true}` (a piece of furniture's compartments in counting order, its own label first with `self`). The call checks every target as
the caller, makes the job and answers `202` at once; nothing is sent from the call:

```json
{ "printJobId": "…", "total": 1,
  "notSendable": [ { "kind": "place", "id": "…", "status": "failed", "error": "not_found" } ] }
```

`total` is the number of labels the job sends; `notSendable` names the targets it never will: `failed`
with `not_found` or `label_code_pending`, or `skipped` with `needs_label_code` (a test of a place with
no short ID). Those are never numbered. More than 500 labels is `400`. The `Idempotency-Key` covers
the whole call: the same key answers the same job (`Idempotent-Replayed: true`) and sends nothing
twice. Follow the job with:

```
GET /api/v1/locations/<location id>/label-webhook/print-jobs/<printJobId>
```

```json
{ "id": "…", "status": "running", "test": false, "copies": 1, "total": 40, "processed": 12,
  "results": [ { "kind": "thing", "id": "…", "index": 1, "status": "sent", "receiverStatus": 200 },
               { "kind": "place", "id": "…", "index": 2, "status": "rejected", "receiverStatus": 500, "error": "http_500" } ],
  "error": null, "createdAt": "…", "finishedAt": null }
```

The job's `status` is `queued`, `running`, `done` or `failed` (`error` says why, for example
`webhook_unusable`). `results` has one entry per target, in the order asked: `status` is `pending`,
`sending`, `sent`, `rejected` (your receiver answered with an HTTP error), `failed` (not sent: `error`
is `not_found`, `label_code_pending`, `timeout`, `network`, `private_address` or `redirect_refused`)
or `skipped` (not tried: an earlier label could not be sent, or `needs_label_code`); `index` is the
label's number in the job and `shortCode` the code a place was given. `processed` counts the labels
dealt with. Each label's `Kept-Delivery` is derived from the key. If Kept restarts, the job carries
on with the first label it has no answer for; one that was being sent at that moment may go out a
second time with the same `Kept-Delivery`, which a receiver that drops a delivery it has already
taken prints once. Reading a job needs read access, creating one write access, and only members of
the location see it. A token can't list what a place's contents would print: that is the app's.

## Addresses on your own network

Kept refuses to send to private addresses (such as `192.168.x.x`). For a receiver on your own
network, an instance admin allows them in **Admin → Sign-up** (**Allow private addresses**). The same
switch lets an AI provider, a Homebox import, an OIDC sign-in and every other webhook reach that
network, so turn it on knowing who can add those. See the
[security model](/admin/security-model/#outbound-requests-ssrf).

## If something is wrong

- **"Saved settings need to be saved again".** The saved webhook can't be read: its row was changed
  outside Kept, or this server can't open it, which happens after a database restore without the
  secret key (`KEPT_SECRET_KEY`) and when that key was lost or changed. Sending stops, and **Print**
  falls back to the browser's, until an owner or admin opens **Location settings → Label webhook**
  and either **Save the webhook again** or **Remove webhook**. The saved secret and parameters
  aren't kept: enter them again.
- **Kept refuses the address as private.** See above.
- **The test works, a print doesn't.** A print sends a real thing's data: check the receiver's logs
  for the id in `Kept-Delivery`.
