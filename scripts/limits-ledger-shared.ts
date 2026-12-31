import type { LimitEntry } from "./limits.ts";

const record = (way: string): LimitEntry => ({ rests: "record", way });
const outside = (way: string): LimitEntry => ({ rests: "outside fact", way });
const physical = (way: string): LimitEntry => ({ rests: "physical limit", way });

/** Shared-layer limits extracted from `limits-ledger.ts` along owner boundaries. */
export const SHARED_LIMITS: Record<string, Record<string, LimitEntry>> = {
  // A window older or newer than its home checks each Ready list line and move step against this schema.
  "src/shared/homeMove.ts": {
    HOME_MOVE_TEXT_MAX: record(
      "the home cuts a longer line to it with an ellipsis (`homeMoveText`), the firewall's command before the addresses so a cut loses addresses",
    ),
    // An older or newer destination checks `inf:home:programs` against this schema (`home-move-programs`).
    HOME_PROGRAMS_MAX: record(
      "the Ready list asks about the first local servers only and names no missing program for the rest; each still shows in Settings, Integrations",
    ),
  },
  // Bounds on the home's update status, which every window that controls it checks against this schema.
  "src/shared/homeUpdate.ts": {
    HOME_FOLLOWERS_MAX: physical(
      "the home names the first 64 computers that follow it; Settings → Devices lists every one",
    ),
    HOME_STOPS_MAX: physical(
      "the home names whose jobs stop for the first 200 tasks; the count beside the list still says them all",
    ),
  },
  "src/shared/emotes.ts": {
    EMOTE_WORDS_MAX: record("refused in words naming 40; nothing shows; resend fewer words"),
  },
  "src/shared/feed.ts": {
    FEED_REPORT_LIMIT: physical("clipped; the whole report stays on the task's record"),
  },
  "src/shared/integrations.ts": {
    GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX: physical(
      "Settings and IPC refuse a list past 256 protected Drive folder IDs on one Google account; protect a parent folder instead of listing hundreds of child folders",
    ),
    INTEGRATION_NAME_MAX: physical(
      "Settings' MCP form names the field and holds Connect; a caller's request is refused naming the field and 64",
    ),
    MCP_RUNS_MAX: physical(
      "Settings' MCP form names the field and holds Connect; a caller's request is refused naming the field and 2048",
    ),
    PLACE_TEXT_MAX: physical(
      "Always allow here keeps nothing and says so; Only this time or Allow for this task still runs the call",
    ),
  },
  "src/shared/keyboard.ts": {
    PANEL_COMMAND_ID_MAX: record(
      "the panel's manifest is refused in words; shorten the command's id",
    ),
  },
  "src/shared/keymap.ts": {
    MAX_PANEL_COMMANDS: physical("none yet: the whole list is refused silently; no panel key installs"),
  },
  "src/shared/knowledge.ts": {
    KNOWLEDGE_GRAPH_LIMITS: physical("shown beside total; focus or Find narrows the graph"),
    QUERY_MAX: physical("none yet: a longer Find is refused at the IPC check, unnamed"),
    KNOWLEDGE_REFS_MAX: physical("ids past 32 stay plain text, unlinked"),
  },
  "src/shared/mergeReview.ts": {
    MERGE_REVIEW_CAP: physical("the oldest drops; a card naming it is refused; prepare it again"),
  },
  "src/shared/personal/manifest.ts": {
    MIN_BACKGROUND_INTERVAL_MS: physical(
      "clamped up to 60 s; the panel's snapshot shows the clamped cadence",
    ),
    PERSONAL_STORE_MAX_BYTES: physical("the write throws naming the cap; delete something first"),
    PERSONAL_STORE_VALUE_MAX_BYTES: physical("the write throws naming the bound; nothing changes"),
    PERSONAL_STORE_KEY_MAX_LENGTH: physical("the write throws naming the bound; nothing changes"),
    PERSONAL_REFUSED_MAX: physical("the panels past it are named in the panel log alone"),
    PANEL_FAILING_ANSWER_MAX: physical("cut short with an ellipsis; the rest of the answer is not kept"),
  },
  "src/shared/personal/mounts.ts": {
    PANEL_MOUNT_WHY_MAX: physical("clipped with an ellipsis at the window; the rest is not sent"),
    PANEL_MOUNTS_MAX: physical(
      "refused runbook panels past it are left out of the answer; the snapshot still lists them",
    ),
  },
  // The phone's widget record holds no more (`PhoneGlance.cardLimit` and `taskLimit`, INF-7404's approved plan).
  "src/shared/phonePush.ts": {
    GLANCE_CARD_LIMIT: record(
      "the push's open count says how many more wait; the widget says +N more and the app shows them all",
    ),
    GLANCE_TASK_LIMIT: record("the push's working count says how many work; the app's Tasks shows them all"),
  },
  "src/shared/placement.ts": {
    RESOLVED_TOOL_LIMIT: record("none needed: no resolved set can exceed it"),
    FLOOR_REJECTIONS: record("the start is held until that level's reset, then placed again"),
  },
  "src/shared/protocolVersion.ts": {
    VIEW_FLOOR: record(
      "a view below it reads only and is told which side to update; only a major whose file says views break moves it",
    ),
  },
  "src/shared/quotaSignals.ts": {
    // INF-1714: the captain chose 10%, a policy value, not a measured safe limit.
    CREW_NEAR_FLOOR_PERCENT: {
      rests: "consent",
      way: "none needed: a near-floor allowance still serves, after every one above it",
    },
  },
  "src/shared/cardLinks.ts": {
    HIDDEN_WORDS_MAX: physical(
      "bounds the words each preview hides across the whole card; a word hides everywhere it appears, so hide the shared part once",
    ),
    HIDDEN_WORD_MAX: physical(
      "bounds each word each preview searches the whole card for; the field stops there, so hide the part that names it",
    ),
    SHARE_STYLE_MAX: outside(
      "the shared card's own bound on its stylesheet, which the share service carries; the window's card stylesheet is far below it",
    ),
  },
  "src/shared/share/sharedCard.ts": {
    SHARED_CARD_MAX_BYTES: outside(
      "the share service refuses a larger sealed card; share a card with smaller pictures",
    ),
    SHARED_NOTE_MAX: outside(
      "a longer note would pass the share service's sealed note bound; the box stops there, so reply to go on",
    ),
    SHARED_NAME_MAX: outside(
      "a longer name would pass the share service's sealed note bound beside a whole note; the box stops there",
    ),
  },
  "src/shared/plugins/frameVoteScript.ts": {
    VOTE_QUESTIONS_MAX: outside("the share service keeps votes on this many questions; later ones show no vote line"),
    VOTE_OPTIONS_MAX: physical("bounds what a stranger's card makes the page digest; later options show no vote line"),
    VOTE_WORD_MAX: physical(
      "bounds what a stranger's card makes the page digest; a longer name or value shows no vote line",
    ),
  },
  "src/shared/plugins/bridge.ts": {
    ACTION_VALUE_MAX_BYTES: physical("refused with value_too_large naming the bound; send less"),
    FRAME_MAX_SUBSCRIPTIONS: physical("refused naming the bound; unsubscribe one first"),
    FRAME_MAX_IN_FLIGHT: physical("refused naming the bound; wait for an answer and ask again"),
    FRAME_MAX_PICTURES: physical("none yet: the image message is dropped; the picture does not open"),
    FRAME_PICTURE_SRC_MAX: physical("none yet: the image message is dropped; the picture does not open"),
    FRAME_FIND_TEXT_MAX: physical("none yet: a page's words past the bound are not read, so a match there is not found"),
    FRAME_PICTURE_ALT_MAX: physical("none yet: the image message is dropped; the picture does not open"),
    FRAME_PICTURE_WHERE_MAX: physical("clipped by the bridge to fit the viewer's header; the card body keeps the whole header"),
    // INF-16998: the captain's approved plan sets a Before and After pair at most 480 px tall.
    FRAME_COMPARE_MAX_HEIGHT: {
      rests: "consent",
      way: "none needed: a taller pair is drawn smaller at one scale, and the viewer shows each picture whole",
    },
    FRAME_EXPAND_STATE_MAX: physical("inf.expand returns false and posts nothing; the part opens its still picture"),
    FRAME_DEMO_SRC_MAX: record("none needed: every name the host serves fits; others are dropped"),
    FRAME_DEMO_CAPTION_MAX: physical("clipped for the player; the card body keeps the whole caption"),
    FRAME_LOG_SRC_MAX: record("none needed: every log name the host serves fits; others are dropped"),
    FRAME_LOG_NAME_MAX: physical("clipped by the bridge; the card body keeps the whole line"),
    FRAME_STORE_KEY_MAX: physical("refused as a malformed request (bad_request); the bound is unnamed"),
    FRAME_DATA_SRC_MAX: record("none needed: every data address the host mints fits; others are refused"),
    FRAME_COPY_TEXT_MAX: physical(
      "a card body's markup is at most 512 KiB (FRAME_TEMPLATE_MAX_BYTES), so a block's shown text never reaches 1 MiB; the frame's own copy still holds a longer one",
    ),
  },
  "src/shared/plugins/frameDocument.ts": {
    FRAME_TEMPLATE_MAX_BYTES: physical(
      "every card is measured against it before it is shown and handed back to its author with each part's size (cardSizeRefusal); a card body over it still opens words only, its scripts off",
    ),
    FRAME_TITLE_MAX: physical("a longer card title is shortened with an ellipsis before the mount"),
  },
  "src/shared/plugins/manifest.ts": {
    STORAGE_KV_MAX_BYTES: physical("the manifest is refused with the issue; ask for less storage"),
  },
  "src/shared/plugins/panelCards.ts": {
    PANEL_HEADER_MAX: physical("manifest refused with the issue at header; the panel does not load"),
    PANEL_CARD_DATA_MAX_BYTES: physical("refused in words naming the bound; send smaller data"),
    PANEL_CARD_KEPT_MAX_BYTES: physical("refused in words naming the bound; keep less"),
  },
  "src/shared/releaseTracking.ts": {
    // The captain chose up to three asks, 30 or more days apart, on INF-6429.
    STAR_ASKS_MAX: {
      rests: "consent",
      way: "later notes leave the ask out; the project's page stays a link anyone can open",
    },
  },
  "src/shared/remoteLogin.ts": {
    REMOTE_LOGIN_TIME_LIMIT_MS: physical("stopped in words naming 30 minutes; nothing changed there, ask again"),
  },
  "src/shared/savedResets.ts": {
    CODEX_SAVED_RESET_FLOOR: outside(
      "the oldest Codex CLI whose app-server names each saved reset; an older one is refused in words that say to update Codex, or to use the reset on chatgpt.com",
    ),
  },
  "src/shared/signIns.ts": {
    SIGN_IN_ANSWER_MAX_CHARS: physical("none yet: the IPC refuses it and the window drops the error silently"),
    SERVED_MODELS_MAX: physical("past 2,000 the board's listed models go first, the rest drop"),
    ACCOUNT_LIST_ID_MAX: physical("a longer id is left out; the rest of the list still reads"),
    LIMIT_REFUSALS_MAX: physical("past 64 only the newest refusals are sent; the older accounts list with none"),
  },
  "src/shared/sql.ts": {
    SQL_LIMITS: physical("cut at a whole row, marked truncated; a narrower query reads more"),
    SQL_AGENT_LIMITS: outside(
      "a query stops inside the agent's three-second shell, which ends a longer call; a narrower query, or a crewmate's --out of a paged query, reads more",
    ),
  },
  "src/shared/sshConnection.ts": {
    SSH_MESSAGE_MAX_BYTES: physical("a longer line ends the SSH session; the app's own lines stay short"),
  },
  "src/shared/taskBrowser.ts": {
    // The approved plan for pictures on a phone caps them at ten a second.
    TASK_BROWSER_PICTURE_GAP_MIN_MS: {
      rests: "consent",
      way: "a watch asking for less than 100 ms is refused as an invalid request; one that names no options gets every picture of the stream",
    },
    TASK_BROWSER_PAGE_MIN: physical("the view's room is clamped up to it; the page lays out there"),
    TASK_BROWSER_PAGE_MAX: physical("the view's room is clamped down to it; the page lays out there"),
    TASK_BROWSER_DIALOG_TEXT_MAX: physical("the view shows a message's first 4,000 characters, and its answer field takes no more"),
    TASK_BROWSER_PASTE_MAX: physical("a longer paste carries no words; the page pastes from its own clipboard"),
    TASK_BROWSER_PLACES_MAX: physical("later things are left out of the read; a mark there still names its box"),
  },
  "src/shared/taskKeys.ts": {
    TASK_KEYS_MAX: physical("later keys stay plain text, unlinked"),
  },
  "src/shared/taskPlan.ts": {
    PLAN_LINE_MAX: physical("the line folds its tail; the record lists every item"),
  },
  "src/shared/taskTitle.ts": {
    TASK_TITLE_MAX: physical("an author is refused naming 64 and its length; a host title ends on a whole word"),
    // The captain asked for "a short max-3-word desc of the task" and approved
    // INF-13224's plan, which sets the room at three words and 24 characters.
    SHORT_TITLE_MAX: {
      rests: "consent",
      way: "an author is refused naming the room and its length and says it shorter; a task with none reads its title's first three words",
    },
  },
  "src/shared/usage.ts": {
    USAGE_TASKS_MAX: physical("none yet: Show more stops at 5,000; older tasks are not listed"),
    COST_MIN_TASKS: {
      rests: "consent",
      way: "the captain's approved Cost per task plan; a thinner window reads too few tasks and its count, never 0",
    },
  },
  "src/shared/sessionOrders.ts": {
    // The count of pictures a computer that runs work takes in one prompt or steer, by its schema.
    SESSION_IMAGES_MAX: physical(
      "never met: one model request takes four pictures (`oneRequestOfRows`); the rest go in the next",
    ),
  },
  "src/shared/voice.ts": {
    VOICE_CLIP_MAX_SAMPLES: physical("never met: capture stops at 120 s; past it, refused as too long"),
  },
  "src/shared/work.ts": {
    PLACED_EVENTS_MAX_PER_REQUEST: physical("batched: the rest go in the next request"),
    PICTURE_DATA_MAX_CHARS: physical("none needed: the card tool refuses pictures over 8 MiB first"),
    RECORDING_PIECE_MAX_CHARS: physical("none needed: the sender cuts recordings into 1 MiB pieces"),
    RECORDING_MAX_BYTES: physical("the card tool refuses first, naming 16MB: shorten or lower quality"),
    SESSION_COPY_FROM_MAX: physical(
      "past it the home names staged skills only for sessions that computer still holds",
    ),
  },
  "src/shared/workCopyOrders.ts": {
    CHECKED_FILES_MAX_PER_ORDER: physical("batched: the rest go in the next order"),
  },
  "src/shared/workCopies.ts": {
    RENAMED_FROM_LIMIT: physical(
      "names past the 32 oldest are left out of the reading; the task's own branch, its first name, stays in it",
    ),
    UNPUSHED_LIMIT: physical(
      "commits past the newest 50 are left out of the reading; the tip and the count that holds Merge stay in it",
    ),
  },
  "src/shared/workUpdate.ts": {
    // The same bound as the update's own password field (`src/shared/remoteLogin.ts`).
    PACKAGE_ORDER_PASSWORD_MAX: physical(
      "the update's password field takes no longer one; a longer password is refused by the order's schema",
    ),
    // The captain picked 2 minutes, and cutting what still runs at it, for every update.
    UPDATE_SAVE_LIMIT_MS: record(
      "the update cuts what still runs and goes on; the carry-on row resumes each cut turn",
    ),
  },
  "src/shared/writeAsk.ts": {
    WRITE_ASK_CAP: physical(
      "answered asks drop first; a waiting one that drops is refused at once; ask again",
    ),
  },
};
