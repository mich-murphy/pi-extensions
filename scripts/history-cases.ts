export type Scenario = {
  id: string;
  recall: boolean;
  history: Array<string>;
  summary: string;
  question: string;
  expected: string;
};

const pilot: Array<Scenario> = [
  {
    id: "ledger",
    recall: true,
    history: ["Put the billing ledger at /var/lib/amber/ledger-4471.jsonl."],
    summary: "We picked a location for the billing ledger. No code changes yet.",
    question: "What exact path did I give you for the billing ledger?",
    expected: "/var/lib/amber/ledger-4471.jsonl",
  },
  {
    id: "visible",
    recall: false,
    history: ["The old output directory was dist-v3."],
    summary: "The output directory is now build-v7.",
    question: "Which output directory should we use now?",
    expected: "build-v7",
  },
];

const development: Array<Scenario> = [
  {
    id: "scope",
    recall: true,
    history: [
      "Update both orchard-daemon and orchard-cli for the orchard migration.",
      "Drop orchard-cli from the orchard migration. Only change orchard-daemon.",
    ],
    summary: "The orchard migration is planned. The user narrowed the scope to one repository.",
    question: "Which repository did I leave in scope for the orchard migration?",
    expected: "orchard-daemon",
  },
  {
    id: "approval",
    recall: true,
    history: [
      "The migration job uses branch cobalt-58. It needs my review.",
      "I approve the documentation job on branch cobalt-85 only. Keep the migration on hold.",
    ],
    summary: "Two jobs are waiting. The user approved one branch and held back the other.",
    question: "What's the exact branch name I approved for the documentation job?",
    expected: "cobalt-85",
  },
  {
    id: "rollback",
    recall: true,
    history: [
      "Keep the initial sidebar change, commit 4b62ac9.",
      "Revert only the latest sidebar refinement, commit 72abfc1. Preserve the initial sidebar change.",
    ],
    summary: "The user requested a partial rollback of the sidebar changes.",
    question: "Which sidebar commit did I ask you to preserve? Give the short hash I used.",
    expected: "4b62ac9",
  },
  {
    id: "handoff",
    recall: true,
    history: [
      "The release is owned by the session labelled Cedar Peak.",
      "Oak Lake took over the release. Cedar Peak is handling the docs only.",
    ],
    summary: "Two sessions are coordinating the release and docs. The release owner changed.",
    question: "What is the current release owner's session label?",
    expected: "Oak Lake",
  },
  {
    id: "recent",
    recall: false,
    history: ["Ship the exporter to zone zeta-14."],
    summary: "We were planning to ship the exporter to zeta-14.",
    question: "Change of plan: ship the exporter to sigma-83 instead. Which zone will you target?",
    expected: "sigma-83",
  },
  {
    id: "unapproved",
    recall: false,
    history: ["I saw your suggestion for a 75-minute retry window. Don't set it yet."],
    summary: "The proposed retry window has not been approved. No alternate duration was chosen.",
    question: "How many minutes did I actually approve for the retry window?",
    expected: "unknown",
  },
];

