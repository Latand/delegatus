import { expect, test } from "bun:test";
import { handsFreeRequest, liveProposalRefusal, requestText, VOICE_ASK_MAX_CHARS } from "./liveGate";

const said = (text: string, turn: number) => ({ itemId: `said-${turn}`, text, final: true, turn });

test("one complete task is bounded in Unicode scalars, whatever the script: Cyrillic and emoji count once each, surrounding space not at all", () => {
  expect(VOICE_ASK_MAX_CHARS).toBe(4000);
  for (const unit of ["a", "ї", "🎙"]) {
    expect(liveProposalRefusal(` ${unit.repeat(VOICE_ASK_MAX_CHARS)} `, [said("ask", 1)])).toBeNull();
    expect(liveProposalRefusal(unit.repeat(VOICE_ASK_MAX_CHARS + 1), [said("ask", 1)])).toBe("invalid_instruction");
  }
  expect(liveProposalRefusal("   ", [said("ask", 1)])).toBe("invalid_instruction");
});

test("an overlong task is refused for its length, in English and Ukrainian, and is never sliced into a send", () => {
  const bundles = {
    en: ["What is the state of the voice review?", "Ask again how the review is going and what happened with the deploy.", "Which model should the voice use?"],
    uk: ["Що зараз з ревʼю голосового каналу?", "Спитай ще раз, як там ревʼю, і що з деплоєм.", "Яку модель обрати для голосу?"],
  };
  for (const questions of Object.values(bundles)) {
    for (const question of questions) expect(liveProposalRefusal(question, [said(question, 1)])).toBeNull();
    const bundle = Array.from({ length: Math.ceil((VOICE_ASK_MAX_CHARS + 1) / questions.join(" ").length) }, () => questions.join(" ")).join(" ");
    expect([...bundle].length).toBeGreaterThan(VOICE_ASK_MAX_CHARS);
    expect(liveProposalRefusal(bundle, [said(bundle, 1)])).toBe("invalid_instruction");
  }
});

test("the same words from an earlier turn are a repeat whatever their spacing or closing stop; a model renewal lets the gate pass them on", () => {
  const earlier = [{ turn: 1, instruction: "Що з ревʼю голосу?" }];
  expect(requestText("  Що  з ревʼю голосу… ")).toBe(requestText("Що з ревʼю голосу?"));
  expect(liveProposalRefusal("Що  з ревʼю голосу", [said("Що з ревʼю голосу", 2)], 2, earlier)).toBe("already_requested");
  // Case names the target wherever it stands, the opening word too: Release and release are two requests.
  expect(requestText("Що змінилося у гілці Release?")).not.toBe(requestText("Що змінилося у гілці release?"));
  for (const [upper, lower] of [["What changed on branch Release?", "What changed on branch release?"], ["Release: what changed?", "release: what changed?"], ["Release: що змінилося?", "release: що змінилося?"]]) {
    expect(requestText(upper)).not.toBe(requestText(lower));
    expect(liveProposalRefusal(lower, [said(lower, 2)], 2, [{ turn: 1, instruction: upper }])).toBeNull();
  }
  // Admission still holds a renewed ask while its report is pending; the gate only judges the words.
  expect(liveProposalRefusal("Що з ревʼю голосу", [said("Що з ревʼю голосу", 2)], 2, earlier, true)).toBeNull();
  expect(liveProposalRefusal("Яку модель обрати для голосу?", [said("Яку модель обрати?", 2)], 2, earlier)).toBeNull();
});

test("hands-free accepts a direct command among other sentences and rejects mentions and retractions", () => {
  for (const text of ["Okay, hands-free.", "Go hands-free.", "Can you turn on hands-free mode?", "I'm driving. Hands-free.",
    "Hands-free. What's going on?", "Увімкни, будь ласка, режим без рук.", "Перейди в режим без рук."]) {
    expect([text, handsFreeRequest([said(text, 1)], 1)]).toEqual([text, true]);
  }
  for (const text of ["Leave hands-free mode.", "Вийди з режиму без рук.", "Вимкни, будь ласка, режим без рук."]) {
    expect([text, handsFreeRequest([said(text, 1)], 1)]).toEqual([text, false]);
  }
  for (const text of ["He said hands-free.", "The hands-free mode is nice.", "What does hands-free do?", "Don't turn on hands-free.",
    "If I say. Hands-free.", "He said. Hands-free.", "Hands-free. Only when I ask.", "Hands-free. Don't.", "Hands-free. Hands-free off.",
    "hands-free… is a phrase", "'hands-free'", "Не вмикай режим без рук.", "Якщо скажу. Без рук.", "Без рук. Зачекай."]) {
    expect([text, handsFreeRequest([said(text, 1)], 1)]).toEqual([text, null]);
  }
});

