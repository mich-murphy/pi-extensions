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

export const stages = { pilot, development, holdout };
