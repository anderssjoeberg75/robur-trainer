# ⚡ RoburTrainer

[![Test & Build Windows Installer](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml/badge.svg)](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml)
[![Latest Release](https://img.shields.io/github/v/release/anderssjoeberg75/robur-trainer?label=Windows%20Setup%20(.exe))](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)

**RoburTrainer** är ett fristående, installerbart **Windows-skrivbordsprogram** för inomhuscykling som kopplar samman din **Wahoo KICKR** (Bluetooth FTMS & Cycling Power), din **Bluetooth-pulsmätare** och **[RoburformaAI (`app.roburformaai.app`)](https://app.roburformaai.app)**.

![Träningspass & RoburformaAI-synk](docs/screenshots/robur_trainer_library.png)

![Live ERG- och motstånds-cockpit](docs/screenshots/robur_trainer_cockpit.png)

---

## 📥 Installation på Windows (`.exe`)

Ladda ner den färdiga installationsfilen direkt från **[GitHub Releases (`v1.0.0`)](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)**:

- **[Ladda ner `RoburTrainer-Setup-1.0.0.exe` (Windows x64)](https://github.com/anderssjoeberg75/robur-trainer/releases/download/v1.0.0/RoburTrainer-Setup-1.0.0.exe)**

Installationsguiden (NSIS) installerar **RoburTrainer** som ett riktigt Windows-program med:
- Valbar installationsmapp på datorn,
- Genväg i **Start-menyn** och på **Skrivbordet**,
- Egen Windows-appikon och aktivitetsfältsidentitet (`AppUserModelId: app.roburformaai.roburtrainer`),
- Single-instance-lås (fokuserar befintligt fönster vid dubbelstart),
- Riktig **Avinstallerare** under *Windows Inställningar → Appar → Installerade appar*.

---

## 🚀 Så fungerar flödet med Wahoo KICKR, Puls & RoburformaAI

1. **Koppla mot `app.roburformaai.app`:**
   - Logga in på [app.roburformaai.app](https://app.roburformaai.app) och gå till **Profil & Konto → API & MCP**.
   - Skapa en personlig API-nyckel (`hck_...`) med både läs- (`read`) och skrivbehörighet (`write`).
   - Öppna **`⚙ RoburformaAI & Profil`** i RoburTrainer och klistra in nyckeln. Nyckeln lagras krypterat lokalt med **Windows DPAPI (`safeStorage`)**.
   - Klicka på **`🔄 Hämta pass från RoburformaAI`** för att ladda dina planerade cykelpass ur 14-dagarsplanen, din FTP, dina 5 pulszoner (`Z1`–`Z5`) samt dagens återhämtningsstatus (HRV, Body Battery, vilopuls och sömn).
2. **Anslut Wahoo KICKR & Pulsmätare via Bluetooth:**
   - Klicka på **`Anslut KICKR`** i toppraden för att para din trainer via Windows Bluetooth Low Energy (**BLE FTMS `0x1826`** med automatisk fallback till **Cycling Power `0x1818`** och Wahoo ERG-styrning).
   - Klicka på **`Anslut Puls`** för att para ditt pulsbälte eller din pulsklocka (**BLE Heart Rate `0x180D`**).
   - Vill du testa pass och gränssnitt utan trainer kan du när som helst aktivera **`Simulator: PÅ`**.
3. **Kör passet i Cockpit:**
   - **ERG-styrning (Watt):** Styr målwatten på din Wahoo KICKR automatiskt block för block utifrån din FTP (inklusive ramper för uppvärmning/nedvarvning) med `±1 %` och `±5 %` intensitetsbias.
   - **Manuellt motstånd (Fri körning):** Växla med ett klick till fri motstånds-/lutningsstyrning (`0–100 %`).
   - Importera även egna **`.zwo`-filer** (Zwift Workout XML) direkt från disk.
4. **Efteranalys & Uppladdning till RoburformaAI:**
   - Vid avslutat pass beräknas **Normalized Power (NP)**, **Intensity Factor (IF)**, **Training Load (TSS)**, **arbete (kJ) / kalorier**, **tid i pulszoner (`Z1`–`Z5`)**, **aerob pulsdrift (`Pw:Hr %`)** och **intervallprecision per block**.
   - Ange **RPE (1–10)** och klicka på **`🚀 Skicka data till app.roburformaai.app`** för att skicka hela passets telemetri till `POST /api/v1/external/activities` redo för AI-coachens djupanalys.
   - Du kan även exportera passet som en **1 Hz `.tcx`-fil** (med watt, puls, kadens och distans) för Garmin Connect eller Strava.

---

## ⌨️ Kortkommandon i Cockpit

| Tangent | Funktion |
|---|---|
| `Space` | Starta / Pausa passet |
| `Pil Upp` / `Pil Ner` | Höj / sänk ERG-intensitet (`±1 %`) eller manuellt motstånd (`±2 %`) |
| `Esc` | Stäng öppna dialogfönster |

---

## 🛠️ Utveckling & Bygge från källkod

```powershell
git clone https://github.com/anderssjoeberg75/robur-trainer.git
cd robur-trainer
npm install
npm test
npm run dist:win
```

- `npm test` — Kör samtliga **28 enhetstester** (7 testsviter i Vitest).
- `npm start` — Startar skrivbordsappen i utvecklingsläge.
- `npm run dist:win` — Genererar ikoner (`build/icon.ico`) och bygger Windows-installationsprogrammet i `dist\RoburTrainer-Setup-1.0.0.exe`.

## 🧩 Projektstruktur & Moduler (TDD)

| Modul | Ansvar |
|---|---|
| `src/core/ble-protocols.js` | Binära GATT-parsers & encoders för FTMS (`0x1826`), Cycling Power (`0x1818`), Wahoo ERG och Heart Rate (`0x180D`). |
| `src/core/simulator.js` | Fysik-, svänghjuls- och första ordningens pulsresponssimulator för test utan hårdvara. |
| `src/core/workout-parser.js` | `.zwo`-parser, effektzoner (`Z1`–`Z7`) och normalisering av planerade pass från RoburformaAI. |
| `src/core/session-engine.js` | 1 Hz passmotor med ERG-bias, manuellt motståndsläge, paus och blockhopp. |
| `src/core/workout-analytics.js` | Coggan 30s Normalized Power (NP), IF, TSS, aerob pulsdrift (`Pw:Hr %`), pulszoner och 1 Hz `.tcx`-export. |
| `src/core/robur-api-client.js` | REST-klient mot `https://app.roburformaai.app/api/v1/external` med schema-fallback och fysiologisk coaching. |
| `src/renderer/ble-hardware-manager.js` | Web Bluetooth-klient med serialiserad GATT-skrivkö för stabil KICKR-styrning. |
| `src/main/windows-desktop.js` | Windows `AppUserModelId` och single-instance-fönsterhantering. |
| `src/main/icon-builder.js` | Generering av 256×256 PNG och Windows `.ico`-appikon. |
| `src/main/storage.js` | Lokal konfigurationslagring, DPAPI-kryptering av API-nyckel och passhistorik. |
| `tests/*.test.js` | 7 Vitest-testsviter (28 tester) som täcker alla kärn- och paketeringsmoduler. |
