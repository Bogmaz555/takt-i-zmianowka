# Kalkulator taktu linii, wydajności pakowania/paletyzacji i obłożenia zmianowego

Lokalna aplikacja webowa dla inżynierów produkcji i kierowników zakładów. Na podstawie celu produkcyjnego, opakowania, czasu pracy, OEE i parametrów stanowiska wylicza wymagany takt, liczbę palet, zapas lub deficyt wydajności oraz podpowiada, czy przyspieszyć linię, czy dołożyć zmianę. Interfejs, komunikaty, eksport CSV i dokumentacja są po polsku; liczby formatowane są z przecinkiem dziesiętnym.

![Zrzut ekranu kalkulatora](docs/screenshot-demo.png)

## Uruchomienie

```bash
python3 server.py            # domyślnie http://localhost:8793
python3 server.py --port 8794
```

Następnie otwórz w przeglądarce adres `http://localhost:8793`. Serwer nasłuchuje wyłącznie na interfejsie pętli zwrotnej (nazwa `localhost` jest rozwiązywana w kodzie i odrzucana, jeśli nie wskazuje na pętlę zwrotną). Aplikacja nie korzysta z żadnych zasobów sieciowych ani zależności zewnętrznych — wymagany jest tylko Python 3 (biblioteka standardowa) i, do testów logiki, Node.js.

## Testy

```bash
node --test tests/*.test.js              # logika (calculator.test.js) i interfejs na atrapie DOM (ui.test.js)
python3 -B -m unittest discover -s tests -v # serwer: rzeczywiste żądania HTTP na porcie dynamicznym
```

## Wejścia

| Pole | Znaczenie |
|------|-----------|
| Cel produkcyjny + jednostka | **szt./zmianę** (cel na jedną zmianę) albo **kartony/dobę** (cel dobowy); przeliczenie na sztuki i kartony, na zmianę i na dobę widać na żywo |
| Liczba sztuk w kartonie, kartonów w warstwie, warstw na palecie | opakowanie i paleta (kartonów na palecie = kartonów w warstwie × warstw) |
| Liczba zmian | 1, 2 albo 3 |
| Efektywny czas pracy na zmianę [h] | czas, w którym linia może produkować; maks. 24 h, a suma zmian nie może przekroczyć 24 h na dobę |
| Zakładane OEE [%] | suwak i pole liczbowe, zakres od 0,1 do 100 |
| Bufor [min/zmianę] | przezbrojenia i mikroprzestoje **niewliczone już w OEE** |
| Liczba kartonów w jednym cyklu | domyślnie 1 (wtedy cykle = kartony/min); większa wartość obsługuje cykle paletyzacji |
| Maksymalna wydajność stanowiska [cykli/min] | opcjonalnie; nominalna wydajność w czasie pracy |
| Maksymalny udźwig [kg] i masa jednego kartonu [kg] | opcjonalnie; masa w cyklu = masa kartonu × liczba kartonów w cyklu |

Puste pola opcjonalne nie blokują obliczeń: takt i palety są liczone zawsze, a pominięty limit jest wyraźnie oznaczony jako „nie sprawdzono”.

## Model obliczeń

Czas dostępny na zmianę:

```
czas dostępny [s] = (czas pracy [h] × 3600 − bufor [min] × 60) × OEE / 100
```

Bufor obejmuje wyłącznie straty, których **nie** uwzględniono już w OEE (np. planowane przezbrojenia, jeśli OEE ich nie zawiera). Gdyby te same straty wpisać i do OEE, i do bufora, zostałyby policzone dwukrotnie.

Takt i tempo:

```
kartony na zmianę   = cel dobowy [kartony] / liczba zmian
wymagany takt [s/karton] = czas dostępny / kartony na zmianę
wymagane kartony/min     = 60 / takt
wymagane cykle/min       = kartony/min / liczba kartonów w cyklu
wymagany czas cyklu [s]  = takt × liczba kartonów w cyklu
```

Cel dobowy: w trybie szt./zmianę = (cel / sztuk w kartonie) × liczba zmian; w trybie kartony/dobę = wpisana wartość.

Stanowisko (gdy podano maks. wydajność):

```
obciążenie [%]          = wymagane cykle/min / maks. wydajność × 100
zapas (+) / deficyt (−) = 100 − obciążenie   [%]
brakujące cykle/min     = wymagane − maksymalne  (gdy dodatnie)
potrzebne skrócenie cyklu = (1 − maks. / wymagane) × 100 %   (gdy deficyt)
```

Maksymalna wydajność to nominalna liczba cykli na minutę w czasie pracy i jest porównywana z wymaganym tempem **w czasie dostępnym**. OEE i bufor są już zawarte w czasie dostępnym, więc nie są mnożone drugi raz.

Wskaźniki (próg „na granicy” = 90%, konfigurowalny w `config.json`):

| Wskaźnik | Warunek |
|----------|---------|
| Zapas mocy | obciążenie poniżej 90% |
| Na granicy | obciążenie od 90% do 100% włącznie |
| Deficyt wydajności | obciążenie powyżej 100% |
| Przeciążenie udźwigu | masa w cyklu powyżej udźwigu stanowiska (niezależne od powyższych; mogą wystąpić jednocześnie) |

Przeciążenie udźwigu **nie znika po dołożeniu zmiany**, bo masa w cyklu nie zależy od liczby zmian — aplikacja pokazuje to wprost i podpowiada maksymalną liczbę kartonów w cyklu mieszczącą się w udźwigu wraz ze skutkiem dla wymaganego tempa.

