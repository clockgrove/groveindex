/**
 * Which words of a query are too common to tell documents apart.
 *
 * The lists are the Snowball project's and, for Arabic and Hindi, Jacques Savoy's, as Apache Lucene
 * 10.3.0 carries them, without accents on Latin letters. Both are under this licence:
 *
 * Copyright (c) 2001, Dr Martin Porter
 * Copyright (c) 2004,2005, Richard Boulton
 * Copyright (c) 2013, Yoshiki Shibukawa
 * Copyright (c) 2006-2025, Olly Betts
 * Copyright (c) 2005, Jacques Savoy
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 *
 *   1. Redistributions of source code must retain the above copyright notice,
 *      this list of conditions and the following disclaimer.
 *   2. Redistributions in binary form must reproduce the above copyright notice,
 *      this list of conditions and the following disclaimer in the documentation
 *      and/or other materials provided with the distribution.
 *   3. Neither the name of the Snowball project nor the names of its contributors
 *      may be used to endorse or promote products derived from this software
 *      without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
 * ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
 * (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
 * LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
 * ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
import { plainWords } from "./portable.ts";

const LISTS = {
  english: `a about above after again against all am an and any are aren't as at be because been before
    being below between both but by can't cannot could couldn't did didn't do does doesn't doing
    don't down during each few for from further had hadn't has hasn't have haven't having he he'd
    he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if in
    into is isn't it it's its itself let's me more most mustn't my myself no nor not of off on
    once only or other ought our ours ourselves out over own same shan't she she'd she'll she's
    should shouldn't so some such than that that's the their theirs them themselves then there
    there's these they they'd they'll they're they've this those through to too under until up
    very was wasn't we we'd we'll we're we've were weren't what what's when when's where where's
    which while who who's whom why why's with won't would wouldn't you you'd you'll you're you've
    your yours yourself yourselves`,
  danish: `ad af alle alt anden at blev blive bliver da de dem den denne der deres det dette dig din
    disse dog du efter eller en end er et for fra ham han hans har havde have hende hendes her hos
    hun hvad hvis hvor i ikke ind jeg jer jo kunne man mange med meget men mig min mine mit mod
    nar ned noget nogle nu og ogsa om op os over pa sadan selv sig sin sine sit skal skulle som
    thi til ud under var vi vil ville vor være været`,
  dutch: `aan al alles als altijd andere ben bij daar dan dat de der deze die dit doch doen door dus een
    eens en er ge geen geweest haar had heb hebben heeft hem het hier hij hoe hun iemand iets ik
    in is ja je kan kon kunnen maar me meer men met mij mijn moet na naar niet niets nog nu of om
    omdat onder ons ook op over reeds te tegen toch toen tot u uit uw van veel voor want waren was
    wat werd wezen wie wil worden wordt zal ze zelf zich zij zijn zo zonder zou`,
  finnish: `ei eivat emme en et etta ette han haneen hanella hanelle hanelta hanen hanessa hanesta hanet
    hanta he heidan heidat heihin heilla heille heilta heissa heista heita itse ja johon joiden
    joihin joiksi joilla joille joilta joina joissa joista joita joka joksi jolla jolle jolta jona
    jonka jos jossa josta jota jotka kanssa keiden keihin keiksi keilla keille keilta keina keissa
    keista keita keneen keneksi kenella kenelle kenelta kenen kenena kenessa kenesta kenet keta
    ketka koska kuin kuka kun me meidan meidat meihin meilla meille meilta meissa meista meita
    mihin mika miksi milla mille milta mina minka minua minulla minulle minulta minun minussa
    minusta minut minuun missa mista mita mitka mukaan mutta naiden naihin naiksi nailla naille
    nailta naina naissa naista naita nama ne niiden niihin niiksi niilla niille niilta niin niina
    niissa niista niita noiden noihin noiksi noilla noille noilta noin noina noissa noista noita
    nuo nyt ole olemme olen olet olette oli olimme olin olisi olisimme olisin olisit olisitte
    olisivat olit olitte olivat olla olleet ollut on ovat poikki se seka sen siihen siina siita
    siksi silla sille silta sina sinua sinulla sinulle sinulta sinun sinussa sinusta sinut sinuun
    sita tahan tai taksi talla talle talta tama taman tana tassa tasta tata te teidan teidat
    teihin teilla teille teilta teissa teista teita tuo tuohon tuoksi tuolla tuolle tuolta tuon
    tuona tuossa tuosta tuota vaan vai vaikka yli`,
  french: `a ai aie aient aies ait au aurai auraient aurais aurait aurez auriez aurions aurons auront aux
    avaient avais avait avec avez aviez avons ayant ayez ayons c ce ceci cela ces cet cette d dans
    de des du elle en es et etaient etais etait etant etee etees etes etiez etions eu eue eues
    eumes eurent eus eusse eussent eusses eussiez eussions eut eutes eux fumes furent fus fusse
    fussent fusses fussiez fussions fut futes ici il ils j je l la le les leur leurs lui m ma mais
    me meme mes moi mon n ne nos notre nous on ont ou par pas pour qu que quel quelle quelles
    quels qui s sa sans se sera serai seraient serais serait seras serez seriez serions serons
    seront ses soi soient sois soit sont soyez soyons suis sur t ta te tes toi ton tu un une vos
    votre vous y`,
  german: `aber alle allem allen aller alles als also am an ander andere anderem anderen anderer anderes
    anderm andern anderr anders auch auf aus bei bin bis bist da damit dann das dasselbe dazu daß
    dein deine deinem deinen deiner deines dem demselben den denn denselben der derer derselbe
    derselben des desselben dessen dich die dies diese dieselbe dieselben diesem diesen dieser
    dieses dir doch dort du durch ein eine einem einen einer eines einig einige einigem einigen
    einiger einiges einmal er es etwas euch euer eure eurem euren eurer eures fur gegen gewesen
    hab habe haben hat hatte hatten hier hin hinter ich ihm ihn ihnen ihr ihre ihrem ihren ihrer
    ihres im in indem ins ist jede jedem jeden jeder jedes jene jenem jenen jener jenes jetzt kann
    kein keine keinem keinen keiner keines konnen konnte machen man manche manchem manchen mancher
    manches mein meine meinem meinen meiner meines mich mir mit muss musste nach nicht nichts noch
    nun nur ob oder ohne sehr sein seine seinem seinen seiner seines selbst sich sie sind so
    solche solchem solchen solcher solches soll sollte sondern sonst uber um und uns unse unsem
    unsen unser unses unter viel vom von vor wahrend war waren warst was weg weil weiter welche
    welchem welchen welcher welches wenn werde werden wie wieder will wir wird wirst wo wollen
    wollte wurde wurden zu zum zur zwar zwischen`,
  hungarian: `a abban ahhoz ahogy ahol aki akik akkor alatt altal altalaban amely amelyek amelyekben
    amelyeket amelyet amelynek ami amig amikor amit amolyan annak arra arrol at az azert azok azon
    azonban azt aztan azutan azzal bar be belul benne cikk cikkek cikkeket csak de e ebben eddig
    egesz egy egyeb egyes egyetlen egyik egyre ehhez ekkor el eleg ellen elo eloszor elott elso
    emilyen en ennek eppen erre es ez ezek ezen ezert ezt ezzel fel fele hanem hiszen hogy hogyan
    igen igy ill ill. illetve ilyen ilyenkor ismet ison itt jo jobban jol kell kellett keressunk
    keresztul ki kivul kozott kozul legalabb legyen lehet lehetett lenne lenni lesz lett maga
    magat majd mar mas masik meg mellett mely melyek mert mi miert mig mikor milyen minden
    mindenki mindent mindig mint mintha mit mivel most nagy nagyobb nagyon ne neha nehany nekem
    neki nelkul nem nincs o ok oket olyan ossze ott pedig persze ra s sajat sem semmi sok sokat
    sokkal szamara szemben szerint szinte talan tehat teljes tobb tovabb tovabba ugy ugyanis uj
    ujabb ujra utan utana utolso vagy vagyis vagyok valaki valami valamint valo van vannak vele
    vissza viszont volna volt voltak voltam voltunk`,
  italian: `a abbia abbiamo abbiano abbiate ad agl agli ai al all alla alle allo anche avemmo avendo
    avesse avessero avessi avessimo aveste avesti avete aveva avevamo avevano avevate avevi avevo
    avra avrai avranno avrebbe avrebbero avrei avremmo avremo avreste avresti avrete avro avuta
    avute avuti avuto c che chi ci coi col come con contro cui da dagl dagli dai dal dall dalla
    dalle dallo degl degli dei del dell della delle dello di dov dove e ebbe ebbero ebbi ed era
    erano eravamo eravate eri ero essendo faccia facciamo facciano facciate faccio facemmo facendo
    facesse facessero facessi facessimo faceste facesti faceva facevamo facevano facevate facevi
    facevo fai fanno fara farai faranno farebbe farebbero farei faremmo faremo fareste faresti
    farete faro fece fecero feci fosse fossero fossi fossimo foste fosti fu fui fummo furono gli
    ha hai hanno ho i il in io l la le lei li lo loro lui ma mi mia mie miei mio ne negl negli nei
    nel nell nella nelle nello noi non nostra nostre nostri nostro o per perche piu quale quanta
    quante quanti quanto quella quelle quelli quello questa queste questi questo sara sarai
    saranno sarebbe sarebbero sarei saremmo saremo sareste saresti sarete saro se sei si sia siamo
    siano siate siete sono sta stai stando stanno stara starai staranno starebbe starebbero starei
    staremmo staremo stareste staresti starete staro stava stavamo stavano stavate stavi stavo
    stemmo stesse stessero stessi stessimo steste stesti stette stettero stetti stia stiamo stiano
    stiate sto su sua sue sugl sugli sui sul sull sulla sulle sullo suo suoi ti tra tu tua tue tuo
    tuoi tutti tutto un una uno vi voi vostra vostre vostri vostro`,
  norwegian: `a alle at av bade bae bare begge ble blei bli blir blitt da de deg dei deim deira deires dem
    den denne der dere deres det dette di din disse ditt du dykk dykkar eg ein eit eitt eller
    elles en enn er et ett etter for fordi fra før ha hadde han hans har hennar henne hennes her
    hja ho hoe honom hoss hossen hun hva hvem hver hvilke hvilken hvis hvor hvordan hvorfor i ikke
    ikkje ingen ingi inkje inn inni ja jeg kan kom korleis korso kun kunne kva kvar kvarhelst kven
    kvi kvifor man mange me med medan meg meget mellom men mi min mine mitt mot mykje na nar ned
    no noe noen noka noko nokon nokor nokre og ogsa om opp oss over pa sa samme sann seg selv si
    sia sidan siden sin sine sitt sjøl skal skulle slik so som somme somt til um upp ut uten var
    vart varte ved vere verte vi vil ville vore vors vort være vært`,
  portuguese: `a ao aos aquela aquelas aquele aqueles aquilo as ate com como da das de dela delas dele deles
    depois do dos e ela elas ele eles em entre era eram eramos essa essas esse esses esta estamos
    estao estas estava estavam estavamos este esteja estejam estejamos estes esteve estive
    estivemos estiver estivera estiveram estiveramos estiverem estivermos estivesse estivessem
    estivessemos estou eu foi fomos for fora foram foramos forem formos fosse fossem fossemos fui
    ha haja hajam hajamos hao havemos hei houve houvemos houver houvera houveram houveramos
    houverao houverei houverem houveremos houveria houveriam houveriamos houvermos houvesse
    houvessem houvessemos isso isto ja lhe lhes mais mas me mesmo meu meus minha minhas muito na
    nao nas nem no nos nossa nossas nosso nossos num numa o os ou para pela pelas pelo pelos por
    qual quando que quem sao se seja sejam sejamos sem sera serao serei seremos seria seriam
    seriamos seu seus so somos sou sua suas tambem te tem temos tenha tenham tenhamos tenho tera
    terao terei teremos teria teriam teriamos teu teus teve tinha tinham tinhamos tive tivemos
    tiver tivera tiveram tiveramos tiverem tivermos tivesse tivessem tivessemos tu tua tuas um uma
    voce voces vos`,
  russian: `а без более больше будет будто бы был была были было быть в вам вас вдруг ведь во вот впрочем
    все всегда всего всех всю вы где говорил да даже два для до другой его ее ей ему если есть еще
    ж же жизнь за зачем здесь и из или им иногда их к кажется как какая какой когда конечно кто
    куда ли лучше между меня мне много может можно мой моя мы на над надо наконец нас не него нее
    ней нельзя нет ни нибудь никогда ним них ничего но ну о об один он она они опять от перед по
    под после потом потому почти при про раз разве с сам свою себе себя сегодня сейчас сказал
    сказала сказать со совсем так такой там тебя тем теперь то тогда того тоже только том тот три
    тут ты у уж уже хорошо хоть чего человек чем через что чтоб чтобы чуть эти этого этой этом
    этот эту я`,
  spanish: `a al algo algunas algunos ante antes como con contra cual cuando de del desde donde durante e
    el ella ellas ellos en entre era erais eramos eran eras eres es esa esas ese eso esos esta
    estaba estabais estabamos estaban estabas estad estada estadas estado estados estais estamos
    estan estando estar estara estaran estaras estare estareis estaremos estaria estariais
    estariamos estarian estarias estas este esteis estemos esten estes esto estos estoy estuve
    estuviera estuvierais estuvieramos estuvieran estuvieras estuvieron estuviese estuvieseis
    estuviesemos estuviesen estuvieses estuvimos estuviste estuvisteis estuvo fue fuera fuerais
    fueramos fueran fueras fueron fuese fueseis fuesemos fuesen fueses fui fuimos fuiste fuisteis
    ha habeis habia habiais habiamos habian habias habida habidas habido habidos habiendo habra
    habran habras habre habreis habremos habria habriais habriamos habrian habrias han has hasta
    hay haya hayais hayamos hayan hayas he hemos hube hubiera hubierais hubieramos hubieran
    hubieras hubieron hubiese hubieseis hubiesemos hubiesen hubieses hubimos hubiste hubisteis
    hubo la las le les lo los mas me mi mia mias mio mios mis mucho muchos muy nada ni no nos
    nosotras nosotros nuestra nuestras nuestro nuestros o os otra otras otro otros para pero poco
    por porque que quien quienes se sea seais seamos sean seas sera seran seras sere sereis
    seremos seria seriais seriamos serian serias si sido siendo sin sobre sois somos son soy su
    sus suya suyas suyo suyos tambien tanto te tendra tendran tendras tendre tendreis tendremos
    tendria tendriais tendriamos tendrian tendrias tened teneis tenemos tenga tengais tengamos
    tengan tengas tengo tenia teniais teniamos tenian tenias tenida tenidas tenido tenidos
    teniendo ti tiene tienen tienes todo todos tu tus tuve tuviera tuvierais tuvieramos tuvieran
    tuvieras tuvieron tuviese tuvieseis tuviesemos tuviesen tuvieses tuvimos tuviste tuvisteis
    tuvo tuya tuyas tuyo tuyos un una uno unos vosotras vosotros vuestra vuestras vuestro vuestros
    y ya yo`,
  swedish: `alla allt an ar at att av blev bli blir blivit da dar de dem den denna deras dess dessa det
    detta dig din dina ditt du efter ej eller en er era ert ett for fran ha hade han hans har
    henne hennes hon honom hur i icke ingen inom inte jag ju kan kunde man med mellan men mig min
    mina mitt mot mycket nagon nagot nagra nar ni nu och om oss over pa sa sadan sadana sadant
    samma sedan sig sin sina sitt sjalv skulle som till under upp ut utan vad var vara varfor
    varit varje vars vart vem vi vid vilka vilkas vilken vilket`,
  arabic: `أ ألا أما أن أنت أنه أنها أو أى أي أيضا إذا إلا إلى إلي إما إن إنه إنها ا اذا الآن الا الان
    التى التي الذى الذي الذين الى الي اما ان انت انه انها او اى اي ايضا ب بأن بان بعد بعض به بها
    بين بينما تكون تلك ثم جميع حتى حيث خلال ذلك ضمن على عليه عليها عن عند عندما غير ف فأن فان فما
    فهو فهى فهي في فيه فيها قبل قد كان كانت كل كما لا لدى لك لكن لم لن له لها ما مع من منذ منه
    منها نحو هذا هذه هناك هو هى هي و وأن وإن وان وفي وكان وكانت وكل ولا ولم ولن وما ومن وهو وهى
    وهي يكون`,
  hindi: `अंदर अत अदि अप अपना अपनि अपनी अपने अभि अभी आदि आप इंहिं इंहें इंहों इतयादि इत्यादि इन इनका
    इन्हीं इन्हें इन्हों इस इसका इसकि इसकी इसके इसमें इसि इसी इसे उंहिं उंहें उंहों उन उनका उनकि
    उनकी उनके उनको उन्हीं उन्हें उन्हों उस उसके उसि उसी उसे एक एवं एस एसे ऐसे ओर और कइ कई कर करता
    करते करना करने करें कहते कहा का काफ़ी काफि कि किंहें किंहों कितना किन्हें किन्हों किया किर किस
    किसि किसी किसे की कुछ कुल के को कोइ कोई कोन कोनसा कौन कौनसा गया घर जब जहाँ जहां जा जिंहें
    जिंहों जितना जिधर जिन जिन्हें जिन्हों जिस जिसे जीधर जेसा जेसे जैसा जैसे जो तक तब तरह तिंहें
    तिंहों तिन तिन्हें तिन्हों तिस तिसे तो था थि थी थे दबारा दवारा दिया दुसरा दुसरे दूसरे दो
    द्वारा न नहिं नहीं ना निचे निहायत नीचे ने पर पहले पुरा पूरा पे फिर बनि बनी बहि बही बहुत बाद
    बाला बिलकुल भि भितर भी भीतर मगर मानो मे में यदि यह यहाँ यहां यहि यही या यिह ये रखें रवासा रहा
    रहे ऱ्वासा लिए लिये लेकिन व वग़ैरह वगेरह वरग वर्ग वह वहाँ वहां वहिं वहीं वाले वुह वे संग सकता
    सकते सबसे सभि सभी साथ साबुत साभ सारा से सो हि ही हुअ हुआ हुइ हुई हुए हे हें है हैं हो होता
    होति होती होते होना होने`,
};

const COMMON = Object.values(LISTS).map((words) => new Set(words.split(/\s+/)));
const ENGLISH = COMMON[0] as Set<string>;

/**
 * The common words of the query's own language, since a word common in one language tells documents
 * apart in another, such as "war" or "die". A query is in English unless three different words are
 * common in another language and not in English, and they outnumber its common English words. Fewer
 * are often a name or an English phrase: "De La Soul", "men at work".
 */