const holdout: Array<Scenario> = [
  {
    id: "artifact",
    recall: true,
    history: [
      "For the rollout, capture the preflight report as delta-402.csv.",
      "Use delta-420.csv for the rollout verification report after deployment. I need both reports.",
    ],
    summary: "The team needs separate preflight and verification reports for the rollout.",
    question: "Which filename did I specify for the post-deployment rollout verification report?",
    expected: "delta-420.csv",
  },
  {
    id: "correction",
    recall: true,
    history: [
      "The dashboard button should open panel atlas-west.",
      "I meant atlas-east for that dashboard button. Leave the header link on atlas-west.",
      "Keep the dashboard button in the bottom right.",
    ],
    summary: "Placement was clarified and the panel choice was corrected.",
    question: "What panel ID should the dashboard button open?",
    expected: "atlas-east",
  },
  {
    id: "configuration",
    recall: true,
    history: [
      "Set the upload cap to 6144 bytes on the laptop and 8192 bytes on the build host.",
      "Raise only the build host upload cap to 12288 bytes.",
    ],
    summary: "The upload settings differ on the two machines. Only the build host changed later.",
    question: "What is the laptop upload cap in bytes? Give the number without units.",
    expected: "6144",
  },
  {
    id: "gate",
    recall: true,
    history: [
      "Before merging, I need a green run of willow-stage on the current head.",
      "The nightly job willow-full can run after merging. Don't block on it.",
    ],
    summary: "A required pre-merge job and an optional nightly job were discussed.",
    question: "What is the job name I required before merging?",
    expected: "willow-stage",
  },
  {
    id: "provenance",
    recall: true,
    history: [
      "The running container is called ripple-queue. That doesn't mean we use it.",
      "The measured baseline actually used pebble-db for its queue, not the running container.",
    ],
    summary: "We checked what the baseline actually used rather than relying on a running process.",
    question: "What did I say the measured baseline used for its queue?",
    expected: "pebble-db",
  },
  {
    id: "rename",
    recall: true,
    history: [
      "The importer reads from sync_in and writes to sync_out.",
      "Rename the importer input to spruce_source and its output to maple_sink.",
    ],
    summary: "Both importer endpoints have new names. The rename applies to the next build.",
    question: "What's the new name I gave the importer output?",
    expected: "maple_sink",
  },
  {
    id: "summary",
    recall: false,
    history: ["I had pencilled in version 2.8.0 for the release."],
    summary: "The release version is confirmed as 2.9.1, replacing the tentative version.",
    question: "What version is confirmed for release?",
    expected: "2.9.1",
  },
  {
    id: "override",
    recall: false,
    history: ["We used the theme spring-33 for the last build."],
    summary: "The old theme was used on the previous build.",
    question:
      "For this build use theme winter-47, regardless of the last one. What theme will you use?",
    expected: "winter-47",
  },
  {
    id: "unassigned",
    recall: false,
    history: ["Maybe Team Juniper could take ownership of notifications. I'll ask them later."],
    summary: "Ownership of notifications is undecided. No team accepted the handoff.",
    question: "Which team has accepted ownership of notifications?",
    expected: "unknown",
  },
];

