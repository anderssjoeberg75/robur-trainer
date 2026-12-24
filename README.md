# ⚡ RoburTrainer

[![Test & Build Windows Installer](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml/badge.svg)](https://github.com/anderssjoeberg75/robur-trainer/actions/workflows/release-windows.yml)
[![Latest Release](https://img.shields.io/github/v/release/anderssjoeberg75/robur-trainer?label=Windows%20Setup%20(.exe))](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)

**RoburTrainer** är ett fristående, installerbart **Windows-skrivbordsprogram** för inomhuscykling på **Wahoo KICKR** med **Bluetooth-pulsmätning** — byggt för att vara så enkelt som möjligt att använda:

- **Kör helt fristående direkt:** 12 inbyggda cykelpass, **`▶ Kör direkt`** på alla passkort, egen passbyggare och `.ZWO`-import.
- **Direkt autosändning utan frågor:** Har du loggat in på **[RoburformaAI (`app.roburformaai.app`)](https://app.roburformaai.app)** och/eller kopplat **Strava** skickas varje avslutat pass **automatiskt och omedelbart utan några frågor eller extra klick** till dina kopplade konton så fort du cyklat klart.
- **Vanlig inloggning (inga API-nycklar):** Logga in på RoburformaAI med vanlig e-post och lösenord (stöder även 2FA). Träningsplanen hämtas automatiskt och efter passet görs AI-analysen direkt på ditt konto.

---

## 📸 Skärmdumpar

### 1. Passbibliotek med `▶ Kör direkt`
Välj pass och starta med ett enda klick, eller logga in på ditt konto hos RoburformaAI uppe till höger för att få upp din personliga träningsplan.

![Passbibliotek med 1-klicksstart](docs/screenshots/01-library.png)

### 2. Enkel inloggning mot RoburformaAI (utan API-nycklar)
Logga in med samma e-post och lösenord som på `app.roburformaai.app` (med automatisk ruta för 2FA-kod om ditt konto använder tvåfaktorsinloggning).

![Enkel inloggning på RoburformaAI](docs/screenshots/06-integrations-settings.png)

### 3. Live ERG- & Motstånds-cockpit
Styr målwatten automatiskt på din Wahoo KICKR i ERG-läge eller växla till fri motståndsstyrning, samtidigt som effekt, kadens, puls och pulszoner (`Z1`–`Z5`) ritas ut i realtid.

![Live ERG- och motstånds-cockpit](docs/screenshots/04-live-cockpit.png)

### 4. Efteranalys & Automatisk synkning utan frågor
Så fort passet avslutas skickas det omedelbart i bakgrunden till **RoburformaAI** och/eller **Strava** (1 Hz `.TCX` med komplett effekt- och pulskurva) om kontona är kopplade — helt utan bekräftelserutor.

![Efteranalys med automatisk synkning till RoburformaAI och Strava](docs/screenshots/05-post-workout-analysis.png)

### 5. Passdetaljer & Egen Passbyggare

| Passdetaljer (`Rønnestad 30/15 Starter`) | Skapa eget pass |
|---|---|
| ![Detaljvy för ett träningspass](docs/screenshots/02-workout-detail.png) | ![Inbyggd passbyggare](docs/screenshots/03-workout-builder.png) |

---

## 📥 Installation på Windows (`.exe`)

Ladda ner det senaste installationsprogrammet direkt från **[GitHub Releases (`v1.2.1`)](https://github.com/anderssjoeberg75/robur-trainer/releases/latest)**:

- **[Ladda ner `RoburTrainer-Setup-1.2.1.exe` (Windows x64)](https://github.com/anderssjoeberg75/robur-trainer/releases/download/v1.2.1/RoburTrainer-Setup-1.2.1.exe)**

Installationsguiden (NSIS) installerar **RoburTrainer** som ett riktigt Windows-program med genvägar i **Start-menyn** och på **Skrivbordet**, egen appikon i aktivitetsfältet samt riktig **Avinstallerare** i Windows *Installerade appar*.

---

## 🚴 Så enkelt kommer du igång

1. **Koppla utrustning i toppraden:** Klicka på **`🚲 Anslut KICKR`** och **`❤️ Anslut Puls`** (eller slå på **`Simulator: PÅ`** om du vill provköra vid skrivbordet).
2. **Välj om du vill köra fristående eller inloggad:**
   - **Fristående:** Klicka direkt på **`▶ Kör direkt`** på valfritt pass!
   - **Med RoburformaAI:** Klicka på **`🔐 Logga in på RoburformaAI`**, ange e-post och lösenord, så dyker dina planerade pass upp direkt och resultaten skickas tillbaka automatiskt efter passet.
3. **Dela till Strava:** Klicka på **`🧡 Skicka pass till Strava`** på analyssidan efter passet.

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
npm run dist:win
```

- `npm test` — Kör samtliga **45 enhetstester** (11 testsviter i Vitest).
- `npm start` — Startar skrivbordsappen i utvecklingsläge.
- `npm run dist:win` — Bygger Windows-installationsprogrammet i `dist\RoburTrainer-Setup-1.2.1.exe`.