function commonIn(words: string[]): Set<string> {
  const known = [...new Set(words)];
  let common = ENGLISH;
  let most = Math.max(2, known.filter((word) => ENGLISH.has(word)).length);
  for (const list of COMMON) {
    const hits = known.filter((word) => list.has(word) && !ENGLISH.has(word)).length;
    if (hits > most) {
      common = list;
      most = hits;
    }
  }
  return common;
}

/** A text's words, and each as the lists hold it. */
function wordsOf(text: string): { words: string[]; plain: string[] } {
  const words = (
    text.replaceAll("\u2019", "'").match(/[\p{L}\p{M}\p{N}\u200c\u200d]+(?:'\p{L}+)*/gu) ?? []
  ).flatMap((word) => (ENGLISH.has(word.toLowerCase()) ? word : word.split("'")));
  const plain = words.map((word) =>
    word.includes("'") ? word.toLowerCase() : plainWords(word).toLowerCase(),
  );
  return { words, plain };
}

/**
 * Whether a passage is in English: a fifth of its words are common English words, and it holds more
 * different ones than of any other language. The share tells a language that has no list here, which
 * shares a few short words with English. A table, code or a list of names is in no language.
 */
export function isEnglish(text: string): boolean {
  const { plain } = wordsOf(text);
  const share = plain.filter((word) => ENGLISH.has(word)).length / plain.length;
  if (!(share >= 0.2)) return false;
  const known = [...new Set(plain)];
  const [english = 0, ...others] = COMMON.map((list) => known.filter((w) => list.has(w)).length);
  return others.every((count) => count < english);
}

/** Whether a query is surely in another language than English: by its script, or its common words. */
export function isForeign(query: string): boolean {
  const letters = query.match(/\p{L}/gu) ?? [];
  const latin = letters.filter((letter) => /\p{Script=Latin}/u.test(letter));
  return latin.length * 2 < letters.length || commonIn(wordsOf(query).plain) !== ENGLISH;
}

/**
 * Whether a passage is surely in another language than English: more than a twentieth of its letters
 * are not in the English alphabet, or by its common words. Single letters are left out of those: code
 * and tables are full of them.
 */
export function isForeignPassage(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  const others = letters.filter((letter) => !/[a-z]/i.test(letter));
  const words = wordsOf(text).plain.filter((word) => word.length > 1);
  return others.length * 20 > letters.length || commonIn(words) !== ENGLISH;
}

/** The words of a query that tell documents apart, or all of them when every one is common. */
export function tellingWords(query: string): string {
  const { words, plain } = wordsOf(query);
  const common = commonIn(plain);
  const telling = words.filter((_, i) => !common.has(plain[i] as string));
  return plainWords((telling.length ? telling : words).join(" "));
}
