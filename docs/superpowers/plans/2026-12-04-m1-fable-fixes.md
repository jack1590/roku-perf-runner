# M1 1c-iv: Fable must-fix items

Roadmap: M1 step 1c-iv (#8), from the PO's rulings on the Fable review of #5 (`FABLE RULINGS` comment on #5). Unit tests only, no Run.

Must-fix:
1. **Stored entries:** the unzipped cap counts `max(size, originalSize)` per entry, and entries are capped (default 10000).
2. **Lying sizes:** fflate cuts an entry to the size in its header. Each entry's CRC-32 is checked against the central directory, so a cut or changed entry is refused (`zlib.crc32`: Node 22.2+).
4. **Retry estimate:** before a retry, the deadline check assumes a whole build and repeat: `(profileSeconds + rrmSeconds + 75) s + 2 × sceneTimeoutMs`, or the longest so far if larger.
7b. **Partial limits:** each `limits` field left out keeps its default.
7d. **Run stop:** `scripts/rce-run.mjs` stops the Run on `uncaughtException` and `unhandledRejection`.

Also (not blocking): 5, the longest build and repeat counts only the try that worked; 7a, the manifest is edited as latin1, so non-UTF-8 bytes survive.

Later, before M2 (roadmap): 3, 6, 7c.
