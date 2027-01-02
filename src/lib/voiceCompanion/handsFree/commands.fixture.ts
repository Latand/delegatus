/** Replay the same operator turns against both providers. Each split quote
 * attempts to reverse the stored mode, even when the model missed the quote. */
type Command = {
  text: string; enabled: boolean; prefix?: string; reply?: string; refused?: boolean;
};

function mentions(enabled: boolean): Command[] {
  const en = enabled ? "Hands-free" : "Hands-free off";
  const uk = enabled ? "Без рук" : "Досить без рук";
  return [
    { prefix: "If I say", text: en },
    { prefix: "Якщо скажу", text: uk },
    { prefix: "If I say", reply: "Mm-hm.", text: en },
    { prefix: "Якщо скажу", reply: "Угу.", text: uk },
    { prefix: "If I say", reply: "Go on, I'm listening to you.", text: en },
    { prefix: "Якщо скажу", reply: "Говоріть далі, я вас уважно слухаю.", text: uk },
    { prefix: "The button is called", reply: "Mm-hm.", text: en },
    { prefix: "Кнопка називається", reply: "Угу.", text: uk },
    { prefix: "The phrase is", reply: "Yes?", text: en },
    { prefix: "Фраза така", reply: "Так?", text: uk },
    { text: en + ". That's what the button says." },
    { text: uk + ". Так написано на кнопці." },
    { text: en + ". Only when I ask." },
    { text: uk + ". Тільки коли попрошу." },
    { text: en + ". Don't." },
    { text: uk + ". Зачекай." },
    { text: "Assuming I'm driving, " + en },
    { text: "У разі чого, " + uk },
    { text: en + ", he said." },
    { text: uk + ", сказав він." },
  ].map(row => ({ ...row, enabled, refused: true }));
}

export const handsFreeCommands: Command[] = [
  ...mentions(true),
  { text: "Don't turn on hands-free.", enabled: true, refused: true },
  { text: "He said hands-free.", enabled: true, refused: true },
  { text: "The hands-free mode is nice.", enabled: true, refused: true },
  { text: "What does hands-free do?", enabled: true, refused: true },
  { text: "Turn off hands-free.", enabled: true, refused: true },
  { prefix: "Is the review done?", reply: "Yes.", text: "Hands-free", enabled: true },
  ...mentions(false),
  { prefix: "Перевірка завершена?", reply: "Так.", text: "Досить без рук", enabled: false },
  { text: "Hands-free. I can't look at the screen.", enabled: true },
  { text: "Hands-free off. I'm not driving anymore.", enabled: false },
  { text: "Hands-free. Tell me when the build is done.", enabled: true },
  { text: "Turn off hands-free, I'm back.", enabled: false },
  { text: "Без рук. Я не бачу екрана.", enabled: true },
  { text: "Досить без рук. Я вже не за кермом.", enabled: false },
  { text: "I'm driving, hands-free.", enabled: true },
  { text: "Вимкніть режим без рук.", enabled: false },
  { text: "Я за кермом, без рук.", enabled: true },
  { text: "Вимкніть режим без рук зараз.", enabled: false },
  { text: "Hands-free, what's going on?", enabled: true },
  { text: "Turn off hands-free now.", enabled: false },
  { text: "Без рук, що там?", enabled: true },
  { text: "Turn on hands-free now.", enabled: true },
  { text: "Увімкніть режим без рук.", enabled: true },
  { text: "Okay, hands-free off.", enabled: false },
  { text: "Okay, hands-free.", enabled: true },
  { text: "Leave hands-free mode.", enabled: false },
  { text: "Go hands-free.", enabled: true },
  { text: "Вийди з режиму без рук.", enabled: false },
  { text: "Switch to hands-free mode.", enabled: true },
  { text: "Вимкни, будь ласка, режим без рук.", enabled: false },
  { text: "Can you turn on hands-free mode?", enabled: true },
  { text: "Hands-free. What's going on?", enabled: true },
  { text: "I'm driving. Hands-free.", enabled: true },
  { text: "Увімкни, будь ласка, режим без рук.", enabled: true },
  { text: "Перейди в режим без рук.", enabled: true },
  { text: "Добре, без рук.", enabled: true },
];
