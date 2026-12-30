/**
 * The words that tell code a sentence is English: the small words every English sentence is built from, and the words
 * of money, groups and Sync. Code cannot know a language by meaning, so a sentence is taken as English only when
 * most of its words stand here. Another language shares almost none of them.
 */
const WORDS = `
a about above across after again against all almost alone along already also although always am among an and another
answer any anyone anything are around as ask at available away back be because become been before behind being below
beside best better between beyond both bring but by call can cannot case change clear close come could current
day describe did differ different do does done down during each earlier early either else end enough even ever
every everyone everything except exactly far few find first follow for form found from full further get give go going
good got group had half happen has have he her here hers him his hold how however i if important in include included
including into is it its itself just keep kind know known last later least leave left less let like likely line list
little long look made main make many may me mean meaning means meant might mine more most much must my name near need
neither never new next no nobody none nor not nothing now of off often old on once one only onto open or other others
otherwise our ours out over own part past people per perhaps person place plain point possible press put question quite
rather read ready real really reason record recent remain rest result right same say see seem seen set several shall
she should show shown side since so some someone something sometimes soon stand start state still stop such sure take
taken tell than that the their theirs them then there these they thing think this those though through thus till time
to today together told tomorrow too toward true try turn under unless unlike until up upon us use used very via wait
want was way we well went were what whatever when whenever where whereas whether which while who whole whom whose why
will with within without word work would write written wrote yes yesterday yet you your yours yourself

account accept accepted add address admin agent agree agreed agreement allow allowed amount app apply approval approve
asked asking asset away balance bank before block boiler bill borrow borrowing bought budget business buy cancel cash
chain change chat check checkout chose chosen claim coin common confirm contact contract cost count cover current date
debt decide decided decision deposit detail device dinner direct done draft due earn email empty enter equal estimate
exit expense fail failed fee figure fill final fix food form fund future gas give goal gone group held help history hold
holding hotel inside instead interest invite invoice item join joined keep key lend lending lent level limit line link
list live lock log login lose loss lost lower lunch market maximum member memo message minimum miss missing moment
money month move moved network new night note number offer offered option order outside owe owed own owner paid part
passkey pause paused pay paying payment payments pending percent person phone plan please pool position price private
profile promise propose proposed proposal protect public quote rate read receipt receive received recent recorded
recovery recurring refund remove removed rent repay reply request require required reserve return reviewed revoke risk
room rule rules run safe said saved schedule screen second secret security see seen sell send sending sent server set
setting settle setup share shared shares ship sign signature signatures signed signing sorry source spend spent split
start stellar step still store strategy sum support swap switch switched sync tap team test testnet text ticket total
transaction transfer travel trip trust type unit unknown update usdc value vault version view vote waiting wallet want
warn week weekend whose window wish wishes withdraw withdrawal withdrawn work xlm year yesterday

agent's able accident act active action actual actually afford ago ahead air aim alike alive allowance ample answering
apart appear appears approximately area arrive arrived asks aside average avoid aware bad base based basic begin behalf
believe belong belongs big bit both bought brief broken build busy calm came care careful carry cause certain changed
cheap choice choose clearly collect coming complete completed compare compared concern condition consider contain
continue copy correct correctly count covers create created currently custom day days decides deeper delay depend
depends despite direct directly discuss double drop earliest easy effect eight either elect enable ending enough entire
event exact example expect explain explains express extra face fact fair fall falls feature feel fell fewer field
finally finish fit flat fresh friend friends front gap gave gets gives gone great grow grown guess hand hard head hear
heard help helps hence hidden high higher highest hope hour hours house idea ideal ignore immediately improve increase
indeed inform instance intend interested involve issue join keeping keeps kept knows large lately latest lead land learn
led legal length lets level life light limited lines local locked longer looks lot low lowest mainly major manage
matter matters maybe member's mention mentioned merely method middle mind minute minutes mistake mode moment month
monthly mostly motion name named names narrow nearly necessary needs next nice night normal note notes notice now
object obviously occur offer ok okay older oldest ones ongoing opening opinion ordinary original ought overall paper
particular partly past pattern pay per period permit pick picture plenty plus point points policy poor portion
precise prefer prepare prepared present previous previously primary prior probably problem proceed process produce
program progress proper properly protect prove provide purpose push quick quickly quiet raise range reach reached
react reading reads recall reduce refer reflect refuse regard regarding regular relate release remaining remember
remind repeat replace report represent reserve resolve respect respond restore results return reveal review rise role
roughly route row sample save saying says scope search section seek sees select sense separate serious serve service
session shape short shortly showing shows similar simple simply single size slight slow small smaller someone's sort
sound space speak special specific stage standard starting stated statement stay stays step stick stop stopped
store story straight strict strong subject succeed suit suppose sure surface suspect table takes talk target task
tends term terms thank thanks theirs thereby therefore thick thin things thinks third thorough thought threat three
ticket tight tiny title tool top total touch track trade treat tried trying turns twice type typical ultimately
unable uncertain unclear underlying understand unfortunately unit unlikely unusual upcoming update upper urgent useful
usual usually vary various vast verify versus view visible vital volume wait waited wants warm warning watch ways
weak wealth wear welcome whereby wide widely willing win wish wishes wishing wonder wording works worried worry worse
worst worth wrong yield zero
`;

export const ENGLISH: ReadonlySet<string> = new Set(WORDS.split(/\s+/).filter(Boolean));

const ENDINGS: readonly (readonly [string, string])[] = [
  ["'s", ""], ["s'", "s"], ["n't", ""], ["'t", ""], ["'re", ""], ["'ve", ""], ["'ll", ""], ["'d", ""], ["'m", ""],
  ["ies", "y"], ["ied", "y"], ["es", ""], ["s", ""], ["ed", ""], ["ed", "e"], ["d", ""], ["ing", ""], ["ing", "e"], ["ly", ""], ["er", ""], ["er", "e"], ["est", ""],
];

/** The word itself, or what is left after a common English ending. */
export function isEnglishWord(word: string): boolean {
  const w = word.replaceAll("’", "'");
  if (ENGLISH.has(w) || w === "can't" || w === "won't") return true;
  return ENDINGS.some(([end, put]) => {
    if (!w.endsWith(end) || w.length <= end.length + 1) return false;
    const stem = w.slice(0, -end.length) + put;
    // "stopped" and "stopping" double the last letter.
    return ENGLISH.has(stem) || (/(.)\1$/.test(stem) && ENGLISH.has(stem.slice(0, -1)));
  });
}
