# Stellar Notes

**A privacy-first, cross-platform voice intelligence system.** Speech in →
searchable transcripts and structured summaries out — with sensitive
("work-mode") notes processed entirely on device, and cloud services available
only as explicit, per-note opt-ins.

Built and used by its author in place of dedicated recording hardware and its
subscription. The desktop app is the product: macOS is the main platform
and Windows is kept working on a test laptop. The iPhone app came first, was
parked in November 2026, and has been back on the author's own iPhone since
2026-12-16. It records, transcribes with speaker names and writes the summary,
all on the phone, and shares its TypeScript core with the desktop app.
No backend.

| | |
|---|---|
| **Platforms** | macOS · Windows · iPhone |
| **Backend** | None — local-first architecture |
| **Search** | SQLite FTS5 over every spoken word, summary, decision, and open question |

![Desktop console — diarized meeting with local summary](screenshots/desktop-console-meeting.png)
*The desktop "orbital console": a diarized meeting transcript with speaker
labels, processed and summarized entirely on device. Each action item carries
the exact transcript excerpt that supports it, a timestamped Source link, and a
review state.*

## Architecture

```
                    ┌──────────────────────────────┐
                    │   shared TypeScript core     │
                    │  notes · segments · speakers │
                    │  SQLite schema + migrations  │
                    │  summary schema & chunking   │
                    │  work-mode policy · search   │
                    └───────┬──────────┬───────────┘
                            │          │
        ┌───────────────────┤          ├────────────────────┐
        │ iOS               │          │ Desktop (Electron) │
        │                   │          │   macOS · Windows  │
        │ FluidAudio/       │          │ macOS: FluidAudio/ │
        │  Parakeet ASR +   │          │  Parakeet ASR +    │
        │  local speaker    │          │  local speaker     │
        │  diarization      │          │  diarization (ANE) │
        │ Foundation Models │          │ Windows:           │
        │ (on-device        │          │  whisper.cpp ASR   │
        │  summaries)       │          │ Ollama summaries   │
        └───────────────────┘          └────────────────────┘
```

Both desktop platforms speak the same **StellarASR sidecar contract**: a stdio
JSON protocol (`{meta, utterances[], speakers[]}`) that puts two different
ASR engines (CoreML/Parakeet on macOS, whisper.cpp on Windows) behind one
interface, with shared timeout/kill/drain lifecycle handling and strict shape
validation at the trust boundary. See
[`samples/asrSidecar.ts`](samples/asrSidecar.ts). On the iPhone, the macOS
engine runs inside the app as a native module and returns utterances and
speakers in the same shape.

## The privacy model

The interesting engineering constraint is the **work-mode boundary**: a
per-note hard switch guaranteeing that a sensitive note is never processed by
a cloud service.

- **Work mode ON** aborts any cloud call already in flight for that note,
  clears its cloud opt-in, and routes all future transcription and
  summarization on-device ([`samples/workModeToggle.ts`](samples/workModeToggle.ts)).
- On the iPhone, Apple Foundation Models writes the summaries on the phone. A
  phone without Apple Intelligence keeps the note and its text, with no summary.
  Nothing goes to a cloud service until you tap for it on that note, and the app
  reads the note's work-mode switch again just before each send.
- On desktop, local processing is the **default** for all notes; cloud is
  per-note opt-in. Work-mode transcription was verified to make **zero
  outbound connections** (netstat-sampled during a packaged E2E run).
- Cloud credentials live in the OS keychain; the renderer never sees them.

![Desktop work-mode note — LOCAL ONLY](screenshots/desktop-workmode.png)

## Structured summaries without a parser fight

Cloud summaries (OpenRouter) parse free-form model JSON behind a strict
parse-and-retry contract. On desktop, every finished summary, local or cloud,
must also pass a Zod schema that mirrors the cloud schema key-for-key, and a
node test checks the two against each other. See
[`samples/summarySchema.ts`](samples/summarySchema.ts).

