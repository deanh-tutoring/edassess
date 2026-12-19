# Changelog

All notable changes to EdAssess are listed here, newest first. Add new entries under Unreleased.

## Unreleased

## 4.3.0 (2026-12-19)

- Live Monitor: new Responses tab for regular tests. By question shows how many students chose each option and who, with correct answers marked, plus each short answer and essay as students write it. By student expands each student's answers. It updates every few seconds.
- Live Monitor for group tests opens on an All groups view that lists every question with each group's member picks (marked right or wrong) and the group's written answers, live.

## 4.2.2 (2026-12-19)

- Group voice shows the reason when the relay server cannot be used, such as a wrong Metered domain or key. The Metered domain can be entered with or without https:// and .metered.live. A failed relay lookup is retried after one minute instead of ten.

## 4.2.1 (2026-12-19)

- Group tests use the same layout as regular tests. Passage questions show the passage in the resizable split panel next to the question, with a document tab bar when there is more than one.
- The group test header timer now shows one continuous countdown for the whole test, with the current part and its time shown beside it.

## 4.2.0 (2026-12-16)

- Gradebook report styled like Skyward: grade header with the overall percent, Calculations, Grading Scale and Print buttons, colored category rows, due dates, points earned and attempts. Teachers see it by clicking a student, and students see it in their Grades tab.
- Curved scores from EdAssess tests are written directly into the gradebook and refresh when a curve changes. A score entered by hand is never overwritten, and each assignment can opt out of using the curve.
- Teacher comments on any grade, added from the grid or from a student's report. Students see them under the grade.
- Bubble sheets use the full printable page. Two per page now fill the entire page instead of shrinking, and sheets automatically tighten spacing so 100 multiple choice questions fit on one sheet.

## 4.1.0 (2026-12-15)

- Two-column printed tests. The Print Center has a Columns choice: One, Two, or Two for short questions. In the short-question mode, runs of short questions sit in two columns and long ones, images and essays go full width, so the layout changes from page to page. Each question also has a Print setting in its editor to force half or full width. Passages always span the page.

## 4.0.0 (2026-12-14)

- Skyward-style gradebook in the Grades tab of every class: one grid with a row per student and columns grouped by category, category averages, an overall grade with a letter, and a class average row. Scores are typed into the cells; M marks missing work as zero and X excuses it.
- Categories carry weights, an optional drop-lowest count, and the grade can be weighted by category or by total points. Each assignment has its own point value, weight multiplier, date, extra credit and draft settings. You set the letter scale.
- Assignments do not need to exist in EdAssess. Add your own, or add EdAssess tests to link them: linked scores fill in automatically and can be overwritten by hand.
- Click a student for a full breakdown, and export the whole book to CSV.
- Students see their own weighted grade and category breakdown on the class Grades tab, unless you turn sharing off.
- Fixed the release script emptying package.json and version.json in 3.8.1 to 3.9.0.

## 3.9.0 (2026-12-13)

- Half-page bubble sheets use a wide layout made for the shape: header and ID blocks on the left, answer bubbles on the right, readable upright. Two stack on a portrait page with a cut line between them. The scanner recognizes the wide layout on its own. Written pages stay full size.
- Student photo turn-in takes every page of the sheet, not just the bubble page: short answers, numbers and essays too. A checklist shows which pages are missing, and the student confirms before submitting.

## 3.8.4 (2026-12-13)

- Two-per-page answer sheets now sit side by side on a landscape page, upright, with a dashed cut line down the middle. This replaces the stacked layout.

## 3.8.3 (2026-12-13)

- Two-per-page answer sheets use the full width of each half page, turned sideways, so the bubbles are about 40 percent larger. The scanner reads them the same way.
- Removed stray blank pages: none are added before answer sheets or answer keys, and page breaks only fall between pages, never after the last one.
- Fixed a style clash from 3.8.0 that hid the ruled answer lines on printed tests.

## 3.8.2 (2026-12-13)

- Paper versions keep every non multiple choice question in the same position. Multiple choice questions shuffle among the multiple choice positions, and their options still shuffle. Locked questions still stay put.

## 3.8.1 (2026-12-13)

