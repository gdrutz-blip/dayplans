# Day Plans

A free, phone-first day planner for a Grade 8 teacher. Tick off what you taught at the end of the day, and it lines up the next lessons for every class on its own.

The bottom bar has three tabs: **Plans** (opens on **This week**, with **Today** and **Unit plans** across the top), **Assessment** (the locked teacher hub) and **Settings**.

**On your phone:** add it to your home screen (iPhone Safari: Share → Add to Home Screen; Android Chrome: ⋮ → Install app). It opens like an app, and this week, today and your unit plans still show with weak or no Wi-Fi (the app's files are kept on the phone by `sw.js`; your plans were already saved in the browser). Changes sync when you're back online. Updates load when you open the app with Wi-Fi (it reloads itself once the new version is saved in full). The app follows your device's light or dark setting. Settings → On your phone shows the **App version** and has **Check for update**. Settings → On your phone has the same steps.

- **Today**: each block from your timetable with its next lesson, links and a Done / Not done button. Not done lessons come back next class. Every class moves on its own.
- **Forgot to tick a day?** A yellow line on This week and Today names the day. Tap **Tick them**: each period shows the lesson it most likely was, with Done and Not done. It looks back 5 school days, and stops at the last day you ticked for that class.
- **During the day**, Today puts the period that's on first (with the minutes left), then what's next with big link buttons, then the rest. Periods that have passed move to the bottom in grey. **✓ Mark all Done** at the bottom ticks every lesson you haven't marked; Undo takes it back.
- **Prep, Other and Break blocks**: every block that isn't a class is Prep, Other (assemblies, activities) or a Break. Tap **+ Note** on one in Today for notes on that day only or for every week (Prep starts with every week, Other with that day only). To make a class an assembly for one day, tap its **⋯**, pick **Other**, and give it a name and notes.
- **Week**: five school days at once (one column each on a laptop, stacked on a phone), with arrows for earlier and later weeks. **By subject** shows the same days class by class.
- **Grid**: in Week, the whole week on one screen, a column a day. Tap a period to open it.
- **Behind?** A class that won't reach a date anchor in time shows in red at the top of Week and with ⚠ on its periods.
- **Move a lesson**: in Week, hold **⠿** and drag a lesson to another day, or tap the lesson and pick a day. Its period becomes free and the lesson goes to that class's next period; every later lesson in the class follows. Drop it on a day without that class and you add a class there for that day.
- **Tap a period**: on Today, tap anywhere on a class, Prep, Other or Duty card to open its menu (same as ⋯). Links, Add a reminder, Done and Not done still do their own thing. On a computer the first box is ready to type in; on a phone or tablet the keyboard waits until you tap a box.
- **Bump or cancel a lesson**: tap a class period (⋯ on Today, or the lesson in Week) and open **More options**. **⏭ Bump to next class** moves that lesson to the class's next period, and every later lesson in that class moves one class along. **✕ Cancel this lesson** drops the lesson for good and the next lesson is taught in that period instead. A period with a typed plan (like "Unicorn Problem") gets **Bump** and **✕ Cancel this plan** too: bump moves the typed plan to the next class (a typed plan there moves on one class too); cancel removes it so the next lesson is taught there. Cancelled lessons show as "✕ cancelled" in Unit plans (under Show done lessons); tap one and **Bring back** to put it back in its place. Neither changes your Google Sheet.
- **Add for one day**: **+ Add** on a day in Week (or at the bottom of Today) adds a class or event that isn't on the usual timetable, with its times. It takes the place of the blocks it overlaps (you can untick them), and shows which lessons move before you save. Tap it later to remove it and put the usual timetable back.
- **Type a plan for a period**: tap a class period (⋯ on Today, or the lesson in Week). The first box is what the period is that day, like "Review cards"; press Enter. It shows on Today, Week, the Day sheet and the supply plan. Typed over a planned lesson, that lesson moves to the class's next period. Clear the box to go back.
- **More notes and links**: in the same sheet, **+ Add notes or links** holds longer notes and links (tappable). They don't show on Today or Week, only when you tap in, and they go in the supply plan. On a lesson they stay with the lesson if it moves; on a typed or free period they are for that day.
- **Swap two periods for a day**: tap a class period and pick another class under **Swap times**, or drag its ⠿ onto the other class's row on the same day. Picking a class that already meets that day in **Change this block** swaps the two as well, so neither class is lost. Each class keeps its lesson, notes and reminders.
- **Join two periods for a test**: tap a class period and, under **Make it one long period**, tap **Join with** the period right before or after it. That class gets one block from the first start to the last end, that day only. The other period's class carries on at its next period. Tap the joined block and **Split back into the usual periods** to undo it. Breaks (recess, lunch) can't be joined.
- **Prep and Other look like classes**: a Prep or Other period shows a small Prep or Other heading, with what you typed for that day in bold under it (a meeting, Class Celebration). Tap the period and type it in the first box; Enter saves. To make a class Other for one day, tap it, pick Other under Change this block, and type what it is.
- **Note for the day, before and after school**: tap 📌 next to a day in Week (or the 📌 button at the bottom of Today). Type a note for the whole day (it shows at the top of that day), and anything before or after school, like a staff meeting. Tick "Every Fri" (or whatever day it is) to repeat it every week, or "Every Day 1" (with a day cycle) to repeat it every Day 1; clear it on one day to skip it that day. Only you see these: they don't go in supply plans.
- **Duties**: tap Recess or Lunch (or any non-class block, on any day shown in Week, past days included) and type it in "Duty every Day 1" (the box the cursor starts in), or fill in the Duty box beside that block in Settings > Timetable, like Yard duty. It shows as a red Duty row on every Day 1 and goes in supply plans, so the supply teacher covers it. Do the same on each day you have one. For a duty before or after school, use 📌 with "Every Day 1". Swapped or cancelled one day? Tap the Duty row that day and tick "No duty on …" (add a note like who's covering); it shows struck through and leaves supply plans. Taking someone else's duty one day? Tap that block and fill in "Duty on … only".
- **Opens on Week**: Monday to Friday on a laptop (next week on a weekend), the next 5 school days starting today on a phone. Saturday and Sunday never show; Today's ‹ › arrows skip them.
- **Mon–Fri view**: in Week, tap **Mon–Fri** to see Monday to Friday of one week (no-school days show as off), or **Next 5 days** for the next five school days. The arrows move a week at a time.
- **Undo**: after any change, tap **Undo** on the message at the bottom, or press Ctrl+Z (Cmd+Z on a Mac) when you're not typing in a box. Press it again to go back further. Undo history lasts until you reload the page.
- **Reminders**: on Today tap **📝 Add a reminder** under a lesson (or tap the lesson in Week) to note things for that class that day, like "hand out class photos". Tick them off with ☐ or delete with ✕. They show on the Week view and the Day sheet, and never go into supply plans or supply links.
- **Plans**: each class's lesson list with projected dates, date anchors ("Dec 16 unit test") that show whether you're on track and when teaching must stop for review, insert extra lessons, reorder, swap, copy to the other section.
- **Start on a date**: hold a unit or lesson until a date ("Water Systems starts Jan 4"). Tap the unit name (or a lesson) in Plans, pick the date, and that lesson and everything after it in the class waits, on that class's own periods, skipping PA days and holidays. Earlier lessons stay put, and the same unit in the other section can get the same date.
- **Supply plan**: tap **🧑‍🏫 Supply plan** in Today (or Settings → Supply teacher plans) for a day, or 2, 3 or 5 school days from it. Add notes for that day (duties, where to be, who to ask). It builds a read-only page with every block, the time, each lesson's materials, steps, exit ticket and files, and your Prep, Other and Break notes. Share it as a link, copy it as text for an email, or print it. It warns you about any class that has no steps yet. No student names or personal info anywhere.
- **One page for the supply teacher**: in Supply plan, tap **🖨 One page a day to print**. With sync on it has a QR code to the full plan, which follows your changes until that day starts and stops working after about a week. Long steps are shortened to fit the page.
- **Day sheet**: tap **📄 Day sheet** in Today for one page with the whole day: what to get ready, each block with its lesson, exit ticket and files, anything due this week, and what's next tomorrow. It follows the plan, so it changes when lessons move. Print it if you like paper.
- **Print the week**: in Week tap **🖨 Print week**, then **🖨 Print**. Monday to Friday prints on one sideways page: each class with its lesson or typed plan, Prep and Other, duties, day notes, before and after school, and unit dates (📍). Use ‹ › to pick another week. Private 📝 reminders stay off it.
- **Teacher guides**: Plans → **Import a unit** → **Teacher guides** reads your guides as they are, no converting. Choose the Word files (one per lesson, or one unit guide with a lesson table) or paste a guide from Google Docs. Each lesson keeps its goal, success criteria, timed flow, steps, materials, exit ticket and links. Import into a unit you already have (same name, filled in for you) to add the full steps without losing ticks.
- **Day 1–5 cycle**: the timetable follows the board's rotating days and skips PA days and holidays.

Everything is plain files (no build step). It never connects to a board Google account.

## 1. Put it online (GitHub Pages, free)

1. On GitHub, tap **+ → New repository**. Name it `dayplans`, choose **Public**, and tap **Create repository**. (Free GitHub Pages needs a public repository. Only the app's code goes here, never your plans.)
2. On the new repository's page, tap **uploading an existing file**, drag in every file from the app folder (unzipped), and tap **Commit changes**.
3. Go to **Settings → Pages**. Under *Build and deployment*, pick **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**. After a minute the app is at `https://<your-github-username>.github.io/dayplans/`.
4. On your phone, open that address and choose **Add to Home Screen**.

## 2. Load your starting setup

In the app: **Settings → Backup → Restore backup**, and choose `day-plans-starter.json`. That loads your Day 1–5 timetable, PA days and breaks, and the math units, starting at Simple interest Day 2.

### Import a timetable

**Settings → Timetable → Import timetable**. Either tap **Use my 2026–27 timetable**, or copy your timetable table out of Word or Google Docs and paste it in (a .txt or .csv file works too).

- Columns are Day 1, Day 2… (or Mon–Fri). The first column is the period and its time, like `Period 1 9:00 - 9:40am`.
- A cell names the subject and the class (`Science 8A`), or a teacher's name (`Science Drutz`): pick which class each name means.
- Cells that aren't a class become Prep (cells that say Prep) or Other (anything else, like Lit Support). Rows called Recess or Lunch become breaks.
- A blank cell joins the period above it, like a merged cell, so a 60-minute math block stays one lesson.
- Leave **Add the YRDSB 2026–27 elementary calendar** ticked to add the PA days, holidays and breaks, then check that the day number shown for today (or the next school day) is right. The cycle counts on from there and skips every no-school day.

Importing again replaces the blocks, keeps your lessons and ticks, and doesn't add the calendar twice.

## 3. Keep lesson plans live in a Google Sheet (personal account)

1. In your **personal** Google Drive, upload `Lesson Plans (starter Sheet).xlsx`, open it, and choose **File → Save as Google Sheets**.
2. Tap **Share → General access → Anyone with the link → Viewer**, and copy the link.
3. In the app: **Settings → Live lesson plans from Google Sheets**, paste the link, and set the tabs to `Math, Language, Science, Phys Ed, Drama`.

From then on the app reads the Sheet each time it opens (or tap **↻ Sheet**; the line beside it says when it last updated). If the Sheet can't be read, a red line says why and your last plans stay. Add, change or reorder rows in the Sheet and the app follows. Your ticks, and extra lessons you insert in the app, are kept.

Sheet columns: **Class** (`Math 8A`, or `Science` for both 8A and 8B), **Unit**, **Lesson**, **Note**, **Instructions**, **Links** (one per line, like `Slides: https://…`). If a lesson's title or unit changes, the app treats it as a new lesson, so retick it if needed.

Anyone with the Sheet link can read it, so keep it to lesson plans only, no student info.

## 4. Sync phone and laptop (optional, free)

Without this step, each device keeps its own ticks, and the app reminds you once a month to download a backup. To sync them:

1. Go to <https://console.firebase.google.com> with your **personal** Gmail, **Create a project** (any name, Analytics off).
2. **Build → Authentication → Get started → Email/Password → Enable**.
3. **Authentication → Settings → Authorized domains → Add domain**: `<your-github-username>.github.io`.
4. **Build → Firestore Database → Create database** (Standard edition, production mode, a Canadian region such as `northamerica-northeast2` (Toronto)).
5. In Firestore, open the **Rules** tab, replace everything with the contents of `firestore.rules` from this repository, and **Publish**.
6. **Project settings (⚙) → Your apps → Web (</>)**, register an app, and copy the `firebaseConfig` values into `config.js` in this repository (edit it on GitHub with the pencil icon).
7. In the app, **Settings → Sync → Create account** on one device, then **Sign in** on the other.

Each device sends only what you changed on it, so an older copy on one device doesn't replace newer work from the other. If you changed the very same thing on both, the later one is kept.

The free Spark plan is far more than one teacher needs.

## 5. Teacher hub (marks, class lists, quick notes, parents, conferences, end of year)

The **📊 Assessment** tab (the teacher hub) is a private space for marks. It needs sync (step 4) and works with the same sign-in. Nothing extra to set up in Firebase: the rules from step 4 already cover it.

1. Open **Assessment**, pick a passphrase (10 characters or more) and type it twice.
2. Write down or print the **recovery code**. It is the only way back in if you forget the passphrase.
3. Add your class lists (one name box per student; first name and last initial is plenty).
4. **Marks → + Add new mark**: pick the subject and class, then how it's marked (score, level, rubric criteria, checklist, comment; mix them). Codes Absent, Excused and Awaiting stay out of the class average. Save a setup as a template to reuse it.
5. For learning skills, pick the built-in **Learning skills (E, G, S, N)** template. It lists the six skills and marks each one E, G, S or N. Any mark can use that scale by choosing it under **Scale for levels and rubrics**.
6. **Students** opens a page for each student: profile boxes (strengths, interests, how they learn best, goals), every mark and observation by subject and unit, and **📋 Copy all** (all subjects or one) to paste into your board's Gemini or Claude. **🖨 Print view** prints the same.
7. **Quick notes** can carry an optional colour tag: Observation (blue), Conversation (green) or Product (orange). Tap a note's tag to change it.
8. **⬇ Spreadsheet** on Marks (or **Export marks** in ⚙ Hub) downloads a CSV that opens in Sheets or Excel.
9. **Parents** logs each call, email, meeting or note home: who it was with, who reached out, what it was about and what was said. Add a **Follow up on** date and it shows under **Follow-ups** until you tap **✓ Done**. Follow-ups that are due show as a count on the Parents tab and on Today (a count only, no names, and only while the hub is unlocked). **⬇ contacts (.csv)** downloads a class's log.
10. **Conferences**: start a round (like "Fall conferences 2026"), then each student gets a page: day and time, Booked / Came / Didn't come / Moved, who came, an "invite for extra time" tick, and notes (what they showed, strengths you named, next steps, what the family said, other notes) with an optional follow-up. The list sorts by time, ‹ › step through students, and you can print the class schedule or download the notes as a CSV.
11. Each student's page has **Parents and conferences**: a box for who to contact and how, their contact log and conference notes. **📋 Copy all** leaves these out unless you tick **Include parent contacts and conference notes** (the who-to-contact box is never copied).
12. **👀 Who haven't I seen lately?** on Students lists the class's students with no observation in the last week or two (any subject or one), counting quick notes and your Observation Tracker when Google is connected. It shows only when you tap it, and **+ Note** opens Quick notes with that student picked.
13. **End of year** (⚙ Hub): pick a class, **⬇ Everything** downloads one spreadsheet with every mark, note, observation, parent contact, conference note and profile, by student and date. After that download, **Clear out** opens: type the class name to remove those students and everything about them from the hub. Your Google Sheets aren't touched, and older locked backups still hold them until they age out.

How it's kept safe:

- Everything in the hub is locked (AES-256) on your device with a key made from your passphrase before it syncs. Firebase only ever stores scrambled text.
- Each device asks for the passphrase once, then stays unlocked until you press **🔒 Lock** or sign out.
- Hub data never goes into supply plans, day sheets or the planner's own data.
- **⚙ Hub** has a locked backup download, passphrase change and a new recovery code. Drive backups (step 6) are the same locked file.

## 6. Connect your Google sheets (optional, once)

With this, the hub shows your **Observation Tracker** and **Assessment** sheets beside hub marks, writes each new hub mark into the Assessment sheet as new columns at the end of the subject's tab, and saves a locked backup to your Drive once a day. Sheet data is read fresh each visit and kept in memory only: it is never synced or stored by the hub.

Google needs a "client ID" for the site. You make it once, free, in your **personal** Google account:

1. Go to **console.cloud.google.com**, signed in to your personal account. Top bar → project picker → **New project**, name it `Day Plans Hub` → **Create**, then select it.
2. **APIs & Services → Library**: search **Google Sheets API** → **Enable**. Back to Library: **Google Drive API** → **Enable**.
3. **APIs & Services → OAuth consent screen** (may be called **Google Auth Platform**) → **Get started**. App name `Day Plans Hub`, your email for support and contact, Audience **External** → **Create**.
4. Under **Audience** (or **Test users**), **Add users** → your own Gmail address → **Save**. Leave it in **Testing**.
5. Under **Data access** (or **Scopes**) → **Add or remove scopes** → tick `.../auth/spreadsheets` and `.../auth/drive.file` → **Update** → **Save**.
6. **Clients** (or **Credentials → Create credentials → OAuth client ID**) → type **Web application**, name `Day Plans`. Under **Authorized JavaScript origins** add `https://gdrutz-blip.github.io` (no slash at the end). No redirect URIs needed. **Create**, then copy the **Client ID** (it ends in `.apps.googleusercontent.com`).
7. In the planner: **📊 Assessment → ⚙ Hub → Google**. Paste the client ID, paste the full links to your Observation Tracker and Assessment sheets, choose the two ticks, **Save**, then **Connect Google**.
8. Google will say **"Google hasn't verified this app"**. That's expected for your own test app: **Continue**, then allow access to Sheets and to files this app makes in Drive.
9. Check the **subject → tab** list (for example Phys Ed → Gym) and fix any pairing that's wrong. Names that don't match a hub student show under **names in your sheets to match** (on Students): pick who it is, or **Not one of mine**.

Sign-in to Google lasts about an hour; tap **Connect Google** again when it asks. Marks made while disconnected wait and are written the next time you connect. Google only lets the hub touch the sheets you open with it and the backup files it makes itself (Drive access is limited to files this app creates).

## Privacy

- No student names or personal information go in the planner, the Sheet or supply links. Student names and marks live only in the Teacher hub, locked before they leave your device.
- The app stores only lesson text and links. Links still need whatever sign-in the file needs.
- Supply links made without sync carry the plan inside the link itself. With sync on, you can keep one live link that updates itself. It holds the next 10 school days and shows them from the day it's opened, so it stays on the right day even if you don't open the app.

## Checks before a change goes live

- `node --test tests/engine.test.mjs` runs the planning checks (lesson order, Sheet refresh, swap, join and split, bump, start dates, day cycle). No browser or install needed, just Node.
- `node tools/version.mjs` checks that `index.html`, `sw.js` and every import use the same `?v=` number (phones keep each version's files, so a mismatch can mix old and new code). `node tools/version.mjs --bump` moves them all to the next number together.
