# ⚡ RoburIndoorCycling

[![Test & Build Windows Installer](https://github.com/anderssjoeberg75/RoburIndoorCycling/actions/workflows/release-windows.yml/badge.svg)](https://github.com/anderssjoeberg75/RoburIndoorCycling/actions/workflows/release-windows.yml)
[![Latest Release](https://img.shields.io/github/v/release/anderssjoeberg75/RoburIndoorCycling?label=Windows%20Setup%20(.exe))](https://github.com/anderssjoeberg75/RoburIndoorCycling/releases/latest)

**RoburIndoorCycling** är ett fristående, installerbart **Windows-skrivbordsprogram** för inomhuscykling på **Wahoo KICKR** med **Bluetooth-pulsmätning** — byggt för att vara så enkelt som möjligt att använda:

- **Kör helt fristående direkt:** 13 inbyggda cykelpass, **`▶ Kör direkt`** på alla passkort, egen passbyggare och `.ZWO`-import.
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

### 4. Cykla i 3D-världen Nordmarken
Slå på **3D-värld** i cockpiten och cykla på 145 km väg: kust, dalar, skog, berg och Stortoppen med 21 numrerade kurvor. Välj rutt före start och väg i korsningarna. I fri körning följer KICKR vägens lutning. I ERG-pass styr passet watten som vanligt, och backarna påverkar bara farten.

![Cyklisten i en backe på Stortoppen](3d/bilder/cockpit-3d-stortoppen.jpg)

Grafiken finns i lägena Låg, Medel och Hög. Appen föreslår läge efter datorns grafik, och utan 3D fungerar allt som förut.

### 5. Efteranalys & Automatisk synkning utan frågor
Så fort passet avslutas skickas det omedelbart i bakgrunden till **RoburformaAI** och/eller **Strava** (1 Hz `.TCX` med komplett effekt- och pulskurva) om du är inloggad — helt utan bekräftelserutor.

![Efteranalys med automatisk synkning till RoburformaAI och Strava](docs/screenshots/05-post-workout-analysis.png)

### 6. Passdetaljer & Egen Passbyggare

| Passdetaljer (`Rønnestad 30/15 Starter`) | Skapa eget pass |
|---|---|
| ![Detaljvy för ett träningspass](docs/screenshots/02-workout-detail.png) | ![Inbyggd passbyggare](docs/screenshots/03-workout-builder.png) |

---

## 📥 Installation på vilken dator som helst (även med Windows 11 Smart App Control)

### Alternativ 1: Installera direkt som Webbapp / PWA (0 kr, fungerar på alla datorer utan `.exe`-spärr)
På Windows 11-datorer med **Smart App Control (*Smart appkontroll*)** blockeras osignerade `.exe`-filer. Med RoburIndoorCyclings **PWA-läge** installerar du appen direkt via **Microsoft Edge** eller **Google Chrome** (som är signerade av Microsoft/Google):

1. Öppna **[`https://anderssjoeberg75.github.io/RoburIndoorCycling/`](https://anderssjoeberg75.github.io/RoburIndoorCycling/)** i **Microsoft Edge** eller **Chrome** *(aktivera GitHub Pages under Settings → Pages → Source: GitHub Actions)*.
2. Klicka på **`📲 Installera app`** uppe till höger i toppraden.
3. Appen läggs till på **Skrivbordet** och i **Start-menyn** i ett eget programfönster med full **Web Bluetooth** för **Wahoo KICKR** och **pulsmätare**, skärmlås, passbyggare, `.ZWO`-import och `.TCX`-export!

### Alternativ 2: Windows `.exe` & Microsoft Store (`.appx`)
Ladda ner installationspaketen från **[GitHub Releases (`v1.6.0`)](https://github.com/anderssjoeberg75/RoburIndoorCycling/releases/latest)**:

- **[`RoburIndoorCycling-Setup-1.6.0.exe` (Windows x64 NSIS)](https://github.com/anderssjoeberg75/RoburIndoorCycling/releases/latest)** — Fristående skrivbordsprogram med genvägar i **Start-menyn** och på **Skrivbordet** samt inbyggd direktinloggning.
- **`RoburIndoorCycling-Store-1.6.0.appx` (Microsoft Store / MSIX)** — Färdigt paket för kostnadsfri publicering och gratis Microsoft-signering i [Microsoft Store](docs/SMART-APP-CONTROL.md).
- 📖 Se **[`docs/SMART-APP-CONTROL.md`](docs/SMART-APP-CONTROL.md)** för guide till GitHub Pages PWA, gratis Microsoft Store-signering och Azure Trusted Signing i GitHub Actions.

### Vad datorn behöver

| Krav | Kommentar |
|---|---|
| Windows 10 eller 11, 64-bitars | Äldre Windows och 32-bitars Windows fungerar inte |
| Intel- eller AMD-processor | Datorer med ARM-processor behöver Windows 11, som kör appen genom emulering (inte testat) |
| Bluetooth Low Energy (Bluetooth 4.0 eller senare) | Behövs för KICKR och pulsband. Simulatorn fungerar utan |
| Cirka 1 GB ledigt diskutrymme | Installationsfilen är cirka 120 MB |
| Internet | Bara för nedladdning, inloggning och synk. Pass kan köras utan nät |

Välj att installera **bara för dig själv** i guiden, så behövs inga administratörsrättigheter.

### Om Windows stoppar installationen

Installationsfilen är **inte digitalt signerad ännu**. Därför kan Windows varna eller stoppa den. Ladda bara ner filen från länken ovan.

- **"Windows skyddade datorn" (SmartScreen):** klicka på **Mer information** och sedan **Kör ändå**.
- **Smart appkontroll (Windows 11):** kan blockera osignerade program helt, utan möjlighet att tillåta ett enskilt program. Vi rekommenderar inte att du stänger av skyddet för appens skull.
- **Windows i S-läge:** tillåter bara appar från Microsoft Store.
- **Jobb- eller skoldator:** IT-avdelningen kan behöva godkänna programmet.

Vill du kontrollera att filen är oförändrad kör du kommandot nedan i PowerShell och jämför med `SHA256SUMS.txt` på releasesidan:

```powershell
Get-FileHash .\RoburIndoorCycling-Setup-1.6.0.exe
```

### Vad som återstår för att nå så många datorer som möjligt

För den som utvecklar appen:

1. **Signera installationsfilen och programmet** med ett RSA-certifikat från en betrodd utfärdare. Det är det viktigaste steget, eftersom Smart appkontroll annars kan blockera appen. SmartScreen kan ändå varna en tid, tills filen har fått gott rykte.
2. **Bygg även för ARM64** genom att lägga till `arm64` under `build.win.target` i `package.json`. Ta också bort `--x64` i skriptet `dist:win`. Testa på en riktig ARM-dator.
3. **Publicera i Microsoft Store** för att nå datorer i S-läge.

Helt *alla* Windows-datorer går inte att nå: Electron, som appen bygger på, kräver minst Windows 10 och 64 bitar.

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
| `Pil Vänster` / `Pil Höger` | Välj väg i nästa korsning (3D-världen) |
| `Esc` | Stäng öppna dialogfönster |

---

## 🛠️ Utveckling & Bygge från källkod

```powershell
git clone https://github.com/anderssjoeberg75/RoburIndoorCycling.git
cd RoburIndoorCycling
npm install
npm test
npm run test:ui
npm run build:pwa
npm run dist:win
npm run dist:store
```

- `npm test` — Kör samtliga enhetstester i Vitest.
- `npm run test:ui` — Kör gränssnittet i Chrome med låtsad trainer och låtsade konton. Ange en annan webbläsare med `UI_BROWSER_PATH` eller `UI_BROWSER_CHANNEL`.
- `npm start` — Startar Electron-skrivbordsappen i utvecklingsläge.
- `npm run start:pwa` — Startar RoburIndoorCycling i Smart App Control-säkert läge med signerade `node.exe` + Microsoft Edge (`--app`).
- `npm run build:pwa` — Bygger den fristående installerbara PWA-webbappen i `dist-pwa/` (för GitHub Pages).
- `npm run dist:win` — Bygger Windows-installationsprogrammet i `dist\RoburIndoorCycling-Setup-1.6.0.exe` (med automatisk kodsignering när `AZURE_*` eller `CSC_LINK` är satta).
- `npm run dist:store` — Bygger Microsoft Store-paketet i `dist\RoburIndoorCycling-Store-1.6.0.appx`.
