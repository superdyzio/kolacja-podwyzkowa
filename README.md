# Kolacja podwyżkowa

Aplikacja webowa do prowadzenia corocznej kolacji podwyżkowej: rozsadzenie gości z rotacją, widok TV z planem sal, telefony gości (miejsce, pytania, strzały) i ranking strzałów dla organizatora. Widoki wydarzenia otwierają się wyłącznie przez link z niezgadywalnym kluczem; personel restauracji loguje się do panelu e-mailem i hasłem.

Dokumentacja produktu (PRD, roadmapa, stack) jest w `context/foundation/`.

## Stack

Astro 7 (SSR) + React 19 + TypeScript + Tailwind 4 + shadcn/ui, PostgreSQL 17 (sterownik postgres.js), serwer Node (`@astrojs/node`) na VPS (seohost) za proxy (Caddy albo nginx), Vitest.

## Uruchomienie lokalne

Wymagania: Node.js 22 (`.nvmrc`) i Docker.

```bash
npm install
npm run db:up      # PostgreSQL 17 w Docker Compose na 127.0.0.1:55432
npm run db:setup   # baza kp_local, role kp_owner / kp_app, migracje; wypisuje linie do .env
npm run dev
```

`npm run db:setup` wypisuje `DATABASE_URL` (rola aplikacji `kp_app`) i `MIGRATION_DATABASE_URL` (właściciel schematu `kp_owner`, tylko dla `db:migrate` / `db:status`) — wklej je do `.env` (jedyny plik ze zmiennymi, w `.gitignore`). Nowe migracje z `db/migrations/`: `npm run db:migrate`. Od zera: `npm run db:reset` (tylko bazy `*_local`).

Załóż restaurację i wydarzenie: `npm run event:create -- --restaurant "Pod Lipą" --name "Kolacja firmowa"` (z bazą startową pytań). Skrypt wypisze link organizatora, adres TV i link restauracji — link organizatora od razu dodaj do zakładek. Kolejne wydarzenie tej samej restauracji: `--restaurant-id <id>`. Zwykle wydarzenia zakłada jednak właściciel albo menedżer w panelu lokalu (patrz „Wydarzenia lokalu”); strona `/` to strona produktu z „Zaloguj się” (panel) i szkicami regulaminu (`/regulamin`) i polityki prywatności (`/polityka-prywatnosci`) do przeglądu prawnika — linki do wydarzeń otwiera się bezpośrednio. Jeśli zgubisz link, `npm run links` wypisze linki wszystkich wydarzeń.

## Dostęp

| Widok       | Adres         | Uwagi                                                                                     |
| ----------- | ------------- | ----------------------------------------------------------------------------------------- |
| Organizator | `/o/<klucz>`  | praca klienta (goście, sala, rozsadzenie, zamówienia…); link do zakładek, nie udostępniać |
| TV          | `/tv/<klucz>` | tylko do odczytu, na urządzeniu przy telewizorze                                          |
| Gość        | `/g/<klucz>`  | osobisty link/QR (w kolejnych etapach)                                                    |
| Restauracja | `/r/<klucz>`  | tylko do odczytu: zamówienie i plan, bez cen                                              |
| Personel    | `/panel`      | logowanie e-mailem i hasłem na `/logowanie`                                               |
| Inne        | —             | strona „Brak dostępu” (HTTP 404), żadnych danych                                          |

## Konta personelu

Personel restauracji (właściciel, menedżer, kelner) i administrator platformy logują się na `/logowanie` e-mailem i hasłem; sesja trwa 30 dni na danym urządzeniu. Panel `/panel` pokazuje, kto jest zalogowany, jego restauracje z rolą, zmianę hasła (kończy sesje na innych urządzeniach) oraz „Wyloguj” i „Wyloguj wszędzie”. Po 10 nieudanych próbach w 15 minut logowanie na dany e-mail czeka do końca tych 15 minut (zalogowane urządzenia działają dalej).

Aplikacja nie wysyła e-maili. Konto zakłada się z jednorazowym linkiem `/haslo/<token>` (zaproszenie ważne 7 dni, reset hasła 24 godziny), który przekazujesz tej osobie sam; link działa raz, a nowy link unieważnia poprzednie.

Pierwszy administrator platformy (lokalnie):

```bash
npm run platform:admin -- ja@example.com --name "Imię Nazwisko"
```

Skrypt wypisuje host bazy i link do ustawienia hasła. Konto bez hasła dostaje zaproszenie, konto z hasłem — link do ustawienia nowego (tak administrator wraca po zgubieniu hasła). Na produkcji patrz „Pierwsze uruchomienie”. Resztę personelu zaprasza właściciel (i menedżer — kelnerów) w panelu lokalu, patrz „Zespół lokalu”; `npm run demo` przygotowuje stałą „Restaurację demo” ze stałymi kontami (`wlasciciel@`, `menedzer@`, `kelner@`, `admin@demo.stolik`, hasła w wydruku i w `docs/scenariusz-pokazu.md`).

### Panel platformy

Administrator platformy widzi na `/panel` kartę „Panel platformy” (`/panel/platforma`):

1. „Nowa restauracja”: nazwa restauracji i e-mail właściciela (imię opcjonalnie) → „Załóż restaurację”. Restauracja i konto właściciela powstają razem, a pod formularzem pojawia się jednorazowy link zaproszenia (ważny 7 dni) z przyciskiem „Kopiuj”. Link widać tylko teraz: przekaż go właścicielowi sam (aplikacja nie wysyła e-maili). Jeśli ten e-mail ma już konto z hasłem, linku nie ma — restauracja pojawi się tej osobie po zalogowaniu.
2. Właściciel otwiera link, ustawia hasło i trafia do `/panel`, gdzie jego restauracja prowadzi do panelu lokalu `/panel/restauracje/<id>` (nazwa, rola, wydarzenia i zespół).
3. Lista restauracji pokazuje liczniki (wydarzenia, zespół) i właścicieli ze stanem konta. „Nowy link” daje właścicielowi nowe zaproszenie (gdy nie ustawił jeszcze hasła) albo link resetu hasła (24 godziny); poprzedni nieużyty link przestaje działać. „Dodaj właściciela” dopisuje kolejnego właściciela (np. do „Restauracji domyślnej”, która startuje bez właściciela).
4. „Wyłącz” odcina personel wyłączonej restauracji od jej panelu od razu (w `/panel` widzi „Wyłączona”); linki jej wydarzeń (organizator, TV, goście, restauracja) działają dalej. „Włącz” przywraca dostęp.
5. „Wejdź jako wsparcie” (gdy restauracja prosi o pomoc): wpisz powód (3–300 znaków, zobaczy go właściciel) → przeglądarka przechodzi na stronę restauracji w trybie wsparcia. Widać ją tak jak u właściciela — wydarzenia, karty wydarzeń, zespół, dziennik — ale **tylko do podglądu** (żadnych zmian) i **bez linków wydarzeń** (klienta, TV, tabletu). Na górze jest żółty pasek z powodem i godziną końca. Tryb trwa najwyżej 60 minut i dotyczy tylko tego logowania (na innym urządzeniu go nie ma); kończy się przyciskiem „Zakończ wsparcie”, po 60 minutach albo po wylogowaniu. Działa też dla wyłączonej restauracji. Karta pokazuje „Wsparcie aktywne do …” z „Otwórz” i „Zakończ wsparcie”.