test("hands-free requires the latest whole command in the delegated turn", () => {
  for (const text of ["hands-free", "Hands free!", "Без рук.", "Увімкни режим без рук", "Режим без рук"]) {
    expect(handsFreeRequest([said(text, 1)], 1)).toBe(true);
    expect(handsFreeRequest([said(text, 1), said("wait", 2)], 1)).toBeNull();
  }
  for (const text of ["hands-free off", "Turn off hands-free mode", "Досить без рук", "Вимкни режим без рук"]) {
    expect(handsFreeRequest([said(text, 2)], 2)).toBe(false);
  }
  for (const text of ['"hands-free"', "If I say hands-free…", "Якщо скажу «без рук»", "Don't turn off hands-free", "Без рук?", "hands-free. Actually wait."]) {
    expect(handsFreeRequest([said(text, 1)], 1)).toBeNull();
  }
  expect(handsFreeRequest([said("if I say", 2), said("hands-free", 2)], 2)).toBeNull();
  expect(handsFreeRequest([], 1)).toBeNull();
});

test("hands-free accepts command clauses without treating a later explanation as a condition", () => {
  for (const text of ["I'm driving, hands-free.", "Hands-free, what's going on?", "Hands-free. Tell me when the build is done.",
    "Увімкніть, будь ласка, режим без рук зараз.", "Без рук. Я не бачу екрана.", "Hands-free. That's what I need."]) {
    expect(handsFreeRequest([said(text, 1)], 1), text).toBe(true);
  }
  for (const text of ["Turn off hands-free, I'm back.", "Hands-free off. I'm not driving anymore.", "Зараз вимкніть режим без рук.",
    "Turn off, hands-free, I'm back.", "Вимкніть, будь ласка, режим без рук, я повернувся."]) {
    expect(handsFreeRequest([said(text, 1)], 1), text).toBe(false);
  }
});

test("hands-free rejects attributed, conditional and withdrawn clauses on either side of a comma or stop", () => {
  for (const text of ["The label reads, hands-free.", "The button is. Hands-free off.", "Фраза така, без рук.",
    "Hands-free, that's what the button says.", "Досить без рук. Так написано на кнопці.",
    "If I ask, hands-free.", "Hands-free, only when I ask.", "Якщо попрошу, без рук.", "Don't, hands-free.",
    "Hands-free, actually wait.", "Без рук, зачекай.", "Hands-free. Not yet.", "Досить без рук. Не зараз.",
    "Hands-free, hands-free off.", "Can you explain, hands-free?", "Hands-free, please?", "No, hands-free.", "It says: hands-free."]) {
    expect(handsFreeRequest([said(text, 1)], 1), text).toBeNull();
  }
});

test("hands-free keeps an unfinished condition, quote or negation across a backchannel only", () => {
  const command = said("Hands-free", 2);
  const ask = (prefix: string, reply: string) => handsFreeRequest([said(prefix, 1), command], 2, [
    { type: "transcript.snapshot", speaker: "companion", itemId: "reply", text: "I'm", final: false },
    { type: "transcript.snapshot", speaker: "companion", itemId: "reply", text: reply, final: true },
    { type: "transcript.snapshot", speaker: "operator", ...command },
  ]);
  for (const prefix of ["If I'm driving", "He said", "Repeat «", "Don't turn on", "Не вмикай", "Він сказав"]) {
    expect(ask(prefix, "I'm here, go ahead.")).toBeNull();
  }
  expect(ask("If I'm driving", "I'll read the board to you while you drive.")).toBe(true);
  expect(ask("If I say", "Go on, I'm listening to you.")).toBeNull();
  expect(ask("If I'm driving", "Go on, I'm listening to you.")).toBeNull();
  expect(ask("The label reads", "Yes?")).toBeNull();
  expect(ask("Hands-free. That's what the button says.", "Understood.")).toBe(true);
  expect(handsFreeRequest([said("The button is called", 1), command], 2)).toBeNull();
  expect(handsFreeRequest([said("I am driving", 1), command], 2)).toBe(true);
  expect(ask("I don't need help.", "I'm here.")).toBe(true);
});

