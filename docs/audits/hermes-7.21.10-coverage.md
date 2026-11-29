# PLUR1BUS 7.21.10 Hermes coverage

The port merges the upstream tag `v7.21.10` at
`7720995f2fb05da5a0a12fb75e2566f3bfe3c527` and retains the
[7.21.8 Hermes features](hermes-7.21.8-coverage.md) and the
7.21.8-hermes.2 installer fixes.

| Upstream change | Hermes behavior |
| --- | --- |
| 7.21.9 full-text candidate arm | Opt-in automatic recall uses an existing LanceDB BM25 index on the native `content` column. The lexical worker is bounded, and a late or unavailable lookup leaves other recall results available. Shadow mode logs counts. On mode adds eligible ranked candidates using slots or reciprocal rank fusion. |
| Scope and embedding identity | Private and certified shared candidates use the existing scope and lifecycle gates. The new arm also checks visibility, confidentiality and shared-copy receipts as applicable. A candidate's similarity is computed using the query vector for its own identity. Ranks can be combined across identities. Legacy or incompatible shares keep their scoped keyword path. |
| 7.21.10 missing-index maintenance | Daily maintenance can build the active writer's index and check compatible certified pools under the profile's physical data root. Pool maintenance is bounded and rotates across eligible directories. Redirected or externally owned shared roots, older embedding namespaces, and existing indexes are left alone. |
| Operator tooling | The included OpenClaw script retains its flags. Native Hermes provides `plur1bus-hermes-operator … lexical-index` for a read-only writer check and `--apply` to create a missing writer index. |
| Desktop | The new profile-owned setting defaults to Off. German and English labels are provided for all three modes. |
