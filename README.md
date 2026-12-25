# ⚡ RoburTrainer

[![Test & Build Windows Installer](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml/badge.svg)](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml)
[![Latest Release](https://img.shields.io/github/v/release/anderssjoeberg75/robur-trainer?label=Windows%20Setup%20(.exe))](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)

**RoburTrainer** är ett fristående, installerbart **Windows-skrivbordsprogram** för inomhuscykling på **Wahoo KICKR** med **Bluetooth-pulsmätning** — byggt för att vara så enkelt som möjligt att använda:

- **Kör helt fristående direkt:** 12 inbyggda cykelpass, **`▶ Kör direkt`** på alla passkort, egen passbyggare och `.ZWO`-import.
- **Vanlig inloggning till både [RoburformaAI](https://app.roburformaai.app) och [Strava](https://www.strava.com):** Inga API-nycklar, inget Client ID och ingen Client Secret — du loggar bara in med ditt vanliga konto i ett klick.
- **Direkt autosändning utan frågor:** Har du loggat in på **RoburformaAI** och/eller **Strava** skickas varje avslutat pass **automatiskt och omedelbart utan några frågor eller extra klick** så fort du cyklat klart (inklusive full 1 Hz `.TCX`-effekt- och pulskurva till Strava och AI-analys i RoburformaAI).

---

## 📸 Skärmdumpar

### 1. Passbibliotek med direktinloggning & `▶ Kör direkt`
I toppraden ansluter du Wahoo KICKR och pulsmätare samt loggar in direkt på **RoburformaAI** och/eller **Strava** med ett klick — eller startar valfritt pass helt fristående via **`▶ Kör direkt`**.

![Passbibliotek med 1-klicksstart och inloggningsknappar](docs/screenshots/01-library.png)

### 2. Vanlig inloggning (helt utan API-nycklar eller Client ID)
Logga in med samma e-post och lösenord som på `app.roburformaai.app` (stöder även 2FA), och logga in på Strava med ett klick direkt i inloggningsfönstret.

![Enkel inloggning på RoburformaAI](docs/screenshots/06-integrations-settings.png)

### 3. Live ERG- & Motstånds-cockpit
Styr målwatten automatiskt på din Wahoo KICKR i ERG-läge eller växla till fri motståndsstyrning, samtidigt som effekt, kadens, puls och pulszoner (`Z1`–`Z5`) ritas ut i realtid.

![Live ERG- och motstånds-cockpit](docs/screenshots/04-live-cockpit.png)

### 4. Efteranalys & Automatisk synkning utan frågor
Så fort passet avslutas skickas det omedelbart i bakgrunden till **RoburformaAI** och/eller **Strava** (1 Hz `.TCX` med komplett effekt- och pulskurva) om du är inloggad — helt utan bekräftelserutor.

![Efteranalys med automatisk synkning till RoburformaAI och Strava](docs/screenshots/05-post-workout-analysis.png)

### 5. Passdetaljer & Egen Passbyggare

| Passdetaljer (`Rønnestad 30/15 Starter`) | Skapa eget pass |
|---|---|
| ![Detaljvy för ett träningspass](docs/screenshots/02-workout-detail.png) | ![Inbyggd passbyggare](docs/screenshots/03-workout-builder.png) |

---

## 📥 Installation på Windows (`.exe`)

Ladda ner det senaste installationsprogrammet direkt från **[GitHub Releases (`v1.5.1`)](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)**:

- **[Ladda ner `RoburTrainer-Setup-1.5.1.exe` (Windows x64)](https://github.com/anderssjoeberg75/robur-trainer/releases/download/v1.5.1/RoburTrainer-Setup-1.5.1.exe)**

Installationsguiden (NSIS) installerar **RoburTrainer** som ett riktigt Windows-program med genvägar i **Start-menyn** och på **Skrivbordet**, egen appikon i aktivitetsfältet samt riktig **Avinstallerare** i Windows *Installerade appar*.

---

## 🚴 Så enkelt kommer du igång

1. **Koppla utrustning i toppraden:** Klicka på **`🚲 Anslut KICKR`** och **`❤️ Anslut Puls`** (eller slå på **`Simulator: PÅ`** för att provköra).
2. **Logga in valfritt (en gång):**
   - Klicka på **`Logga in på RoburformaAI`** för att hämta din träningsplan och få automatisk AI-analys efter passet.
   - Klicka på **`🧡 Logga in på Strava`** för att logga in på ditt vanliga Strava-konto så att alla framtida pass laddas upp automatiskt.
   - Eller strunta i inloggning och kör **100 % fristående** direkt!
3. **Klicka på `▶ Kör direkt` och trampa:** När passet är slut sparas och skickas allt automatiskt.

---

## ⌨️ Kortkommandon under passet

| Tangent | Funktion |
|---|---|
| `Space` | Starta / Pausa passet |
| `Pil Upp` / `Pil Ner` | Höj / sänk intensitet (`±1 %`) eller motstånd (`±2 %`) |
| `Esc` | Stäng öppna dialogfönster |

---

## 🛠️ Utveckling & Bygge från källkod

```powershell
git clone https://github.com/anderssjoeberg75/robur-trainer.git
cd robur-trainer
npm install
npm test
npm run test:ui
npm run dist:win
```

- `npm test` — Kör enhetstesterna (Vitest).
- `npm run test:ui` — Kör gränssnittet i Chrome med låtsad trainer och låtsade konton. Ange en annan webbläsare med `UI_BROWSER_PATH` eller `UI_BROWSER_CHANNEL`.
- `npm start` — Startar skrivbordsappen i utvecklingsläge.
- `npm run dist:win` — Bygger Windows-installationsprogrammet i `dist\RoburTrainer-Setup-1.5.1.exe`.
