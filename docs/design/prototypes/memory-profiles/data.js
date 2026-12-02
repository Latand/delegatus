/* Invented sample data. Every rule, machine label, project, folder, address,
   commit and time here was made up for this prototype. Texts are
   [English, Ukrainian]. The counts strings.js prints agree with these rows. */
window.DATA = {
  project: "garden",
  thisMachine: "studio",
  otherMachine: "field-laptop",
  privateUrl: "https://git.example.com/me/memory-profile.git",
  otherHostUrl: "https://git.example.org/me/memory-profile.git",
  publicUrl: "https://git.example.com/me/delegatus-memory-garden",
  publicTarget: "git.example.com/me/delegatus-memory-garden",
  publicName: "delegatus-memory-garden",
  brokenFile: "roles/builder/all-projects/r_3f9a2c71d04be815.md",
  importFile: "field-laptop-profile.bundle",
  exportFile: "garden-profile.bundle",

  /* The memory window's levels, in the product's order. */
  levels: [
    { id: "builderHere", role: "builder", kind: "role", label: "level.builderHere", headline: ["Prove each change with a named check", "Кожну зміну доводити названою перевіркою"], rules: [
      { text: ["Run each touched test file by path, with its own state directory, before reporting.", "Кожен змінений тестовий файл запускай окремо за шляхом, зі своїм каталогом стану, перш ніж звітувати."], why: ["A broad sweep once reached shared state.", "Загальний запуск колись зачепив спільний стан."] },
      { text: ["Keep the export byte-compatible unless the brief names a format change.", "Не змінюй формат експорту жодним байтом, якщо завдання не називає зміну формату."], why: ["Another system parses the file.", "Файл розбирає інша система."] },
      { text: ["Run the seed step before the end-to-end suite of the storefront.", "Перед наскрізними тестами вітрини запускай крок наповнення даними."], why: ["The suite expects prepared data.", "Тести очікують підготовлених даних."] },
    ] },
    { id: "builderAll", role: "builder", kind: "role", label: "level.builderAll", headline: ["Check the ground before building on it", "Спершу перевірити основу, потім будувати"], rules: [
      { text: ["Read the current scope revision before proposing a stored rewrite.", "Читай поточну ревізію рівня, перш ніж пропонувати переписати збережене правило."], why: ["A stale read once overwrote a newer rule.", "Застаріле читання колись перезаписало новіше правило."] },
      { text: ["Give every network call a deadline and record which caller set it.", "Кожному мережевому виклику давай крайній строк і записуй, хто його встановив."], why: ["A call without one hung a whole run.", "Виклик без нього завісив цілий запуск."] },
      { text: ["Before starting a dev server, list listening ports with `ss -ltnp` and pick a free one.", "Перед запуском dev-сервера переглянь зайняті порти командою `ss -ltnp` і вибери вільний."], why: ["Two servers once fought for one port.", "Колись два сервери змагалися за один порт."] },
      { text: ["Check that a new test fails with the defect put back.", "Переконайся, що новий тест падає, коли дефект повернено."], why: ["A test that never failed proved nothing.", "Тест, який ніколи не падав, нічого не доводив."] },
    ] },
    { id: "reviewerAll", role: "reviewer", kind: "role", label: "level.reviewerAll", headline: ["A finding carries its proof", "Зауваження несе доказ із собою"], rules: [
      { text: ["Judge the narrowest phone frame in the longest language first.", "Спершу оцінюй найвужчий телефонний кадр найдовшою мовою."], why: ["Most cut words appear there.", "Більшість обрізаних слів трапляється саме там."] },
      { text: ["Name the file and line for every finding.", "Для кожного зауваження називай файл і рядок."], why: ["A vague finding came back twice.", "Нечітке зауваження поверталося двічі."] },
      { text: ["Run the author’s check yourself before accepting it.", "Перш ніж прийняти перевірку автора, запусти її самостійно."], why: ["A copied result once hid a failure.", "Скопійований результат колись приховав збій."] },
    ] },
    { id: "project", role: null, kind: "project", label: "level.project", headline: ["Both languages, invented data", "Дві мови, вигадані дані"], rules: [
      { text: ["Fixtures use invented names and reserved example domains.", "У тестових даних лише вигадані назви та зарезервовані приклади доменів."], why: ["The repository is public.", "Репозиторій публічний."] },
      { text: ["Every screen ships in both languages.", "Кожен екран виходить обома мовами."], why: ["Both languages are supported.", "Підтримуються обидві мови."] },
    ] },
    { id: "machine", role: null, kind: "machine", label: "level.machine", headline: ["One heavy job at a time", "Одна важка робота за раз"], rules: [
      { text: ["Give a browser started from a task a short temporary directory.", "Браузеру, запущеному із задачі, давай короткий тимчасовий каталог."], why: ["A long socket path stopped the browser from starting.", "Через задовгий шлях сокета браузер не запускався."] },
      { text: ["Run heavy checks one at a time; two at once exhaust memory.", "Важкі перевірки запускай по одній: дві разом з’їдають пам’ять."], why: ["This machine has 16 GB.", "На цій машині 16 ГБ."], notSynced: true },
      { text: ["Stop only processes you started, by the identifier recorded at their start.", "Зупиняй лише власні процеси, за ідентифікатором, записаним під час запуску."], why: ["A pattern once matched another job.", "Шаблон колись зачепив чужу задачу."] },
      { text: ["The build needs 8 GB of free memory; check before starting.", "Збірці потрібно 8 ГБ вільної пам’яті: перевір перед запуском."], why: ["The build failed halfway twice.", "Збірка двічі падала посередині."], notSynced: true },
    ] },
  ],

  /* The profile's commits, newest first. `about` names the kind of commit. */
  history: [
    { time: "time.t1420", machine: "studio", counts: [3, 1, 0], about: "commit.sync", id: "c41e7a9" },
    { time: "time.t0905", machine: "field-laptop", counts: [2, 2, 1], about: "commit.syncFrom", auto: 2, id: "9b20d5e" },
    { time: "time.y1802", machine: "studio", counts: [0, 2, 3], about: "commit.undo", id: "e7d3184" },
    { time: "time.n1140", machine: "studio", counts: [6, 2, 4], about: "commit.join", id: "51fa0c2" },
    { time: "time.n1112", machine: "field-laptop", counts: [198, 0, 0], about: "commit.created", id: "0d8b6f3" },
  ],
  localHistory: [
    { time: "time.t1420", machine: "studio", counts: [3, 1, 0], about: "commit.record", id: "c41e7a9" },
    { time: "time.t0905", machine: "studio", counts: [2, 2, 1], about: "commit.record", id: "9b20d5e" },
    { time: "time.n1112", machine: "studio", counts: [198, 0, 0], about: "commit.created", id: "0d8b6f3" },
  ],

  notSynced: [
    ["Run heavy checks one at a time; two at once exhaust memory.", "Важкі перевірки запускай по одній: дві разом з’їдають пам’ять."],
    ["The build needs 8 GB of free memory; check before starting.", "Збірці потрібно 8 ГБ вільної пам’яті: перевір перед запуском."],
  ],
  held: [
    { text: ["Send the weekly report to the contact kept in the team settings.", "Тижневий звіт надсилай контактній особі з налаштувань команди."], level: "level.builderAll", mark: ["Privacy mark: contact details", "Позначка приватності: контактні дані"] },
  ],

  /* Dry run of an import: [new, same, duplicates merged, conflicts, waiting for a folder, held back]. */
  dryRun: [
    { level: ["level.machine"], counts: [2, 9, 1, 1, 0, 1] },
    { level: ["level.builderAll"], counts: [2, 11, 2, 1, 0, 0] },
    { level: ["level.reviewerAll"], counts: [2, 7, 1, 0, 0, 0] },
    { level: ["level.builderIn", "garden"], counts: [0, 3, 0, 1, 0, 0] },
    { level: ["level.projectIn", "sketches"], counts: [0, 0, 0, 0, 3, 0] },
    { level: ["level.projectIn", "notes-site"], counts: [0, 0, 0, 0, 1, 0] },
  ],
  folders: [
    { name: "sketches", rules: 3, options: ["~/work/sketches", "~/archive/sketches"], chosen: "~/work/sketches" },
    { name: "notes-site", rules: 1, options: ["~/work/notes-site"], chosen: "" },
  ],

  conflicts: {
    text: { level: "level.builderAll",
      here: ["Run each touched test file by path, with its own state directory, before reporting.", "Кожен змінений тестовий файл запускай окремо за шляхом, зі своїм каталогом стану, перш ніж звітувати."],
      there: ["Run the test files a change touches by path, each with isolated state.", "Тестові файли, яких торкається зміна, запускай за шляхами, кожен з ізольованим станом."] },
    level: { text: ["Give a browser started from a task a short temporary directory.", "Браузеру, запущеному із задачі, давай короткий тимчасовий каталог."] },
    removed: { level: "level.builderGarden", there: ["Keep a fix round to the findings it was handed, and name any you left.", "У раунді виправлень тримайся переданих зауважень і назви ті, що лишилися."] },
  },
  added: [
    { level: "level.machine", rules: [
      ["Check free disk space before a large clone.", "Перед великим клонуванням перевіряй вільне місце на диску."],
      ["Use the system Python for scripts that watch processes.", "Для скриптів, що стежать за процесами, бери системний Python."],
    ] },
    { level: "level.builderAll", rules: [
      ["Fetch the base branch before handing work to review.", "Перед передачею на рев’ю підтягуй базову гілку."],
      ["Name in the report every check you could not run.", "У звіті називай кожну перевірку, яку не вдалося запустити."],
    ] },
    { level: "level.reviewerAll", rules: [
      ["Open the rendered frames before judging a layout.", "Перш ніж оцінювати верстку, відкрий відрендерені кадри."],
      ["Report one finding per defect, with its reproduction.", "На кожен дефект пиши окреме зауваження з відтворенням."],
    ] },
  ],
  duplicates: [
    ["Give every network call a deadline.", "Кожному мережевому виклику давай крайній строк."],
    ["Check that a new test fails with the defect put back.", "Переконайся, що новий тест падає, коли дефект повернено."],
    ["Judge the narrowest phone frame first.", "Спершу оцінюй найвужчий телефонний кадр."],
    ["Stop only the processes you started.", "Зупиняй лише процеси, які запустив сам."],
  ],
  leaving: [
    ["Keep downloaded archives in an empty directory of their own.", "Завантажені архіви тримай в окремому порожньому каталозі."],
    ["Check the sample colour before saving.", "Перевіряй колір зразка перед збереженням."],
    ["Name the export format in the first line of the report.", "У першому рядку звіту називай формат експорту."],
    ["Restart the preview server after changing its settings.", "Після зміни налаштувань перезапускай сервер перегляду."],
    ["Close the database shell before running migrations.", "Перед міграціями закривай консоль бази даних."],
  ],

  incomingOwn: [
    { level: "level.builderAll", text: ["Name the export format in the first line of the report.", "У першому рядку звіту називай формат експорту."] },
    { level: "level.machine", text: ["Check the sample colour before saving.", "Перевіряй колір зразка перед збереженням."] },
  ],
  incomingOther: [
    { level: "level.builderAll", text: ["Fetch the base branch before handing work to review.", "Перед передачею на рев’ю підтягуй базову гілку."], note: "inc.rewrite" },
    { level: "level.reviewerAll", text: ["Open the rendered frames before judging a layout.", "Перш ніж оцінювати верстку, відкрий відрендерені кадри."], note: "inc.rewrite" },
    { level: "level.machine", text: ["Use the system Python for scripts that watch processes.", "Для скриптів, що стежать за процесами, бери системний Python."], note: "inc.leaves" },
  ],
  partial: [
    { text: ["Give every network call a deadline and record which caller set it.", "Кожному мережевому виклику давай крайній строк і записуй, хто його встановив."], by: "partial.curator" },
    { text: ["Name in the report every check you could not run.", "У звіті називай кожну перевірку, яку не вдалося запустити."], by: "partial.agent" },
  ],
  autoResolved: [
    { level: "level.builderAll",
      now: ["Fetch the base branch before handing work to review, and merge it if it conflicts.", "Перед передачею на рев’ю підтягуй базову гілку й зливай її, якщо є конфлікт."],
      earlier: ["Before review, fetch the base branch.", "Перед рев’ю підтягни базову гілку."] },
    { level: "level.reviewerAll",
      now: ["Report one finding per defect, with its reproduction.", "На кожен дефект пиши окреме зауваження з відтворенням."],
      earlier: ["Give each defect its own finding.", "Кожному дефекту давай власне зауваження."] },
  ],

  publishLevels: [
    { label: "level.machine", count: 4, on: true },
    { label: "level.builderAll", count: 4, on: true },
    { label: "level.reviewerAll", count: 3, on: true },
    { label: "level.builderHere", count: 3, on: false },
    { label: "level.project", count: 2, on: false },
  ],
  /* The cleaner's answer: one disposition per selected rule. */
  diff: [
    { kind: "rewrite", from: "level.builderAll", to: "level.builderAll",
      private: ["Before review, fetch the release branch the billing service ships from, and merge it when it conflicts.", "Перед рев’ю підтягни релізну гілку, з якої виходить сервіс рахунків, і злий її, якщо є конфлікт."],
      public: ["Before review, fetch the base branch and merge it when it conflicts.", "Перед рев’ю підтягни базову гілку й злий її, якщо є конфлікт."],
      reason: ["Removed a fact about one project.", "Прибрано факт про окремий проєкт."] },
    { kind: "rewrite", from: "level.reviewerAll", to: "level.reviewerAll",
      private: ["In the dashboard review, open the 1440 px frames in Chrome 141 before judging the layout.", "У рев’ю панелі відкрий кадри 1440 px у Chrome 141, перш ніж оцінювати верстку."],
      public: ["Open the rendered frames before judging a layout.", "Перш ніж оцінювати верстку, відкрий відрендерені кадри."],
      reason: ["Removed a tool version and a project detail.", "Прибрано версію інструмента й деталь проєкту."] },
    { kind: "move", from: "level.builderAll", to: "level.machine",
      private: ["Before starting a dev server, list listening ports with `ss -ltnp` and pick a free one.", "Перед запуском dev-сервера переглянь зайняті порти командою `ss -ltnp` і вибери вільний."],
      reason: ["Every agent on a machine needs this command.", "Ця команда потрібна кожному агенту на машині."] },
    { kind: "keep", from: "level.builderAll",
      private: ["Check that a new test fails with the defect put back.", "Переконайся, що новий тест падає, коли дефект повернено."] },
    { kind: "keep", from: "level.machine",
      private: ["Give a browser started from a task a short temporary directory.", "Браузеру, запущеному із задачі, давай короткий тимчасовий каталог."] },
    { kind: "keep", from: "level.reviewerAll",
      private: ["Name the file and line for every finding.", "Для кожного зауваження називай файл і рядок."] },
    { kind: "drop", from: "level.builderAll",
      private: ["Run the seed step before the end-to-end suite of the storefront.", "Перед наскрізними тестами вітрини запускай крок наповнення даними."],
      reason: ["Holds only for one project’s build. It stays in your private profile.", "Правильне лише для збірки одного проєкту. У приватному профілі воно лишається."] },
    { kind: "drop", from: "level.machine",
      private: ["Stop only the processes you started.", "Зупиняй лише процеси, які запустив сам."],
      reason: ["Another kept rule says the same.", "Інше залишене правило каже те саме."] },
  ],
  heldByChecks: [
    { text: ["Send the weekly report to the contact kept in the team settings.", "Тижневий звіт надсилай контактній особі з налаштувань команди."], reason: ["Privacy mark: contact details.", "Позначка приватності: контактні дані."] },
    { text: ["The nightly job of garden starts at 02:00.", "Нічна задача garden стартує о 02:00."], reason: ["Names a project of this installation.", "Називає проєкт цього встановлення."] },
    { text: ["Read the export key from the shared secrets store.", "Ключ експорту читай зі спільного сховища секретів."], reason: ["Privacy mark: looks like a secret.", "Позначка приватності: схоже на секрет."] },
  ],
  /* Which of the diff's rows the checks on the agent's output refused (§8.4). */
  refused: [
    { index: 0, reason: ["Repeats the text of a rule you did not select.", "Повторює текст правила, якого ви не вибрали."] },
    { index: 1, reason: ["Repeats the “why” line of another rule.", "Повторює пояснення «чому» іншого правила."] },
  ],
  update: [
    { kind: "added", to: "level.reviewerAll", after: ["Report one finding per defect, with its reproduction.", "На кожен дефект пиши окреме зауваження з відтворенням."] },
    { kind: "added", to: "level.machine", after: ["Check free disk space before a large clone.", "Перед великим клонуванням перевіряй вільне місце на диску."] },
    { kind: "changed", to: "level.builderAll", before: ["Check that a new test fails with the defect put back.", "Переконайся, що новий тест падає, коли дефект повернено."], after: ["Check that a new test fails when the defect is put back, then restore the fix.", "Переконайся, що новий тест падає з поверненим дефектом, і віднови виправлення."] },
    { kind: "removed", to: "level.reviewerAll", before: ["Open the rendered frames before judging a layout.", "Перш ніж оцінювати верстку, відкрий відрендерені кадри."] },
  ],
};
