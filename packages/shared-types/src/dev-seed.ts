/**
 * Fixed IDs of the synthetic development seed, shared by the mock API and the real API's dev seed.
 * Because both backends use the same user and workbench IDs, the web app can take identity and
 * workbenches from the real API and everything not yet built (files, chat) from the mock (ticket 09).
 *
 * The IDs are UUIDv7-shaped and in creation order, so listings sorted by ID keep the seed order.
 * Synthetic data only (v0.2 dev rule 12). Not generated from the contract.
 */
export const DEV_SEED = {
  users: {
    /** The default dev identity (`dev:researcher`). */
    researcher: { id: "01900000-0000-7000-8000-000000000001", subject: "researcher", displayName: "Dev Researcher" },
    outsider: { id: "01900000-0000-7000-8000-000000000002", subject: "outsider", displayName: "Other Team Member" },
  },
  workbenches: {
    /** Owned by the researcher. */
    ap6: { id: "01900000-0000-7000-8000-000000000101", name: "CoWoS-AP6" },
    /** Owned by the outsider; the researcher is not a member (AC-01 negative cases). */
    ap3: { id: "01900000-0000-7000-8000-000000000102", name: "CoWoS-AP3" },
    /** Owned by the outsider; the researcher is a viewer. */
    methods: { id: "01900000-0000-7000-8000-000000000103", name: "Shared Methods" },
  },
} as const;