- Scannable rubric sheets print the level descriptions (and option labels) under each fillable bubble, so the sheet reads like the printed rubric.

## 3.8.0 (2026-12-13)

- Scannable rubric sheets in the Print Center. One page per student and question, one bubble per point value on each criterion, a page code that identifies the test, question and student. Scanning them in the scan center enters the rubric scores on the student's submission, with a dropdown to fix anything read unclearly.
- Stored pictures load more reliably: the image route no longer waits on login or migration, reads with strong consistency, and the page retries a failed picture up to five times.

## 3.7.1 (2026-12-12)

- Removed the note on read-only items and trimmed explanatory text across the app, keeping status, empty-state and error messages.

## 3.7.0 (2026-12-12)

### Added
- Move questions up or down, or drag them in the builder sidebar. In a test with sections, a question moves within its section, and dropping it next to another section moves it there.
- Lock position on any question (lock icon in the sidebar or the Lock position checkbox). Locked questions keep their slot when questions are shuffled for students and in shuffled print versions. Everything else shuffles around them.

### Changed
- Borrow a rubric now lists questions from the current test first, then other tests.

## 3.6.0 (2026-12-12)

### Added
- Read-only graded items. Students see the item and have nothing to answer. The teacher enters the score by hand. Add one from the question picker, or tick Read only on any essay. They are skipped on answer sheets and in peer review.

### Changed
- The Add a question panel is compact, scrolls on its own, collapses (and remembers it), and can be resized by dragging its bottom edge.
- Builder sidebar previews are shortened with an ellipsis, and the delete X no longer gets pushed out of view by long text.

## 3.5.7 (2026-12-11)

### Fixed
- Pictures stored on the site did not load inside print previews and new-tab prints because their address was relative. Printed documents now carry the site address.
- A stored picture that fails to load is retried once before it shows as a broken icon.

## 3.5.6 (2026-12-11)

### Changed
- Reverted the larger plain exam text. The default is 11 pt again, with Small, Normal, Large and Extra large choices.

## 3.5.5 (2026-12-11)

### Fixed
- Printed math rendered as nothing when the math stylesheet loaded after the page. The fallback check was guessing too early. It now switches to browser math only when the stylesheet reports a load failure.

## 3.5.4 (2026-12-11)

### Changed
- The plain exam layout defaults to 13.5 pt text and never goes below 12.5 pt. Text size choices are Small, Normal, Comfortable, Large and Extra large.

### Fixed
- Printed math always keeps its typeset form. The KaTeX stylesheet is always linked, formulas stored by the editor are re-rendered from their source, and if the math fonts fail to load the browser's own math rendering is used instead of plain text.

## 3.5.3 (2026-12-11)

### Fixed
- Math in printed tests, answer keys and reports no longer duplicates (the hidden MathML copy showed up when styles were slow) and no longer prints raw LaTeX or squashed text in answer choices. Stored formulas are re-rendered from their source, display math in choices stays inline, and printing waits for stylesheets and math fonts.

## 3.5.2 (2026-12-11)

### Changed
- Essay pages drop the student ID block. Pre-printed sheets store the student in the page code, and blank sheets get a small Name line. The writing area is the full page.

## 3.5.1 (2026-12-11)

### Changed
- Essay pages on the answer sheet drop the header (title, name, date, class, instructions, class ID). They keep a small question label, the student ID block and the page code, and the writing area fills the page.

## 3.5.0 (2026-12-11)

### Added
- Short answer questions on the bubble sheet as a write-in box. The scanner crops the box and sends the picture to grading.
- Number bubbles for short answer and numeric questions: write-in boxes over digit columns, a fixed decimal point and an optional negative column. Whole digits and decimals can be set per question and default from the correct answer.
- Essay pages on the sheet with a per-question style (lined, box, blank) and length (half page to four pages). Half page essays share a page. Each page carries a page code and a student ID block.
- The scanner lists every page each student should have and marks missing ones, in both live scan and photo upload.
- Essay print settings also apply to the printed booklet.

### Changed
- Version letters appear on every printed test (cover and footer), answer key and answer sheet, including single version tests.