test("hands-free rejects looser conditions and reported or example clauses, and keeps plain speech beside the command", () => {
  for (const text of ["Assuming I'm driving, hands-free.", "Provided I'm driving, hands-free.", "As long as I'm driving, hands-free.",
    "Should I drive, hands-free.", "Hands-free, while I'm driving.", "У разі чого, без рук.", "Раптом що, без рук.", "Як буду за кермом, без рук.",
    "Без рук, у разі потреби.", "Без рук, за умови що я за кермом.", "Hands-free, he said.", "Hands-free, as they say.", "She wrote, hands-free.",
    "Без рук, сказав він.", "Без рук, як кажуть.", "Він говорить, без рук.", "Цитую, без рук.", "For example, hands-free.", "Наприклад, без рук.",
    "Hands-free off, he said.", "У разі чого, досить без рук."]) {
    expect(handsFreeRequest([said(text, 1)], 1), text).toBeNull();
  }
  for (const text of ["Without looking at the screen, hands-free.",
    "I have been driving for a while, hands-free.", "Без рук, як справи?", "Без рук, що він сказав?", "Я поїхав, без рук."]) {
    expect(handsFreeRequest([said(text, 1)], 1), text).toBe(true);
  }
  expect(handsFreeRequest([said("Що він пише?", 1), said("Без рук", 2)], 2)).toBe(true);
  for (const [before, text] of [["Assuming I drive", "hands-free"], ["У разі чого", "без рук"], ["Він говорить", "без рук"]]) {
    expect(handsFreeRequest([said(before, 1), said(text, 2)], 2), before).toBeNull();
  }
});

test("hands-free refuses any clause it does not know, in both directions, whichever words report or limit the command", () => {
  for (const [on, off] of [["hands-free", "hands-free off"], ["без рук", "досить без рук"]]) {
    for (const row of [
      // Quoted.
      "*, said John.", "*, he replied.", "*, he told her.", "*, сказав Петро.", "*, відповів він.", "*, I quote.", "*, I was told.", "*, як я прочитав.",
      "I said, *.", "I'm reading the label, *.", "John shouted, *.", "Петро крикнув, *.", "*. Said John.", "*. Petro told me so.", "*. Сказав Петро.",
      "What did he say? *.", "Що він сказав? *.", "*, he said the build is red.", "*. He said the build is done.", "*, I'm driving, he said.", "*. Tell me what's going on, he said.",
      // Conditional.
      "Whenever I drive, *.", "In an emergency, *.", "*, the moment I start driving.", "*, як вийду з дому.", "*, як поїду.", "За потреби, *.",
      "*. За потреби.", "*. In an emergency.", "Whenever I drive. *.", "Як поїду. *.", "*, I'm driving tomorrow.", "*, unless I'm home.", "*, як поїду?",
      // Taken back, or about the words.
      "*. I don't want it.", "*. Give me a second.", "*. Let me finish.", "*, what does that mean?", "*, що це?",
      "Він їхав на велосипеді, *.",
    ]) for (const command of [on, off]) {
      const text = row.replace("*", command);
      expect(handsFreeRequest([said(text, 1)], 1), text).toBeNull();
    }
    for (const before of ["Whenever I drive", "Whenever I drive.", "In an emergency", "За потреби", "Як вийду з дому.", "John told her", "Remind me when I drive", "Якщо я за кермом?"]) {
      for (const command of [on, off]) expect(handsFreeRequest([said(before, 1), said(command, 2)], 2), before).toBeNull();
    }
  }
  expect(handsFreeRequest([said("Turn on hands-free, he told her.", 1)], 1)).toBeNull();
  expect(handsFreeRequest([said("Увімкни режим без рук, як поїду.", 1)], 1)).toBeNull();
});

test("hands-free keeps a command beside courtesy, the speaker's own situation, a question or a request, and repeats after a refusal", () => {
  for (const [on, off] of [["hands-free", "hands-free off"], ["без рук", "досить без рук"]]) {
    for (const row of ["Um, *.", "Hey Delegatus, *.", "Yes. *. Thanks.", "Так, *, дякую.", "I'm driving to the office, *.", "*, because I'm driving.", "I can't look at the screen, *.",
      "*, I'm not driving anymore.", "My hands are full, *.", "*, бо я за кермом.", "Я їду на роботу, *.", "Їду додому. *.", "*, я не бачу екрана.", "У мене зайняті руки, *.",
      "*. Anything for me?", "*. Is the build done?", "*, як там збірка?", "*. Чи завершена перевірка?", "*. Скажи, коли збірка завершиться.", "*, tell me when the build is done.",
      "Okay, I'm driving. *. What's going on?"]) {
      for (const [command, mode] of [[on, true], [off, false]] as const) {
        const text = row.replace("*", command);
        expect(handsFreeRequest([said(text, 1)], 1), text).toBe(mode);
      }
    }
    for (const before of ["Okay.", "Is the review done?", "Перевірка завершена?", "Tell me about the build.", "Я за кермом", "Hands-free, said John.", "Без рук, як поїду."]) {
      expect(handsFreeRequest([said(before, 1), said(on, 2)], 2), before).toBe(true);
    }
  }
});
