# 3D-värld för RoburIndoorCycling

Här finns allt om 3D-världen: besluten, koden, bilderna och filmerna. **Inget här ingår i appen.** Installationsprogrammet tar bara med `src/`, så mappen påverkar varken appen eller dess storlek.

Senast uppdaterad: 25 december 2026.

## Läget just nu

| Fråga | Svar |
|---|---|
| 3D-motor | Three.js, i samma fönster som appen |
| Stil | Realistisk, nordiskt landskap. Godkänd av Anders den 24 december 2026. |
| Måldator | Windows med separat grafikkort, minst GTX 1070 |
| Mål för flyt | 60 bilder per sekund. **Inte testat än.** |
| Byggt i appen | Nej, inget |
| Nästa steg | En körbar testversion av den realistiska scenen, skild från appen (inte beslutat) |

## Så ser det ut

![Närbild ur testfilm 2, cyklisten trampar stående](bilder/film-2-staende-tramp.jpg)
![Sjön ur testfilm 2](bilder/film-2-sjo.jpg)

- `filmer/testfilm-2.mp4`: senaste filmen, 17 sekunder. Närbild, skogsväg, sjö och solnedgång.
- `filmer/testfilm-1.mp4`: första filmen, 16 sekunder, före ändringarna av rörelser, träd och berg.
- `bilder/realistisk-*.jpg`: stilen som godkändes. De har de äldre, spetsigare bergen och de äldre träden.
- `bilder/stiliserad-*.jpg`: första förslaget, som valdes bort till förmån för det realistiska.

Filmerna och bilderna är hårdare komprimerade än originalen för att inte göra repot onödigt stort.

## Kom igång

Du behöver Node.js 22 eller senare. Öppna en terminal i mappen `3d`:

```bash
npm install
```

```bash
npm start
```

Öppna sedan <http://localhost:8130>. Där finns länkar till allt.

### Körbar prototyp (enkel stil)

Finns på `/prototyp/`. Den går att cykla i med simulerade watt, byta kamera och ljus, och den visar bilder per sekund. Den använder den **första, enkla stilen** och säger därför inte hur den realistiska scenen flyter.

### Realistisk scen

Finns på `/varld/` och visar **en stillbild** per adress. Den tar en stund att ladda.

| Parameter | Betydelse |
|---|---|
| `s` | Plats längs banan i meter |
| `cam` | `back` bakifrån, `side` från sidan, `high` från luften, `pov` förarens vy |
| `light` | `0` dag, `1` solnedgång, `2` disig morgon |
| `r` | Skärpa, 1 är normal |

Vyerna i filmen är `?s=1500&cam=side`, `?s=60&cam=back`, `?s=2280&cam=high` och `?s=1230&cam=back&light=1`.

### Cykliststudio

Finns på `/varld/studio.html` och visar en ensam cyklist mot enkel bakgrund. Bra när kroppen eller cykeln ska ändras. Exempel: `?a=1.2&d=4&st=1&ph=1.6&h=kvinna`

`a` är kameravinkel, `d` avstånd, `ph` läge i tramptaget, `st` stående (0–1), `look` huvudets vridning och `h` `man` eller `kvinna`.

### Rendera en ny film

Renderingen använder Playwright. Första gången behövs dess webbläsare:

```bash
npx playwright install chromium
```

```bash
node rendera.mjs narbild "s=1500&cam=side" --till 135
```

Det ger 135 bildrutor (4,5 sekunder) i `ut/narbild/`. Avbryts körningen fortsätter den där den slutade. Lägg till `--gpu` för att använda grafikkortet; det är inte provat, men bör gå mycket fortare. Utan grafikkort tog varje ruta flera sekunder.

Sätt ihop rutorna till en film med ffmpeg:

```bash
ffmpeg -framerate 30 -i ut/narbild/%04d.jpg -c:v libx264 -crf 20 -pix_fmt yuv420p narbild.mp4
```

Klippen är gjorda för högst 4,5 sekunder. Gräs och detaljerade träd finns bara längs de första 40 metrarna. Parametern `run` förlänger sträckan men gör scenen tyngre.

## Vad som finns i mappen

| Fil | Innehåll |
|---|---|
| `varld/varld.js` | Hela den realistiska scenen: terräng, väg, skog, sjö, ljus, kamera och cyklisternas schema |
| `varld/cyklist.js` | Cyklisten: kropp, kläder, hjälm, cykel, trampande och stående |
| `varld/studio.js` | Cykliststudion |
| `modeller/man.glb`, `kvinna.glb` | Människokropparna |
| `modeller/skapa.mjs` | Skapar om kropparna. Kör `npm run modeller`. |
| `prototyp/` | Den första, interaktiva prototypen i enkel stil |
| `server.mjs` | Lokal webbserver, nåbar bara från den egna datorn |
| `rendera.mjs` | Renderar bilder och filmrutor |

## Beslut och varför