### Fixed
- Two sheets per page overlapped. They now stack with a cut line.
- Printing sheets no longer inserts blank pages between them.

## 3.4.0 (2026-12-10)

### Changed
- The plain paper test now follows an exam booklet: a cover page (title, At a Glance, instructions), serif text, two columns when every question is multiple choice, (A) (B) (C) choices, page numbers at the bottom and an END OF TEST line. Shared passages span both columns under "Questions 6 through 8 refer to the following material." The cover page can be turned off.
- Passage documents print a title only when a question has more than one document, so a single stimulus no longer says "Document 1".
- Bubble sheets leave out the Version bubbles when there is one version and the Sheet bubbles when there is one sheet. The scanner skips those rows too.

### Added
- Two bubble sheets per page (landscape, cut along the dashed line). Choose it in the Print Center.
- Live scan in Scan bubble sheets: the camera checks corners, orientation, student ID, version and every answer continuously, shows what it read on top of the picture, and snips a frame by hand or automatically once everything checks out.

## 3.3.0 (2026-12-10)

### Changed
- Voice chat works like a call. A bar above the question shows everyone in the room with a speaking ring, mute state and connection status. It reconnects by itself, remembers setup messages that arrive early, and keeps its audio outside the page so a screen refresh cannot cut it off. There is a volume slider, an M key shortcut for mute, and a "Can't hear? Fix audio" button.
- Voice uses relay (TURN) servers from a new `grpIce` action. Set `EA_TURN_URLS` with `EA_TURN_USER` and `EA_TURN_CRED`, or `CF_TURN_KEY_ID` with `CF_TURN_API_TOKEN` (Cloudflare), or `METERED_DOMAIN` with `METERED_API_KEY`. With none set, a public relay is used as a fallback.
- The Test on paper and Answer key printouts use a plain layout by default (no boxes, rounded corners or colors). Untick "Plain layout" in the Print Center for the previous design.

## 3.2.0 (2026-12-09)

### Added
- Font choices (Standard, Modern, Professional, Plain) for each test and for each printout. The built-in fonts are copied into the print window so they print the same everywhere.
- Student ID chip in the student header and a large Student ID card on the student home page.

### Changed
- Choosing an answer updates only that choice. Other buttons on the test page patch the page in place instead of rebuilding it, and the student pages repaint only what changed when data refreshes in the background.
- The update notice is a small corner card, not a full-screen dialog, and it never appears in the builder or live monitor.

### Fixed
- Bubble sheets: prefilled class names stay on one line, and the answer-column letters sit below the ID blocks. Row positions moved down slightly, so reprint sheets made with older versions before scanning.
- A save that only differed by revision number no longer raises a "changed elsewhere" conflict.

## 3.1.3 (2026-12-07)

### Fixed
- Group and monitor timers now tick every second between server updates instead of only when new data arrives.

### Performance
- Three page-wide change watchers (nav buttons, stat count-up, logo lamps) ran on every DOM change, which made busy pages sluggish. They now batch work to a few times per second.

## 3.1.2 (2026-12-07)

### Fixed
- The green loading bar at the top of the page appeared every few seconds because background refreshes (live monitor, group rooms, notifications, autosave) triggered it. Those now run silently. The bar still shows for actions you start yourself.

## 3.1.1 (2026-12-07)

### Fixed
- The Live Monitor (stats, control bar and lists) and the group room used to rewrite their markup on every refresh, which made the page flicker and interrupt scrolling and hovering. They now compare against what is already shown and only change what is different.

## 3.1.0 (2026-12-07)

### Changed
- The group test page uses the standard test layout (header with timer, one question at a time, question navigator, Back and Next). Chat, members and voice open in a Group popup with an unread badge.
- The group room is now the Groups tab of the standard Live Monitor, next to Students, Questions, Messages and Announcements, so announcements, schedule, time grants and deleting all work as usual. Added Reset room.
- Grading lists one row per group, with the group name and members. Grading one copy applies to all members.

## 3.0.2 (2026-12-07)

### Fixed
- A group test link opened the ordinary test with no time limit, or demanded a sign-in even when accounts were not required. Students without an account now enter a name and join the waiting room. Accounts are only required if the assignment says so.
- Added a Copy student link button to the group room.
- With no roster, Start (or Make random groups now) forms groups from everyone who has joined the waiting room.

