# 3D-värld för RoburIndoorCycling

**Världen Nordmarken är inbyggd i appen** sedan version 1.7.0 (26 december 2026). Den här mappen innehåller förlagan: besluten, prototyperna, bilderna och filmerna. Mappen följer inte med i installationsprogrammet, som bara tar med `src/`.

## Nordmarken i appen

![Stortoppen i cockpiten](bilder/cockpit-3d-stortoppen.jpg)
![Val av väg i en korsning](bilder/cockpit-3d-korsning.jpg)

| Fråga | Svar |
|---|---|
| Väglängd | 145,3 km, 10 vägar, färdiga turer och valfri väg i varje korsning |
| Fri körning | KICKR får vägens lutning en gång per sekund, högst 1 procentenhet ändring per sekund |
| ERG-pass | Passet styr watten. Lutningen påverkar bara farten i världen. |
| Fart | Räknas ur watt, vikt och lutning, med rörelsemängd så att den aldrig hoppar |
| Grafik | Låg, Medel, Hög eller av. Upplösningen sänks automatiskt om datorn inte hinner med. |
| Måldator | Windows med separat grafikkort, minst GTX 1070 |
| Mål för flyt | 60 bilder per sekund. **Inte mätt på ett riktigt grafikkort än.** |

### Var koden finns

| Fil | Innehåll |
|---|---|
| `src/core/nordmarken-data.js` | Vägar, sjöar, åar och terrängens grundform. Prototypen här använder samma fil. |
| `src/core/nordmarken-route.js` | Vägnätet i meter, rutter, korsningar och kurvnummer |
| `src/core/nordmarken-ground.js` | Markhöjd, vatten, broar, tunnel, hus och träd |
| `src/core/world-ride.js`, `ride-view.js` | Åkturen sekund för sekund, och mjuk rörelse däremellan |
| `src/renderer/world.js` | Knappar, ruttval, korsningsval och karta i cockpiten |
| `src/renderer/world3d/` | Själva 3D-bilden. `three.js` skapas med `npm run build:three`. |
| `src/renderer/world3d/assets/` | Cyklistens modell. Skapas av `modeller/lattvikt.py`. |

### Skala

Kartan i prototypen är en miniatyr med mycket breda vägar. I appen är en kartenhet 40 meter, så att väg, hus och cyklist får rätt storlek. Vägarna ritas därför inte exakt lika långa som de är att cykla: omgivningen rör sig ungefär 0,6 till 1,5 gånger verklig fart, beroende på väg. Farten, sträckan och lutningen i cockpiten är alltid de riktiga.

### Kvar att göra

- Mät flytet på måldatorn, i alla tre lägena.
- Provkör lutningen med en riktig KICKR.
- Världen börjar om från ruttens start om ett avbrutet pass återställs.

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

## Licenser

| Vad | Licens |
|---|---|
| Three.js | MIT |
| Träd, bark, gräs, stenar och blommor (`@dgreenheck/ez-tree`) | Paketet är MIT. Används bara i den här mappen. Appens träd ritas av egen kod, eftersom texturernas ursprung inte är klarlagt. |
| Verktyget som skapar kropparna (`ara3d`) | MIT |
| Människokropparna (`ara3d-data`, från MakeHuman) | CC0, se `modeller/LICENS-ara3d-data.txt` |

`ara3d` innehåller även en AI-modell med en egen, mer begränsad licens. Den används inte här. Kropparna är exporterade utan paketets inspelade rörelser, som har egna villkor.
