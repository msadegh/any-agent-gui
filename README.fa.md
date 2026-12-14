<div dir="rtl">

<h1 align="center">any-agent-gui</h1>

<p align="center">
  <strong>یک رابط گرافیکی حرفه‌ای و دسکتاپ‌مانند برای ایجنت‌های برنامه‌نویسی: Claude Code، Codex، Antigravity، ZCode و بیشتر.</strong><br>
  روی سیستم خودتان اجرا می‌شود، داخل مرورگر یا در یک پنجرهٔ مستقل، با پشتیبانی کامل از راست‌به‌چپ.
</p>

<p align="center"><a href="README.md">English</a></p>

<p align="center">
  <img src="docs/images/chat-rtl-light.png" alt="رابط فارسی راست‌به‌چپ با تم روشن" width="520">
</p>

> any-agent-gui بر پایهٔ [claude-code-gui](https://github.com/msmahdinejad/claude-code-gui)، یعنی برنامهٔ Wheelhouse از
> [msmahdinejad](https://github.com/msmahdinejad)، ساخته شده است. Claude Code همهٔ امکانات Wheelhouse را دارد؛ Codex،
> Antigravity، ZCode و ایجنت‌های دیگرِ [ACP](https://agentclientprotocol.com) هم در همین رابط اجرا می‌شوند، با هر چه CLI
> خودشان پشتیبانی می‌کند. ایجنت‌های دیگر تازه اضافه شده‌اند؛ [ایجنت‌ها](#ایجنت‌ها) را ببینید.

Any Agent GUI یک رابط گرافیکی روی **خود فایل‌های اجرایی ایجنت‌ها** است و چیزی را از نو پیاده‌سازی نمی‌کند: Claude Code با
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) و ایجنت‌های دیگر با پروتکل خودشان اجرا می‌شوند؛ پس
سشن‌ها، تنظیمات، skillها، سرورهای MCP و دسترسی‌ها مثل ترمینال هر کدام رفتار می‌کنند و پیکربندی فعلی شما همان‌طور که هست کار
می‌کند. Any Agent GUI هیچ‌وقت خودش با API مدل صحبت نمی‌کند و هیچ درخواستی را دست‌کاری نمی‌کند.

> Any Agent GUI یک پروژهٔ مستقل و متن‌باز است و ارتباطی با Anthropic ندارد؛ «Claude» و «Claude Code» نشان تجاری Anthropic هستند.

## ایجنت‌ها

هر سشن مال یک ایجنت است. «سشن جدید» با ایجنت پیش‌فرض شروع می‌کند؛ اگر بیش از یک ایجنت داشته باشید، فلش کنارش بقیه را
شروع می‌کند، و دکمهٔ ایجنت در صفحهٔ سشن جدید هم تا پیش از اولین پیام ایجنت را عوض می‌کند. هر سشن نشان ایجنتش را دارد و
ردیفی زیر جعبهٔ جستجو فهرست را بر اساس ایجنت فیلتر می‌کند. سشن‌های ایجنت‌های مختلف می‌توانند کنار هم کار کنند، در
تب‌های جدا یا در نمای دوگانه.

| ایجنت | راه اتصال |
|---|---|
| Claude Code | [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)، با [پروفایل اتصال](docs/CONFIGURATION.md) شما |
| Codex | `codex app-server`؛ پروفایل Codex به‌صورت تنظیم‌های `-c` داده می‌شود |
| Antigravity | `agy acp`، یعنی [Agent Client Protocol](https://agentclientprotocol.com) |
| ایجنت‌های دیگرِ ACP | همان درایور، برای هر CLI که سرور ACP دارد |
| ZCode | `zcode app-server`، یعنی ZCode Protocol |

هر ایجنت یک درایور دارد که رویدادهایش را به گفتگویی که می‌بینید تبدیل می‌کند و به رابط می‌گوید آن ایجنت چه چیزهایی را
پشتیبانی می‌کند: مدل‌ها، سطح‌های استدلال و حالت‌های دسترسی خودش در انتخاب‌گرها، درخواست‌های تأییدش به‌شکل کارت تأیید و
ابزارهایش به‌شکل همان کارت‌های آشنای ابزار. چیزی که ایجنتی ندارد در سشن‌های آن خاموش است؛ صفحه‌های مربوط به فایل‌های خود
Claude Code (`settings.json`، حافظهٔ `CLAUDE.md`، hookها، افزونه‌ها، به‌روزرسانی، لیمیت مصرف) مال Claude Code می‌مانند.
صفحهٔ **تنظیمات ← ایجنت‌ها** همهٔ ایجنت‌ها، قابلیت‌هایشان، دکمهٔ تست و پیش‌فرض سشن‌های جدید را نشان می‌دهد.

ایجنت‌ها از `PATH` شما پیدا می‌شوند (`codex`، `agy`، `zcode`) یا در فایل پیکربندی تعریف می‌شوند، مثلاً با یک اسکریپت wrapper
یا یک پروفایل Codex: بخش [Agents](docs/CONFIGURATION.md#agents) در راهنمای پیکربندی را ببینید. طرز کارش در
[docs/DRIVERS.md](docs/DRIVERS.md) است.

هنوز باز: صفحه‌های تنظیمات Claude Code برای ایجنت‌های دیگر معادل ندارند، و بازگرداندن فایل‌ها و کارهای زمان‌بندی‌شده فقط
برای Claude است.

## چرا

- **یک محیط کار واقعی، نه فقط ترمینال:** گفتگو، diff، تأیید دسترسی‌ها، کارها، git و فایل‌ها کنار هم.
- **اتصال دلخواه شما:** با یک فایل پیکربندی کوچک و «پروفایل»‌های قابل‌تعویض، به هر نصب Claude Code، wrapper،
  گیت‌وی، کلید API، Bedrock یا Vertex وصل می‌شود ([راهنما](docs/CONFIGURATION.md)).
- **راست‌به‌چپ درست:** متن فارسی و عربی که با انگلیسی و کد قاطی است همه‌جا درست نمایش داده می‌شود: جهت هر بلوک جدا،
  چیدمان منطقی، ارقام فارسی. کاربران چپ‌به‌راست همین تجربه را آینه‌ای می‌گیرند. رابط فارسی و انگلیسی دارد و افزودن زبان
  تازه ساده است.
- **محلی و خصوصی:** سرور فقط روی `127.0.0.1` گوش می‌دهد، مبدأ هر درخواست را بررسی می‌کند و حساب کاربری لازم ندارد.

## امکانات

- پاسخ زنده با Markdown، جدول، کد رنگی، «فکر کردن» جمع‌شونده و کارت ابزارها (Bash، diff ویرایش، خواندن، جستجو، وب،
  زیرعامل‌ها، MCP).
- تأیید دسترسی (یک‌بار / همیشه / رد با دلیل)، فرم سؤال، بازبینی برنامه، تصویر، `@فایل`، دستورهای `/`، صف پیام، توقف،
  انشعاب و بازگرداندن فایل‌ها.
- انتخاب مدل، effort و تفکر از فهرست واقعی مدل‌های حساب شما؛ حالت‌های دسترسی: بپرس، پذیرش ویرایش‌ها، برنامه‌ریزی،
  خودکار، نپرس و (با فعال‌سازی صریح) دور زدن.
- سشن‌ها بر اساس پروژه، با جستجو، سنجاق، بایگانی، تغییر نام و ادامه. سشنِ «پوشهٔ جدید» خودکار پوشهٔ جدا می‌گیرد.
- پنل‌ها: تغییرات (git، با push / pull / stash، کارت pull request و فهرست worktreeها)، فایل‌ها، Context، مصرف، کارها،
  فعالیت و نقطه‌های بازگشت.
- **ترمینال واقعی** (رنگ، برنامه‌های تعاملی، چند تب، انتخاب شل؛ با بستهٔ اختیاری `node-pty`) و **پیش‌نمایش** برنامهٔ
  محلی کنار گفتگو (با `.claude/launch.json`).
- **نمای دوگانه:** گفتگوی دوم کنار گفتگوی اصلی، با جعبهٔ پیام و کارت‌های تأیید مستقل.
- **به‌روزرسانی Claude Code:** وقتی نسخهٔ تازه بیاید یک چیپ نشان می‌دهد؛ «Update and relaunch» آن را کنار نسخهٔ قدیمی نصب،
  بررسی و جایگزین می‌کند (در صورت خطا برمی‌گردد). به‌روزرسانی خودکار اختیاری است.
- تنظیمات بدون ویرایش دستی: هر ۱۶۸ کلید مرجع رسمی با جستجو و اعتبارسنجی (کاربر / پروژه / محلی)، دسترسی‌ها، متغیرهای
  محیطی، hookها، سبک خروجی، MCP، افزونه‌ها، skillها، دستورها، ایجنت‌ها و `settings.json`.
- **حافظه:** `CLAUDE.md`، قانون‌های وابسته به مسیر و حافظهٔ خودکار Claude؛ ویرایشگر **میانبرها** و **تم‌ها**؛ **عیب‌یابی**.
- **تسک‌های زمان‌بندی‌شده** (پیش‌فرض خاموش، فقط حالت‌های امن)، **تاریخچهٔ پیام‌ها** (`Ctrl+R`)، حالت شل محلی با `!`،
  ادامهٔ خودکار بعد از رسیدن به لیمیت، `/limit-reset` و (اختیاری) ادامهٔ سشن‌هایی که با ری‌استارت قطع شده‌اند.

راهنمای کامل همهٔ امکانات با تصویر و روش روشن کردن هر کدام در [docs/GUIDE.md](docs/GUIDE.md) (انگلیسی) است. فهرست کامل
(از جمله آنچه ساخته نشده) در [docs/FEATURES.md](docs/FEATURES.md) است.

<p align="center">
  <img src="docs/screenshots/01-settings-all-keys.jpg" alt="همهٔ تنظیمات Claude Code با جستجو" width="290">
  <img src="docs/screenshots/12-terminal.jpg" alt="ترمینال واقعی" width="290">
  <img src="docs/screenshots/16-split-view.jpg" alt="نمای دوگانه" width="290">
</p>
<p align="center"><sub>تصاویر از یک پروژهٔ نمایشی ساختگی‌اند، نه پروژهٔ واقعی.</sub></p>

## شروع سریع

پیش‌نیاز: **Node.js 20+** و دست‌کم یک CLI ایجنت که نصب و وارد شده باشد: Claude Code (مستقیم یا از طریق پروفایل؛ اگر
`claude` پیدا نشود، فایل اجرایی همراه SDK استفاده می‌شود)، Codex، Antigravity (`agy`)، ZCode یا یک ایجنت ACP دیگر.

```bash
git clone https://github.com/msadegh/any-agent-gui.git
cd any-agent-gui
npm install
npm start -- --open        # یا: npm start -- --app  (پنجرهٔ مستقل با Chrome/Edge)
```

سپس <http://127.0.0.1:4273> را باز کنید. پرچم‌ها: `--port`، `--config`، `--cwd`، `--data-dir`، `--tray` (`any-agent-gui --help` را ببینید).

پورت (`4273`)، پوشهٔ داده (`~/.any-agent-gui`) و دستور `any-agent-gui` مستقل دارد و بدون هیچ پرچم اضافه‌ای کنار Wheelhouse اجرا می‌شود.

در ویندوز با `--tray` یک آیکن در ناحیهٔ اعلان‌ها (کنار ساعت) می‌ماند: با کلیک پنجرهٔ برنامه باز می‌شود، با راست‌کلیک منوی باز کردن / باز کردن در مرورگر / اجرا همراه ویندوز / خروج کامل را می‌بینید، و شورتکات‌های سراسری `Ctrl+Alt+W` (پنجرهٔ برنامه) و `Ctrl+Alt+Shift+W` (مرورگر) کار می‌کنند. خروج کامل هم از منوی آیکن و هم از پالت دستورها («Quit Any Agent GUI») ممکن است.

### اتصال به Claude Code خودتان

بدون پیکربندی، `claude` از `PATH` اجرا می‌شود و از ورود فعلی شما استفاده می‌کند. برای هر حالت دیگر فایل
`any-agent-gui.config.json` (یا `~/.any-agent-gui/config.json`) بسازید:

```jsonc
{
  "defaultProfile": "gateway",
  "defaults": { "model": "sonnet", "permissionMode": "auto", "effort": "high" },
  "profiles": {
    "gateway": {
      "label": "گیت‌وی شرکت",
      "command": "claude",
      "configDir": "~/.claude-gateway",
      "env": {
        "ANTHROPIC_BASE_URL": "https://llm-gateway.example.com",
        "ANTHROPIC_CUSTOM_HEADERS": "X-Api-Key: ${GATEWAY_KEY}"
      }
    }
  }
}
```

پروفایل‌ها را در **تنظیمات ← اتصال** عوض و تست کنید. نمونه‌های آماده در [`examples/`](examples) و مرجع کامل در
[docs/CONFIGURATION.md](docs/CONFIGURATION.md) هستند.

### افزودن ایجنت‌های دیگر

Codex، Antigravity و ZCode همان‌طور که هستند از `PATH` پیدا می‌شوند. برای اجرای یکی از آن‌ها با یک اسکریپت wrapper، دادن
پروفایل Codex یا افزودن یک ایجنت ACP دیگر، ایجنت‌ها را در همان فایل فهرست کنید (این کار جستجوی `PATH` را خاموش می‌کند):

```jsonc
{
  "defaultAgent": "claude",
  "agents": {
    "codex":       { "driver": "codex", "label": "Codex", "command": "codex", "args": ["app-server"],
                     "options": { "profile": "work" } },              // ~/.codex/work.config.toml
    "antigravity": { "driver": "acp", "label": "Antigravity", "command": "agy", "args": ["acp", "--disable-telemetry"] },
    "zcode":       { "driver": "zcode", "label": "ZCode", "command": "zcode", "args": ["app-server", "--stdio"] }
    // یک ایجنت ACP دیگر: "driver": "acp" با دستوری که سرور ACP آن را اجرا می‌کند
  }
}
```

**تنظیمات ← ایجنت‌ها** نشان می‌دهد هر کدام آماده است یا نه و چه چیزهایی را پشتیبانی می‌کند. همهٔ گزینه‌ها در بخش
[Agents](docs/CONFIGURATION.md#agents) هستند.

## توسعه و مشارکت

```bash
npm install
npm run check      # eslint + تست‌ها + پوشش ترجمه
```

فرانت‌اند ماژول‌های ES ساده و بدون مرحلهٔ build است. هر قابلیت یک ماژول مستقل در `web/js/features/` است. راهنما:
[CONTRIBUTING.md](CONTRIBUTING.md) و [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). امنیت: [SECURITY.md](SECURITY.md).

## مجوز و قدردانی

[MIT](LICENSE). any-agent-gui بر پایهٔ [claude-code-gui](https://github.com/msmahdinejad/claude-code-gui) از
[msmahdinejad](https://github.com/msmahdinejad) ساخته شده که آن هم MIT است؛ تاریخچهٔ کامل آن در همین مخزن نگه داشته شده
است.

</div>
