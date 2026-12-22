// Synthetic acceptance data. IDs are allocated per run.
export const fixture={
  "fixture": "chatlas-integration-2",
  "projects": [
    "Orchard",
    "Harbor"
  ],
  "activeProject": "Orchard",
  "question": "How should we store field notes for offline work?",
  "paths": {
    "root": [
      "U1"
    ],
    "chosen": [
      "U1",
      "A1",
      "U2"
    ],
    "sibling": [
      "U1",
      "A2",
      "U3"
    ],
    "edited": [
      "U1",
      "A1",
      "U2′"
    ]
  },
  "markers": {
    "projectDecision": "ORCHARD_LOCAL_FIRST",
    "otherProject": "HARBOR_PRIVATE",
    "siblingOnly": "A2_DO_NOT_SHARE",
    "revoked": "RETIRED_NOTE",
    "credential": "SYNTHETIC_SECRET_NEVER_EXPORT"
  },
  "participants": [
    "A",
    "B",
    "C",
    "D"
  ],
  "sameModel": [
    "A",
    "B"
  ],
  "expectedNewPeerInputsForA": [
    [],
    [
      "B1",
      "C1",
      "D1"
    ],
    [
      "B2",
      "C2",
      "D2"
    ],
    [
      "B3",
      "C3",
      "D3"
    ],
    [
      "B4",
      "C4",
      "D4"
    ]
  ],
  "rounds": 5,
  "acceptedContributions": 20,
  "logicalPeerDeliveries": 48,
  "attemptsWithOneRetry": 21,
  "dissent": {
    "agree": [
      "A",
      "B",
      "C"
    ],
    "object": [
      "D"
    ]
  },
  "externalWritesDuringDebate": 0,
  "fixtureWritesAfterOneApprovalAndDuplicateDelivery": 1,
  "graph": {
    "sources": [
      "A1",
      "A2",
      "N1"
    ],
    "result": "S1",
    "editedTextMarker": "SUMMARY_APPROVED_V2",
    "unselectedMaterial": "DO_NOT_ATTACH_N2",
    "cutEditableLinks": 3,
    "protectedReplyLinks": 1
  },
  "budget": {
    "observedWindow": 320000,
    "reserve": 8000,
    "overhead": 1000,
    "estimatedInput": 20000,
    "remaining": 291000
  }
} as const