Palety:

```
palety na zmianę = kartony na zmianę / kartonów na palecie
palety na dobę   = kartony na dobę / kartonów na palecie
```

Podawane są także pełne palety, ułamek palety i pozostałe kartony. Zaokrąglenia `floor`/`ceil` są odporne na szum zmiennoprzecinkowy — wartość taka jak 3,0000000000001 nie tworzy dodatkowej palety.

### Porównanie 1 vs 2 vs 3 zmiany

W obu trybach celu porównanie rozkłada **ten sam cel dobowy** (wynikający z bieżących ustawień) równo na 1, 2 i 3 zmiany; czas pracy na zmianę, OEE i bufor pozostają bez zmian. Dla każdego wariantu podawane są: takt, kartony/min, palety na zmianę, obciążenie, zapas/deficyt i rekomendacja (przyspieszyć linię czy dołożyć zmianę). Warianty, w których suma czasu zmian przekroczyłaby 24 h na dobę, są oznaczone jako niedostępne.

Uwaga dla trybu szt./zmianę: cel jest wpisywany **na zmianę**, więc zmiana liczby zmian w ustawieniach zmienia też cel dobowy (cel na zmianę × liczba zmian). Samo porównanie zawsze używa bieżącego celu dobowego. W trybie kartony/dobę cel dobowy nie zależy od liczby zmian. Przy przełączeniu jednostki wartość celu jest przeliczana, aby cel fizyczny pozostał ten sam.

### Walidacja

Błędne dane (zero celu, OEE = 0, czas = 0, bufor ≥ czas zmiany, maks. wydajność = 0, wartości ujemne, puste lub nieliczbowe pola, 1 zmiana > 24 h, suma zmian > 24 h) wyświetlają czytelny komunikat, ukrywają wyniki oraz **blokują eksport CSV i druk**, żeby nie użyć nieaktualnych liczb. Interfejs nigdy nie pokazuje wartości NaN, undefined ani Infinity.

## Eksport CSV i druk

- **CSV**: UTF-8 z BOM (polski Excel), separator średnik, przecinek dziesiętny, polskie nagłówki, końce linii CRLF. Zawiera komplet wejść, wyników, porównania zmian i zaleceń. **Wejścia** są zapisane dokładnie, jako liczby w pełnej precyzji (np. OEE 80,04 albo masa 0,001 kg), a **wyniki** mają te same zaokrąglenia co ekran (w pobliżu progów 90% i 100% z większą precyzją, żeby np. 100,02% nie wyglądało jak 100,0%); małe wartości nie są zastępowane zapisem „< 0,01”, a duże zachowują znak i cyfry. Komórki tekstowe są escapowane, a początek wyglądający jak formuła (`=`, `+`, `-`, `@`, także po spacjach, tabulatorach i znakach niewidocznych) jest neutralizowany apostrofem. Logika znajduje się w `engine/calculator.js` (`buildCsv`, `csvEscapeCell`) i jest testowana w Node.
- **Druk / PDF**: przycisk „Drukuj kartę A4” uruchamia `window.print()`. Dedykowany `@media print` i `@page` A4 tworzą jednostronicową kartę: wnioski, wskaźniki, wyniki, porównanie zmian, wykres i podsumowanie założeń.

## Struktura

| Ścieżka | Opis |
|--------|------|
| `engine/calculator.js` | silnik obliczeń (UMD: `TaktEngine` w przeglądarce, `require` w Node), walidacja, zalecenia, model wykresu, CSV |
| `config.json` | dane przykładowe, próg „na granicy”, teksty stopki |
| `web/` | `index.html`, `styles.css`, `app.js` — interfejs i wykresy SVG |
| `server.py` | serwer plików statycznych: biała lista, tylko odczyt, bez listowania katalogów, bez dowiązań i plików ukrytych |
| `tests/` | `calculator.test.js` (Node) i `test_server.py` (unittest) |
| `docs/` | materiały dokumentacyjne, w tym `screenshot-demo.png` |

## Zalecenia przy deficycie

Rekomendacje wierszy porównania zależą od tego, co faktycznie pomaga: „dołóż zmianę” pojawia się tylko, gdy wariant z większą liczbą zmian usuwa deficyt. Gdy nie usuwa (albo nie można dołożyć zmiany z powodu limitu 3 zmian i 24 h na dobę), aplikacja podaje minimalną liczbę identycznych, równoległych stanowisk (`⌈obciążenie / 100⌉`, przy idealnym podziale pracy — to dolna granica; łączną przepustowość, układ i udźwig trzeba sprawdzić osobno). Przy obciążeniu 90–100% podawany jest zapas czasu dostępnego i krytyczne OEE, a wymagana wydajność dla stanu „Zapas mocy” to wartość **powyżej** progu 90%.

## Serwer: model zaufania

Serwer jest przeznaczony do pracy lokalnej: obsługuje wątki i ma limit czasu połączenia, serwuje wyłącznie pliki z białej listy, odrzuca dowiązania symboliczne i pliki ukryte, a plik otwiera bez podążania za dowiązaniem. Zakłada, że katalog projektu nie jest równolegle modyfikowany przez niezaufane procesy.

## Ograniczenia modelu

Model zakłada równomierny przepływ w czasie dostępnym i stałe OEE; nie uwzględnia zmienności taktu, buforów międzystanowiskowych ani czasu na zmianę palety. Wyniki są orientacyjne i warto je zweryfikować pomiarem na linii.

## Licencja

MIT — szczegóły w pliku `LICENSE`.