## 3.0.1 (2026-12-07)

### Changed
- A group test opens in a waiting room. Students see their group, chat and voice, but no questions, until the teacher clicks Start.

## 3.0.0 (2026-12-07)

### Added
- Group tests. In the assignment settings, turn on Group test and choose the group size, random or assigned groups, a timeline of independent and group phases, and whether chat and voice are on.
- Independent time: everyone answers alone and cannot see anyone else. Group time: members see each other's picks per question and discuss. Multiple choice uses the majority pick (a tie is flagged and the earliest pick wins). Short answer and essay questions share one answer per group.
- Shared written answers are protected: one person holds the pen at a time, the pen can be passed or requested, it frees itself after inactivity, deleting most of the text needs confirmation, and every earlier version is kept so anyone can restore it.
- Group chat that appears instantly, and voice chat (peer to peer) with mute and unmute. Voice and chat are off during independent time.
- The group room for teachers: form or edit groups, start, pause, skip, extend or end phases, read and join any chat, delete messages, see every pick and written answer, restore versions, and listen in on voice with the microphone off.
- Each member gets a copy of the group's submission, filled in by the server from what the group decided. Grading one copy applies the grade to the whole group.
- Voice uses direct connections, so it may not connect on some strict school networks.

## 2.11.0 (2026-12-06)

### Added
- The teacher form accepts file uploads. Google Forms stores uploads in the form owner's Drive and adds the uploader's name to the file name. EdAssess moves each upload into Teacher collaboration, removes that suffix from the file name and keeps the name as the creator. No email is read. Google does not allow apps to create the upload question, so the primary teacher adds one "File upload" question to the form once; the Collaboration page explains how.

## 2.10.0 (2026-12-06)

### Added
- Questions can be worth 0 points. Before, entering 0 quietly became 1.
- A Bonus checkbox on every question and passage sub-question. A bonus question's points count toward a student's score but not toward the test's total, so a student can finish above 100%.

## 2.9.0 (2026-12-06)

### Added
- "Borrow from another test" in the rubric editor lists every question in your other tests that has a rubric. Choosing one copies its criteria (including custom buttons), grader notes, exemplar and comment bank into the current question as an independent copy, so editing it never changes the original.

## 2.8.2 (2026-12-05)

### Fixed
- Classwork, the student home page and the grades table showed "Waiting for your teacher to release results" even after the teacher had graded and released that student's results. A graded submission now counts as released everywhere, matching the results page.

## 2.8.1 (2026-12-05)

### Added
- Results now show each passage (stimulus) above its questions, including every document tab, for students and in the printed student report.

## 2.8.0 (2026-12-05)

### Changed
- Released peer reviews show every rubric criterion with the exact button the reviewer clicked (its label and detail), alongside the points, for both students and the grader. The choice is saved with the review and still never reveals who wrote it. Reviews made before this update show the matching level text for their points.

## 2.7.1 (2026-12-05)

### Fixed
- Documents with several tabs could be copied before the co-teacher finished building them, and the unfinished copy replaced the original. The server now waits until a co-teacher's file has not changed for two minutes before copying it.

## 2.7.0 (2026-12-05)

### Added
- Rubric criteria can use custom buttons instead of one button per point. Several buttons can share the same point value (for example one button for 1 point and several for 0, such as "No work" and "Wrong method"). Graders pick the exact button, and the student's results show which one was chosen. Printed rubrics list every button under its point value.

## 2.6.0 (2026-12-05)

### Changed
- Nothing in collaboration depends on an open browser any more. The one-minute server sweep now also does everything the owner's browser used to do:
  - Queued "move this file" requests are carried out (unless the owner has turned off instant moves, which keeps approval manual).
  - If a class folder is deleted or trashed, the server builds it again, with the same link permissions, and refreshes co-teacher shortcuts.
  - Co-teachers who connected Google once get their shortcuts to both folders automatically.
  - Linked files that were moved to the Drive trash drop off the list.
  - A scheduled material goes live at its time and students are notified, and a scheduled assignment sends its notification when it publishes.
  - Solo classes (one folder) keep their file list current too.
