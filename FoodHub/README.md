# FoodHub

Piață de livrare pentru București. [Cerințe](BRD.md) · [Plan de design](DESIGN.md).

## Pornire locală pe Windows

Node.js 24 sau mai nou, npm și un browser actual cu passkeys (Windows Hello sau o cheie compatibilă).

```powershell
npm ci
$env:LOCAL_MAIL='1'
npm start
```

Deschide **http://localhost:3010**. Folosește numele `localhost`, nu adresa IP. `PORT` schimbă portul înainte de prima pornire. `LOCAL_MAIL=1` este un transport de test doar pentru localhost, nu trimite e-mailuri. Fără acesta sau o configurație de e-mail, înscrierile sunt închise.

1. Pe calculatorul serverului citește privat `Get-Content .\data\operator-setup`. În **Intră în cont → Configurează operatorul**, introdu codul și o parolă de minimum 12 caractere, apoi înregistrează cheia de acces. Codul se șterge după configurare. Pentru reconectare folosește **Acces operator**.
2. În alt profil de browser alege **Intră în cont → Creează cont**. Pentru fiecare dintre cele două coduri, recitește `Get-Content .\data\last-mail.txt` în modul local. Creează passkey-ul, confirmă activarea, apoi trimite actul și selfie-ul cu provocarea scrisă de mână. În teste folosește imagini fictive distincte, nu documente reale. Operatorul aprobă sau respinge din **Contul meu → Verificări de identitate**. După aprobare, membrul se autentifică prin e-mail și passkey.
3. Din **Pentru restaurante** în subsol sau **Contul meu → Restaurantul meu**, publică un restaurant și preparate. Folosește un cont diferit pentru a comanda. Deschide **Comenzi primite** pentru acceptare, ETA și livrare. Istoricul și coada se actualizează la 10 secunde când sunt deschise; actualizarea automată se suspendă în timpul editării unei estimări.
4. Restaurantele demonstrative (cu notă și fotografii locale din Unsplash) permit explorare și simulare numerar, fără livrare, card sau personal care să proceseze comenzile. Pentru un flux complet folosește restaurantul propriu. `DEMO=0` ascunde exemplele.

## Demo local fără cont IdentityHub

După `npm ci`, rulează `npm run demo` și deschide **http://127.0.0.1:3011**. Nu trebuie pornit serverul principal. Alege [Client demo](http://127.0.0.1:3011/?demo=customer), [Restaurant demo](http://127.0.0.1:3011/?demo=business) sau [Administrator demo](http://127.0.0.1:3011/?demo=admin). Poți schimba profilul din **Schimbă rolul** sau poți deschide două file simultan.

Serverul ascultă doar pe `127.0.0.1`, fără autentificare. Toți utilizatorii locali ai calculatorului pot folosi aceleași date de test. Folosește doar informații fictive. Meniul, comenzile și indicatorii persistă în `data\local-demo`, separat de site și de testele operatorului. Administratorul demo are acces doar la indicatorii demo și profilurile fictive. Nu există în acest proces operații IdentityHub, aprobare de identități sau plăți Stripe.

## Testare cu operatorul pe site-ul principal

După pasul 1, alege **Contul meu → Testează profilurile demo**. În modul local sunt create trei profiluri de test: **Administrator demo**, **Restaurant demo** (Bistro Demo) și **Client demo**. Nu necesită parole partajate. Operatorul poate deschide clientul și restaurantul în file separate sau folosi **Schimbă rolul**. Plasează o comandă ca client, deschide **Comenzi primite** la restaurant, acceptă, actualizează ETA, apoi revino la **Comenzile mele** la client. **Ieși din demo** revine la site.

Doar operatorul autentificat poate utiliza aceste profiluri fixe. Nu se schimbă sesiunea IdentityHub și nu se pot selecta conturi reale. Meniul și comenzile de test persistă separat în `demo-content.sqlite` și `demo-orders.sqlite`, fără Stripe. `DEMO=0` sau o origine nelocală dezactivează spațiul de test.