Poza trybem wsparcia administrator nie widzi wydarzeń, gości ani linków restauracji — tylko liczniki i właścicieli. Każde wejście w tryb wsparcia, każda otwarta w nim strona i wyjście trafiają do dziennika, który widzi właściciel lokalu (niżej). Na produkcji ta zmiana wymaga migracji bazy **przed** wdrożeniem kodu (strona restauracji czyta dziennik, a panel woła nowe funkcje bazy); migracja tylko dodaje tabele i funkcje.

### Dziennik wejść administratora

Właściciel widzi na dole strony restauracji `/panel/restauracje/<id>` sekcję „Dziennik wejść administratora”: od najnowszych, kiedy (czas polski), kto (imię i e-mail administratora) i co — wejście w tryb wsparcia z powodem i godziną końca, każda otwarta strona (np. „Otwarte: wydarzenie „Wigilia””) i wyjście. Wpisów nie da się zmienić ani usunąć (baza na to nie pozwala); znikają tylko razem z restauracją. Menedżer i kelner tej sekcji nie widzą. Strona pokazuje 100 najnowszych wpisów.

### Wydarzenia lokalu

Właściciel i menedżer prowadzą wydarzenia w panelu lokalu `/panel/restauracje/<id>`:

1. „Nowe wydarzenie”: nazwa, data i (opcjonalnie) przewidywana liczba gości → „Utwórz wydarzenie”. Przeglądarka przechodzi od razu na kartę wydarzenia `/panel/wydarzenia/<id>`: link dla klienta (organizatora) jest na górze — „Kopiuj” i wyślij go klientowi. Niżej link TV (na telewizor w sali) i link tabletu obsługi (kuchnia i kelnerzy). Każdy ma „Otwórz”.
2. Lista ma zakładki „Nadchodzące” (od dziś, najbliższe pierwsze), „Minione” i „Archiwum”. „Dziś” liczy się w czasie polskim, a wczorajsze wydarzenie jest jeszcze „dziś” do 12:00 (impreza po północy nie znika z listy).
3. „Wymień link” przy każdym z trzech linków daje nowy adres; stary przestaje działać od razu. Potwierdzenie mówi, kogo to odetnie (klienta i jego otwarte strony, ekran TV albo tablety obsługi) — nowy link trzeba im przekazać. Linki gości się nie zmieniają.
4. „Przenieś do archiwum” tylko przenosi wydarzenie do zakładki „Archiwum”; wszystkie linki działają dalej, a „Przywróć z archiwum” cofa to w każdej chwili.
5. „Usuń wydarzenie trwale” (tylko właściciel) usuwa wydarzenie ze wszystkimi danymi — gośćmi, salą, rozsadzeniem, zamówieniami, strzałami i pytaniami — i unieważnia wszystkie jego linki, także linki gości i karteczki QR. Tego nie da się cofnąć.

Kelner widzi na razie tylko notkę (dzisiejsze wydarzenia dla kelnerów przyjdą później); personel innej restauracji dostaje „Brak dostępu”, jak dla nieistniejącego wydarzenia. Na produkcji ta zmiana wymaga migracji bazy **przed** wdrożeniem kodu (panel czyta nowe kolumny daty, liczby gości i archiwum); migracja tylko dodaje kolumny, linki istniejących wydarzeń się nie zmieniają, a istniejące wydarzenia dostają datę swojego utworzenia.

### Zespół lokalu

Właściciel i menedżer widzą w panelu lokalu `/panel/restauracje/<id>` sekcję „Zespół”: listę osób z rolą i stanem konta.

1. „Zaproś do zespołu”: e-mail, imię (opcjonalnie) i rola → „Zaproś”. Właściciel zaprasza menedżerów i kelnerów, menedżer tylko kelnerów. Pod formularzem pojawia się jednorazowy link zaproszenia (ważny 7 dni) z „Kopiuj” — przekaż go tej osobie sam. Jeśli e-mail ma już konto z hasłem, linku nie ma: restauracja pojawi się tej osobie po zalogowaniu.
2. Rola: właściciel zmienia rolę każdej osoby (także na „Właściciel” — współwłaściciel ma pełną władzę nad restauracją — i swoją). Menedżer zarządza tylko kelnerami. Restauracja zawsze ma co najmniej jednego właściciela: jedynego właściciela nie da się zdegradować ani usunąć.
3. „Usuń z zespołu” odcina tę osobę od tej restauracji od razu (przy jej następnym kliknięciu); inne restauracje, w których pracuje, zostają. Nieużyte zaproszenie usuniętej osoby przestaje działać.
4. „Nowy link” przy osobie, która nie ustawiła hasła, daje nowe zaproszenie; przy osobie z hasłem — link do ustawienia nowego hasła (24 godziny; po jego użyciu inne urządzenia tej osoby są wylogowane). Poprzedni nieużyty link przestaje działać. Tak wraca ktoś, kto zgubił hasło.

Link ustawia hasło do całego konta, więc restauracja nie da go osobie, która pracuje też w innej restauracji (właścicielowi da go administrator platformy; menedżera albo kelnera trzeba najpierw usunąć z zespołu jednej z restauracji). Z tego samego powodu nieużyty link od zespołu przestaje działać, gdy konto dołączy do innej restauracji, a osoby, która ma już konto w innej restauracji, ale nie ustawiła hasła, nie da się zaprosić, dopóki go nie ustawi. Kelner „na jedną imprezę” i widok dnia dla kelnerów przyjdą później. Na produkcji ta zmiana wymaga migracji bazy **przed** wdrożeniem kodu (zapraszanie, zmiany ról, usuwanie i „Nowy link” wołają nowe funkcje bazy); migracja tylko dodaje funkcje.