- Classes with co-teachers, a form, queued moves or scheduled posts are checked every minute. Quiet classes are checked every ten minutes.

### Notes
- Ownership swaps, form submissions, posting to classwork and moving files to the student folder already ran on the server from 2.3.0 on. The browser code that did the same jobs is still there as a harmless backup.
- A Google connection by the class owner is still required once. Co-teachers get automatic shortcuts only if they also connected Google once.

## 2.5.2 (2026-11-28)

### Fixed
- `Cannot find module '@resvg/resvg-js'`. When the site is deployed without an install step, npm packages are not available to functions, so the classwork picture failed. The picture engine (a small native build of resvg) now lives in `netlify/functions/vendor` and is loaded directly, and the Inter fonts are in `netlify/functions/fonts`. Neither needs `npm install`.
- The scheduled sweep no longer imports `@netlify/functions`. It is now `collab-sweep.mjs`, which declares its own schedule, so it works with no packages at all. The `@resvg/resvg-js` and `@netlify/functions` dependencies are removed.

### Notes
- The bundled engine is the Linux x64 build, which is what Netlify runs. Use the 2.5.1 behavior of the form card to confirm: it shows "showing on the form" once the picture works.

## 2.5.1 (2026-11-28)

### Fixed
- The classwork picture did not show on some forms, and the cause was hidden. The form card now reports "showing on the form", or the exact reason it is not, and the server retries every minute.
- The site address used to fetch the picture now comes from the owner's browser when the server does not know it, so forms made before 2.5.0 can get the picture.
- The picture engine now looks for its font files in every place Netlify may put them, and checks that it can draw before asking Google to fetch the image.

## 2.5.0 (2026-11-28)

### Added
- The teacher form starts with a picture of the current classwork page: the class name, each topic and the materials and assignments under it, so a co-teacher can see where a post will land before sending it. It is redrawn whenever classwork changes. Existing forms get the picture on the next minute's sweep.
- The form description now includes links to the teacher folder (open to edit) and the student folder (view only). Google Forms turns the addresses into clickable links.

### Technical
- A new function, `classwork-preview`, draws the picture as an SVG and converts it to a PNG with `@resvg/resvg-js`, using the Inter font files in `netlify/functions/fonts`. Its address contains a key made with the site secret, so the picture cannot be opened without it. `netlify.toml` includes the fonts and keeps the native module external. The picture is a clean drawing of the classwork list, not a literal browser screenshot.

## 2.4.0 (2026-11-27)

### Added
- A teacher form for co-teachers who do not have EdAssess. The class owner creates it on the Files or Collaboration tab. EdAssess builds a Google Form in the owner's Google account with a teacher key, a name, and a choice to post a material or move existing files to the student folder. The list of existing Teacher collaboration files in the form stays up to date on its own.
- Submissions are read by the server every minute (and every 10 seconds while a teacher has the tab open) using the owner's Google grant. A submission with a wrong or missing key is ignored. A material posted this way shows the name typed in the form, and its files move to the student folder like any other post.
- New key and Turn off buttons. A new key makes the old link stop working.

### Setup
- Turn on the Google Forms API in the same Google Cloud project. The owner is asked for form permissions only when they create the form, and the form scopes (`forms.body` and `forms.responses.readonly`) must be on the OAuth consent screen.

### Privacy
- The form never asks for an email and EdAssess never reads one. Google Forms is left on its defaults so responders do not have to sign in.

## 2.3.1 (2026-11-27)

### Changed
- The Collaboration tab shows who created each file by name instead of by username, even when the class owner now owns the copy. For a file a co-teacher added, the name comes from Drive's display name for the original owner. Only that name is requested, never an email address. Notes also show names.

## 2.3.0 (2026-11-27)

