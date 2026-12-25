---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"filesystem-time-tests-check-order","title":"Timestamp fixtures check order","tags":["testing","portability","delivery-check"],"kind":"tested-lesson","updated":"2026-11-30","verified":"2026-12-17","sources":["test-planning/delivery-check.test.mjs"],"claims":[{"id":"filesystem-time-tests-check-order","type":"tested-lesson","status":"active","evidence":["test-planning/delivery-check.test.mjs"]}],"origin":"tested-lesson"}
---

# Timestamp fixtures verify ordering instead of exact filesystem precision

Git records commit time to the second. The range-freshness guard must reject a log whose file time appears later within the same second, because order is ambiguous. Preserve that check when writing a time fixture; do not require the filesystem to return the exact fractional time requested by the setter.

Ubuntu 26.04 WSL returned a file time 0.001 ms earlier than requested. The test checks that the observed log timestamp follows Git's timestamp and is strictly before the next second, and still requires `check-log-stale` with the same-second explanation.
