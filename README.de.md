<div align="center">

<img src="docs/assets/codexlink-hero.jpg" alt="CodexLink — Dein lokaler Agent in der Hosentasche, mit eigenem /telegram-Menü" width="100%" />

# CodexLink

**Dein lokaler Codex-Agent in der Hosentasche — direkt über Telegram verbunden, ohne versteckte Zweit-Sitzung.**

[![MIT License](https://img.shields.io/badge/Lizenz-MIT-2563EB.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/Node-20%2B-10B981.svg)](package.json)
[![Plattform: Windows](https://img.shields.io/badge/Plattform-Windows-0EA5E9.svg)](#voraussetzungen--lizenz)
[![Powered by BLUN](https://img.shields.io/badge/Powered%20by-BLUN-22D3EE.svg)](https://blun.ai)

[English](README.md) · **Deutsch** · [Telegram-Plugin-Referenz](telegram-plugin/README.md)

</div>

---

## Warum CodexLink?

**CodexLink** ist der Open-Source-Starter von BLUN, der **genau eine echte, sichtbare lokale Codex-CLI-Sitzung** mit einer optionalen, seriellen Telegram-Brücke verbindet.

Statt eines versteckten Antwort-Bots oder fremder Cloud-Zwischenspeicher bleibt alles vollständig auf deinem eigenen Rechner:

- **Eine sichtbare Sitzung:** Telegram-Nachrichten landen direkt in genau dem laufenden Gespräch, das du in deinem Terminal siehst.
- **Eigenes `/telegram`-Menü direkt im Terminal:** Bot-Token sicher hinterlegen, Direktchats und Gruppen freigeben oder entfernen, neu verbinden und die Brücke neu starten — alles direkt in Codex, ohne Konfigurationsdateien von Hand zu bearbeiten.
- **Lokale serielle Warteschlange:** Laufende Arbeit wird nicht mitten im Schritt abgebrochen; neue Nachrichten warten sauber, bis die sichtbare Sitzung frei ist (dringende Eskalationen können vorziehen).
- **Lokal und transparent geschützt:** Bot-Tokens aus dem Menü werden unter Windows per DPAPI für den aktuellen Windows-Benutzer verschlüsselt (`telegram-menu.json`) und niemals als Chat-Befehl oder im Gesprächsverlauf gespeichert.
- **Bereit für mehrere Profile:** Über eigene lokale Profile (`--profile <name>`) laufen mehrere Operatoren sauber getrennt auf demselben Rechner.

---

## Architektur auf einen Blick

```mermaid
flowchart LR
    TG["Telegram-App\n(Direktchat / freigegebene Gruppe)"] <-->|"Bot API\n(nur erlaubte IDs)"| SIDECARS["Lokale Nebenprozesse\npoller · dispatcher · responder"]
    SIDECARS <-->|"Serielle Warteschlange\n(.codex/channels/)"| BRIDGE["Lokaler App-Server\nws://127.0.0.1:<port>"]
    BRIDGE <-->|"Eine sichtbare Sitzung"| TUI["CodexLink TUI\n(codexlink-tui.exe / codex)"]
    TUI -->|"/telegram-Menü\n(rein lokal)"| HELPER["codexlink-telegram.ps1\nDPAPI-Token + telegram-menu.json"]
    HELPER -.->|"Prüfen & neu starten"| SIDECARS
```

> **Was CodexLink bewusst NICHT tut:** keine versteckte Schatten-Sitzung, kein autonomer Cloud-Bot im Hintergrund und keine internen Firmen-Profile im öffentlichen Paket.

---

## Schnellstart: Das neue `/telegram`-Menü (Empfohlen)

Das optionale Windows-Frontend ergänzt das lokale Kommando **`/telegram`** direkt im Befehlswähler von Codex. Da das Paket die Quell-Patches statt einer vorgebauten `.exe` ausliefert, baust du das Frontend (`bin/codexlink-tui.exe`) **einmalig** gegen die festgepinnte Codex-Version (`rust-v0.172.0`):

### 1. Lokales Frontend einmalig bauen

Voraussetzungen: Git, Node.js 20+, ein installiertes `codex`-CLI, Rust-Toolchain `1.99.1`, MSVC Build Tools und das Windows SDK.

```powershell
# 1. Festgepinnten Codex-Quellstand klonen (bleibt unverändert)
git clone --depth 1 --branch rust-v0.172.0 https://github.com/openai/codex.git ..\codex-0172
rustup toolchain install 1.99.1 --profile minimal

# 2. Abhängigkeiten installieren und Menü-Tests prüfen
npm ci --ignore-scripts
node --test tests/telegram-menu.test.mjs tests/telegram-delivery.test.mjs

# 3. Patch prüfen und bin/codexlink-tui.exe bauen (isoliertes Worktree, dein normales codex bleibt unberührt)
.\build-telegram-tui.ps1 -Source ..\codex-0172 -CheckOnly
.\build-telegram-tui.ps1 -Source ..\codex-0172

# 4. CodexLink starten
node bin/blun-codex.js
```

> **Global über GitHub/npm installiert?** Dann reicht der eingebaute Befehl:
> ```powershell
> codexlink build-telegram ..\codex-0172 --check-only
> codexlink build-telegram ..\codex-0172
> codexlink
> ```
> **Windows-Tipp:** Nutze einen kurzen Cargo-Cache-Pfad (z. B. nahe am Laufwerksstamm), damit tiefe V8-Pfade nicht an Windows-Pfadlängen scheitern. Lass `bin/codexlink-telegram.ps1` neben `bin/codexlink-tui.exe` liegen. Nach einer Neuinstallation von CodexLink einmal neu bauen.

### 2. Bot in 60 Sekunden verbinden

1. CodexLink starten (`codexlink` oder `codexlink --profile <name>`).
2. Im Terminal **`/telegram`** eingeben (Pfeiltasten + `Enter`, Abbruch mit `Esc`).
3. **1. Bot-Token einrichten oder ersetzen** wählen und den BotFather-Token im maskierten lokalen Feld eingeben (Tokens niemals in den Chat einfügen!).
4. **2. Direktchats verwalten** (positive Benutzer-ID) und/oder **3. Gruppe hinzufügen** (negative Gruppen-ID) wählen.
5. **6. Telegram-Brücke neu starten** wählen — fertig! Codex muss dafür **nicht** neu gestartet werden.

Beim nächsten Start — auch bei `codexlink resume` und `codexlink resume --last` — prüft CodexLink dein konfiguriertes Profil automatisch und stellt sicher, dass die Brücke läuft. Mit `--telegram off` startest du jederzeit ohne Telegram.

---

## Alle Punkte im `/telegram`-Menü

```text
Telegram

  1. Bot-Token einrichten oder ersetzen
> 2. Direktchats verwalten
  3. Gruppe hinzufügen
  4. Gruppe entfernen
  5. Neu verbinden
  6. Telegram-Brücke neu starten

enter auswählen · esc zurück
```

| # | Menüpunkt | Funktion |
|---|---|---|
| **1** | **Bot-Token einrichten oder ersetzen** | Öffnet eine maskierte lokale Eingabe (`Read-Host -AsSecureString`), prüft das Token-Format und speichert den Token für den aktuellen Windows-Benutzer geschützt (DPAPI) in `telegram-menu.json`. Ein Ersatz-Token muss zur selben Bot-ID gehören (für einen anderen Bot bitte ein eigenes `--profile` nutzen). |
| **2** | **Direktchats verwalten** | Zeigt erlaubte Direktchat-IDs (positive Zahlen). Eine neue ID wird freigegeben; eine bereits erlaubte ID fragt gezielt nach dem Entfernen. Eine leere Liste sperrt alle Chats. |
| **3** | **Gruppe hinzufügen** | Fügt eine negative Telegram-Gruppen-ID (z. B. `-1001234567890`) nach ausdrücklicher Bestätigung zur Freigabeliste hinzu. |
| **4** | **Gruppe entfernen** | Entfernt eine Gruppen-ID aus der Freigabeliste. Stoppt die weitere Zustellung, ohne vorhandene lokale Protokolle zu löschen. |
| **5** | **Neu verbinden** | Prüft den konfigurierten Bot bei Telegram und startet fehlende Nebenprozesse (`poller`, `dispatcher`, `responder`). |
| **6** | **Telegram-Brücke neu starten** | Startet alle geprüften Brückenprozesse des Profils sauber neu, damit Änderungen an Token oder Freigaben sofort greifen. |

### Sprache im Menü (Deutsch & Englisch)

Das native `/telegram`-Menü ermittelt seine Sprache einmal beim Start in dieser Reihenfolge:

1. `ui_locale` in `$BLUN_HOME/tui.toml` (Standard `~/.blun/tui.toml`), sofern nicht leer oder `auto`
2. Umgebungsvariable `CODEXLINK_LANGUAGE`
3. Windows-Anzeigesprache (`GetUserDefaultUILanguage`)
4. Rückfall: **Englisch** (aktuell verfügbar: **Deutsch** und **Englisch**; die getrennten PowerShell-Rückfragen sind derzeit auf Englisch).

### Sichere Voreinstellungen für Menü-Profile

Profile, die über `/telegram` verwaltet werden (`telegram-menu.json`, `CODEXLINK_MENU=1`), gelten bewusst mit engen, klaren Schutzgrenzen:

- **Gruppenzustellung:** ausschließlich `mentions` (nur bei direkter Ansprache).
- **Team-Relay:** `off` (kein automatisches Teilen zwischen Profilen).
- **Mnemo-Synchronisierung:** `off` (`BLUN_MNEMO_SYNC_ENABLED=0`, `BLUN_MNEMO_TELEGRAM_CAPTURE_ENABLED=0`).
- **Trennung von Altprofilen:** Bestehende Profile mit Klartext-Token in `.env` werden nicht still migriert — bitte sauber getrennt halten und für das neue Menü ein frisches Profil verwenden.

### Sichere Antwort-Zuordnung & Zustellquittungen

Menü-Profile prüfen jede Antwort, bevor sie an Telegram zurückgesendet wird:

- **Prüfung nach Zug-ID & Eingabe-ID:** Antworten werden über ihre Codex-Turn-ID (zufällige Kennung ohne Chat-ID oder Nachrichtentext) zugeordnet und gegen die ursprüngliche Eingabe-ID am lokalen App-Server gegengeprüft.
- **Kein Vermischen mit lokalen Eingaben:** Wer während eines Telegram-Zugs lokal `Enter` drückt, stellt seinen lokalen Entwurf sauber für einen eigenen Zug an; landen lokale und Telegram-Eingabe doch im selben Zug, bleibt die Antwort lokal. Bei einer kurzen Abfragestörung wartet die Brücke, statt das Ziel zu raten.
- **Kein blindes Doppelsenden:** Vor dem Senden prüft die Brücke die Chat-Freigabe erneut. Ein Verbindungsfehler *vor* dem Versand darf wiederholen; fehlt eine klare Telegram-Quittung *nach* dem Versand, wird die Nachricht als unbestätigt markiert statt blind doppelt gesendet (`codexlink telegram-doctor` zeigt die Zähler an). Das Entfernen eines Chats sperrt sofort; ein Profilwechsel übernimmt keine offenen Nachrichten.

---

## Installation & klassische Einrichtung (ohne Quellbau)

```powershell
# Aus GitHub installieren
npm install -g github:Maykbiletti/codexlink

# Oder über npm (sobald veröffentlicht)
npm install -g @blunking/codexlink
```

Wenn du ohne das optionale native `/telegram`-Frontend arbeitest, nutzt du die klassische geführte Einrichtung:

```powershell
blun-codex telegram-plugin          # Geführte Einrichtung + Telegram-Modus starten
blun-codex telegram-setup           # Chat oder Gruppe erneut koppeln
blun-codex install --profile name   # Einrichten, prüfen, reparieren und starten
blun-codex repair --profile name    # Laufzeit reparieren ohne neues Fenster
blun-codex telegram-status          # Warteschlange und Brückenstatus anzeigen
blun-codex telegram-doctor --fix    # Diagnose & automatische Bereinigung
```

> `codexlink` und `blun-codex` sind identische Befehle (`bin/blun-codex.js`).

---

## Datenschutz, Sicherheit & volle Erklärbarkeit

- **Geschützter Token:** Im `/telegram`-Menü wird der Bot-Token lokal über Windows DPAPI (`ConvertFrom-SecureString`) für den aktuellen Windows-Benutzer verschlüsselt in `<stateDir>/telegram-menu.json` abgelegt, erst zur Laufzeit an die lokale Brücke übergeben und nie in den Chat geschrieben.
- **Strenge Freigabeliste (Fail-Closed):** Eine leere `chats`-Liste blockiert sämtliche Chats. Ungültige Konfigurationsdateien, Symlinks/Reparse-Points auf `telegram-menu.json` oder abweichende Token-Revisionen sperren die Brücke sofort ab.
- **Klare Datenwege:** Daten verlassen deinen Rechner ausschließlich Richtung Telegram Bot API (nur wenn Telegram von dir aktiviert wurde) und zu deinem eingerichteten Codex-Modellanbieter. Bei Menü-Profilen sind Team-Relay und Mnemo-Sync standardmäßig aus.
- **Geprüfte Prozesskontrolle:** Jeder Nebenprozess schreibt eine `.meta.json` neben seine `.pid`-Datei; Neustarts beenden Prozesse nur nach geprüfter Zuordnung von PID, Skriptpfad, Profilname und Zustandsordner.
- **Speicherorte & Löschweg:**
  - Startdaten: `%USERPROFILE%\.codex\runtimes\<profil>\`
  - Telegram-Einstellungen, Warteschlange & Verlauf: `%USERPROFILE%\.codex\channels\telegram-<profil>\` (`telegram-menu.json`, `state.json`, `inbox.jsonl`, `outbox.jsonl`, `activity.log`)
  - Das Entfernen einer Chat-ID in `/telegram` stoppt sofort jede weitere Zustellung für diesen Chat; zum vollständigen Löschen lokaler Protokolle und Einstellungen entfernst du einfach den lokalen Profilordner unter `%USERPROFILE%\.codex\channels\telegram-<profil>\`.

---

## Häufige Fragen & schnelle Hilfe

- **`Conflict: terminated by other getUpdates request`:** Derselbe Bot-Token wird noch von einem älteren Fenster abgefragt. Alle alten CodexLink-Fenster für diesen Bot schließen und genau eine aktive Sitzung starten.
- **`This profile already has an open window`:** Das Profil läuft bereits — `/telegram` direkt im offenen Fenster verwenden oder das alte Fenster schließen.
- **`This profile uses legacy Telegram settings`:** Das Profil nutzt noch eine `.env`-Datei. Für das neue `/telegram`-Menü ein frisches Profil (`--profile <name>`) verwenden.
- **Brücke hängt oder startet unvollständig:** `codexlink repair --profile <name>` ausführen oder im `/telegram`-Menü Punkt **6. Telegram-Brücke neu starten** wählen.

---

## Voraussetzungen & Lizenz

- **System:** Windows 10 / 11 mit Windows PowerShell
- **Laufzeit:** Node.js 20+ und ein funktionierendes `codex`-CLI im `PATH`
- **Optional (nur für den einmaligen Bau des nativen `/telegram`-Frontends):** Git, Rust `1.99.1`, MSVC Build Tools, Windows SDK und ein sauberer Checkout von Codex `rust-v0.172.0`
- **Telegram:** Ein eigener Bot-Token von `@BotFather` (nur bei Nutzung des Telegram-Modus)

Veröffentlicht unter der [MIT-Lizenz](LICENSE). Bei Weitergabe selbst gebauter Binärdateien aus den Quell-Patches bitte die Upstream-Lizenzen und Hinweise von Codex beibehalten.