### Kto prowadzi wydarzenie

Wydarzenie przygotowuje klient (organizator) przez swój link `/o/<klucz>`, a personel lokalu (właściciel i menedżer) widzi jego pracę w panelu: karta wydarzenia `/panel/wydarzenia/<id>` ma sekcję „Praca klienta” z kartami gości, sali, rozsadzenia, linków gości, strzałów, pytań i zamówień, a każda prowadzi do podglądu `/panel/wydarzenia/<id>/<sekcja>` — tych samych ekranów co u klienta.

1. Przełącznik „Lokal prowadzi” na karcie wydarzenia (potwierdzenie mówi, kto traci edycję) decyduje, kto zmienia dane. Wyłączony (domyślnie): klient edytuje, a personel ma podgląd tylko do odczytu z paskiem „Wydarzenie prowadzi klient — masz podgląd”. Włączony: personel edytuje w panelu („Lokal prowadzi — edytujesz za klienta”), a strony klienta są tylko do odczytu z paskiem „Wydarzenie prowadzi lokal” (każda próba zmiany kończy się odmową). „Oddaj prowadzenie klientowi” wraca do trybu domyślnego. Obie strony nigdy nie edytują naraz. Linki gości, TV i tabletu działają tak samo w obu trybach.
2. Ceny są zawsze lokalu: klient widzi ceny przy daniach i napojach, ale ich nie wpisuje. Nowa pozycja bierze cenę ostatniej pozycji o tej samej nazwie (bez względu na wielkość liter), inaczej cenę z menu lokalu (patrz „Menu lokalu”), inaczej 0 zł. Personel ustawia ceny w „Cenniku wydarzenia” na podglądzie zamówień w panelu: cena dania albo napoju zmienia się we wszystkich pozycjach o tej nazwie.
3. Pełny „Reset danych” i „Koszty AI” (zużycie tematów, dostawca, przyczyna ostatniego błędu i szacowany koszt) są tylko na karcie wydarzenia w panelu. Klient ma „Reset prób”: czyści strzały i rozsadzenie (z historią publikacji), a goście, sala, zamówienia, pytania i linki zostają — tak klient przygotowuje się do kolejnej próby.
4. Link tabletu obsługi (`/r/<klucz>`) jest tylko na karcie wydarzenia w panelu — klient go nie widzi i nie wymienia.

Administrator platformy w trybie wsparcia widzi „Pracę klienta” i podglądy tylko do odczytu, bez linków gości. Na produkcji ta zmiana wymaga migracji bazy **przed** wdrożeniem kodu (każda strona i zapytanie z linku klienta czyta nową kolumnę); migracja tylko dodaje kolumnę z wartością domyślną, więc istniejące wydarzenia zostają prowadzone przez klienta.

### Szablony sal

Właściciel i menedżer zapisują układ sali lokalu raz i tworzą z niego wydarzenia z gotową salą. Sekcja „Szablony sal” w panelu lokalu `/panel/restauracje/<id>` ma listę szablonów (sale, stoliki, miejsca) i „Nowy szablon sali”; każdy szablon otwiera się w tym samym edytorze sali co u klienta (`/panel/szablony/<id>`: plan, sale, stoliki, kontury, obrót, skala krzeseł, odczyt planu przez AI), z nazwą do zmiany i „Usuń szablon”.

1. „Zapisz jako szablon” na karcie wydarzenia kopiuje jego plan, sale, stoliki i rysunek (bez gości) do nowego szablonu.
2. „Nowe wydarzenie” ma pole „Sala z szablonu”: nowe wydarzenie dostaje kopię sali szablonu. Późniejsze zmiany szablonu nie zmieniają istniejących wydarzeń, a usunięcie szablonu nie usuwa ich sal.
3. „Zaktualizuj z szablonu” na karcie wydarzenia zastępuje salę wydarzenia salą szablonu. Sale i stoliki są dopasowywane po nazwie: goście przy stolikach, które zostają, zachowują miejsca. „Sprawdź zmiany” pokazuje najpierw, kto straci miejsce i które stoliki znikną, a potwierdzenie wymienia te osoby. TV i telefony gości zobaczą zmianę dopiero po „Opublikuj” w rozsadzeniu.

Szablon nie ma gości ani linków i nie pojawia się na liście wydarzeń ani w licznikach panelu platformy. Na produkcji ta zmiana wymaga migracji bazy **przed** wdrożeniem kodu (każde czytanie wydarzenia sprawdza nową kolumnę); migracja dodaje kolumnę z wartością domyślną i funkcje, więc istniejące wydarzenia się nie zmieniają.

### Menu lokalu

Właściciel i menedżer prowadzą katalog dań i napojów lokalu z ceną i kursem (przystawki, zupy, dania główne, desery, napoje): sekcja „Menu lokalu” w `/panel/restauracje/<id>` prowadzi do `/panel/restauracje/<id>/menu` (dodawanie, zmiana, usuwanie). Na karcie wydarzenia „Menu wydarzenia” ustala, co klient może zamówić: „Bez menu” (dowolne pozycje jak dotąd), „Pełne menu lokalu” albo „Okrojone menu” (zaznaczone pozycje).

1. Dopóki wydarzenie ma dostępne menu (pełne albo okrojone z co najmniej jedną pozycją), klient — i personel za klienta — wybiera danie z listy z cenami; dowolny tekst jest odrzucany. Wydarzenia sprzed tej zmiany mają „Bez menu”; nowe mają „Pełne menu”, które działa jak „Bez menu”, dopóki lokal nie ma katalogu.
2. Cena: nowa pozycja bierze cenę tej nazwy już zamówionej w wydarzeniu, a jeśli jej nie ma — cenę z menu. Zmiana ceny w menu lokalu nie zmienia pozycji już zamówionych ani ceny dania, które wydarzenie już ma; przecenić wydarzenie można tylko „Cennikiem wydarzenia”.
3. „Do przygotowania” u klienta i na tablecie `/r/<klucz>` jest pogrupowane po kursach; pozycje z dowolnym tekstem są na końcu jako „Bez kursu”. Napoje do rachunku zostają listą klienta (bez menu), ale podpowiadają napoje z menu i biorą ich cenę.

