# 🛡️ Installera på alla Windows 11-datorer (Smart App Control / Smart appkontroll)

På nyare Windows 11-datorer är **Smart App Control (*Smart appkontroll*)** aktiverat från fabrik. Till skillnad från vanliga SmartScreen (där man kan klicka *"Mer info → Kör ändå"*) **blockerar Smart App Control alla osignerade `.exe`-filer helt**, även om de körs från ett USB-minne.

RoburIndoorCycling stöder nu **fyra officiella installationsvägar** som alla fungerar på datorer med Smart App Control aktiverat — helt utan att behöva stänga av Windows säkerhetsskydd:

---

## 1. Snabbast & 100 % gratis direkt: Installerbar Webbapp / PWA (GitHub Pages)

Eftersom **Microsoft Edge** (`msedge.exe`) och **Google Chrome** (`chrome.exe`) redan är digitalt signerade av Microsoft respektive Google tillåter Smart App Control alltid installerade PWA-appar och **Web Bluetooth** (Wahoo KICKR + Bluetooth-puls).

### Engångsaktivering på GitHub (tar 15 sekunder)
1. Öppna ditt GitHub-repo (`anderssjoeberg75/RoburIndoorCycling`) → **Settings** → **Pages**.
2. Under **Build and deployment → Source**, välj **`GitHub Actions`**.
3. Vid varje push till `main` publicerar `.github/workflows/release-windows.yml` automatiskt appen på:
   **`https://anderssjoeberg75.github.io/RoburIndoorCycling/`**

### Installera på valfri dator
1. Öppna **`https://anderssjoeberg75.github.io/RoburIndoorCycling/`** i **Microsoft Edge** eller **Chrome**.
2. Klicka på knappen **`📲 Installera app`** längst upp till höger i RoburIndoorCycling (eller app-ikonen i adressfältet).
3. Nu installeras **RoburIndoorCycling** som ett riktigt program på **Skrivbordet** och i **Start-menyn**!

> **Tips för RoburformaAI i PWA-läget:** Vill du synka mot `app.roburformaai.app` i rent webbläsarläge klistrar du in din externa API-nyckel från RoburformaAI i lösenordsfältet i inloggningsrutan.

---

## 2. Gratis Microsoft-signerad skrivbordsapp: Microsoft Store (`.appx` / MSIX)

Microsoft har tagit bort avgiften för privata utvecklarkonton i Microsoft Store (**0 kr** för privatpersoner), och **Microsoft signerar hela Electron-appen åt dig gratis** med sitt eget certifikat så att Smart App Control litar på den direkt på alla Windows 11-datorer i världen (med full direktinloggning till både RoburformaAI och Strava!).

1. Skapa ett gratis utvecklarkonto (**Individual developer**) på **[storedeveloper.microsoft.com](https://storedeveloper.microsoft.com)**.
2. Reservera appnamnet **RoburIndoorCycling** i Partner Center och kopiera de tre fälten under *Product identity*:
   - `Package/Identity/Name` → spara som GitHub Secret **`APPX_IDENTITY_NAME`**
   - `Package/Identity/Publisher` (`CN=...`) → spara som GitHub Secret **`APPX_PUBLISHER`**
   - `Package/Properties/PublisherDisplayName` → spara som GitHub Secret **`APPX_PUBLISHER_DISPLAY_NAME`**
3. Kör workflowet i GitHub Actions (eller `npm run dist:store` lokalt) och ladda upp den färdiga filen **`dist/RoburIndoorCycling-Store-1.6.0.appx`** i Partner Center!

---

## 3. Kodsignerad fristående `.exe` (`RoburIndoorCycling-Setup-1.6.0.exe`)

Byggskriptet (`scripts/build-windows.js`) och GitHub Actions (`.github/workflows/release-windows.yml`) signerar automatiskt både `RoburIndoorCycling.exe`, avinstalleraren och `RoburIndoorCycling-Setup-*.exe` så fort du lägger in **ett** av följande i GitHub Secrets:

### Alternativ A: Microsoft Azure Artifact Signing (Trusted Signing)
Lägg in följande GitHub Secrets i repot:
- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TRUSTED_SIGNING_ENDPOINT` (t.ex. `https://weu.codesigning.azure.net/`)
- `AZURE_CODE_SIGNING_ACCOUNT`
- `AZURE_CERT_PROFILE`
- `AZURE_PUBLISHER_NAME`

### Alternativ B: Standard PFX-certifikat / SignPath Foundation (gratis för Open Source)
Lägg in följande GitHub Secrets:
- `CSC_LINK` (Base64-kodad `.pfx`-fil)
- `CSC_KEY_PASSWORD` (Lösenordet till `.pfx`-filen)

---

## 4. Lokal körning med signerad Node.js + Microsoft Edge (`Starta-RoburIndoorCycling-Webb.cmd`)

Om måldatorn har officiell **Node.js** installerad (`winget install OpenJS.NodeJS.LTS` — `node.exe` är digitalt signerad av Microsoft/OpenJS Foundation):

```powershell
npm run start:pwa
```
*(eller dubbelklicka på `Starta-RoburIndoorCycling-Webb.cmd`)*

Detta startar den lokala `127.0.0.1`-bryggan med signerade `node.exe` och öppnar `msedge.exe --app=...` med full lokal disklagring i `%APPDATA%\RoburIndoorCycling` och direkt e-post/lösenordsinloggning mot RoburformaAI — helt utan osignerade `.exe`-filer.
