# ⚡ RoburTrainer

[![Test & Build Windows Installer](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml/badge.svg)](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml)
[![Latest Release](https://img.shields.io/github/v/release/anderssjoeberg75/robur-trainer?label=Windows%20Setup%20(.exe))](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)

**RoburTrainer** är ett fristående, installerbart **Windows-skrivbordsprogram** för inomhuscykling på **Wahoo KICKR** (Bluetooth FTMS & Cycling Power) med **Bluetooth-pulsmätning**. Appen kan köras **helt fristående** (med egen passbyggare, 12 inbyggda pass, `.zwo`-import och lokal historik) samt kopplas valfritt till **Strava** (direkt 1 Hz `.TCX`-uppladdning via OAuth2) och/eller **[RoburformaAI (`app.roburformaai.app`)](https://app.roburformaai.app)**.

![Fristående Träningsbibliotek & Passbyggare](docs/screenshots/robur_trainer_library.png)

![Live ERG- och motstånds-cockpit](docs/screenshots/robur_trainer_cockpit.png)

---

## 📥 Installation på Windows (`.exe`)

Ladda ner det senaste installationsprogrammet direkt från **[GitHub Releases (`v1.1.0`)](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)**:

- **[Ladda ner `RoburTrainer-Setup-1.1.0.exe` (Windows x64)](https://github.com/anderssjoeberg75/robur-trainer/releases/download/v1.1.0/RoburTrainer-Setup-1.1.0.exe)**

Installationsguiden (NSIS) installerar **RoburTrainer** som ett riktigt Windows-program med:
- Valbar installationsmapp på datorn,
- Genväg i **Start-menyn** och på **Skrivbordet**,
- Egen Windows-appikon och aktivitetsfältsidentitet (`AppUserModelId: app.roburformaai.roburtrainer`),
- Single-instance-lås och riktig **Avinstallerare** under *Windows Inställningar → Appar → Installerade appar*.

---

## 🚴 Tre flexibla användningssätt (kombinera fritt!)

### 1. Helt fristående läge (utan molnkonto)
- Ställ in din **FTP, vikt, maxpuls och vilopuls** lokalt — appen räknar automatiskt ut dina **5 pulszoner (`Z1`–`Z5`)** enligt Karvonen-modellen.
- Välj bland **12 inbyggda cykelpass** över alla effektzoner (*Recovery Spin*, *Zon 2 Aerob Bas*, *Steady Miles*, *Tempo Waves*, *Sweet Start 3×15*, *Big Twenties 2×20*, *Twin Fifteens*, *Over & Under*, *Rønnestad 30/15*, *Five by Four VO2max*, *Five Sprints* samt *Fri Körning*).
- **Inbyggd Passbyggare (`+ Skapa eget pass`):** Skapa och spara egna intervall- och distanspass direkt på din dator, eller importera valfria **`.zwo`-filer**.
- Efter passet sparas historik och full fysiologisk analys lokalt, och du kan exportera en **1 Hz `.TCX`-fil** (med watt, puls, kadens och distans).

### 2. Direktuppladdning till Strava (OAuth2 + 1 Hz `.TCX`)
- Öppna **`⚙ Profil & Integrationer → 2. Strava-koppling`**.
- Skapa en personlig API-app på `https://www.strava.com/settings/api` med *Authorization Callback Domain* satt till `127.0.0.1`, fyll i **Client ID** och **Client Secret** (krypteras med **Windows DPAPI**) och klicka på **`🧡 Koppla med Strava i webbläsaren (OAuth2)`**.
- Efter varje avslutat pass klickar du på **`🧡 Skicka pass till Strava`** — RoburTrainer förnyar vid behov din OAuth-token automatiskt och laddar upp hela passets sekund-för-sekund 1 Hz `.TCX`-fil (`VirtualRide`, `trainer=1`) så att Strava visar full effektkurva, pulsgraf, kadens och zoner.

### 3. Tvåvägssynk med `app.roburformaai.app` (Träningsplan & AI-analys)
- Öppna **`⚙ Profil & Integrationer → 3. RoburformaAI-koppling`** och lägg in din `hck_...`-nyckel (med `read` + `write`, lagras DPAPI-krypterat).
- Hämtar din **14-dagars adaptiva PT-plan**, din **FTP**, dina **pulszoner** samt dagens återhämtningsstatus (**HRV, Body Battery, vilopuls och sömn**).
- Efter passet väljer du **RPE (1–10)** och skickar sammanställd effekt-, NP-, TSS/IF-, pulszons-, `Pw:Hr`-pulsdrifts- och intervalldata till `POST /api/v1/external/activities` för AI-analys.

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

- `npm test` — Kör samtliga **36 enhetstester** (9 testsviter i Vitest).
- `npm start` — Startar skrivbordsappen i utvecklingsläge.
- `npm run dist:win` — Genererar ikoner (`build/icon.ico`) och bygger Windows-installationsprogrammet i `dist\RoburTrainer-Setup-1.1.0.exe`.

## 🧩 Projektstruktur & Moduler (TDD)

| Modul | Ansvar |
|---|---|
| `src/core/ble-protocols.js` | Binära GATT-parsers & encoders för FTMS (`0x1826`), Cycling Power (`0x1818`), Wahoo ERG och Heart Rate (`0x180D`). |
| `src/core/strava-client.js` | Strava OAuth2-klient med automatisk tokenförnyelse och `POST /api/v3/uploads` 1 Hz `.TCX`-uppladdning + statuspollning. |
| `src/core/robur-api-client.js` | Valfri REST-klient mot `https://app.roburformaai.app/api/v1/external` och fysiologisk efteranalys. |
| `src/core/workout-parser.js` | `.zwo`-parser, 12 inbyggda pass, lokal Karvonen-pulszonsberäkning, egen passbyggare och RoburformaAI-normalisering. |
| `src/core/session-engine.js` | 1 Hz passmotor med ERG-bias, manuellt motståndsläge, paus och blockhopp. |
| `src/core/workout-analytics.js` | Coggan 30s Normalized Power (NP), IF, TSS, aerob pulsdrift (`Pw:Hr %`), pulszoner och 1 Hz `.TCX`-export. |
| `src/core/simulator.js` | Fysik-, svänghjuls- och pulsresponssimulator för test utan trainer. |
| `src/renderer/ble-hardware-manager.js` | Web Bluetooth-klient med serialiserad GATT-skrivkö för stabil KICKR-styrning. |
| `src/main/storage.js` | Lokal lagring av profil, egna pass, historik samt Windows DPAPI-kryptering för Strava & RoburformaAI. |
| `src/main/windows-desktop.js` | Windows `AppUserModelId` och single-instance-fönsterhantering. |
| `tests/*.test.js` | 9 Vitest-testsviter (36 tester) byggda med strikt TDD. |