Na produkcji migracja `20261110220000_menu_catalog.sql` musi trafić do bazy **przed** kodem (zamówienia czytają nowe kolumny); jest addytywna, istniejące wydarzenia dostają „Bez menu”.

### Moduły wydarzenia

Gry i zabawy są modułami wydarzenia: pytania do rozmowy, tematy AI, gra w zgadywanie rachunku, losowanie miejsc, „Pokaż na TV” i pub quiz (wkrótce).

1. Lokal (właściciel, menedżer) zaznacza na karcie wydarzenia w „Moduły wydarzenia”, które moduły udostępnia (np. bez rzutnika — bez „Pokaż na TV”), niezależnie od „Lokal prowadzi”.
2. Klient włącza i wyłącza udostępnione moduły w karcie „Moduły” na stronie wydarzenia (gdy prowadzi lokal — robi to personel na karcie wydarzenia). Nowe wydarzenia mają tematy AI i grę w zgadywanie wyłączone; wydarzenia sprzed tej zmiany (także kolacja z 8 listopada) mają wszystko jak dotąd.
3. Moduły płatne (tematy AI, pub quiz) są widoczne jako niedostępne, dopóki administrator platformy ich nie odblokuje: wchodzi do restauracji jako wsparcie, otwiera kartę wydarzenia i klika „Odblokuj”; wpis trafia do dziennika wejść administratora u właściciela.
4. Wyłączony moduł znika u klienta, na telefonach gości i na TV przy ich następnym odświeżeniu (kilka sekund), a jego trasy odmawiają. Dane modułu zostają i wracają po ponownym włączeniu.

Na produkcji migracja `20261110230000_event_modules.sql` musi trafić do bazy **przed** kodem (każde otwarcie linku czyta nowe kolumny); jest addytywna.

## Języki

Cała aplikacja działa po polsku i po angielsku. Przełącznik **PL / EN** jest w prawym górnym rogu każdej strony (poza TV i karteczkami do druku); wybór zapamiętuje ciasteczko na rok. Domyślnie wszystko jest po polsku, a link restauracji po angielsku — restauracja ma własne ciasteczko, więc wybór organizatora nie zmienia jej tabletu i odwrotnie. Język da się też ustawić linkiem: dopisz `?lang=en` albo `?lang=pl` (np. dla TV: `/tv/<klucz>?lang=en`). Nie tłumaczą się treści z bazy: imiona, nazwy sal, stolików i dań, uwagi oraz pytania (także baza startowa). Tematy AI powstają w języku osoby, która je losuje.

## Reset danych

Pełny reset jest na karcie wydarzenia w panelu lokalu (`/panel/wydarzenia/<id>`, właściciel i menedżer) w sekcji „Reset danych”. „Resetuj…” otwiera okno z listą rzeczy do wyczyszczenia, każda z opisem i aktualną liczbą: strzały (z prawidłową kwotą), licznik tematów AI, rozsadzenie z historią publikacji, goście i grupy, plan z salami i stolikami, zamówienia z napojami do rachunku (link restauracji zostaje), pytania (wraca baza startowa) oraz linki gości (nowe linki, dostęp gości wyłączony — wydrukowane karteczki przestają działać). Goście pociągają za sobą strzały, licznik AI i rozsadzenie, a plan — rozsadzenie. Jedno kliknięcie „Resetuj zaznaczone” czyści wszystko naraz (jedna transakcja w bazie). Link organizatora i adres TV się nie zmieniają, więc np. po próbie generalnej wystarczy zresetować wszystko i od nowa wgrać dane (także `npm run demo`).

Klient ma na dole swojego panelu `/o/<klucz>` kartę „Reset prób” z tym samym oknem, ale tylko ze strzałami i rozsadzeniem (patrz „Kto prowadzi wydarzenie”).

## Tematy AI

Goście i organizator generują temat do rozmowy od AI w wybranej kategorii. Gość ma najwyżej 25 tematów na wieczór, wszyscy razem (z organizatorem) 1000; organizator nie ma osobnego limitu. Licznik zeruje „Reset danych” → „Licznik tematów AI” (nic innego nie znika). Nieudana próba (np. przekroczony czas 9 s) nie zmniejsza limitu. Tematy nie są nigdzie zapisywane: widzi je tylko osoba, która je wygenerowała.

Domyślnie działa atrapa AI (`AI_PROVIDER=mock` albo brak zmiennej): przykładowe polskie tematy, bez połączenia z siecią i bez kosztów. Tak działają dev, testy i `npm run smoke`.

Żeby używać Claude:

1. W konsoli Anthropic utwórz klucz API i ustaw limit wydatków.
2. Dopisz do `.env` (lokalnie; obok linii z `npm run db:setup`):

   ```bash
   AI_PROVIDER=anthropic
   ANTHROPIC_API_KEY=<klucz>
   # AI_MODEL=claude-haiku-5-5   # opcjonalnie; inny model działa na swoich domyślnych ustawieniach
   ```

   Na serwerze: te same zmienne w `/etc/kolacja/app.env` (patrz „Wdrożenie na VPS”).

3. Uruchom ponownie podgląd (`npx astro preview stop`, potem `npm run preview`; build nie jest potrzebny, sekrety są czytane przy starcie serwera) i wygeneruj jeden temat na `/o/<klucz>/pytania`. Sekcja „Koszty AI” na karcie wydarzenia w panelu lokalu pokazuje aktywnego dostawcę, przy błędzie przyczynę (np. odrzucony klucz) i szacowany koszt; klient widzi tylko licznik tematów.

Bez klucza przy `AI_PROVIDER=anthropic` każda próba od razu się nie udaje, a „Koszty AI” w panelu lokalu mówią dlaczego. Klucz jest sekretem serwera i nigdy nie trafia do przeglądarki ani do repozytorium. Testy nigdy nie łączą się z API Anthropic, a `npm run smoke` wymaga atrapy.

## Plan sali

TV i telefony gości nie pokazują zdjęcia planu, tylko rysunek: kontury sal z nazwami, stoliki z krzesłami i imię każdego gościa przy jego krześle. Rysunek powstaje na `/o/<klucz>/sale` na podstawie wgranego zdjęcia (zdjęcie widać tam tylko jako półprzezroczyste tło):

