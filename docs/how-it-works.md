# How it works

These are notes on the internals, for whoever works on this next (probably me in a year).

## Layout

```
src/
  server.js    HTTP server: the web page and a small JSON API
  config.js    data/config.json, paths, atomic file writes
  parse.js     turns pasted text / .txt / .csv / .xlsx into rows of (KO, department, parcel)
  matcher.js   matches typed KO names to the official list
  plan.js      rows -> list of unique parcels to look up
  jobs.js      runs jobs, saves progress, resumes, waits out portal outages
  guesses.js   likely mistakes to try for parcels that don't exist
  portal.js    the only file that talks to the portal
  excel.js     writes the result sheet
public/        the page (plain HTML, CSS and JS, no build)
resources/     bundled list of all KOs
scripts/       Windows packaging
test/          node:test tests, no network
```

Everything is plain JavaScript (ES modules) with JSDoc types, checked by `tsc` with
`npm run check`. No transpiling, so the same files run on the Mac and in the Windows zip.

## The portal API

The website is an Angular app on top of a JSON API under
`https://e-uslugi.katastar.gov.mk/api/v2/`. No login is needed for the parts used here. These
are the calls the website makes itself when you search by hand:

| Call | Used for |
|---|---|
| `cadastreMunicipalities/search?searchString=` | all KOs (an empty search returns every one of them) |
| `parcels/findByParcelNumber/{dep}/{mun}?parcelNumber=` | exact parcel lookup; an empty body means it doesn't exist |
| `parcels/findParcelParts?idParc=&page=&size=` | property certificate numbers for a parcel |
| `propertyCertificates/findRightHoldersPageable/{dep}/{mun}?propertyCertificate=` | owners on a certificate |
| `parcels/cache/department/{dep}/municipality/{mun}?parcel=` | autocomplete by prefix, used to find subdivided parcels |

A parcel page on the site is `imotenList/parcela/{parcelId}/0/10`, which is where the links in
the sheet go.

`findByParcelNumber` is checked again on our side: the parcel that comes back has to have
exactly the number asked for. "Not found" means not found. The app never takes the closest
match without saying so.

All requests go through one queue in `Portal`, so there's never more than one request in
flight, with `requestDelayMs` between them. A request is retried on network errors,
timeouts, 5xx, 429 and on answers that aren't JSON (the portal sometimes returns an HTML
error page with status 200). It waits 2, 5, 15, 30 and 60 seconds between tries and then
gives up with `PortalUnavailableError`. A 403 throws `PortalBlockedError` right away, with no
retries.

## From input to rows

`parse.js` has two ways of reading input.

**Lines.** Each line is split on commas, semicolons or tabs. Fields with letters are names,
fields that look like parcel numbers are parcels. The first name is the KO and the second, if
there is one, is the department. Which one is which gets sorted out later by the matcher.
`/` and `-` on their own mean "no parcels here". Those lines become *context*: a KO that's on
the route but has nothing to look up.

**Grids** (tab-separated paste, `.xlsx`). If there's a recognisable header, the columns come
from it. If not, `guessColumns` looks at the content. A column is a name column when at least
60% of its cells have letters and no digits, and a parcel column when at least 60% look like
parcel numbers. If some parcel columns hold lists of several parcels and others hold single
numbers, only the list columns are kept, because the single ones are usually tower numbers.
When there's no header, the grid is read both as columns and as lines, and whichever gives
more rows wins.

Merged cells in `.xlsx` are filled in before reading. In pasted text, an empty name cell takes
the name from the row above, which is what a merged cell looks like once it's been copied.

## Matching KO names

People type KO names in Cyrillic or Latin, with or without spaces and dashes, sometimes with a
typo, sometimes with the department first. `matcher.js` turns every name into a *skeleton*: a
lowercase Latin string where letters that are written several ways collapse into one (`ѓ`,
`gj`, `g` → `g`; `њ`, `nj`, `n` → `n`; `ж`, `zh`, `z` → `z`, and so on). Then:

- Same Cyrillic text (ignoring case and spacing): **exact**.
- Latin text with the same skeleton: also **exact**, because it's just the same name written in
  Latin.
- Otherwise, Levenshtein distance between skeletons, with a limit that grows with the length
  of the name (0 typos up to 4 letters, 1 up to 6, 2 up to 11, then 3). The closest match
  within the limit is **corrected**.
- Several KOs with the same name in different departments, and no department given to tell
  them apart: **ambiguous**. All of them are searched and the sheet says so.
- Nothing close: **notfound**. Those parcels aren't searched.

If two names are given, the matcher tries both orders (KO + department, department + KO) and
uses the department to narrow the list down.

The full list of 1,907 KOs ships in `resources/municipalities.json`, so the preview works
before the portal has been asked anything. The app uses whichever is newer, the bundled list
or one it downloaded earlier. If that one is more than 30 days old, a fresh copy is fetched in
the background and saved to `data/municipalities.json` for the next start.

## Jobs

`plan.js` turns rows into *items*, one per unique (department, KO, parcel). Duplicates are
counted and dropped. A job is a list of items plus the owners found so far, saved as one JSON
file in `data/jobs/` after every parcel. Writes are atomic (temp file + rename), so a crash in
the middle of a save can't leave a broken file behind.