On the iPhone, Apple's model reads the transcript in small parts and fills in a
short form for each question through **guided generation**. When it refuses a
text or a form breaks off, the app asks the same question as plain text and
reads the labelled lines. Code puts the parts together, because the model mixed
up facts when it was asked to merge them.

## Evidence-grounded action items

A summary model will happily invent an owner or a due date. So on desktop an
action or decision is **published only with its evidence**: after the summary
is generated, a second local pass must point each candidate at one to three
complete, ordered transcript segments that explicitly support it — owners,
dates, negations and corrections included. The displayed sentence keeps that
exact excerpt beside it with a Source link that opens the passage without
starting playback. Candidates with no clear source, proposals that were never
agreed, and statements a later correction superseded are withheld, and the
summary says how many were withheld rather than pretending the overview is
verified. See [`samples/summaryEvidence.ts`](samples/summaryEvidence.ts).

Each action also carries a local review state (needs review / done /
dismissed) and an optional correction of your own. The correction is stored
beside the generated text, never written over it, and a review is refused if
the transcript or summary changed underneath it.

On macOS the overview, key points and open questions appear as soon as they are
written. Actions and decisions follow once their evidence is checked; until then
the app holds them back.

The iPhone app holds each task, decision and open question against the place in
the transcript it came from and leaves out what it cannot confirm. Those lists
are still often wrong when the talk is loose, so the app shows them under
"Maybe, please check".

## Screenshots

| iPhone — structured summary | Desktop — diarized meeting |
|---|---|
| ![summary](screenshots/ios-3-note-summary.png) | ![console](screenshots/desktop-console-meeting.png) |

A work-mode note shows LOCAL ONLY and hides every cloud control; a withheld
candidate is reported, not hidden:

![Desktop work-mode note — LOCAL ONLY](screenshots/desktop-workmode.png)

Cloud is explicit, never implicit — a note that opted into cloud shows its
engine and model in the telemetry line:

![Desktop cloud opt-in note](screenshots/desktop-cloud-optins.png)

All screenshots were taken on 2026-12-23 and show made-up demo data. The iPhone
picture comes from the simulator.

## Engineering notes

- **Shared schema, one migration chain** across React Native (expo-sqlite)
  and Electron (better-sqlite3) — the iOS suite stays green through every
  desktop schema change.
- **Speaker persistence** (macOS, Windows and iPhone): diarization clusters carry
  L2-normalized centroid embeddings validated at the sidecar boundary (exact
  dimension, finite, non-zero norm; invalid centroids degrade gracefully,
  capped per note). Named speakers are recognized across meetings. Windows
  gets its labels from sherpa-onnx with its own voice model, so a Mac voice and
  a Windows voice are never matched to each other, and a failed model download
  drops the labels, never the transcript. The iPhone uses the macOS voice model,
  so a voice can match on both; that was tested with three synthetic voices.
- **Custom word list**: a deterministic fix-up step after transcription
  rewrites known wrong spellings of names and terms (longest trigger wins,
  whole words only, idempotent), with an optional Soundex + bounded
  Levenshtein pass and filler/stutter cleanup. The raw engine text is kept
  beside the fixed text, and putting the original words back takes a two-click
  confirm. On macOS the same list can also steer the recognizer itself through
  opt-in custom-vocabulary rescoring. The iPhone app runs the same exact fix-up
  step, without the optional passes. See [`samples/wordList.ts`](samples/wordList.ts).
- **Sidecar lifecycle contract**: every native helper runs under a
  timeout/group-kill/drain wrapper, with progress-aware deadlines so a
  legitimate first-run model download isn't killed mid-fetch.
- **Import hardening**: DoS budgets, atomic persistence, and a summary-only
  fallback for malformed archives.
- **System-audio meeting capture** (macOS): microphone + system loopback
  mixed in-renderer into one recording, so both sides of a Mac-based call are
  transcribed. Degrades gracefully to mic-only — with a visible "MIC ONLY"
  chip — when loopback can't be acquired, and detects the granted-but-silent
  permission case rather than recording nothing.