1. Wgraj zdjęcie planu i dodaj sale.
2. „Zaproponuj układ ze zdjęcia (AI)”: AI (Claude Sonnet 5.5, do 30 s, kilka centów; na atrapie — siatka przykładowa) proponuje położenie i obrót stolików, nowe stoliki, kontury sal i skalę krzeseł. Każda zmiana ma swój ptaszek; odznacz, czego nie chcesz, i „Zastosuj zaznaczone”. Do AI idą tylko zdjęcie oraz nazwy sal i stolików — nigdy dane gości.
3. Popraw ręcznie: przeciągnij stolik, obróć go uchwytem (co 15°, z Shift dowolnie), strzałki przesuwają, `[` i `]` obracają wybrany stolik. „Kontur” przy sali rysuje jej prostokąt. „Skala krzeseł” zmienia rozmiar wszystkich stolików naraz. „Podgląd jak na TV” pokazuje rysunek z imionami.
4. Zmiany rysunku nie ruszają przypisań gości. TV i telefony pokażą nowy rysunek dopiero po „Opublikuj” na stronie rozsadzenia.

Na telefonie gość widzi najpierw swój stolik z imionami przy krzesłach. Przycisk „Pokaż plan sali ze wszystkimi” rozwija całą salę z imieniem każdego gościa przy jego krześle (to samo, co na TV); jego stolik i miejsce są na czerwono. Plan jest szerszy niż ekran: otwiera się w powiększeniu, w którym imiona da się przeczytać, przewinięty do stolika gościa. Przesuwa się go palcem, „−” i „+” zmieniają powiększenie, „Mój stolik” wraca do własnego stolika.

Na bazie z danymi: kopia (`sudo systemctl start kolacja-backup.service`), migracje (`npm run db:migrate -- --remote` przez tunel), potem `npm run deploy:vps`. Do czasu przerysowania TV rysuje dotychczasowy układ z domyślnymi wartościami.

## Zamówienia i restauracja

Na `/o/<klucz>/zamowienia` organizator prowadzi zamówienie jedzenia: każda pozycja to danie (podpowiedzi z dań już wpisanych), ilość, opcjonalna uwaga dla kuchni i dla kogo — osoba (podanie na jej miejsce), stolik (na środek stołu) albo nieprzypisane. Widać sumę pozycji, łączną kwotę, listę „Do przygotowania” i każdą pozycję z ptaszkiem „Wydane”; wszystko da się poprawić albo usunąć. Cenę za sztukę klient tylko widzi — ustawia ją lokal w „Cenniku wydarzenia” (patrz „Kto prowadzi wydarzenie”).

Link dla restauracji (`/r/<klucz>`, na karcie wydarzenia w panelu lokalu i w `npm run links`) działa zawsze, domyślnie jest po angielsku i nie ma cen: lista dań do przygotowania (z uwagami i tym, co jeszcze do wydania), rysunek sali jak na TV oraz, stolik po stoliku, co podać na które miejsce i co na środek stołu. Wydane pozycje są przekreślone. Strona sama odświeża się co 15 s. Miejsca biorą się z **opublikowanego** rozsadzenia: osoba albo stolik spoza opublikowanego planu trafia do „Do ustalenia z organizatorem”. „Wymień link” na karcie wydarzenia w panelu lokalu od razu unieważnia stary link — przekaż obsłudze nowy.

Na obu stronach (u organizatora i w restauracji) obok list jest plan sali. Kliknięcie dania na liście „Do przygotowania” zapala na planie wszystkie miejsca, gdzie ma trafić — krzesła gości albo środek stołu, z numerami sztuk — i rozwija listę sztuk: każdą sztukę (np. „3 · Dąb · m. 7 · Darek”) można wybrać osobno, wtedy świeci tylko jej miejsce. Kliknięcie pojedynczej pozycji przy stoliku zapala jej miejsce. Nad planem jest podpis słowami („Rosół 3/9 → Stolik Dąb · miejsce 7 · Darek”), wydane sztuki są szare, a „Wyczyść” albo Esc gasi zaznaczenie. Na wąskim ekranie plan jest nad listami i przypina się u góry, dopóki coś jest zaznaczone.

Na bazie z danymi ta zmiana wymaga migracji **przed** wdrożeniem kodu: bez niej każda strona organizatora kończy się błędem 500 (panel czyta link restauracji). Kolejność: kopia (`sudo systemctl start kolacja-backup.service`), `npm run db:migrate -- --remote` (wgrywa też migrację planu sali, jeśli jeszcze jej nie było), potem `npm run deploy:vps`. Migracja tylko dodaje: istniejące linki organizatora, TV i gości się nie zmieniają.

## Co dotarło na stół

Gość widzi na swoim telefonie sekcję „Twoje zamówienie”: swoje dania i dania na środek swojego stolika (z opublikowanego rozsadzenia), bez cen. Każdą sztukę zaznacza osobno przyciskiem „Dotarło” (dzbanek × 2 to dwa przyciski) i może to cofnąć. Zaznaczenie organizatora może cofnąć tylko organizator. Przy każdej sztuce widać, kto ją zaznaczył: gość widzi „Ty”, „gość” albo „organizator”, organizator widzi imię gościa. U organizatora (`/o/<klucz>/zamowienia`) „Wydane” dalej zaznacza całą pozycję, a przy pozycjach z kilkoma sztukami są osobne przyciski sztuk („✓ 2 · Basia”); strona odświeża się sama co 5 s. Restauracja widzi „wydane 1 z 2”, a na planie wydane sztuki są szare.

Na bazie z danymi ta zmiana wymaga migracji **przed** wdrożeniem kodu (bez niej telefony gości przestają się odświeżać): kopia, `npm run db:migrate -- --remote`, potem `npm run deploy:vps`. Między migracją a wdrożeniem nie odhaczaj „Wydane”. Migracja tylko dodaje tabelę i funkcje; już odhaczone pozycje zostają wydane (wszystkie sztuki, przez organizatora). Telefony otwarte przed wdrożeniem pokażą nową sekcję dopiero po odświeżeniu strony.

### Napoje do rachunku

Na dole `/o/<klucz>/zamowienia` jest sekcja „Napoje do rachunku” — tylko dla organizatora, do sprawdzenia rachunku przy rozliczeniu z restauracją. Każdy napój to nazwa (podpowiedzi z napojów już wpisanych) i ilość (do 999) — cenę za sztukę ustawia lokal w „Cenniku wydarzenia”, bez przypisania do osób; da się go poprawić albo usunąć. Goście, TV i restauracja napojów nie widzą. Karta z sumą na górze strony pokazuje „Rachunek razem” (dania + napoje) oraz osobno „Dania” i „Napoje”. Reset „Zamówienia i napoje” usuwa też napoje.

