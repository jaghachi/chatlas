# Import conversations into Chatlas

Open **Import conversations** beside the sidebar filter, or go to **Settings → Data → Import**. Import runs on the local desktop. You can inspect the preview and change choices without adding chats.

## Bring in a ChatGPT export

1. Pick **ZIP or JSON files** for the original ZIP, or **Extracted folder** for the directory containing the conversation files and attachments. Leave all the parts together. Choosing the ZIP or folder gives Chatlas access to the local files.
2. Choose a destination and a local account alias. Reuse that alias on later imports from this account. Give different accounts different aliases.
3. Choose how to organize detected groups. If there are no groups, continue with the content choices.
4. Select the content to keep. The wizard starts with everything checked. To keep existing voice transcripts without recordings, clear **Audio recordings** and keep **Voice transcripts** selected.
5. Choose **Review import**. Check new chats, updates, skipped chats, Recovery, destinations and storage. Expand the sample to inspect speakers and reply links. Use **Change choices** to revise the plan.
6. Choose **Apply import**. Open a destination from the completion screen or return to the sidebar. If you cancel during this step, saved batches remain. Select the same export, account alias and destinations to resume.

Chatlas recognizes `conversations.json` and numbered parts such as `conversations-001.json` or `conversations_2.json`. You can also select the JSON parts together. Include `library_files.json`, `export_manifest.json` and `conversation_asset_file_names.json` from that directory if available. Selecting JSON files alone does not grant access to neighboring attachments.

A gap in numbering or a mismatch with the manifest produces a warning. Check the source before continuing. Duplicate JSON keys, inconsistent ZIP headers, encrypted entries, unsafe paths, links and failed checksums can stop the scan. An export is read as data. Chatlas never opens its HTML, runs export code or downloads missing files.

## Optional GBrain transfer

**Already imported your chats?** Open **Data → Transfers → Transfer missing messages**. You can also start this check from **Settings → Memory → Transfer**. Leave your current transfer running. Chatlas checks earlier imports, including closed reviews, and builds a new preview. You can close the preview without sending anything.

### Set up a new import

Leave **Transfer imported conversations to GBrain** unchecked to keep the import local. If you select it, choose **Automatic preparation** to advance through authorized steps, or **Guided setup** to choose when to continue. Both stop for approval before sending imported messages. Existing assignments and project overrides stay in effect.