**Contul meu → Indicatori** arată conversia coșurilor, refuzurile, timpul până la acceptare și abaterea absolută față de ultima estimare pe 30 de zile. Coșurile sunt numărate de la primul produs, o singură dată per identificator aleatoriu. Comenzile cu card sunt numărate numai după confirmare. Pentru spațiul de test, folosește **Indicatori demo**.

## Meniuri și promoții

În **Restaurantul meu → Setări** scrie sau șterge anunțul promoțional. La fiecare preparat, alege o secțiune sau scrie una proprie, marchează recomandările și configurează reducerea procentuală (0 pentru dezactivare). Reducerea se rotunjește la ban pe unitate; taxa de livrare se adaugă separat. Textul anunțului nu acordă singur reducerea.

În **Promoții și reduceri**, selectorul filtrează ofertele separat de lista restaurantelor. Tipul restaurantului include anunțuri și reduceri, iar secțiunea meniului include doar preparatele reduse din acea secțiune. Alege **Toate categoriile** pentru resetare.

## Configurare server

- Un singur proces, ascultă pe `127.0.0.1`. Pentru un domeniu dedicat setează `PUBLIC_ORIGIN` la originea HTTPS exactă, fără slash final. Proxy-ul local păstrează Host și Origin, acceptă încărcări de 16 MB și limitează traficul. IdentityHub vede IP-ul proxy-ului, deci limitele pe IP sunt comune; adaptează acest aspect înainte de trafic public.
- Folosește un director `FOODHUB_DATA` nou pentru fiecare origine și mediu. Implicit `.\data`. Protejează accesul la director și salvează-l integral cu procesul oprit (inclusiv `identity.key`, bazele SQLite și cursorul). Nu publica acest director. Doar `public` și resursele statice declarate sunt servite. Nu reutiliza datele de test în producție.
- Configurează `EMAIL_PROVIDER=smtp`, `SMTP_URL` cu schemă `smtps://` și `MAIL_FROM` în mediul procesului. Dezactivează `LOCAL_MAIL`. Pentru factor e-mail suplimentar setează `MFA_POLICY=email`. Mesajele de sistem IdentityHub pot fi în engleză.
- Pentru plata online setează `STRIPE_SECRET_KEY` și `STRIPE_WEBHOOK_SECRET` în mediul procesului. Configurează webhook-ul Stripe `POST /stripe` pentru `checkout.session.completed` și `checkout.session.expired`. Pentru test local folosește Stripe CLI cu `stripe listen --forward-to localhost:3010/stripe` și cheile de test corespunzătoare. Confirmarea are loc pe server, nu prin URL-ul de revenire. Dacă întârzie webhook-ul, clientul poate verifica plata din istoric. Verifică în Stripe rambursările în curs. Fără ambele chei rămâne doar plata numerar.
- `identityhub` și `content` sunt copii locale ale modulelor runtime din proiectele indicate. Versiunea Sharp este unificată pentru a folosi același libvips pe Windows. Sunt incluse numai operațiile necesare FoodHub, fără a expune endpoint-ul generic IdentityHub.

## Teste

```powershell
npx playwright install chromium --only-shell
npm test
```

Testul de browser folosește două contexte Chromium, autentificatoare virtuale, transport local de e-mail și date temporare. Testele de plată folosesc un client Stripe simulat. Verifică separat contul Stripe de test, webhook-ul și livrarea SMTP înainte de lansare.

Testele demo folosesc file separate pentru client și restaurant, cu ecrane tactile emulate la 320, 360 și 390 px. Acoperă actualizările de meniu și promoții, reconfirmarea prețului, editarea comenzii, ETA, livrarea, încasarea numerarului, anularea și refuzul. Pentru a repeta aceste fluxuri în WebKit:

```powershell
npx playwright install webkit
$env:MOBILE_BROWSER='webkit'
node --test test\local-demo.test.js
Remove-Item Env:\MOBILE_BROWSER
```