Na bazie z danymi ta zmiana wymaga migracji **przed** wdrożeniem kodu (bez niej strona zamówień kończy się błędem 500): kopia, `npm run db:migrate -- --remote`, potem `npm run deploy:vps`. Migracja tylko dodaje tabelę i podmienia dwie funkcje resetu; nic z istniejących danych się nie zmienia.

## Typ miejsca w konkursie strzałów

Obok kwoty gość może (nie musi) wpisać, które miejsce zajmie w rankingu: od 1 do liczby gości. Zapisuje się razem z kwotą i można go zmieniać (albo wyczyścić) do zamknięcia przyjmowania. Telefon ze starą wersją strony (otwartą przed wdrożeniem) wysyła samą kwotę — wtedy zapisany typ zostaje. Ranking nadal liczy się tylko z kwoty. Organizator może wpisać albo poprawić typ za gościa („Popraw” przy gościu na `/o/<klucz>/strzaly`).

W rankingu organizatora podium jest na złoto, srebrno i brązowo (z medalem), a na zielono każdy, kto trafił swoje miejsce. Pod rankingiem jest lista „Trafione miejsca” — do nagrody pocieszenia. Remis zajmuje wszystkie swoje miejsca: gdy dwie osoby dzielą 2. miejsce, trafiają, typując 2 albo 3. „Czytaj od końca” i odczyt bez sieci pokazują typ i trafienie przy każdej osobie. Gość widzi tylko swój typ, nigdy cudzych i nie wie, czy trafił.

Na bazie z danymi ta zmiana wymaga migracji **przed** wdrożeniem kodu (bez niej strona gościa i `/strzaly` kończą się błędem): kopia (`sudo systemctl start kolacja-backup.service`), `npm run db:migrate -- --remote`, potem `npm run deploy:vps`. Migracja tylko dodaje kolumnę i funkcję; istniejące strzały, linki i klucze zostają bez zmian.

## Skrypty

- `npm run dev`, `npm run build`, `npm run preview`: serwer deweloperski, build produkcyjny, podgląd buildu.
- `npm test`: testy jednostkowe i integracyjne. Integracyjne działają tylko wtedy, gdy baza z `DATABASE_URL` nazywa się `*_local` (sprawdza to `current_database()` serwera, nie adres — baza produkcyjna przez tunel na `127.0.0.1` nie jest lokalna), inaczej są pomijane.
- `npm run lint`, `npx astro check`: lint i sprawdzanie typów.
- `npm run db:up`: lokalny PostgreSQL 17 (`compose.yaml`, 127.0.0.1:55432).
- `npm run db:setup`: zakłada bazę `kp_local` (`db/provision.sql`), ustawia hasła ról lokalnych, wgrywa migracje i wypisuje linie do `.env` (jedyny plik ze zmiennymi; stary `.dev.vars` z czasów Cloudflare nie jest już używany). `npm run db:reset`: usuwa i zakłada `kp_local` od nowa (tylko bazy `*_local`).
- `npm run db:migrate -- [--dry-run] [--remote]`: wgrywa brakujące migracje z `db/migrations/` jako `kp_owner` (`MIGRATION_DATABASE_URL`; rejestr `kp_meta.migration`, każda w osobnej transakcji). Baza o nazwie innej niż `*_local` wymaga `--remote`. `npm run db:status`: wgrane, brakujące i niezgodne migracje; kod 1, gdy baza nie jest zgodna z repozytorium.
- `npm run event:create`: zakłada wydarzenie (z nową restauracją albo w istniejącej: `--restaurant-id`) z bazą startową pytań w bazie z `.env` i wypisuje jego linki; najpierw podaje, do jakiej bazy pisze.
- `npm run links`: wypisuje wszystkie wydarzenia (restauracja · nazwa, id) z linkiem organizatora, adresem TV i linkiem restauracji.
- `npm run platform:admin -- <email> [--name "<imię>"] [--remote]`: zakłada (albo znajduje) konto administratora platformy i wypisuje jednorazowy link do ustawienia hasła; najpierw podaje host bazy, a baza o nazwie innej niż `*_local` wymaga `--remote` (tak samo `npm run retention`). Link jest sekretny.
- `npm run smoke`: test HTTP macierzy dostępu na działającym serwerze (`BASE_URL`, domyślnie `http://localhost:4321`). Działa tylko z lokalną bazą (`*_local`) w `.env` (tą samą co serwer): przy każdym uruchomieniu zakłada w nim własne dwie restauracje z wydarzeniami (A do wszystkich sprawdzeń, B do sprawdzenia, że linki A nie sięgają do B) i własne konta personelu (logowanie, limit prób, sesje, panel, panel platformy z trzecią restauracją, wydarzenia lokalu z menedżerem, zespół lokalu, tryb wsparcia administratora z dziennikiem) i nie rusza innych wydarzeń ani kont, więc można go puszczać wielokrotnie na tej samej bazie. `npm run preview` czyta `.env` przy starcie, więc po zmianie `.env` uruchom podgląd ponownie.
- `npm run deploy:vps -- [--dry-run] [--rollback] [--allow-branch]`: wdrożenie na VPS (patrz niżej) — uruchamia je tylko właściciel projektu; `--dry-run` tylko wypisuje kroki.
- `npm run demo -- [--name "<nazwa>"] [--plan <obraz>] [--venue <json>] [--menu <csv>] [--reset]`: przygotowuje w LOKALNEJ bazie restaurację demo do pokazu przepływu 1–7 (scenariusz: `docs/scenariusz-pokazu.md`) przez API działającego serwera (`BASE_URL`; uruchom najpierw `AI_PROVIDER=mock npm run preview`). Jedna stała „Restauracja demo” (znajdowana po właścicielu `wlasciciel@demo.stolik`) przygotowana jak w aplikacji: administrator platformy (`admin@demo.stolik` / `demo-admin-1` — jedyne konto zakładane w bazie) zakłada ją z zaproszeniem właściciela (`demo-wlasciciel-1`), właściciel zaprasza menedżera (`menedzer@demo.stolik` / `demo-menedzer-1`) i kelnera (`kelner@demo.stolik` / `demo-kelner-1`) i ustawia markę i retencję, menedżer wprowadza menu lokalu i szablon sali „Cały lokal (szablon demo)” (domyślnie z `scripts/demo-data/menu.csv`, `scripts/demo-data/sala.json` i wygenerowanego planu: 3 sale, 14 stolików, 98 miejsc) i tworzy z niego pięć wydarzeń: „Impreza firmowa Acme (demo)” dziś (80 gości: 30 wklejonych, 50 z CSV z dietami, grupy, nieobecna, przypięta, opublikowany rozkład, strzały, zamówienia z menu, potwierdzenia z wyborem dania, dokładka kelnera, kelner na imprezę, pub quiz, marka klienta), „Wigilia firmowa (demo)” (lokal prowadzi), „Rocznica firmy (demo)”, „Urodziny Ani (demo)” (minione) i „Komunia Zosi (demo)” (archiwum, dane gości usunięte po terminie); płatne moduły odblokowuje administrator w zalogowanej wizycie wsparcia. Każde uruchomienie odświeża wydarzenia (nowe linki); szablon i menu zostają, gdy istnieją (prawdziwy plan i menu poprawione w aplikacji przetrwają), a `--plan`, `--venue`, `--menu` i `--reset` budują je od nowa z plików; `--name` zmienia nazwę restauracji. Konto ze zmienionym hasłem wraca przez „Nowy link” w aplikacji. Wypisuje konta i linki pogrupowane według kroków 1–7. Na bazie innej niż `*_local` nie działa (stałe hasła demo) — tam restaurację demo przygotowuje się ręcznie według scenariusza.
- `npm run load:local -- [--phones 200] [--events 1] [--seconds 25] [--keep]`: lokalny pomiar obciążenia przy pełnej skali (150 gości, 60 stolików, cztery po 30 miejsc). Zakłada własne wydarzenie(a), odpytuje je jak 200 telefonów i TV, publikuje zmieniony rozkład i wypisuje czasy odpowiedzi, rozmiary, czas dotarcia publikacji (cel ≤ 5 s). Działa tylko z bazą `*_local` (uruchom `AI_PROVIDER=mock npm run preview`; na VPS — baza `kp_load_local`, patrz `docs/ops/vps.md`); `--keep` zostawia duże wydarzenie do obejrzenia i wypisuje jego linki.