### Changed
- Collaboration no longer needs anyone to be signed in. Once the class owner has connected Google one time, the server does the Drive work with that stored grant: a scheduled function (`collab-sweep`, every minute) and a `collabAdopt` call (every 10 seconds while a teacher has the Collaboration tab open).
- The ownership swap from 2.2.0 now runs on the server instead of in the owner's browser. Co-teacher files and folders are copied into the owner's Drive and the originals are deleted (or taken out of the folder when Drive does not allow a delete).
- Blank Doc, Slides and Sheet are created in the class owner's Drive in the teacher folder, whoever clicks the button.
- Posting something to classwork moves its files to the student folder automatically, right away for live posts and at publish time for scheduled ones. A file the owner does not own gets an owner copy in the student folder, and the material links to that copy.
- Pick from Drive copies files the picker does not own into the teacher folder so the owner's copy replaces them.

### Added
- An Upload file button next to Create. The file goes straight to the owner's teacher folder in Drive, up to 200 MB, started by the server and sent directly to Google.
- `@netlify/functions` is a new dependency so the sweep can be scheduled. Netlify installs it on deploy.

### Notes
- The class owner still approves Google once. After that nothing else needs a sign-in. No email addresses are read or stored, and only the ownedByMe flag is requested from Drive.

## 2.2.0 (2026-11-27)

### Added
- Co-teachers without an EdAssess account. On the Files or Collaboration tab the class owner creates a co-teacher link (an edit-by-link teacher folder) and shares it however they like. No email address or account is needed.
- Automatic ownership. While the owner has EdAssess open and signed in to Google, every 10 seconds the owner's session looks in the teacher folder for files someone else owns, makes its own copy, and removes the original (it deletes it when Drive allows, and otherwise takes it out of the folder). Folders are copied with their contents. The owner is the only name on files in the class folder.

### Privacy
- The sync asks Drive only whether the owner owns a file (`ownedByMe`). It never requests or stores owner, editor or email details of anyone. The only email EdAssess may touch is the owner's own Google sign-in, which is discarded after sign-in.

### Notes
- This runs from the owner's open session, so a co-teacher's file stays theirs until the owner next has EdAssess open. A co-teacher who is signed in to Google appears under their own Google account in Drive until the swap happens.

## 2.1.1 (2026-11-26)

### Fixed
- A block of code text appeared at the bottom of every page and slowed the site down. The tour script had been inserted into the middle of the print code by mistake. The build now inserts it in its own place, so the page is clean and fast again.

## 2.1.0 (2026-11-26)

### Added
- A guided tour for teachers. It starts once for every teacher, new and existing, and can be replayed from Search (Ctrl K), Take the tour. Students never see it. The tour creates a practice class named Tour Class (practice) with sample students, a material, an announcement and a sample test (Tour Quiz: Photosynthesis) so every step has something real to point at.
- The tour covers the navigation, Search, the dashboard, building questions, math, every assignment setting including Secure Mode, strikes and Ultra Lockdown, an illustration of what students see when locked, a full preview inside a test, the live monitor, grading, peer review, analytics, classes, classwork and topics, People, Student view, Collaboration and Files, joining a class as a student, and backup.
- Two small server actions, `tourState` and `tourSet`, remember each teacher's progress. Raise `TV` in `tour.js` to show the tour to everyone again after a major change.

### Fixed
- The page no longer asks you to refresh repeatedly. It asks once per update per tab and never during a tour or an exam.
- Insert math, Message instructor and the time zone picker were dark on dark in some themes. They are readable in light and dark.
- Speed: background checks run less often, and the class list only redraws when something actually changed, so typing is never interrupted.

## 2.0.0 (2026-11-26)

### Changed
- A complete visual refresh in the spirit of Pear Assessment: a white sidebar with a green active state, a bright page with clean white cards, Pear-style green buttons, crisper type and calmer tables, in light and dark mode.
- Update notices are gone. The What's new pop-up no longer opens on its own and lives under Search (Ctrl K), What's new.
- When a new version is deployed, EdAssess asks every open page to refresh. The check reads a tiny `version.json` file, so keep it and the BUILD constant in `shell.js` in step when you release.

### Fixed
- The Collaboration and Files tab was dark on dark and light on light because a new banner style reused its class name. The banner has its own classes now.

## 1.9.0 (2026-11-26)

