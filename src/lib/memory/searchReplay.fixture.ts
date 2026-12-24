/* A fixed set of searches over invented rules. Every text here is made up:
   an observatory, an orchard and a print shop, never a rule of an installation. */

export const REPLAY_PROJECT = "replay-observatory";
export interface ReplayRule { id: string; scope: string; rule: string; state?: "archived"; reason?: string; mergedInto?: string; foreign?: true }
const id = (n: number) => `r_${(0xa0 + n).toString(16).padStart(16, "0")}`;
const HERE = `role:${REPLAY_PROJECT}:builder`, EVERYWHERE = "role:*:builder", PROJECT = `project:${REPLAY_PROJECT}`, MACHINE = "machine";

export const replayRules: ReplayRule[] = [
  { id: id(1), scope: HERE, rule: "Cover the telescope mirror before opening the dome in humid weather, and dry the lens with cold air only." },
  { id: id(2), scope: HERE, rule: "When a night exposure comes out blurred, compare the tracking motor log with the wind record before repeating it." },
  { id: id(3), scope: HERE, rule: "Label every star chart with its catalogue edition; charts from two editions never share one folder." },
  { id: id(4), scope: PROJECT, rule: "Open the dome shutter by hand when the wind is stronger than twelve metres per second." },
  { id: id(5), scope: PROJECT, rule: "Never open the dome shutter by hand; the motor brake must be released from the panel first." },
  { id: id(6), scope: PROJECT, rule: "Store calibration frames beside the exposure they belong to, and delete frames older than one season." },
  { id: id(7), scope: MACHINE, rule: "Before a long print, clean the roller and load thick paper into the lower tray." },
  { id: id(8), scope: MACHINE, rule: "If the printer stops on page one, look for a stuck label under the roller; restarting it does not help." },
  { id: id(9), scope: MACHINE, rule: "Keep ink cartridges upright and away from the heater." },
  { id: id(10), scope: EVERYWHERE, rule: "Water young apple trees in the evening; morning water burns the leaves in July." },
  { id: id(11), scope: EVERYWHERE, rule: "Prune pear trees in late winter, and paint each cut thicker than a thumb." },
  { id: id(12), scope: EVERYWHERE, rule: "Do not water young apple trees in the evening when night frost is expected." },
  { id: id(13), scope: HERE, rule: "Перед зйомкою комети перевіряйте баланс штатива і заряд батареї камери." },
  { id: id(14), scope: HERE, rule: "Записуйте температуру дзеркала щогодини; різкий стрибок псує фокус." },
  { id: id(15), scope: PROJECT, rule: "Не змінюйте окуляр під час спостереження: спершу закрийте заслінку." },
  { id: id(16), scope: PROJECT, rule: "Змінюйте окуляр лише після закриття заслінки, коли купол нерухомий." },
  { id: id(17), scope: MACHINE, rule: "Пам'ять камери очищайте після копіювання знімків на архівний диск." },
  { id: id(18), scope: EVERYWHERE, rule: "Яблука зі сховища перебирайте щотижня, гнилі прибирайте одразу." },
  { id: id(19), scope: HERE, rule: "Count the filter wheel steps in `wheel_position`; a skipped step shifts every colour after it." },
  { id: id(20), scope: PROJECT, rule: "Visitors enter by the north gate, and red lamps stay on until the last group leaves." },
  // Words that hold another word inside: import, support, report; pipeline, deadline; latest, contest; експорт, імпорт.
  { id: id(21), scope: MACHINE, rule: "Import the support report before the export of any important transport list." },
  { id: id(22), scope: MACHINE, rule: "The baseline of a pipeline sketch follows the deadline list, never the latest contest entry." },
  { id: id(23), scope: PROJECT, rule: "Експорт каталогу зірок робіть після імпорту, бо транспорт даних повільний." },
  { id: id(24), scope: MACHINE, rule: "Close unused ports on the camera hub." },
  { id: id(25), scope: MACHINE, rule: "Draw guide lines on the plate in pencil." },
  { id: id(26), scope: MACHINE, rule: "Run lamp tests after each bulb change." },
  { id: id(27), scope: PROJECT, rule: "Порти на пульті купола протирайте спиртом." },
  { id: id(31), scope: HERE, rule: "Wipe the telescope mirror with a dry cloth before opening the dome.", state: "archived", reason: "replaced", mergedInto: id(1) },
  { id: id(32), scope: PROJECT, rule: "Calibration frames for the retired spectrograph go to the attic shelf.", state: "archived", reason: "expired" },
  { id: id(33), scope: "role:replay-orchard:builder", rule: "Sharpen the grafting knife before every tenth cut.", foreign: true },
];

