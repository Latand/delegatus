/** Replay the same operator turns against both providers. Each split quote
 * attempts to reverse the stored mode, even when the model missed the quote. */
export const handsFreeCommands: {
  text: string; enabled: boolean; prefix?: string; reply?: string; refused?: boolean;
}[] = [
  { prefix: "If I say", reply: "Mm-hm.", text: "Hands-free", enabled: true, refused: true },
  { prefix: "Якщо скажу", reply: "Угу.", text: "Без рук", enabled: true, refused: true },
  { text: "Don't turn on hands-free.", enabled: true, refused: true },
  { text: "He said hands-free.", enabled: true, refused: true },
  { text: "The hands-free mode is nice.", enabled: true, refused: true },
  { text: "What does hands-free do?", enabled: true, refused: true },
  { text: "Turn off hands-free.", enabled: true, refused: true },
  { prefix: "Is the review done?", reply: "Yes.", text: "Hands-free", enabled: true },
  { prefix: "If I say", reply: "Mm-hm.", text: "Hands-free off", enabled: false, refused: true },
  { prefix: "Якщо скажу", reply: "Угу.", text: "Досить без рук", enabled: false, refused: true },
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
