# FoodHub | Cerințe de business

**Piață:** București, toate cele șase sectoare. Interfață în română, sume finale în lei (RON). Obiectiv: un restaurant independent poate publica și livra o comandă fără intervenția platformei după verificarea contului.

| Actor | Flux și criterii de acceptare |
| --- | --- |
| Vizitator | Poate căuta după restaurant, preparat sau categorie, compara taxa și timpul, salva favorite pe dispozitiv și modifica un coș. Schimbarea restaurantului cere confirmare. |
| Membru | Identitate de adult aprobată de operator prin IdentityHub. Adresa privată se poate reutiliza. Înainte de confirmare vede cantitățile, taxa, totalul, intervalul și metoda de plată. O ofertă schimbată cere reconfirmare. |
| Client | Poate modifica produsele, adresa și indicațiile sau anula o comandă numerar până la acceptare. Pentru card modifică înainte de plata găzduită; după plată nu se schimbă suma. Vede istoricul, starea și ora estimată. |
| Restaurant | Un cont verificat poate administra un restaurant. Publică nume, categorie, fotografie, taxă și durată; poate opri comenzile, crea/modifica/retrage preparate și marca indisponibilitatea. Nu poate administra alt magazin. |
| Personal livrare | Restaurantul organizează transportul și actualizează ETA. Acceptă, prepară, expediază și confirmă livrarea și încasarea numerarului. Poate refuza înainte de acceptare; pentru card se solicită rambursarea. |
| Operator | Înrolare inițială privată, autentificare cu parolă și passkey, verificare document, selfie și cod, aprobare sau respingere. Dovezile nu intră în catalog sau comenzi. |

**Meniu și promoții:** restaurantul poate grupa preparatele în secțiuni standard sau proprii, evidenția recomandări, publica un anunț și aplica reduceri procentuale pe preparat. Prima secțiune a paginii prezintă ofertele disponibile, filtrabile după tipul restaurantului sau secțiunea preparatului fără a filtra lista principală. Reducerile afișează ambele prețuri. Comenzile păstrează prețul confirmat.

**Testare:** operatorul local poate schimba profilul de test între administrator, restaurant și client într-un spațiu separat de conturile, plățile și comenzile reale.

**Succes:** urmărim conversia coș-comandă, comenzile refuzate, diferența față de ETA și timpul până la acceptare. Lansarea necesită verificarea fluxurilor pe mobil și desktop, izolarea magazinelor, persistență și reconcilierea plăților.

**Limite:** un singur oraș, adresă declarată fără geocodare, fără GPS, flotă, comisioane automate sau decontări separate. Stripe încasează într-un cont al platformei; decontarea cu partenerii este externă. Înainte de lansarea publică sunt necesare acorduri comerciale, verificarea comercianților, politici pentru datele de identitate, retenție, alergeni, fiscalitate și suport pentru litigii.