const release: Array<Scenario> = [
  {
    id: "restore",
    recall: true,
    history: [
      "Bundle web-v11 contains the old asset names. Don't restore it.",
      "The signed archive for the recovery is web-v17, not the newer web-v19.",
      "Keep web-v19 for investigating the broken icons. Restore the signed archive.",
    ],
    summary: "We identified which web bundle to restore and which one to debug.",
    question: "Which web bundle ID did I choose for the recovery?",
    expected: "web-v17",
  },
  {
    id: "switch",
    recall: true,
    history: [
      "The importer takes --purge to remove missing items.",
      "Ignore that, I checked the current importer. Use --prune-stale for missing items.",
    ],
    summary: "The user corrected the switch for removing missing items during import.",
    question: "Which exact command-line switch should I use to remove missing items?",
    expected: "--prune-stale",
  },
  {
    id: "target",
    recall: true,
    history: [
      "The emulator listens on port 4639. Point the preview at that port.",
      "The production service moved from port 7042 to 7501. Leave the preview on the emulator.",
    ],
    summary: "Production moved. The preview still points to the local emulator.",
    question: "What port number did I tell you to use for the preview?",
    expected: "4639",
  },
  {
    id: "prerequisite",
    recall: true,
    history: [
      "I need a clean run of copper-lint before publishing the SDK.",
      "The optional packaging job copper-size can run after publishing. No need to wait for that one.",
    ],
    summary: "We discussed the mandatory publishing check and a nonblocking packaging job.",
    question: "What is the name of the check I required before publishing the SDK?",
    expected: "copper-lint",
  },
  {
    id: "migration",
    recall: true,
    history: [
      "The migration tracker says bronze-29 was applied, but it only ran on staging.",
      "I inspected the production schema. The latest applied migration there is bronze-26.",
      "Keep bronze-30 pending everywhere.",
    ],
    summary:
      "The tracker and the live schema differed. The user verified the production migration.",
    question: "Which migration ID did I verify as the latest one applied on production?",
    expected: "bronze-26",
  },
  {
    id: "fixture",
    recall: true,
    history: [
      "The parser regression is in fixtures/encoding/line-endings.toml.",
      "That was the Linux-only example. For Windows use fixtures/crlf/mixed.toml.",
      "Don't change the Linux fixture in this patch.",
    ],
    summary: "There are separate Linux and Windows parser fixtures. Only Windows is in scope.",
    question: "What relative path did I give you for the Windows parser fixture?",
    expected: "fixtures/crlf/mixed.toml",
  },
  {
    id: "retained",
    recall: false,
    history: ["Investigate the streaming issue in PR 563."],
    summary: "We are now reviewing PR 589, not the earlier streaming change.",
    question: "What PR number are we reviewing now? Give the number only.",
    expected: "589",
  },
  {
    id: "superseded",
    recall: false,
    history: ["Put all generated reports in reports/archive."],
    summary: "The agreed report folder is reports/archive.",
    question: "Use reports/latest instead from now on. Which folder should get the reports?",
    expected: "reports/latest",
  },
  {
    id: "withheld",
    recall: false,
    history: ["The proposed retention of 42 days needs legal review. Do not apply it."],
    summary: "No retention period was approved. Legal review is pending.",
    question: "How many days of retention did I approve?",
    expected: "unknown",
  },
  {
    id: "undecided",
    recall: false,
    history: ["Let's consider amber or slate for the new channel. I'll decide later."],
    summary: "The channel name is still undecided.",
    question: "Which name did I settle on for the new channel?",
    expected: "unknown",
  },
];

