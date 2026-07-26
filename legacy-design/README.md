# Legacy Design — Sicherung vor dem UI/UX-Redesign

Diese Sicherung wurde am 2026-07-26 erstellt, bevor mit dem Redesign der
Forddamm-Rechnungen-App begonnen wurde. Sie dokumentiert den Design-Stand
**vor** jeder optischen Änderung. Funktional hat sich zu diesem Zeitpunkt
nichts geändert — der letzte funktionale Commit war
`5637341 Artikel: direkte Texteingabe wenn kein Artikelstamm vorhanden`,
danach kam nur noch ein Aufräum-Commit (`.gitignore`).

## Woher die Daten stammen

- **Commit:** `29c0c5eb4093f9bc5a77aa842d7f317ca8c3a2cd`
- **Tag:** `design-legacy` (annotiert, zeigt auf obigen Commit)
- **Branch:** `design-legacy` (zeigt auf denselben Commit, für schnellen Checkout)
- **Redesign-Arbeit läuft auf:** Branch `redesign` (niemals auf `main`)

## Was hier gesichert wurde

| Ordner/Datei | Inhalt | Quelle |
|---|---|---|
| `original-styles/style.css` | komplettes altes Stylesheet (690 Zeilen) | `public/style.css` |
| `original-styles/app.js` | Client-JS (Sidebar-Toggle, Formular-Logik etc.) | `public/app.js` |
| `original-views/` | alle 23 EJS-Templates (Layout, Dashboard, Rechnungen, Kunden, Artikel, Einkauf, Tageskasse, Übersicht, Mitarbeiter, Angebote, Login/Passwort) | `views/` |
| `screens/*.html` | 5 statische, eigenständig im Browser öffenbare HTML-Snapshots der wichtigsten Screens im alten Design, mit **Dummy-Daten** (keine echten Kunden/Rechnungen) | manuell aus den EJS-Templates + `style.css` nachgebaut |
| `screens/assets/` | Kopie von `style.css`/`app.js`, die die Snapshots referenzieren | `public/` |

### Warum Dummy-Daten statt echter Screenshots?

Ein Live-Rendering der echten Seiten hätte entweder eine laufende Server-Instanz
mit echten Kundendaten (aus `data/forddamm.db`, enthält reale Rechnungen/Kunden)
oder die Turso-Cloud-DB erfordert (letztere war beim Sichern nicht erreichbar,
502-Fehler). Um keine echten Kundendaten in die Git-Historie/GitHub zu bringen
(aus demselben Grund wurde `Rechnungen/` mit den echten PDF-Rechnungen von Git
ausgeschlossen), wurden die Snapshots mit erfundenen Beispieldaten
("Musterfirma GmbH", "Bäckerei Musterbrot" etc.) gebaut — Markup und CSS-Klassen
sind 1:1 aus den echten Templates übernommen, nur die Inhalte sind fiktiv.

### Screens

1. `dashboard.html` — Dashboard mit Kennzahlen, Gesamtübersicht, USt-Übersicht
2. `rechnungen-uebersicht.html` — Rechnungsliste mit Filterleiste (Jahr/Quartal/Monat/Status), Tabelle
3. `rechnung-ansehen.html` — Einzelne Rechnung inkl. der `invoice-preview`-Druckvorschau
4. `rechnung-neu.html` — Formular zum Anlegen/Bearbeiten einer Rechnung
5. `kunden.html` — Kundenliste

**Öffnen:** Datei im Browser öffnen, z. B.:
```
open legacy-design/screens/dashboard.html
```
(funktioniert offline, ohne laufenden Server — referenziert nur `assets/style.css` und `assets/app.js` relativ.)

## Wichtig: PDF-Ausgabe ist getrennt

Die echte PDF-Rechnung wird **nicht** über `views/invoices/view.ejs`/CSS erzeugt,
sondern serverseitig über `pdfkit` (siehe `services/`). Die `invoice-preview`-Klasse
in `rechnung-ansehen.html` ist nur eine HTML-Vorschau im Browser, die dem PDF
optisch ähnelt, aber ein eigenständiges Template ist. Das Redesign des App-UIs
darf diese PDF-Generierung nicht berühren — Details dazu in der Phase-1-Analyse.

## Rollback: So kommst du komplett zurück zum alten Design

**Option A — nur anschauen, ohne etwas zu verändern** (empfohlen zum Vergleichen):
```bash
git checkout design-legacy
# ... anschauen ...
git checkout redesign   # zurück zur Redesign-Arbeit
```

**Option B — den Redesign-Branch verwerfen und komplett zum alten Stand zurück:**
```bash
git checkout main
git reset --hard design-legacy
```
⚠️ Das setzt `main` hart zurück. Nur ausführen, wenn alle Redesign-Änderungen
verworfen werden sollen.

**Option C — dauerhaft auf dem alten Design bleiben, Redesign nur als Option:**
```bash
git checkout main     # main wurde vom Redesign nie berührt, ist immer der alte Stand
```
Solange auf `main` nicht gemerged wird, bleibt `main` automatisch der alte Stand.

**Option D — einzelne alte Werte nachschlagen, ohne Git:**
Einfach in `legacy-design/original-styles/style.css` bzw.
`legacy-design/original-views/` nachsehen.
