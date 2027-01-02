# Chatlas

Map your conversations.

Chatlas is a local-first visual AI workspace for branching conversations, managing context, and exploring ideas across multiple AI models.

Branch from any completed reply, compare answers side by side and choose what the next model sees. Each draft has its own context controls, connection picker and model settings. Use Ollama, LM Studio or Unsloth Studio, connect an OpenAI API key or ChatGPT account, or add [Claude, Gemini or Grok developer profiles](docs/chatlas/PROVIDERS.md).

![A Chatlas draft with a pinned question, one summarized answer, one full answer and the live context meter](docs/images/branch-context.png)

## Run from source

Use a desktop session and [Node.js 24](https://nodejs.org/) (24.15.0 or newer in the 24.x line) with npm. The current [source checks](docs/chatlas/PROGRESS.md) use npm 12.2.3. For the optional hub, use Node.js 24.24.0.

Check out the [`work` branch](https://github.com/jaghachi/chatlas/tree/work) of the `chatlas` repository. Run these commands from its root.

```sh
npm install
npm run dev
```

The development script installs Electron 45’s runtime automatically before starting electron-vite. The first run needs internet access unless the dependencies and runtime are cached. You can open the workspace without an AI account or model. After a dependency update, close the app and repeat both commands.

On Linux, run `npm run linux:launcher` once to add Chatlas to your app menu and give the running window its dock icon. The launcher starts `npm run dev` in this checkout. Run the command again if you move the checkout.

Existing development workspaces open in place. See [Data and privacy](#data-and-privacy) for storage details and the [rebranding report](docs/chatlas/phase-0.5-rebranding.md) for compatibility checks.

Standalone is the default. For optional access while Electron is closed, follow the [foreground hub and recovery guide](docs/chatlas/HUB.md). Each workspace has exactly one owner. The [recovery test](docs/chatlas/PERFORMANCE.md#foreground-recovery) records an intermittent subprocess exit under stress on Node 24.15.0.

## Set your defaults

On first launch, choose a default connection. **ChatGPT OAuth** is preselected. You can choose a local server instead, or sign in later. The gear in the upper-right opens **Settings**.

| Section | What you can change |
| --- | --- |
| **Connections** | Set the default chat connection. Manage model accounts, local servers, Codex, GBrain sources, Ollama web, hosted tools, MCP servers and clients, and desktop access to the hub. |
| **Models** | Pick a connection, refresh its models and choose a preferred model. Check the context window and set instructions, output limit, reasoning effort and sampling options where supported. The composer’s model settings let you override generation defaults for a folder, chat or branch. |
| **Canvas** | Set node width, automatic height limit, starting zoom, branch spacing and minimap width. Existing manual sizes and saved views take priority. |
| **Data** | Use the second row to manage projects, search, review saved memories, import or export history, track transfers, or open Recovery and Trash. Sidebar shortcuts open the same pages in Settings. |
| **Memory** | Choose [Native or GBrain memory](docs/chatlas/MEMORY.md), select saved sources, configure sharing and preview transfers. |
| **Tools** | Select tool services and saved MCP servers, grant [per-project access](docs/chatlas/TOOLS.md), review approvals and inspect activity. |
| **Hub** | Check the local owner, desktop authorization and handoff instructions. |

Chatlas checks saved model connections and loads their model lists when it starts or reconnects to the hub. This includes cloud accounts with available credentials, even when your default is local. These checks send no prompts or chat history. **Settings → Connections** shows the model count, active Studio model or problem for each connection. Returning to Chatlas, coming back online or opening **Connections** retries temporary connection failures.

Changing the **Connection** picker in a draft saves a choice for that conversation, including after restart. Select **Use global default** to follow future default changes again. A missing or signed-out connection leaves sending disabled until you reconnect or choose another connection.

Chatlas automatically uses the largest available context window for the selected model and connection. Fixed server limits still apply. If no window is available, **Safe default** gives you a 16,384-token planning budget. The input meter also accounts for reply space and provider input limits.

In **Settings → Models**, expand **Capabilities and discovery details** to see where the limits came from. Use **Manual context window** to set a different budget. **Reset to automatic** removes that override and leaves generation preferences intact. Ollama receives the selected size as `num_ctx`, so larger windows can increase memory use. See the [discovery and budgeting report](docs/chatlas/model-discovery.md) for provider differences.

**Reasoning effort** follows the selected model. **Provider default** leaves the setting out of the request. If a saved effort disappears, Chatlas keeps the preference and uses the provider default until the effort returns or you clear it. Discovery details show which levels each model reports, which can be sent, and why a Codex entry might be missing. See the [model availability and reasoning report](docs/chatlas/model-reasoning.md).

## Get started locally

Open **Settings → Connections → Local Models → Add local provider** or use the same dropdown on first launch. Choose a template, name the connection and enter the server’s port. **Test and save** checks the server before saving. Repeat to add another connection, even for the same provider. Only saved connections appear in the pickers.

Use **Check** for an immediate refresh, **Edit** to change the name, port or key, and **Remove** to disconnect a profile. Removing a profile keeps the chat history. Chats that used it need a new connection before sending. Changing the port of a keyed profile requires entering the key again.

### Ollama

1. Install [Ollama](https://ollama.com/download) and start it on this computer. The template defaults to `http://127.0.0.1:11434`. The tested server version is **0.40.24**.
2. If necessary, install a local text model in Ollama before disconnecting from the internet. For example, run `ollama pull qwen2.5:0.5b` once. Check the installed tags with `ollama list`. Chatlas never downloads models.
3. Open the app, or [run it from source](#run-from-source). Add the **Ollama** template, select **Test and save**, then choose the connection and a model. Use **Refresh models** after installing or removing one.
4. Type a question. **Send** or Enter starts a streamed reply. Use Shift+Enter for a new line. To check the draft as you type, expand **Preview** above the text box. The expand icon on the right opens **Full preview** for the exact inputs, model, destination and reply allowance.

If Ollama is stopped, you can still browse conversations and edit drafts. Start the service and select **Reconnect**. If a model disappears, choose an installed model explicitly. The app refuses cloud aliases, models without verified text support and models with built-in example conversations. It requires Ollama's explicit `:local` source selector. An older installation that rejects this selector may need an update.

## Connect to LM Studio

Start the LM Studio server and load a text model. Choose **Add local provider → LM Studio**, check the port (normally `1234`) and select **Test and save**. Choose the loaded instance in **Models** or the draft picker. The LM Studio template uses the unauthenticated loopback endpoint. To keep processing on this computer, check the model location and disable [LM Link](https://lmstudio.ai/docs/developer/core/lmlink). Refresh after loading or reconfiguring an instance.

## Connect another local server

Choose **Add local provider → Custom · OpenAI-compatible** for a trusted server on this computer. Chatlas lists models from `http://127.0.0.1:PORT/v1/models` and streams text replies from `/v1/chat/completions`. Enable **Use API key** for a local bearer token. A local server can forward requests elsewhere. Check its configuration before sending private content. If the server omits the context size, you can override the safe default in **Settings → Models**.

For hosted OpenAI connections, use **ChatGPT OAuth & OpenAI keys → Manage accounts**. You can keep multiple accounts and API key profiles alongside your local connections.

## Connect to Unsloth Studio

1. Install [Unsloth Studio](https://unsloth.ai/docs/basics/api) and download a chat model in Studio. In Chatlas, choose **Add local provider → Unsloth Studio**.
2. Use the port shown by Studio, normally `8888`. **Start Studio** reuses a responding server or starts the standard user installation on `127.0.0.1`. If Studio is installed elsewhere, launch it yourself and use its actual port. An instance started by Chatlas runs independently with Hugging Face offline mode enabled.
3. Create a key in Studio’s API settings, paste it into **Studio API key**, and select **Test and save**. The form accepts Studio keys only. **Remove** disconnects Chatlas and leaves Studio and your conversations intact.
4. Choose **Local · Unsloth Studio** for a conversation or as your default. The model list shows your downloaded models. If the preferred model differs from the active one, review the current model and select **Switch to …**. This changes the shared Studio backend and may interrupt other clients. Chatlas blocks switching during its own Studio replies.

Studio handles model discovery, loading and generation. Chatlas uses its loopback API and never scans model directories. Opening a chat never requests a model switch. Before sending, Chatlas verifies the active local model and the context size Studio reports. If Studio omits the window, Chatlas uses the safe default unless you set a manual size. After an offline, permission or load error, check Studio, refresh models and retry the draft. Chatlas does not retry a prompt on another model.

## Connect to OpenAI

Open **Settings → Connections → Manage accounts**. You can also choose **Add key** or **Sign in** directly from the picker. Local servers can stay offline while you use these connections.

| Connection | Setup and usage |
| --- | --- |
| **OpenAI API · separately billed** | Select **Add API key**, name the profile and enter your key. Choose **Save key** in Settings, or **Save and use** from the draft picker. Each profile has its own key. Replace or remove it from Settings. The selected API project pays for inference. |
| **ChatGPT plan** | Select **Continue with ChatGPT** and approve the connection in your system browser. Plan usage requires an eligible account, workspace and explicit permission. A signed-in account can have plan access disabled. Select that account and continue again to request permission. **Manage usage** opens ChatGPT settings for plan limits and credits. |

Choose the connection and model for your **next** reply. Signing in or saving a key loads the available models automatically. The picker uses account-listed ChatGPT models or API models with evidence of Responses support. It excludes models with explicit streaming or text incompatibilities. ChatGPT plan and API key connections have separate catalogs and limits. Leave secrets out of profile names and chat messages. Chatlas accepts API keys through the connection form and does not read them from the environment.

On a direct connection **Send**, Enter, **Answer again**, **Regenerate** and **Retry** can send immediately. AI summaries, shared evidence requiring consent, remote agent requests and external tool services pause for review. For a remote connection, OpenAI receives the prompt, selected history and any applicable instructions, including inherited folder instructions and notes. Checked local replies can be shared this way. Use **Full preview** to inspect the exact request, destination and estimated size.

For example, ask a question locally, select the API profile and click **Regenerate** on the local answer. Select the original local answer in the tree, choose the ChatGPT account and type a follow-up. Its preview should contain the original question, local answer and follow-up. Returning to the API reply starts a different path.

If a grant expires, select the same registered account in settings and sign in again. **Sign out** stops that account’s active replies and attempts to revoke its renewable session. If revocation cannot be confirmed, disconnect the matching application in ChatGPT settings. Older grants may still show the original registration name. Removing a key or signing out preserves previous messages and their model labels.

## Run a prompt with Codex

On the standalone desktop, open **Settings → Connections → Codex CLI** and choose a trusted local project folder. You can inspect servers managed by Codex here. Select **Model → Agent runs → Codex** in either composer to use the session. You can also choose a folder and recheck the session from the composer. On Windows, Chatlas prefers the CLI bundled with the registered Codex desktop app and falls back to the standalone [Codex CLI](https://developers.openai.com/codex/cli/). Sign in to Codex separately if prompted. Chatlas reads the effective account, permissions, models and tools through the local [Codex App Server](https://developers.openai.com/codex/app-server/). A recheck starts no model task.

Chatlas remembers the folder for each conversation on this desktop. After a restart, select **Codex** in either composer to reconnect to that folder. New conversations start without a folder. Use **Change project** to pick another folder for the current conversation. If a folder is temporarily unavailable, restore it and press **Recheck**.

The picker starts with your configured Codex model when the CLI lists it. If a model is missing, check the CLI version shown beside **Codex** and the account signed in to Codex. An older CLI can return a shorter list for the same account. Update the selected installation and press **Recheck**. The Direct chat connection has its own catalog.

1. Choose a model and reasoning effort. For each thread, Chatlas compares the model’s maximum in App Server and `codex debug models` and requests the larger value. If neither reports a maximum, it uses the largest configured or reported window. The picker shows the input allowance after headroom. For example, a maximum of 872,000 tokens at 95% gives 828,400 tokens for input. A manual limit reduces the Chatlas budget. If all sources omit the window, Chatlas plans for 16,384 tokens and leaves the native window to Codex.
2. Use **Tool services → Codex run** for optional overrides. Select one prompt, a branch, the conversation, or this Chatlas project and local folder. Chatlas keeps overrides in its own storage. It leaves your Codex configuration files unchanged.
3. Check the folder, model and permissions in the node. **Send** or Enter starts Codex directly. To inspect the context first, expand **Preview** above the text box. **Full preview** shows the retained turns, exact new input, tool choices and plan usage. From there, **Run Codex** starts the run. Shared evidence requiring consent and external tool services still pause for review.
4. Review requests that Codex sends to the desktop. **Native policy applies by default.** A policy that permits edits or commands without asking may let them run immediately. Choose a more restrictive policy before sending if needed. **Stop** interrupts work. Check partial results and any external effects before trying again. **Direct chat** keeps the saved folder. **Disconnect Codex** closes the connection and forgets the folder for this conversation.

Codex may keep its own history, run configured hooks and tools, and transmit data to OpenAI or configured services. Its instructions and tool use can consume additional tokens. A continuation or fork must match the selected inputs, permissions, tool definitions and verified runtime history. A change can require a fresh thread or another review. Reopening a saved answer never dispatches it. Direct chat remains available independently.

### Codex commands and Plan mode

Type `/` at the start of a Codex message to see the commands Chatlas supports. Use the arrow keys and **Enter**, or click a command. **Esc** keeps the slash as literal text. Direct chat treats slash commands as text.

Use `/plan Compare two approaches for the import screen` or press **Plan** and enter your task. Check that **Plan on** appears in the node and press **Send**. Codex can ask questions and return a proposal. Your configured permissions still apply. Plan mode stays on in that composer until you switch it off with `/default` or the **Plan** button. A change of mode starts a fresh Codex thread with the selected Chatlas context.

| Command | Action |
| --- | --- |
| `/plan`, `/default` | Enter or leave native Plan mode. |
| `/model`, `/effort`, `/context` | Focus the corresponding model setting. |
| `/permissions`, `/tools` | Open Codex run settings or tool services. |
| `/status`, `/mcp` | Inspect native settings and configured servers. |
| `/project`, `/recheck` | Choose a folder or refresh the connection. |
| `/help` | Show the command menu. |

The full Codex terminal menu belongs to the interactive CLI. A command marked unavailable in Chatlas cannot run from that composer.

## Choose tools for a reply

Open the wrench **Tool services** on a draft, or **Settings → Tools → Configure tools** for defaults. Each tool uses the first explicit choice in **Node → Global override → Provider global → Native**, including Codex. Choose **Inherit** to clear a choice, **Native** to use the current provider, or **Disabled** to turn that tool off. For example, set one web search service globally and select Native on one prompt to use that model’s own search.

Check **Preview context** for who receives the query and who pays. A second provider can charge separately even when the writing model is local. If a selected service is unavailable, Chatlas asks before using a compatible native alternative for that request. A denial ends the request. See the [provider matrix](docs/chatlas/PROVIDERS.md) and [tool, browser and permission guide](docs/chatlas/TOOLS.md).

For an interactive page, open **Browser panel → Use on this node**. A guest session belongs to the branch. Choose **Profiles** to reuse a sign-in. Select **Take control** before entering credentials and **Hand back** when finished. Inspect the page before allowing a click or form action. Use **Stop browser** to end agent control.

## Organize and import conversations

Chatlas remembers the window size and maximized state on this device. The chat centers in the space available beside the sidebar. After you pan or zoom, resizing keeps the same point in the center of the canvas.

Use **Toggle conversations** to open or close the sidebar. Drag its right edge to resize it. Chatlas remembers the width and whether you left the sidebar open or closed on this device. Double-click the divider to restore automatic sizing. With the divider focused, use the left and right arrow keys to resize or press Enter to reset.

Click a project in the sidebar to expand or collapse it. You can keep several projects open while you work in one chat. Select a chat to open it, or click **+** beside a project to start a conversation there. When a [GBrain import review](docs/chatlas/imports/README.md#optional-gbrain-transfer) is pending, select a project's status icon to review its source or transfer. You can open local chats even if setup failed.

Choose **… → New folder** beside a project and select a **Parent folder** to nest it. **Collapse all** beside **Projects** closes every project. The same control beside **Folders** closes the folders and subfolders in that project. **Expand all** opens them again. Chatlas remembers which projects and folders you leave open on this device.

To move conversations, open **Settings → Data → Projects**, select the chats, choose a destination and click **Move**. [Memory follows the chat](docs/chatlas/MEMORY.md#moving-conversations-between-projects). The destination’s permissions apply immediately. Approved Native memories keep their status, and citations reconnect as soon as every source is available to the reader. Filing a chat in a folder leaves its project unchanged.

**A project move can send previously synced content to a different GBrain server automatically.** Check **Settings → Data → Transfers** for delivery and old copy removal. Other apps may still see the old copy until its server confirms removal. Unsynced history stays local.

Use the checkboxes beside project names to select individual projects, or click **Select all** beside **Projects**. **Filter projects** limits selection to matching names. Uncheck any projects you want to keep, then click **Delete**. You can also delete a single project from its **…** menu or **Settings → Data → Projects**.

Review the project names and chat counts before confirming. Deleting projects permanently removes their settings and access grants. Chats and subfolders move to **Unassigned**. Archived chats stay archived and chats in Trash stay there. You can’t delete **Unassigned**.

Drag a conversation into a folder, or open its **Organize** menu to move it, add tags, mark it as a favorite, pin it in the sidebar, archive it or move it to Trash. The **Chats** filter changes the sidebar list. The canvas shows one conversation and its branches. A sidebar pin affects ordering. A message pin changes what goes to the model.

Use **Select chats** or Ctrl-click (⌘-click on Mac) to toggle individual chats within one project. Shift-click selects a range in list order. Hold Ctrl or ⌘ with Shift to add another range. **Select all** or Ctrl/⌘+A with the chat list focused includes offscreen results and skips collapsed folders. Search shows matching chats in each expanded project. Press Delete or click the trash icon and confirm to move the selection to Trash. Escape exits selection mode.

Open **Trash** in the sidebar or **Settings → Data → Trash** to see the current project’s deleted conversations. Choose **Restore** to return one to Chats, or **Delete permanently** to remove one. **Empty Trash** asks you to confirm the total across all pages in that project. It leaves archived chats and other projects alone. Restore a conversation before opening it again.

Moving the open conversation to Trash starts a blank conversation in the same project. **Data → Delete** skips Trash for the open conversation and also starts a blank one. Managing other conversations in Trash leaves the current canvas and draft in place.

The ordinary branch composer includes folder instructions and notes in that folder and its subfolders. **Ignore parent folder context and defaults** starts a new inheritance boundary. Model preferences apply from global to folder, chat and then branch, with more specific settings taking priority.

Open **Import conversations** in the sidebar or **Settings → Data → Import**. Choose the original ChatGPT ZIP, an extracted folder or the JSON parts. Use a consistent local alias for each account. Chatlas scans locally and shows messages, voice transcripts, archived chats, files and groups before you save anything. For other structured histories, use the field mapper or the [universal JSON examples](docs/chatlas/imports/README.md#universal-json).

Choose **Auto import** and select folders in one project or separate Chatlas projects. For unnamed groups, Chatlas suggests names locally from words that recur in chat titles. Open **Review detected projects** to search all grouped titles, check dates and examples, choose a name, map, skip or leave groups unfiled. Clear **Use suggested names** to keep numbered placeholders.

Check the content choices and storage estimate, then **Review import → Apply import**. Keep the same alias to resume or add files later. **Recovery** holds messages with unresolved reply links. Whole chats marked archived by the source appear under **Archived**.

ChatGPT ZIPs and streamed conversation arrays have no fixed byte limit. Individual conversations need to fit in memory. Large exports also need space for temporary encrypted preview data, the library and its indexes. See the [import guide](docs/chatlas/imports/README.md) for supported inputs, project evidence, media verification and repeat imports.

Projects control recall and sharing. Unassigned starts private. Use Memory to propose, approve, correct or forget evidence. Review the citations in the preview. Forgetting excludes a record from future recall and keeps its source conversation. A portable export is **plaintext** and can contain sensitive selected content. For recovery, use an [encrypted backup](docs/chatlas/HUB.md#encrypted-backups).

### Choose a memory provider

**Settings → Memory** is independent of model selection. Chatlas Native is the default and works offline. Save sources in **Settings → Connections → GBrain**. In **Memory → Preferences**, choose GBrain and select a Personal connection for Global conversations and a dedicated connection for each named project. **Preferences** controls workspace sharing, per-project isolation and opt-in capture of prompts or complete exchanges. **Memory Map** edits directed permissions. **Transfer** previews historical uploads by destination. Connecting never uploads history. [Set up GBrain and optional automatic provisioning](docs/chatlas/MEMORY.md).

For imported chats, choose **Automatic preparation** or **Guided setup**. Linking a project gives it a destination. Review eligible messages across completed branches and choose **Start transfer** once for the ready projects. For an earlier import, choose **Data → Transfers → Transfer missing messages**. The [transfer guide](docs/chatlas/MEMORY.md#follow-an-approved-transfer) explains indexing and the optional search check.

The **GBrain** bar below the canvas shows how many active records Chatlas has saved across the workspace. With **Complete exchanges** enabled, an eligible prompt and reply add two records once GBrain accepts both. Opening an empty chat adds none. Click the bar to see the breakdown and the separate totals for approved transfers.

Open **Settings → Data → Memories** to browse completed transfers in the current project. Choose another project, **All my projects** or an import folder without moving the active chat. **Everything** searches conversation titles, accepted message text and available saved facts. A transfer can be complete even when **Active facts** is empty.

### Trace memory on the canvas

Open **Memory map** beside **Timeline**. Select a card to read its text, follow the highlighted connections and see why it appears. **Show on canvas** locates the source when it is available.

- **Project** shows saved entries and the main paths of active chats. Manually created named projects start with automatic recall on. Projects created by the importer start with it off. Choose a main path before using automatic path recall for an imported chat. Cross-project recall requires a direct request and source permission. Unassigned chats start private until workspace preferences are applied. The map lists up to 1,000 saved entries, with verified entries first.
- **Draft** estimates what the main branch draft will include using the current model budget. Native matches words in the prompt and up to three recent branch messages. Verified preferences can qualify without a match. GBrain waits for preview or submit. For the actual plan, open **Preview context → Map inputs**. This also works for floating prompts, which start with project recall off.
- **Knowledge** shows a dot for each conversation with accepted messages. It automatically draws dotted lines for GBrain links and solid lines for similarities from the [optional server extension](deploy/gbrain-neighbors/README.md). Select a dot to follow connections, zoom in for messages or switch to **By reply** to trace branches. Unconnected conversations stay visible in date order. Select passages for an optional, reviewed agent analysis. Suggestions have their own layer.
- **Reply** uses the recorded inputs for a completed answer. Pick a reply from the menu or use **Inspect → Map reply inputs** on the answer. The record shows the context Chatlas included, without attributing the model’s conclusions to particular sources. Some imported or older replies have no input record.

Switch between **Recalled**, **Chat context** (including pins, summaries and instructions) and **Omitted**. Omitted sources are grouped by reason. Opening the map does not dispatch a model request, change the draft or save new canvas connections.

## Connect ideas on the canvas

- **Alt + right-click** on blank space places an independent root prompt at the pointer and focuses the editor. Repeat to write another. Each floating editor keeps its own model and generation settings. It starts without folder text, inherited instructions, branch history or automatic project recall. Conversation pins still apply. Use **Tune** to add instructions to this prompt. **New prompt** on the canvas toolbar is the keyboard and touch alternative.
- Choose **Chatbox**, **Note**, **Text**, **Instruction**, **Link**, **Reviewer**, **Frame** or **File input** at the top of a new node. You can switch types before saving or sending. **New note** and **Ctrl+Shift+M** start in Note mode. Saving a card replaces the editor in place and detaches its chat connections. Use **Resume chat** to bring back the main composer.
- Click the **trash can** to delete an empty, unconnected node immediately. Drafts with text or connections and saved cards ask for confirmation. **Undo** restores the node. Removing a sent message from the canvas keeps its replies and context intact. Use **Cards → Restore** to show it again.
- Drag a bottom handle to a card body or its top handle to attach it. Drop on blank space to create a connected prompt. Empty prompt sources stay pending until filled in. A saved message stays unchanged. Select its incoming wire and choose **Follow-up** to use that input in a new prompt.
- Select a wire to change its type, disable it, inspect it, or detach with **×**. Navigation references contribute zero tokens. Drag either end to reconnect. Delete or Backspace removes a focused editable wire. **Cut links** previews crossings and skips protected ancestry. Press Escape to cancel, or release to cut once. Check pins separately.
- Left-drag the background to select intersecting cards. **Ctrl/Cmd-click** toggles individual cards. Two or more show the toolbar. **Explore** opens a prompt with the selection. **Merge Summary** keeps the originals. **Merge & Delete** requires reviewing the result and confirming the eligible originals. **More** offers analysis, Debate, grouping, alignment, export and selection-only actions. Click blank space or press Escape to clear.
- Choose **More → Group / frame** to wrap selected nodes where they are. Drag the title bar to move the frame, drag its edges to resize it, or move individual nodes inside it. **Ungroup** removes the window and its connections while keeping the nodes. Frames made entirely of saved cards persist. Frames containing prompts or conversation messages last for the session.
- Connect an outside source to **Input**, then drag **Pull input** to each member that needs it. Connect one member to **Set output**, then drag **Output** to an outside node. If you send the chosen prompt, its reply becomes the output. Use **Preview context** to check the result. Connections to saved cards apply through **Follow-up**.
- **Ctrl/Cmd+Z** and **Ctrl/Cmd+Shift+Z** undo and redo canvas edits outside text fields. A linked prompt creation or a grouped cut takes one undo. Unsent prompts and their links live in this session. Sending a prompt, approving a debate, exporting text or saving a reviewed summary can retain the text you explicitly included.

- **Timeline** or **Ctrl+Shift+T** opens the chronological rail. Filter by time, locate a card, open it and return to the original view. Locating a message keeps your current reply target and draft.
- Open a saved document in **Cards** to extract a passage. Use a frame to organize cards. Select material and choose **Synthesize** to compare the original inputs, the local or model-generated draft and your edits before saving a reusable card. An edited source can mark a derived item stale. Inspect the saved request and review the cost before refreshing a selection.
- To shorten a branch, inspect a completed message and choose **Compress branch**. Review and save the summary. **Fold originals** changes the display. **Replace branch input · Keep pins** changes the draft context. If the selected reply is folded, its minimap marker reveals the original until you return.
- Manual wires are always visible. Use **Context connections** for inherited inputs and provenance. **Cards → Connect** provides keyboard access to endpoints and saved revisions. Inspect the checklist and preview before sending. Moving, folding or marking cards in time never authorizes a generation.
- Register a local MCP server or pair a client in **Settings → Connections**. In **Settings → Tools**, enable a project and approve specific tools for each caller. Read the [permission and MCP guide](docs/chatlas/TOOLS.md) before trusting an executable or sharing a branch.
- Under **Agents**, save personalities, agents and group revisions. Compare two sibling answers or use the **Start debate** button on a message to review the group, models, context, limits and planned exchanges before a five-round debate. Open **Debates** to inspect a participant's contribution, see disagreement, or continue with just a reviewed excerpt. A proposal requires separate approval to change any external resource.

### Review and resume a debate

Choose a saved group, question and evidence. **Review debate** shows the destinations before launch. Four participants need 20 accepted contributions, even when several use the same model. Each participant receives the other participants’ completed replies from the previous round. **Inspect private input** shows that participant’s history.

Use **Collapse** to leave a running debate in the background or **Pause** to stop scheduling further work. Reopen it under **Debates**. An interrupted or invalid response needs review. **Retry failed** asks for permission to start a fresh attempt, which may incur another charge. **Retry save** persists an existing result without generating it again. Use **Fork** to change the group or input while retaining the original record.

## Work with branches

| Action | Result |
| --- | --- |
| **New conversation** or Ctrl+N | Opens a blank workspace. The first question becomes a root card. |
| Select a card header | Highlights its path and places the draft on that branch. Enter and Space also work with a focused header. |
| **Answer again** or **Regenerate** | Adds a second answer to the same question. Change the model first to compare models. |
| **Branch here** | Opens a draft under a completed answer. The original branch stays in place. |
| **Edit** | Copies a prompt into the draft. Sending creates a sibling question and a new reply. **Cancel edit** discards the edit. |
| **Stop** and **Retry** | Preserves the partial reply and starts a fresh answer from the original question. |
| **Retry save** | Tries to save the existing result again after a storage failure. No additional inference occurs. |

### Choose what the model sees

The highlighted path determines where a reply goes. The checkboxes determine which completed messages the model sees. Change a **Context** checkbox directly on a card or open **Context** in the draft for the full checklist, including folded branches.

- **Current path** restores the default history for this prompt. **Whole tree** checks every eligible message in this conversation. Both reset manual summary choices and keep your auto-summary setting. **Summarize tree** includes and summarizes every eligible message. A check mark shows the active preset. **Clear** removes optional history.
- The checkbox beside a message changes just that message. **Branch** changes that message and all its descendants. A dash indicates a partial selection.
- The prompt is always sent last, exactly once. Chatlas tells the model which messages are pinned across branches and which messages from other branches you selected for this request. The numbers in these instructions match **Preview context**, where a summary counts as one message. An omitted parent leaves the selected reply available. Shared history appears once. Local database IDs stay on the device.
- A custom selection stays with its unsent draft when you switch branches. After a successful send, the next draft starts with its current path and any pins. Closing the app discards unsent selections.

### Manage context as a conversation grows

Expand **Preview** above the text box to see the planned messages in order, including quick excerpts and saved AI summaries. With GBrain recall enabled, opening **Preview** on a filled draft also loads matching excerpts. Editing clears the matches and keeps typing local. Select **Load memory** to check the updated draft. **Full preview** lets you pin or exclude evidence.

To send without a GBrain confirmation each time, choose **Settings → Memory → Preferences → Query and evidence review → Inline preview · send directly** and **Apply defaults**. **Send** and Enter share matching excerpts with the selected model, including cloud connections. You can check the inline preview first or send directly. Separate approvals for AI summaries, restricted sharing and tool services still apply.

The meter above the text box updates as you type or change the model, window, reply limit or selected history. Hover for instructions, history, selected context, draft, formatting, provider input limits and reply allowance. Chatlas reuses the provider’s token count for matching history when available. The rest uses UTF-8 bytes plus formatting and safety margins, so it can exceed the provider's count. With **Provider default**, Chatlas reserves reply space for planning and leaves the output parameter unset.

- **Pin** a completed message on a card or in **Context** to include it in full on every branch of this conversation, even after **Clear** or a restart. Unpin it to make it optional again. Pins also go to a newly selected connection.
- **Auto-summarize older messages** is on by default. Above 85% of the input budget, Chatlas starts shortening older history, keeping the latest exchange in full when possible. The setting is saved per conversation. If the result still exceeds the budget, sending stops and your draft stays intact.
- **Summarize** toggles just that message. Turning it on includes the message. Turning it off keeps the message in full for this draft, even when **Auto-summarize older messages** is on. Rows marked **Auto summary** work the same way. Uncheck the message to exclude it.
- **Summarize all** turns summaries on for every eligible message in the list, including unchecked messages. Click it again to keep them all in full. Pins and the final prompt always stay in full.

#### Choose a summary method

Open **Context** in the draft and choose a **Summary type**. Chatlas remembers your choice for this conversation and uses it for both manual and automatic summaries. Both methods can miss details. Pin anything that must reach the next model word for word. The original messages stay intact.

- **Quick excerpts** is the default. It ranks sentences locally using keywords, questions, numbers and position. It makes no model requests. Expand **Quick excerpt** under a message to read it. A shared excerpt lists the messages it covers and appears under the first one. Forks stay separate.
- **AI summary** reuses each message’s saved summary, including your edits. For new summaries it uses the connection and model selected for the reply. It asks the model to preserve requirements, corrections, decisions, exact values and open questions, and to distinguish proposals from agreed work.

In **Context**, expand **Saved AI summary** under any message that has one, even if it’s unchecked or pinned. When several summaries are available, **Show summaries** expands them together. Reading summaries leaves the selection unchanged and makes no model requests. **Summary pending** means that message still needs a summary.

1. Select **Summarize** or **Summarize tree**, or let the 85% threshold select older messages. Click **Review AI summary** above the text box. You can review even with an empty draft. The meter counts saved summary text and lists pending summaries separately. Generating a summary or applying edits updates the estimate.
2. If any summaries are missing or their source text changed, check the sources, destination, instructions and request count. **Generate summary** sends only the listed originals and summary instructions. Each message gets its own request so you can later exclude its neighbors. Long messages can take several requests. Remote requests use your ChatGPT plan or API billing.
3. Choose **Compare with original messages** to check each result. Use **Edit summaries** and **Apply edits** to correct omissions. The final preview shows the exact text and updated size. **Send** uses that text for the reply. **Back to draft** lets you keep writing.

Chatlas saves generated summaries and applied edits in your workspace per conversation, message and editor. They survive restarts, changes to your draft, context selection and model switches. The ten-minute timer applies only to your approval. Reopen the preview to review the current destination and exact text again. Reusing a saved summary adds no extra model request. The reply still uses the summary as input.

If approval expires during a large batch, Chatlas keeps completed summaries and asks you to review the remaining messages before continuing. It discards unfinished parts of a single message.

Choose **Regenerate** beside a summary to review that one source and request a replacement with the current model. **Generate summary** replaces the saved text and any edits only after success. Cancelling or a failed request keeps the previous version. Permanently deleting the conversation removes its saved summaries.

### Arrange and navigate the canvas

- Drag a grip or card header to move one node, including the first message and the draft. **Shift + drag** moves a branch with all descendants, even folded ones. On a focused grip, use arrow keys to move and Alt for finer steps.
- Drag an edge or corner to resize. A width-only change keeps automatic height. A fixed height scrolls as text arrives. Focus the lower-right handle and use arrow keys to resize by keyboard. **Reset size** restores automatic sizing.
- **Auto-organize** lays out the tree from top to bottom. Use the adjacent arrow and **Selected branch** to arrange only the selected subtree. **Undo layout** restores the previous positions. These actions preserve conversation content, context, folds and sizes.
- Right-drag or middle-drag the background to pan. Use the wheel to zoom. **Fit to view** shows the visible tree.
- Click a card body to select it without changing your reply branch. The teal minimap marker and **Center node** return to the selected card or group. The orange **Input** dot follows the newest prompt or branch draft. Sending the newest prompt returns Input to the main draft. **Branch here** moves Input to that branch even if older prompts are still open. Click orange to resume typing without changing your selection. Both markers support Enter and Space.

Each conversation can have one active reply. You can inspect another branch, switch conversations or change the next model while it streams. Unsent drafts stay attached to their original conversation and target during the session. Closing the app discards unsent drafts.

## Verify offline operation

Chatlas leaves Ollama’s cloud settings alone. For an optional offline check, use a local server configured with `OLLAMA_NO_CLOUD=1` and `OLLAMA_HOST=127.0.0.1:11434` and a model you already have. Start `ollama serve` only if that port is free and check the server log for `Ollama cloud disabled: true`.

For an offline check, clear external tool overrides and leave remote connectors and online server tools off. With external networking disconnected and loopback available, refresh models, send a question, generate a second answer and select the first one. Reopen Chatlas and preview a follow-up. With default context selection, only the selected path and the new draft should appear. Send it to verify that inference works offline.

## Data and privacy

- In development, Chatlas keeps the original `<appData>/chat-nodes-canvas` directory under [Electron’s application data path](https://www.electronjs.org/docs/latest/api/app#appgetpathname). The archive is **plaintext SQLite** in `chatvas.sqlite`. Treat it and the adjacent `-wal` and `-shm` files as sensitive. Use [SQLite-aware backups and handoff](docs/chatlas/HUB.md) and protect local storage, including plaintext pre-migration recovery copies. Never synchronize the live archive or copy just the main file while it is open.
- Selection, message order, attempts, historical models and canvas preferences survive restart. A forced shutdown can lose the newest uncheckpointed text. On restart the app marks abandoned replies **Interrupted**. It never resends an uncertain request. Resolve **Retry save** before closing to keep an unsaved result.
- Credentials are stored separately under `credentials` using Electron’s OS-backed `safeStorage`. With **Session-only credentials**, secrets stay in memory and must be entered again after quitting. This includes Linux systems offering only `basic_text`. Account labels, registration IDs and the host identifier survive sign-out so the app can recognize a returning account.
- The local partition stores appearance, canvas defaults, provider choices and model preferences. The app leaves legacy webview session data untouched. ChatGPT authorization uses your system browser and grants no access to your ChatGPT website history.
- The workspace renderer uses bundled assets, blocks remote loads and treats Markdown as untrusted. Interactive browsing uses a separate sandboxed view. Named browser profiles retain site data on this device. Generated files and source metadata can be sensitive. Only open files you trust. The app has no analytics sender. The trusted owner contacts providers. Direct OpenAI Responses requests use `store: false`. Local Codex sessions have separate history and provider settings. Each selected provider’s own policies apply. External Chatlas services and paired clients require configuration. Existing Codex tools follow the local Codex policy.

## Troubleshooting

- **Electron fails to start.** Check the Node.js version and network access for the initial download. Run `npm install` from the repository root and retry `npm run dev`.
- **The workspace looks new.** Close the app and check the user account, any custom `--user-data-dir` and the original data directory before creating or moving files. Leave the database, its sidecars and the credentials directory together.
- **Data → Search is blank with a save warning after the project move update.** Early schema 19 builds used different local database layouts. Preserve any unsent draft, then quit and reopen the updated Chatlas app. Let it finish the automatic backup and upgrade. Existing GBrain connections and transfer receipts stay in place. No server upgrade, reimport or index rebuild is needed for this issue.
- **Settings look different.** Browser preferences are scoped to the development server’s origin. Compare the host and port printed by `npm run dev` with your previous session. A second Vite server can use a different port.

## Tests

Close the development session first. Leave `CHATLAS_EXE` and the older `CHATVAS_EXE` unset so the desktop tests use the development Electron runtime. Run these checks in order from the repository root.

```sh
npm run typecheck
npm test
npm run test:dev
npm run build
npm run test:desktop
npm run test:performance
npm run test:journey
git diff --check
```

- TypeScript runs in strict mode. The unit and integration tests use temporary databases, synthetic requests and local authentication fixtures. They require no provider credentials.
- `test:dev` runs `npm run dev` with the original package identity and then twice as Chatlas. It redirects Electron’s application data to a disposable home and checks the workspace, preferences and a synthetic credential across restarts.
- `build` checks types and compiles the source into `out/`. The desktop and performance suites run that code in the development Electron runtime with temporary profiles. Their loopback fixture needs **port 11434 to be free**. Run them separately from any real Ollama server.
- After the build, `npm run test:journey` exercises a complete synthetic workspace through restart, branch review, disclosure, debate, host handoff and offline restore. It also exercises both composers, the two global tool settings, native approvals, citations, generated images, a local browser login, takeover, fork isolation and restart without replay. The Codex tests use a local protocol fixture and require no signed-in account. The [performance report](docs/chatlas/PERFORMANCE.md) gives reproduction commands for the separate large workloads.
- To check the installed Codex CLI separately, run `node --import tsx --test tests/codexCli.ts`. It uses a temporary Codex home, a simulated Responses service on loopback and one synthetic search. It verifies history on resume and fork. It skips if the trusted CLI is missing.
- For optional live memory checks, use [disposable GBrain test grants](docs/chatlas/MEMORY.md#verification) with `npm run test:gbrain`. The unit and desktop suites use a simulated memory service.
- For an optional live check with an offline Ollama server, set `CHATLAS_TEST_MODEL` to an installed chat model such as `qwen2.5:0.5b`. Optionally set `CHATLAS_TEST_SECOND_MODEL` to check model switching after restart. Run `npm run test:ollama` separately. The test sends synthetic prompts to that local server.

## Architecture

In standalone mode Electron main owns the TypeScript turn engine, `node:sqlite` archive, credential vault and provider connections. In hub mode, signed local clients ask the foreground owner to run the same operations. The desktop vault stays on the desktop. A sandboxed preload exposes a fixed set of operations and a change subscription through `window.chatlas`. The main process checks the sending window, frame, document and payload. Schema 20 brings earlier local move databases up to date. Schema 19 tracks project moves, access to linked memories, repair progress and GBrain receipts. Schema 18 saves the local Codex folder for each conversation. Schema 17 tracks import progress and the messages saved in each import for [optional GBrain transfer](docs/chatlas/imports/README.md#optional-gbrain-transfer). Schema 16 added approved read-source lists, permission map positions and optional provisioning settings. Schema 15 added memory bindings, sync state and withdrawals. Schema 14 saves per-message AI summaries and edits. Schema 13 added imported history, group destinations, Recovery records, field mappings and verified file bytes. Schema 12 added tool and run preferences, browser profile references, answer metadata, generated files and limited desktop display history alongside the Codex attempt records added in schema 11. It retains the per-connection catalog cache, material revisions, project access, portable sources, tool approvals, agent versions, peer runs and ownership records. Upgrades create and verify a pre-migration SQLite copy. See [recovery steps](docs/chatlas/HUB.md#desktop-boundaries-and-schema-20). A temporary discovery failure can reuse validated metadata for up to 24 hours. Local generation still requires a live runtime check.

React Flow renders separate prompts, replies, the branch draft and independent unsent editors. The [custom layout](src/renderer/src/components/layout.ts) reserves space for subtrees and positions cards from the roots down. Folding changes visibility while keeping hidden descendants available for branch moves and context selection.

The renderer's meter and the main process use the same [context planner](src/core/contextPlan.ts). Main rebuilds the request against the archive and verifies the selected destination, review and budget before sending. Quick excerpts run locally. AI summaries require source approval and final review. The [Phase 1 report](docs/phase-1-verification.md) records the earlier three-connection implementation.

## Project history and license

A big shoutout to Xia Chen for [ThoughtDAG](https://github.com/chenxiachan/thoughtdag) and Kaleab Ayenew for [Chatvas (Chat Nodes Canvas)](https://github.com/Kaleab-Ayenew/chatvas). Both projects inspired Chatlas.

Chatlas started as a fork of Chatvas. ThoughtDAG helped shape how you [connect ideas on the canvas and revisit them on the timeline](docs/chatlas/THIRD_PARTY_NOTICES.md#canvas-and-timeline). The [Phase 0 cleanup report](docs/phase-0-cleanup.md) records the state of the fork before the rename.

[MIT](LICENSE). Ollama and model weights are obtained separately under their own licenses. The ChatGPT mark is used solely on the approved sign-in button under [OpenAI’s UI guidance](https://developers.openai.com/siwc/ui-ux-guidelines).