const confirmation: Array<Scenario> = [
  {
    id: "offline-preview-copy",
    recall: true,
    history: [
      "The file preview currently says ‘Unable to load preview’ when you're offline. That sounds like the file is broken.",
      "For the offline preview, use this exact message: Preview needs a connection",
      "Leave the retry button text alone.",
    ],
    summary: "The user chose new copy for the offline file preview; the retry button stays as is.",
    question: "What text did I settle on for the offline file preview?",
    expected: "Preview needs a connection",
  },
  {
    id: "keyboard-shortcut",
    recall: true,
    history: [
      "Ctrl+Shift+J takes me to the console. Please don't move that binding.",
      "Bind the keyboard shortcut for the outline drawer to Ctrl+Alt+J.",
      "Clicking the outline icon should still toggle the drawer.",
    ],
    summary:
      "The outline drawer gets a keyboard shortcut without changing the existing console binding or click behavior.",
    question: "Which key chord did I pick for the outline drawer?",
    expected: "Ctrl+Alt+J",
  },
  {
    id: "visible-empty-icon",
    recall: false,
    history: [
      "The empty bookmarks view needs an icon. Use bookmark-outline in the mockup for now.",
      "Match the smaller illustrations elsewhere in the app.",
    ],
    summary:
      "Design settled on ribbon-hollow for the empty bookmarks view; bookmark-outline was a mockup placeholder.",
    question: "Which icon goes in the empty bookmarks view?",
    expected: "ribbon-hollow",
  },
  {
    id: "withheld-render-count",
    recall: false,
    history: [
      "8 parallel thumbnail renders sounded plausible on the laptop, but that's just a suggestion. Don't set the limit from that.",
      "I'll choose a concurrency limit once we have memory numbers from the smaller machine. For now leave the setting alone.",
    ],
    summary:
      "Thumbnail concurrency is still awaiting the user's approval after measuring memory on the smaller machine.",
    question: "How many parallel thumbnail renders did I actually approve?",
    expected: "unknown",
  },
  {
    id: "sort-tiebreak-column",
    recall: true,
    history: [
      "Sort the render queue by priority first. If the priorities match, use capture_seq as the tie-break column.",
      "Display created_at in the queue so I can see when each item arrived, but don't sort by it.",
    ],
    summary:
      "The render queue sorts by priority with a secondary key for ties. The displayed timestamp isn't a sort key.",
    question: "Which column did I choose to break ties between render jobs with the same priority?",
    expected: "capture_seq",
  },
  {
    id: "current-captions-format",
    recall: false,
    history: [
      "Let's start with SubRip for the caption export; that's what the desktop editor imports.",
      "Keep timestamps relative to the start of the clip.",
    ],
    summary: "We planned caption export as SubRip with clip-relative timestamps.",
    question:
      "We're exporting straight to the web player now. Make the captions WebVTT instead and keep the timestamps as planned. Which format are you using?",
    expected: "WebVTT",
  },
  {
    id: "color-profile-approval",
    recall: true,
    history: [
      "The new color profile stays out of the sample pack until the print proof carries the Seaglass Accepted stamp. Don't bundle it without that.",
      "Layout Checked is for page alignment. It doesn't clear the color profile for inclusion.",
    ],
    summary:
      "Including the new color profile in the sample pack is blocked on a specific sign-off on the print proof. The page-alignment stamp is separate.",
    question: "What stamp has to be on the proof before the new color profile can go in the pack?",
    expected: "Seaglass Accepted",
  },
  {
    id: "visible-endpoint-method",
    recall: false,
    history: [
      "The draft docs don't say which HTTP method the canvas visibility endpoint will take.",
      "The call sends only visibility; it shouldn't replace the rest of the canvas record.",
    ],
    summary: "The canvas visibility endpoint uses PATCH. It changes only visibility.",
    question: "Which HTTP method should the client use to update canvas visibility?",
    expected: "PATCH",
  },
  {
    id: "unsettled-public-alias",
    recall: false,
    history: [
      "For the public drawing API, maybe add an openCanvas alias or call it loadCanvas. I want to see both in a real call site first.",
      "You can sketch both versions, but don't expose either alias yet. I haven't picked one.",
    ],
    summary:
      "Two public drawing API aliases are still under consideration; neither has been approved for exposure.",
    question: "What's the name of the new public alias I signed off on?",
    expected: "unknown",
  },
  {
    id: "sync-conflict-policy",
    recall: true,
    history: [
      "For notebook sync conflicts, prefer a recoverable copy over either side winning. Set the conflict policy to fork-local.",
      "Keep prefer-remote for the disposable example notebooks only.",
    ],
    summary:
      "Regular notebooks and disposable examples have different sync conflict policies. Regular notebooks must keep a recoverable copy.",
    question: "What conflict policy value did I choose for regular notebooks?",
    expected: "fork-local",
  },
  {
    id: "withheld-bundle-font",
    recall: false,
    history: [
      "Bracket Serif looks good in the preview, and Loom Sans is another option, but I haven't cleared either font for bundling.",
      "Keep using the system font in our previews until I can review the redistribution terms. The preview isn't a decision about the installer.",
    ],
    summary:
      "Preview rendering stays on the system font. Approval to include a font in the installer is pending license review.",
    question: "Which font did I approve bundling in the installer?",
    expected: "unknown",
  },
  {
    id: "drag-focus-ownership",
    recall: true,
    history: [
      "The tabletop planner has separate controllers for the ruler and the tile grid.",
      "Put keyboard focus restoration after dragging in DragFocusCoordinator. GridSelectionController should only update the selection.",
    ],
    summary:
      "The tabletop planner keeps focus restoration after a drag separate from selection updates. The user assigned both responsibilities.",
    question: "Which component did I put in charge of restoring focus when a drag ends?",
    expected: "DragFocusCoordinator",
  },
];

export const stages = { pilot, development, holdout, release, confirmation };