## CI

GitHub Actions (`.github/workflows/ci.yml`) na każdym pushu i PR do `main`:

- `ci`: lint, `astro check`, `npm test` (bez testów bazy) i build.
- `smoke`: kontener usługi `postgres:17` przygotowany przez `db/provision.sql`, `npm run db:migrate` i `npm run db:status`, `npm test` z testami bazy, build, podgląd produkcyjny i `npm run smoke` z jednorazowym `RETENTION_TOKEN` (`openssl rand -hex 32` w trakcie przebiegu, nie sekret repozytorium).

CI niczego nie wdraża i nie ma dostępu do serwera: wdrożenie uruchamiasz sam (`npm run deploy:vps`).

## Wdrożenie na VPS

Aplikacja i jej baza działają na jednym VPS w seohost (serwery w Polsce):

- serwer Node 24 jako usługa systemd `kolacja.service` (użytkownik `kolacja`, `HOST=127.0.0.1`, `PORT=4321`, wydanie w `/srv/kolacja/current`); zmienne w `/etc/kolacja/app.env` (0600): `DATABASE_URL`, `RETENTION_TOKEN` (≥ 32 znaki, `openssl rand -hex 32` uruchomione na serwerze), `AI_PROVIDER`, opcjonalnie `ANTHROPIC_API_KEY` i `AI_MODEL`;
- PostgreSQL 17 na tym samym serwerze: słucha tylko na localhost, strefa UTC, baza `kp_prod`, role `kp_owner` (migracje) i `kp_app` (aplikacja);
- proxy Caddy (albo vhost nginx, jeśli serwer już go używa) z TLS dla jednej domeny: przekazuje ruch na `127.0.0.1:4321`, sam ustawia `Host`, `X-Forwarded-Proto` i `X-Forwarded-Host` (nadpisuje to, co przysłał klient), przepuszcza treść do 5 MB i nie prowadzi access logu (ścieżki zawierają klucze).

Pliki serwera (jednostki systemd, skrypty, konfiguracja proxy, journald i Postgresa, reguła sudoers) są w `ops/vps/`; pełna instrukcja: `docs/ops/vps.md`, kolejność uruchomienia: `context/changes/own-postgres/launch-checklist.md`. Poprzedni hosting (funkcja AWS Lambda i projekt Supabase) został jako nietykalne archiwum kolacji z 2026-11-08 — wydrukowane wtedy karteczki QR prowadzą na jego stary adres.

### Przygotowanie (raz)

1. Na serwerze: `sudo -u postgres psql -v ON_ERROR_STOP=1 -v db=kp_prod -f provision.sql` (kopia `db/provision.sql`; zakłada role, bazę i rozszerzenia, można go puszczać wielokrotnie). Hasła ról ustaw interaktywnie (`sudo -u postgres psql -c '\password kp_owner'`, tak samo `kp_app`), nigdy w pliku.
2. Na swoim komputerze tunel do bazy i migracje (hasło wpisujesz do zmiennej, nigdy do adresu ani do pliku):

   ```bash
   ssh -N -L 55433:127.0.0.1:5432 <host>   # w osobnym terminalu
   read -rs PGPASSWORD; export PGPASSWORD
   MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod npm run db:migrate -- --remote
   ```

   Skrypt wypisuje bazę docelową (`kp_prod` na 127.0.0.1:55433) przed wgraniem. Pusta baza dostaje od razu wszystkie migracje; `npm run db:status` sprawdza zgodność z repozytorium.

3. Plik `/etc/kolacja/app.env` (0600) ze zmiennymi wyżej i jednostki z `ops/vps/` według `docs/ops/vps.md`.

### Wdrożenie

Plik `.env.vps` w katalogu projektu (jest w `.gitignore`):

```bash
VPS_SSH=<alias ssh serwera>
MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod   # przez tunel; hasło tylko w PGPASSWORD
# VPS_PUBLIC_URL=https://<domena>                                     # opcjonalnie: sprawdzenie adresu publicznego
```

```bash
npm run deploy:vps -- --dry-run   # same kroki, nic nie zmienia na serwerze
npm run deploy:vps
```

