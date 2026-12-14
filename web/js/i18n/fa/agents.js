// Persian strings for agents: choosing the agent of a session, Settings → Agents, agent-aware pickers and cards.
export const fa = {
  // New session with an agent
  "New {agent} session": "سشن جدید با {agent}",
  "New session with another agent": "سشن جدید با ایجنت دیگر",
  "New session with another agent…": "سشن جدید با ایجنت دیگر…",
  "Choose the default agent…": "انتخاب ایجنت پیش‌فرض…",
  "Choose agent": "انتخاب ایجنت",
  "Filter by agent": "فیلتر بر اساس ایجنت",
  "No {agent} sessions yet": "هنوز سشنی با {agent} نیست",

  // Composer, approval cards
  "Message {agent}…": "پیام به {agent}…",
  "{agent} cannot take pictures.": "{agent} تصویر نمی‌پذیرد.",
  "{agent} cannot take attached files; use @ to reference them by path.": "{agent} فایل پیوست نمی‌پذیرد؛ با @ به مسیر فایل اشاره کنید.",
  "{agent} approves every action by itself (its own settings), so no approval cards appear here.": "{agent} هر کاری را خودش تأیید می‌کند (طبق تنظیمات خودش)، برای همین اینجا کارت تأییدی نمی‌آید.",
  "Shell mode: Enter runs the command on this machine. Nothing is sent to {agent}.": "حالت شل: با Enter فرمان روی همین سیستم اجرا می‌شود و چیزی برای {agent} فرستاده نمی‌شود.",
  "{agent} wants to use {tool}": "{agent} می‌خواهد از {tool} استفاده کند",
  "Optional: tell {agent} what to do instead": "اختیاری: به {agent} بگویید به‌جایش چه کند",

  // Settings → Agents
  "The coding agents Any Agent GUI can run. Every session belongs to one of them: the New session button starts the default one, and the arrow next to it the others.":
    "ایجنت‌های برنامه‌نویسی که Any Agent GUI می‌تواند اجرا کند. هر سشن مال یکی از آن‌هاست: دکمهٔ «سشن جدید» با ایجنت پیش‌فرض شروع می‌کند و فلش کنارش با بقیه.",
  "Default for new sessions": "پیش‌فرض سشن‌های جدید",
  "Default agent": "ایجنت پیش‌فرض",
  "Used by the New session button and the + next to a project.": "دکمهٔ «سشن جدید» و دکمهٔ + کنار هر پروژه از آن استفاده می‌کنند.",
  "Ready": "آماده",
  "Not available": "در دسترس نیست",
  "Could not run the agent.": "اجرای ایجنت ممکن نشد.",
  "This agent approves every action by itself (its own settings), so no approval cards appear.": "این ایجنت هر کاری را خودش تأیید می‌کند (طبق تنظیمات خودش)، برای همین کارت تأییدی نمی‌آید.",
  "Claude Code runs through the connection profile chosen under Connection.": "Claude Code با پروفایل اتصالی اجرا می‌شود که در صفحهٔ «اتصال» انتخاب شده است.",
  "Adding agents": "افزودن ایجنت",
  "Agents are set under \"agents\" in the config file: an ACP agent such as Antigravity (agy acp) or Gemini CLI, Codex (codex app-server) and ZCode (zcode app-server). Without that key, the ones found on your PATH are offered.":
    "ایجنت‌ها زیر کلید \"agents\" در فایل پیکربندی تعریف می‌شوند: یک ایجنت ACP مثل Antigravity (agy acp) یا Gemini CLI، و Codex (codex app-server) و ZCode (zcode app-server). اگر این کلید نباشد، ایجنت‌هایی که در PATH پیدا شوند پیشنهاد می‌شوند.",
  "How to add agents": "راهنمای افزودن ایجنت",

  // What an agent supports (Settings → Agents)
  "Model choice": "انتخاب مدل",
  "Permission modes": "حالت‌های دسترسی",
  "Pictures": "تصویر",
  "Attached files": "فایل پیوست",
  "Messages while it works": "پیام در حین کار",
  "Questions": "پرسش از کاربر",
  "Sub-agents": "زیرایجنت‌ها",
  "To-do list": "فهرست کارها",
  "MCP status": "وضعیت MCP",

  // Effort levels and permission modes that only other agents have
  "Minimal": "حداقل",
  "Ultra": "فوق‌العاده",
  "Ask": "بپرس",
  "Full access": "دسترسی کامل",
  "Read only": "فقط خواندنی",
  "Build": "ساخت",
  "Guarded": "محافظت‌شده",
  "Yolo": "بی‌پرسش",
  "Ask before changes": "قبل از هر تغییر بپرس",
  "Autonomous mode": "حالت خودمختار",
  "Ask before edits and commands, per your permission settings.": "طبق تنظیمات دسترسی شما، قبل از ویرایش و اجرای فرمان می‌پرسد.",
  "Approve file edits in the workspace without asking.": "ویرایش فایل‌های پروژه را بدون پرسیدن تأیید می‌کند.",
  "Plan carefully before executing a task.": "قبل از انجام کار، با دقت برنامه‌ریزی می‌کند.",
  // ZCode's modes
  "Ask before editing files or running commands": "قبل از ویرایش فایل یا اجرای فرمان می‌پرسد",
  "Allow file edits, ask before commands": "ویرایش فایل آزاد است؛ قبل از اجرای فرمان می‌پرسد",
  "Read and plan only, no edits or commands": "فقط خواندن و برنامه‌ریزی؛ بدون ویرایش یا فرمان",
  "Allow safe actions, ask before risky commands": "کارهای امن آزاد است؛ قبل از فرمان‌های پرخطر می‌پرسد",
  "Run without asking for approval": "بدون گرفتن تأیید اجرا می‌کند",
  // Codex's presets
  "Read files only; ask before untrusted actions": "فقط خواندن فایل‌ها؛ قبل از کارهای نامطمئن می‌پرسد",
  "Workspace write sandbox; ask before commands and edits": "سندباکس با اجازهٔ نوشتن در پروژه؛ قبل از فرمان و ویرایش می‌پرسد",
  "Workspace write sandbox; ask only when escalation is requested": "سندباکس با اجازهٔ نوشتن در پروژه؛ فقط وقتی دسترسی بیشتری لازم شود می‌پرسد",
  "No approvals and no filesystem sandbox": "بدون تأیید و بدون سندباکس فایل‌ها",
  "Ask before commands and edits (sandbox unavailable on this host)": "قبل از فرمان و ویرایش می‌پرسد (سندباکس روی این سیستم در دسترس نیست)",
  "Ask only when escalation is requested (sandbox unavailable on this host)": "فقط وقتی دسترسی بیشتری لازم شود می‌پرسد (سندباکس روی این سیستم در دسترس نیست)",

  // ApplyPatch card
  "Patch": "وصله",
  "{n} files": "{n} فایل",
  "Changed": "تغییرکرده",
  "Moved": "جابه‌جاشده",
};
