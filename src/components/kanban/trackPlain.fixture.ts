/* The flower shop with the titles people really write: six to nine words, no short names, a
   pipeline its reviews returned many times, a task without a pipeline and a stage that asks. */
import { answer, lane, shop, SHOPS, type LaneInput, type Shop } from "./trackShop.fixture";

const TITLES = [
  ["Оплата замовлення частинами через три банки на вибір покупця", "Pay for an order in instalments through three banks"],
  ["Пауза передплати на букети до шести тижнів", "Let subscribers pause bouquets for up to six weeks"],
  ["Попереджати флориста, коли троянди закінчуються на складі", "Warn the florist when roses are running out"],
  ["Сторінка весільних букетів із заявкою на дату", "Wedding bouquets page with a date request form"],
  ["Список бажань, яким можна поділитися з другом", "A wish list that can be shared with friends"],
  ["Відгук покупця з фото отриманого букета", "Customer reviews with a photo of the bouquet"],
  ["Знижка постійним покупцям на кожну третю покупку", "Discount for regular customers on every third order"],
  ["Пошук розуміє описки й розмовні назви квітів", "Search understands typos and everyday flower names"],
  ["Тести оформлення замовлення падають через раз, і ніхто не може повторити збій на своєму комп’ютері, а в нічному запуску він є щоразу", "Checkout tests fail every other run, nobody can repeat the failure on their own computer, and the nightly run shows it every time"],
  ["Нічна звірка залишків триває понад сорок хвилин", "Nightly stock reconciliation takes over forty minutes"],
  ["Фото на головній вантажаться повільно на телефоні", "Home page photos load slowly on a phone"],
  ["Перевірити, що резервна копія справді відновлюється", "Check that the backup can really be restored"],
  ["Листи з підтвердженням потрапляють у спам", "Confirmation letters land in the spam folder"],
  ["Планшет на касі двічі питає пароль після сну", "The till tablet asks for the password twice"],
  ["Старі адреси сторінок мають вести на нові", "Old page addresses must lead to the new ones"],
  ["Покупець має знаходити букет за кольором", "Customers should be able to find a bouquet by colour"],
  ["На сайті мають бути правильні години доставки", "The site must show the right delivery hours"],
] as const;

/** Changes the records in place, before the fixture reads them. */
export function plainShops(uk: boolean): Shop[] {
  const say = (ukrainian: string, english: string) => (uk ? ukrainian : english);
  const result = say("Зміни готові й перевірені на телефоні та комп’ютері, лишилося погодити текст повідомлення для покупців, які вже оформили замовлення.",
    "The change is ready and checked on phone and desktop; the wording of the message for customers who already ordered is still open.");
  const colour = say("Де на сторінці показувати кольори букетів, щоб покупець побачив їх одразу з телефона й не шукав окремої кнопки?",
    "Where on the page should the bouquet colours be shown, so that a customer sees them at once and needs no separate button?");
  SHOPS.forEach(({ task, lanes }, i) => {
    delete task.name;
    task.text = TITLES[i]?.[uk ? 0 : 1] ?? (uk ? task.text : `Flower shop request number ${i} in plain words`);
    for (const round of task.prototypeReviews ?? []) {
      if (!round.decision) round.title = round.questions![0]!.text = colour;
      if (!uk) round.questions![0]!.options.forEach((option, n) => { option.label = ["Circles above the bouquets", "A strip on the side of the list", "A dark page"][n]!; });
    }
    if (task.hold && !uk) task.hold.note = "No access to the advertising account until the owner returns";
    if (task.summary && !uk) task.summary.headline = "The page is live, the date request form is still being repaired";
    for (const { pipeline } of lanes) {
      delete pipeline.name;
      pipeline.task = lanes.length === 1 ? task.text : say("Зробити частину задачі: " + pipeline.task, "Build one part of the task: " + pipeline.id);
      for (const stage of pipeline.stages) delete stage.doing;
      for (const { attempts } of pipeline.runs) for (const attempt of attempts) if (attempt.report?.result) attempt.report.result = result;
    }
  });
  const round = (from: number, to: number): LaneInput["runs"] => [
    { of: "r", from, to: from - 20, back: ["P1 — " + result, "P2 — " + result], result },
    { of: "fix", from: from - 21, to, result },
  ];
  const long = shop("long", { title: say("Кошик зберігає вибрані букети між пристроями покупця", "The cart keeps chosen bouquets across a customer’s devices"), icon: "shopping-basket", color: "teal" }, [
    { id: "longlane", title: say("Синхронізувати кошик між пристроями", "Sync the cart between devices"), way: "pcrtm", runs: [
      { of: "p", from: 600, to: 560, result }, { of: "c", from: 559, to: 480, result }, ...round(479, 400), ...round(399, 300), ...round(299, 200), { of: "r", from: 199, to: null, engine: "codex" }] },
  ]);
  const bare = shop("bare", { icon: "gift", color: "pink", status: "inbox",
    title: say("Подарункова упаковка за вибором покупця\nТри види паперу, стрічка й листівка. Ціна додається до замовлення.", "Gift wrapping of the customer’s choice\nThree kinds of paper, a ribbon and a card. The price is added to the order.") });
  const question = say("Повертати гроші автоматично чи після перевірки менеджера? Рекомендую автоматично для сум до 500 ₴.", "Should refunds be automatic or wait for a manager? I recommend automatic up to 500 ₴.");
  const asked = shop("asked", { title: say("Повернення грошей за скасоване замовлення", "Refund for a cancelled order"), icon: "receipt-text", color: "sky" });
  asked.lanes = [lane("asked", { id: "askedlane", title: say("Повернення грошей", "Refund flow"), way: "pcr", answers: [answer("plan", 1, 70, say("Повертати на картку чи бонусами?", "Refund to the card or as credit?"), say("На картку", "To the card"))],
    runs: [{ of: "p", from: 90, to: 60, result }, { of: "c", from: 59, to: 20 }] })];
  const { pipeline } = asked.lanes[0]!;
  const attempt = pipeline.runs[1]!.attempts[0]!;
  attempt.state = "needs_decision";
  attempt.verdict = { status: "needs_decision", findings: [] };
  attempt.report = { at: attempt.completedAt!, verdict: attempt.verdict, summary: question } as typeof attempt.report;
  Object.assign(pipeline, { state: "needs_decision", stateDetail: "needs_decision", cursor: { stageId: "code", state: "needs_decision", input: null, activatedBy: null } });
  SHOPS.unshift(long, bare, asked);
  return SHOPS;
}
