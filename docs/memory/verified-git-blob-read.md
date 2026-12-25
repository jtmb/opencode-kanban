---
{"version":1,"owner":"opencode-memory","scope":"repo","id":"verified-git-blob-read","title":"A GitHub raw download mismatch may recover only from the verified Git blob","tags":["kanban","github","sync","integrity"],"kind":"decision","updated":"2026-12-14","verified":"2026-12-19","sources":["src/sync/github.ts","src/sync/github.test.ts","docs/ARCHITECTURE.md"],"claims":[{"id":"verify-blob-fallback","type":"decision","evidence":["src/sync/github.ts","src/sync/github.test.ts","docs/ARCHITECTURE.md#Private GitHub transport"]}],"origin":"tested-lesson"}
---

# A GitHub raw download mismatch may recover only from the verified Git blob

At an exact commit the raw Contents response can differ from the stored file. Do not apply the raw bytes or keep their ETag if their length or Git object fingerprint disagrees with valid Contents metadata. Use that metadata's exact blob ID on the same private repository to request the Git object. Before using it, verify the declared ID, decoded length, locally recomputed Git fingerprint and valid UTF-8. Keep the file size limit unchanged; allow only bounded base64 overhead for this response. This waives no repository identity, history, document schema or transport security check. A final `304 Not Modified` is valid only for a conditional request, even when the CLI reports it with a nonzero exit status. An earlier redirect still fails the whole request.

The isolated transport regression exercises regular and conditional reads, unverified replacement bytes, invalid metadata, unchanged conditional reads and the maximum allowed decoded length. This describes the source, not a live deployment or a claim that a particular GitHub response transformation has been identified.
