"use strict";
/* Allenamento GGR — puzzle e quiz basati sulla guida video Chippin Cards
   (versione corretta) e sulla lista reale Cer0 #7 Chicago.
   Scelte ragionate su stati concreti; alcuni puzzle in 2 step.
   Progresso solo locale (localStorage), nessun dato su Supabase. */
(function () {
var LS = "cyberpunk-ggr-training-v1";
function O(t, ok, why) { return { t: t, ok: !!ok, why: why }; }
function P(id, mod, title, diff, state, cards, q, options, guide, steps) {
  return { id: id, mod: mod, title: title, diff: diff, state: state, cards: cards || [],
           q: q, options: options, guide: guide, steps: steps || null };
}
var MODULES = [
  { id: "fondamenta", name: "1 · Fondamenta: vendite ed eddies", desc: "Fermati a 7 eddies, vendi solo tag Sell, tieni 1 €$ aperto." },
  { id: "mulligan", name: "2 · Mulligan Cer0", desc: "Attacker ≤5 + vendibili pulite; senza, rimanda." },
  { id: "sequenziamento", name: "3 · Sequenziamento del turno", desc: "Call casuale, Padre, coppie Gig di Pepe, Johnny." },
  { id: "overwatch", name: "4 · V + Overwatch", desc: "Go Solo a 10, Quick difensiva, bait e scarti." },
  { id: "relapse", name: "5 · Memory Relapse", desc: "Timing, Street Cred pari, recupero dal trash con V." },
  { id: "race", name: "6 · Race, Gig e overtime", desc: "Quale Gig rubare, chiudere a 7, overtime immediato." },
  { id: "matchup", name: "7 · Matchup e sideboard Cer0", desc: "BBG, YYB campo largo, mirror, GRR e cambi 40+7." }
];
var PUZZLES = [
P("f1","fondamenta","Cosa puoi vendere?",1,
  "Turno 2. Eddies: 4. Mano: Pepe Najarro (Unit 4), Memory Relapse (Program 4, Sell), Sandevistan (Gear 3, Sell), Meredith Stout (Unit 4). Vuoi salire di eddies senza perdere il piano.",
  ["MS01-086","MS01-100","MS01-095","MS01-014"],
  "Quale vendita è corretta?",
  [O("Vendi Pepe: è una Unit forte, vale un eddie come le altre",0,"Illegale: si vende solo ciò che ha il tag Sell. Le Unit non si vendono mai."),
   O("Vendi Sandevistan e tieni Pepe/Meredith come board, Memory Relapse come munizione",1,"Corretto: Gear/Program con Sell sono le vendite pulite; le Unit sono board o scarto per Overwatch."),
   O("Vendi Memory Relapse: costa 4, tanto la recuperi con V dalle vendite",0,"Doppio errore: la guida dice di non venderla senza necessità, e V recupera dal trash, non dalle vendite. Venduta è persa."),
   O("Vendi Meredith e giochi Pepe",0,"Illegale: Meredith è una Unit senza tag Sell.")],
  "Guida: «Si vende solo ciò che ha il tag Sell. Le Unit non si vendono.»"),
P("f2","fondamenta","Fermati a 7",1,
  "Turno 5. Eddies: 7. Mano: Overwatch, Johnny Silverhand, Synapse Burnout, Peace Offering. Campo: Meredith ready. L'oppo è a 4 Gig, tu a 4.",
  ["MS01-093","MS01-011","MS01-102","MS01-101"],
  "Vendi ancora per arrivare a 8-9 eddies?",
  [O("Sì: più eddies = più opzioni, vendo Peace Offering",0,"Oltre 7-8 gli eddies extra non servono e la carta in mano vale come munizione Overwatch o trick."),
   O("No: resto a 7, tengo le carte come munizioni/trick e 1 €$ aperto per Quick/Call",1,"La guida: «Fermati a 7 eddies, a volte 8. Oltre non serve.» Le carte in mano sono munizioni da scarto."),
   O("Vendo Johnny per salire e giocare Overwatch subito",0,"Johnny è una Unit: non si può vendere. E Overwatch senza host pronto spreca il perno del mazzo.")],
  "Guida: «Fermati a 7 eddies, a volte 8.»"),
P("f3","fondamenta","L'eddie aperto",2,
  "Fine del tuo turno. Overwatch equipaggiata a V scoperta e ready. Mano: Synapse Burnout + una carta costo 5. Eddies disponibili: 2. L'oppo ha una Unit costo 5 pronta ad attaccare un Gig.",
  ["MS01-093","MS01-005A","MS01-102"],
  "Come chiudi il turno?",
  [O("Spendo tutto per un Gear extra: Overwatch funziona comunque",0,"La Quick di Overwatch costa 1 €$ oltre allo Spend dell'host: senza eddie aperto non si attiva."),
   O("Tengo almeno 1 €$ aperto: l'oppo deve giocare intorno a Overwatch/Synapse/Call",1,"Corretto: 1 €$ aperto + scarto costo 5 = l'attaccante spent costo 5 muore prima di rubare."),
   O("Scarto subito la carta costo 5 per pescare",0,"Quella carta è la munizione che rende Overwatch letale contro l'attaccante costo 5.")],
  "Guida: «Tieni 1 eddie aperto quando puoi.»"),
P("f4","fondamenta","Vendita o munizione?",2,
  "Turno 3. Eddies: 5. Mano: MaxTac AV (Unit 5), Wild in the Streets (Program 5, Sell), Mantis Blades (Gear 1, Sell), Corpo Security (Unit 2). Campo vuoto, oppo con una Unit spent costo 4.",
  ["MS01-080","MS01-105","MS01-025","MS01-076"],
  "Linea migliore?",
  [O("Vendo Wild, gioco MaxTac AV e attacco",0,"Wild è la tua rimozione per Unit spent: venderla per un turno di anticipo butta la risposta alla minaccia in campo."),
   O("Vendo Mantis Blades, salgo a 6, tengo Wild per la Unit spent e sviluppo Corpo Security",1,"Vendita pulita dal Gear economico, rimozione conservata, board presente: GGR vince restando avanti in board."),
   O("Vendo MaxTac AV e rimuovo con Wild",0,"MaxTac AV è una Unit: non vendibile.")],
  "Guida: GGR è tempo — avanti di una o due unità in board."),
P("m1","mulligan","Mano da tenere",1,
  "Mano iniziale (Cer0): MaxTac Squadron (Unit 3), Pepe Najarro (Unit 4), Mantis Blades (Sell), Peace Offering (Sell), Sandevistan (Sell), Memory Relapse (Sell).",
  ["MS01-082","MS01-086","MS01-025","MS01-101","MS01-095","MS01-100"],
  "Keep o mulligan?",
  [O("Mulligan: niente Johnny, mano debole",0,"Hai due attacker ≤5 e vendite pulite fino a 7: è esattamente la forma che la guida vuole."),
   O("Keep: attacker early + vendibili fino a 7 + Memory Relapse",1,"Corretto: board early, curva di vendita pulita, Relapse in mano."),
   O("Keep solo se parto io, altrimenti mulligan",0,"La mano funziona in entrambi i ruoli: pressione e risorse ci sono.")],
  "Guida: mano buona = Unit early + vendite pulite fino a 7."),
P("m2","mulligan","Senza attacker",1,
  "Mano iniziale: Johnny Silverhand (6), (Don't Fear) The Reaper (7), Overwatch (4), Wild in the Streets (5), Sandevistan (3), Memory Relapse (4). Tutte vendibili o quasi, zero Unit ≤5.",
  ["MS01-011","MS01-098","MS01-093","MS01-105"],
  "Keep o mulligan?",
  [O("Keep: carte fortissime, vendo fino a Johnny",0,"Senza attacker early perdi la board e GGR senza board perde anche con la rimozione migliore in mano."),
   O("Mulligan: nessun attacker ≤5, il mazzo non parte",1,"Regola Cer0/Chippin: senza attacker ≤5 è mulligan, anche con carte potenti."),
   O("Keep: Overwatch equipaggiata a una Legend basta",0,"Overwatch senza board e senza host pronto è un perno senza leva.")],
  "Guida: se manca board early o vendite pulite, è mulligan."),
P("m3","mulligan","Solo Unit, niente vendite",2,
  "Mano iniziale: Corpo Security (2), MaxTac Squadron (3), Pepe (4), Meredith (4), MaxTac AV (5), Johnny (6). Sei Unit, zero carte con tag Sell.",
  ["MS01-076","MS01-082","MS01-086","MS01-014","MS01-080","MS01-011"],
  "Keep o mulligan?",
  [O("Keep: board garantita per tre turni",0,"Senza vendite resti fermo a pochi eddies: non giochi le Unit grosse né tieni 1 €$ aperto per le Quick."),
   O("Mulligan: mancano le vendite pulite, la curva si blocca",1,"Servono entrambe le metà: Unit early E vendibili fino a 7."),
   O("Keep e vendo Johnny al turno 3",0,"Johnny è una Unit: non si vende.")],
  "Guida: «una mano buona ha Unit early da giocare e vendite pulite fino a 7; se manca una delle due, è mulligan.»"),
P("m4","mulligan","Mano contro BBG",2,
  "Sai che l'oppo è BBG (Alt/Hanako/Jackie). Mano: Corpo Security (2), Meredith (4), Pepe (4), Mantis Blades (Sell), Peace Offering (Sell), Synapse Burnout (Sell). Parti tu.",
  ["MS01-076","MS01-014","MS01-086"],
  "Keep? E qual è il piano turno 1?",
  [O("Keep, turno 1 Corpo Security per proteggermi dai Voodoo Boy",0,"È l'errore tipico contro blu: Corpo Security non fa abbastanza e muore alle rimozioni blu."),
   O("Keep, pressione: sviluppo attacker e Call presto per andare Go Solo, forzo le rimozioni blu",1,"Contro BBG la linea è flip/Go Solo il prima possibile e costringere blu a spendere risorse invece di sviluppare."),
   O("Mulligan: contro blu serve Johnny in mano",0,"Hai attacker e vendite: la mano è buona, è il piano difensivo a essere sbagliato.")],
  "Guida BBG: «flippa Legends e vai Go Solo il prima possibile.»"),
P("s1","sequenziamento","Call è casuale",1,
  "Turno 2. Eddies: 3. Mano: MaxTac Squadron (3), Mantis Blades (Sell). Tre Legend coperte. Vorresti Padre per pescare.",
  ["MS01-074","MS01-082"],
  "Come giochi il turno?",
  [O("Call per 1, sperando in Padre, poi decido",0,"Call scopre una Legend a caso (1/3 ciascuno): pianificare sul solo esito Padre è l'errore corretto in guida. E spendere l'eddie può toglierti la giocata early."),
   O("Board prima: gioco Squadron; Call solo con l'euro che avanza, valutando l'esito medio",1,"Tutti e tre gli esiti sono utili (Padre pesca/spende, V recupera Braindance dal trash, Jackie scoperto protegge), ma la board viene prima."),
   O("Non chiamo mai finché non posso scegliere la Legend",0,"Non potrai mai scegliere: Call è sempre casuale. Ritardare troppo perde tempo.")],
  "Guida: «Call è casuale… board prima, Call con l'euro che avanza.»"),
P("s2","sequenziamento","Padre: spendi o peschi?",2,
  "Call ha scoperto Padre. Oppio: Johnny avversario ready costo 6, pronto a rubare 2 Gig. Tu hai Overwatch su V ready, 1 €$ aperto, scarto costo 6 in mano. Mano tua: 2 carte.",
  ["MS01-074","MS01-011","MS01-093"],
  "Effetto Call di Padre?",
  [O("Pesco 1: più carte = più munizioni",0,"Pescare è buono in vuoto, ma qui spendere Johnny lo rende bersaglio spent per Overwatch prima che rubi."),
   O("Spendo Johnny avversario: diventa spent e Overwatch può sconfiggerlo",1,"Padre prepara bersagli per Overwatch e Johnny: è esattamente questa la linea."),
   O("Uso subito lo Spend di Padre per aggiustare un Gig",0,"Lo Spend è un'abilità separata e non risolve la minaccia Johnny ready.")],
  "Guida: Padre «spendere un'unità rivale (prepara bersagli per Overwatch e Johnny)»."),
P("s3","sequenziamento","Pepe e la coppia di Gig",3,
  "I tuoi Gig: valori 3 e 3 (coppia) + 5. Jackie e V scoperte ma spent (Jackie e V sono MERC; Padre è Fixer e non viene raddrizzato da Pepe). Pepe ready in campo. Overwatch equipaggiata a V.",
  ["MS01-086","MS01-073","MS01-005A","MS01-093"],
  "Perché attaccare con Pepe adesso?",
  [O("Pepe attacca e, con la coppia di Gig, raddrizza fino a 2 Legend MERC: V con Overwatch torna attiva",1,"Corretto: l'Attack di Pepe con value-pair raddrizza Jackie e V; Overwatch torna una minaccia nel turno oppo."),
   O("Pepe va venduto per salire a 8 eddies",0,"Pepe è una Unit: non vendibile. E oltre 7-8 eddies non serve."),
   O("Meglio non attaccare: Pepe deve restare ready per bloccare",0,"Pepe non è un Blocker: il suo valore è l'attacco che riattiva le Legend MERC.")],
  "Testo Pepe: {Attack} con value-pair raddrizza fino a 2 MERC Legends."),
P("s4","sequenziamento","Johnny: ordine degli attacchi",2,
  "Johnny ready (potenza 8). Oppio: una Unit spent potenza 3 e una ready potenza 7 che blocca il Gig che vuoi. Vuoi rubare il Gig questo turno.",
  ["MS01-011"],
  "Sequenza corretta?",
  [O("Attacco subito la Unit potenza 7: se vinco, rubo",0,"Johnny si raddrizza solo la prima volta che vince un fight: partire dal fight duro rischia di perdere Johnny senza il ready."),
   O("Prima vinco il fight facile contro la spent potenza 3, Johnny si raddrizza, poi attacco di nuovo",1,"Il ready dopo il primo fight vinto è il motore di Johnny: si attiva sul fight sicuro, poi si preme."),
   O("Attacco il Gig ignorando i blocker",0,"La Unit ready potenza 7 può bloccare/intercettare: va gestita, non ignorata.")],
  "Testo Johnny: prima vittoria in fight ogni turno = si raddrizza; vince sempre contro CORPO."),
P("o1","overwatch","Scarto sufficiente?",1,
  "Turno oppo: attacca una Unit spent costo 6. Overwatch su V ready, 1 €$ aperto. Mano: Synapse Burnout (costo 1), Peace Offering (costo 1), Johnny (costo 6).",
  ["MS01-093","MS01-102","MS01-101","MS01-011"],
  "Attivi Overwatch?",
  [O("Sì, scartando Synapse Burnout costo 1",0,"La Quick sconfigge una Unit spent con costo pari o inferiore alla carta scartata: scarto 1 non basta per costo 6."),
   O("Sì, scartando Johnny costo 6: l'attaccante muore prima di rubare",1,"Scarto ≥ costo bersaglio, host ready, 1 €$ pagato: linea legale e letale."),
   O("No: Overwatch si attiva solo nel mio turno",0,"Equipaggiata a una Legend scoperta, la Quick si attiva anche nel turno avversario.")],
  "Testo Overwatch: {Quick} 1 €$, Spend, scarta 1 — sconfigge spent di costo ≤ scarto."),
P("o2","overwatch","Non mordere il bait",3,
  "Turno oppo: attacca prima una Unit piccola costo 2. Hai Corpo Security ready (Blocker) e Overwatch su V ready con scarto costo 6. L'oppo ha ancora una Unit costo 6 ready che attaccherà dopo.",
  ["MS01-076","MS01-093"],
  "Difesa corretta?",
  [O("Overwatch subito sulla Unit costo 2: un Gig salvato è un Gig salvato",0,"È il bait: spendi V e lo scarto grosso, poi la Unit costo 6 ruba libera."),
   O("Blocco con Corpo Security e conservo Overwatch per la minaccia costo 6",1,"Blocker economico sul bait, Overwatch tenuta per la minaccia vera: è la linea pro anti-bait."),
   O("Non difendo nulla e tengo tutto per il mio turno",0,"Regali Gig gratis: la difesa economica esiste apposta.")],
  "Linea pro: Overwatch tenuta contro i bait se un blocker economico risolve."),
P("o3","overwatch","V Go Solo a 10",2,
  "Turno 6, eddies 7. V coperta, Overwatch e Sandevistan in mano, Meredith in campo. Oppio a 5 Gig, tu a 4. Nessun blocker ready grosso dall'altra parte.",
  ["MS01-005A","MS01-093","MS01-095"],
  "La sequenza simbolo di GGR?",
  [O("Call sperando in V, poi decido",0,"Call è casuale: la linea simbolo non dipende dal Call, V va Go Solo pagando il suo costo 5."),
   O("V Go Solo (5) + Overwatch = potenza 10, attacco e rubo 2 Gig con rimozione incorporata",1,"V 6 + Overwatch 4 = 10: Go Solo, furto doppio e Quick difensiva pronta con 1 €$ e scarto."),
   O("Equipaggio Overwatch a Meredith e passo",0,"Meredith è un Blocker: Overwatch su V crea la minaccia che chiude la race.")],
  "Guida: «V (costo 5, potenza 6) + Overwatch = 10, Go Solo e rubi 2 gig.»"),
P("o4","overwatch","Detonate contro Overwatch?",1,
  "Mirror GGR: l'oppo ha Overwatch equipaggiata a Jackie scoperto. Tu hai Detonate in mano (Quick: sconfigge un Gear rivale con potenza 2 o meno) e 1 €$ aperto.",
  ["MS01-031","MS01-093"],
  "Detonate risolve Overwatch?",
  [O("Sì: Detonate distrugge un Gear, Overwatch è un Gear",0,"Detonate colpisce Gear con potenza 2 o meno; Overwatch ha potenza 4. Non è un bersaglio legale."),
   O("No: Overwatch potenza 4 è fuori soglia; Detonate va su Satori/Mantis/Riot Shield",1,"Confronto soglia contro bersaglio: 4 > 2, Detonate non risponde a Overwatch."),
   O("Sì, se scarto anche una carta",0,"Nessuno scarto cambia la soglia di potenza di Detonate.")],
  "Regola verificata: Detonate potenza ≤2, Overwatch potenza 4."),
P("r1","relapse","Street Cred pari",2,
  "I tuoi Gig sommano Street Cred 12 (pari). Oppio: Johnny ready che il prossimo turno ruberebbe 2 Gig. Mano: Memory Relapse, Mantis Blades. Eddies 7.",
  ["MS01-100","MS01-011"],
  "Giochi Memory Relapse ora?",
  [O("No: la tengo per quando sarò indietro",0,"Con Street Cred pari Relapse pesca anche 1 e Johnny spent non ready fino al tuo prossimo turno: è il momento di massimo valore."),
   O("Sì: spendo Johnny, non ready fino al mio prossimo turno, e con ☆ pari pesco 1",1,"Timing perfetto: stun lungo + carta. La guida: Relapse ×3 «in qualsiasi circostanza», non venderla."),
   O("La vendo per salire a 8 eddies",0,"Vendere Relapse senza necessità è un errore elencato in guida; oltre 7 eddies non serve.")],
  "Testo Relapse: spent, non ready fino al tuo prossimo turno; ☆ pari = pesca 1."),
P("r2","relapse","Relapse nel trash e V",2,
  "Memory Relapse è nel tuo trash (giocata il turno scorso). Call scopre V: trash 3, poi aggiungi 1 Program BRAINDANCE dal trash alla mano. Relapse è un Program BRAINDANCE.",
  ["MS01-005A","MS01-100"],
  "Cosa recuperi e perché conta la zona?",
  [O("Recupero la Relapse venduta due turni fa",0,"Le carte vendute diventano eddies a faccia in giù: V recupera dal trash, mai dalle vendite."),
   O("Trash 3 e recupero Memory Relapse dal trash: nel mirror è una delle linee decisive",1,"Corretto: Relapse giocata/scartata nel trash torna in mano con V; venduta sarebbe persa."),
   O("Non uso il Call: trashare 3 è sempre un costo",0,"Se nel trash c'è una Braindance chiave, il Call di V è vantaggio carte mirato.")],
  "Guida: «V recupera dal trash, non dalle vendite.»"),
P("r3","relapse","Reaper senza board",3,
  "Campo tuo vuoto. Mano: (Don't Fear) The Reaper (7), Corpo Security (2), Mantis Blades. Eddies 7. Oppio con due Unit ready che stanno rubando Gig.",
  ["MS01-098","MS01-076"],
  "Reaper adesso?",
  [O("Sì: spendo tutte le Unit rivali e ne sconfiggo una, problema risolto",0,"La guida: Reaper funziona solo se hai già board per attaccare dopo. Senza board, l'oppo si raddrizza e tu resti vuoto."),
   O("Prima costruisco board (Corpo Security + sviluppo), Reaper quando posso convertire lo stun in furti",1,"GGR vince in board: la rimozione migliore non basta senza unità che premono."),
   O("Vendo Reaper e passo",0,"Butti la rimozione di chiusura per un eddie oltre la soglia utile.")],
  "Guida: «Reaper… funziona solo se hai già board per attaccare dopo.»"),
P("g1","race","Quale Gig rubare a BBG?",3,
  "Attacchi e puoi rubare 1 Gig a BBG. Gig oppo: valori 1, 4, 6. Alt Cunningham scoperta dall'altra parte: il suo Spend sconta i Program per ogni min Gig (valore 1).",
  ["MS01-106"],
  "Quale Gig rubi?",
  [O("Il 6: più Street Cred per me",0,"Lasci a BBG il min Gig che sconta i Program di Alt: il motore blu continua a girare."),
   O("L'1 (min Gig): nego lo sconto Program di Alt e il d4 economico",1,"Contro BBG si ruba presto per negare i Gig che fanno pescare/scontare: il min vale più del suo numero."),
   O("Il 4: via di mezzo sicura",0,"Non nega né il motore né la race: scelta senza piano.")],
  "Guida BBG: «ruba gig presto per negare quelli che fanno pescare.»"),
P("g2","race","Overtime: vittoria immediata",2,
  "Entrambi avete completato 7 turni: overtime attivo. Sei a 6 Gig, oppo a 6. Attacchi con Meredith e puoi rubare 1 Gig.",
  ["MS01-014"],
  "Cosa succede se rubi il settimo Gig?",
  [O("Devo aspettare l'inizio del mio prossimo turno con 7+ Gig",0,"Quella è la vittoria normale. In overtime, raggiungere 7+ Gig vince immediatamente, anche a metà effetto."),
   O("Vinco subito: in overtime 7+ Gig è vittoria immediata",1,"Overtime dopo 7 turni a testa: il primo che arriva a 7+ chiude all'istante."),
   O("Pareggio: entrambi a 6 dopo 7 turni",0,"A 6-6 in overtime il primo furto a 7 decide, non è pareggio.")],
  "Regola verificata: overtime dopo entrambi i 7 turni, 7+ = vittoria immediata."),
P("g3","race","Rompi la coppia",3,
  "Mirror GGR. Gig oppo: 3, 3, 5 (coppia di 3 pronta per Pepe/Hanako). Puoi rubare 1 Gig con MaxTac AV. Tu sei a 5 Gig.",
  ["MS01-080","MS01-086"],
  "Quale Gig rubi?",
  [O("Il 5: più Street Cred",0,"Lasci intatta la coppia che attiva Pepe e le pescate da value-pair."),
   O("Uno dei 3: rompo la coppia e spengo Pepe/value-pair avversari",1,"Negare coppie è una linea pro: il Gig rubato vale anche per ciò che impedisce."),
   O("Nessuno: attacco una Unit per sicurezza",0,"In race avanzata regalare il tempo della coppia costa la partita.")],
  "Linea pro: furti mirati a rompere coppie Pepe/Hanako."),
P("x1","matchup","Sideboard vs YYB (Cer0)",3,
  "Game 2 contro YYB Muamar/River/V che riempie il campo di tante Unit. Sideboard Cer0: 2 Riding Nomad, 2 Detonate, 1 Riot Shield, 2 Royce.",
  ["MS01-087","MS01-031","MS01-094","MS01-016"],
  "Cambi corretti?",
  [O("Dentro 2 Riding Nomad, fuori Memory Relapse e Overwatch",0,"Relapse e Overwatch non si tagliano mai: sono il perno del mazzo."),
   O("Dentro 2 Detonate, 2 Royce, 1 Riot Shield; fuori pezzi lenti, mai Relapse/Overwatch/core Pepe-Johnny-Meredith",1,"Piano sideboard preparato: risposte a Gear/campo largo e blocker, core intatto."),
   O("Nessun cambio: la lista main basta sempre",0,"Contro campo largo Gear e blocker servono: la sideboard Cer0 esiste per questo.")],
  "Scheda sideboard GGR Cer0: vs YYB +2 Detonate, +2 Royce, +1 Riot Shield."),
P("x2","matchup","Mirror: chi mette Overwatch",2,
  "Mirror GGR, turno 5. Entrambi a 4 Gig. Tu hai Overwatch in mano, V scoperta ready, 1 €$ e scarto costo 5 dopo la giocata. L'oppo ha Johnny ready.",
  ["MS01-093","MS01-005A"],
  "Priorità del turno?",
  [O("Aspetto: Overwatch si gioca solo in difesa",0,"Nel mirror conta chi mette Overwatch per primo: V+Overwatch cambia chi può attaccare."),
   O("Equipaggio Overwatch a V e tengo 1 €$ + scarto: Johnny oppo non attacca gratis",1,"Primo Overwatch nel mirror = pressione e deterrenza insieme."),
   O("Vendo Overwatch per giocare Johnny mio",0,"Vendere il perno del mirror per un corpo è perdere la linea decisiva.")],
  "Guida mirror: «Conta chi mette Overwatch per primo.»"),
P("x3","matchup","Contro GRR: rispetta la race",3,
  "GRR Adam/Padre/V (ohN) preme i Gig con corpi grossi e rimozioni. Sei a 5 Gig, oppo a 5. Mano: Memory Relapse, Wild in the Streets, Sandevistan. Campo: Meredith + Pepe ready, coppia di Gig attiva.",
  ["MS01-100","MS01-105","MS01-086"],
  "Piano del turno?",
  [O("Gioco passivo e aspetto Reaper",0,"Contro rosso passivo = morto: GRR chiude la race mentre aspetti."),
   O("Preme: attacchi con Pepe (raddrizza Legend MERC), Relapse sulla minaccia chiave, tengo 1 €$ aperto",1,"Aggressivo con il cervello: board, stun mirato e riserva Quick."),
   O("Vendo Relapse e Wild per salire a 9 eddies",0,"Butti entrambe le risposte e superi la soglia eddies utile.")],
  "Guida: «Non giocare passivi contro giallo-rosso» — vale anche contro GRR."),
P("x4","matchup","Linea in 2 step: BBG turno 1-2",3,
  "Parti tu contro BBG. Mano: MaxTac Squadron (3), Pepe (4), Mantis Blades (Sell), Peace Offering (Sell), Memory Relapse, Sandevistan (Sell).",
  ["MS01-082","MS01-086"],
  "Step 1 — turno 1:",
  [O("Corpo Security difensiva (non ce l'ho, ma è il piano)",0,"Contro blu il blocker difensivo turno 1 è l'errore tipico, e in mano non c'è nemmeno."),
   O("Vendo una carta Sell, sviluppo verso Squadron/Pepe e pressione early",1,"Board e pressione: forzi blu a rispondere invece di sviluppare."),
   O("Call subito sperando in Padre e passo",0,"Call casuale senza board spreca il tempo che contro BBG decide.")],
  "Guida BBG: pressione continua, senza paralizzarsi per paura delle rimozioni.",
  [{ q: "Step 2 — turno 2, Squadron in campo, eddies 4, Call scopre Jackie (scoperto: protezione attiva solo da scoperto). Oppio minaccia rimozione su Squadron. Piano?",
     options: [
       O("Sacrifico Jackie coperto per proteggere Squadron",0,"Jackie protegge solo da scoperto; qui è scoperto, ma sacrificarlo per Squadron turno 2 è spreco: la protezione vale per unità importanti."),
       O("Continuo a premere con Pepe/attacchi, tengo 1 €$ aperto: Jackie scoperto è assicurazione, non da spendere subito",1,"Pressione + riserva: se blu rimuove, non sviluppa; Jackie resta minaccia Go Solo/protezione."),
       O("Fermo gli attacchi per paura della rimozione blu",0,"Temere le rimozioni invece di forzarle è un errore elencato in guida.")]}]),
P("o5","overwatch","Linea in 2 step: bait e punizione",3,
  "Turno oppo: Unit costo 2 attacca un Gig. Tu: Corpo Security ready, Overwatch su V ready, 1 €$, scarto costo 6. Oppio ha anche Johnny costo 6 ready.",
  ["MS01-076","MS01-093","MS01-011"],
  "Step 1 — primo attacco:",
  [O("Overwatch sulla costo 2",0,"Bait morso: V spent e scarto grosso bruciato."),
   O("Blocco con Corpo Security, Overwatch resta carica",1,"Difesa economica sul bait."),
   O("Lascio rubare il Gig",0,"Difesa gratuita sprecata.")],
  "Linea pro anti-bait: blocker economico prima, Overwatch per la minaccia vera.",
  [{ q: "Step 2 — Johnny costo 6 attacca e diventa spent. Ora?",
     options: [
       O("Overwatch: 1 €$, Spend V, scarto costo 6 — Johnny muore prima di rubare",1,"È la punizione preparata allo step 1."),
       O("Tengo Overwatch per il prossimo turno",0,"Johnny ruba 2 Gig gratis: la finestra è adesso."),
       O("Blocco con V senza Quick",0,"V è l'host di Overwatch: la Quick risolve prima del furto, bloccare spreca la Legend.")]}]),
P("g4","race","Linea in 2 step: chiusura a 7",3,
  "Sei a 6 Gig, oppo a 6, tuo turno 7 (overtime non ancora attivo: manca il suo settimo turno). V+Overwatch ready potenza 10, Meredith ready. Oppio ha un Blocker ready potenza 5.",
  ["MS01-005A","MS01-093","MS01-014"],
  "Step 1 — primo attacco:",
  [O("V attacca il Gig: se rubo 2 vado a 8 e vinco subito",0,"Prima dell'overtime la vittoria è a inizio del tuo turno con 7+: rubare ora non chiude istantaneamente, e il Blocker può intercettare V."),
   O("Meredith attacca per prima per forzare/leggere il Blocker, V resta minaccia",1,"Sequenza: bait del blocker con l'attaccante minore, poi V decide."),
   O("Passo e aspetto l'overtime",0,"Regali all'oppo il suo turno 7 per rubare e chiudere lui.")],
  "Regola: vittoria normale a inizio turno con 7+; overtime solo dopo entrambi i 7 turni.",
  [{ q: "Step 2 — il Blocker ha bloccato Meredith. Ora V potenza 10 attacca i Gig e ruba 2: sei a 8 Gig a fine turno. Cosa deve fare l'oppo nel suo turno 7?",
     options: [
       O("Niente: ho già vinto",0,"Non ancora: vinci a inizio del tuo prossimo turno se resti a 7+, oppure in overtime appena raggiungi 7+ dopo entrambi i turni 7."),
       O("Deve rubarmi Gig per riportarmi sotto 7, altrimenti vinco a inizio turno / in overtime",1,"Esatto: la race si chiude con la soglia a inizio turno o l'overtime immediato."),
       O("Vince lui se arriva a 7 nel suo turno 7 prima di me",0,"Se il secondo giocatore chiude il turno 7 a 7+ vince all'inizio dell'overtime: per questo la pressione ora conta.")]}])
];
var QUIZ = [
P("q1","fondamenta","Quiz: vendite",1,"Quali carte puoi vendere?",["MS01-086"],
  "Tag Sell: chi ce l'ha?",
  [O("Program, Gear e Legend con tag Sell; le Unit no",1,"Le Unit sono board o munizioni da scarto."),
   O("Qualsiasi carta, una per turno",0,"No: solo carte con tag Sell possono essere vendute."),
   O("Solo le Unit costose",0,"Esattamente il contrario.")],
  "Guida: si vende solo tag Sell."),
P("q2","fondamenta","Quiz: eddies",1,"Curva GGR?",[],
  "A quanti eddies ti fermi di solito?",
  [O("7, a volte 8",1,"Oltre non serve: carte in mano = munizioni."),
   O("9-10 per Adam Smasher",0,"Adam in GGR: no, troppo pesante per la curva."),
   O("5, poi solo Call",0,"Troppo poco per V+Overwatch e Johnny.")],
  "Guida: fermati a 7, a volte 8."),
P("q3","sequenziamento","Quiz: Call",1,"Call di una Legend:",["MS01-074"],
  "Scegli tu quale Legend scoprire?",
  [O("No: è casuale, 1/3 ciascuno",1,"Valuti l'esito medio, non il piano migliore."),
   O("Sì, Padre sempre per primo",0,"Errore corretto in guida."),
   O("Sì, ma costa 2 €$",0,"Call costa 1 €$ ed è casuale.")],
  "Guida: Call è casuale."),
P("q4","sequenziamento","Quiz: Jackie",1,"Protezione di Jackie:",["MS01-073"],
  "Quando funziona?",
  [O("Solo se Jackie è scoperto, pagando 1 €$",1,"Da coperto il testo non è attivo."),
   O("Anche da coperto, è una Legend",0,"No: solo scoperto."),
   O("Solo in Go Solo",0,"Anche dalla Legends area, se scoperto.")],
  "Testo Jackie + guida: solo scoperto."),
P("q5","overwatch","Quiz: Overwatch",1,"Quick di Overwatch:",["MS01-093"],
  "Costi e bersaglio?",
  [O("1 €$, Spend host, scarta 1: sconfigge spent di costo ≤ scarto",1,"Host ready e scarto sufficiente sono le precondizioni."),
   O("Gratis, qualsiasi Unit",0,"No: costi e soglia esistono."),
   O("Solo Unit ready",0,"Bersaglio spent: l'attaccante diventa spent attaccando.")],
  "Testo Overwatch."),
P("q6","overwatch","Quiz: Detonate",1,"Detonate vs Overwatch:",["MS01-031","MS01-093"],
  "Detonate distrugge Overwatch?",
  [O("No: soglia potenza ≤2, Overwatch è potenza 4",1,"Confronto soglia/bersaglio."),
   O("Sì, è un Gear",0,"La soglia lo impedisce."),
   O("Sì con scarto extra",0,"Nessuno scarto cambia la soglia.")],
  "Regola verificata."),
P("q7","relapse","Quiz: V e trash",1,"Call di V:",["MS01-005A"],
  "Da dove recupera la Braindance?",
  [O("Dal trash, dopo aver trashato 3",1,"Mai dalle vendite."),
   O("Dalle carte vendute",0,"Venduta = eddie a faccia in giù, persa."),
   O("Dalla mano avversaria",0,"No: V recupera solo dal tuo trash.")],
  "Guida: V recupera dal trash."),
P("q8","relapse","Quiz: Relapse",1,"Memory Relapse:",["MS01-100"],
  "Effetto completo?",
  [O("Spende una Unit rivale, non ready fino al tuo prossimo turno; ☆ pari = pesca 1",1,"Stun lungo + eventuale carta."),
   O("Sconfigge una Unit spent",0,"Quella è Wild in the Streets."),
   O("Pesca sempre 2",0,"Pesca 1 solo con Street Cred pari.")],
  "Testo Relapse."),
P("q9","race","Quiz: overtime",2,"Overtime:",[],
  "Quando inizia e come si vince?",
  [O("Dopo 7 turni a testa; 7+ Gig vince immediatamente",1,"Anche a metà effetto."),
   O("Al turno 10; vince chi ha più Street Cred",0,"No: overtime dopo 7 turni a testa, vince chi arriva a 7+ Gig."),
   O("Quando un giocatore arriva a 6 Gig",0,"No: è una soglia di turni completati, non di Gig.")],
  "Regola verificata."),
P("q10","race","Quiz: vittoria normale",1,"Vittoria normale:",[],
  "Quando vinci con 7 Gig fuori overtime?",
  [O("A inizio del tuo turno con 7+ Gig",1,"L'oppo ha un turno per rubare indietro."),
   O("Appena rubi il settimo",0,"Solo in overtime è immediata."),
   O("A fine turno avversario",0,"No: controllo a inizio del tuo turno.")],
  "Regola verificata."),
P("q11","matchup","Quiz: Valentino",2,"Valentino Street Racer:",["MS01-091"],
  "A chi dà Adrenaline con l'effetto Play?",
  [O("A un'altra Unit amica costo ≤5, non a se stesso",1,"«Another»: esclusione di sé esatta; lui ha già Adrenaline."),
   O("A se stesso, raddoppiando",0,"Il testo dice another."),
   O("A qualsiasi Legend",0,"Unit amica costo ≤5.")],
  "Testo Valentino verificato."),
P("q12","matchup","Quiz: Aftermath",2,"Live with the Aftermath:",["MS01-068"],
  "Puoi giocarla se un giocatore non ha Unit?",
  [O("Sì: «each player» fa quanto può, anche a campo vuoto da un lato o entrambi",1,"FAQ ufficiale confermata."),
   O("No: servono Unit da entrambi i lati",0,"No: risolve anche one-sided."),
   O("Solo se sei tu senza Unit",0,"Anche se è l'oppo senza Unit, o entrambi.")],
  "FAQ ufficiale verificata.")
];
var ALL = PUZZLES.concat(QUIZ);
function loadProgress() {
  try { return JSON.parse(localStorage.getItem(LS) || "{}"); } catch (e) { return {}; }
}
function saveProgress(p) { try { localStorage.setItem(LS, JSON.stringify(p)); } catch (e) {} }
var view = { mode: "home", id: null, step: 0, picked: null, filter: null };
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
  return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
function cardImg(code) {
  var emb = (typeof window !== "undefined" && window.SIM_CARD_IMAGES || {})[code];
  if (typeof emb === "string" && emb.indexOf("data:image/") === 0) return emb;
  var card = (typeof cardByNumber !== "undefined") ? cardByNumber[code] : null;
  if (card && typeof cardImg === "function") return cardImg(card);
  return null;
}
function cardName(code) {
  var card = (typeof cardByNumber !== "undefined") ? cardByNumber[code] : null;
  return card ? card.name : code;
}
function stats() {
  var p = loadProgress(), done = 0, correct = 0, wrong = [];
  ALL.forEach(function (x) {
    var r = p[x.id];
    if (r && r.done) { done++; if (r.correct) correct++; else wrong.push(x); }
  });
  return { done: done, correct: correct, total: ALL.length, wrong: wrong, progress: p };
}
var CSS = [
".ggr-train{max-width:680px;margin:0 auto;padding:4px 2px 20px}",
".ggr-train h3{color:#8dff2e;text-transform:uppercase;letter-spacing:.06em}",
".ggr-mod{display:block;width:100%;text-align:left;margin:8px 0;padding:12px;border-radius:14px;border:1px solid rgba(55,200,232,.45);background:rgba(6,24,40,.92);color:#e8f4ff}",
".ggr-mod b{color:#fcee0a}.ggr-mod small{display:block;color:#9db8cc;margin-top:3px}",
".ggr-cards{display:flex;gap:6px;overflow-x:auto;padding:8px 0}",
".ggr-cards figure{margin:0;flex:0 0 86px;text-align:center}",
".ggr-cards img{width:86px;border-radius:8px;border:1px solid rgba(55,200,232,.5)}",
".ggr-cards figcaption{font-size:.62rem;color:#9db8cc;line-height:1.2}",
".ggr-state{background:rgba(6,24,40,.92);border:1px solid rgba(55,200,232,.45);border-radius:14px;padding:12px;line-height:1.45}",
".ggr-opt{display:block;width:100%;text-align:left;margin:8px 0;padding:12px;border-radius:12px;border:1px solid rgba(252,238,10,.4);background:#0a1c30;color:#e8f4ff;font-size:.98rem}",
".ggr-opt.ok{border-color:#8dff2e;background:rgba(141,255,46,.12)}",
".ggr-opt.bad{border-color:#ff2a6d;background:rgba(255,42,109,.12)}",
".ggr-why{font-size:.88rem;color:#cfe6f5;margin-top:6px;line-height:1.4}",
".ggr-guide{font-size:.85rem;color:#9db8cc;border-left:3px solid #fcee0a;padding-left:10px;margin:12px 0;line-height:1.4}",
".ggr-row{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}",
".ggr-bar{height:10px;border-radius:99px;background:#0a1c30;border:1px solid rgba(55,200,232,.4);overflow:hidden}",
".ggr-bar i{display:block;height:100%;background:#8dff2e}"
].join("\n");
function ensureCss() {
  if (typeof document === "undefined" || document.getElementById("ggrTrainCss")) return;
  var st = document.createElement("style"); st.id = "ggrTrainCss"; st.textContent = CSS;
  document.head.appendChild(st);
}
function root() { return document.getElementById("simRoot"); }
function homeHtml() {
  var s = stats();
  var pct = s.total ? Math.round(100 * s.done / s.total) : 0;
  var html = '<div class="ggr-train panel"><h3>Allenamento GGR</h3>' +
    "<p>Jackie Welles: Mama's Favorite / Padre / V: Streetkid — puzzle e quiz dalla guida video <b>Chippin Cards</b> (versione corretta) e dalla lista reale <b>Cer0 #7 Chicago</b>. " +
    "Stati concreti, scelte ragionate, feedback immediato. Alcuni puzzle sono in 2 step; non è il motore di partita, è allenamento decisionale.</p>" +
    "<p><b>Progresso:</b> " + s.done + "/" + s.total + " completati · " + s.correct + " corretti al primo tentativo completo</p>" +
    '<div class="ggr-bar"><i style="width:' + pct + '%"></i></div>' +
    '<div class="ggr-row"><button class="btn primary" data-ggr="next">Continua: prossimo non fatto</button>' +
    (s.wrong.length ? '<button class="btn" data-ggr="review">Ripasso errori (' + s.wrong.length + ")</button>" : "") +
    '<button class="btn" data-ggr="quiz">Quiz rapidi (' + QUIZ.length + ")</button>" +
    '<button class="btn" data-ggr="reset">Reset progresso</button>' +
    '<button class="btn" data-ggr="exit">Torna al simulatore</button></div>';
  MODULES.forEach(function (m) {
    var items = PUZZLES.filter(function (x) { return x.mod === m.id; });
    var done = items.filter(function (x) { return s.progress[x.id] && s.progress[x.id].done; }).length;
    html += '<button class="ggr-mod" data-ggr="module" data-v="' + m.id + '"><b>' + esc(m.name) +
      "</b> · " + done + "/" + items.length + " puzzle<small>" + esc(m.desc) + "</small></button>";
  });
  return html + "</div>";
}
function listHtml(filter) {
  var s = stats();
  var items = filter === "quiz" ? QUIZ : filter === "review" ? s.wrong :
    PUZZLES.filter(function (x) { return x.mod === filter; });
  var title = filter === "quiz" ? "Quiz rapidi" : filter === "review" ? "Ripasso errori" :
    (MODULES.filter(function (m) { return m.id === filter; })[0] || {}).name || filter;
  var html = '<div class="ggr-train panel"><h3>' + esc(title) + "</h3>" +
    '<div class="ggr-row"><button class="btn" data-ggr="home">← Moduli</button></div>';
  if (!items.length) html += "<p>Nessun elemento qui. Ottimo segno.</p>";
  items.forEach(function (x) {
    var r = s.progress[x.id];
    html += '<button class="ggr-mod" data-ggr="open" data-v="' + x.id + '"><b>' + esc(x.title) + "</b>" +
      (r && r.done ? (r.correct ? " · ✓" : " · ✗ da ripassare") : "") +
      "<small>Difficoltà " + x.diff + "/3" + (x.steps ? " · 2 step" : "") + "</small></button>";
  });
  return html + "</div>";
}
function currentQuestion(x) {
  if (view.step === 0) return { q: x.q, options: x.options };
  return x.steps[view.step - 1];
}
function puzzleHtml(x) {
  var cur = currentQuestion(x);
  var totalSteps = 1 + (x.steps ? x.steps.length : 0);
  var html = '<div class="ggr-train panel"><h3>' + esc(x.title) + "</h3>" +
    '<p class="small muted">Difficoltà ' + x.diff + "/3 · step " + (view.step + 1) + "/" + totalSteps + "</p>" +
    '<div class="ggr-state">' + esc(x.state) + "</div>";
  if (x.cards.length) {
    html += '<div class="ggr-cards">' + x.cards.map(function (code) {
      var img = cardImg(code);
      return "<figure>" + (img ? '<img src="' + esc(img) + '" alt="' + esc(cardName(code)) + '">' : "") +
        "<figcaption>" + esc(cardName(code)) + "<br>" + esc(code) + "</figcaption></figure>";
    }).join("") + "</div>";
  }
  html += "<p><b>" + esc(cur.q) + "</b></p>";
  cur.options.forEach(function (o, i) {
    var cls = "";
    if (view.picked != null) cls = o.ok ? " ok" : (i === view.picked ? " bad" : "");
    html += '<button class="ggr-opt' + cls + '" data-ggr="pick" data-v="' + i + '"' +
      (view.picked != null ? " disabled" : "") + ">" + esc(o.t) +
      (view.picked != null ? '<div class="ggr-why">' + (o.ok ? "✓ " : "✗ ") + esc(o.why) + "</div>" : "") +
      "</button>";
  });
  if (view.picked != null) {
    var last = view.step + 1 >= totalSteps;
    html += '<div class="ggr-guide">' + esc(x.guide) + "</div>" +
      '<div class="ggr-row">' +
      (last ? '<button class="btn primary" data-ggr="next">Prossimo puzzle</button>' +
              '<button class="btn" data-ggr="home">Moduli</button>'
            : '<button class="btn primary" data-ggr="step">Step successivo ▸</button>') +
      "</div>";
  } else {
    html += '<div class="ggr-row"><button class="btn" data-ggr="home">← Moduli</button></div>';
  }
  return html + "</div>";
}
function render() {
  ensureCss();
  var el = root(); if (!el) return;
  if (view.mode === "home") el.innerHTML = homeHtml();
  else if (view.mode === "list") el.innerHTML = listHtml(view.filter);
  else {
    var x = ALL.filter(function (y) { return y.id === view.id; })[0];
    el.innerHTML = x ? puzzleHtml(x) : homeHtml();
  }
  window.scrollTo(0, 0);
}
function openPuzzle(id) { view = { mode: "puzzle", id: id, step: 0, picked: null, filter: view.filter, runCorrect: true }; render(); }
function nextPuzzle() {
  var s = stats();
  var nxt = ALL.filter(function (x) { return !(s.progress[x.id] && s.progress[x.id].done); })[0];
  if (nxt) openPuzzle(nxt.id);
  else { view = { mode: "home", id: null, step: 0, picked: null, filter: null }; render(); }
}
function onClick(ev) {
  var el = ev.target.closest ? ev.target.closest("[data-ggr]") : null;
  if (!el) return;
  var act = el.dataset.ggr;
  if (act === "exit") {
    if (typeof window !== "undefined") window.__ggrTraining = false;
    if (typeof renderSim === "function") renderSim();
    return;
  }
  if (act === "home") { view.mode = "home"; render(); }
  else if (act === "module") { view.mode = "list"; view.filter = el.dataset.v; render(); }
  else if (act === "quiz") { view.mode = "list"; view.filter = "quiz"; render(); }
  else if (act === "review") { view.mode = "list"; view.filter = "review"; render(); }
  else if (act === "open") openPuzzle(el.dataset.v);
  else if (act === "next") nextPuzzle();
  else if (act === "reset") {
    if (confirm("Azzerare il progresso di Allenamento GGR su questo dispositivo?")) { saveProgress({}); view.mode = "home"; render(); }
  } else if (act === "step") { view.step++; view.picked = null; render(); }
  else if (act === "pick") {
    var x = ALL.filter(function (y) { return y.id === view.id; })[0];
    var cur = currentQuestion(x);
    view.picked = +el.dataset.v;
    if (!cur.options[view.picked].ok) view.runCorrect = false;
    var totalSteps = 1 + (x.steps ? x.steps.length : 0);
    if (view.step + 1 >= totalSteps) {
      var p = loadProgress();
      var prev = p[x.id] || { attempts: 0 };
      p[x.id] = { done: true, correct: !!view.runCorrect, attempts: (prev.attempts || 0) + 1,
                  at: new Date().toISOString() };
      saveProgress(p);
    }
    render();
  }
}
function openTraining() {
  if (typeof window !== "undefined") window.__ggrTraining = true;
  view = { mode: "home", id: null, step: 0, picked: null, filter: null };
  render();
}
if (typeof document !== "undefined") document.addEventListener("click", onClick);
if (typeof window !== "undefined") window.openGgrTraining = openTraining;
if (typeof module !== "undefined" && module.exports) {
  module.exports = { MODULES: MODULES, PUZZLES: PUZZLES, QUIZ: QUIZ, ALL: ALL };
}
})();