For each item the job looks up the parcel, its certificates, then the owners of each
certificate it hasn't seen yet. Owners are stored per certificate, because neighbouring
parcels often share a certificate, so asking once is enough.

Item states: `pending`, `done`, `notfound`, `ko_notfound`, `failed`. Job states: `queued`,
`running`, `waiting`, `paused`, `done`, `blocked`.

When a lookup still fails after all the request retries, the item is tried again, up to 3
times, and then marked `failed` ("Повтори неуспешни" in the page puts failed items back in the
queue). If two lookups in a row fail like that, the portal is probably down rather than the parcels being odd, so the job
switches to `waiting` and asks the portal for something small every two minutes. It carries
on by itself once the portal answers. A 403 sets the job to `blocked`, and nothing runs until
it's resumed by hand.

On startup, jobs that were `running` or `waiting` are put back in the queue and continue from
the first unfinished item. Only one job runs at a time.

## Guesses

When the main pass is done, each `notfound` item goes through `guesses.js`. The candidates for
a parcel, in order:

1. **Typos** (`typoCandidates`). A number without a slash is split into `base/part`, longest
   base first, never leaving a part that starts with 0 (`8726` → `872/6`, `87/26`, `8/726`). A
   number with a slash is tried joined up (`538/3` → `5383`) and as the base alone (`538`).
2. **Subdivided.** The autocomplete call lists parcels that start with the number, and the ones
   of the form `<number>/…` are kept (`2170/1`, `2170/2`).
3. **Neighbouring KO.** The same number in the KOs within 10 lines of it in the input,
   including context KOs that had no parcels of their own.
4. **Two parcels** (`twoParcelSplits`), only if nothing else was found. For numbers of 4+
   digits, every split where both halves have at least 2 digits (`8077` → `80` + `77`). Both
   have to exist, and the first split that works is used. This one is last because short
   numbers exist in almost every KO, so it finds something nearly every time, and that's
   usually wrong.

Each candidate is checked with a real lookup. Up to 5 hits per parcel are added as new items
with `guessFor` pointing at the original, and their owners are fetched straight away. Parcels
that are already in the job aren't added again. `guessPassDone` on the job makes sure this
runs only once, also across restarts.

## The sheet

`excel.js` writes rows in three groups: guesses, then flagged rows (KO corrected, ambiguous or
not found), then the rest in input order. Guess rows get a solid `FCE4D6` fill and flagged
rows get a `F4B183` border, on columns A–H and L.

Some details that came from real use:

- Whole numbers are written as numbers, so Excel doesn't show the green "number stored as
  text" triangle. `1898/1` stays text.
- The КП cell is a `HYPERLINK()` formula rather than a cell hyperlink. That way the number
  stays a number, and it works in Excel, Numbers and Google Sheets.
- Identical notes in consecutive rows are merged into one cell, aligned to the top.
- Column widths follow the longest value, up to 60 characters. The note column can be up to
  255 wide, because merged cells don't spill into the next column the way normal cells do.

## The server

`server.js` is a plain `node:http` server, no framework. It listens on `127.0.0.1` unless
`allowOtherDevices` is on, in which case it listens on `0.0.0.0`. The optional password is
HTTP Basic auth, compared in constant time, and the computer running the app is never asked
for it.

| Route | |
|---|---|
| `GET /api/info` | addresses the app can be opened at |
| `POST /api/preview` | `{text}` or `{filename, contentBase64}` → what would be searched |
| `GET /api/jobs` | all jobs, summary only |
| `POST /api/jobs` | same body as preview, plus `name`; starts a job |
| `GET /api/jobs/:id` | one job with its items |
| `DELETE /api/jobs/:id` | delete a job and its saved data |
| `POST /api/jobs/:id/pause` \| `resume` \| `retry-failed` | |
| `GET /api/jobs/:id/excel` | the sheet, also for unfinished jobs |

The page in `public/` polls `/api/jobs` every two seconds while something is running.

If the port is already taken, the server prints a message and exits with code 2. `start.bat`
treats that as "already running": it opens the page and closes quietly.

## Windows packaging

`scripts/package-windows.sh` downloads `node-v<version>-win-x64.zip` from nodejs.org, checks
it against `SHASUMS256.txt`, takes `node.exe` and its licence out of it, copies the app next to
it, installs the production dependencies (`npm ci --omit=dev --ignore-scripts`, which works
because exceljs and its dependencies are plain JavaScript), and zips it all up.

`start.bat` restarts itself minimized, switches the console to UTF-8 so the Cyrillic text
shows up, uses `node\node.exe` if it's there (otherwise the installed Node), opens the browser
after a short delay and runs the server. There's no compiled launcher on purpose. The old app's
packaged `.exe` was what the antivirus kept flagging.

## Tests

`npm test` runs everything in `test/` with `node:test`. The job tests use a fake `fetch` that
acts like the portal, so they don't need the network: parcels that exist and parcels that
don't, guesses, the portal going down and coming back, and resuming a job from a file left
behind by a crash.