Skrypt odmawia przy niezatwierdzonych zmianach i na gałęzi innej niż `main` (bez `--allow-branch`). Potem: build, sprawdzenie rejestru migracji (kod 1, jeśli baza nie ma którejś migracji z repozytorium albo jej suma się nie zgadza), `rsync` do `/srv/kolacja/releases/<git-sha>/`, atomowe przełączenie `/srv/kolacja/current`, restart `kolacja.service`, sprawdzenie `http://127.0.0.1:4321/` na serwerze, samosprawdzenie usuwania danych gości (`kolacja-retention-dryrun.service`, niżej) i — gdy jest `VPS_PUBLIC_URL` — odpowiedź 200 przez https. Zostaje 5 ostatnich wydań; `npm run deploy:vps -- --rollback` wraca do poprzedniego i restartuje usługę. Migracje zawsze idą **przed** kodem, który z nich korzysta.

### Pierwsze uruchomienie

Baza produkcyjna trzyma wszystkie restauracje platformy: nie usuwaj w niej niczego poleceniami SQL — `public.event` to wydarzenia wszystkich restauracji, a z wydarzeniem kaskadowo znikają jego goście, linki i reszta danych. Wydarzenie usuwa się w panelu; dane gości po terminie usuwa codzienne zadanie (niżej), a ręcznie `npm run retention -- --remote`. `npm run smoke`, `npm run demo` i `npm run load:local` odmawiają bazy o nazwie innej niż `*_local`.

1. Pierwsze wdrożenie na `AI_PROVIDER=mock`.
2. Pierwszy administrator platformy, przez tunel: `DATABASE_URL=postgres://kp_app@127.0.0.1:55433/kp_prod BASE_URL=https://<domena> npm run platform:admin -- <twój e-mail> --remote` (hasło `kp_app` w `PGPASSWORD`). Skrypt wypisuje host bazy i link `https://…/haslo/<token>`; otwórz go, ustaw hasło i zaloguj się na `/logowanie`. Link jest sekretny i działa raz.
3. Sprawdzenie ręczne (smoke działa tylko lokalnie): w `/panel/platforma` „Nowa restauracja” z Twoim e-mailem jako właściciela (restauracja testowa; konto z hasłem nie dostaje zaproszenia, restauracja jest od razu w `/panel`). Na jej stronie „Nowe wydarzenie”, na karcie wydarzenia otwórz linki klienta, TV i tabletu; po dodaniu gościa i włączeniu linków gości na `/o/<klucz>/linki` także jego link (linki i karteczki są `https://`). Potem „Usuń trwale” na karcie wydarzenia (znika z danymi gości i linkami) i „Wyłącz” restaurację testową na liście platformy (restauracji nie da się usunąć).
4. AI: w `/etc/kolacja/app.env` ustaw `AI_PROVIDER=anthropic` i `ANTHROPIC_API_KEY` (z limitem wydatków w konsoli Anthropic), potem `sudo systemctl restart kolacja.service`.
5. Restauracje: „Nowa restauracja” w `/panel/platforma` z e-mailem właściciela; jednorazowy link zaproszenia przekazujesz mu sam (aplikacja nie wysyła e-maili). Właściciel zakłada wydarzenia w swoim panelu („Nowe wydarzenie”) i zaprasza zespół. Karteczek QR i linków nie drukuj, dopóki docelowa domena nie działa: adres jest w każdym linku i kodzie QR.

### Codzienne usuwanie danych gości

Restauracja ustawia, ile dni po wydarzeniu przechowywać dane gości (domyślnie 30). Po tym terminie aplikacja usuwa je przed każdym otwarciem wydarzenia, ale wydarzenia, których nikt już nie otwiera, czyści dopiero codzienne zadanie: timer `kolacja-retention.timer` codziennie o 4:15 czasu polskiego (`Europe/Warsaw`, `Persistent=true` — przebieg pominięty przy wyłączonym serwerze nadrabia po starcie) uruchamia `retention-call.sh`. Skrypt czyta `RETENTION_TOKEN` z `/etc/kolacja/app.env` i wysyła `{"job":"guest-data-retention","token":…}` przez standardowe wejście `curl` (nigdy w argumentach) jako `POST` na `http://127.0.0.1:4321/api/jobs/retention`; aplikacja usuwa dane gości wszystkich wydarzeń po terminie i odpowiada samymi liczbami. Bez właściwego tokenu ta ścieżka odpowiada 404 jak każdy zły link. Token nie opuszcza serwera; nowy token = zmiana w `app.env` i `sudo systemctl restart kolacja.service`.

Każde `npm run deploy:vps` uruchamia `kolacja-retention-dryrun.service`: to samo wywołanie z `"dryRun":true` (nic nie usuwa, tylko liczy) — gdy się nie uda, wdrożenie kończy się kodem 1. Wynik: `journalctl --namespace=kolacja -u kolacja-retention --since yesterday` (same liczby, bez imion). Dopóki zadanie nie działa, dane po terminie dalej usuwa otwarcie wydarzenia, przeglądanie panelu (co 10 minut, do 25 wydarzeń) i ręcznie `npm run retention -- --remote`.

### Kopie zapasowe

Timer `kolacja-backup.timer` codziennie o 4:45 (`Europe/Warsaw`) uruchamia `backup.sh`: `pg_dump` bazy `kp_prod` zaszyfrowany kluczem publicznym `age` (klucz prywatny jest tylko offline), 7 ostatnich kopii na serwerze (`/var/backups/kolacja/`) i wysyłka do S3 w regionie eu-central-1 (Frankfurt), gdzie kopie wygasają po 14 dniach. Nieudana wysyłka kończy usługę błędem i zostawia kopię lokalną. Przed każdym wydarzeniem i przed migracją na bazie z danymi: `sudo systemctl start kolacja-backup.service`. Próbne odtworzenie: `docs/ops/vps.md`.

Po każdym prawdziwym odtworzeniu: `npm run retention -- --remote` i ponowne usunięcie gości, których usunięto po czasie kopii (zapytaj organizatorów) — inaczej usunięte dane wracają.

### Logi i limity

- Logi: journald w osobnej przestrzeni `kolacja`, trzymane 14 dni (`journalctl --namespace=kolacja -u kolacja -f`). W czasie wieczoru patrz też na `top` i `free -m`.
- Serwer ma jeden współdzielony vCPU; wynik testu obciążenia (200 telefonów, publikacja widoczna ≤ 5 s) i co sprawdzić po wdrożeniu: `docs/architecture/scale-and-deploy.md`.
- Plan sali: najwyżej 4 MB (proxy przepuszcza do 5 MB). Odczyt układu przez AI wysyła zdjęcie zmniejszone w przeglądarce (≤ 1,5 MB) i trwa do 25 s.