### Changed
- Class pages follow the familiar classroom layout. The Stream opens with a full-width banner in the class color that carries the class code (teachers) or the teachers' names (students), a collapsed New announcement button that expands into the composer, and stream rows with round icons for announcements, materials and assignments.
- Classwork has a Topic filter dropdown, large collapsible topic headings, Collapse all and Add topic, and thin-ruled rows with the posted date on the right. The old side list of topics is gone.
- Your classes are listed under Classes in the left sidebar as colored initials, with the open class highlighted.

## 1.8.1 (2026-11-26)

### Changed
- The Dashboard opens with a greeting and a row of your classes, each showing what is waiting for review. The stat cards use one consistent color scheme.
- The class People tab is a clean list with initials avatars in the class color, a completion bar, the average and clear actions, and it adapts to phone width.

## 1.8.0 (2026-11-26)

### Added
- Class identity colors. Every class keeps one color across its card, header, tabs and topic headings.
- Class cards show submissions waiting for review and the next due date.
- Search (Ctrl K) now finds students and assignments, matches loosely so small typos still work, and has a Search button in the sidebar.

## 1.7.0 (2026-11-25)

### Added
- Student view, in place. The class page has a Teacher and Student switch, like Google Classroom. Student shows the Stream and Classwork exactly as students see them, in the same tab, with no separate student mode. Pick a student in Viewing as to check what they can see, including items limited to groups. Taking work as a student is still one click away.

- Teachers who are students in someone else's class no longer need Student mode. Classes has a Teaching and My student classes switch, and the second one shows invites, classes, classwork and grades right inside the normal teacher interface. The Student mode button in the sidebar is gone.

### Fixed
- Topic names that are limited to certain students are no longer listed for students who cannot see them.

## 1.6.1 (2026-11-25)

### Changed
- Instant moves are on by default. The class owner can turn them off with Deny instant moves on the Collaboration tab, and co-teacher moves then wait for the owner again.
- Google sign-in is remembered. After the first sign-in EdAssess keeps an encrypted long-term grant on the server, so opening the Collaboration tab no longer asks you to sign in again. This needs GOOGLE_CLIENT_SECRET; without it the old popup still works.

## 1.6.0 (2026-11-25)

### Added
- Share with part of a class. Any topic, material or assignment can be limited to groups you create or to students you pick by hand, from Who can see this. Groups are managed in one place and reused. Students only ever receive what they are allowed to see, and a restricted assignment cannot be opened by guessing its link. Rows show a small tag naming the audience.
- A What's new pop-up inside EdAssess that appears once per release.
- A GitHub link in the site footer next to Terms and Privacy.

### Changed
- A calmer classroom. The class page now has consistent side spacing, smaller and quieter icons, lighter topic headings, tidier rows and fewer competing colors, on desktop and phone.

### Fixed
- Moving an assignment to a topic saves in a single step on the server and the list removes duplicate entries, so an assignment never shows up twice.

### Changed
- Solo teachers see a **Files** tab instead of Collaboration. Their class has one Drive folder that anyone with the link can view, and posting a material simply makes its file available. Files are listed as Published to students and Not published yet. The tab becomes Collaboration, with separate teacher and student folders and lists, as soon as a co-teacher is added.
- Posting a material moves its files into the student folder. A scheduled material moves at the time it goes live, and until a file is in place students see the material without the link.
- Smoother Collaboration tab: gentle entrance animation, notes that slide open, a highlight on files that just moved, spinners on busy buttons, and clearer button labels (Move to student folder, Make teachers only, Post to classwork, Remove from list).

### Added
- Instant moves. The class owner approves once with Allow instant moves, and from then on a co-teacher's Move places the file in the student folder immediately, with no waiting on the owner. EdAssess keeps an encrypted long-term Google token for this, never an email address. The owner can turn it off at any time, which also revokes the token. Without it, co-teacher moves still queue until the owner's tab syncs.

### Changed
- The Collaboration list now mirrors the Drive folders exactly. Every sync compares the two folders with the list and removes files that were deleted, renames files that were renamed and notices files that moved. It checks every 15 seconds while the tab is open and again whenever you return to the window.
- Only the class owner can place files in the student folder, so the owner holds ownership of everything students see. When the owner presses Move, a file they do not own is copied into the student folder so the owner owns the copy. When a co-teacher presses Move, the request is queued and the owner's session completes it automatically, and the file shows Waiting for owner until then.