The importer keeps new GBrain sources private. New projects start with automatic recall off. Once linked, they follow the workspace [capture settings](../MEMORY.md#capture-and-transfer) for new messages and reviewed summaries, including later changes to those defaults. Imported history still requires a separate transfer approval.

1. **Save chats.** Choose the message roles in **Options**. User text and visible assistant replies start selected. Assistant replies are quoted as unverified evidence. File bytes, Recovery items, approved Native memories and summaries stay out of this transfer. Choose **Review import** and check the listed destinations. Chatlas saves locally first.
2. **Link projects.** Unassigned chats use Personal. Each named project needs its own source. Folders use their project's source. Use **Configure GBrain and provisioning** for [Connections](../MEMORY.md#connect-a-gbrain-source) and **Memory** to select saved sources. For the wizard, use a private file containing a single scoped secret on one line. Never use an administrator credential. The optional provisioning service needs separate authorization for each workspace. Authorize private source creation for the listed projects during review or use **Set up all** after saving. Existing unassigned connections require verification and assignment.
3. **Review transfer.** A linked project can say **Linked · 0 sent**. Chatlas has a destination and still needs your approval to send messages. Automatic preparation checks access and builds the preview when possible. In guided setup, choose **Prepare transfer preview**. Check the ready destinations, excluded messages and addresses. Expand **Inspect outgoing records** to see the exact payloads. Select the approval checkbox and choose **Start transfer** once for the ready destinations. If the selection, permissions or recipients change, choose **Rebuild preview**.
4. **Follow progress.** You can choose **Done** and keep chatting. While Chatlas is open, approved transfers continue. Open the GBrain card in the sidebar, the GBrain indicator when the sidebar is collapsed, or **Data → Transfers**. Open **Project details** to see individual sources, unlock a connection or retry failures. Approved work persists across restarts. Rebuild an unapproved preview after restarting.
5. **Check results.** Compare accepted messages with the approved total. **Indexing unconfirmed** means GBrain has yet to confirm indexing. **Test search** is optional. Choose a destination and an accepted message, then enter a paraphrase and run the read-only check. A result applies only to that message. **Done** sends no test query.

### Branches and earlier imports

**Include all completed branches** counts shared messages once. One question with two completed replies contributes three messages when both roles are selected. An unfinished follow-up stays local. Chatlas preserves the original tree and main path. Turn the option off to use a main path or choose an individual completed reply in **Inspect paths**, then **Rebuild preview**.

A new import preview covers newly saved readable text, including newly available voice transcripts. An unchanged repeat adds nothing. **Transfer missing messages** compares the original imported message IDs with saved writes across both import and Settings transfers. It excludes accepted messages, withdrawals, queued work and unresolved requests. Use the original transfer to check uncertain receipts or retry failures. Older messages without reliable import records stay local and appear as unmatched. For other saved history, use [Settings → Memory → Transfer](../MEMORY.md#capture-and-transfer).

### If some projects need help

- **Setup failed** or **Needs setup** means a project still needs a usable source or eligible messages. Other ready projects can proceed. Under **Projects**, click the project name for local chats or its status for GBrain. A failed assignment never redirects messages to Personal.
- **Fix all** retries failed setups and checks other missing sources in the import. **Retry source setup** targets one project. Existing assignments stay intact. **Stop provisioning** keeps completed assignments. No setup action sends chat history.
- After repairing access, choose **Transfer missing messages** to review newly eligible messages. Repairing a source leaves the earlier approval unchanged. Reopen an unfinished review from **Data → Transfers** or **Import conversations → Continue GBrain review or transfer**.
- For an interrupted local import, choose the same files, account and options, then **Resume and review remaining changes**.

**Verify and inspect** offers connection tests and synchronized record inspection. Use **Search GBrain knowledge** for manual lookup. Enable recall separately if desired. **Preview context** shows which evidence a new prompt would use under the current recall permissions.

### New Windows computer acceptance checklist

Use a disposable workspace, scoped test credentials and dedicated test sources for the sample. A fresh workspace has a different identity. Check service authorization again when changing workspaces.

1. Install Node.js 24.15.0 or later in the 24.x line with npm. In the repository root, run `npm install` and `npm run dev`. Confirm standalone startup, Chatlas Native and an ordinary local import without GBrain.
2. Test authentication for an existing Personal source. Apply the preferred GBrain server and Personal connection in Preferences.
3. If a provisioner is available, authorize the displayed workspace ID and test its separate URL and scoped token. Otherwise verify that missing destinations can wait for manual assignment.
4. Choose a small, separate sample with Global chats, named projects, folders, an archived chat and a branched conversation. Enable historical transfer.
5. Review the destination mapping and save locally. Check titles, project and folder membership, branches and the archived chat.
6. Confirm authorized project sources are dedicated, folders share their owner, existing assignments are unchanged and only Global chats use Personal. Check that new projects have automatic recall off and inherit both workspace capture settings.
7. Confirm the shared prompt appears once with both completed replies. Inspect outgoing records, approve once and compare accepted counts in the sidebar and collapsed header. Count indexing only when explicitly confirmed.
8. In **Test search**, pick an accepted message, try a paraphrase without distinctive keywords and check the semantic result. Also test **Search GBrain knowledge**.
9. With a configured model, deliberately allow recall for the test project and permit the preview query. Use **Preview context** to confirm the expected evidence is included.
10. Set workspace **Conversational capture** to **Complete exchanges** and apply defaults. Check that the linked project follows the change. Finish a new ordinary exchange and verify only its new messages reach the correct source.
11. Restart Chatlas and confirm local history, assignments, permissions and approved work persist. Unlock session-only credentials if prompted.
12. Close the review and run **Transfer missing messages**. Verify that accepted messages stay excluded. Repeat the sample with the same alias and destinations and verify zero duplicate chats or writes.
13. With the NAS unavailable, confirm a new local import still succeeds. Restore connectivity and retry any unresolved destination or upload.
14. After the sample passes, verify the intended workspace and source grants before importing the full archive.

## Organize projects

| Choice | Where the chats go |
| --- | --- |
| **Auto import → Folders in one project** | A sidebar folder for each new group. Search and recall share the destination project. |
| **Auto import → Separate Chatlas projects** | One Chatlas project per new group, each with a separate search and recall scope. Automatic recall starts off. |
| **Review detected projects** | Review sample titles, rename groups, create folders or projects, map to existing destinations, leave chats unfiled or skip groups. Filter the list to apply **Skip filtered** to several groups. |

A ChatGPT template ID beginning with `g-p-` is a possible project. A matching project record in the library confirms it. A normal custom GPT alone does not establish a project. Even a confirmed project can lack a name. **Project 01** and similar labels identify unnamed groups in the preview.

### Recognize an unnamed group

**Use suggested names** starts on when there are suggestions. Chatlas looks for recurring words and phrases in conversation titles on this device. It never sends titles to a model or uses message bodies or file contents to suggest names. A suggestion is a guess about a topic. Only the source can supply the original project name.

Chatlas fills in a name when a phrase appears in at least two distinct titles and at least 10% of that group’s distinct titles. Repeated copies of one title count once. Rarer topics can still appear as clues. Groups with too little evidence keep their numbers. Clear **Use suggested names** to keep the numbered names for all unedited, unnamed groups.

In **Review detected projects**, check the chat dates, title counts and examples. Choose a topic to see supporting titles and use it as the name. You can also pick a chat title or type your own name. The search field checks all grouped chat titles, including those outside the samples. **View all** opens a paged list of distinct titles. To focus on the groups that need help, filter by **No suggested name**.

If you want a separate project for every group, choose **Auto import → Separate Chatlas projects** before opening **Review detected projects**. The review keeps that default while you edit names.

Your edits take priority over suggestions. Groups with the same proposed name stay separate. Check the final names under **Review import → destinations** before applying. Saved destinations keep their existing names.

Ungrouped chats stay in the chosen destination. A newly created folder has no instructions or notes. An existing folder may add its own or its ancestors’ context to future prompts. Review that warning before applying. Chatlas creates destinations alongside their first accepted chats.

Group matches use source, account and group IDs. Existing destinations follow local renames. A repeat import preserves local filing, chat choices and intentional deletions. A moved chat in another project stays there. Review changes in the original account before using either advanced option for deleted chats or legacy account matching. A different account alias can create a separate copy.

## Understand the counts

- **Archived chats** are whole conversations marked archived by the source. Use the sidebar’s **Archived** filter to find them.
- **Readable messages** include selected text and existing voice transcriptions. A file-only entry can appear on the canvas without adding to this count.
- **Branches** follow recorded reply links, including links through omitted internal records. Dates are display information. Assistant openings and consecutive speakers are valid history. Expand a same-speaker group to inspect each original message. The view leaves the stored tree and selected branch intact.
- **Recovery** holds unresolved messages and affected follow-ups when a link is missing, circular or disputed. Healthy branches stay on the canvas. Choose **Data → Recovery** in the relevant project, then filter by import, conversation, text or reason. Open an item to inspect known follow-ups. Select text and use **Copy reviewed selection to a new chat** to make a linked copy. Older fragments may lack parent information.
- **Ignored or skipped** covers structural nodes, private internal records, empty entries, content you excluded and chats with nothing selected. A repeat can also skip unchanged chats. Chatlas excludes private reasoning from the imported text, Recovery, search and model history.

When continuing, check the selected branch and **Preview context**. Unselected branches, Recovery and file bytes are excluded from automatic conversation history. Imported history needs a designated main path before it can participate in automatic path recall. Importing a file gives no model permission to read it.

## Attachments and space

The seven choices cover text and branches, existing voice transcripts, uploaded images, generated images, documents and other files, audio and video. No speech recognition is performed.

**Missing** means there is no matching local file. **Unverified** means the metadata, byte count or detected format could not be confirmed. **Skipped** means the content type was off. You can repeat the import with the same alias and more files selected. Chatlas can fill existing placeholders while retaining the original message IDs. Files with identical verified bytes share one stored copy.

The Options estimate uses available file sizes and changes when you skip groups or content. Review shows verified new data before database and search overhead, and temporary encrypted preview space separately. The preview is removed on completion, cancellation or expiry. Keep additional space available for SQLite indexes and writes. Chatlas can preview supported media up to 32 MiB inline. Use **Save file** to read larger verified files locally.

ChatGPT ZIP size, total expanded size and streamed conversation array size have no fixed byte ceiling. An individual conversation must still fit in memory. Depth, structure, path and integrity checks apply. Large optional metadata objects can be skipped with a warning. Whole-document JSON objects, including the native Chatlas exchange format and the universal template, have a separate 64 MiB budget. Encrypted [recovery snapshots](../HUB.md#encrypted-backups) have their own 8 GiB limit.

## Map an unfamiliar JSON export

Choose one structured JSON history. If it includes attachments, put the history and its referenced files inside a folder or ZIP. Keep only one candidate history JSON in that package. Chatlas suggests fields from the data. When it detects competing structures, choose the intended one.

1. Enter the source name. Set the conversation list and message list. Leave the conversation list blank for a root array. Leave the message list blank for a single flat transcript.
2. Map stable conversation and message IDs, the speaker field and message text. Nested fields use dots, such as `author.name`. Map each speaker label to exactly one role. Commas separate multiple labels.
3. Optionally map title, timestamp, project and file references. File references are a list of relative paths or attachment objects as described below.
4. For a list, verify first-to-last or last-to-first order. Check dates and confirm the reading order. For a tree, choose **Use reply links** and map message and parent IDs. Openings use a null parent.
5. Choose **Check mapping**, correct any warnings and inspect the sample in Review. Save the field choices locally if you expect to use this structure again. Saved mappings contain rules, never the example messages.

If stable IDs are missing, order and content can affect whether a later import matches. Use the template to give each item stable IDs for repeatable updates. Unsupported export sections such as separate group chats or coding sessions need their own reader or a deliberate conversion.

## Universal JSON

Use the [ordered transcript](transcript.json) or [branching chat](tree.json) example. Both are available under **Use a universal JSON template** on the first screen. Save a UTF-8 JSON document and choose it like any other history. The [version 1 JSON Schema](chatlas-conversations-v1.schema.json) describes its structure.

- Keep `format` equal to `Chatlas Conversations` and `version` equal to `1`. Use a consistent `provider` label. Include at least one conversation in `conversations`.
- Each conversation has a stable string `id`, a `mode` and a `messages` array. Optional fields are `title`, `created`, `updated`, `archived`, `selected` and `project`. A project has its own `id` and optional `name`.
- In `transcript` mode list messages in reading order and omit `parent`. In `tree` mode every message must have `parent` set to a message ID or null for an opening. A `selected` ID must identify a message in that chat.
- Each message has a stable string `id` unique within the chat, a `role` of `user` or `assistant`, and readable `text` or at least one attachment. Optional fields include `speaker`, `model`, `at` and `kind` (`text` or `transcript`). Prefer ISO 8601 timestamps with an explicit time zone. Modern Unix seconds and milliseconds are supported.
- A message’s `attachments` array can contain an object such as `{"path":"files/chart.png","name":"Chart.png","mime":"image/png","size":1024}`. Only `path` is required. Use forward slashes and supply the file inside the selected package. Supply the real byte count or leave it out.
- Extra settings, instructions, credentials and permissions are outside this format. If a template fails validation, use the field path and one-based item numbers in the preview to correct the file. The importer checks ID uniqueness and selected references in addition to the schema. Missing or disputed reply chains are handled in Recovery.

The native **Chatlas** archive has separate validation for materials, links and other workspace data. Chatlas can read versions 1 and 2 and uses version 2 when the richer history or organization requires it. Native plaintext exchange files can include selected attachment bytes. Protect them as private data.

## Add a dedicated reader

Start with a sanitized fixture and a documented format version. Add structural detection and normalization in [readers.ts](../../../src/main/storage/readers.ts). Require an explicit choice for ambiguous formats. Keep the provider, stable source IDs, speaker labels, timestamps, parent links, selected tip and relative file references. Route the result through [scan.ts](../../../src/main/storage/scan.ts) and the shared planning and receipt code. Keep file access in the main process.

Add tests for valid and unknown versions, malformed inputs, missing and conflicting parents, duplicate imports, changed selections, account isolation and cancellation. Compare the result with an equivalent universal transcript or tree. Include an isolated desktop check. Keep private exports and their text, titles and raw identifiers out of fixtures, logs and build inputs.

## Verify an import locally

Run these commands from the project root. The automated suite uses synthetic data and disposable libraries.

```sh
npm run typecheck
npm test
npm run build
npm run test:desktop
npm run test:journey
node --import tsx --test tests/bench/archive.ts
node --import tsx --test tests/bench/zip.ts
```

The optional checks below take a local extracted ChatGPT export. Keep the export outside the repository. They create temporary test libraries and print aggregate counts. The desktop check opens a separate test window and uses all content types. Close the test window only after the check finishes.

```sh
node --import tsx tests/import/inventory.ts "<export directory>"
node --import tsx tests/import/trial.ts "<export directory>" --media
node --import tsx tests/import/trial.ts "<export directory>" --media --projects --enrich
node --import tsx tests/import/desktopTrial.ts "<export directory>" --preview
node --import tsx tests/import/desktopTrial.ts "<export directory>"
```

The comparison scripts target the supplied split ChatGPT format. They check source text digests, authors, times, parent links, selections, folder or project membership and attachment ownership. Use `--preview` for a scan only, `--parts` to test the JSON files without reading neighboring file bytes and `--enrich` to import the JSON first and add files in a second pass. The desktop trial expects a fresh profile and a large export with detected projects. These checks never reset a working profile.