- **Adaptive speaker-count diarization**: no fixed clustering threshold works
  across meeting-room and call audio, so the sidecar walks a descending
  threshold ladder until a minimum speaker count is met (a meeting is never
  one person), then merges down when the user pins an exact count.
- **Deterministic quality gate + versioned builds**: committed lint config
  (warnings fail), a single `verify` gate (lint + both test suites +
  typecheck) wired to pre-push, and every build stamped with its git commit
  and build date — shown in About and Settings, so a running copy can always
  be traced to the exact tree that produced it.
- **Local excerpt Q&A** ("Ask this note"): a question is answered only from
  transcript excerpts a bounded local pass selects as directly relevant, with
  corrections and unknown owners preserved; when nothing answers it, the app
  says so instead of guessing.
- **Native macOS Shortcuts**: an App Intents extension exposes Search Notes,
  Start Meeting, Stop Recording and Open Recent Note. Acceptance means the
  actions are discovered and run through the installed Shortcuts editor — not
  merely compiled, signed and registered.
- **Versioned library archives**: export and restore with a durable crash
  journal, so a restore interrupted mid-way is recovered on the next launch
  without the original archive; WAV/M4A import with per-file receipts.
- **Recording safety**: Quit, sleep or microphone loss during a recording
  leaves the captured audio in a stopped, retryable note; delete/undo is
  cancellation-safe against in-flight processing; a cloud transcript that
  arrives after the note changed is refused rather than swapped in. The iPhone
  app writes the sound to disk while it records and repairs a cut-off recording
  at the next start: on a test iPhone, 4 of 4 force-quit recordings came back as
  one note, with the sound ending within about 1 second of the kill.
- **iPhone to computer, one way**: a finished note can be copied to the author's
  own Mac or Windows PC, by hand as one file or automatically over a private
  network. The automatic copy is off until it is switched on. It has been tested
  with made-up notes only.
- **Re-transcribe with a choice of engine**: Local (Parakeet on this Mac) or
  Cloud (ElevenLabs Scribe, diarized), with the cloud option disabled — and
  saying why — in work mode or without a saved key.
- **A frozen model trial before changing the default**: 144 held-out runs,
  independent blind judgments and historical controls compared Apple's
  on-device model against the Qwen baseline for macOS summaries. Neither
  configuration cleared the quality gates, so the existing default was kept —
  as a documented non-result, not as a claim of error-free quality.
- **Packaged-candidate acceptance**: before a build is installed, a script
  compares its packaged dependencies and bundle contents with the last known
  good app, then launches it on an empty profile and requires a renderer
  process and an open database. A stamp and a signature prove what was
  packed; only a running renderer proves it runs.
- Windows port implemented against the same contracts — platform-branched
  process handling (tree-kill semantics, platform-aware hotkey defaults) with
  the full test suite green on Windows. Its Whisper model is pinned by hash, its
  downloads follow HTTPS-only redirects, and each transcription job gets its own temporary
  folder, cleared only by the running instance.
- **Electron fuses** set in the packaged macOS and Windows apps: neither runs as
  a plain Node program or opens a debugger, and neither starts when its program
  archive was changed.
- **Summary model on demand**: browsing the library does not load the local
  summary model; it loads when a summary is needed.

## About this repository

This is a curated public window into a private project: the full source,
history, and operational documentation stay private (consistent with the
product's own privacy-first doctrine). The samples here are real, unmodified
files from the codebase (refreshed 2026-12-23), chosen to show the
load-bearing design decisions. One is history: `workModeSummary.ts` left the
codebase with the earlier version of the iPhone app.
Full source available on request.

Third-party engines used at runtime: [FluidAudio](https://github.com/FluidInference/FluidAudio)
(Apache-2.0), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT),
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0),
[Ollama](https://ollama.com). The word list's fuzzy matching and filler cleanup
are a clean-room adaptation of [cjpais/Handy](https://github.com/cjpais/Handy)
(MIT). The app is not affiliated with any of them.