### Fixed
- Moving a file between the teacher and student folders no longer fails with "Increasing the number of parents is not allowed". If Google still refuses because another teacher owns the file, a copy is placed in the destination folder instead.

### Fixed
- Deleting the Drive folders no longer breaks Collaboration. The tab now syncs on its own every time it opens and once a minute while it stays open, with no button to press. It rebuilds missing or trashed class folders, replaces stale shortcuts, drops list entries for deleted files and re-syncs everything.

### Changed
- Class folders no longer share with anyone by name or email. Each class has a teacher folder (anyone with the link can edit) and a student folder (anyone with the link can view), shown as shortcuts under EdAssess, then the class name, for every teacher. Google sign-in no longer asks for the account email, and any email saved earlier is deleted.

### Added
- Move files between the teacher folder and the student folder, and pause or restore student access while editing.
- Students see a link to the class files folder in Classwork while access is on.

### Added
- Every material shows who posted it, for teachers and students.

### Fixed
- After an administrator resets a password, the new password screen no longer asks for the temporary password again. You are already signed in with it, so you just choose a new one.

## 1.5.0 (2026-11-23)

### Added
- Drafts and scheduled posting for materials and assignments. Students never see a draft, and a draft assignment's link will not open.
- Collaboration tab in every class, for teachers only: a shared list of the class folder's files, a Create menu for blank Docs, Slides and Sheets, notes on each file, and Push to classwork (live, draft or scheduled).
- Google sign-in for teachers. It creates the EdAssess folder and a folder per class, shares each with co-teachers, adds each co-teacher's shortcut automatically, and syncs existing materials and folder contents.
- Share tests with every co-teacher of a class in one step.
- Permanent six digit student IDs shown on the student home screen, and four digit class IDs shown on class pages.
- Pre-printed or blank class name, class ID, student name and student ID on answer sheets. Versions are always bubbled by the student.
- Timing rectangles beside every column of answer bubbles so scans stay accurate on curved or tilted photos.
- Scans match the right student by ID and fill in the score automatically.

### Fixed
- QR codes and share links built from an odd page address now always point to the site root, and any path serves the app.
- Menu button overlapping the class header on phones, and tabs and buttons running off narrow screens.

## 1.4.0

### Added
- Print Center: paper tests with up to four shuffled versions, answer keys, bubble sheets, student and class results, class summary, gradebook, roster and attendance sheets, rubrics and survey results.
- Sections with STOP pages that always land on odd pages, special instructions and images in print.
- Photo scanning of bubble sheets by teachers, with faint and double marks flagged for review.
- Fully customizable answer sheets saved with each test.
- Students can turn in a paper sheet by photo without opening the test, through a turn-in QR code, a phone friendly scan page, or an assignment code. Nothing is shown to them until every answer is confirmed.

## 1.3.0

### Added
- Classwork in the style of Google Classroom with topics, drag-to-order materials and push notifications for new posts.
- Peer review for students who did not take the test, teacher-written sample responses and one review screen shared by teachers and students.
- Extensive rubrics: scored criteria, checklists, deductions, bonuses, more than twenty templates and a personal library.
- Full-page forms, exact-location routing, a grader workspace and a command palette.
- A bolder look using Inter, with no grey panels.

## 1.2.0

### Added
- New question types: ranking, matching, fill in the blanks, number, rating, grid and an availability calendar with time zones.
- Survey analytics for the new question types.
- Surveys: a question set with no scores, keys or lockdown.
- Terms of Service with age rules and a parent permission step for students 12 and under.

## 1.1.0

### Added
- Student view and student mode, so teachers can preview a class or use the app as a student.
- Google Drive attachments and embeds in class materials.
- Teachers can join another teacher's class as a student.
- A longer, plainer privacy policy.

## 1.0.0

### Added
- Tests, assignments and join codes, the live monitor, grading, the Grade Center and analytics.
- Classes with streams, materials, rosters and class codes.
- Student accounts, a focused exam room, tools such as the line reader and notepad, autosave and offline recovery.
- Backup and history.
