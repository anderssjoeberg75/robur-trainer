# ⚡ RoburTrainer

Fristående Windows-skrivbordsapp för inomhuscykling som kopplar ihop **Wahoo KICKR** (Bluetooth FTMS & Cycling Power), **Bluetooth-pulsmätare** och **[RoburformaAI](https://app.roburformaai.app)**.

![Träningspass & RoburformaAI-synk](docs/screenshots/robur_trainer_library.png)

![Live ERG- och motstånds-cockpit](docs/screenshots/robur_trainer_cockpit.png)

## Funktioner

- **Tvåvägssynk med `app.roburformaai.app`** via `RoburformaAI External REST API` (`/api/v1/external/...` med `hck_...`-nyckel):
  - Hämtar din **FTP**, **vikt**, **5 pulszoner (Z1–Z5)**, **dagsform/återhämtning** (HRV, Body Battery, vilopuls, sömn) samt dina **planerade cykelpass ur 14-dagarsplanen**.
  - Krypterar din API-nyckel lokalt på Windows med **DPAPI (`safeStorage`)**.
  - Skickar genomförda pass tillbaka till `POST /api/v1/external/activities` med komplett effekt-, NP-, TSS/IF-, pulszons-, `Pw:Hr`-pulsdrifts- och intervalltelemetri redo för RoburformaAI:s AI-coach.
- **Direkt Bluetooth-styrning (Windows 10/11 BLE):**
  - **Wahoo KICKR** via **BLE FTMS (`0x1826`)** (`Indoor Bike Data 0x2AD2` + `Fitness Machine Control Point 0x2AD9`) med automatisk fallback till **Cycling Power (`0x1818`)** och Wahoo ERG-protokoll.
  - **Pulsmätare** via **BLE Heart Rate Service (`0x180D` / `0x2A37`)** inklusive RR-intervallstöd.
  - Köad GATT-skrivhantering som förhindrar överlappande BLE-kommandon vid snabba wattväxlingar.
- **ERG-cockpit, Fri körning & Inbyggd Simulator:**
  - Växla sömlöst mellan **ERG-styrning (målwatt)** med `±1 %` / `±5 %` intensitetsbias och **Manuellt motstånd / lutning (Fri körning)**.
  - Inbyggd **fysik- och pulssimulator** för att testa pass och UI utan inkopplad trainer.
  - Importera **`.zwo`-pass** (Zwift Workout XML) och exportera genomförda pass som **1 Hz `.tcx`** (med watt, puls, kadens och distans för Garmin/Strava).

## Installation på Windows (.exe)

Ladda ner och kör installationsprogrammet **`RoburTrainer-Setup-1.0.0.exe`** direkt från **[GitHub Releases](https://github.com/anderssjoeberg75/robur-trainer/releases)**:

1. Kör **`RoburTrainer-Setup-1.0.0.exe`** och välj installationsmapp.
2. Installationsguiden (NSIS) installerar **RoburTrainer** som ett riktigt Windows-program med:
   - Genväg i **Start-menyn** och på **Skrivbordet**,
   - Egen appikon i aktivitetsfältet (`AppUserModelId`),
   - Single-instance-skydd och fullständig **Avinstallerare** under *Inställningar → Appar → Installerade appar*.

## Utveckling & Bygge från källkod (Windows)

```powershell
git clone https://github.com/anderssjoeberg75/robur-trainer.git
cd robur-trainer
npm install
npm test
npm run dist:win
```

Det färdiga installationsprogrammet skapas i `dist\RoburTrainer-Setup-1.0.0.exe` (och den uppackade appen i `dist\win-unpacked\RoburTrainer.exe`). Under utveckling kan du även köra `npm start`.

## Kortkommandon i Cockpit

| Tangent | Funktion |
|---|---|
| `Space` | Starta / Pausa passet |
| `Pil Upp` / `Pil Ner` | Höj / sänk ERG-intensitet (`±1 %`) eller manuellt motstånd (`±2 %`) |
| `Esc` | Stäng öppna dialogfönster |

## Arkitektur & Tester (TDD)

Projektet är byggt med strikt Test-Driven Development (**Vitest**):

- `src/core/ble-protocols.js` — Binära GATT-parsers & encoders för FTMS (`0x1826`), Cycling Power (`0x1818`), Wahoo ERG och Heart Rate (`0x180D`).
- `src/core/simulator.js` — Svänghjuls- och första ordningens pulsresponssimulator.
- `src/core/workout-parser.js` — `.zwo`-parser, effektzoner (`Z1`–`Z7`) och normalisering av planerade pass från RoburformaAI.
- `src/core/session-engine.js` — 1 Hz passmotor med ERG-bias, motståndsläge och blockstyrning.
- `src/core/workout-analytics.js` — Coggan 30s Normalized Power (NP), IF, TSS, aerob pulsdrift (`Pw:Hr %`), pulszonsfördelning och `.tcx`-export.
- `src/core/robur-api-client.js` — REST-klient mot `https://app.roburformaai.app/api/v1/external` och fysiologisk efteranalys.
- `src/renderer/ble-hardware-manager.js` — Web Bluetooth-klient med serialiserad GATT-skrivkö.
- `src/main/` — Electron-huvudprocess, Windows BLE-enhetsväljare och DPAPI-lagring.
