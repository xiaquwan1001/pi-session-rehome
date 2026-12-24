# pi-session-rehome design archive

Collected 2026-12-24 into the package to replace fragile `/tmp` and session-artifact references.
Local username/home paths in the archived text were normalized to `<user>` / `/home/<user>` for the zero-hardcode gate.
Originals were produced during the pi-plugins audit/rehome work (session cwd
`/home/<user>/agent-utility/pi-related/pi-plugins`) and `/tmp`.

| File | Lines | Original source | sha256 |
|---|---:|---|---|
| `v1-draft.md` | 541 | pi-plugins session artifact `outputs/abee6215-.../research.md` | `d482ed48683337712d9368ca823e2ee1d6f536a7e7b9b2ba22bfdf9644d0cc96` |
| `upstream-research.md` | 355 | pi-plugins session artifact `outputs/ad8003a5-.../research.md` | `c83c6ea5d0570622365a285831a4e03c0cc37a320385802f2bd304ce07702cbf` |
| `audit-cross-review.md` | 212 | pi-plugins session artifact `outputs/75a1fda1-.../research.md` (plugin-audit-20261224 × rehome) | `75edc1f368b3ea8802c0d3e39c4addb9e1c437fcbcf8968d7fb40dd5f2cb377f` |
| `v2.md` | 915 | `/tmp/pi-session-rehome-design-v2.md` | `52287d8706594c61bcc09ca3d3fece0c52e7d4944d1ac929b20f4818ab43676c` |
| `v3.md` | 1015 | `/tmp/pi-session-rehome-design-v3.md` | `2189dad57716860031ff5f8877b651f0971c8042943b725256f0597fc440979b` |
| `v3-report.md` | 124 | `/tmp/pi-session-rehome-design-v3-report.md` | `0e14351ee884ffa90c5c00e04c7986c5ff7d3a9f0170551fe24ed1bcbc239b78` |
| `review.md` | 315 | `/tmp/session-rehome-review.md` | `584ce625bbeaebbf73547f3beb9ac2ce68e70edde7236b1a4f510510fc44ea1b` |

Current implementation summary: `../design.md`. Cross-inclusion F1-F4 in `v3-report.md` and `audit-cross-review.md`
derives from `/home/<user>/agent-utility/pi-related/pi-plugins/plugin-audit-20261224/`.
