# Third-party source review

## Canvas and timeline

Reviewed [ThoughtDAG at a3e1801b50d0d780a051b666c8c10584bfcc5f48](https://github.com/chenxiachan/thoughtdag/tree/a3e1801b50d0d780a051b666c8c10584bfcc5f48/src) and its [MIT license](https://github.com/chenxiachan/thoughtdag/blob/a3e1801b50d0d780a051b666c8c10584bfcc5f48/LICENSE) by Xia Chen. The paths below are under its `src/` at that revision. These were design references. Chatlas contains no copied or substantially adapted portions of those files, imported upstream assets, application store, server or sync logic.

| Group | Paths and decision | Evidence |
| --- | --- | --- |
| Time | Implement locally. `lib/timeline.ts`, `components/ui/{TimelineBar,TimelineOverviewModal}.tsx`, `store/slices/events.ts`. Keep separate messages, local day boundaries and a reversible camera reveal. | VG-02 |
| Connections | Reuse Chatlas and React Flow. `App.tsx`, `store/slices/nodes.ts`, `components/ThoughtEdgeView.tsx`. Keep protected ancestry independent of editable edges. Intersect the rendered curves in canvas coordinates. | VG-01, VG-03 |
| Selection and synthesis | Reuse Chatlas generation and byte budgeting. `components/SelectionToolbar.tsx`, `store/slices/llm.ts`, [organization guide](https://chenxiachan.github.io/thoughtdag/docs/guides/organize). Preserve immutable originals and separate generation from reviewed saving. | VG-05 |
| Reading and zoom | Implement locally. `components/{MaterialReader,FrameNode,ZoomText}.tsx`, `lib/frames.ts`. Use an isolated reader, immutable page anchors, material groups and the existing measured layout. | VG-04, canvas desktop |
| Review and replay | Implement locally. `store/slices/{evaluator,llm}.ts`, [version guide](https://chenxiachan.github.io/thoughtdag/docs/guides/versions-replay). Bind a review to an enabled watch. Refresh explicitly to new revisions and siblings in dependency order. | VG-06 |

### Direct canvas editing and local Codex

The follow-up reviewed the same pinned [ThoughtDAG revision](https://github.com/chenxiachan/thoughtdag/tree/a3e1801b50d0d780a051b666c8c10584bfcc5f48). Additional references were `src/components/ui/ModelPicker.tsx`, `src/lib/agents/agent-runtime.ts` and [`runtime/agents/codex.cjs`](https://github.com/chenxiachan/thoughtdag/blob/a3e1801b50d0d780a051b666c8c10584bfcc5f48/runtime/agents/codex.cjs). Chatlas implements its own session prompts, gesture handling, reviewed graph changes, typed IPC and stdio adapter. No ThoughtDAG implementation, assets, generated protocol library or Codex executable are included. The optional CLI is a separate user installation. Its [App Server protocol](https://developers.openai.com/codex/app-server/) was checked against the installed CLI's generated types in a disposable directory.

## Source dependencies

No vendored library or distribution was produced. The lockfile fixes resolved versions. License texts are included with the installed packages.

| Package | Version | Use | License |
| --- | --- | --- | --- |
| @xyflow/react | 12.10.0 | Existing canvas, handles and viewport | [MIT](https://github.com/xyflow/xyflow/blob/main/LICENSE), webkid GmbH, 2019–2025 |
| zod | 4.6.7 | Closed input schemas | [MIT](https://github.com/colinhacks/zod/blob/main/LICENSE), Colin McDonnell, 2025 |
| pdfjs-dist | 6.5.438 | Extract text in an isolated worker | [Apache-2.0](https://github.com/mozilla/pdf.js/blob/master/LICENSE), Mozilla PDF.js contributors |
| @modelcontextprotocol/client, @modelcontextprotocol/server | 2.6.0 | Stdio client and server, MCP negotiation and request handling | [Apache-2.0](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE), Model Context Protocol contributors |
| ajv | 8.20.0 | Validate a restricted subset of reviewed argument schemas | [MIT](https://github.com/ajv-validator/ajv/blob/master/LICENSE), Ajv contributors |
| age-encryption | 0.4.0 | Encrypt and decrypt recovery streams | [BSD-3-Clause](https://github.com/FiloSottile/typage/blob/main/LICENSE), The age Authors, 2023 |
| selfsigned | 5.5.0 | Disposable HTTPS certificates in tests only | [MIT](https://github.com/jfromaniello/selfsigned/blob/master/LICENSE), José F. Romaniello, 2013 |

## Optional local prompts.chat data

The [reference CSV](https://github.com/f/prompts.chat/blob/0b5fb18b0302d9d49e22eb5b7c9ab071885bf468/prompts.csv) is from revision `0b5fb18b0302d9d49e22eb5b7c9ab071885bf468`. Its [license](https://github.com/f/prompts.chat/blob/0b5fb18b0302d9d49e22eb5b7c9ab071885bf468/LICENSE) identifies the prompt data as CC0-1.0. The reference file measured 12,473,638 bytes with SHA-256 `9b4198d07bd5820e7e775c5d779b14ec673b14a93f399449e2bc577a7efd30d0`. The importer recognizes only those exact bytes as this revision, preserves contributor metadata and labels other files unknown. No prompts.chat data or code is bundled. The three starter prompts are the original texts in the Chatlas specification.
