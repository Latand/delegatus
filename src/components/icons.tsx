import { EngineMark } from "@/components/EngineMark";

import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRight,
  ArrowUpToLine,
  Ban,
  Binary,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  ClipboardList,
  Command,
  Copy,
  Crown,
  Eye,
  EyeOff,
  FileDiff,
  FileText,
  FolderPlus,
  FoldVertical,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Infinity as InfinityIcon,
  Layers,
  Link2,
  type LucideIcon,
  Mail,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Paperclip,
  PencilLine,
  Play,
  Power,
  RotateCw,
  Search,
  Sparkle,
  Square,
  SquareTerminal,
  Terminal,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";

export {
  AlarmClock,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRight,
  ArrowUpToLine,
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  Command,
  Copy,
  Crown,
  Eye,
  EyeOff,
  FileText,
  FolderPlus,
  FoldVertical,
  GitBranch,
  ImageIcon,
  InfinityIcon,
  Layers,
  Link2,
  Mail,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Paperclip,
  PencilLine,
  Play,
  Power,
  RotateCw,
  Search,
  Sparkle,
  Square,
  SquareTerminal,
  Terminal,
  Trash2,
  X,
  Zap,
};

/** Loader kept as its own export so callers add `animate-spin` at the call site. */
export { Loader2 } from "lucide-react";

/**
 * Semantic keys the feed model carries in place of an emoji glyph. Keeping the
 * data layer on keys (not React nodes) lets buildFeed stay serialisable and
 * moves every icon choice into this one map.
 */
export type GlyphName =
  | "shell"
  | "tool"
  | "codex"
  | "claude"
  | "antigravity"
  | "image"
  | "blob"
  | "note"
  | "citation"
  | "message"
  | "shutdown"
  | "plan"
  | "compact"
  | "file"
  | "edit"
  | "search"
  | "web"
  | "spawn"
  | "clock";

/* `claude` and `codex` are served by `EngineMark` in `GlyphIcon` below; the
   entries here keep the map total. */
const GLYPHS: Record<GlyphName, LucideIcon> = {
  shell: ChevronRight,
  tool: Wrench,
  codex: Command,
  claude: Sparkle,
  antigravity: Sparkle,
  image: ImageIcon,
  blob: Binary,
  note: PencilLine,
  citation: Paperclip,
  message: Mail,
  shutdown: Power,
  plan: ClipboardList,
  compact: FoldVertical,
  file: FileText,
  edit: FileDiff,
  search: Search,
  web: Globe,
  spawn: GitBranch,
  clock: AlarmClock,
};

export function GlyphIcon({ name, className }: { name: GlyphName; className?: string }) {
  /* Engine names go through the Viewer's one engine mark (#1743), so a
     feed row and a stage node never draw an engine two different ways. */
  if (name === "claude" || name === "codex" || name === "antigravity") return <EngineMark engine={name} size={14} className={className} />;
  const Icon = GLYPHS[name];
  return <Icon className={className ?? "h-3.5 w-3.5"} aria-hidden />;
}