**Three.js i stället för Unreal eller Unity.** Appen är byggd i Electron, som redan är en webbläsare. Med Three.js kan världen ligga i samma fönster och läsa watt, kadens och pass direkt. Unreal kan ge högre realism, men då blir 3D-delen ett separat program som måste installeras och kopplas ihop med appen.

**Realistisk stil.** Den enkla stilen visades först. Anders bad om något mer realistiskt och mer verkliga cyklister, och godkände resultatet.

**Egengenererad värld.** Terräng, väg och skog skapas av kod. Det ger små filer och gör det lätt att lägga till nya banor.

**Riktiga människokroppar med målade kläder.** Första versionens cyklister var byggda av enkla former och såg inte verkliga ut. Nu är kläderna ett extra lager av kroppens egen yta, så de följer med i rörelserna.

**Beräknade rörelser i stället för inspelade.** Ben och armar räknas ut från pedalernas och styrets läge (invers kinematik). Då kan trampandet följa den verkliga kadensen.

## Teknik värd att känna till

- **Träd:** nära kameran används detaljerade träd, längre bort platta bilder av samma träd. Gränsen går vid 50 meter, 72 i sidovyn.
- **Skuggor:** landskapets skugga ritas en gång, bara cyklisternas ritas om varje bildruta. Trädskuggornas rörelse på marken är en billig effekt i materialet.
- **Vind:** gräs och löv rörs i grafikkortet, inte av processorn.
- **Dis:** egen beräkning som gör berg blekare och blåare på avstånd.
- **Barr och björklöv:** ritas av kod. Är löven för täta ser träden klumpiga ut, är de för glesa blir björkarna kala på håll. Styrs av `alphaTest` och faktorn `.11` i `noFlip`.
- **Koreografi:** när cyklisterna reser sig och tittar åt sidan styrs av `PLAN` i `varld.js`.
- **Upprepningsbart:** `grab(t)` ger bildrutan för tiden `t` i sekunder.

## Kvar att lösa

### Prestanda

- Scenen har aldrig körts på ett riktigt grafikkort. Skogsvyn mättes till ungefär **11 miljoner trianglar och 6 500 ritanrop** per bildruta i första filmens version. Det är för tungt och måste bantas.
- Banta i den här ordningen: gräset, antalet ritanrop, träden på mellanavstånd, skuggornas upplösning.
- Upplösningen bör sänkas automatiskt när flytet sjunker, och det bör finnas lägena låg, medel och hög. Prototypen har grafiklägen att utgå från.
- Världen måste laddas i bitar medan man cyklar. Nu byggs bara de första 40 metrarna i detalj.

### Utseende

- Tallar och träd på håll ser fortfarande lite klumpiga ut.
- Några bergstoppar vid sjön är taggiga.
- Ansikten är stela på nära håll, och kläderna saknar veck som rör sig.

## Att bygga in i appen

1. **Mjuk rörelse.** Appen får nya värden ungefär en gång per sekund. Farten måste räknas fram mjukt däremellan, annars rycker det.
2. **Fart från watt.** `estimateSpeedKmhFromWatts` i `src/core/simulator.js` räknar bara på platt väg. Den behöver ta hänsyn till lutning.
3. **Lutning till trainern.** `encodeFtmsIndoorBikeSimulation` i `src/core/ble-protocols.js` kan redan skicka lutning till KICKR. I dag används den av det manuella motståndsreglaget.
4. **ERG-pass.** När ett pass styr watten ska backarna bara synas, inte ändra motståndet. Låt bara lutningen styra i fri körning.
5. **Säkerhetsregler.** Appens sida (`src/renderer/index.html`) tillåter bara egna skript. Den inbäddade `importmap` som används här fungerar därför inte där. Packa ihop koden till en egen fil, och kontrollera att modeller och Draco-avkodaren går att ladda.
6. **Paketering.** Three.js, texturer och modeller måste hamna under `src/` eller läggas till i `build.files` i `package.json`.
7. **Avstängbart.** Appen ska fungera som vanligt på datorer utan separat grafikkort.

Föreslagen ordning:

1. Körbar testversion av den realistiska scenen med simulerade watt och FPS-mätare.
2. Mät på måldatorn och banta tills den håller 60 bilder per sekund.
3. Bygg in i träningsvyn med riktiga watt och kadens.
4. Skicka lutning till KICKR i fri körning.
5. Fler banor, väder och andra cyklister.

## Licenser

| Vad | Licens |
|---|---|
| Three.js | MIT |
| Träd, bark, gräs, stenar och blommor (`@dgreenheck/ez-tree`) | Paketet är MIT. **Kontrollera texturernas ursprung innan något släpps.** |
| Verktyget som skapar kropparna (`ara3d`) | MIT |
| Människokropparna (`ara3d-data`, från MakeHuman) | CC0, se `modeller/LICENS-ara3d-data.txt` |

`ara3d` innehåller även en AI-modell med en egen, mer begränsad licens. Den används inte här. Kropparna är exporterade utan paketets inspelade rörelser, som har egna villkor.