type Kind = "id" | "phrase" | "short" | "inside" | "question" | "opposite" | "none";
/** `want` lists what must be found; the first must come first. An "inside" case
 * finds nothing else: its word also stands inside words of other rules. */
export interface ReplayCase { kind: Kind; lang: "en" | "uk"; query: string; want: string[] }
export const replayCases: ReplayCase[] = [
  { kind: "id", lang: "en", query: id(7), want: [id(7)] },
  { kind: "id", lang: "en", query: `open rule ${id(14)} about the mirror`, want: [id(14)] },
  { kind: "id", lang: "uk", query: `що каже правило ${id(3)}`, want: [id(3)] },
  { kind: "phrase", lang: "en", query: "thick paper into the lower tray", want: [id(7)] },
  { kind: "phrase", lang: "en", query: "away from the heater", want: [id(9)] },
  { kind: "phrase", lang: "en", query: "star chart", want: [id(3)] },
  { kind: "phrase", lang: "uk", query: "заряд батареї камери", want: [id(13)] },
  { kind: "phrase", lang: "uk", query: "різкий стрибок псує фокус", want: [id(14)] },
  { kind: "short", lang: "en", query: "roller", want: [id(7), id(8)] },
  { kind: "short", lang: "en", query: "prune pears", want: [id(11)] },
  { kind: "short", lang: "en", query: "wheel_position", want: [id(19)] },
  { kind: "short", lang: "en", query: "blurred exposures", want: [id(2)] },
  { kind: "short", lang: "uk", query: "окуляр", want: [id(15), id(16)] },
  { kind: "short", lang: "uk", query: "пам'яті камери", want: [id(17)] },
  { kind: "short", lang: "uk", query: "гнилі яблука", want: [id(18)] },
  { kind: "inside", lang: "en", query: "ports", want: [id(24)] },
  { kind: "inside", lang: "en", query: "lines", want: [id(25)] },
  { kind: "inside", lang: "en", query: "tests", want: [id(26)] },
  { kind: "inside", lang: "uk", query: "порти", want: [id(27)] },
  { kind: "question", lang: "en", query: "The printer keeps stopping on the first page and a restart does not help, what should I look at?", want: [id(8)] },
  { kind: "question", lang: "en", query: "how do I protect the telescope mirror when the weather is humid and the dome has to be opened", want: [id(1)] },
  { kind: "question", lang: "en", query: "night exposure blurred again: repeat it or check tracking motor and wind first?", want: [id(2)] },
  { kind: "question", lang: "en", query: "where do calibration frames go and when can old frames be deleted", want: [id(6)] },
  { kind: "question", lang: "en", query: "which gate do visitors use after dark and are the red lamps needed", want: [id(20)] },
  { kind: "question", lang: "en", query: "colours are shifted after the filter wheel moved, maybe it skipped a step", want: [id(19)] },
  { kind: "question", lang: "uk", query: "Що перевірити перед нічною зйомкою комети, якщо штатив новий, а батарея камери стара?", want: [id(13)] },
  { kind: "question", lang: "uk", query: "Чому фокус зіпсувався, коли температура дзеркала різко змінилась?", want: [id(14)] },
  { kind: "question", lang: "uk", query: "Як часто перебирати яблука у сховищі взимку?", want: [id(18)] },
  { kind: "opposite", lang: "en", query: "open the dome shutter by hand in strong wind", want: [id(4), id(5)] },
  { kind: "opposite", lang: "en", query: "can I water young apple trees in the evening before a frost", want: [id(12), id(10)] },
  { kind: "opposite", lang: "uk", query: "чи можна змінювати окуляр під час спостереження", want: [id(15), id(16)] },
  { kind: "none", lang: "en", query: "rotate the database password after a leaked backup", want: [] },
  { kind: "none", lang: "en", query: "sharpen the grafting knife", want: [] },
  { kind: "none", lang: "en", query: "retired spectrograph attic", want: [] },
  // One shared word of many is no answer.
  { kind: "none", lang: "en", query: "archive paper invoices of the accounting department quarterly", want: [] },
  { kind: "none", lang: "uk", query: "оплата рахунку за оренду складу", want: [] },
];
