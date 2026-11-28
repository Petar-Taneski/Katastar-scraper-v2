# Katastar

A small local app that looks up land parcels on the Macedonian cadastre portal
([e-uslugi.katastar.gov.mk](https://e-uslugi.katastar.gov.mk)) and puts the owners of each
parcel into one Excel sheet.

It's version 2 of [Katastar-scraper](https://github.com/Petar-Taneski/Katastar-scraper). The
first version drove a real Chrome browser with Selenium and later Playwright. It was slow,
kept opening windows even in headless mode, and antivirus software flagged the packaged
`.exe`. This version doesn't use a browser at all. It asks the portal's own JSON API the same
questions the website asks when you click through it, one request at a time.

## Why it exists

My dad needs this for work. For a route of towers he needs a list of every owner of every
parcel along it, sometimes 300+ parcels across a dozen cadastral municipalities (KO). On the portal that means typing in the KO, waiting for the dropdown, typing the parcel
number, opening the property certificate and copying the names, then doing it again for the
next parcel. It takes a full day and it's easy to make mistakes.

He also writes the input lists by hand, so they contain things the portal won't accept: KO
names in Latin letters, spelling variants (СВИЊИШТА for СВИНИШТА), a slash that went missing
(`8726` for `87/26`), or two parcels typed without a comma between them. A lot of the code
deals with those mistakes.

## What it does

1. You paste a list or upload a file. The app reads the KO names and parcel numbers and
   shows a preview before anything is searched.
2. Each KO name is matched against the full list of 1,907 KOs. Cyrillic or Latin, upper or
   lower case, missing spaces and small typos are all fine. If the name had to be corrected,
   or the same KO name exists in more than one department, the preview tells you.
3. For each parcel it finds the parcel, its property certificates (имотен лист) and the
   right holders on each certificate.
4. Parcels that don't exist are searched again with the most likely mistakes. Only guesses
   that actually exist on the portal are kept, and each one is explained in the sheet.
5. You download one Excel file with one row per owner.

Searches run in the background on your own computer. You can close the browser tab and come
back later. If the portal goes down (it does, often), the job waits and picks up where it
stopped. Restarting the computer doesn't lose anything either.

## Running it

### On Windows, without installing anything

Build the zip on a Mac or Linux machine:

```bash
npm install
npm run package:win
```

This downloads the official Node.js for Windows from nodejs.org, checks it against the
published SHA-256, and writes `dist/KatastarApp-<version>-windows.zip`, about 40 MB.

On the Windows machine:

1. Unzip it into Documents. Not Program Files: the app saves its jobs in its own folder.
2. Double-click `start.bat` inside the `KatastarApp` folder. A shortcut on the desktop is
   handy (right-click → Send to → Desktop).
3. The browser opens at `http://localhost:8765`. A minimized window called "Katastar" sits in
   the taskbar while the app runs. Closing it stops the app.

Running `start.bat` again while the app is running just opens the page. There's nothing to
install and no admin rights needed. The zip has no `.exe` of its own, only the official
`node.exe`.

To update, unzip the new version over the old folder. Saved jobs in `data/` stay.

### With Node.js installed

You need Node.js 20 or newer.

```bash
npm install --omit=dev
npm start
```

Then open http://localhost:8765. On a Mac you can also double-click `start.command`.

## Input

Use whatever you have. One line per KO, fields separated by commas, semicolons or tabs:

```
Ѓавато, Битола, 1898/1, 1901, 1902
Кажани, 447
Skopje, Nerezi, 993
```

Order doesn't matter: KO then department, or department then KO, both work. A line with only
a KO name and `/` (no parcels) is fine. It still counts as part of the route, which is used
when guessing (see below).

You can also copy cells straight from Excel and paste them into the text box, in any column
order, with or without the header row. Cells that are empty because of merged ranges take the
value from the row above. When one column has lists of parcels and another has single
numbers (like tower numbers), the single-number column is ignored.

Excel files (`.xlsx`) work if they have a header row with a KO column ("Катастарска општина",
"Cadastral municipality") and a parcel column ("Парцела", "Cadastral parcel(s)"). A department
column is optional. Without a header, each row is read like a text line. Old `.xls` files
need to be saved as `.xlsx` first. Text files can be UTF-8, UTF-16 or Windows-1251.

The same parcel listed under several towers is searched once and appears once.

## Output

The columns are the same as in the old app, because the sheet gets copied into other
documents and the layout has to stay the same:

| A | B | C | D | E | F | G | H | I–K | L |
|---|---|---|---|---|---|---|---|---|---|
| Имотен лист | Име и презиме | Град | Улица | Број | КП | KO | столб број | empty | Забелешка |

There's one row per owner. A parcel with three owners gets three rows. `столб број` (tower
number) is left empty for him to fill in. Empty street or number cells are empty on the
portal too.

The parcel number (КП) links to that parcel's page on the portal, so any row can be checked
with one click.

Rows are sorted into three groups:

- **Guesses** come first, with a faint orange background. These are parcels the app found by
  trying a likely mistake, and someone should check them.
- **Rows with a corrected or ambiguous KO name** come next, with a light orange border.
- Then everything else, in the order of the input.

The Забелешка column is empty when there was nothing unusual. Otherwise it says in plain
Macedonian what couldn't be found, what was tried and what's shown, for example:

> Не можев да најдам парцела 8726 во СИРУЛА, па пробав со 87/26 (можеби недостасува „/“) и
> ја пронајдов. Прикажани се резултатите за 87/26 – провери дали е точната.

When several rows in a row have the same note, the note cells are merged so it's only shown
once.

### Guesses

After the main run, every parcel that doesn't exist is tried again in this order:

1. Typing mistakes in the number: a missing slash (`8726` → `87/26`), an extra slash
   (`538/3` → `5383`), or a part that doesn't exist (`538/3` → `538`).
2. Subdivided parcels: `2170` no longer exists, but `2170/1` and `2170/2` do.
3. The same number in a neighbouring KO from the same list, up to 10 lines away. Routes
   cross KO borders, so a parcel often ends up under the KO next to it.
4. Only if none of that found anything: two parcels written together (`8077` → `80` and `77`,
   and both have to exist).

At most 5 guesses are kept per parcel, and guesses that are already in the list aren't
repeated. The original row stays in the sheet with a note pointing to the guesses at the top.

## Being polite to the portal

The portal is a public government service and the data is public, but it isn't built for
heavy use. The app is deliberately slow:

- one request at a time, with at least 400 ms between requests;
- failed requests are retried after 2, 5, 15, 30 and 60 seconds;
- if the portal stays down, the job shows "Порталот не одговара" and checks again every two
  minutes;
- if the portal ever answers 403 (forbidden), everything stops and stays stopped until you
  resume it by hand. There's no trick to get around a block, on purpose.

A typical list of ~300 parcels takes about 15–20 minutes.

The results are a copy of what's on the portal on that day. They are not an official
document. For anything legal, get a certificate from the Agency.

## Settings

`data/config.json` is created on the first run:

| Key | Default | What it does |
|---|---|---|
| `port` | `8765` | Port the app listens on |
| `allowOtherDevices` | `false` | Let other devices on the same network open the app |
| `requirePassword` | `false` | Ask other devices for a password |
| `password` | generated | The password, generated when `requirePassword` is turned on |
| `requestDelayMs` | `400` | Minimum pause between two requests to the portal |
| `requestTimeoutMs` | `30000` | How long to wait for one request |

By default only the computer running the app can open it, so Windows Firewall has nothing to
ask about. To use it from a phone or another laptop on the same Wi-Fi, set
`allowOtherDevices` to `true` and restart. The window then prints addresses like
`http://DESKTOP-ABC.local:8765`. Allow access on private networks only when the firewall asks.

`data/` also holds the saved jobs and `server.log`. Once you've delivered a result, delete the
job in the app. Owner names are personal data and there's no reason to keep them around.

## Development

```bash
npm install
npm test        # unit tests, no network needed
npm run check   # type check (plain JavaScript with JSDoc types)
```

There's no build step and no framework. It's plain Node.js with one dependency
([exceljs](https://github.com/exceljs/exceljs)) for writing the Excel file. How the pieces fit
together is described in [docs/how-it-works.md](docs/how-it-works.md).
