import {
  ArrowRightLeft, CheckCheck, CircleX, EyeOff, Hourglass, Images, Inbox, ListTree, MessageCircleQuestion, MessagesSquare, MoveHorizontal, Palette, Pause, Pencil, Pin, Play, RotateCcw, Shapes, SkipForward, SlidersHorizontal, Tag, Text, Workflow,
} from "lucide-react";

import type { Task } from "./data";
import type { Entry, Groups } from "./parts";
import { text } from "./say";

const icons = { inbox: Inbox, work: Workflow, waiting: Hourglass, done: CheckCheck };

const move = (task: Task): Entry => ({
  icon: ArrowRightLeft, name: text("Перемістити", "Move"), inside: ([["inbox", "Вхідні", "Inbox"], ["work", "У роботі", "In progress"], ["waiting", "Очікують", "Waiting"], ["done", "Готові", "Done"]] as const)
    .filter(([id]) => id !== task.column).map(([id, uk, en]) => ({ icon: icons[id], name: text(uk, en) })),
});
const look = (): Entry => ({ icon: Palette, name: text("Вигляд", "Look"), inside: [{ icon: Tag, name: text("Колір", "Colour") }, { icon: Shapes, name: text("Іконка", "Icon") }] });
const rename = (): Entry => ({ icon: Pencil, name: text("Перейменувати", "Rename") });
const describe = (): Entry => ({ icon: Text, name: text("Змінити опис", "Edit description") });
const hide = (): Entry => ({ icon: EyeOff, name: text("Сховати з дошки", "Hide from board") });
const close = (): Entry => ({ icon: CircleX, name: text("Закрити конвеєр", "Close pipeline"), tone: "danger" });
const ask = (): Entry => ({ icon: MessageCircleQuestion, name: text("Запитати", "Ask") });
const stages = (): Entry => ({ icon: ListTree, name: text("Відкрити етапи", "Open stages") });
const talks = (task: Task): Entry => ({ icon: MessagesSquare, name: text(`Розмови: ${task.talks ?? 0}`, `Conversations: ${task.talks ?? 0}`) });
const hold = (task: Task): Entry => task.doing === "pause"
  ? { icon: Play, name: text("Продовжити", "Resume") }
  : { icon: Pause, name: text("Поставити на паузу", "Pause") };
const at = (task: Task) => (task.stages ?? []).find((stage) => stage.state !== "done" && stage.state !== "todo")?.name ?? "Build";

/** Variant 1: the pipeline first, then the task. */
export function chainMenu(task: Task): Groups {
  return [
    ...(task.stages ? [[hold(task), stages(), {
      icon: RotateCcw, name: text("Повторити або пропустити", "Retry or skip"),
      inside: [{ icon: RotateCcw, name: text(`Повторити ${at(task)}`, `Retry ${at(task)}`) }, { icon: SkipForward, name: text(`Пропустити ${at(task)}`, `Skip ${at(task)}`) }],
    } satisfies Entry]] : []),
    [rename(), describe(), look(), move(task)],
    [hide(), ...(task.stages ? [close()] : [])],
  ];
}

/** Variant 2: one order for every card; the row the state calls for is lit where it always stands. */
export function needMenu(task: Task): Groups {
  const lit = (entry: Entry, on: boolean): Entry => ({ ...entry, fits: on });
  return [
    [lit(ask(), task.doing === "ask"), talks(task), ...(task.stages ? [stages()] : [])],
    ...(task.stages ? [[
      lit(hold(task), task.doing === "pause"),
      lit({ icon: RotateCcw, name: text(`Повторити ${at(task)}`, `Retry ${at(task)}`) }, task.doing === "fail"),
      { icon: SkipForward, name: text(`Пропустити ${at(task)}`, `Skip ${at(task)}`) },
    ]] : []),
    [rename(), describe(), look(), move(task)],
    [hide(), ...(task.stages ? [close()] : [])],
  ];
}

/** Variant 3: read, then control. Everything about the card itself is one folded row. */
export function storyMenu(task: Task): Groups {
  return [
    [...(task.images ? [{ icon: Images, name: text(`Зображення: ${task.images.length}`, `Images: ${task.images.length}`) }] : []), talks(task), ...(task.stages ? [stages()] : [])],
    [ask(), ...(task.stages ? [hold(task)] : []), {
      icon: SlidersHorizontal, name: text("Змінити картку", "Edit card"),
      inside: [rename(), describe(), { icon: Palette, name: text("Колір та іконка", "Colour and icon") }, { icon: ArrowRightLeft, name: text("Перемістити", "Move") }],
    }],
    [hide()],
  ];
}

/** A column's own ⋯, the same in all three. */
export function columnMenu(): Groups {
  return [[
    { icon: MoveHorizontal, name: text("Розширити колонку", "Widen column") },
    { icon: Pin, name: text("Тримати широкою", "Keep wide") },
    { icon: EyeOff, name: text("Сховати простійні", "Hide idle cards") },
  ]];
}
